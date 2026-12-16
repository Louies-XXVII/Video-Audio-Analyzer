import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceWeights, selectEvidenceAllocation } from './evidence-allocation.mjs';
import { createKeyframeFallback } from './smart-frame-keyframes.mjs';
import { defaultFrameBudget, estimateFrameOutput, resolveVideoFrameBudget } from './video-frame-budget.mjs';

test('smaller visual cells increase the picture share up to the inverse-height cap', () => {
  const profile = { originalFrameCount: 100, nativeRetainedFrameCount: 30, nativeChangeRatio: 0.3 };
  const segments = [{ startSeconds: 0, endSeconds: 10 }];
  const high = evidenceWeights(profile, segments, 10, { cellHeight: 180, highCellHeight: 180 });
  const medium = evidenceWeights(profile, segments, 10, { cellHeight: 144, highCellHeight: 180 });
  const low = evidenceWeights(profile, segments, 10, { cellHeight: 96, highCellHeight: 180 });
  assert.deepEqual([high.resolutionWeightFactor, medium.resolutionWeightFactor, low.resolutionWeightFactor], [1, 1.25, 1.8]);
  assert.equal(high.pictureMultiplier, 1.2);
  assert.ok(low.pictureShare > medium.pictureShare && medium.pictureShare > high.pictureShare);
  assert.equal(low.speechCoverage, high.speechCoverage);
  assert.equal(low.visualChangeRatio, high.visualChangeRatio);
});

test('evidence allocation reserves only enough transcript space to leave room for a cropped sheet', () => {
  const makeChoice = tokens => ({ payload: { delivery: 'raw' }, count: { tokens } });
  const budget = resolveVideoFrameBudget(defaultFrameBudget, { sheetTier: 'low' });
  const frameCost = count => estimateFrameOutput(count, budget).imageContextUnits;
  const pool = frameCost(20);
  const choice = selectEvidenceAllocation({
    profile: { nativeRetainedFrameCount: 5, timeFloorRetainedFrameCount: 3 },
    weights: { pictureShare: 0.7, textShare: 0.3, priority: 'picture_first' },
    budget: { ...budget, imageContextUnits: pool },
    frameCost, makeChoice, raw: makeChoice(pool - frameCost(2)), keyframeLimit: 4,
  });
  assert.equal(choice.count.tokens, pool - frameCost(5));
});

function fallbackFixture(overrides) {
  const job = {
    controller: new AbortController(), source: { path: 'local-video.mp4' },
    modeUsed: 'pending', durationSeconds: 48, framesReturned: 0,
  };
  const getBudget = (_job, _spectrogram, transcriptTokens, tier) => {
    assert.equal(tier, 'high');
    return resolveVideoFrameBudget(defaultFrameBudget, {
      sheetTier: tier, transcriptTokens: transcriptTokens ?? 0, sourceWidth: 1080, sourceHeight: 1920,
    });
  };
  const begin = createKeyframeFallback({
    getBudget,
    async allocateKeyframeEvidence(job) {
      await job.speechWork;
      return getBudget(job, false, 0, 'high');
    },
    budgetSnapshot: () => ({}), frameCounts: () => ({}), releaseFinished() {},
    failVisual: (_job, reason) => assert.fail(reason),
    ...overrides,
  });
  return { job, begin };
}

test('keyframes scan during speech, then shed one high-tier sheet while keeping strong frames', async () => {
  const planned = Promise.withResolvers();
  const speech = Promise.withResolvers();
  const groups = Array.from({ length: 48 }, (_, index) => ({
    frameIndex: index, frameSeconds: index + 0.5, startSeconds: index, endSeconds: index + 1,
    frameCount: 1, changeScore: [5, 12, 41].includes(index) ? 1 : 0,
  }));
  const attempted = [];
  const { job, begin } = fallbackFixture({
    async plan({ budget, keyframesOnly }) {
      assert.equal(budget.sheetTier, 'high');
      assert.equal(budget.sheetOrientation, 'portrait');
      assert.equal(keyframesOnly, true);
      planned.resolve();
      return { scanComplete: true, keyframes: { groups } };
    },
    async renderVisual(job, selection) {
      assert.equal(job.visualBudget.sheetTier, 'high');
      attempted.push(selection);
      return selection.length === 48 ? { budgetReason: 'tool_response_budget' } : { pages: [] };
    },
    installVisual() {},
  });
  job.speechWork = speech.promise;
  const work = begin(job);
  await planned.promise;
  assert.deepEqual(attempted, []);
  speech.resolve();
  await work;
  assert.deepEqual(attempted.map(selection => selection.length), [48, 36]);
  const kept = attempted[1];
  assert.ok([5, 12, 41].every(index => kept.some(group => group.frameIndex === index)));
  assert.ok(kept.every(group => !Object.hasOwn(group, 'changeScore')));
  assert.equal(kept.at(0).startSeconds, 0);
  assert.equal(kept.at(-1).endSeconds, 48);
  assert.ok(kept.slice(1).every((group, index) => group.startSeconds === kept[index].endSeconds));
});

test('a keyframe scan timeout can reenter source preparation before seeking or encoding', async () => {
  const partial = { scanComplete: false, fallbackReason: 'frame_scan_timeout', keyframes: { groups: [] } };
  const { job, begin } = fallbackFixture({
    plan: async () => partial,
    canRetrySource: () => true,
    seekKeyframes: () => assert.fail('Do not seek until after attempting the lower source.'),
    renderVisual: () => assert.fail('Do not encode a source that is about to be replaced.'),
  });
  assert.equal(await begin(job), 'frame_scan_timeout');
  assert.equal(job.preflight, partial);
  assert.equal(job.modeUsed, 'pending');
});
