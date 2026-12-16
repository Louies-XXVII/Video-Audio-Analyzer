import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { checkedPath, probeLocalMedia, selectedPath } from './local-file-analysis.mjs';
import { authorizationDirectory } from './site-authorization.mjs';
import { updateJsonFileAsync } from './json-file-update.mjs';
import { localVideoInputArgs } from './windows-runtime.mjs';

const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const registryPath = () => join(dirname(authorizationDirectory()), 'local-videos.json');
const standardHeights = [1080, 720, 480, 360];

function registryError(code) {
  return Object.assign(new Error(code), { code });
}

function parseRegistry(text) {
  const rows = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) throw registryError('local_registry_failed');
  return rows;
}

async function readRegistry(file) {
  try {
    return parseRegistry(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function writeRegistry(update) {
  const file = registryPath();
  return updateJsonFileAsync(file, () => {
    let current;
    try { current = parseRegistry(readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      current = [];
    }
    return update(current);
  }, { space: 0 });
}

function publicVideo({ localVideoId, title, durationSeconds, width, height, mediaType = 'video',
  hasAudio = mediaType === 'audio' ? true : undefined }) {
  return { localVideoId, title, durationSeconds, mediaType, hasVideo: mediaType === 'video',
    ...(typeof hasAudio === 'boolean' && { hasAudio }),
    ...(mediaType === 'video' && { width, height }),
    availableResolutions: mediaType === 'audio' ? [] : [height, ...standardHeights.filter(value => value < height)] };
}

async function fingerprint(path) {
  const file = await lstat(path);
  if (!file.isFile() || file.isSymbolicLink()) throw registryError('local_file_invalid');
  const { dev, ino, size, mtimeMs } = file;
  return [dev, ino, size, mtimeMs].join(':');
}

function matchesFingerprint(saved, current) {
  if (typeof saved !== 'string' || typeof current !== 'string') return false;
  const fields = saved.split(':');
  // Earlier staging records included ctime, which Windows updates for attribute changes.
  if (fields.length === 5) fields.pop();
  return fields.join(':') === current;
}

export async function stageLocalVideo(file) {
  let path, geometry, revision;
  try {
    const signal = AbortSignal.timeout(24_000);
    path = await checkedPath(selectedPath(file), signal);
    revision = await fingerprint(path);
    geometry = await probeLocalMedia(path, signal);
    if (revision !== await fingerprint(path)) throw registryError('local_file_invalid');
  } catch {
    throw registryError('local_file_invalid');
  }
  const rows = await writeRegistry(current => {
    const existing = current.find(row => row.path === path && matchesFingerprint(row.revision, revision));
    const record = { localVideoId: existing?.localVideoId ?? randomUUID(), path, title: basename(path), revision, ...geometry };
    return [record, ...current.filter(row => row.path !== path)];
  });
  return publicVideo(rows[0]);
}

export async function listLocalVideos() {
  const rows = await readRegistry(registryPath());
  const videos = await Promise.all(rows.map(async row => {
    const available = matchesFingerprint(row.revision, await fingerprint(row.path).catch(() => null));
    return { ...publicVideo(row), ...(!available && { available: false, reason: 'local_file_changed' }) };
  }));
  return { videos, latestLocalVideoId: videos.find(video => video.available !== false)?.localVideoId ?? null };
}

export async function removeLocalVideo(id) {
  if (!idPattern.test(id ?? '')) throw registryError('local_video_not_found');
  await writeRegistry(rows => {
    if (!rows.some(row => row.localVideoId === id)) throw registryError('local_video_not_found');
    return rows.filter(row => row.localVideoId !== id);
  });
}

async function stagedRecord(id) {
  if (!idPattern.test(id ?? '')) throw registryError('local_video_not_found');
  const row = (await readRegistry(registryPath())).find(record => record.localVideoId === id);
  if (!row) throw registryError('local_video_not_found');
  return row;
}

export async function getStagedVideo(id) {
  const row = await stagedRecord(id);
  if (!matchesFingerprint(row.revision, await fingerprint(row.path).catch(() => undefined))) {
    throw registryError('local_file_changed');
  }
  return publicVideo(row);
}

export async function prepareStagedVideo(id, maxHeight, signal, { inspectAudio = false, analysisScope } = {}) {
  try {
    const row = await stagedRecord(id);
    const path = await checkedPath(selectedPath(row.path), signal);
    if (!matchesFingerprint(row.revision, await fingerprint(path))) return { status: 'local_file_changed' };
    const { availableResolutions, mediaType } = publicVideo(row);
    const subtitleOptions = row.subtitleMetadata ? { subtitleMetadata: row.subtitleMetadata } : { inspectEmbeddedSubtitles: true };
    if (mediaType === 'audio') return { status: 'ok', path, mediaType, hasAudio: true, availableResolutions,
      inputArgs: localVideoInputArgs({ audio: true }), ...subtitleOptions };
    if (analysisScope === 'audio') {
      const hasAudio = row.hasAudio ?? (await probeLocalMedia(path, signal).catch(() => undefined))?.hasAudio;
      signal.throwIfAborted();
      return { status: 'ok', path, mediaType, hasAudio, availableResolutions: [], inputArgs: localVideoInputArgs({ audio: true }),
        ...subtitleOptions };
    }
    // Limit the working picture resolution while decoding the original file in place.
    const requestedHeight = maxHeight ?? row.height;
    const sourceHeightUsed = availableResolutions.find(height => height <= requestedHeight);
    if (!sourceHeightUsed) return { status: 'local_resolution_unavailable' };
    // Older staged entries do not record audio track presence.
    const hasAudio = row.hasAudio ?? (inspectAudio ? (await probeLocalMedia(path, signal).catch(() => undefined))?.hasAudio : undefined);
    signal.throwIfAborted();
    return { status: 'ok', path, inputArgs: localVideoInputArgs(), sourceHeightUsed,
      analysisHeightLimit: sourceHeightUsed, hasAudio, ...subtitleOptions };
  } catch (error) {
    signal.throwIfAborted();
    return { status: error.code === 'local_video_not_found' ? error.code : 'local_file_invalid' };
  }
}
