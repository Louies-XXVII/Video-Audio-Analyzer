import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { createTranscriptDelivery } from './transcript-delivery.mjs';
import { createFrameBudgetStore, defaultFrameBudget, settingsBounds } from './video-frame-budget.mjs';
import { startVideoLocalControl } from './video-local-control.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'video-budget-hot-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const file = join(directory, 'budget.json');
  return { directory, file, store: createFrameBudgetStore(file) };
}

test('budget updates replace the original file and preserve optional fields', async t => {
  const { file, directory, store } = await fixture(t);
  assert.deepEqual(store.get(), defaultFrameBudget);
  await writeFile(file, JSON.stringify({ contextTokens: 69_000, maxVisualPages: 14, audioAnalysisMaxTokens: 2000 }));
  assert.equal(store.get().contextTokens, 69_000);
  assert.equal(Object.hasOwn(store.get(), 'audioAnalysisMaxTokens'), false);
  const original = await stat(file, { bigint: true });
  const next = store.update({ contextTokens: 80_000, maxOutputFrames: 1080, audioAnalysisMaxTokens: 4000 });
  assert.notEqual((await stat(file, { bigint: true })).ino, original.ino);
  assert.deepEqual(next, JSON.parse(await readFile(file, 'utf8')));
  assert.deepEqual(next, store.get());
  assert.ok(Object.isFrozen(next));
  assert.equal(next.maxVisualPages, 14);
  assert.equal(next.maxOutputFrames, 1080);
  assert.equal(Object.hasOwn(next, 'audioAnalysisMaxTokens'), false);
  const lastGood = await readFile(file, 'utf8');
  assert.throws(() => store.update({ contextTokens: -1 }));
  assert.throws(() => store.update({ transcriptShortTokens: 10_000, transcriptRawTokens: 8_000 }));
  assert.throws(() => store.update({ dummyLimit: 4 }));
  assert.equal(await readFile(file, 'utf8'), lastGood);
  assert.deepEqual(await readdir(directory), ['budget.json']);
});

test('an update that exhausts the media context leaves the saved budget intact', async t => {
  const { file, store } = await fixture(t);
  const original = store.update({ contextTokens: 20_000, textTokens: 10_000, outputReserveTokens: 7000 });
  assert.throws(() => store.update({ outputReserveTokens: 10_000 }), /contextTokens/);
  assert.throws(() => store.update({ outputReserveTokens: 10_001 }), /contextTokens/);
  assert.deepEqual(store.get(), original);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), original);
});

test('watchdog budget reloads old files and keeps the last valid timeout pair when a patch is rejected', async t => {
  const { file, store } = await fixture(t);
  await writeFile(file, JSON.stringify({ contextTokens: 82_000 }));
  assert.equal(store.reload().contextTokens, 82_000);
  assert.equal(store.get().jobStallTimeoutSeconds, 900);
  assert.equal(store.get().jobMaxDurationMinutes, 120);

  const previous = await store.updateAsync({ jobStallTimeoutSeconds: 1_200, jobMaxDurationMinutes: 20 });
  const saved = await readFile(file, 'utf8');
  await assert.rejects(store.updateAsync({ jobMaxDurationMinutes: 19 }), { code: 'invalid_budget' });
  assert.equal(await readFile(file, 'utf8'), saved);
  assert.deepEqual(store.get(), previous);

  await writeFile(file, JSON.stringify({ ...previous, jobMaxDurationMinutes: 19 }));
  assert.deepEqual(store.reload(), previous);
});

test('a failed atomic replacement preserves the last good budget and cleans up its staging file', async t => {
  const { file, directory, store } = await fixture(t);
  const previous = store.update({ contextTokens: 80_000 });
  await rm(file);
  await mkdir(file);
  assert.throws(() => store.update({ contextTokens: 81_000 }));
  assert.deepEqual(store.get(), previous);
  assert.deepEqual(await readdir(directory), ['budget.json']);
});

test('budget updates reclaim an expired owner lock and never steal a live owner lock', async t => {
  const { file, directory, store } = await fixture(t);
  const owner = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  assert.equal(owner.status, 0, owner.error);
  const lock = file + '.lock';
  const marker = pid => join(lock, pid + '-' + (Date.now() - 10_000) + '-' + randomUUID());
  await mkdir(lock);
  await writeFile(marker(owner.pid), '');
  await writeFile(marker(owner.pid), '');
  assert.equal(store.update({ contextTokens: 80_000 }).contextTokens, 80_000);
  assert.deepEqual(await readdir(directory), ['budget.json']);

  await mkdir(lock);
  await writeFile(marker(process.pid), '');
  const start = performance.now();
  assert.throws(() => store.update({ contextTokens: 90_000 }), { code: 'EBUSY' });
  assert.ok(performance.now() - start < 1600);
  assert.equal(store.get().contextTokens, 80_000);
  assert.equal((await readdir(lock)).length, 1);

  await rm(lock, { recursive: true });
  await mkdir(lock);
  await writeFile(join(lock, process.pid + '-' + (Date.now() - 600_000) + '-' + randomUUID()), '');
  assert.equal((await store.updateAsync({ contextTokens: 90_000 })).contextTokens, 90_000);
  assert.deepEqual(await readdir(directory), ['budget.json']);
});

test('a writable lock file is cleared while a read-only file reports a distinct conflict', async t => {
  const { file, directory, store } = await fixture(t);
  const lock = file + '.lock';
  await writeFile(lock, 'unexpected file');
  assert.equal((await store.updateAsync({ contextTokens: 80_000 })).contextTokens, 80_000);
  await writeFile(lock, 'preserve read-only file');
  await chmod(lock, 0o444);
  try {
    await assert.rejects(store.updateAsync({ contextTokens: 90_000 }), { code: 'settings_lock_conflict' });
    assert.equal(await readFile(lock, 'utf8'), 'preserve read-only file');
    assert.equal(store.get().contextTokens, 80_000);
    assert.deepEqual((await readdir(directory)).sort(), ['budget.json', 'budget.json.lock']);
  } finally {
    await chmod(lock, 0o666);
  }
});

test('commit and lock release retry independently after waiting for a previous writer', async t => {
  const { file, directory, store } = await fixture(t);
  const lock = file + '.lock';
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  const busy = Object.assign(new Error('A short file hold'), { code: 'EBUSY' });
  const acquireUntil = performance.now() + 1_050;
  let commitUntil, releaseAttempts = 0;
  const renameMock = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === lock && performance.now() < acquireUntil) throw busy;
    if (destination === file) {
      commitUntil ??= performance.now() + 350;
      if (performance.now() < commitUntil) throw busy;
    }
    return rename(source, destination);
  });
  const unlinkMock = t.mock.method(fs, 'unlinkSync', path => {
    if (path.startsWith(join(lock, process.pid + '-')) && ++releaseAttempts === 1) throw busy;
    return unlink(path);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await store.updateAsync({ contextTokens: 80_000 })).contextTokens, 80_000);
    assert.equal(releaseAttempts, 2);
    assert.deepEqual(await readdir(directory), ['budget.json']);
  } finally {
    renameMock.mock.restore();
    unlinkMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('release exhaustion records an abandoned lock so the next write can recover with the PID still live', async t => {
  const { file, directory, store } = await fixture(t);
  const lock = file + '.lock';
  const unlink = fs.unlinkSync;
  let attempts = 0;
  const mock = t.mock.method(fs, 'unlinkSync', path => {
    if (path.startsWith(join(lock, process.pid + '-'))) {
      attempts++;
      throw Object.assign(new Error('Process cannot release its lock yet'), { code: 'EBUSY' });
    }
    return unlink(path);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await store.updateAsync({ contextTokens: 80_000 })).contextTokens, 80_000);
    assert.ok(attempts > 1);
    assert.equal((await readdir(lock)).length, 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await store.updateAsync({ contextTokens: 90_000 })).contextTokens, 90_000);
  assert.deepEqual(await readdir(directory), ['budget.json']);
});

test('Windows budget update retries atomic replacement while a read handle is released', async t => {
  const { file, directory, store } = await fixture(t);
  store.update({ contextTokens: 80_000 });
  if (process.platform === 'win32') {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$f=[IO.File]::Open($env:VIDEO_QA_BUDGET,"Open","Read","ReadWrite")\n' +
      'try{[Console]::WriteLine("ready"); $until=[DateTime]::UtcNow.AddSeconds(5); ' +
      'while(![IO.Directory]::Exists($env:VIDEO_QA_BUDGET+".lock") -and [DateTime]::UtcNow -lt $until){Start-Sleep -Milliseconds 25}; ' +
      '[Threading.Thread]::Sleep(200)}finally{$f.Dispose()}',
    ], { env: { ...process.env, VIDEO_QA_BUDGET: file }, windowsHide: true });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    const ready = once(lines, 'line');
    t.after(() => child.kill());
    assert.deepEqual(await Promise.race([ready, closed]), ['ready']);
    const start = performance.now();
    assert.equal(store.update({ contextTokens: 90_000 }).contextTokens, 90_000);
    assert.ok(performance.now() - start > 60);
    assert.deepEqual(await closed, [0, null]);
    lines.close();
  } else {
    assert.equal(store.update({ contextTokens: 90_000 }).contextTokens, 90_000);
  }
  assert.equal(JSON.parse(await readFile(file, 'utf8')).contextTokens, 90_000);
  assert.deepEqual(await readdir(directory), ['budget.json']);
});

test('note share and early stop hot-update with exact integer and boolean validation', async t => {
  const { file, store } = await fixture(t);
  assert.equal(store.get().noteMaxAudioSharePercent, 50);
  assert.equal(store.get().allowModelEarlyStop, false);
  const enabled = store.update({ noteMaxAudioSharePercent: 25, allowModelEarlyStop: true });
  const disabled = store.update({ noteMaxAudioSharePercent: 75, allowModelEarlyStop: false });
  assert.equal(enabled.noteMaxAudioSharePercent, 25);
  assert.equal(enabled.allowModelEarlyStop, true);
  assert.equal(disabled.noteMaxAudioSharePercent, 75);
  assert.equal(disabled.allowModelEarlyStop, false);
  for (const patch of [{ noteMaxAudioSharePercent: 0 }, { noteMaxAudioSharePercent: 100 }, { allowModelEarlyStop: 1 }]) {
    assert.throws(() => store.update(patch), /Invalid video frame budget setting/);
  }
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), disabled);
  await writeFile(file, '{"noteMaxAudioSharePercent":32,"allowModelEarlyStop":true}');
  assert.equal(store.get().noteMaxAudioSharePercent, 32);
  assert.equal(store.get().allowModelEarlyStop, true);
});

test('external edits reload from disk and broken JSON leaves the last good snapshot in use', async t => {
  const { file, store } = await fixture(t);
  const original = store.update({ contextTokens: 90_000, maxSheetsPerPage: 3, audioAnalysisMaxTokens: 1000 });
  await writeFile(file, '{"contextTokens":');
  assert.deepEqual(store.get(), original);
  assert.deepEqual(store.reload(), original);
  await writeFile(file, '\uFEFF{"contextTokens":110000,"similarityThreshold":0.86,"audioAnalysisMaxTokens":200000}');
  assert.equal(store.get().contextTokens, 110_000);
  assert.equal(store.get().similarityThreshold, 0.86);
  assert.equal(store.get().maxSheetsPerPage, undefined);
  assert.equal(Object.hasOwn(store.get(), 'audioAnalysisMaxTokens'), false);
  assert.equal(original.contextTokens, 90_000);
  assert.equal(Object.hasOwn(original, 'audioAnalysisMaxTokens'), false);
});

function call(port, { method = 'GET', path = '/config', headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.setTimeout(3_000, () => req.destroy(new Error('Local control request timed out')));
    req.end(body);
  });
}

test('configuration HTTP API binds to loopback and accepts valid local JSON only', async t => {
  const { file, store } = await fixture(t);
  assert.equal(startVideoLocalControl(store, ''), undefined);
  assert.equal(startVideoLocalControl(store, '65536'), undefined);
  const server = startVideoLocalControl(store, '0');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  assert.equal(server.address().address, '127.0.0.1');
  const { port } = server.address();
  const initial = await call(port);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.equal(initial.data.config.contextTokens, defaultFrameBudget.contextTokens);
  assert.deepEqual(initial.data.settingsBounds.contextTokens, settingsBounds.contextTokens);
  assert.equal(Object.hasOwn(initial.data.config, 'audioAnalysisMaxTokens'), false);
  assert.equal(Object.hasOwn(initial.data.settingsBounds, 'audioAnalysisMaxTokens'), false);
  for (const headers of [
    { Host: 'untrusted.invalid' }, { Origin: 'https://untrusted.invalid' }, { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    const blocked = await call(port, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"contextTokens":80000}' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.error, 'local_client_required');
  }
  assert.equal((await call(port, { method: 'PATCH' })).status, 405);
  assert.equal((await call(port, { method: 'GET', path: '/wrong' })).status, 404);
  assert.equal((await call(port, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  const post = { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' } };
  const invalid = await call(port, { ...post, body: '{"fullFrameThreshold":0}' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'invalid_budget');
  const malformed = await call(port, { ...post, body: 'not JSON' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.data.error, 'invalid_config');
  assert.equal(store.get().contextTokens, defaultFrameBudget.contextTokens);

  const update = await call(port, { ...post, body: '{"contextTokens":85000,"maxVisualPages":4,"audioAnalysisMaxTokens":24000}' });
  assert.equal(update.status, 200);
  assert.equal(update.data.config.contextTokens, 85_000);
  assert.equal(update.data.config.maxVisualPages, 4);
  assert.equal(Object.hasOwn(update.data.config, 'audioAnalysisMaxTokens'), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), update.data.config);
  assert.deepEqual((await call(port)).data.config, update.data.config);
});

test('waiting for an active configuration lock leaves loopback reads and timers responsive', async t => {
  const { file, directory, store } = await fixture(t);
  const lock = file + '.lock';
  const marker = join(lock, process.pid + '-' + Date.now() + '-' + randomUUID());
  await mkdir(lock);
  await writeFile(marker, '');
  const server = startVideoLocalControl(store, '0');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  let finished = false;
  const post = call(port, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"contextTokens":88000}',
  }).finally(() => { finished = true; });
  post.catch(() => {});
  try {
    for (let attempt = 0; attempt < 60; attempt++) {
      if ((await readdir(directory)).some(item => item.startsWith('budget.json.lock-'))) break;
      if (attempt === 59) assert.fail('The HTTP write did not start waiting for the lock.');
      await wait(10);
    }
    const initial = await call(port);
    assert.equal(initial.status, 200);
    assert.equal(initial.data.config.contextTokens, defaultFrameBudget.contextTokens);
    assert.equal(finished, false);
  } finally {
    await rm(lock, { recursive: true });
    await post.catch(() => {});
  }
  const saved = await post;
  assert.equal(saved.status, 200);
  assert.equal(saved.data.config.contextTokens, 88_000);
});

test('running frame jobs retain their starting budget while new jobs receive a hot update', async t => {
  const { directory, store } = await fixture(t);
  const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TEMP = directory;
  process.env.TMP = directory;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const blocked = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const planned = new Map();
  const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#000000' } }).jpeg().toBuffer();
  const speech = '一段适合检查转写分页的持续口播。'.repeat(30);
  const transcriptDelivery = createTranscriptDelivery({
    archiveDirectory: join(directory, 'transcripts'),
    getTokenLimits: () => ({
      shortTokenLimit: store.get().transcriptShortTokens,
      maxRawTokenLimit: store.get().transcriptRawTokens,
    }),
  });
  const jobs = createSmartFrameJobs({
    getBudget: () => store.get(),
    transcriptDelivery,
    async transcribe() {
      return { status: 'ready', source: 'fixture', language: 'zh',
        segments: [{ startSeconds: 0, endSeconds: 1, text: speech }] };
    },
    async prepare(job) {
      if (job.conversation === 'old') {
        blocked.resolve();
        await ready.promise;
      }
      return { status: 'ok', path: job.conversation };
    },
    async plan({ source, budget }) {
      const { contextTokens, minimumSamplingFps, noteMaxAudioSharePercent, allowModelEarlyStop } = budget;
      planned.set(source.path, { contextTokens, minimumSamplingFps, noteMaxAudioSharePercent, allowModelEarlyStop });
      return {
        durationSeconds: 1, retainedFrameCount: 1, outputFrameCount: 1, originalFrameCount: 1,
        scanComplete: true, firstFrameSeconds: 0, decodedThroughSeconds: 1,
        groups: [{ frameIndex: 0, frameSeconds: 0, startSeconds: 0, endSeconds: 1 }],
      };
    },
    async *decode() {
      yield { image, frameTimes: [0], columns: 4, rows: 3 };
    },
  });
  const start = conversation => jobs.start({
    url: 'https://fixture.invalid/video', durationSeconds: 1, conversation, includeTranscript: true,
  });
  store.update({ contextTokens: 71_000, transcriptShortTokens: 450, minimumSamplingFps: 0.5,
    noteMaxAudioSharePercent: 25, allowModelEarlyStop: false });
  const first = start('old');
  await blocked.promise;
  let second;
  try {
    store.update({ contextTokens: 91_000, transcriptShortTokens: 2500, minimumSamplingFps: 0.625,
      noteMaxAudioSharePercent: 75, allowModelEarlyStop: true });
    second = start('new');
  } finally {
    ready.resolve();
  }
  const [oldPage, newPage] = await Promise.all([
    jobs.read(first.data.jobId, 'old', 0), jobs.read(second.data.jobId, 'new', 0),
  ]);
  assert.equal(oldPage.data.budget.contextTokens, 71_000);
  assert.equal(newPage.data.budget.contextTokens, 91_000);
  assert.equal(Object.hasOwn(oldPage.data.budget, 'audioAnalysisMaxTokens'), false);
  assert.equal(Object.hasOwn(newPage.data.budget, 'audioAnalysisMaxTokens'), false);
  assert.equal(oldPage.data.deliveredFrames, 1);
  assert.equal(newPage.data.deliveredFrames, 1);
  assert.deepEqual(planned.get('old'), { contextTokens: 71_000, minimumSamplingFps: 0.5,
    noteMaxAudioSharePercent: 25, allowModelEarlyStop: false });
  assert.deepEqual(planned.get('new'), { contextTokens: 91_000, minimumSamplingFps: 0.625,
    noteMaxAudioSharePercent: 75, allowModelEarlyStop: true });
  const range = { startSeconds: 0, endSeconds: 1 };
  const [oldSpeech, newSpeech] = await Promise.all([
    jobs.transcript(first.data.jobId, 'old', range), jobs.transcript(second.data.jobId, 'new', range),
  ]);
  assert.equal(oldSpeech.data.status, 'ready', oldSpeech.data.reason);
  assert.ok(oldSpeech.data.nextTextOffset > 0);
  assert.equal(newSpeech.data.segments[0].text, speech);
  assert.equal(newSpeech.data.nextTextOffset, null);
});

for (const [platform, url] of [
  ['youtube', 'https://www.youtube.com/watch?v=abcdefghijk'],
  ['bilibili', 'https://www.bilibili.com/video/BV1test23456'],
]) {
  test(`a failed Windows ${platform} source can be retried with a different starting resolution`, { skip: process.platform !== 'win32' }, async t => {
    const { directory, store } = await fixture(t);
    const originalTemp = process.env.TEMP;
    process.env.TEMP = directory;
    t.after(() => {
      if (originalTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = originalTemp;
    });
    const applied = [];
    const jobs = createSmartFrameJobs({
      getBudget: () => store.get(),
      async prepare(job) {
        applied.push(job.maxHeight);
        return { status: 'range_timeout' };
      },
    });
    const spec = { url, platform, durationSeconds: 2520, maxHeight: 360,
      question: 'Source retry fixture', conversation: 'video-quality', includeTranscript: false };
    const first = jobs.start(spec).data.jobId;
    assert.equal((await jobs.read(first, spec.conversation, 0)).data.reason, 'range_timeout');
    const retried = jobs.start(spec).data.jobId;
    assert.notEqual(retried, first);
    assert.equal((await jobs.read(retried, spec.conversation, 0)).data.reason, 'range_timeout');
    const second = jobs.start({ ...spec, maxHeight: 480 }).data.jobId;
    assert.notEqual(second, first);
    assert.equal((await jobs.read(second, spec.conversation, 0)).data.reason, 'range_timeout');
    assert.deepEqual(applied, [360, 360, 480]);
  });
}
