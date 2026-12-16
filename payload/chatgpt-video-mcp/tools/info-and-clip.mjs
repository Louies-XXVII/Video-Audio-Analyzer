import { randomUUID } from 'node:crypto';
import { readFile, realpath, rm, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { aborted, isDeepStrictEqual } from 'node:util';
import { createClipStore } from '../clip-store.mjs';
import { fetchVideoRange } from '../fetch-video-range.mjs';
import { readFrameTranscript } from '../frame-transcript.mjs';
import { fetchLinkedRange, fetchYoutubeRange, publicHttpsUrl, resolveLinkedVideo } from '../linked-video.mjs';
import { siteAuthorizationStatus, siteAuthorizationVersion } from '../site-authorization.mjs';
import { createVideoWorkspace } from '../stale-video-workspaces.mjs';
import { isVideoAuthorizationStatus } from '../video-authorization-alerts.mjs';
import { mergeTranscriptWithSubtitles, transcriptAtMediaOffset } from '../subtitle-transcript.mjs';
import { estimateTranscriptTokens } from '../transcript-delivery.mjs';
import { MAX_IMAGE_BYTES, MAX_RESPONSE_BYTES, estimateImageContextUnits, resolveVideoFrameBudget } from '../video-frame-budget.mjs';
import { chooseReading, failure, readonly, result, urlField, z } from './tool-contract.mjs';

const CLIP_ENVELOPE_BYTES = 256;
const TIMESTAMP_BAR_HEIGHT = 22;
const TIMESTAMP_LABEL_WIDTH = 150;

const clipAuthorization = url => process.platform === 'win32' ? siteAuthorizationVersion(url) : undefined;

function replayClip(response) {
  const [summary, ...images] = response.content;
  return { ...response, content: [
    { ...summary, text: JSON.stringify({ ...JSON.parse(summary.text), reused: true }) }, ...images,
  ] };
}

function fitsClipImages(frames, budget) {
  const contextUnits = frames.reduce((used, frame) => used + frame.contextUnits, 0);
  return contextUnits <= budget.maxImageContextUnits &&
    frames.every(frame => frame.bytes <= budget.maxImageBytes &&
      Math.max(frame.width, frame.height) <= budget.maxDimension);
}

function fitsClipReply(response, frames, budget) {
  const imageUnits = frames.reduce((used, frame) => used + frame.contextUnits, 0);
  return estimateTranscriptTokens(response.content[0].text) + imageUnits <= budget.netMediaContextUnits &&
    Buffer.byteLength(JSON.stringify(response), 'utf8') <= budget.maxResponseBytes;
}

export function publicVideo(text) {
  const url = publicHttpsUrl(text);
  if (url.port) return { canonical: url.href, platform: 'web', part: 1 };

  if (['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(url.hostname)) {
    const id = /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9][0-9]{0,18})\/?$/.exec(url.pathname)?.[1];
    const part = url.searchParams.get('p') ?? '1';
    if (id && /^[1-9][0-9]{0,3}$/.test(part)) {
      const canonical = `https://www.bilibili.com/video/${id}${part === '1' ? '' : `?p=${part}`}`;
      return { canonical, platform: 'bilibili', part: Number(part) };
    }
  }

  let id;
  if (url.hostname === 'youtu.be') id = /^\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    id = url.pathname === '/watch'
      ? url.searchParams.get('v')
      : /^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(id ?? '')) {
    return { canonical: `https://www.youtube.com/watch?v=${id}`, platform: 'youtube', part: 1 };
  }
  return { canonical: url.href, platform: 'web', part: 1 };
}

export function extractFailure(status) {
  if (isVideoAuthorizationStatus(status)) {
    const reason = status === 'auth_expired' ? 'The site sign-in has expired.' : 'The platform requires sign-in or viewer verification for this video.';
    return failure(status, reason + ' In the Windows 视频分析监视器, open 设置 → 网站授权与引擎 and choose 打开浏览器登录. Select a browser with the companion extension installed and sign in. Then manually click 保存授权 in the monitor and confirm the site permission in the browser if prompted. With a Cookie Editor export, use 导入 Cookie 文件 instead. After saving, retry the original link. If the site still cannot be read, add a media file you already have using 本地音视频 in the monitor.');
  }
  const message = {
    range_timeout: 'The video source or the requested time range timed out. Check the Windows monitor log for the failed stage.',
    cancelled: 'The video request was cancelled.',
    rate_limited: 'The video platform refused or rate-limited the media request. Try later.',
    not_found: 'The public video was unavailable.',
    unsupported: 'The extractor could not read a supported media stream from this source.',
    invalid_media: 'The downloaded media has no playable video or audio track.',
    tool_response_budget: 'The requested evidence could not fit within the available context or response size limit.',
    media_rejected: 'The source refused automated access to the video. If you can access it, provide the media file or an accessible link.',
  }[status] ?? 'The video could not be read by the local extractor.';
  return failure(status, message);
}

export function registerInfoAndClipTools(server, {
  ytDlp, analyzeOneVideo, readYoutubeMetadata, readLinkedMetadata = (url, options) => resolveLinkedVideo(ytDlp, url, options),
  loadSharp, transcriptDelivery, getFrameBudget,
  transcribeClip = (source, directory, signal) => readFrameTranscript(source, directory, signal, analyzeOneVideo),
  reportAuthorizationRequired = () => {},
}) {
  let extractActive = false;
  const clips = createClipStore();
  const clipImageMetrics = new WeakMap();
  function clipDeliveryBudget() {
    const budget = resolveVideoFrameBudget(getFrameBudget?.(), { transcriptTokens: 0 });
    return {
      netMediaContextUnits: budget.netMediaContextUnits,
      modelProfile: budget.modelProfile,
      maxImageContextUnits: budget.maxImageContextUnits,
      // Leave space for the MCP envelope outside the serialized tool result.
      maxResponseBytes: Math.min(MAX_RESPONSE_BYTES, budget.maxResponseBytes) - CLIP_ENVELOPE_BYTES,
      maxImageBytes: Math.min(MAX_IMAGE_BYTES, budget.maxImageBytes),
      maxDimension: budget.imageTokenCounting.maxDimension,
    };
  }

  function admitCachedClip(response, budget) {
    const metrics = clipImageMetrics.get(response);
    return metrics !== undefined && fitsClipImages(metrics, budget) &&
      fitsClipReply(replayClip(response), metrics, budget);
  }

  function clipInProgress({ startSeconds, endSeconds }) {
    return result({ status: 'in_progress', startSeconds, endSeconds,
      message: 'This segment is being analyzed. Check its progress before requesting the same range again.' });
  }
  async function useExtract(url, operation, requirePlatform, clipSpec, background = false) {
    let video;
    try {
      video = publicVideo(url);
      if (requirePlatform && video.platform !== requirePlatform) throw new Error('Unsupported platform for this tool.');
    } catch {
      return failure('invalid_url', 'Use a public HTTPS video link on the matching tool.');
    }
    const windowsYoutubeClip = clipSpec && process.platform === 'win32' && video.platform === 'youtube';
    const authorizationVersion = clipSpec ? clipAuthorization(video.canonical) : undefined;
    const hit = clipSpec && clips.find(video.canonical, clipSpec, authorizationVersion,
      response => admitCachedClip(response, clipSpec.budget));
    if (hit) {
      if (!hit.response && background) return hit.work;
      if (!hit.response) return clipInProgress(clipSpec);
      const data = JSON.parse(hit.response.content[0].text);
      if (hit.response.isError && isVideoAuthorizationStatus(data.status)) {
        reportAuthorizationRequired(url, video.canonical);
      }
      return replayClip(hit.response);
    }
    if (extractActive) return failure('busy', 'Another extraction is running. Try again shortly.');
    extractActive = true;
    const controller = new AbortController();
    const work = (async () => {
      const dir = await createVideoWorkspace('chatgpt-public-video-');
      try {
        controller.signal.throwIfAborted();
        const response = await operation(video, dir, controller.signal);
        if (response.isError && response.content?.[0]?.type === 'text' &&
            isVideoAuthorizationStatus(JSON.parse(response.content[0].text).status)) {
          reportAuthorizationRequired(url, video.canonical);
        }
        return response;
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 4 }).catch(error => {
          if (!windowsYoutubeClip) throw error;
        });
      }
    })().catch(() => failure('extractor_failed', 'The local extractor could not complete the request.'))
      .finally(() => { extractActive = false; });
    const responseWork = clipSpec ? clips.track(video.canonical, clipSpec, work, authorizationVersion) : work;
    if (background) return responseWork;
    let timer;
    try {
      return await Promise.race([responseWork, new Promise(resolve => {
        timer = setTimeout(() => {
          if (windowsYoutubeClip) return resolve(clipInProgress(clipSpec));
          resolve(failure('timeout', 'The local analysis exceeded the web request time limit.'));
          controller.abort();
        }, windowsYoutubeClip ? 28_000 : 95_000);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  const linkedMetadata = new Map();
  const taskRefreshes = new WeakMap();

  function invalidateMetadata(canonical, info) {
    if (linkedMetadata.get(canonical)?.info === info) linkedMetadata.delete(canonical);
  }

  async function readMetadata(canonical, platform, _directory, signal) {
    if (signal?.aborted) return { status: 'cancelled' };
    if (platform === 'youtube' && readYoutubeMetadata) return readYoutubeMetadata(canonical, { signal });
    const now = Date.now();
    const authorizationVersion = siteAuthorizationVersion(canonical);
    let entry = linkedMetadata.get(canonical);
    if (entry?.expires > now && entry.authorizationVersion === authorizationVersion && !entry.controller.signal.aborted) {
      if (entry.info) return entry.info;
    } else {
      entry = undefined;
    }
    if (!entry) {
      entry = { authorizationVersion, expires: now + 180_000, controller: new AbortController(), readers: 0 };
      linkedMetadata.delete(canonical);
      if (linkedMetadata.size === 24) linkedMetadata.delete(linkedMetadata.keys().next().value);
      linkedMetadata.set(canonical, entry);
      entry.work = Promise.resolve().then(() => readLinkedMetadata(canonical, { signal: entry.controller.signal }))
        .then(info => {
          if (info.status === 'ok') entry.info = info;
          return info;
        }).finally(() => {
          delete entry.work;
          if (!entry.info && linkedMetadata.get(canonical) === entry) linkedMetadata.delete(canonical);
        });
    }
    entry.readers++;
    try {
      if (!signal) return await entry.work;
      return await Promise.race([entry.work, aborted(signal, entry.work).then(() => ({ status: 'cancelled' }))]);
    } finally {
      if (--entry.readers === 0 && entry.work) entry.controller.abort();
    }
  }

  async function withMetadataRecovery(canonical, platform, metadata, signal, download) {
    if (!metadata) return download(metadata, false);
    // A lower-resolution prepare gets a copy of the original job. All prepares,
    // and all segments of a ranged job, share the same cancellation signal.
    const previous = taskRefreshes.get(signal);
    if (previous?.terminal) return previous.terminal;
    const info = previous?.rejected === metadata ? await previous.fresh : metadata;
    if (signal.aborted) return { status: 'cancelled' };
    if (info.status !== 'ok') return info;
    const result = await download(info, Boolean(previous));
    if (result.status === 'ok' && result.audioSourceFailure === 'media_rejected') invalidateMetadata(canonical, info);
    if (result.status !== 'media_rejected' || !result.directMediaRejected) return result;
    invalidateMetadata(canonical, info);
    if (signal.aborted) return { status: 'cancelled' };
    if (taskRefreshes.has(signal)) {
      taskRefreshes.get(signal).terminal = result;
      return result;
    }
    const fresh = readMetadata(canonical, platform, undefined, signal);
    const recovery = { rejected: info, fresh };
    taskRefreshes.set(signal, recovery);
    const updated = await fresh;
    if (signal.aborted) return { status: 'cancelled' };
    if (updated.status !== 'ok') {
      recovery.terminal = updated.status === 'unsupported' ? result : updated;
      return recovery.terminal;
    }
    const sources = ['media', 'allFrameMedia', 'fullSourceCandidates', 'progressiveVideo', 'youtubeProgressive', 'audioFrameMedia', 'audioAlternates',
      'videoSourceFormat', 'videoSourceAudioFormat', 'audioSourceFormat', 'youtubeDownload'];
    if (sources.every(key => isDeepStrictEqual(info[key], updated[key]))) {
      invalidateMetadata(canonical, updated);
      recovery.terminal = result;
      return result;
    }
    const retry = await download(updated, true);
    if (retry.status === 'ok' && retry.audioSourceFailure === 'media_rejected') invalidateMetadata(canonical, updated);
    if (retry.status === 'media_rejected' && retry.directMediaRejected) {
      invalidateMetadata(canonical, updated);
      recovery.terminal = retry;
    }
    if (retry.status === 'unsupported') {
      recovery.terminal = result;
      return result;
    }
    return retry;
  }

  async function getVideoInfo({ url }, requirePlatform) {
    return useExtract(url, async ({ canonical, platform, part }, directory, signal) => {
      const info = await readMetadata(canonical, platform, directory, signal);
      if (info.status !== 'ok') return extractFailure(info.status);
      const mediaType = info.mediaType ?? (info.hasVideo === false && info.hasAudio === true ? 'audio' : 'video');
      const hasVideo = info.hasVideo ?? (mediaType === 'video');
      const hasAudio = info.hasAudio ?? (mediaType === 'audio' ? true : undefined);
      return result({ url: canonical, platform, part, title: info.title, channel: info.creator, mediaType,
        hasVideo, ...(typeof hasAudio === 'boolean' && { hasAudio }),
        durationSeconds: info.duration, chapters: (info.chapters ?? []).slice(0, 30), descriptionPreview: info.descriptionPreview,
        ...(mediaType === 'audio' ? { availableResolutions: [] }
          : process.platform === 'win32' && { availableResolutions: info.availableResolutions ?? [] }) });
    }, requirePlatform);
  }

  function registerInfoTool(name, description, platform) {
    server.registerTool(name, { description, inputSchema: { url: urlField }, annotations: readonly },
      args => getVideoInfo(args, platform));
  }

  const resolutionDescription = process.platform === 'win32' ? ' and the available whole-video resolutions' : '';
  registerInfoTool('get_video_info', `Get the media type, known hasVideo and hasAudio flags, title, creator, runtime, chapters${resolutionDescription} of a public HTTPS video or audio URL.`);
  registerInfoTool('get_youtube_video_info', `Get a public YouTube video's known track flags, title, channel, runtime, chapters${resolutionDescription}.`, 'youtube');

  if (process.platform === 'win32') {
    server.registerTool('get_site_authorization_status', {
      description: 'Check whether the Windows video monitor has valid, non-expired cookies saved for the site of this public HTTPS video URL.',
      inputSchema: { url: urlField },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, ({ url }) => {
      try {
        const normalized = publicHttpsUrl(url).href;
        return result({ url: normalized, ...siteAuthorizationStatus(publicVideo(normalized).canonical) });
      } catch {
        return failure('invalid_url', 'Use a public HTTPS video link.');
      }
    });
  }

  const clipInput = {
    url: urlField, startSeconds: z.number().nonnegative(), endSeconds: z.number().nonnegative(),
    frames: z.number().int().min(1).max(4).default(3),
    transcript: z.boolean().default(true),
    ...(process.platform === 'win32' && {
      maxHeight: z.number().int().min(2).max(16_384).optional().describe('The selected maximum video height.'),
    }),
  };
  async function labelFrameTimestamp(filename, seconds, quality, maxDimension, maxImageWidth = maxDimension) {
    const milliseconds = Math.round(Math.max(0, seconds) * 1000);
    const whole = Math.floor(milliseconds / 1000);
    const clock = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
      .map(value => String(value).padStart(2, '0')).join(':');
    const stamp = clock + '.' + String(milliseconds % 1000).padStart(3, '0');
    const text = Buffer.from(`<svg width="${TIMESTAMP_LABEL_WIDTH}" height="${TIMESTAMP_BAR_HEIGHT}" xmlns="http://www.w3.org/2000/svg"><text x="6" y="16" font-family="monospace" font-size="15" fill="white">${stamp}</text></svg>`);
    const sharp = loadSharp();
    const source = sharp(filename);
    const frame = sharp(await source.resize({
      width: Math.min(maxDimension, maxImageWidth), height: maxDimension - TIMESTAMP_BAR_HEIGHT,
      fit: 'inside', withoutEnlargement: true,
    }).png().toBuffer());
    const { width } = await frame.metadata();
    // Keep the label in a separate gutter so it cannot cover subtitles or image details.
    const framed = await frame.extend({ top: TIMESTAMP_BAR_HEIGHT, bottom: 0, left: 0,
      right: Math.max(0, TIMESTAMP_LABEL_WIDTH - width), background: '#101418' })
      .png().toBuffer();
    return sharp(framed).composite([{ input: text, left: 0, top: 0 }]).jpeg({ quality })
      .toBuffer({ resolveWithObject: true });
  }

  async function clipResponse(summary, timedFrames, archived, budget) {
    function fit(frames, requireSpeech = false) {
      if (!fitsClipImages(frames, budget)) return;
      const textLimit = budget.netMediaContextUnits - frames.reduce((used, frame) => used + frame.contextUnits, 0);
      if (textLimit < 0) return;
      const times = frames.map(frame => frame.seconds);
      const images = frames.map(frame => frame.block);
      for (let availableTokens = textLimit; ; availableTokens = Math.floor(availableTokens / 2)) {
        const evidence = transcriptDelivery.deliverForBudget(archived, { availableTokens });
        const { segments, jobId: _jobId, nextOffset: _nextOffset, ...transcript } = evidence;
        const hasSpeech = Boolean(segments?.length || transcript.summary);
        if (requireSpeech && !hasSpeech) return;
        const payload = {
          ...summary, frameTimes: times, transcriptStatus: transcript.status, transcript,
          ...(segments?.length && { segments }),
        };
        // Cache hits add the reuse flag. Admit only evidence that fits with it present.
        const replay = result({ ...payload, reused: true }, images);
        if (fitsClipReply(replay, frames, budget)) {
          const reply = result(payload, images);
          clipImageMetrics.set(reply, frames);
          return { reply, hasSpeech };
        }
        if (!availableTokens) return;
      }
    }

    const textOnly = fit([]);
    if (!textOnly) return extractFailure('tool_response_budget');
    let imageEncoded = false;
    let encoded = [];
    for (const [quality, maxImageWidth] of [[88], [70], [52], [38, 960], [38, 640], [38, 320]]) {
      encoded = [];
      for (const { filename, seconds } of timedFrames) {
        const image = await labelFrameTimestamp(filename, seconds, quality, budget.maxDimension, maxImageWidth).catch(() => null);
        if (!image) continue;
        imageEncoded = true;
        if (image.data.length > budget.maxImageBytes) continue;
        const { width, height } = image.info;
        encoded.push({ seconds, width, height, bytes: image.data.length,
          contextUnits: estimateImageContextUnits(width, height, budget.modelProfile),
          block: { type: 'image', mimeType: 'image/jpeg', data: image.data.toString('base64') } });
      }
      if (encoded.length && encoded.length === timedFrames.length) {
        const match = fit(encoded, textOnly.hasSpeech);
        if (match) return match.reply;
      }
    }
    for (let count = encoded.length; count > 0; count -= 1) {
      const chosen = count === 1 ? [encoded[0]] : Array.from({ length: count },
        (_, index) => encoded[Math.round(index * (encoded.length - 1) / (count - 1))]);
      const match = fit(chosen, textOnly.hasSpeech);
      if (match) return match.reply;
    }
    if (textOnly.hasSpeech) return textOnly.reply;
    if (imageEncoded) return extractFailure('tool_response_budget');
    return failure('no_clip_evidence', 'No frame or usable speech was extracted for this interval.');
  }

  async function analyzeVideoClip(args, requirePlatform, rangedJob) {
    const { url, startSeconds, endSeconds, frames, transcript, maxHeight } = args;
    if (endSeconds <= startSeconds || endSeconds - startSeconds > 45) {
      return failure('invalid_range', 'Choose a positive segment lasting up to 45 seconds.');
    }
    if (rangedJob) {
      while (extractActive) {
        if (rangedJob.controller?.signal?.aborted) return extractFailure('cancelled');
        await wait(250);
      }
    }
    const budget = clipDeliveryBudget();
    return useExtract(rangedJob?.originalUrl ?? url, async ({ canonical, platform, part }, directory, requestSignal) => {
      const windows = process.platform === 'win32';
      const windowsYoutube = windows && platform === 'youtube';
      // The segmented runner uses its job signal across the whole sequence.
      const signal = rangedJob?.controller?.signal ?? requestSignal;
      let metadata = await readMetadata(canonical, platform, directory, signal);
      if (metadata.status !== 'ok') return extractFailure(metadata.status);
      const range = await withMetadataRecovery(canonical, platform, metadata, signal, (info, allowSilentFallback) => {
        metadata = info;
        if (info.mediaType === 'audio') return { status: 'audio_use_full_analysis',
          message: 'Use start_video_frames for this audio-only source, then read the audio evidence.' };
        if (!Number.isFinite(info.duration) || info.duration <= 0) {
          return { status: 'unknown_duration', message: 'The video duration could not be verified.' };
        }
        if (endSeconds > info.duration) return { status: 'invalid_range', message: 'The end time must be within the video.' };
        if (((!windowsYoutube || !readYoutubeMetadata) && info.media?.length) ||
            info.fullSourceCandidates?.length || info.videoSourceFormat) {
          return fetchLinkedRange(info, directory, startSeconds, endSeconds, {
            ytDlp, canonical, maxHeight, signal, requireAudio: transcript && info.hasAudio === true, allowSilentFallback,
          });
        }
        if (windowsYoutube) return fetchYoutubeRange(ytDlp, canonical, directory, startSeconds, endSeconds, signal, maxHeight);
        return fetchVideoRange(ytDlp, canonical, directory, startSeconds, endSeconds, { maxHeight, signal });
      });
      if (range.status !== 'ok') {
        if (range.message) return failure(range.status, range.message);
        if (['media_rejected', 'range_unavailable', 'not_found', 'unsupported', 'invalid_media'].includes(range.status)) {
          invalidateMetadata(canonical, metadata);
        }
        return extractFailure(range.status);
      }
      const clipDurationMs = Math.round((endSeconds - startSeconds) * 1000);
      const onlineSubtitles = metadata.subtitleMetadata;
      if (signal.aborted) return extractFailure('cancelled');
      const clipSource = { path: range.path, hasAudio: range.hasAudio, audioSourceFailure: range.audioSourceFailure, subtitlePath: range.subtitlePath,
        subtitleClipStartMs: Math.round(startSeconds * 1000), inspectEmbeddedSubtitles: !range.subtitleMetadata,
        subtitleMetadata: { ...onlineSubtitles, ...range.subtitleMetadata, durationMs: clipDurationMs,
          remoteDurationMs: onlineSubtitles?.durationMs, audioLanguage: onlineSubtitles?.audioLanguage ?? range.subtitleMetadata?.audioLanguage } };
      const [analysis, sharedTranscript] = await Promise.all([
        analyzeOneVideo({ pathOrUrl: range.path, frames: 'even', maxFrames: frames, transcript: !windows && transcript && !range.audioSourceFailure },
          directory, undefined, false).catch(() => ({ status: 'extractor_failed' })),
        windows && transcript
          ? transcribeClip(clipSource, directory, signal)
            .catch(() => ({ status: 'failed', reason: 'audio_processing_failed' }))
          : undefined,
      ]);
      if (signal.aborted) return extractFailure('cancelled');
      if (analysis.status !== 'ok' && sharedTranscript?.status !== 'ready') return extractFailure(analysis.status);
      const manifest = analysis.status === 'ok'
        ? JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) : { frames: [] };
      const timedFrames = [];
      const root = await realpath(directory);
      for (const frame of manifest.frames.slice(0, frames)) {
        if (typeof frame.image !== 'string' || !/\.jpe?g$/i.test(frame.image)) continue;
        const filename = await realpath(join(directory, basename(frame.image)));
        const name = relative(root, filename);
        if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) continue;
        if ((await stat(filename)).size > (windows ? 16 * 1024 * 1024 : MAX_IMAGE_BYTES)) continue;
        const seconds = startSeconds + frame.timestamp;
        if (!Number.isFinite(seconds) || (windows && (seconds < startSeconds || seconds >= endSeconds))) continue;
        timedFrames.push({ filename, seconds: windows ? seconds : Number(seconds.toFixed(3)) });
      }
      const speech = analysis.transcript ?? (analysis.transcriptPath
        ? await readFile(join(directory, 'transcript.json'), 'utf8').then(JSON.parse).catch(() => null) : null);
      const rawSpeech = speech?.segments?.length
        ? { status: 'ready', source: speech.source, language: speech.language,
          segments: speech.segments.map(({ start, end, text, confidence }) => ({ startSeconds: start, endSeconds: end, text, confidence })) }
        : { status: transcript ? 'unavailable' : 'disabled', reason: transcript ? range.audioSourceFailure ?? 'speech_transcript_unavailable' : undefined };
      const clipSpeech = sharedTranscript ?? (transcript
        ? await mergeTranscriptWithSubtitles(rawSpeech, clipSource, directory, signal) : rawSpeech);
      const timedSpeech = transcriptAtMediaOffset(clipSpeech, startSeconds, endSeconds, windows);
      const archived = await transcriptDelivery.archive(randomUUID(), timedSpeech);
      const sourceTitle = windows || platform === 'web' ? metadata.title ?? analysis.title : analysis.title;
      return clipResponse({
        url: canonical, platform, part, title: rangedJob?.title || sourceTitle, startSeconds, endSeconds,
        ...(range.audioSourceFailure && { audioSourceFailure: range.audioSourceFailure }),
        transcriptSource: timedSpeech.source, transcriptLanguage: timedSpeech.language,
      }, timedFrames, archived, budget);
    }, requirePlatform, { startSeconds, endSeconds, frames, transcript, maxHeight, budget, deliveryKey: JSON.stringify(budget) },
      Boolean(rangedJob));
  }

  function registerClipTool(name, platforms, platform) {
    const durationCheck = process.platform === 'win32' ? '' :
      'Check video duration first. For sources over 60 minutes, ask the user in plain chat and wait for explicit consent before calling. ';
    server.registerTool(name, {
      description: `${chooseReading} Use this tool for a short video-only keyframe request or size-limit fallback. Return up to four visual frames and optional timestamped speech from a public ${platforms} video. ` +
        `Choose up to 45 seconds. ${durationCheck}Exact requests reuse existing evidence.`,
      inputSchema: clipInput, annotations: readonly,
    }, args => analyzeVideoClip(args, platform));
  }

  registerClipTool('analyze_video_clip', 'HTTPS');
  registerClipTool('analyze_youtube_clip', 'YouTube', 'youtube');

  server.registerTool('get_video_clip_progress', {
    description: 'List recent completed, running and failed clip requests for a public video. Call after whole-video failure and choose only missing relevant ranges.',
    inputSchema: { url: urlField },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ url }) => {
    try {
      const { canonical } = publicVideo(url);
      return result({ url: canonical, clips: clips.progress(canonical, clipAuthorization(canonical)) });
    } catch {
      return failure('invalid_url', 'Use a public HTTPS video link.');
    }
  });

  return {
    useExtract, readMetadata, withMetadataRecovery, analyzeVideoClip,
    completedClips: url => {
      const budget = clipDeliveryBudget();
      return clips.completed(url, JSON.stringify(budget), response => admitCachedClip(response, budget),
        clipAuthorization(url));
    },
    monitorJobs: () => extractActive ? [{ id: 'extract', title: '视频请求', stage: 'source_preparation' }] : [],
  };
}
