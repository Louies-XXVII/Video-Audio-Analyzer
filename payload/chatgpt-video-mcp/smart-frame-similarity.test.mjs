import assert from 'node:assert/strict';
import test from 'node:test';
import { canMergeFrames, createFrameSimilarity } from './smart-frame-similarity.mjs';

const width = 160;
const height = 90;
const dimensions = { width, height };
const canMerge = createFrameSimilarity(dimensions);

function solid(value) {
  return Buffer.alloc(width * height * 3, value);
}

function patch(frame, left, top, w, h, [r, g, b]) {
  for (let y = top; y < top + h; y++) {
    for (let x = left; x < left + w; x++) {
      const i = (y * width + x) * 3;
      frame[i] = r;
      frame[i + 1] = g;
      frame[i + 2] = b;
    }
  }
  return frame;
}

test('repeated frames and mild image noise can merge', () => {
  const original = solid(64);
  const repeated = Buffer.from(original);
  const noisy = original.map((value, index) => value + index % 5 - 2);
  assert.equal(canMerge(repeated, original, original), true);
  assert.equal(canMerge(noisy, repeated, original), true);
});

test('adjacent and baseline comparisons independently prevent a gradual drift', () => {
  const baseline = solid(64);
  const middle = solid(70);
  const next = solid(76);
  assert.equal(canMerge(middle, baseline, baseline), true);
  assert.equal(canMerge(next, middle, middle), true);
  assert.equal(canMerge(next, middle, baseline), false);
  assert.equal(canMerge(middle, solid(84), baseline), false);
});

test('a changed subtitle stroke can outweigh a high whole-frame score', () => {
  const withText = patch(solid(65), 42, 71, 15, 4, [104, 104, 104]);
  const changedText = patch(Buffer.from(withText), 45, 72, 3, 1, [81, 81, 81]);
  assert.equal(canMerge(changedText, withText, withText), false);
});

test('small motion and localized color changes preserve representative frames', () => {
  const left = patch(solid(70), 63, 32, 5, 4, [98, 50, 70]);
  const right = patch(solid(70), 64, 32, 5, 4, [98, 50, 70]);
  assert.equal(canMerge(right, left, left), false);
});

test('a true scene change is protected', () => {
  const before = solid(98);
  assert.equal(canMerge(solid(150), before, before), false);
});

test('the global score respects the configurable threshold', () => {
  const baseline = solid(100);
  const before = solid(104);
  assert.equal(canMergeFrames(before, baseline, baseline, dimensions), true);
  assert.equal(canMergeFrames(before, baseline, baseline, { ...dimensions, threshold: 0.99 }), false);
});

test('inconsistent dimensions and incomplete frames are rejected', () => {
  assert.throws(() => createFrameSimilarity({ width: 0, height }), RangeError);
  assert.throws(() => canMerge(Buffer.alloc(12), solid(80), solid(80)), TypeError);
});