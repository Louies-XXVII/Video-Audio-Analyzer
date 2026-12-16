import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const retryLimitMs = 1_350;
const staleLockMs = 1_000;
const orphanedLocalLockMs = 5 * 60_000;
const ownerMarker = /^(\d+)-(\d+)-[a-f\d-]{36}$/;
const activeLocks = new Map();
const abandonedLocks = new Map();
const retryCell = new Int32Array(new SharedArrayBuffer(4));
const retryable = new Set(['EBUSY', 'EPERM', ...(process.platform === 'win32' ? ['EACCES'] : [])]);
const contention = new Set(['EEXIST', 'ENOTEMPTY', ...retryable]);

export function isFileBusy(error) {
  return retryable.has(error?.code);
}

function retryDelay(deadline, attempt) {
  return Math.min(deadline - performance.now(), 15 * 2 ** Math.min(attempt, 3));
}

function retryDeadline() {
  return performance.now() + retryLimitMs;
}

function* retryBusy(action, deadline = retryDeadline()) {
  for (let attempt = 0;; attempt++) {
    try { return action(); }
    catch (error) {
      const delay = retryDelay(deadline, attempt);
      if (!isFileBusy(error) || delay <= 0) throw error;
      yield delay;
    }
  }
}

export async function replaceFileWithRetry(temporary, file) {
  const deadline = performance.now() + retryLimitMs;
  for (let attempt = 0;; attempt++) {
    try { return await rename(temporary, file); }
    catch (error) {
      const delay = retryDelay(deadline, attempt);
      if (!isFileBusy(error) || delay <= 0) throw error;
      await wait(delay);
    }
  }
}

function processExited(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

function release(directory, markers) {
  for (const marker of markers) {
    try { unlinkSync(join(directory, marker)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  try { rmdirSync(directory); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
  }
}

function clearNonDirectoryLock(lock) {
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (!info || info.isDirectory()) return;
  if (!info.isFile() || !(info.mode & 0o200)) {
    throw Object.assign(new Error('An unexpected or read-only .lock file is blocking the settings file.'), {
      code: 'settings_lock_conflict',
    });
  }
  unlinkSync(lock);
}

function reclaimExpiredLock(lock, key) {
  const now = Date.now();
  const entries = readdirSync(lock, { withFileTypes: true });
  const stale = entries.every(entry => {
    const identity = entry.isFile() && ownerMarker.exec(entry.name);
    if (!identity || activeLocks.get(key) === entry.name) return false;
    if (abandonedLocks.get(key) === entry.name) return true;
    const age = now - Number(identity[2]);
    const pid = Number(identity[1]);
    // Our in-process registry can clear its own orphans. Other live processes
    // may still be using their lock, regardless of its timestamp.
    return age >= staleLockMs && (processExited(pid) || (pid === process.pid && age >= orphanedLocalLockMs));
  });
  if (stale) {
    // An empty lock may be left after a crash. The final rmdir refuses to
    // remove a newly published lock carrying a different owner marker.
    release(lock, entries.map(entry => entry.name));
    abandonedLocks.delete(key);
  }
}

function fileBusy() {
  return Object.assign(new Error('The settings file is busy.'), { code: 'EBUSY' });
}

function* acquireLock(staging, lock, key, marker, asynchronous) {
  const deadline = retryDeadline();
  for (let attempt = 0;; attempt++) {
    try {
      clearNonDirectoryLock(lock);
      renameSync(staging, lock);
      activeLocks.set(key, marker);
      abandonedLocks.delete(key);
      return;
    } catch (error) {
      if (!contention.has(error.code) && error.code !== 'ENOENT') throw error;
      // A synchronous caller cannot wait for an async owner in this process
      // because that owner needs the event loop in order to release the lock.
      if (!asynchronous && activeLocks.has(key)) throw fileBusy();
      try { reclaimExpiredLock(lock, key); }
      catch (failure) {
        if (failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR' && !isFileBusy(failure)) throw failure;
      }
      const delay = retryDelay(deadline, attempt);
      if (delay <= 0) throw fileBusy();
      yield delay;
    }
  }
}

function* withFileLock(file, operation, asynchronous) {
  const lock = file + '.lock';
  const key = process.platform === 'win32' ? resolve(lock).toLowerCase() : resolve(lock);
  const preparationDeadline = retryDeadline();
  yield* retryBusy(() => mkdirSync(dirname(file), { recursive: true, mode: 0o700 }), preparationDeadline);
  const staging = yield* retryBusy(() => mkdtempSync(file + '.lock-'), preparationDeadline);
  // Publish the complete owner identity atomically; no live lock is ever empty.
  const marker = process.pid + '-' + Date.now() + '-' + randomUUID();
  let acquired = false;
  try {
    yield* retryBusy(() => writeFileSync(join(staging, marker), '', { flag: 'wx', mode: 0o600 }), preparationDeadline);
    yield* acquireLock(staging, lock, key, marker, asynchronous);
    acquired = true;
    return yield* operation();
  } finally {
    try { yield* retryBusy(() => release(acquired ? lock : staging, [marker])); }
    catch { if (acquired) abandonedLocks.set(key, marker); }
    finally { if (acquired) activeLocks.delete(key); }
  }
}

function* updateTransaction(file, compute, { space = 2 } = {}, asynchronous) {
  return yield* withFileLock(file, function* () {
    const value = yield* retryBusy(compute);
    yield* atomicWrite(file, JSON.stringify(value, null, space) + '\n');
    return value;
  }, asynchronous);
}

function* atomicWrite(file, data) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 });
    yield* retryBusy(() => renameSync(temporary, file));
  } finally { try { unlinkSync(temporary); } catch {} }
}

// Acquire the ordinary per-file locks in a stable order, so concurrent single-file
// saves participate as well. Validate the complete edit before publishing its first file.
export async function updateJsonFilesAsync(files, compute) {
  const ordered = [...new Set(files)].sort();
  function* locked(index) {
    if (index < ordered.length) return yield* withFileLock(ordered[index], () => locked(index + 1), true);
    const values = compute();
    const backups = new Map();
    try {
      for (const [file, value] of values) {
        let old;
        try { old = readFileSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        yield* atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
        backups.set(file, old);
      }
    } catch (error) {
      for (const [file, old] of [...backups].reverse()) {
        if (old) yield* atomicWrite(file, old);
        else yield* retryBusy(() => unlinkSync(file));
      }
      throw error;
    }
    return values;
  }
  const operation = locked(0);
  let step = operation.next();
  while (!step.done) { await wait(step.value); step = operation.next(); }
  return step.value;
}

export function updateJsonFile(file, compute, options) {
  const transaction = updateTransaction(file, compute, options, false);
  let step = transaction.next();
  while (!step.done) {
    Atomics.wait(retryCell, 0, 0, step.value);
    step = transaction.next();
  }
  return step.value;
}

export async function updateJsonFileAsync(file, compute, options) {
  const transaction = updateTransaction(file, compute, options, true);
  let step = transaction.next();
  while (!step.done) {
    await wait(step.value);
    step = transaction.next();
  }
  return step.value;
}
