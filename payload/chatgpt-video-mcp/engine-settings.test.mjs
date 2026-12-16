import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createLocalEngineAdapter } from './engine-adapter.mjs';
import { builtinEngineConfiguration } from './engine-contract.mjs';
import { createEngineSettings } from './engine-settings.mjs';
import { createFrameBudgetStore } from './video-frame-budget.mjs';

test('engine settings validate imports, persist priority and selections, and remove only the provider record', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'engine-settings-'));
  const file = join(directory, 'engines.json');
  const budgetFile = join(directory, 'budget.json');
  const launcherFile = join(directory, 'launcher.json');
  const manifest = join(directory, 'manifest.json');
  const project = join(directory, 'MyPaddleOCR');
  const bridge = join(project, 'src', 'cli', 'ocr-bridge.mjs');
  const initialSettings = {
    VIDEO_ANALYSIS_ENGINES_FILE: file,
    VIDEO_ANALYSIS_ENGINE_MANIFEST: manifest,
    VIDEO_ANALYSIS_ASR_ENGINE: undefined,
  };
  for (const [key, value] of Object.entries(initialSettings)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));

  const fixtureEntries = [
    [join(project, 'adapter.mjs'), 'wrong slot'],
    [join(project, '.git', 'adapter.mjs'), 'must skip'],
    [join(project, 'node_modules', 'engine.mjs'), 'must skip'],
    [join(project, 'src', 'cli', 'extra', 'adapter.mjs'), 'must skip'],
    [bridge, 'valid slot'],
  ];
  for (const [path, value] of fixtureEntries) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  }

  const rapid = { id: 'rapid', provider: 'managed_venv', engine: 'rapidocr-onnxruntime', manifestId: 'rapid_fixture',
    timeoutMs: 30_000 };
  const external = { id: 'unready', provider: 'external_local', type: 'http', url: 'http://127.0.0.1:8188/v1/run',
    healthUrl: 'http://127.0.0.1:8188/v1/health', timeoutMs: 30_000 };
  const config = builtinEngineConfiguration();
  config.slots.ocr.unshift(external, rapid);
  const savedLauncher = { asrEngine: 'builtin', asrPythonPath: 'python', ffmpegThreads: 0 };
  const snapshot = async path => JSON.parse(await readFile(path, 'utf8'));
  await Promise.all([
    writeFile(file, JSON.stringify(config)),
    writeFile(launcherFile, JSON.stringify(savedLauncher)),
    writeFile(manifest, JSON.stringify({ engines: { ocr: { engine: rapid.engine, status: 'passed', manifestId: rapid.manifestId,
      python: process.execPath, models: ['det', 'cls', 'rec'].map(role => ({ role, path: bridge, sha256: '1'.repeat(64) })) } } })),
  ]);

  const attempted = [];
  const worker = {
    async health(provider) {
      const [script] = provider.healthArgs ?? [];
      if (script?.startsWith(project)) attempted.push(script);
      assert.ok(provider.type === 'http' || provider.healthArgs.at(-1) === '--health');
      return { kind: 'health', version: '1.1', slots: [script === fixtureEntries[0][0] ? 'asr' : 'ocr'],
        ready: provider.id !== external.id, modelId: 'fixture', modelRevision: '1' };
    },
    async run(provider, request) {
      const { slot, jobId, requestId } = request;
      return { response: { kind: 'response', version: '1.1', slot, jobId, requestId, status: 'ok',
        output: { frames: [{ frameId: 'frame', lines: [] }] } }, assets: new Map() };
    },
  };
  const settings = createEngineSettings({ budgetFile, launcherFile, worker, launcherPatch(path, patch) {
    assert.equal(path, launcherFile);
    if (patch.ffmpegThreads < 0) throw new Error('threads outside the allowed range');
    return { ...savedLauncher, ...patch };
  } });
  const request = (action, fields = {}) => settings.handle({ action: 'engines.' + action, ...fields });
  const ocr = { slot: 'ocr' };
  const list = await request('list');
  assert.equal(list.slots.ocr.autoName, 'RapidOCR');
  assert.equal(list.slots.asr.mode, 'builtin');
  assert.equal(list.slots.asr.autoName, '插件内置算法');
  assert.deepEqual(list.slots.ocr.rows.map(({ id, name, type, ready }) => [id, name, type, ready]),
    [['unready', 'unready', 'external_local', false], ['rapid', 'RapidOCR', 'managed_venv', true]]);

  const bad = join(directory, 'invalid');
  await mkdir(bad);
  await writeFile(join(bad, 'README.txt'), 'no engine');
  await assert.rejects(request('scan', { ...ocr, directory: bad }), { code: 'engine_unready' });
  const first = await request('scan', { ...ocr, directory: project });
  assert.deepEqual(attempted, [fixtureEntries[0][0], bridge]);
  assert.equal(first.name, basename(project));
  await assert.rejects(request('import', { ...ocr, token: 'incorrect' }), { code: 'engine_stale' });
  await request('import', { ...ocr, token: first.token, name: ' Sample / OCR . ' });
  const second = await request('scan', { ...ocr, directory: project });
  const imported = await request('import', { ...ocr, token: second.token, name: 'sample / ocr' });
  assert.deepEqual(imported.slots.ocr.rows.slice(-2).map(({ name }) => name), ['Sample _ OCR', 'sample _ ocr_1']);
  assert.deepEqual((await snapshot(file)).slots.ocr.at(-1), config.slots.ocr.at(-1));

  const budget = createFrameBudgetStore(budgetFile);
  const adapter = createLocalEngineAdapter({ worker });
  const job = () => adapter.createJob({ jobId: 'job', settings: budget.get() });
  const run = instance => instance.run({ kind: 'request', version: '1.1', slot: 'ocr', clock: 'media_ms', jobId: 'job',
    requestId: 'request', durationMs: 1000, deadlineMs: Date.now() + 5000,
    assets: [{ ref: 'image', path: bridge, access: 'read' }],
    input: { frames: [{ frameId: 'frame', imageRef: 'image', ptsMs: 0 }], lang: 'auto' } });
  const existing = job();
  assert.equal((await run(existing)).providerId, rapid.id);
  await rm(manifest);
  assert.equal((await request('list')).slots.ocr.rows.find(({ id }) => id === rapid.id).ready, false);
  await writeFile(manifest, JSON.stringify({ engines: { ocr: { ...rapid, status: 'passed', python: process.execPath,
    models: ['det', 'cls', 'rec'].map(role => ({ role, path: bridge, sha256: '1'.repeat(64) })) } } }));
  const ids = [second.token, 'rapid', first.token, 'unready'];
  await assert.rejects(request('order', { ...ocr, ids: [second.token, second.token] }), { code: 'engine_stale' });
  const ordered = await request('order', { ...ocr, ids });
  assert.equal(ordered.slots.ocr.autoName, 'sample _ ocr_1');
  assert.deepEqual((await snapshot(file)).slots.ocr.map(({ id }) => id), [...ids, 'core_ocr']);
  assert.equal((await run(job())).providerId, second.token);
  assert.equal((await run(existing)).providerId, rapid.id);

  const selections = { asr: 'auto', ocr: first.token, diarization: 'off', audio_separation: 'off', compressor: 'auto' };
  const beforeFailedSave = await readFile(file, 'utf8');
  await assert.rejects(request('save', { selections, patch: { ffmpegThreads: -1 } }), /outside/);
  assert.equal(await readFile(file, 'utf8'), beforeFailedSave);
  assert.deepEqual(await snapshot(launcherFile), savedLauncher);
  assert.equal(budget.get().ocrEngine, 'auto');
  await request('save', { selections, patch: { ffmpegThreads: 8 } });
  assert.equal((await snapshot(launcherFile)).ffmpegThreads, 8);
  assert.equal(budget.get().asrEngine, 'auto');
  assert.equal(budget.get().ocrEngine, 'external_local');
  assert.equal(budget.get().diarizationEngine, 'off');
  assert.equal(budget.get().audioSeparationEngine, 'off');
  assert.equal(budget.get().textCompressorEngine, 'auto');
  assert.equal((await snapshot(file)).pins.ocr, first.token);
  assert.equal((await run(job())).providerId, first.token);
  await assert.rejects(request('remove', { ...ocr, id: rapid.id }), { code: 'engine_protected' });
  const removed = await request('remove', { ...ocr, id: first.token });
  assert.equal(removed.slots.ocr.mode, 'auto');
  assert.equal((await snapshot(file)).pins.ocr, undefined);
  assert.equal((await snapshot(file)).labels[first.token], undefined);
  assert.equal((await run(job())).providerId, second.token);
  for (const [path, content] of fixtureEntries) assert.equal(await readFile(path, 'utf8'), content);

  const unicode = '屏'.repeat(89) + '🎬';
  const named = await request('scan', { ...ocr, directory: project });
  const withUnicode = await request('import', { ...ocr, token: named.token, name: unicode + '尾' });
  assert.equal(withUnicode.slots.ocr.rows.find(row => row.id === named.token).name, unicode);
  assert.equal((await snapshot(file)).labels[named.token], unicode);
  const bracePath = join(directory, 'Project{1}');
  await mkdir(bracePath);
  await writeFile(join(bracePath, 'adapter.mjs'), 'not launched');
  await assert.rejects(request('scan', { ...ocr, directory: bracePath }), { code: 'engine_invalid' });
  for (let count = (await snapshot(file)).slots.ocr.length; count < 16; count++) {
    const scanned = await request('scan', { ...ocr, directory: project });
    await request('import', { ...ocr, token: scanned.token, name: 'Sample' });
  }
  await assert.rejects(request('scan', { ...ocr, directory: project }), { code: 'engine_invalid' });
  assert.equal((await snapshot(file)).slots.ocr.length, 16);
});
