import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createEngineWorker } from './engine-worker.mjs';
import { builtinEngineConfiguration, validateEngineConfiguration } from './engine-contract.mjs';

const worker = createEngineWorker();
const job = { jobId: 'worker-job', requestId: 'one', input: {}, assets: [] };
const fixtureSource = [
  "import { spawn } from 'node:child_process';",
  "import { readFileSync, writeFileSync } from 'node:fs';",
  "const [mode, input, output, language] = process.argv.slice(2);",
  "if (mode === '--health') { process.stdout.write(JSON.stringify({ health: mode })); }",
  "else if (mode === 'stderr') {",
  "  process.stderr.write('logs go here');",
  "  const request = JSON.parse(readFileSync(input, 'utf8'));",
  "  process.stdout.write(JSON.stringify({ language, request }));",
  "  process.exitCode = 7;",
  "}",
  "else if (mode === 'multi') process.stdout.write('{}\\n{}');",
  "else if (mode === 'invalid-utf8') process.stdout.write(Buffer.from([34, 0xff, 34]));",
  "else if (mode === 'file') {",
  "  const request = JSON.parse(readFileSync(input, 'utf8'));",
  "  const [read, write] = request.assets;",
  "  const content = readFileSync(read.path, 'utf8');",
  "  writeFileSync(read.path, 'staged only');",
  "  writeFileSync(write.path, content);",
  "  writeFileSync(output, JSON.stringify({ status: 'ok', content }));",
  "}",
  "else if (mode === 'tree') {",
  "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], { stdio: 'ignore', windowsHide: true });",
  "  writeFileSync(input, String(child.pid));",
  "  setInterval(() => {}, 10_000);",
  "}",
].join('\n');

async function workspace(t) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'video-engine-worker-test-'));
  t.after(async () => {
    const actual = await realpath(directory);
    assert.equal(dirname(actual), parent);
    assert.match(basename(actual), /^video-engine-worker-test-[A-Za-z\d]{6}$/u);
    await rm(actual, { recursive: true, force: true, maxRetries: 4 });
  });
  return directory;
}

async function executableFixture(directory) {
  const script = join(directory, 'fixture with spaces.mjs');
  await writeFile(script, fixtureSource);
  return {
    id: 'test-cli', provider: 'external_local', type: 'cli', executable: process.execPath,
    healthArgs: [script, '--health'], timeoutMs: 5000, result: 'stdout', successCodes: [0],
    args: [script, 'stderr', '{input}', '{output}', '{lang}'],
  };
}

function options(directory, more) {
  return { directory, timeoutMs: 4500, ...more };
}

test('CLI health invokes its script and run substitutes exactly one argv value', async t => {
  const directory = await workspace(t);
  const provider = await executableFixture(directory);
  assert.deepEqual(await worker.health(provider, options(directory)), { health: '--health' });
  await assert.rejects(worker.health({ ...provider, healthArgs: undefined }, options(directory)), { code: 'invalid_request' });
  const request = { ...job, input: { lang: 'text with spaces & | ;' } };
  const result = await worker.run({ ...provider, successCodes: [7] }, request, options(directory, {
    validate(staged, response, context) {
      assert.deepEqual(staged, request);
      assert.deepEqual(response.request, request);
      assert.equal(response.language, request.input.lang);
      assert.deepEqual([...context.assets], []);
    },
  }));
  assert.equal(result.response.language, request.input.lang);
  assert.deepEqual(await readdir(directory), ['fixture with spaces.mjs']);
});

test('CLI rejects unknown argv placeholders, invalid UTF-8, multiple documents and unexpected exit codes', async t => {
  const directory = await workspace(t);
  const provider = await executableFixture(directory);
  await assert.rejects(worker.run({ ...provider, args: ['{file}'] }, job, options(directory)), { code: 'invalid_request' });
  await assert.rejects(worker.run(provider, job, options(directory)), { code: 'engine_unavailable' });
  for (const mode of ['multi', 'invalid-utf8']) {
    const command = { ...provider, args: [provider.args[0], mode] };
    await assert.rejects(worker.run(command, job, options(directory)), { code: 'invalid_output' });
  }
  assert.deepEqual(await readdir(directory), ['fixture with spaces.mjs']);
});

test('CLI file mode accepts whitespace on stdout alongside a response file', async t => {
  const directory = await workspace(t);
  const cli = await executableFixture(directory);
  const provider = { ...cli, result: 'file', args: ['{output}'] };
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough() });
  let complete;
  const withFixture = createEngineWorker({
    spawnProcess(_executable, [output]) {
      complete = writeFile(output, '{}').finally(() => {
        stdout.write('\r\n \t');
        child.emit('close', 0);
      });
      return child;
    },
  });
  const result = await withFixture.run(provider, job, options(directory));
  await complete;
  assert.deepEqual(result.response, {});
  assert.deepEqual(await readdir(directory), ['fixture with spaces.mjs']);
});

test('engine config validates Windows interpreter health args and the TCP port range', async t => {
  const directory = await workspace(t);
  const cli = await executableFixture(directory);
  const config = builtinEngineConfiguration();
  config.slots.asr.unshift({ ...cli, executable: 'C:\\Program Files\\Python\\python.exe' });
  assert.doesNotThrow(() => validateEngineConfiguration(config));
  delete config.slots.asr[0].healthArgs;
  assert.throws(() => validateEngineConfiguration(config), { code: 'invalid_engine_contract' });
  config.slots.asr[0] = { id: 'test-http', provider: 'external_local', type: 'http', timeoutMs: 5000,
    url: 'http://localhost:65536/v1/run', healthUrl: 'http://localhost:65536/v1/health' };
  assert.throws(() => validateEngineConfiguration(config), { code: 'invalid_engine_contract' });
  config.slots.asr[0].url = 'http://localhost:65535/v1/run';
  config.slots.asr[0].healthUrl = 'http://127.0.0.1:65535/v1/health';
  assert.doesNotThrow(() => validateEngineConfiguration(config));
});

test('CLI file mode stages copies and keeps only an accepted attempt reachable', async t => {
  const directory = await workspace(t);
  const original = join(directory, 'input.wav');
  const requestedOutput = join(directory, 'out.wav');
  await writeFile(original, 'source file');
  const cli = await executableFixture(directory);
  const provider = { ...cli, result: 'file', args: [cli.args[0], 'file', '{input}', '{output}'] };
  const request = {
    ...job, assets: [{ ref: 'input', path: original, access: 'read' }, { ref: 'output', path: requestedOutput, access: 'write' }],
  };
  const checked = await worker.run(provider, request, options(directory, {
    async validate(staged, response, { assets }) {
      assert.equal(response.content, 'source file');
      assert.notEqual(staged.assets[0].path, original);
      assert.notEqual(staged.assets[1].path, requestedOutput);
      assert.equal(await readFile(assets.get('output').path, 'utf8'), 'source file');
    },
  }));
  const committed = checked.assets.get('output');
  assert.equal(await readFile(committed.path, 'utf8'), 'source file');
  assert.equal(await readFile(original, 'utf8'), 'source file');
  await assert.rejects(readFile(requestedOutput), { code: 'ENOENT' });
  await assert.rejects(worker.run(provider, request, options(directory, {
    validate() { throw new Error('validator rejected result'); },
  })), /validator rejected result/u);
  await assert.rejects(worker.run(provider, request, options(directory)), { code: 'invalid_output' });
  assert.equal((await readdir(directory)).filter(name => name.startsWith('engine-')).length, 1);
  await Promise.all([checked.discard(), checked.discard()]);
  await assert.rejects(readFile(committed.path), { code: 'ENOENT' });
  assert.equal((await readdir(directory)).filter(name => name.startsWith('engine-')).length, 0);
});

test('read and output declarations cannot follow a junction or UNC path outside the job', async t => {
  const directory = await workspace(t);
  const privateJob = join(directory, 'job');
  const outside = join(directory, 'outside');
  await mkdir(privateJob);
  await mkdir(outside);
  await writeFile(join(outside, 'fixture.wav'), 'outside file');
  await symlink(outside, join(privateJob, 'escape'), 'junction');
  const provider = await executableFixture(directory);
  const alternatives = [
    { path: join(privateJob, 'escape', 'fixture.wav'), access: 'read' },
    { path: join(privateJob, 'escape', 'new.wav'), access: 'write' },
    { path: '\\\\invalid.invalid\\share\\out.wav', access: 'read' },
  ];
  for (const asset of alternatives) {
    await assert.rejects(worker.run(provider, { ...job, assets: [{ ref: 'bad', ...asset }] }, options(privateJob)), {
      code: 'invalid_request',
    });
  }
  assert.deepEqual(await readdir(privateJob), ['escape']);
  assert.deepEqual(await readdir(outside), ['fixture.wav']);
});

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(done => server.close(done));
  });
  const port = server.address().port;
  return {
    id: 'test-http', provider: 'external_local', type: 'http', timeoutMs: 5000,
    url: 'http://localhost:' + port + '/v1/run', healthUrl: 'http://127.0.0.1:' + port + '/v1/health',
  };
}

test('HTTP refuses redirects and non-loopback endpoints without following Location', async t => {
  const directory = await workspace(t);
  const hits = [];
  const provider = await loopback(t, (req, res) => {
    hits.push(req.url);
    res.writeHead(307, { Location: '/redirected' }).end();
  });
  await assert.rejects(worker.health(provider, options(directory)), { code: 'engine_unavailable' });
  await assert.rejects(worker.run(provider, job, options(directory)), { code: 'engine_unavailable' });
  for (const url of ['http://example.test:88/x', 'http://2130706433:88/x',
    'http://login@127.0.0.1:88/x', 'https://127.0.0.1:88/x']) {
    await assert.rejects(worker.run({ ...provider, url }, job, options(directory)));
  }
  assert.deepEqual(hits, ['/v1/health', '/v1/run']);
});

test('HTTP cancellation is opt-in, sends same-origin job identity and discards every late response', async t => {
  const directory = await workspace(t);
  const events = new EventEmitter();
  const hits = [];
  let supported;
  const provider = await loopback(t, async (req, res) => {
    if (req.url === '/v1/health') {
      res.end(JSON.stringify({ supportsCancel: supported }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/v1/cancel') {
      hits.push(payload);
      events.emit('cancel');
      res.writeHead(204).end();
      return;
    }
    if (payload.requestId === 'next') {
      res.end(JSON.stringify(payload));
      return;
    }
    events.emit('run', res);
  });
  let validated = 0;
  for (const supportsCancel of [undefined, false, true]) {
    supported = supportsCancel;
    const health = await worker.health(provider, options(directory));
    const controller = new AbortController();
    const running = once(events, 'run');
    const cancellation = supportsCancel ? once(events, 'cancel', { signal: AbortSignal.timeout(2000) }) : undefined;
    const call = worker.run(provider, job, options(directory, { signal: controller.signal, health,
      validate() { validated += 1; } }));
    const [delayed] = await running;
    controller.abort();
    await assert.rejects(call, { code: 'cancelled' });
    await cancellation;
    delayed.end(JSON.stringify({ status: 'ok', shouldNotEscape: true }));
    const next = await worker.run(provider, { ...job, requestId: 'next' }, options(directory));
    assert.equal(next.response.requestId, 'next');
    assert.deepEqual(await readdir(directory), []);
  }
  assert.equal(validated, 0);
  assert.deepEqual(hits, [{ jobId: 'worker-job', requestId: 'one' }]);
});

test('host timeout aborts validation and an explicit cancellation takes priority', async t => {
  const directory = await workspace(t);
  const provider = await loopback(t, (_req, res) => res.end('{}'));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(worker.run(provider, job, options(directory, {
    signal: controller.signal, timeoutMs: 0,
  })), { code: 'cancelled' });
  await assert.rejects(worker.run(provider, job, options(directory, {
    timeoutMs: 150, validate() { return new Promise(() => {}); },
  })), { code: 'timeout' });
  assert.deepEqual(await readdir(directory), []);
});

test('HTTP timeout requests provider cancellation only when the provider advertises it', async t => {
  const directory = await workspace(t);
  const cancellation = new EventEmitter();
  const hits = [];
  const provider = await loopback(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/v1/cancel') {
      hits.push(JSON.parse(Buffer.concat(chunks)));
      cancellation.emit('received');
      res.writeHead(204).end();
    }
  });
  const timedOut = (requestId, supportsCancel) => assert.rejects(worker.run(provider, { ...job, requestId },
    options(directory, { timeoutMs: 150, health: { supportsCancel } })), { code: 'timeout' });
  await timedOut('unsupported', false);
  const received = once(cancellation, 'received', { signal: AbortSignal.timeout(2000) });
  await timedOut('supported', true);
  await received;
  assert.deepEqual(hits, [{ jobId: job.jobId, requestId: 'supported' }]);
});

test('cancelling a CLI worker closes the process tree before cleaning its workspace', async t => {
  const directory = await workspace(t);
  const cli = await executableFixture(directory);
  const marker = join(directory, 'child-pid.txt');
  const controller = new AbortController();
  const provider = { ...cli, timeoutMs: 12_000, args: [cli.args[0], 'tree', marker] };
  const call = worker.run(provider, job, options(directory, { signal: controller.signal, timeoutMs: 9000 }));
  const outcome = assert.rejects(call, { code: 'cancelled' });
  let pid;
  try {
    for (let i = 0; i < 60 && !pid; ++i) {
      pid = Number(await readFile(marker, 'utf8').catch(() => ''));
      if (!pid) await sleep(50);
    }
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    process.kill(pid, 0);
  } finally {
    controller.abort();
    await outcome;
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual((await readdir(directory)).sort(), ['child-pid.txt', 'fixture with spaces.mjs']);
});

test('CLI cancellation does not wait for EOF after its root exits', async t => {
  const directory = await workspace(t);
  const provider = await executableFixture(directory);
  const started = Promise.withResolvers();
  const child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough() });
  // The launcher has exited, but close depends on inherited pipe handles held by a descendant.
  Promise.all([once(child.stdout, 'close'), once(child.stderr, 'close')]).then(() => child.emit('close', 0));
  const mocked = createEngineWorker({ spawnProcess() { started.resolve(); return child; } });
  const signal = new AbortController();
  const outcome = assert.rejects(mocked.run(provider, job, options(directory, { signal: signal.signal })), { code: 'cancelled' });
  await started.promise;
  assert.equal(child.stdout.destroyed, false);
  signal.abort();
  await outcome;
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.deepEqual(await readdir(directory), ['fixture with spaces.mjs']);
});
