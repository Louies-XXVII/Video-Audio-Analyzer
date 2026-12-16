import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOcrDelivery, deliverOcr, matchingOcrItems } from './ocr-delivery.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const owner = { jobId: 'job-ocr-test', conversation: 'owner-conversation' };
const item = (itemId, startMs, endMs, text, extra) => ({ itemId, startMs, endMs, ptsMs: startMs, text, ...extra });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ocr-delivery-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  return { directory, service: createOcrDelivery({ archiveDirectory: directory }) };
}

test('OCR admission atomically archives complete lines, observations and stable ownership', async t => {
  const { directory, service } = await fixture(t);
  assert.equal(await service.archive({ ...owner, items: [] }), undefined);
  const rows = [
    item('second', 4000, 4001, 'Format saved', { observations: [{ frameId: 'frame-8', ptsMs: 4000, score: .95, box: [.3, .1, .5, .4] }] }),
    item('first', 0, 1, 'def formatText(input_value):\n  return 404', { frameIds: ['frame-1'] }),
  ];
  const created = await Promise.all(Array.from({ length: 3 }, () => service.archive({ ...owner, items: rows })));
  assert.equal(created[0].archiveId, owner.jobId);
  assert.deepEqual(created[0].items.map(row => row.itemId), ['first', 'second']);
  assert.equal(Object.isFrozen(created[0].items[0]), true);
  assert.deepEqual(await readdir(directory), [`${owner.jobId}.json`]);
  const identity = { ...owner, archiveId: owner.jobId };
  const record = JSON.parse(await readFile(join(directory, `${owner.jobId}.json`), 'utf8'));
  assert.equal(record.items[0].text, rows[1].text);
  assert.deepEqual(record.items[1].observations[0], rows[0].observations[0]);
  assert.deepEqual(record.prefixEndMs, [1, 4001]);
  const read = await service.load(identity);
  assert.equal(Object.hasOwn(read, 'conversation'), false);
  assert.equal(await service.load({ ...identity, conversation: 'other-conversation' }), undefined);
  assert.equal(await service.load({ ...identity, jobId: 'another-job' }), undefined);
  assert.equal(await service.load({ ...identity, archiveId: '../job-ocr-test' }), undefined);
  assert.equal(await service.query({ ...identity, conversation: 'another-conversation', startMs: 0, endMs: 5000 }), undefined);
  assert.equal(await service.remove({ ...identity, conversation: 'other-conversation' }), false);
  await assert.rejects(service.archive({ ...owner, items: [item('first', 0, 1, 'Overwrite attempt')] }), { code: 'EEXIST' });
  assert.equal((await service.load(identity)).items[0].text, rows[1].text);
  assert.equal(await service.remove(identity), true);
  assert.equal(await service.load(identity), undefined);
});

test('OCR interval queries use half-open evidence, bounded JSON pages and a lossless grapheme cursor', async t => {
  const { service } = await fixture(t);
  const text = '👩🏽‍💻e\u0301片段'.repeat(40);
  const archive = await service.archive({ ...owner, items: [
    item('before', 0, 100, 'Ends at the boundary'),
    item('long', 100, 8000, text),
    item('within', 8000, 9000, 'Inside'),
    item('after', 9000, 9200, 'Starts at the other boundary'),
  ] });
  const scope = { ...owner, archiveId: archive.archiveId, startMs: 100, endMs: 9000, maxUnits: 180, maxBytes: 300 };
  const fragments = [];
  let cursor, pages = 0;
  do {
    const reply = await service.query({ ...scope, cursor });
    assert.equal(reply.status, 'ready');
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= scope.maxBytes);
    assert.ok(estimateTranscriptTokens(reply) <= scope.maxUnits);
    assert.ok(reply.items.length > 0);
    assert.ok(reply.items.every(row => ['long', 'within'].includes(row.itemId)));
    if (pages === 0) {
      assert.ok(reply.nextCursor);
      await assert.rejects(service.query({ ...scope, startMs: 99, cursor: reply.nextCursor }), RangeError);
    }
    fragments.push(...reply.items);
    cursor = reply.nextCursor;
    assert.ok(++pages < 80);
  } while (cursor !== null);
  const parsed = fragments.filter(row => row.itemId === 'long');
  assert.ok(parsed.length > 1);
  const glyphs = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const count = text => [...glyphs.segment(text)].length;
  let nextOffset = 0;
  for (const row of parsed) {
    assert.equal(row.textOffset, nextOffset);
    nextOffset += count(row.text);
  }
  assert.equal(parsed.map(row => row.text).join(''), text);
  assert.deepEqual(fragments.at(-1), item('within', 8000, 9000, 'Inside'));
  assert.equal(await service.query({ ...scope, maxUnits: 2 }), undefined);
  const empty = await service.query({ ...scope, startMs: 9500, endMs: 9600 });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.nextCursor, null);
});

test('archived items and range responses preserve the reading order of boxes on the same frame', async t => {
  const { service } = await fixture(t);
  const rows = [
    item('first', 0, 1, 'Windows', { box: [.1, .2, .2, .3] }),
    item('second', 0, 1, 'Video Analysis', { box: [.25, .19, .55, .28] }),
    item('third', 0, 1, 'def parseFrame(x): return x + 42', { box: [.08, .45, .85, .52] }),
  ];
  const archive = await service.archive({ ...owner, items: rows });
  const page = await service.query({ ...owner, archiveId: archive.archiveId, startMs: 0, endMs: 1 });
  assert.deepEqual(page.items.map(row => row.text), rows.map(row => row.text));
  assert.deepEqual((await deliverOcr(archive)).items.map(row => row.text), rows.map(row => row.text));
});

test('413 association matches previous observations and real evidence without reviving sent items', async t => {
  const { service } = await fixture(t);
  const initial = await service.archive({ ...owner, items: [
    item('one', 0, 100, 'First observation', {
      observations: [{ frameId: 'a', ptsMs: 123, kind: 'observed' }, { frameId: 'nearby', ptsMs: 333, inferred: true }],
      inferredRanges: [{ startMs: 310, endMs: 325, frameId: 'nearby', kind: 'inferred' }],
    }),
    item('two', 400, 401, 'Second observation'),
  ] });
  const archive = await service.load({ ...owner, archiveId: initial.archiveId });
  assert.deepEqual(matchingOcrItems(archive, 50).map(row => row.itemId), ['one']);
  assert.deepEqual(matchingOcrItems(archive, 123).map(row => row.itemId), ['one']);
  assert.deepEqual(matchingOcrItems(archive, 100), []);
  assert.deepEqual(matchingOcrItems(archive, 317), []);
  assert.deepEqual(matchingOcrItems(archive, 333), []);
  const laterEvidence = await service.query({ ...owner, archiveId: initial.archiveId, startMs: 115, endMs: 140 });
  assert.deepEqual(laterEvidence.items, [item('one', 123, 124, 'First observation')]);
  const unsupported = await service.query({ ...owner, archiveId: initial.archiveId, startMs: 125, endMs: 309 });
  assert.deepEqual(unsupported.items, []);
  const remaining = await deliverOcr(archive, { excludeItemIds: new Set(['one']) });
  assert.equal(remaining.archiveId, initial.archiveId);
  assert.deepEqual(remaining.items.map(row => row.itemId), ['two']);
  assert.equal(await deliverOcr(archive, { excludeItemIds: ['one', 'two'] }), undefined);
});

test('OCR compression keeps readable complete lines and recounts both managed and built-in candidates', async t => {
  const { service } = await fixture(t);
  const rows = [
    item('start', 0, 1, 'Secondary text '.repeat(25)),
    item('code', 9000, 9001, 'function parseFrame(x) { return Buffer.from(x); }', { kind: 'code' }),
    item('error', 9100, 9101, 'ERROR 404: allocatePair failed'),
    item('closing', 18000, 18001, 'Another unrelated box '.repeat(25)),
  ];
  const archive = await service.archive({ ...owner, items: rows });
  const cap = 185;
  const wire = 310;
  const managed = await deliverOcr(archive, { maxUnits: cap, maxBytes: wire, compress(input) {
    assert.equal(input.textType, 'ocr');
    assert.ok(input.targetTokens > 0 && input.targetTokens < cap);
    assert.ok(input.forceTokens.includes('404'));
    assert.ok(input.forceTokens.includes('parseFrame'));
    return { status: 'ok', output: { segments: [input.segments[1]], estimatedTokens: 1, method: 'test' } };
  } });
  assert.deepEqual(managed.items, [item('code', 9000, 9001, rows[1].text)]);
  for (const compress of [
    ({ segments }) => ({ segments: [{ ...segments[2], text: 'ERROR 407: allocatePair failed' }] }),
    ({ segments }) => ({ segments: [segments[0]], estimatedTokens: 0 }),
    ({ segments }) => ({ segments: [segments[2], segments[1]] }),
    () => { throw new Error('The managed engine timed out'); },
  ]) {
    const fallback = await deliverOcr(archive, { maxUnits: cap, maxBytes: wire, compress });
    assert.equal(fallback.delivery, 'compact');
    assert.ok(fallback.items.some(row => row.text === rows[2].text));
    assert.ok(fallback.items.every(row => rows.some(original => original.text === row.text)));
    assert.ok(estimateTranscriptTokens(fallback) <= cap);
    assert.ok(Buffer.byteLength(JSON.stringify(fallback)) <= wire);
  }
  const reference = { archiveId: archive.archiveId, items: [], delivery: 'reference' };
  assert.deepEqual(await deliverOcr(archive, { maxUnits: estimateTranscriptTokens(reference) }), reference);
  assert.equal(await deliverOcr(archive, { maxUnits: estimateTranscriptTokens(reference) - 1 }), undefined);
  assert.deepEqual(await deliverOcr(archive, { admit: payload => payload.items.length === 0 }), reference);
});
