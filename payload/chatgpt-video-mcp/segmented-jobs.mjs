import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createVideoWorkspace } from './stale-video-workspaces.mjs';
import { isVideoAuthorizationStatus } from './video-authorization-alerts.mjs';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from './frame-evidence-output.mjs';
import { MAX_RESPONSE_BYTES } from './video-frame-budget.mjs';

export const SEGMENT_LENGTH = 45;
const RESULT_TTL = 6 * 60 * 60_000;
const RETRY_SECONDS = 15;
// The temporary failure can still be cached by the underlying clip extractor for three minutes.
export const SEGMENT_RETRY_COOLDOWN_MS = 3 * 60_000;
const retryableClipFailures = new Set([
  'rate_limited', 'range_timeout', 'range_unavailable', 'source_download_failed', 'local_processing_failed',
]);
const terminalClipFailures = new Set([
  'audio_use_full_analysis', 'invalid_url', 'invalid_media', 'unknown_duration',
  'unsupported', 'not_found', 'media_rejected', 'canceled', 'cancelled', 'rate_limited', 'source_storage_limit',
]);

function isActive(job) {
  return job.status === 'queued' || job.status === 'running';
}

// Align the plan to compatible cached ranges and cover every gap in order.
export function* planVideoSegments(duration, cached) {
  const ranges = cached.filter(({spec}) => spec.startSeconds >= 0 &&
    spec.endSeconds > spec.startSeconds && spec.endSeconds <= duration);
  for (let start = 0; start < duration;) {
    let next = Math.min(start + SEGMENT_LENGTH, duration);
    let reuse;
    for (const entry of ranges) {
      const { startSeconds, endSeconds } = entry.spec;
      if (startSeconds <= start && endSeconds > start) {
        if ((!reuse || endSeconds > reuse.spec.endSeconds) &&
            canReuseSegment(entry.response, start, endSeconds)) reuse = entry;
      } else if (startSeconds > start) {
        next = Math.min(next, startSeconds);
      }
    }
    const end = reuse?.spec.endSeconds ?? next;
    yield { startSeconds: start, endSeconds: end, reuse };
    start = end;
  }
}

function canReuseSegment(response, startSeconds, endSeconds) {
  try {
    // A cached clip can have a frame or speech only in the portion already covered.
    return segmentEvidence({ startSeconds, endSeconds }, response).summary.status !== 'failed';
  } catch {
    return false;
  }
}

function segmentEvidence(range, response) {
  const { startSeconds, endSeconds } = range;
  const parsed = JSON.parse(response.content[0].text);
  const images = response.content.filter(block => block.type === 'image');
  const imageIndex = (parsed.frameTimes ?? []).findIndex(time => time >= startSeconds && time < endSeconds);
  const image = imageIndex < 0 ? null : images[imageIndex] ?? null;
  const segments = (parsed.segments ?? []).filter(item => item.endSeconds > startSeconds && item.startSeconds < endSeconds)
    .map(item => ({ ...item, startSeconds: Math.max(startSeconds,item.startSeconds), endSeconds: Math.min(endSeconds,item.endSeconds) }));
  const transcriptStatus = parsed.transcriptStatus ?? parsed.transcript?.status ?? 'unavailable';
  const transcriptReason = parsed.transcript?.reason ?? parsed.transcript?.deliveryReason;
  const hasSpeech = transcriptStatus === 'ready' && segments.some(item => typeof item.text === 'string' && item.text.trim());
  const status = response.isError ? 'failed' : image && hasSpeech ? 'completed' :
    image || hasSpeech ? 'partial' : 'failed';
  return {
    summary: { startSeconds, endSeconds, status, reused: Boolean(range.reuse || parsed.reused),
      frameTimes: image ? [parsed.frameTimes[imageIndex]] : [],
      transcriptStatus,
      ...(parsed.transcriptSource && { transcriptSource: parsed.transcriptSource }),
      ...(transcriptReason && { transcriptReason }),
      ...(response.isError ? { reason: parsed.status } : {}),
    },
    segments, image,
  };
}

function fitsResponse(response, maxResponseBytes = MAX_RESPONSE_BYTES) {
  const limit = Math.min(MAX_RESPONSE_BYTES, maxResponseBytes);
  return Buffer.byteLength(JSON.stringify(response), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES <= limit;
}

export function createSegmentRunner(extract, getCached) {
  let queue = Promise.resolve();
  async function run(job) {
    job.status = 'running';
    job.segmentDirectory = await createVideoWorkspace('chatgpt-video-segments-');
    for (const range of planVideoSegments(job.durationSeconds, getCached(job.url))) {
      job.activeRange = { startSeconds: range.startSeconds, endSeconds: range.endSeconds };
      let evidence;
      try {
        const response = range.reuse?.response ?? await extract(job, range);
        evidence = segmentEvidence(range, response);
      } catch {
        evidence = { summary: { ...job.activeRange, status: 'failed', reason: 'range_unavailable' },
          segments: [], image: null };
      }
      const index = job.segmentResults.length;
      const details = { segments: evidence.segments, image: evidence.image };
      if (evidence.image || evidence.segments.length) {
        await writeFile(join(job.segmentDirectory, `${index}.json`), JSON.stringify(details), 'utf8');
        evidence.summary.saved = true;
      }
      job.segmentResults.push(evidence.summary);
      job.processedThroughSeconds = range.endSeconds;
      const { reason } = evidence.summary;
      const needsAuthorization = isVideoAuthorizationStatus(reason);
      if (needsAuthorization) job.authorizationFailure = reason;
      if (needsAuthorization || terminalClipFailures.has(reason)) {
        if (range.endSeconds < job.durationSeconds) {
          job.unprocessed = { startSeconds: range.endSeconds, endSeconds: job.durationSeconds, reason };
        }
        break;
      }
    }
  }

  return {
    enqueue(job, blockedReason) {
      job.mode = 'segmented';
      job.segmentResults = [];
      job.processedThroughSeconds = 0;
      if (blockedReason) {
        if (isVideoAuthorizationStatus(blockedReason)) job.authorizationFailure = blockedReason;
        job.unprocessed = { startSeconds: 0, endSeconds: job.durationSeconds, reason: blockedReason };
        job.status = 'failed';
        if (retryableClipFailures.has(blockedReason)) job.retryAt = Date.now() + SEGMENT_RETRY_COOLDOWN_MS;
        job.expires = Date.now() + RESULT_TTL;
        return;
      }
      job.controller = new AbortController();
      job.status = 'queued';
      job.expires = Infinity;
      queue = queue.then(() => run(job)).catch(() => {
        job.unprocessed = { startSeconds: job.processedThroughSeconds, endSeconds: job.durationSeconds,
          reason: 'local_processing_failed' };
      }).finally(() => {
        delete job.activeRange;
        const usable = job.segmentResults.some(range => range.status !== 'failed');
        const complete = !job.unprocessed && job.segmentResults.every(range => range.status === 'completed');
        job.status = usable ? complete ? 'completed' : 'partial' : 'failed';
        const finishedAt = Date.now();
        if (retryableClipFailures.has(job.unprocessed?.reason) ||
            job.segmentResults.some(range => retryableClipFailures.has(range.reason))) {
          job.retryAt = finishedAt + SEGMENT_RETRY_COOLDOWN_MS;
        }
        job.expires = finishedAt + RESULT_TTL;
        if (job.segmentDirectory) {
          setTimeout(() => void rm(job.segmentDirectory, {recursive:true,force:true}).catch(() => {}), RESULT_TTL).unref();
        }
      });
    },

    summary(jobId, job) {
      const counts = { completed: 0, partial: 0, failed: 0 };
      for (const range of job.segmentResults) counts[range.status] += 1;
      return { jobId, url: job.url, title: job.title, mode: job.mode, status: job.status,
        durationSeconds: job.durationSeconds, processedThroughSeconds: job.processedThroughSeconds, counts,
        ...(job.wholeFailure && { wholeFailure: job.wholeFailure }),
        ...(job.activeRange && { activeRange: job.activeRange }),
        ...(job.unprocessed && { unprocessed: job.unprocessed }),
        ...(isActive(job) && { retryAfterSeconds: RETRY_SECONDS }),
        evidenceTool: 'get_video_segment_results',
      };
    },

    async page(job, offset, limit, buildResponse, maxResponseBytes) {
      const entries = [];
      const end = Math.min(offset + limit, job.segmentResults.length);
      for (let i = offset; i < end; i += 1) {
        const { saved, ...row } = job.segmentResults[i];
        const { image, segments } = saved
          ? JSON.parse(await readFile(join(job.segmentDirectory, `${i}.json`), 'utf8')) : {};
        entries.push({ row: saved ? { ...row, segments } : row, image });
      }

      const available = job.segmentResults.length;
      const active = isActive(job);
      const pack = (rows, images) => {
        const consumed = offset + rows.length;
        const atActiveEnd = consumed >= available && active;
        return buildResponse({ rows, images, available,
          nextOffset: consumed < available ? consumed : atActiveEnd ? available : null,
          ...(atActiveEnd && { retryAfterSeconds: RETRY_SECONDS }),
        });
      };
      const rows = [];
      const images = [];
      let reply = pack(rows, images);
      for (const { row, image } of entries) {
        const nextRow = image ? { ...row, imageIndex: images.length } : row;
        const nextReply = pack([...rows, nextRow], image ? [...images, image] : images);
        if (!fitsResponse(nextReply, maxResponseBytes)) {
          if (rows.length) break;
          // A legacy clip may itself exceed the response limit. Keep any speech
          // that fits and explicitly mark omitted evidence while advancing the cursor.
          const withoutImage = image ? { ...row, frameTimes: [], imageOmittedReason: 'tool_response_budget',
            ...(row.status === 'completed' ? { status: 'partial' } : { status: 'failed', reason: 'tool_response_budget' }),
          } : row;
          const speechReply = pack([withoutImage], []);
          if (fitsResponse(speechReply, maxResponseBytes)) return speechReply;
          const withoutSpeech = { segments: [], transcriptStatus: 'unavailable', transcriptReason: 'tool_response_budget' };
          if (image) {
            const imageReply = pack([{ ...nextRow, ...withoutSpeech, status: 'partial' }], [image]);
            if (fitsResponse(imageReply, maxResponseBytes)) return imageReply;
          }
          const { startSeconds, endSeconds, reused } = row;
          return pack([{ startSeconds, endSeconds, reused, ...withoutSpeech, frameTimes: [],
            ...(image && { imageOmittedReason: 'tool_response_budget' }), status: 'failed', reason: 'tool_response_budget' }], []);
        }
        rows.push(nextRow);
        if (image) images.push(image);
        reply = nextReply;
      }
      return reply;
    },
  };
}

