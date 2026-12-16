import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepare } from './audio-dsp/analyze.js';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

test('JS DSP decodes actual EOF past both historic limits and places the final audio change on its original timeline', {
  timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'js-audio-full-test-'));
  const input = join(directory, 'tail tone.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi',
    '-i', "aevalsrc=if(lt(t\\,600)\\,0.1*sin(2*PI*440*t)\\,0.3*sin(2*PI*660*t)):s=8000:d=607",
    '-c:a', 'pcm_s16le', input,
  ], { timeout: 15_000, env: cleanEnv(), windowsHide: true });

  const decoded = await prepare(input, { cacheDecoded: false, sr: 8000 });
  assert.equal(decoded.analyzedSeconds, 607);
  assert.equal(decoded.truncated, false);

  const { analyzeWithJs } = await import('./audio-analysis-js.mjs');
  const result = await analyzeWithJs(input, { durationSeconds: 180 });
  assert.equal(result.truncated, false);
  assert.equal(result.analyzedSeconds, 607);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 607, complete: true });
  assert.equal(result.structure.sections[0].start, 0);
  assert.equal(result.structure.sections.at(-1).end, 607);
  assert.ok(result.chords.mainChords.length > 0);
  assert.ok(result.melody.contour.some(({ t, hz }) => t > 600 && hz > 620 && hz < 700), 'late pitch evidence must use source offsets');
  const early = result.loudness.rmsDbfs.find(({ t }) => t === 0).db;
  const late = result.loudness.rmsDbfs.find(({ t }) => t >= 603).db;
  assert.ok(late > early + 8, 'the signal level rises in the final seven seconds');
});

test('JS DSP keeps confirmed music when an unclear texture occupies most of the track', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'js-audio-music-test-'));
  const input = join(directory, 'ambient track.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  const cluster = Array.from({ length: 12 }, (_, note) =>
    '0.02*sin(2*PI*' + (261.63 * 2 ** (note / 12)).toFixed(3) + '*t)').join('+');
  const chord = '0.17*sin(2*PI*261.626*t)+0.04*sin(2*PI*329.628*t)+0.05*sin(2*PI*391.995*t)';
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=' + cluster + ':s=8000:d=30',
    '-f', 'lavfi', '-i', 'aevalsrc=' + chord + ':s=8000:d=100',
    '-filter_complex', '[0:a]aloop=loop=5:size=240000,asetpts=N/SR/TB[texture];[texture][1:a]concat=n=2:v=0:a=1',
    '-c:a', 'pcm_s16le', input,
  ], { timeout: 15_000, env: cleanEnv(), windowsHide: true });

  const { analyzeWithJs } = await import('./audio-analysis-js.mjs');
  const result = await analyzeWithJs(input, { durationSeconds: 280 });
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 280, complete: true });
  assert.deepEqual(result.content, { kind: 'music', timeByKind: { unclear: 180, music: 100 } });
});

test('JS DSP analyzes independently selected music ranges and reports source-relative timestamps', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'js-audio-range-test-'));
  const input = join(directory, 'two chords.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  const firstChord = '0.17*sin(2*PI*261.626*t)+0.04*sin(2*PI*329.628*t)+0.05*sin(2*PI*391.995*t)';
  const secondChord = '0.17*sin(2*PI*369.994*t)+0.04*sin(2*PI*466.164*t)+0.05*sin(2*PI*554.365*t)';
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i',
    'aevalsrc=if(lt(t\\,9)\\,(' + firstChord + ')*(0.35+0.65*lt(mod(t\\,0.5)\\,0.12))\\,(' +
      secondChord + ')*(0.35+0.65*lt(mod(t\\,0.67)\\,0.12))):s=16000:d=18',
    '-c:a', 'pcm_s16le', input,
  ], { timeout: 15_000, env: cleanEnv(), windowsHide: true });

  const { analyzeWithJs } = await import('./audio-analysis-js.mjs');
  const ranges = [{ startSeconds: 1.25, endSeconds: 7.5 }, { startSeconds: 11.5, endSeconds: 17.75 }];
  const tracks = await Promise.all(ranges.map(range => analyzeWithJs(input, { ...range, durationSeconds: 18 })));
  for (let i = 0; i < tracks.length; i++) {
    const { startSeconds, endSeconds } = ranges[i];
    const track = tracks[i];
    assert.equal(track.analyzedSeconds, endSeconds - startSeconds);
    assert.deepEqual(track.coverage, { startSeconds, endSeconds, complete: true });
    assert.equal(track.truncated, false);
    const inRange = seconds => seconds >= startSeconds && seconds <= endSeconds;
    assert.ok(track.rhythm.onsetTimes.length > 1);
    assert.ok(track.rhythm.onsetTimes.every(inRange));
    assert.ok(track.rhythm.beats.every(inRange));
    assert.ok(track.melody.contour.length > 1);
    assert.ok(track.melody.contour.every(({ t }) => inRange(t)));
    assert.equal(track.loudness.rmsDbfs[0].t, startSeconds);
    assert.ok(track.loudness.rmsDbfs.every(({ t }) => inRange(t)));
    assert.ok(track.chords.segments.length > 0);
    assert.ok(track.chords.segments.every(({ start, end }) => inRange(start) && inRange(end)));
    assert.equal(track.structure.sections[0].start, startSeconds);
    assert.equal(track.structure.sections.at(-1).end, endSeconds);
  }
  assert.deepEqual(tracks.map(({ tonality }) => tonality.key), ['C major', 'F# major']);
  assert.deepEqual(tracks.map(({ melody }) => melody.medianNote.replace(/\d+$/, '')), ['C', 'F#']);
  const tempos = tracks.map(({ rhythm }) => rhythm.bpm);
  assert.ok(tempos.every(Number.isFinite) && Math.abs(tempos[0] - tempos[1]) > 10, JSON.stringify(tempos));
  const tail = await analyzeWithJs(input, { startSeconds: 17, endSeconds: 19 });
  assert.deepEqual(tail.coverage, { startSeconds: 17, endSeconds: 18, complete: false });
  assert.equal(tail.analyzedSeconds, 1);
  assert.equal(tail.truncated, true);
});

test('JS DSP seeks a delayed audio track while reporting its own time base', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'js-audio-mux-range-test-'));
  const input = join(directory, 'delayed track.mkv');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32:rate=1:duration=13',
    '-itsoffset', '4', '-f', 'lavfi', '-i',
    'aevalsrc=if(lt(t\\,4)\\,0.12*sin(2*PI*440*t)\\,0.12*sin(2*PI*660*t)):s=16000:d=8',
    '-c:v', 'libx264', '-c:a', 'pcm_s16le', input,
  ], { timeout: 15_000, env: cleanEnv(), windowsHide: true });

  const { analyzeWithJs } = await import('./audio-analysis-js.mjs');
  const range = await analyzeWithJs(input, { startSeconds: 4.5, endSeconds: 7.5, seekOffsetSeconds: 4 });
  assert.deepEqual(range.coverage, { startSeconds: 4.5, endSeconds: 7.5, complete: true });
  assert.equal(range.loudness.rmsDbfs[0].t, 4.5);
  assert.ok(range.melody.medianHz > 620 && range.melody.medianHz < 700, range.melody.medianHz);
});

test('JS DSP returns contiguous source-time windows with silence, music, and spoken evidence', async t => {
  const { fileURLToPath } = await import('node:url');
  const speech = fileURLToPath(new URL('../video-extract-mcp-0.16.2/tests/fixtures/speech.wav', import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), 'js-audio-summaries-'));
  const input = join(directory, 'music and voice.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  const chords = '(between(t,4,10)+between(t,24,31))*(0.1*sin(2*PI*261.63*t)+0.08*sin(2*PI*329.63*t)+0.1*sin(2*PI*392*t))';
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', "aevalsrc='" + chords + "':s=16000:d=35",
    '-stream_loop', '-1', '-i', speech, '-filter_complex',
    "[1:a]volume='between(t,10,24)':eval=frame[voice];[0:a][voice]amix=inputs=2:duration=first:normalize=0",
    '-c:a', 'pcm_s16le', input,
  ], { timeout: 15_000, env: cleanEnv(), windowsHide: true });

  const { analyzeWithJs } = await import('./audio-analysis-js.mjs');
  const result = await analyzeWithJs(input, { startSeconds: 2, endSeconds: 35, durationSeconds: 35 });
  const windows = result.windowSummaries;
  assert.equal(windows[0].startSeconds, 2);
  assert.equal(windows.at(-1).endSeconds, 35);
  assert.ok(windows.every((window, index) => Number.isFinite(window.medianDb) &&
    (window.bpm === null || window.bpm > 0) && (window.key === null || typeof window.key === 'string') &&
    Number.isFinite(window.keyConfidence) &&
    (index === 0 || window.startSeconds === windows[index - 1].endSeconds)));
  assert.equal(result.arrangementWindows[0].startSeconds, 2);
  assert.equal(result.arrangementWindows.at(-1).endSeconds, 35);
  const between = (start, end) => windows.filter(window => window.startSeconds >= start && window.endSeconds <= end);
  assert.ok(between(2, 4).every(window => window.kind === 'silent'));
  assert.ok(between(5, 9).every(window => window.kind === 'music'));
  assert.ok(between(11, 23).filter(window => window.kind === 'speech').length >= 8,
    between(11, 23).map(window => window.kind).join(','));
  assert.ok(between(25, 30).every(window => window.kind === 'music'));
  assert.ok(between(32, 35).every(window => window.kind === 'silent'));
});
