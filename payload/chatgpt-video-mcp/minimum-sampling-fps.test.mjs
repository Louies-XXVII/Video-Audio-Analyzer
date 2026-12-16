import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { deduplicateFrameGroups } from './frame-loop-dedup.mjs';
import { planVideoFrames } from './smart-frame-plan.mjs';
import { loadFrameBudget, validateFrameBudget } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);
const frameRate = 8;

async function createFixture(directory, name, runLengths, titleFrames = []) {
  const width = 32;
  const height = 18;
  const frames = [];
  for (const [index, length] of runLengths.entries()) {
    const frame = Buffer.alloc(width * height * 3, 25 + index * 2);
    for (let i = 0; i < length; i++) {
      if (titleFrames.includes(frames.length)) {
        const title = Buffer.from(frame);
        for (let row = 13; row < 16; row++) title.fill(245, (row * width + 6) * 3, (row * width + 26) * 3);
        frames.push(title);
      } else {
        frames.push(frame);
      }
    }
  }
  const raw = join(directory, name + '.rgb');
  const path = join(directory, name + '.mkv');
  await writeFile(raw, Buffer.concat(frames));
  await run(ffmpegPath, [
    '-v', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', width + 'x' + height,
    '-framerate', String(frameRate), '-i', raw, '-c:v', 'ffv1', '-pix_fmt', 'bgr0', path,
  ], { env: cleanEnv(), windowsHide: true });
  return { path };
}

test('minimum sampling FPS defaults for older settings and accepts only in-range values', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'minimum-sampling-budget-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const original = join(directory, 'budget.json');
  await writeFile(original, JSON.stringify({ fullFrameThreshold: 120 }));
  const settings = loadFrameBudget(original);
  assert.equal(settings.minimumSamplingFps, 0.5);
  assert.equal(settings.fullFrameThreshold, 120);
  for (const value of [0.001, 0.333, 0.5, 1.25, 240]) {
    assert.equal(validateFrameBudget({ minimumSamplingFps: value }).minimumSamplingFps, value);
  }
  for (const value of [0, -1, 0.0001, 0.3334, 241, Infinity, '0.5']) {
    assert.throws(() => validateFrameBudget({ minimumSamplingFps: value }), /minimumSamplingFps/);
  }
});

test('source-stride sampling keeps a two-frame title outside the uniform grid', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'event-aware-frame-sampling-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const source = await createFixture(directory, 'short-title', Array(64).fill(1), [17, 18]);
  const result = await planVideoFrames({
    source, directory, signal: AbortSignal.timeout(20_000),
    budget: { maxOutputFrames: 10, minimumSamplingFps: 0.5, similarityThreshold: 1 },
  });
  assert.equal(result.sampling.strategy, 'source_stride');
  assert.ok(result.outputFrameCount <= 10);
  assert.ok([17, 18].every(frameIndex => frameIndex % result.sampling.stride !== 0));
  assert.ok(result.groups.some(group => group.frameIndex === 17 && group.frameSeconds === 17 / frameRate));
  assert.ok(result.sampling.visualEvents.candidateTimes.includes(17 / frameRate));
  assert.ok(result.sampling.visualEvents.addedCount > 0);
  assert.ok(result.groups.every(group => group.frameSeconds === group.frameIndex / frameRate));
  assert.equal(result.groups.at(-1).endSeconds, 64 / frameRate);

  const tight = await planVideoFrames({
    source, directory, signal: AbortSignal.timeout(20_000),
    budget: { maxOutputFrames: 9, minimumSamplingFps: 1, similarityThreshold: 1 },
  });
  assert.equal(tight.sampling.strategy, 'source_stride');
  assert.equal(tight.sampling.stride, 8);
  assert.equal(tight.outputFrameCount, 9);
  assert.equal(tight.sampling.visualEvents.candidateCount, 1);
  assert.equal(tight.sampling.visualEvents.addedCount, 1);
  assert.ok(tight.groups.some(group => group.frameIndex === 17));
});

test('stride loop dedup keeps earlier coverage, counts actual omissions, and clips reinserted overlaps', () => {
  const group = (frameIndex, endSeconds) => ({
    frameIndex, frameSeconds: frameIndex, startSeconds: frameIndex, endSeconds,
  });
  const loops = {
    frames: Array.from({ length: 14 }, (_, index) => index),
    ranges: [{ startFrame: 6, endFrame: 10, startSeconds: 6, endSeconds: 10,
      referenceStartFrame: 0, referenceStartSeconds: 0, referenceEndSeconds: 4 }],
  };
  const later = [group(7, 10), group(11, 14)];
  const covered = [group(0, 2), group(2, 4), group(4, 7), ...later];
  const deduped = deduplicateFrameGroups(covered, loops);
  assert.deepEqual(deduped.groups, covered.filter(({ frameIndex }) => frameIndex !== 7));
  assert.equal(deduped.repeatedRanges[0].omittedFrameCount, 1);

  const withGap = [group(0, 2), group(4, 7), ...later];
  const reinserted = deduplicateFrameGroups(withGap, loops);
  assert.deepEqual(reinserted.groups, [group(0, 1), group(1, 4), group(4, 7), group(11, 14)]);
  assert.equal(reinserted.repeatedRanges[0].omittedFrameCount, 0);
  assert.equal(reinserted.groups.length, withGap.length);
  assert.equal(withGap[0].endSeconds, 2);
});

test('frame planning attempts intact delivery, then the configured floor, then a bounded stride search', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'minimum-sampling-fps-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const unique = await createFixture(directory, 'unique', Array(64).fill(1));
  const varied = await createFixture(directory, 'varied', [4, 14, 2, 12, 9, 2, 11, 5]);
  const staticVideo = await createFixture(directory, 'static', [64]);
  const plan = (source, maxOutputFrames, minimumSamplingFps) => planVideoFrames({
    source, directory, signal: AbortSignal.timeout(20_000),
    budget: { maxOutputFrames, minimumSamplingFps, similarityThreshold: 1 },
  });

  await t.test('intact delivery succeeds before consulting the floor', async () => {
    const result = await plan(unique, 64, 3);
    assert.equal(result.modeUsed, 'full');
    assert.equal(result.outputFrameCount, 64);
    assert.equal(result.sampling.minimumFps, 3);
    assert.deepEqual(result.sampling.attempted.map(({ strategy }) => strategy), ['native']);
  });

  await t.test('an intact candidate waits for the native profile callback to update the frame budget', async () => {
    let profiles = 0;
    const result = await planVideoFrames({
      source: unique, directory, signal: AbortSignal.timeout(20_000),
      budget: { maxOutputFrames: 64, minimumSamplingFps: 0.5, similarityThreshold: 1 },
      tryFullFrames: true,
      onNativePlan(profile) {
        profiles++;
        assert.equal(profile.originalFrameCount, 64);
        assert.equal(profile.nativeRetainedFrameCount, 64);
        assert.equal(profile.timeFloorRetainedFrameCount, 4);
        return { maxOutputFrames: 7 };
      },
    });
    assert.equal(profiles, 1);
    assert.equal(result.modeUsed, 'compressed');
    assert.equal(result.outputFrameCount, 7);
  });

  await t.test('an over-budget floor triggers fallback without trying another stride', async () => {
    const result = await plan(unique, 7, 2);
    assert.equal(result.fallbackReason, 'output_frame_budget');
    assert.equal(result.sampling.searchStopped, 'time_floor_over_budget');
    assert.equal(result.sampling.minimumFps, 2);
    assert.deepEqual(result.sampling.attempted.map(({ strategy }) => strategy), ['time_floor']);
    assert.equal(result.sampling.attempted[0].outputFrameCount, 16);
  });

  await t.test('a usable floor allows a binary search for the densest fitting stride', async () => {
    const result = await plan(unique, 7, 0.5);
    assert.equal(result.modeUsed, 'compressed');
    assert.equal(result.outputFrameCount, 7);
    assert.equal(result.sampling.attempted[0].strategy, 'time_floor');
    const trials = result.sampling.attempted.filter(({ strategy }) => strategy === 'source_stride');
    assert.equal(result.sampling.stride, 10);
    assert.deepEqual(trials.map(({ stride }) => stride), [10, 5, 7, 8, 9]);
    assert.equal(trials[0].reason, null);
    assert.ok(trials.slice(1).every(trial => trial.reason === 'output_frame_budget'));
  });

  await t.test('an over-budget estimate narrows the range to sparser strides', async () => {
    const result = await plan(varied, 6, 0.5);
    assert.equal(result.modeUsed, 'compressed');
    assert.equal(result.outputFrameCount, 6);
    assert.equal(result.sampling.attempted[0].strategy, 'time_floor');
    const trials = result.sampling.attempted.filter(({ strategy }) => strategy === 'source_stride');
    assert.equal(result.sampling.stride, 8);
    assert.equal(trials[0].stride, 7);
    assert.equal(trials[0].reason, 'output_frame_budget');
    assert.ok(trials.slice(1).every(trial => trial.stride > 7));
    assert.ok(trials.length <= 8);
  });

  await t.test('a source stride cannot go below the configured time-grid floor', async () => {
    const result = await plan(unique, 24, 3);
    assert.equal(result.sampling.strategy, 'time_floor');
    assert.equal(result.outputFrameCount, 24);
    const trials = result.sampling.attempted.filter(({ strategy }) => strategy === 'source_stride');
    assert.deepEqual(trials.map(({ stride }) => stride), [2]);
  });

  await t.test('merging repeated frames may produce a lower delivered average rate', async () => {
    const result = await plan(staticVideo, 1, 1);
    assert.equal(result.modeUsed, 'compressed');
    assert.equal(result.sampling.attempted[0].strategy, 'time_floor');
    assert.equal(result.sampling.attempted[0].sampledFrameCount, 8);
    assert.equal(result.outputFrameCount, 1);
    assert.ok(result.outputFrameCount / result.durationSeconds < result.sampling.minimumFps);
  });
});
