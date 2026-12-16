import { resolve } from 'node:path';
import { probe, probeAudioFirstPacket } from './audio-dsp/audio.js';
import { analyzeWithJs } from './audio-analysis-js.mjs';
import { analyzeWithRust } from './audio-analyzer-rs.mjs';
import { inspectAudioForAnalysis } from './audio-preflight.mjs';
import { skippedAudioAnalysis } from './audio-track-status.mjs';
import { countTranscriptPayload, estimateTranscriptTokens } from './transcript-delivery.mjs';

const DETAIL_SERIES = {
  rhythm: ['beats', 'onsetTimes'],
  melody: ['contour'],
  structure: ['boundaries'],
  loudness: ['rmsDbfs'],
};

const CHANGE_SCALES = {
  rmsDbfs: 6, db: 6, energyDb: 6, energy: 0.2, bpm: 12,
  centroidHz: 450, centroid: 450, bandwidthHz: 450, rolloffHz: 600,
  stereoWidth: 0.2, phaseCorrelation: 0.2, flatness: 0.2, percussiveRatio: 0.2,
};

export function mergeAudioAnalysis(js, rust) {
  if (!js && !rust) return { status: 'unavailable' };
  const { loudness: jsLoudness, windowSummaries: _windowSummaries, arrangementWindows: _arrangementWindows, ...jsDetails } = js ?? {};
  const { loudness: rustLoudness, ...rustDetails } = rust ?? {};
  const loudness = rustLoudness
    ? { ...rustLoudness, ...(jsLoudness?.rmsDbfs ? { rmsDbfs: jsLoudness.rmsDbfs } : {}) } : jsLoudness;
  const speechSeconds = js?.content?.timeByKind?.speech ?? 0;
  const analyzedSeconds = js?.analyzedSeconds ?? js?.durationSeconds ?? 0;
  const harmonicMusic = js?.content?.kind === 'unclear' && rust?.hpss?.harmonicRatio >= 0.55 &&
    js.tonality?.confidence >= 0.4 && speechSeconds < analyzedSeconds * 0.15;
  const bestCoverage = js?.coverage?.complete ? js : rust?.coverage?.complete ? rust :
    (js?.analyzedSeconds ?? 0) >= (rust?.analyzedSeconds ?? 0) ? js ?? rust : rust;
  return {
    status: 'ready',
    engines: [...(js ? ['dsh-better-ears'] : []), ...(rust ? ['audio-analyzer-rs'] : [])],
    ...jsDetails,
    ...rustDetails,
    ...(harmonicMusic && { content: { ...js.content, kind: 'music' } }),
    ...(loudness && { loudness }),
    ...(rust?.coverage?.complete === false && { rustCoverage: rust.coverage }),
    durationSeconds: bestCoverage?.durationSeconds,
    analyzedSeconds: bestCoverage?.analyzedSeconds,
    truncated: bestCoverage?.truncated,
    coverage: bestCoverage?.coverage,
    ...((js?.compacted || rust?.compacted) && { compacted: true }),
  };
}

function evenlySpaced(series, fraction) {
  const length = Math.ceil(series.length * fraction);
  if (length >= series.length) return series;
  if (length < 2) return length ? [series[Math.floor(series.length / 2)]] : [];
  return Array.from({ length }, (_, index) => series[Math.round(index * (series.length - 1) / (length - 1))]);
}

function pointChange(previous, current) {
  let score = 0;
  for (const [field, scale] of Object.entries(CHANGE_SCALES)) {
    if (Number.isFinite(previous?.[field]) && Number.isFinite(current?.[field])) {
      score = Math.max(score, Math.abs(current[field] - previous[field]) / scale);
    }
  }
  if (previous?.hz > 0 && current?.hz > 0) {
    score = Math.max(score, Math.abs(Math.log2(current.hz / previous.hz)) * 4);
  }
  if (['key', 'chord', 'label'].some(field =>
    previous?.[field] != null && current?.[field] != null && current[field] !== previous[field])) score += 4;
  return score;
}

function lowerBound(values, target) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function detailSampleProfile(series, structure, kind) {
  const rhythmic = kind === 'beats' || kind === 'onsetTimes';
  const rawTimes = series.map(point => rhythmic ? point : point?.t ?? point?.timeSeconds ?? point?.time);
  const times = rawTimes.every((time, index) => Number.isFinite(time) && (!index || rawTimes[index - 1] <= time))
    ? rawTimes : null;
  const scores = series.map((point, index) => {
    if (kind === 'boundaries') return Math.max(0, point?.strength ?? 0);
    if (!index) return 0;
    if (!rhythmic) return typeof point === 'number' && typeof series[index - 1] === 'number'
      ? Math.abs(point - series[index - 1]) : pointChange(series[index - 1], point);
    if (index < 2 || !times) return 0;
    const previousGap = point > series[index - 1] ? series[index - 1] - series[index - 2] : 0;
    const nextGap = point - series[index - 1];
    return previousGap > 0 && nextGap > 0 ? Math.abs(Math.log2(nextGap / previousGap)) * 2 : 0;
  });
  if (times && kind !== 'boundaries') {
    function mark(time, score) {
      if (!Number.isFinite(time) || time <= times[0] || time >= times.at(-1)) return;
      const index = lowerBound(times, time);
      scores[index] = Math.max(scores[index], score);
    }
    for (const section of structure?.sections ?? []) {
      mark(section.start, 2.5);
      mark(section.end, 2.5);
    }
    for (const boundary of structure?.boundaries ?? []) mark(boundary.time, 2.5 + (boundary.strength ?? 0));
  }
  const ranked = scores.map((score, index) => ({ score, index }))
    .filter(point => point.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  return { times, ranked };
}

function salienceSample(series, fraction, structure, kind, profiles) {
  const length = Math.max(2, Math.ceil(series.length * fraction));
  if (length >= series.length) return series;
  let profile = profiles.get(series);
  if (!profile) {
    profile = detailSampleProfile(series, structure, kind);
    profiles.set(series, profile);
  }
  const { times, ranked } = profile;
  const selected = new Set([0, series.length - 1]);
  const target = 2 + Math.round((length - 2) * 0.6);
  for (const { index } of ranked) {
    if (selected.size >= target) break;
    const neighbors = kind === 'boundaries' || index === 0 ? [index] : [index, index - 1];
    for (const neighbor of neighbors) {
      if (selected.size < target) selected.add(neighbor);
    }
  }
  const slots = length - selected.size;
  for (let step = 1; step <= slots; step++) {
    const proportion = step / (slots + 1);
    let index = Math.round(proportion * (series.length - 1));
    if (times && times.at(-1) > times[0]) {
      const time = times[0] + proportion * (times.at(-1) - times[0]);
      const after = lowerBound(times, time);
      index = after > 0 && time - times[after - 1] <= times[after] - time ? after - 1 : after;
    }
    selected.add(index);
  }
  if (selected.size < length) {
    const remaining = [...series.keys()].filter(index => !selected.has(index));
    for (const index of evenlySpaced(remaining, (length - selected.size) / remaining.length)) {
      if (selected.size < length) selected.add(index);
    }
  }
  return [...selected].sort((left, right) => left - right).map(index => series[index]);
}

function reduceDetails(payload, fraction, profiles) {
  const result = { ...payload };
  for (const [section, keys] of Object.entries(DETAIL_SERIES)) {
    if (!result[section]) continue;
    const retained = { ...result[section] };
    for (const key of keys) {
      if (!Array.isArray(retained[key])) continue;
      if (fraction) retained[key] = salienceSample(retained[key], fraction, payload.structure, key, profiles);
      else delete retained[key];
    }
    result[section] = retained;
  }
  if (Array.isArray(result.timeSeries) && fraction) {
    result.timeSeries = salienceSample(result.timeSeries, fraction, payload.structure, 'timeSeries', profiles);
  }
  else delete result.timeSeries;
  return result;
}

function addSampledDetails(source, overview, fraction, profiles) {
  if (!fraction) return overview;
  const result = { ...overview };
  for (const [section, keys] of Object.entries(DETAIL_SERIES)) {
    for (const key of keys) {
      const series = source[section]?.[key];
      if (!series?.length) continue;
      result[section] = { ...result[section], [key]: salienceSample(series, fraction, source.structure, key, profiles) };
    }
  }
  if (source.timeSeries?.length) {
    result.timeSeries = salienceSample(source.timeSeries, fraction, source.structure, 'timeSeries', profiles);
  }
  return result;
}

function rankLabels(spans) {
  const durations = new Map();
  for (const { start, end, label, dominantLabel } of spans) {
    const name = label ?? dominantLabel;
    if (name) durations.set(name, (durations.get(name) ?? 0) + end - start);
  }
  return [...durations].sort((a, b) => b[1] - a[1]).map(([label]) => label);
}

// Merge adjacent spans into coarse time intervals. A dominant label is a
// summary of a group, so it does not imply that label was constant throughout.
function summarizeSpans(spans, limit, windowLocal = false) {
  const count = Math.min(limit, spans.length);
  return Array.from({ length: count }, (_, index) => {
    const from = Math.floor(index * spans.length / count);
    const to = Math.floor((index + 1) * spans.length / count);
    const group = spans.slice(from, to);
    const { start, windowIndex } = group[0];
    const { end } = group.at(-1);
    if (!windowLocal) return { start, end, dominantLabel: rankLabels(group)[0] };
    if (Number.isSafeInteger(windowIndex) && group.every(section => section.windowIndex === windowIndex)) {
      return { start, end, windowIndex, dominantLabel: rankLabels(group)[0] };
    }
    return { start, end, sectionCount: group.reduce((sum, section) => sum + (section.sectionCount ?? 1), 0) };
  });
}

function withTokenEstimate(payload) {
  const { method } = countTranscriptPayload('');
  const result = { ...payload, estimatedTokens: 0, tokenCountMethod: method };
  // The numeric estimate itself is part of the delivered JSON.
  while (true) {
    const tokens = estimateTranscriptTokens(result);
    if (tokens === result.estimatedTokens) return result;
    result.estimatedTokens = tokens;
  }
}

function compactMusicSegments(source, fit, profiles) {
  const { segments, ...extent } = source;
  for (const fraction of [0.5, 0.25, 0.125]) {
    const candidate = fit({ ...extent, segments: segments.map(segment => reduceDetails(segment, fraction, profiles)) }, true);
    if (candidate) return candidate;
  }

  const bounds = segments.map(({ segmentIndex, startSeconds, endSeconds, status, reason }) =>
    ({ segmentIndex, startSeconds, endSeconds, status, reason }));
  const summaries = segments.map((segment, index) => {
    const { engines, rhythm, tonality, chords, timbre, hpss, stereo, loudness, rustChunkStats } = segment;
    const mainChords = (chords?.mainChords ?? rankLabels(chords?.segments ?? [])).slice(0, 5);
    return {
      ...bounds[index], engines, rustChunkStats,
      rhythm: rhythm && { bpm: rhythm.bpm },
      tonality: tonality && { key: tonality.key, confidence: tonality.confidence },
      ...(mainChords.length && { chords: { mainChords } }),
      timbre, hpss, stereo,
      loudness: loudness && { integratedLufs: loudness.integratedLufs, medianRmsDbfs: loudness.medianRmsDbfs },
    };
  });
  for (const fraction of [0.25, 0.125, 0.0625, 0.03125, 0]) {
    const compact = fit({ ...extent, segments: summaries.map((overview, index) =>
      addSampledDetails(segments[index], overview, fraction, profiles)) }, true);
    if (compact) return compact;
  }
  const essential = summaries.map(({ rustChunkStats: _stats, hpss: _hpss, stereo: _stereo, loudness: _loudness, ...segment }) => segment);
  const pitchAndTimbre = fit({ ...extent, segments: essential }, true);
  if (pitchAndTimbre) return pitchAndTimbre;
  const tonalOnly = essential.map(({ timbre: _timbre, chords: _chords, ...segment }) => segment);
  const timeAndMusic = fit({ ...extent, segments: tonalOnly }, true);
  if (timeAndMusic) return timeAndMusic;

  const timeOnly = fit({ ...extent, segments: bounds }, true);
  if (timeOnly) return timeOnly;
  // Keep the detected/analyzed counts even when the budget fits only some ranges.
  for (let count = bounds.length - 1; count >= 0; count--) {
    const candidate = fit({ ...extent, segments: evenlySpaced(bounds, count / bounds.length),
      budgetOmittedSegmentCount: (extent.budgetOmittedSegmentCount ?? 0) + bounds.length - count }, true);
    if (candidate) return candidate;
  }
  return fit({ status: 'omitted_budget', mode: source.mode }, true) ?? fit({ status: 'omitted_budget' }, true);
}

export function compactAudioAnalysis(payload, { contextLimit = Infinity, maxBytes = Infinity, maxEscapedBytes = Infinity } = {}) {
  if (!payload) return undefined;
  const { estimatedTokens, tokenCountMethod, ...source } = payload;
  const fit = (candidate, compacted) => {
    const result = withTokenEstimate({ ...candidate, compacted });
    if (result.estimatedTokens > contextLimit) return;
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) <= maxBytes &&
        (maxEscapedBytes === Infinity || Buffer.byteLength(JSON.stringify(json)) <= maxEscapedBytes)) return result;
  };
  const complete = fit(source, Boolean(source.compacted));
  if (complete) return complete;
  const profiles = new WeakMap();
  if (source.mode === 'music_segments' && Array.isArray(source.segments)) return compactMusicSegments(source, fit, profiles);

  // Thin detail across the whole source before reducing the musical structure.
  for (const fraction of [0.75, 0.5, 0.25, 0.125, 0.0625, 0.03125]) {
    const compacted = fit(reduceDetails(source, fraction, profiles), true);
    if (compacted) return compacted;
  }

  const { status, reason, message, summary, engines, durationSeconds, analyzedSeconds, truncated, coverage, timelineOffsetSeconds,
    content, rhythm, tonality, melody, loudness, hpss, stereo, timbre, structure, chords, rustChunkStats, rustCoverage } = source;
  const extent = { status, reason, message, summary, engines, durationSeconds, analyzedSeconds, truncated, coverage, timelineOffsetSeconds,
    rustChunkStats, rustCoverage };
  const overview = {
    ...extent,
    content: content && { kind: content.kind },
    rhythm: rhythm && { bpm: rhythm.bpm, beatCount: rhythm.beatCount },
    tonality: tonality && { key: tonality.key, confidence: tonality.confidence },
  };
  const metrics = {
    ...overview, hpss, stereo, timbre,
    loudness: loudness && {
      integratedLufs: loudness.integratedLufs, truePeakDbtp: loudness.truePeakDbtp,
      loudnessRangeLu: loudness.loudnessRangeLu, medianRmsDbfs: loudness.medianRmsDbfs,
    },
  };
  const sections = structure?.sections ?? [];
  const changes = chords?.segments ?? [];
  const mainChords = (chords?.mainChords ?? rankLabels(changes)).slice(0, 5);
  for (const fraction of [0.25, 0.125, 0.0625, 0.03125, 0]) {
    for (const limit of [64, 32, 16, 8, 4, 2, 1]) {
      const compacted = fit(addSampledDetails(source, {
        ...metrics,
        ...(sections.length && { structure: { method: structure.method,
          sections: sections.length <= limit ? sections :
            summarizeSpans(sections, limit, structure.method === 'local_window_sections') } }),
        ...(changes.length && { chords: { mainChords, segments: changes.length <= limit ? changes : summarizeSpans(changes, limit) } }),
      }, fraction, profiles), true);
      if (compacted) return compacted;
    }
  }
  return fit({ ...metrics, ...(mainChords.length && { chords: { mainChords } }) }, true) ??
    fit(metrics, true) ?? fit({ ...overview, melody: melody && { rangeName: melody.rangeName } }, true) ??
    fit(overview, true) ?? fit({ ...extent, rhythm: overview.rhythm }, true) ??
    fit(extent, true) ?? fit({ status: 'omitted_budget' }, true);
}


const maxMusicSegments = 8;
const minimumMusicGapSeconds = 5;
const minimumLongSpeechGapSeconds = 20;
const speechShareForSegmentation = 0.35;
const minimumArrangementSeconds = 20;
const arrangementKeyConfidence = 0.6;
const failedAnalysis = { status: 'failed', reason: 'audio_analysis_failed' };

function tempoRatio(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0
    ? Math.max(a, b) / Math.min(a, b) : NaN;
}

function octaveTempoRatio(ratio) {
  return Math.abs(ratio - 2) <= 0.12;
}

function sameTempo(a, b) {
  const ratio = tempoRatio(a, b);
  return ratio <= 1.08 || octaveTempoRatio(ratio);
}

function sameConfidentKey(a, b) {
  return a.key && a.key === b.key &&
    a.keyConfidence >= arrangementKeyConfidence && b.keyConfidence >= arrangementKeyConfidence;
}

function splitArrangements(range, windows) {
  const contained = windows.filter(window =>
    window.kind === 'music' && window.startSeconds >= range.startSeconds && window.endSeconds <= range.endSeconds);
  const segments = [];
  let startSeconds = range.startSeconds;
  for (let index = 2; index + 1 < contained.length; index++) {
    const [prior, left, right, follow] = contained.slice(index - 2, index + 2);
    const boundary = right.startSeconds;
    // Confirm a stable arrangement on both sides before creating a new usable segment.
    if (boundary - startSeconds < minimumArrangementSeconds || range.endSeconds - boundary < minimumArrangementSeconds ||
        prior.endSeconds !== left.startSeconds || left.endSeconds !== boundary || right.endSeconds !== follow.startSeconds ||
        boundary - prior.startSeconds < minimumArrangementSeconds || follow.endSeconds - boundary < minimumArrangementSeconds) {
      continue;
    }
    const ratio = tempoRatio(left.bpm, right.bpm);
    const tempoChanged = ratio > 1.15 && !octaveTempoRatio(ratio) &&
      sameTempo(prior.bpm, left.bpm) && sameTempo(right.bpm, follow.bpm);
    const keyChanged = left.key !== right.key && sameConfidentKey(prior, left) && sameConfidentKey(right, follow);
    if (tempoChanged || keyChanged) {
      segments.push({ startSeconds, endSeconds: boundary });
      startSeconds = boundary;
    }
  }
  return [...segments, { startSeconds, endSeconds: range.endSeconds }];
}

function separatedMusicRanges(windows = [], arrangements = []) {
  if (!windows.length) return [];
  let audibleSeconds = 0;
  let speechSeconds = 0;
  for (const { kind, startSeconds, endSeconds } of windows) {
    const duration = endSeconds - startSeconds;
    if (kind !== 'silent') audibleSeconds += duration;
    if (kind === 'speech') speechSeconds += duration;
  }
  // Long verified silence is a boundary independently of the spoken-word share.
  // Short voice passages in otherwise continuous music cannot exclude a verse.
  const useSpeechGaps = audibleSeconds > 0 && speechSeconds / audibleSeconds >= speechShareForSegmentation;
  function isSpeech(index) {
    const { kind, startSeconds, endSeconds } = windows[index];
    // A single uncertain second between two speech windows does not break a speech run.
    return kind === 'speech' || (kind === 'unclear' && endSeconds - startSeconds <= 1 &&
      windows[index - 1]?.kind === 'speech' && windows[index + 1]?.kind === 'speech');
  }
  const longSpeech = new Set();
  if (!useSpeechGaps) {
    for (let index = 0; index < windows.length; index++) {
      if (!isSpeech(index)) continue;
      const first = index;
      while (index + 1 < windows.length && isSpeech(index + 1)) index++;
      if (windows[index].endSeconds - windows[first].startSeconds >= minimumLongSpeechGapSeconds) {
        for (let i = first; i <= index; i++) longSpeech.add(i);
      }
    }
  }
  function isGap(index) {
    return windows[index].kind === 'silent' || (useSpeechGaps ? isSpeech(index) : longSpeech.has(index));
  }
  const ranges = [];
  let startSeconds = windows[0].startSeconds;
  let containsMusic = false;
  let unclearSeconds = 0;
  let hasUnclassifiedRegion = false;
  let separatingGaps = 0;
  let separatedBySpeech = false;
  function finishRegion(endSeconds) {
    if (containsMusic) ranges.push({ startSeconds, endSeconds });
    else if (unclearSeconds >= minimumMusicGapSeconds) hasUnclassifiedRegion = true;
  }
  for (let index = 0; index < windows.length;) {
    const window = windows[index];
    if (!isGap(index++)) {
      containsMusic ||= window.kind === 'music';
      if (window.kind === 'unclear') unclearSeconds += window.endSeconds - window.startSeconds;
      continue;
    }
    let endSeconds = window.endSeconds;
    let hasSpeech = window.kind === 'speech';
    while (index < windows.length && isGap(index)) {
      hasSpeech ||= windows[index].kind === 'speech';
      endSeconds = windows[index++].endSeconds;
    }
    if (endSeconds - window.startSeconds < minimumMusicGapSeconds) continue;
    separatingGaps++;
    separatedBySpeech ||= hasSpeech;
    finishRegion(window.startSeconds);
    startSeconds = endSeconds;
    containsMusic = false;
    unclearSeconds = 0;
  }
  finishRegion(windows.at(-1).endSeconds);
  // A lone silent intro or credit tail does not split one uninterrupted music bed.
  const isolatedMusic = ranges.length > 1 || separatingGaps > 1 || separatedBySpeech;
  const separated = ranges.flatMap(range => splitArrangements(range, arrangements));
  return !hasUnclassifiedRegion && (isolatedMusic || separated.length > ranges.length) ? separated : [];
}

async function analyzeRange(input, { inputArgs, signal, directory, rustExecutable, resolution, durationSeconds, seekOffsetSeconds }, range, analyzedJs) {
  const [js, rust] = await Promise.allSettled([
    analyzedJs ?? analyzeWithJs(input, { inputArgs, signal, durationSeconds, seekOffsetSeconds, ...range }),
    analyzeWithRust(input, { directory, inputArgs, signal, executable: rustExecutable, resolution, seekOffsetSeconds, ...range }),
  ]);
  if (signal?.aborted) return undefined;
  if (js.status === 'rejected' && js.reason?.code === 'no_audio') return skippedAudioAnalysis('no_audio');
  if (js.status === 'rejected' || !js.value) return failedAnalysis;
  return mergeAudioAnalysis(js.value, rust.status === 'fulfilled' ? rust.value : undefined);
}

async function analyzeMusicSegments(input, settings, ranges) {
  const selected = ranges.map((range, segmentIndex) => ({ ...range, segmentIndex }))
    .sort((a, b) => (b.endSeconds - b.startSeconds) - (a.endSeconds - a.startSeconds))
    .slice(0, maxMusicSegments)
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const segments = [];
  for (const range of selected) {
    if (settings.signal?.aborted) return undefined;
    const analysis = await analyzeRange(input, settings, range);
    if (!analysis) return undefined;
    segments.push({ ...range, ...analysis });
  }
  const ready = segments.filter(segment => segment.status === 'ready');
  const failedSegmentCount = segments.length - ready.length;
  return {
    ...(ready.length ? { status: 'ready' } : failedAnalysis),
    mode: 'music_segments',
    engines: [...new Set(ready.flatMap(segment => segment.engines))],
    durationSeconds: settings.mediaDurationSeconds ?? settings.durationSeconds,
    detectedSegmentCount: ranges.length,
    ...(ranges.length > selected.length && { omittedSegmentCount: ranges.length - selected.length }),
    ...(failedSegmentCount && { failedSegmentCount }),
    ...(ready.some(segment => segment.compacted) && { compacted: true }),
    segments,
  };
}

// Recover sustained local music in a mixed track when the ordinary gap detector
// cannot separate it. Each music arrangement window already requires at least
// 70% of its one-second windows to have musical evidence.
export function sustainedMixedMusicRanges(analysis, windows) {
  if (analysis?.status !== 'ready' || analysis.content?.kind === 'music' ||
      !(analysis.content?.timeByKind?.speech > 0)) return [];
  const runs = [];
  for (const { kind, startSeconds, endSeconds } of windows) {
    if (kind !== 'music') continue;
    const previous = runs.at(-1);
    if (previous?.endSeconds === startSeconds) previous.endSeconds = endSeconds;
    else runs.push({ startSeconds, endSeconds });
  }
  return runs.filter(range => range.endSeconds - range.startSeconds >= minimumArrangementSeconds);
}

export async function analyzeAudioEvidence(inputPath, {
  contextLimit = Infinity, maxBytes = Infinity,
  directory, signal, mediaPath, mediaDurationSeconds, hasAudio,
  inputArgs = ['-protocol_whitelist', 'file'], rustExecutable, mediaType = 'audio',
  inspectAudio = inspectAudioForAnalysis, preflight, deferCompaction = false, onMusicAnalysis,
} = {}) {
  if (signal?.aborted) return undefined;
  if (hasAudio === false) return skippedAudioAnalysis('no_audio');
  if (contextLimit <= 0 || maxBytes <= 0) return undefined;
  try {
    const input = resolve(inputPath);
    const readProbe = path => probe(path, { inputArgs, signal }).catch(() => undefined);
    const [info, primaryMedia] = await Promise.all([readProbe(input), mediaPath && readProbe(mediaPath)]);
    signal?.throwIfAborted();
    if (info && !info.hasAudio) {
      return info.hasVideo ? skippedAudioAnalysis('no_audio') : { status: 'failed', reason: 'invalid_media' };
    }
    const trackDuration = info?.audio[0]?.durationSeconds;
    const durationSeconds = trackDuration > 0 ? trackDuration : info?.durationSeconds;
    const gate = preflight ?? await inspectAudio(input, { inputArgs, signal, durationSeconds, mediaType });
    if (signal?.aborted) return undefined;
    if (gate?.reason) return skippedAudioAnalysis(gate.reason);

    const video = mediaType === 'video';
    const [analyzedJs, packetStart] = await Promise.all([
      analyzeWithJs(input, { inputArgs, signal, durationSeconds }),
      (video || mediaPath || info?.hasVideo)
        ? probeAudioFirstPacket(input, { inputArgs, signal }).catch(() => undefined) : undefined,
    ]);
    if (signal?.aborted) return undefined;
    if (!analyzedJs) return failedAnalysis;
    const mediaDuration = mediaDurationSeconds ?? (mediaPath ? primaryMedia : info)?.durationSeconds ??
      durationSeconds ?? analyzedJs?.durationSeconds;
    const ranges = separatedMusicRanges(analyzedJs.windowSummaries, analyzedJs.arrangementWindows);
    const resolution = contextLimit >= 15_000 ? 'medium' : contextLimit >= 6_000 ? 'low' : undefined;
    const streamStart = info?.audio[0]?.startSeconds;
    const trackStart = Math.max(Number.isFinite(streamStart) ? streamStart : -Infinity,
      Number.isFinite(packetStart) ? packetStart : -Infinity);
    const seekOffsetSeconds = Number.isFinite(trackStart) ? trackStart - (info?.startSeconds ?? 0) : 0;
    if (signal?.aborted) return undefined;
    const settings = { inputArgs, signal, directory, rustExecutable, resolution, durationSeconds,
      mediaDurationSeconds: mediaDuration, seekOffsetSeconds };
    let payload = await (ranges.length ? analyzeMusicSegments(input, settings, ranges)
      : analyzeRange(input, settings, undefined, analyzedJs));
    if (signal?.aborted || !payload) return undefined;
    if (!ranges.length) {
      const sustained = sustainedMixedMusicRanges(payload, analyzedJs.arrangementWindows);
      if (sustained.length) {
        const segments = await analyzeMusicSegments(input, settings, sustained);
        if (signal?.aborted) return undefined;
        if (segments?.status === 'ready') payload = segments;
      }
    }
    const mediaStart = (mediaPath ? primaryMedia : info)?.startSeconds ?? 0;
    const offset = trackStart - mediaStart;
    if (payload.status === 'ready' && Number.isFinite(offset) && Math.abs(offset) >= 0.000001) {
      payload.timelineOffsetSeconds = Number(offset.toFixed(6));
    }
    if (payload.status === 'ready') onMusicAnalysis?.(payload.mode === 'music_segments'
      ? { ...payload, audioTrackDurationSeconds: analyzedJs.analyzedSeconds }
      : payload);
    if (deferCompaction || (payload.status !== 'ready' && !payload.mode)) return payload;
    return compactAudioAnalysis(payload, { contextLimit, maxBytes });
  } catch (error) {
    if (signal?.aborted) return undefined;
    return error?.code === 'no_audio' ? skippedAudioAnalysis('no_audio') : failedAnalysis;
  }
}

