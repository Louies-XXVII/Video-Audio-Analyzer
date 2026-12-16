import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { deflateSync, crc32 } from 'node:zlib';
import { cleanEnv, ffmpegPath, ffprobePath, localVideoInputArgs } from './windows-runtime.mjs';

const run = promisify(execFile);
const inputArgs = localVideoInputArgs({ audio: true });

const sampleRateHz = 24000;
const windowSamples = 1024;
const dbMin = -85;
const dbMax = 0;
const maxWindowSeconds = 15;
const maxChannelCount = 32;
const imageWidth = 936;
const imageHeight = 438;
const plot = { x: 74, y: 72, width: 764, height: 300 };
const legacyLayout = {
  width: imageWidth, plot, titleY: 17, titleScale: 3, frequencyLabelY: 50,
  axisScale: 2, timeLabelY: 412, tickSize: 6, barX: 862, barWidth: 16,
};
const topColor = 250;
const textColor = 251;
const axisColor = 252;
const background = 253;

export const SPECTROGRAM_MIN_POINTS_PER_SECOND = 5;
export const SPECTROGRAM_MAX_POINTS_PER_SECOND = 30;
export const SPECTROGRAM_MAX_POINTS_PER_PAGE = 1936;
const compactPlotMargins = 112;
const compactChartHeight = 192;
const compactMinPlotWidth = 304;

export function spectrogramPagePointLimit(maxDimension) {
  return Math.min(SPECTROGRAM_MAX_POINTS_PER_PAGE, maxDimension - compactPlotMargins);
}

export function spectrogramImageGeometry(pointCount) {
  if (!Number.isInteger(pointCount) || pointCount < 1 || pointCount > SPECTROGRAM_MAX_POINTS_PER_PAGE) {
    throw new RangeError('Invalid spectrogram page point count.');
  }
  return { width: Math.max(compactMinPlotWidth, pointCount) + compactPlotMargins, height: compactChartHeight };
}

export function spectrogramTimelinePointCount(durationSeconds, pointsPerSecond) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isInteger(pointsPerSecond) ||
      pointsPerSecond < SPECTROGRAM_MIN_POINTS_PER_SECOND || pointsPerSecond > SPECTROGRAM_MAX_POINTS_PER_SECOND) return 0;
  const count = Math.ceil(durationSeconds * pointsPerSecond);
  if (!Number.isSafeInteger(count)) return 0;
  // Multiplication can round a point exactly at the video end up to a fractional count.
  return (count - 1) / pointsPerSecond < durationSeconds ? count : count - 1;
}

const glyphs = {
  '0': [14, 17, 19, 21, 25, 17, 14], '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 2, 4, 8, 31], '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 16, 30, 1, 1, 30],
  '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14], '9': [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14], D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14], K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31], M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 17, 25, 21, 19, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14], P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4],
  Y: [17, 17, 10, 4, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  ':': [0, 4, 4, 0, 4, 4, 0], '.': [0, 0, 0, 0, 0, 4, 4],
  '-': [0, 0, 0, 14, 0, 0, 0], '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
};

const heatStops = [
  [8, 12, 23], [52, 44, 115], [138, 47, 133],
  [218, 87, 72], [252, 180, 82], [255, 249, 208],
];
const palette = Buffer.alloc(256 * 3);
for (let color = 0; color <= topColor; color++) {
  const step = color * (heatStops.length - 1) / topColor;
  const lo = Math.min(Math.floor(step), heatStops.length - 2);
  for (let channel = 0; channel < 3; channel++) {
    palette[color * 3 + channel] = Math.round(heatStops[lo][channel] +
      (heatStops[lo + 1][channel] - heatStops[lo][channel]) * (step - lo));
  }
}
for (const [color, rgb] of [
  [textColor, [25, 32, 49]], [axisColor, [86, 96, 121]], [background, [248, 249, 252]],
]) palette.set(rgb, color * 3);

function rectangle(pixels, x, y, width, height, color, stride = imageWidth) {
  for (let row = y; row < y + height; row++) {
    pixels.fill(color, row * stride + x, row * stride + x + width);
  }
}

function label(pixels, value, x, y, align = 'left', scale = 2, stride = imageWidth) {
  const labelWidth = (value.length * 6 - 1) * scale;
  let left = align === 'center' ? x - Math.floor(labelWidth / 2) : align === 'right' ? x - labelWidth : x;
  left = Math.max(0, Math.min(left, stride - labelWidth));
  for (const [index, letter] of [...value].entries()) {
    const rows = glyphs[letter];
    if (!rows) continue;
    for (let row = 0; row < rows.length; row++) {
      for (let col = 0; col < 5; col++) {
        if (rows[row] & (16 >> col)) {
          rectangle(pixels, left + (index * 6 + col) * scale, y + row * scale, scale, scale, textColor, stride);
        }
      }
    }
  }
}

function formatTime(time) {
  const scale = 1000;
  const whole = Math.round(time * scale);
  const hour = Math.floor(whole / (3600 * scale));
  const minute = Math.floor(whole / (60 * scale)) % 60;
  const second = Math.floor(whole / scale) % 60;
  const stamp = [hour, minute, second].map(value => String(value).padStart(2, '0')).join(':');
  return stamp + '.' + String(whole % scale).padStart(3, '0');
}

function drawAxes(pixels, startSeconds, endSeconds, layout) {
  const { plot, width, titleY, titleScale, frequencyLabelY, axisScale, timeLabelY, tickSize, barX, barWidth } = layout;
  const bottom = plot.y + plot.height;
  rectangle(pixels, plot.x - 1, plot.y, 1, plot.height, axisColor, width);
  rectangle(pixels, plot.x - 1, bottom, plot.width + 1, 1, axisColor, width);

  label(pixels, 'AUDIO SPECTROGRAM', plot.x, titleY, 'left', titleScale, width);
  label(pixels, 'FREQUENCY (KHZ)', plot.x, frequencyLabelY, 'left', axisScale, width);
  const halfTickLabel = Math.floor(7 * axisScale / 2);
  for (let hz = 0; hz <= sampleRateHz / 2; hz += 3000) {
    const y = bottom - Math.round(hz * plot.height / (sampleRateHz / 2));
    rectangle(pixels, plot.x - tickSize, y, tickSize, 1, axisColor, width);
    label(pixels, String(hz / 1000), plot.x - tickSize * 2, y - halfTickLabel, 'right', axisScale, width);
  }
  const duration = endSeconds - startSeconds;
  for (let tick = 0; tick <= 4; tick++) {
    const x = plot.x + Math.round(tick * (plot.width - 1) / 4);
    rectangle(pixels, x, bottom, 1, tickSize + 1, axisColor, width);
    label(pixels, formatTime(startSeconds + tick * duration / 4), x, bottom + tickSize * 2, 'center', axisScale, width);
  }
  label(pixels, 'ORIGINAL VIDEO TIME', plot.x + Math.floor(plot.width / 2), timeLabelY, 'center', axisScale, width);

  label(pixels, 'DBFS', barX, frequencyLabelY, 'left', axisScale, width);
  for (let row = 0; row < plot.height; row++) {
    rectangle(pixels, barX, plot.y + row, barWidth, 1, Math.round(topColor * (1 - row / (plot.height - 1))), width);
  }
  for (const db of [dbMin, -60, -40, -20, dbMax]) {
    const y = plot.y + Math.round((plot.height - 1) * (dbMax - db) / (dbMax - dbMin));
    rectangle(pixels, barX + barWidth, y, 4, 1, axisColor, width);
    label(pixels, String(db), barX + barWidth + 7, y - halfTickLabel, 'left', axisScale, width);
  }
}

function pngChunk(name, payload) {
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write(name, 4, 'ascii');
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function encodePng(pixels, width = imageWidth, height = imageHeight) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 3; // An indexed PNG bounds the encoded size even for noisy audio.
  const lines = Buffer.alloc(height * (width + 1));
  for (let y = 0; y < height; y++) {
    pixels.copy(lines, y * (width + 1) + 1, y * width, (y + 1) * width);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    pngChunk('PLTE', palette), pngChunk('IDAT', deflateSync(lines)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const bitReversed = new Uint16Array(windowSamples);
for (let i = 1; i < windowSamples; i++) {
  bitReversed[i] = (bitReversed[i >> 1] >> 1) | ((i & 1) * (windowSamples / 2));
}
const window = Float64Array.from({ length: windowSamples }, (_, i) =>
  0.5 - 0.5 * Math.cos(2 * Math.PI * i / (windowSamples - 1)));
const windowSum = window.reduce((sum, gain) => sum + gain, 0);
const cos = Float64Array.from({ length: windowSamples / 2 }, (_, i) => Math.cos(2 * Math.PI * i / windowSamples));
const sin = Float64Array.from({ length: windowSamples / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / windowSamples));

function transform(real, imag) {
  for (let length = 2; length <= windowSamples; length *= 2) {
    const half = length / 2;
    for (let start = 0; start < windowSamples; start += length) {
      for (let j = 0; j < half; j++) {
        const a = start + j;
        const b = a + half;
        const k = j * (windowSamples / length);
        const re = real[b] * cos[k] - imag[b] * sin[k];
        const im = real[b] * sin[k] + imag[b] * cos[k];
        real[b] = real[a] - re;
        imag[b] = imag[a] - im;
        real[a] += re;
        imag[a] += im;
      }
    }
  }
}

function createSpectrumPainter({ plot, width }, channels) {
  const real = new Float64Array(windowSamples);
  const imag = new Float64Array(windowSamples);
  const power = new Float64Array(windowSamples / 2 + 1);
  const binRanges = Array.from({ length: plot.height }, (_, row) => {
    const bin = (plot.height - 1 - row) * (windowSamples / 2) / (plot.height - 1);
    const half = (windowSamples / 2) / (plot.height - 1) / 2;
    return [Math.max(0, Math.ceil(bin - half)), Math.min(windowSamples / 2, Math.floor(bin + half))];
  });

  return (pixels, left, right, sampleAt) => {
    power.fill(0);
    for (let channel = 0; channel < channels; channel++) {
      let hasSignal = false;
      for (let i = 0; i < windowSamples; i++) {
        const sample = sampleAt(i, channel) * window[i];
        real[bitReversed[i]] = sample;
        hasSignal ||= sample !== 0;
      }
      if (!hasSignal) continue;
      imag.fill(0);
      transform(real, imag);
      for (let bin = 0; bin < power.length; bin++) {
        // Correct Hann coherent gain so equal levels retain the same color between windows.
        const scale = (bin === 0 || bin === windowSamples / 2 ? 1 : 2) / windowSum;
        const value = (real[bin] ** 2 + imag[bin] ** 2) * scale ** 2;
        power[bin] = Math.max(power[bin], value);
      }
    }
    for (let row = 0; row < plot.height; row++) {
      const [lo, hi] = binRanges[row];
      let peak = 0;
      for (let bin = lo; bin <= hi; bin++) peak = Math.max(peak, power[bin]);
      const db = 10 * Math.log10(peak);
      const level = Math.max(0, Math.min(1, (db - dbMin) / (dbMax - dbMin)));
      const start = (plot.y + row) * width + plot.x;
      pixels.fill(Math.round(level * topColor), start + left, start + right);
    }
  };
}

function drawSpectra(pixels, samples, channels, timelineSamples) {
  const draw = createSpectrumPainter(legacyLayout, channels);
  const sampleCount = samples.length / channels;
  for (let x = 0; x < plot.width; x++) {
    const center = Math.floor((x + 0.5) * timelineSamples / plot.width);
    const first = center - windowSamples / 2;
    draw(pixels, x, x + 1, (i, channel) => {
      const index = first + i;
      return index >= 0 && index < sampleCount ? samples[index * channels + channel] : 0;
    });
  }
}

async function probe(path, options) {
  const { stdout } = await run(ffprobePath, [
    '-v', 'error', ...inputArgs, '-select_streams', 'a:0',
    '-show_entries', 'format=start_time:stream=channels', '-of', 'json', '-i', path,
  ], { ...options, maxBuffer: 65536, timeout: 12000 });
  const result = JSON.parse(stdout);
  const start = Number(result.format?.start_time);
  return { start: Number.isFinite(start) ? start : 0, channels: result.streams?.[0]?.channels };
}

export async function renderAudioSpectrum(source, startSeconds, endSeconds, workspace, signal) {
  const duration = endSeconds - startSeconds;
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
    startSeconds < 0 || duration <= 0 || duration > maxWindowSeconds) {
    return { status: 'invalid_range' };
  }
  if (signal?.aborted) return { status: 'cancelled' };
  const options = { cwd: workspace, env: cleanEnv(), signal, windowsHide: true, encoding: 'buffer' };
  const audioPath = source.audioPath ?? source.path;
  try {
    const audio = await probe(audioPath, options);
    if (audio.channels === undefined) return { status: 'no_audio' };
    if (!Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > maxChannelCount) {
      return { status: 'spectrum_unavailable', reason: 'unsupported_channels' };
    }
    const origin = source.audioPath ? (await probe(source.path, options)).start : audio.start;
    const start = origin + startSeconds;
    const end = origin + endSeconds;
    // Seek before the requested clock time and trim using original packet timestamps.
    const seek = Math.max(0, start - audio.start - 0.1);
    const filter = [
      'atrim=start=' + start.toFixed(6) + ':end=' + end.toFixed(6),
      'asetpts=PTS-(' + start.toFixed(6) + ')/TB',
      'aresample=' + sampleRateHz + ':async=1:first_pts=0:min_hard_comp=0.002',
    ].join(',');
    const { stdout } = await run(ffmpegPath, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-copyts',
      ...inputArgs, '-ss', seek.toFixed(6), '-i', audioPath, '-map', '0:a:0',
      '-af', filter, '-t', duration.toFixed(6), '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1',
    ], { ...options, timeout: 30000, maxBuffer: Math.ceil(duration * sampleRateHz * audio.channels * 4) + 65536 });

    if (signal?.aborted) return { status: 'cancelled' };
    const pcm = stdout.byteOffset % 4 === 0 ? stdout : Buffer.from(stdout);
    const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
    const pixels = Buffer.alloc(imageWidth * imageHeight, background);
    drawSpectra(pixels, samples, audio.channels, Math.round(duration * sampleRateHz));
    drawAxes(pixels, startSeconds, endSeconds, legacyLayout);
    return {
      status: 'ok', image: encodePng(pixels), mimeType: 'image/png',
      sampleRateHz, minHz: 0, maxHz: sampleRateHz / 2, dbMin, dbMax, windowSamples,
      channelMode: 'max_channel_power', channels: audio.channels,
    };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    return { status: 'spectrum_unavailable', reason: error?.killed ? 'audio_processing_timeout' : 'audio_decode_failed' };
  }
}

async function streamPcm(audioPath, start, end, seek, channels, options, visit) {
  const filter = [
    'atrim=start=' + start.toFixed(6) + ':end=' + end.toFixed(6),
    'asetpts=PTS-(' + start.toFixed(6) + ')/TB',
    'aresample=' + sampleRateHz + ':async=1:first_pts=0:min_hard_comp=0.002',
  ].join(',');
  const { cwd, env, signal, windowsHide } = options;
  const timeout = AbortSignal.timeout(90_000);
  const decodeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const child = spawn(ffmpegPath, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-copyts',
    ...inputArgs, '-ss', seek.toFixed(6), '-i', audioPath, '-map', '0:a:0',
    '-af', filter, '-t', (end - start).toFixed(6), '-ac', String(channels), '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1',
  ], { cwd, env, windowsHide, signal: decodeSignal, stdio: ['ignore', 'pipe', 'pipe'] });
  let processError;
  child.on('error', error => { processError = error; });
  child.stderr.resume();
  const exit = new Promise(resolve => child.once('close', resolve));
  const frameBytes = 4 * channels;
  let carry = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const complete = bytes.length - bytes.length % frameBytes;
      const aligned = bytes.byteOffset % 4 === 0 ? bytes : Buffer.from(bytes);
      visit(new Float32Array(aligned.buffer, aligned.byteOffset, complete / 4));
      carry = bytes.subarray(complete);
    }
    const code = await exit;
    if (!decodeSignal.aborted && child.signalCode) {
      throw Object.assign(new Error('The audio decoder stopped unexpectedly.'), { code: 'engine_disconnected' });
    }
    if (processError || code !== 0 || carry.length) {
      throw new Error('audio_decode_failed');
    }
  } catch (error) {
    if (timeout.aborted) throw new Error('audio_processing_timeout', { cause: error });
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
}

export async function renderUniformAudioSpectrum(source, range, workspace, signal) {
  const { startPoint, pointCount, pointsPerSecond, durationSeconds } = range ?? {};
  const totalPoints = spectrogramTimelinePointCount(durationSeconds, pointsPerSecond);
  if (!totalPoints || !Number.isSafeInteger(startPoint) || startPoint < 0 ||
      !Number.isInteger(pointCount) || pointCount < 1 || pointCount > SPECTROGRAM_MAX_POINTS_PER_PAGE ||
      pointCount > totalPoints - startPoint) {
    return { status: 'invalid_range' };
  }
  if (signal?.aborted) return { status: 'cancelled' };
  const startSeconds = startPoint / pointsPerSecond;
  const endSeconds = Math.min(durationSeconds, (startPoint + pointCount) / pointsPerSecond);
  const options = { cwd: workspace, env: cleanEnv(), signal, windowsHide: true, encoding: 'buffer' };
  const audioPath = source.audioPath ?? source.path;
  try {
    const audio = await probe(audioPath, options);
    if (audio.channels === undefined) return { status: 'no_audio' };
    if (!Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > maxChannelCount) {
      return { status: 'spectrum_unavailable', reason: 'unsupported_channels' };
    }
    const origin = source.audioPath ? (await probe(source.path, options)).start : audio.start;
    const halfWindow = windowSamples / 2;
    // Include the left FFT context of a later page so chart boundaries do not change the power at its first point.
    const decodeStartFrame = Math.max(0, Math.round(startSeconds * sampleRateHz) - halfWindow);
    const start = origin + decodeStartFrame / sampleRateHz;
    const end = origin + endSeconds;
    const seek = Math.max(0, start - audio.start - 0.1);
    const channels = Math.min(audio.channels, 2);
    const { width, height } = spectrogramImageGeometry(pointCount);
    const layout = {
      width, plot: { x: 48, y: 36, width: width - compactPlotMargins, height: 128 },
      titleY: 5, titleScale: 2, frequencyLabelY: 24, axisScale: 1, timeLabelY: 183,
      tickSize: 4, barX: width - 53, barWidth: 12,
    };
    const pixels = Buffer.alloc(width * height, background);
    const draw = createSpectrumPainter(layout, channels);
    const history = new Float32Array(windowSamples * channels);
    const windowMask = windowSamples - 1;
    let decodedFrames = 0;
    let point = 0;
    const centerAt = index => Math.round((startPoint + index) * sampleRateHz / pointsPerSecond) - decodeStartFrame;
    const gridWidth = Math.min(pointCount, pointsPerSecond * (endSeconds - startSeconds));
    const plotColumnAt = index => Math.floor(index * layout.plot.width / gridWidth);
    let rightEdge = centerAt(0) + halfWindow;
    const drawPoint = () => {
      const windowStart = centerAt(point) - halfWindow;
      const oldest = Math.max(0, decodedFrames - windowSamples);
      const left = plotColumnAt(point);
      const right = point + 1 === pointCount ? layout.plot.width : plotColumnAt(point + 1);
      draw(pixels, left, right, (i, channel) => {
        const index = windowStart + i;
        return index >= oldest && index < decodedFrames ? history[(index & windowMask) * channels + channel] : 0;
      });
      point += 1;
      rightEdge = point < pointCount ? centerAt(point) + halfWindow : Infinity;
    };
    await streamPcm(audioPath, start, end, seek, channels, options, values => {
      for (let offset = 0; offset < values.length && point < pointCount; offset += channels) {
        const writeAt = (decodedFrames & windowMask) * channels;
        for (let channel = 0; channel < channels; channel++) history[writeAt + channel] = values[offset + channel];
        decodedFrames++;
        if (decodedFrames === rightEdge) drawPoint();
      }
    });
    if (signal?.aborted) return { status: 'cancelled' };
    while (point < pointCount) drawPoint();
    drawAxes(pixels, startSeconds, endSeconds, layout);
    return {
      status: 'ok', image: encodePng(pixels, width, height), mimeType: 'image/png',
      width, height, startSeconds, endSeconds,
      startPoint, pointCount, pointsPerSecond, firstPointSeconds: startSeconds,
      lastPointSeconds: (startPoint + pointCount - 1) / pointsPerSecond,
      minHz: 0, maxHz: sampleRateHz / 2, dbMin, dbMax, windowSamples, sampleRateHz,
      channelMode: audio.channels > 2 ? 'max_downmixed_stereo_channel_power' : 'max_channel_power',
      channels, sourceChannels: audio.channels,
    };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    return { status: 'spectrum_unavailable', reason: error?.code === 'engine_disconnected' ? error.code
      : error?.killed || error?.message === 'audio_processing_timeout' ? 'audio_processing_timeout' : 'audio_decode_failed' };
  }
}
