import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalEngineAdapter } from './engine-adapter.mjs';
import { createTextEngine } from './text-engine.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const longInput = Array.from({ length: 280 }, (_, index) => ({
  id: `s-${index}`, startMs: index * 100, endMs: index * 100 + 100,
  text: `No error code ${index} was returned from buildStatus().`, speaker: index < 140 ? 'S1' : 'S2', source: 'asr',
}));

test('both compressor leaves can use one adapter; chronological requests share the exact target and deadline', async () => {
  const calls = [];
  const engine = {
    jobId: 'text-shared',
    hasExternalProvider: slot => slot === 'compressor',
    async run(request) {
      calls.push(request);
      return { response: { status: 'ok', output: { segments: [request.input.segments[0]], method: 'fixture' } } };
    },
  };
  const compress = createTextEngine(engine, { durationMs: 30_000 });
  const transcript = await compress({ textType: 'transcript', targetTokens: 1200,
    segments: longInput, forceTokens: ['S1:', 'S2:', 'buildStatus'] });
  const transcriptCalls = calls.splice(0);
  assert.ok(transcriptCalls.length >= 3);
  assert.equal(transcriptCalls.reduce((sum, { input }) => sum + input.targetTokens, 0), 1200);
  assert.ok(transcriptCalls.every(request => request.jobId === 'text-shared' && request.deadlineMs === transcriptCalls[0].deadlineMs));
  assert.deepEqual(transcriptCalls.flatMap(request => request.input.segments), longInput);
  assert.deepEqual(transcriptCalls.at(-1).input.forceTokens, ['S2:', 'buildStatus']);
  assert.deepEqual(transcript.output.segments, transcriptCalls.map(request => request.input.segments[0]));
  const { speaker, source, ...screen } = longInput[0];
  const ocr = await compress({ textType: 'ocr', targetTokens: 4500, segments: [{ ...screen, source: 'ocr' }] });
  assert.equal(calls[0].input.targetTokens, 4500);
  assert.equal(ocr.output.segments[0].source, 'ocr');
});

test('an unavailable or timed-out batch leaves the complete request to the built-in fallback', async () => {
  assert.equal(createTextEngine({ hasExternalProvider: () => false }), undefined);
  const calls = [];
  const compress = createTextEngine({ jobId: 'text-timeout', hasExternalProvider: () => true,
    async run({ input }) {
      calls.push(input);
      return { response: calls.length === 1 ? { status: 'ok', output: { segments: [input.segments[0]] } }
        : { status: 'failed', reason: 'timeout' } };
    },
  }, { durationMs: 30_000 });
  assert.equal(await compress({ textType: 'transcript', targetTokens: 1200, segments: longInput }), undefined);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(input => estimateTranscriptTokens(input) > input.targetTokens));
});

test('installed local providers respect opt-in settings while preserving explicit disabled engines', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'text-engine-config-'));
  const previous = Object.fromEntries(['VIDEO_ANALYSIS_ENGINES_FILE', 'VIDEO_ANALYSIS_ENGINE_MANIFEST']
    .map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const manifest = join(directory, 'installed.json');
  const digests = [process.execPath].map(path => ({ path, sha256: '0'.repeat(64) }));
  delete process.env.VIDEO_ANALYSIS_ENGINES_FILE;
  process.env.VIDEO_ANALYSIS_ENGINE_MANIFEST = manifest;
  await writeFile(manifest, JSON.stringify({ engines: {
    compressor: { engine: 'llmlingua2-xlm-roberta-large', manifestId: 'large', status: 'passed',
      python: process.execPath, models: digests },
    diarization: { engine: 'sherpa-campplus', manifestId: 'speaker', status: 'passed',
      python: process.execPath, models: digests },
  } }));
  const adapter = createLocalEngineAdapter();
  const enabled = adapter.createJob({ settings: { textCompressorEngine: 'llmlingua2_large' } });
  assert.equal(enabled.hasExternalProvider('compressor'), true);
  assert.equal(enabled.hasExternalProvider('diarization'), true);
  const builtIn = adapter.createJob({ settings: { textCompressorEngine: 'builtin', diarizationEngine: 'off' } });
  assert.equal(builtIn.hasExternalProvider('compressor'), false);
  assert.equal(builtIn.hasExternalProvider('diarization'), false);
});

test('a batch must afford the whole unit array and leaves its allocation for later batches', async () => {
  const calls = [];
  const compress = createTextEngine({ jobId: 'rounding', hasExternalProvider: () => true, async run({ input }) {
    calls.push(input);
    return { response: { status: 'ok', output: { segments: [input.segments[0]], method: 'fixture' } } };
  } }, { durationMs: 30_000 });
  const short = longInput[1];
  const targetTokens = estimateTranscriptTokens([short]);
  assert.equal(targetTokens, estimateTranscriptTokens(short) + 2);
  assert.equal(await compress({ textType: 'transcript', targetTokens: targetTokens - 2, segments: [short] }), undefined);
  assert.equal(calls.length, 0);

  const large = { ...longInput[0], text: '文'.repeat(6100) };
  const answer = await compress({ textType: 'transcript', targetTokens, segments: [large, short] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].targetTokens, targetTokens);
  assert.deepEqual(calls[0].segments, [short]);
  assert.deepEqual(answer.output.segments, [short]);
});

test('no-data batches release their budget, and an entirely empty result can be skipped by the transcript caller', async () => {
  const calls = [];
  const noData = { status: 'skipped', reason: 'no_data' };
  const compress = createTextEngine({ jobId: 'no-data', hasExternalProvider: () => true, async run({ input }) {
    calls.push(input);
    return { response: calls.length === 1 ? noData
      : { status: 'ok', output: { segments: [input.segments[0]], method: 'fixture' } } };
  } }, { durationMs: 30_000 });
  const targetTokens = 1200;
  const result = await compress({ textType: 'transcript', targetTokens, segments: longInput });
  assert.ok(calls.length >= 3);
  assert.equal(calls.slice(1).reduce((sum, input) => sum + input.targetTokens, 0), targetTokens);
  assert.deepEqual(result.output.segments, calls.slice(1).map(input => input.segments[0]));

  calls.length = 0;
  assert.deepEqual(await compress({ textType: 'transcript', targetTokens, segments: longInput.slice(0, 1) }), noData);
  assert.equal(calls.length, 1);
});

