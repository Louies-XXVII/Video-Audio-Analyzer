
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';
import { probe } from './audio-dsp/audio.js';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('./bin/', import.meta.url));

function findExecutable() {
  if (process.platform !== 'win32') return undefined;
  for (const name of ['audio-analyzer-rs.exe', 'cli.exe', 'mcp-server.exe']) {
    const path = join(bin, name);
    if (existsSync(path)) return { path, mcp: name === 'mcp-server.exe' };
  }
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    const absolute = folder.trim().replace(/^"|"$/g, '');
    if (!isAbsolute(absolute)) continue;
    const path = join(absolute, 'audio-analyzer-rs.exe');
    if (existsSync(path)) return { path, mcp: false };
  }
  return undefined;
}

const number = /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)$/u;
const finiteNumber = value => typeof value === 'string' && number.test(value.trim()) ? Number(value) : undefined;
const values = entries => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

function parseTimeSeries(report) {
  const lines = report.split(/\r?\n/u);
  const header = lines.findIndex(line => line.startsWith('# time_s\t'));
  if (header < 0) return undefined;
  const columns = lines[header].slice(2).split('\t');
  const selected = {
    time_s: 'timeSeconds',
    centroid_hz: 'centroidHz',
    bandwidth_hz: 'bandwidthHz',
    rolloff_hz: 'rolloffHz',
    flatness: 'flatness',
    perc_ratio: 'percussiveRatio',
    phase_corr: 'phaseCorrelation',
    stereo_w: 'stereoWidth',
  };
  const indices = columns.map((column, index) => [selected[column], index]).filter(([key]) => key);
  const result = [];
  for (const line of lines.slice(header + 1)) {
    const cells = line.split('\t');
    if (cells.length !== columns.length) break;
    const row = values(Object.fromEntries(indices.map(([key, index]) => [key, finiteNumber(cells[index])])));
    if (row.timeSeconds !== undefined) result.push(row);
  }
  return result.length ? result : undefined;
}

export function parseRustAudioReport(report) {
  if (typeof report !== 'string' || report.startsWith('Error:')) return undefined;
  const read = expression => finiteNumber(report.match(expression)?.[1]);
  const mfcc = report.match(/^\s*MFCCs? \(timbre\):\s*\[([^\]\r\n]+)\]/miu)?.[1].split(',').map(finiteNumber);
  const percussiveRatio = read(/^\s*Percussive ratio:\s*([.0-9]+)/miu);
  const phase = report.match(/^\s*Phase correlation:\s*([-.\d]+) avg,\s*([-.\d]+) min/miu);
  const width = report.match(/^\s*Stereo width:\s*([-.\d]+) avg,\s*([-.\d]+) max/miu);
  const loudness = values({
    integratedLufs: read(/^\s*Integrated:\s*([-.\d]+)\s+LUFS/miu),
    truePeakDbtp: read(/^\s*True peak:\s*([-.\d]+)\s+dBTP/miu),
    loudnessRangeLu: read(/^\s*Loudness range:\s*([-.\d]+)\s+LU(?:\s|$)/miu),
  });
  const mono = /^\s*Source: mono file/miu.test(report);
  const stereo = mono ? { applicable: false } : values({
    averageWidth: finiteNumber(width?.[1]),
    maxWidth: finiteNumber(width?.[2]),
    averagePhaseCorrelation: finiteNumber(phase?.[1]),
    minPhaseCorrelation: finiteNumber(phase?.[2]),
    negativePhasePercent: read(/^\s*Phase warnings:\s*([.\d]+)%/miu),
    balance: read(/^\s*Balance:\s*([-.\d]+)/miu),
  });
  const features = values({
    timbre: mfcc?.length === 13 && mfcc.every(value => value !== undefined) ? { mfcc } : undefined,
    hpss: percussiveRatio >= 0 && percussiveRatio <= 1
      ? { harmonicRatio: Math.round((1 - percussiveRatio) * 1000) / 1000, percussiveRatio } : undefined,
    loudness: Object.keys(loudness).length ? loudness : undefined,
    stereo: Object.keys(stereo).length ? stereo : undefined,
    timeSeries: parseTimeSeries(report),
  });
  const hasMeasurements = features.timbre || features.hpss || features.loudness || features.timeSeries ||
    (!mono && features.stereo);
  if (!hasMeasurements) return undefined;
  return {
    analyzedSeconds: read(/\bDuration:\s*([.\d]+)\s+sec/iu),
    ...features,
  };
}

async function openMcp(path, { cwd, signal, resolution }) {
  const client = new Client({ name: 'video-analysis-audio-engine', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: path, cwd, env: cleanEnv(), stderr: 'pipe', maxBufferSize: 512_000,
  });
  const panic = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, panic.signal]) : panic.signal;
  const close = () => client.close().catch(() => {});
  transport.stderr.on('data', chunk => {
    if (chunk.toString().includes('panicked at')) panic.abort();
  });
  try {
    await client.connect(transport, { signal: activeSignal, timeout: 3_000 });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    async analyze(input) {
      const reply = await client.callTool({
        name: 'full_analysis',
        // An explicit range skips the upstream whole-file section detector;
        // dsh-better-ears already supplies section boundaries.
        arguments: { path: input, start_time: 0, resolution: resolution ?? 'low' },
      }, undefined, { signal: activeSignal, timeout: 45_000 });
      activeSignal.throwIfAborted();
      if (reply.isError) return undefined;
      return reply.content?.filter(item => item.type === 'text').map(item => item.text).join('\n');
    },
  };
}

const sampleRate = 48_000;
const sampleBytes = 2;
const chunkSeconds = 30;
const maxSeriesRows = 8192;
// Skip windows with peak amplitude at or below about -72 dBFS.
const quietPeak = 8;

function isQuiet(pcm) {
  for (let offset = 0; offset < pcm.length; offset += sampleBytes) {
    if (Math.abs(pcm.readInt16LE(offset)) > quietPeak) return false;
  }
  return true;
}

function wavHeader(size, channels) {
  const frameBytes = channels * sampleBytes;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + size, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * frameBytes, 28);
  header.writeUInt16LE(frameBytes, 32);
  header.writeUInt16LE(sampleBytes * 8, 34);
  header.write('data', 36);
  header.writeUInt32LE(size, 40);
  return header;
}

function readLoudness(stderr) {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const read = expression => finiteNumber(summary.match(expression)?.[1]);
  const loudness = values({
    integratedLufs: read(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/u),
    loudnessRangeLu: read(/LRA:\s*(-?\d+(?:\.\d+)?)\s*LU/u),
    truePeakDbtp: read(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/u),
  });
  return Object.keys(loudness).length ? loudness : undefined;
}

async function decodeInChunks(input, channels, { inputArgs, signal, seekSeconds, durationLimit }, analyzeChunk) {
  // Trim before the meter as well as at the output, so EBU does not include
  // a loud frame past the requested end.
  const filter = (durationLimit === undefined ? '' : 'atrim=duration=' + durationLimit + ',') + 'ebur128=peak=true';
  const child = spawn(ffmpegPath, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-xerror', ...inputArgs,
    ...(seekSeconds > 0 ? ['-ss', String(seekSeconds)] : []), '-i', input,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', filter,
    ...(durationLimit === undefined ? [] : ['-t', String(durationLimit)]),
    '-ac', String(channels), '-ar', String(sampleRate), '-f', 's16le', 'pipe:1',
  ], { signal, windowsHide: true, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => {});
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-8192); });

  const secondBytes = sampleRate * channels * sampleBytes;
  const chunkBytes = secondBytes * chunkSeconds;
  // Keep a quarter second of lookahead to avoid feeding the FFT a tiny final block.
  const buffer = Buffer.allocUnsafe(chunkBytes + secondBytes / 4);
  const stream = child.stdout[Symbol.asyncIterator]();
  let used = 0;
  try {
    for (;;) {
      // Bound a hung decoder without timing out a valid, arbitrarily long recording.
      const watchdog = setTimeout(() => child.kill(), 30_000).unref();
      const { value, done } = await stream.next().finally(() => clearTimeout(watchdog));
      if (done) break;
      for (let offset = 0; offset < value.length;) {
        const copied = value.copy(buffer, used, offset);
        offset += copied;
        used += copied;
        if (used !== buffer.length) continue;
        await analyzeChunk(buffer.subarray(0, chunkBytes), chunkSeconds);
        buffer.copy(buffer, 0, chunkBytes, used);
        used -= chunkBytes;
      }
    }
    signal?.throwIfAborted();
    if (await exited !== 0 || used % (channels * sampleBytes) !== 0) {
      throw new Error('Incomplete PCM decode');
    }
    if (used > 0) await analyzeChunk(buffer.subarray(0, used), used / secondBytes);
    return readLoudness(stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.stdout.destroy();
    child.stderr.destroy();
    await exited;
  }
}

function collectMetrics(startSeconds) {
  const averages = new Map();
  const extrema = {};
  const rustChunkStats = { analyzed: 0, skippedSilent: 0, skippedFailed: 0 };
  let elapsed = 0;
  let analyzedSeconds = 0;
  let index = 0;
  let stride = 1;
  let series = [];
  let last;

  function average(key, value, seconds) {
    if (!Number.isFinite(value)) return;
    const entry = averages.get(key) ?? { sum: 0, weight: 0 };
    entry.sum += value * seconds;
    entry.weight += seconds;
    averages.set(key, entry);
  }

  return {
    skip(reason, duration) {
      rustChunkStats[reason]++;
      elapsed += duration;
    },

    add(result, duration) {
      rustChunkStats.analyzed++;
      analyzedSeconds += duration;
      result.timbre?.mfcc.forEach((value, index) => average(index, value, duration));
      average('percussiveRatio', result.hpss?.percussiveRatio, duration);
      const stereo = result.stereo;
      for (const key of ['averageWidth', 'averagePhaseCorrelation', 'balance']) average(key, stereo?.[key], duration);
      if (stereo?.averagePhaseCorrelation !== undefined) average('negativePhasePercent', stereo.negativePhasePercent ?? 0, duration);
      if (Number.isFinite(stereo?.maxWidth)) extrema.maxWidth = Math.max(extrema.maxWidth ?? -Infinity, stereo.maxWidth);
      if (Number.isFinite(stereo?.minPhaseCorrelation)) {
        extrema.minPhaseCorrelation = Math.min(extrema.minPhaseCorrelation ?? Infinity, stereo.minPhaseCorrelation);
      }

      for (const point of result.timeSeries ?? []) {
        if (point.timeSeconds < 0 || point.timeSeconds >= duration) continue;
        last = { ...point, timeSeconds: Number((point.timeSeconds + elapsed + startSeconds).toFixed(6)) };
        if (index % stride === 0) series.push(last);
        index += 1;
        if (series.length > maxSeriesRows) {
          series = series.filter((_, index) => index % 2 === 0);
          stride *= 2;
        }
      }
      elapsed += duration;
    },

    finish(channels, loudness) {
      if (!rustChunkStats.analyzed) return undefined;
      const value = key => {
        const entry = averages.get(key);
        return entry ? Number((entry.sum / entry.weight).toFixed(6)) : undefined;
      };
      const durationSeconds = Number(elapsed.toFixed(6));
      const stereo = values({ ...extrema, averageWidth: value('averageWidth'),
        averagePhaseCorrelation: value('averagePhaseCorrelation'),
        negativePhasePercent: value('negativePhasePercent'), balance: value('balance') });
      const mfcc = Array.from({ length: 13 }, (_, index) => value(index));
      const percussiveRatio = value('percussiveRatio');
      if (last && series.at(-1) !== last) series.push(last);
      return {
        analyzedSeconds: Number(analyzedSeconds.toFixed(6)),
        durationSeconds,
        truncated: false,
        coverage: {
          startSeconds,
          endSeconds: Number((startSeconds + elapsed).toFixed(6)),
          complete: rustChunkStats.skippedSilent === 0 && rustChunkStats.skippedFailed === 0,
        },
        ...(rustChunkStats.skippedSilent || rustChunkStats.skippedFailed ? { rustChunkStats } : {}),
        ...(stride > 1 && { compacted: true }),
        ...(mfcc.every(Number.isFinite) && { timbre: { mfcc } }),
        ...(percussiveRatio !== undefined && {
          hpss: { harmonicRatio: Number((1 - percussiveRatio).toFixed(6)), percussiveRatio },
        }),
        ...(loudness && { loudness }),
        ...(channels === 1 ? { stereo: { applicable: false } } : Object.keys(stereo).length && { stereo }),
        ...(series.length > 0 && { timeSeries: series }),
      };
    },
  };
}

/** Decode the requested audio range or full track into bounded PCM windows. */
export async function analyzeWithRust(
  inputPath, { directory, inputArgs = ['-protocol_whitelist', 'file'], signal,
    executable = findExecutable(), resolution, throwOnFailure = false,
    startSeconds, endSeconds, seekOffsetSeconds = 0 } = {},
) {
  if (!executable || signal?.aborted || (executable.mcp && !existsSync(executable.path))) return undefined;
  const rangeStart = startSeconds ?? 0;
  if (!Number.isFinite(rangeStart) || rangeStart < 0 || !Number.isFinite(seekOffsetSeconds) ||
      (endSeconds !== undefined && (!Number.isFinite(endSeconds) || endSeconds <= rangeStart))) {
    throw new RangeError('Invalid Rust audio analysis range');
  }
  const seekSeconds = startSeconds !== undefined || endSeconds !== undefined ? Math.max(0, rangeStart + seekOffsetSeconds) : 0;
  const durationLimit = endSeconds === undefined ? undefined : endSeconds - rangeStart;
  let scratch;
  let windowPath;
  let mcp;
  try {
    const input = resolve(inputPath);
    const { audio } = await probe(input, { inputArgs, signal });
    if (!audio.length || !audio[0].channels) return undefined;
    const channels = Math.min(2, audio[0].channels);
    scratch = await mkdtemp(join(resolve(directory ?? tmpdir()), 'audio-dsp-'));
    windowPath = join(scratch, 'source.wav');
    const options = { cwd: scratch, signal, windowsHide: true, env: cleanEnv() };
    const metrics = collectMetrics(rangeStart);
    const loudness = await decodeInChunks(input, channels, { inputArgs, signal, seekSeconds, durationLimit }, async (pcm, duration) => {
      signal?.throwIfAborted();
      if (isQuiet(pcm)) {
        metrics.skip('skippedSilent', duration);
        return;
      }
      await writeFile(windowPath, Buffer.concat([wavHeader(pcm.length, channels), pcm]));
      let result;
      try {
        if (executable.mcp) mcp ??= await openMcp(executable.path, { ...options, resolution });
        const report = mcp ? await mcp.analyze(windowPath)
          : (await exec(executable.path, [windowPath], { ...options, timeout: 45_000, maxBuffer: 512_000 })).stdout;
        result = parseRustAudioReport(report);
      } catch (error) {
        // A crashed tool must not poison the transport for later windows.
        await mcp?.close();
        mcp = undefined;
        signal?.throwIfAborted();
        if (error?.code === 'ENOENT') throw error;
      }
      if (result) metrics.add(result, duration);
      else metrics.skip('skippedFailed', duration);
    });
    return metrics.finish(channels, loudness);
  } catch (error) {
    if (throwOnFailure) throw error;
    return undefined;
  } finally {
    await mcp?.close();
    if (windowPath) await unlink(windowPath).catch(() => {});
    if (scratch) await rmdir(scratch).catch(() => {});
  }
}
