import { embeddedSubtitleTracks, normalizeSubtitleLanguage, probeSubtitleMetadata, readSubtitleTrack,
  selectSubtitleTrack } from './subtitle-source.mjs';
import { fuseSubtitleTranscript, needsSubtitleFusion, subtitleAlignmentCoverage } from './subtitle-fusion.mjs';

const MAX_TRACK_ATTEMPTS = 3;
const SUBTITLE_DEADLINE_MS = 18_000;

export function hasSubtitleCandidates(source) {
  const metadata = source.subtitleMetadata;
  return Boolean(metadata?.linkedTracks?.length || metadata?.streams?.length || source.inspectEmbeddedSubtitles);
}

export function discoverTranscriptSubtitles(source, directory, signal, probeMetadata = probeSubtitleMetadata) {
  if (!source.inspectEmbeddedSubtitles || source.subtitleMetadata?.streams !== undefined) return undefined;
  const active = AbortSignal.any([signal, AbortSignal.timeout(SUBTITLE_DEADLINE_MS)]);
  return Promise.resolve().then(() => probeMetadata(source.path, {
    directory, signal: active, inputArgs: source.inputArgs,
  })).catch(() => undefined);
}

export function transcriptAtMediaOffset(speech, startSeconds, endSeconds, clamp = true) {
  if (speech.status !== 'ready') return speech;
  const startMs = Math.round(startSeconds * 1000);
  const endMs = Math.round(endSeconds * 1000);
  function withOffset(record) {
    if (!record) return record;
    const segments = (record.segments ?? []).flatMap(segment => {
      const start = startSeconds + (clamp ? Math.max(0, segment.startSeconds) : segment.startSeconds);
      const end = startSeconds + segment.endSeconds;
      const through = clamp ? Math.min(endSeconds, end) : end;
      if (through <= start) return [];
      const words = segment.words?.map(word => {
        const wordStartMs = word.startMs + startMs;
        const wordEndMs = word.endMs + startMs;
        return { ...word, startMs: clamp ? Math.max(startMs, wordStartMs) : wordStartMs,
          endMs: clamp ? Math.min(endMs, wordEndMs) : wordEndMs };
      }).filter(word => !clamp || word.endMs > word.startMs);
      return [{ ...segment, startSeconds: start, endSeconds: through, ...(words && { words }) }];
    });
    const subtitleTrack = record.subtitleTrack && { ...record.subtitleTrack,
      cues: record.subtitleTrack.cues.map(cue => ({ ...cue, startMs: cue.startMs + startMs, endMs: cue.endMs + startMs })) };
    return { ...record, segments, ...(subtitleTrack && { subtitleTrack }) };
  }
  const { rawTranscript, fusedTranscript, ...display } = speech;
  return { ...withOffset(display), ...(rawTranscript && { rawTranscript: withOffset(rawTranscript) }),
    ...(fusedTranscript && { fusedTranscript: withOffset(fusedTranscript) }) };
}

function archivePair(raw, fused) {
  return { ...fused, rawTranscript: raw, fusedTranscript: fused };
}

function secondsSegment({ startMs, endMs, ...segment }) {
  return { startSeconds: startMs / 1000, endSeconds: endMs / 1000, ...segment };
}

function snapshotTrack(track, cues) {
  return { id: track.id, language: track.language, origin: track.origin, confidence: track.confidence,
    cues: cues.map(({ id, originalCueId, startMs, endMs, origStartMs, origEndMs, text }) =>
      ({ id, ...(originalCueId && { originalCueId }), startMs, endMs, origStartMs, origEndMs, text })) };
}

export async function mergeTranscriptWithSubtitles(raw, source, directory, signal, {
  durationMs = source.subtitleMetadata?.durationMs,
  requestedLanguage,
  readTrack = readSubtitleTrack,
  probeMetadata = probeSubtitleMetadata,
  subtitleDiscovery,
  timeoutMs = SUBTITLE_DEADLINE_MS,
} = {}) {
  signal.throwIfAborted();
  const original = (raw.segments ?? []).map((segment, index) => ({ ...segment, segmentId: segment.segmentId ?? `asr-${index}` }));
  const rawSnapshot = { ...raw, segments: original };
  const untouched = raw.status === 'ready' ? archivePair(rawSnapshot,
    { ...raw, segments: original.map(segment => ({ ...segment, source: 'asr' })) }) : raw;
  if (!hasSubtitleCandidates(source) || !needsSubtitleFusion({ segments: original, durationMs })) return untouched;

  const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let metadata = source.subtitleMetadata ?? {};
  try {
    if (source.inspectEmbeddedSubtitles && metadata.streams === undefined) {
      const embedded = subtitleDiscovery === undefined
        ? await probeMetadata(source.path, { directory, signal: active, inputArgs: source.inputArgs })
        : await subtitleDiscovery;
      active.throwIfAborted();
      metadata = { ...metadata, ...embedded, audioLanguage: metadata.audioLanguage ?? embedded?.audioLanguage };
    }
    const outputDuration = Number.isSafeInteger(durationMs) && durationMs > 0 ? durationMs : metadata.durationMs;
    if (!(outputDuration > 0)) return untouched;
    const selectedLanguage = normalizeSubtitleLanguage(requestedLanguage) ?? normalizeSubtitleLanguage(raw.language);
    const language = normalizeSubtitleLanguage(raw.language) ?? normalizeSubtitleLanguage(metadata.audioLanguage) ?? selectedLanguage;
    const baseLanguage = value => normalizeSubtitleLanguage(value)?.split('-')[0];
    const available = [...embeddedSubtitleTracks(metadata), ...(metadata.linkedTracks ?? [])].filter(track =>
      !language || !baseLanguage(track.language) || baseLanguage(track.language) === baseLanguage(language));
    const preferred = { language: selectedLanguage, audioLanguage: metadata.audioLanguage };
    const enoughAnchors = original.filter(segment => !['low', 'very_low'].includes(segment.confidence)).length >= 3;
    let best;
    for (let attempt = 0; attempt < MAX_TRACK_ATTEMPTS && available.length; attempt++) {
      signal.throwIfAborted();
      if (active.aborted) break;
      const candidate = selectSubtitleTrack(available, preferred);
      if (!candidate) break;
      const candidateIndex = available.findIndex(track => track.id === candidate.id && track.origin === candidate.origin);
      if (candidateIndex < 0) break;
      available.splice(candidateIndex, 1);
      if (best && (!enoughAnchors || best.track.confidence !== candidate.confidence ||
          baseLanguage(best.track.language) !== baseLanguage(candidate.language))) break;
      const remote = candidate.origin !== 'embedded';
      const clipStart = remote ? source.subtitleClipStartMs ?? 0 : 0;
      const trackDuration = remote ? metadata.remoteDurationMs ?? outputDuration + clipStart : outputDuration;
      const originSeconds = remote && source.subtitleClipStartMs !== undefined
        ? metadata.remoteOriginSeconds ?? 0 : metadata.originSeconds;
      const track = await readTrack({ track: candidate, path: source.subtitlePath ?? source.path, directory, signal: active,
        durationMs: trackDuration, originSeconds, inputArgs: source.inputArgs, loadRemote: metadata.loadRemote }).catch(() => undefined);
      signal.throwIfAborted();
      if (active.aborted) break;
      if (!track?.cues?.length) continue;
      const cues = track.cues.filter(cue => cue.endMs > clipStart && cue.startMs < clipStart + outputDuration && cue.endMs > cue.startMs)
        .map(cue => ({ ...cue, origin: track.origin, confidence: track.confidence, language: track.language,
          startMs: Math.max(0, cue.startMs - clipStart), endMs: Math.min(outputDuration, cue.endMs - clipStart) }));
      if (!cues.length) continue;
      const subtitleLanguage = normalizeSubtitleLanguage(track.language);
      const asrLanguage = language ?? (original.length === 0 && track.confidence === 'high' ? subtitleLanguage : undefined);
      const agreement = enoughAnchors ? subtitleAlignmentCoverage(original, cues, { language: asrLanguage, subtitleLanguage }) : 0;
      if (!best || agreement > best.agreement) best = { track, cues, subtitleLanguage, asrLanguage, agreement };
      if (agreement === 1) break;
    }
    if (!best) return untouched;
    const { track, cues, subtitleLanguage, asrLanguage } = best;
    const { segments } = fuseSubtitleTranscript({ segments: original, cues, durationMs: outputDuration,
      language: asrLanguage, subtitleLanguage, speechActivity: raw.speechActivity ?? source.speechActivity,
      asrUnavailable: raw.status !== 'ready' || !original.length });
    if (!segments.some(segment => segment.source === 'subtitle')) return untouched;
    const hasAsr = segments.some(segment => segment.source === 'asr');
    const fused = { status: 'ready', source: hasAsr ? raw.source : 'subtitle', language: raw.language ?? track.language,
      segments: segments.map(secondsSegment), subtitleTrack: snapshotTrack(track, cues) };
    return archivePair(rawSnapshot, fused);
  } catch {
    signal.throwIfAborted();
    return untouched;
  }
}
