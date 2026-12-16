import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rmdir, stat, truncate, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const note = (freq) => 'sin(2*PI*' + freq + '*t)';
const chord = (...freqs) => '0.13*(' + freqs.map(note).join('+') + ')';
const speech = fileURLToPath(new URL('../video-extract-mcp-0.16.2/tests/fixtures/speech.wav', import.meta.url));

async function mediaFixture(t, name, args) {
  const folder = await mkdtemp(join(tmpdir(), 'audio-preflight-'));
  const file = join(folder, name);
  t.after(async () => {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(folder);
  });
  const generated = spawnSync(ffmpegPath, ['-v', 'error', ...args, file], {
    env: cleanEnv(), windowsHide: true, timeout: 15_000,
  });
  assert.equal(generated.status, 0, generated.stderr?.toString());
  return file;
}

test('audio preflight distinguishes a missing track, digital silence, and an invalid file', async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const video = await mediaFixture(t, 'video-only.mp4', [
    '-f', 'lavfi', '-i', 'testsrc2=size=32x32:rate=2:duration=1', '-an', '-c:v', 'libx264',
  ]);
  const silent = await mediaFixture(t, 'silent.wav', [
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=stereo', '-t', '6',
  ]);
  assert.deepEqual(await inspectAudioForAnalysis(video, { mediaType: 'video' }), { reason: 'no_audio' });
  assert.deepEqual(await inspectAudioForAnalysis(silent, { mediaType: 'video' }), { reason: 'silent' });
  assert.deepEqual(await inspectAudioForAnalysis(silent, { mediaType: 'audio' }), { reason: 'silent' });
  await assert.rejects(inspectAudioForAnalysis(video + '.missing', { mediaType: 'video' }), { code: 'audio_preflight_failed' });
});

test('a real voice-only recording skips music analysis for both media types', {
  skip: !existsSync(speech),
}, async () => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  assert.deepEqual(await inspectAudioForAnalysis(speech, { mediaType: 'video' }), { reason: 'no_obvious_bgm' });
  assert.deepEqual(await inspectAudioForAnalysis(speech, { mediaType: 'audio' }), { reason: 'no_obvious_bgm' });
});

test('non-silent ambient audio without sustained pitch or tempo skips the music engines', async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const audio = await mediaFixture(t, 'ambient.wav', [
    '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.3:sample_rate=16000:duration=8:seed=22',
  ]);
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'audio' }), { reason: 'no_obvious_bgm' });
});

test('music is detected near the end, including out-of-phase stereo after a long silent interval', async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const chord = 'sin(2*PI*261.6*t)+0.8*sin(2*PI*329.6*t)+0.9*sin(2*PI*392*t)';
  const left = '0.16*gte(t\\,29)*(' + chord + ')';
  const audio = await mediaFixture(t, 'late-music.wav', [
    '-f', 'lavfi', '-i', 'aevalsrc=' + left + '|-(' + left + '):s=16000:d=33',
  ]);
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'video' }), {});
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'audio' }), {});
});

test('optional music coverage reports bounded timeline ranges instead of treating a late cue as full-track music', async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const audio = await mediaFixture(t, 'music-coverage.wav', [
    '-f', 'lavfi', '-i', `aevalsrc=gte(t\\,3)*${chord(261.6, 329.6, 392)}:s=16000:d=12`,
  ]);
  const gate = await inspectAudioForAnalysis(audio, { collectMusicCoverage: true, mediaDurationSeconds: 10 });
  assert.ok(gate.musicCoverage >= 0.60 && gate.musicCoverage <= 0.70, JSON.stringify(gate));
  assert.ok(gate.musicRanges[0].startMs >= 3000);
  assert.equal(gate.musicRanges.at(-1).endMs, 10_000);
});

test('audio preflight observes cancellation before spawning a decoding process', async () => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const reason = new Error('Stop analysis');
  await assert.rejects(inspectAudioForAnalysis(speech, { signal: AbortSignal.abort(reason) }), error => error === reason);
});
test('the music gate retains audible background harmony under a spoken voice', {
  skip: !existsSync(speech),
}, async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const audio = await mediaFixture(t, 'mixed.wav', [
    '-i', speech, '-f', 'lavfi', '-i',
    'aevalsrc=0.1*(sin(2*PI*261.6*t)+0.8*sin(2*PI*329.6*t)+0.9*sin(2*PI*392*t)):s=16000:d=4.5',
    '-filter_complex', 'amix=inputs=2:duration=longest:normalize=0',
  ]);
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'video' }), {});
});

test('confirmed music opens the gate for both media types before a corrupt tail is decoded', async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const audio = await mediaFixture(t, 'music-with-corrupt-tail.wav', [
    '-f', 'lavfi', '-i', 'aevalsrc=' + chord(261.6, 329.6, 392) + ':s=8000:d=8',
  ]);
  await truncate(audio, (await stat(audio)).size - 1);
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'video' }), {});
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'audio' }), {});
});

test('a short but confirmed musical cue does not need a three-second segment', async t => {
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  const audio = await mediaFixture(t, 'brief-music.wav', [
    '-f', 'lavfi', '-i', 'aevalsrc=between(t\\,3\\,5)*' + chord(261.6, 329.6, 392) + ':s=16000:d=9',
  ]);
  assert.deepEqual(await inspectAudioForAnalysis(audio, { mediaType: 'video' }), {});
});
