import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveWhisperPython } from './local-whisper.mjs';
import { applySpeakerTurns, rawSpeechForDiarization } from './speaker-turns.mjs';

const source = { path: 'synthetic-media' };
const segment = (start, end, text, extra = {}) => ({
  startSeconds: start, endSeconds: end, text, ...extra,
});
const turn = (start, end, clusterId) => ({ startMs: 1000 * start, endMs: 1000 * end, clusterId });
const raw = { status: 'ready', segments: Array.from({ length: 6 }, (_, index) =>
  segment(index * 5, index * 5 + 4, `Spoken sentence number ${index}`)) };
const fused = {
  ...raw, language: 'en', segments: [...raw.segments,
    segment(4.1, 4.9, 'No reliable voices here', { source: 'subtitle' }),
    segment(5.1, 5.8, 'Official line inside a reliable turn', { source: 'subtitle', confidence: 'normal' }),
  ].sort((a, b) => a.startSeconds - b.startSeconds),
};

async function withWorker(t, operation) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'speaker-turns-test-'));
  assert.equal(dirname(directory), root);
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  return { directory, options: {
    jobId: 'unit-speakers', durationMs: 30_000,
    prepareAudio: async (_source, scratch) => ({ path: join(scratch, 'source.wav'), durationMs: 30_000 }),
    getEngineJob: () => ({
      jobId: 'unit-speakers', hasExternalProvider: slot => slot === 'diarization',
      async run(request, context) {
        assert.equal(request.slot, 'diarization');
        assert.equal(request.jobId, 'unit-speakers');
        assert.equal(request.durationMs, 30_000);
        assert.equal(request.assets[0].path, join(context.directory, 'source.wav'));
        assert.deepEqual(request.input.speech.map(item => item.startMs), [0, 5000, 10000, 15000, 20000, 25000]);
        const turns = await operation();
        return { response: { status: 'ok', output: { turns } } };
      },
    }),
  } };
}

test('raw ASR gates skip before staging for quiet, unavailable, duplicate and music-dominant input', async () => {
  const never = () => assert.fail('a rejected source cannot start a speaker provider');
  const uncertain = { ...raw, segments: raw.segments.map((row, index) =>
    ({ ...row, confidence: index > 1 ? 'very_low' : 'normal' })) };
  for (const [input, decision] of [
    [raw, { enabled: false }], [raw, { audioPreflight: { reason: 'silent' } }],
    [raw, { audioPreflight: { hasSpeech: false } }],
    [{ status: 'unavailable', segments: [] }, {}],
    [{ ...raw, segments: Array.from({ length: 6 }, () => segment(0, 17, 'Repeated duplicate')) }, {}],
    [{ ...raw, segments: raw.segments.map(row => ({ ...row, endSeconds: row.startSeconds + 1 })) }, {}],
    [uncertain, { musicCoverage: 0.65 }], [raw, { settings: { diarizationEngine: 'off' } }],
  ]) {
    const output = await applySpeakerTurns(input, fused, source, 'unused', {
      ...decision, getEngineJob: never, prepareAudio: never,
    });
    assert.equal(output, fused);
  }
  assert.equal(rawSpeechForDiarization(uncertain, { musicCoverage: 0.64 }).length, 6);
});

test('reliable multi-speaker interviews receive stable labels and official subtitle words keep their source', async t => {
  const { directory, options } = await withWorker(t, () =>
    raw.segments.map((row, index) => turn(row.startSeconds, row.endSeconds, index % 2 ? 'one' : 'zebra')));
  const result = await applySpeakerTurns(raw, fused, source, directory, options);
  assert.deepEqual(result.segments.map(item => item.speaker), ['S1', undefined, 'S2', 'S2', 'S1', 'S2', 'S1', 'S2']);
  assert.equal(result.segments[3].source, 'subtitle');
  assert.equal(result.segments[3].confidence, 'normal');
  assert.ok(fused.segments.every(item => !item.speaker));
  assert.deepEqual(await readdir(directory), []);
});

test('one dominant speaker and tiny outliers fold back to the original transcript', async t => {
  const { directory, options } = await withWorker(t, () => [turn(0, 28, 'one'), turn(28, 29, 'outlier')]);
  assert.equal(await applySpeakerTurns(raw, fused, source, directory, options), fused);
});

test('isolated worker failure is recoverable and removes the private WAV workspace', async t => {
  const { directory, options } = await withWorker(t, () => { throw new Error('native worker crashed'); });
  assert.equal(await applySpeakerTurns(raw, fused, source, directory, options), fused);
  assert.deepEqual(await readdir(directory), []);
});

test('ambiguous overlaps do not become a label and sparse coverage folds the remaining tags', async t => {
  const overlap = [...raw.segments.slice(0, 4).map((row, index) =>
    turn(row.startSeconds, row.endSeconds, index % 2 ? 'one' : 'two')),
    turn(20, 24, 'one'), turn(20, 24, 'two')];
  const { directory, options } = await withWorker(t, () => overlap);
  const tested = await applySpeakerTurns(raw, fused, source, directory, options);
  assert.equal(tested.segments.find(row => row.startSeconds === 20).speaker, undefined);
  assert.equal(tested.segments.find(row => row.startSeconds === 0).speaker, 'S1');
  overlap.splice(2);
  assert.equal(await applySpeakerTurns(raw, fused, source, directory, options), fused);
});

test('the CAM++ worker uses timed windows and keeps overlapping clusters conservative', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for worker geometry checks.');
  const script = fileURLToPath(new URL('./engine-bridges/sherpa-diarize-worker.py', import.meta.url));
  const fixture = String.raw`
from pathlib import Path
import runpy
import sys

script = Path(sys.argv[1])
sys.path.insert(0, str(script.parent))
worker = runpy.run_path(str(script))
input = [{'startMs': 0, 'endMs': 3500}, {'startMs': 3800, 'endMs': 4599}, {'startMs': 4700, 'endMs': 5500}]
assert worker['windows'](input) == [(0, 2000), (1000, 3500), (4700, 5500)]
sample = worker['seed_indices'](800)
assert len(set(sample)) == 512 and sample[0] == 0 and sample[-1] == 799
windows = [(0, 2000, None), (1000, 3000, None), (2200, 3200, None),
           (5000, 6000, None), (5000, 6200, None), (5100, 6400, None)]
turns = worker['make_turns'](windows, [0, 1, 1, 0, 1, 0])
assert [(turn['startMs'], turn['endMs'], turn['clusterId']) for turn in turns] == [
    (0, 1500, 'campplus-0'), (1500, 3200, 'campplus-1'), (5000, 5100, 'campplus-0'),
    (6000, 6400, 'campplus-0')]
`;
  const result = spawnSync(python, ['-E', '-S', '-B', '-c', fixture, script], {
    windowsHide: true, timeout: 10_000, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('a single reliable speaker surviving fusion loses labels and the adapter receives the bounded signal', async t => {
  const { directory, options } = await withWorker(t, () =>
    raw.segments.map((row, index) => turn(row.startSeconds, row.endSeconds, index % 2 ? 'other' : 'one')));
  const edited = { ...fused, segments: [segment(0.2, 0.9, 'One line'), segment(10.3, 11, 'Another line', { speaker: 'old' })] };
  const caller = new AbortController();
  const createJob = options.getEngineJob;
  let adapterOptions;
  const start = Date.now();
  const delivered = await applySpeakerTurns(raw, edited, source, directory, {
    ...options, signal: caller.signal,
    getEngineJob(config) { adapterOptions = config; return createJob(); },
  });
  assert.equal(delivered.segments.some(row => Object.hasOwn(row, 'speaker')), false);
  assert.ok(adapterOptions.deadlineMs > start && adapterOptions.deadlineMs <= start + 90_100);
  assert.notEqual(adapterOptions.signal, caller.signal);
  caller.abort();
  assert.equal(adapterOptions.signal.aborted, true);
});

