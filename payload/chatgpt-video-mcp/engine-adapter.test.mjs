import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  builtinEngineConfiguration, engineLoopbackUrl, engineSlots, validateEngineConfiguration, validateEngineHealth,
  validateEngineRequest, validateEngineResponse,
} from './engine-contract.mjs';
import { createEngineAdapter } from './engine-adapter.mjs';
import { readFrameTranscript } from './frame-transcript.mjs';

const time = { startMs: 0, endMs: 1_000 };
const original = { id: 'piece-1', ...time, speaker: 'speaker A', source: 'asr', text: 'Retain the exact statement.' };
const second = { ...original, id: 'piece-2', startMs: 1_000, endMs: 1_500, text: 'Do not omit the negative.' };

function request(slot, input, assets = [], requestId = 'batch-a') {
  return { kind: 'request', version: '1.1', slot, jobId: 'job-1', requestId, clock: 'media_ms',
    durationMs: 2_000, deadlineMs: Date.now() + 60_000, assets, input };
}

function response({ version, jobId, requestId, slot }, output) {
  return { kind: 'response', version, jobId, requestId, slot, status: 'ok', output };
}

function health(slot, overrides) {
  return { kind: 'health', version: '1.1', slots: [slot], ready: true, modelId: 'fixture', modelRevision: '1', ...overrides };
}

function compressorRequest(requestId) {
  return request('compressor', { targetTokens: 300, textType: 'transcript', segments: [original, second] }, [], requestId);
}

function compressorResponse(req, segments = [original]) {
  return response(req, { segments, estimatedTokens: 1, method: 'fixture' });
}

function pcm(samples, rate = 8000) {
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

test('all five slots accept real contract envelopes and reject status/reason or identity mismatches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'engine-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const audio = { ref: 'audio', path: join(directory, 'audio.wav'), access: 'read' };
  const image = { ref: 'image', path: join(directory, 'image.jpg'), access: 'read' };
  const vocals = { ref: 'vocals', path: join(directory, 'vocals.wav'), access: 'write' };
  await writeFile(vocals.path, pcm(8000));
  const fixtures = [
    [request('asr', { lang: 'auto', audioRef: audio.ref, range: time }, [audio]),
      { lang: 'en', segments: [{ segmentId: 'a', ...time, text: 'Hi', confidence: 'normal', words: [{ ...time, text: 'Hi' }] }] }],
    [request('ocr', { lang: 'en', frames: [{ frameId: 'a', imageRef: image.ref, ptsMs: 20 }] }, [image]),
      { frames: [{ frameId: 'a', lines: [] }] }],
    [request('diarization', { audioRef: audio.ref, speech: [{ segmentId: 'a', ...time }] }, [audio]),
      { turns: [{ clusterId: 'A', ...time }] }],
    [request('audio_separation', { audioRef: audio.ref, range: time, stems: [{ role: 'vocals', outputRef: vocals.ref }] }, [audio, vocals]),
      { stems: [{ role: 'vocals', audioRef: 'vocals', originMs: 0, sampleCount: 8000, sampleRate: 8000 }] }],
    [compressorRequest(), { segments: [second], estimatedTokens: 20, method: 'extractive' }],
  ];
  for (const [req, output] of fixtures) {
    assert.equal(validateEngineRequest(req), req);
    const ok = response(req, output);
    assert.equal(await validateEngineResponse(req, ok), ok);
    const { output: _, ...envelope } = ok;
    for (const failure of [{ status: 'cancelled', reason: 'cancelled' }, { status: 'skipped', reason: 'no_data' },
      { status: 'failed', reason: 'engine_error' }]) {
      assert.deepEqual(await validateEngineResponse(req, { ...envelope, ...failure }), { ...envelope, ...failure });
    }
    for (const failure of [{ status: 'cancelled', reason: 'engine_error' }, { status: 'failed', reason: 'cancelled' },
      { status: 'failed', reason: 'no_data' }]) {
      await assert.rejects(validateEngineResponse(req, { ...envelope, ...failure }), { code: 'invalid_engine_contract' });
    }
    await assert.rejects(validateEngineResponse(req, { ...ok, requestId: 'mismatched' }), /different request/);
    if (req.slot !== 'compressor') assert.throws(() => validateEngineRequest({ ...req, assets: [] }), /schema/);
  }
  const [asr, speech] = fixtures[0];
  await assert.rejects(validateEngineResponse(asr, response(asr, { ...speech, segments: [{ ...speech.segments[0],
    words: [{ ...time, text: '   ' }] }] })), /blank text/);
  const [ocr] = fixtures[1];
  await assert.rejects(validateEngineResponse(ocr, response(ocr, { frames: [] })), /schema/);
  await assert.rejects(validateEngineResponse(ocr, response(ocr, { frames: [{ frameId: 'b', lines: [] }] })), /exactly the requested/);
  await assert.rejects(validateEngineResponse(ocr, response(ocr, { frames: [{ frameId: 'a',
    lines: [{ text: 'x', box: [0.9, 0, 0.8, 1], score: 1 }] }] })), /ordered boxes/);
  assert.throws(() => validateEngineRequest({ ...ocr, assets: [{ ...image, access: 'write' }] }), /permission/);
  const [separation, stems] = fixtures[3];
  await assert.rejects(validateEngineResponse(separation, response(separation, { stems: [{ ...stems.stems[0],
    originMs: 1 }] })), /origin/);
  await assert.rejects(validateEngineResponse(separation, response(separation, { stems: [{ ...stems.stems[0],
    sampleCount: 0 }] })), /schema/);
  await writeFile(vocals.path, pcm(7820)); // 22.5 ms short, outside tolerance.
  await assert.rejects(validateEngineResponse(separation, response(separation, { stems: [{ ...stems.stems[0],
    sampleCount: 7820 }] })), /duration/);
});

test('compressor only accepts affordable whole original units with immutable metadata and input order', async () => {
  const req = compressorRequest();
  for (const input of [ { ...req.input, targetTokens: 0 }, { ...req.input, segments: [] },
    { ...req.input, forceTokens: ['\t '] }, { ...req.input, segments: [{ ...original, text: ' \t' }] },
    { ...req.input, segments: [second, original] }, { ...req.input, segments: [original, original] },
    { ...req.input, textType: 'ocr' } ]) {
    assert.throws(() => validateEngineRequest({ ...req, input }), { code: 'invalid_engine_contract' });
  }
  assert.throws(() => validateEngineRequest({ ...req, assets: [{ access: 'read', path: 'file', ref: 'image' }] }), /schema/);
  for (const result of [[], [second, original], [original, original], [{ ...original, endMs: 900 }],
    [{ ...original, speaker: 'another' }], [{ ...original, text: original.text.slice(0, -1) }],
    [{ id: original.id, ...time, source: original.source, text: original.text }], [{ ...original, id: 'invented' }]]) {
    await assert.rejects(validateEngineResponse(req, compressorResponse(req, result)), { code: 'invalid_engine_contract' });
  }
  await assert.rejects(validateEngineResponse(req, compressorResponse(req), { measure: () => 301 }), /measured delivery budget/);
  await validateEngineResponse(req, compressorResponse(req), { measure: () => 300 });
});

test('legacy four-slot configuration migrates and five-slot ordering, literal endpoints and unique IDs are verified', async () => {
  const packaged = JSON.parse(await readFile(new URL('./engines.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(validateEngineConfiguration(packaged).slots), engineSlots);
  const { compressor, ...four } = packaged.slots;
  const legacy = { version: '1.0', slots: four };
  const hydrated = validateEngineConfiguration(legacy);
  assert.equal(hydrated.version, '1.1');
  assert.deepEqual(hydrated.slots.compressor, builtinEngineConfiguration().slots.compressor);
  assert.equal(Object.hasOwn(legacy.slots, 'compressor'), false);
  for (const chain of [[compressor[2], compressor[0]], [compressor[0], compressor[0], compressor[2]],
    [compressor[2], { ...compressor[2], id: 'other-core' }]]) {
    assert.throws(() => validateEngineConfiguration({ ...packaged, slots: { ...packaged.slots, compressor: chain } }), /priority/);
  }
  for (const url of ['http://2130706433:8788/v1/run', 'http://user@localhost:8788/run', 'http://[::1]:80/',
    'http://localhost:70000/', 'http://localHost:8788/', 'http://localhost:8788/\n', 'https://localhost:8788/']) {
    assert.throws(() => engineLoopbackUrl(url));
  }
  assert.equal(engineLoopbackUrl('http://localhost:8788/v1/run').hostname, '127.0.0.1');
  assert.equal(validateEngineHealth(health('asr'), 'asr').supportsCancel, false);
  assert.throws(() => validateEngineHealth(health('asr', { modelRevision: '  ' }), 'asr'), /blank text/);
});

function managed(id, engine, timeoutMs = 45_000) {
  return { id, engine, manifestId: id, provider: 'managed_venv', timeoutMs };
}

test('explicit compressor matches only the selected tier and falls directly back to built-in', async () => {
  const config = builtinEngineConfiguration();
  const core = config.slots.compressor[0];
  config.slots.compressor = [managed('large', 'llmlingua2-xlm-roberta-large'),
    managed('small', 'llmlingua2-bert-multilingual'), core];
  const attempted = [];
  let working = true;
  const adapter = createEngineAdapter({ getConfiguration: () => config, resolveManaged: provider => provider,
    worker: { health: async provider => { attempted.push(provider.id); return health('compressor', { ready: working }); },
      async run(provider, req, { validate }) {
        const result = compressorResponse(req);
        await validate(req, result);
        return { response: result, assets: new Map() };
      } } });
  const settings = { textCompressorEngine: 'llmlingua2_small' };
  const job = adapter.createJob({ jobId: 'job-1', settings });
  settings.textCompressorEngine = 'llmlingua2_large';
  assert.equal((await job.run(compressorRequest())).providerId, 'small');
  assert.deepEqual(attempted, ['small']);
  working = false;
  const next = createEngineAdapter({ getConfiguration: () => config, resolveManaged: () => undefined,
    worker: { health: () => assert.fail('Uninstalled engines must not be started.') } });
  assert.equal((await next.createJob({ jobId: 'job-1', settings }).run(compressorRequest(),
    { builtin: req => compressorResponse(req, [second]) })).providerId, core.id);
});

test('auto and explicit local prefer a healthy local provider, and OCR 0/0 bypasses all activity', async () => {
  const config = builtinEngineConfiguration();
  const external = { id: 'local', provider: 'external_local', type: 'http', timeoutMs: 5_000,
    url: 'http://localhost:8188/v1/run', healthUrl: 'http://localhost:8188/v1/health' };
  config.slots.ocr.unshift(external, managed('managed-ocr', 'rapidocr-onnxruntime'));
  const attempts = [];
  const adapter = createEngineAdapter({ getConfiguration: () => config, resolveManaged: provider => provider,
    worker: { health: async provider => { attempts.push(provider.id); return health('ocr', { ready: provider.id !== 'local' }); },
      async run(provider, req, { validate }) {
        const result = response(req, { frames: [{ frameId: 'frame', lines: [] }] });
        await validate(req, result);
        return { response: result, assets: new Map() };
      } } });
  const req = request('ocr', { lang: 'auto', frames: [{ frameId: 'frame', imageRef: 'image', ptsMs: 0 }] },
    [{ ref: 'image', path: 'unused', access: 'read' }]);
  const job = settings => adapter.createJob({ jobId: 'job-1', settings });
  assert.equal((await job({ ocrEngine: 'auto', ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 0 }).run(req)).response.status,
    'skipped');
  assert.equal((await job({ ocrEngine: 'off' }).run(req)).response.status, 'skipped');
  assert.deepEqual(attempts, []);
  assert.equal((await job({ ocrEngine: 'external_local' }).run(req)).response.status, 'skipped');
  assert.deepEqual(attempts, ['local']);
  assert.equal((await job({ ocrEngine: 'auto' }).run(req)).providerId, 'managed-ocr');
  assert.deepEqual(attempts, ['local', 'local', 'managed-ocr']);
});

test('compressor leaves share one monotonic deadline with an in-budget built-in fallback', async () => {
  let tick = 0;
  const config = builtinEngineConfiguration();
  config.slots.compressor.unshift(managed('large', 'llmlingua2-xlm-roberta-large'));
  const calls = [];
  const adapter = createEngineAdapter({ getConfiguration: () => config, resolveManaged: provider => provider,
    now: () => tick, wallTime: () => tick + 10_000,
    worker: { async health(provider, { timeoutMs }) { calls.push(timeoutMs); return health('compressor'); },
      async run(provider, req, { timeoutMs, validate }) {
        calls.push(timeoutMs);
        if (req.requestId === 'a') {
          tick += 43_000;
          const result = compressorResponse(req);
          await validate(req, result);
          return { response: result, assets: new Map() };
        }
        tick += timeoutMs;
        throw Object.assign(new Error('late'), { code: 'timeout' });
      } } });
  const job = adapter.createJob({ jobId: 'job-1', settings: { textCompressorEngine: 'llmlingua2_large' }, deadlineMs: 100_000 });
  const builtin = req => { calls.push(req.deadlineMs - (tick + 10_000)); return compressorResponse(req, [second]); };
  const first = { ...compressorRequest('a'), deadlineMs: 100_000 };
  const secondLeaf = { ...compressorRequest('b'), deadlineMs: 100_000, input: {
    textType: 'ocr', targetTokens: 300, segments: [{ id: second.id, startMs: second.startMs, endMs: second.endMs, text: second.text }],
  } };
  assert.equal((await job.run(first, { builtin })).providerId, 'large');
  const fallback = req => { calls.push(req.deadlineMs - (tick + 10_000)); return compressorResponse(req, req.input.segments); };
  assert.equal((await job.run(secondLeaf, { builtin: fallback })).providerId, 'core_compressor');
  assert.deepEqual(calls, [1500, 44_000, 1_000, 1_000]);
  tick = 45_000;
  assert.equal((await job.run(first, { builtin })).response.reason, 'timeout');
});

test('OCR applies separate cold, warm, batch and shared job ceilings', async () => {
  let tick = 0;
  const configuration = builtinEngineConfiguration();
  configuration.slots.ocr.unshift(managed('rapid', 'rapidocr-onnxruntime', 120_000));
  const deadlines = [];
  const adapter = createEngineAdapter({ getConfiguration: () => configuration, resolveManaged: provider => provider,
    now: () => tick, wallTime: () => 10_000 + tick,
    worker: { health: async () => health('ocr'), async run(provider, request, { timeoutMs, validate }) {
      deadlines.push(timeoutMs);
      const reply = response(request, { frames: [{ frameId: 'frame', lines: [] }] });
      await validate(request, reply);
      return { response: reply, assets: new Map() };
    } } });
  const req = { ...request('ocr', { lang: 'auto', frames: [{ frameId: 'frame', imageRef: 'image', ptsMs: 0 }] },
    [{ ref: 'image', path: 'unused', access: 'read' }]), deadlineMs: 1_000_000 };
  const job = adapter.createJob({ jobId: 'job-1' });
  assert.equal((await job.run(req, { ocrProbe: 'warm' })).providerId, 'rapid');
  assert.equal((await job.run({ ...req, requestId: 'cold' }, { ocrProbe: 'cold' })).providerId, 'rapid');
  tick = 30_000;
  assert.equal((await job.run({ ...req, requestId: 'other' })).providerId, 'rapid');
  tick = 119_000;
  assert.equal((await job.run({ ...req, requestId: 'tail' })).providerId, 'rapid');
  tick = 120_000;
  assert.equal((await job.run({ ...req, requestId: 'expired' })).response.reason, 'timeout');
  assert.deepEqual(deadlines, [10_000, 15_000, 30_000, 1_000]);
});

test('replacing an in-flight generation discards its late response and retained assets', async () => {
  const config = builtinEngineConfiguration();
  config.slots.compressor.unshift(managed('large', 'llmlingua2-xlm-roberta-large'));
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const attempts = [];
  let discarded = 0;
  const adapter = createEngineAdapter({ getConfiguration: () => config, resolveManaged: provider => provider,
    worker: { health: async () => health('compressor'), async run(provider, request) {
      attempts.push(request.requestId);
      if (attempts.length === 1) {
        started.resolve();
        await release.promise;
        return { response: compressorResponse(request), discard: async () => { discarded++; } };
      }
      return { response: compressorResponse(request, [second]), assets: new Map() };
    } } });
  const job = adapter.createJob({ jobId: 'job-1', settings: { textCompressorEngine: 'llmlingua2_large' } });
  const stale = job.run(compressorRequest());
  await started.promise;
  const fresh = await job.run(compressorRequest());
  release.resolve();
  assert.equal(fresh.response.output.segments[0].id, second.id);
  assert.equal(fresh.response.requestId, attempts[0]);
  assert.notEqual(attempts[0], attempts[1]);
  assert.equal((await stale).response.status, 'cancelled');
  assert.equal(discarded, 1);
});

test('frame transcript dispatches aligned local PCM through ASR and preserves native fallback', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'asr-engine-job-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const source = { hasAudio: true, path: join(directory, 'source.wav') };
  await writeFile(source.path, pcm(8000));
  let seen, stagedAudio, nativeCount = 0, available = true;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/health') return res.end(JSON.stringify(health('asr')));
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      seen = JSON.parse(Buffer.concat(chunks));
      stagedAudio = await readFile(seen.assets[0].path);
      const ok = response(seen, { lang: 'en', segments: [{ segmentId: 'part-1', confidence: 'very_low',
        startMs: 200, endMs: 760, text: 'Local engine speech.', words: [{ text: 'Local', startMs: 200, endMs: 395 }] }] });
      return res.end(JSON.stringify(available ? ok : { ...ok, requestId: 'another-task' }));
    } catch {
      res.writeHead(500).end();
    }
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://localhost:${server.address().port}/v1`;
  const config = builtinEngineConfiguration();
  config.slots.asr.unshift({ id: 'local-asr', provider: 'external_local', type: 'http', timeoutMs: 5_000,
    url: `${url}/run`, healthUrl: `${url}/health` });
  const adapter = createEngineAdapter({ getConfiguration: () => config });
  const legacy = async () => {
    nativeCount++;
    return { status: 'ok', transcript: { source: 'builtin', language: 'en', segments: [{ start: 0, end: 1, text: 'Fallback' }] } };
  };
  const args = [source, directory, new AbortController().signal, legacy, { adapter, jobId: 'job-1', selection: 'external_local' }];
  const { rawTranscript, fusedTranscript, ...speech } = await readFrameTranscript(...args);
  const segment = { startSeconds: 0.2, endSeconds: 0.76, text: 'Local engine speech.', confidence: 'very_low',
    segmentId: '200-part-1', words: [{ text: 'Local', startMs: 200, endMs: 395 }] };
  assert.deepEqual(speech, { status: 'ready', source: 'local-asr', language: 'en', segments: [{ ...segment, source: 'asr' }] });
  assert.deepEqual(fusedTranscript, speech);
  assert.deepEqual(rawTranscript.segments, [segment]);
  assert.equal(seen.jobId, 'job-1');
  assert.deepEqual(seen.input.range, time);
  assert.equal(stagedAudio.readUInt32LE(24), 16000);
  assert.notEqual(seen.assets[0].path, source.path);
  assert.equal(nativeCount, 0);
  available = false;
  assert.equal((await readFrameTranscript(...args)).source, 'builtin');
  assert.equal(nativeCount, 1);
});
