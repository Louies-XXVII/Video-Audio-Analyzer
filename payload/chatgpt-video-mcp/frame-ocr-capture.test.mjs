import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { stageFrameEvidence } from './frame-evidence-output.mjs';
import { decodeFrameSheets } from './frame-sheet-decoder.mjs';
import { seekKeyframeEvidence } from './seek-keyframe-evidence.mjs';
import { defaultFrameBudget, resolveVideoFrameBudget } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);
const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ocr-capture-%fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const path = join(directory, 'video.mp4');
  await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=4:duration=1',
    '-c:v', 'libx264', path], { env: cleanEnv(), timeout: 15_000, windowsHide: true });
  const budget = resolveVideoFrameBudget(defaultFrameBudget, { durationSeconds: 1, sourceWidth: 1280, sourceHeight: 720 });
  return { directory, source: { path }, budget, signal: AbortSignal.timeout(20_000) };
}

const selected = [0, 2, 3].map(frameIndex => ({ frameIndex, frameSeconds: frameIndex / 4,
  startSeconds: frameIndex / 4, endSeconds: (frameIndex + 1) / 4 }));

async function checkSnapshots(ocrFrames, pts) {
  assert.deepEqual(ocrFrames.map(frame => [frame.ptsMs, frame.startMs, frame.endMs]), pts.map(ms => [ms, ms, ms + 1]));
  for (const frame of ocrFrames) {
    const { width, height, format } = await sharp(frame.path).metadata();
    assert.deepEqual({ width, height, format }, { width: 960, height: 540, format: 'jpeg' });
  }
}

test('one visual decode captures only selected untiled source frames with exact PTS when opted in', async t => {
  const options = await fixture(t);
  const common = { ...options, groups: selected, expectedCount: selected.length, kind: 'source_stride' };
  let calls = 0;
  const decode = (path, directory, options) => { calls++; return decodeFrameSheets(path, directory, options); };
  const ordinary = await stageFrameEvidence({ ...common, decode });
  assert.equal(ordinary.ocrFrames, undefined);
  assert.ok((await readdir(common.directory)).every(name => !name.startsWith('ocr-frames-')));
  const captured = await stageFrameEvidence({ ...common, decode, captureOcr: true });
  assert.equal(calls, 2);
  assert.equal(captured.partial, false);
  assert.equal(captured.pages[0].sheets[0].frameRanges[1][0], 500);
  await checkSnapshots(captured.ocrFrames, [0, 500, 750]);
});

test('rejected visual sheets can still return private timestamp-verified OCR frames', async t => {
  const options = await fixture(t);
  const result = await stageFrameEvidence({ ...options, budget: { ...options.budget, maxImageBytes: 1 },
    groups: selected, expectedCount: selected.length, kind: 'source_stride', decode: decodeFrameSheets, captureOcr: true });
  assert.equal(result.budgetReason, 'image_transfer_limit');
  assert.equal(result.pages, undefined);
  assert.ok((await readdir(options.directory)).every(name => !name.startsWith('visual-')));
  await checkSnapshots(result.ocrFrames, [0, 500, 750]);
});

test('independently seeked keyframes reuse their original-pixel captures even when selecting a subset', async t => {
  const options = await fixture(t);
  const sought = await seekKeyframeEvidence({ ...options, durationSeconds: 1, maxFrames: 2, captureOcr: true });
  assert.equal(sought.complete, true);
  assert.equal(sought.groups.length, 2);
  const groups = sought.groups.slice(1);
  const result = await stageFrameEvidence({ ...options, groups, expectedCount: groups.length,
    kind: 'keyframes', decode: sought.decoderFor(groups), captureOcr: true });
  await checkSnapshots(result.ocrFrames, [750]);
});
