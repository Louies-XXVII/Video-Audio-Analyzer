import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { createBudgetKeyframePlanner, createVisualEventPlanner } from './budget-keyframes.mjs';
import { createFrameLoopDetector, deduplicateFrameGroups } from './frame-loop-dedup.mjs';
import { createFrameSimilarity } from './smart-frame-similarity.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath, ffmpegVideoThreads, ffprobePath, localVideoInputArgs } from './windows-runtime.mjs';

const run = promisify(execFile);
const WIDTH = 192;
const HEIGHT = 108;
const FRAME_BYTES = WIDTH * HEIGHT * 3;
const MAX_PENDING_TIMESTAMPS = 2048;
const MAX_COMPRESSION_GROUPS = 200_000;
const MAX_STRIDE_ATTEMPTS = 8;

function finite(value) {
  if (value === undefined || value === '' || value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// Matroska's Segment Duration can include its initial PTS. MOV/MP4 reports elapsed time.
export function mediaDuration(format, stream) {
  const container = finite(format?.duration) ?? 0;
  const origin = finite(format?.start_time) ?? 0;
  const duration = finite(stream?.duration) ?? 0;
  const streamEnd = duration > 0 ? Math.max(0, (finite(stream?.start_time) ?? origin) - origin + duration) : 0;
  const matroska = String(format?.format_name ?? '').split(',').some(name => ['matroska', 'webm'].includes(name));
  const elapsed = matroska && origin > 0 && container > origin ? container - origin : container;
  return Math.max(0, elapsed, streamEnd);
}

function rate(value) {
  const [left, right] = String(value ?? '').split('/').map(Number);
  return left > 0 && right > 0 ? left / right : null;
}

export async function probeFrameSource({ source, directory, signal, runProbe = run }) {
  const options = { cwd: directory, env: cleanEnv(), signal, windowsHide: true, timeout: 20_000, maxBuffer: 64_000 };
  const picture = runProbe(ffprobePath, [
    '-v', 'error', ...(source.inputArgs ?? localVideoInputArgs()), '-select_streams', 'V:0',
    '-show_entries', 'stream=width,height,sample_aspect_ratio,start_time,duration,avg_frame_rate,r_frame_rate,nb_frames:stream_side_data=rotation:format=format_name,start_time,duration',
    '-of', 'json', '-i', source.path,
  ], options);
  const companion = source.audioPath && runProbe(ffprobePath, [
    '-v', 'error', ...localVideoInputArgs({ audio: true }), '-select_streams', 'a:0',
    '-show_entries', 'stream=start_time,duration:format=format_name,start_time,duration', '-of', 'json', '-i', source.audioPath,
  ], options).then(({ stdout }) => JSON.parse(stdout)).catch(() => undefined);
  const [{ stdout }, sound] = await Promise.all([picture, companion]);
  signal?.throwIfAborted();
  const { streams, format } = JSON.parse(stdout);
  const video = streams?.[0];
  if (!video) throw new Error('No video stream is available for frame planning.');
  const start = finite(format?.start_time) ?? 0;
  const videoStart = finite(video.start_time) ?? start;
  const videoDuration = finite(video.duration);
  const visualEndSeconds = videoDuration > 0 ? Math.max(0, videoStart - start + videoDuration) : null;
  const visualDurationSeconds = mediaDuration(format, video);
  const audio = sound?.streams?.[0];
  const audioStart = finite(audio?.start_time) ?? finite(sound?.format?.start_time) ?? start;
  const audioOffset = audioStart - start;
  // With a picture timeline, accept only audio that starts within its window and keep a short tail.
  const referenceEnd = visualDurationSeconds > 0 ? visualDurationSeconds + 0.25 : Infinity;
  const audioDuration = finite(audio?.duration);
  const audioEnd = audioOffset + (audioDuration > 0 ? audioDuration : mediaDuration(sound?.format, audio));
  const durationSeconds = audio && audioOffset < referenceEnd
    ? Math.max(visualDurationSeconds, Math.min(audioEnd, referenceEnd)) : visualDurationSeconds;
  const averageFrameRate = rate(video.avg_frame_rate);
  const nominalFrameRate = rate(video.r_frame_rate);
  const frameRate = averageFrameRate ?? nominalFrameRate;
  const declared = finite(video.nb_frames);
  const reportedFrameCount = Number.isSafeInteger(declared) && declared > 0 ? declared : null;
  const estimate = Math.round(visualDurationSeconds * (frameRate ?? 0));
  const sampleAspectRatio = rate(video.sample_aspect_ratio?.replace(':', '/')) ?? 1;
  const pixelWidth = finite(video.width);
  const displayWidth = pixelWidth === null ? null : pixelWidth * sampleAspectRatio;
  const displayHeight = finite(video.height);
  const rotation = Number(video.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation ?? 0);
  const quarterTurn = Math.abs(rotation % 180) === 90;
  return {
    durationSeconds, visualEndSeconds, frameRate, averageFrameRate, nominalFrameRate, reportedFrameCount,
    estimatedFrameCount: reportedFrameCount ?? (Number.isSafeInteger(estimate) && estimate > 0 ? estimate : null),
    sourceWidth: quarterTurn ? displayHeight : displayWidth,
    sourceHeight: quarterTurn ? displayWidth : displayHeight,
  };
}

function collectFrameTimes(stderr, stride, extraFrames, onProgress) {
  const lines = createInterface({ input: stderr, crlfDelay: Infinity });
  const queue = [];
  let timeBase, previousTime = -Infinity, frameIndex = 0, ended = false, failure, resume;
  const wake = () => {
    const callback = resume;
    resume = undefined;
    callback?.();
  };
  lines.on('line', line => {
    if (failure || !line.startsWith('[Parsed_showinfo_')) return;
    const message = /^\[Parsed_showinfo_\d+ @ (?:0x)?[\da-f]+\]\s+(.*)$/i.exec(line)?.[1];
    if (!message) return;
    const details = /^config in time_base:\s*(\d+)\/(\d+)/.exec(message);
    if (details) {
      timeBase = rate(details[1] + '/' + details[2]);
      return;
    }
    const frame = /^n:\s*(\d+)\s+pts:\s*(-?\d+)\b/.exec(message);
    if (!frame && !message.startsWith('n:')) return;
    const pts = frame ? Number(frame[2]) : NaN;
    const timeSeconds = timeBase ? pts * timeBase : NaN;
    if (!frame || Number(frame[1]) !== frameIndex || !Number.isSafeInteger(pts) ||
        !Number.isFinite(timeSeconds) || timeSeconds < previousTime) {
      failure = new Error('Frame timestamps were unavailable or out of order.');
    } else {
      if (frameIndex % stride === 0 || extraFrames?.has(frameIndex)) {
        if (queue.length >= MAX_PENDING_TIMESTAMPS) {
          failure = new Error('Frame timestamp buffering limit was reached.');
        } else {
          const ticks = Number(/\bduration:\s*(\d+)/.exec(message)?.[1]);
          const durationSeconds = Number.isSafeInteger(ticks) && ticks > 0 ? ticks * timeBase : null;
          const checksum = /\bchecksum:([\da-f]+)\s+plane_checksum:\[([\da-f ]+)\]/i.exec(message)?.[0];
          queue.push({ frameIndex, timeSeconds, durationSeconds, checksum });
        }
      }
      frameIndex += 1;
      previousTime = timeSeconds;
      // showinfo precedes frame selection, so skipped samples still count as decode progress.
      if (!failure) onProgress?.();
    }
    wake();
  });
  lines.on('error', error => { failure = error; wake(); });
  lines.on('close', () => { ended = true; wake(); });
  return {
    async take() {
      while (!queue.length && !ended && !failure) await new Promise(resolve => { resume = resolve; });
      if (failure) throw failure;
      if (!queue.length) throw new Error('A decoded frame is missing its timestamp.');
      return queue.shift();
    },
    checkEnd(expectedFrameCount) {
      if (failure) throw failure;
      if (queue.length || (expectedFrameCount !== undefined && frameIndex !== expectedFrameCount)) {
        throw new Error('Not all timestamped frames were decoded.');
      }
    },
  };
}

async function* readRawFrames(stdout) {
  const split = Buffer.allocUnsafe(FRAME_BYTES);
  let carried = 0;
  for await (const chunk of stdout.iterator({ destroyOnReturn: false })) {
    let offset = 0;
    if (carried) {
      const take = Math.min(FRAME_BYTES - carried, chunk.length);
      chunk.copy(split, carried, 0, take);
      carried += take;
      offset = take;
      if (carried !== FRAME_BYTES) continue;
      yield split;
      carried = 0;
    }
    while (offset + FRAME_BYTES <= chunk.length) {
      yield chunk.subarray(offset, offset + FRAME_BYTES);
      offset += FRAME_BYTES;
    }
    if (offset < chunk.length) {
      chunk.copy(split, 0, offset);
      carried = chunk.length - offset;
    }
  }
  if (carried) throw new Error('The frame scanner received an incomplete image.');
}

async function scan(path, inputArgs, directory, signal, visit, {
  stride = 1, extraFrames, expectedFrameCount, checksum = false, onProgress,
} = {}) {
  const extraSelections = extraFrames ? [...extraFrames].filter(index => index % stride !== 0)
    .map(index => `+eq(n\\,${index})`).join('') : '';
  const filters = [
    'sidedata=mode=delete:type=SEI_UNREGISTERED',
    'showinfo=checksum=' + (checksum ? '1' : '0'),
    ...(stride > 1 ? [`select=not(mod(n\\,${stride}))${extraSelections}`] : []),
    'scale=' + WIDTH + ':' + HEIGHT + ':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1',
    'pad=' + WIDTH + ':' + HEIGHT + ':(ow-iw)/2:(oh-ih)/2',
    'format=rgb24',
  ].join(',');
  const child = spawn(ffmpegPath, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-xerror',
    '-filter_threads', '1', ...inputArgs, '-reinit_filter', '0', '-i', path,
    '-map', '0:V:0', '-map_metadata', '-1', '-an', '-sn', '-dn', '-vf', filters,
    '-c:v', 'rawvideo', '-pix_fmt', 'rgb24', '-threads:v', ffmpegVideoThreads(),
    '-fps_mode', 'passthrough', '-enc_time_base', 'filter', '-f', 'rawvideo', 'pipe:1',
  ], { cwd: directory, env: cleanEnv(), signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let spawnError;
  child.once('error', error => { spawnError = error; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const times = collectFrameTimes(child.stderr, stride, extraFrames, onProgress);
  try {
    for await (const image of readRawFrames(child.stdout)) {
      signal?.throwIfAborted();
      visit(image, await times.take());
    }
    const code = await closed;
    if (spawnError) throw spawnError;
    if (code !== 0) throw new Error('FFmpeg could not decode the complete source timeline.');
    times.checkEnd(expectedFrameCount);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.stdout.resume();
    await closed;
  }
}

function changeScore(current, previous) {
  if (current.equals(previous)) return 0;
  const blockSize = 12;
  const pixelStep = 3;
  const rowBytes = WIDTH * 3;
  const captionTop = HEIGHT * 2 / 3;
  const blockSamples = (blockSize / pixelStep) ** 2;
  let total = 0;
  let largestBlock = 0;
  let strongestCaptionEdges = 0;
  for (let top = 0; top < HEIGHT; top += blockSize) {
    for (let left = 0; left < WIDTH; left += blockSize) {
      let block = 0;
      let captionEdges = 0;
      for (let y = top + 1; y < top + blockSize; y += pixelStep) {
        for (let x = left + 1; x < left + blockSize; x += pixelStep) {
          const i = y * rowBytes + x * 3;
          const greenDelta = current[i + 1] - previous[i + 1];
          block += Math.abs(current[i] - previous[i]) + Math.abs(greenDelta) +
            Math.abs(current[i + 2] - previous[i + 2]);
          if (y < captionTop || Math.abs(greenDelta) < 12) continue;
          const leftDelta = current[i - 2] - previous[i - 2];
          const aboveDelta = current[i + 1 - rowBytes] - previous[i + 1 - rowBytes];
          if (Math.abs(greenDelta - leftDelta) >= 25 || Math.abs(greenDelta - aboveDelta) >= 25) {
            captionEdges++;
          }
        }
      }
      total += block;
      largestBlock = Math.max(largestBlock, block);
      if (captionEdges >= 2) strongestCaptionEdges = Math.max(strongestCaptionEdges, captionEdges);
    }
  }
  const globalChange = total / (WIDTH * HEIGHT / pixelStep ** 2 * 3 * 255);
  const localChange = largestBlock / (blockSamples * 3 * 255);
  const captionChange = strongestCaptionEdges / blockSamples;
  // Global cuts and coherent local motion lead the score. Contrast edges in
  // the lower third can retain subtitle-like changes without recognizing text.
  return Math.min(1, globalChange + 0.55 * localChange + 0.35 * captionChange);
}

function createCompression(canMerge, stride = 1) {
  const previous = Buffer.allocUnsafe(FRAME_BYTES);
  const baseline = Buffer.allocUnsafe(FRAME_BYTES);
  let groups = [];
  let currentGroup;
  let retainedFrameCount = 0;
  let sampledFrameCount = 0;
  return {
    add(image, { frameIndex, timeSeconds }, preserve = false) {
      sampledFrameCount += 1;
      if (!currentGroup || preserve || !canMerge(image, previous, baseline)) {
        if (currentGroup) currentGroup.endSeconds = timeSeconds;
        currentGroup = { frameIndex, frameSeconds: timeSeconds, startSeconds: timeSeconds,
          endSeconds: timeSeconds, frameCount: 1 };
        retainedFrameCount += 1;
        image.copy(baseline);
        if (retainedFrameCount > MAX_COMPRESSION_GROUPS) groups = null;
        groups?.push(currentGroup);
      } else {
        currentGroup.frameCount += 1;
      }
      image.copy(previous);
    },
    finish(endSeconds, loops) {
      if (currentGroup) currentGroup.endSeconds = endSeconds;
      const deduplicated = deduplicateFrameGroups(groups, loops);
      return {
        strategy: stride === null ? 'time_floor' : stride === 1 ? 'native' : 'source_stride',
        stride,
        sampledFrameCount,
        outputFrameCount: deduplicated.groups?.length ?? retainedFrameCount,
        changeRatio: sampledFrameCount > 1 ? (retainedFrameCount - 1) / (sampledFrameCount - 1) : 0,
        ...deduplicated,
      };
    },
  };
}

function largestFittingCount(limit, budgetReason) {
  let low = 0;
  let high = limit;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (budgetReason(middle)) high = middle - 1;
    else low = middle;
  }
  return low;
}

function estimateStride(native, frameCapacity, maxStride) {
  if (!native.groups) return Math.min(maxStride, Math.ceil(native.outputFrameCount / frameCapacity));
  // For a source-rate interval shorter than a stride, sample phase controls
  // whether it contributes a representative. Longer intervals usually do.
  let low = 2;
  let high = maxStride;
  while (low < high) {
    const stride = Math.floor((low + high) / 2);
    const forecast = native.groups.reduce((count, group) => count + Math.min(1, group.frameCount / stride), 0);
    if (forecast > frameCapacity + 1e-7) low = stride + 1;
    else high = stride;
  }
  return low;
}

export async function planVideoFrames({
  source, directory, signal, budget = {}, estimateBudgetReason, speechSegments, onNativePlan, sourceMetadata,
  onProgress, tryFullFrames = true, fullOnly = false, keyframesOnly = false,
}) {
  const {
    fullFrameThreshold = 360,
    similarityThreshold = 0.9,
    minimumSamplingFps = defaultFrameBudget.minimumSamplingFps,
    maxKeyframes = 48,
    scanTimeoutSeconds = 300,
  } = budget;
  let { maxOutputFrames = 480 } = budget;
  signal?.throwIfAborted();
  const inputArgs = source.inputArgs ?? localVideoInputArgs();
  const metadata = sourceMetadata ?? await probeFrameSource({ source, directory, signal });
  const reasonForCount = count => estimateBudgetReason?.(count) ||
    (count > maxOutputFrames ? 'output_frame_budget' : null);
  const fullBudget = Math.min(fullFrameThreshold, maxOutputFrames);
  const fullGroupLimit = fullOnly ? maxOutputFrames :
    tryFullFrames ? (onNativePlan ? fullFrameThreshold : fullBudget) : 0;
  const shortScan = !fullOnly && !onNativePlan && fullGroupLimit > 0 && metadata.estimatedFrameCount !== null &&
    metadata.estimatedFrameCount <= fullBudget &&
    !reasonForCount(metadata.estimatedFrameCount);
  const canMerge = !fullOnly && !keyframesOnly &&
    createFrameSimilarity({ width: WIDTH, height: HEIGHT, threshold: similarityThreshold });
  const keyframePlanner = !fullOnly && maxKeyframes > 0 && createBudgetKeyframePlanner(
    metadata.durationSeconds || 0.000001, { maxFrames: maxKeyframes, speechSegments });
  const nativeCompression = canMerge && createCompression(canMerge);
  const floorCompression = canMerge && createCompression(canMerge, null);
  const loopDetector = canMerge && createFrameLoopDetector();
  const eventPlanner = canMerge && createVisualEventPlanner();
  const previous = (keyframePlanner || eventPlanner || fullOnly) && Buffer.allocUnsafe(FRAME_BYTES);
  let fullGroups = fullGroupLimit > 0 ? [] : null;
  let firstFrame, lastFrame;
  let decodedFrameCount = 0;
  let totalVisualChange = 0;
  let nextFloorSeconds = -Infinity;
  let scanComplete = false;
  let remainingScanMs = Math.max(1, Math.round(scanTimeoutSeconds * 1000));
  let scanTimedOut = false;
  let lastProgressReport = -Infinity;
  const reportProgress = onProgress && (() => {
    const time = performance.now();
    if (time - lastProgressReport >= 1_000) {
      lastProgressReport = time;
      onProgress();
    }
  });

  async function scanWithinBudget(visit, options) {
    if (remainingScanMs <= 0) {
      scanTimedOut = true;
      throw new Error('The frame scan deadline elapsed.');
    }
    const deadline = AbortSignal.timeout(Math.ceil(remainingScanMs));
    const started = performance.now();
    try {
      await scan(source.path, inputArgs, directory, signal ? AbortSignal.any([signal, deadline]) : deadline,
        visit, { ...options, onProgress: reportProgress });
    } finally {
      remainingScanMs -= performance.now() - started;
      scanTimedOut = deadline.aborted;
    }
  }

  function addToCompressedPlans(image, frame) {
    nativeCompression.add(image, frame);
    loopDetector.add(image, frame);
    if (frame.timeSeconds + 1e-7 >= nextFloorSeconds) {
      floorCompression.add(image, frame);
      const offset = frame.timeSeconds - firstFrame.timeSeconds;
      nextFloorSeconds = firstFrame.timeSeconds +
        (Math.floor(offset * minimumSamplingFps + 1e-7) + 1) / minimumSamplingFps;
    }
  }

  try {
    await scanWithinBudget((image, frame) => {
      const { frameIndex, timeSeconds } = frame;
      if (fullGroups) {
        if (frameIndex < fullGroupLimit) {
          if (fullGroups.length) fullGroups.at(-1).endSeconds = timeSeconds;
          fullGroups.push({ frameIndex, frameSeconds: timeSeconds, startSeconds: timeSeconds,
            endSeconds: timeSeconds, frameCount: 1 });
        } else {
          fullGroups = null;
        }
      }
      firstFrame ??= frame;
      if (previous) {
        const change = lastFrame ? changeScore(image, previous) : 0;
        totalVisualChange += change;
        const sample = { frameIndex, timeSeconds, changeScore: change };
        if (keyframePlanner) keyframePlanner.add(sample);
        if (eventPlanner) eventPlanner.add(sample);
        image.copy(previous);
      }
      if (canMerge && !shortScan) addToCompressedPlans(image, frame);
      lastFrame = frame;
      decodedFrameCount += 1;
    }, { checksum: Boolean(canMerge && !shortScan) });
    scanComplete = true;
  } catch (error) {
    signal?.throwIfAborted();
    if (!decodedFrameCount && !scanTimedOut) throw error;
  }
  if (!lastFrame && !scanTimedOut) throw new Error('No frames were available for analysis.');

  const lastFrameSeconds = lastFrame?.timeSeconds ?? null;
  const tail = lastFrame?.durationSeconds ?? (
    scanComplete && metadata.visualEndSeconds > lastFrameSeconds
      ? metadata.visualEndSeconds - lastFrameSeconds : 0
  );
  const decodedThroughSeconds = lastFrame ? Math.max(0, lastFrameSeconds + tail) : 0;
  if (fullGroups?.length) fullGroups.at(-1).endSeconds = decodedThroughSeconds;
  const durationSeconds = Math.max(decodedThroughSeconds, metadata.durationSeconds);
  const keyframes = fullOnly ? null : keyframePlanner ? keyframePlanner.finish({
    decodedThroughSeconds, complete: scanComplete,
  }) : {
    groups: [], coverage: [], status: 'failed',
    unprocessed: durationSeconds > 0 ? [{ startSeconds: 0, endSeconds: durationSeconds, reason: 'keyframe_image_context_budget' }] : [],
  };
  if (keyframes && !metadata.durationSeconds && !scanComplete) keyframes.unprocessed = [];
  const base = {
    ...metadata, durationSeconds, originalFrameCount: scanComplete ? decodedFrameCount : null,
    decodedFrameCount, scanComplete, firstFrameSeconds: firstFrame?.timeSeconds ?? null,
    lastFrameSeconds, decodedThroughSeconds,
    visualChangeRatio: totalVisualChange / Math.max(1, decodedFrameCount - 1),
    keyframes,
  };
  if (keyframesOnly) {
    return { ...base, ...(!scanComplete && { fallbackReason: scanTimedOut ? 'frame_scan_timeout' : 'frame_scan_incomplete' }) };
  }
  const attempted = [];
  let repeatDetectionStatus = 'not_used';
  function record(plan) {
    const { strategy, stride, sampledFrameCount, outputFrameCount } = plan;
    const reason = reasonForCount(outputFrameCount) || (!plan.groups ? 'compression_tracking_limit' : null);
    attempted.push({ strategy, stride, sampledFrameCount, outputFrameCount, reason });
    return reason;
  }
  let timeFloor;
  function result(plan, { full = false, fallbackReason, searchStopped } = {}) {
    return {
      ...base,
      retainedFrameCount: plan?.outputFrameCount ?? 0,
      outputFrameCount: fallbackReason ? 0 : plan.outputFrameCount,
      modeUsed: full ? 'full' : 'compressed',
      ...(!fallbackReason && { groups: plan.groups, repeatedRanges: plan.repeatedRanges }),
      ...(timeFloor?.groups && plan !== timeFloor && !fallbackReason && { timeFloor }),
      ...(fallbackReason && { fallbackReason }),
      sampling: {
        strategy: plan?.strategy ?? null,
        stride: plan?.stride ?? null,
        minimumFps: minimumSamplingFps,
        sampledFrameCount: plan?.sampledFrameCount ?? 0,
        ...(plan?.visualEvents && { visualEvents: plan.visualEvents }),
        attempted,
        repeatDetectionStatus,
        ...(searchStopped && { searchStopped }),
      },
    };
  }
  function fullResult(scanFailure) {
    const full = { strategy: 'native', stride: 1, sampledFrameCount: decodedFrameCount,
      outputFrameCount: decodedFrameCount, groups: fullGroups, repeatedRanges: [] };
    const reason = scanFailure ?? record(full);
    return result(full, { full: true, ...(reason && { fallbackReason: reason }) });
  }
  if (!scanComplete) {
    const fallbackReason = scanTimedOut ? 'frame_scan_timeout' : 'frame_scan_incomplete';
    return fullOnly ? fullResult(fallbackReason) : result(null, { fallbackReason });
  }
  if (fullOnly) return fullResult();
  if (!onNativePlan && fullGroups && !reasonForCount(decodedFrameCount)) return fullResult();

  if (shortScan) {
    // A reported frame count can be stale. A second pass can still compress
    // the complete source while preserving the first pass's keyframe plan.
    try {
      await scanWithinBudget(addToCompressedPlans,
        { expectedFrameCount: decodedFrameCount, checksum: true });
    } catch {
      signal?.throwIfAborted();
      return result(null, { fallbackReason: scanTimedOut ? 'frame_scan_timeout' : 'frame_scan_incomplete' });
    }
  }

  const loops = loopDetector.finish(decodedThroughSeconds);
  repeatDetectionStatus = loops.limited ? 'partial' : 'completed';
  const native = nativeCompression.finish(decodedThroughSeconds, loops);
  const floor = timeFloor = floorCompression.finish(decodedThroughSeconds, loops);
  const updatedBudget = await onNativePlan?.({
    originalFrameCount: decodedFrameCount, nativeRetainedFrameCount: native.outputFrameCount,
    nativeChangeRatio: native.changeRatio, timeFloorRetainedFrameCount: floor.outputFrameCount, durationSeconds,
  });
  signal?.throwIfAborted();
  if (updatedBudget?.maxOutputFrames !== undefined) maxOutputFrames = updatedBudget.maxOutputFrames;
  if (fullGroups && !reasonForCount(decodedFrameCount)) return fullResult();
  const floorReason = record(floor);
  if (floorReason) return result(floor, { fallbackReason: floorReason, searchStopped: 'time_floor_over_budget' });
  if (!record(native)) return result(native);

  const frameCapacity = largestFittingCount(maxOutputFrames, reasonForCount);
  const events = eventPlanner.select(frameCapacity, floor.outputFrameCount);
  const extraFrames = new Set(events.map(({ frameIndex }) => frameIndex));
  function markVisualEvents(plan) {
    if (!events.length) return plan;
    const retained = plan.groups?.filter(({ frameIndex }) => extraFrames.has(frameIndex)) ?? [];
    return { ...plan, visualEvents: {
      candidateCount: events.length,
      retainedCount: retained.length,
      addedCount: plan.stride ? retained.filter(({ frameIndex }) => frameIndex % plan.stride !== 0).length : 0,
      candidateTimes: events.map(({ timeSeconds }) => timeSeconds),
    } };
  }
  timeFloor = markVisualEvents(floor);
  const sourceSpan = lastFrameSeconds - firstFrame.timeSeconds;
  const measuredRate = sourceSpan > 0 ? (decodedFrameCount - 1) / sourceSpan : 0;
  const maxStride = Math.min(decodedFrameCount, Math.floor(measuredRate / minimumSamplingFps + 1e-7));
  if (maxStride < 2 || !frameCapacity) return result(timeFloor);
  let lower = 2;
  // Reserve event slots when estimating how many uniform samples will fit.
  const uniformCapacity = frameCapacity - extraFrames.size;
  let upper = Math.min(maxStride, Math.ceil(decodedFrameCount / uniformCapacity));
  let stride = estimateStride(native, uniformCapacity, upper);
  let best = timeFloor;
  for (let attempt = 0; attempt < MAX_STRIDE_ATTEMPTS && lower <= upper; attempt++) {
    if (remainingScanMs <= 0) return result(best, { searchStopped: 'stride_scan_timeout' });
    const candidateCompression = createCompression(canMerge, stride);
    try {
      await scanWithinBudget((image, frame) => candidateCompression.add(image, frame, extraFrames.has(frame.frameIndex)),
        { stride, extraFrames, expectedFrameCount: decodedFrameCount });
    } catch {
      signal?.throwIfAborted();
      return result(best, { searchStopped: scanTimedOut ? 'stride_scan_timeout' : 'stride_scan_incomplete' });
    }
    const candidate = candidateCompression.finish(decodedThroughSeconds, loops);
    const rejected = record(candidate);
    if (!rejected) {
      best = markVisualEvents(candidate);
      upper = stride - 1;
    } else {
      lower = stride + 1;
    }
    // An estimated stride can be off by one because its sample phase differs.
    // Check its immediate boundary once, then bisect the remaining interval.
    stride = attempt === 0 && rejected ? lower : Math.floor((lower + upper) / 2);
  }
  return result(best, { searchStopped: lower <= upper ? 'stride_trial_limit' : undefined });
}
