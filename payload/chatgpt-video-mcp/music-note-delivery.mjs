import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { buildMusicScore } from './music-note-score.mjs';

function musicalDetails({ rhythm, tonality, melody, chords }) {
  const bpm = rhythm?.bpm;
  return {
    ...(Number.isFinite(bpm) && bpm > 0 && { bpm }),
    ...(tonality?.key && { key: tonality.key }),
    ...(melody?.medianNote && { melodyOverview: { medianNote: melody.medianNote, range: melody.rangeName } }),
    ...(chords?.mainChords?.length && { mainChords: chords.mainChords.slice(0, 8) }),
  };
}

export function musicNotePlan(analysis, mediaDuration) {
  if (analysis?.status !== 'ready' || ['no_obvious_bgm', 'no_audio', 'silent'].includes(analysis.reason)) return;
  const offset = Number.isFinite(analysis.timelineOffsetSeconds) ? analysis.timelineOffsetSeconds : 0;
  const summary = musicalDetails(analysis);
  const segmented = analysis.mode === 'music_segments';
  if (!segmented && analysis.content?.kind !== 'music') return;
  const trackEnd = segmented ? analysis.audioTrackDurationSeconds ?? mediaDuration - offset
    : (analysis.coverage?.endSeconds ?? analysis.analyzedSeconds ?? analysis.durationSeconds ?? mediaDuration - offset);
  const sourceStart = Math.max(0, offset);
  const sourceEnd = Math.min(mediaDuration, trackEnd + offset);
  const limit = range => ({
    ...range,
    startSeconds: Math.max(sourceStart, range.startSeconds),
    endSeconds: Math.min(sourceEnd, range.endSeconds),
  });
  const ranges = segmented ? (analysis.segments ?? []).flatMap((segment, index) =>
    segment.status === 'ready' ? [limit({
      ...musicalDetails(segment), segmentIndex: segment.segmentIndex ?? index,
      startSeconds: segment.startSeconds + offset, endSeconds: segment.endSeconds + offset,
    })] : []) : [limit({ ...summary, segmentIndex: 0, startSeconds: (analysis.coverage?.startSeconds ?? 0) + offset, endSeconds: sourceEnd })];
  const validRanges = ranges.filter(range => range.endSeconds > range.startSeconds);
  if (validRanges.length) return { offset, sourceStart, sourceEnd, ranges: validRanges };
}

export function selectNoteRanges(plan, { segmentIndex, startSeconds, endSeconds }) {
  const explicit = startSeconds !== undefined || endSeconds !== undefined;
  if (segmentIndex !== undefined) {
    if (explicit || !Number.isSafeInteger(segmentIndex) || segmentIndex < 0) return { error: 'invalid_note_range' };
    const range = plan.ranges.find(range => range.segmentIndex === segmentIndex);
    return range ? { ranges: [range] } : { error: 'invalid_note_segment' };
  }
  if (!explicit) return { ranges: plan.ranges };
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds ||
      startSeconds < plan.sourceStart - 0.001 || endSeconds > plan.sourceEnd + 0.001) return { error: 'invalid_note_range' };
  const start = Math.min(plan.sourceEnd, Math.max(plan.sourceStart, startSeconds));
  const end = Math.max(plan.sourceStart, Math.min(plan.sourceEnd, endSeconds));
  if (!(end > start)) return { error: 'invalid_note_range' };
  const parent = plan.ranges.find(range => range.startSeconds <= start && range.endSeconds >= end);
  return { ranges: [{ ...parent, startSeconds: start, endSeconds: end }] };
}

const MIN_RETENTION = 0.50;
const TOKEN_PLACEHOLDER = 999_999_999;
const MAX_MESSAGE_OVERHEAD = 512;
const SCORE_NOTATION = 'B = bar. M = sixteenth onset:pitch/length. H = onset:bass/chord. ≈ = repeated phrase.';
const scoreCache = new WeakMap();

export function isMusicNoteEnvironmentFailure(reason) {
  return reason === 'basic_pitch_not_installed' || reason === 'basic_pitch_model_unavailable';
}

function scoreFor(range, result, offset) {
  let source = scoreCache.get(result);
  if (!source) {
    source = new Map();
    scoreCache.set(result, source);
  }
  const key = JSON.stringify([range.startSeconds, range.endSeconds, range.bpm, range.beatsPerBar, range.firstBeatSeconds, offset]);
  if (!source.has(key)) source.set(key, buildMusicScore(range, result, offset));
  return source.get(key);
}

function escapedBytes(value) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)), 'utf8');
}

function productSize(data) {
  return { tokens: estimateTranscriptTokens(data), bytes: escapedBytes(data) };
}

function segmentWeight(segments) {
  const totalDuration = segments.reduce((total, segment) => total + segment.endSeconds - segment.startSeconds, 0);
  const totalNotes = segments.reduce((total, segment) => total + segment.noteCount, 0);
  return segments.map(segment => ((segment.endSeconds - segment.startSeconds) / Math.max(0.001, totalDuration) +
    segment.noteCount / Math.max(1, totalNotes)) / 2);
}

function dividedAllowance(limit, requests, weights) {
  const amounts = requests.map(() => 0);
  let remaining = Math.min(limit, requests.reduce((total, value) => total + value, 0));
  let active = requests.map((_, index) => index).filter(index => requests[index] > 0);
  while (remaining > 0 && active.length) {
    const poolWeight = active.reduce((total, index) => total + weights[index], 0);
    const shares = active.map(index => ({ index, share: remaining * weights[index] / poolWeight }));
    let spent = 0;
    for (const { index, share } of shares) {
      const grant = Math.min(requests[index] - amounts[index], Math.floor(share));
      amounts[index] += grant;
      spent += grant;
    }
    if (!spent) {
      const { index } = shares.sort((left, right) => right.share - left.share)[0];
      amounts[index]++;
      spent = 1;
    }
    remaining -= spent;
    active = active.filter(index => amounts[index] < requests[index]);
  }
  return amounts;
}

function selectScores(choices, allowance, weights) {
  if (choices.some(set => !set.length)) return;
  const minimums = choices.map(set => set.reduce((best, next) => next.tokens < best.tokens ? next : best));
  const baseline = minimums.reduce(({ tokens, bytes }, item) => ({ tokens: tokens + item.tokens, bytes: bytes + item.bytes }),
    { tokens: 0, bytes: 0 });
  if (baseline.tokens > allowance.tokens || baseline.bytes > allowance.bytes) return;

  const tokenQuotas = dividedAllowance(allowance.tokens - baseline.tokens, choices.map((set, index) =>
    Math.max(...set.map(item => item.tokens)) - minimums[index].tokens), weights);
  const wireQuotas = dividedAllowance(allowance.bytes - baseline.bytes, choices.map((set, index) =>
    Math.max(...set.map(item => item.bytes)) - minimums[index].bytes), weights);
  const selected = choices.map((set, index) => set.find(item => item.tokens <= minimums[index].tokens + tokenQuotas[index] &&
    item.bytes <= minimums[index].bytes + wireQuotas[index]) ?? minimums[index]);

  // Note blocks are indivisible. Give leftover quota (e.g. a sparse section) to the best upgrade still fitting it.
  let tokensLeft = allowance.tokens - selected.reduce((sum, item) => sum + item.tokens, 0);
  let bytesLeft = allowance.bytes - selected.reduce((sum, item) => sum + item.bytes, 0);
  for (;;) {
    let best;
    for (const [index, set] of choices.entries()) {
      const current = selected[index];
      for (const item of set) {
        const tokens = item.tokens - current.tokens;
        const bytes = item.bytes - current.bytes;
        const gain = weights[index] * (item.rendered.retentionRatio - current.rendered.retentionRatio);
        if (gain <= 0 || tokens > tokensLeft || bytes > bytesLeft) continue;
        const score = gain / Math.max(1, tokens);
        if (!best || score > best.score) best = { index, item, tokens, bytes, score };
      }
    }
    if (!best) break;
    selected[best.index] = best.item;
    tokensLeft -= best.tokens;
    bytesLeft -= best.bytes;
  }
  return selected;
}

function withoutScore(segment, reason = 'note_retention_too_low') {
  return { ...segment, status: 'unavailable', reason };
}

function formatScoredNotes(jobId, items, mode, requestedMode, limits) {
  const candidateKey = mode === 'full' ? 'scores' : 'excerpts';
  const selectedItems = items.map(({ segment, analysis }) => {
    if (!analysis) return { segment };
    const candidates = analysis[candidateKey];
    return candidates.length ? { segment, candidates } : { segment: withoutScore(segment) };
  });
  const scored = selectedItems.filter(item => item.candidates);
  if (!scored.length) return;
  const weights = segmentWeight(scored.map(item => item.segment));
  const baseSegments = selectedItems.map(item => item.segment);
  const status = scored.length === items.length ? 'ready' : 'partial';
  const base = {
    jobId, status, modeUsed: mode, ...(requestedMode === 'full' && mode === 'excerpts' && { downgradedToExcerpts: true }),
    notation: SCORE_NOTATION, segments: baseSegments, retentionRatio: 0.999, compacted: true,
    estimatedTokens: TOKEN_PLACEHOLDER,
  };
  const size = productSize(base);
  const choices = scored.map(({ segment, candidates }) => {
    const originalSize = productSize(segment);
    return candidates.map(rendered => {
        const asJson = { ...segment, ...rendered };
        const added = productSize(asJson);
        return { asJson, rendered, tokens: added.tokens - originalSize.tokens, bytes: added.bytes - originalSize.bytes };
      })
      .sort((left, right) => right.rendered.retentionRatio - left.rendered.retentionRatio || left.tokens - right.tokens);
  });
  const selected = selectScores(choices, { tokens: limits.tokens - size.tokens, bytes: limits.bytes - size.bytes }, weights);
  if (!selected) return;
  let index = 0;
  const segments = selectedItems.map(item => item.candidates ? selected[index++].asJson : item.segment);
  const retained = selected.reduce((total, item, index) => total + item.rendered.retentionRatio * weights[index], 0);
  const retentionRatio = Math.floor(Math.max(0, retained) * 1000) / 1000;
  if (retentionRatio < MIN_RETENTION) return;
  const data = { ...base, segments, retentionRatio };
  const final = productSize(data);
  if (final.tokens > limits.tokens || final.bytes > limits.bytes) return;
  return { ...data, estimatedTokens: final.tokens };
}

export function formatMusicNotes(jobId, ranges, preparedResults, {
  offset = 0, mode = 'full', contextTokens, textTokens, outputReserveTokens, noteTranscriptionContextLimit,
  maxResponseBytes = Infinity,
} = {}) {
  if (mode === 'off') return { jobId, status: 'unavailable', reason: 'note_transcription_off' };
  const items = [];
  let ready = 0;
  for (const [index, range] of ranges.entries()) {
    const result = preparedResults[index];
    if (!result) {
      items.push({ segment: withoutScore(range, 'music_segment_unavailable') });
      continue;
    }
    if (result.status === 'cancelled') return { jobId, status: result.status, reason: result.reason };
    if (result.status !== 'ready') {
      items.push({ segment: { ...range, status: result.status, reason: result.reason } });
      continue;
    }

    ready++;
    const noteCount = Number.isSafeInteger(result.noteCount) && result.noteCount >= 0
      ? result.noteCount : result.notes?.length ?? 0;
    const segment = {
      ...range, status: 'ready', midiPath: result.midiPath, midiTimeline: result.midiTimeline ?? 'segment_relative',
      engine: result.engine, provider: result.provider, noteCount, pitchRange: result.pitchRange,
    };
    if (!noteCount || !result.notes?.length) {
      items.push({ segment: withoutScore(segment, noteCount ? 'note_retention_too_low' : 'no_notes_detected') });
      continue;
    }
    const { scores, excerpts, grid } = scoreFor(range, result, offset);
    const retainable = candidate => candidate.retentionRatio >= MIN_RETENTION;
    const analysis = { scores: scores.filter(retainable), excerpts: excerpts.filter(retainable) };
    if (!analysis.scores.length && !analysis.excerpts.length) {
      items.push({ segment: withoutScore(segment) });
    } else {
      items.push({ segment: { ...segment, beatGrid: grid }, analysis });
    }
  }

  if (!ready) {
    const unavailable = preparedResults.find(result => isMusicNoteEnvironmentFailure(result?.reason));
    if (unavailable) return { jobId, status: unavailable.status, reason: unavailable.reason,
      ...(unavailable.installCommand && { installCommand: unavailable.installCommand }) };
    if (items.length === 1) return { jobId, ...items[0].segment };
    return { jobId, status: 'failed', segments: items.map(item => item.segment) };
  }
  const mediaLimit = contextTokens - textTokens - outputReserveTokens;
  const globalLimit = Number.isFinite(mediaLimit) ? mediaLimit : Infinity;
  const limits = {
    tokens: Math.max(0, Math.min(noteTranscriptionContextLimit ?? globalLimit, globalLimit)),
    bytes: Math.max(0, maxResponseBytes - MAX_MESSAGE_OVERHEAD),
  };
  const full = mode === 'full' ? formatScoredNotes(jobId, items, 'full', mode, limits) : undefined;
  const countScored = result => result?.segments.filter(segment => segment.scoreLevel).length ?? 0;
  if (full && countScored(full) === items.filter(item => item.analysis).length) return full;
  const excerpts = formatScoredNotes(jobId, items, 'excerpts', mode, limits);
  if (full || excerpts) return countScored(excerpts) > countScored(full) ? excerpts : full;

  // MIDI paths are control metadata. Never count a failed score as audio evidence.
  const segments = items.map(({ segment: { segmentIndex, startSeconds, endSeconds, midiPath, noteCount, status, reason } }) =>
    ({ segmentIndex, startSeconds, endSeconds, midiPath, noteCount, status, reason }));
  const allEmpty = ready === ranges.length && segments.every(segment => segment.reason === 'no_notes_detected');
  return { jobId, status: 'unavailable', reason: allEmpty ? 'no_notes_detected' : 'note_retention_too_low',
    retentionRatio: 0, estimatedTokens: 0, segments };
}

export async function deliverMusicNotes(jobId, ranges, transcribe, options = {}) {
  const prepared = [];
  if (options.mode !== 'off') {
    for (const range of ranges) {
      const result = await transcribe(range);
      prepared.push(result);
      if (isMusicNoteEnvironmentFailure(result.reason) || result.status === 'cancelled') break;
    }
  }
  return formatMusicNotes(jobId, ranges, prepared, options);
}
