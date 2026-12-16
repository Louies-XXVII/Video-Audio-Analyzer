const DEFAULT_KEYFRAMES = 48;
const MAX_KEYFRAMES = 256;
const TIME_EPSILON = 1e-7;
const SUBWINDOWS_PER_COVERAGE_WINDOW = 4;
const MIN_ADDITIONAL_VISUAL_CHANGE = 0.035;
const SPEECH_RADIUS_SECONDS = 0.45;
const MAX_VISUAL_EVENTS = 48;
const MIN_EVENT_CHANGE = 0.25;
const MIN_EVENT_GAP_SECONDS = 0.25;

function priority(sample) {
  return sample.changeScore + 0.1 * sample.speechProximity;
}

// Keep bounded, separated peaks from the same full-scan signal used for keyframes.
export function createVisualEventPlanner() {
  let strongest = [];
  return {
    add(sample) {
      if (sample.changeScore < MIN_EVENT_CHANGE ||
          (strongest.length === MAX_VISUAL_EVENTS && sample.changeScore <= strongest.at(-1).changeScore)) return;
      const nearby = other => Math.abs(sample.timeSeconds - other.timeSeconds) < MIN_EVENT_GAP_SECONDS - TIME_EPSILON;
      if (strongest.some(other => nearby(other) && other.changeScore >= sample.changeScore)) return;
      strongest = strongest.filter(other => !nearby(other));
      strongest.push(sample);
      strongest.sort((left, right) => right.changeScore - left.changeScore || left.frameIndex - right.frameIndex);
      if (strongest.length > MAX_VISUAL_EVENTS) strongest.pop();
    },
    select(frameCapacity, floorFrameCount) {
      const limit = Math.min(Math.floor(frameCapacity / 4), Math.max(0, frameCapacity - floorFrameCount));
      return strongest.slice(0, limit).sort((a, b) => a.frameIndex - b.frameIndex);
    },
  };
}

function score(sample, center, width) {
  const nearest = Math.max(sample.visibleFrom, Math.min(sample.visibleTo, center));
  return priority(sample) - 0.12 * Math.abs(center - nearest) / width;
}

function chooseSample(bucket, sample, center, width) {
  if (!bucket) {
    return { startSeconds: sample.visibleFrom, endSeconds: sample.visibleTo, sample };
  }
  bucket.startSeconds = Math.min(bucket.startSeconds, sample.visibleFrom);
  bucket.endSeconds = Math.max(bucket.endSeconds, sample.visibleTo);
  if (score(sample, center, width) > score(bucket.sample, center, width)) bucket.sample = sample;
  return bucket;
}

function summarizeWindow(buckets) {
  const startSeconds = buckets[0].startSeconds;
  const endSeconds = buckets.at(-1).endSeconds;
  const center = (startSeconds + endSeconds) / 2;
  const width = endSeconds - startSeconds;
  const sample = buckets.reduce((best, bucket) =>
    score(bucket.sample, center, width) > score(best, center, width) ? bucket.sample : best, buckets[0].sample);
  return { buckets, startSeconds, endSeconds, sample };
}

function selectWindows(buckets, maxFrames) {
  const windows = [];
  for (let i = 0; i < buckets.length; i += SUBWINDOWS_PER_COVERAGE_WINDOW) {
    const observed = buckets.slice(i, i + SUBWINDOWS_PER_COVERAGE_WINDOW).filter(Boolean);
    if (observed.length) windows.push(summarizeWindow(observed));
  }

  while (windows.length < maxFrames) {
    let best;
    for (const [index, window] of windows.entries()) {
      for (let boundary = 1; boundary < window.buckets.length; boundary++) {
        const left = summarizeWindow(window.buckets.slice(0, boundary));
        const right = summarizeWindow(window.buckets.slice(boundary));
        if (left.sample.frameIndex === right.sample.frameIndex) continue;
        const added = left.sample === window.sample ? right.sample :
          right.sample === window.sample ? left.sample :
            priority(left.sample) < priority(right.sample) ? left.sample : right.sample;
        if (added.changeScore < MIN_ADDITIONAL_VISUAL_CHANGE) continue;
        const density = priority(added);
        if (!best || density > best.density) best = { density, index, left, right };
      }
    }
    if (!best) break;
    windows.splice(best.index, 1, best.left, best.right);
  }
  return windows;
}

function summarizeTimeline(buckets, duration, decodedThrough, complete) {
  const groups = [];
  const coverage = [];
  for (const bucket of buckets) {
    if (!bucket) continue;
    const { startSeconds, endSeconds, sample } = bucket;
    const previous = groups.at(-1);
    if (previous?.frameIndex === sample.frameIndex && previous.endSeconds + TIME_EPSILON >= startSeconds) {
      previous.endSeconds = endSeconds;
    } else {
      groups.push({ frameIndex: sample.frameIndex, frameSeconds: sample.timeSeconds, startSeconds, endSeconds,
        frameCount: 1, changeScore: sample.changeScore });
    }

    const covered = coverage.at(-1);
    if (covered && covered.endSeconds + TIME_EPSILON >= startSeconds) covered.endSeconds = endSeconds;
    else coverage.push({ startSeconds, endSeconds });
  }

  const unprocessed = [];
  function gap(startSeconds, endSeconds) {
    if (endSeconds - startSeconds <= TIME_EPSILON) return;
    unprocessed.push({
      startSeconds, endSeconds,
      reason: !complete && endSeconds > decodedThrough + TIME_EPSILON ? 'keyframe_decode_incomplete' : 'no_video_presentation',
    });
  }
  let cursor = 0;
  for (const observed of coverage) {
    gap(cursor, observed.startSeconds);
    cursor = observed.endSeconds;
  }
  gap(cursor, duration);

  return {
    groups,
    coverage,
    unprocessed,
    status: groups.length ? complete && !unprocessed.length ? 'completed' : 'partial' : 'failed',
  };
}

/**
 * Cover the timeline with broad time windows, then subdivide windows with
 * additional visual changes. The representatives retain their source timestamps.
 */
export function createBudgetKeyframePlanner(durationSeconds, { maxFrames = DEFAULT_KEYFRAMES, speechSegments = [] } = {}) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new RangeError('Invalid video duration.');
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > MAX_KEYFRAMES) {
    throw new RangeError('Keyframe budget must be an integer between 1 and ' + MAX_KEYFRAMES + '.');
  }
  const speechOnsets = [];
  for (const segment of speechSegments) {
    const start = segment?.startSeconds ?? segment?.start;
    const end = segment?.endSeconds ?? segment?.end;
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end < start) continue;
    speechOnsets.push(start + Math.min(0.2, (end - start) / 2));
  }
  speechOnsets.sort((a, b) => a - b);
  let nextSpeechOnset = 0;
  const bucketCount = Math.ceil(maxFrames / 2) * SUBWINDOWS_PER_COVERAGE_WINDOW;
  let width = durationSeconds / bucketCount;
  let buckets = new Array(bucketCount);
  let previous;
  let result;

  function speechProximity(timeSeconds) {
    while (speechOnsets[nextSpeechOnset] < timeSeconds) nextSpeechOnset++;
    const before = timeSeconds - (speechOnsets[nextSpeechOnset - 1] ?? -Infinity);
    const after = (speechOnsets[nextSpeechOnset] ?? Infinity) - timeSeconds;
    return Math.max(0, 1 - Math.min(before, after) / SPEECH_RADIUS_SECONDS);
  }

  function expandTo(end) {
    // A small end-time rounding difference needs only a slightly wider final
    // bucket. If metadata was far off, coarsen all existing buckets together.
    while (end > width * (bucketCount + 0.5)) {
      width *= 2;
      const expanded = new Array(bucketCount);
      for (let oldIndex = 0; oldIndex < bucketCount; oldIndex++) {
        const old = buckets[oldIndex];
        if (!old) continue;
        const index = Math.floor(oldIndex / 2);
        const center = width * (index + 0.5);
        const merged = chooseSample(expanded[index], old.sample, center, width);
        merged.startSeconds = Math.min(merged.startSeconds, old.startSeconds);
        merged.endSeconds = Math.max(merged.endSeconds, old.endSeconds);
        expanded[index] = merged;
      }
      buckets = expanded;
    }
  }

  function observe(frame, end) {
    const start = Math.max(frame.timeSeconds, 0);
    if (end <= start) return;
    expandTo(end);
    const first = Math.min(bucketCount - 1, Math.floor(start / width));
    const last = Math.min(bucketCount - 1, Math.floor(end / width));
    for (let i = first; i <= last; i++) {
      const visibleFrom = Math.max(start, width * i);
      const visibleTo = i === bucketCount - 1 ? end : Math.min(end, width * (i + 1));
      if (visibleTo <= visibleFrom) continue;
      const sample = { ...frame, visibleFrom, visibleTo };
      buckets[i] = chooseSample(buckets[i], sample, width * (i + 0.5), width);
    }
  }

  return {
    add({ frameIndex, timeSeconds, changeScore = 0 }) {
      if (result) throw new Error('The keyframe plan is already finalized.');
      if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || !Number.isFinite(timeSeconds) ||
          (previous && (frameIndex <= previous.frameIndex || timeSeconds < previous.timeSeconds))) {
        throw new Error('Frames must have an increasing source index and presentation timestamps in order.');
      }
      if (previous) observe(previous, timeSeconds);
      previous = {
        frameIndex,
        timeSeconds,
        changeScore: Number.isFinite(changeScore) ? Math.max(0, Math.min(1, changeScore)) : 0,
        speechProximity: speechProximity(timeSeconds),
      };
    },

    finish({ decodedThroughSeconds, complete = false }) {
      if (result) return result;
      const decodedThrough = Math.max(0, previous?.timeSeconds ?? 0,
        Number.isFinite(decodedThroughSeconds) ? decodedThroughSeconds : 0);
      if (previous) observe(previous, decodedThrough);
      result = summarizeTimeline(selectWindows(buckets, maxFrames), Math.max(durationSeconds, decodedThrough),
        decodedThrough, complete);
      return result;
    },
  };
}
