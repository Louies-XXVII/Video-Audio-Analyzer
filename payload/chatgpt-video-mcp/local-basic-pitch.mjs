import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat, statfs } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWhisperPython } from './local-whisper.mjs';
import { cleanEnv, ffmpegPath, localVideoInputArgs } from './windows-runtime.mjs';

const worker = fileURLToPath(new URL('./basic-pitch-worker.py', import.meta.url));
const sampleRate = 22_050;
const maxWavBytes = 2 * 1024 ** 3;
const minimumFreeBytes = 1024 ** 3;
const maxJsonEvents = 10_000;
const maxScoreEventsBytes = 64 * 1024 ** 2;
const installCommand = "uv pip install --python <venv-python> --no-deps basic-pitch==0.4.0; " +
  "uv pip install --python <venv-python> onnxruntime pretty_midi librosa mir_eval 'resampy<0.4.3' 'setuptools<82' scikit-learn scipy";

function notInstalled() {
  return { status: 'unavailable', reason: 'basic_pitch_not_installed', installCommand };
}

function run(command, args, options) {
  let child;
  const completed = new Promise((resolveRun, reject) => {
    child = execFile(command, args, { ...options, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolveRun(stdout);
    });
  });
  const closed = child ? new Promise(resolveClose => child.once('close', resolveClose)) : undefined;
  return completed.finally(() => closed);
}

async function validateMidi(path) {
  if (!(await lstat(path)).isFile()) throw new Error('Invalid MIDI file');
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(14);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || header.toString('ascii', 0, 4) !== 'MThd' || header.readUInt32BE(4) !== 6) {
      throw new Error('Invalid MIDI header');
    }
  } finally {
    await file.close();
  }
}

function readyPayload(value, midiPath, offset, maxEvents) {
  const { notes, noteCount, pitchRange, pitchClassCounts, omittedNoteCount, startSeconds, endSeconds } = value;
  if (value.status !== 'ready' || value.engine !== 'basic-pitch' || value.provider !== 'CPUExecutionProvider' ||
      typeof value.midiPath !== 'string' || resolve(value.midiPath) !== midiPath ||
      value.midiTimeline !== 'segment_relative' || startSeconds !== 0 || !Number.isFinite(endSeconds) || endSeconds <= 0 ||
      !Array.isArray(notes) || notes.length > maxEvents || !Number.isSafeInteger(noteCount) ||
      !Number.isSafeInteger(omittedNoteCount) || omittedNoteCount < 0 || noteCount !== notes.length + omittedNoteCount ||
      !Array.isArray(pitchClassCounts) || pitchClassCounts.length !== 12 ||
      pitchClassCounts.some(count => !Number.isSafeInteger(count) || count < 0) ||
      pitchClassCounts.reduce((total, count) => total + count, 0) !== noteCount ||
      (noteCount ? !pitchRange || !Number.isInteger(pitchRange.minMidi) || !Number.isInteger(pitchRange.maxMidi) ||
        pitchRange.minMidi < 28 || pitchRange.maxMidi > 100 || pitchRange.minMidi > pitchRange.maxMidi : pitchRange !== null)) {
    throw new Error('Invalid Basic Pitch result');
  }

  const absoluteTime = seconds => Number((seconds + offset).toFixed(6));
  let previous = 0;
  const events = notes.map(note => {
    const { startSeconds: start, endSeconds: end, midi, amplitude } = note;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < previous || end <= start || end > endSeconds ||
        !Number.isInteger(midi) || midi < pitchRange.minMidi || midi > pitchRange.maxMidi ||
        !Number.isFinite(amplitude) || amplitude < 0 || amplitude > 1) {
      throw new Error('Invalid Basic Pitch note');
    }
    previous = start;
    return { startSeconds: absoluteTime(start), endSeconds: absoluteTime(end), midi, amplitude };
  });
  return { status: 'ready', engine: 'basic-pitch', provider: 'CPUExecutionProvider', noteCount, pitchRange,
    pitchClassCounts, notes: events, omittedNoteCount, startSeconds: absoluteTime(0),
    endSeconds: absoluteTime(endSeconds), midiTimeline: 'segment_relative' };
}

export async function transcribeAudioNotes(source, directory, {
  startSeconds = 0, endSeconds, bpm, signal, maxEvents = 2048,
  includeAllNoteEvents = false, midiOutputDirectory = directory, resolvePython = resolveWhisperPython,
} = {}) {
  signal?.throwIfAborted();
  if (!Number.isFinite(startSeconds) || startSeconds < 0 ||
      (endSeconds !== undefined && (!Number.isFinite(endSeconds) || endSeconds <= startSeconds)) ||
      (bpm !== undefined && (!Number.isFinite(bpm) || bpm < 20 || bpm > 400)) ||
      !Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > maxJsonEvents) {
    return { status: 'unavailable', reason: 'audio_range_unavailable' };
  }
  const input = typeof source === 'string' ? source : source?.audioPath ?? source?.path;
  if (!input) return { status: 'unavailable', reason: 'no_audio' };
  const python = await resolvePython();
  if (!python) return notInstalled();

  const workingRoot = resolve(directory);
  let workspace;
  let failureReason = 'audio_note_preparation_failed';
  try {
    const space = await statfs(workingRoot);
    const outputLimit = Math.min(maxWavBytes, space.bavail * space.bsize - minimumFreeBytes);
    if (outputLimit <= 0) return { status: 'failed', reason: failureReason };

    workspace = await mkdtemp(join(workingRoot, 'basic-pitch-'));
    const wav = join(workspace, 'audio.wav');
    const temporaryMidi = join(workspace, 'notes.mid');
    const scoreEvents = join(workspace, 'note-events.json');
    const env = { ...cleanEnv(), TEMP: workspace, TMP: workspace, TMPDIR: workspace };
    const options = { cwd: workspace, env, signal };
    const start = Math.round(startSeconds * sampleRate);
    const end = endSeconds === undefined ? undefined : Math.round(endSeconds * sampleRate);
    const trim = 'atrim=start_sample=' + start + (end === undefined ? '' : ':end_sample=' + end);
    await run(ffmpegPath, [
      '-nostdin', '-v', 'error', ...localVideoInputArgs({ audio: true }), '-i', resolve(input), '-map', '0:a:0',
      '-af', ['asetpts=PTS-STARTPTS', 'aresample=22050:async=1:first_pts=0', trim, 'asetpts=N/SR/TB'].join(','),
      '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-fs', String(outputLimit), wav,
    ], { ...options, maxBuffer: 65_536, timeout: 600_000 });
    if ((await stat(wav)).size >= outputLimit) return { status: 'failed', reason: failureReason };

    failureReason = 'basic_pitch_failed';
    const stdout = await run(python, [
      '-I', '-B', '-X', 'utf8', worker, wav, '--output-midi', temporaryMidi, '--max-events', String(maxEvents),
      ...(includeAllNoteEvents ? ['--output-note-events', scoreEvents] : []),
      ...(bpm === undefined ? [] : ['--bpm', String(bpm)]),
    ], { ...options, maxBuffer: 4 * 1024 ** 2, timeout: 30 * 60_000 });
    const result = JSON.parse(stdout);
    if (result.status === 'unavailable') {
      if (result.reason === 'basic_pitch_not_installed') return notInstalled();
      if (['basic_pitch_model_unavailable', 'audio_range_unavailable'].includes(result.reason)) return result;
    }
    await validateMidi(temporaryMidi);
    let eventLimit = maxEvents;
    if (includeAllNoteEvents && result.omittedNoteCount > 0 &&
        (await stat(scoreEvents).catch(() => null))?.size <= maxScoreEventsBytes) {
      const complete = JSON.parse(await readFile(scoreEvents, 'utf8'));
      if (Array.isArray(complete) && complete.length === result.noteCount) {
        result.notes = complete;
        result.omittedNoteCount = 0;
        eventLimit = complete.length;
      }
    }
    const payload = readyPayload(result, await realpath(temporaryMidi), start / sampleRate, eventLimit);
    signal?.throwIfAborted();
    const outputDirectory = resolve(midiOutputDirectory);
    await mkdir(outputDirectory, { recursive: true });
    const midiPath = join(outputDirectory, 'music-notes-' + randomUUID() + '.mid');
    await copyFile(temporaryMidi, midiPath, constants.COPYFILE_EXCL);
    return { ...payload, midiPath };
  } catch {
    signal?.throwIfAborted();
    return { status: 'failed', reason: failureReason };
  } finally {
    if (workspace && dirname(workspace) === workingRoot) {
      await rm(workspace, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    }
  }
}

