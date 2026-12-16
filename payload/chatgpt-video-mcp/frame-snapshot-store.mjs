import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { resolveVideoCacheDirectory } from './stale-video-workspaces.mjs';

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const imageFileName = /^\d+\.(?:jpg|png)$/;
const responseImageName = /^(?:\d+|response-[a-f0-9]{64})\.(?:jpg|png)$/;
const tokenDigest = token => createHash('sha256').update(token).digest('hex');
const RESTORE_WAIT_MS = 2000;

export function snapshotRequestKey(kind, offset, request) {
  if (kind === 'read') return offset === undefined ? 'initial' : String(offset);
  if (kind === 'transcript') return kind + ':' + JSON.stringify([
    request?.offset ?? 0, request?.startSeconds, request?.endSeconds, request?.textOffset ?? 0,
  ]);
  if (kind === 'ocrRange') return kind + ':' + JSON.stringify([
    request?.startMs, request?.endMs, request?.maxUnits, request?.cursor,
  ]);
  if (kind === 'transcribeNotes') return kind + ':' + JSON.stringify([
    request?.noteTranscriptionMode, request?.segmentIndex, request?.startSeconds, request?.endSeconds,
  ]);
  return kind + ':' + (offset ?? 0);
}

function responseData(payload) {
  try { return JSON.parse(payload?.content?.[0]?.text) ?? {}; } catch { return {}; }
}

export function snapshotContainsPage(payload, offset) {
  return responseData(payload).picturePages?.some(page => page.offset === offset) ?? false;
}

export function restrictSnapshotChartOffsets(payload, { omittedSpectrogramBudgetOffsets, unavailableSpectrogramOffsets }) {
  if (!omittedSpectrogramBudgetOffsets?.length && !unavailableSpectrogramOffsets?.length) return payload;
  const data = responseData(payload);
  const previous = data.remainingSpectrogramOffsets;
  if (!previous?.length) return payload;
  const excluded = new Set([...(omittedSpectrogramBudgetOffsets ?? []), ...(unavailableSpectrogramOffsets ?? [])]);
  const remaining = previous.filter(offset => !excluded.has(offset));
  if (remaining.length === previous.length) return payload;
  const [header, ...images] = payload.content;
  return { ...payload, content: [{ ...header, text: JSON.stringify({ ...data, remainingSpectrogramOffsets: remaining }) }, ...images] };
}

async function readImage(folder, name, filenamePattern = responseImageName) {
  if (!filenamePattern.test(name)) throw new Error('Invalid snapshot image reference.');
  const path = join(folder, name);
  if (!(await lstat(path)).isFile()) throw new Error('Snapshot image reference is unavailable.');
  return readFile(path);
}

async function packResponse(folder, state, payload) {
  const { picturePages, spectrogram, offset } = responseData(payload);
  const candidates = spectrogram ? [state.chartPages?.[offset]?.path]
    : picturePages?.flatMap(page => state.pages.find(item => item.offset === page.offset)?.inputs ?? []) ?? [];
  const images = [];
  const content = [];
  for (const block of payload.content) {
    if (block.type !== 'image') {
      content.push(block);
      continue;
    }
    const { data, ...metadata } = block;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) throw new Error('Snapshot response image must use canonical Base64.');
    let file = candidates[images.length];
    const candidate = file && await readImage(folder, file, imageFileName).catch(() => undefined);
    if (!candidate?.equals(bytes)) {
      const extension = block.mimeType === 'image/png' ? '.png' : '.jpg';
      file = 'response-' + createHash('sha256').update(bytes).digest('hex') + extension;
      await writeFile(join(folder, file), bytes, { flag: 'wx', mode: 0o600 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    images.push({ file, dataIndex: Object.keys(block).indexOf('data') });
    content.push(metadata);
  }
  return { payload: { ...payload, content }, images };
}

async function unpackResponse(folder, saved) {
  // A snapshot that predates file references may still be within its TTL.
  if (!saved.payload) return saved;
  let index = 0;
  const content = await Promise.all(saved.payload.content.map(async block => {
    if (block.type !== 'image') return block;
    const asset = saved.images?.[index++];
    const bytes = asset && await readImage(folder, asset.file).catch(() => undefined);
    if (!bytes) return undefined;
    const entries = Object.entries(block);
    entries.splice(asset.dataIndex, 0, ['data', bytes.toString('base64')]);
    return Object.fromEntries(entries);
  }));
  if (content.includes(undefined)) return { error: 'snapshot_asset_unavailable' };
  return { ...saved.payload, content };
}

export function createFrameSnapshotStore() {
  const scheduledExpirations = new Set();
  const directory = async () => {
    const root = join(await resolveVideoCacheDirectory(), 'video-readonly-snapshots');
    await mkdir(root, { mode: 0o700, recursive: true });
    if (relative(root, await realpath(root))) throw new Error('Snapshot directory must be local.');
    return root;
  };
  async function location(id) {
    if (!idPattern.test(id)) return;
    const folder = join(await directory(), id);
    if (relative(folder, await realpath(folder))) return;
    return folder;
  }
  async function replace(folder, data) {
    const file = join(folder, randomUUID() + '.tmp');
    try {
      await writeFile(file, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      await rename(file, join(folder, 'snapshot.json'));
    } finally { await rm(file, { force: true }).catch(() => {}); }
  }
  async function record(folder) {
    const path = join(folder, 'snapshot.json');
    if (!(await lstat(path)).isFile()) return;
    const state = JSON.parse(await readFile(path, 'utf8'));
    return Number.isFinite(state.expiresAt) ? state : undefined;
  }
  function removeLater(folder, expiresAt) {
    if (scheduledExpirations.has(folder)) return;
    scheduledExpirations.add(folder);
    setTimeout(() => {
      scheduledExpirations.delete(folder);
      void rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }, Math.max(0, expiresAt - Date.now())).unref();
  }

  function ownerAlive(owner) {
    if (!Number.isSafeInteger(owner) || owner < 1) return false;
    try { process.kill(owner, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  }

  async function abandonedLock(path) {
    let handle;
    try {
      const info = await lstat(path);
      if (!info.isFile()) return false;
      handle = await open(path, 'r');
      const opened = await handle.stat();
      // Use the timestamp and PID from the same file if the path was replaced.
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) return false;
      const owner = Number(await handle.readFile('utf8'));
      return !ownerAlive(owner) && (Boolean(owner) || Date.now() - opened.mtimeMs >= 30_000);
    } catch (error) {
      // The holder can finish between our failed open and the ownership check.
      if (error.code !== 'ENOENT') throw error;
      return false;
    } finally {
      await handle?.close();
    }
  }

  async function removeAbandonedLock(path) {
    if (!await abandonedLock(path)) return;
    let reclaim;
    const marker = path + '.reclaim';
    try {
      reclaim = await open(marker, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Serialize removal of abandoned reclaim markers just like the primary lock.
      await removeAbandonedLock(marker);
      return;
    }
    try {
      await reclaim.writeFile(String(process.pid));
      if (await abandonedLock(path)) await rm(path, { force: true });
    } finally {
      await reclaim.close();
      await rm(marker, { force: true });
    }
  }

  async function acquireRestoreLock(path) {
    const deadline = performance.now() + RESTORE_WAIT_MS;
    for (let delay = 20; ; delay = Math.min(100, delay * 2)) {
      try {
        const lock = await open(path, 'wx');
        try {
          await lock.writeFile(String(process.pid));
          return lock;
        } catch (error) {
          await lock.close();
          await rm(path, { force: true });
          throw error;
        }
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await removeAbandonedLock(path);
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      await wait(Math.min(remaining, delay));
    }
  }

  async function persistResponse(folder, state, key, payload, delivery) {
    for (const [legacyKey, saved] of Object.entries(state.responses)) {
      if (saved.content) state.responses[legacyKey] = await packResponse(folder, state, saved);
    }
    state.responses[key] = await packResponse(folder, state, payload);
    state.remaining = delivery.remaining;
    state.sent = [...delivery.sent];
    state.chartSent = [...delivery.chartSent];
    state.deliveredCoverage = delivery.deliveredCoverage;
    state.speechDelivered = delivery.speechDelivered ?? state.speechDelivered;
    state.audioDelivered = delivery.audioDelivered ?? state.audioDelivered;
    state.omittedBudgetOffsets = delivery.omittedBudgetOffsets ?? state.omittedBudgetOffsets;
    state.unavailableCachedOffsets = delivery.unavailableCachedOffsets ?? state.unavailableCachedOffsets;
    state.omittedSpectrogramBudgetOffsets = delivery.omittedSpectrogramBudgetOffsets ?? state.omittedSpectrogramBudgetOffsets;
    state.unavailableSpectrogramOffsets = delivery.unavailableSpectrogramOffsets ?? state.unavailableSpectrogramOffsets;
    await replace(folder, state);
  }

  return {
    async save(job, snapshot) {
      if (typeof job.id !== 'string' || !idPattern.test(job.id)) throw new Error('Invalid snapshot identifier.');
      const { reason, stage, expiresAt, deliveredCoverage, analyzedCoverage, speech, speechStatus, speechDelivered,
        audioAnalysis, audioDelivered, ocrItems, notes, spectrogramStatus, maxResponseBytes,
        omittedBudgetOffsets, unavailableCachedOffsets, omittedSpectrogramBudgetOffsets, unavailableSpectrogramOffsets } = snapshot;
      const remaining = job.ledger?.snapshot().remaining ?? 80000;
      const sent = [...snapshot.sent];
      const originalSent = [...(snapshot.originalSent ?? snapshot.sent)];
      const chartSent = [...snapshot.chartSent];
      const root = await directory();
      const folder = join(root, job.id);
      await mkdir(folder, { mode: 0o700 });
      const pages = [];
      const chartPages = [];
      let index = 0;
      try {
        for (const page of snapshot.pages) {
          const inputs = [];
          for (const source of page.inputs) {
            const name = index++ + '.jpg';
            await copyFile(source, join(folder, name));
            inputs.push(name);
          }
          pages.push({ ...page, inputs });
        }
        for (const page of snapshot.chartPages) {
          const name = index++ + '.png';
          await copyFile(page.path, join(folder, name));
          chartPages.push({ ...page, path: name });
        }
        if (expiresAt <= Date.now()) throw new Error('Snapshot expired before saving.');
        await replace(folder, { expiresAt, owner: process.pid, token: tokenDigest(job.snapshotToken),
          durationSeconds: job.durationSeconds, profile: job.frameSettings.modelProfile,
          transcriptShortTokens: job.frameSettings.transcriptShortTokens,
          reason, stage, deliveredCoverage, analyzedCoverage, speech, speechStatus, speechDelivered, audioAnalysis,
          audioDelivered, ocrItems, notes, spectrogramStatus, maxResponseBytes, pages, chartPages,
          remaining, sent, originalSent, chartSent, responses: {}, omittedBudgetOffsets, unavailableCachedOffsets,
          omittedSpectrogramBudgetOffsets, unavailableSpectrogramOffsets });
        removeLater(folder, expiresAt);
      } catch (error) {
        await rm(folder, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },
    async remember(id, key, payload, remaining, sent, chartSent, deliveredCoverage, flags) {
      const folder = await location(id);
      if (!folder) return;
      const lockPath = join(folder, 'restore.lock');
      const lock = await acquireRestoreLock(lockPath);
      if (!lock) return;
      try {
        const state = await record(folder);
        if (!state || state.expiresAt <= Date.now() || state.owner !== process.pid) return;
        await persistResponse(folder, state, key, payload, { remaining, sent, chartSent, deliveredCoverage, ...flags });
      } finally {
        await lock.close();
        await rm(lockPath, { force: true });
      }
    },
    async recover(id, token, offset, kind, build, request) {
      if (!token || typeof token !== 'string' || token.length > 256) return;
      try {
        const folder = await location(id);
        if (!folder) return;
        let state = await record(folder);
        const digest = tokenDigest(token);
        const authorized = record => record && record.expiresAt > Date.now() && record.token === digest;
        const ownedElsewhere = record => record.owner !== process.pid && ownerAlive(record.owner);
        if (!authorized(state)) return;
        if (ownedElsewhere(state)) return { error: 'snapshot_busy' };
        const lockPath = join(folder, 'restore.lock');
        const lock = await acquireRestoreLock(lockPath);
        if (!lock) return { error: 'snapshot_busy' };
        try {
          state = await record(folder);
          if (!authorized(state)) return;
          if (ownedElsewhere(state)) return { error: 'snapshot_busy' };
          if (state.owner !== process.pid) {
            state.owner = process.pid;
            await replace(folder, state);
            removeLater(folder, state.expiresAt);
          }
          let key = snapshotRequestKey(kind, offset, request);
          const cached = state.responses[key];
          if (cached) return restrictSnapshotChartOffsets(await unpackResponse(folder, cached), state);
          if (kind === 'read' && offset !== undefined) {
            const initial = state.responses.initial;
            const firstPacket = initial?.payload ?? initial;
            if (state.originalSent?.includes(offset)) return { error: 'already_delivered' };
            const hasPage = state.pages.some(page => page.offset === offset);
            const wasSent = state.sent.includes(offset);
            if (offset === 0 && initial && (snapshotContainsPage(firstPacket, offset) || !hasPage && !wasSent)) {
              return restrictSnapshotChartOffsets(await unpackResponse(folder, initial), state);
            }
            if (offset === 0 && !initial && !wasSent && !state.omittedBudgetOffsets?.includes(offset)) {
              key = 'initial';
            } else if (wasSent) {
              return { error: 'already_delivered' };
            } else if (!hasPage) {
              return { error: 'invalid_offset' };
            }
          }
          const pages = state.pages.map(page => {
            if (!page.inputs.every(name => imageFileName.test(name))) throw new Error('Invalid snapshot asset.');
            return { ...page, inputs: page.inputs.map(name => join(folder, name)) };
          });
          const chartPages = (state.chartPages ?? []).map(page => {
            if (!imageFileName.test(page.path)) throw new Error('Invalid snapshot chart.');
            return { ...page, path: join(folder, page.path) };
          });
          const result = await build({ ...state, pages, chartPages }, key === 'initial' ? undefined : offset ?? 0, kind, request);
          if (result.error) return result;
          if (state.expiresAt <= Date.now()) return;
          if (result.payload.isError) return result.payload;
          await persistResponse(folder, state, key, result.payload, result);
          removeLater(folder, state.expiresAt);
          return result.payload;
        } finally {
          await lock.close();
          await rm(lockPath, { force: true });
        }
      } catch { /* Missing, expired, or unavailable snapshots have the same public response. */ }
    },
    async sweep() {
      try {
        const root = await directory();
        for (const entry of await readdir(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || !idPattern.test(entry.name)) continue;
          const folder = await location(entry.name).catch(() => undefined);
          if (!folder) continue;
          const state = await record(folder).catch(() => undefined);
          if (state) {
            removeLater(folder, state.expiresAt);
          } else if (Date.now() - (await lstat(folder)).mtimeMs > 60_000) {
            await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
          }
        }
      } catch { /* The configured cache may be temporarily unavailable. */ }
    },
  };
}
