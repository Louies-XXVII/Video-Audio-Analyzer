import { randomUUID } from 'node:crypto';
import { rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadLinkedMedia, downloadNativeSource, downloadYoutubeSource, inspectLinkedTracks, nativeFormatAtHeight,
  resolveLinkedVideo, selectYoutubeFrameMedia } from './linked-video.mjs';
import { isVideoAuthorizationStatus } from './video-authorization-alerts.mjs';
import { localVideoInputArgs } from './windows-runtime.mjs';

const denoPath = fileURLToPath(new URL('../deno-2.9.8/deno.exe', import.meta.url));
const bytesReservedForWorkspace = 1024 ** 3;
const sourceTimeoutMs = 300_000;
const retryableSourceFailures = new Set(['range_timeout', 'source_download_failed']);
const rejectedVariants = new Set(['unsupported', 'invalid_media', 'not_found']);
const missingAudio = 'source_audio_missing';

function isTerminalAccessFailure(status) {
  return isVideoAuthorizationStatus(status) || status === 'rate_limited';
}

function isDirectRejection(source) {
  return source.status === 'media_rejected' && source.directMediaRejected === true;
}

async function discardSource(source) {
  await source?.cleanup?.().catch(() => {});
  await Promise.allSettled([source?.path, source?.audioPath].filter(Boolean).map(path => rm(path, { force: true })));
}

export async function prepareFrameSource({ ytDlp, url, platform, metadata, maxHeight, excludedSourceIdentities, includeSpectrogram,
  analysisScope, requestedAnalysisScope, allowSilentFallback = false },
  directory, signal = new AbortController().signal) {
  if (signal.aborted) return { status: 'cancelled' };
  const options = { signal, ...(platform === 'youtube' && process.platform === 'win32' ? { denoPath } : {}) };
  const resolved = metadata?.allFrameMedia?.length || metadata?.audioSourceFormat ||
      metadata?.youtubeDownload || metadata?.videoSourceFormat || metadata?.fullSourceCandidates?.length
    ? metadata : await resolveLinkedVideo(ytDlp, url, options);
  if (signal.aborted) return { status: 'cancelled' };
  if (resolved.status !== 'ok') return { status: resolved.status };
  const requirePicture = requestedAnalysisScope === 'video';
  if (requirePicture && resolved.mediaType === 'audio') return { status: 'analysis_scope_unavailable' };
  const audioOnly = analysisScope === 'audio' || resolved.mediaType === 'audio';
  const verifyAudio = includeSpectrogram === true || analysisScope === 'both' || audioOnly;
  const requireAudio = verifyAudio && resolved.hasAudio === true;
  const candidates = resolved.fullSourceCandidates ?? [];
  const sourceHeightRequested = maxHeight ?? candidates.find(candidate => candidate.height > 0)?.height;
  let higherSourceFailure;
  const companionAttempts = new Set();
  const downloadOptions = { ytDlp, url, directory, audioAlternates: resolved.audioAlternates,
    verifyAudio, requirePicture, keepPictureOnAudioFailure: requireAudio, companionAttempts };
  const download = options => downloadWithinDeadline({ ...downloadOptions, ...options }, signal);
  const audioOptions = { mediaType: 'audio', audioAlternates: [] };
  const audioFormats = new Map([
    ...(resolved.audioFrameMedia ?? []),
    ...(resolved.mediaType === 'audio' ? resolved.allFrameMedia ?? [] : []),
    ...(resolved.audioAlternates ?? []),
  ].map(format => [format.url, format]));
  let silentFallback;
  let separateAudioWork;
  let separateAudioFailure;
  let rejectedAudio;

  async function downloadSeparateAudio(verifyTrack) {
    let failed = { status: 'unsupported' };
    for (const options of [
      ...[...audioFormats.values()].filter(format => !companionAttempts.has(format.url)).map(format => ({ media: [format] })),
      ...(resolved.audioSourceFormat ? [{ nativeFormat: resolved.audioSourceFormat }] : []),
    ]) {
      const source = await download({ ...audioOptions, ...options });
      if (source.status === 'ok') {
        if (source.hasAudio === true || (!verifyTrack && source.hasAudio !== false)) return source;
        if (options.media) companionAttempts.add(options.media[0].url);
        if (source.hasAudio === false) {
          failed = { status: missingAudio };
          if (resolved.mediaType === 'audio') silentFallback ??= source;
        }
        if (source !== silentFallback) await discardSource(source);
        continue;
      }
      if (options.media) companionAttempts.add(options.media[0].url);
      if (!canTryAnother(source, isDirectRejection(failed)) && source.status !== 'unsupported' &&
          source.status !== 'not_found' && !(verifyTrack && rejectedVariants.has(source.status))) return source;
      if (isDirectRejection(source) ||
          (source.status !== 'unsupported' && failed.status !== missingAudio && !isDirectRejection(failed))) {
        failed = source;
      }
    }
    return failed;
  }

  async function admit(source) {
    if (source.status !== 'ok') return source;
    if (requirePicture && source.hasVideo === false) {
      await discardSource(source);
      return { status: 'analysis_scope_unavailable' };
    }
    if (!requireAudio || source.hasAudio === true) return source;
    if (source.audioDirectRejection) rejectedAudio = { status: 'media_rejected', directMediaRejected: true, audioDirectRejection: true };
    if (source.hasAudio !== false && !source.audioSourceFailure && !source.audioDirectRejection) return source;
    // Keep the best playable picture until the remaining sound candidates have been checked.
    if (!silentFallback || (!silentFallback.hasVideo && source.hasVideo)) {
      await discardSource(silentFallback);
      silentFallback = source;
    }
    if (source !== silentFallback) await discardSource(source);
    if (source.audioSourceFailure) return { status: source.audioSourceFailure };
    separateAudioWork ??= downloadSeparateAudio(true);
    const audio = await separateAudioWork;
    if (signal.aborted) {
      await discardSource(audio);
      return { status: 'cancelled' };
    }
    if (audio.status === 'ok') {
      const { audioSourceFailure: _previousFailure, audioDirectRejection: _oldRejection, ...picture } = silentFallback;
      return { ...picture, audioPath: audio.path, hasAudio: true,
        ...(audio.cleanup && { cleanup: async () => { await Promise.allSettled([picture.cleanup?.(), audio.cleanup()]); } }) };
    }
    if (isDirectRejection(audio)) rejectedAudio = { ...audio, audioDirectRejection: true };
    if (isTerminalAccessFailure(audio.status) || audio.explicitMediaDenial || audio.status === 'source_storage_limit') return audio;
    return rejectedAudio ?? { status: missingAudio };
  }

  async function finish(result) {
    if (signal.aborted || result.status === 'cancelled') {
      await discardSource(silentFallback);
      if (result.path !== silentFallback?.path) await discardSource(result);
      return { status: 'cancelled' };
    }
    if (result.status === 'ok') {
      if (silentFallback && result.path !== silentFallback.path) await discardSource(silentFallback);
      result = withLinkedSubtitles(result);
      if (audioOnly) return { ...result, ...(resolved.mediaType === 'audio' && { mediaType: result.mediaType ?? 'audio' }),
        availableResolutions: [], inputArgs: localVideoInputArgs({ audio: true }) };
      return addDowngrade(result);
    }
    if (isTerminalAccessFailure(result.status) || result.explicitMediaDenial || result.status === 'source_storage_limit') {
      if (silentFallback?.hasVideo && !audioOnly && isTerminalAccessFailure(result.status)) {
        const { hasAudio: _missingFromThisRendition, ...picture } = silentFallback;
        return addDowngrade(withLinkedSubtitles({ ...picture, audioSourceFailure: result.status }));
      }
      await discardSource(silentFallback);
      return result;
    }
    if (rejectedAudio) {
      if (allowSilentFallback && !audioOnly && silentFallback?.hasVideo === true && silentFallback.hasAudio === false) {
        const { audioDirectRejection: _oldRejection, ...picture } = silentFallback;
        return addDowngrade(withLinkedSubtitles({ ...picture, audioSourceFailure: rejectedAudio.status }));
      }
      await discardSource(silentFallback);
      return rejectedAudio;
    }
    return silentFallback ? addDowngrade(withLinkedSubtitles(silentFallback)) : result.status === 'unsupported' && separateAudioFailure
      ? separateAudioFailure : result;
  }

  function withLinkedSubtitles(result) {
    const linked = resolved.subtitleMetadata;
    if (!linked) return result;
    const embedded = result.subtitleMetadata;
    return { ...result, subtitleMetadata: { ...linked, ...embedded, remoteDurationMs: linked.durationMs,
      durationMs: embedded?.durationMs ?? linked.durationMs, audioLanguage: linked.audioLanguage ?? embedded?.audioLanguage } };
  }

  function addDowngrade(result) {
    if (analysisScope === 'audio' || !Number.isInteger(sourceHeightRequested) ||
        !Number.isInteger(result.sourceHeightUsed) || result.sourceHeightUsed >= sourceHeightRequested) return result;
    return { ...result, sourceHeightRequested,
      sourceDowngradeReason: higherSourceFailure ?? 'source_resolution_unavailable' };
  }

  function canTryAnother(result, recoveringDirectRejection = false) {
    const { status } = result;
    if (isTerminalAccessFailure(status) || result.explicitMediaDenial) return false;
    return status === missingAudio || retryableSourceFailures.has(status) ||
      isDirectRejection(result) || (audioOnly && status === 'not_found') ||
      (recoveringDirectRejection && rejectedVariants.has(status)) ||
      (silentFallback && rejectedVariants.has(status));
  }

  if (audioOnly) {
    separateAudioWork = downloadSeparateAudio(false);
    const source = await separateAudioWork;
    const hasMuxedFallback = resolved.mediaType !== 'audio' || Boolean(candidates.length ||
      resolved.videoSourceFormat || resolved.videoSourceAudioFormat || resolved.youtubeDownload);
    if (source.status === 'ok' || !hasMuxedFallback || (!canTryAnother(source) && source.status !== 'unsupported')) {
      return finish(source);
    }
    separateAudioFailure = source;
    // A muxed stream also supports audio-only processing when a separate audio rendition fails.
  }
  const availableResolutions = resolved.availableResolutions ?? candidates.map(({ height }) => height);
  if (!candidates.length) {
    const youtube = platform === 'youtube' && process.platform === 'win32';
    const media = resolved.mediaType === 'audio' ? []
      : youtube ? selectYoutubeFrameMedia(resolved, maxHeight ?? Infinity) : resolved.allFrameMedia;
    const verifyHeight = Number.isInteger(sourceHeightRequested) && !Number.isInteger(media?.[0]?.height);
    const nativeFormat = (audioOnly && resolved.videoSourceAudioFormat) || resolved.videoSourceFormat;
    const attempt = await download({ media, nativeFormat,
      youtubeFallback: youtube && !media.length, maxHeight, verifyHeight, requireAudio: audioOnly,
    });
    const describe = (source, format = media?.[0]) => source.status === 'ok'
      ? { ...source, availableResolutions, sourceHeightUsed: source.sourceHeightUsed ?? format?.height ?? null } : source;
    let result = await admit(describe(attempt));
    let rejection = isDirectRejection(result) ? result : undefined;
    const tried = new Set([media?.[0]?.url]);
    for (const format of resolved.progressiveVideo ?? []) {
      if (!canTryAnother(result, Boolean(rejection)) || signal.aborted) break;
      if (tried.has(format.url) || format.height > (maxHeight ?? Infinity)) continue;
      tried.add(format.url);
      const audio = resolved.audioFrameMedia?.[0];
      const tracks = format.acodec === 'none' && audio ? [format, audio] : [format];
      result = await admit(describe(await download({ media: tracks, verifyHeight, requireAudio: audioOnly }), format));
      if (isDirectRejection(result)) rejection = result;
    }
    if (signal.aborted) return finish({ status: 'cancelled' });
    if (!canTryAnother(result, Boolean(rejection)) || (!rejection && (!silentFallback || result.status !== missingAudio))) {
      return finish(result);
    }
    higherSourceFailure = rejection?.status ?? result.status;
    const requireRecoveredAudio = audioOnly || Boolean(silentFallback);
    const recovered = await download(youtube ? { youtubeFallback: true, maxHeight, requireAudio: requireRecoveredAudio, verifyHeight }
      : { nativeFormat: resolved.videoSourceAudioFormat ??
          nativeFormatAtHeight(media?.[0]?.height, { maxHeight, requireAudio: requireRecoveredAudio }), verifyHeight });
    const admitted = await admit(describe(recovered));
    return finish(rejection && canTryAnother(admitted, true) ? rejection : admitted);
  }

  const attempted = new Set(excludedSourceIdentities);
  let failure = separateAudioFailure ?? { status: 'unsupported' };
  let directRejection = isDirectRejection(failure) ? failure : undefined;
  const canContinue = result => canTryAnother(result, Boolean(directRejection)) ||
    (result.status === 'unsupported' && failure.status !== 'unsupported');
  function rememberFailure(result) {
    if (result.status !== 'unsupported') failure = result;
    if (isDirectRejection(result)) directRejection = result;
  }
  for (const candidate of candidates) {
    if (signal.aborted) return finish({ status: 'cancelled' });
    if (candidate.height > (maxHeight ?? Infinity)) continue;
    const progressive = candidate.kind === 'progressive';
    const stageResult = (result, identity) => admit(result.status === 'ok' ? {
      ...result, availableResolutions, sourceHeightUsed: result.sourceHeightUsed ?? candidate.height, sourceStreamIdentity: identity,
    } : result);
    const triedAtHeight = new Set();
    const failuresAtHeight = new Set();
    let directRejectedAtHeight = false;
    let retryNative = !progressive || Boolean(silentFallback);
    if (progressive) {
      for (const { media, identity } of [candidate, ...(candidate.alternates ?? [])]) {
        if (attempted.has(identity) || triedAtHeight.has(identity)) continue;
        const result = await stageResult(await download({ media }), identity);
        if (result.status === 'ok') return finish(result);
        if (!canContinue(result)) return finish(result);
        rememberFailure(result);
        directRejectedAtHeight ||= isDirectRejection(result);
        failuresAtHeight.add(result.status);
        triedAtHeight.add(identity);
        retryNative ||= Boolean(silentFallback) || directRejectedAtHeight || result.status === 'source_download_failed' ||
          (audioOnly && result.status === 'not_found');
        process.stderr.write(`[video-source] ${result.status}: source_preparation: ${candidate.height}p direct stream could not satisfy the request; checking other candidates.\n`);
      }
    }

    const nativeFormat = progressive ? candidate.fallbackFormat ?? candidate.nativeFormat ?? candidate.format : candidate.format;
    const audioFormat = progressive ? candidate.fallbackAudioFormat ?? candidate.audioFormat : candidate.audioFormat;
    const nativeIdentity = progressive ? candidate.fallbackIdentity ?? candidate.identity : candidate.identity;
    const nativeChoices = [{ format: nativeFormat, audioFormat, identity: nativeIdentity }, ...(candidate.nativeAlternates ?? [])];
    for (const { format, audioFormat: withAudio, identity } of nativeChoices) {
      if (!format || attempted.has(identity) || (!retryNative && (!triedAtHeight.size || triedAtHeight.has(identity)))) continue;
      if (progressive) {
        process.stderr.write(`[video-source] ${failure.status}: source_preparation: retrying ${candidate.height}p with yt-dlp.\n`);
      }
      const selected = (audioOnly || silentFallback) && withAudio ? withAudio : format;
      let result = await stageResult(await download({ nativeFormat: selected }), identity);
      if (silentFallback && result.status === missingAudio && withAudio && withAudio !== selected) {
        result = await stageResult(await download({ nativeFormat: withAudio }), identity);
      }
      if (result.status === 'ok') return finish(result);
      if (!canContinue(result)) return finish(result);
      rememberFailure(result);
      directRejectedAtHeight ||= isDirectRejection(result);
      failuresAtHeight.add(result.status);
      triedAtHeight.add(identity);
      process.stderr.write(`[video-source] ${result.status}: source_preparation: ${candidate.height}p native stream failed; checking other candidates.\n`);
    }
    const looseIdentity = 'native-height:' + candidate.height;
    const refreshForAudio = silentFallback && [...failuresAtHeight].some(reason =>
      reason === missingAudio || reason === 'source_download_failed' || rejectedVariants.has(reason));
    if ((directRejectedAtHeight || refreshForAudio || (failuresAtHeight.size === 1 && failuresAtHeight.has('source_download_failed'))) &&
        !attempted.has(looseIdentity)) {
      process.stderr.write(`[video-source] ${directRejectedAtHeight ? 'media_rejected' : 'source_download_failed'}: source_preparation: refreshing ${candidate.height}p without a pinned format ID.\n`);
      const result = await stageResult(await download({
        nativeFormat: nativeFormatAtHeight(candidate.height, { requireAudio: Boolean(silentFallback) }),
      }), looseIdentity);
      if (result.status === 'ok') return finish(result);
      if (!canContinue(result)) return finish(result);
      rememberFailure(result);
      triedAtHeight.add(looseIdentity);
    }
    for (const identity of triedAtHeight) attempted.add(identity);
    higherSourceFailure ??= failuresAtHeight.has(missingAudio) ? missingAudio : failuresAtHeight.values().next().value;
  }
  return finish(directRejection ?? failure);
}

async function verifyTracks(source, signal) {
  if (source.status !== 'ok') return source;
  const probe = path => inspectLinkedTracks(path, signal).catch(() => null);
  const [tracks, companion] = await Promise.all([probe(source.path), source.audioPath && probe(source.audioPath)]);
  if (signal.aborted) {
    await discardSource(source);
    return { status: 'cancelled' };
  }
  if (Number.isInteger(tracks?.videoHeight) && tracks.videoHeight > 0) {
    source = { ...source, sourceHeightUsed: tracks.videoHeight };
  }
  if (tracks?.subtitleMetadata) source = { ...source, subtitleMetadata: { ...tracks.subtitleMetadata,
    audioLanguage: companion?.subtitleMetadata?.audioLanguage ?? tracks.subtitleMetadata.audioLanguage } };
  if (companion?.hasAudio) {
    const hasVideo = tracks?.hasVideo ?? true;
    return { ...source, hasVideo, hasAudio: true, mediaType: hasVideo ? 'video' : 'audio' };
  }
  if (source.audioPath && (tracks || companion)) {
    const { audioPath, ...video } = source;
    await discardSource({ path: audioPath });
    source = video;
  }
  if (!tracks) return source;
  if (!tracks.hasVideo && !tracks.hasAudio) {
    await discardSource(source);
    return { status: 'invalid_media' };
  }
  const { hasAudio, hasVideo } = tracks;
  const { audioSourceFailure, audioDirectRejection, ...verified } = source;
  return { ...verified, hasAudio, hasVideo, mediaType: hasVideo ? 'video' : 'audio',
    ...(!hasAudio && audioSourceFailure && { audioSourceFailure }),
    ...(!hasAudio && audioDirectRejection && { audioDirectRejection }) };
}

async function downloadWithinDeadline(source, signal) {
  const deadline = AbortSignal.timeout(sourceTimeoutMs);
  const attempt = await downloadFrameSource({ ...source, signal: AbortSignal.any([signal, deadline]) });
  if (signal.aborted) return { status: 'cancelled' };
  if (deadline.aborted && attempt.status === 'cancelled') return { status: 'range_timeout' };
  return attempt;
}

async function downloadProgressiveTrack(formats, directory, maxBytes, signal, companionAttempts, url) {
  let failure;
  for (const format of formats) {
    if (companionAttempts?.has(format.url)) continue;
    const path = join(directory, 'frame-source-' + randomUUID() + '.' + format.ext);
    const result = await downloadLinkedMedia(format, path, maxBytes, signal, url);
    if (result.status === 'ok') return { ...result, path };
    companionAttempts?.add(format.url);
    if (isTerminalAccessFailure(result.status) || result.explicitMediaDenial) return result;
    if (isDirectRejection(result) || (companionAttempts && rejectedVariants.has(result.status))) {
      if (isDirectRejection(result)) failure = result;
      else failure ??= result;
      continue;
    }
    if (!retryableSourceFailures.has(result.status)) return result;
    if (!failure || (!isDirectRejection(failure) && result.status !== 'source_download_failed')) failure = result;
  }
  return failure ?? { status: 'unsupported' };
}

async function downloadFrameSource({ ytDlp, url, media, nativeFormat, youtubeFallback, maxHeight, directory, signal, mediaType,
  verifyAudio, verifyHeight, requirePicture, keepPictureOnAudioFailure, requireAudio, audioAlternates = [], companionAttempts }) {
  if (!media?.length && !nativeFormat && !youtubeFallback) return { status: 'unsupported' };
  const { bavail, bsize } = await statfs(directory);
  let bytesAvailable = bavail * bsize - bytesReservedForWorkspace;
  if (bytesAvailable <= 0) return { status: 'source_storage_limit' };
  const inspect = source => verifyAudio || verifyHeight || requirePicture ? verifyTracks(source, signal) : source;
  if (nativeFormat) return inspect(await downloadNativeSource(ytDlp, url, directory, bytesAvailable, signal, nativeFormat, { mediaType }));
  if (youtubeFallback) {
    return inspect(await downloadYoutubeSource(ytDlp, url, directory, bytesAvailable, signal, maxHeight, { requireAudio }));
  }

  const paths = [];
  let complete = false;
  let audioSourceFailure;
  let audioDirectRejection = false;
  try {
    for (const [index, format] of media.entries()) {
      const alternatives = index > 0 || mediaType === 'audio' ? audioAlternates : [];
      const downloaded = await downloadProgressiveTrack([format, ...alternatives], directory, bytesAvailable, signal,
        index > 0 && keepPictureOnAudioFailure ? companionAttempts : undefined, url);
      if (downloaded.status !== 'ok') {
        if (index === 0 || !keepPictureOnAudioFailure || signal.aborted || downloaded.explicitMediaDenial ||
            downloaded.status === 'source_storage_limit' || downloaded.status === 'cancelled') return downloaded;
        if (isTerminalAccessFailure(downloaded.status)) audioSourceFailure = downloaded.status;
        audioDirectRejection = isDirectRejection(downloaded);
        break;
      }
      paths.push(downloaded.path);
      bytesAvailable -= downloaded.bytes;
    }
    const [path, audioPath] = paths;
    complete = true;
    return inspect({ status: 'ok', path, ...(audioPath ? { audioPath } : {}),
      ...(audioSourceFailure && { audioSourceFailure }), ...(audioDirectRejection && { audioDirectRejection }) });
  } finally {
    if (!complete) await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => {})));
  }
}
