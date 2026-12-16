import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import {
  renderUniformAudioSpectrum, spectrogramImageGeometry, spectrogramTimelinePointCount,
} from './audio-spectrum.mjs';
import { ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);

function columns(result) {
  const { image, width, height, pointCount, startSeconds, endSeconds, pointsPerSecond } = result;
  assert.equal(image.readUInt32BE(16), width);
  assert.equal(image.readUInt32BE(20), height);
  const data = [];
  for (let cursor = 8; cursor < image.length;) {
    const length = image.readUInt32BE(cursor);
    if (image.toString('ascii', cursor + 4, cursor + 8) === 'IDAT') {
      data.push(image.subarray(cursor + 8, cursor + 8 + length));
    }
    cursor += length + 12;
  }
  const pixels = inflateSync(Buffer.concat(data));
  return Array.from({ length: pointCount }, (_, index) => {
    const gridWidth = Math.min(pointCount, pointsPerSecond * (endSeconds - startSeconds));
    const x = 48 + Math.floor(index * (width - 112) / gridWidth);
    return Array.from({ length: 128 }, (_, y) => pixels[(36 + y) * (width + 1) + 1 + x]);
  });
}

function peakHz(column) {
  return (127 - column.indexOf(Math.max(...column))) * 12000 / 127;
}

test('spectrogram geometry and grid enforce the point bounds and stop at fractional video end', () => {
  assert.deepEqual(spectrogramImageGeometry(1), { width: 416, height: 192 });
  assert.deepEqual(spectrogramImageGeometry(1936), { width: 2048, height: 192 });
  assert.throws(() => spectrogramImageGeometry(1937), RangeError);
  assert.equal(spectrogramTimelinePointCount(0.28, 25), 7);
  assert.equal(spectrogramTimelinePointCount(3.12, 7), 22);
  assert.equal(spectrogramTimelinePointCount(10, 4), 0);
  assert.equal(spectrogramTimelinePointCount(10, 31), 0);
  assert.equal(spectrogramTimelinePointCount(10, 5), 50);
  assert.equal(spectrogramTimelinePointCount(10, 30), 300);
});

test('separate PNG pages use the same original-video grid and maintain pitch across an FFT boundary', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'uniform-spectrogram-'));
  try {
    const path = join(workspace, 'two-pitches.mov');
    await run(ffmpegPath, [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=24000:duration=1.56',
      '-f', 'lavfi', '-i', 'sine=frequency=3800:sample_rate=24000:duration=1.56',
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1', '-c:a', 'pcm_s16le', path,
    ]);
    const chart = (startPoint, pointCount) => renderUniformAudioSpectrum({ path }, {
      startPoint, pointCount, pointsPerSecond: 7, durationSeconds: 3.12,
    }, workspace);
    const [whole, before, after] = await Promise.all([chart(0, 22), chart(0, 8), chart(8, 14)]);
    for (const rendered of [whole, before, after]) assert.equal(rendered.status, 'ok', rendered.reason);
    assert.equal(before.endSeconds, after.startSeconds);
    assert.equal(after.firstPointSeconds, 8 / 7);
    assert.equal(after.lastPointSeconds, 21 / 7);
    assert.equal(after.endSeconds, 3.12);
    const complete = columns(whole);
    const split = [...columns(before), ...columns(after)];
    assert.equal(split.length, 22);
    for (const i of [4, 7, 8, 15, 20]) {
      const expectedFrequency = i < 11 ? 1000 : 3800;
      assert(Math.abs(peakHz(complete[i]) - expectedFrequency) < 125);
      assert.equal(peakHz(split[i]), peakHz(complete[i]));
      assert(Math.abs(Math.max(...split[i]) - Math.max(...complete[i])) <= 2);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('spectrogram budget backs off to five samples per second while covering the 620-second tail', async t => {
  const { createSmartFrameSpectrogram } = await import('./smart-frame-spectrogram.mjs');
  const { defaultFrameBudget, resolveVideoFrameBudget } = await import('./video-frame-budget.mjs');
  const durationSeconds = 620;
  const directory = await mkdtemp(join(tmpdir(), 'spectrogram-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const frameSettings = { ...defaultFrameBudget, maxResponseBytes: 30_000 };
  const { prepareSpectrogram, nextSpectrogram } = createSmartFrameSpectrogram({
    async renderSpectrogram(_source, { pointCount, pointsPerSecond }) {
      return { status: 'ok', mimeType: 'image/png',
        image: Buffer.alloc(pointsPerSecond > 5 ? 28_000 : 1024),
        ...spectrogramImageGeometry(pointCount) };
    },
    releaseFinished() {},
  });
  const job = {
    modeUsed: 'audio', mediaType: 'audio', includeSpectrogram: true, source: { status: 'ok' },
    controller: new AbortController(), frameSettings, directory,
    visualBudget: resolveVideoFrameBudget(frameSettings, { durationSeconds, mediaType: 'audio', transcriptTokens: 0 }),
  };
  prepareSpectrogram(job);
  const first = await nextSpectrogram(job, 0);
  assert.equal(first.data.status, 'ready');
  assert.equal(first.data.startSeconds, 0);
  assert.equal(first.data.samplesPerSecond, 5);
  const last = await nextSpectrogram(job, first.data.nextOffset);
  assert.equal(last.data.status, 'completed');
  assert.equal(last.data.endSeconds, durationSeconds);
  assert.equal(last.data.startSeconds, first.data.endSeconds);
  assert.equal(last.data.nextOffset, null);
});

test('a verified silent video reports no audio even when the spectrogram budget has no room', async () => {
  const { createSmartFrameSpectrogram } = await import('./smart-frame-spectrogram.mjs');
  const { defaultFrameBudget, resolveVideoFrameBudget } = await import('./video-frame-budget.mjs');
  const settings = { ...defaultFrameBudget, contextTokens: 1_000 };
  const { prepareSpectrogram, nextSpectrogram } = createSmartFrameSpectrogram({
    renderSpectrogram: () => assert.fail('Absent audio should not be rendered'),
    releaseFinished() {},
  });
  const job = {
    mediaType: 'video', modeUsed: 'full', includeSpectrogram: true, source: { status: 'ok', hasAudio: false },
    controller: new AbortController(), frameSettings: settings,
    visualBudget: resolveVideoFrameBudget(settings, { durationSeconds: 60, spectrogram: true }),
  };
  prepareSpectrogram(job);
  const page = await nextSpectrogram(job, 0);
  assert.equal(page.data.reason, 'no_audio');
  assert.equal(page.data.status, 'unavailable');
  assert.match(page.data.message, /no audio track/i);
  assert.equal(page.data.nextOffset, null);
  assert.equal(page.images, undefined);
});
