import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audioTimelineLimit } from '../video-extract-mcp-0.16.2/dist/media/ffmpeg.js';
import { cleanEnv, ffmpegPath, ffprobePath, localVideoInputArgs, stopEngineProcessTree } from './windows-runtime.mjs';

const worker = fileURLToPath(new URL('./whisper-worker.py', import.meta.url));
const bundledWhisperPython = fileURLToPath(new URL('../asr-runtime/.venv/Scripts/python.exe', import.meta.url));
const inputArgs = localVideoInputArgs({ audio: true });
inputArgs[3] += ',wav,flac';
const minimumFreeBytes = 1024 ** 3;
const maxWavBytes = 2 * 1024 ** 3;

async function run(command, args, { signal, timeout, ...options }) {
  signal?.throwIfAborted();
  let child;
  const completed = new Promise((resolve, reject) => {
    child = execFile(command, args, { ...options, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  const closed = child ? new Promise(resolve => child.once('close', resolve)) : undefined;
  let termination, stopped;
  const stop = reason => {
    // A Python venv launcher can leave the interpreter and native worker alive after its own exit.
    stopped ??= reason;
    termination ??= stopEngineProcessTree(child).then(() => {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    });
  };
  const abort = () => stop(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = timeout > 0 ? setTimeout(() => stop(Object.assign(new Error('Local audio worker timed out.'), {
    code: 'ETIMEDOUT',
  })), timeout).unref() : undefined;
  try {
    return await completed;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    await termination;
    await closed;
    if (stopped) throw stopped;
  }
}

async function probe(path, options) {
  const output = await run(ffprobePath, [
    '-v', 'error', ...inputArgs, '-select_streams', 'a:0',
    '-show_entries', 'format=start_time,duration:stream=index', '-of', 'json', '-i', path,
  ], { ...options, timeout: 12_000 });
  const info = JSON.parse(output);
  const duration = Number(info.format?.duration);
  return {
    hasAudio: Number.isInteger(info.streams?.[0]?.index),
    origin: normalizeMediaOriginSeconds(info.format?.start_time),
    duration: Number.isSafeInteger(Math.round(duration * 1e6)) && duration > 0 ? duration : 0,
  };
}

export function normalizeMediaOriginSeconds(value) {
  const seconds = Number(value);
  return Number.isSafeInteger(Math.round(seconds * 1e6)) ? seconds : 0;
}

function whisperEnvironment() {
  const env = cleanEnv({ download: true });
  for (const key of ['VIDEO_ASR_MODEL', 'VIDEO_ASR_DEVICE', 'VIDEO_ASR_COMPUTE_TYPE', 'VIDEO_ASR_LANGUAGE']) {
    if (process.env[key]?.trim()) env[key] = process.env[key].trim();
  }
  env.HF_HUB_DISABLE_TELEMETRY = '1';
  env.HF_HUB_DISABLE_PROGRESS_BARS = '1';
  return env;
}

function isNativePythonPath(path) {
  return /^[a-z]:[\\/]/i.test(path) && basename(path).toLowerCase() === 'python.exe' &&
    !/(?:^|[\\/])WindowsApps(?:[\\/]|$)|codex-?primary-?runtime|[\x00-\x1f]/iu.test(path);
}

async function checkedPython(path) {
  if (!isNativePythonPath(path)) return;
  const resolved = await realpath(path);
  if (!isNativePythonPath(resolved)) return;
  const entry = await stat(resolved);
  if (entry.isFile() && entry.size > 0) return resolved;
}

export async function resolveWhisperPython(configured = process.env.VIDEO_ASR_PYTHON) {
  const candidate = configured?.trim();
  if (process.platform !== 'win32') return candidate || 'python';
  const path = !candidate || /^python(?:\.exe)?$/i.test(candidate) ? bundledWhisperPython : candidate;
  try {
    const python = await checkedPython(path);
    if (!python) return;
    const originalDirectory = dirname(path);
    const originalIsVenv = basename(originalDirectory).toLowerCase() === 'scripts';
    const scripts = originalIsVenv ? originalDirectory : dirname(python);
    if (basename(scripts).toLowerCase() === 'scripts') {
      // The console launcher still depends on the base interpreter in pyvenv.cfg.
      const config = await readFile(join(dirname(scripts), 'pyvenv.cfg'), 'utf8');
      const home = /^home[ \t]*=[ \t]*(.+)$/im.exec(config)?.[1].trim();
      if (!home || !await checkedPython(join(home, 'python.exe'))) return;
      for (const match of config.matchAll(/^(?:base-)?executable[ \t]*=[ \t]*(.+)$/gim)) {
        if (!await checkedPython(match[1].trim())) return;
      }
    }
    return originalIsVenv ? path : python;
  } catch {
    return undefined;
  }
}

async function encodeAlignedAudio(source, wav, directory, audio, options, denoise,
  { channels = 1, sampleRate = 16_000 } = {}) {
  const audioPath = source.audioPath ?? source.path;
  const reference = audioPath === source.path ? audio : await probe(source.path, options);
  const durationLimit = audioTimelineLimit(audio, reference);
  const space = await statfs(directory);
  const outputLimit = Math.min(maxWavBytes, space.bavail * space.bsize - minimumFreeBytes);
  if (outputLimit <= 0) throw new Error('Insufficient room for ASR audio.');
  // Retain offsets and gaps on the original video timeline in the zero-based WAV.
  const filters = [
    `asetpts=PTS-(${reference.origin.toFixed(6)})/TB`,
    ...(durationLimit ? [`atrim=end=${durationLimit.toFixed(6)}`] : []),
    `aresample=${sampleRate}:async=1:first_pts=0`,
    ...(denoise ? ['highpass=f=150', 'lowpass=f=3800', 'afftdn'] : []),
  ];
  await run(ffmpegPath, [
    '-nostdin', '-v', 'error', '-copyts', ...inputArgs, '-i', audioPath, '-map', '0:a:0',
    '-af', filters.join(','), '-ac', String(channels), '-ar', String(sampleRate), '-c:a', 'pcm_s16le',
    '-fs', String(outputLimit), wav,
  ], options);
  if ((await stat(wav)).size >= outputLimit) throw new Error('ASR audio exceeded its workspace limit.');
  return durationLimit;
}

export async function prepareEngineAsrAudio(source, directory, signal, format) {
  const options = { cwd: directory, env: cleanEnv(), signal, maxBuffer: 65_536 };
  const audio = await probe(source.audioPath ?? source.path, options);
  if (!audio.hasAudio) return undefined;
  const wav = join(directory, 'audio.wav');
  const limit = await encodeAlignedAudio(source, wav, directory, audio, options, false, format);
  const { duration } = await probe(wav, options);
  const durationMs = Math.floor(Math.min(duration, limit || Infinity) * 1000);
  return durationMs > 0 ? { path: wav, durationMs } : undefined;
}

export async function transcribeLocalWhisper(source, directory, signal, { speechActivity = false } = {}) {
  signal?.throwIfAborted();
  const options = { cwd: directory, env: cleanEnv(), signal, maxBuffer: 65_536 };
  const audioPath = source.audioPath ?? source.path;
  let workspace;
  let failureReason = 'audio_processing_failed';
  try {
    const audio = await probe(audioPath, options);
    if (!audio.hasAudio) return { status: 'unavailable', reason: 'no_audio' };
    const python = await resolveWhisperPython();
    if (!python) return { status: 'failed', reason: 'speech_transcript_unavailable' };
    workspace = await mkdtemp(join(directory, 'whisper-'));
    const wav = join(workspace, 'audio.wav');
    const durationLimit = await encodeAlignedAudio(source, wav, directory, audio, options, process.env.VIDEO_ASR_DENOISE === '1');

    failureReason = 'speech_transcript_unavailable';
    const audioDurationSeconds = durationLimit ? Math.min(audio.duration, durationLimit) : audio.duration;
    const timeout = Math.min(45 * 60_000, Math.max(5 * 60_000, (audioDurationSeconds || 300) * 3_000));
    // Pass the full timeline once. The worker can retry without VAD using the same WAV and loaded model.
    const text = await run(python, [
      '-E', '-B', '-X', 'utf8', worker, wav, ...(speechActivity ? ['--speech-activity'] : []),
    ], { ...options, env: whisperEnvironment(), maxBuffer: 16 * 1024 ** 2, timeout });
    const speech = JSON.parse(text);
    if (speech.status !== 'ready' || speech.source !== 'faster-whisper' || typeof speech.language !== 'string' ||
        !Array.isArray(speech.segments) || speech.segments.some(segment =>
          !Number.isFinite(segment?.startSeconds) || segment.startSeconds < 0 ||
          !Number.isFinite(segment.endSeconds) || segment.endSeconds < segment.startSeconds ||
          typeof segment.text !== 'string')) {
      return { status: 'failed', reason: failureReason };
    }
    return {
      status: 'ready', source: speech.source, language: speech.language,
      ...(Array.isArray(speech.speechActivity) && { speechActivity: speech.speechActivity }),
      segments: speech.segments.flatMap(({ startSeconds, endSeconds, text, confidence }) => {
        const end = durationLimit ? Math.min(endSeconds, durationLimit) : endSeconds;
        if (end <= startSeconds) return [];
        return [{ startSeconds, endSeconds: end, text,
          ...(['normal', 'unknown', 'low', 'very_low'].includes(confidence) && { confidence }) }];
      }),
    };
  } catch (error) {
    signal?.throwIfAborted();
    return { status: 'failed', reason: error?.signal ? 'engine_disconnected' : failureReason };
  } finally {
    if (workspace) await rm(workspace, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}
