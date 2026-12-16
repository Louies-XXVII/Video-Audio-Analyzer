import { randomUUID } from 'node:crypto';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from '../frame-evidence-output.mjs';
import { createSegmentRunner } from '../segmented-jobs.mjs';
import { siteAuthorizationVersion, siteCookies } from '../site-authorization.mjs';
import { isVideoAuthorizationStatus, requiresVideoLogin } from '../video-authorization-alerts.mjs';
import { MAX_RESPONSE_BYTES } from '../video-frame-budget.mjs';
import { extractFailure, publicVideo } from './info-and-clip.mjs';
import { chooseReading, conversationKey, failure, jobInput, readonly, result, z } from './tool-contract.mjs';

const defaultEvidenceUrl = 'http://127.0.0.1:8787/mcp';

export function registerEvidenceTools(server, {
  Client, StreamableHTTPClientTransport, video, configuredUrl, getFrameBudget, reportAuthorizationRequired = () => {},
}) {
  const { useExtract, readMetadata, analyzeVideoClip, completedClips } = video;
  const value = configuredUrl?.trim() ?? defaultEvidenceUrl;
  const evidenceUrl = value.toLowerCase() === 'disabled' ? '' : value;

  function fitWholeResponse(response) {
    const limit = Math.min(MAX_RESPONSE_BYTES, getFrameBudget?.()?.maxResponseBytes ?? MAX_RESPONSE_BYTES);
    const fits = reply => Buffer.byteLength(JSON.stringify(reply), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES <= limit;
    if (fits(response)) return response;
    const data = { ...JSON.parse(response.content[0].text), responseTruncated: true };
    const textOnly = result(data);
    if (fits(textOnly)) return textOnly;
    // Keep the earliest transcript, timeline and OCR entries that fit alongside the job metadata.
    const extras = Object.fromEntries(['relevantTranscript', 'timeline', 'frameTimes', 'ocr'].map(key => [key, data[key] ?? []]));
    Object.assign(data, { relevantTranscript: [], timeline: [], frameTimes: [], ocr: [] });
    data.transcriptStatus = 'unavailable';
    if (!fits(result(data))) {
      return failure('tool_response_budget', 'The serialized whole-video result exceeds the configured response limit.');
    }
    for (const [key, items] of Object.entries(extras)) {
      let low = 0, high = items.length;
      while (low < high) {
        const size = Math.ceil((low + high) / 2);
        data[key] = items.slice(0, size);
        if (key === 'relevantTranscript') data.transcriptStatus = 'excerpt_only';
        if (fits(result(data))) low = size;
        else high = size - 1;
      }
      data[key] = items.slice(0, low);
      if (key === 'relevantTranscript' && !low) data.transcriptStatus = 'unavailable';
    }
    return result(data);
  }

  async function callEvidence(name, args) {
    const client = new Client({ name: 'ChatGPT public video bridge', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(evidenceUrl)));
      return await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
    } finally {
      await client.close();
    }
  }

  async function useEvidence(operation) {
    try {
      return await operation();
    } catch {
      return failure('evidence_unavailable', 'The local Video-Evidence service could not complete the request.');
    }
  }

  const queryField = z.string().trim().min(1).max(150);
  const platformField = z.enum(['youtube', 'bilibili']);

  async function searchVideos(query, platform) {
    return useEvidence(async () => {
      const reply = await callEvidence('search_videos', { query, platforms: [platform], max_results: 6 });
      const data = reply.structuredContent;
      if (!data?.ok || data.status !== 'completed') return failure('search_failed', 'The public video search did not complete.');
      return result({ results: data.results.filter(item => item.availability === 'public' && !item.is_live).map(item => ({
        url: item.url, title: item.title, channel: item.channel, durationSeconds: item.duration_seconds,
      })) });
    });
  }

  if (evidenceUrl) {
    server.registerTool('search_public_videos', {
      description: 'Search for public videos on YouTube or Bilibili.',
      inputSchema: { query: queryField, platform: platformField },
      annotations: readonly,
    }, ({ query, platform }) => searchVideos(query, platform));

    server.registerTool('search_youtube_videos', {
      description: 'Search YouTube for public videos with Video-Evidence.',
      inputSchema: { query: queryField },
      annotations: readonly,
    }, ({ query }) => searchVideos(query, 'youtube'));
  }

  const webJobs = new Map();
  const fallback = createSegmentRunner(
    (job, range) => analyzeVideoClip({ url: job.url, startSeconds: range.startSeconds,
      endSeconds: range.endSeconds, frames: 1, transcript: true }, undefined, job),
    completedClips,
  );

  function wholeVideoFailure(reply) {
    const warnings = Array.isArray(reply?.warnings) ? reply.warnings.join(' ') : '';
    const httpStatus = Number(/HTTP(?: Error)?\s+(403|429|567)\b/i.exec(warnings)?.[1]) || undefined;
    const signIn = isVideoAuthorizationStatus(reply?.error_code) || requiresVideoLogin(warnings);
    const reason = isVideoAuthorizationStatus(reply?.error_code) ? reply.error_code
      : signIn ? 'auth_required' : httpStatus === 429 || reply?.error_code === 'rate_limited' ? 'rate_limited'
      : reply?.error_code === 'private_content' ? 'explicit_denial' : httpStatus ? 'media_rejected' : 'analysis_failed';
    return { reason, ...(httpStatus && { httpStatus }) };
  }

  function fallbackResult(jobId, job) {
    return result(fallback.summary(jobId, job));
  }

  function beginFallback(jobId, job, reason) {
    if (job.mode !== 'segmented') {
      const authorizationFailure = isVideoAuthorizationStatus(reason.reason) ? reason.reason : undefined;
      if (authorizationFailure) reportAuthorizationRequired(job.originalUrl, job.url);
      job.wholeFailure = reason;
      webJobs.set(jobId, job);
      const blockedReason = reason.reason === 'explicit_denial' ? 'media_rejected'
        : reason.reason === 'rate_limited' ? 'rate_limited' : authorizationFailure;
      fallback.enqueue(job, blockedReason);
    }
    return fallbackResult(jobId, job);
  }

  function monitorWholeJob(jobId, job) {
    setTimeout(async () => {
      if (webJobs.get(jobId) !== job || job.expires <= Date.now() || job.mode === 'segmented' || job.response) return;
      await readWholeJob(jobId, job).catch(() => {});
      if (job.mode !== 'segmented' && !job.response) monitorWholeJob(jobId, job);
    }, 15_000).unref();
  }

  function startVideoEvidence(args, requirePlatform, extra) {
    const { url, question } = args;
    const conversation = conversationKey(extra);
    let video;
    let authorizationVersion;
    try {
      video = publicVideo(url);
      if (requirePlatform && video.platform !== requirePlatform) throw new Error('Wrong platform');
      if (process.platform === 'win32') authorizationVersion = siteAuthorizationVersion(video.canonical);
    } catch {
      return failure('invalid_url', 'Use a matching public HTTPS video link.');
    }

    const now = Date.now();
    const existing = [...webJobs.entries()].find(([, job]) => job.url === video.canonical &&
      job.expires > now && (job.retryAt === undefined || job.retryAt > now) &&
      job.conversation === conversation && job.question === question &&
      job.authorizationVersion === authorizationVersion);
    if (existing) {
      const [jobId, job] = existing;
      if (job.mode === 'segmented') return fallbackResult(jobId, job);
      return job.response ? fitWholeResponse(job.response) : result({ jobId, status: job.status, retryAfterSeconds: 15, reused: true });
    }

    return useExtract(url, async ({ canonical, platform, part }, directory, signal) => {
      const metadata = await readMetadata(canonical, platform, directory, signal);
      if (metadata.status !== 'ok') return extractFailure(metadata.status);
      if (metadata.mediaType === 'audio') {
        return failure('audio_use_full_analysis', 'Use start_video_frames for this audio-only source, then read the audio evidence.');
      }
      if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) {
        return failure('unknown_duration', 'The video duration could not be verified.');
      }
      for (const [id, record] of webJobs) {
        if (record.expires <= Date.now()) webJobs.delete(id);
      }
      if (webJobs.size >= 32) return failure('busy', 'Too many recent video jobs. Wait for older results to expire.');
      const job = { url: canonical, originalUrl: url, platform, question, conversation, authorizationVersion, title: metadata.title,
        durationSeconds: metadata.duration, mode: 'whole', expires: Date.now() + 3_600_000 };
      if (platform === 'web' || metadata.duration > 7200 || part > 1 || siteCookies(canonical).cookies.length) {
        return beginFallback(randomUUID(), job, { reason: 'whole_video_unavailable_for_source' });
      }
      if (!evidenceUrl) {
        return beginFallback(randomUUID(), job, { reason: 'whole_video_service_unavailable' });
      }
      let data;
      try {
        const reply = await callEvidence('start_video_analysis', {
          url: canonical, question, depth: 'quick', max_frames: 8,
        });
        data = reply.structuredContent;
      } catch {
        return beginFallback(randomUUID(), job, { reason: 'whole_video_service_unavailable' });
      }
      if (!data?.ok || !data.job_id || data.status === 'failed') {
        return beginFallback(randomUUID(), job, wholeVideoFailure(data));
      }
      // Upstream can return the same ID for an equivalent existing whole job.
      // Keep a distinct local record for a different conversation to avoid clobbering it.
      const jobId = webJobs.has(data.job_id) ? randomUUID() : data.job_id;
      Object.assign(job, { backendId: data.job_id, status: data.status });
      webJobs.set(jobId, job);
      monitorWholeJob(jobId, job);
      return result({ jobId, status: job.status, retryAfterSeconds: 15 });
    }, requirePlatform);
  }

  function registerStartTool(name, platforms, platform) {
    server.registerTool(name, {
      description: `${chooseReading} Use this tool for sampled whole-video evidence from a public ${platforms} video. If whole processing fails or cannot run, the same job automatically analyzes consecutive segments. Reuse any consent and reading choice already given for this video.`,
      inputSchema: jobInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    }, (args, extra) => startVideoEvidence(args, platform, extra));
  }

  registerStartTool('start_video_evidence', 'HTTPS');
  registerStartTool('start_youtube_evidence', 'YouTube', 'youtube');

  function readWholeJob(jobId, job) {
    if (job.poll) return job.poll;
    job.poll = (async () => {
      if (job.mode === 'segmented') return fallbackResult(jobId, job);
      if (job.response) return job.response;
      let data, reply;
      try {
        reply = await callEvidence('get_video_analysis', { job_id: job.backendId, include_contact_sheets: true });
        data = reply.structuredContent;
        job.pollFailures = 0;
      } catch {
        job.pollFailures = (job.pollFailures ?? 0) + 1;
        if (job.pollFailures >= 3) return beginFallback(jobId, job, { reason: 'whole_video_service_unavailable' });
        return result({ jobId, status: job.status, retryAfterSeconds: 15 });
      }
      if (['canceled', 'cancelled'].includes(data?.status)) {
        job.status = data.status;
        job.response = result({ jobId, status: job.status });
        return job.response;
      }
      if (!data?.ok || data.status === 'failed') {
        return beginFallback(jobId, job, wholeVideoFailure(data));
      }
      job.status = data.status;
      job.stage = data.stage;
      const report = data.evidence;
      if (!report) return result({ jobId, status: data.status, stage: data.stage, retryAfterSeconds: 15 });
      const image = reply.content.find(item => item.type === 'image' && item.mimeType === 'image/jpeg' && item.data.length < 3_000_000);
      job.response = result({
        jobId, status: data.status, url: job.url, platform: job.platform, title: report.metadata.title,
        durationSeconds: report.metadata.duration_seconds, transcriptSource: report.transcript_source,
        transcriptStatus: report.relevant_transcript.length ? 'excerpt_only' : 'unavailable',
        relevantTranscript: report.relevant_transcript.slice(0, 20),
        timeline: report.timeline.slice(0, 12), frameTimes: report.frame_timestamps, ocr: report.ocr_cues.slice(0, 20),
      }, image ? [image] : []);
      return job.response;
    })().finally(() => { delete job.poll; });
    return job.poll;
  }

  function findEvidenceJob(jobId, extra) {
    const job = webJobs.get(jobId);
    if (job?.expires > Date.now() && job.conversation === conversationKey(extra)) return job;
  }

  function getVideoEvidence({ jobId }, requirePlatform, extra) {
    const job = findEvidenceJob(jobId, extra);
    if (!job || (requirePlatform && job.platform !== requirePlatform)) {
      return failure('unknown_job', 'Use a current evidence job ID from this plugin.');
    }
    if (job.mode === 'segmented') return fallbackResult(jobId, job);
    return job.response ? fitWholeResponse(job.response) : result({ jobId, status: job.status, stage: job.stage, retryAfterSeconds: 15 });
  }

  function registerStatusTool(name, platform) {
    server.registerTool(name, {
      description: 'Check a video job. After fallback, report segmented progress and tell the caller to read paginated evidence with get_video_segment_results.',
      inputSchema: { jobId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) },
      annotations: readonly,
    }, (args, extra) => getVideoEvidence(args, platform, extra));
  }

  registerStatusTool('get_video_evidence');
  registerStatusTool('get_youtube_evidence', 'youtube');

  server.registerTool('get_video_segment_results', {
    description: 'Read a page of consecutive segment results from an existing fallback job. Follow nextOffset. If queued or running at the end of current results, wait retryAfterSeconds and continue at nextOffset. Returns original timestamps, gaps, transcript excerpts and sampled frames.',
    inputSchema: { jobId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(4).default(3) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ jobId, offset, limit }, extra) => useEvidence(async () => {
    const job = findEvidenceJob(jobId, extra);
    if (!job) return failure('unknown_job', 'Use a current job ID from this conversation.');
    if (job.mode !== 'segmented') return failure('not_segmented', 'This job has not switched to segment analysis.');
    return fallback.page(job, offset, limit, page => result({
      jobId, status: job.status, offset, availableSegments: page.available, nextOffset: page.nextOffset,
      ...(page.retryAfterSeconds && { retryAfterSeconds: page.retryAfterSeconds }),
      segments: page.rows, ...(job.unprocessed && { unprocessed: job.unprocessed }),
    }, page.images), getFrameBudget?.()?.maxResponseBytes);
  }));

  return {
    monitorJobs: () => [...webJobs.entries()].flatMap(([id, job]) => (
      job.expires > Date.now() && ['queued', 'running', 'starting', 'processing'].includes(job.status)
        ? [{ id: id.slice(0, 8), title: job.title, stage: job.stage ?? 'segment_analysis' }] : []
    )),
  };
}
