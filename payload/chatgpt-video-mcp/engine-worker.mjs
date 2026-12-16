import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { engineLoopbackUrl, interpreterCli } from './engine-contract.mjs';
import { cleanEnv, stopEngineProcessTree, windowsEngineSupervisor } from './windows-runtime.mjs';

const windows = process.platform === 'win32';
const maxJsonBytes = 16 * 1024 ** 2;
const maxHealthBytes = 64 * 1024;
const healthConnectMs = 500;
const healthTimeoutMs = 1500;
const cancelTimeoutMs = 500;
const placeholders = /\{(?:input|output|lang)\}/gu;

function workerError(code, message) {
  return Object.assign(new Error(message), { code });
}

function localPath(path, directory, code = 'invalid_request') {
  if (typeof path !== 'string' || !/\S/u.test(path) || /[\x00-\x1f]/u.test(path) ||
      /^[\\/]{2}/u.test(path) || (!directory && !isAbsolute(path)) ||
      (windows && (/^[\\/]/u.test(path) || /^[A-Za-z]:(?![\\/])/u.test(path) ||
        path.replace(/^[A-Za-z]:/u, '').includes(':')))) {
    throw workerError(code, 'Expected a local filesystem path.');
  }
  return resolve(directory ?? '.', path);
}

function inside(directory, path, code = 'invalid_request') {
  const entry = relative(directory, path);
  if (!entry || entry === '..' || entry.startsWith('..' + sep) || isAbsolute(entry)) {
    throw workerError(code, 'Engine asset is outside its private directory.');
  }
  return path;
}

async function lstatIfExists(path) {
  try { return await lstat(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function checkedFile(directory, path, code, { output = false } = {}) {
  try {
    const location = localPath(path, directory, code);
    inside(directory, location, code);
    const outputFile = output ? await lstat(location) : undefined;
    if (outputFile && (!outputFile.isFile() || outputFile.nlink !== 1)) {
      throw workerError(code, 'Engine output must be a regular private file.');
    }
    const actual = inside(directory, localPath(await realpath(location), undefined, code), code);
    if (output ? relative(actual, location) : !(await lstat(actual)).isFile()) {
      throw workerError(code, 'Engine asset must be a regular file.');
    }
    return actual;
  } catch (error) {
    if (error.code === code) throw error;
    throw workerError(code, 'Could not open an engine asset.');
  }
}

function runtimeEndpoints(provider) {
  const run = engineLoopbackUrl(provider.url);
  const health = engineLoopbackUrl(provider.healthUrl);
  if (run.origin !== health.origin) throw workerError('invalid_request', 'Engine health origin must match run.');
  return { run, health };
}

export function validateEngineTransport(provider) {
  if (provider.type === 'http') {
    runtimeEndpoints(provider);
  } else if (provider.type === 'cli') {
    localPath(provider.executable);
    const healthArgs = provider.healthArgs ?? ['--health'];
    if (!Array.isArray(provider.args) || !provider.args.length || !provider.args.every(arg =>
      typeof arg === 'string' && !/[{}\0]/u.test(arg.replace(placeholders, ''))) ||
      !Array.isArray(healthArgs) || !healthArgs.length || !healthArgs.every(arg =>
        typeof arg === 'string' && !/[{}\0]/u.test(arg)) ||
      !['file', 'stdout'].includes(provider.result) || !Array.isArray(provider.successCodes) || !provider.successCodes.length) {
      throw workerError('invalid_request', 'Invalid engine CLI arguments, placeholders or output mode.');
    }
  } else {
    throw workerError('invalid_request', 'Unknown engine transport.');
  }
}

async function withDeadline(signal, timeoutMs, run) {
  const controller = new AbortController();
  const cancelled = workerError('cancelled', 'Engine operation cancelled.');
  const timeout = workerError('timeout', 'Engine operation timed out.');
  const abort = () => controller.abort(cancelled);
  const end = performance.now() + timeoutMs;
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0 ?
    setTimeout(() => controller.abort(timeout), timeoutMs) : undefined;
  if (timeoutMs <= 0) controller.abort(timeout);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const deadline = {
    signal: controller.signal,
    check() {
      if (signal?.aborted) throw cancelled;
      if (performance.now() >= end) controller.abort(timeout);
      controller.signal.throwIfAborted();
    },
  };
  try {
    deadline.check();
    const result = await run(deadline);
    deadline.check();
    return result;
  } catch (error) {
    deadline.check();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function interruptible(operation, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolveValue, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolveValue, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

function parseResponse(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw workerError('invalid_output', 'Engine did not return one UTF-8 JSON document.');
  }
}

async function readResponse(directory, output) {
  const file = await open(await checkedFile(directory, output, 'invalid_output', { output: true }), 'r');
  try {
    const { size } = await file.stat();
    if (size > maxJsonBytes) throw workerError('invalid_output', 'Engine response is too large.');
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw workerError('invalid_output', 'Engine response changed while being read.');
    return parseResponse(buffer.subarray(0, offset));
  } finally {
    await file.close();
  }
}

async function executeCli(provider, args, workspace, deadline, maxBytes, spawnProcess) {
  deadline.check();
  let executable;
  try {
    executable = localPath(await realpath(localPath(provider.executable)));
    if (!(await stat(executable)).isFile()) throw new Error('Not a file');
  } catch {
    throw workerError('engine_unavailable', 'Local engine executable is unavailable.');
  }
  deadline.check();
  const supervisor = windows && spawnProcess === spawn && await windowsEngineSupervisor();
  deadline.check();
  const child = spawnProcess(supervisor || executable, supervisor ? [executable, ...args] : args, {
    shell: false, cwd: workspace, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...cleanEnv(), TEMP: workspace, TMP: workspace, TMPDIR: workspace, PYTHONDONTWRITEBYTECODE: '1' },
  });
  let termination, failure, length = 0;
  const chunks = [];
  const abort = () => {
    termination ??= stopEngineProcessTree(child).finally(() => {
      // The root can exit while another process still holds inherited pipe handles.
      // Close our ends after tree teardown instead of waiting indefinitely for EOF.
      child.stdout.destroy();
      child.stderr.destroy();
    });
  };
  deadline.signal.addEventListener('abort', abort, { once: true });
  if (deadline.signal.aborted) abort();
  try {
    child.stderr.resume();
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > maxBytes) {
        failure = workerError('invalid_output', 'Engine stdout exceeds the JSON response limit.');
        abort();
      } else chunks.push(chunk);
    });
    const code = await new Promise(done => {
      child.once('error', () => { failure = workerError('engine_unavailable', 'Could not start local engine.'); done(null); });
      child.once('close', done);
    });
    await termination;
    deadline.check();
    if (failure) throw failure;
    if (child.signalCode) throw workerError('engine_disconnected', 'The local engine stopped unexpectedly.');
    if (!provider.successCodes.includes(code)) throw workerError('engine_unavailable', 'Engine exited unsuccessfully.');
    return Buffer.concat(chunks, length);
  } finally {
    deadline.signal.removeEventListener('abort', abort);
    if (!termination && child.exitCode === null && child.signalCode === null) abort();
    await termination;
  }
}

function fetchLoopback(url, { signal, data, connectMs, maxBytes = maxJsonBytes, discard = false }) {
  const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
  if (body && body.length > maxJsonBytes) throw workerError('invalid_request', 'Engine request exceeds the JSON limit.');
  return new Promise((resolveValue, reject) => {
    let connection;
    const req = httpRequest({
      hostname: '127.0.0.1', port: url.port || 80, path: url.pathname, agent: false, signal,
      method: body ? 'POST' : 'GET',
      headers: { accept: 'application/json',
        ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) },
    });
    req.on('socket', socket => {
      if (connectMs) connection = setTimeout(() => req.destroy(workerError('timeout', 'Engine connection timed out.')), connectMs);
      socket.once('connect', () => {
        clearTimeout(connection);
        if (socket.remoteAddress !== '127.0.0.1') req.destroy(workerError('invalid_request', 'Engine did not connect to loopback.'));
      });
    });
    req.on('error', error => {
      clearTimeout(connection);
      reject(error.code === 'timeout' || error.code === 'invalid_request' ? error :
        workerError('engine_unavailable', 'Engine HTTP request failed.'));
    });
    req.on('response', incoming => {
      clearTimeout(connection);
      if (incoming.statusCode < 200 || incoming.statusCode >= 300 ||
          ![undefined, 'identity'].includes(incoming.headers['content-encoding'])) {
        incoming.destroy();
        reject(workerError('engine_unavailable', 'Engine HTTP response was not an unencoded success.'));
        return;
      }
      if (discard) {
        incoming.destroy();
        resolveValue(undefined);
        return;
      }
      let length = 0;
      const chunks = [];
      incoming.on('data', chunk => {
        length += chunk.length;
        if (length > maxBytes) {
          reject(workerError('invalid_output', 'Engine HTTP response exceeds the JSON limit.'));
          incoming.destroy();
        } else chunks.push(chunk);
      });
      incoming.on('error', () => reject(workerError('engine_unavailable', 'Engine HTTP response ended unexpectedly.')));
      incoming.on('end', () => {
        try { resolveValue(parseResponse(Buffer.concat(chunks, length))); }
        catch (error) { reject(error); }
      });
    });
    req.end(body);
  });
}

async function workspaceUnder(directory) {
  const location = await realpath(localPath(directory ?? tmpdir()));
  return mkdtemp(join(localPath(location), 'engine-'));
}

async function stageAssets(request, directory, workspace, deadline) {
  if (!Array.isArray(request.assets)) throw workerError('invalid_request', 'Invalid engine request assets.');
  const assets = new Map();
  if (!request.assets.length) return assets;
  if (!directory) throw workerError('invalid_request', 'Engine assets require a job directory.');
  const root = localPath(await realpath(localPath(directory)));
  for (const [index, asset] of request.assets.entries()) {
    deadline.check();
    if (!asset || typeof asset.ref !== 'string' || assets.has(asset.ref) || !['read', 'write'].includes(asset.access)) {
      throw workerError('invalid_request', 'Invalid engine asset reference.');
    }
    const extension = typeof asset.path === 'string' ? extname(asset.path) : '';
    const target = join(workspace, (asset.access === 'read' ? 'input-' : 'output-') + index +
      (/^\.[A-Z0-9]{1,10}$/iu.test(extension) ? extension : '.bin'));
    if (asset.access === 'read') {
      const input = await checkedFile(root, asset.path, 'invalid_request');
      await copyFile(input, target, constants.COPYFILE_EXCL);
    } else {
      const declared = inside(root, localPath(asset.path, root));
      const parent = localPath(await realpath(dirname(declared)));
      if (relative(root, parent)) inside(root, parent);
      const existing = await lstatIfExists(declared);
      if (existing) await checkedFile(root, declared, 'invalid_request', { output: true });
    }
    assets.set(asset.ref, { ref: asset.ref, path: target, access: asset.access });
  }
  return assets;
}

function cleanup(workspace, retry = 0) {
  return rm(workspace, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }).catch(() => {
    // A disconnected HTTP provider can temporarily retain Windows file handles.
    if (retry < 6) setTimeout(() => { void cleanup(workspace, retry + 1); }, 30_000).unref();
  });
}

export function createEngineWorker({ spawnProcess = spawn } = {}) {
  return {
    async health(provider, { signal, timeoutMs = healthTimeoutMs, directory } = {}) {
      validateEngineTransport(provider);
      return withDeadline(signal, Math.min(healthTimeoutMs, provider.timeoutMs ?? Infinity, timeoutMs), async deadline => {
        if (provider.type === 'http') return fetchLoopback(runtimeEndpoints(provider).health, {
          signal: deadline.signal, connectMs: healthConnectMs, maxBytes: maxHealthBytes,
        });
        if (!provider.healthArgs && interpreterCli(provider.executable)) {
          throw workerError('invalid_request', 'Interpreter-based engines require script-specific healthArgs.');
        }
        const workspace = await workspaceUnder(directory);
        try {
          return parseResponse(await executeCli(provider, provider.healthArgs ?? ['--health'], workspace, deadline, maxHealthBytes, spawnProcess));
        } finally {
          await cleanup(workspace);
        }
      });
    },
    async run(provider, request, { directory, signal, timeoutMs, health, validate } = {}) {
      validateEngineTransport(provider);
      let workspace, retained = false, runUrl;
      try {
        const completed = await withDeadline(signal, Math.min(timeoutMs ?? Infinity, provider.timeoutMs ?? Infinity), async deadline => {
          workspace = await workspaceUnder(directory);
          const assets = await stageAssets(request, directory, workspace, deadline);
          const staged = { ...request, assets: [...assets.values()] };
          deadline.check();
          let response;
          if (provider.type === 'http') {
            runUrl = runtimeEndpoints(provider).run;
            response = await fetchLoopback(runUrl, { signal: deadline.signal, data: staged });
          } else {
            const input = join(workspace, 'request.json');
            const output = join(workspace, 'response.json');
            const payload = JSON.stringify(staged);
            if (Buffer.byteLength(payload) > maxJsonBytes) throw workerError('invalid_request', 'Engine request exceeds the JSON limit.');
            await writeFile(input, payload, { encoding: 'utf8', flag: 'wx' });
            const replacements = { '{input}': input, '{output}': output, '{lang}': request.input?.lang?.trim() || 'und' };
            const bytes = await executeCli(provider, provider.args.map(arg =>
              arg.replace(placeholders, name => replacements[name])), workspace, deadline, maxJsonBytes, spawnProcess);
            if (provider.result === 'file') {
              if (bytes.toString('utf8').trim()) parseResponse(bytes);
              response = await readResponse(workspace, output);
            } else response = parseResponse(bytes);
          }
          deadline.check();
          const paths = new Map(assets);
          const outputs = new Map();
          for (const [ref, asset] of assets) {
            if (asset.access === 'read') continue;
            if (response?.status !== 'ok' || !await lstatIfExists(asset.path)) {
              paths.delete(ref);
              continue;
            }
            const entry = { ...asset, path: await checkedFile(workspace, asset.path, 'invalid_output', { output: true }) };
            paths.set(ref, entry);
            outputs.set(ref, entry);
          }
          if (validate) await interruptible(() => validate(staged, response, { assets: paths }), deadline.signal);
          else if (outputs.size) throw workerError('invalid_output', 'Engine files require host validation.');
          deadline.check();
          return { response, assets: outputs };
        });
        if (!completed.assets.size) { await cleanup(workspace); workspace = undefined; }
        if (signal?.aborted) throw workerError('cancelled', 'Engine operation cancelled.');
        retained = completed.assets.size > 0;
        if (!retained) return completed;
        let discarded;
        return { ...completed, discard: () => discarded ??= cleanup(workspace) };
      } catch (error) {
        if ((signal?.aborted || error?.code === 'timeout') && runUrl && health?.supportsCancel === true) {
          void fetchLoopback(new URL('/v1/cancel', runUrl), {
            signal: AbortSignal.timeout(cancelTimeoutMs), connectMs: healthConnectMs,
            data: { jobId: request.jobId, requestId: request.requestId }, discard: true,
          }).catch(() => {});
        }
        if (signal?.aborted) throw workerError('cancelled', 'Engine operation cancelled.');
        throw error;
      } finally {
        if (workspace && !retained) await cleanup(workspace);
      }
    },
  };
}
