import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaInterruption } from './frame-evidence-output.mjs';
import { noAudioTrack } from './audio-track-status.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { measuredImageBytes, PAGE_METADATA_BYTES, resolveSpectrogramBudget, spectrogramRange } from './video-frame-budget.mjs';

function chartBudgetSnapshot(job) {
  const plan = job.spectrogramPlan;
  if (!plan) return undefined;
  return { contextLimit: plan.spectrogramContextLimit, contextUnits: plan.spectrogramContextUnits,
    maxResponseBytes: plan.maxResponseBytes,
    minimum: job.spectrogramMinimum ?? plan.spectrogramMinimum, actual: job.spectrogramUsage };
}

function disabledSpectrogramReason(job) {
  if (job.audioSourceFailure) return job.audioSourceFailure;
  const reason = job.spectrogramFailure?.reason;
  if (reason === 'no_audio' || reason === 'silent') return reason;
  return suppressedByKeyframes(job) ? 'keyframe_fallback' : reason;
}

function suppressedByKeyframes(job) {
  return job.modeUsed === 'keyframes' && !job.allowKeyframeSpectrogram && job.fallbackReason !== 'host_payload_limit';
}

function chartPageMetadata(jobId, offset, windowCount, range, axes) {
  const { startSeconds, endSeconds, firstSample, sampleCount, samplesPerSecond } = range;
  const status = offset + 1 >= windowCount ? 'completed' : 'ready';
  return { jobId, status, offset, nextOffset: status === 'ready' ? offset + 1 : null,
    startSeconds, endSeconds, firstSample, sampleCount, samplesPerSecond, windowCount, exhaustive: true,
    spectrogram: { imageIndex: 0, ...axes } };
}

export function spectrogramSummary(job) {
  if (!job.includeSpectrogram) return { spectrogramRequested: false, spectrogramEnabled: false };
  const disabledReason = disabledSpectrogramReason(job);
  const enabled = !disabledReason && (job.spectrogramStatus === 'preparing' || Boolean(job.spectrogramPlan?.spectrogramCount));
  return {
    spectrogramRequested: true, spectrogramEnabled: enabled,
    ...(job.spectrogramStatus && { spectrogramStatus: job.spectrogramStatus }),
    ...(job.spectrogramPlan && { spectrogramBudget: chartBudgetSnapshot(job) }),
    ...(disabledReason && { spectrogramDisabledReason: disabledReason, spectrogramUnavailableReason: disabledReason }),
    ...((enabled || job.mediaType === 'audio' || job.spectrogramStatus === 'unavailable') && {
      spectrogramTool: 'get_video_audio_spectrogram',
    }),
    ...(job.audioAnalysisSelected && job.status !== 'cancelled' && (job.status !== 'failed' || job.audioAnalysisWork) && {
      audioAnalysisTool: 'get_video_audio_spectrogram',
    }),
    ...((enabled || job.mediaType === 'audio' || job.audioAnalysisSelected) && {
      spectrogramNextOffset: job.spectrogramNextOffset,
    }),
    ...(enabled && job.spectrogramStatus === 'ready' && {
      spectrogramWindowCount: job.spectrogramPlan.spectrogramCount,
      spectrogramSamplesPerSecond: job.spectrogramPlan.spectrogramSamplesPerSecond,
      spectrogramExhaustive: true,
    }),
  };
}

export function createSmartFrameSpectrogram({ renderSpectrogram, releaseFinished, onInterrupted }) {
  function failSpectrogram(job, reason) {
    job.spectrogramFailure = { reason };
    job.spectrogramStatus = 'unavailable';
    job.spectrogramNextOffset = 0;
  }

  async function measureSpectrogram(job, chartPlan, signal, cache) {
    const pages = job.stagedChartPages = [];
    const { spectrogramSamplesPerSecond: samplesPerSecond, spectrogramCount: count } = chartPlan;
    const usage = { samplesPerSecond, count: 0, contextUnits: 0, visualBytes: 0, maxResponseBytes: 0 };
    let reason;
    for (let offset = 0; offset < count; offset += 1) {
      signal.throwIfAborted();
      const range = spectrogramRange(chartPlan, offset);
      const chart = await renderSpectrogram(job.source, { startPoint: range.firstSample, pointCount: range.sampleCount,
        pointsPerSecond: samplesPerSecond, durationSeconds: chartPlan.durationSeconds }, job.directory, signal);
      signal.throwIfAborted();
      if (chart.status !== 'ok') return { reason: chart.reason ?? chart.status };
      const { image, mimeType, status: _status, ...axes } = chart;
      if (!Buffer.isBuffer(image) || mimeType !== 'image/png' ||
          axes.width !== range.width || axes.height !== range.height) {
        return { reason: 'spectrogram_render_mismatch' };
      }
      const bytes = measuredImageBytes(image.length) + PAGE_METADATA_BYTES;
      usage.count += 1;
      const data = chartPageMetadata(job.id, offset, count, range, axes);
      usage.contextUnits += range.imageContextUnits + estimateTranscriptTokens(data) +
        (offset === 0 ? chartPlan.spectrogramFirstPageMetadataUnits : 0);
      usage.visualBytes += bytes;
      usage.maxResponseBytes = Math.max(usage.maxResponseBytes, bytes);
      if (image.length > chartPlan.maxImageBytes || bytes > chartPlan.maxResponseBytes) reason ??= 'spectrogram_response_budget';
      if (usage.contextUnits > chartPlan.spectrogramContextLimit) reason ??= 'spectrogram_context_budget';
      if (reason && samplesPerSecond > chartPlan.spectrogramMinimum.samplesPerSecond) break;
      if (!reason) {
        const path = join(cache, offset + '.png');
        await writeFile(path, image);
        signal.throwIfAborted();
        pages.push({ range, path, mimeType, bytes, axes });
      }
    }
    return { pages, reason, usage: { ...usage, allPagesMeasured: usage.count === count } };
  }

  function prepareSpectrogram(job, frameBudget = job.visualBudget) {
    if (job.includeSpectrogram && job.audioSourceFailure) {
      failSpectrogram(job, job.audioSourceFailure);
      return;
    }
    if (job.includeSpectrogram && job.source?.hasAudio === false) {
      failSpectrogram(job, 'no_audio');
      return;
    }
    if (!job.includeSpectrogram || suppressedByKeyframes(job)) {
      job.spectrogramNextOffset = job.includeSpectrogram && job.audioAnalysisSelected && !job.audioAnalysisDelivered ? 0 : null;
      return;
    }
    job.spectrogramStatus = 'preparing';
    job.stagedChartPages = [];
    job.spectrogramNextOffset = 0;
    job.spectrogramController = new AbortController();
    const preparationSignal = AbortSignal.any([job.controller.signal, job.spectrogramController.signal]);
    let deadline;
    job.spectrogramPrepareWork = (async () => {
      const preflight = await job.audioPreflightWork;
      if (preparationSignal.aborted) return;
      if (preflight?.reason === 'no_audio' || preflight?.reason === 'silent') {
        failSpectrogram(job, preflight.reason);
        return;
      }
      const planAtRate = maxSamplesPerSecond =>
        resolveSpectrogramBudget(frameBudget, { maxSamplesPerSecond, checkEstimatedWire: false });
      job.spectrogramPlan = planAtRate(undefined);
      if (!job.spectrogramPlan.spectrogramCount) {
        failSpectrogram(job, job.spectrogramPlan.spectrogramBudgetReason ?? 'spectrogram_unavailable');
        return;
      }
      deadline = AbortSignal.timeout(job.frameSettings.scanTimeoutSeconds * 1000);
      const signal = AbortSignal.any([preparationSignal, deadline]);
      let chartPlan = job.spectrogramPlan;
      for (;;) {
        const cache = await mkdtemp(join(job.directory, 'spectrogram-'));
        const staged = await measureSpectrogram(job, chartPlan, signal, cache);
        if (suppressedByKeyframes(job) || preparationSignal.aborted) return;
        job.spectrogramUsage = staged.usage;
        if (!staged.reason) {
          job.spectrogramPages = staged.pages;
          job.spectrogramStatus = 'ready';
          return;
        }
        const nextRate = chartPlan.spectrogramSamplesPerSecond - 1;
        const interruption = mediaInterruption(staged);
        if (interruption) {
          onInterrupted(job, interruption);
          return;
        }
        const budgetFailure = ['spectrogram_response_budget', 'spectrogram_context_budget'].includes(staged.reason);
        if (!budgetFailure || nextRate < chartPlan.spectrogramMinimum.samplesPerSecond) {
          if (budgetFailure && staged.usage?.allPagesMeasured) job.spectrogramMinimum = { ...staged.usage, measured: true };
          failSpectrogram(job, staged.reason);
          return;
        }
        chartPlan = planAtRate(nextRate);
        job.spectrogramPlan = chartPlan;
        if (!chartPlan.spectrogramCount) {
          failSpectrogram(job, chartPlan.spectrogramBudgetReason ?? staged.reason);
          return;
        }
        job.stagedChartPages = [];
        await rm(cache, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      }
    })().catch(error => {
      if (!suppressedByKeyframes(job) && !preparationSignal.aborted) {
        const interruption = mediaInterruption(error);
        if (interruption) onInterrupted(job, interruption);
        else failSpectrogram(job, deadline?.aborted ? 'spectrogram_prepare_timeout' : 'spectrogram_unavailable');
      }
    }).finally(() => {
      delete job.spectrogramPrepareWork;
      releaseFinished(job);
    });
  }

  async function nextSpectrogram(job, offset) {
    await job.ready;
    const [, analysis] = await Promise.allSettled([job.spectrogramPrepareWork, offset === 0 && job.audioAnalysisWork]);
    if (job.lastSpectrogram?.data.offset === offset && job.spectrogramNextOffset === null) return job.lastSpectrogram;
    if (!job.cancelling && job.pendingSpectrogram?.data.offset === offset) return job.pendingSpectrogram;
    const ready = job.spectrogramPages?.[offset];
    if (job.cancelling || job.controller.signal.aborted || (!ready && !job.source && !job.spectrogramFailure)) {
      return { data: { jobId: job.id, status: job.status, offset, nextOffset: null, reason: job.reason } };
    }
    if (ready?.replyData) return chartResponse(job, ready, ready.replyData);
    if (offset !== job.spectrogramNextOffset) {
      return { error: 'invalid_offset', nextOffset: job.spectrogramNextOffset };
    }
    const audioAnalysis = analysis.status === 'fulfilled' ? analysis.value : undefined;
    const audioFields = audioAnalysis ? { audioAnalysis,
      ...(audioAnalysis.status === 'ready' && job.notePlan && {
        noteTranscription: { tool: 'transcribe_audio_notes', ranges: job.notePlan.ranges },
      }),
    } : {};
    const reason = disabledSpectrogramReason(job);
    if (reason) {
      const availability = reason === 'no_audio' || audioAnalysis?.reason === 'no_audio'
        ? noAudioTrack() : { status: 'unavailable', reason };
      if (suppressedByKeyframes(job) && !audioAnalysis) return { error: 'spectrogram_not_selected' };
      return finishPage(job, { maxResponseBytes: job.audioAnalysisResponseBytes,
        audioAnalysisContextLimit: job.audioAnalysisContextLimit,
        data: { jobId: job.id, offset, nextOffset: null, ...availability,
          spectrogramBudget: chartBudgetSnapshot(job), ...audioFields } });
    }
    if (!ready) return { error: 'spectrogram_not_selected' };
    const { range, axes } = ready;
    const data = { ...chartPageMetadata(job.id, offset, job.spectrogramPlan.spectrogramCount, range, axes), ...audioFields };
    const page = await chartResponse(job, ready, data);
    if (job.cancelling || job.controller.signal.aborted) {
      return { data: { jobId: job.id, status: job.status, offset, nextOffset: null } };
    }
    if (offset !== job.spectrogramNextOffset) return { error: 'invalid_offset', nextOffset: job.spectrogramNextOffset };
    if (!page.images) {
      failSpectrogram(job, page.data.reason);
      return finishPage(job, { ...page, data: { ...page.data, ...audioFields } });
    }
    return finishPage(job, page);
  }

  async function chartResponse(job, { path, mimeType }, data) {
    let image;
    try {
      image = await readFile(path);
    } catch {
      return { data: { jobId: job.id, offset: data.offset, nextOffset: null,
        status: 'unavailable', reason: 'spectrogram_page_unavailable' } };
    }
    if (job.cancelling || job.controller.signal.aborted) {
      return { data: { jobId: job.id, status: job.status, offset: data.offset, nextOffset: null } };
    }
    return {
      maxResponseBytes: job.spectrogramPlan?.maxResponseBytes ?? job.audioAnalysisResponseBytes,
      audioAnalysisContextLimit: job.audioAnalysisContextLimit,
      data,
      images: [{ type: 'image', mimeType, data: image.toString('base64') }],
    };
  }

  function finishPage(job, page) {
    if (job.deliveryActive) {
      job.pendingSpectrogram = page;
      return page;
    }
    return commitSpectrogram(job, page);
  }

  function commitSpectrogram(job, page) {
    delete job.pendingSpectrogram;
    if (page.images?.length) {
      job.spectrogramDeliveredThroughSeconds = page.data.endSeconds;
      job.spectrogramPages[page.data.offset].replyData = page.data;
    }
    if (page.data.audioAnalysis) {
      job.audioAnalysisDelivered = true;
      job.audioAnalysisStatus = page.data.audioAnalysis.status;
      job.audioAnalysisReason = page.data.audioAnalysis.reason;
    }
    job.spectrogramNextOffset = page.data.nextOffset;
    if (job.mediaType === 'audio' && job.spectrogramNextOffset === null) {
      const chartReady = page.data.status === 'completed';
      const dspReady = job.audioAnalysisStatus === 'ready';
      const dspFinished = dspReady || job.audioAnalysisStatus === 'skipped' || !job.audioAnalysisSelected;
      const speech = job.speechChoice?.payload;
      const speechReady = speech?.status === 'ready' && speech.delivery !== 'deferred';
      job.status = chartReady && dspFinished ? 'completed' : chartReady || dspReady || speechReady ? 'partial' : 'failed';
      job.stage = 'finished';
      if (!chartReady) job.reason = page.data.reason;
      else if (!dspFinished) job.reason = 'audio_analysis_unavailable';
    }
    job.lastSpectrogram = page;
    releaseFinished(job);
    return page;
  }

  return { prepareSpectrogram, nextSpectrogram, commitSpectrogram };
}
