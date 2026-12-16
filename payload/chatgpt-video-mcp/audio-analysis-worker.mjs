
import { parentPort, workerData } from 'node:worker_threads';
import { contentKind, energyFrom, RHYTHM, rhythmFrom, structureFrom, tonalFrom } from './audio-dsp/analyze.js';
import { estimateKey, meanChroma } from './audio-dsp/dsp/tonal.js';
import { median } from './audio-dsp/dsp/core.js';
import { estimateTempo, onsetEnvelope, onsetTimes } from './audio-dsp/dsp/rhy.js';
import { loudnessEnvelope } from './audio-dsp/dsp/structure.js';

const quietDb = -70;
const arrangementWindowSeconds = 10;

function spectrumTraits({ mags, nfft, sr, hop }, start, end) {
  const first = Math.ceil(start * sr / hop);
  const last = Math.min(mags.length, Math.ceil(end * sr / hop));
  const lowVocalBin = Math.ceil(250 * nfft / sr);
  const highVocalBin = Math.floor(3500 * nfft / sr);
  const lowPeakBin = Math.ceil(165 * nfft / sr);
  const highPeakBin = Math.floor(1600 * nfft / sr);
  const peakVotes = new Map();
  let energy = 0;
  let vocalEnergy = 0;
  let frames = 0;

  for (let index = first; index < last; index++) {
    const spectrum = mags[index];
    let floor = 0;
    let maximum = 0;
    for (let i = 1; i < spectrum.length; i++) {
      const power = spectrum[i] ** 2;
      floor += power;
      if (i >= lowVocalBin && i <= highVocalBin) vocalEnergy += power;
      if (i >= lowPeakBin && i <= highPeakBin) maximum = Math.max(maximum, power);
    }
    energy += floor;
    if (floor <= 1e-12) continue;
    frames++;
    const cutoff = Math.max(maximum * 0.05, floor * 0.02);
    for (let i = lowPeakBin; i <= highPeakBin; i++) {
      if (spectrum[i] ** 2 < cutoff || spectrum[i] <= spectrum[i - 1] || spectrum[i] <= spectrum[i + 1]) continue;
      peakVotes.set(i, (peakVotes.get(i) ?? 0) + 1);
    }
  }

  const stable = [...peakVotes.keys()].filter(bin => {
    const count = peakVotes.get(bin);
    const before = peakVotes.get(bin - 1) ?? 0;
    const after = peakVotes.get(bin + 1) ?? 0;
    return count >= before && count > after && count + before + after >= frames * 0.65;
  }).sort((a, b) => a - b);
  const base = stable[0];
  const harmony = stable.some(bin => {
    const harmonic = Math.round(bin / base) * base;
    return Math.abs(bin - harmonic) > Math.max(3, bin * 0.022);
  });
  return { harmony, stablePitch: stable.length > 0, vocalShare: energy > 0 ? vocalEnergy / energy : 0 };
}

function hasRegularPulse(onsets, start, end) {
  const gaps = [];
  let previous;
  for (const time of onsets) {
    if (time < start) continue;
    if (time >= end) break;
    if (previous !== undefined) gaps.push(time - previous);
    previous = time;
  }
  const minimum = Math.max(4, Math.ceil(gaps.length * 0.7));
  return gaps.some(period => period >= 0.25 && period <= 1.1 &&
    gaps.filter(other => Math.abs(other - period) <= 0.025).length >= minimum);
}

function summarizeWindows(tonal, rhythm, loudness, { samples, sr }) {
  const { times, voiced } = tonal.melody;
  const rms = loudnessEnvelope(samples, sr, 0.1).points;
  const duration = samples.length / sr;
  let rmsIndex = 0;
  let cursor = 0;
  return loudness.curve.map(({ t: startSeconds, db }) => {
    const endSeconds = Math.min(duration, startSeconds + 1);
    const levels = [];
    while (rmsIndex < rms.length && rms[rmsIndex].t < endSeconds) levels.push(rms[rmsIndex++].db);
    const medianDb = levels.length ? Number(median(levels).toFixed(2)) : db;
    const extent = { startSeconds, endSeconds, medianDb };
    // A faint resampler transient on a boundary can raise the full-second RMS.
    // Check the median as well, while keeping isolated loud drum hits audible.
    if (medianDb <= quietDb && db <= -50) return { ...extent, kind: 'silent', key: null, keyConfidence: 0 };

    while (cursor < times.length && times[cursor] < startSeconds) cursor++;
    let voicedFrames = 0;
    while (cursor < times.length && times[cursor] < endSeconds) voicedFrames += voiced[cursor++];

    const spectrum = spectrumTraits(tonal.stft, startSeconds, endSeconds);
    const key = estimateKey(null, meanChroma(tonal.chroma, startSeconds, endSeconds));
    Object.assign(extent, { key: key.tonal ? key.key : null, keyConfidence: key.confidence });
    const regularPulse = hasRegularPulse(rhythm.onsets.times, startSeconds - 1.5, endSeconds + 1.5);
    // Intonation in a short spoken passage can resemble a musical key. Look for
    // supporting spectral evidence when the energy concentrates in the voice band.
    const voiceBandDominant = spectrum.vocalShare >= 0.75;
    const strongTonality = key.confidence >= 0.65 && (spectrum.stablePitch || !voiceBandDominant);
    if (spectrum.harmony || strongTonality || regularPulse) return { ...extent, kind: 'music' };
    if (!spectrum.stablePitch && (key.confidence < 0.55 || voiceBandDominant) &&
        (spectrum.vocalShare >= 0.5 || voicedFrames >= 3)) {
      return { ...extent, kind: 'speech' };
    }
    return { ...extent, kind: 'unclear' };
  });
}

function summarizeArrangement(tonal, windows, { samples, sr }) {
  const duration = samples.length / sr;
  const arrangements = [];
  for (let startSeconds = 0; startSeconds < duration; startSeconds += arrangementWindowSeconds) {
    const endSeconds = Math.min(duration, startSeconds + arrangementWindowSeconds);
    const shortWindows = windows.slice(startSeconds, startSeconds + arrangementWindowSeconds);
    const levels = shortWindows.map(window => window.medianDb);
    const musicSeconds = shortWindows.reduce((seconds, window) =>
      seconds + (window.kind === 'music' ? window.endSeconds - window.startSeconds : 0), 0);
    const kind = musicSeconds >= (endSeconds - startSeconds) * 0.7 ? 'music' : 'unclear';
    const key = estimateKey(null, meanChroma(tonal.chroma, startSeconds, endSeconds));
    let bpm = null;
    if (kind === 'music' && endSeconds - startSeconds >= arrangementWindowSeconds) {
      const envelope = onsetEnvelope(samples.subarray(startSeconds * sr, endSeconds * sr), sr, RHYTHM);
      const onsets = onsetTimes(envelope);
      if (onsets.times.length >= 6) {
        const tempo = estimateTempo(envelope, onsets);
        if (tempo.score >= 0.55 && tempo.coherenceAtBest >= 0.35) bpm = tempo.bpm;
      }
    }
    for (const window of shortWindows) window.bpm = window.kind === 'music' ? bpm : null;
    arrangements.push({ startSeconds, endSeconds, kind, bpm, key: key.tonal ? key.key : null,
      keyConfidence: key.confidence, medianDb: Number(median(levels).toFixed(2)) });
  }
  return arrangements;
}

const rhythm = rhythmFrom(workerData);
const tonal = tonalFrom(workerData, { beats: rhythm.tracked.beats });
const structure = structureFrom(tonal, rhythm);
const loudness = energyFrom(workerData);
const { bpm, beatCount, pulseClarity, coverage, downbeat, downbeatAmbiguous, ambiguity } = rhythm.summary;
const { medianHz, medianNote, rangeName, confidence, voicedFraction, contour } = tonal.melody;
const windowSummaries = summarizeWindows(tonal, rhythm, loudness, workerData);

parentPort.postMessage({
  windowSummaries,
  arrangementWindows: summarizeArrangement(tonal, windowSummaries, workerData),
  chromaProfile: Array.from(meanChroma(tonal.chroma)),
  content: contentKind({ rhythm, tonal, structure }),
  rhythm: {
    bpm, beatCount, pulseClarity, coverage, downbeat, downbeatAmbiguous, ambiguity,
    beats: rhythm.tracked.beats, onsetTimes: rhythm.onsets.times,
  },
  tonality: tonal.key,
  chords: tonal.chords,
  melody: { medianHz, medianNote, rangeName, confidence, voicedFraction, contour },
  structure,
  loudness: {
    medianRmsDbfs: loudness.medianDb, p95RmsDbfs: loudness.p95Db,
    rmsRangeDb: loudness.rangeDb, rmsDbfs: loudness.curve,
  },
});

