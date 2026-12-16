import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { transcribeAudioNotes } from './local-basic-pitch.mjs';
import { resolveWhisperPython } from './local-whisper.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('./basic-pitch-worker.py', import.meta.url));

test('Basic Pitch reports missing local dependencies with an ONNX-only install command', async t => {
  const unavailable = await transcribeAudioNotes('music.wav', tmpdir(), { resolvePython: async () => undefined });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.reason, 'basic_pitch_not_installed');
  assert.match(unavailable.installCommand, /--no-deps basic-pitch/);
  assert.match(unavailable.installCommand, /onnxruntime/);
  assert.doesNotMatch(unavailable.installCommand, /tensorflow/i);

  const python = await resolveWhisperPython();
  if (!python) return t.skip('Local Python is unavailable for the worker check.');
  const result = await run(python, ['-I', '-S', '-B', '-X', 'utf8', worker, '--check'], {
    env: cleanEnv(), windowsHide: true, timeout: 10_000,
  });
  assert.deepEqual(JSON.parse(result.stdout), { status: 'unavailable', reason: 'basic_pitch_not_installed' });
});

test('Basic Pitch only accepts a valid range and forwards cancellation', async () => {
  const invalid = await transcribeAudioNotes('music.wav', tmpdir(), { startSeconds: 5, endSeconds: 4 });
  assert.deepEqual(invalid, { status: 'unavailable', reason: 'audio_range_unavailable' });
  await assert.rejects(transcribeAudioNotes('music.wav', tmpdir(), {
    signal: AbortSignal.abort(new Error('cancelled transcription')),
  }), /cancelled transcription/);
});

test('Basic Pitch runs ONNX CPU on a segment of a shifted audio track and writes full MIDI', {
  skip: process.platform !== 'win32', timeout: 120_000,
}, async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('Local Python is unavailable.');
  const options = { env: cleanEnv(), windowsHide: true, timeout: 20_000 };
  const setup = await run(python, ['-I', '-B', '-X', 'utf8', worker, '--check'], options);
  const availability = JSON.parse(setup.stdout);
  if (availability.status === 'unavailable') return t.skip(availability.reason);
  assert.deepEqual(availability.providers, ['CPUExecutionProvider']);

  const tempRoot = await realpath(tmpdir());
  const sandbox = await mkdtemp(join(tempRoot, 'basic-pitch-node-'));
  t.after(() => {
    if (dirname(sandbox) === tempRoot) return rm(sandbox, { recursive: true, force: true, maxRetries: 4 });
  });
  const workspace = join(sandbox, 'working');
  const persistent = join(sandbox, 'midi');
  const input = join(sandbox, 'shifted tones.mkv');
  await mkdir(workspace);
  const tones = "aevalsrc='0.16*sin(2*PI*261.63*t)*between(t,0.1,1.4)+" +
    "0.16*sin(2*PI*329.63*t)*between(t,1.8,3.3)+0.16*sin(2*PI*392*t)*between(t,3.7,5)'";
  await run(ffmpegPath, [
    '-nostdin', '-v', 'error', '-itsoffset', '4', '-f', 'lavfi', '-i', tones + ':s=22050:d=6',
    '-c:a', 'pcm_s16le', input,
  ], options);

  const notes = await transcribeAudioNotes({ path: input }, workspace, {
    startSeconds: 1.6, endSeconds: 5.1, bpm: 96, maxEvents: 1, midiOutputDirectory: persistent,
  });
  assert.equal(notes.status, 'ready', JSON.stringify(notes));
  assert.equal(notes.provider, 'CPUExecutionProvider');
  assert.equal(notes.startSeconds, 1.6);
  assert.equal(notes.endSeconds, 5.1);
  assert.equal(notes.midiTimeline, 'segment_relative');
  assert.ok(notes.noteCount >= 2);
  assert.equal(notes.notes.length, 1);
  assert.equal(notes.omittedNoteCount, notes.noteCount - 1);
  assert.ok(notes.notes[0].startSeconds > 1.6 && notes.notes[0].endSeconds <= 5.1);
  assert.equal(dirname(notes.midiPath), persistent);
  assert.deepEqual(await readdir(workspace), []);

  const inspect = await run(python, ['-I', '-B', '-X', 'utf8', '-c',
    "import json,mido,sys; m=mido.MidiFile(sys.argv[1]); print(json.dumps([e.note for t in m.tracks for e in t if e.type=='note_on' and e.velocity]))",
    notes.midiPath], options);
  const midiNotes = JSON.parse(inspect.stdout);
  assert.equal(midiNotes.length, notes.noteCount);
  assert.ok(midiNotes.includes(64) && midiNotes.includes(67), JSON.stringify(midiNotes));
  assert.ok(!midiNotes.includes(60), 'the tone before the selected range must be excluded');

  const score = await transcribeAudioNotes({ path: input }, workspace, {
    startSeconds: 1.6, endSeconds: 5.1, bpm: 96, maxEvents: 1, includeAllNoteEvents: true,
    midiOutputDirectory: persistent,
  });
  assert.equal(score.status, 'ready', JSON.stringify(score));
  assert.equal(score.omittedNoteCount, 0);
  assert.equal(score.notes.length, score.noteCount);
  assert.deepEqual(score.notes.map(note => note.midi).sort((a, b) => a - b), midiNotes.sort((a, b) => a - b));
  assert.deepEqual(await readdir(workspace), []);
});

