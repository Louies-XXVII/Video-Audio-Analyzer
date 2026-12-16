import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareEngineAsrAudio } from './local-whisper.mjs';

const separatorRate = 44_100;
const minimumObservedGapMs = 3_000;
const separatorDeadlineMs = 180_000;
const roles = ['vocals', 'instrumental'];
const duration = ({ startMs, endMs }) => endMs - startMs;
const contains = (outer, inner) => outer.startMs <= inner.startMs && outer.endMs >= inner.endMs;

function normalize(ranges, durationMs) {
  if (!Array.isArray(ranges)) return [];
  return ranges.flatMap(range => {
    if (!range) return [];
    const start = range.startMs ?? Math.round(range.startSeconds * 1000);
    const end = range.endMs ?? Math.round(range.endSeconds * 1000);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return [];
    const startMs = Math.max(0, start);
    const endMs = Math.min(end, durationMs);
    return endMs > startMs ? [{ startMs, endMs }] : [];
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

function union(ranges, mergeAdjacent = true) {
  const result = [];
  for (const range of [...ranges].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
    const last = result.at(-1);
    if (last && (range.startMs < last.endMs || (mergeAdjacent && range.startMs === last.endMs))) {
      last.endMs = Math.max(last.endMs, range.endMs);
    } else {
      result.push({ ...range });
    }
  }
  return result;
}

function intersection(left, right) {
  const startMs = Math.max(left.startMs, right.startMs);
  const endMs = Math.min(left.endMs, right.endMs);
  return endMs > startMs ? [{ startMs, endMs }] : [];
}

function gaps(ranges, window) {
  const result = [];
  let startMs = window.startMs;
  for (const range of ranges) {
    if (startMs < range.startMs) result.push({ startMs, endMs: range.startMs });
    startMs = Math.max(startMs, range.endMs);
  }
  if (startMs < window.endMs) result.push({ startMs, endMs: window.endMs });
  return result;
}

export function planVocalSeparation({ durationMs, transcriptEnabled, rawAsr, musicCoverage, musicRanges,
  speechActivity, notesAuthorized, noteRanges } = {}) {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || !Number.isFinite(musicCoverage) ||
      musicCoverage < 0.60 || (!transcriptEnabled && !notesAuthorized)) return [];
  if (['no_audio', 'silent'].includes(rawAsr?.reason)) return [];

  const music = normalize(musicRanges, durationMs);
  const notes = notesAuthorized ? normalize(noteRanges, durationMs) : [];
  const segments = transcriptEnabled && Array.isArray(rawAsr?.segments) ? rawAsr.segments.filter(segment =>
    typeof segment?.text === 'string' && /\S/u.test(segment.text)) : [];
  const speech = union(normalize(segments, durationMs));
  const low = union(normalize(segments.filter(({ confidence }) => confidence === 'low' || confidence === 'very_low'), durationMs));
  const activity = transcriptEnabled ? union(normalize(speechActivity ?? rawAsr?.speechActivity, durationMs)) : [];
  const candidates = union(music.length ? [...music, ...notes] :
    notes.length ? notes : [{ startMs: 0, endMs: durationMs }], false);
  return candidates.flatMap(window => {
    const observed = speech.flatMap(range => intersection(window, range));
    const weak = low.flatMap(range => intersection(window, range));
    const spokenMs = observed.reduce((total, range) => total + duration(range), 0);
    const lowMs = weak.reduce((total, range) => total + duration(range), 0);
    const missing = gaps(observed, window).filter(gap => duration(gap) >= minimumObservedGapMs &&
      activity.some(range => intersection(range, gap).length));
    const recoveryRanges = union([...(spokenMs && lowMs * 2 >= spokenMs ? weak : []), ...missing]);
    const vocals = Boolean(transcriptEnabled && recoveryRanges.length);
    const instrumental = notes.some(range => intersection(range, window).length);
    return vocals || instrumental ? [{ ...window, vocals, instrumental, recoveryRanges }] : [];
  });
}

function assetSelection(stems, range) {
  if (!stems) return;
  return Object.fromEntries(roles.filter(role => range[role] && stems[role]).map(role => [role, stems[role]]));
}

function sharedTask(operation) {
  const controller = new AbortController();
  const task = { controller, waiters: 0, settled: false };
  task.result = Promise.resolve().then(() => operation(controller.signal)).catch(() => undefined)
    .finally(() => { task.settled = true; });
  return task;
}

async function waitForTask(task, signal) {
  if (signal?.aborted) return;
  task.waiters++;
  let onAbort;
  try {
    if (!signal) return await task.result;
    const cancelled = new Promise(resolve => {
      onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const result = await Promise.race([task.result, cancelled]);
    return signal.aborted ? undefined : result;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (!--task.waiters && !task.settled) task.controller.abort();
  }
}

export function createVocalSeparation({ prepareAudio = prepareEngineAsrAudio } = {}) {
  const jobs = new WeakMap();
  const available = engineJob => Boolean(engineJob?.hasExternalProvider?.('audio_separation'));

  async function separate({ engineJob, source, directory, durationMs, range, signal } = {}) {
    if ((!range?.vocals && !range?.instrumental) || !available(engineJob) || signal?.aborted || !source ||
        source?.hasAudio === false || source?.audioSourceFailure || !Number.isSafeInteger(durationMs) ||
        !Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs) ||
        range.startMs < 0 || range.endMs > durationMs || duration(range) <= 0) return undefined;
    const jobSignal = engineJob.signal;
    if (jobSignal?.aborted) return;
    const callerSignal = jobSignal && signal && jobSignal !== signal ? AbortSignal.any([jobSignal, signal]) : jobSignal ?? signal;
    let sources = jobs.get(engineJob);
    if (!sources) jobs.set(engineJob, sources = new Map());
    let state = sources.get(source);
    if (!state) sources.set(source, state = { requests: [] });
    // The same validated stem can serve subsequent subranges of this media.
    const requestedRoles = roles.filter(role => range[role]);
    const cached = state.requests.find(entry => !entry.task.controller.signal.aborted && contains(entry.range, range) &&
      requestedRoles.every(role => entry.roles.includes(role)));
    if (cached) return assetSelection((await waitForTask(cached.task, callerSignal))?.stems, range);
    const bounds = { startMs: range.startMs, endMs: range.endMs };
    const task = sharedTask(async active => {
      if (active.aborted) return;
      if (!state.audio || state.audio.controller.signal.aborted) {
        const audioTask = sharedTask(prepSignal => prepare(source, directory, prepSignal));
        state.audio = audioTask;
        void audioTask.result.then(audio => { if (!audio && state.audio === audioTask) delete state.audio; });
      }
      const audio = await waitForTask(state.audio, active);
      return run(engineJob, audio, directory, durationMs, bounds, requestedRoles, active);
    });
    const entry = { range: bounds, roles: requestedRoles, task };
    state.requests.push(entry);
    void task.result.then(async result => {
      if (result && !task.controller.signal.aborted) return;
      state.requests = state.requests.filter(item => item !== entry);
      await result?.discard?.();
    }).catch(() => {});
    return assetSelection((await waitForTask(task, callerSignal))?.stems, range);
  }

  async function prepare(source, directory, signal) {
    let workspace;
    try {
      workspace = await mkdtemp(join(directory, 'stem-'));
      const timeout = AbortSignal.timeout(45_000);
      const preparation = AbortSignal.any([signal, timeout]);
      const audio = await prepareAudio(source, workspace, preparation, { channels: 2, sampleRate: separatorRate });
      if (audio && !preparation.aborted) return audio;
    } catch {
      // Source preparation failure leaves the original mixed track available.
    }
    if (workspace) await rm(workspace, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    return undefined;
  }

  async function run(engineJob, audio, directory, durationMs, range, requestedRoles, signal) {
    if (!audio || signal.aborted || range.endMs > audio.durationMs + 20) return;
    const stems = requestedRoles.map(role => ({ role, outputRef: role }));
    const { response, assets, discard } = await engineJob.run({
      kind: 'request', version: '1.1', slot: 'audio_separation', jobId: engineJob.jobId, requestId: randomUUID(),
      clock: 'media_ms', durationMs, deadlineMs: Date.now() + separatorDeadlineMs,
      assets: [{ ref: 'audio', path: audio.path, access: 'read' }, ...stems.map(({ outputRef }) => ({
        ref: outputRef, path: join(directory, `${outputRef}.wav`), access: 'write',
      }))],
      input: { audioRef: 'audio', range, stems },
    }, { directory, signal });
    const output = response?.status === 'ok' ? response.output.stems : [];
    if (signal.aborted || !requestedRoles.every(role => output.some(stem => stem.role === role && assets?.has(stem.audioRef)))) {
      await discard?.();
      return;
    }
    const retained = Object.fromEntries(output.map(({ role, audioRef, originMs, sampleRate, sampleCount }) => [role, {
      path: assets.get(audioRef).path, originMs, sampleRate, sampleCount,
    }]));
    return { stems: retained, discard };
  }

  return { available, separate };
}
