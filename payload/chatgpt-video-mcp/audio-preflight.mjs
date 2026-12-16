import { spawn } from 'node:child_process';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';
import { probe } from './audio-dsp/audio.js';

const sampleRate = 8_000;
const frameSamples = 512;
const frameBytes = frameSamples * 4;
const frameSeconds = 2 * frameSamples / sampleRate;
const hann = Float32Array.from({ length: frameSamples }, (_, i) =>
  (1 - Math.cos(2 * Math.PI * i / (frameSamples - 1))) / 2);
const permutation = Uint16Array.from({ length: frameSamples }, (_, i) => {
  let reverse = 0;
  for (let bits = frameSamples; bits > 1; bits >>= 1, i >>= 1) reverse = (reverse << 1) | (i & 1);
  return reverse;
});
const rotation = Array.from({ length: frameSamples / 2 }, (_, i) => {
  const phase = -2 * Math.PI * i / frameSamples;
  return [Math.cos(phase), Math.sin(phase)];
});

function independentPitch(frequencies) {
  const base = frequencies[0];
  return frequencies.find(frequency => {
    const harmonic = Math.round(frequency / base) * base;
    return Math.abs(frequency - harmonic) > Math.max(13, frequency * 0.022);
  });
}

function pitchPeaks(real, imag) {
  for (let width = 2; width <= frameSamples; width *= 2) {
    const half = width / 2;
    const stride = frameSamples / width;
    for (let start = 0; start < frameSamples; start += width) {
      for (let offset = 0; offset < half; offset++) {
        const first = start + offset;
        const second = first + half;
        const [cos, sin] = rotation[offset * stride];
        const re = real[second] * cos - imag[second] * sin;
        const im = real[second] * sin + imag[second] * cos;
        real[second] = real[first] - re;
        imag[second] = imag[first] - im;
        real[first] += re;
        imag[first] += im;
      }
    }
  }

  for (let i = 0; i < frameSamples / 2; i++) real[i] = real[i] ** 2 + imag[i] ** 2;
  const peaks = [];
  let power = 0;
  let strongest = 0;
  for (let bin = 3; bin < frameSamples / 2 - 1; bin++) {
    const current = real[bin];
    power += current;
    if (bin * sampleRate / frameSamples > 1_600 || current <= real[bin - 1] || current <= real[bin + 1]) continue;
    const shift = (real[bin + 1] - real[bin - 1]) / (2 * (2 * current - real[bin + 1] - real[bin - 1]));
    const frequency = (bin + shift) * sampleRate / frameSamples;
    const energy = current + real[bin - 1] + real[bin + 1];
    strongest = Math.max(strongest, energy);
    peaks.push({ bin, frequency, energy });
  }
  const salient = peaks.filter(peak => peak.energy >= strongest * 0.12 && peak.energy >= power * 0.035);
  const pitches = salient.map(({ frequency }) => frequency);
  const independent = independentPitch(pitches);
  return {
    harmony: independent ? [pitches[0], independent] : undefined,
    pitch: strongest > power * 0.26 ? pitches[0] : undefined,
    peakBins: peaks.filter(peak => peak.energy >= power * 0.018).map(peak => peak.bin),
  };
}

function sustainedAcrossFrames(first, second, tolerance = 0.32) {
  return first && second && Math.abs(12 * Math.log2(first / second)) < tolerance;
}

function musicEvidence(collectCoverage) {
  const real = new Float32Array(frameSamples);
  const imag = new Float32Array(frameSamples);
  let frameIndex = -1;
  let chord;
  let chordFrames = 0;
  let note;
  let noteFrames = 0;
  let heldNotes = [];
  let lastEnergy = 0;
  let pulses = [];
  const peakHistory = [];
  const peakVotes = new Uint8Array(frameSamples / 2);

  function stableBackground(peakBins) {
    // Find quiet pitches that stay in place under a changing spoken voice.
    peakHistory.push(peakBins);
    for (const bin of peakBins) peakVotes[bin]++;
    if (peakHistory.length < 16) return false;
    const stable = peakBins.filter(bin => peakVotes[bin] >= 11 &&
      peakVotes[bin] > peakVotes[bin - 1] && peakVotes[bin] >= peakVotes[bin + 1]);
    const binHz = sampleRate / frameSamples;
    const independent = independentPitch(stable.map(bin => bin * binHz));
    for (const bin of peakHistory.shift()) peakVotes[bin]--;
    return independent !== undefined;
  }

  function hear(frame) {
    frameIndex++;
    let left = 0;
    let right = 0;
    for (let i = 0; i < frameBytes; i += 4) {
      left += frame.readInt16LE(i) ** 2;
      right += frame.readInt16LE(i + 2) ** 2;
    }
    const energy = Math.max(left, right) / frameSamples;
    const onset = energy > 48 ** 2 && energy > lastEnergy * 20;
    lastEnergy = energy;
    if (onset) {
      const prior = pulses.at(-1);
      if (prior === undefined || (frameIndex - prior) * frameSeconds > 1.2) pulses = [frameIndex];
      else if ((frameIndex - prior) * frameSeconds >= 0.28) pulses.push(frameIndex);
      pulses = pulses.slice(-8);
      if (pulses.length === 8) {
        const periods = pulses.slice(1).map((time, i) => time - pulses[i]);
        if (Math.max(...periods) - Math.min(...periods) <= 1) return true;
      }
    }

    if (energy < 16 ** 2) {
      chord = note = undefined;
      chordFrames = noteFrames = 0;
      stableBackground([]);
      return false;
    }
    const channel = left >= right ? 0 : 2;
    for (let i = 0; i < frameSamples; i++) real[permutation[i]] = frame.readInt16LE(4 * i + channel) * hann[i];
    imag.fill(0);
    const { harmony, pitch, peakBins } = pitchPeaks(real, imag);
    if (stableBackground(peakBins)) return true;

    // A spoken vowel contains harmonics of one moving fundamental. Require a
    // stable pair of independent pitches, or several sustained tonal notes at
    // distinct pitch steps, before starting music-specific analysis.
    if (harmony && chord && harmony.every((value, i) => sustainedAcrossFrames(value, chord[i]))) {
      chordFrames++;
    } else {
      chord = harmony;
      chordFrames = harmony ? 1 : 0;
    }
    if (sustainedAcrossFrames(pitch, note)) {
      noteFrames++;
    } else {
      note = pitch;
      noteFrames = pitch ? 1 : 0;
    }
    if (noteFrames === 5) {
      const start = frameIndex - noteFrames + 1;
      const last = heldNotes.at(-1);
      if (last && (start - last.end) * frameSeconds >= 3) heldNotes = [];
      heldNotes = heldNotes.filter(held => (frameIndex - held.end) * frameSeconds <= 8);
      heldNotes.push({ start, end: frameIndex, pitch: Math.round(12 * Math.log2(note / 440)) });
    }
    if (noteFrames > 5) heldNotes.at(-1).end = frameIndex;
    return chordFrames >= 9 || (noteFrames >= 5 && heldNotes.length >= 3 &&
      new Set(heldNotes.map(held => held.pitch)).size >= 2);
  }

  const frame = Buffer.alloc(frameBytes);
  const bins = [];
  let filled = 0;
  let readFrame = true;
  function read(bytes) {
    for (let offset = 0; offset < bytes.length;) {
      const count = Math.min(frameBytes - filled, bytes.length - offset);
      if (readFrame) bytes.copy(frame, filled, offset, offset + count);
      offset += count;
      filled += count;
      if (filled !== frameBytes) continue;
      if (readFrame) {
        const positive = hear(frame);
        if (!collectCoverage && positive) return true;
        if (collectCoverage) {
          const index = Math.floor(frameIndex * frameSeconds);
          const bin = bins[index] ??= { frames: 0, hits: 0 };
          bin.frames++;
          if (positive) bin.hits++;
        }
      }
      readFrame = !readFrame;
      filled = 0;
    }
    return false;
  }
  function coverage(duration) {
    const seconds = duration > 0 ? duration : (frameIndex + 1) * frameSeconds;
    const ranges = [];
    for (const [index, bin] of bins.entries()) {
      if (index >= seconds || !bin || bin.hits < Math.max(1, Math.ceil(bin.frames * 0.20))) continue;
      const end = Math.min(index + 1, seconds);
      if (ranges.at(-1)?.endMs === index * 1000) ranges.at(-1).endMs = Math.round(end * 1000);
      else ranges.push({ startMs: index * 1000, endMs: Math.round(end * 1000) });
    }
    const milliseconds = ranges.reduce((sum, range) => sum + range.endMs - range.startMs, 0);
    return { musicCoverage: seconds > 0 ? Math.min(1, milliseconds / (seconds * 1000)) : 0, musicRanges: ranges };
  }
  return { read, coverage };
}

export async function inspectAudioForAnalysis(input, {
  inputArgs = ['-protocol_whitelist', 'file'],
  signal, detectMusic = true, collectMusicCoverage = false, mediaPath, mediaDurationSeconds,
} = {}) {
  signal?.throwIfAborted();
  const hasMusic = detectMusic ? musicEvidence(collectMusicCoverage) : undefined;
  const clock = collectMusicCoverage ? await probe(mediaPath ?? input, { signal, inputArgs }).catch(() => undefined) : undefined;
  signal?.throwIfAborted();
  const limit = mediaDurationSeconds > 0 ? mediaDurationSeconds : clock?.durationSeconds;
  const origin = Number.isFinite(clock?.startSeconds) ? clock.startSeconds : 0;
  const filter = collectMusicCoverage ? [
    `asetpts=PTS-(${origin.toFixed(6)})/TB`,
    ...(limit > 0 ? [`atrim=end=${limit.toFixed(6)}`] : []),
    'aresample=async=1:first_pts=0', 'volumedetect',
  ].join(',') : 'volumedetect';
  const child = spawn(ffmpegPath, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-xerror',
    ...(collectMusicCoverage ? ['-copyts'] : []),
    ...inputArgs, '-i', input, '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', filter,
    '-ac', '2', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
  ], { signal, env: cleanEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const finished = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => {});
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics = (diagnostics + data.toString()).slice(-16_384); });

  try {
    const stream = child.stdout[Symbol.asyncIterator]();
    for (;;) {
      const watchdog = setTimeout(() => child.kill(), 30_000).unref();
      const { value, done } = await stream.next().finally(() => clearTimeout(watchdog));
      if (done) break;
      signal?.throwIfAborted();
      // Stop decoding after a positive gate. The DSP pass owns timeline decisions.
      if (hasMusic?.read(value)) return {};
    }

    const code = await finished;
    signal?.throwIfAborted();
    if (code !== 0) {
      const missingAudio = /Stream map ['"]0:a:0['"] matches no streams/i.test(diagnostics) ||
        (/Stream map ['"]{2} matches no streams/i.test(diagnostics) &&
          /Failed to set value ['"]0:a:0['"] for option ['"]map['"]/i.test(diagnostics));
      if (missingAudio) return { reason: 'no_audio' };
      throw Object.assign(new Error('Audio preflight could not inspect the decoded signal.'), { code: 'audio_preflight_failed' });
    }

    // volumedetect measures the source's PCM before low-rate stereo output.
    // Its 16-bit floor of -91 dB represents digital silence in this meter.
    const max = diagnostics.match(/\bmax_volume:\s*(-?[\d.]+|-inf)\s*dB/i)?.[1];
    if (max === '-inf' || Number(max) <= -90.9 || (max === undefined && /\bn_samples:\s*0\b/.test(diagnostics))) {
      return { reason: 'silent' };
    }
    if (max === undefined) {
      throw Object.assign(new Error('Audio preflight could not measure signal levels.'), { code: 'audio_preflight_failed' });
    }
    const coverage = collectMusicCoverage ? hasMusic?.coverage(limit) : undefined;
    if (coverage?.musicRanges.length) return coverage;
    return detectMusic ? { reason: 'no_obvious_bgm' } : {};
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.stdout.destroy();
    await finished;
  }
}
