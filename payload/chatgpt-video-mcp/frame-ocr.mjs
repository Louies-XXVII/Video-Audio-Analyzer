import { randomUUID } from 'node:crypto';
import { mediaInterruption } from './frame-evidence-output.mjs';
import { ocrProbeLimits } from './engine-adapter.mjs';
import { createLocalEngineAdapter } from './engine-adapter.mjs';

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const punctuationOnly = /^[\p{P}\p{S}\s]+$/u;
const logPrefix = /^\s*\[?(?:(?:\d{4}-\d{2}-\d{2})[T ]+)?\d{1,2}:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s*/u;
const logLabel = /(?:^|[\s[])\b(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\b/u;
const errorText = /\b(?:error|warning|exception|traceback|fatal|failed)\b|报错|异常|失败/iu;
const codeText = /(?:\b(?:const|let|var|function|def|class|import|return|SELECT|CREATE)\s+[\w$]|\b[\w$.]+\([^)]*\)|(?:===?|!==?|=>|::|\+\+|\*\*|&&|\|\|)|\b[\w$.]+\s*=[^=]|[{}<>]\s*;|[A-Za-z]+_[A-Za-z0-9_]+)/u;
const personName = /\b(?:[A-Z][a-z]+\s+){1,3}[A-Z][a-z]+\b/gu;
const quantities = /[+−-]?\d+(?:[.,:]\d+)*(?:\s?(?:%|‰|°[CF]|[A-Za-zµμ]+|[个元秒分帧米]))?/gu;
const negatives = /\b(?:not|no|never|none|without|cannot|can't|won't|don't|doesn't|isn't|neither|nor)\b|[不没未无非勿莫]/giu;
const noProtectedWords = '[[],[],[]]';
const skipped = (reason, probeCount = 0) => ({ status: 'skipped', reason, items: [], ocrInformation: 0,
  probeCount, recognitionCount: 0 });

function finiteUnit(value) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function countGlyphs(text) {
  let count = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) if (/[\p{L}\p{N}\p{S}]/u.test(segment)) count++;
  return count;
}

function enabled({ settings, hasVideo, analysisScope, signal }) {
  return !signal?.aborted && hasVideo !== false && analysisScope !== 'audio' && settings?.ocrEngine !== 'off' &&
    settings?.ocrMaxTextSharePercent !== 0;
}

function timeFrames(frames, durationMs) {
  const result = [];
  const times = new Set(), ids = new Set();
  for (const frame of frames ?? []) {
    const { ptsMs, frameId } = frame;
    if (!Number.isSafeInteger(ptsMs) || ptsMs < 0 || ptsMs >= durationMs ||
        !/^[A-Za-z0-9_-]{1,80}$/u.test(frameId ?? '') || ids.has(frameId) || times.has(ptsMs)) continue;
    ids.add(frameId);
    times.add(ptsMs);
    const startMs = Math.min(ptsMs, Math.max(0, Number.isSafeInteger(frame.startMs) ? frame.startMs : ptsMs));
    const endMs = Math.max(ptsMs + 1, Math.min(durationMs, Number.isSafeInteger(frame.endMs) ? frame.endMs : ptsMs + 1));
    result.push({ ...frame, startMs, endMs });
  }
  return result.sort((left, right) => left.ptsMs - right.ptsMs);
}

export function selectOcrProbeFrames(frames, durationSeconds) {
  const count = Math.min(frames.length, Math.max(3, Math.min(5, Math.ceil(durationSeconds / 120))));
  if (count === frames.length) return frames;
  const first = frames[0], last = frames.at(-1);
  const selected = new Set([first, last]);
  for (let step = 1; step < count - 1; step++) {
    const target = first.ptsMs + (last.ptsMs - first.ptsMs) * step / (count - 1);
    let nearest;
    for (const frame of frames) {
      if (!selected.has(frame) && (!nearest || Math.abs(frame.ptsMs - target) < Math.abs(nearest.ptsMs - target))) nearest = frame;
    }
    selected.add(nearest);
  }
  return [...selected].sort((left, right) => left.ptsMs - right.ptsMs);
}

function logClean(text) {
  return text.replace(logPrefix, '').replace(/\b(?:seq(?:uence)?|pid|tid)\s*[:=#]?\s*\d+\b/giu, '').trim();
}

function naturalKey(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim();
}

function speechKey(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '');
}

function protectedWords(text) {
  const normalized = text.normalize('NFKC');
  return JSON.stringify([normalized.match(quantities) ?? [], normalized.toLowerCase().match(negatives) ?? [],
    normalized.match(personName) ?? []]);
}

function editSimilarity(left, right, cutoff) {
  if (left === right) return 1;
  const a = [...left], b = [...right];
  const length = Math.max(a.length, b.length);
  const allowed = Math.floor((1 - cutoff) * length + 1e-8);
  // Long artifacts only match exact keys. Fuzzy matching long evidence risks erasing distinctive content.
  if (!length || length > 256 || Math.abs(a.length - b.length) > allowed) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = Array(b.length + 1).fill(Infinity);
    next[0] = i;
    const from = Math.max(1, i - allowed), to = Math.min(b.length, i + allowed);
    for (let j = from; j <= to; j++) {
      next[j] = Math.min(previous[j] + 1, next[j - 1] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
    }
    previous = next;
  }
  return Math.max(0, 1 - previous[b.length] / length);
}

function iou(a, b) {
  const intersection = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return intersection / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - intersection);
}

function validLine(line) {
  return typeof line?.text === 'string' && line.text.trim() && Array.isArray(line.box) && line.box.length === 4 &&
    line.box.every(value => Number.isFinite(value) && value >= 0 && value <= 1) &&
    line.box[0] < line.box[2] && line.box[1] < line.box[3] && Number.isFinite(line.score) &&
    line.score >= 0.78 && line.score <= 1 && !/^[\s\p{C}\ufffd]+$/u.test(line.text);
}

function sameRow(left, right) {
  const [, top, , bottom] = left.box;
  const [, otherTop, , otherBottom] = right.box;
  const vertical = Math.min(bottom, otherBottom) - Math.max(top, otherTop);
  return vertical > Math.min(bottom - top, otherBottom - otherTop) * 0.55;
}

function columnGap(a, b) {
  return Math.max(a.box[0] - b.box[2], b.box[0] - a.box[2]);
}

function readingOrder(lines) {
  const rows = [];
  for (const line of lines.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0])) {
    const row = rows.at(-1);
    if (row && sameRow(row[0], line)) row.push(line);
    else rows.push([line]);
  }
  return rows.flatMap(row => row.sort((a, b) => a.box[0] - b.box[0]));
}

function materialRows(lines) {
  return lines.flatMap(line => {
    if (!punctuationOnly.test(line.text)) return [line];
    if (!/^[+−=<>*/%^&|~!?:-]{1,5}$/u.test(line.text.trim())) return [];
    const adjacent = lines.some(other => other !== line && sameRow(line, other) && columnGap(line, other) >= 0 &&
      columnGap(line, other) <= 0.08 &&
      (['code', 'table'].includes(other.kind) || codeText.test(other.text)));
    return adjacent ? [{ ...line, kind: 'code' }] : [];
  });
}

function lineKind(line, frameLines) {
  if (['caption', 'code', 'table', 'title', 'chart', 'name', 'log'].includes(line.kind)) return line.kind;
  const { text, box } = line;
  if (logPrefix.test(text) || logLabel.test(text)) return 'log';
  if (codeText.test(text)) return 'code';
  if (box[1] >= 0.65 && (/^\s*[-–]\s/u.test(text) || /^[A-Z][A-Z\d /&'-]+$/u.test(text.trim())) &&
      !frameLines.some(other => other !== line && sameRow(line, other) && columnGap(line, other) >= 0.085)) return undefined;
  if (/(?:^\s*[•●▪■►]|^\s*[-–]\s|\t|\|.+\|)/u.test(text)) return 'table';
  if (/^\s*(?:[A-Z][a-z]+\s+){1,3}[A-Z][a-z]+\s*$/u.test(text) ||
      /^\s*(?:name|speaker|host|嘉宾|讲者|主持人|姓名)\s*[:：]/iu.test(text)) return 'name';
  if (frameLines.some(other => line !== other && sameRow(line, other) && columnGap(line, other) >= 0.085)) return 'table';
  if (/^\s*[+−-]?\d+(?:[.,]\d+)*(?:\s*[a-z%‰°µ]+)?\s*$/iu.test(text)) return 'chart';
  if (box[1] < 0.26 || /^[A-Z][A-Z\d /&-]+$/u.test(text.trim())) return 'title';
  return undefined;
}

function normalizedLine(line, frameLines) {
  const kind = lineKind(line, frameLines);
  const compare = (kind === 'log' ? logClean(line.text) : line.text).normalize('NFKC');
  const key = ['code', 'log', 'table'].includes(kind) ? compare.replace(/\s+/gu, ' ').trim() : naturalKey(compare);
  return { ...line, kind, key, protection: kind === 'code' ? key : protectedWords(compare), glyphs: countGlyphs(compare) ||
    (kind === 'code' && punctuationOnly.test(compare) ? compare.length : 0) };
}

function sameText(a, b) {
  return a.protection === b.protection && editSimilarity(a.key, b.key, 0.92) >= 0.92;
}

function fixedPosition(line) {
  const [l, top, r, bottom] = line.box;
  const side = r <= 0.12 || l >= 0.88;
  const rim = bottom <= 0.12 || top >= 0.88;
  const small = (r - l) * (bottom - top) < 0.02;
  // Small corner markers and narrow perimeter menus qualify; interior titles do not.
  return (small && (l <= 0.12 || r >= 0.88) && (top <= 0.12 || bottom >= 0.88)) ||
    ((side || (rim && r - l <= 0.26)) && (!line.kind || line.kind === 'title') && line.glyphs <= 32);
}

function isDecoration(line, frames) {
  if (!fixedPosition(line) || frames.length < 2) return false;
  const threshold = Math.max(2, Math.ceil(frames.length * 0.8));
  let matched = 0;
  for (const frame of frames) {
    if (frame.lines.some(other => iou(line.box, other.box) >= 0.75 && sameText(line, other))) matched++;
    if (matched >= threshold) return true;
  }
  return false;
}

function boundedLcs(a, b) {
  const left = [...a], right = [...b];
  if (left.length > 128 || right.length > 180) return 0;
  let row = Array(right.length + 1).fill(0);
  for (const ch of left) {
    const next = [0];
    for (let i = 1; i <= right.length; i++) next.push(ch === right[i - 1] ? row[i - 1] + 1 : Math.max(next[i - 1], row[i]));
    row = next;
  }
  return row.at(-1) / Math.max(1, left.length);
}

function containsUnambiguousPhrase(speech, key) {
  const text = speech.normalize('NFKC');
  if (text.length > 4096 || text.match(negatives)) return false;
  const starts = [], ends = [];
  let searchKey = '';
  let index = 0;
  for (const value of text) {
    if (!/[\p{P}\s]/u.test(value)) {
      const folded = value.toLowerCase();
      searchKey += folded;
      for (let unit = 0; unit < folded.length; unit++) {
        starts.push(index);
        ends.push(index + value.length);
      }
    }
    index += value.length;
  }
  const isLatinWordChar = value => /[A-Za-z0-9_]/u.test(value ?? '');
  for (let at = searchKey.indexOf(key); at >= 0; at = searchKey.indexOf(key, at + 1)) {
    const from = starts[at], to = ends[at + key.length - 1];
    if (isLatinWordChar(text[from - 1]) && isLatinWordChar(text[from]) ||
        isLatinWordChar(text[to - 1]) && isLatinWordChar(text[to])) continue;
    if (protectedWords(text.slice(from, to)) === noProtectedWords) return true;
  }
  return false;
}

function spokenLine(text, speech) {
  const key = speechKey(text);
  if (!key) return false;
  const lineProtection = protectedWords(text);
  const candidate = speechKey(speech);
  // Exact matching on graphemes after natural punctuation folding does not allow
  // a different sign, decimal value, name or negation to claim a match.
  if (candidate === key) return lineProtection === protectedWords(speech);
  if (countGlyphs(text) < 6) return false;
  for (const phrase of speech.split(/[.!?。！？;；\n]+/u)) {
    if (!phrase.trim() || lineProtection !== protectedWords(phrase)) continue;
    const compare = speechKey(phrase);
    if (compare === key || (editSimilarity(key, compare, 0.85) >= 0.85 && boundedLcs(key, compare) >= 0.92)) return true;
  }
  if (lineProtection === noProtectedWords && candidate.includes(key) && containsUnambiguousPhrase(speech, key)) return true;
  if (lineProtection !== protectedWords(speech)) return false;
  return editSimilarity(key, candidate, 0.85) >= 0.85 && boundedLcs(key, candidate) >= 0.92;
}

function transcriptNearby(transcript) {
  const sorted = (Array.isArray(transcript) ? transcript : transcript?.segments ?? []).flatMap(segment => {
    const start = segment.startMs ?? Math.round(segment.startSeconds * 1000);
    const end = segment.endMs ?? Math.round(segment.endSeconds * 1000);
    return typeof segment.text === 'string' && segment.text.trim() && Number.isFinite(start) && Number.isFinite(end) &&
      end > start ? [{ start, end, text: segment.text }] : [];
  }).sort((a, b) => a.start - b.start);
  let cursor = 0;
  return frame => {
    const start = frame.ptsMs - 600, end = frame.ptsMs + 600;
    if (frame.endMs <= start || frame.startMs >= end) return [];
    while (cursor < sorted.length && sorted[cursor].end <= start) cursor++;
    const texts = [];
    for (let i = cursor; i < sorted.length && sorted[i].start < end; i++) {
      if (sorted[i].end <= start) continue;
      let phrase = '';
      for (let j = i; j < Math.min(sorted.length, i + 3) && sorted[j].start < end; j++) {
        if (sorted[j].end <= start || (j > i && sorted[j].start - sorted[j - 1].end > 600)) break;
        phrase = phrase ? phrase + ' ' + sorted[j].text : sorted[j].text;
        texts.push(phrase);
      }
    }
    return texts;
  };
}

function subtitleLike(line, previous, next) {
  if (line.kind) return line.kind === 'caption';
  const [left, top, right, bottom] = line.box;
  const centered = Math.abs((left + right) / 2 - 0.5) <= 0.20;
  if (!centered || line.glyphs > 90 || bottom - top > 0.16) return false;
  if (top >= 0.65 && right - left >= 0.11) return true;
  if (top < 0.53) return false;
  return [previous, next].some(frame => frame?.lines.some(other => !other.kind &&
    !sameText(line, other) && Math.abs(top - other.box[1]) <= 0.035 && Math.abs(bottom - other.box[3]) <= 0.04));
}

function discardSubtitle(line, speech) {
  if (speech.some(text => spokenLine(line.text, text))) return undefined;
  // Suppress independent subtitle clauses only. Keep original display text for the rest.
  const parts = line.text.match(/[^；;\n]+[；;\n]*|[；;\n]+/gu) ?? [];
  if (parts.length < 2) return line;
  const kept = parts.filter(part => !speech.some(text => spokenLine(part, text)));
  if (kept.length === parts.length) return line;
  const text = kept.join('').trim();
  return text && !punctuationOnly.test(text) ? normalizedLine({ ...line, text }, []) : undefined;
}

function filteredFrames(frames, recognized, transcript) {
  const prepared = frames.map(frame => {
    const lines = materialRows((recognized.get(frame.frameId) ?? []).filter(validLine));
    const unique = [];
    for (const line of lines.map(item => normalizedLine(item, lines)).filter(item => item.glyphs && item.key)) {
      const duplicate = unique.findIndex(other => iou(line.box, other.box) >= 0.75 && sameText(line, other));
      if (duplicate < 0) unique.push(line);
      else if (unique[duplicate].score < line.score) unique[duplicate] = line;
    }
    // Keep rows in stable visual order. The normalized box still records the column.
    return { ...frame, missing: !recognized.has(frame.frameId), lines: readingOrder(unique) };
  });
  const speechAtFrame = transcriptNearby(transcript);
  const observedFrames = prepared.filter(frame => !frame.missing);
  const seenDecorations = new Map();
  const isKnownDecoration = line => {
    if (!fixedPosition(line)) return false;
    const key = JSON.stringify([line.key, line.protection, line.box]);
    if (!seenDecorations.has(key)) seenDecorations.set(key, isDecoration(line, observedFrames));
    return seenDecorations.get(key);
  };
  return prepared.map((frame, index) => {
    const speech = speechAtFrame(frame);
    const lines = frame.lines.flatMap(line => {
      if (isKnownDecoration(line)) return [];
      if (!speech.length || !subtitleLike(line, prepared[index - 1], prepared[index + 1])) return [line];
      const retained = discardSubtitle(line, speech);
      return retained ? [retained] : [];
    });
    const glyphs = lines.reduce((total, line) => total + line.glyphs, 0);
    const confidence = lines.reduce((total, line) => total + line.score * line.glyphs, 0) / Math.max(1, glyphs);
    return { ...frame, lines: confidence + 1e-10 >= 0.84 ? lines : [] };
  });
}

function rollingOverlap(previous, current) {
  for (let count = Math.min(previous.length, current.length); count > 0; count--) {
    const start = previous.length - count;
    if (!current.slice(0, count).every((line, index) => sameText(line, previous[start + index].line) &&
        Math.abs(line.box[0] - previous[start + index].line.box[0]) <= 0.1)) continue;
    if (count >= 2 || (current[0].glyphs >= 12 && (previous[start].line.kind === 'log' || current[0].kind === 'log'))) {
      return count;
    }
  }
  return 0;
}

function canLinkFrames(previous, frame) {
  if (!previous || previous.missing || frame.missing || frame.ptsMs <= previous.ptsMs) return false;
  return previous.sceneId == null || frame.sceneId == null || previous.sceneId === frame.sceneId;
}

function coalesce(frames, durationMs, repeats) {
  const items = [];
  let previous, active = [];
  function observation(frame, line) {
    return { frameId: frame.frameId, ptsMs: frame.ptsMs, box: line.box, score: line.score,
      startMs: frame.startMs, endMs: frame.endMs, kind: 'observed' };
  }
  for (const frame of frames) {
    const linked = canLinkFrames(previous, frame);
    const overlap = linked ? rollingOverlap(active, frame.lines) : 0;
    const used = new Set();
    const next = [];
    for (const [index, line] of frame.lines.entries()) {
      const observed = observation(frame, line);
      const staticMatch = linked && active.find(entry => !used.has(entry) && sameText(line, entry.line) && iou(line.box, entry.line.box) >= 0.60 &&
        (frame.startMs <= entry.item.endMs || (line.kind === 'title' || line.kind === 'log')));
      const rolled = index < overlap ? active[active.length - overlap + index] : undefined;
      const entry = rolled && !used.has(rolled) ? rolled : staticMatch;
      if (entry) {
        used.add(entry);
        const { item } = entry;
        if (frame.startMs <= item.endMs && frame.endMs >= item.startMs) {
          item.startMs = Math.min(item.startMs, frame.startMs);
          item.endMs = Math.max(item.endMs, frame.endMs);
        }
        item.frameIds.push(frame.frameId);
        item.observations.push(observed);
        next.push({ line, item });
        continue;
      }
      const item = { itemId: '', ptsMs: frame.ptsMs, startMs: frame.startMs, endMs: frame.endMs,
        text: line.text, box: line.box, score: line.score, ...(line.kind && { kind: line.kind }),
        frameIds: [frame.frameId], observations: [observed] };
      items.push(item);
      next.push({ line, item });
    }
    previous = frame;
    active = next;
  }
  return items.sort((a, b) => a.ptsMs - b.ptsMs).map((item, index) => {
    const inferred = repeatedEvidence(item, repeats, durationMs);
    return { ...item, itemId: `ocr-${index}`, ...(inferred.length && { inferredRanges: inferred }) };
  });
}

function repeatedEvidence(item, repeats, durationMs) {
  const intervals = [];
  for (const repeat of repeats ?? []) {
    const referenceStart = repeat.referenceStartMs ?? Math.round(repeat.referenceStartSeconds * 1000);
    const referenceEnd = repeat.referenceEndMs ?? Math.round(repeat.referenceEndSeconds * 1000);
    const repeatStart = repeat.startMs ?? Math.round(repeat.startSeconds * 1000);
    const repeatEnd = repeat.endMs ?? Math.round(repeat.endSeconds * 1000);
    if (![referenceStart, referenceEnd, repeatStart, repeatEnd].every(Number.isSafeInteger) ||
        referenceStart < 0 || referenceStart >= referenceEnd || repeatStart < referenceEnd || repeatStart >= repeatEnd) continue;
    const delta = repeatStart - referenceStart;
    for (const observed of item.observations) {
      const startMs = Math.max(repeatStart, observed.startMs + delta);
      const endMs = Math.min(repeatEnd, durationMs, referenceEnd + delta, observed.endMs + delta);
      if (endMs > startMs) intervals.push({ startMs, endMs, frameId: observed.frameId, kind: 'inferred' });
    }
  }
  return intervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

function logTemplate(line) {
  const value = logClean(line.text);
  const key = value.replace(quantities, '#');
  return { key, values: value.match(quantities) ?? [] };
}

function measurements(allFrames) {
  const frames = allFrames.filter(frame => !frame.missing);
  const windows = new Map();
  const recent = new Map();
  let uniqueGlyphs = 0, valid = 0, transitions = 0, previous;
  for (const frame of frames) {
    const window = Math.floor(frame.ptsMs / 10_000);
    if (!windows.has(window)) windows.set(window, 0);
    if (frame.lines.length) valid++;
    if (previous?.lines.length && frame.lines.some(line => !previous.lines.some(last => sameText(line, last)))) transitions++;
    for (const line of frame.lines) {
      const log = line.kind === 'log' ? logTemplate(line) : null;
      const key = log ? 'log:' + log.key : line.key + '\n' + line.protection;
      const last = recent.get(key);
      const seen = last && frame.ptsMs - last.time <= 30_000;
      const added = !seen ? line.glyphs : log ? log.values.reduce((sum, value, index) =>
        sum + (last.values[index] === value ? 0 : countGlyphs(value)), 0) : 0;
      recent.set(key, { time: frame.ptsMs, values: log?.values });
      uniqueGlyphs += added;
      windows.set(window, windows.get(window) + added);
    }
    previous = frame;
  }
  const coverage = finiteUnit(valid / frames.length);
  const change = finiteUnit(transitions / Math.max(1, frames.length - 1));
  const density = finiteUnit([...windows.values()].reduce((sum, value) => sum + finiteUnit(value / 80), 0) / windows.size);
  return { ocrInformation: coverage * (1 + change) / 2 * density, coverage, change, density, uniqueGlyphs };
}

function gate(frames) {
  const { uniqueGlyphs } = measurements(frames);
  const body = lines => {
    const distinct = [];
    for (const line of lines) if (!distinct.some(existing => sameText(existing, line))) distinct.push(line);
    return distinct;
  };
  let qualifying = 0;
  for (const frame of frames) {
    const rows = body(frame.lines);
    const glyphs = rows.reduce((sum, line) => sum + line.glyphs, 0);
    if (glyphs >= 8) qualifying++;
    if (qualifying >= 2 && uniqueGlyphs >= 20) return true;
    if (glyphs >= 48 && rows.length >= 3) {
      const scores = rows.map(line => line.score).sort((a, b) => a - b);
      if ((scores[Math.floor((scores.length - 1) / 2)] + scores[Math.floor(scores.length / 2)]) / 2 >= 0.88) return true;
    }
  }
  return false;
}

export function createFrameOcr({ adapter, recognize, now = () => performance.now() } = {}) {
  function available(options) {
    if (!enabled(options)) return;
    const jobId = options.jobId ?? randomUUID();
    if (recognize) return { jobId, recognize };
    try {
      const engine = options.getEngineJob?.() ?? (adapter ?? createLocalEngineAdapter()).createJob({
        jobId, settings: options.settings, signal: options.signal, deadlineMs: options.deadlineMs,
      });
      if (!engine.hasExternalProvider('ocr')) return;
      return { jobId, ...(engine.hasExternalProvider('compressor') && {
        compress(input, { directory, durationMs }) {
          return engine.run({ kind: 'request', version: '1.1', jobId, requestId: randomUUID(), slot: 'compressor',
            clock: 'media_ms', durationMs, deadlineMs: Date.now() + 45_000, assets: [], input }, { directory });
        },
      }), async recognize(frames, context) {
        const assets = frames.map((frame, index) => ({ ref: `frame-${index}`, path: frame.path, access: 'read' }));
        const ocrProbe = context.probe ? (context.warmProbe ? 'warm' : 'cold') : undefined;
        const { response, interruption } = await engine.run({ kind: 'request', version: '1.1', jobId, requestId: randomUUID(),
          slot: 'ocr', clock: 'media_ms', durationMs: context.durationMs,
          deadlineMs: Date.now() + Math.min(context.remainingMs, ocrProbeLimits[ocrProbe] ?? 30_000), assets,
          input: { lang: context.language, frames: frames.map((frame, index) => ({ frameId: frame.frameId,
            ptsMs: frame.ptsMs, imageRef: assets[index].ref })) } },
        { directory: context.directory, ocrProbe });
        if (interruption) throw Object.assign(new Error('The OCR engine stopped unexpectedly.'), { code: interruption });
        return response?.status === 'ok' ? response.output.frames : undefined;
      } };
    } catch { return undefined; }
  }

  async function analyze(options) {
    if (!enabled(options)) return skipped('disabled');
    const durationMs = options.durationMs ?? Math.round(options.durationSeconds * 1000);
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return skipped('no_frames');
    const frames = timeFrames(options.frames, durationMs);
    if (!frames.length) return skipped('no_frames');
    const engine = options.engine ?? available(options);
    if (!engine) return skipped('engine_unavailable');
    const context = { jobId: engine.jobId, durationMs, directory: options.directory, signal: options.signal,
      language: (typeof options.language === 'string' ? options.language.trim().slice(0, 35) : '') || 'und' };
    const probe = selectOcrProbeFrames(frames, durationMs / 1000);
    const observations = new Map();
    options.registerCheckpoint?.(transcript => observations.size ?
      coalesce(filteredFrames(frames, observations, transcript), durationMs, options.repeats) : []);
    const deadline = now() + 120_000;
    async function recognizeBatch(batch, probePhase) {
      try {
        const results = await engine.recognize(batch, { ...context, probe: probePhase,
          warmProbe: probePhase && options.warmProbe === true, remainingMs: Math.max(1, Math.floor(deadline - now())) });
        const allowed = new Set(batch.map(frame => frame.frameId));
        for (const frame of results ?? []) {
          if (allowed.delete(frame?.frameId) && Array.isArray(frame.lines)) observations.set(frame.frameId, frame.lines);
        }
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason ?? error;
        return mediaInterruption(error);
      }
      options.signal?.throwIfAborted();
    }
    const probeStarted = now();
    const probeFailure = await recognizeBatch(probe, true);
    const probeCount = probe.length;
    if (probeFailure) return skipped(probeFailure, probeCount);
    const recognizedProbes = observations.size;
    if (!recognizedProbes) return skipped('engine_unavailable', probeCount);
    let msPerFrame = Math.max(1, (now() - probeStarted) / recognizedProbes);
    if (!gate(filteredFrames(probe, observations, options.transcript))) return skipped('probe_below_threshold', probeCount);
    const transcript = options.getTranscript ? await options.getTranscript() : options.transcript;
    options.signal?.throwIfAborted();
    if (options.getTranscript && !gate(filteredFrames(probe, observations, transcript))) {
      return skipped('probe_below_threshold', probeCount);
    }

    const attempted = new Set(probe.map(frame => frame.frameId));
    const remaining = frames.filter(frame => !attempted.has(frame.frameId));
    // Cover the timeline before filling gaps when the shared window cannot fit every frame.
    const capacity = Math.max(1, Math.floor((deadline - now()) / msPerFrame));
    const stride = Math.max(1, Math.ceil(remaining.length / capacity));
    const queue = stride === 1 ? remaining : [
      ...remaining.filter((_, index) => index % stride === 0),
      ...remaining.filter((_, index) => index % stride !== 0),
    ];
    // Fit dense batches below the adapter's 30-second ceiling with room for slower frames.
    let consecutiveFailures = 0, stopReason, interruption;
    for (let offset = 0; offset < queue.length;) {
      const started = now();
      const timeLeft = deadline - started;
      if (timeLeft < msPerFrame) { stopReason = 'ocr_deadline'; break; }
      const count = Math.max(1, Math.min(24, Math.floor(Math.min(timeLeft, 20_000) / msPerFrame)));
      const batch = queue.slice(offset, offset + count);
      const previous = observations.size;
      interruption = await recognizeBatch(batch, false);
      if (interruption) { stopReason = interruption; break; }
      offset += batch.length;
      if (now() >= deadline) { stopReason = 'ocr_deadline'; break; }
      msPerFrame = Math.max(msPerFrame, (now() - started) / batch.length);
      consecutiveFailures = observations.size === previous ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= 2) { stopReason = 'ocr_consecutive_failures'; break; }
    }
    const filtered = filteredFrames(frames, observations, transcript);
    const items = coalesce(filtered, durationMs, options.repeats);
    const partial = observations.size < frames.length;
    const coverageReport = { status: 'partial', reason: stopReason ?? 'ocr_batch_incomplete',
      recognizedFrames: observations.size, totalFrames: frames.length };
    if (!items.length) return { ...skipped(interruption ?? 'no_net_text', probeCount), recognitionCount: observations.size - recognizedProbes,
      ...(partial && { coverageReport }) };
    return { status: partial ? 'partial' : 'ready', items, ...measurements(filtered), probeCount,
      recognitionCount: observations.size - recognizedProbes, ...(partial && { coverageReport }),
      ...(interruption && { reason: interruption }) };
  }

  return { available, analyze };
}

export const analyzeFrameOcr = createFrameOcr().analyze;
