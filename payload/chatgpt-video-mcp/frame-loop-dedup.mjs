import { createHash } from 'node:crypto';

const MAX_TRACKED_FRAMES = 200_000;
const MAX_REFERENCES_PER_SIGNATURE = 8;
const MAX_REPEAT_RANGES = 256;
const MIN_REPEAT_SECONDS = 0.6;
const TIME_TOLERANCE_SECONDS = 0.035;

export function createFrameLoopDetector() {
  const frames = [];
  const runs = [];
  let trackingEndSeconds;

  return {
    add(image, frame) {
      if (trackingEndSeconds !== undefined) return;
      if (frames.length >= MAX_TRACKED_FRAMES || !frame.checksum) {
        trackingEndSeconds = frame.timeSeconds;
        return;
      }
      // The checksum from FFmpeg covers the original planes. The independent
      // digest covers the comparison image and distinguishes similar layouts.
      const signature = frame.checksum + ':' + createHash('sha256').update(image).digest('base64url');
      frames.push(frame.timeSeconds);
      if (runs.at(-1)?.signature !== signature) {
        runs.push({ signature, frameIndex: frame.frameIndex, timeSeconds: frame.timeSeconds });
      }
    },

    finish(decodedThroughSeconds) {
      const ranges = [];
      if (runs.length < 4) return { frames, ranges, limited: trackingEndSeconds !== undefined };
      const references = new Map();
      const omitted = new Uint8Array(runs.length);
      const end = { frameIndex: frames.length, timeSeconds: trackingEndSeconds ?? decodedThroughSeconds };
      runs.push(end);
      let comparisonBudget = runs.length * 24;

      for (let index = 0; index < runs.length - 1 && ranges.length < MAX_REPEAT_RANGES && comparisonBudget > 0;) {
        const current = runs[index];
        const starts = references.get(current.signature) ?? [];
        let matchStart, matchLength = 0;
        for (const referenceIndex of starts) {
          let length = 0;
          const reference = runs[referenceIndex];
          while (referenceIndex + length < index && index + length < runs.length - 1 && comparisonBudget > 0) {
            comparisonBudget -= 1;
            const left = runs[referenceIndex + length];
            const right = runs[index + length];
            const leftEnd = runs[referenceIndex + length + 1];
            const rightEnd = runs[index + length + 1];
            if (omitted[referenceIndex + length] || left.signature !== right.signature ||
                leftEnd.frameIndex - left.frameIndex !== rightEnd.frameIndex - right.frameIndex ||
                Math.abs((leftEnd.timeSeconds - reference.timeSeconds) -
                  (rightEnd.timeSeconds - current.timeSeconds)) > TIME_TOLERANCE_SECONDS) break;
            length += 1;
          }
          if (length > matchLength && length >= 2 &&
              runs[index + length].timeSeconds - current.timeSeconds >= MIN_REPEAT_SECONDS) {
            matchStart = referenceIndex;
            matchLength = length;
          }
        }
        if (matchLength) {
          const reference = runs[matchStart];
          const repeatEnd = runs[index + matchLength];
          ranges.push({
            startFrame: current.frameIndex, endFrame: repeatEnd.frameIndex,
            startSeconds: current.timeSeconds, endSeconds: repeatEnd.timeSeconds,
            referenceStartFrame: reference.frameIndex,
            referenceStartSeconds: reference.timeSeconds,
            referenceEndSeconds: runs[matchStart + matchLength].timeSeconds,
          });
          omitted.fill(1, index, index + matchLength);
          index += matchLength;
        } else {
          // Keep the first occurrence and a bounded window of recent alternatives.
          if (starts.length >= MAX_REFERENCES_PER_SIGNATURE) starts.splice(1, 1);
          starts.push(index);
          references.set(current.signature, starts);
          index += 1;
        }
      }
      return { frames, ranges, limited: trackingEndSeconds !== undefined ||
        comparisonBudget <= 0 || ranges.length >= MAX_REPEAT_RANGES };
    },
  };
}

function coversReferenceWindow(groups, startSeconds, endSeconds) {
  const epsilon = 1e-7;
  let low = 0;
  let high = groups.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (groups[middle].endSeconds < startSeconds - epsilon) low = middle + 1;
    else high = middle;
  }
  let coveredThrough = startSeconds;
  for (let index = low; index < groups.length && groups[index].startSeconds <= coveredThrough + epsilon; index++) {
    coveredThrough = Math.max(coveredThrough, groups[index].endSeconds);
    if (coveredThrough >= endSeconds - epsilon) return true;
  }
  return false;
}

export function deduplicateFrameGroups(groups, loops) {
  if (!groups || !loops.ranges.length) return { groups, repeatedRanges: [] };
  const references = new Map();
  const repeatedRanges = loops.ranges.map((range) => ({
    startSeconds: range.startSeconds, endSeconds: range.endSeconds,
    referenceStartSeconds: range.referenceStartSeconds, referenceEndSeconds: range.referenceEndSeconds,
    omittedFrameCount: 0,
  }));
  let rangeIndex = 0;
  for (const group of groups) {
    while (loops.ranges[rangeIndex]?.endFrame <= group.frameIndex) rangeIndex += 1;
    const range = loops.ranges[rangeIndex];
    if (!range || group.frameIndex < range.startFrame || group.endSeconds > range.endSeconds) {
      references.set(group.frameIndex, group);
      continue;
    }
    const frameIndex = range.referenceStartFrame + group.frameIndex - range.startFrame;
    const frameSeconds = loops.frames[frameIndex];
    const endSeconds = Math.max(frameSeconds, Math.min(range.referenceEndSeconds,
      range.referenceStartSeconds + group.endSeconds - range.startSeconds));
    // References only point to earlier, non-repeated runs. A different sample
    // phase can already cover the same reference interval without an exact frame match.
    if (!references.has(frameIndex) && !coversReferenceWindow(groups, frameSeconds, endSeconds)) {
      references.set(frameIndex, { ...group, frameIndex, frameSeconds, startSeconds: frameSeconds,
        endSeconds });
      continue;
    }
    repeatedRanges[rangeIndex].omittedFrameCount += 1;
  }
  const ordered = [...references.values()].sort((a, b) => a.frameIndex - b.frameIndex);
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1];
    const endSeconds = ordered[index].startSeconds;
    if (previous.endSeconds > endSeconds) ordered[index - 1] = { ...previous, endSeconds };
  }
  return { groups: ordered, repeatedRanges };
}
