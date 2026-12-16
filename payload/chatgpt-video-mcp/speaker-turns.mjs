import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createLocalEngineAdapter } from './engine-adapter.mjs';
import { prepareEngineAsrAudio } from './local-whisper.mjs';

const deadline = 90_000;
const lowConfidence = new Set(['low', 'very_low']);
const mediaTime = (item, edge) => item?.[edge + 'Ms'] ?? Math.round(item?.[edge + 'Seconds'] * 1000);

function range(item, durationMs) {
  const startMs = Math.max(0, mediaTime(item, 'start'));
  const endMs = Math.min(durationMs, mediaTime(item, 'end'));
  return Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && endMs > startMs ? { startMs, endMs } : undefined;
}

const timeOrder = (a, b) => a.startMs - b.startMs || a.endMs - b.endMs;

function unionDuration(intervals) {
  let total = 0, right = 0;
  for (const { startMs, endMs } of [...intervals].sort(timeOrder)) {
    total += Math.max(0, endMs - Math.max(startMs, right));
    right = Math.max(right, endMs);
  }
  return total;
}

export function rawSpeechForDiarization(raw, {
  enabled = true, durationMs = Infinity, audioPreflight, musicCoverage = audioPreflight?.musicCoverage,
} = {}) {
  if (!enabled || raw?.status !== 'ready' || !raw.segments?.length ||
      ['silent', 'no_audio', 'pure_music'].includes(audioPreflight?.reason) || audioPreflight?.hasSpeech === false) return [];
  const clean = raw.segments.flatMap(segment => {
    const bounds = range(segment, durationMs);
    const key = typeof segment?.text === 'string' ? segment.text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
    return bounds && key && segment.source !== 'subtitle'
      ? [{ ...bounds, key, low: lowConfidence.has(segment.confidence) }] : [];
  }).sort(timeOrder);
  const latest = new Map();
  const speech = [];
  for (const entry of clean) {
    const last = latest.get(entry.key);
    const overlap = last ? Math.min(entry.endMs, last.endMs) - entry.startMs : 0;
    if (last && overlap >= 0.8 * Math.min(entry.endMs - entry.startMs, last.endMs - last.startMs)) {
      last.endMs = Math.max(last.endMs, entry.endMs);
      last.low &&= entry.low;
    } else {
      latest.set(entry.key, entry);
      speech.push(entry);
    }
  }
  const total = unionDuration(speech);
  if (speech.length < 4 || total < 15_000 ||
      (musicCoverage >= 0.65 && unionDuration(speech.filter(segment => segment.low)) / total >= 0.6)) return [];
  return speech.map(({ startMs, endMs }, index) => ({ segmentId: `asr-${index}`, startMs, endMs }));
}

// A provider can return overlapping turns. Count only time belonging to one cluster.
function exclusiveTurns(turns, durationMs) {
  const boundaries = turns.flatMap(turn => {
    const bounds = range(turn, durationMs);
    return bounds && typeof turn.clusterId === 'string' && turn.clusterId
      ? [[bounds.startMs, turn.clusterId, 1], [bounds.endMs, turn.clusterId, -1]] : [];
  }).sort((a, b) => a[0] - b[0]);
  const active = new Map(), output = [];
  let previous = 0;
  for (const [time, clusterId, change] of boundaries) {
    if (time > previous && active.size === 1) {
      const id = active.keys().next().value;
      if (output.at(-1)?.clusterId === id && output.at(-1).endMs === previous) output.at(-1).endMs = time;
      else output.push({ startMs: previous, endMs: time, clusterId: id });
    }
    const amount = (active.get(clusterId) ?? 0) + change;
    if (amount) active.set(clusterId, amount);
    else active.delete(clusterId);
    previous = time;
  }
  return output;
}

function bestTurn(segment, turns) {
  if (!segment) return;
  const { startMs, endMs } = segment;
  let index = 0, right = turns.length;
  while (index < right) {
    const mid = Math.floor((index + right) / 2);
    if (turns[mid].endMs <= startMs) index = mid + 1;
    else right = mid;
  }
  const candidates = new Map();
  for (; index < turns.length && turns[index].startMs < endMs; index++) {
    const turn = turns[index];
    const bounds = { startMs: Math.max(startMs, turn.startMs), endMs: Math.min(endMs, turn.endMs) };
    const found = candidates.get(turn.clusterId) ?? { clusterId: turn.clusterId, spans: [], overlap: 0 };
    found.spans.push(bounds);
    found.overlap += bounds.endMs - bounds.startMs;
    candidates.set(turn.clusterId, found);
  }
  const [winner, runnerUp] = [...candidates.values()].sort((a, b) => b.overlap - a.overlap);
  const length = endMs - startMs;
  if (winner && winner.overlap >= 0.55 * length && winner.overlap - (runnerUp?.overlap ?? 0) >= 0.15 * length) return winner;
}

export function annotateSpeakerTurns(fused, speech, externalTurns, durationMs) {
  const turns = exclusiveTurns(externalTurns ?? [], durationMs);
  const clusters = new Map();
  for (const segment of speech) {
    const match = bestTurn(segment, turns);
    if (!match) continue;
    const stats = clusters.get(match.clusterId) ?? { first: match.spans[0].startMs, spans: [], count: 0 };
    stats.spans.push(...match.spans);
    stats.first = Math.min(stats.first, match.spans[0].startMs);
    stats.count++;
    clusters.set(match.clusterId, stats);
  }
  const reliable = [...clusters].map(([id, stat]) => ({ id, ...stat, length: unionDuration(stat.spans) }));
  const total = reliable.reduce((sum, stat) => sum + stat.length, 0);
  const kept = reliable.filter(stat => stat.length >= total * 0.05 || stat.count >= 3)
    .sort((a, b) => a.first - b.first || a.id.localeCompare(b.id));
  if (kept.length < 2 || kept.reduce((sum, stat) => sum + stat.length, 0) < 0.5 * unionDuration(speech)) return fused;
  const labels = new Map(kept.map(({ id }, index) => [id, `S${index + 1}`]));
  const segments = fused.segments.map(segment => {
      // Check the runner-up against all turns, including weak clusters, so removal cannot resolve an ambiguity.
      const candidate = bestTurn(range(segment, durationMs), turns);
      const speaker = labels.get(candidate?.clusterId);
      return speaker ? { ...segment, speaker } : segment;
    });
  if (new Set(segments.map(item => item.speaker).filter(Boolean)).size < 2) {
    return { ...fused, segments: fused.segments.map(({ speaker, ...item }) => item) };
  }
  return { ...fused, segments };
}

export async function applySpeakerTurns(raw, fused, source, directory, {
  enabled = true, signal = new AbortController().signal, jobId = randomUUID(), durationMs = Infinity,
  deadlineMs = Infinity, settings = {}, audioPreflight, musicCoverage, adapter, getEngineJob, prepareAudio = prepareEngineAsrAudio,
} = {}) {
  if (signal.aborted || source?.hasAudio === false || settings.diarizationEngine === 'off' ||
      fused?.status !== 'ready' || !fused.segments?.length) return fused;
  const speech = rawSpeechForDiarization(raw, { enabled, durationMs, audioPreflight, musicCoverage });
  if (!speech.length) return fused;
  let scratch;
  try {
    const allowed = Math.min(deadline, Math.floor(deadlineMs - Date.now()));
    if (!(allowed > 0)) return fused;
    const active = AbortSignal.any([signal, AbortSignal.timeout(allowed)]);
    const expires = Date.now() + allowed;
    const job = getEngineJob ? await getEngineJob({ jobId, settings, signal: active, deadlineMs: expires }) : (adapter ?? createLocalEngineAdapter())
      .createJob({ jobId, settings, signal: active, deadlineMs: expires });
    if (!job?.hasExternalProvider('diarization') || active.aborted) return fused;
    scratch = await mkdtemp(join(directory, 'speaker-turns-'));
    const audio = await prepareAudio(source, scratch, active);
    if (!audio || active.aborted) return fused;
    const endOfMedia = Math.min(audio.durationMs, durationMs);
    const valid = speech.filter(segment => segment.startMs < endOfMedia)
      .map(segment => ({ ...segment, endMs: Math.min(segment.endMs, endOfMedia) }));
    if (valid.length < 4 || unionDuration(valid) < 15_000) return fused;
    const ranges = valid.length > 10_000
      ? Array.from({ length: 10_000 }, (_, i) => valid[Math.round(i * (valid.length - 1) / 9_999)]) : valid;
    const { response } = await job.run({
      kind: 'request', version: '1.1', slot: 'diarization', jobId: job.jobId, requestId: randomUUID(), clock: 'media_ms',
      durationMs: endOfMedia, deadlineMs: expires,
      assets: [{ ref: 'audio', path: audio.path, access: 'read' }], input: { audioRef: 'audio', speech: ranges },
    }, { directory: scratch });
    if (active.aborted || response?.status !== 'ok') return fused;
    return annotateSpeakerTurns(fused, valid, response.output.turns, endOfMedia);
  } catch {
    return fused;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}
