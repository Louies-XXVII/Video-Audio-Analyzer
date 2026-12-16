import { access, lstat, mkdir, mkdtemp, opendir, realpath, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const workspaceName = /^chatgpt-(?:video-frames|video-segments|public-video)-(?:(\d+)-)?[a-z\d]{6}$/i;
const workspacePrefix = /^chatgpt-(?:video-frames|video-segments|public-video)-$/;
const staleAfterMs = 24 * 60 * 60 * 1000;
const windowsMaxPath = 260;
const windowsWorkspaceHeadroom = 80;

export function normalizeCacheDirectory(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f]/.test(value)) {
    throw new TypeError('Invalid video cache directory.');
  }
  const directory = value.trim();
  if (!directory) return '';
  if (!isAbsolute(directory) || (process.platform === 'win32' &&
      (!/^[a-z]:[\\/]/i.test(directory) || /[:<>"|?*]/.test(directory.slice(2)) ||
        directory.slice(3).split(/[\\/]/).some(part => /[. ]$/.test(part) ||
          /^(?:con(?:in\$|out\$)?|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))))) {
    throw new TypeError('Invalid video cache directory.');
  }
  return resolve(directory);
}

// The user can remove a configured drive while the gateway is running.
export async function resolveVideoCacheDirectory(value = process.env.VIDEO_ANALYSIS_CACHE_DIR ?? '') {
  try {
    const directory = normalizeCacheDirectory(value);
    if (directory) {
      await mkdir(directory, { recursive: true });
      const actual = await realpath(directory);
      if (!relative(directory, actual)) {
        await access(actual, constants.W_OK);
        return actual;
      }
    }
  } catch {
    // A missing device, junction or unwritable cache must not break analysis.
  }
  return tmpdir();
}

export async function createVideoWorkspace(prefix, { forceTemporary = false } = {}) {
  if (!workspacePrefix.test(prefix)) throw new TypeError('Invalid video workspace prefix.');
  const cache = forceTemporary ? tmpdir() : await resolveVideoCacheDirectory();
  // Several Windows workers create additional paths under the task directory.
  const root = process.platform === 'win32' && cache.length + windowsWorkspaceHeadroom >= windowsMaxPath
    ? tmpdir() : cache;
  const name = `${prefix}${process.pid}-`;
  try {
    return await mkdtemp(join(root, name));
  } catch (error) {
    if (!relative(root, tmpdir())) throw error;
    return mkdtemp(join(tmpdir(), name));
  }
}

function ownerMayBeRunning(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function isSafeTree(path, cutoff) {
  const state = await lstat(path);
  if (state.mtimeMs >= cutoff || state.isSymbolicLink()) return false;
  if (state.isFile()) return true;
  if (!state.isDirectory() || relative(path, await realpath(path))) return false;

  for await (const entry of await opendir(path)) {
    if (!(await isSafeTree(join(path, entry.name), cutoff))) return false;
  }
  return true;
}

export async function cleanupStaleVideoWorkspaces({
  root, now = Date.now(), cacheDirectory, previousCacheDirectory, includeTemporary = root === undefined,
} = {}) {
  const selected = root ?? await resolveVideoCacheDirectory(cacheDirectory);
  const candidates = [selected];
  if (previousCacheDirectory) {
    const previous = await resolveVideoCacheDirectory(previousCacheDirectory);
    if (relative(selected, previous)) candidates.push(previous);
  }
  if (includeTemporary && candidates.every(candidate => relative(candidate, tmpdir()))) candidates.push(tmpdir());
  const counts = { removed: 0, preserved: 0, failed: 0 };
  for (const candidate of candidates) {
    try {
      const tempRoot = await realpath(candidate);
      for await (const entry of await opendir(tempRoot)) {
        const match = workspaceName.exec(entry.name);
        if (!entry.isDirectory() || !match) continue;
        const pid = match[1];
        if (pid && ownerMayBeRunning(pid)) {
          counts.preserved++;
          continue;
        }

        const path = join(tempRoot, entry.name);
        const cutoff = pid ? Infinity : now - staleAfterMs;
        try {
          // Legacy names carry no PID. A recent file anywhere in their tree
          // can still indicate an active job, even with an old root timestamp.
          if (!(await isSafeTree(path, cutoff))) {
            counts.preserved++;
            continue;
          }
          const resolved = await realpath(path);
          if (relative(tempRoot, dirname(resolved)) || relative(path, resolved)) continue;
          const state = await lstat(path);
          if (!state.isDirectory() || state.mtimeMs >= cutoff || (pid && ownerMayBeRunning(pid))) continue;
          await rm(resolved, { recursive: true, force: true, maxRetries: 2 });
          counts.removed++;
        } catch (error) {
          if (error.code !== 'ENOENT') counts.failed++;
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') counts.failed++;
    }
  }
  return counts;
}
