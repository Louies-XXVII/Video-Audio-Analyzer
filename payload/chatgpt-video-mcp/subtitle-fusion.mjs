const SEARCH_MS = 1_500;
const GAP_PADDING_MS = 250;
const MIN_GAP_MS = 400;
const MAX_GROUP = 3;
const MAX_SHORT_MS = 2_500;
const grapheme = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const compare = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const intersect = (left, right) => Math.max(0, Math.min(left.endMs, right.endMs) - Math.max(left.startMs, right.startMs));
const center = ({ startMs, endMs }) => startMs + (endMs - startMs) / 2;
const byTime = (a, b) => a.startMs - b.startMs || a.endMs - b.endMs;
const reliable = ({ confidence }) => confidence !== 'low' && confidence !== 'very_low';
const weak = cue => cue.subtitleOrigin === 'auto' || cue.confidence === 'low';

function languageCode(value) {
  const code = typeof value === 'string' && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/iu.test(value.trim())
    ? value.trim().toLowerCase().split(/[-_]/u)[0] : undefined;
  if (!code || ['auto', 'und', 'unk', 'mul', 'zxx'].includes(code)) return undefined;
  const aliases = { chi: 'zh', zho: 'zh', eng: 'en', jpn: 'ja', kor: 'ko', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', spa: 'es' };
  return Object.hasOwn(aliases, code) ? aliases[code] : code;
}

function bounds(item) {
  return {
    startMs: item.startMs ?? Math.round(item.startSeconds * 1000),
    endMs: item.endMs ?? Math.round(item.endSeconds * 1000),
  };
}

function validBounds({ startMs, endMs }) {
  return Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs >= 0 && endMs > startMs;
}

function asrSegments(segments) {
  return segments.flatMap((item, index) => {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) return [];
    const time = bounds(item);
    const { startSeconds, endSeconds, ...fields } = item;
    return validBounds(time) ? [{ ...fields, ...time, source: 'asr', segmentId: item.segmentId ?? `asr-${index}` }] : [];
  }).sort(byTime);
}

function normalizedCues(cues) {
  return cues.flatMap((cue, index) => {
    const subtitleOrigin = cue?.subtitleOrigin ?? cue?.origin;
    if (!['embedded', 'manual', 'auto'].includes(subtitleOrigin) || typeof cue.text !== 'string' || !compare(cue.text)) return [];
    const time = bounds(cue);
    if (!validBounds(time)) return [];
    return [{ ...cue, ...time, subtitleOrigin, id: cue.id ?? cue.cueId ?? `cue-${index}` }];
  }).sort(byTime);
}

function merged(ranges) {
  const union = [];
  for (const { startMs, endMs } of ranges.toSorted(byTime)) {
    const previous = union.at(-1);
    if (previous && startMs <= previous.endMs) previous.endMs = Math.max(endMs, previous.endMs);
    else union.push({ startMs, endMs });
  }
  return union;
}

function gaps(ranges, durationMs) {
  let cursor = 0;
  const open = [];
  for (const { startMs, endMs } of merged(ranges)) {
    const end = Math.min(durationMs, startMs - GAP_PADDING_MS);
    if (end - cursor >= MIN_GAP_MS) open.push({ startMs: cursor, endMs: end });
    cursor = Math.max(cursor, endMs + GAP_PADDING_MS);
  }
  if (durationMs - cursor >= MIN_GAP_MS) open.push({ startMs: cursor, endMs: durationMs });
  return open;
}

export function needsSubtitleFusion({ segments = [], durationMs } = {}) {
  const asr = asrSegments(segments);
  if (!asr.length || asr.some(segment => !reliable(segment))) return true;
  return gaps(asr, Number.isSafeInteger(durationMs) ? durationMs : asr.at(-1).endMs).length > 0;
}

function comparable(text) {
  return [...compare(text)];
}

// Myers edit distance uses a bit vector so a long recording needs no dense text-distance matrix.
function similarity(first, second) {
  let a = first, b = second;
  if (a.join('') === b.join('')) return a.length ? 1 : 0;
  if (a.length > b.length) [a, b] = [b, a];
  if (!a.length) return 0;
  const masks = new Map();
  let bit = 1n;
  for (const char of a) {
    masks.set(char, (masks.get(char) ?? 0n) | bit);
    bit <<= 1n;
  }
  const last = bit >> 1n;
  let positive = -1n, negative = 0n, distance = a.length;
  for (const char of b) {
    const equal = masks.get(char) ?? 0n;
    const vertical = equal | negative;
    const horizontal = (((equal & positive) + positive) ^ positive) | equal;
    let add = negative | ~(horizontal | positive);
    let remove = positive & horizontal;
    if (add & last) distance++;
    if (remove & last) distance--;
    add = (add << 1n) | 1n;
    remove <<= 1n;
    positive = remove | ~(vertical | add);
    negative = add & vertical;
  }
  return 1 - distance / b.length;
}

function boundaryIndex(items, predicate) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (predicate(items[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function intervalIndex(ranges) {
  let furthest = 0;
  const ends = ranges.map(range => (furthest = Math.max(furthest, range.endMs)));
  return start => boundaryIndex(ends, end => end > start);
}

function bestAnchors(asr, cues) {
  const bestForAsr = new Map(), bestForCue = new Map();
  const nearest = intervalIndex(cues);
  const cueText = cues.map(cue => comparable(cue.text));
  function prefer(pair, old) {
    return !old || pair.score > old.score || (pair.score === old.score && Math.abs(pair.shift) < Math.abs(old.shift));
  }
  for (const [asrIndex, segment] of asr.entries()) {
    if (!reliable(segment)) continue;
    const middle = center(segment), text = comparable(segment.text);
    for (let c = nearest(middle - SEARCH_MS - 1); c < cues.length && cues[c].startMs <= middle + SEARCH_MS; c++) {
      const shift = middle - center(cues[c]);
      if (Math.abs(shift) > SEARCH_MS) continue;
      const score = similarity(text, cueText[c]);
      if (score < 0.85) continue;
      const pair = { asrIndex, cueIndex: c, shift, score, segment };
      if (prefer(pair, bestForAsr.get(asrIndex))) bestForAsr.set(asrIndex, pair);
      if (prefer(pair, bestForCue.get(c))) bestForCue.set(c, pair);
    }
  }
  const anchors = [];
  for (const pair of bestForAsr.values()) {
    if (bestForCue.get(pair.cueIndex) === pair && pair.cueIndex > (anchors.at(-1)?.cueIndex ?? -1)) anchors.push(pair);
  }
  return anchors;
}

function length(ranges) {
  return ranges.reduce((total, range) => total + range.endMs - range.startMs, 0);
}

export function subtitleAlignmentCoverage(segments, cues, { language, subtitleLanguage } = {}) {
  const source = languageCode(language), track = languageCode(subtitleLanguage);
  if (source && track && source !== track) return 0;
  const asr = asrSegments(segments ?? []);
  const reliableDuration = length(merged(asr.filter(reliable)));
  if (!reliableDuration) return 0;
  const anchors = bestAnchors(asr, normalizedCues(cues ?? []));
  return length(merged(anchors.map(pair => pair.segment))) / reliableDuration;
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[(sorted.length - 1) >>> 1] + sorted[sorted.length >>> 1]) / 2;
}

function calibratedOffset(anchors) {
  if (anchors.length < 3) return 0;
  const middle = median(anchors.map(pair => pair.shift));
  return Math.abs(middle) <= SEARCH_MS && median(anchors.map(pair => Math.abs(pair.shift - middle))) <= 300
    ? Math.round(middle) : 0;
}

function nativeWords(asr) {
  const words = [];
  for (const segment of asr) {
    if (!Array.isArray(segment.words) || !segment.words.length) continue;
    const ordered = segment.words.map(word => ({ ...bounds(word ?? {}), text: typeof word?.text === 'string' ? compare(word.text) : '' }));
    if (ordered.some((word, index) => !word.text || !validBounds(word) || word.startMs < segment.startMs ||
      word.endMs > segment.endMs || (index > 0 && ordered[index - 1].endMs > word.startMs)) ||
      ordered.map(word => word.text).join('') !== compare(segment.text)) continue;
    words.push(...ordered);
  }
  return words.sort(byTime);
}

function indexedText(text) {
  const positions = [];
  for (const { segment, index } of grapheme.segment(text)) {
    for (const char of comparable(segment)) positions.push({ char, index });
  }
  return positions;
}

function wordSpans(cue, words, firstWord) {
  const positions = indexedText(cue.text);
  if (!positions.length) return undefined;
  const normalized = positions.map(position => position.char).join('');
  let answer;
  for (let i = firstWord(cue.startMs - 500); i < words.length && words[i].startMs <= cue.endMs + 500; i++) {
    let offset = 0, characters = 0;
    const trial = [];
    for (let j = i; j < words.length && words[j].endMs <= cue.endMs + 500; j++) {
      const word = words[j];
      if ((trial.length && trial.at(-1).endMs > word.startMs) || !normalized.startsWith(word.text, offset)) break;
      const nextCharacters = characters + [...word.text].length;
      trial.push({ ...word, from: characters, to: nextCharacters });
      offset += word.text.length;
      characters = nextCharacters;
      if (offset === normalized.length) {
        // A repeated phrase within this cue's search window cannot anchor a safe cut.
        if (answer) return undefined;
        answer = trial;
        break;
      }
    }
  }
  return answer && { words: answer, positions };
}

function portions(cue, allowed, words, firstWord) {
  const alignment = wordSpans(cue, words, firstWord);
  if (!alignment) return [];
  const { words: matched, positions } = alignment;
  const parts = [];
  for (let i = 0; i < matched.length; i++) {
    const first = matched[i];
    if (!allowed(first)) continue;
    let last = first;
    while (i + 1 < matched.length && allowed(matched[i + 1])) last = matched[++i];
    if ((first.from > 0 && positions[first.from].index === positions[first.from - 1].index) ||
      positions[last.to]?.index === positions[last.to - 1].index) continue;
    const from = first.from === 0 ? 0 : positions[first.from].index;
    const to = positions[last.to]?.index ?? cue.text.length;
    const text = cue.text.slice(from, to).trim();
    if (text) parts.push({ ...cue, startMs: first.startMs, endMs: last.endMs, text });
  }
  return parts;
}

function shiftCue(cue, shift, durationMs) {
  // Clock correction can trim the timing at the media edge, never manufacture a cue outside it.
  return { ...cue, startMs: Math.max(0, cue.startMs + shift), endMs: Math.min(durationMs, cue.endMs + shift) };
}

function groups(items, index, permitted = () => true) {
  const result = [];
  for (let end = index; end < Math.min(index + MAX_GROUP, items.length); end++) {
    if (!permitted(items[end]) || (end > index && items[end].startMs > items[end - 1].endMs + SEARCH_MS)) break;
    const members = items.slice(index, end + 1);
    const union = merged(members), duration = length(union);
    result.push({ members, union, duration, lo: index, hi: end + 1, startMs: union[0].startMs,
      endMs: union.at(-1).endMs, text: comparable(members.map(item => item.text).join(' ')) });
  }
  return result;
}

function coverage(a, b) {
  const intersection = a.union.reduce((sum, left) => sum + b.union.reduce((total, right) => total + intersect(left, right), 0), 0);
  return intersection / Math.max(a.duration, b.duration);
}

function matchesAllMembers(a, b, limit) {
  return a.members.every(item => b.union.reduce((sum, range) => sum + intersect(item, range), 0) >=
    (item.endMs - item.startMs) * limit);
}

function leavesKnownWords(a, b) {
  const subtitle = b.text.join('');
  return a.members.some(segment => {
    const spoken = compare(segment.text);
    if (!subtitle || spoken === subtitle || !spoken.includes(subtitle) || spoken.length - subtitle.length < 3) return false;
    return b.union[0].startMs - segment.startMs > 500 || segment.endMs - b.union.at(-1).endMs > 500;
  });
}

function findMatch(a, b, anchors, overlapsProtection, durationMs) {
  const shift = center(a) - center(b);
  if (b.endMs < a.startMs - SEARCH_MS || b.startMs > a.endMs + SEARCH_MS) return undefined;
  const auto = b.members.some(weak);
  if (auto && a.members.some(item => item.confidence !== 'very_low')) return undefined;
  const z = similarity(a.text, b.text);
  let r = coverage(a, b), admitted = b;
  const high = (r >= 0.60 && z >= 0.45) || (r >= 0.85 &&
    Math.abs(a.startMs - b.startMs) <= 500 && Math.abs(a.endMs - b.endMs) <= 500);
  if (auto ? r < 0.75 || z < 0.60 : !high) {
    if (auto || z < 0.90 || Math.abs(shift) > SEARCH_MS || a.endMs - a.startMs > MAX_SHORT_MS ||
      b.endMs - b.startMs > MAX_SHORT_MS || !anchors.some(anchor => anchor.segment.endMs <= a.startMs) ||
      !anchors.some(anchor => anchor.segment.startMs >= a.endMs)) return undefined;
    const members = b.members.map(cue => shiftCue(cue, Math.round(shift), durationMs));
    if (members.some(cue => !validBounds(cue) || overlapsProtection(cue))) return undefined;
    const union = merged(members);
    admitted = { ...b, members, union, duration: length(union) };
    r = coverage(a, admitted);
    if (r < 0.75) return undefined;
  }
  // Do not delete additional ASR segments merely because the peak of a larger group aligns.
  const minimum = auto ? 0.75 : 0.60;
  if (!matchesAllMembers(a, admitted, minimum) || !matchesAllMembers(admitted, a, minimum) || leavesKnownWords(a, admitted)) return undefined;
  return { a, b: admitted, score: 0.7 * r + 0.3 * z, shift: Math.abs(shift) };
}

// Sparse monotone DP: a Fenwick prefix maximum supplies the best predecessor whose
// cue group has finished. ASR-group end buckets prevent crossing in the other dimension.
function matchGroups(asr, cues, anchors, overlapsProtection, durationMs) {
  const cueGroups = cues.map((_, index) => groups(cues, index));
  const asrEnds = Array.from({ length: asr.length + 1 }, () => []);
  const tree = Array(cues.length + 1);
  const first = intervalIndex(cueGroups.map(items => ({ endMs: Math.max(...items.map(item => item.endMs)) })));
  function better(a, b) {
    if (!a) return b;
    if (!b) return a;
    const score = a.score - b.score;
    return Math.abs(score) > 1e-9 ? (score > 0 ? a : b)
      : a.shift !== b.shift ? (a.shift < b.shift ? a : b)
        : a.size <= b.size ? a : b;
  }
  function prefix(index) {
    let state;
    for (; index > 0; index -= index & -index) state = better(state, tree[index]);
    return state;
  }
  for (let i = 0; i <= asr.length; i++) {
    for (const state of asrEnds[i]) {
      for (let c = state.match.b.hi; c < tree.length; c += c & -c) tree[c] = better(tree[c], state);
    }
    asrEnds[i].length = 0;
    for (const a of groups(asr, i, segment => !reliable(segment))) {
      for (let c = first(a.startMs - SEARCH_MS - 1); c < cues.length && cues[c].startMs <= a.endMs + SEARCH_MS; c++) {
        for (const b of cueGroups[c]) {
          const match = findMatch(a, b, anchors, overlapsProtection, durationMs);
          if (!match) continue;
          const previous = prefix(b.lo);
          asrEnds[a.hi].push({ match, previous, score: match.score + (previous?.score ?? 0),
            shift: match.shift + (previous?.shift ?? 0), size: a.members.length + b.members.length + (previous?.size ?? 0) });
        }
      }
    }
  }
  const matches = [];
  for (let state = prefix(cues.length); state; state = state.previous) matches.push(state.match);
  return matches.reverse();
}

function subtitleSegment(cue, replacedSegmentIds = []) {
  return { startMs: cue.startMs, endMs: cue.endMs, text: cue.text, source: 'subtitle', subtitleOrigin: cue.subtitleOrigin,
    ...(weak(cue) && { confidence: 'low' }), cueIds: [cue.id], ...(replacedSegmentIds.length && { replacedSegmentIds }) };
}

function collisionIndex(ranges) {
  const ordered = merged(ranges);
  const first = intervalIndex(ordered);
  return range => (ordered[first(range.startMs)]?.startMs ?? Infinity) < range.endMs;
}

function uniqueSubtitles(asr, additions) {
  const byText = new Map();
  for (const item of asr) {
    const key = compare(item.text);
    if (!byText.has(key)) byText.set(key, []);
    byText.get(key).push(item);
  }
  const spoken = new Map([...byText].map(([key, items]) => [key, collisionIndex(items)]));
  const subtitleEnd = new Map();
  const unique = [];
  for (const item of additions.toSorted(byTime)) {
    const key = compare(item.text);
    if (spoken.get(key)?.(item) || (subtitleEnd.get(key) ?? -1) > item.startMs) continue;
    subtitleEnd.set(key, item.endMs);
    unique.push(item);
  }
  return unique;
}

export function fuseSubtitleTranscript({ segments = [], cues = [], durationMs, language, subtitleLanguage,
  speechActivity = [], asrUnavailable = false } = {}) {
  const asr = asrSegments(segments);
  const untouched = { segments: asr, offsetMs: 0, matchedCueCount: 0 };
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return untouched;
  const source = languageCode(language);
  const normalized = normalizedCues(cues);
  const track = languageCode(subtitleLanguage) ?? languageCode(normalized[0]?.language);
  if (!normalized.length || (source && track && source !== track)) return untouched;
  const sameLanguage = Boolean(source && track && source === track);
  const compatible = normalized.filter(cue => {
    const code = languageCode(cue.language);
    return !code || (!source || code === source) && (!track || code === track);
  });
  const anchors = bestAnchors(asr, compatible);
  const hasLanguageAnchor = anchors.some(anchor => comparable(anchor.segment.text).length >= 8);
  if (!sameLanguage && !hasLanguageAnchor) return untouched;

  const offsetMs = calibratedOffset(anchors);
  const overlapsProtection = collisionIndex(asr.filter(reliable));
  const words = nativeWords(asr);
  const firstWord = intervalIndex(words);
  const admissible = compatible.map(cue => shiftCue(cue, offsetMs, durationMs)).filter(validBounds)
    .flatMap(cue => overlapsProtection(cue) ? portions(cue, word => word.endMs <= durationMs && !overlapsProtection(word), words, firstWord)
      : [cue]).sort(byTime);
  if (!admissible.length) return { ...untouched, offsetMs };

  const removed = new Set(), used = new Set(), replacements = [];
  for (const { a, b } of matchGroups(asr, admissible, anchors, overlapsProtection, durationMs)) {
    for (const item of a.members) removed.add(item);
    const ids = a.members.map(item => item.segmentId);
    for (let n = b.lo; n < b.hi; n++) used.add(admissible[n]);
    for (const cue of b.members) replacements.push(subtitleSegment(cue, ids));
  }
  const retained = asr.filter(segment => !removed.has(segment));
  const speech = collisionIndex(speechActivity.map(bounds).filter(validBounds));
  const replacementSpans = collisionIndex(replacements);
  const touchesRetained = collisionIndex(retained);
  const nearbySpeech = new Map();
  for (const item of retained) {
    const key = compare(item.text);
    if (!nearbySpeech.has(key)) nearbySpeech.set(key, []);
    nearbySpeech.get(key).push(item);
  }
  const open = gaps(retained, durationMs);
  const firstGap = intervalIndex(open);
  const added = [];
  for (const cue of admissible) {
    if (used.has(cue)) continue;
    for (let i = firstGap(cue.startMs); i < open.length && open[i].startMs < cue.endMs; i++) {
      const range = open[i];
      if (intersect(cue, range) < 0.8 * (cue.endMs - cue.startMs)) continue;
      const fits = item => item.startMs >= range.startMs && item.endMs <= range.endMs && !replacementSpans(item);
      const clipped = { ...cue, startMs: Math.max(range.startMs, cue.startMs), endMs: Math.min(range.endMs, cue.endMs) };
      const nearbyDuplicate = nearbySpeech.get(compare(cue.text))?.some(item =>
        Math.abs(item.endMs - cue.startMs) <= GAP_PADDING_MS || Math.abs(item.startMs - cue.endMs) <= GAP_PADDING_MS);
      const candidates = fits(cue) ? [cue] : !nearbyDuplicate && !touchesRetained(cue) && !replacementSpans(clipped) ? [clipped]
        : portions(cue, fits, words, firstWord);
      for (const candidate of candidates) {
        if (!weak(candidate) || speech(candidate) || (asrUnavailable && !asr.length && sameLanguage)) {
          added.push(subtitleSegment(candidate));
        }
      }
    }
  }
  const subtitles = uniqueSubtitles(retained, [...replacements, ...added]);
  return { segments: [...retained, ...subtitles].sort(byTime), offsetMs,
    matchedCueCount: new Set(subtitles.flatMap(item => item.cueIds)).size };
}
