import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildInterruptedDelivery } from './interrupted-frame-delivery.mjs';
import { createFrameDeliveryLedger, measureFrameDelivery } from './frame-delivery-ledger.mjs';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from './frame-evidence-output.mjs';
import { createFrameSnapshotStore } from './frame-snapshot-store.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';

test('a 5 MB interruption snapshot prioritizes finished speech, bounds every packet and recovers omitted pages by offset', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-fit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const lengths = [480_000, 600_000, 160_000, 780_000, 780_000, 780_000, 780_000, 780_000];
  const pages = [];
  for (const [offset, length] of lengths.entries()) {
    const path = join(directory, offset + '.jpeg');
    await writeFile(path, Buffer.alloc(length, offset + 1));
    pages.push({ offset, inputs: [path], imageBytes: length, sheets: [{ width: 640, height: 480 }],
      groups: [{ startSeconds: offset * 20, endSeconds: (offset + 1) * 20 }] });
  }
  assert.ok(lengths.reduce((n, length) => n + length, 0) >= 5_000_000);
  const profile = 'openai';
  const ledger = createFrameDeliveryLedger({ jobId: 'case', netMediaContextUnits: 30_000, lifecycleContextUnits: 700, profile });
  const job = { id: 'case', snapshotToken: 'case-token', durationSeconds: 200, frameSettings: { modelProfile: profile }, ledger };
  const speech = { status: 'ready', segments: [{ startSeconds: 0, endSeconds: 160, text: 'Already transcribed speech.' }] };
  const snapshot = { reason: 'upstream_disconnected', stage: 'picture_encoding', expiresAt: Date.now() + 300_000,
    speech, speechStatus: 'ready', ocrItems: [{ text: 'Cached OCR', startMs: 0, endMs: 1000 }],
    audioAnalysis: { status: 'ready', rhythm: { bpm: 108 } }, spectrogramStatus: 'unavailable',
    pages, sent: new Set(), reported: false, maxResponseBytes: 1_200_000,
    deliveredCoverage: { covered: [], unprocessed: [] }, analyzedCoverage: { covered: [{ startSeconds: 0, endSeconds: 160 }], unprocessed: [] } };
  const get = async offset => {
    const reply = await buildInterruptedDelivery(job, snapshot, offset, value => value);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) + FRAME_RESPONSE_ENVELOPE_BYTES <= snapshot.maxResponseBytes);
    const data = JSON.parse(reply.content[0].text);
    assert.equal(data.disconnected, true);
    assert.equal(data.disconnectReason, 'upstream_disconnected');
    assert.equal(data.snapshotToken, job.snapshotToken);
    assert.equal(data.generatedPages, pages.length);
    assert.equal(data.picturePages?.length, reply.content.length - 1);
    assert.ok(ledger.snapshot().remaining >= 0);
    return data;
  };
  const first = await get();
  assert.deepEqual(first.transcript, speech);
  assert.deepEqual(first.ocr.items, snapshot.ocrItems);
  assert.equal(first.audioAnalysis.status, 'ready');
  assert.deepEqual(first.picturePages.map(page => page.offset), [0]);
  assert.deepEqual(first.remainingCachedOffsets, [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(ledger.snapshot().spentByLeaf.speech > 0);
  assert.ok(ledger.snapshot().spentByLeaf.ocr > 0);
  assert.ok(ledger.snapshot().spentByLeaf.picture > 0);
  snapshot.reported = true;
  for (const [index, offset] of first.remainingCachedOffsets.entries()) {
    const resumed = await get(offset);
    assert.deepEqual(resumed.picturePages.map(page => page.offset), [offset]);
    assert.equal(resumed.transcript, undefined);
    assert.deepEqual(resumed.remainingCachedOffsets, first.remainingCachedOffsets.slice(index + 1));
  }
  assert.equal(snapshot.sent.size, pages.length);
});

test('an interruption preview also fits speech and DSP for in-process clients without a model ledger', async () => {
  const snapshot = { pages: [], sent: new Set(), speech: { segments: [{ text: 'Finished.' }] },
    audioAnalysis: { status: 'ready', rhythm: { bpm: 120 } }, reason: 'engine_disconnected' };
  const packet = await buildInterruptedDelivery({ id: 'local', frameSettings: { modelProfile: 'openai' } }, snapshot, undefined, value => value);
  const data = JSON.parse(packet.content[0].text);
  assert.equal(data.audioAnalysis.status, 'ready');
  assert.equal(data.transcript.segments[0].text, 'Finished.');
  assert.ok(measureFrameDelivery('interrupted_delivery', packet, 'openai').bytes <= 1_200_000);
});

function interruptionFixture(netMediaContextUnits) {
  const profile = 'openai';
  const ledger = createFrameDeliveryLedger({ jobId: 'lookup-job', netMediaContextUnits, lifecycleContextUnits: 0, profile });
  const job = { id: 'lookup-job', snapshotToken: 'lookup-token', durationSeconds: 150, frameSettings: { modelProfile: profile }, ledger };
  const snapshot = { reason: 'client_disconnected', pages: [], sent: new Set(), chartSent: new Set(),
    expiresAt: Date.now() + 300_000, maxResponseBytes: 1_200_000, reported: true };
  const call = (kind = 'read', offset, request) => buildInterruptedDelivery(job, snapshot, offset, value => value, kind, request);
  const data = async (...args) => JSON.parse((await call(...args)).content[0].text);
  return { job, snapshot, call, data };
}

test('snapshot transcript and OCR selectors filter the original timeline and paginate within the selected interval', async () => {
  const { snapshot, data } = interruptionFixture(40_000);
  snapshot.speech = { status: 'ready', segments: [
    { startSeconds: 0, endSeconds: 5, text: 'outside' },
    { startSeconds: 85, endSeconds: 91, text: 'crosses start' },
    { startSeconds: 95, endSeconds: 96, text: 'inside' },
    { startSeconds: 99, endSeconds: 105, text: 'crosses end' },
    { startSeconds: 100, endSeconds: 110, text: 'outside' },
  ] };
  snapshot.ocrItems = Array.from({ length: 100 }, (_, index) => ({
    itemId: 'row-' + index, startMs: 88_000 + index * 100, endMs: 88_050 + index * 100, text: 'row ' + index,
  }));
  const transcript = await data('transcript', 0, { startSeconds: 90, endSeconds: 100, offset: 0 });
  assert.deepEqual(transcript.transcript.segments, [
    { startSeconds: 90, endSeconds: 91, text: 'crosses start' },
    { startSeconds: 95, endSeconds: 96, text: 'inside' },
    { startSeconds: 99, endSeconds: 100, text: 'crosses end' },
  ]);
  const query = { startMs: 90_000, endMs: 96_600 };
  const ocr = await data('ocrRange', 0, query);
  assert.equal(ocr.ocr.items[0].text, 'row 20');
  assert.ok(ocr.nextCursor);
  const next = await data('ocrRange', 0, { ...query, cursor: ocr.nextCursor });
  const items = [...ocr.ocr.items, ...next.ocr.items];
  assert.deepEqual(items.map(item => item.text), Array.from({ length: 66 }, (_, index) => 'row ' + (20 + index)));
  assert.ok(items.every(item => item.startMs >= query.startMs && item.endMs <= query.endMs));
  assert.equal(next.nextCursor, null);
  assert.equal((await data('ocrRange', 0, { ...query, endMs: 96_700, cursor: ocr.nextCursor })).status, 'invalid_ocr_cursor');
  assert.equal((await data('transcript', 0, { startSeconds: 90 })).status, 'invalid_transcript_range');
});

test('snapshot delivery charges speech and audio once across distinct spectrogram pages', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-chart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { job, snapshot, data } = interruptionFixture(15_000);
  snapshot.speech = { status: 'ready', segments: [{ startSeconds: 1, endSeconds: 2, text: 'speech' }] };
  snapshot.audioAnalysis = { status: 'ready', rhythm: { bpm: 108 } };
  snapshot.chartPages = await Promise.all(Array.from({ length: 3 }, async (_, index) => {
    const path = join(directory, index + '.png');
    await writeFile(path, Buffer.alloc(100, index));
    return { path, mimeType: 'image/png', axes: { width: 128, height: 128 },
      range: { startSeconds: index * 10, endSeconds: (index + 1) * 10 } };
  }));
  const initial = await data();
  assert.equal(initial.transcript.segments[0].text, 'speech');
  assert.equal(initial.audioAnalysis.rhythm.bpm, 108);
  assert.equal(snapshot.speechDelivered, true);
  assert.equal(snapshot.audioDelivered, true);
  const before = job.ledger.snapshot().spentByLeaf;
  for (const index of [0, 1, 2]) {
    const page = await data('spectrogram', index);
    assert.equal(page.offset, index);
    assert.equal(page.audioAnalysis, undefined);
    assert.equal(page.transcript, undefined);
  }
  const after = job.ledger.snapshot().spentByLeaf;
  assert.equal(after.speech, before.speech);
  assert.equal(after.dsp, before.dsp);
  assert.ok(after.chart > before.chart);
});

async function diskInterruptionFixture(t, context) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'snapshot-recovery-')));
  const previous = process.env.VIDEO_ANALYSIS_CACHE_DIR;
  process.env.VIDEO_ANALYSIS_CACHE_DIR = directory;
  const { job, snapshot } = interruptionFixture(context);
  job.id = randomUUID();
  snapshot.chartPages = [];
  const first = createSmartFrameJobs({ budget: defaultFrameBudget, persistSnapshots: true });
  const second = createSmartFrameJobs({ budget: defaultFrameBudget, persistSnapshots: true });
  t.after(async () => {
    await Promise.all([first.close(), second.close()]);
    if (previous === undefined) delete process.env.VIDEO_ANALYSIS_CACHE_DIR;
    else process.env.VIDEO_ANALYSIS_CACHE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const store = createFrameSnapshotStore();
  const folder = join(directory, 'video-readonly-snapshots', job.id);
  async function read(jobs, kind, selector) {
    const reply = await jobs[kind](job.id, 'reconnected', selector, { snapshotToken: job.snapshotToken });
    assert.ok(reply.keyframes, JSON.stringify(reply));
    return { ...JSON.parse(reply.keyframes.content[0].text), images: reply.keyframes.content.slice(1) };
  }
  return { directory, snapshot, folder, first, second, read, save: () => store.save(job, snapshot) };
}

test('cached notes respond to each selection independently and honor explicit off', async t => {
  const { first, second, snapshot, read, save } = await diskInterruptionFixture(t, 20_000);
  const segment = { segmentIndex: 0, startSeconds: 0, endSeconds: 8, status: 'ready', noteCount: 4 };
  snapshot.notes = { status: 'ready', modeUsed: 'excerpts', segments: [segment] };
  await save();
  const call = (selector, jobs = first) => read(jobs, 'transcribeNotes', selector);
  assert.deepEqual((await call({ segmentIndex: 0, noteTranscriptionMode: 'excerpts' })).notes.segments, [segment]);
  for (const selector of [{ segmentIndex: 1 }, { startSeconds: 95, endSeconds: 105 }, { startSeconds: 1, endSeconds: 5 }]) {
    const result = await call(selector);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, 'snapshot_note_selection_unavailable');
    assert.equal(result.notes, undefined);
  }
  const disabled = await call({ segmentIndex: 0, noteTranscriptionMode: 'off' });
  assert.equal(disabled.status, 'skipped');
  assert.equal(disabled.reason, 'note_transcription_off');
  assert.equal(disabled.notes, undefined);
  assert.deepEqual((await call({ startSeconds: 0, endSeconds: 10 }, second)).notes.segments, [segment]);
  assert.deepEqual((await call({ segmentIndex: 0, noteTranscriptionMode: 'excerpts' }, second)).notes.segments, [segment]);
});

test('spectrogram offsets leave the continuation list when oversized or missing and stay excluded on disk', async t => {
  const { directory, folder, first, second, snapshot, read, save } = await diskInterruptionFixture(t, 20_000);
  snapshot.maxResponseBytes = 30_000;
  for (const [offset, size] of [32_000, 150, 100].entries()) {
    const path = join(directory, 'chart-' + offset + '.png');
    await writeFile(path, Buffer.alloc(size, offset));
    snapshot.chartPages.push({ path, mimeType: 'image/png', axes: { width: 640, height: 320 },
      range: { startSeconds: offset * 10, endSeconds: (offset + 1) * 10 } });
  }
  await save();
  await rename(join(folder, '1.png'), join(folder, '1.png.moved'));
  const initial = await read(first, 'read', undefined);
  assert.deepEqual(initial.remainingSpectrogramOffsets, [0, 1, 2]);

  const oversized = await read(first, 'spectrogram', 0);
  assert.deepEqual(oversized.remainingSpectrogramOffsets, [1, 2]);
  assert.deepEqual(oversized.omittedSpectrogramBudgetOffsets, [0]);
  assert.deepEqual(oversized.images, []);
  const missing = await read(first, 'spectrogram', 1);
  assert.deepEqual(missing.remainingSpectrogramOffsets, [2]);
  assert.deepEqual(missing.unavailableSpectrogramOffsets, [1]);
  assert.deepEqual(missing.images, []);
  const record = JSON.parse(await readFile(join(folder, 'snapshot.json'), 'utf8'));
  assert.deepEqual(record.omittedSpectrogramBudgetOffsets, [0]);
  assert.deepEqual(record.unavailableSpectrogramOffsets, [1]);
  assert.deepEqual((await read(second, 'read', undefined)).remainingSpectrogramOffsets, [2]);
  const resumed = await read(second, 'spectrogram', 2);
  assert.equal(resumed.images.length, 1);
  assert.deepEqual(resumed.remainingSpectrogramOffsets, []);
  const replay = await read(second, 'spectrogram', 0);
  assert.deepEqual(replay.remainingSpectrogramOffsets, [2]);
});

test('a spectrogram page that exceeds remaining media context is omitted even if its bytes fit', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-chart-budget-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { snapshot, data } = interruptionFixture(200);
  const path = join(directory, 'chart.png');
  await writeFile(path, Buffer.alloc(100));
  snapshot.chartPages = [{ path, mimeType: 'image/png', axes: { width: 640, height: 320 },
    range: { startSeconds: 0, endSeconds: 10 } }];
  for (let retry = 0; retry < 2; retry++) {
    const page = await data('spectrogram', 0);
    assert.equal(page.spectrogram, undefined);
    assert.deepEqual(page.remainingSpectrogramOffsets, []);
    assert.deepEqual(page.omittedSpectrogramBudgetOffsets, [0]);
  }
  assert.deepEqual((await data()).remainingSpectrogramOffsets, []);
});

test('snapshot delivery removes pages that the remaining budget cannot buy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-unfunded-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { snapshot, data } = interruptionFixture(1);
  const path = join(directory, '0.jpg');
  await writeFile(path, Buffer.alloc(100));
  snapshot.pages = [{ offset: 0, inputs: [path], imageBytes: 140, sheets: [{ width: 640, height: 480 }],
    groups: [{ startSeconds: 0, endSeconds: 10 }] }];
  const first = await data();
  assert.deepEqual(first.remainingCachedOffsets, []);
  assert.deepEqual(first.omittedBudgetOffsets, [0]);
  assert.deepEqual(snapshot.omittedBudgetOffsets, [0]);
  const again = await data('read', 0);
  assert.deepEqual(again.remainingCachedOffsets, []);
  assert.equal(again.sheets, undefined);
});

test('an explicit snapshot read evicts oversized and missing pages with distinct reasons', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-ineligible-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { snapshot, data } = interruptionFixture(10_000);
  const path = join(directory, '0.jpg');
  await writeFile(path, Buffer.alloc(4000));
  const page = { offset: 0, inputs: [path], imageBytes: 100, sheets: [{ width: 640, height: 480 }],
    groups: [{ startSeconds: 0, endSeconds: 10 }] };
  snapshot.pages = [page, { ...page, offset: 20, inputs: [join(directory, 'missing.jpg')] }];
  snapshot.maxResponseBytes = 3_000;
  const over = await data('read', 0);
  assert.equal(over.offset, 0);
  assert.deepEqual(over.omittedBudgetOffsets, [0]);
  assert.deepEqual(over.remainingCachedOffsets, [20]);
  const missing = await data('read', 20);
  assert.equal(missing.offset, 20);
  assert.deepEqual(missing.unavailableCachedOffsets, [20]);
  assert.deepEqual(missing.omittedBudgetOffsets, [0]);
  assert.deepEqual(missing.remainingCachedOffsets, []);
});

test('snapshot coverage details are charged, and exhausted context still permits a truncated interruption receipt', async () => {
  const covered = Array.from({ length: 200 }, (_, index) => ({ startSeconds: index / 2, endSeconds: index / 2 + 0.25 }));
  const coverage = { kind: 'sampled', complete: false, covered, unprocessed: [] };
  const funded = interruptionFixture(30_000);
  Object.assign(funded.snapshot, { deliveredCoverage: coverage, analyzedCoverage: coverage });
  const detailed = await funded.call();
  const cost = measureFrameDelivery('interrupted_delivery', detailed, 'openai').units.coverage;
  assert.ok(cost > 1000);
  assert.equal(funded.job.ledger.snapshot().spent, cost);
  assert.equal(JSON.parse(detailed.content[0].text).deliveredCoverage.covered.length, covered.length);

  const depleted = interruptionFixture(1);
  Object.assign(depleted.snapshot, { deliveredCoverage: coverage, analyzedCoverage: coverage });
  const minimum = await depleted.data();
  assert.deepEqual(minimum.deliveredCoverage, { truncated: true });
  assert.deepEqual(minimum.analyzedCoverage, { truncated: true });
  assert.equal(minimum.status, 'interrupted');
  assert.equal(minimum.disconnected, true);
  assert.equal(minimum.disconnectReason, depleted.snapshot.reason);
  assert.equal(minimum.snapshotToken, depleted.job.snapshotToken);
  assert.equal(minimum.snapshotExpiresAt, depleted.snapshot.expiresAt);
  assert.equal(depleted.job.ledger.snapshot().remaining, 1);
});
