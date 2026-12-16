import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { describeCoverage, framePageResponseBytes, loadFramePage, measureFramePageMetadata, mediaInterruption,
  stageFrameEvidence } from './frame-evidence-output.mjs';
import { compactAudioAnalysis } from './audio-analysis-delivery.mjs';
import { allocateEvidenceContext, evidenceWeights, selectEvidenceAllocation } from './evidence-allocation.mjs';
import { noAudioTrack, skippedAudioAnalysis } from './audio-track-status.mjs';
import { deliverMusicNotes, formatMusicNotes, isMusicNoteEnvironmentFailure, musicNotePlan,
  selectNoteRanges } from './music-note-delivery.mjs';
import { countTranscriptPayload, estimateTranscriptTokens } from './transcript-delivery.mjs';
import { hasSubtitleCandidates } from './subtitle-transcript.mjs';
import { createVideoWorkspace } from './stale-video-workspaces.mjs';
import { siteAuthorizationVersion } from './site-authorization.mjs';
import { createKeyframeFallback } from './smart-frame-keyframes.mjs';
import { createSmartFrameSpectrogram, spectrogramSummary } from './smart-frame-spectrogram.mjs';
import { createSmartOcr } from './smart-frame-ocr.mjs';
import { createTextEngine } from './text-engine.mjs';
import { planVocalSeparation } from './vocal-separation.mjs';
import { rawSpeechForDiarization } from './speaker-turns.mjs';
import { createFrameDeliveryLedger, measureFrameDelivery } from './frame-delivery-ledger.mjs';
import { buildInterruptedDelivery } from './interrupted-frame-delivery.mjs';
import { createFrameSnapshotStore, restrictSnapshotChartOffsets, snapshotContainsPage, snapshotRequestKey } from './frame-snapshot-store.mjs';
import {
  computeSheetLayout, defaultFrameBudget, estimateFrameOutput, fallbackFrameLimit, measuredImageBytes, PAGE_METADATA_BYTES,
  resolveVideoFrameBudget, spectrogramContextDemand, visualBudgetReason,
} from './video-frame-budget.mjs';

const DELIVERY_GRACE_MS = 130_000;
const MAX_ACTIVE_JOBS = 3;
const parsedGatewayWait = Number(process.env.VIDEO_ANALYSIS_GATEWAY_WAIT_MS);
const DEFAULT_GATEWAY_WAIT_MS = Number.isFinite(parsedGatewayWait) && parsedGatewayWait >= 1000
  ? Math.min(50_000, parsedGatewayWait) : 45_000;
const SHEET_TIERS = ['high', 'medium', 'low'];
const CHART_PAGE_METADATA_RESERVE = 512;
const TIER_LIMITS = new Set(['image_context_budget', 'output_frame_budget', 'tool_call_budget',
  'tool_response_budget', 'image_transfer_limit', 'compression_tracking_limit', 'frame_render_timeout']);

function workspacePathTooLong(error, directory) {
  if (process.platform !== 'win32' || error?.code !== 'ENAMETOOLONG') return false;
  if (!directory || typeof error.path !== 'string') return true;
  const route = relative(directory, error.path);
  return !isAbsolute(route) && route !== '..' && !route.startsWith('..' + sep);
}

function preparationFailure(error, directory) {
  return workspacePathTooLong(error, directory) ? 'cache_path_too_long' : 'source_preparation_failed';
}

const TERMINAL_VIDEO = ['completed', 'partial', 'failed', 'cancelled', 'stopped'];

function needsSpectrogramSource(job) {
  return job.spectrogramNextOffset !== null && job.source?.status === 'ok' &&
    !['no_audio', 'silent'].includes(job.spectrogramFailure?.reason);
}

function wantsChart(job) {
  return job.includeSpectrogram && (job.modeUsed !== 'keyframes' || job.allowKeyframeSpectrogram ||
    job.fallbackReason === 'host_payload_limit') && !job.audioSourceFailure &&
    !['no_audio', 'silent'].includes(job.audioPreflight?.reason);
}

function coverageKind(job) {
  if (job.modeUsed === 'full') return 'every_frame';
  if (job.modeUsed === 'keyframes') return 'sampled_keyframes';
  if (job.modeUsed === 'compressed') {
    return job.preflight?.sampling?.strategy === 'native' ? 'merged_intervals' : 'sampled_and_merged_intervals';
  }
  return 'pending';
}

const noteModePriority = { off: 0, excerpts: 1, full: 2 };

function isNoteUpgrade(requested, current) {
  return noteModePriority[requested] > noteModePriority[current];
}

export function createSmartFrameJobs({
  budget, getBudget: getSettings = () => budget, prepare, probe, plan, decode, seekKeyframes,
  transcribe, transcriptDelivery, renderSpectrogram, inspectAudio, analyzeAudio, transcribeNotes, midiOutputDirectory,
  frameOcr, compressOcr, engineAdapter, vocalSeparation, labelSpeakerTurns,
  onDelivery, onStage,
  idleTimeoutMs, now = () => performance.now(), gatewayWaitMs = DEFAULT_GATEWAY_WAIT_MS,
  snapshotTtlMs = 300_000, progressIntervalMs = 5000, persistSnapshots = false,
  modelDelivery = true,
}) {
  const jobs = new Map();
  const snapshotStore = persistSnapshots ? createFrameSnapshotStore() : undefined;
  void snapshotStore?.sweep();
  const exposedOcrReplies = new WeakSet();
  function getEngineJob(job) {
    if (!Object.hasOwn(job, 'engineJob')) {
      try {
        job.engineJob = engineAdapter?.createJob({ jobId: job.id, settings: job.frameSettings, signal: job.controller.signal });
      } catch { job.engineJob = undefined; }
    }
    return job.engineJob;
  }
  function textEngine(job) {
    if (!Object.hasOwn(job, 'textEngine')) {
      job.textEngine = createTextEngine(getEngineJob(job), { directory: job.directory,
        durationMs: Math.round(job.durationSeconds * 1000), signal: job.controller.signal });
    }
    return job.textEngine;
  }
  const trackedOcr = frameOcr && {
    available(options) {
      const engine = frameOcr.available(options);
      if (!engine?.recognize) return engine;
      return { ...engine, async recognize(...args) {
        const frames = await engine.recognize(...args);
        const job = jobs.get(options.jobId);
        if (job && frames?.length) advanceProgress(job);
        return frames;
      } };
    },
    analyze: options => frameOcr.analyze(options),
  };
  const ocr = createSmartOcr({ frameOcr: trackedOcr, standaloneBase: ocrOnlyBase, getEngineJob: engineAdapter && getEngineJob,
    compressOcr: compressOcr ?? (engineAdapter && ((job, input) => textEngine(job)?.(input))) });
  const { prepareSpectrogram, nextSpectrogram, commitSpectrogram } = createSmartFrameSpectrogram({
    renderSpectrogram: renderSpectrogram && (async (source, range, directory, signal) => {
      const chart = await renderSpectrogram(source, range, directory, signal);
      if (chart?.status === 'ok') {
        const job = [...jobs.values()].find(active => active.directory === directory);
        if (job) advanceProgress(job);
      }
      return chart;
    }),
    releaseFinished, onInterrupted: interrupt,
  });
  const beginKeyframes = createKeyframeFallback({
    plan, seekKeyframes, renderVisual, installVisual, failVisual, releaseFinished,
    budgetSnapshot, frameCounts, getBudget, allocateKeyframeEvidence, captureOcr: ocr.capture, advanceProgress,
    canRetrySource: job => nextSourceHeight(job) !== undefined,
  });

  function repeats(job) {
    return job.modeUsed === 'compressed' ? (job.preflight?.repeatedRanges ?? []) : [];
  }

  function describeJobCoverage(job, groups, kind) {
    const pictureRange = job.preflight?.scanComplete ? {
      startSeconds: Math.max(0, job.preflight.firstFrameSeconds),
      endSeconds: Math.min(job.durationSeconds, job.preflight.decodedThroughSeconds),
    } : undefined;
    return describeCoverage(groups, job.durationSeconds, kind, pictureRange, repeats(job));
  }

  function notifyStateChange(job) {
    for (const handler of job.waiters ?? []) handler();
  }

  async function awaitJobStateChange(job, predicate, { signal, transport, onProgress } = {}) {
    if (signal?.aborted) interrupt(job, 'client_disconnected');
    if (predicate() || job.snapshot || job.cancelling) return;
    const wake = Promise.withResolvers();
    function stop() {
      interrupt(job, 'client_disconnected');
      wake.resolve();
    }
    function changed() {
      if (predicate() || job.snapshot || job.cancelling) wake.resolve();
      else if (onProgress && (reportedStage !== job.stage || reportedMode !== job.modeUsed)) progress();
    }
    let sequence = 0;
    let reportedStage = job.stage;
    let reportedMode = job.modeUsed;
    function progress() {
      reportedStage = job.stage;
      reportedMode = job.modeUsed;
      try {
        void Promise.resolve(onProgress?.({ progress: ++sequence, message: job.stage ?? job.status })).catch(() => {});
      } catch { /* Progress is optional and does not affect delivery. */ }
    }
    job.waiters.add(changed);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const timeout = transport === 'stdio' ? setTimeout(() => wake.resolve('gateway_wait_limit'), gatewayWaitMs) : undefined;
    const keepalive = onProgress ? setInterval(progress, progressIntervalMs).unref() : undefined;
    changed();
    try { return await wake.promise; }
    finally {
      clearTimeout(timeout);
      clearInterval(keepalive);
      job.waiters.delete(changed);
      signal?.removeEventListener('abort', stop);
    }
  }

  async function waitForResult(job, work, options) {
    let result, failure, done = false;
    void Promise.resolve(work).then(value => { result = value; }, error => { failure = error; }).finally(() => {
      done = true;
      notifyStateChange(job);
    });
    const wakeReason = await awaitJobStateChange(job, () => done, options);
    if (job.snapshot) return snapshotReply(job);
    if (failure) throw failure;
    if (!done && wakeReason === 'gateway_wait_limit') {
      const { plannedFrames, sampledFrames, encodedFrames } = frameCounts(job);
      return { data: {
        jobId: job.id, status: 'background_processing', reason: wakeReason,
        stage: job.stage ?? job.status, plannedFrames, sampledFrames, encodedFrames, speechStatus: job.speechStatus,
        spectrogramStatus: job.spectrogramStatus, backgroundRunning: true,
        message: 'Analysis continues. Call the same tool with the same arguments to wait for the result.',
      } };
    }
    return done ? result : { data: summary(job) };
  }

  function budgetSnapshot(value) {
    if (!value) return null;
    const { modelProfile, contextTokens, usableContextTokens, textTokens, outputReserveTokens, transcriptTokens,
      imageContextPercent, imageContextUnits, maxImageContextUnits, maxOutputFrames, outputFrameBudgetReason,
      spectrogramContextLimit, audioAnalysisContextLimit, netAudioContextUnits, netMediaContextUnits, audioTextPool,
      lifecycleContextUnits, evidenceContextUnits,
      ocrContextLimit,
      mainContextLimit, audioContextLimit, audioAnalysisTokens, spectrogramContextUsed,
      noteTranscriptionContextLimit, noteTranscriptionTokens, noteMaxAudioSharePercent, allowModelEarlyStop,
      maxResponseBytes, maxVisualPages, imageTokenCounting } = value;
    return { modelProfile, contextTokens, usableContextTokens, textTokens, outputReserveTokens, transcriptTokens, imageContextPercent,
      imageContextUnits, frameContextUnits: maxImageContextUnits, maxOutputFrames, outputFrameBudgetReason,
      spectrogramContextLimit, audioAnalysisContextLimit, netAudioContextUnits, netMediaContextUnits, audioTextPool,
      lifecycleContextUnits, evidenceContextUnits,
      ...(ocrContextLimit !== undefined && { ocrContextLimit }),
      mainContextLimit, audioContextLimit, audioAnalysisTokens, spectrogramContextUsed,
      noteTranscriptionContextLimit, noteTranscriptionTokens, noteMaxAudioSharePercent, allowModelEarlyStop,
      maxResponseBytes, maxVisualPages, imageTokenCounting };
  }

  function frameCounts(job, deliveredFrames = job.framesReturned) {
    return { plannedFrames: job.plannedFrames ?? 0, sampledFrames: job.sampledFrames ?? 0,
      encodedFrames: job.cancelling && job.visualPending ? 0 : job.encodedFrames ?? 0, deliveredFrames };
  }

  function summary(job) {
    const audioOnly = job.mediaType === 'audio';
    const visual = job.cancelling && job.visualPending ? undefined : job.visual;
    const currentPlannedFrameCount = visual?.counts.frames ??
      (job.status === 'stopped' && !job.priorDelivered ? job.preflight?.outputFrameCount ?? 0 : 0);
    const originalFrameCount = job.preflight?.originalFrameCount ?? null;
    const kind = coverageKind(job);
    const groups = visual?.groups ?? [];
    const prior = TERMINAL_VIDEO.includes(job.status) ? job.priorDelivered : undefined;
    const deliveredFrames = job.framesReturned + (prior?.frames ?? 0);
    const plannedOutputFrameCount = currentPlannedFrameCount + (prior?.frames ?? 0);
    const currentCoverage = !audioOnly && describeJobCoverage(job, groups.slice(0, job.framesReturned), kind);
    const deliveredCoverage = prior
      ? describeJobCoverage(job, [...prior.covered, ...currentCoverage.covered].sort((a, b) => a.startSeconds - b.startSeconds), kind)
      : currentCoverage;
    const estimate = estimateFrameOutput(job.preflight?.retainedFrameCount, job.visualBudget);
    const sheetLayout = job.visualBudget?.sheetLayout;
    const repeatRangeCount = visual ? repeats(job).length : 0;
    return {
      mediaType: job.mediaType, sourceMediaType: job.sourceMediaType, analysisScope: job.analysisScope,
      deepAudioAnalysis: job.deepAudioAnalysis, noteTranscriptionMode: job.noteTranscriptionMode,
      noteTranscriptionRequested: job.noteTranscriptionMode !== 'off',
      allowModelEarlyStop: Boolean(job.frameSettings.allowModelEarlyStop),
      jobId: job.id, mode: audioOnly ? 'audio' : job.modeUsed === 'keyframes' ? 'keyframes' : 'all_frames', modelProfile: job.frameSettings.modelProfile,
      ...(job.localVideoId && { localVideoId: job.localVideoId }),
      modeUsed: job.modeUsed, status: job.status, title: job.title, durationSeconds: job.durationSeconds,
      ...(job.ocr?.coverageReport && { ocrCoverage: job.ocr.coverageReport }),
      ...(job.ocr?.archive && { ocrArchiveId: job.ocr.archive.archiveId, ocrInformation: job.ocr.information }),
      nextOffset: job.nextOffset, framesReturned: deliveredFrames, originalFrameCount,
      outputFrameCount: deliveredFrames, plannedOutputFrameCount,
      ...frameCounts(job, deliveredFrames),
      stage: job.stage ?? 'source_preparation',
      ...(job.earlyStopReason && { earlyStopReason: job.earlyStopReason }),
      ...(process.platform === 'win32' && { sourceHeightUsed: job.sourceHeightUsed ?? null }),
      ...(job.sourceDowngradeReason && { sourceHeightRequested: job.sourceHeightRequested,
        sourceDowngradeReason: job.sourceDowngradeReason }),
      ...(sheetLayout && { sheetTier: sheetLayout.tier, sheetOrientation: sheetLayout.orientation,
        framesPerSheet: sheetLayout.framesPerSheet, sheetLayout }),
      ...(job.sourceRetryFailure && { sourceRetryFailure: job.sourceRetryFailure }),
      ...(job.audioSourceFailure && {
        audioSourceStatus: 'unavailable', audioSourceFailure: job.audioSourceFailure,
        audioSourceMessage: job.audioSourceFailure === 'rate_limited'
          ? 'The picture is available. The audio source was rate-limited; retry later.'
          : job.audioSourceFailure === 'media_rejected'
            ? 'The picture is available. The audio source could not be read after refreshing its media addresses.'
            : 'The picture is available. The audio source requires site authorization.',
      }),
      ...(job.evidenceWeights && { evidenceWeights: job.evidenceWeights }),
      ...(job.evidenceModeWeights && { evidenceModeWeights: job.evidenceModeWeights }),
      ...(job.intactCheck && { intactCheck: job.intactCheck }),
      ...(job.fallbackDetail && { fallbackDetail: job.fallbackDetail }),
      compressionRatio: originalFrameCount > 0 && currentPlannedFrameCount > 0
        ? Number((1 - currentPlannedFrameCount / originalFrameCount).toFixed(6)) : null,
      fallbackTriggered: Boolean(job.fallbackReason), fallbackReason: job.fallbackReason ?? null,
      ...(!audioOnly && { coverage: describeJobCoverage(job, groups, kind),
        deliveredCoverage }),
      ...(audioOnly && job.status === 'stopped' && {
        deliveredCoverage: describeCoverage(job.spectrogramDeliveredThroughSeconds > 0
          ? [{ startSeconds: 0, endSeconds: job.spectrogramDeliveredThroughSeconds }] : [],
        job.durationSeconds, 'spectrogram_pages'),
      }),
      transcriptStatus: job.speechStatus, transcriptReason: job.speech?.reason,
      ...(job.speechChoice && { transcriptTokenCount: job.speechChoice.count, transcriptDelivery: job.speechChoice.payload.delivery }),
      transcriptTool: 'get_video_frame_transcript',
      ...(!audioOnly && { pageTool: 'get_video_frame_page' }),
      repeatRangeCount,
      ...(repeatRangeCount > 0 && { repeatRangeTool: 'get_video_repeated_ranges' }),
      ...(job.preflight && {
        frameRate: job.preflight.frameRate ?? null,
        decodedFrameCount: job.preflight.decodedFrameCount,
        scanComplete: job.preflight.scanComplete,
        sourceWidth: job.preflight.sourceWidth,
        sourceHeight: job.preflight.sourceHeight,
        estimatedOriginalFrameCount: job.preflight.estimatedFrameCount,
        estimatedUncompressedVisualOutput: estimateFrameOutput(originalFrameCount ?? job.preflight.estimatedFrameCount, job.visualBudget),
        ...(job.preflight.sampling && { sampling: job.preflight.sampling }),
        ...(job.preflight.modeUsed === 'compressed' && {
          compressionCandidateCount: job.preflight.retainedFrameCount,
          estimatedCompressedVisualOutput: estimate,
        }),
      }),
      ...(visual && {
        visualBudgetUsed: visual.counts,
        outputImageWidth: visual.width,
        outputImageHeight: visual.height,
      }),
      ...(job.frameMetadataBudget && { frameMetadataBudget: job.frameMetadataBudget }),
      ...(job.visualBudget && { budget: budgetSnapshot(job.visualBudget) }),
      ...(job.priorFrames !== undefined && { framesBeforeFallback: job.priorFrames }),
      ...(job.reason && { reason: job.reason }),
      ...((job.lastFrameTime ?? prior?.lastFrameTime) !== undefined && {
        lastFrameSeconds: Math.max(job.lastFrameTime ?? 0, prior?.lastFrameTime ?? 0) }),
      ...spectrogramSummary(job),
      ...(job.status === 'stopped' && { spectrogramEnabled: false, spectrogramNextOffset: null }),
    };
  }

  function pagePayload(job, page, nextOffset) {
    const { offset, sheets } = page;
    if (offset === 0 || nextOffset === null || job.status !== 'running') {
      return { ...summary(job), offset, nextOffset, sheets };
    }
    return {
      jobId: job.id, offset, nextOffset, status: job.status, stage: job.stage,
      modeUsed: job.modeUsed, framesReturned: job.framesReturned,
      plannedOutputFrameCount: job.visual.counts.frames, lastFrameSeconds: job.lastFrameTime,
      ...(job.fallbackReason && { fallbackTriggered: true, fallbackReason: job.fallbackReason }),
      ...(job.reason && { reason: job.reason }),
      ...(job.ocr?.coverageReport && { ocrCoverage: job.ocr.coverageReport }),
      sheets,
    };
  }

  function projectedFramePages(job) {
    return job.visual.pages.map((page, index, pages) => {
      const nextOffset = pages[index + 1]?.offset ?? null;
      const state = {
        ...job, nextOffset, framesReturned: page.offset + page.groups.length,
        lastFrameTime: page.groups.at(-1).frameSeconds,
        ...(nextOffset === null && { status: job.visualTerminal, stage: 'finished' }),
      };
      return pagePayload(state, page, nextOffset);
    });
  }

  function withLiveFrameState(job, payload) {
    return { ...payload,
      ...(Object.hasOwn(payload, 'spectrogramNextOffset') && { spectrogramNextOffset: job.spectrogramNextOffset }),
      ...(payload.budget && job.noteTranscriptionTokens !== undefined && {
        budget: { ...payload.budget, noteTranscriptionTokens: job.noteTranscriptionTokens },
      }),
    };
  }

  function frameStateReserve(job, payload) {
    let reserve = 0;
    if (Object.hasOwn(payload, 'spectrogramNextOffset')) {
      const lastChartOffset = Math.max(0, (job.spectrogramPages?.length ?? 1) - 1);
      const current = JSON.stringify(payload.spectrogramNextOffset).length;
      reserve += Math.max(4, String(lastChartOffset).length, current) - current;
    }
    if (payload.budget && transcribeNotes && (job.notePlan || job.rawAudioAnalysis?.status === 'ready')) {
      const maxNoteTokens = payload.budget.netMediaContextUnits;
      const usedNoteTokens = payload.budget.noteTranscriptionTokens;
      reserve += usedNoteTokens === undefined ? JSON.stringify({ noteTranscriptionTokens: maxNoteTokens }).length
        : Math.max(0, String(maxNoteTokens).length - String(usedNoteTokens).length);
    }
    // When a live value grows, the terminal metadata totals can grow too.
    return reserve ? reserve + 8 : 0;
  }

  function freezeFramePage(job, page, index, nextOffset) {
    const planned = job.visual.pagePayloads?.[index] ?? pagePayload(job, page, nextOffset);
    let payload = withLiveFrameState(job, planned);
    if (nextOffset !== null || !job.frameMetadataBudget || !job.liveFrameMetadataReserve) return payload;
    const delivered = job.visual.pages.slice(0, index).map(previous => previous.replyData);
    const measure = () => measureFramePageMetadata(job.visual.counts, [...delivered, payload]);
    let metadata = measure();
    for (let attempt = 0; attempt < 8; attempt++) {
      payload = { ...payload, frameMetadataBudget: metadata };
      const updated = measure();
      if (updated.estimatedMetadataUnits === metadata.estimatedMetadataUnits) {
        job.frameMetadataBudget = metadata;
        job.liveFrameMetadataReserve = 0;
        return payload;
      }
      metadata = updated;
    }
    return payload;
  }

  function backgroundWork(job) {
    return job.preparing || job.fallbackWork || job.speechStatus === 'pending' ||
      job.spectrogramPrepareWork || job.audioAnalysisPending || job.spectrogramWork || job.pageWork ||
      job.semanticSpeechWork || job.noteRequest?.work;
  }

  function observeProgress(job) {
    if (job.controller.signal.aborted) return;
    const fingerprint = [job.stage, job.status, job.progressCount, job.encodedFrames, job.sampledFrames,
      job.framesReturned, job.ocr?.coverageReport?.recognizedFrames, job.ocr?.finished, job.speechStatus, job.speechFinalized,
      job.rawAudioAnalysis?.status, job.spectrogramStatus, job.spectrogramNextOffset, job.audioAnalysisStatus,
      job.noteDeliveries?.size].join('|');
    if (fingerprint === job.progressFingerprint) return;
    job.progressFingerprint = fingerprint;
    job.lastProgressAt = now();
    delete job.stallGraceUntil;
    notifyStateChange(job);
  }

  function advanceProgress(job) {
    job.progressCount++;
    observeProgress(job);
  }

  function reportStage(job, stage, previousStage, reason) {
    try {
      onStage?.({ jobId: job.id, stage, previousStage, elapsedMs: Math.round(now() - job.createdAt),
        ...(reason && { reason }) });
    } catch { /* Diagnostics must not interfere with the task. */ }
  }

  function expire(job, reason) {
    job.cancelling = true;
    job.status = 'cancelled';
    job.reason = reason;
    job.nextOffset = job.spectrogramNextOffset = null;
    jobs.delete(job.id);
    notifyStateChange(job);
    void dispose(job);
    reportStage(job, 'expired', job.stage, reason);
  }

  function touch(job) {
    if (jobs.get(job.id) !== job) return false;
    if (job.snapshot) return Date.now() < job.snapshot.expiresAt;
    clearTimeout(job.expiry);
    const time = now();
    const stallMs = (job.frameSettings.jobStallTimeoutSeconds ?? defaultFrameBudget.jobStallTimeoutSeconds) * 1000;
    const maxMs = (job.frameSettings.jobMaxDurationMinutes ?? defaultFrameBudget.jobMaxDurationMinutes) * 60_000;
    const maxDeadline = job.createdAt + maxMs;
    if (time >= maxDeadline) {
      expire(job, 'job_max_duration_exceeded');
      return false;
    }
    const idleMs = idleTimeoutMs > 0 && idleTimeoutMs < 60_000 ? idleTimeoutMs : stallMs;
    const busy = backgroundWork(job);
    const lastActivity = Math.max(job.lastClientAt, job.lastProgressAt);
    let deadline = lastActivity + (busy ? stallMs : idleMs);
    if (busy && time >= deadline) {
      // A single grace interval may cover a worker with no partial results.
      job.stallGraceUntil ??= deadline + stallMs;
      deadline = job.stallGraceUntil;
    }
    if (time >= deadline) {
      expire(job, 'job_stall_timeout');
      return false;
    }
    const delay = Math.min(deadline - time, maxDeadline - time, idleMs);
    job.expiry = setTimeout(() => touch(job), Math.ceil(delay)).unref();
    return true;
  }

  function clientActivity(job) {
    job.lastClientAt = now();
    delete job.stallGraceUntil;
    return touch(job);
  }

  function interrupt(job, reason) {
    if (job.snapshot || job.cancelling) return job.snapshot;
    if (job.controller.signal.aborted) return;
    const stage = job.stage ?? 'source_preparation';
    const pages = [...(job.visual?.pages ?? job.stagedPages ?? [])];
    const groups = pages.flatMap(page => page.groups);
    const deliveredCoverage = summary(job).deliveredCoverage;
    const speech = job.speechStatus === 'ready' ? job.speech : job.fusedSpeech?.status === 'ready' ? job.fusedSpeech : job.partialSpeech;
    const chartPages = [...(job.spectrogramPages ?? job.stagedChartPages ?? [])];
    let recognized = job.ocr?.archive?.items;
    if (!recognized && job.ocr?.readCheckpoint) {
      try { recognized = job.ocr.readCheckpoint(speech?.segments); }
      catch { /* Evidence from other tracks remains available. */ }
    }
    const ocrItems = (recognized ?? []).filter(item =>
      !job.ocr.itemIds?.has(item.itemId) && !job.ocr.queriedIds?.has(item.itemId));
    const originallySent = pages.filter(page => job.ledger?.hasSent('frame:' + job.ledger.generation() + ':' + page.offset))
      .map(page => page.offset);
    job.snapshot = { reason, stage, pages, deliveredCoverage, speech, ocrItems,
      chartPages,
      chartSent: new Set((job.spectrogramPages ?? []).flatMap((page, index) =>
        job.ledger?.hasSent('chart:' + index) ? [index] : [])),
      analyzedCoverage: job.mediaType === 'audio' ? undefined : describeJobCoverage(job, groups, coverageKind(job)),
      speechStatus: speech ? 'ready' : job.speechStatus === 'disabled' ? 'disabled' : 'unavailable',
      speechDelivered: Boolean(job.deliverySpeechSeen), audioAnalysis: job.lastSpectrogram?.data.audioAnalysis ?? job.rawAudioAnalysis,
      audioDelivered: Boolean(job.audioAnalysisDelivered), spectrogramStatus: job.spectrogramStatus === 'ready' ? 'ready' : 'unavailable',
      notes: job.reservedNoteDelivery ?? job.noteDeliveries?.values().next().value, maxResponseBytes: job.visualBudget?.maxResponseBytes ?? getBudget(job, false).maxResponseBytes,
      sent: new Set(originallySent), originalSent: new Set(originallySent),
      replies: new Map(), expiresAt: Date.now() + snapshotTtlMs };
    job.cancelling = true;
    job.status = groups.length || speech || ocrItems.length || job.snapshot.audioAnalysis?.status === 'ready' || chartPages.length ? 'partial' : 'failed';
    job.reason = reason;
    job.stage = 'finished';
    job.nextOffset = job.spectrogramNextOffset = null;
    clearTimeout(job.releaseTimer);
    clearTimeout(job.expiry);
    job.ledger?.nextGeneration();
    job.ledger?.plan({ picture: 0, speech: 0, ocr: 0, chart: 0, dsp: 0, notes: 0 });
    job.snapshot.saved = snapshotStore?.save(job, job.snapshot).then(() => true, () => false);
    job.controller.abort();
    job.spectrogramController?.abort();
    if (job.sourceDirectory && job.source) {
      retireSource(job, job.source, job.sourceDirectory);
      delete job.source;
      delete job.sourceDirectory;
    }
    job.expiry = setTimeout(() => {
      jobs.delete(job.id);
      void Promise.allSettled([job.snapshot?.saved, job.snapshot?.queue]).then(() => dispose(job));
    }, snapshotTtlMs).unref();
    notifyStateChange(job);
    return job.snapshot;
  }

  function snapshotReply(job, offset, kind = 'read', request) {
    const snapshot = job.snapshot;
    if (kind === 'read' && snapshot.originalSent.has(offset)) return { error: 'already_delivered' };
    const initialReply = snapshot.replies.get('initial');
    const initial = kind === 'read' && (offset === undefined || offset === 0 && !initialReply);
    const key = initial ? 'initial' : snapshotRequestKey(kind, offset, request);
    const refreshChartOffsets = reply => reply.keyframes
      ? { ...reply, keyframes: restrictSnapshotChartOffsets(reply.keyframes, snapshot) } : reply;
    const previous = snapshot.replies.get(key);
    if (previous) return previous.then(refreshChartOffsets);
    if (!initial && kind === 'read' && offset !== 0 && !snapshot.pages.some(page => page.offset === offset)) {
      return { error: 'invalid_offset' };
    }
    const work = Promise.resolve(snapshot.queue).then(async () => {
      if (!initial && kind === 'read') {
        if (offset === 0 && initialReply) {
          const first = await initialReply;
          if (snapshotContainsPage(first.keyframes, offset) || !snapshot.pages.some(page => page.offset === offset)) {
            return refreshChartOffsets(first);
          }
        }
        if (snapshot.sent.has(offset)) return { error: 'already_delivered' };
      }
      const payload = await buildInterruptedDelivery(job, snapshot, initial ? undefined : offset ?? 0,
        speechFitter(job), kind, request);
      const reply = { keyframes: payload };
      if (!payload.isError && snapshot.saved && await snapshot.saved) {
        await snapshotStore.remember(job.id, key, payload,
          job.ledger?.snapshot().remaining ?? 80000, [...snapshot.sent], [...snapshot.chartSent], snapshot.deliveredCoverage,
          { speechDelivered: snapshot.speechDelivered, audioDelivered: snapshot.audioDelivered,
            omittedBudgetOffsets: snapshot.omittedBudgetOffsets, unavailableCachedOffsets: snapshot.unavailableCachedOffsets,
            omittedSpectrogramBudgetOffsets: snapshot.omittedSpectrogramBudgetOffsets,
            unavailableSpectrogramOffsets: snapshot.unavailableSpectrogramOffsets }).catch(() => {});
      }
      return reply;
    });
    snapshot.replies.set(key, work);
    snapshot.queue = work.then(reply => {
      if (reply.error || reply.keyframes?.isError) snapshot.replies.delete(key);
    }, () => { snapshot.replies.delete(key); });
    return work;
  }

  function speechFitter(job) {
    return (speech, limit) => {
      if (transcriptDelivery) return transcriptDelivery.deliverForBudget(speech, { availableTokens: limit, jobId: job.id });
      const segments = [];
      let available = limit;
      for (const segment of speech.segments) {
        available -= estimateTranscriptTokens(segment);
        if (available < 0) break;
        segments.push(segment);
      }
      return { status: 'ready', segments };
    };
  }

  async function recoverSnapshot(jobId, token, offset, kind, request) {
    const payload = await snapshotStore?.recover(jobId, token, offset, kind, async (state, requestedOffset, requestedKind, selector) => {
      const job = { id: jobId, snapshotToken: token, durationSeconds: state.durationSeconds,
        frameSettings: { modelProfile: state.profile, transcriptShortTokens: state.transcriptShortTokens },
        ledger: createFrameDeliveryLedger({ jobId, netMediaContextUnits: state.remaining, lifecycleContextUnits: 0, profile: state.profile }) };
      const snapshot = { ...state, sent: new Set(state.sent), chartSent: new Set(state.chartSent) };
      const payload = await buildInterruptedDelivery(job, snapshot, requestedOffset, speechFitter(job), requestedKind, selector);
      return { payload, remaining: job.ledger.snapshot().remaining, sent: [...snapshot.sent], chartSent: [...snapshot.chartSent],
        deliveredCoverage: snapshot.deliveredCoverage, speechDelivered: snapshot.speechDelivered, audioDelivered: snapshot.audioDelivered,
        omittedBudgetOffsets: snapshot.omittedBudgetOffsets, unavailableCachedOffsets: snapshot.unavailableCachedOffsets,
        omittedSpectrogramBudgetOffsets: snapshot.omittedSpectrogramBudgetOffsets,
        unavailableSpectrogramOffsets: snapshot.unavailableSpectrogramOffsets };
    }, request);
    if (!payload || payload.error) return payload ?? { error: 'unknown_job' };
    return { keyframes: payload };
  }

  function dispose(job) {
    clearTimeout(job.releaseTimer);
    // A cancelled snapshot still needs its one-shot eviction. close() cancels it explicitly.
    if (!job.snapshot) clearTimeout(job.expiry);
    if (!job.cleanup) {
      job.controller.abort();
      job.cleanup = (async () => {
        await job.ready.catch(() => {});
        await job.fallbackWork?.catch(() => {});
        await job.speechWork?.catch(() => {});
        await Promise.all(job.retiredSources ?? []);
        await Promise.allSettled([job.audioPreflightWork, job.timedAudioPreflightWork, job.evidenceFinalization]);
        await job.spectrogramPrepareWork?.catch(() => {});
        await Promise.allSettled([job.rawAudioWork, job.notePreparationWork, job.audioAnalysisWork]);
        await job.spectrogramWork?.catch(() => {});
        await job.pageWork?.catch(() => {});
        await job.semanticSpeechWork?.catch(() => {});
        await job.noteRequest?.work?.catch(() => {});
        try {
          await job.source?.cleanup?.();
        } finally {
          if (job.directory) await rm(job.directory, { recursive: true, force: true, maxRetries: 4 });
        }
        delete job.source;
        delete job.spectrogramPages;
      })().catch(() => {});
    }
    return job.cleanup;
  }

  function releaseFinished(job) {
    if (job.controller.signal.aborted) return;
    observeProgress(job);
    if (!TERMINAL_VIDEO.includes(job.status) || needsSpectrogramSource(job) || job.audioAnalysisPending ||
        job.notePlan || job.releaseTimer || job.sourceReleased) return;
    void Promise.resolve(job.speechWork).then(() => {
      if (!TERMINAL_VIDEO.includes(job.status) || job.fallbackWork || job.notePlan || job.releaseTimer || job.sourceReleased) return;
      // Keep encoded pages for replay until idle, but release the raw media once fallback and notes no longer need it.
      job.releaseTimer = setTimeout(() => {
        delete job.releaseTimer;
        if (job.fallbackWork || job.notePlan || needsSpectrogramSource(job) || job.cancelling) return;
        job.sourceReleased = true;
        if (job.sourceDirectory) retireSource(job, job.source, job.sourceDirectory);
        delete job.source;
        delete job.sourceDirectory;
      }, job.modeUsed !== 'keyframes' && job.lastPage?.images?.length ? DELIVERY_GRACE_MS : 0).unref();
    });
  }

  function owns(job, conversation, snapshotToken) {
    return job && (job.conversation === conversation || Boolean(job.snapshot && snapshotToken && job.snapshotToken === snapshotToken));
  }

  function lookup(jobId, conversation, snapshotToken) {
    const job = jobs.get(jobId);
    if (owns(job, conversation, snapshotToken) && clientActivity(job)) return job;
  }

  async function cancel(jobId, conversation, localOnly = false) {
    const job = lookup(jobId, conversation);
    if (!job || (localOnly && !job.localVideoId)) return { error: 'unknown_job' };
    if (job.status === 'stopped') return { data: summary(job) };
    if (job.cancelling) await job.cleanup;
    if (job.status !== 'cancelled' && (!TERMINAL_VIDEO.includes(job.status) || backgroundWork(job) ||
        needsSpectrogramSource(job) || job.notePlan || job.visual?.pages.length || job.spectrogramPages?.length)) {
      job.cancelling = true;
      job.ledger?.nextGeneration();
      job.status = 'cancelled';
      job.stage = 'finished';
      job.nextOffset = null;
      job.spectrogramNextOffset = null;
      notifyStateChange(job);
      delete job.lastPage;
      delete job.lastSpectrogram;
      delete job.pendingSpectrogram;
      delete job.ocrTextOffset;
      delete job.ocrTextReply;
      job.pendingOcrReplies?.clear();
      if (job.speechStatus === 'pending' || job.speechStatus === 'failed') {
        job.speech = { reason: 'cancelled' };
        job.speechStatus = 'unavailable';
      }
      await dispose(job);
      touch(job);
    }
    return { data: summary(job) };
  }

  function deliveryPlan(job) {
    const budget = job.visualBudget;
    const spent = job.ledger.snapshot().spentByLeaf;
    return {
      picture: (job.priorPictureUnits ?? 0) + (job.frameMetadataBudget?.pictureContextUnits ?? 0) +
        (job.liveFrameMetadataReserve ?? 0),
      speech: job.speechCommitted && job.deliverySpeechSeen ? spent.speech : budget?.transcriptTokens ?? 0,
      ocr: job.deliveryOcrLimit ?? budget?.ocrContextLimit ?? 0,
      chart: job.spectrogramStatus === 'ready' ? job.spectrogramUsage?.contextUnits ?? 0 : 0,
      dsp: budget?.audioAnalysisTokens ?? 0,
      notes: job.deliveryNoteLimit ?? budget?.noteTranscriptionContextLimit ?? 0,
    };
  }

  function updateDeliveryPlan(job) {
    if (!job.ledger) return true;
    if (job.cancelling) {
      return job.ledger.plan({ picture: 0, speech: 0, ocr: 0, chart: 0, dsp: 0, notes: 0 });
    }
    return job.ledger.plan(deliveryPlan(job));
  }

  function replanDeferredOcr(job) {
    const plan = deliveryPlan(job);
    const deficit = job.ledger.planDeficit(plan);
    if (!deficit) return job.ledger.plan(plan);
    plan.ocr = Math.min(plan.ocr, Math.max(plan.ocr - deficit, job.ledger.snapshot().spentByLeaf.ocr));
    if (!job.ledger.plan(plan)) return false;
    job.deliveryOcrLimit = plan.ocr;
    return true;
  }

  function budgetStopReply(job, tool, maxResponseBytes) {
    const payload = { content: [{ type: 'text', text: JSON.stringify(job.budgetStop) }] };
    return job.ledger.commit(tool, payload, { useControl: true, maxResponseBytes })
      ? payload : { content: [], isError: true };
  }

  function closeChartForVisualBudget(job) {
    if (!job.includeSpectrogram || job.spectrogramNextOffset === null) return;
    if (job.spectrogramFailure) return;
    if (job.spectrogramStatus === 'ready' && updateDeliveryPlan(job)) return;
    job.spectrogramController?.abort();
    job.spectrogramStatus = 'unavailable';
    job.spectrogramFailure = { reason: 'media_context_budget' };
    commitSpectrogram(job, { data: { jobId: job.id, offset: job.spectrogramNextOffset,
      status: 'unavailable', reason: 'media_context_budget', nextOffset: null } });
  }

  function settleDeliveryAfterVisualStop(job) {
    if (updateDeliveryPlan(job) || replanDeferredOcr(job)) return;
    const plan = deliveryPlan(job);
    const deficit = job.ledger.planDeficit(plan);
    if (!deficit) return;
    const notesSpent = job.ledger.snapshot().spentByLeaf.notes;
    plan.notes = Math.min(plan.notes, Math.max(notesSpent, plan.notes - deficit));
    if (job.ledger.plan(plan)) job.deliveryNoteLimit = plan.notes;
  }

  function finishBudgetPage(job, offset, key, payload, maxResponseBytes) {
    const tool = 'get_video_frame_page';
    const ledger = job.ledger;
    const previous = job.visual?.pages ?? [];
    const generation = ledger.generation();
    const accepted = previous.filter(page => page.offset < offset && ledger.hasSent('frame:' + generation + ':' + page.offset));
    const current = previous.find(page => page.offset === offset);
    releaseFrameCandidate(job, offset, false);
    let retained = accepted;
    let response;
    if (offset === 0 && current?.sheets.length) {
      // Refit once against the live ledger using progressively shorter prefixes
      // of the already encoded first page. Keep the required sheet metadata.
      for (let length = current.sheets.length; length > 0; length--) {
        const sheets = current.sheets.slice(0, length);
        const images = payload.content.filter(block => block.type === 'image').slice(0, length);
        if (images.length !== length) continue;
        const frameCount = sheets.reduce((sum, sheet) => sum + sheet.frameRanges.length, 0);
        const groups = current.groups.slice(0, frameCount);
        const coverage = describeJobCoverage(job, groups, coverageKind(job));
        const data = { jobId: job.id, offset, status: previous.length === 1 && length === current.sheets.length
          ? job.visualTerminal : 'partial', reason: 'media_context_budget', stage: 'finished', nextOffset: null,
          modeUsed: job.modeUsed, framesReturned: frameCount, deliveredFrames: frameCount, deliveredCoverage: coverage,
          ...(job.ocr?.archive && { ocrDelivery: 'deferred', ocrArchiveId: job.ocr.archive.archiveId }), sheets };
        const candidate = { content: [{ type: 'text', text: JSON.stringify(data) }, ...images] };
        const measured = measureFrameDelivery(tool, candidate, job.frameSettings.modelProfile);
        if (!measured || measured.bytes > maxResponseBytes) continue;
        const plan = { ...deliveryPlan(job), picture: (job.priorPictureUnits ?? 0) + measured.units.picture,
          ocr: ledger.snapshot().spentByLeaf.ocr };
        if (ledger.planDeficit(plan) || !ledger.plan(plan) ||
            !ledger.commit(tool, candidate, { key, drain: ['picture'], maxResponseBytes })) continue;
        job.deliveryOcrLimit = plan.ocr;
        const imageBytes = images.reduce((sum, image) => sum + measuredImageBytes(Buffer.byteLength(image.data, 'base64')), 0);
        const imageContextUnits = sheets.reduce((sum, sheet) => sum + sheet.imageTokens + job.visualBudget.frameSheetMetadataUnits, 0);
        retained = [{ ...current, sheets, groups, inputs: current.inputs.slice(0, length), imageBytes, imageContextUnits,
          visualBytes: framePageResponseBytes({ imageBytes }, data), replyData: data }];
        response = candidate;
        break;
      }
    }
    if (!job.visual) return payload;
    job.visual = { ...job.visual, pagePayloads: undefined };
    delete job.ocrTextOffset;
    delete job.ocrTextReply;
    job.pendingOcrReplies?.clear();
    discardUndelivered(job, retained, 'media_context_budget');
    if (response) job.status = retained[0].replyData.status;
    job.visualTerminal = job.status;
    job.stage = 'finished';
    settleDeliveryAfterVisualStop(job);
    closeChartForVisualBudget(job);
    updateDeliveryPlan(job);
    const { coverage, deliveredCoverage, framesReturned, deliveredFrames } = summary(job);
    const coveredSeconds = deliveredCoverage.covered.reduce((sum, range) => sum + range.endSeconds - range.startSeconds, 0);
    const coverageRatio = job.durationSeconds > 0 ? Math.min(1, coveredSeconds / job.durationSeconds) : 0;
    const terminal = { jobId: job.id, offset, status: job.status, reason: job.reason, stage: job.stage,
      nextOffset: null, framesReturned, deliveredFrames, coveredSeconds, coverageRatio };
    const detailed = { ...terminal, coverage, deliveredCoverage };
    const measured = measureFrameDelivery(tool, { content: [{ type: 'text', text: JSON.stringify(detailed) }] },
      job.frameSettings.modelProfile);
    job.budgetStop = measured.bytes <= maxResponseBytes ? detailed : terminal;
    const kept = new Set(retained.flatMap(page => page.inputs));
    for (const input of previous.flatMap(page => page.inputs)) {
      if (!kept.has(input)) void rm(input, { force: true }).catch(() => {});
    }
    releaseFinished(job);
    return response ?? budgetStopReply(job, tool, maxResponseBytes);
  }

  function releaseFrameCandidate(job, offset, retry) {
    const pageIndex = job.visual?.pages.findIndex(page => page.offset === offset) ?? -1;
    const page = job.visual?.pages[pageIndex];
    if (!page || job.lastPage?.data.offset !== offset) return;
    ocr.reject(job, page);
    job.pendingOcrReplies?.delete(offset);
    if (!retry) return;
    const previous = job.visual.pages[pageIndex - 1];
    delete page.replyData;
    delete job.lastPage;
    delete job.ocrTextOffset;
    delete job.ocrTextReply;
    clearTimeout(job.releaseTimer);
    delete job.releaseTimer;
    job.framesReturned = offset;
    job.lastFrameTime = previous?.groups.at(-1)?.frameSeconds;
    job.nextOffset = offset;
    job.status = job.fallbackReason === 'host_payload_limit' ? 'fallback_processing' : 'running';
    job.stage = 'delivery';
  }

  function admitDelivery(tool, jobId, conversation, payload, { generation, offset, isRange, snapshotToken } = {}) {
    let data;
    try { data = JSON.parse(payload.content?.[0]?.text); } catch { return payload; }
    jobId ??= data.jobId;
    const job = jobs.get(jobId);
    if (!job?.ledger || !owns(job, conversation, snapshotToken)) return payload;
    if (data.status === 'background_processing' && data.reason === 'gateway_wait_limit') return payload;
    if (job.snapshot && data.disconnected === true && data.snapshotToken === job.snapshotToken) return payload;
    if (job.snapshot && ['already_delivered', 'invalid_offset', 'invalid_transcript_range', 'invalid_ocr_range',
      'invalid_ocr_cursor'].includes(data.status)) return payload;
    if (tool === 'start_video_frames') job.deliveryActive = true;
    if (!job.deliveryActive) return payload;
    const ledger = job.ledger;
    const maxResponseBytes = job.visualBudget?.maxResponseBytes ?? getBudget(job, false, 0).maxResponseBytes;
    const pack = (status, extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ jobId, status, ...extra }) }], isError: true });
    const cancellingTool = tool === 'cancel_video_frames' || tool === 'cancel_local_video_frames';
    const stopping = job.cancelling && tool !== 'finish_video_frames' && !cancellingTool;
    const stale = tool === 'get_video_frame_page' && generation !== undefined && generation !== ledger.generation();
    if (stopping || stale) {
      payload = pack(stopping ? job.status : 'stale_delivery_generation', { nextOffset: job.nextOffset });
    }
    const measured = measureFrameDelivery(tool, payload, job.frameSettings.modelProfile);
    const planAdmitted = updateDeliveryPlan(job);
    const involved = measured?.units ?? {};
    const drain = [];
    let key;
    if (tool === 'get_video_frame_page' && (involved.picture || involved.ocr)) {
      key = 'frame:' + ledger.generation() + ':' + (data.offset ?? offset ?? 0);
      drain.push('picture', 'ocr');
    }
    if (tool === 'get_video_frame_transcript' && involved.speech && !isRange) {
      key = 'speech';
      drain.push('speech');
    }
    if (tool === 'get_video_audio_spectrogram' && (involved.chart || involved.dsp)) {
      key = 'chart:' + (data.offset ?? offset ?? 0);
      drain.push('chart', 'dsp');
    }
    if (tool === 'get_video_ocr_range' && involved.ocr) {
      key = 'ocr:' + randomUUID();
      drain.push('ocr');
    }
    if (tool === 'transcribe_audio_notes' && involved.notes) {
      key = 'notes:' + createHash('sha256').update(payload.content[0].text).digest('hex');
      drain.push('notes');
    }
    const useControl = !key && ((tool === 'start_video_frames' && !job.deliveryStarted) || tool === 'finish_video_frames' ||
      cancellingTool || tool === 'report_video_frame_limit' || payload.isError ||
      (tool === 'get_video_frame_page' && data.reason === 'media_context_budget') ||
      (tool === 'get_video_audio_spectrogram' && data.status === 'unavailable'));
    const { spentByLeaf, speechCredit, audioCredit } = ledger.snapshot();
    const speechUnfilled = Boolean(rawSpeechChoice(job)) && !job.deliveryRawSpeechSeen;
    const q = job.ocrShareUnits ?? 0;
    const imbalance = (1_000_000 - q) * spentByLeaf.ocr - q * speechCredit;
    const newSpeech = key === 'speech' && !ledger.hasSent(key) ? involved.speech : 0;
    const delta = (1_000_000 - q) * (involved.ocr ?? 0) - q * newSpeech;
    const share = job.visualBudget?.noteMaxAudioSharePercent ?? 50;
    const insideShare = (!involved.ocr || !speechUnfilled || imbalance + delta <= 0) &&
      (!involved.notes || (spentByLeaf.notes + involved.notes) * (100 - share) <= audioCredit * share);
    if (tool === 'get_video_audio_spectrogram' && job.pendingSpectrogram && payload.isError && !stopping &&
        data.status === 'tool_response_budget') return rejectChart(job, offset, data.status, false);
    if (!stopping && !stale && tool === 'get_video_frame_page' && involved.picture &&
        job.budgetStop?.offset === (data.offset ?? offset) && !ledger.isReplay(key, payload)) {
      return budgetStopReply(job, tool, maxResponseBytes);
    }
    const replay = key !== undefined && ledger.isReplay(key, payload);
    if ((replay || ((!key || planAdmitted) && insideShare)) &&
        ledger.commit(tool, payload, { key, drain, maxResponseBytes, useControl })) {
      if (tool === 'start_video_frames') job.deliveryStarted = true;
      if (!stopping && tool === 'get_video_audio_spectrogram' && job.pendingSpectrogram && job.pendingSpectrogram.data.offset === offset &&
          !payload.isError && data.offset === offset && data.status === job.pendingSpectrogram.data.status) {
        commitSpectrogram(job, { ...job.pendingSpectrogram, data });
      }
      if (tool === 'get_video_ocr_range' && data.items && !stopping) ocr.commitQuery(job, data);
      if (involved.speech && !isRange) {
        job.deliverySpeechSeen = true;
        if (data.delivery === 'raw_only') job.deliveryRawSpeechSeen = true;
      }
      return payload;
    }
    if (cancellingTool && !payload.isError) {
      return { content: [{ type: 'text', text: JSON.stringify({ jobId, status: data.status, nextOffset: null }) }] };
    }
    if (!stopping && !stale && tool === 'get_video_frame_page' && involved.picture && !ledger.hasSent(key)) {
      const currentOffset = data.offset ?? offset ?? 0;
      if (involved.ocr && payload.content[0]?.type === 'text') {
        const { ocr: _ocr, ocrFrameLinks: _links, ...picture } = data;
        releaseFrameCandidate(job, currentOffset, false);
        const picturePlanAdmitted = planAdmitted || replanDeferredOcr(job);
        const terminalOcr = picture.nextOffset === null && _ocr && job.ocr?.archive;
        const next = job.framesReturned;
        const base = terminalOcr && ocrOnlyBase(job, next);
        const minimum = terminalOcr && { ...base, ocr: { archiveId: job.id, delivery: 'reference', items: [] } };
        const standalone = terminalOcr && picturePlanAdmitted && ocr.canAttachStandalone(job, base) && ledger.commit(tool,
          { content: [{ type: 'text', text: JSON.stringify(minimum) }] },
          { key: 'frame:' + ledger.generation() + ':' + next, drain: ['ocr'], preview: true, maxResponseBytes });
        if (standalone) Object.assign(picture, { status: 'running', stage: 'delivery', nextOffset: next });
        else Object.assign(picture, { ocrDelivery: 'deferred', ...(job.ocr?.archive && { ocrArchiveId: job.ocr.archive.archiveId }) });
        const picturePayload = { ...payload, content: [{ type: 'text', text: JSON.stringify(picture) }, ...payload.content.slice(1)] };
        if (picturePlanAdmitted && ledger.commit(tool, picturePayload, { key, drain: ['picture'], maxResponseBytes })) {
          if (standalone) {
            clearTimeout(job.releaseTimer);
            delete job.releaseTimer;
            job.status = 'running';
            job.stage = 'delivery';
            job.nextOffset = job.ocrTextOffset = next;
          }
          const original = job.visual.pages.find(page => page.offset === currentOffset);
          if (original) original.replyData = picture;
          job.lastPage = { ...job.lastPage, data: picture };
          return picturePayload;
        }
      }
      if (measured?.bytes <= maxResponseBytes || involved.ocr) {
        return finishBudgetPage(job, currentOffset, key, payload, maxResponseBytes);
      }
      // A rendered page is only provisional until its final MCP representation is admitted.
      releaseFrameCandidate(job, currentOffset, true);
    }
    const status = (measured?.bytes ?? Infinity) > maxResponseBytes ? 'tool_response_budget' : 'media_context_budget';
    const page = job.pendingSpectrogram;
    if (!stopping && !stale && tool === 'get_video_audio_spectrogram' && page && page.data.offset === offset) {
      const original = { content: [{ type: 'text', text: JSON.stringify(page.data) }, ...(page.images ?? [])] };
      const retry = planAdmitted && ledger.commit(tool, original, {
        key: 'chart:' + page.data.offset, drain: ['chart', 'dsp'], maxResponseBytes, preview: true,
      }) &&
        job.chartRetryOffset !== offset;
      return rejectChart(job, offset, status, retry);
    }
    const deferredOcr = tool === 'get_video_frame_page' && !involved.picture && involved.ocr && job.ocr?.archive && !stopping;
    if (deferredOcr) {
      job.nextOffset = null;
      const deferred = { ...ocrOnlyBase(job, offset), ocrDelivery: 'deferred', ocrArchiveId: job.id };
      job.ocrTextReply = deferred;
      ocr.reject(job, job.ocr.attachment);
      const reply = { content: [{ type: 'text', text: JSON.stringify(deferred) }] };
      if (ledger.commit(tool, reply, { maxResponseBytes, useControl: true })) return reply;
    }
    const nextOffset = deferredOcr ? job.nextOffset : data.offset ?? job.nextOffset;
    const rejection = pack(status, { ...(offset !== undefined && { offset }), nextOffset });
    return ledger.commit(tool, rejection, { maxResponseBytes, useControl: true }) ? rejection : { content: [], isError: true };
  }

  function rejectChart(job, offset, reason, retry) {
    job.chartRetryOffset = offset;
    const data = { jobId: job.id, offset, status: reason, nextOffset: retry ? offset : null };
    if (!retry) {
      job.spectrogramStatus = 'unavailable';
      job.spectrogramFailure = { reason };
      commitSpectrogram(job, { data: { ...data, status: 'unavailable', reason } });
    }
    const unavailable = !retry && reason === 'media_context_budget';
    const payload = { content: [{ type: 'text', text: JSON.stringify(unavailable ? { ...data, status: 'unavailable', reason } : data) }],
      ...(!unavailable && { isError: true }) };
    return job.ledger.commit('get_video_audio_spectrogram', payload, { useControl: true }) ? payload : { content: [], isError: true };
  }

  function failVisual(job, reason) {
    if (job.cancelling || job.controller.signal.aborted) return;
    if (['engine_disconnected', 'upstream_disconnected'].includes(reason)) {
      interrupt(job, reason);
      return;
    }
    job.status = job.framesReturned || job.priorDelivered?.frames ? 'partial' : 'failed';
    job.reason = reason;
    if (job.speechStatus === 'pending' && !job.speechWork) {
      job.speechStatus = 'unavailable';
      job.speech = { reason };
    }
    job.nextOffset = null;
    notifyStateChange(job);
    if (!job.visual && job.fallbackReason !== 'host_payload_limit') {
      if (job.source?.status === 'ok' && job.includeSpectrogram) {
        // The audio path can use the prepared media even without a decodable picture.
        job.allowKeyframeSpectrogram = true;
        if (!job.evidenceFinalization && !job.lastSpectrogram) {
          job.spectrogramNextOffset = 0;
          if (!job.spectrogramStatus) job.spectrogramStatus = 'preparing';
          finalizeEvidence(job, { prepareChart: true });
        }
      } else {
        job.spectrogramNextOffset = null;
        if (job.ocr?.archive) finalizeEvidence(job);
      }
    }
    releaseFinished(job);
  }

  async function renderVisual(job, groups, decodeForGroups = decode) {
    job.controller.signal.throwIfAborted();
    const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(job.frameSettings.scanTimeoutSeconds * 1000)]);
    job.stage = 'encoding';
    job.plannedFrames = groups.length;
    job.encodedFrames = 0;
    const stagedPages = job.stagedPages = [];
    async function* decodeWithProgress(...args) {
      for await (const sheet of decodeForGroups(...args)) {
        job.encodedFrames += sheet.frameTimes.length;
        observeProgress(job);
        yield sheet;
      }
    }
    try {
      const visual = await stageFrameEvidence({
        source: job.source, directory: job.directory, decode: decodeWithProgress, groups,
        expectedCount: groups.length, kind: coverageKind(job), budget: job.visualBudget, signal,
        captureOcr: ocr.capture(job, groups), onPage: page => {
          if (stagedPages.at(-1)?.offset === page.offset) stagedPages[stagedPages.length - 1] = page;
          else stagedPages.push(page);
        },
        retainOnAbort: () => Boolean(job.snapshot),
      });
      if (visual.interruption) {
        interrupt(job, visual.interruption);
        return { failure: visual.interruption };
      }
      await ocr.harvest(job, visual);
      if (job.ocr?.interruption) interrupt(job, job.ocr.interruption);
      observeProgress(job);
      if (job.cancelling || job.controller.signal.aborted) {
        if (visual.directory && !job.snapshot) await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
        job.controller.signal.throwIfAborted();
        return { failure: 'cancelled' };
      }
      job.encodedFrames = visual.encodedFrames ?? 0;
      job.stage = visual.phase ?? 'encoding';
      job.rejectedUsage = visual.rejectedUsage;
      return visual;
    } catch (error) {
      job.controller.signal.throwIfAborted();
      const interrupted = mediaInterruption(error);
      if (interrupted) {
        interrupt(job, interrupted);
        return { failure: interrupted };
      }
      return { failure: signal.aborted ? 'frame_render_timeout' : 'frame_render_failed' };
    }
  }

  async function installVisual(job, visual, sourcePartial) {
    if (job.fallbackReason !== 'host_payload_limit') await waitForEvidenceInputs(job);
    if (job.cancelling || job.controller.signal.aborted) {
      if (!job.snapshot) await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      return;
    }
    const hostFallback = job.fallbackReason === 'host_payload_limit';
    const planningBudget = job.visualBudget;
    const pictureCeiling = hostFallback ? planningBudget.maxImageContextUnits
      : Math.min(planningBudget.evidenceContextUnits, job.frameSettings.maxImageContextUnits ?? Infinity);
    const preliminaryReason = visualBudgetReason({ ...planningBudget, maxImageContextUnits: pictureCeiling }, { imageContextUnits:
      measureFramePageMetadata(visual.counts, visual.pages.map(page => ({ sheets: page.sheets }))).pictureContextUnits });
    if (preliminaryReason) return preliminaryReason;
    job.visual = visual;
    delete job.frameMetadataBudget;
    job.encodedFrames = visual.encodedFrames ?? visual.counts.frames;
    const coverage = describeJobCoverage(job, visual.groups, coverageKind(job));
    job.visualTerminal = visual.partial || sourcePartial || !coverage.complete || job.audioSourceFailure ? 'partial' : 'completed';
    job.status = 'running';
    job.stage = 'delivery';
    if (!hostFallback) {
      job.visualPending = true;
      prepareSpectrogram(job, chartBudgetAfterEncoding(job));
      await job.spectrogramPrepareWork;
      delete job.visualPending;
      if (job.cancelling || job.controller.signal.aborted) {
        delete job.visual;
        delete job.visualTerminal;
        job.encodedFrames = 0;
        if (!job.snapshot) await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
        return;
      }
    }
    const settled = { ...job };
    if (visual.partial) settled.reason = 'frame_render_incomplete';
    if (sourcePartial) settled.reason ??= 'source_timeline_incomplete';
    const result = finalizeVisualBudget(settled, planningBudget, hostFallback);
    if (result.reason) {
      delete job.visual;
      job.status = hostFallback ? 'fallback_processing' : 'planning';
      job.stage = 'encoding';
      job.rejectedUsage = result.rejectedUsage;
      if (!hostFallback) {
        const chartPath = job.spectrogramPages?.[0]?.path;
        for (const field of ['spectrogramStatus', 'spectrogramUsage', 'spectrogramFailure',
          'spectrogramPlan', 'spectrogramPages', 'spectrogramMinimum']) delete job[field];
        if (chartPath) await rm(join(chartPath, '..'), { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      }
      return result.reason;
    }
    Object.assign(job, settled);
    updateDeliveryPlan(job);
    if (!hostFallback) {
      job.evidenceFinalization = Promise.resolve(result.analysis);
      if (job.includeSpectrogram) job.audioAnalysisWork = job.evidenceFinalization;
    }
    notifyStateChange(job);
  }

  function chartBudgetAfterEncoding(job) {
    const budget = job.visualBudget;
    if (!wantsChart(job)) return budget;
    const chart = spectrogramContextDemand(budget);
    if (chart.desired <= budget.spectrogramContextLimit) return budget;
    const { releasedMetadataUnits, pictureContextUnits } =
      measureFramePageMetadata(job.visual.counts, projectedFramePages(job));
    // The two full summaries can still grow when the chart reports admission,
    // rendering, and measured usage. Keep headroom until those pages settle.
    const pendingChartMetadataUnits = 1_536;
    if (releasedMetadataUnits <= pendingChartMetadataUnits) return budget;
    const pictureDemand = pictureContextUnits + pendingChartMetadataUnits + (job.priorPictureUnits ?? 0);
    const initial = getBudget(job, true, 0, undefined, undefined, null);
    const previousAllocation = job.evidenceAllocation;
    const previousWeights = job.evidenceModeWeights;
    const allocation = planEvidence(job, { budget: initial, pictureDemand, pictureFloor: pictureDemand,
      weights: job.evidenceWeights, ...(job.speechCommitted && { transcriptDemand: job.speechChoice?.count.tokens ?? 0 }) });
    job.evidenceAllocation = previousAllocation;
    job.evidenceModeWeights = previousWeights;
    return allocation.spectrogramContextLimit > budget.spectrogramContextLimit
      ? { ...budget, spectrogramContextLimit: allocation.spectrogramContextLimit } : budget;
  }

  function audioInput(job) {
    const source = job.source;
    return { input: source.audioPath ?? source.path, directory: job.directory, inputArgs: source.inputArgs,
      mediaPath: source.audioPath ? source.path : undefined, mediaType: job.mediaType,
      mediaDurationSeconds: job.durationSeconds, hasAudio: source.hasAudio, detectMusic: job.deepAudioAnalysis,
      signal: job.controller.signal };
  }

  function startAudioPreflight(job) {
    if (!job.includeSpectrogram || job.audioPreflightWork || job.controller.signal.aborted) return job.audioPreflightWork;
    const { input, ...options } = audioInput(job);
    const source = job.source;
    const reason = job.audioSourceFailure ?? (options.hasAudio === false ? 'no_audio' : undefined);
    job.audioPreflightWork = (reason ? Promise.resolve({ reason })
      : Promise.resolve().then(() => inspectAudio?.(input, options)).catch(() => ({ failed: true })))
      .then(result => {
        if (job.source === source) {
          job.audioPreflight = result;
          if (result) advanceProgress(job);
        }
        return result;
      });
    return job.audioPreflightWork;
  }

  function timedMusicEvidence(job, source) {
    if (job.source !== source || job.controller.signal.aborted || !inspectAudio) return;
    if (!job.timedAudioPreflightWork) {
      const { input, ...options } = audioInput(job);
      job.timedAudioPreflightWork = Promise.resolve().then(() => inspectAudio(input, {
        ...options, detectMusic: true, collectMusicCoverage: true,
      })).then(result => {
        if (job.source === source) {
          job.timedAudioPreflight = result;
          if (result) advanceProgress(job);
        }
        return result;
      }).catch(() => undefined);
    }
    return job.timedAudioPreflightWork;
  }

  function musicEvidence(job) {
    const analysis = job.rawAudioAnalysis;
    const plan = job.pendingNotePlan ?? musicNotePlan(analysis, job.durationSeconds);
    const ranges = plan?.ranges ?? [];
    const musicSeconds = analysis?.content?.timeByKind?.music ??
      ranges.reduce((total, range) => total + range.endSeconds - range.startSeconds, 0);
    const inferredCoverage = job.durationSeconds > 0 ? Math.min(1, musicSeconds / job.durationSeconds) : 0;
    return { musicCoverage: Math.max(job.timedAudioPreflight?.musicCoverage ?? 0, inferredCoverage),
      musicRanges: job.timedAudioPreflight?.musicRanges ?? ranges };
  }

  function startRawAudio(job) {
    if (!job.includeSpectrogram || job.rawAudioWork) return job.rawAudioWork;
    const preflight = startAudioPreflight(job);
    const { input, ...options } = audioInput(job);
    const source = job.rawAudioSource = job.source;
    job.rawAudioWork = (async () => {
      const gate = await preflight;
      if (options.signal.aborted) return;
      if (source.audioSourceFailure) return { status: 'unavailable', reason: source.audioSourceFailure };
      if (gate?.reason) return skippedAudioAnalysis(gate.reason);
      if (!job.deepAudioAnalysis) return skippedAudioAnalysis('deep_audio_analysis_disabled');
      if (!analyzeAudio) return;
      if (gate?.failed) return { status: 'failed', reason: 'audio_analysis_failed' };
      const budget = getBudget(job, true, 0, undefined, undefined, null);
      if (!budget.evidenceContextUnits) return { status: 'omitted_budget' };
      return await analyzeAudio(input, { ...options, preflight: gate, contextLimit: budget.evidenceContextUnits,
        deferCompaction: true, maxBytes: budget.maxResponseBytes - PAGE_METADATA_BYTES,
        ...(transcribeNotes && { onMusicAnalysis: analysis => {
          if (job.source === source) job.pendingNotePlan = musicNotePlan(analysis, job.durationSeconds);
        } }),
      }) ?? { status: 'omitted_budget' };
    })().catch(error => mediaInterruption(error) ? { status: 'failed', reason: mediaInterruption(error) }
      : error?.code === 'no_audio' ? skippedAudioAnalysis('no_audio')
        : { status: 'failed', reason: 'audio_analysis_failed' }).then(result => {
      if (job.source === source) {
        const interruption = mediaInterruption(result);
        if (interruption) interrupt(job, interruption);
        job.rawAudioAnalysis = result;
        observeProgress(job);
      }
      return result;
    });
    return job.rawAudioWork;
  }

  function startAuthorizedNotes(job, raw, source) {
    if (job.noteTranscriptionMode === 'off' || !transcribeNotes || raw?.status !== 'ready' ||
        job.controller.signal.aborted || job.source !== source) return;
    const plan = job.pendingNotePlan ?? musicNotePlan(raw, job.durationSeconds);
    if (plan) job.notePreparationWork ??= prepareAuthorizedNotes(job, plan, source);
    return job.notePreparationWork;
  }

  async function waitForEvidenceInputs(job, provisional = false) {
    const speechWork = provisional && frameOcr && job.frameSettings.ocrMaxTextSharePercent > 0
      ? job.fusedSpeechWork ?? job.speechWork : job.speechWork;
    const [, raw] = await Promise.all([speechWork, startRawAudio(job)]);
    await startAuthorizedNotes(job, raw, job.rawAudioSource);
  }

  const noteRangeKey = ({ startSeconds, endSeconds, bpm }) => JSON.stringify([startSeconds, endSeconds, bpm]);

  function preparedFailureFor(job, ranges) {
    const failure = job.preparedNoteFailure;
    if (isMusicNoteEnvironmentFailure(failure?.reason)) return failure;
    const failedSegments = failure?.segments?.filter(segment => segment.status !== 'ready') ?? [];
    const selected = ranges.map(range => failedSegments.find(segment =>
      segment.startSeconds <= range.startSeconds && segment.endSeconds >= range.endSeconds));
    if (!selected.every(Boolean) || !selected.length) return;
    return { ...failure, ...(selected.length === 1 && selected[0].reason && { reason: selected[0].reason }),
      segments: [...new Set(selected)] };
  }

  async function renderMusicRange(job, offset, { startSeconds, endSeconds, bpm }, source = job.source) {
    const signal = job.controller.signal;
    async function render(input, clock) {
      const result = await transcribeNotes(input, job.directory, {
        startSeconds: Math.max(0, startSeconds - clock), endSeconds: endSeconds - clock,
        bpm: bpm >= 20 && bpm <= 400 ? bpm : undefined,
        signal, midiOutputDirectory, includeAllNoteEvents: true,
      });
      if (result && job.source === source) advanceProgress(job);
      return result;
    }
    try {
      const engineJob = vocalSeparation && getEngineJob(job);
      if (vocalSeparation?.available(engineJob)) {
        const { musicCoverage, musicRanges } = musicEvidence(job);
        const durationMs = Math.round(job.durationSeconds * 1000);
        const note = { startMs: Math.round(startSeconds * 1000), endMs: Math.round(endSeconds * 1000) };
        const range = planVocalSeparation({ durationMs, musicCoverage, musicRanges, notesAuthorized: true, noteRanges: [note] })
          .find(candidate => candidate.startMs <= note.startMs && candidate.endMs >= note.endMs);
        if (range) {
          const separated = await vocalSeparation.separate({ engineJob, source, directory: job.directory, durationMs,
            range: { ...note, instrumental: true }, signal })
            .catch(() => undefined);
          const stem = separated?.instrumental;
          if (stem && stem.originMs <= note.startMs &&
              stem.originMs + stem.sampleCount * 1000 / stem.sampleRate >= note.endMs - 20) {
            const origin = stem.originMs / 1000;
            const result = await render({ path: stem.path, hasAudio: true }, origin).catch(() => undefined);
            if (result?.status === 'ready' && Array.isArray(result.notes)) {
              const shift = seconds => Number((seconds + origin - offset).toFixed(6));
              const relative = record => ({ ...record, startSeconds: shift(record.startSeconds),
                endSeconds: shift(record.endSeconds) });
              return { ...relative(result), notes: result.notes.map(relative) };
            }
          }
        }
      }
      signal.throwIfAborted();
      return await render(source, offset);
    } catch {
      return { status: job.controller.signal.aborted ? 'cancelled' : 'failed', reason: 'music_transcription_failed' };
    }
  }

  async function prepareAuthorizedNotes(job, plan, source) {
    const prepared = new Map();
    try {
      // Measure the authorized tool payload after BGM detection and keep the exact range results for delivery.
      const measured = await deliverMusicNotes(job.id, plan.ranges, async range => {
        if (job.source !== source) return { status: 'cancelled', reason: 'music_source_replaced' };
        const result = await renderMusicRange(job, plan.offset, range, source);
        prepared.set(noteRangeKey(range), result);
        return result;
      }, { offset: plan.offset, mode: job.noteTranscriptionMode,
        noteTranscriptionContextLimit: Number.MAX_SAFE_INTEGER, maxResponseBytes: Infinity });
      if (job.source !== source || job.controller.signal.aborted) return;
      job.preparedNotes = prepared;
      job.preparedNotePlan = plan;
      if (['ready', 'partial'].includes(measured.status) && measured.estimatedTokens > 0) {
        job.noteTranscriptionDemand = measured.estimatedTokens;
      } else {
        job.preparedNoteFailure = { ...measured, jobId: job.id, status: measured.status === 'failed' ? 'failed' : 'unavailable',
          reason: measured.reason ?? 'music_transcription_failed' };
      }
    } catch {
      if (!job.controller.signal.aborted && job.source === source) {
        job.preparedNoteFailure = { jobId: job.id, status: 'failed', reason: 'music_transcription_failed' };
      }
    }
  }

  function forecastNotes(job, contextLimit, maxResponseBytes) {
    const plan = job.preparedNotePlan;
    if (!plan || !job.noteTranscriptionDemand) return undefined;
    const results = plan.ranges.map(range => job.preparedNotes.get(noteRangeKey(range)));
    return formatMusicNotes(job.id, plan.ranges, results, { offset: plan.offset, mode: job.noteTranscriptionMode,
      noteTranscriptionContextLimit: contextLimit, maxResponseBytes });
  }

  const noSpeechEvidence = { tokens: 0, exact: true, method: 'no_transcript_evidence' };

  function rawSpeechChoice(job) {
    return job.speechStatus === 'ready' && job.speech?.segments?.some(segment => segment.text.trim())
      ? (job.rawSpeechChoice ??= makeSpeechChoice(job, Infinity)) : undefined;
  }

  function boundedSpeechChoice(job, limit) {
    if (!rawSpeechChoice(job)) return { ...makeSpeechChoice(job, 0), count: noSpeechEvidence };
    const result = makeSpeechChoice(job, limit);
    if (result.count.tokens <= limit && result.responseBytes <= getBudget(job, false, 0).maxResponseBytes) return result;
    const payload = { jobId: job.id, status: 'ready', delivery: 'deferred', deliveryReason: 'transcript_budget', nextOffset: null };
    return { payload, count: noSpeechEvidence };
  }

  function planEvidence(job, { budget, pictureDemand = 0, pictureFloor = 0, weights, chartUsed,
    transcriptDemand, includeNotes = true }) {
    const raw = job.rawAudioAnalysis;
    const chart = wantsChart(job) ? spectrogramContextDemand(budget) : { desired: 0, minimum: 0 };
    const dspDemand = raw?.status === 'ready'
      ? (job.rawAudioDemand ??= compactAudioAnalysis(raw, { contextLimit: Infinity }).estimatedTokens) : 0;
    const segments = raw?.mode === 'music_segments' ? raw.segments : undefined;
    const musicSeconds = segments?.reduce((total, segment) => total + segment.endSeconds - segment.startSeconds, 0) ??
      (raw?.content?.timeByKind?.music ?? (raw?.content?.kind === 'music' ? raw.analyzedSeconds ?? job.durationSeconds : 0));
    const information = weights ?? evidenceWeights({ nativeChangeRatio: 0, nativeRetainedFrameCount: 0,
      originalFrameCount: 0 }, job.speech?.segments, job.durationSeconds);
    const inputs = {
      pool: liveEvidenceUnits(job, budget),
      analysisScope: job.analysisScope,
      videoMode: job.modeUsed === 'keyframes' || job.requestedMode === 'keyframes' ? 'keyframes' : 'all_frames',
      deepAudioAnalysis: job.deepAudioAnalysis,
      pictureDemand, pictureFloor,
      transcriptDemand: transcriptDemand ?? rawSpeechChoice(job)?.count.tokens ?? 0,
      spectrogramDemand: chartUsed ?? chart.desired, spectrogramFloor: chartUsed ?? chart.minimum,
      audioAnalysisDemand: dspDemand,
      noteTranscriptionDemand: includeNotes ? job.noteTranscriptionDemand : 0,
      noteMaxAudioSharePercent: budget.noteMaxAudioSharePercent,
      visualChangeRatio: information.visualChangeRatio, speechCoverage: information.speechCoverage,
      musicCoverage: job.durationSeconds > 0 ? musicSeconds / job.durationSeconds : 0,
      musicSegments: (raw?.detectedSegmentCount ?? segments?.length ?? 0) > 1,
      audioPreflight: job.audioPreflight,
      ...(job.ocr?.demand > 0 && { ocrDemand: job.ocr.demand, ocrInformation: job.ocr.information,
        ocrMinTextSharePercent: job.frameSettings.ocrMinTextSharePercent, ocrMaxTextSharePercent: job.frameSettings.ocrMaxTextSharePercent }),
    };
    let allocation = allocateEvidenceContext(inputs);
    const forecast = inputs.noteTranscriptionDemand
      ? forecastNotes(job, allocation.noteTranscriptionContextLimit, budget.maxResponseBytes) : undefined;
    if (forecast?.reason === 'note_retention_too_low') {
      allocation = allocateEvidenceContext({ ...inputs, noteTranscriptionDemand: 0 });
    }
    job.evidenceAllocation = allocation;
    job.evidenceModeWeights = { ...allocation.modeWeights, information: allocation.informationWeights,
      effective: allocation.groupWeights };
    return { ...allocation, ...(forecast?.reason === 'note_retention_too_low' && { noteRetentionFailure: forecast }) };
  }

  function budgetVisualEvidence(job, profile, tier = job.sheetTier ?? 'high') {
    if (!job.speech && job.fusedSpeech?.status === 'ready') {
      const provisional = { ...job, speech: job.fusedSpeech, speechStatus: 'ready', rawSpeechChoice: undefined };
      const budget = budgetVisualEvidence(provisional, profile, tier);
      Object.assign(job, { evidenceWeights: provisional.evidenceWeights, evidenceAllocation: provisional.evidenceAllocation,
        evidenceModeWeights: provisional.evidenceModeWeights, speechChoice: provisional.speechChoice });
      return budget;
    }
    const full = getBudget(job, wantsChart(job), 0, tier, undefined, null);
    const weights = evidenceWeights(profile, job.speech?.segments, job.durationSeconds, {
      cellHeight: full.sheetLayout.cellHeight,
      highCellHeight: getBudget(job, false, 0, 'high', undefined, null).sheetLayout.cellHeight,
    });
    const frameCost = count => estimateFrameOutput(count, full).imageContextUnits;
    const desiredFrames = Math.min(profile.nativeRetainedFrameCount, full.maxOutputFrames);
    const picture = { pictureDemand: frameCost(desiredFrames), pictureFloor: frameCost(1), weights };
    const allocation = planEvidence(job, { budget: full, ...picture });
    job.evidenceWeights = weights;
    const mainBudget = getBudget(job, wantsChart(job), 0, tier);
    job.speechChoice = allocation.transcriptContextLimit !== undefined
      ? boundedSpeechChoice(job, allocation.transcriptContextLimit) : selectEvidenceAllocation({
      profile, weights, budget: mainBudget, raw: rawSpeechChoice(job) ?? boundedSpeechChoice(job, 0),
      keyframeLimit: fallbackFrameLimit(mainBudget), frameCost,
      makeChoice: limit => boundedSpeechChoice(job, limit),
    });
    return getBudget(job, wantsChart(job), undefined, tier);
  }

  async function allocateKeyframeEvidence(job) {
    await waitForEvidenceInputs(job, true);
    job.controller.signal.throwIfAborted();
    const full = getBudget(job, wantsChart(job), 0, 'high', undefined, null);
    const groups = job.preflight?.keyframes?.groups;
    const frameCount = Math.min(groups?.length ?? fallbackFrameLimit(full), fallbackFrameLimit(full));
    const changeRatio = job.preflight?.visualChangeRatio ?? 0;
    if (job.speechCommitted) {
      planEvidence(job, { budget: full, pictureDemand: estimateFrameOutput(frameCount, full).imageContextUnits,
        pictureFloor: estimateFrameOutput(1, full).imageContextUnits, weights: job.evidenceWeights,
        transcriptDemand: job.speechChoice?.count.tokens ?? 0 });
      return getBudget(job, wantsChart(job), undefined, 'high');
    }
    return budgetVisualEvidence(job, { nativeRetainedFrameCount: frameCount,
      timeFloorRetainedFrameCount: frameCount, originalFrameCount: frameCount, nativeChangeRatio: changeRatio }, 'high');
  }

  async function prepareAudioOnly(job) {
    if (job.cancelling || job.controller.signal.aborted) return;
    job.stage = 'spectrogram';
    job.status = 'running';
    await waitForEvidenceInputs(job);
    if (job.cancelling || job.controller.signal.aborted) return;
    stageAudioChart(job);
    finalizeEvidence(job);
  }

  function stageAudioChart(job) {
    const full = getBudget(job, true, 0, undefined, undefined, null);
    planEvidence(job, { budget: full });
    job.visualBudget = getBudget(job, true, 0);
    prepareSpectrogram(job);
  }

  function audioPageMetadataReserve(job) {
    if (!job.rawAudioAnalysis) return 0;
    const raw = job.rawAudioAnalysis;
    const plan = transcribeNotes && raw.status === 'ready' && (job.pendingNotePlan ?? musicNotePlan(raw, job.durationSeconds));
    return estimateTranscriptTokens({
      audioAnalysis: raw.status === 'ready' ? { status: 'omitted_budget' } : raw,
      ...(plan && { noteTranscription: { tool: 'transcribe_audio_notes', ranges: plan.ranges } }),
    });
  }

  function finalizeEvidence(job, { prepareChart = false } = {}) {
    if (job.evidenceFinalization) return job.evidenceFinalization;
    job.audioAnalysisPending = job.includeSpectrogram;
    const inputs = waitForEvidenceInputs(job);
    const chart = prepareChart ? inputs.then(() => {
      if (job.controller.signal.aborted) return;
      stageAudioChart(job);
      return job.spectrogramPrepareWork;
    }) : job.spectrogramPrepareWork;
    job.evidenceFinalization = Promise.all([inputs, chart])
      .then(() => {
        if (job.controller.signal.aborted) return;
        const value = settleMediaBudget(job, 0);
        updateDeliveryPlan(job);
        return value;
      }).catch(() => {
        if (prepareChart && job.spectrogramStatus === 'preparing') {
          job.spectrogramStatus = 'unavailable';
          job.spectrogramFailure = { reason: job.audioSourceFailure ?? 'spectrogram_unavailable' };
        }
        if (!job.speechChoice) job.speechChoice = boundedSpeechChoice(job, 0);
        job.speechFinalized = true;
        if (job.includeSpectrogram) return { status: 'failed', reason: 'audio_analysis_failed' };
      }).finally(() => {
        job.audioAnalysisPending = false;
        releaseFinished(job);
      });
    if (job.includeSpectrogram) job.audioAnalysisWork = job.evidenceFinalization;
    return job.evidenceFinalization;
  }

  function finalizeVisualBudget(job, planningBudget, preserveAudio) {
    const { visual } = job;
    const { counts, pages } = visual;
    const chart = job.spectrogramStatus === 'ready' ? job.spectrogramUsage : undefined;
    const reservedAudio = preserveAudio ? 0 : (chart?.contextUnits ?? 0);
    const committedSpeech = preserveAudio ? 0 : job.speechCommitted ? job.speechChoice?.count.tokens ?? 0 : 0;
    const pictureCeiling = preserveAudio ? planningBudget.maxImageContextUnits : job.frameSettings.maxImageContextUnits ?? Infinity;
    const available = () => Math.min(pictureCeiling, liveEvidenceUnits(job, planningBudget) -
      reservedAudio - committedSpeech - (preserveAudio ? 0 : job.priorPictureUnits ?? 0));
    const mixedText = !preserveAudio && job.ocr?.archive && rawSpeechChoice(job);
    const projected = projectedFramePages(job);
    const reserves = projected.map(payload => frameStateReserve(job, payload));
    job.liveFrameMetadataReserve = reserves.reduce((sum, value) => sum + value, 0);
    let measured = measureFramePageMetadata(counts, projected);
    // Budget figures appear in the summaries, so settle until their serialized cost is stable.
    for (let attempt = 0; attempt < 12; attempt++) {
      const pictureUnits = measured.pictureContextUnits + job.liveFrameMetadataReserve;
      if (pictureUnits > available()) return { reason: 'image_context_budget', rejectedUsage: measured };
      job.frameMetadataBudget = measured;
      const analysis = preserveAudio ? undefined : settleMediaBudget(job, pictureUnits);
      const payloads = projectedFramePages(job);
      const updated = measureFramePageMetadata(counts, payloads);
      if (updated.estimatedMetadataUnits === measured.estimatedMetadataUnits) {
        const deficit = !preserveAudio && job.ledger?.planDeficit(deliveryPlan(job));
        if (deficit > 0) {
          job.deliveryPlanningHeadroom = (job.deliveryPlanningHeadroom ?? 0) + deficit;
          continue;
        }
        // OCR cannot draw from the text pool before speech has supplied its prefix credit.
        if (mixedText && !job.speechChoice?.payload.segments?.length) {
          return { reason: 'image_context_budget', rejectedUsage: measured };
        }
        const responseBytes = pages.reduce((max, page, index) =>
          Math.max(max, framePageResponseBytes(page, payloads[index]) + reserves[index]), 0);
        if (responseBytes > planningBudget.maxResponseBytes) {
          return { reason: 'tool_response_budget', rejectedUsage: { responseBytes } };
        }
        visual.pagePayloads = payloads;
        return { analysis };
      }
      measured = updated;
    }
    return { reason: 'image_context_budget' };
  }

  function settleMediaBudget(job, currentPictureUnits) {
    const chartUnits = job.spectrogramStatus === 'ready' ? job.spectrogramUsage.contextUnits : 0;
    const pictureUnits = currentPictureUnits + (job.priorPictureUnits ?? 0);
    const initial = getBudget(job, wantsChart(job), 0, undefined, undefined, null);
    const finalInputs = { budget: initial, pictureDemand: pictureUnits, pictureFloor: pictureUnits,
      weights: job.evidenceWeights, chartUsed: chartUnits,
      ...(job.speechCommitted && { transcriptDemand: job.speechChoice?.count.tokens ?? 0 }) };
    const evidence = liveEvidenceUnits(job, initial);
    const unreserved = evidence - pictureUnits - chartUnits;
    const fittedPlan = inputs => {
      const allocation = planEvidence(job, inputs);
      if (allocation.ocrContextLimit === undefined) return allocation;
      return { ...allocation, ocrContextLimit: Math.min(allocation.ocrContextLimit,
        Math.max(0, unreserved - (job.speechCommitted ? job.speechChoice?.count.tokens ?? 0 : 0))) };
    };
    const remainder = allocation => unreserved - (allocation.ocrContextLimit ?? 0);
    const speechFor = allocation => job.speechCommitted ? job.speechChoice
      : boundedSpeechChoice(job, allocation.ocrContextLimit !== undefined
        ? Math.max(0, Math.min(remainder(allocation), allocation.transcriptContextLimit ?? 0))
        : Math.max(0, allocation.mainContextLimit - pictureUnits));
    let limits = fittedPlan(finalInputs);
    let speech = speechFor(limits);
    let total = remainder(limits);
    const raw = job.rawAudioAnalysis;
    const chartBytes = job.spectrogramPages?.[0]?.bytes ?? PAGE_METADATA_BYTES;
    const maxEscapedBytes = Math.max(0, initial.maxResponseBytes - chartBytes);
    const noteShare = initial.noteMaxAudioSharePercent ?? 50;
    const audioPool = Math.max(0, total - speech.count.tokens);
    let chartCredit = chartUnits;
    let noteTranscriptionContextLimit = Math.min(limits.noteTranscriptionContextLimit ?? 0, audioPool);
    const dspCapacity = Math.min(job.rawAudioDemand ?? 0, audioPool - noteTranscriptionContextLimit);
    noteTranscriptionContextLimit = Math.min(noteTranscriptionContextLimit,
      Math.floor((chartUnits + dspCapacity) * noteShare / (100 - noteShare)));
    let adjustedNotes;
    if (!limits.noteRetentionFailure && noteTranscriptionContextLimit && job.spectrogramPages?.length > 1) {
      // Offer the score on page zero when it fits the credit earned there.
      // Otherwise retain the reservation for a client that reads further pages.
      const firstImage = job.spectrogramPages[0].range.imageContextUnits;
      const firstLimit = Math.min(noteTranscriptionContextLimit, Math.floor((firstImage + audioPool) * noteShare / 100),
        Math.floor((firstImage + (job.rawAudioDemand ?? 0)) * noteShare / (100 - noteShare)));
      const first = forecastNotes(job, firstLimit, initial.maxResponseBytes);
      if (first?.status === 'ready') {
        adjustedNotes = first;
        chartCredit = firstImage;
        noteTranscriptionContextLimit = firstLimit;
      }
    }
    if (!limits.noteRetentionFailure) adjustedNotes ??= forecastNotes(job, noteTranscriptionContextLimit, initial.maxResponseBytes);
    job.noteRetentionFailure = limits.noteRetentionFailure ??
      (adjustedNotes?.reason === 'note_retention_too_low' ? adjustedNotes : undefined);
    if (adjustedNotes?.reason === 'note_retention_too_low') {
      limits = fittedPlan({ ...finalInputs, includeNotes: false });
      total = remainder(limits);
      speech = speechFor(limits);
      noteTranscriptionContextLimit = 0;
    }
    delete job.reservedNoteDelivery;
    if (['ready', 'partial'].includes(adjustedNotes?.status)) {
      // The formatted result uses the actual score size. Return any unused allowance before packing speech and DSP.
      noteTranscriptionContextLimit = Math.min(noteTranscriptionContextLimit, adjustedNotes.estimatedTokens);
      job.reservedNoteDelivery = adjustedNotes;
    }
    function deliverAnalysis(limit) {
      if (raw?.status !== 'ready') return raw;
      return compactAudioAnalysis(raw, { contextLimit: Math.max(0, limit), maxEscapedBytes }) ?? { status: 'omitted_budget' };
    }
    let analysis = deliverAnalysis(total - speech.count.tokens - noteTranscriptionContextLimit);
    const minimumDspForNoteShare = Math.max(0,
      Math.ceil(noteTranscriptionContextLimit * (100 - noteShare) / noteShare) - chartCredit);
    const moreSpeech = total - Math.max(analysis?.estimatedTokens ?? 0, minimumDspForNoteShare) - noteTranscriptionContextLimit;
    if (!job.speechCommitted && moreSpeech > speech.count.tokens && speech.count.tokens < (rawSpeechChoice(job)?.count.tokens ?? 0)) {
      speech = boundedSpeechChoice(job, moreSpeech);
      analysis = deliverAnalysis(total - speech.count.tokens - noteTranscriptionContextLimit);
    }
    job.speechChoice = speech;
    job.speechFinalized = true;
    const audioAnalysisTokens = analysis?.estimatedTokens ?? 0;
    const audioAnalysisContextLimit = raw?.status === 'ready'
      ? Math.min(job.rawAudioDemand ?? 0, Math.max(0, total - speech.count.tokens - noteTranscriptionContextLimit)) : 0;
    const mainContextLimit = job.mediaType === 'audio' ? speech.count.tokens
      : evidence - chartUnits - audioAnalysisContextLimit - noteTranscriptionContextLimit;
    const spectrogramContextLimit = job.spectrogramPlan?.spectrogramContextLimit ?? limits.spectrogramContextLimit;
    const finalAllocation = { ...limits, mainContextLimit,
      audioContextLimit: chartUnits + audioAnalysisContextLimit + noteTranscriptionContextLimit,
      spectrogramContextLimit: chartUnits, audioAnalysisContextLimit, noteTranscriptionContextLimit };
    if (limits.ocrShareUnits !== undefined) job.ocrShareUnits ??= limits.ocrShareUnits;
    job.visualBudget = getBudget(job, wantsChart(job), speech.count.tokens, undefined,
      { spectrogramContextUsed: chartUnits, audioAnalysisTokens }, finalAllocation);
    job.audioAnalysisResponseBytes = initial.maxResponseBytes;
    job.audioAnalysisContextLimit = audioAnalysisContextLimit;
    // The chart reports its admission limit separately from actual usage after final allocation.
    if (job.spectrogramPlan && spectrogramContextLimit < chartUnits) throw new Error('Chart exceeded its allocation.');
    if (transcribeNotes && analysis?.status === 'ready') {
      job.notePlan = job.pendingNotePlan ?? musicNotePlan(raw, job.durationSeconds);
    }
    return analysis;
  }

  function getBudget(job, spectrogram, transcriptTokens = job.speechChoice?.count.tokens ?? 0,
    tier = job.sheetTier ?? 'high', audioUsage, allocation = job.evidenceAllocation) {
    const geometry = job.sourceMetadata ?? job.preflight;
    const sheetLayout = computeSheetLayout({ tier, sourceWidth: geometry?.sourceWidth, sourceHeight: geometry?.sourceHeight,
      profile: job.frameSettings.modelProfile });
    return resolveVideoFrameBudget(job.frameSettings, {
      durationSeconds: job.durationSeconds, mediaType: job.mediaType,
      lifecycleContextUnits: job.ledger
        ? Math.max(job.lifecycleContextUnits, job.ledger.snapshot().spentByLeaf.control) + (job.deliveryPlanningHeadroom ?? 0)
        : job.lifecycleContextUnits,
      spectrogram, audioAnalysisRequested: job.deepAudioAnalysis,
      audioPreflight: job.audioPreflight, transcriptTokens,
      ...(spectrogram && { spectrogramMetadataUnits: CHART_PAGE_METADATA_RESERVE,
        spectrogramFirstPageMetadataUnits: audioPageMetadataReserve(job) }),
      ...(allocation && {
        mainContextLimit: allocation.mainContextLimit, audioContextLimit: allocation.audioContextLimit,
        spectrogramContextLimit: allocation.spectrogramContextLimit, audioAnalysisContextLimit: allocation.audioAnalysisContextLimit,
        noteTranscriptionContextLimit: allocation.noteTranscriptionContextLimit,
        ocrContextLimit: allocation.ocrContextLimit,
      }),
      ...audioUsage,
      sheetLayout: job.source?.analysisHeightLimit ? { ...sheetLayout, analysisHeightLimit: job.source.analysisHeightLimit } : sheetLayout,
    });
  }

  function liveEvidenceUnits(job, budget) {
    if (!job.ledger) return budget.evidenceContextUnits;
    return Math.min(budget.evidenceContextUnits,
      Math.max(0, job.ledger.snapshot().effectiveEvidenceCeiling - (job.deliveryPlanningHeadroom ?? 0)));
  }

  function makeSpeechChoice(job, availableTokens) {
    const { id: jobId, speech, speechStatus } = job;
    const maxWireBytes = getBudget(job, false, 0).maxResponseBytes;
    let available = Math.max(0, availableTokens);
    for (;;) {
      const payload = transcriptDelivery?.deliverForBudget(speech ?? { status: speechStatus }, {
        availableTokens: available, jobId,
      }) ?? { jobId, status: speechStatus, reason: speech?.reason, segments: speech?.segments ?? [], nextOffset: null };
      const serialized = JSON.stringify(payload);
      const responseBytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8') + 4_096;
      const count = job.includeTranscript ? countTranscriptPayload(serialized) :
        { tokens: 0, exact: true, method: 'transcript_not_requested' };
      if (availableTokens === Infinity || responseBytes <= maxWireBytes || available === 0 || !transcriptDelivery) {
        return { payload, count, responseBytes };
      }
      available = Math.max(0, Math.min(available - 1, Math.floor(count.tokens * maxWireBytes / responseBytes * 0.9)));
    }
  }

  async function readSpeechChoice(job) {
    const commit = choice => {
      if (job.cancelling) return { data: { jobId: job.id, status: job.status } };
      job.speechChoice = choice;
      job.speechCommitted = true;
      return { data: choice.payload };
    };
    const planned = job.speechChoice;
    const compress = planned.payload.delivery !== 'raw_only' && planned.count.tokens > 0 && transcriptDelivery?.deliverWithCompressor
      ? textEngine(job) : undefined;
    if (!compress || job.speechCommitted) return commit(planned);
    if (job.semanticSpeechChoice) return commit(job.semanticSpeechChoice);
    job.semanticSpeechWork ??= Promise.resolve().then(async () => {
      const payload = await transcriptDelivery.deliverWithCompressor(job.speech, {
        availableTokens: planned.count.tokens, jobId: job.id, compress,
      });
      const serialized = JSON.stringify(payload);
      const responseBytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8') + 4_096;
      const count = countTranscriptPayload(serialized);
      return count.tokens <= planned.count.tokens && responseBytes <= getBudget(job, false, 0).maxResponseBytes
        ? { payload, count, responseBytes } : planned;
    }).catch(() => planned).then(choice => {
      job.semanticSpeechChoice = choice;
      return choice;
    }).finally(() => { delete job.semanticSpeechWork; });
    return commit(await job.semanticSpeechWork);
  }

  async function tryIntact(job) {
    job.stage = 'intact_check';
    const estimate = job.sourceMetadata?.estimatedFrameCount;
    const unallocated = getBudget(job, wantsChart(job), 0, undefined, undefined, null);
    if (Number.isFinite(estimate) && estimate > Math.min(unallocated.fullFrameThreshold, unallocated.maxOutputFrames)) {
      job.intactCheck = { accepted: false, stage: job.stage, reason: 'estimated_frame_count_over_budget',
        estimatedFrameCount: estimate, budget: budgetSnapshot(unallocated) };
      return false;
    }
    job.visualBudget = unallocated;
    try {
      job.preflight = await plan({ source: job.source, directory: job.directory, signal: job.controller.signal,
        sourceMetadata: job.sourceMetadata, budget: job.visualBudget, fullOnly: true,
        onProgress: () => advanceProgress(job),
        estimateBudgetReason: count => visualBudgetReason(job.visualBudget, estimateFrameOutput(count, job.visualBudget) ?? {}) });
    } catch (error) {
      job.controller.signal.throwIfAborted();
      if (mediaInterruption(error)) throw error;
      job.intactCheck = { accepted: false, stage: 'intact_check', reason: 'frame_preflight_failed',
        budget: budgetSnapshot(unallocated) };
      return false;
    }
    if (job.preflight.durationSeconds > 0) job.durationSeconds = job.preflight.durationSeconds;
    job.plannedFrames = job.preflight.retainedFrameCount;
    job.sampledFrames = job.preflight.sampling?.sampledFrameCount ?? 0;
    observeProgress(job);
    let reason = job.preflight.fallbackReason;
    let visual;
    if (!reason) {
      const inputs = waitForEvidenceInputs(job);
      const groups = job.preflight.groups;
      const estimate = estimateFrameOutput(job.preflight.outputFrameCount, unallocated);
      if (job.speechStatus === 'pending' && !visualBudgetReason(unallocated, estimate ?? {}) && ocr.capture(job, groups)) {
        job.modeUsed = 'full';
        [visual] = await Promise.all([renderVisual(job, groups), inputs]);
      } else {
        await inputs;
      }
      job.controller.signal.throwIfAborted();
      const raw = rawSpeechChoice(job) ?? boundedSpeechChoice(job, 0);
      const frameCount = job.preflight.outputFrameCount;
      job.evidenceWeights = evidenceWeights({
        nativeChangeRatio: job.preflight.visualChangeRatio ?? 0,
        nativeRetainedFrameCount: frameCount, originalFrameCount: frameCount,
      }, job.speech?.segments, job.durationSeconds);
      const currentBudget = getBudget(job, wantsChart(job), 0, undefined, undefined, null);
      planEvidence(job, { budget: currentBudget,
        pictureDemand: estimateFrameOutput(frameCount, currentBudget).imageContextUnits,
        pictureFloor: estimateFrameOutput(1, currentBudget).imageContextUnits,
        weights: job.evidenceWeights,
      });
      job.speechChoice = raw;
      job.visualBudget = getBudget(job, wantsChart(job));
      if (raw.responseBytes > job.visualBudget.maxResponseBytes || raw.count.tokens > job.evidenceAllocation.mainContextLimit) {
        reason = 'transcript_response_budget';
      } else {
        reason = visualBudgetReason(job.visualBudget, estimateFrameOutput(job.preflight.outputFrameCount, job.visualBudget) ?? {});
      }
    }
    if (!reason) {
      job.modeUsed = 'full';
      visual ??= await renderVisual(job, job.preflight.groups);
      reason = visual.budgetReason ?? visual.failure ?? (visual.partial ? 'frame_render_incomplete' : null);
    }
    job.intactCheck = { accepted: !reason, stage: job.stage, reason: reason ?? null,
      budget: budgetSnapshot(job.visualBudget), ...frameCounts(job) };
    if (!reason) {
      reason = await installVisual(job, visual, false);
      if (!reason) return true;
      job.intactCheck = { ...job.intactCheck, accepted: false, stage: job.stage, reason };
    }
    if (visual?.directory) await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    return false;
  }

  async function prepareTier(job, tier) {
    const shared = getBudget(job, false, 0, tier, undefined, null);
    const keyframeBudget = getBudget(job, false, 0, 'high', undefined, null);
    let frameCap = Infinity;
    let verifiedFloor;
    async function useVerifiedFloor(reason) {
      if (!verifiedFloor) return reason;
      const { preflight, visual, budget: floorBudget } = verifiedFloor;
      job.preflight = preflight;
      job.modeUsed = 'compressed';
      job.visualBudget = floorBudget;
      job.speechChoice = verifiedFloor.speechChoice;
      job.sampledFrames = preflight.sampling.sampledFrameCount;
      job.plannedFrames = preflight.outputFrameCount;
      const failure = await installVisual(job, visual, false);
      if (failure) await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      return failure ?? null;
    }
    for (;;) {
      job.controller.signal.throwIfAborted();
      job.stage = 'visual_profile';
      job.encodedFrames = 0;
      job.rejectedUsage = null;
      const applyCap = resolved => ({ ...resolved, maxOutputFrames: Math.min(frameCap, resolved.maxOutputFrames),
        ...(frameCap < resolved.maxOutputFrames && { outputFrameBudgetReason: job.encodingLimit.reason }) });
      job.visualBudget = applyCap(shared);
      const gate = count => visualBudgetReason(job.visualBudget, estimateFrameOutput(count, job.visualBudget) ?? {});
      try {
        const speechSegments = job.speech?.segments;
        job.keyframePlanUsedSpeech = Boolean(speechSegments?.length);
        job.preflight = await plan({
          source: job.source, directory: job.directory, signal: job.controller.signal,
          sourceMetadata: job.sourceMetadata,
          onProgress: () => advanceProgress(job),
          budget: { ...job.visualBudget, maxKeyframes: fallbackFrameLimit(keyframeBudget) },
          estimateBudgetReason: gate,
          speechSegments, tryFullFrames: false,
          onNativePlan: async profile => {
            job.stage = 'budget_check';
            job.durationSeconds = profile.durationSeconds;
            await waitForEvidenceInputs(job, true);
            job.controller.signal.throwIfAborted();
            job.visualBudget = applyCap(budgetVisualEvidence(job, profile, tier));
            return { maxOutputFrames: job.visualBudget.maxOutputFrames };
          },
        });
      } catch (error) {
        job.controller.signal.throwIfAborted();
        if (mediaInterruption(error)) throw error;
        return useVerifiedFloor('frame_preflight_failed');
      }
      if (job.preflight.fallbackReason === 'frame_scan_timeout') return 'frame_scan_timeout';
      await waitForEvidenceInputs(job, true);
      job.controller.signal.throwIfAborted();
      if (!job.speechChoice) {
        const count = job.preflight.retainedFrameCount ?? job.preflight.outputFrameCount ?? shared.maxOutputFrames;
        job.visualBudget = applyCap(budgetVisualEvidence(job, { nativeRetainedFrameCount: count,
          timeFloorRetainedFrameCount: count, originalFrameCount: job.preflight.originalFrameCount ?? count,
          nativeChangeRatio: job.preflight.visualChangeRatio ?? 0 }, tier));
      }
      if (job.preflight.durationSeconds > 0 && job.preflight.durationSeconds !== job.durationSeconds) {
        job.durationSeconds = job.preflight.durationSeconds;
        job.visualBudget = applyCap(getBudget(job, wantsChart(job)));
      }
      job.modeUsed = job.preflight.modeUsed;
      job.plannedFrames = job.preflight.retainedFrameCount;
      job.sampledFrames = job.preflight.sampling?.sampledFrameCount ?? 0;
      observeProgress(job);
      const reason = job.preflight.fallbackReason ?? gate(job.preflight.outputFrameCount);
      if (reason) return useVerifiedFloor(reason);
      const visual = await renderVisual(job, job.preflight.groups);
      if (visual.pages && !visual.partial) visual.budgetReason = await installVisual(job, visual, false);
      if (visual.pages && !visual.partial && !visual.budgetReason) {
        if (verifiedFloor) await rm(verifiedFloor.visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
        return null;
      }
      if (visual.directory) await rm(visual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      const failure = visual.budgetReason ?? visual.failure ?? 'frame_render_incomplete';
      if (tier !== 'low' || !visual.budgetReason || job.preflight.sampling?.strategy === 'time_floor') {
        return useVerifiedFloor(failure);
      }
      if (!verifiedFloor && job.preflight.timeFloor) {
        const { groups, strategy, stride, sampledFrameCount, outputFrameCount, repeatedRanges, visualEvents } =
          job.preflight.timeFloor;
        job.sampledFrames = sampledFrameCount;
        const floorVisual = await renderVisual(job, groups);
        if (floorVisual.budgetReason) {
          job.preflight.sampling.searchStopped = 'time_floor_over_budget';
          return floorVisual.budgetReason;
        }
        if (floorVisual.pages && !floorVisual.partial) {
          const { timeFloor: _timeFloor, ...preflight } = job.preflight;
          verifiedFloor = {
            preflight: {
              ...preflight, groups, repeatedRanges, retainedFrameCount: outputFrameCount, outputFrameCount,
              sampling: { ...preflight.sampling, strategy, stride, sampledFrameCount, visualEvents,
                searchStopped: 'encoded_payload_budget' },
            },
            visual: floorVisual,
            budget: job.visualBudget,
            speechChoice: job.speechChoice,
          };
        } else if (floorVisual.directory) {
          await rm(floorVisual.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
        }
      }
      const framesPerSheet = job.visualBudget.framesPerSheet;
      const smallerCap = Math.min(
        job.visualBudget.maxOutputFrames - framesPerSheet,
        (Math.ceil(job.preflight.outputFrameCount / framesPerSheet) - 1) * framesPerSheet);
      if (smallerCap < 1) return useVerifiedFloor(failure);
      job.encodingLimit = { reason: visual.budgetReason, encodedFrames: visual.encodedFrames,
        rejectedUsage: visual.rejectedUsage, priorFrameLimit: job.visualBudget.maxOutputFrames };
      frameCap = smallerCap;
    }
  }

  function nextSourceHeight(job) {
    if (process.platform !== 'win32' || !Number.isFinite(job.sourceHeightUsed)) return undefined;
    return job.source.availableResolutions?.find(height => height < job.sourceHeightUsed);
  }

  async function prepareVisual(job) {
    if (job.cancelling || job.controller.signal.aborted) return;
    job.stage = 'visual_profile';
    job.status = 'planning';
    if (!job.source.audioPath) startRawAudio(job);
    job.sourceMetadata = await probe?.({ source: job.source, directory: job.directory, signal: job.controller.signal });
    job.controller.signal.throwIfAborted();
    job.sourceHeightUsed ??= job.sourceMetadata?.sourceHeight;
    if (job.sourceMetadata?.durationSeconds > 0) job.durationSeconds = job.sourceMetadata.durationSeconds;
    if (job.source.audioPath) startRawAudio(job);
    const sourceHeight = job.sourceHeightUsed;
    const initialTier = !Number.isFinite(sourceHeight) || sourceHeight >= 720 ? 0 : sourceHeight >= 480 ? 1 : 2;
    job.sheetTier = SHEET_TIERS[initialTier];
    if (job.requestedMode === 'keyframes') return beginKeyframes(job);
    if (await tryIntact(job)) return;
    if (job.cancelling || job.controller.signal.aborted) return;
    let reason = job.intactCheck.reason;
    if (reason === 'frame_scan_timeout') {
      return nextSourceHeight(job) !== undefined ? reason : beginKeyframes(job, reason);
    }
    const firstCompressionTier = job.intactCheck.stage === 'encoding' && TIER_LIMITS.has(reason)
      ? Math.min(initialTier + 1, SHEET_TIERS.length - 1) : initialTier;
    for (const tier of SHEET_TIERS.slice(firstCompressionTier)) {
      job.sheetTier = tier;
      delete job.ocrShareUnits;
      delete job.speechChoice;
      delete job.encodingLimit;
      job.modeUsed = 'pending';
      reason = await prepareTier(job, tier);
      if (job.cancelling || job.controller.signal.aborted) return;
      if (!reason) return;
      if (reason === 'frame_scan_timeout' && nextSourceHeight(job) !== undefined) return reason;
      if (!TIER_LIMITS.has(reason)) break;
    }
    return beginKeyframes(job, reason);
  }

  function retireSource(job, source, directory) {
    const stopping = job.controller.signal.aborted;
    const cleanup = Promise.allSettled([
      job.speechSource === source ? job.speechWork : undefined,
      job.rawAudioSource === source ? job.rawAudioWork : undefined,
      job.rawAudioSource === source ? job.notePreparationWork : undefined,
      ...(stopping && job.source === source ? [job.audioPreflightWork, job.timedAudioPreflightWork, job.spectrogramPrepareWork] : []),
    ]).then(async () => {
      try {
        await source?.cleanup?.();
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 4 });
      }
    }).catch(() => {});
    (job.retiredSources ??= []).push(cleanup);
  }

  async function checkWindowsWorkspaceDepth(directory) {
    if (process.platform !== 'win32') return;
    // A native download uses the deepest staging layout, including its fragment filename.
    // Verify it before starting the downloader or any picture, speech, or score workers.
    const staging = await mkdtemp(join(directory, 'youtube-source-'));
    try {
      await writeFile(join(staging, 'source.webm.part-Frag100000'), '', { flag: 'wx' });
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 4 });
    }
  }

  async function prepareSourceAttempt(job, maxHeight) {
    const directory = await mkdtemp(join(job.directory, 'source-'));
    const signal = job.controller.signal;
    let source;
    try {
      signal.throwIfAborted();
      if (!job.source) await checkWindowsWorkspaceDepth(directory);
      signal.throwIfAborted();
      job.stage = 'source_preparation';
      job.status = 'preparing';
      source = await prepare({ ...job, maxHeight }, directory, signal);
      signal.throwIfAborted();
    } catch (error) {
      retireSource(job, source, directory);
      throw error;
    }
    if (source.status !== 'ok') {
      retireSource(job, source, directory);
      return source.interruption ?? source.status;
    }
    if (job.requestedAnalysisScope === 'video' && (source.hasVideo === false || source.mediaType === 'audio')) {
      retireSource(job, source, directory);
      return 'analysis_scope_unavailable';
    }
    if (job.source) retireSource(job, job.source, job.sourceDirectory);
    job.source = source;
    job.sourceDirectory = directory;
    advanceProgress(job);
    if (job.audioSourceFailure && job.speech?.reason === job.audioSourceFailure && !job.speechWork) {
      delete job.speech;
      job.speechStatus = 'pending';
    }
    job.audioSourceFailure = source.audioSourceFailure;
    const previousHeight = job.sourceHeightUsed;
    job.sourceHeightUsed = source.sourceHeightUsed ?? null;
    const requestedHeight = job.sourceHeightRequested ?? source.sourceHeightRequested ?? job.maxHeight ?? previousHeight;
    if (job.sourceHeightUsed > 0 && job.sourceHeightUsed < requestedHeight) {
      job.sourceHeightRequested = requestedHeight;
      job.sourceDowngradeReason = source.sourceDowngradeReason ??
        (previousHeight > job.sourceHeightUsed ? 'frame_scan_timeout' : 'source_resolution_unavailable');
    }
    if (source.mediaType === 'audio') {
      job.mediaType = 'audio';
      job.analysisScope = 'audio';
      job.includeSpectrogram = true;
      job.deepAudioAnalysis = job.requestedDeepAudioAnalysis ?? true;
      job.audioAnalysisSelected = job.deepAudioAnalysis && Boolean(analyzeAudio);
      job.spectrogramNextOffset = 0;
      job.nextOffset = null;
    }
    job.modeUsed = job.mediaType === 'audio' ? 'audio' : 'pending';
    delete job.sourceMetadata;
    delete job.audioPreflight;
    delete job.audioPreflightWork;
    delete job.timedAudioPreflight;
    delete job.timedAudioPreflightWork;
    delete job.rawAudioWork;
    delete job.rawAudioAnalysis;
    delete job.rawAudioDemand;
    delete job.pendingNotePlan;
    delete job.preparedNotes;
    delete job.preparedNotePlan;
    delete job.preparedNoteFailure;
    delete job.noteRetentionFailure;
    delete job.reservedNoteDelivery;
    delete job.notePreparationWork;
    delete job.noteTranscriptionDemand;
    delete job.evidenceAllocation;
    delete job.ocrShareUnits;
    if (source.sourceStreamIdentity) job.excludedSourceIdentities.add(source.sourceStreamIdentity);
    delete job.preflight;
    delete job.visualBudget;
    delete job.evidenceWeights;
    return null;
  }

  async function prepareFirstSource(job, maxHeight) {
    job.directory = await createVideoWorkspace('chatgpt-video-frames-');
    const signal = job.controller.signal;
    try {
      signal.throwIfAborted();
      return await prepareSourceAttempt(job, maxHeight);
    } catch (error) {
      signal.throwIfAborted();
      if (!workspacePathTooLong(error, job.directory) || !relative(dirname(job.directory), tmpdir())) throw error;
      // No media engines have started. Dispose the failed workspace and reuse the same job and cursor.
      await Promise.all(job.retiredSources ?? []);
      await rm(job.directory, { recursive: true, force: true, maxRetries: 4 });
      signal.throwIfAborted();
      delete job.directory;
      job.directory = await createVideoWorkspace('chatgpt-video-frames-', { forceTemporary: true });
      return prepareSourceAttempt(job, maxHeight);
    }
  }

  function startSpeech(job) {
    if (job.speechStatus !== 'pending' || job.speechWork) return;
    const source = job.speechSource = job.source;
    const canReadSubtitles = hasSubtitleCandidates(source);
    if (job.audioSourceFailure && !canReadSubtitles) {
      job.speech = { status: 'unavailable', reason: job.audioSourceFailure };
      job.speechStatus = job.speech.status;
      notifyStateChange(job);
      return;
    }
    if (source.hasAudio === false && !canReadSubtitles) {
      job.speech = noAudioTrack();
      job.speechStatus = job.speech.status;
      notifyStateChange(job);
      return;
    }
    const speechSource = job.audioSourceFailure ? { ...source, audioSourceFailure: job.audioSourceFailure } : source;
    const refineRaw = vocalSeparation && (async (raw, readStem) => {
      const durationMs = Math.round(job.durationSeconds * 1000);
      const input = { durationMs, transcriptEnabled: true, rawAsr: raw, speechActivity: raw.speechActivity ?? source.speechActivity };
      if (!planVocalSeparation({ ...input, musicCoverage: 1 }).length) return;
      const engineJob = getEngineJob(job);
      if (!vocalSeparation.available(engineJob)) return;
      const simple = await job.audioPreflightWork;
      if (['no_audio', 'silent', 'no_obvious_bgm'].includes(simple?.reason)) return;
      const gate = simple?.musicCoverage !== undefined ? simple : await timedMusicEvidence(job, source);
      const music = { musicCoverage: gate?.musicCoverage, musicRanges: gate?.musicRanges };
      const noteAuthorized = Boolean(transcribeNotes && job.noteTranscriptionMode !== 'off' && job.includeSpectrogram && job.source === source);
      const analysis = noteAuthorized ? await startRawAudio(job) : undefined;
      const notes = analysis && (job.pendingNotePlan ?? musicNotePlan(analysis, job.durationSeconds));
      const ranges = planVocalSeparation({ ...input, ...music, ...(notes && {
        musicCoverage: Math.max(music.musicCoverage ?? 0, musicEvidence(job).musicCoverage),
        notesAuthorized: true, noteRanges: notes.ranges,
      }) });
      const segments = [];
      for (const range of ranges) {
        if (!range.vocals) continue;
        const signal = job.controller.signal;
        signal.throwIfAborted();
        const result = await vocalSeparation.separate({ engineJob, source, directory: job.directory, durationMs, range, signal });
        if (!result?.vocals) continue;
        const speech = await readStem(result.vocals, { startMs: range.recoveryRanges[0].startMs,
          endMs: range.recoveryRanges.at(-1).endMs }).catch(() => undefined);
        if (speech?.status !== 'ready') continue;
        segments.push(...speech.segments.filter(segment => range.recoveryRanges.some(target =>
          Math.round(segment.startSeconds * 1000) < target.endMs && Math.round(segment.endSeconds * 1000) > target.startMs)));
      }
      return segments;
    });
    const fused = Promise.withResolvers();
    job.fusedSpeechWork = fused.promise;
    const rememberFused = speech => {
      if (!job.controller.signal.aborted && !job.fusedSpeech && speech) {
        job.fusedSpeech = speech;
        advanceProgress(job);
      }
      fused.resolve(speech);
    };
    job.speechWork = Promise.resolve().then(() =>
      transcribe(speechSource, job.directory, job.controller.signal, undefined, {
        jobId: job.id, durationMs: Math.round(job.durationSeconds * 1000),
        ...(job.frameSettings.asrEngine && { selection: job.frameSettings.asrEngine }),
        ...(engineAdapter && { adapter: engineAdapter }),
        onFused: rememberFused,
        onSegmentProgress(speech) {
          if (job.controller.signal.aborted) return;
          job.partialSpeech = speech;
          advanceProgress(job);
        },
        refineRaw, speechActivity: Boolean(vocalSeparation?.available(vocalSeparation && getEngineJob(job))),
        ...(labelSpeakerTurns && {
          labelSpeakers: async (raw, fused) => {
            const durationMs = Math.round(job.durationSeconds * 1000);
            const initial = await job.audioPreflightWork;
            if (!rawSpeechForDiarization(raw, { durationMs, audioPreflight: initial }).length) return fused;
            const engineJob = getEngineJob(job);
            if (!engineJob?.hasExternalProvider('diarization')) return fused;
            const mightBeSong = !rawSpeechForDiarization(raw, { durationMs, musicCoverage: 1 }).length;
            const audioPreflight = job.timedAudioPreflight ?? (mightBeSong && !initial?.reason && initial?.musicCoverage === undefined
              ? await timedMusicEvidence(job, source) : initial);
            return labelSpeakerTurns(raw, fused, speechSource, job.directory, { signal: job.controller.signal,
              jobId: job.id, durationMs, settings: job.frameSettings,
              audioPreflight, musicCoverage: audioPreflight?.musicCoverage,
              getEngineJob: options => engineAdapter?.createJob(options) });
          },
        }),
      })).then(async speech => {
      rememberFused(speech);
      if (job.controller.signal.aborted) return;
      const interruption = mediaInterruption(speech);
      if (transcriptDelivery && !interruption) speech = await transcriptDelivery.archive(job.id, speech, { signal: job.controller.signal });
      if (job.controller.signal.aborted) return;
      job.speech = speech;
      job.speechStatus = speech?.status ?? 'unavailable';
      const interrupted = interruption ??
        (speech?.status === 'failed' && ['audio_processing_failed', 'transcription_failed'].includes(speech.reason)
          ? 'engine_disconnected' : undefined);
      if (interrupted) interrupt(job, interrupted);
      observeProgress(job);
    }).catch(error => {
      rememberFused(undefined);
      if (job.controller.signal.aborted) return;
      const interrupted = mediaInterruption(error);
      if (interrupted) {
        interrupt(job, interrupted);
        return;
      }
      job.speech = error?.code === 'no_audio' ? noAudioTrack() : { status: 'failed', reason: 'transcription_failed' };
      job.speechStatus = job.speech.status;
      observeProgress(job);
    });
  }

  function start(spec) {
    const sourceMediaType = spec.mediaType === 'audio' || spec.hasVideo === false ? 'audio' : 'video';
    if ((spec.analysisScope === 'video' && sourceMediaType === 'audio') ||
        (spec.analysisScope === 'audio' && spec.hasAudio === false)) return { error: 'analysis_scope_unavailable' };
    const mediaType = spec.analysisScope === 'audio' ? 'audio' : sourceMediaType;
    const audioOnly = mediaType === 'audio';
    const requestedMode = audioOnly ? 'all_frames' : spec.requestedMode ?? 'all_frames';
    const analysisScope = audioOnly ? 'audio' : spec.analysisScope ??
      (spec.includeSpectrogram === true && requestedMode === 'all_frames' ? 'both' : 'video');
    const includeSpectrogram = analysisScope !== 'video';
    const allowKeyframeSpectrogram = spec.analysisScope === 'both' && requestedMode === 'keyframes';
    const deepAudioAnalysis = includeSpectrogram && (spec.deepAudioAnalysis ?? true);
    const noteTranscriptionMode = deepAudioAnalysis
      ? spec.noteTranscriptionMode ?? (spec.noteTranscription === true ? 'full' : 'off') : 'off';
    const maxHeight = audioOnly ? undefined : spec.maxHeight;
    const authorizationVersion = process.platform === 'win32' && spec.platform ? siteAuthorizationVersion(spec.url) : undefined;
    const settings = getSettings();
    const modelProfile = spec.modelProfile ?? settings?.modelProfile ?? defaultFrameBudget.modelProfile;
    const frameSettings = Object.freeze({ ...settings, modelProfile });
    const budgetHash = createHash('sha256').update(JSON.stringify(Object.entries(frameSettings).sort())).digest('hex');
    const records = [...jobs.values()];
    const existing = records.find(job => job.url === spec.url && job.localVideoId === spec.localVideoId &&
      job.conversation === spec.conversation && job.budgetHash === budgetHash && job.authorizationVersion === authorizationVersion &&
      job.question === spec.question && job.sourceMediaType === sourceMediaType && job.requestedMode === requestedMode && job.maxHeight === maxHeight &&
       job.analysisScope === analysisScope && job.requestedAnalysisScope === spec.analysisScope &&
       job.deepAudioAnalysis === deepAudioAnalysis &&
      (job.noteTranscriptionMode === noteTranscriptionMode || isNoteUpgrade(noteTranscriptionMode, job.noteTranscriptionMode)) &&
      job.includeTranscript === spec.includeTranscript &&
      !job.cancelling && !['failed', 'cancelled', 'stopped'].includes(job.status) &&
      (!job.audioSourceFailure || !TERMINAL_VIDEO.includes(job.status)) &&
      (!TERMINAL_VIDEO.includes(job.status) || isNoteUpgrade(noteTranscriptionMode, job.noteTranscriptionMode) ||
        job.lastPage?.data.offset === 0 ||
        (job.mediaType === 'audio' && job.lastSpectrogram?.data.offset === 0)));
    if (existing && clientActivity(existing)) {
      if (isNoteUpgrade(noteTranscriptionMode, existing.noteTranscriptionMode)) {
        if (!existing.evidenceAllocation && !existing.speechFinalized && !existing.notePreparationWork) {
          existing.noteTranscriptionMode = noteTranscriptionMode;
        } else {
          return { data: { ...summary(existing), snapshotToken: existing.snapshotToken, noteTranscriptionFollowUp: {
            tool: 'transcribe_audio_notes',
            arguments: { jobId: existing.id, noteTranscriptionMode },
            ...(!existing.audioAnalysisStatus && { readAudioAnalysisFirst: true }),
          } } };
        }
      }
      return { data: { ...summary(existing), snapshotToken: existing.snapshotToken } };
    }
    const isActive = job => !job.snapshot && (!TERMINAL_VIDEO.includes(job.status) || backgroundWork(job) || needsSpectrogramSource(job));
    if (records.filter(job => jobs.has(job.id) && isActive(job)).length >= MAX_ACTIVE_JOBS) return { error: 'busy' };
    const startedAt = now();
    const job = {
      ...spec, mediaType, sourceMediaType, requestedMode, analysisScope, deepAudioAnalysis, allowKeyframeSpectrogram,
      requestedAnalysisScope: spec.analysisScope,
      noteTranscriptionMode,
      requestedDeepAudioAnalysis: spec.deepAudioAnalysis,
      maxHeight, authorizationVersion, id: randomUUID(), modeUsed: audioOnly ? 'audio' : 'pending',
      status: 'preparing', nextOffset: audioOnly ? null : 0, framesReturned: 0,
      controller: new AbortController(), speechStatus: spec.includeTranscript ? 'pending' : 'disabled',
      frameSettings, budgetHash, preparing: true, excludedSourceIdentities: new Set(),
      includeSpectrogram, audioAnalysisSelected: deepAudioAnalysis && Boolean(analyzeAudio),
      spectrogramNextOffset: includeSpectrogram ? 0 : null,
      snapshotToken: randomUUID(), waiters: new Set(), createdAt: startedAt, lastClientAt: startedAt, lastProgressAt: startedAt, progressCount: 0,
    };
    const startReply = { ...summary(job), snapshotToken: job.snapshotToken };
    let stage = onStage ? 'preparing' : undefined;
    Object.defineProperty(job, 'stage', { enumerable: true, get: () => stage, set: next => {
      const previous = stage;
      if (next === previous) return;
      stage = next;
      observeProgress(job);
      reportStage(job, next, previous);
    } });
    reportStage(job, 'preparing', undefined);
    if (modelDelivery) {
      const startupUnits = estimateTranscriptTokens(startReply);
      const net = getBudget(job, false, 0).netMediaContextUnits;
      job.lifecycleContextUnits = Math.max(600, startupUnits + 240);
      if (job.lifecycleContextUnits >= net) return { error: 'media_context_budget' };
      job.ledger = createFrameDeliveryLedger({ jobId: job.id, netMediaContextUnits: net,
        lifecycleContextUnits: job.lifecycleContextUnits, profile: modelProfile, onDelivery });
    }
    if (records.filter(job => jobs.has(job.id) && !job.snapshot).length >= 24) {
      const old = records.find(job => jobs.has(job.id) && !job.snapshot && !isActive(job));
      clearTimeout(old.expiry);
      jobs.delete(old.id);
      void dispose(old);
    }
    jobs.set(job.id, job);
    observeProgress(job);
    touch(job);
    job.ready = (async () => {
      const signal = job.controller.signal;
      const failure = await prepareFirstSource(job, maxHeight);
      if (job.cancelling || signal.aborted) return;
      if (failure) {
        failVisual(job, failure);
        return;
      }
      startSpeech(job);
      if (job.mediaType === 'audio') {
        await prepareAudioOnly(job);
        return;
      }
      try {
        while (await prepareVisual(job) === 'frame_scan_timeout') {
          const retryFailure = await prepareSourceAttempt(job, nextSourceHeight(job))
            .catch(error => mediaInterruption(error) ?? preparationFailure(error, job.directory));
          signal.throwIfAborted();
          if (retryFailure) {
            if (['upstream_disconnected', 'engine_disconnected'].includes(retryFailure)) {
              interrupt(job, retryFailure);
              return;
            }
            job.sourceRetryFailure = retryFailure;
            job.stage = 'visual_profile';
            await beginKeyframes(job, 'frame_scan_timeout');
            return;
          }
          startSpeech(job);
        }
      } catch (error) {
        failVisual(job, mediaInterruption(error) ?? 'frame_preflight_failed');
      }
    })().catch(error => {
      if (job.cancelling || job.controller.signal.aborted) return;
      failVisual(job, mediaInterruption(error) ?? preparationFailure(error, job.directory));
    }).finally(() => {
      job.preparing = false;
      notifyStateChange(job);
      if (!job.cleanup) touch(job);
    });
    return { data: startReply };
  }

  async function nextPage(job, offset) {
    await job.ready;
    await job.fallbackWork;
    await job.evidenceFinalization;
    if (job.cancelling) return { data: summary(job) };
    if (job.budgetStop?.offset === offset && !job.visual?.pages.some(page => page.offset === offset && page.replyData)) {
      return { data: job.budgetStop };
    }
    if (job.ocrTextOffset === offset || (!job.visual?.pages.length && offset === 0 && job.ocr?.archive)) {
      return ocrOnlyPage(job, offset);
    }
    if (!job.visual) return { data: summary(job) };
    const visual = job.visual;
    const index = visual.pages.findIndex(item => item.offset === offset);
    const page = visual.pages[index];
    if (!page || (offset !== job.nextOffset && !page.replyData)) {
      return { error: 'invalid_offset', nextOffset: job.nextOffset };
    }
    if (job.pendingOcrReplies?.has(offset)) return job.pendingOcrReplies.get(offset);
    let images;
    try {
      images = await loadFramePage(page);
    } catch {
      if (job.cancelling) return { data: summary(job) };
      if (offset === job.nextOffset && job.visual === visual) {
        discardUndelivered(job, visual.pages.slice(0, index), 'frame_page_unavailable');
        return { data: summary(job) };
      }
      return { data: { jobId: job.id, status: 'unavailable', reason: 'frame_page_unavailable', offset } };
    }
    if (job.cancelling) return { data: summary(job) };
    if (job.visual !== visual) return nextPage(job, offset);
    const maxResponseBytes = job.visualBudget.maxResponseBytes;
    if (page.replyData) return { data: page.replyData, images, maxResponseBytes };
    const nextOffset = visual.pages[index + 1]?.offset ?? null;
    if (offset !== job.nextOffset) return { error: 'invalid_offset', nextOffset: job.nextOffset };
    job.framesReturned = offset + page.groups.length;
    job.lastFrameTime = page.groups.at(-1).frameSeconds;
    job.nextOffset = nextOffset;
    observeProgress(job);
    if (nextOffset === null) {
      job.status = job.visualTerminal;
      job.stage = 'finished';
    }
    let base = freezeFramePage(job, page, index, nextOffset);
    let data = await ocr.publish(job, base, page);
    if (job.cancelling || job.visual !== visual) return job.budgetStop ? { data: job.budgetStop } : { data: summary(job) };
    if (!data.ocr && nextOffset === null && ocr.canAttachStandalone(job, ocrOnlyBase(job, job.framesReturned))) {
      job.nextOffset = job.ocrTextOffset = job.framesReturned;
      job.status = 'running';
      job.stage = 'delivery';
      base = { ...base, status: job.status, stage: job.stage, nextOffset: job.nextOffset };
      data = { ...data, status: job.status, stage: job.stage, nextOffset: job.nextOffset };
    }
    page.replyData = base;
    const response = { data, images, maxResponseBytes };
    rememberOcrReply(job, response);
    job.lastPage = response;
    releaseFinished(job);
    return response;
  }

  function ocrOnlyBase(job, offset) {
    return { jobId: job.id, offset, nextOffset: null, status: job.visualTerminal ?? 'partial', stage: 'finished',
      modeUsed: job.modeUsed, ...(job.reason && { reason: job.reason }), sheets: [] };
  }

  async function ocrOnlyPage(job, offset) {
    if (job.pendingOcrReplies?.has(offset)) return job.pendingOcrReplies.get(offset);
    if (job.ocrTextReply) return { data: job.ocrTextReply };
    const base = ocrOnlyBase(job, offset);
    const data = await ocr.publish(job, base, undefined, { standalone: true });
    if (job.cancelling) return { data: summary(job) };
    if (data.ocr || job.ocrTextOffset === offset) {
      const terminal = data.ocr ? base : { ...base, ocrDelivery: 'deferred', ocrArchiveId: job.ocr.archive.archiveId };
      job.ocrTextReply = terminal;
      job.status = base.status;
      job.stage = 'finished';
      job.nextOffset = null;
      releaseFinished(job);
      const reply = { data: data.ocr ? data : terminal, maxResponseBytes: job.visualBudget?.maxResponseBytes };
      rememberOcrReply(job, reply);
      return reply;
    }
    return { data: summary(job) };
  }

  function rememberOcrReply(job, reply) {
    if (!reply.data.ocr && !reply.data.ocrFrameLinks) return;
    job.pendingOcrReplies ??= new Map();
    job.pendingOcrReplies.set(reply.data.offset, reply);
  }

  function exposeFrameReply(job, reply) {
    if (!reply.data?.ocr && !reply.data?.ocrFrameLinks) return reply;
    if (exposedOcrReplies.has(reply)) {
      const { ocr, ocrFrameLinks, ...data } = reply.data;
      return { ...reply, data };
    }
    exposedOcrReplies.add(reply);
    job.pendingOcrReplies?.delete(reply.data.offset);
    return reply;
  }

  function waitForFrameRead(job, offset, read) {
    if (!job.pageWork) {
      job.pageWorkOffset = offset;
      job.pageWork = read().finally(() => {
        delete job.pageWork;
        delete job.pageWorkOffset;
      });
    }
    return job.pageWork;
  }

  function discardUndelivered(job, pages, reason) {
    job.visual.pages = pages;
    job.visual.groups = pages.flatMap(page => page.groups);
    job.visual.counts = {
      frames: job.visual.groups.length, pages: pages.length,
      imageTokens: pages.flatMap(page => page.sheets).reduce((total, sheet) => total + sheet.imageTokens, 0),
      imageContextUnits: pages.reduce((total, page) => total + page.imageContextUnits, 0),
      visualBytes: pages.reduce((total, page) => total + page.visualBytes, 0),
    };
    job.frameMetadataBudget = measureFramePageMetadata(job.visual.counts, pages.map(page => page.replyData).filter(Boolean));
    job.liveFrameMetadataReserve = 0;
    job.framesReturned = job.visual.groups.length;
    job.nextOffset = null;
    job.status = job.framesReturned || job.priorDelivered?.frames ? 'partial' : 'failed';
    job.reason = reason;
    job.lastFrameTime = pages.at(-1)?.groups.at(-1)?.frameSeconds;
    delete job.lastPage;
    releaseFinished(job);
  }

  const api = {
    start,
    admitDelivery,
    deliveryGeneration(jobId, conversation, snapshotToken) {
      const job = jobs.get(jobId);
      return owns(job, conversation, snapshotToken) ? job.ledger?.generation() : undefined;
    },
    onClientDisconnect(jobId, conversation) {
      const job = jobs.get(jobId);
      if (job?.conversation !== conversation || (TERMINAL_VIDEO.includes(job.status) && !job.snapshot && job.sourceReleased)) return false;
      return Boolean(interrupt(job, 'client_disconnected'));
    },
    finish(jobId, conversation, reason) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (!job.frameSettings.allowModelEarlyStop) return { error: 'early_stop_disabled', nextOffset: job.nextOffset };
      if (job.cancelling || (TERMINAL_VIDEO.includes(job.status) && job.nextOffset === null &&
          job.spectrogramNextOffset === null && !backgroundWork(job))) return { data: summary(job) };
      job.cancelling = true;
      job.ledger?.nextGeneration();
      job.status = 'stopped';
      job.stage = 'finished';
      job.earlyStopReason = reason?.trim() || 'model_finished_reading';
      job.nextOffset = null;
      job.spectrogramNextOffset = null;
      notifyStateChange(job);
      if (job.speechStatus === 'pending') {
        job.speech = { reason: 'stopped' };
        job.speechStatus = 'unavailable';
      }
      delete job.lastPage;
      delete job.lastSpectrogram;
      void dispose(job);
      return { data: summary(job) };
    },
    cancel,
    cancelLocal: (jobId, conversation) => cancel(jobId, conversation, true),
    async close() {
      const pending = [...jobs.values()];
      jobs.clear();
      await Promise.allSettled(pending.map(async job => {
        clearTimeout(job.expiry);
        await job.snapshot?.saved;
        await job.snapshot?.queue;
        return dispose(job);
      }));
    },
    async detach() {
      const pending = [...jobs.values()].filter(job => !job.cancelling && (!TERMINAL_VIDEO.includes(job.status) || backgroundWork(job)));
      for (const job of pending) interrupt(job, 'client_disconnected');
      await Promise.allSettled(pending.map(job => job.snapshot?.saved));
    },
    monitorJobs() {
      return [...jobs.values()].flatMap(job => {
        if (job.status === 'stopped' || job.snapshot) return [];
        const terminal = TERMINAL_VIDEO.includes(job.status);
        const chartPending = needsSpectrogramSource(job);
        const noteWork = job.noteRequest?.work;
        if (terminal && job.speechStatus !== 'pending' && !chartPending && !noteWork) return [];
        const stage = terminal
          ? (noteWork ? 'music_transcription' : job.speechStatus === 'pending' ? 'transcription' : 'spectrogram')
          : (job.stage ?? 'source_preparation');
        return [{
          id: job.id.slice(0, 8), title: job.title, stage,
          delivered: job.framesReturned, planned: job.visual?.counts.frames ?? job.plannedFrames ?? 0,
        }];
      });
    },
    async read(jobId, conversation, offset = 0) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (!job.cancelling && job.budgetStop?.offset === offset &&
          !job.visual?.pages.some(page => page.offset === offset && page.replyData)) return { data: job.budgetStop };
      if (!job.cancelling && job.pageWork && job.pageWorkOffset === offset) {
        return waitForFrameRead(job, offset);
      }
      if (job.cancelling || (offset === 0 &&
          (job.mediaType === 'audio' || (TERMINAL_VIDEO.includes(job.status) && !job.visual?.pages.length)))) {
        if (!job.cancelling && job.ocr?.archive) {
          await job.evidenceFinalization;
          return waitForFrameRead(job, offset, () => ocrOnlyPage(job, offset));
        }
        return { data: summary(job) };
      }
      if (offset !== job.nextOffset) {
        if (job.ocrTextOffset === offset && job.ocrTextReply) return ocrOnlyPage(job, offset);
        if (!job.visual?.pages.some(page => page.offset === offset && page.replyData)) {
          return { error: 'invalid_offset', nextOffset: job.nextOffset };
        }
        return nextPage(job, offset);
      }
      if (job.pageWork) return { error: 'invalid_offset', nextOffset: job.pageWorkOffset };
      return waitForFrameRead(job, offset, () => nextPage(job, offset));
    },

    async spectrogram(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.cancelling) return { data: summary(job) };
      if (job.lastSpectrogram?.data.offset === offset) return job.lastSpectrogram;
      if (job.spectrogramPages?.[offset]?.replyData) return nextSpectrogram(job, offset);
      if (!job.includeSpectrogram || (job.modeUsed === 'keyframes' && !job.allowKeyframeSpectrogram && !job.audioAnalysisWork)) {
        return { error: 'spectrogram_not_selected' };
      }
      if (offset === 0 && job.status === 'failed' && !job.source && !job.spectrogramFailure) return { data: summary(job) };
      if (offset !== job.spectrogramNextOffset) {
        return { error: 'invalid_offset', nextOffset: job.spectrogramNextOffset };
      }
      if (!job.spectrogramWork) {
        job.spectrogramWork = nextSpectrogram(job, offset).finally(() => { delete job.spectrogramWork; });
      }
      return job.spectrogramWork;
    },

    async transcribeNotes(jobId, conversation, selector) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.cancelling) return { data: { jobId, status: job.status } };
      const mode = selector.noteTranscriptionMode ??
        (job.noteTranscriptionMode === 'off' ? 'full' : job.noteTranscriptionMode);
      if (mode === 'off') return { data: { jobId, status: 'skipped', reason: 'note_transcription_off' } };
      if (!job.deepAudioAnalysis) {
        return { data: { jobId, status: 'unavailable', reason: 'deep_audio_analysis_disabled' } };
      }
      if (!job.audioAnalysisDelivered) {
        if (job.preparing) await job.ready;
        await job.evidenceFinalization;
        if (job.cancelling) return { data: { jobId, status: job.status } };
      }
      if (!job.audioAnalysisDelivered) {
        const terminal = job.lastSpectrogram?.data;
        const budgetRejected = terminal?.offset === 0 && ['media_context_budget', 'tool_response_budget'].includes(terminal.reason);
        const reason = budgetRejected ? 'audio_analysis_omitted_budget' : 'music_analysis_required';
        return { data: { jobId, status: 'unavailable', reason } };
      }
      if (job.audioAnalysisStatus === 'omitted_budget' || job.audioAnalysisReason === 'audio_analysis_response_budget') {
        return { data: { jobId, status: 'unavailable', reason: 'audio_analysis_omitted_budget' } };
      }
      if (job.audioAnalysisStatus !== 'ready' || !job.notePlan) {
        const reason = job.audioAnalysisReason ?? (job.audioAnalysisStatus === 'ready' ? 'no_music_segments' : 'audio_analysis_unavailable');
        return { data: { jobId, status: 'unavailable', reason } };
      }
      if (!job.source || job.controller.signal.aborted) {
        return { data: { jobId, status: 'unavailable', reason: 'music_source_unavailable' } };
      }
      const selection = selectNoteRanges(job.notePlan, selector);
      if (selection.error) return selection;
      const { ranges } = selection;
      const failure = preparedFailureFor(job, ranges);
      if (failure) return { data: failure };
      const key = JSON.stringify([mode, ranges.map(noteRangeKey)]);
      const usesPlannedSelection = mode === job.noteTranscriptionMode &&
          ranges.length === job.notePlan.ranges.length &&
          ranges.every((range, index) => noteRangeKey(range) === noteRangeKey(job.notePlan.ranges[index]));
      if (job.noteRetentionFailure && usesPlannedSelection) {
        return { data: job.noteRetentionFailure };
      }
      const cached = job.noteDeliveries?.get(key);
      if (cached) return { data: cached };
      const previous = job.noteRequest;
      if (previous?.work && previous.key !== key) return { error: 'note_selection_busy' };
      if (!previous?.work) {
        const activeJobs = [...jobs.values()].filter(other => !other.snapshot && other.noteRequest?.work).length;
        if (activeJobs >= MAX_ACTIVE_JOBS) return { error: 'note_selection_busy' };
        const budget = job.visualBudget ?? getBudget(job, true);
        const usedAudio = (budget.spectrogramContextUsed ?? 0) + (budget.audioAnalysisTokens ?? 0);
        const used = (job.frameMetadataBudget?.pictureContextUnits ?? job.visual?.counts.imageContextUnits ?? 0) +
          (job.priorPictureUnits ?? 0) + (job.liveFrameMetadataReserve ?? 0) +
          usedAudio + budget.transcriptTokens + (budget.ocrContextLimit ?? 0);
        const unspent = Math.max(0, budget.evidenceContextUnits - used);
        // A late opt-in can spend the uncommitted global pool without changing previously delivered evidence.
        const share = budget.noteMaxAudioSharePercent ?? 50;
        const onDemandAllowance = usesPlannedSelection ? 0 : Math.floor(usedAudio * share / (100 - share));
        const available = Math.max(budget.noteTranscriptionContextLimit ?? 0, onDemandAllowance);
        const pool = Math.min(unspent, available);
        const ledger = job.deliveryActive && job.ledger.snapshot();
        const earned = ledger ? Math.floor(ledger.audioCredit * share / (100 - share)) - ledger.spentByLeaf.notes : Infinity;
        const remainingAllowance = Math.max(0, pool - (job.noteTranscriptionTokens ?? 0));
        const noteTranscriptionContextLimit = Math.max(0, Math.min(remainingAllowance, earned));
        const request = job.noteRequest = { key };
        const { offset } = job.notePlan;
        const signal = job.controller.signal;
        const reserved = usesPlannedSelection ? job.reservedNoteDelivery : undefined;
        const delivery = reserved?.estimatedTokens <= noteTranscriptionContextLimit ? Promise.resolve(reserved)
          : deliverMusicNotes(jobId, ranges, range =>
            job.preparedNotes?.get(noteRangeKey(range)) ?? renderMusicRange(job, offset, range),
          { offset, mode, noteTranscriptionContextLimit, maxResponseBytes: budget.maxResponseBytes });
        request.work = delivery.catch(() => ({
          jobId, status: signal.aborted ? 'cancelled' : 'failed', reason: 'music_transcription_failed',
        })).then(data => {
          const waitingForChartCredit = earned < remainingAllowance && job.spectrogramNextOffset != null;
          if (data.status === 'ready' || data.status === 'partial' || (data.reason === 'note_retention_too_low' && !waitingForChartCredit)) {
            job.noteDeliveries ??= new Map();
            job.noteDeliveries.set(key, data);
            job.noteTranscriptionTokens = (job.noteTranscriptionTokens ?? 0) + (data.estimatedTokens ?? 0);
            if (job.visualBudget) job.visualBudget = { ...job.visualBudget, noteTranscriptionTokens: job.noteTranscriptionTokens };
            observeProgress(job);
          }
          return { data };
        }).finally(() => { delete request.work; });
      }
      return job.noteRequest.work;
    },

    async transcript(jobId, conversation, { offset, startSeconds, endSeconds, textOffset }) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.cancelling) return { data: { jobId, status: job.status } };
      if (job.speechStatus === 'pending') {
        await awaitJobStateChange(job, () => job.speechStatus !== 'pending' ||
          !job.speechWork && TERMINAL_VIDEO.includes(job.status));
      }
      if (job.ocr?.archive && job.evidenceFinalization) await job.evidenceFinalization;
      const { speechStatus, speech } = job;
      if (job.mediaType === 'audio' && speechStatus === 'ready' && startSeconds === undefined && endSeconds === undefined) {
        if (offset !== 0 || textOffset) return { error: 'invalid_offset', nextOffset: 0 };
        if (!job.speechFinalized && !TERMINAL_VIDEO.includes(job.status)) {
          await awaitJobStateChange(job, () => job.speechFinalized || TERMINAL_VIDEO.includes(job.status));
        }
        if (job.speechChoice) {
          return readSpeechChoice(job);
        }
        return { data: { jobId, status: 'unavailable', reason: job.reason ?? 'audio_text_allocation_failed', nextOffset: null } };
      }
      if (transcriptDelivery) {
        if (speechStatus === 'pending') return { data: { jobId, status: 'unavailable', reason: job.reason, nextOffset: null } };
        if (speechStatus !== 'ready') return { data: { jobId, status: speechStatus, reason: speech?.reason,
          ...(speech?.message && { message: speech.message }), nextOffset: null } };
        if (startSeconds !== undefined || endSeconds !== undefined) {
          if (startSeconds === undefined || endSeconds === undefined ||
              endSeconds <= startSeconds || endSeconds - startSeconds > 180 || startSeconds >= job.durationSeconds) {
            return { error: 'invalid_transcript_range' };
          }
          try {
            const range = await transcriptDelivery.readRange(job.id, {
              startSeconds, endSeconds: Math.min(endSeconds, job.durationSeconds), offset, textOffset,
              shortTokenLimit: job.frameSettings.transcriptShortTokens, jobId,
            });
            return { data: { ...range, jobId } };
          } catch (error) {
            if (error instanceof RangeError) return { error: 'invalid_offset', nextOffset: 0 };
            return { data: { jobId, status: 'unavailable', reason: 'transcript_archive_unavailable' } };
          }
        }
        if (offset !== 0 || textOffset) return { error: 'invalid_offset', nextOffset: 0 };
        if (!job.speechFinalized && !TERMINAL_VIDEO.includes(job.status)) {
          await awaitJobStateChange(job, () => job.speechFinalized || TERMINAL_VIDEO.includes(job.status));
        }
        job.speechChoice ??= makeSpeechChoice(job, getBudget(job, false, 0).imageContextUnits);
        return readSpeechChoice(job);
      }
      const segments = speech?.segments?.slice(offset, offset + 40) ?? [];
      return {
        data: { jobId, status: speechStatus === 'pending' ? 'unavailable' : speechStatus,
          reason: speech?.reason, ...(speech?.message && { message: speech.message }),
          source: speech?.source, language: speech?.language, segments,
          nextOffset: offset + segments.length < (speech?.segments?.length ?? 0) ? offset + segments.length : null },
      };
    },

    async ocrRange(jobId, conversation, request) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.cancelling) return { data: { jobId, status: job.status } };
      const { startMs, endMs } = request;
      if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs ||
          startMs >= Math.round(job.durationSeconds * 1000)) return { error: 'invalid_ocr_range' };
      const ocrEnabled = frameOcr && job.analysisScope !== 'audio' && job.frameSettings.ocrEngine !== 'off' &&
        job.frameSettings.ocrMaxTextSharePercent !== 0;
      const preparingArchive = () => (job.preparing || job.fallbackWork) && ocrEnabled && !job.ocr?.finished &&
        (!job.ocr?.attempted || job.ocr.engine);
      await awaitJobStateChange(job, () => TERMINAL_VIDEO.includes(job.status) ||
        (!preparingArchive() && (!job.ocr?.archive || job.speechFinalized)));
      try {
        const data = await ocr.query(job, { ...request, endMs: Math.min(endMs, Math.round(job.durationSeconds * 1000)) });
        return { data };
      } catch (error) {
        if (error instanceof RangeError) return { error: 'invalid_ocr_cursor' };
        return { data: { status: 'unavailable', reason: 'ocr_archive_unavailable' } };
      }
    },

    repeatedRanges(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      const ranges = job.visual ? repeats(job) : [];
      if (offset >= ranges.length && offset !== 0) return { error: 'invalid_offset', nextOffset: 0 };
      const page = ranges.slice(offset, offset + 100);
      return { data: { jobId, offset, ranges: page, nextOffset: offset + page.length < ranges.length ? offset + page.length : null } };
    },

    reportHostLimit(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.fallbackReason && (!job.lastPage || job.lastPage.data.offset !== offset)) {
        return { data: summary(job) };
      }
      if (job.lastPage?.data.offset !== offset || !job.lastPage.images.length || job.pageWork) {
        return { error: 'invalid_offset', nextOffset: job.nextOffset };
      }
      const rejected = job.ledger?.rejectFrame(offset);
      job.ledger?.nextGeneration();
      if (rejected !== 'replay') ocr.reject(job, job.visual.pages.find(page => page.offset === offset));
      job.pendingOcrReplies?.delete(offset);
      delete job.ocrTextOffset;
      delete job.ocrTextReply;
      if (job.modeUsed === 'keyframes') {
        const pages = job.visual.pages.filter(page => page.offset < offset || rejected === 'replay' && page.offset === offset);
        discardUndelivered(job, pages, 'keyframe_host_payload_limit');
        return { data: summary(job) };
      }
      const accepted = job.visual.pages.filter(page => page.replyData &&
        (page.offset < offset || rejected === 'replay' && page.offset === offset));
      const groups = accepted.flatMap(page => page.groups);
      job.priorDelivered = {
        frames: groups.length, covered: describeJobCoverage(job, groups, coverageKind(job)).covered,
        lastFrameTime: groups.at(-1)?.frameSeconds,
      };
      void beginKeyframes(job, 'host_payload_limit', groups.length);
      return { data: summary(job) };
    },
  };
  function withRequest(name) {
    return (jobId, conversation, argument, options) => {
      const job = lookup(jobId, conversation, options?.snapshotToken);
      const usesOffset = name === 'read' || name === 'spectrogram';
      const offset = usesOffset ? argument : undefined;
      const request = usesOffset ? undefined : argument;
      if (!job) return options?.snapshotToken && snapshotStore
        ? recoverSnapshot(jobId, options.snapshotToken, offset, name, request)
        : { error: 'unknown_job' };
      if (options?.signal?.aborted) interrupt(job, 'client_disconnected');
      if (job.snapshot) return snapshotReply(job, offset, name, request);
      const reply = waitForResult(job, api[name](jobId, conversation, argument), options);
      return name === 'read' ? reply.then(value => exposeFrameReply(job, value)) : reply;
    };
  }
  return { ...api, read: withRequest('read'), transcript: withRequest('transcript'),
    spectrogram: withRequest('spectrogram'), transcribeNotes: withRequest('transcribeNotes'), ocrRange: withRequest('ocrRange') };
}
