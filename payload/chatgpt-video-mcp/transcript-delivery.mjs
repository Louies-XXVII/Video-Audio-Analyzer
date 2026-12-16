import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u;
const DEFAULT_LOOKUP_UNITS = 2250;
const COMPRESSOR_MAX_UNITS = 2_000_000;
const COMPRESSOR_BLOCK_MS = 180_000;
const COMPRESSOR_BLOCK_SEGMENTS = 96;
const SENTENCE_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const PIVOT_PATTERN = /(?:并非|不是|没有|不要|不能|别|但是|不过|其实|反而|结论|总结|关键|注意)|\b(?:not|no|never|don['’]t|can['’]t|but|however|actually|instead|finally|important|in conclusion)\b/iu;
const SUBTITLE_ORIGINS = new Set(['embedded', 'manual', 'auto']);
const SPEAKER_LABEL = /^S[1-9]\d{0,8}$/u;
const PROTECTED_LITERAL = /(?:并非|不是|没有|不要|不能|但是|不过|反而)|\b(?:not|never|no|without|nor|don['’]t|can['’]t|but|however|instead)\b|[+-]?\p{Nd}+(?:[.,:]\p{Nd}+)*(?:%|\s?(?:ms|kHz|Hz|MB|GB|秒|帧|米))?/giu;
const TECHNICAL_LITERAL = /\b(?:[A-Z][A-Z0-9_]{2,}|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9]*(?=\()|[a-z]+[A-Z][A-Za-z0-9]*)\b/gu;

function salienceBonus(text) {
  const number = /\p{Nd}/u.test(text);
  const pivot = PIVOT_PATTERN.test(text);
  const properName = /\b(?:[A-Z]{2,}|[A-Z][a-z]{2,}\s+[A-Z][a-z]{2,})\b|[^.!?]\s+[A-Z][a-z]{2,}\b/u.test(text);
  return (number ? 1.5 : 0) + (pivot ? 1.5 : 0) + (properName ? 0.5 : 0);
}

// GPT-6 Chat's tokenizer is unavailable locally. Count serialized JSON, including
// field names and timestamps, with shorter ASCII runs and a higher cost for Unicode.
export function estimateTranscriptTokens(value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  let tokens = 0;
  for (const match of serialized.matchAll(/[A-Za-z]+|[0-9]+| +|[^\x00-\x7F]|[\s\S]/gu)) {
    const part = match[0];
    if (/^[A-Za-z]/u.test(part)) tokens += Math.ceil(part.length / 3);
    else if (/^[0-9 ]/u.test(part)) tokens += Math.ceil(part.length / 2);
    else tokens += Math.max(1, Buffer.byteLength(part) - 1);
  }
  return tokens;
}

// Pass the model-visible transcript payload or its exact JSON text. The count
// covers all fields sent to the model, including timestamps and any summary.
export function countTranscriptPayload(payload) {
  return {
    tokens: estimateTranscriptTokens(payload),
    exact: false,
    method: 'serialized_json_estimate',
    reason: 'gpt_6_chat_tokenizer_unavailable',
  };
}

function withTokenEstimate(payload) {
  const result = { ...payload, estimatedTokens: 0 };
  for (;;) {
    const measured = estimateTranscriptTokens(result);
    if (measured === result.estimatedTokens) return result;
    result.estimatedTokens = measured;
  }
}

function speechCoverage(segments) {
  let startSeconds = Infinity;
  let endSeconds = 0;
  for (const segment of segments) {
    startSeconds = Math.min(startSeconds, segment.startSeconds);
    endSeconds = Math.max(endSeconds, segment.endSeconds);
  }
  return segments.length ? { startSeconds, endSeconds } : undefined;
}

function archiveFilename(directory, archiveId) {
  if (typeof archiveId !== 'string' || !ID_PATTERN.test(archiveId)) {
    throw new TypeError('Invalid transcript archive ID');
  }
  return join(directory, `${archiveId}.json`);
}

async function storeTranscript(filename, archived, signal) {
  const serialized = JSON.stringify(archived);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let published = false;
  try {
    signal?.throwIfAborted();
    await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600, flush: true, signal });
    signal?.throwIfAborted();
    // Publish the entire file at once and keep any earlier copy immutable.
    await link(temporary, filename);
    published = true;
    signal?.throwIfAborted();
  } catch (error) {
    if (signal?.aborted) {
      if (published) await unlink(filename).catch(() => {});
      signal.throwIfAborted();
    }
    if (error.code !== 'EEXIST' || await readFile(filename, 'utf8') !== serialized) throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function archiveSnapshot(speech, { markSource = false } = {}) {
  const { status = 'unavailable', reason, message, source, language, segments, subtitleTrack } = speech ?? {};
  const empty = (state, cause) => ({ status: state, reason: cause, ...(message && { message }), segments: [] });
  if (status !== 'ready') return empty(status, reason);
  if (!Array.isArray(segments) || segments.some(segment => !segment ||
      !Number.isFinite(segment.startSeconds) || segment.startSeconds < 0 ||
      !Number.isFinite(segment.endSeconds) || segment.endSeconds < segment.startSeconds || typeof segment.text !== 'string')) {
    return empty('failed', 'invalid_timestamped_transcript');
  }
  if (!segments.some(segment => segment.text.trim())) return empty('unavailable', 'no_transcribed_speech');
  const snapshot = structuredClone(segments);
  if (markSource) {
    for (const segment of snapshot) segment.source = segment.source === 'subtitle' ? 'subtitle' : 'asr';
  }
  return { status, source, language, coverage: speechCoverage(segments), segments: snapshot,
    ...(subtitleTrack && { subtitleTrack: structuredClone(subtitleTrack) }) };
}

function publicSegment({ startSeconds, endSeconds, text, confidence, source, subtitleOrigin, speaker }) {
  const origin = source === 'subtitle' && SUBTITLE_ORIGINS.has(subtitleOrigin) ? subtitleOrigin : undefined;
  return { startSeconds, endSeconds, text,
    ...((confidence === 'low' || confidence === 'very_low' || origin === 'auto') && { confidence: 'low' }),
    ...((source === 'asr' || source === 'subtitle') && { source }),
    ...(origin && { subtitleOrigin: origin }),
    ...(typeof speaker === 'string' && SPEAKER_LABEL.test(speaker) && { speaker }) };
}

function publicTranscript({ segments, subtitleTrack: _privateTrack, ...info }) {
  return { ...info, segments: segments.map(publicSegment) };
}

async function readArchivedTranscript(filename, field) {
  try {
    const archived = JSON.parse(await readFile(filename, 'utf8'));
    // Earlier versions wrote one transcript at the root of this file.
    const transcript = archived[field] ?? archived;
    if (!Array.isArray(transcript.segments)) throw new TypeError('Invalid transcript archive');
    return transcript;
  } catch (error) {
    return { status: 'unavailable', reason: error.code === 'ENOENT' ? 'transcript_archive_missing' : 'transcript_archive_unreadable' };
  }
}

function longestPrefix(text, measure, limit) {
  if (measure(text) <= limit) return text;
  const characters = [...GRAPHEME_SEGMENTER.segment(text)].map(({ segment }) => segment);
  let low = 0;
  let high = characters.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(characters.slice(0, middle).join('')) <= limit) low = middle;
    else high = middle - 1;
  }
  return characters.slice(0, low).join('');
}

function transcriptFields(archived) {
  return {
    status: archived?.status ?? 'unavailable', reason: archived?.reason, source: archived?.source,
    ...(archived?.message && { message: archived.message }),
    language: archived?.language, coverage: archived?.coverage, archiveId: archived?.archiveId,
    archiveStatus: archived?.archiveStatus, archiveReason: archived?.archiveReason,
  };
}

function sentenceRows(segments) {
  return segments.toSorted((left, right) => left.startSeconds - right.startSeconds).map((segment, index) => {
    const sentences = [...SENTENCE_SEGMENTER.segment(segment.text)].map(({ segment }) => segment.trim()).filter(Boolean);
    return { index, segment, sentences };
  });
}

function sentenceBuckets(ordered, coverage, textAllowance) {
  const count = Math.max(1, Math.min(12, ordered.length, Math.floor(textAllowance / 112)));
  const start = coverage.startSeconds;
  const duration = coverage.endSeconds - start || 1;
  const buckets = Array.from({ length: count }, () => []);
  const seen = Array.from({ length: count }, () => new Set());
  let previous;
  let previousBucket = -1;
  for (const row of ordered) {
    const { segment } = row;
    const bucket = Math.min(count - 1, Math.max(0, Math.floor(count * (segment.startSeconds - start) / duration)));
    const gap = previous ? segment.startSeconds - previous.endSeconds : Infinity;
    const speakerSwitch = previousBucket === bucket && gap >= 0 && gap <= 2 && previous?.speaker && segment.speaker &&
      previous.speaker !== segment.speaker;
    let bonusPending = speakerSwitch;
    let retained = false;
    for (const [index, text] of row.sentences.entries()) {
      const key = JSON.stringify([segment.speaker, segment.source, segment.subtitleOrigin, text.normalize('NFKC').replace(/\s+/gu, ' ')]);
      if (seen[bucket].has(key)) continue;
      seen[bucket].add(key);
      const id = 'sentence-' + row.index + '-' + index;
      buckets[bucket].push({ row, index, id, text, score: salienceBonus(text) + (bonusPending ? 0.75 : 0),
        standaloneCost: estimateTranscriptTokens({ ...segment, text }) + 1 });
      bonusPending = false;
      retained = true;
    }
    if (retained) { previous = segment; previousBucket = bucket; }
  }
  return buckets.filter(bucket => bucket.length);
}

function spacedBucketOrder(buckets) {
  if (buckets.length < 3) return buckets;
  const order = [buckets[0], buckets.at(-1)];
  const pending = [[0, buckets.length - 1]];
  for (let index = 0; index < pending.length; index++) {
    const [start, end] = pending[index];
    if (end - start < 2) continue;
    const middle = Math.floor((start + end) / 2);
    order.push(buckets[middle]);
    pending.push([start, middle], [middle, end]);
  }
  return order;
}

function quotedSegment(row, entries) {
  const text = entries.map((unit, index) => index
    ? (entries[index - 1].index + 1 === unit.index ? ' ' : ' … ') + unit.text : unit.text).join('');
  return { ...row.segment, text };
}

function compactTranscript(base, ordered, limit, preferred) {
  const localBody = { ...base, delivery: 'compressed', compressionMethod: 'local_extractive' };
  const body = preferred ? { ...localBody, compressionMethod: 'semantic_complete_sentences' } : localBody;
  const overhead = estimateTranscriptTokens({ ...body, estimatedTokens: limit });
  const buckets = spacedBucketOrder(sentenceBuckets(ordered, base.coverage ?? speechCoverage(ordered.map(row => row.segment)),
    limit - estimateTranscriptTokens({ ...localBody, estimatedTokens: limit })));
  if (!buckets.length || overhead >= limit) return null;

  const timeline = new Map();
  const selected = new Set();
  const speakers = new Set();
  const occupiedBuckets = new Set();
  let available = limit - overhead;

  function add(unit, bucket, balance = available) {
    if (selected.has(unit)) return false;
    const previous = timeline.get(unit.row);
    const units = [...(previous?.units ?? []), unit].sort((a, b) => a.index - b.index);
    const segment = quotedSegment(unit.row, units);
    const cost = estimateTranscriptTokens(segment);
    const delta = previous ? cost - previous.cost : cost + Number(timeline.size > 0);
    if (delta > balance) return false;
    available -= delta;
    timeline.set(unit.row, { segment, cost, units });
    selected.add(unit);
    if (segment.speaker) speakers.add(segment.speaker);
    occupiedBuckets.add(bucket);
    return true;
  }

  const ordinal = (a, b) => a.row.index - b.row.index || a.index - b.index;
  const rank = (a, b) => {
    const bonus = unit => {
      const speaker = unit.row.segment.speaker;
      return unit.score + (speaker && !speakers.has(speaker) ? 0.25 : 0) + (preferred?.has(unit.id) ? 1 : 0);
    };
    return bonus(b) - bonus(a) || a.standaloneCost - b.standaloneCost || ordinal(a, b);
  };
  const minima = buckets.map(bucket => bucket.reduce((min, unit) => Math.min(min, unit.standaloneCost), Infinity));
  let reserve = minima.reduce((sum, value) => sum + value, 0);
  for (const [index, bucket] of buckets.entries()) {
    reserve -= minima[index];
    const balance = available >= reserve + minima[index] ? available - reserve : available;
    bucket.toSorted(rank).some(unit => add(unit, index, balance));
  }

  const candidates = buckets.flatMap((units, bucket) => units.map(unit => ({ unit, bucket })));
  const ranked = candidates.sort((a, b) => rank(a.unit, b.unit));
  for (let pass = 0; pass < 2; pass++) {
    const before = selected.size;
    for (const { unit, bucket } of ranked) add(unit, bucket);
    if (before === selected.size) break;
  }
  if (!timeline.size) return null;
  const pack = () => withTokenEstimate({ ...body, segments: [...timeline.entries()]
    .sort(([a], [b]) => a.index - b.index).map(([, value]) => value.segment) });
  let payload = pack();
  if (payload.estimatedTokens > limit) {
    for (const { unit } of [...ranked].reverse()) {
      if (!selected.delete(unit)) continue;
      const units = timeline.get(unit.row).units.filter(item => item !== unit);
      if (units.length) timeline.set(unit.row, { units, segment: quotedSegment(unit.row, units) });
      else timeline.delete(unit.row);
      if (!timeline.size) return null;
      payload = pack();
      if (payload.estimatedTokens <= limit) break;
    }
    speakers.clear();
    occupiedBuckets.clear();
    for (const { unit, bucket } of ranked) if (selected.has(unit)) {
      occupiedBuckets.add(bucket);
      if (unit.row.segment.speaker) speakers.add(unit.row.segment.speaker);
    }
  }
  return { payload, speakers, occupiedBuckets,
    usedPreferred: Boolean(preferred && [...selected].some(unit => preferred.has(unit.id))) };
}

function semanticBatches(ordered) {
  const batches = [];
  let batch;
  for (const { index, segment, sentences } of ordered) {
    const { startSeconds, endSeconds, speaker, source } = segment;
    const startMs = Math.round(startSeconds * 1000);
    const endMs = Math.round(endSeconds * 1000);
    if (!(startMs < endMs) || !Number.isSafeInteger(endMs)) continue;
    for (const [sentenceIndex, text] of sentences.entries()) {
      if (text.length > 32768) continue;
      const id = 'sentence-' + index + '-' + sentenceIndex;
      const unit = { id, startMs, endMs, text, ...(speaker && { speaker }), ...(source && { source }) };
      if (!batch || batch.segments.length >= COMPRESSOR_BLOCK_SEGMENTS || startMs - batch.startMs >= COMPRESSOR_BLOCK_MS) {
        batch = { startMs, segments: [], demand: 0 };
        batches.push(batch);
      }
      batch.segments.push(unit);
      batch.demand += estimateTranscriptTokens(unit) + 1;
    }
  }
  return batches;
}

function forceTokens(segments) {
  const tokens = new Set(segments.filter(unit => unit.speaker).map(unit => unit.speaker + ':'));
  for (const { text } of segments) {
    for (const literal of protectedLiterals(text)) {
      if (literal.length <= 128) tokens.add(literal);
      if (tokens.size >= 512) break;
    }
    if (tokens.size >= 512) break;
  }
  return [...tokens].slice(0, 512);
}

function protectedLiterals(text) {
  return [...(text.match(PROTECTED_LITERAL) ?? []), ...(text.match(TECHNICAL_LITERAL) ?? [])];
}

function acceptedSuggestions(reply, originals) {
  if (reply?.status !== 'ok' || !Array.isArray(reply.output?.segments) || !reply.output.segments.length) return null;
  const ordered = new Map(originals.map((segment, index) => [segment.id, { segment, index }]));
  let previous = -1;
  const accepted = [];
  for (const unit of reply.output.segments) {
    const match = ordered.get(unit?.id);
    if (!match || match.index <= previous || Object.keys(match.segment).length !== Object.keys(unit).length ||
        !Object.entries(match.segment).every(([key, value]) => Object.hasOwn(unit, key) && unit[key] === value)) return null;
    accepted.push(unit.id);
    previous = match.index;
  }
  return accepted;
}

async function compressorSuggestions(ordered, limit, compress) {
  const batches = semanticBatches(ordered);
  let remainingDemand = batches.reduce((sum, batch) => sum + batch.demand, 0);
  let remainingBudget = Math.min(COMPRESSOR_MAX_UNITS, limit);
  const preferred = new Set();
  for (const { segments, demand } of batches) {
    const targetTokens = Math.floor(remainingBudget * demand / remainingDemand);
    remainingDemand -= demand;
    if (!segments.some(unit => estimateTranscriptTokens([unit]) <= targetTokens)) continue;
    const input = { textType: 'transcript', targetTokens, segments, forceTokens: forceTokens(segments) };
    const answer = await compress(input);
    const reply = answer?.response ?? answer;
    if (reply?.status === 'skipped' && reply.reason === 'no_data') continue;
    const suggested = acceptedSuggestions(reply, segments);
    if (!suggested) return null;
    remainingBudget -= targetTokens;
    for (const id of suggested) preferred.add(id);
  }
  return preferred;
}

export function pageTranscriptRange(archived, {
  archiveId, startSeconds, endSeconds, shortTokenLimit, maxTokens = shortTokenLimit ?? DEFAULT_LOOKUP_UNITS,
  offset = 0, textOffset = 0, jobId, admit, clip = false,
} = {}) {
  if (!Number.isFinite(startSeconds) || startSeconds < 0 || !Number.isFinite(endSeconds) ||
      endSeconds <= startSeconds || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(textOffset) || textOffset < 0) {
    throw new RangeError('Invalid transcript time range or pagination');
  }
  if (archived.status !== 'ready') return { status: archived.status, reason: archived.reason };
  const matches = archived.segments.filter(segment =>
    segment.startSeconds < endSeconds && (segment.endSeconds > startSeconds || segment.startSeconds === startSeconds))
    .map(segment => publicSegment(clip ? { ...segment, startSeconds: Math.max(startSeconds, segment.startSeconds),
      endSeconds: Math.min(endSeconds, segment.endSeconds) } : segment));
  if (offset > matches.length || (textOffset && textOffset >= (matches[offset]?.text.length ?? 0)) ||
      (textOffset && GRAPHEME_SEGMENTER.segment(matches[offset].text).containing(textOffset)?.index !== textOffset)) {
    throw new RangeError('Invalid transcript offset');
  }
  const limit = Math.min(shortTokenLimit ?? Infinity, maxTokens);
  const page = {
    jobId, status: 'ready', archiveId, source: archived.source, language: archived.language, startSeconds, endSeconds,
    offset, textOffset, segments: [], nextOffset: null, nextTextOffset: null,
  };
  for (let index = offset; index < matches.length; index++) {
    const segment = matches[index];
    const from = index === offset ? textOffset : 0;
    const remaining = segment.text.slice(from);
    const candidate = { ...segment, text: remaining, ...(from && { textOffset: from }) };
    const nextOffset = index + 1 < matches.length ? index + 1 : null;
    const complete = withTokenEstimate({ ...page, segments: [...page.segments, candidate], nextOffset });
    if (complete.estimatedTokens <= limit && (!admit || admit(complete))) {
      Object.assign(page, complete);
      continue;
    }
    if (page.segments.length) return page;
    const fragment = text => withTokenEstimate({
      ...page, segments: [{ ...candidate, text, textOffset: from }], nextOffset: index, nextTextOffset: from + text.length,
    });
    const text = longestPrefix(remaining, text => {
      const result = fragment(text);
      return !admit || admit(result) ? result.estimatedTokens : Infinity;
    }, limit);
    return text ? fragment(text) : { status: 'unavailable', reason: 'transcript_lookup_budget' };
  }
  return withTokenEstimate(page);
}

export function createTranscriptDelivery({ archiveDirectory }) {
  if (typeof archiveDirectory !== 'string' || !archiveDirectory) {
    throw new TypeError('Invalid transcript archive directory');
  }
  const rawByArchive = new WeakMap();

  function plannedDelivery(archived, { availableTokens = Infinity, jobId } = {}) {
    const base = { jobId, ...transcriptFields(archived), segments: [], nextOffset: null };
    if (base.status !== 'ready') return { payload: { ...base, delivery: 'none' } };
    const { segments } = archived;
    const envelope = { ...base, sourceSegmentCount: segments.length, tokenCountMethod: 'estimated' };
    let raw = rawByArchive.get(archived);
    if (!raw || raw.payload.jobId !== jobId) {
      const payload = withTokenEstimate({ ...envelope, delivery: 'raw_only', segments });
      raw = { payload };
      rawByArchive.set(archived, raw);
    }
    if (raw.payload.estimatedTokens <= availableTokens) return raw;
    raw.ordered ??= sentenceRows(segments);
    const limit = Number.isFinite(availableTokens) ? Math.max(0, Math.floor(availableTokens)) : 0;
    const local = compactTranscript(envelope, raw.ordered, limit);
    return {
      payload: local?.payload ?? { ...envelope, delivery: 'deferred', deliveryReason: 'transcript_budget' },
      envelope, ordered: raw.ordered, limit, local,
    };
  }

  function deliverForBudget(archived, options) {
    return plannedDelivery(archived, options).payload;
  }

  return {
    async archive(archiveId, speech, { signal } = {}) {
      signal?.throwIfAborted();
      const raw = archiveSnapshot(speech?.rawTranscript ?? speech);
      const fused = archiveSnapshot(speech?.fusedTranscript ?? speech,
        { markSource: Boolean(speech?.rawTranscript || speech?.fusedTranscript) });
      const archived = publicTranscript(fused);
      if (raw.status !== 'ready' && fused.status !== 'ready') return archived;
      const filename = archiveFilename(archiveDirectory, archiveId);
      try {
        await mkdir(archiveDirectory, { recursive: true, mode: 0o700 });
        await storeTranscript(filename, { rawTranscript: raw, fusedTranscript: fused }, signal);
        return { ...archived, archiveId, archiveStatus: 'saved' };
      } catch {
        signal?.throwIfAborted();
        return { ...archived, archiveStatus: 'failed', archiveReason: 'transcript_archive_failed' };
      }
    },

    async readRawTranscript(archiveId) {
      return readArchivedTranscript(archiveFilename(archiveDirectory, archiveId), 'rawTranscript');
    },

    deliver: deliverForBudget,
    deliverForBudget,

    async deliverWithCompressor(archived, { compress, ...options } = {}) {
      const { payload, envelope, ordered, limit, local } = plannedDelivery(archived, options);
      if (!local || !compress) return payload;
      try {
        const overhead = estimateTranscriptTokens({ ...envelope, delivery: 'compressed',
          compressionMethod: 'semantic_complete_sentences', estimatedTokens: limit });
        const preferred = await compressorSuggestions(ordered, Math.max(0, limit - overhead), compress);
        if (!preferred?.size) return payload;
        const improved = compactTranscript(envelope, ordered, limit, preferred);
        if (improved?.usedPreferred && [...local.occupiedBuckets].every(bucket => improved.occupiedBuckets.has(bucket)) &&
            [...local.speakers].every(speaker => improved.speakers.has(speaker))) return improved.payload;
      } catch {
        // Keep the same deterministic plan when the shared compressor fails or times out.
      }
      return payload;
    },

    async readRange(archiveId, {
      startSeconds, endSeconds, shortTokenLimit, maxTokens = shortTokenLimit ?? DEFAULT_LOOKUP_UNITS,
      offset = 0, textOffset = 0, jobId,
    } = {}) {
      const filename = archiveFilename(archiveDirectory, archiveId);
      const archived = await readArchivedTranscript(filename, 'fusedTranscript');
      return pageTranscriptRange(archived, { archiveId, startSeconds, endSeconds, shortTokenLimit, maxTokens, offset, textOffset, jobId });
    },
  };
}
