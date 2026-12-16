import { rm } from 'node:fs/promises';
import { measureFramePageMetadata, mediaInterruption } from './frame-evidence-output.mjs';
import { fallbackFrameLimit, frameContextCapacity } from './video-frame-budget.mjs';

async function waitForSpeechCues(job) {
  if (job.speechStatus !== 'pending' || !job.speechWork) return;
  let timer;
  const signal = job.controller.signal;
  let wake;
  try {
    await Promise.race([job.speechWork, new Promise(resolve => {
      wake = resolve;
      timer = setTimeout(resolve, 12_000).unref();
      signal.addEventListener('abort', wake, { once: true });
      if (signal.aborted) wake();
    })]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', wake);
  }
}

function combineKeyframeWindows(groups, framesPerSheet) {
  const combined = [...groups];
  const target = Math.max(1, groups.length - framesPerSheet);
  while (combined.length > target) {
    let best;
    for (let index = 0; index < combined.length - 1; index++) {
      const first = combined[index];
      const second = combined[index + 1];
      if (second.startSeconds > first.endSeconds + 0.000_001) continue;
      const firstChange = first.changeScore ?? 0;
      const secondChange = second.changeScore ?? 0;
      const lostChange = Math.min(firstChange, secondChange);
      const duration = second.endSeconds - first.startSeconds;
      if (best && (lostChange > best.lostChange || (lostChange === best.lostChange && duration >= best.duration))) continue;
      best = { index, lostChange, duration, window: {
        ...(firstChange > secondChange ? first : second),
        startSeconds: first.startSeconds, endSeconds: second.endSeconds,
      } };
    }
    if (!best) break;
    combined.splice(best.index, 2, best.window);
  }
  return combined;
}

export function createKeyframeFallback({
  plan, seekKeyframes, renderVisual, installVisual, failVisual, releaseFinished,
  budgetSnapshot, frameCounts, getBudget, allocateKeyframeEvidence, canRetrySource, captureOcr, advanceProgress,
}) {
  async function loadKeyframeEvidence(job, groups, sourcePartial, decoderFor) {
    while (groups.length) {
      const ranges = groups.map(({ changeScore, ...range }) => range);
      const visual = await renderVisual(job, ranges, decoderFor?.(groups));
      if (visual.pages) {
        visual.budgetReason = await installVisual(job, visual, sourcePartial);
        if (!visual.budgetReason) return null;
        await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      }
      const reduced = visual.budgetReason ? combineKeyframeWindows(groups, job.visualBudget.framesPerSheet) : groups;
      if (!visual.budgetReason || reduced.length >= groups.length) {
        return visual.budgetReason ? 'keyframe_' + visual.budgetReason : visual.failure;
      }
      groups = reduced;
    }
    return 'keyframe_evidence_unavailable';
  }

  return function beginKeyframes(job, reason, priorFrames = 0) {
    if (job.cancelling || job.controller.signal.aborted) return;
    if (job.modeUsed === 'keyframes') return job.fallbackWork;
    clearTimeout(job.releaseTimer);
    delete job.releaseTimer;
    job.fallbackReason = reason;
    if (reason) {
      job.priorFrames = priorFrames;
      job.fallbackDetail = { reason, stage: job.stage, budget: budgetSnapshot(job.visualBudget),
        ...frameCounts(job), deliveredFrames: priorFrames, ...(job.rejectedUsage && { rejectedUsage: job.rejectedUsage }),
        ...(job.encodingLimit && { encodingLimit: job.encodingLimit }) };
    }
    if (reason !== 'host_payload_limit') delete job.ocrShareUnits;
    job.modeUsed = 'keyframes';
    job.sheetTier = 'high';
    delete job.evidenceWeights;
    job.status = reason ? 'fallback_processing' : 'planning';
    const preserveAudio = reason === 'host_payload_limit';
    if (preserveAudio) {
      const previousBudget = job.visualBudget;
      const { mainContextLimit, audioContextLimit, spectrogramContextLimit, audioAnalysisContextLimit,
        noteTranscriptionContextLimit, ocrContextLimit } = previousBudget;
      const available = getBudget(job, job.includeSpectrogram, previousBudget.transcriptTokens, 'high', {
        spectrogramContextUsed: previousBudget.spectrogramContextUsed,
        audioAnalysisTokens: previousBudget.audioAnalysisTokens,
      }, { mainContextLimit, audioContextLimit, spectrogramContextLimit, audioAnalysisContextLimit,
        noteTranscriptionContextLimit, ocrContextLimit });
      const prior = job.visual.pages.filter(page => page.offset < priorFrames);
      const priorCounts = {
        imageContextUnits: prior.reduce((total, page) => total + page.imageContextUnits, 0),
        imageTokens: prior.flatMap(page => page.sheets).reduce((total, sheet) => total + sheet.imageTokens, 0),
      };
      const imageUnitsUsed = prior.every(page => page.replyData)
        ? measureFramePageMetadata(priorCounts, prior.map(page => page.replyData)).pictureContextUnits
        : priorCounts.imageContextUnits;
      const extraNoteUnits = Math.max(0, (job.noteTranscriptionTokens ?? 0) - noteTranscriptionContextLimit);
      const remainingImageUnits = Math.max(0, available.maxImageContextUnits - imageUnitsUsed - extraNoteUnits);
      const remainingPages = Math.max(0, Math.min(previousBudget.maxVisualPages, available.maxVisualPages) - prior.length);
      job.priorPictureUnits = imageUnitsUsed;
      job.visualBudget = {
        ...available,
        maxOutputFrames: Math.min(available.maxOutputFrames, frameContextCapacity(remainingImageUnits, available),
          Math.max(0, (job.frameSettings.maxOutputFrames ?? Infinity) - priorFrames),
          remainingPages * available.maxSheetsPerPage * available.framesPerSheet),
        maxImageContextUnits: remainingImageUnits,
        maxVisualPages: remainingPages,
        ...(job.noteTranscriptionTokens !== undefined && { noteTranscriptionTokens: job.noteTranscriptionTokens }),
      };
    } else {
      job.visualBudget = getBudget(job, false, 0, 'high', undefined, null);
      job.spectrogramController?.abort();
      job.spectrogramNextOffset = job.includeSpectrogram && job.audioAnalysisSelected && !job.audioAnalysisDelivered ? 0 : null;
      delete job.spectrogramPages;
      delete job.lastSpectrogram;
      delete job.spectrogramPlan;
      delete job.spectrogramStatus;
      delete job.spectrogramUsage;
      delete job.evidenceFinalization;
      delete job.audioAnalysisWork;
    }
    job.framesReturned = 0;
    job.nextOffset = 0;
    delete job.reason;
    delete job.lastFrameTime;
    delete job.lastPage;
    delete job.frameMetadataBudget;
    delete job.liveFrameMetadataReserve;
    job.stage = 'keyframe_planning';
    const previous = job.visual;
    delete job.visual;
    job.fallbackWork = (async () => {
      if (previous?.directory) await rm(previous.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      if (job.controller.signal.aborted || !job.source) {
        failVisual(job, 'local_source_unavailable_for_keyframes');
        return;
      }
      if (!fallbackFrameLimit(job.visualBudget)) {
        failVisual(job, 'keyframe_image_context_budget');
        return;
      }
      await waitForSpeechCues(job);
      job.controller.signal.throwIfAborted();
      const speechSegments = job.speech?.segments;
      const needsSpeechCues = speechSegments?.length && !job.keyframePlanUsedSpeech;
      if ((!job.preflight?.keyframes?.groups?.length || needsSpeechCues) &&
          job.preflight?.fallbackReason !== 'frame_scan_timeout') {
        const keyframePlan = await plan({
          source: job.source, directory: job.directory, signal: job.controller.signal,
          budget: { ...job.visualBudget, maxOutputFrames: 0, maxKeyframes: fallbackFrameLimit(job.visualBudget) },
          tryFullFrames: false, keyframesOnly: true, speechSegments, sourceMetadata: job.sourceMetadata,
          onProgress: () => advanceProgress(job),
        }).catch(error => {
          if (mediaInterruption(error)) throw error;
          return null;
        });
        if (keyframePlan && (!job.preflight?.keyframes?.groups?.length || keyframePlan.scanComplete)) {
          job.preflight = keyframePlan;
          job.keyframePlanUsedSpeech = Boolean(speechSegments?.length);
        }
        if (!reason && keyframePlan?.fallbackReason === 'frame_scan_timeout' && canRetrySource?.(job)) {
          job.modeUsed = 'pending';
          return 'frame_scan_timeout';
        }
      }
      let seekPlan;
      if (!job.preflight?.scanComplete && seekKeyframes) {
        seekPlan = await seekKeyframes({
          source: job.source, directory: job.directory, durationSeconds: job.durationSeconds,
          maxFrames: fallbackFrameLimit(job.visualBudget), signal: job.controller.signal,
          layout: job.visualBudget.sheetLayout, captureOcr: captureOcr?.(job, [true]) ?? false,
        }).catch(error => {
          if (mediaInterruption(error)) throw error;
          return null;
        });
      }
      if (!preserveAudio) {
        job.visualBudget = await allocateKeyframeEvidence(job);
      }
      if (!fallbackFrameLimit(job.visualBudget)) {
        failVisual(job, 'keyframe_image_context_budget');
        return;
      }
      let seekFailure;
      if (seekPlan?.groups.length) {
        seekFailure = await loadKeyframeEvidence(job, seekPlan.groups, !seekPlan.complete, seekPlan.decoderFor);
        if (!seekFailure) return;
      }
      const groups = job.preflight?.keyframes?.groups ?? [];
      job.sampledFrames = groups.length;
      const failure = groups.length
        ? await loadKeyframeEvidence(job, groups, !job.preflight.scanComplete)
        : seekFailure ?? 'keyframe_evidence_unavailable';
      if (failure) failVisual(job, failure);
    })().catch(error => {
      failVisual(job, mediaInterruption(error) ?? 'keyframe_render_failed');
    }).finally(() => {
      delete job.fallbackWork;
      releaseFinished(job);
    });
    return job.fallbackWork;
  };
}
