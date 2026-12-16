import { Worker } from 'node:worker_threads';
import { decodeChunks } from './audio-dsp/audio.js';
import { ANALYSIS_SR } from './audio-dsp/analyze.js';
import { estimateKey } from './audio-dsp/dsp/tonal.js';

const WINDOW_SECONDS = 30;
const LONG_TRACK_SECONDS = 120;
const SERIES_POINT_LIMIT = 8192;
const round = (value, digits = 3) => Number(value.toFixed(digits));

async function analyzeWindow(samples, sr, signal) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./audio-analysis-worker.mjs', import.meta.url), {
    workerData: { samples, sr }, transferList: [samples.buffer], execArgv: [],
  });
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Audio DSP worker exited before submitting a result.')));
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

// Thin only in-memory delivery detail, never the input fed to the DSP. A
// common global stride retains original timestamps, including the last point.
function pointSeries() {
  let stride = 1;
  let count = 0;
  let points = [];
  let last;
  return {
    push(point) {
      last = point;
      if (count++ % stride !== 0) return;
      points.push(point);
      if (points.length >= SERIES_POINT_LIMIT) {
        points = points.filter((_point, index) => index % 2 === 0);
        stride *= 2;
      }
    },
    get points() {
      return last !== undefined && points.at(-1) !== last ? [...points, last] : points;
    },
    get compacted() { return stride > 1; },
  };
}

function bucketAdd(counts, key, weight) {
  counts.set(key, (counts.get(key) ?? 0) + weight);
}

function loudnessPercentile(histogram, total, fraction) {
  let seen = 0;
  for (const [db, seconds] of [...histogram].sort(([a], [b]) => a - b)) {
    seen += seconds;
    if (seen >= total * fraction) return db;
  }
}

function offsetSpans(events, offset, end) {
  return events.map(event => ({
    ...event,
    start: round(Math.min(end, offset + event.start), 6),
    end: round(Math.min(end, offset + event.end), 6),
  })).filter(event => event.start < event.end);
}

function weightedMean(windows, selector, duration) {
  return windows.reduce((total, segment) => total + (selector(segment) ?? 0) * segment.duration, 0) / duration;
}

function dominantTempo(windows) {
  const candidates = new Map();
  for (const { rhythm, duration } of windows) {
    if (rhythm.beatCount < 3 || !Number.isFinite(rhythm.bpm) || rhythm.bpm <= 0) continue;
    const band = Math.round(rhythm.bpm / 5) * 5;
    const weight = duration * Math.max(1, rhythm.pulseClarity ?? 0);
    const value = candidates.get(band) ?? { weightedBpm: 0, weight: 0 };
    candidates.set(band, { weightedBpm: value.weightedBpm + rhythm.bpm * weight, weight: value.weight + weight });
  }
  const strongest = [...candidates.values()].sort((a, b) => b.weight - a.weight)[0];
  return strongest ? round(strongest.weightedBpm / strongest.weight, 1) : null;
}

export async function analyzeWithJs(input, {
  inputArgs = ['-protocol_whitelist', 'file'], signal, durationSeconds, startSeconds = 0, endSeconds, seekOffsetSeconds = 0,
} = {}) {
  if (!Number.isFinite(startSeconds) || startSeconds < 0 || !Number.isFinite(seekOffsetSeconds) ||
      (endSeconds !== undefined && (!Number.isFinite(endSeconds) || endSeconds <= startSeconds))) {
    throw new RangeError('Invalid audio analysis range.');
  }
  const hasRange = startSeconds > 0 || endSeconds !== undefined;
  const rangeDuration = endSeconds === undefined ? undefined : endSeconds - startSeconds;
  // The probed duration is advisory. Only an explicit end time limits decoding.
  const estimate = rangeDuration ?? durationSeconds - startSeconds;
  const sr = estimate > 0 && estimate <= LONG_TRACK_SECONDS ? ANALYSIS_SR : ANALYSIS_SR / 2;
  const inputStartSeconds = hasRange ? Math.max(0, startSeconds + seekOffsetSeconds) : 0;
  const sampleTolerance = 1 / sr + 1e-6;
  const windows = [];
  const windowSummaries = [];
  const arrangementWindows = [];
  const beats = pointSeries();
  const onsets = pointSeries();
  const contour = pointSeries();
  const rms = pointSeries();
  const chordSections = [];
  const sections = [];
  const boundaries = [];
  const chordDurations = new Map();
  const contentDurations = new Map();
  const loudnessHistogram = new Map();
  const chroma = new Float64Array(12);
  let elapsed = 0;
  let coveredEnd = startSeconds;
  let samplesSeen = 0;
  let firstWindow;

  for await (const pcm of decodeChunks(input, {
    sr, chunkSamples: WINDOW_SECONDS * sr, startSeconds: inputStartSeconds, durationSeconds: rangeDuration,
    config: { inputArgs, signal },
  })) {
    const start = startSeconds + samplesSeen / sr;
    const duration = pcm.length / sr;
    samplesSeen += pcm.length;
    elapsed = samplesSeen / sr;
    const decodedEnd = startSeconds + elapsed;
    coveredEnd = endSeconds !== undefined && decodedEnd + sampleTolerance >= endSeconds ? endSeconds : decodedEnd;
    const time = seconds => Math.min(coveredEnd, Math.max(start, round(start + seconds, hasRange ? 6 : 3)));
    const windowTime = seconds => round(Math.min(coveredEnd, start + seconds), 6);
    const { chromaProfile, windowSummaries: localSummaries, arrangementWindows: localArrangements, ...analysis } =
      await analyzeWindow(pcm, sr, signal);
    for (const [target, summaries] of [[windowSummaries, localSummaries], [arrangementWindows, localArrangements]]) {
      for (const { startSeconds, endSeconds, ...summary } of summaries) {
        const window = { startSeconds: windowTime(startSeconds), endSeconds: windowTime(endSeconds), ...summary };
        if (window.endSeconds > window.startSeconds) target.push(window);
      }
    }
    const { content, rhythm, melody, structure, chords, loudness } = analysis;
    firstWindow ??= analysis;

    for (const t of rhythm.beats) if (t < duration) beats.push(time(t));
    for (const t of rhythm.onsetTimes) if (t < duration) onsets.push(time(t));
    for (const point of melody.contour) if (point.t < duration) contour.push({ ...point, t: time(point.t) });
    for (const point of loudness.rmsDbfs) {
      bucketAdd(loudnessHistogram, point.db, Math.min(1, duration - point.t));
      rms.push({ ...point, t: time(point.t) });
    }
    for (const segment of offsetSpans(chords.segments, start, coveredEnd)) {
      const previous = chordSections.at(-1);
      if (previous?.label === segment.label && Math.abs(previous.end - segment.start) <= 0.002) {
        previous.end = segment.end;
        previous.margin = Math.min(previous.margin, segment.margin);
      } else {
        chordSections.push(segment);
      }
      bucketAdd(chordDurations, segment.label, segment.end - segment.start);
    }
    const localSections = offsetSpans(structure.sections, start, coveredEnd);
    const windowIndex = windows.length;
    for (let index = 0; index < localSections.length; index++) {
      const section = localSections[index];
      const end = localSections[index + 1]?.start ?? round(coveredEnd, 6);
      sections.push({ ...section, end, durationSeconds: round(end - section.start), windowIndex });
    }
    if (!localSections.length) {
      sections.push({ label: null, start: round(start, 6), end: round(coveredEnd, 6), durationSeconds: round(duration), windowIndex });
    }
    for (const boundary of structure.boundaries) {
      if (boundary.time > 0 && boundary.time < duration) boundaries.push({ ...boundary, time: time(boundary.time), windowIndex });
    }
    for (let index = 0; index < chroma.length; index++) chroma[index] += chromaProfile[index] * duration;
    bucketAdd(contentDurations, content.kind, duration);
    windows.push({ content, rhythm: { bpm: rhythm.bpm, pulseClarity: rhythm.pulseClarity,
      beatCount: rhythm.beatCount, coverage: rhythm.coverage }, voicedFraction: melody.voicedFraction, duration });
  }
  signal?.throwIfAborted();
  if (!windows.length) return undefined;

  const analyzedSeconds = round(coveredEnd - startSeconds, 6);
  const complete = endSeconds === undefined || coveredEnd >= endSeconds;
  const coverage = { startSeconds, endSeconds: round(coveredEnd, 6), complete };
  const timeline = { durationSeconds: analyzedSeconds, analyzedSeconds, truncated: !complete, coverage,
    windowSummaries, arrangementWindows };
  const mainChords = [...chordDurations].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name]) => name);
  if (windows.length === 1) return {
    ...firstWindow,
    ...timeline,
    ...(hasRange && {
      rhythm: { ...firstWindow.rhythm, beats: beats.points, onsetTimes: onsets.points },
      melody: { ...firstWindow.melody, contour: contour.points },
      loudness: { ...firstWindow.loudness, rmsDbfs: rms.points },
    }),
    chords: { ...firstWindow.chords, segments: chordSections, mainChords },
    structure: { ...firstWindow.structure, sections, boundaries },
  };

  const contentOrder = [...contentDurations].sort((a, b) => b[1] - a[1]);
  const tonality = chroma.some(value => value > 0) ? estimateKey(null, chroma) : undefined;
  const musicSeconds = contentDurations.get('music') ?? 0;
  const speechSeconds = contentDurations.get('speech') ?? 0;
  const keyConfidence = tonality?.confidence ?? 0;
  const globalMusicEvidence = speechSeconds / elapsed < 0.15 &&
    ((musicSeconds > 0 && (musicSeconds >= speechSeconds * 2 || keyConfidence >= 0.45)) || keyConfidence >= 0.6);
  const majorityKind = contentOrder[0][1] > elapsed / 2 ? contentOrder[0][0] : 'unclear';
  const kind = globalMusicEvidence ? 'music' : majorityKind;
  const pitches = [...contour.points].sort((a, b) => a.hz - b.hz);
  const pitchAt = fraction => pitches[Math.round((pitches.length - 1) * fraction)];
  const hasPitch = pitches.length > 0;
  const low = loudnessPercentile(loudnessHistogram, elapsed, 0.05);
  const high = loudnessPercentile(loudnessHistogram, elapsed, 0.95);
  return {
    ...timeline,
    ...([beats, onsets, contour, rms].some(series => series.compacted) && { compacted: true }),
    content: { kind, timeByKind: Object.fromEntries(contentOrder.map(([name, seconds]) => [name, round(seconds)])) },
    rhythm: {
      bpm: dominantTempo(windows),
      beatCount: windows.reduce((sum, window) => sum + window.rhythm.beatCount, 0),
      pulseClarity: round(weightedMean(windows, window => window.rhythm.pulseClarity, elapsed)),
      coverage: round(weightedMean(windows, window => window.rhythm.coverage, elapsed)),
      beats: beats.points,
      onsetTimes: onsets.points,
    },
    tonality,
    chords: { segments: chordSections, mainChords, chordCount: chordSections.length },
    melody: {
      voicedFraction: round(weightedMean(windows, window => window.voicedFraction, elapsed)),
      ...(hasPitch && {
        medianHz: pitchAt(0.5).hz,
        medianNote: pitchAt(0.5).note,
        rangeName: [pitchAt(0.05).note, pitchAt(0.95).note].join('–'),
      }),
      contour: contour.points,
    },
    structure: { method: 'local_window_sections', sections, boundaries },
    loudness: {
      medianRmsDbfs: loudnessPercentile(loudnessHistogram, elapsed, 0.5),
      p95RmsDbfs: high,
      rmsRangeDb: round(high - low, 1),
      rmsDbfs: rms.points,
    },
  };
}

