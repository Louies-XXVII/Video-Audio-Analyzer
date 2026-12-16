import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFrameOcr } from './frame-ocr.mjs';
import { probeLocalMedia } from './local-file-analysis.mjs';
import { getStagedVideo, listLocalVideos } from './local-video-registry.mjs';
import { probeFrameSource } from './smart-frame-plan.mjs';
import { linkedSubtitleTracks } from './subtitle-source.mjs';
import { mergeTranscriptWithSubtitles } from './subtitle-transcript.mjs';
import { createFrameBudgetStore } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath, ffprobePath } from './windows-runtime.mjs';

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'video-regressions-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  return directory;
}

test('native MP4 and MKV with a 60-second start keep their three-second duration and a delayed audio track preserves the video clock', {
  skip: process.platform !== 'win32',
}, async t => {
  const directory = await workspace(t);
  const output = join(directory, 'probe.json');
  function runNative(executable, args) {
    const descriptor = openSync(output, 'w');
    try {
      const result = spawnSync(executable, args, { stdio: ['ignore', descriptor, 'inherit'],
        windowsHide: true, env: cleanEnv(), timeout: 20_000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, args.join(' '));
    } finally { closeSync(descriptor); }
    return { stdout: readFileSync(output, 'utf8') };
  }
  const picture = ['-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=2:d=3'];
  for (const extension of ['mp4', 'mkv']) {
    const path = join(directory, 'late.' + extension);
    runNative(ffmpegPath, ['-nostdin', '-v', 'error', ...picture, '-an', '-c:v', 'mpeg4', '-bf', '0', '-output_ts_offset', '60', path]);
    const format = JSON.parse(runNative(ffprobePath, [
      '-v', 'error', '-show_entries', 'format=start_time,duration', '-of', 'json', path,
    ]).stdout).format;
    assert.equal(Number(format.start_time), 60);
    assert.equal(Number(format.duration), extension === 'mkv' ? 63 : 3);
    const local = await probeLocalMedia(path, undefined, runNative);
    const plan = await probeFrameSource({ source: { path }, runProbe: runNative });
    assert.equal(local.durationSeconds, 3);
    assert.equal(plan.durationSeconds, 3);
    assert.equal(plan.estimatedFrameCount, 6);
  }
  const path = join(directory, 'delayed.mkv');
  runNative(ffmpegPath, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=2:d=5',
    '-itsoffset', '3', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1',
    '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', path]);
  const info = await probeLocalMedia(path, undefined, runNative);
  const plan = await probeFrameSource({ source: { path }, runProbe: runNative });
  assert.equal(info.hasAudio, true);
  assert.equal(info.durationSeconds, 5);
  assert.equal(plan.durationSeconds, 5);
  assert.equal(plan.estimatedFrameCount, 10);
  const audio = JSON.parse(runNative(ffprobePath, [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=start_time', '-of', 'json', path,
  ]).stdout).streams[0];
  assert.equal(Number(audio.start_time), 3);
  const companion = join(directory, 'companion.mka');
  const late = join(directory, 'late.mkv');
  runNative(ffmpegPath, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1',
    '-c:a', 'pcm_s16le', '-output_ts_offset', '63', companion]);
  const withCompanion = await probeFrameSource({ source: { path: late, audioPath: companion },
    runProbe: async (...args) => runNative(...args) });
  assert.equal(withCompanion.durationSeconds, 3.25);
  assert.equal(withCompanion.estimatedFrameCount, 6);
});

test('OCR resumes after one failed batch and stops after two consecutive failures with partial frame counts', async () => {
  const frames = Array.from({ length: 84 }, (_, i) => ({ frameId: 'f' + i, ptsMs: i * 1000 }));
  for (const [failures, expected] of [
    [[2], { calls: [3, 24, 24, 24, 9], recognizedFrames: 60, reason: 'ocr_batch_incomplete' }],
    [[2, 3], { calls: [3, 24, 24], recognizedFrames: 3, reason: 'ocr_consecutive_failures' }],
  ]) {
    const calls = [];
    const ocr = createFrameOcr({ async recognize(batch) {
      calls.push(batch.length);
      if (failures.includes(calls.length)) throw new Error('fixture failure');
      return batch.map(frame => ({ frameId: frame.frameId, lines: [{
        text: 'Polar station measured temperature: ' + frame.ptsMs, score: 0.96, box: [.19, .28, .81, .325],
      }] }));
    } });
    const result = await ocr.analyze({ durationSeconds: 84, frames });
    assert.equal(result.status, 'partial');
    assert.deepEqual(calls, expected.calls);
    assert.deepEqual(result.coverageReport, { status: 'partial', reason: expected.reason,
      recognizedFrames: expected.recognizedFrames, totalFrames: 84 });
  }
  let clock = 0, calls = 0;
  const timed = createFrameOcr({ now: () => clock, async recognize(batch, { probe, remainingMs }) {
    calls++;
    assert.ok(remainingMs <= 120_000);
    if (!probe) { clock = 120_000; return []; }
    return batch.map(frame => ({ frameId: frame.frameId, lines: [{
      text: 'Polar station measured temperature: ' + frame.ptsMs, score: 0.96, box: [.19, .28, .81, .325],
    }] }));
  } });
  const partial = await timed.analyze({ durationSeconds: 84, frames });
  assert.equal(calls, 2);
  assert.equal(partial.coverageReport.reason, 'ocr_deadline');
  assert.equal(partial.coverageReport.recognizedFrames, 3);

  const controller = new AbortController();
  const cancellation = new Error('cancel during OCR');
  const ocr = createFrameOcr({ async recognize() { controller.abort(cancellation); throw cancellation; } });
  await assert.rejects(ocr.analyze({ durationSeconds: 84, frames, signal: controller.signal }), error => error === cancellation);
});

test('legacy one-sided OCR config can be saved, while a contradictory explicit update is rejected', async t => {
  const file = join(await workspace(t), 'budget.json');
  await writeFile(file, JSON.stringify({ contextTokens: 200_000, ocrMinTextSharePercent: 75 }));
  const store = createFrameBudgetStore(file);
  assert.deepEqual([store.get().ocrMinTextSharePercent, store.get().ocrMaxTextSharePercent, store.get().ocrShareLocked], [75, 75, true]);
  const saved = await store.updateAsync({ contextTokens: 100_000 });
  assert.equal(saved.contextTokens, 100_000);
  assert.equal(saved.ocrShareLocked, true);
  await assert.rejects(store.updateAsync({ ocrMinTextSharePercent: 25, ocrMaxTextSharePercent: 25, ocrShareLocked: false }),
    { code: 'invalid_budget' });
  assert.equal(store.get().ocrMinTextSharePercent, 75);
});

test('subtitles crossing either remote clip edge keep their intersecting time and the track reader receives input arguments', async t => {
  const directory = await workspace(t);
  const linkedTracks = linkedSubtitleTracks({ subtitles: { en: [{ ext: 'vtt', url: 'https://fixture.invalid/subtitles' }] } });
  const inputArgs = ['-protocol_whitelist', 'file'];
  const source = { inputArgs, subtitleClipStartMs: 10_000, subtitleMetadata: {
    durationMs: 3000, remoteDurationMs: 20_000, audioLanguage: 'en', linkedTracks,
  } };
  const result = await mergeTranscriptWithSubtitles({ status: 'unavailable', language: 'en', segments: [] }, source,
    directory, new AbortController().signal, { durationMs: 3000, async readTrack({ track, inputArgs: received }) {
      assert.equal(received, inputArgs);
      return { ...track, cues: [
        { id: 'first', text: 'The station recorded a first reading.', startMs: 9000, endMs: 11_500 },
        { id: 'second', text: 'The sensor recorded a second reading.', startMs: 11_500, endMs: 14_000 },
      ] };
    } });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.segments.map(segment => [segment.startSeconds, segment.endSeconds]), [[0, 1.5], [1.5, 3]]);
});

test('staged files whose path moved are flagged and the latest valid local video is selected', async t => {
  const localAppData = await workspace(t);
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  });
  const settings = join(localAppData, 'VideoAnalysis');
  await mkdir(settings);
  const valid = { localVideoId: '22222222-2222-4222-8222-222222222222', title: 'Keep.mp4',
    durationSeconds: 1, width: 1280, height: 720, path: join(localAppData, 'Keep.mp4') };
  await writeFile(valid.path, 'fixture');
  const { dev, ino, size, mtimeMs, ctimeMs } = await lstat(valid.path);
  valid.revision = [dev, ino, size, mtimeMs, ctimeMs].join(':');
  const missing = { ...valid, localVideoId: '11111111-1111-4111-8111-111111111111',
    title: 'Moved.mp4', path: join(localAppData, 'Moved.mp4') };
  await writeFile(join(settings, 'local-videos.json'), JSON.stringify([missing, valid]));
  const reply = await listLocalVideos();
  assert.deepEqual(reply.videos.map(item => [item.title, item.available, item.reason]),
    [['Moved.mp4', false, 'local_file_changed'], ['Keep.mp4', undefined, undefined]]);
  assert.equal(reply.latestLocalVideoId, valid.localVideoId);
  await assert.rejects(getStagedVideo(missing.localVideoId), { code: 'local_file_changed' });
});

