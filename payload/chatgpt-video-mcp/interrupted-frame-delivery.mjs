import { describeCoverage, loadFramePage, FRAME_RESPONSE_ENVELOPE_BYTES } from './frame-evidence-output.mjs';
import { compactAudioAnalysis } from './audio-analysis-delivery.mjs';
import { measureFrameDelivery } from './frame-delivery-ledger.mjs';
import { pageOcrRange, prepareOcrArchive } from './ocr-delivery.mjs';
import { pageTranscriptRange } from './transcript-delivery.mjs';
import { responseByteLimit } from './video-frame-budget.mjs';
import { readFile } from 'node:fs/promises';

const tool = 'interrupted_delivery';
const coverageFields = ['deliveredCoverage', 'analyzedCoverage'];
const intervalFields = ['covered', 'unprocessed', 'noPicture'];
const pack = (data, images = []) => ({ content: [{ type: 'text', text: JSON.stringify(data) }, ...images] });

function truncateCoverage(coverage, limit) {
  if (!coverage) return undefined;
  if (limit === 0) return { truncated: true };
  const { kind, complete } = coverage;
  return { kind, complete, ...Object.fromEntries(intervalFields.map(field =>
    [field, coverage[field]?.slice(0, limit)])), truncated: true };
}

function pictureMetadata(page, imageStart) {
  return {
    sheets: page.sheets.map((sheet, index) => ({ ...sheet, imageIndex: imageStart + index })),
    range: { offset: page.offset, frames: page.groups.length,
      startSeconds: page.groups[0]?.startSeconds, endSeconds: page.groups.at(-1)?.endSeconds },
  };
}

function putRangedTranscript(job, snapshot, request, put, fits) {
  const { startSeconds, endSeconds } = request;
  if (!Number.isFinite(startSeconds) || startSeconds < 0 || !Number.isFinite(endSeconds) ||
      endSeconds <= startSeconds || endSeconds - startSeconds > 180 || startSeconds >= job.durationSeconds) {
    return 'invalid_transcript_range';
  }
  try {
    const end = Math.min(endSeconds, job.durationSeconds);
    const speech = pageTranscriptRange(snapshot.speech ?? { status: snapshot.speechStatus ?? 'unavailable' }, {
      ...request, startSeconds, endSeconds: end, clip: true, archiveId: job.id, jobId: job.id,
      shortTokenLimit: job.frameSettings.transcriptShortTokens, admit: candidate =>
        fits({ transcript: candidate, nextOffset: candidate.nextOffset ?? null, nextTextOffset: candidate.nextTextOffset }),
    });
    if (!put({ transcript: speech, nextOffset: speech.nextOffset ?? null, nextTextOffset: speech.nextTextOffset })) {
      put({ transcriptStatus: 'unavailable', transcriptReason: 'transcript_lookup_budget' });
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return 'invalid_offset';
  }
}

function putRangedOcr(job, snapshot, request, put, fits) {
  const { startMs, endMs, cursor, maxUnits } = request;
  if (!Number.isSafeInteger(startMs) || startMs < 0 || !Number.isSafeInteger(endMs) ||
      endMs <= startMs || startMs >= Math.round(job.durationSeconds * 1000)) return 'invalid_ocr_range';
  if (!snapshot.ocrArchive) {
    const rows = (snapshot.ocrItems ?? []).map(item => ({ ...item, ptsMs: item.ptsMs ?? item.startMs }));
    snapshot.ocrArchive = prepareOcrArchive(job.id + '-snapshot', job.id, rows);
  }
  try {
    const ocr = pageOcrRange(snapshot.ocrArchive, {
      startMs, endMs: Math.min(endMs, Math.round(job.durationSeconds * 1000)), cursor, maxUnits, clip: true,
      admit: candidate => fits({ ocr: candidate, nextCursor: candidate.nextCursor }),
    });
    if (ocr) put({ ocr, nextCursor: ocr.nextCursor });
    else put({ ocrStatus: 'budget_exceeded', nextCursor: null });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return 'invalid_ocr_cursor';
  }
}

function selectSnapshotNotes(notes, { noteTranscriptionMode, segmentIndex, startSeconds, endSeconds } = {}) {
  if (noteTranscriptionMode === 'off') return { status: 'skipped', reason: 'note_transcription_off' };
  const hasRange = startSeconds !== undefined || endSeconds !== undefined;
  if (hasRange && (segmentIndex !== undefined || !Number.isFinite(startSeconds) ||
      !Number.isFinite(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds)) {
    return { status: 'invalid_note_range' };
  }
  const segments = (notes?.segments ?? []).filter(segment => {
    if (segmentIndex !== undefined) return segment.segmentIndex === segmentIndex;
    // A saved score and its MIDI cover the whole segment.
    return !hasRange || (segment.startSeconds >= startSeconds && segment.endSeconds <= endSeconds);
  });
  if (!segments.length) return { status: 'unavailable', reason: 'snapshot_note_selection_unavailable' };
  if (segments.length === notes.segments.length) return { notes };
  const { retentionRatio, estimatedTokens, ...metadata } = notes;
  return { notes: { ...metadata, segments } };
}

// Admission is serialized by the caller. A failed preview has no ledger effect.
export async function buildInterruptedDelivery(job, snapshot, offset, makeSpeechChoice, kind = 'read', request) {
  const explicit = kind !== 'read' || offset !== undefined;
  const omitted = new Set(snapshot.omittedBudgetOffsets);
  const unavailable = new Set(snapshot.unavailableCachedOffsets);
  const omittedCharts = new Set(snapshot.omittedSpectrogramBudgetOffsets);
  const unavailableCharts = new Set(snapshot.unavailableSpectrogramOffsets);
  const remaining = snapshot.pages.filter(page =>
    !snapshot.sent.has(page.offset) && !omitted.has(page.offset) && !unavailable.has(page.offset));
  const candidates = kind !== 'read' ? [] : explicit ? remaining.filter(page => page.offset === offset) : remaining;
  const maxResponseBytes = responseByteLimit(job.frameSettings.modelProfile, snapshot.maxResponseBytes);
  const selector = request ? JSON.stringify(request) : offset;
  const key = 'interruption:' + (explicit ? kind + ':' + selector : 'initial');
  const options = { key, useControl: true, maxResponseBytes };
  const core = { jobId: job.id, status: 'interrupted', disconnected: true, disconnectReason: snapshot.reason,
    snapshotExpiresAt: snapshot.expiresAt, snapshotToken: job.snapshotToken, nextOffset: null };
  const noteSelection = kind === 'transcribeNotes' ? selectSnapshotNotes(snapshot.notes, request) : undefined;
  if (noteSelection && !noteSelection.notes) {
    const reply = pack({ ...core, ...noteSelection });
    return noteSelection.status === 'invalid_note_range' ? { ...reply, isError: true } : reply;
  }
  const data = { ...core, reason: snapshot.reason, stage: 'finished', interruptedAtStage: snapshot.stage,
    durationSeconds: job.durationSeconds, ...(explicit && (kind === 'read' || kind === 'spectrogram') && { offset }),
    generatedPages: snapshot.pages.length, remainingCachedOffsets: remaining.map(page => page.offset),
    ...(snapshot.chartPages?.length && { remainingSpectrogramOffsets: snapshot.chartPages.map((_, index) => index)
      .filter(index => !snapshot.chartSent?.has(index) && !omittedCharts.has(index) && !unavailableCharts.has(index)) }),
    transcriptStatus: snapshot.speechStatus, spectrogramStatus: snapshot.spectrogramStatus };
  let images = [];
  const room = () => job.ledger?.snapshot().remaining ?? 80000;
  const profile = job.frameSettings.modelProfile;
  function fits(next, pictures = images) {
    const payload = pack(next, pictures);
    return job.ledger ? job.ledger.commit(tool, payload, { ...options, preview: true })
      : Buffer.byteLength(JSON.stringify(payload), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES <= maxResponseBytes;
  }
  function fitCoverage(next, pictures = images) {
    if (fits(next, pictures)) return next;
    for (const limit of [12, 6, 3, 1, 0]) {
      const trimmed = { ...next };
      for (const field of coverageFields) trimmed[field] = truncateCoverage(next[field], limit);
      if (fits(trimmed, pictures)) return trimmed;
    }
  }
  const coverage = { deliveredCoverage: snapshot.deliveredCoverage, analyzedCoverage: snapshot.analyzedCoverage };
  const initial = fitCoverage({ ...data, ...coverage });
  if (initial) Object.assign(data, initial);
  const fitsExtra = value => Boolean(fitCoverage({ ...data, ...value }));
  const put = value => {
    const next = fitCoverage({ ...data, ...value });
    if (next) Object.assign(data, next);
    return Boolean(next);
  };

  let error;
  if (kind === 'transcript' && (request?.startSeconds !== undefined || request?.endSeconds !== undefined)) {
    error = putRangedTranscript(job, snapshot, request, put, fitsExtra);
  } else if (kind === 'transcript' && (request?.offset || request?.textOffset)) {
    error = 'invalid_offset';
  } else if ((!explicit || kind === 'transcript') && (!snapshot.speechDelivered || kind === 'transcript') &&
      snapshot.speech?.segments?.length) {
    let limit = candidates.length ? Math.floor(room() * 0.75) : room();
    for (let attempt = 0; limit > 0 && attempt < 9; attempt++, limit = Math.floor(limit / 2)) {
      const speech = makeSpeechChoice(snapshot.speech, limit);
      if (speech?.segments?.length && put({ transcript: speech })) break;
    }
  }
  if ((!explicit || kind === 'spectrogram') && snapshot.audioAnalysis?.status === 'ready' && !snapshot.audioDelivered) {
    const audioAnalysis = compactAudioAnalysis(snapshot.audioAnalysis, {
      contextLimit: Math.max(0, Math.floor(room() / 3)), maxEscapedBytes: Math.floor(maxResponseBytes / 4),
    });
    if (audioAnalysis) put({ audioAnalysis });
  }
  if (kind === 'ocrRange' && request) {
    error = putRangedOcr(job, snapshot, request, put, fitsExtra);
  } else if (!explicit && snapshot.ocrItems?.length) {
    const items = snapshot.ocrItems.slice(0, 64)
      .map(({ itemId, text, startMs, endMs }) => ({ itemId, text, startMs, endMs }));
    for (let length = items.length; length > 0; length = Math.floor(length / 2)) {
      if (put({ ocr: { items: items.slice(0, length), totalItems: snapshot.ocrItems.length } })) break;
    }
  }
  if (error) return { ...pack({ ...core, status: error }), isError: true };
  if (noteSelection && !put(noteSelection)) {
    return pack({ ...core, status: 'unavailable', reason: 'snapshot_note_budget' });
  }
  if (!explicit && snapshot.notes?.segments?.length) put({ notes: snapshot.notes });

  let chartIncluded;
  if (kind === 'spectrogram') {
    const chart = snapshot.chartPages?.[offset];
    if (chart && !omittedCharts.has(offset) && !unavailableCharts.has(offset)) {
      const image = chart.path && await readFile(chart.path).catch(() => undefined);
      if (image) {
        const candidate = { ...data, offset, startSeconds: chart.range.startSeconds, endSeconds: chart.range.endSeconds,
          spectrogram: { imageIndex: 0, ...chart.axes }, remainingSpectrogramOffsets:
            data.remainingSpectrogramOffsets.filter(value => value !== offset) };
        const blocks = [{ type: 'image', mimeType: chart.mimeType, data: image.toString('base64') }];
        const next = fitCoverage(candidate, blocks);
        if (next) {
          Object.assign(data, next);
          images = blocks;
          chartIncluded = offset;
        } else omittedCharts.add(offset);
      } else unavailableCharts.add(offset);
    }
  }

  const included = new Set();
  let deliveredCoverage = snapshot.deliveredCoverage;
  const noPicture = snapshot.analyzedCoverage?.noPicture ?? [];
  const pictureRange = { startSeconds: noPicture.find(range => range.startSeconds === 0)?.endSeconds ?? 0,
    endSeconds: noPicture.find(range => range.endSeconds === job.durationSeconds)?.startSeconds ?? job.durationSeconds };
  function canDeliverPage(page, context) {
    const { sheets, range } = pictureMetadata(page, 0);
    // Measure the minimum standalone page using recorded wire sizes, without
    // rereading every image just to decide whether to advertise its cursor.
    const placeholder = sheets.map(() => ({ type: 'image', data: '', mimeType: 'image/jpeg' }));
    const measure = measureFrameDelivery(tool, pack({ ...core, offset: page.offset, sheets, picturePages: [range] }, placeholder), profile);
    // The saved wire size includes the 256-byte allowance per image already
    // accounted for by placeholders and the packet's own envelope.
    const imageDataBytes = Math.max(0, page.imageBytes - 256 * sheets.length);
    return measure && measure.units.picture <= context && measure.bytes + imageDataBytes <= maxResponseBytes;
  }
  for (const page of candidates) {
    if (!canDeliverPage(page, room())) {
      omitted.add(page.offset);
      continue;
    }
    const blocks = await loadFramePage(page).catch(() => []);
    if (blocks.length !== page.sheets.length) {
      unavailable.add(page.offset);
      continue;
    }
    const { sheets, range } = pictureMetadata(page, images.length);
    const groups = [...(deliveredCoverage?.covered ?? []), ...page.groups].sort((first, second) => first.startSeconds - second.startSeconds);
    const covered = describeCoverage(groups, job.durationSeconds, snapshot.analyzedCoverage?.kind, pictureRange);
    const candidate = { ...data, sheets: [...(data.sheets ?? []), ...sheets],
      picturePages: [...(data.picturePages ?? []), range],
      remainingCachedOffsets: data.remainingCachedOffsets.filter(value => value !== page.offset), deliveredCoverage: covered };
    const pictures = [...images, ...blocks];
    const next = fitCoverage(candidate, pictures);
    if (!next) {
      if (explicit) omitted.add(page.offset);
      break;
    }
    Object.assign(data, next);
    images = pictures;
    deliveredCoverage = covered;
    included.add(page.offset);
  }

  const measured = job.ledger && measureFrameDelivery(tool, pack(data, images), profile);
  const futureContext = measured ? room() - (measured.units.total - measured.units.control) : Infinity;
  for (const page of remaining) {
    if (!included.has(page.offset) && !unavailable.has(page.offset) && !canDeliverPage(page, futureContext)) omitted.add(page.offset);
  }
  data.remainingCachedOffsets = data.remainingCachedOffsets.filter(value => !omitted.has(value) && !unavailable.has(value));
  if (omitted.size && fits({ ...data, omittedBudgetOffsets: [...omitted] })) data.omittedBudgetOffsets = [...omitted];
  if (unavailable.size && fits({ ...data, unavailableCachedOffsets: [...unavailable] })) data.unavailableCachedOffsets = [...unavailable];
  if (data.remainingSpectrogramOffsets) {
    data.remainingSpectrogramOffsets = data.remainingSpectrogramOffsets.filter(value =>
      !omittedCharts.has(value) && !unavailableCharts.has(value));
  }
  if (omittedCharts.size && fits({ ...data, omittedSpectrogramBudgetOffsets: [...omittedCharts] })) {
    data.omittedSpectrogramBudgetOffsets = [...omittedCharts];
  }
  if (unavailableCharts.size && fits({ ...data, unavailableSpectrogramOffsets: [...unavailableCharts] })) {
    data.unavailableSpectrogramOffsets = [...unavailableCharts];
  }
  snapshot.omittedSpectrogramBudgetOffsets = [...omittedCharts];
  snapshot.unavailableSpectrogramOffsets = [...unavailableCharts];
  const payload = pack(data, images);
  if (!fits(data) || (job.ledger && !job.ledger.commit(tool, payload, options))) {
    const minimum = { ...core, ...Object.fromEntries(coverageFields.filter(name => coverage[name])
      .map(name => [name, { truncated: true }])) };
    const header = fits(minimum, []) ? pack(minimum) : pack(core);
    job.ledger?.commit(tool, header, options);
    return header;
  }
  for (const value of included) snapshot.sent.add(value);
  snapshot.deliveredCoverage = deliveredCoverage;
  snapshot.omittedBudgetOffsets = [...omitted];
  snapshot.unavailableCachedOffsets = [...unavailable];
  if (data.transcript?.segments?.length) snapshot.speechDelivered = true;
  if (data.audioAnalysis) snapshot.audioDelivered = true;
  if (chartIncluded !== undefined) snapshot.chartSent.add(chartIncluded);
  return payload;
}
