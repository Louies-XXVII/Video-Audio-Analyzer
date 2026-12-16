import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWithRust } from './audio-analyzer-rs.mjs';
import { loudness } from './audio-dsp/audio.js';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const executable = { path: fileURLToPath(new URL('./bin/mcp-server.exe', import.meta.url)), mcp: true };

test('Rust analyzes late audio beyond 180 seconds and measures whole-stream EBU R128 loudness', {
  skip: process.platform !== 'win32' || !existsSync(executable.path), timeout: 90_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'native-audio-long-test-'));
  const input = join(directory, 'late-change.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.004*sin(2*PI*220*t)|0.004*sin(2*PI*220*t):s=24000:d=182',
    '-f', 'lavfi', '-i', 'aevalsrc=0.32*sin(2*PI*3600*t)|-0.25*sin(2*PI*3600*t):s=24000:d=8',
    '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[a]', '-map', '[a]', '-c:a', 'pcm_s16le', input,
  ], { env: cleanEnv(), windowsHide: true, timeout: 10_000 });
  const result = await analyzeWithRust(input, {
    directory, executable, resolution: 'low', signal: AbortSignal.timeout(80_000),
  });
  assert.ok(result, 'Rust engine should analyze the synthetic input');
  assert.equal(result.analyzedSeconds, 190);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 190, complete: true });
  assert.equal(result.timbre.mfcc.length, 13);
  assert.ok(result.timeSeries.some(sample => sample.timeSeconds < 20 && sample.phaseCorrelation > 0.9));
  assert.ok(result.timeSeries.some(sample => sample.timeSeconds > 182 && sample.phaseCorrelation < -0.9));
  assert.ok(result.stereo.minPhaseCorrelation < -0.9);
  const reference = await loudness(input);
  assert.ok(Math.abs(result.loudness.integratedLufs - reference.integratedLufs) < 0.3);
  assert.ok(Math.abs(result.loudness.truePeakDbtp - reference.truePeakDbtp) < 0.3);
});

test('Rust limits decoding and loudness measurement to the chosen absolute timeline range', {
  skip: process.platform !== 'win32' || !existsSync(executable.path), timeout: 30_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'native-audio-range-test-'));
  const input = join(directory, 'mixed-levels.wav');
  const selected = join(directory, 'reference.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await unlink(selected).catch(() => {});
    await rmdir(directory);
  });
  const options = { env: cleanEnv(), windowsHide: true, timeout: 10_000 };
  const source = 'aevalsrc=(0.06+0.8*between(t\\,5\\,9))*sin(2*PI*440*t):s=12000:d=12';
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', source, '-c:a', 'pcm_s16le', input], options);
  execFileSync(ffmpegPath, ['-v', 'error', '-ss', '0.25', '-i', input, '-t', '3.5', '-c:a', 'pcm_s16le', selected], options);
  const result = await analyzeWithRust(input, { directory, executable, startSeconds: 0.25, endSeconds: 3.75 });
  assert.equal(result.durationSeconds, 3.5);
  assert.equal(result.analyzedSeconds, 3.5);
  assert.deepEqual(result.coverage, { startSeconds: 0.25, endSeconds: 3.75, complete: true });
  assert.ok(result.timeSeries.length > 0);
  assert.ok(result.timeSeries.every(point => point.timeSeconds >= 0.25 && point.timeSeconds < 3.75));
  const reference = await loudness(selected);
  assert.ok(Math.abs(result.loudness.integratedLufs - reference.integratedLufs) < 0.3);
  assert.ok(Math.abs(result.loudness.truePeakDbtp - reference.truePeakDbtp) < 0.3);
  const shifted = await analyzeWithRust(input, {
    directory, executable, startSeconds: 0.25, endSeconds: 3.75, seekOffsetSeconds: 5,
  });
  assert.deepEqual(shifted.coverage, result.coverage);
  assert.ok(shifted.loudness.integratedLufs > result.loudness.integratedLufs + 15);
});

test('Rust skips silent and failed windows while preserving later source timestamps', {
  timeout: 30_000,
}, async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const directory = await mkdtemp(join(tmpdir(), 'native-audio-skips-test-'));
  const input = join(directory, 'mixed-windows.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.2*gte(t\\,33)*sin(2*PI*440*t):s=12000:d=95',
    '-c:a', 'pcm_s16le', input,
  ], { env: cleanEnv(), windowsHide: true, timeout: 10_000 });
  let connections = 0;
  let calls = 0;
  t.mock.method(Client.prototype, 'connect', async () => { connections++; });
  t.mock.method(Client.prototype, 'callTool', async () => {
    calls++;
    if (calls === 1) throw new Error('Simulated Rust window crash');
    if (calls === 3) return { content: [{ type: 'text', text: 'Invalid or empty analysis report' }] };
    return {
      content: [{ type: 'text', text: [
        'Percussive ratio: 0.300',
        '# time_s\tperc_ratio',
        '2\t0.300',
      ].join('\n') }],
    };
  });
  const result = await analyzeWithRust(input, { directory, executable, throwOnFailure: true });
  assert.equal(calls, 3, 'the digital-silence window must not reach Rust');
  assert.equal(connections, 2, 'the next audible window reopens a crashed transport');
  assert.equal(result.durationSeconds, 95);
  assert.equal(result.analyzedSeconds, 30);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 95, complete: false });
  assert.deepEqual(result.rustChunkStats, { analyzed: 1, skippedSilent: 1, skippedFailed: 2 });
  assert.deepEqual(result.timeSeries, [{ timeSeconds: 62, percussiveRatio: 0.3 }]);
  assert.ok(Number.isFinite(result.loudness.integratedLufs));
});
