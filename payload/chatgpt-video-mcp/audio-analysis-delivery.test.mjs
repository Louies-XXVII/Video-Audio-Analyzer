
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeAudioEvidence, compactAudioAnalysis, mergeAudioAnalysis, sustainedMixedMusicRanges } from './audio-analysis-delivery.mjs';
import { analyzeWithRust, parseRustAudioReport } from './audio-analyzer-rs.mjs';
import { prepare } from './audio-dsp/analyze.js';
import { loudness } from './audio-dsp/audio.js';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

test('mixed-track recovery requires sustained adjacent music windows and preserves an existing whole-track music result', () => {
  const mixed = { status: 'ready', content: { kind: 'unclear', timeByKind: { speech: 30, music: 25 } } };
  const windows = ['speech', 'music', 'music', 'unclear', 'music', 'speech', 'music', 'music']
    .map((kind, index) => ({ kind, startSeconds: index * 10, endSeconds: (index + 1) * 10 }));
  assert.deepEqual(sustainedMixedMusicRanges(mixed, windows), [
    { startSeconds: 10, endSeconds: 30 }, { startSeconds: 60, endSeconds: 80 },
  ]);
  assert.deepEqual(sustainedMixedMusicRanges(mixed, windows.slice(2, 6)), []);
  assert.deepEqual(sustainedMixedMusicRanges(mixed, windows.map(w => ({ ...w, kind: 'speech' }))), []);
  assert.deepEqual(sustainedMixedMusicRanges({ ...mixed, content: { ...mixed.content, kind: 'music' } }, windows), []);
});

const dsh = {
  analyzedSeconds: 22,
  truncated: false,
  rhythm: { bpm: 98, beats: [0, 0.61, 1.22] },
  content: { kind: 'music' },
  loudness: { medianRmsDbfs: -19, rmsDbfs: [{ t: 0, db: -19 }] },
};
const rust = {
  analyzedSeconds: 22,
  timbre: { mfcc: Array.from({ length: 13 }, (_, index) => index) },
  hpss: { harmonicRatio: 0.7, percussiveRatio: 0.3 },
  loudness: { integratedLufs: -13, truePeakDbtp: -1, loudnessRangeLu: 3 },
  stereo: { averageWidth: 0.32, averagePhaseCorrelation: 0.11 },
};

test('Rust reports are parsed into typed audio-only metrics without sharing file paths or duplicated BPM', () => {
  const result = parseRustAudioReport([
    'File: C:/private/private.wav',
    'Section: 0.0s–22.0s | Duration: 22.00 sec | Sample rate: 48000 Hz',
    'MFCCs (timbre): [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]',
    'Tempo: 99.1 BPM',
    'Percussive ratio: 0.300 — harmony-dominated',
    'Integrated: -13.0 LUFS',
    'True peak: -1.0 dBTP',
    'Loudness range: 3.0 LU',
    'Phase correlation: 0.110 avg, -0.213 min',
    'Stereo width: 0.320 avg, 0.421 max',
    '# time_s\tperc_ratio\tphase_corr\tstereo_w',
    '0.50\t0.300\t0.11\t0.320',
  ].join('\n'));
  assert.equal(result.timbre.mfcc.length, 13);
  assert.deepEqual(result.hpss, rust.hpss);
  assert.deepEqual(result.loudness, rust.loudness);
  assert.equal(result.stereo.averageWidth, 0.32);
  assert.equal(result.timeSeries[0].timeSeconds, 0.5);
  assert.doesNotMatch(JSON.stringify(result), /private|bpm/i);
});

test('combined delivery keeps one BPM and one global loudness group and retains its time series', () => {
  const payload = mergeAudioAnalysis(dsh, rust);
  assert.deepEqual(payload.engines, ['dsh-better-ears', 'audio-analyzer-rs']);
  assert.equal(payload.rhythm.bpm, 98);
  assert.equal(payload.loudness.integratedLufs, -13);
  assert.equal(payload.loudness.medianRmsDbfs, undefined);
  assert.deepEqual(payload.loudness.rmsDbfs, dsh.loudness.rmsDbfs);
});

test('Rust harmony can corroborate an unclear tonal track with little speech without relabeling its windows', () => {
  const content = { kind: 'unclear', timeByKind: { unclear: 65, music: 25, speech: 10 } };
  const js = { ...dsh, analyzedSeconds: 100, content, tonality: { key: 'C major', confidence: 0.4 } };
  const harmonic = { ...rust, hpss: { harmonicRatio: 0.55 } };
  const result = mergeAudioAnalysis(js, harmonic);
  assert.equal(result.content.kind, 'music');
  assert.deepEqual(result.content.timeByKind, content.timeByKind);
  assert.equal(js.content.kind, 'unclear');

  const spoken = { ...js, content: { ...content, timeByKind: { unclear: 60, music: 25, speech: 15 } } };
  assert.equal(mergeAudioAnalysis(spoken, harmonic).content.kind, 'unclear');
  assert.equal(mergeAudioAnalysis({ ...js, tonality: { confidence: 0.39 } }, harmonic).content.kind, 'unclear');
  assert.equal(mergeAudioAnalysis(js, { ...rust, hpss: { harmonicRatio: 0.54 } }).content.kind, 'unclear');
  assert.equal(mergeAudioAnalysis(js).content.kind, 'unclear');
  assert.equal(mergeAudioAnalysis({ ...js, content: { ...content, kind: 'speech' } }, harmonic).content.kind, 'speech');
});

test('audio evidence is complete when it fits, and compacts by actual serialized tokens and wire bytes', () => {
  const data = mergeAudioAnalysis({
    ...dsh,
    truncated: true,
    melody: { rangeName: 'C5–G5', contour: Array.from({ length: 500 }, (_, t) => ({ t, note: 'B5', hz: 987.8 })) },
  }, rust);
  const full = compactAudioAnalysis(data, { contextLimit: 50_000 });
  assert.equal(full.compacted, false);
  assert.equal(full.melody.contour.length, 500);
  for (const [contextLimit, maxBytes] of [[450, 2000], [2500, 800]]) {
    const reduced = compactAudioAnalysis(data, { contextLimit, maxBytes });
    assert.equal(reduced.compacted, true);
    assert.equal(reduced.truncated, true);
    assert.equal(reduced.analyzedSeconds, 22);
    assert.equal(reduced.rhythm.bpm, 98);
    assert.ok(estimateTranscriptTokens(reduced) <= contextLimit);
    assert.ok(Buffer.byteLength(JSON.stringify(reduced)) <= maxBytes);
    if (reduced.melody?.contour?.length > 1) {
      assert.equal(reduced.melody.contour[0].t, 0);
      assert.equal(reduced.melody.contour.at(-1).t, 499);
    }
  }
  assert.equal(compactAudioAnalysis(data, { contextLimit: 1 }), undefined);
});

const fixtureChord = '(sin(2*PI*261.6*t)+sin(2*PI*329.6*t)+sin(2*PI*392*t))';

async function withFixture(t, source = `aevalsrc=0.12*${fixtureChord}|0.08*${fixtureChord}:s=22050:d=4`) {
  const directory = await mkdtemp(join(tmpdir(), 'video-audio-engine-test-'));
  const input = join(directory, 'stereo sample.wav');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', source,
    '-c:a', 'pcm_s16le', input,
  ], { env: cleanEnv(), windowsHide: true, timeout: 10_000 });
  return { input, directory };
}

test('compacted DSP time series keeps both sides of key, stereo, energy, tempo and section changes', () => {
  const beats = Array.from({ length: 128 }, (_, index) => index < 82 ? index * 0.5 : 41 + (index - 81) * 0.25);
  const data = {
    status: 'ready',
    rhythm: { bpm: 120, beats },
    tonality: { key: 'C major', confidence: 0.87 },
    loudness: { integratedLufs: -13, rmsDbfs: Array.from({ length: 128 }, (_, t) =>
      ({ t, db: t < 37 ? -42 : -12 })) },
    structure: { sections: [{ start: 0, end: 43, label: 'A' }, { start: 43, end: 128, label: 'B' }] },
    timeSeries: Array.from({ length: 128 }, (_, timeSeconds) => ({
      timeSeconds, key: timeSeconds < 17 ? 'C major' : 'E minor',
      phaseCorrelation: timeSeconds < 71 ? 0.95 : -0.5,
    })),
  };
  const limit = 2100;
  const result = compactAudioAnalysis(data, { contextLimit: limit });
  assert.equal(result.compacted, true);
  assert.ok(result.estimatedTokens <= limit);
  const times = result.timeSeries.map(point => point.timeSeconds);
  assert.ok(times.length < data.timeSeries.length);
  for (const time of [0, 16, 17, 42, 43, 70, 71, 127]) assert.ok(times.includes(time), JSON.stringify(times));
  const loudnessTimes = result.loudness.rmsDbfs.map(point => point.t);
  for (const time of [0, 36, 37, 42, 43, 127]) assert.ok(loudnessTimes.includes(time));
  assert.ok(result.rhythm.beats.includes(beats[81]) && result.rhythm.beats.includes(beats[82]));
  assert.deepEqual(result.tonality, data.tonality);
  assert.equal(result.loudness.integratedLufs, -13);
  assert.deepEqual(result.structure, data.structure);

  const dense = { ...data, chords: { segments: Array.from({ length: 400 }, (_, i) => ({
    start: i * 0.32, end: (i + 1) * 0.32, label: ['C', 'G', 'Am', 'F'][i % 4],
  })) } };
  const tight = compactAudioAnalysis(dense, { contextLimit: limit });
  assert.ok(tight.estimatedTokens <= limit);
  assert.ok(tight.chords.segments.length < dense.chords.segments.length);
  assert.ok(tight.timeSeries.some(point => point.timeSeconds === 16));
  assert.ok(tight.timeSeries.some(point => point.timeSeconds === 17));
  assert.ok(tight.loudness.rmsDbfs.some(point => point.t === 36));
  assert.ok(tight.loudness.rmsDbfs.some(point => point.t === 37));
  assert.deepEqual(tight.structure.sections, data.structure.sections);
});

test('missing Rust executable silently keeps actual JS DSP results', async (t) => {
  const { input, directory } = await withFixture(t);
  assert.equal(await analyzeWithRust(input, { directory, executable: null }), undefined);
  const evidence = await analyzeAudioEvidence(input, { contextLimit: 10_000, directory, rustExecutable: null });
  assert.equal(evidence.status, 'ready');
  assert.deepEqual(evidence.engines, ['dsh-better-ears']);
  assert.equal(evidence.truncated, false);
  assert.ok(evidence.analyzedSeconds >= 3.9);
  assert.ok(evidence.content.kind);
  assert.ok(evidence.loudness.rmsDbfs.length);
});

test('audio evidence honors its assigned context above the former 12,000-token cap', { timeout: 90_000 }, async t => {
  const { input, directory } = await withFixture(t,
    'aevalsrc=(0.08+0.025*sin(2*PI*0.4*t))*(sin(2*PI*220*t)+0.2*sin(2*PI*440*t)):s=8000:d=222');
  const options = { contextLimit: 55_000, directory, rustExecutable: null, preflight: {} };
  const raw = await analyzeAudioEvidence(input, { ...options, deferCompaction: true });
  assert.equal(raw.status, 'ready');
  assert.ok(estimateTranscriptTokens(raw) > 12_000);
  const evidence = await analyzeAudioEvidence(input, options);
  assert.equal(evidence.status, 'ready');
  assert.equal(evidence.estimatedTokens, estimateTranscriptTokens(evidence));
  assert.ok(evidence.estimatedTokens > 12_000 && evidence.estimatedTokens <= 55_000);
  assert.deepEqual(evidence.rhythm.beats, raw.rhythm.beats);
  assert.deepEqual(evidence.melody.contour, raw.melody.contour);
  assert.deepEqual(evidence.coverage, { startSeconds: 0, endSeconds: 222, complete: true });
  assert.equal(evidence.tonality?.key, raw.tonality?.key);
  assert.equal(evidence.analyzedSeconds, raw.analyzedSeconds);

  const videoEvidence = await analyzeAudioEvidence(input, {
    ...options, mediaType: 'video', contextLimit: 4_000,
  });
  assert.equal(videoEvidence.status, 'ready');
  assert.equal(videoEvidence.compacted, true);
  assert.ok(videoEvidence.estimatedTokens <= 4_000);
  assert.deepEqual(videoEvidence.coverage, evidence.coverage);
});

test('bounded DSP reports the duration analyzed and flags the uncovered remainder', async (t) => {
  const { input } = await withFixture(t);
  const entry = await prepare(input, { maxSeconds: 1, cacheDecoded: false });
  assert.equal(entry.analyzedSeconds, 1);
  assert.equal(entry.truncated, true);
});

const bundledRustPath = fileURLToPath(new URL('./bin/mcp-server.exe', import.meta.url));
test('bundled MCP full_analysis contributes MFCC, HPSS, LUFS, stereo and time-series to an actual audio file', { skip: process.platform !== 'win32' || !existsSync(bundledRustPath) }, async (t) => {
  const { input, directory } = await withFixture(t);
  const evidence = await analyzeAudioEvidence(input, {
    contextLimit: 20_000, directory, rustExecutable: { path: bundledRustPath, mcp: true },
  });
  assert.deepEqual(evidence.engines, ['dsh-better-ears', 'audio-analyzer-rs']);
  assert.equal(evidence.timbre.mfcc.length, 13);
  assert.ok(Math.abs(evidence.hpss.harmonicRatio + evidence.hpss.percussiveRatio - 1) < 1e-5);
  assert.ok(Number.isFinite(evidence.loudness.integratedLufs));
  assert.ok(Number.isFinite(evidence.stereo.averageWidth));
  assert.ok(Number.isFinite(evidence.stereo.averagePhaseCorrelation));
  assert.ok(evidence.timeSeries.length >= 3);
  assert.doesNotMatch(JSON.stringify(evidence), /stereo sample\.wav/);
  const lower = await analyzeAudioEvidence(input, {
    contextLimit: 4_000, directory, rustExecutable: { path: bundledRustPath, mcp: true },
    deferCompaction: true,
  });
  assert.ok(lower.timeSeries.length < evidence.timeSeries.length,
    'the lower delivery limit should lower Rust time-series resolution before compaction');
});


test('mono Rust evidence keeps stereo metrics inapplicable and measures actual mono loudness', {
  skip: process.platform !== 'win32' || !existsSync(bundledRustPath),
}, async (t) => {
  const { input, directory } = await withFixture(t, 'sine=frequency=1000:sample_rate=48000:duration=4');
  const reference = await loudness(input);
  const native = await analyzeWithRust(input, { directory, executable: { path: bundledRustPath, mcp: true } });
  assert.deepEqual(native.stereo, { applicable: false });
  assert.ok(Number.isFinite(reference.integratedLufs));
  assert.ok(Math.abs(native.loudness.integratedLufs - reference.integratedLufs) < 0.3);
});

test('tight delivery keeps global audio measures and summarizes sections and chords through the tail', () => {
  const span = (index, label) => ({ start: index * 5, end: (index + 1) * 5, label,
    durationSeconds: 5, boundaryStrength: 0.744 });
  const source = mergeAudioAnalysis({
    ...dsh,
    durationSeconds: 650,
    analyzedSeconds: 650,
    coverage: { startSeconds: 0, endSeconds: 650, complete: true },
    tonality: { key: 'C major', confidence: 0.71 },
    melody: { contour: Array.from({ length: 2600 }, (_, i) => ({ t: i / 4, hz: 349.2 })) },
    structure: { method: 'local_window_sections',
      sections: Array.from({ length: 130 }, (_, i) => ({ ...span(i, 'A'), windowIndex: Math.floor(i / 6) })) },
    chords: { segments: Array.from({ length: 130 }, (_, i) => span(i, i < 100 ? 'C major' : 'F major')) },
  }, rust);
  const delivery = compactAudioAnalysis(source, { contextLimit: 580, maxBytes: 2400 });
  assert.equal(delivery.compacted, true);
  assert.equal(delivery.truncated, false);
  assert.deepEqual(delivery.coverage, { startSeconds: 0, endSeconds: 650, complete: true });
  assert.ok(delivery.structure.sections.length < 130);
  assert.equal(delivery.structure.method, 'local_window_sections');
  assert.ok(delivery.structure.sections.some(section => section.sectionCount > 1 && !section.dominantLabel),
    'sections from different source windows cannot imply a shared motif');
  assert.equal(delivery.structure.sections[0].start, 0);
  assert.equal(delivery.structure.sections.at(-1).end, 650);
  assert.equal(delivery.chords.segments.at(-1).end, 650);
  assert.ok(delivery.chords.mainChords.includes('F major'));
  assert.equal(delivery.content.kind, 'music');
  assert.equal(delivery.tonality.key, 'C major');
  assert.equal(delivery.rhythm.bpm, 98);
  assert.equal(delivery.loudness.integratedLufs, -13);
  assert.equal(delivery.timbre.mfcc.length, 13);
  assert.equal(delivery.stereo.averageWidth, 0.32);
  assert.ok(estimateTranscriptTokens(delivery) <= 580);
  assert.ok(Buffer.byteLength(JSON.stringify(delivery)) <= 2400);
});

test('audio evidence reports the media offset for a delayed audio track', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-audio-delay-test-'));
  const input = join(directory, 'delayed track.mkv');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32:rate=1:duration=8',
    '-itsoffset', '4', '-f', 'lavfi', '-i', `aevalsrc=0.12*${fixtureChord}:s=22050:d=3`,
    '-c:v', 'libx264', '-c:a', 'pcm_s16le', input,
  ], { env: cleanEnv(), windowsHide: true, timeout: 10_000 });
  const evidence = await analyzeAudioEvidence(input, { contextLimit: 10_000, directory, rustExecutable: null });
  assert.deepEqual(evidence.coverage, { startSeconds: 0, endSeconds: 3, complete: true });
  assert.equal(evidence.timelineOffsetSeconds, 4);
  const condensed = compactAudioAnalysis(evidence, { contextLimit: 300 });
  assert.equal(condensed.compacted, true);
  assert.equal(condensed.timelineOffsetSeconds, 4);
});

test('video-only media reports no audio without starting the transcription engine', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-no-track-test-'));
  const path = join(directory, 'picture-only.mp4');
  t.after(async () => {
    await unlink(path).catch(() => {});
    await rmdir(directory);
  });
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:d=1', '-an', path], {
    env: cleanEnv(), windowsHide: true, timeout: 10_000,
  });
  const { readFrameTranscript } = await import('./frame-transcript.mjs');
  const speech = await readFrameTranscript({ path }, directory, AbortSignal.timeout(10_000), async () => {
    assert.fail('a verified video-only source must skip the speech engine');
  });
  assert.equal(speech.status, 'unavailable');
  assert.equal(speech.reason, 'no_audio');
  assert.match(speech.message, /no audio track/i);
  const analysis = await analyzeAudioEvidence(path, { directory });
  assert.equal(analysis.status, 'skipped');
  assert.equal(analysis.reason, 'no_audio');
  assert.match(analysis.message, /no audio track/i);
  await assert.rejects(() => prepare(path), { code: 'no_audio' });
});

test('an explicitly video-only source short-circuits audio work even under an empty DSP budget', async () => {
  const path = 'missing-no-audio-file.mp4';
  const { readFrameTranscript } = await import('./frame-transcript.mjs');
  const speech = await readFrameTranscript({ path, hasAudio: false }, '.', AbortSignal.timeout(10_000), async () => {
    assert.fail('a known video-only source must skip the speech engine');
  });
  assert.equal(speech.reason, 'no_audio');
  assert.equal((await analyzeAudioEvidence(path, { hasAudio: false, contextLimit: 0 })).reason, 'no_audio');
});

test('a proven missing audio track after probing is soft while another speech failure is distinct', async () => {
  const { readFrameTranscript } = await import('./frame-transcript.mjs');
  const path = 'missing-audio-unknown.mp4';
  const run = engine => readFrameTranscript({ path }, '.', AbortSignal.timeout(10_000), engine);
  const speech = await run(async () => { throw Object.assign(new Error('no audio stream'), { code: 'no_audio' }); });
  assert.equal(speech.reason, 'no_audio');
  const failed = await run(async () => { throw new Error('decoder failed'); });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'audio_processing_failed');
});

test('audio gates skip silent tracks and speech-only videos before the heavy DSP passes', async t => {
  const silent = await withFixture(t, 'anullsrc=r=22050:cl=stereo:d=4');
  const unusableEngine = { path: process.execPath, mcp: false };
  const result = await analyzeAudioEvidence(silent.input, { directory: silent.directory, rustExecutable: unusableEngine });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'silent');
  assert.ok(result.message);

  const normal = await withFixture(t);
  const withoutBgm = await analyzeAudioEvidence(normal.input, {
    directory: normal.directory, mediaType: 'video', rustExecutable: unusableEngine,
    inspectAudio: async (_path, { mediaType }) => {
      assert.equal(mediaType, 'video');
      return { reason: 'no_obvious_bgm' };
    },
  });
  assert.deepEqual(withoutBgm, {
    status: 'skipped', reason: 'no_obvious_bgm',
    summary: '未检测到明显背景音乐，已跳过乐理与音色分析',
  });
});

test('classifier errors fail in isolation and a broken installed Rust engine falls back to working JS', async t => {
  const { input, directory } = await withFixture(t);
  const classifierFailure = await analyzeAudioEvidence(input, {
    directory, inspectAudio: async () => { throw new Error('classifier ran out of resources'); },
  });
  assert.equal(classifierFailure.status, 'failed');
  assert.equal(classifierFailure.reason, 'audio_analysis_failed');
  const installedEngineFailure = await analyzeAudioEvidence(input, {
    directory, rustExecutable: { path: process.execPath, mcp: false },
  });
  assert.equal(installedEngineFailure.status, 'ready');
  assert.deepEqual(installedEngineFailure.engines, ['dsh-better-ears']);
});

async function musicVideo(t, duration, segments, speechMix = [], audioOnly = false) {
  const directory = await mkdtemp(join(tmpdir(), 'isolated-music-video-'));
  const input = join(directory, audioOnly ? 'music-fixture.wav' : 'music-fixture.mkv');
  t.after(async () => {
    await unlink(input).catch(() => {});
    await rmdir(directory);
  });
  const music = segments.map(({ start, end, notes, beatSeconds }) => {
    const chord = notes.map(hz => 'sin(2*PI*' + hz + '*t)').join('+');
    const phase = 'mod(t-' + start + ',' + beatSeconds + ')';
    const clicks = 'exp(-' + phase + '*30)*cos(2*PI*110*t)';
    return 'gte(t\,' + start + ')*lt(t\,' + end + ')*(0.05*(' + chord + ')+0.54*' + clicks + ')';
  }).join('+');
  const speech = fileURLToPath(new URL('../video-extract-mcp-0.16.2/tests/fixtures/speech.wav', import.meta.url));
  const musicIndex = audioOnly ? 0 : 1;
  const overlay = speechMix.length ? [
    '-stream_loop', '-1', '-i', speech, '-filter_complex',
    '[' + (musicIndex + 1) + ":a]volume='0.65*(" + speechMix.map(([start, end]) => 'between(t,' + start + ',' + end + ')').join('+') +
      ")':eval=frame[voice];[" + musicIndex + ':a][voice]amix=inputs=2:duration=first:normalize=0[mix]',
    ...(!audioOnly ? ['-map', '0:v:0'] : []), '-map', '[mix]',
  ] : [];
  execFileSync(ffmpegPath, [
    '-v', 'error',
    ...(!audioOnly ? ['-f', 'lavfi', '-i', 'color=size=32x32:rate=1:duration=' + duration] : []),
    '-f', 'lavfi', '-i', "aevalsrc='" + music + '|0.7*(' + music + ")':s=16000:d=" + duration,
    ...overlay, ...(!audioOnly ? ['-c:v', 'libx264'] : []), '-c:a', 'pcm_s16le', input,
  ], { env: cleanEnv(), windowsHide: true, timeout: 15_000 });
  return { input, directory };
}

const nativeAvailable = process.platform === 'win32' && existsSync(bundledRustPath);
const fixtureC = { notes: [261.63, 329.63, 392.00], beatSeconds: 0.5 };
const fixtureEm = { notes: [164.81, 196.00, 246.94], beatSeconds: 0.8 };

for (const mediaType of ['video', 'audio']) {
  test(`adjacent sustained arrangements report their independent music segments in ${mediaType}`, {
    timeout: 60_000,
  }, async t => {
    const { input, directory } = await musicVideo(t, 60, [
      { start: 0, end: 30, ...fixtureC }, { start: 30, end: 60, ...fixtureEm },
    ], [], mediaType === 'audio');
    const raw = [];
    const result = await analyzeAudioEvidence(input, { directory, mediaType, rustExecutable: null, contextLimit: 1800,
      onMusicAnalysis: evidence => raw.push(evidence) });
    assert.equal(result.status, 'ready');
    assert.equal(result.mode, 'music_segments');
    const extents = report => report.segments.map(({ segmentIndex, startSeconds, endSeconds }) => [segmentIndex, startSeconds, endSeconds]);
    assert.deepEqual(extents(result), [[0, 0, 30], [1, 30, 60]]);
    assert.equal(raw.length, 1);
    assert.deepEqual(extents(raw[0]), extents(result));
    assert.equal(raw[0].audioTrackDurationSeconds, 60);
    assert.equal(raw[0].estimatedTokens, undefined);
    assert.equal(raw[0].segments[0].arrangementWindows, undefined);
    const [first, second] = result.segments;
    assert.ok(Math.abs(first.rhythm.bpm - 120) < 2);
    assert.ok(Math.abs(second.rhythm.bpm - 75) < 2);
    assert.notEqual(first.tonality.key, second.tonality.key);
  });
}

test('a double-tempo reading within one key does not split an otherwise continuous track', {
  timeout: 60_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 60, [
    { start: 0, end: 30, ...fixtureC, beatSeconds: 0.6 },
    { start: 30, end: 60, ...fixtureC, beatSeconds: 0.3 },
  ], [], true);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'audio', rustExecutable: null });
  assert.equal(result.status, 'ready');
  assert.equal(result.mode, undefined);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 60, complete: true });
});

test('an extended speech bridge also separates pure audio below the global speech share threshold', {
  timeout: 60_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 100, [
    { start: 0, end: 35, ...fixtureC }, { start: 65, end: 100, ...fixtureEm },
  ], [[35, 65]], true);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'audio', rustExecutable: null, contextLimit: 1800 });
  assert.equal(result.mode, 'music_segments');
  assert.equal(result.segments.length, 2);
  const [first, second] = result.segments;
  assert.ok(first.endSeconds < 42 && second.startSeconds > 58,
    JSON.stringify(result.segments.map(({ startSeconds, endSeconds }) => [startSeconds, endSeconds])));
});

test('an isolated 20-second music bed between long silences is delivered as its own segment', {
  skip: !nativeAvailable, timeout: 45_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 84, [{ start: 32, end: 52, ...fixtureC }]);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'video', contextLimit: 1500 });
  assert.equal(result.status, 'ready');
  assert.equal(result.mode, 'music_segments');
  assert.equal(result.segments.length, 1);
  const { startSeconds, endSeconds, timbre } = result.segments[0];
  assert.ok(Math.abs(startSeconds - 32) < 1, JSON.stringify(result.segments.map(({ startSeconds, endSeconds }) => [startSeconds, endSeconds])));
  assert.ok(Math.abs(endSeconds - 52) < 1);
  assert.equal(timbre.mfcc.length, 13);
});

test('two separated musical passages deliver independent tempo, key and timbre within the video budget', {
  skip: !nativeAvailable, timeout: 45_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 45, [
    { start: 3, end: 17, ...fixtureC }, { start: 27, end: 42, ...fixtureEm },
  ]);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'video', contextLimit: 1500, maxBytes: 6000 });
  assert.equal(result.mode, 'music_segments');
  assert.equal(result.rhythm, undefined);
  assert.equal(result.tonality, undefined);
  assert.equal(result.segments.length, 2);
  const [first, second] = result.segments;
  assert.ok(first.endSeconds < second.startSeconds);
  assert.ok(first.startSeconds < 4 && second.startSeconds > 26);
  assert.ok(Number.isFinite(first.rhythm.bpm));
  assert.ok(Number.isFinite(second.rhythm.bpm));
  assert.notEqual(first.rhythm.bpm, second.rhythm.bpm);
  assert.notEqual(first.tonality.key, second.tonality.key);
  assert.equal(first.timbre.mfcc.length, 13);
  assert.equal(second.timbre.mfcc.length, 13);
  assert.notDeepEqual(first.timbre.mfcc, second.timbre.mfcc);
  assert.equal(result.compacted, true);
  assert.ok(estimateTranscriptTokens(result) <= 1500);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 6000);
});

test('continuous video music and pure audio keep the full-track evidence shape', async t => {
  const { input, directory } = await withFixture(t);
  const analyze = (mediaType, musicSegments) => analyzeAudioEvidence(input, {
    directory, mediaType, rustExecutable: null, inspectAudio: async () => ({ musicSegments }),
  });
  const continuous = await analyze('video', [{ startSeconds: 0.3, endSeconds: 3.8 }]);
  const pureAudio = await analyze('audio', [{ startSeconds: 0, endSeconds: 1 }, { startSeconds: 2, endSeconds: 3 }]);
  for (const result of [continuous, pureAudio]) {
    assert.equal(result.status, 'ready');
    assert.equal(result.mode, undefined);
    assert.equal(result.segments, undefined);
    assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 4, complete: true });
  }
});

test('segment compaction keeps independent time ranges under a constrained wire budget', () => {
  const fixture = {
    status: 'ready', mode: 'music_segments', durationSeconds: 130,
    detectedSegmentCount: 10, omittedSegmentCount: 2, engines: ['dsh-better-ears'],
    segments: Array.from({ length: 8 }, (_, index) => ({
      segmentIndex: index + 2, startSeconds: index * 15, endSeconds: index * 15 + 4, status: 'ready',
      rhythm: { bpm: 70 + index, beats: Array.from({ length: 30 }, (_, point) => index * 15 + point / 10) },
      tonality: { key: 'E minor' },
    })),
  };
  const compact = compactAudioAnalysis(fixture, { contextLimit: 580, maxBytes: 1600 });
  assert.equal(compact.mode, 'music_segments');
  assert.equal(compact.compacted, true);
  assert.equal(compact.omittedSegmentCount, 2);
  assert.equal(compact.segments.length, 8);
  assert.equal(compact.segments[0].startSeconds, 0);
  assert.equal(compact.segments.at(-1).endSeconds, 109);
  assert.deepEqual(compact.segments.map(segment => segment.segmentIndex), [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(estimateTranscriptTokens(compact) <= 580);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 1600);
});

test('an MV with voice and changes in drums keeps whole-track analysis despite a brief gate hit', {
  skip: !nativeAvailable, timeout: 45_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 36, [
    { start: 0, end: 12, ...fixtureC }, { start: 12, end: 24, ...fixtureEm },
    { start: 24, end: 36, ...fixtureC },
  ], [[4, 32]]);
  const { inspectAudioForAnalysis } = await import('./audio-preflight.mjs');
  assert.deepEqual(await inspectAudioForAnalysis(input, { mediaType: 'video' }), {});
  const result = await analyzeAudioEvidence(input, {
    directory, mediaType: 'video', contextLimit: 1500,
    // A gate hit is only enough to permit analysis. Legacy precise timing must not override the whole track.
    inspectAudio: async () => ({ musicSegments: [{ startSeconds: 10, endSeconds: 13.6 }] }),
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.mode, undefined);
  assert.equal(result.segments, undefined);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 36, complete: true });
  assert.deepEqual(result.engines, ['dsh-better-ears', 'audio-analyzer-rs']);
  assert.ok(result.rhythm.bpm > 0);
  assert.equal(result.timbre.mfcc.length, 13);
  assert.equal(result.windowSummaries, undefined);
});

test('a long speech-only bridge can separate two independent video music passages', {
  skip: !nativeAvailable, timeout: 45_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 50, [
    { start: 0, end: 12, ...fixtureC }, { start: 35, end: 50, ...fixtureEm },
  ], [[12, 35]]);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'video', contextLimit: 1500 });
  assert.equal(result.mode, 'music_segments');
  assert.equal(result.segments.length, 2);
  const [first, second] = result.segments;
  assert.ok(first.endSeconds < 19 && second.startSeconds > 28, JSON.stringify(result.segments.map(({ startSeconds, endSeconds }) => [startSeconds, endSeconds])));
  assert.notEqual(first.tonality.key, second.tonality.key);
});

test('a brief voice bridge does not split video music when speech is under 35% of the audible track', {
  skip: !nativeAvailable, timeout: 45_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 40, [
    { start: 0, end: 15, ...fixtureC }, { start: 23, end: 40, ...fixtureEm },
  ], [[15, 23]]);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'video', contextLimit: 1500 });
  assert.equal(result.status, 'ready');
  assert.equal(result.mode, undefined);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 40, complete: true });
});

test('a silent intro alone does not crop an otherwise continuous video music bed', {
  skip: !nativeAvailable, timeout: 45_000,
}, async t => {
  const { input, directory } = await musicVideo(t, 24, [{ start: 7, end: 24, ...fixtureC }]);
  const result = await analyzeAudioEvidence(input, { directory, mediaType: 'video', contextLimit: 1500 });
  assert.equal(result.status, 'ready');
  assert.equal(result.mode, undefined);
  assert.deepEqual(result.coverage, { startSeconds: 0, endSeconds: 24, complete: true });
});
