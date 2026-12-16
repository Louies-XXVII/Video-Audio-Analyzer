import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setImmediate as immediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createFrameSnapshotStore } from './frame-snapshot-store.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';

const packet = (data, ...images) => ({ content: [{ type: 'text', text: JSON.stringify(data) }, ...images] });
const delivery = (state, payload, update) => ({
  payload, remaining: state.remaining, sent: state.sent, chartSent: state.chartSent,
  deliveredCoverage: state.deliveredCoverage, ...update,
});

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'snapshot-store-'));
  const previous = process.env.VIDEO_ANALYSIS_CACHE_DIR;
  process.env.VIDEO_ANALYSIS_CACHE_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.VIDEO_ANALYSIS_CACHE_DIR;
    else process.env.VIDEO_ANALYSIS_CACHE_DIR = previous;
    const resolved = await realpath(directory);
    assert.equal(dirname(resolved), parent);
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const job = { id: randomUUID(), snapshotToken: 'fixture-secret', durationSeconds: 120,
    frameSettings: { modelProfile: 'openai', transcriptShortTokens: 600 } };
  const folder = join(directory, 'video-readonly-snapshots', job.id);
  const snapshot = { reason: 'client_disconnected', expiresAt: Date.now() + 300_000,
    sent: new Set(), chartSent: new Set(), pages: [], chartPages: [], speechDelivered: false, audioDelivered: false };
  const store = createFrameSnapshotStore();
  const restore = (offset, kind, build, request) => store.recover(job.id, job.snapshotToken, offset, kind, build, request);
  return { directory, folder, job, snapshot, store, restore };
}

test('concurrent recovery waits for the lock and replays the committed response once', async t => {
  const { job, snapshot, store, restore } = await fixture(t);
  await store.save(job, snapshot);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const result = packet({ status: 'interrupted' });
  const first = restore(0, 'read', async state => {
    started.resolve();
    await release.promise;
    return delivery(state, result, { remaining: state.remaining - 1 });
  });
  await started.promise;
  const second = restore(0, 'read', () => assert.fail('recovery recalculated a committed page'));
  try {
    const afterFirstTurn = Symbol();
    const pending = await Promise.race([second, immediate(afterFirstTurn)]);
    assert.equal(pending, afterFirstTurn);
    assert.equal(await store.recover(job.id, 'invalid-token', 0, 'read', () => assert.fail()), undefined);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await Promise.all([first, second]), [result, result]);
});

test('recovering a dead process snapshot persists the new owner before the old PID is reused', async t => {
  const { folder, job, snapshot, store, restore } = await fixture(t);
  await store.save(job, snapshot);
  const filename = join(folder, 'snapshot.json');
  const previousOwner = process.pid + 1;
  const record = JSON.parse(await readFile(filename, 'utf8'));
  await writeFile(filename, JSON.stringify({ ...record, owner: previousOwner }));

  let previousPidReused = false;
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== previousOwner || signal !== 0) return kill(pid, signal);
    if (previousPidReused) return true;
    throw Object.assign(new Error('Fixture process has exited'), { code: 'ESRCH' });
  });

  const first = packet({ status: 'interrupted' });
  assert.deepEqual(await restore(undefined, 'read', state => delivery(state, first)), first);
  assert.equal(JSON.parse(await readFile(filename, 'utf8')).owner, process.pid);

  previousPidReused = true;
  assert.deepEqual(await restore(undefined, 'read', () => assert.fail('recovery rebuilt a committed response')), first);
  const chart = packet({ status: 'interrupted', offset: 0 });
  assert.deepEqual(await restore(0, 'spectrogram', state => delivery(state, chart)), chart);
});

test('replaying either cached initial response takes ownership from an exited process', async t => {
  const { folder, job, snapshot, store } = await fixture(t);
  const jobs = [job, { ...job, id: randomUUID() }];
  const payload = packet({ status: 'interrupted' });
  const moduleUrl = new URL('./frame-snapshot-store.mjs', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    const [moduleUrl, jobs, expiresAt, payload] = JSON.parse(process.argv[1]);
    const { createFrameSnapshotStore } = await import(moduleUrl);
    const store = createFrameSnapshotStore();
    for (const job of jobs) {
      await store.save(job, { expiresAt, sent: new Set(), chartSent: new Set(), pages: [], chartPages: [] });
      await store.remember(job.id, 'initial', payload, 1000, [], []);
    }
    console.log(process.pid);
  `, JSON.stringify([moduleUrl, jobs, snapshot.expiresAt, payload])]);
  const childPid = Number(stdout.trim());
  assert.ok(Number.isSafeInteger(childPid) && childPid > 0 && childPid !== process.pid);
  const filenames = jobs.map(job => join(dirname(folder), job.id, 'snapshot.json'));
  const owner = async index => JSON.parse(await readFile(filenames[index], 'utf8')).owner;
  const replay = (index, offset) => {
    const job = jobs[index];
    return store.recover(job.id, job.snapshotToken, offset, 'read', () => assert.fail('rebuilt a cached response'));
  };
  assert.deepEqual(await Promise.all(filenames.map((_, index) => owner(index))), [childPid, childPid]);
  assert.deepEqual(await replay(0, undefined), payload);
  assert.deepEqual(await replay(1, 0), payload);
  assert.deepEqual(await Promise.all(filenames.map((_, index) => owner(index))), [process.pid, process.pid]);
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid, signal) => pid === childPid && signal === 0 || kill(pid, signal));
  assert.deepEqual(await replay(0, undefined), payload);
  assert.deepEqual(await replay(1, 0), payload);
});

test('an abandoned reclaim marker and restore lock are cleared before serial recovery', async t => {
  const { folder, job, snapshot, store, restore } = await fixture(t);
  await store.save(job, snapshot);
  const path = join(folder, 'restore.lock');
  const marker = path + '.reclaim';
  const previousOwner = process.pid + 1;
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== previousOwner || signal !== 0) return kill(pid, signal);
    throw Object.assign(new Error('Fixture process has exited'), { code: 'ESRCH' });
  });
  const payload = packet({ status: 'interrupted' });
  for (const [offset, owner] of [String(previousOwner), ''].entries()) {
    await writeFile(path, String(previousOwner), { flag: 'wx' });
    await writeFile(marker, owner, { flag: 'wx' });
    if (!owner) {
      const stale = new Date(Date.now() - 45_000);
      await utimes(marker, stale, stale);
    }
    let builds = 0;
    const recover = () => restore(offset, 'spectrogram', state => {
      builds++;
      return delivery(state, payload);
    });
    assert.deepEqual(await Promise.all([recover(), recover()]), [payload, payload]);
    assert.equal(builds, 1);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  }
});

test('snapshot responses reference the original assets and restore ordered image blocks byte for byte', async t => {
  const { directory, folder, job, snapshot, store, restore } = await fixture(t);
  const bytes = [Buffer.alloc(50_000, 17), Buffer.alloc(70_000, 29)];
  const files = await Promise.all(bytes.map(async (image, index) => {
    const name = join(directory, 'fixture-' + index + '.jpg');
    await writeFile(name, image);
    return name;
  }));
  snapshot.pages = [{ offset: 0, inputs: files }];
  const result = packet({ status: 'interrupted', picturePages: [{ offset: 0 }] },
    { type: 'image', data: bytes[0].toString('base64'), mimeType: 'image/jpeg' },
    { type: 'image', mimeType: 'image/jpeg', data: bytes[1].toString('base64') });
  await store.save(job, snapshot);

  // Live code persists an already assembled payload. Disk restore must replay it unchanged.
  await store.remember(job.id, 'initial', result, 1000, [0], [], undefined,
    { speechDelivered: true, audioDelivered: true });
  const json = await readFile(join(folder, 'snapshot.json'), 'utf8');
  assert.ok(Buffer.byteLength(json) < 4096);
  const record = JSON.parse(json);
  assert.deepEqual(record.responses.initial.images.map(image => image.file), ['0.jpg', '1.jpg']);
  assert.ok(record.responses.initial.payload.content.slice(1).every(block => !Object.hasOwn(block, 'data')));
  assert.equal(record.speechDelivered, true);
  assert.equal(record.audioDelivered, true);
  assert.equal(JSON.stringify(await restore(0, 'read', () => assert.fail())), JSON.stringify(result));

  const chart = packet({ status: 'interrupted', offset: 0, spectrogram: { imageIndex: 0 } },
    { type: 'image', mimeType: 'image/png', data: bytes[0].toString('base64') });
  const firstChart = await restore(0, 'spectrogram', state => {
    assert.equal(state.audioDelivered, true);
    return delivery(state, chart, { chartSent: [0] });
  });
  assert.equal(JSON.stringify(await restore(0, 'spectrogram', () => assert.fail())), JSON.stringify(firstChart));
});

test('one missing cached picture reports the asset and keeps the snapshot readable', async t => {
  const { directory, folder, job, snapshot, store, restore } = await fixture(t);
  const bytes = Buffer.from('fixture picture');
  const file = join(directory, 'first.jpg');
  await writeFile(file, bytes);
  snapshot.pages = [{ offset: 0, inputs: [file] }, { offset: 1, inputs: [file] }];
  await store.save(job, snapshot);
  const page = offset => packet({ status: 'interrupted', picturePages: [{ offset }] },
    { type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') });
  await store.remember(job.id, 'initial', page(0), 1000, [0], []);
  const firstImage = join(folder, '0.jpg');
  await rename(firstImage, firstImage + '.offline');
  const unused = () => assert.fail('rebuilt a cached response');
  const unavailable = { error: 'snapshot_asset_unavailable' };
  assert.deepEqual(await restore(undefined, 'read', unused), unavailable);
  assert.deepEqual(await restore(0, 'read', unused), unavailable);
  assert.deepEqual(await restore(1, 'read', state => delivery(state, page(1), { sent: [0, 1] })), page(1));
  const transcript = packet({ status: 'ready', transcript: { text: 'Retained speech' } });
  assert.deepEqual(await restore(undefined, 'transcript', state => delivery(state, transcript)), transcript);
  const frameJobs = createSmartFrameJobs({ budget: defaultFrameBudget, persistSnapshots: true });
  t.after(() => frameJobs.close());
  const handlers = new Map();
  registerSmartFrameTools({ registerTool: (name, _config, handler) => handlers.set(name, handler) }, { frameJobs, video: {} });
  const readPage = offset => handlers.get('get_video_frame_page')({ jobId: job.id, snapshotToken: job.snapshotToken, offset },
    { transport: 'http', sessionId: 'reconnected' });
  const error = await readPage(0);
  assert.equal(error.isError, true);
  assert.equal(JSON.parse(error.content[0].text).status, unavailable.error);
  assert.match(JSON.parse(error.content[0].text).message, /cached image/);
  assert.deepEqual(await readPage(1), page(1));
  await rename(firstImage + '.offline', firstImage);
  assert.deepEqual(await restore(undefined, 'read', unused), page(0));
});

test('previously sent pages return their own status even with an initial snapshot bundle', async t => {
  const { job, snapshot, store, restore } = await fixture(t);
  snapshot.sent.add(0);
  await store.save(job, snapshot);
  assert.deepEqual(await restore(0, 'read', () => assert.fail()), { error: 'already_delivered' });
  const first = packet({ status: 'interrupted', picturePages: [{ offset: 12 }] });
  await store.remember(job.id, 'initial', first, 1000, [0, 12], [], undefined);
  assert.deepEqual(await restore(0, 'read', () => assert.fail()), { error: 'already_delivered' });
  assert.deepEqual(await restore(undefined, 'read', () => assert.fail()), first);
});

test('disk recovery obeys explicit evidence selectors before the first picture request', async t => {
  const { folder, job, snapshot, store, restore } = await fixture(t);
  await store.save(job, snapshot);
  const asr = { offset: 2, startSeconds: 90, endSeconds: 100, textOffset: 4 };
  const request = { startMs: 90_000, endMs: 100_000, maxUnits: 90 };
  const line = data => packet({ status: 'ready', ...data });
  const speech = await restore(undefined, 'transcript', (state, offset, kind, selector) => {
    assert.equal(offset, 0);
    assert.equal(kind, 'transcript');
    assert.deepEqual(selector, asr);
    return delivery(state, line({ selector }), { speechDelivered: true });
  }, asr);
  assert.deepEqual(await restore(undefined, 'transcript', () => assert.fail(), { ...asr }), speech);
  const ocr = await restore(undefined, 'ocrRange', (state, _offset, kind, selector) => {
    assert.equal(kind, 'ocrRange');
    assert.deepEqual(selector, request);
    assert.equal(state.speechDelivered, true);
    return delivery(state, line({ selector }));
  }, request);
  const second = { ...request, cursor: 'page-2' };
  assert.deepEqual(await restore(undefined, 'ocrRange',
    (state, _offset, _kind, selector) => delivery(state, line({ selector })), second), line({ selector: second }));
  assert.deepEqual(await restore(undefined, 'ocrRange', () => assert.fail(), request), ocr);
  const invalid = { ...line({ status: 'invalid_ocr_cursor' }), isError: true };
  assert.deepEqual(await restore(undefined, 'ocrRange', state => delivery(state, invalid), { ...request, cursor: 'invalid' }), invalid);
  const record = JSON.parse(await readFile(join(folder, 'snapshot.json'), 'utf8'));
  assert.equal(record.transcriptShortTokens, 600);
  assert.ok(Object.keys(record.responses).every(key => !key.includes('invalid')));
});

test('a pending first picture can be fetched separately after replaying a legacy initial response', async t => {
  const { directory, folder, job, snapshot, store, restore } = await fixture(t);
  const file = join(directory, 'first.jpg');
  const bytes = Buffer.from('fixture picture bytes');
  await writeFile(file, bytes);
  snapshot.pages = [{ offset: 0, inputs: [file] }];
  await store.save(job, snapshot);
  const filename = join(folder, 'snapshot.json');
  const legacy = JSON.parse(await readFile(filename, 'utf8'));
  delete legacy.originalSent;
  legacy.responses.initial = packet({ status: 'interrupted', remainingCachedOffsets: [0] });
  await writeFile(filename, JSON.stringify(legacy));
  assert.deepEqual(await restore(undefined, 'read', () => assert.fail()), legacy.responses.initial);

  const picture = packet({ status: 'interrupted', offset: 0, picturePages: [{ offset: 0 }] },
    { type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') });
  const explicit = await restore(0, 'read', (state, offset) => {
    assert.equal(offset, 0);
    return delivery(state, picture, { sent: [0] });
  });
  assert.deepEqual(explicit, picture);
  assert.deepEqual(await restore(0, 'read', () => assert.fail()), picture);
  const record = JSON.parse(await readFile(filename, 'utf8'));
  assert.deepEqual(record.responses.initial, { payload: legacy.responses.initial, images: [] });
});
