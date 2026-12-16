import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const identity = /^[A-Za-z0-9_-]{1,80}(?![\s\S])/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const errorText = /\b(?:error|fatal|exception|traceback|failed|panic|warning)\b|错误|异常|报错|失败/iu;
const signature = /^\s*(?:(?:export\s+)?(?:async\s+)?(?:def|function|class|interface|struct)\s+\w+|(?:const|let|var)\s+\w+\s*=)/u;
const protectedLiteral = /\p{Nd}+(?:[.,:]\p{Nd}+)*|\b[A-Za-z][A-Za-z0-9]*(?:[_.$][A-Za-z0-9_.$]+)+\b|\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+\b|\b[A-Z][A-Z0-9_]{2,}\b/gu;

function milliseconds(number) {
  return Number.isSafeInteger(number) && number >= 0;
}

function interval(startMs, endMs) {
  return milliseconds(startMs) && milliseconds(endMs) && startMs < endMs;
}

function box(value) {
  return Array.isArray(value) && value.length === 4 &&
    value.every(coordinate => Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1) &&
    value[0] < value[2] && value[1] < value[3] ? [...value] : undefined;
}

function confidence(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function normalizeItems(items) {
  const seen = new Set();
  const normalized = [];
  for (const [index, row] of items.entries()) {
    if (!row || typeof row.text !== 'string' || !row.text.trim() ||
        !milliseconds(row.ptsMs) || !interval(row.startMs, row.endMs)) continue;
    const itemId = row.itemId ?? row.id ?? `line-${index}`;
    if (typeof itemId !== 'string' || !identity.test(itemId) || seen.has(itemId)) throw new Error('Invalid or duplicate OCR item ID.');
    seen.add(itemId);
    const observations = (row.observations ?? []).filter(observation => observation &&
      typeof observation.frameId === 'string' && identity.test(observation.frameId) && milliseconds(observation.ptsMs))
      .map(observation => {
        const coordinates = box(observation.box), score = confidence(observation.score);
        return { frameId: observation.frameId, ptsMs: observation.ptsMs,
          ...(coordinates && { box: coordinates }), ...(score !== undefined && { score }),
          ...(interval(observation.startMs, observation.endMs) && { startMs: observation.startMs, endMs: observation.endMs }),
          ...(observation.kind === 'observed' && { kind: 'observed' }),
          ...((observation.inferred === true || observation.kind === 'inferred') && { inferred: true }),
        };
      }).sort((a, b) => a.ptsMs - b.ptsMs);
    const inferredRanges = (row.inferredRanges ?? []).filter(range => range && interval(range.startMs, range.endMs))
      .map(({ startMs, endMs, frameId }) => ({ startMs, endMs, kind: 'inferred',
        ...(typeof frameId === 'string' && identity.test(frameId) && { frameId }) }));
    const frameIds = [...new Set([...(row.frameIds ?? []), ...observations.map(item => item.frameId)])]
      .filter(frameId => typeof frameId === 'string' && identity.test(frameId));
    const coordinates = box(row.box), score = confidence(row.score);
    normalized.push({ itemId, ptsMs: row.ptsMs, startMs: row.startMs, endMs: row.endMs, text: row.text,
      ...(coordinates && { box: coordinates }), ...(score !== undefined && { score }), frameIds, observations,
      ...(inferredRanges.length && { inferredRanges }),
      ...(typeof row.kind === 'string' && identity.test(row.kind) && { kind: row.kind }),
    });
  }
  // OCR already orders the boxes within each frame by their reading rows.
  return normalized.sort((a, b) => a.startMs - b.startMs || a.ptsMs - b.ptsMs);
}

function itemIntervals(item, index) {
  const intervals = [{ startMs: item.startMs, endMs: item.endMs, ptsMs: item.ptsMs }];
  function observePoint(ptsMs) {
    if (ptsMs < Number.MAX_SAFE_INTEGER) intervals.push({ startMs: ptsMs, endMs: ptsMs + 1, ptsMs });
  }
  if (item.ptsMs < item.startMs || item.ptsMs >= item.endMs) observePoint(item.ptsMs);
  for (const observation of item.observations) {
    if (observation.inferred) continue;
    if (interval(observation.startMs, observation.endMs)) intervals.push(observation);
    if (!(observation.startMs <= observation.ptsMs && observation.ptsMs < observation.endMs)) observePoint(observation.ptsMs);
  }
  for (const range of item.inferredRanges ?? []) intervals.push({ ...range, ptsMs: item.ptsMs });
  intervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const union = [];
  for (const { startMs, endMs, ptsMs } of intervals) {
    const previous = union.at(-1);
    if (previous && startMs <= previous.endMs) previous.endMs = Math.max(previous.endMs, endMs);
    else union.push({ index, startMs, endMs, ptsMs });
  }
  return union;
}

async function publish(filename, value) {
  const serialized = JSON.stringify(value);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600, flush: true });
    await link(temporary, filename);
  } catch (error) {
    if (error.code !== 'EEXIST' || await readFile(filename, 'utf8') !== serialized) throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function firstAfter(values, bound) {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (values[mid] <= bound) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function matchingIntervals(archive, startMs, endMs) {
  const matches = new Map();
  for (let index = firstAfter(archive.prefixEndMs, startMs); index < archive.intervals.length; index++) {
    const span = archive.intervals[index];
    if (span.startMs >= endMs) break;
    if (span.endMs > startMs && !matches.has(span.index)) matches.set(span.index, span);
  }
  return [...matches.values()];
}

function visibleItem({ itemId, ptsMs, startMs, endMs, text, box: coordinates }) {
  return { itemId, ptsMs, startMs, endMs, text, ...(coordinates && { box: coordinates }) };
}

function fits(payload, maxUnits, maxBytes, admit) {
  const serialized = JSON.stringify(payload);
  return Buffer.byteLength(serialized) <= maxBytes && estimateTranscriptTokens(serialized) <= maxUnits &&
    (!admit || admit(payload));
}

function makeCursor(archiveId, startMs, endMs, index, glyph) {
  return Buffer.from(JSON.stringify([archiveId, startMs, endMs, index, glyph])).toString('base64url');
}

function parseCursor(cursor, archiveId, startMs, endMs) {
  try {
    if (typeof cursor !== 'string' || !/^[A-Za-z\d_-]{1,512}$/u.test(cursor)) throw new Error();
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(decoded) || decoded.length !== 5) throw new Error();
    const [id, start, end, index, glyph] = decoded;
    if (id !== archiveId || start !== startMs || end !== endMs || !milliseconds(index) || !milliseconds(glyph)) {
      throw new Error();
    }
    return { index, glyph };
  } catch {
    throw new RangeError('Invalid OCR range cursor.');
  }
}

export function prepareOcrArchive(archiveId, jobId, items) {
  const content = normalizeItems(items);
  const intervals = content.flatMap(itemIntervals).sort((a, b) => a.startMs - b.startMs || a.index - b.index);
  let through = 0;
  const prefixEndMs = intervals.map(item => through = Math.max(through, item.endMs));
  return { version: 1, archiveId, jobId, items: content, intervals, prefixEndMs };
}

export function pageOcrRange(archive, { startMs, endMs, cursor, maxUnits = Infinity, maxBytes = Infinity,
  maxItems = 64, admit, clip = false }) {
  const { archiveId } = archive;
  const matches = matchingIntervals(archive, startMs, endMs);
  const offset = cursor == null
    ? { index: 0, glyph: 0 }
    : parseCursor(cursor, archiveId, startMs, endMs);
  if (cursor != null && !matches[offset.index]) throw new RangeError('Invalid OCR range cursor.');

  const selected = [];
  const base = { status: 'ready', archiveId, startMs, endMs };
  const page = (items, index, glyph = 0) => ({
    ...base, items, nextCursor: index < matches.length ? makeCursor(archiveId, startMs, endMs, index, glyph) : null,
  });
  const admitPage = reply => fits(reply, maxUnits, maxBytes, admit);
  for (let index = offset.index; index < matches.length && selected.length < maxItems; index++) {
    const { index: itemIndex, ...span } = matches[index];
    const item = visibleItem({ ...archive.items[itemIndex], ...span, ...(clip && {
      startMs: Math.max(startMs, span.startMs), endMs: Math.min(endMs, span.endMs),
      ptsMs: span.ptsMs >= startMs && span.ptsMs < endMs ? span.ptsMs : undefined,
    }) });
    const from = index === offset.index ? offset.glyph : 0;
    const parts = from ? [...graphemes.segment(item.text)] : undefined;
    if (from && from >= parts.length) throw new RangeError('Invalid OCR range cursor.');
    const suffix = from ? { ...item, text: item.text.slice(parts[from].index), textOffset: from } : item;
    const next = index + 1;
    const complete = page([...selected, suffix], next);
    if (admitPage(complete)) {
      selected.push(suffix);
      if (next === matches.length || selected.length === maxItems) return complete;
      continue;
    }
    if (selected.length) return page(selected, index, from);

    const letters = parts ?? [...graphemes.segment(item.text)];
    let lo = from + 1, hi = letters.length - 1, best;
    while (lo <= hi) {
      const through = Math.floor((lo + hi) / 2);
      const text = item.text.slice(letters[from].index, letters[through].index);
      const partial = page([{ ...item, text, textOffset: from }], index, through);
      if (admitPage(partial)) { best = partial; lo = through + 1; }
      else hi = through - 1;
    }
    if (best) return best;
    const unavailable = { ...base, status: 'budget_exceeded', items: [], nextCursor: null };
    return admitPage(unavailable) ? unavailable : undefined;
  }
  const empty = page([], matches.length);
  return admitPage(empty) ? empty : undefined;
}

export function createOcrDelivery({ archiveDirectory } = {}) {
  if (typeof archiveDirectory !== 'string' || !archiveDirectory) throw new TypeError('Missing OCR archive directory.');
  const filename = id => join(archiveDirectory, `${id}.json`);

  async function load({ archiveId, jobId, conversation }) {
    if (typeof archiveId !== 'string' || !identity.test(archiveId) || typeof jobId !== 'string' ||
        !identity.test(jobId) || typeof conversation !== 'string' || !conversation) return undefined;
    try {
      const record = JSON.parse(await readFile(filename(archiveId), 'utf8'));
      if (record.version !== 1 || record.archiveId !== archiveId || record.jobId !== jobId ||
          record.conversation !== conversation || !Array.isArray(record.items) ||
          !Array.isArray(record.intervals) || !Array.isArray(record.prefixEndMs) ||
          record.prefixEndMs.length !== record.intervals.length) return undefined;
      const { conversation: _private, ...archive } = record;
      return freeze(archive);
    } catch {
      return undefined;
    }
  }

  return {
    async archive({ jobId, conversation, items, archiveId = jobId }) {
      if (typeof archiveId !== 'string' || !identity.test(archiveId) || typeof jobId !== 'string' ||
          !identity.test(jobId) || typeof conversation !== 'string' || !conversation || !Array.isArray(items)) {
        throw new TypeError('Invalid OCR archive identity.');
      }
      const record = prepareOcrArchive(archiveId, jobId, items);
      if (!record.items.length) return undefined;
      await mkdir(archiveDirectory, { recursive: true, mode: 0o700 });
      await publish(filename(archiveId), { ...record, conversation });
      return freeze(record);
    },

    load,

    async remove(identity) {
      const archive = await load(identity);
      if (!archive) return false;
      return unlink(filename(archive.archiveId)).then(() => true, () => false);
    },

    async query({ archiveId, jobId, conversation, startMs, endMs, cursor, maxUnits = Infinity,
      maxBytes = Infinity, maxItems = 64, admit }) {
      if (!milliseconds(startMs) || !milliseconds(endMs) || endMs <= startMs ||
          !Number.isSafeInteger(maxItems) || maxItems <= 0) throw new RangeError('Invalid OCR time range.');
      const archive = await load({ archiveId, jobId, conversation });
      if (!archive) return undefined;
      return pageOcrRange(archive, { startMs, endMs, cursor, maxUnits, maxBytes, maxItems, admit });
    },
  };
}

export function matchingOcrItems(archive, ptsMs) {
  if (!archive?.items || !milliseconds(ptsMs)) return [];
  const candidates = archive.intervals ? matchingIntervals(archive, ptsMs, ptsMs + 1).map(({ index }) => archive.items[index]) : archive.items;
  return candidates.filter(item => item.ptsMs === ptsMs || item.startMs <= ptsMs && ptsMs < item.endMs ||
    item.observations?.some(point => !point.inferred && (point.ptsMs === ptsMs ||
      point.startMs <= ptsMs && ptsMs < point.endMs))).map(visibleItem);
}

function rankedItems(items) {
  const count = Math.min(12, items.length);
  const first = items[0].startMs;
  const span = items.at(-1).startMs - first + 1;
  const seen = new Set();
  const priorNumbers = new Map();
  const groups = Array.from({ length: count }, () => []);
  for (const [index, item] of items.entries()) {
    const text = item.text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const key = text.replace(/\p{Nd}+(?:[.,:]\p{Nd}+)*/gu, '#');
    const numbers = text.match(/\p{Nd}+(?:[.,:]\p{Nd}+)*/gu)?.join(' ') ?? '';
    const changed = numbers && priorNumbers.has(key) && priorNumbers.get(key) !== numbers;
    priorNumbers.set(key, numbers);
    const glyphs = [...graphemes.segment(text)];
    const added = glyphs.reduce((total, { segment }) => total + Number(!seen.has(segment) && /\S/u.test(segment)), 0);
    for (const { segment } of glyphs) seen.add(segment);
    const score = (changed || errorText.test(text) ? 2 : 0) +
      (item.kind === 'title' || signature.test(text) ? 1 : 0) + added / Math.max(1, glyphs.length);
    groups[Math.floor((item.startMs - first) * count / span)].push({ item, index, score });
  }
  const compare = (a, b) => b.score - a.score || a.index - b.index;
  for (const candidates of groups) candidates.sort(compare);
  const byScore = groups.flat().sort(compare);
  return { groups, byScore };
}

function completeCompression(items, { archiveId, maxUnits, maxBytes, admit }) {
  const empty = { archiveId, items: [], delivery: 'compact' };
  const { groups, byScore } = rankedItems(items);
  const selected = new Map();
  let usedUnits = estimateTranscriptTokens(empty);
  let usedBytes = Buffer.byteLength(JSON.stringify(empty));
  function available(candidate) {
    const item = visibleItem(candidate.item);
    const serialized = JSON.stringify(item);
    // JSON array separators keep the item's measured token runs independent.
    const units = estimateTranscriptTokens(serialized) + Number(selected.size > 0);
    const bytes = Buffer.byteLength(serialized) + Number(selected.size > 0);
    if (usedUnits + units > maxUnits || usedBytes + bytes > maxBytes || selected.has(candidate.index)) return false;
    selected.set(candidate.index, item);
    usedUnits += units;
    usedBytes += bytes;
    return true;
  }
  for (const candidates of groups) candidates.some(available);
  for (const candidate of byScore) available(candidate);
  function result() {
    return { ...empty, items: [...selected.entries()].sort(([a], [b]) => a - b).map(([, item]) => item) };
  }
  let payload = result();
  for (let i = byScore.length - 1; selected.size && !fits(payload, maxUnits, maxBytes, admit) && i >= 0; i--) {
    if (selected.delete(byScore[i].index)) payload = result();
  }
  return payload.items.length && fits(payload, maxUnits, maxBytes, admit) ? payload : undefined;
}

export async function deliverOcr(archive, { maxUnits = Infinity, maxBytes = Infinity, excludeItemIds = [],
  compress, admit } = {}) {
  if (!archive?.items?.length || maxUnits <= 0 || maxBytes <= 0) return undefined;
  const { archiveId } = archive;
  const excluded = new Set(excludeItemIds);
  const items = archive.items.filter(item => !excluded.has(item.itemId));
  if (!items.length) return undefined;
  const accepted = payload => fits(payload, maxUnits, maxBytes, admit);
  const intact = { archiveId, items: items.map(visibleItem), delivery: 'full' };
  if (accepted(intact)) return intact;
  const reference = { archiveId, items: [], delivery: 'reference' };
  if (!accepted(reference)) return undefined;

  if (compress && Number.isFinite(maxUnits)) {
    const originals = items.map(({ itemId, startMs, endMs, text }) => ({ id: itemId, startMs, endMs, text, source: 'ocr' }));
    const forceTokens = [...new Set(items.flatMap(item => item.text.match(protectedLiteral) ?? []))]
      .filter(token => token.length <= 128).slice(0, 512);
    try {
      const overhead = estimateTranscriptTokens({ archiveId, items: [], delivery: 'compact' });
      const metadata = items.reduce((total, item, index) => total + Math.max(0,
        estimateTranscriptTokens(visibleItem(item)) - estimateTranscriptTokens(originals[index])), 0);
      const targetTokens = Math.min(2_000_000, Math.floor(maxUnits - overhead - metadata));
      const answer = targetTokens > 0 && await compress({ textType: 'ocr', targetTokens,
        segments: originals, ...(forceTokens.length && { forceTokens }) });
      const reply = answer?.response ?? answer;
      const proposed = (reply?.status === 'ok' ? reply.output : reply)?.segments;
      if (Array.isArray(proposed) && proposed.length) {
        const positions = new Map(originals.map((segment, index) => [segment.id, index]));
        let prior = -1;
        const faithful = proposed.every(segment => {
          const index = positions.get(segment?.id);
          if (!(index > prior)) return false;
          prior = index;
          const original = originals[index];
          return Object.keys(segment).length === Object.keys(original).length &&
            Object.entries(original).every(([key, value]) => segment[key] === value);
        });
        if (faithful) {
          const candidate = { archiveId, items: proposed.map(segment => visibleItem(items[positions.get(segment.id)])),
            delivery: 'compact' };
          if (accepted(candidate)) return candidate;
        }
      }
    } catch {
      // An optional compressor can fail independently of the stored OCR evidence.
    }
  }
  return completeCompression(items, { archiveId, maxUnits, maxBytes, admit }) ?? reference;
}
