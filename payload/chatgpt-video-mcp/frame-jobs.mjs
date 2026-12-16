import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createVideoWorkspace } from './stale-video-workspaces.mjs';

const IDLE_MS = 15 * 60_000;
const MAX_ACTIVE_JOBS = 3;
const MAX_IMAGE_BYTES = 750_000;
const SPECTROGRAM_WINDOW_SECONDS = 12;
const MAX_PAGE_BYTES = 1_200_000;
const SHEETS_PER_PAGE = 2;
const POLL_SECONDS = 4;

async function waitForPage(work, pending) {
  let timer;
  try {
    return await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(() => resolve(pending()), 8_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function createFrameJobs({ prepare, decode, transcribe, renderSpectrogram, startKeyframes }) {
  const jobs = new Map();

  function summary(job) {
    return {
      jobId: job.id, mode: 'all_frames', status: job.status, title: job.title,
      durationSeconds: job.durationSeconds, nextOffset: job.nextOffset,
      framesReturned: job.framesReturned,
      ...(job.reason && { reason: job.reason }),
      ...(job.lastFrameTime !== undefined && { lastFrameSeconds: job.lastFrameTime }),
      ...(job.speechStatus !== 'disabled' && { transcriptStatus: job.speechStatus }),
      spectrogramEnabled: job.includeSpectrogram,
      ...(job.includeSpectrogram && {
        spectrogramTool: 'get_video_audio_spectrogram',
        spectrogramNextOffset: job.spectrogramNextOffset,
      }),
    };
  }

  function touch(job) {
    clearTimeout(job.expiry);
    job.expiry = setTimeout(() => {
      jobs.delete(job.id);
      void dispose(job);
    }, IDLE_MS).unref();
  }

  function dispose(job) {
    if (!job.cleanup) {
      job.controller.abort();
      job.cleanup = (async () => {
        await job.ready.catch(() => {});
        await job.iterator?.return().catch(() => {});
        await job.speechWork?.catch(() => {});
        await job.spectrogramWork?.catch(() => {});
        try {
          await job.source?.cleanup?.();
        } finally {
          if (job.directory) await rm(job.directory, { recursive: true, force: true, maxRetries: 4 });
        }
        delete job.source;
        delete job.iterator;
      })().catch(() => {});
    }
    return job.cleanup;
  }

  function releaseFinished(job) {
    const chartPending = job.spectrogramNextOffset !== null && job.source?.status === 'ok';
    if (['completed', 'partial', 'failed'].includes(job.status) && !chartPending) {
      void Promise.resolve(job.speechWork).finally(() => dispose(job));
    }
  }

  function lookup(jobId, conversation) {
    const job = jobs.get(jobId);
    if (job && job.conversation === conversation) {
      touch(job);
      return job;
    }
  }

  function start(spec) {
    const includeSpectrogram = spec.includeSpectrogram === true;
    const existing = [...jobs.values()].find(job => job.url === spec.url &&
      job.conversation === spec.conversation && job.question === spec.question &&
      job.includeSpectrogram === includeSpectrogram && job.includeTranscript === spec.includeTranscript &&
      job.status !== 'failed');
    if (existing) {
      touch(existing);
      return existing.keyframes ? { keyframes: existing.keyframes } : { data: summary(existing) };
    }
    const records = [...jobs.values()];
    const active = records.filter(job => ['preparing', 'running'].includes(job.status) ||
      (job.speechWork && job.speechStatus === 'pending') || job.spectrogramWork ||
      (job.spectrogramNextOffset !== null && job.source?.status === 'ok'));
    if (active.length >= MAX_ACTIVE_JOBS) return { error: 'busy' };
    if (records.length >= 24) {
      const old = records.find(job => !active.includes(job));
      clearTimeout(old.expiry);
      jobs.delete(old.id);
      void dispose(old);
    }
    const job = {
      ...spec, id: randomUUID(), status: 'preparing', nextOffset: 0, framesReturned: 0,
      controller: new AbortController(), speechStatus: spec.includeTranscript ? 'pending' : 'disabled',
      includeSpectrogram, spectrogramNextOffset: includeSpectrogram ? 0 : null,
    };
    jobs.set(job.id, job);
    touch(job);
    job.ready = (async () => {
      job.directory = await createVideoWorkspace('chatgpt-video-frames-');
      const signal = job.controller.signal;
      signal.throwIfAborted();
      job.source = await prepare(job, job.directory, signal);
      signal.throwIfAborted();
      if (job.source.status !== 'ok') {
        job.status = 'failed';
        job.reason = job.source.status;
        if (job.speechStatus === 'pending') job.speechStatus = 'unavailable';
        releaseFinished(job);
        return;
      }
      job.iterator = decode(job.source.path, job.directory, {
        inputArgs: job.source.inputArgs, signal,
      })[Symbol.asyncIterator]();
      job.status = 'running';
      if (job.speechStatus === 'pending') {
        job.speechWork = Promise.resolve().then(() => transcribe(job.source, job.directory, signal)).then(speech => {
          job.speech = speech;
          job.speechStatus = speech?.status ?? 'unavailable';
        }).catch(() => { job.speechStatus = 'unavailable'; });
      }
    })().catch(() => {
      job.status = 'failed';
      job.reason = 'source_preparation_failed';
      if (job.speechStatus === 'pending') job.speechStatus = 'unavailable';
      releaseFinished(job);
    });
    return { data: { ...summary(job), pageTool: 'get_video_frame_page', retryAfterSeconds: POLL_SECONDS } };
  }

  function switchToSamples(job, failedOffset) {
    if (!job.keyframes) {
      job.status = 'keyframe_fallback';
      const rejectedPage = job.lastPage?.data.offset === failedOffset ? job.lastPage.data : null;
      const frameCount = Math.min(failedOffset, job.framesReturned);
      const untilSeconds = rejectedPage ? rejectedPage.priorFrameSeconds : job.lastFrameTime;
      job.keyframes = startKeyframes(job, {
        reason: 'frame_transfer_limit', framesBeforeFallback: frameCount,
        ...(untilSeconds !== undefined && { fullFrameCoverageThroughSeconds: untilSeconds }),
      });
      delete job.lastPage;
      delete job.lastSpectrogram;
      job.spectrogramNextOffset = null;
      void dispose(job);
    }
    return { keyframes: job.keyframes };
  }

  async function nextPage(job, offset) {
    await job.ready;
    if (job.keyframes) return { keyframes: job.keyframes };
    const sheets = [];
    const images = [];
    let bytes = 0;
    let frameOffset = offset;
    const priorFrameSeconds = job.lastFrameTime;
    try {
      while (job.status === 'running' && sheets.length < SHEETS_PER_PAGE) {
        const next = job.lookahead ?? await job.iterator.next();
        delete job.lookahead;
        if (next.done) {
          job.status = frameOffset > 0 ? 'completed' : 'failed';
          if (!frameOffset) job.reason = 'no_video_frames';
          break;
        }
        const { image, columns, rows, frameTimes } = next.value;
        if (image.length > MAX_IMAGE_BYTES) return switchToSamples(job, offset);
        if (sheets.length && bytes + image.length > MAX_PAGE_BYTES) {
          job.lookahead = next;
          break;
        }
        bytes += image.length;
        const imageIndex = images.push({
          type: 'image', mimeType: 'image/jpeg', data: image.toString('base64'),
        }) - 1;
        sheets.push({ imageIndex, columns, rows, firstFrame: frameOffset, frameTimes });
        frameOffset += frameTimes.length;
      }
    } catch (error) {
      if (error?.code === 'sheet_too_large') return switchToSamples(job, offset);
      job.status = frameOffset > 0 ? 'partial' : 'failed';
      job.reason = 'frame_decode_failed';
    }
    if (job.keyframes) return { keyframes: job.keyframes };
    job.framesReturned = frameOffset;
    job.nextOffset = job.status === 'running' ? frameOffset : null;
    job.lastFrameTime = sheets.at(-1)?.frameTimes.at(-1) ?? job.lastFrameTime;
    releaseFinished(job);
    const response = { data: { ...summary(job), offset, priorFrameSeconds, sheets }, images };
    job.lastPage = response;
    return response;
  }

  async function nextSpectrogram(job, offset) {
    await job.ready;
    if (job.keyframes) return { keyframes: job.keyframes };
    const startSeconds = offset * SPECTROGRAM_WINDOW_SECONDS;
    const endSeconds = Math.min(startSeconds + SPECTROGRAM_WINDOW_SECONDS, job.durationSeconds);
    let chart = { status: job.reason ?? 'spectrum_unavailable' };
    if (job.source?.status === 'ok' && startSeconds < endSeconds) {
      try {
        chart = await renderSpectrogram(job.source, startSeconds, endSeconds, job.directory, job.controller.signal);
      } catch {
        chart = { status: 'spectrum_unavailable' };
      }
    }
    if (job.keyframes) return { keyframes: job.keyframes };

    let status = chart.status;
    let images = [];
    let spectrogram;
    if (status === 'ok') {
      const { image, mimeType, status: _status, ...axes } = chart;
      if (!Buffer.isBuffer(image) || !['image/png','image/jpeg'].includes(mimeType)) {
        status = 'spectrum_unavailable';
      } else if (image.length > MAX_IMAGE_BYTES) {
        status = 'spectrogram_transfer_limit';
      } else {
        images = [{ type: 'image', mimeType, data: image.toString('base64') }];
        spectrogram = { imageIndex: 0, ...axes };
        status = endSeconds >= job.durationSeconds ? 'completed' : 'ready';
      }
    }
    job.spectrogramNextOffset = status === 'ready' ? offset + 1 : null;
    const page = {
      data: {
        jobId: job.id, status, offset, nextOffset: job.spectrogramNextOffset, startSeconds, endSeconds,
        ...(spectrogram && { spectrogram }),
      },
      images,
    };
    job.lastSpectrogram = page;
    releaseFinished(job);
    return page;
  }

  return {
    start,
    async read(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.keyframes) return { keyframes: job.keyframes };
      if (job.lastPage?.data.offset === offset) return job.lastPage;
      if (offset !== job.nextOffset) return { error: 'invalid_offset', nextOffset: job.nextOffset };
      if (!job.pageWork) {
        job.pageWork = nextPage(job, offset).finally(() => { delete job.pageWork; });
      }
      return waitForPage(job.pageWork, () => ({
        data: { ...summary(job), status: 'in_progress', retryAfterSeconds: POLL_SECONDS },
      }));
    },

    async spectrogram(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.keyframes) return { keyframes: job.keyframes };
      if (!job.includeSpectrogram) return { error: 'spectrogram_not_selected' };
      if (job.lastSpectrogram?.data.offset === offset) return job.lastSpectrogram;
      if (offset !== job.spectrogramNextOffset) return { error: 'invalid_offset', nextOffset: job.spectrogramNextOffset };
      if (!job.spectrogramWork) {
        job.spectrogramWork = nextSpectrogram(job, offset).finally(() => { delete job.spectrogramWork; });
      }
      return waitForPage(job.spectrogramWork, () => ({
        data: { jobId, offset, status: 'in_progress', nextOffset: offset, retryAfterSeconds: POLL_SECONDS },
      }));
    },

    transcript(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.keyframes) return { keyframes: job.keyframes };
      const { speechStatus, speech } = job;
      const segments = speech?.segments?.slice(offset, offset + 40) ?? [];
      return {
        data: { jobId, status: speechStatus, source: speech?.source, language: speech?.language, segments,
          ...(speechStatus === 'pending' && { retryAfterSeconds: POLL_SECONDS }),
          nextOffset: offset + segments.length < (speech?.segments?.length ?? 0) ? offset + segments.length : null },
      };
    },

    reportHostLimit(jobId, conversation, offset) {
      const job = lookup(jobId, conversation);
      if (!job) return { error: 'unknown_job' };
      if (job.keyframes) return { keyframes: job.keyframes };
      if (job.lastPage?.data.offset !== offset || !job.lastPage.images.length || job.pageWork) {
        return { error: 'invalid_offset', nextOffset: job.nextOffset };
      }
      return switchToSamples(job, offset);
    },
  };
}
