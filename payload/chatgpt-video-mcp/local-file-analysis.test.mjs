import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createLocalFileAnalyzer } from './local-file-analysis.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);

test('local file analyzer rejects paths without an ordinary local drive-letter form', () => {
  const analyzer = createLocalFileAnalyzer();
  for (const path of [
    'https://example.org/video.mp4', 'movie.mp4', 'C:video.mp4',
    '\\\\server\\share\\video.mp4', '\\\\?\\C:\\video.mp4', '\\\\.\\C:\\video.mp4',
    'C:\\video.mp4:alternate-stream', 'C:\\clip\\NUL.mp4', 'C:\\video\\..\\movie.mp4',
  ]) {
    assert.throws(() => analyzer.start(path), { code: 'local_file_invalid' });
  }
});

test('local file analyzer exports timestamped contact sheets and preserves the explicitly selected file', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'local-file-analysis-test-'));
  const output = join(root, 'output');
  const input = join(root, '本地示例.mp4');
  const analyzer = createLocalFileAnalyzer({ directory: output, getLauncherSettings: () => ({ asrEngine: 'builtin' }) });
  t.after(async () => {
    await analyzer.close();
    await rm(root, { force: true, recursive: true, maxRetries: 4 });
  });
  await run(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x80:rate=8',
    '-frames:v', '8', '-an', '-c:v', 'libx264', input,
  ], { windowsHide: true, env: cleanEnv(), timeout: 10_000 });
  const original = await readFile(input);
  const { job: started } = analyzer.start(input);
  assert.equal(started.status, 'running');
  assert.throws(() => analyzer.start(input), { code: 'local_file_busy' });
  const deadline = AbortSignal.timeout(30_000);
  let job = started;
  while (job.status === 'running') {
    await wait(50, undefined, { signal: deadline });
    ({ job } = analyzer.status(started.id));
  }
  assert.equal(job.status, 'completed', job.reason);
  assert.equal(job.deliveredFrames, 8);
  assert.deepEqual(await readdir(output), ['video-' + started.id]);
  const manifest = JSON.parse(await readFile(join(job.directory, 'result.json'), 'utf8'));
  assert.equal(manifest.status, 'completed');
  assert.equal(manifest.durationSeconds, 1);
  assert.equal(manifest.title, '本地示例.mp4');
  assert.deepEqual(manifest.transcript, { status: 'unavailable', reason: 'no_audio' });
  assert.deepEqual(manifest.sheets[0].frameTimes, [0, .125, .25, .375, .5, .625, .75, .875]);
  const image = await readFile(join(job.directory, manifest.sheets[0].file));
  assert.deepEqual([...image.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual(await readFile(input), original);

  const { job: pending } = analyzer.start(input, 'keyframes');
  analyzer.cancel(pending.id);
  await analyzer.close();
  assert.equal(analyzer.status(pending.id).job.status, 'cancelled');
  assert.deepEqual(await readdir(output), ['video-' + started.id]);
  assert.deepEqual(await readFile(input), original);
});
