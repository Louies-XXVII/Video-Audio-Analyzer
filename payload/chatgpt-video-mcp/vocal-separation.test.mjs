import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createVocalSeparation, planVocalSeparation } from './vocal-separation.mjs';

const span = (startMs, endMs) => ({ startMs, endMs });
const sentence = (startMs, endMs, confidence) => ({ ...span(startMs, endMs), text: 'one or more words', confidence });
const fullTrack = { durationMs: 20_000, musicRanges: [span(0, 20_000)], musicCoverage: 0.60 };

test('vocal separation gates on known music and independent ASR and note authorization', () => {
  const rawAsr = { segments: [sentence(0, 4_000, 'low'), sentence(4_000, 8_000, 'normal')] };
  const noteRanges = [span(0, 20_000)];
  assert.deepEqual(planVocalSeparation({ ...fullTrack, rawAsr, noteRanges }), []);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, rawAsr, transcriptEnabled: true, musicCoverage: 0.59 }), []);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, notesAuthorized: true }), []);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, rawAsr, transcriptEnabled: true, noteRanges }), [
    { ...span(0, 20_000), vocals: true, instrumental: false, recoveryRanges: [span(0, 4_000)] },
  ]);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, rawAsr, notesAuthorized: true, noteRanges }), [
    { ...span(0, 20_000), vocals: false, instrumental: true, recoveryRanges: [] },
  ]);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, rawAsr, transcriptEnabled: true, notesAuthorized: true, noteRanges }), [
    { ...span(0, 20_000), vocals: true, instrumental: true, recoveryRanges: [span(0, 4_000)] },
  ]);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, notesAuthorized: true, noteRanges, rawAsr: { reason: 'silent' } }), []);
});

test('only a continuous 3 s ASR gap with VAD support or union-weighted low ASR triggers recovery', () => {
  const evidence = { ...fullTrack, transcriptEnabled: true, rawAsr: { segments: [
    sentence(0, 7_000, 'normal'), sentence(10_000, 16_000, 'normal'), sentence(18_999, 20_000, 'normal'),
  ] } };
  assert.deepEqual(planVocalSeparation(evidence), []);
  const [range] = planVocalSeparation({ ...evidence, speechActivity: [
    { startSeconds: 5, endSeconds: 6 }, span(7_050, 9_000), span(16_100, 17_900),
  ] });
  assert.deepEqual(range.recoveryRanges, [span(7_000, 10_000)]);
  const overlapping = { ...fullTrack, transcriptEnabled: true, rawAsr: { segments: [
    sentence(0, 3_000, 'very_low'), sentence(0, 3_000, 'low'), sentence(3_000, 9_000, 'normal'),
  ] } };
  assert.deepEqual(planVocalSeparation(overlapping), []);
  assert.deepEqual(planVocalSeparation({ ...fullTrack, transcriptEnabled: true, rawAsr: { segments: [] },
    speechActivity: [span(8_000, 9_000)] })[0].recoveryRanges, [span(0, 20_000)]);
});

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'vocal-sep-test-'));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 4 }));
  return path;
}

test('ASR and notes share one separation with the original origin and role-specific access', async t => {
  const directory = await workspace(t);
  let prepared = 0, attempts = 0;
  const service = createVocalSeparation({ async prepareAudio(_source, directory, _signal, format) {
    prepared++;
    assert.deepEqual(format, { channels: 2, sampleRate: 44_100 });
    return { path: join(directory, 'mix.wav'), durationMs: 20_000 };
  } });
  const engineJob = { jobId: 'music-job', hasExternalProvider: slot => slot === 'audio_separation',
    async run({ input }) {
      attempts++;
      assert.deepEqual(input.range, span(1_000, 19_000));
      assert.deepEqual(input.stems.map(stem => stem.role), ['vocals', 'instrumental']);
      return { response: { status: 'ok', output: { stems: input.stems.map(({ role, outputRef }) => ({
        role, audioRef: outputRef, originMs: 1_000, sampleRate: 44_100, sampleCount: 793_800,
      })) } }, assets: new Map(input.stems.map(({ outputRef }) => [outputRef, { path: join(directory, outputRef + '.wav') }])) };
    } };
  const source = { path: join(directory, 'origin.mkv'), hasAudio: true };
  const spec = { engineJob, directory, source, durationMs: 20_000 };
  const [both, vocals, instrumental] = await Promise.all([
    service.separate({ ...spec, range: { ...span(1_000, 19_000), vocals: true, instrumental: true } }),
    service.separate({ ...spec, range: { ...span(1_000, 19_000), vocals: true } }),
    service.separate({ ...spec, range: { ...span(2_000, 18_000), instrumental: true } }),
  ]);
  assert.deepEqual([attempts, prepared], [1, 1]);
  assert.deepEqual(Object.keys(both), ['vocals', 'instrumental']);
  assert.equal(vocals.instrumental, undefined);
  assert.equal(instrumental.vocals, undefined);
  assert.equal(instrumental.instrumental.originMs, 1_000);
  assert.equal(instrumental.instrumental.sampleCount, 793_800);
  assert.equal(vocals.vocals.path, join(directory, 'vocals.wav'));
});

test('disabled, unavailable and failed separation leaves the original track for each caller', async t => {
  const directory = await workspace(t);
  let prepares = 0, attempts = 0;
  const seenRoles = [];
  const service = createVocalSeparation({ async prepareAudio(_source, directory) {
    prepares++;
    return { path: join(directory, 'original.wav'), durationMs: 20_000 };
  } });
  const engineJob = { jobId: 'broken-engine', hasExternalProvider: () => true,
    async run({ input }) {
      attempts++;
      seenRoles.push(input.stems.map(stem => stem.role));
      throw new Error('isolated worker crash');
    } };
  const source = { path: join(directory, 'unchanged.mp4'), hasAudio: true };
  const spec = { engineJob, source, directory, durationMs: 20_000 };
  assert.equal(await service.separate({ ...spec, range: span(0, 20_000) }), undefined);
  const range = { ...span(0, 20_000), instrumental: true };
  assert.equal(await service.separate({ ...spec, engineJob: {}, range }), undefined);
  assert.equal(await service.separate({ ...spec, signal: AbortSignal.abort(), range }), undefined);
  assert.deepEqual([attempts, prepares], [0, 0]);
  assert.equal((await service.separate({ ...spec, range }))?.instrumental ?? source, source);
  assert.equal((await service.separate({ ...spec, range: { ...span(3_000, 6_000), vocals: true } }))?.vocals ?? source, source);
  assert.deepEqual([attempts, prepares], [2, 1]);
  assert.deepEqual(seenRoles, [['instrumental'], ['vocals']]);
});

test('a vocals-only result cannot satisfy instrumental and a failed same-role result can be retried', async t => {
  const directory = await workspace(t);
  const service = createVocalSeparation({ prepareAudio: async () => ({ path: join(directory, 'mix.wav'), durationMs: 20_000 }) });
  const calls = [];
  const engineJob = { jobId: 'different-roles', hasExternalProvider: () => true, async run({ input }) {
    const [{ role, outputRef }] = input.stems;
    calls.push(role);
    if (calls.length === 2) throw new Error('interrupt instrumental result');
    return {
      response: { status: 'ok', output: { stems: [{ role, audioRef: outputRef, originMs: 0,
        sampleRate: 44_100, sampleCount: 882_000 }] } },
      assets: new Map([[outputRef, { path: join(directory, outputRef + '.wav') }]]),
    };
  } };
  const spec = { engineJob, directory, durationMs: 20_000, source: { path: join(directory, 'source.mkv'), hasAudio: true } };
  const range = role => ({ ...span(0, 20_000), [role]: true });
  assert.deepEqual(Object.keys(await service.separate({ ...spec, range: range('vocals') })), ['vocals']);
  assert.equal(await service.separate({ ...spec, range: range('instrumental') }), undefined);
  assert.deepEqual(Object.keys(await service.separate({ ...spec, range: range('instrumental') })), ['instrumental']);
  await service.separate({ ...spec, range: range('vocals') });
  assert.deepEqual(calls, ['vocals', 'instrumental', 'instrumental']);
});

test('a cancelled waiter returns promptly while shared preparation serves other ranges and roles', async t => {
  const directory = await workspace(t);
  const starting = Promise.withResolvers();
  const prepared = Promise.withResolvers();
  let prepares = 0;
  const calls = [];
  const service = createVocalSeparation({ async prepareAudio(_source, work, signal) {
    prepares++;
    starting.resolve(signal);
    await prepared.promise;
    signal.throwIfAborted();
    return { path: join(work, 'mix.wav'), durationMs: 20_000 };
  } });
  const engineJob = { jobId: 'cancel-one', hasExternalProvider: () => true, async run({ input }) {
    calls.push(input.stems.map(stem => stem.role));
    return { response: { status: 'ok', output: { stems: input.stems.map(({ role, outputRef }) => ({
      role, audioRef: outputRef, originMs: input.range.startMs, sampleRate: 44_100, sampleCount: 882_000,
    })) } }, assets: new Map(input.stems.map(({ outputRef }) => [outputRef, { path: join(directory, outputRef + '.wav') }])) };
  } };
  const source = { hasAudio: true };
  const spec = { source, directory, engineJob, durationMs: 20_000 };
  const first = new AbortController();
  const vocals = { ...span(0, 20_000), vocals: true };
  const cancelled = service.separate({ ...spec, range: vocals, signal: first.signal });
  const preparationSignal = await starting.promise;
  const active = service.separate({ ...spec, range: { ...vocals, startMs: 1_000 } });
  const notes = service.separate({ ...spec, range: { ...span(0, 20_000), instrumental: true } });
  first.abort();
  const delivered = await Promise.race([cancelled, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
  const preparationSurvived = !preparationSignal.aborted;
  prepared.resolve();
  assert.equal(delivered, undefined);
  assert.equal(preparationSurvived, true);
  const [speechStems, noteStems] = await Promise.all([active, notes]);
  assert.equal(speechStems.vocals.originMs, 0);
  assert.equal(noteStems.instrumental.originMs, 0);
  assert.equal(prepares, 1);
  assert.deepEqual(calls, [['vocals'], ['instrumental']]);
});

test('the last cancelled waiter aborts the run, discards late stems and allows a retry', async t => {
  const directory = await workspace(t);
  const starting = Promise.withResolvers();
  const late = Promise.withResolvers();
  const discarded = Promise.withResolvers();
  let runs = 0, discards = 0;
  const service = createVocalSeparation({ prepareAudio: async () => ({ path: join(directory, 'mix.wav'), durationMs: 20_000 }) });
  const engineJob = { jobId: 'cancel-all', hasExternalProvider: () => true, async run(_request, { signal }) {
    if (++runs === 1) {
      starting.resolve(signal);
      await late.promise;
    }
    return { response: { status: 'ok', output: { stems: [{ role: 'vocals', audioRef: 'vocals',
      originMs: 0, sampleRate: 44_100, sampleCount: 882_000 }] } },
    assets: new Map([['vocals', { path: join(directory, 'vocals.wav') }]]),
    discard() { discards++; discarded.resolve(); } };
  } };
  const first = new AbortController();
  const second = new AbortController();
  const spec = { source: { hasAudio: true }, directory, engineJob, durationMs: 20_000,
    range: { ...span(0, 20_000), vocals: true } };
  const firstResult = service.separate({ ...spec, signal: first.signal });
  const secondResult = service.separate({ ...spec, signal: second.signal });
  const requestSignal = await starting.promise;
  first.abort();
  assert.equal(await firstResult, undefined);
  assert.equal(requestSignal.aborted, false);
  second.abort();
  assert.equal(await secondResult, undefined);
  assert.equal(requestSignal.aborted, true);
  late.resolve();
  await discarded.promise;
  assert.equal(discards, 1);
  assert.ok((await service.separate(spec)).vocals);
  assert.equal(runs, 2);
});

