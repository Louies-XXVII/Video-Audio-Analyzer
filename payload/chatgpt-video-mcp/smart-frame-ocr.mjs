import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createOcrDelivery, deliverOcr, matchingOcrItems } from './ocr-delivery.mjs';
import { framePageResponseBytes, mediaInterruption } from './frame-evidence-output.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const SHARE_SCALE = 1_000_000;
const noImage = { imageBytes: 0 };

function allowance(job) {
  const state = job.ocr;
  const budget = job.visualBudget;
  if (!state?.archive || !budget?.ocrContextLimit) return 0;
  const q = job.ocrShareUnits ?? (job.rawSpeechChoice ? 0 : SHARE_SCALE);
  const speech = job.speechCommitted ? job.speechChoice : undefined;
  const speechComplete = job.deliveryActive ? job.deliveryRawSpeechSeen : speech?.payload.delivery === 'raw_only';
  const credit = job.deliveryActive ? job.ledger.snapshot().speechCredit : speech?.count.tokens ?? 0;
  const prefix = q >= SHARE_SCALE || speechComplete ? Infinity
    : Math.floor(q * credit / (SHARE_SCALE - q));
  return Math.max(0, Math.min(prefix, budget.ocrContextLimit) - state.spent);
}

function frameLinks(state, page, candidate) {
  if (!page) return undefined;
  const admitted = new Set([...state.itemIds, ...state.queriedIds, ...(candidate?.items ?? []).map(item => item.itemId)]);
  if (!admitted.size) return undefined;
  const links = page.groups.flatMap(group => {
    const ptsMs = Math.round(group.frameSeconds * 1000);
    const itemIds = matchingOcrItems(state.archive, ptsMs).map(item => typeof item === 'string' ? item : item.itemId)
      .filter(id => admitted.has(id));
    return itemIds.length ? [{ ptsMs, itemIds }] : [];
  });
  return links.length ? links : undefined;
}

export function createSmartOcr({ frameOcr, compressOcr, getEngineJob, standaloneBase } = {}) {
  function capture(job, groups) {
    if (!frameOcr || !groups?.length || job.ocr?.attempted || job.fallbackReason === 'host_payload_limit' ||
        job.analysisScope === 'audio' || job.mediaType !== 'video' || job.source?.hasVideo === false ||
        job.frameSettings.ocrMaxTextSharePercent === 0 || job.frameSettings.ocrEngine === 'off') return false;
    if (!job.ocr) {
      const signal = job.controller.signal;
      try {
        const engine = frameOcr.available({ jobId: job.id, settings: job.frameSettings, analysisScope: job.analysisScope,
          hasVideo: true, signal, getEngineJob: getEngineJob && (() => getEngineJob(job)) });
        job.ocr = engine ? { engine, itemIds: new Set(), queriedIds: new Set(), charges: new Map(), spent: 0 } : { attempted: true };
      } catch { job.ocr = { attempted: true }; }
    }
    if (!job.ocr.attempted) delete job.ocr.finished;
    return !job.ocr.attempted;
  }

  async function harvest(job, rendered) {
    const frames = rendered.ocrFrames;
    const scratch = rendered.ocrDirectory;
    const state = job.ocr;
    if (!frames?.length && !scratch) {
      if (state && rendered.pages?.length) state.finished = true;
      return;
    }
    try {
      if (!state || state.attempted || !frames?.length || job.controller.signal.aborted) return;
      state.attempted = true;
      const signal = job.controller.signal;
      signal.throwIfAborted();
      const getTranscript = async () => {
        const fused = job.fusedSpeechWork ? await job.fusedSpeechWork : (await job.speechWork, job.speech);
        return fused?.segments;
      };
      const result = await frameOcr.analyze({ engine: state.engine, jobId: job.id, settings: job.frameSettings,
        analysisScope: job.analysisScope, hasVideo: true, frames, durationSeconds: job.durationSeconds,
        directory: job.directory, signal, ...(job.includeTranscript && { getTranscript }),
        registerCheckpoint: read => { state.readCheckpoint = read; },
        repeats: job.modeUsed === 'compressed' ? job.preflight?.repeatedRanges : undefined });
      signal.throwIfAborted();
      state.coverageReport = result?.coverageReport;
      const interruption = mediaInterruption(result);
      if (interruption) state.interruption = interruption;
      if (!result?.items?.length) return;
      const delivery = createOcrDelivery({ archiveDirectory: join(job.directory, 'ocr') });
      const archive = await delivery.archive({ jobId: job.id, conversation: job.conversation, items: result.items });
      signal.throwIfAborted();
      if (!archive?.items?.length) return;
      state.delivery = delivery;
      state.archive = archive;
      state.information = result.ocrInformation;
      const links = new Map();
      for (const item of archive.items) {
        const seen = new Set([item.ptsMs, ...(item.observations ?? []).filter(spot => spot.inferred !== true).map(spot => spot.ptsMs)]);
        for (const ptsMs of seen) {
          if (!links.has(ptsMs)) links.set(ptsMs, []);
          links.get(ptsMs).push(item.itemId);
        }
      }
      const linksPayload = { ocrFrameLinks: Array.from(links, ([ptsMs, itemIds]) => ({ ptsMs, itemIds })) };
      const full = { archiveId: archive.archiveId, items: archive.items.map(item => ({
        itemId: item.itemId, ptsMs: item.ptsMs, startMs: item.startMs, endMs: item.endMs, text: item.text, box: item.box,
      })), delivery: 'full' };
      const attached = estimateTranscriptTokens({ ocr: full, ...linksPayload }) + estimateTranscriptTokens(linksPayload);
      const independent = { ...standaloneBase(job, frames.length), status: 'completed', ocr: full };
      state.demand = Math.max(attached, estimateTranscriptTokens(independent));
    } catch (error) {
      job.controller.signal.throwIfAborted();
      if (mediaInterruption(error)) throw error;
    } finally {
      if (state) {
        state.finished = true;
        delete state.readCheckpoint;
      }
      delete rendered.ocrFrames;
      delete rendered.ocrDirectory;
      if (scratch && dirname(resolve(scratch)) === resolve(job.directory)) {
        await rm(scratch, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      }
    }
  }

  async function publish(job, base, page, { standalone = false, receipt = page } = {}) {
    const state = job.ocr;
    if (!state?.archive || !allowance(job) || job.controller.signal.aborted) return base;
    const initialVisual = job.visual;
    const wire = page ?? noImage;
    const maxBytes = job.visualBudget.maxResponseBytes;
    const baseUnits = standalone ? 0 : estimateTranscriptTokens(base);
    const charge = value => Math.max(0, estimateTranscriptTokens(value) - baseUnits);
    const fit = value => charge(value) <= allowance(job) && framePageResponseBytes(wire, value) <= maxBytes;
    const stillCurrent = () => !job.controller.signal.aborted && !job.cancelling && job.visual === initialVisual;
    let ocr;
    if (!state.attachment) {
      const compress = compressOcr ? input => compressOcr(job, input)
        : state.engine.compress && (input => state.engine.compress(input,
          { directory: job.directory, durationMs: Math.round(job.durationSeconds * 1000) }));
      ocr = await deliverOcr(state.archive, { maxUnits: allowance(job), maxBytes,
        excludeItemIds: new Set([...state.itemIds, ...state.queriedIds]), compress,
        admit: candidate => stillCurrent() && fit({ ...base, ocr: candidate }) });
    }
    if (!stillCurrent()) return base;
    if (state.attachment) ocr = undefined;
    if (ocr && !fit({ ...base, ocr })) ocr = undefined;
    let data = ocr ? { ...base, ocr } : base;
    const links = frameLinks(state, page, ocr);
    if (links && fit({ ...data, ocrFrameLinks: links })) data = { ...data, ocrFrameLinks: links };
    if (data !== base) {
      const units = charge(data);
      state.spent += units;
      if (receipt || standalone) state.charges.set(receipt ?? true, units);
      if (ocr) {
        state.attachment = receipt ?? true;
        state.itemIds = new Set((ocr.items ?? []).map(item => item.itemId));
      }
    }
    return data;
  }

  function canAttachStandalone(job, base) {
    const state = job.ocr;
    if (!state?.archive || state.attachment || job.controller.signal.aborted) return false;
    const minimum = { ...base, ocr: { archiveId: state.archive.archiveId, items: [], delivery: 'reference' } };
    return estimateTranscriptTokens(minimum) <= allowance(job) &&
      framePageResponseBytes(noImage, minimum) <= job.visualBudget.maxResponseBytes;
  }

  function reject(job, page) {
    const state = job.ocr;
    if (!state?.charges?.has(page)) return;
    state.spent -= state.charges.get(page);
    state.charges.delete(page);
    if (state.attachment === page) {
      delete state.attachment;
      state.itemIds.clear();
    }
  }

  async function query(job, request) {
    const state = job.ocr;
    if (!state?.archive) return { status: 'unavailable', reason: 'ocr_archive_unavailable' };
    const maxUnits = Math.min(allowance(job), request.maxUnits ?? Infinity);
    if (!maxUnits) return { status: 'unavailable', reason: 'ocr_context_budget' };
    const maxBytes = job.visualBudget.maxResponseBytes;
    const page = await state.delivery.query({ ...request, archiveId: state.archive.archiveId, jobId: job.id,
      conversation: job.conversation, maxUnits, maxBytes,
      admit: value => framePageResponseBytes(noImage, value) <= maxBytes });
    if (job.controller.signal.aborted || job.cancelling) return { status: job.status };
    if (!page) return { status: 'unavailable', reason: 'ocr_context_budget' };
    const units = estimateTranscriptTokens(page);
    if (units > allowance(job) || framePageResponseBytes(noImage, page) > maxBytes) {
      return { status: 'unavailable', reason: 'ocr_context_budget' };
    }
    if (!job.deliveryActive) commitQuery(job, page);
    return page;
  }

  function commitQuery(job, page) {
    const state = job.ocr;
    state.spent += estimateTranscriptTokens(page);
    for (const item of page.items ?? []) {
      if (item.textOffset === undefined) state.queriedIds.add(item.itemId);
    }
  }

  return { capture, harvest, publish, reject, query, commitQuery, canAttachStandalone };
}
