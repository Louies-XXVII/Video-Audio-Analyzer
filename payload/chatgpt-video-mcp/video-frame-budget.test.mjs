import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allocateEvidenceContext, evidenceModeWeights } from './evidence-allocation.mjs';
import { deliverMusicNotes } from './music-note-delivery.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import {
  computeSheetLayout,
  createFrameBudgetStore,
  defaultFrameBudget,
  estimateFrameOutput,
  estimateImageContextUnits,
  frameSheetDimensions,
  modelProfiles,
  resolveSpectrogramBudget,
  resolveVideoFrameBudget,
  settingsBounds,
  spectrogramContextDemand,
  spectrogramRange,
  validateFrameBudget,
  visualBudgetReason,
} from './video-frame-budget.mjs';

test('the checked-in budget keeps the release defaults for early stop and per-page bytes', async () => {
  const config = JSON.parse(await readFile(new URL('./video-frame-budget.json', import.meta.url), 'utf8'));
  assert.equal(config.allowModelEarlyStop, false);
  assert.equal(config.maxResponseBytes, 1_200_000);
  assert.equal(Object.hasOwn(config, 'maxVisualBytes'), false);
  assert.doesNotThrow(() => validateFrameBudget(config));
});

test('legacy chart demand and range default all page metadata fields independently', () => {
  const options = { durationSeconds: 75, spectrogram: true };
  const withDefaults = resolveVideoFrameBudget(defaultFrameBudget, options);
  const { spectrogramMetadataUnits, spectrogramFirstPageMetadataUnits, ...legacy } = withDefaults;
  assert.deepEqual(spectrogramContextDemand(legacy), spectrogramContextDemand(withDefaults));
  const plan = resolveSpectrogramBudget(withDefaults);
  assert.ok(plan.spectrogramCount > 0);
  const { spectrogramMetadataUnits: _units, spectrogramFirstPageMetadataUnits: _first, ...legacyPlan } = plan;
  assert.deepEqual(spectrogramRange(legacyPlan, 0), spectrogramRange(plan, 0));
  assert.equal(spectrogramRange({ ...legacyPlan, spectrogramFirstPageMetadataUnits: 50 }, 0).contextUnits,
    spectrogramRange(plan, 0).contextUnits + 50);
});

test('the OpenAI high-detail patch calculation uses image dimensions and its model multiplier', () => {
  assert.equal(estimateImageContextUnits(1290, 608), 935);
  assert.equal(estimateImageContextUnits(936, 438), 504);
  assert.equal(estimateImageContextUnits(1024, 1024), 1229);
  assert.equal(estimateImageContextUnits(2048, 2048), 3000);
  assert.equal(estimateImageContextUnits(4096, 512), 615);
});

test('model profiles validate saved settings and enforce independent response caps', () => {
  assert.equal(defaultFrameBudget.modelProfile, 'openai');
  assert.deepEqual(settingsBounds.modelProfile, ['openai', 'anthropic', 'google', 'generic']);
  assert.deepEqual(settingsBounds.maxResponseBytes, [1_200_000, 30_000, 8_000_000]);
  for (const unknown of ['unknown', 1, {}, null]) {
    assert.throws(() => validateFrameBudget({ modelProfile: unknown }), /modelProfile/);
  }
  for (const [modelProfile, cap] of Object.entries({
    openai: 1_200_000, anthropic: 4_000_000, google: 4_000_000, generic: 2_000_000,
  })) {
    const config = validateFrameBudget({ modelProfile, maxResponseBytes: 8_000_000 });
    assert.equal(resolveVideoFrameBudget(config).maxResponseBytes, cap);
    assert.equal(resolveVideoFrameBudget({ ...config, maxResponseBytes: 500_000 }).maxResponseBytes, 500_000);
    assert.equal(resolveVideoFrameBudget(config, { modelProfile: 'openai' }).maxResponseBytes, 1_200_000);
  }
  assert.throws(() => validateFrameBudget({ maxResponseBytes: 8_000_001 }), /maxResponseBytes/);
});

test('frame budget requires context beyond the text and reply reservations', () => {
  const reservations = { textTokens: 6000, outputReserveTokens: 8000 };
  for (const contextTokens of [13_999, 14_000]) {
    assert.throws(() => validateFrameBudget({ ...reservations, contextTokens }),
      { code: 'invalid_budget', message: /contextTokens/ });
  }
  const settings = validateFrameBudget({ ...reservations, contextTokens: 14_001 });
  assert.equal(resolveVideoFrameBudget(settings).netMediaContextUnits, 1);
});

test('job watchdog timeouts use bounded whole units and permit equal deadlines', () => {
  assert.deepEqual(settingsBounds.jobStallTimeoutSeconds, [900, 60, 7_200]);
  assert.deepEqual(settingsBounds.jobMaxDurationMinutes, [120, 10, 720]);
  for (const [jobStallTimeoutSeconds, jobMaxDurationMinutes] of [[60, 10], [600, 10], [7_200, 120], [7_200, 720]]) {
    assert.doesNotThrow(() => validateFrameBudget({ jobStallTimeoutSeconds, jobMaxDurationMinutes }));
  }
  for (const [key, values] of [
    ['jobStallTimeoutSeconds', [0, 59, 60.5, 7_201, '900', NaN, Infinity]],
    ['jobMaxDurationMinutes', [0, 9, 10.5, 721, '120', NaN, Infinity]],
  ]) {
    for (const value of values) {
      assert.throws(() => validateFrameBudget({ [key]: value }),
        { code: 'invalid_budget', message: new RegExp(key) });
    }
  }
  assert.throws(() => validateFrameBudget({ jobStallTimeoutSeconds: 601, jobMaxDurationMinutes: 10 }),
    { code: 'invalid_budget', message: /jobMaxDurationMinutes.*jobStallTimeoutSeconds/ });
});

test('legacy media percentages and the retired DSP cap are ignored during configuration and resolution', () => {
  const legacy = { audioAnalysisMaxTokens: 1000, imageContextPercent: 95, spectrogramSharePercent: 20 };
  for (const key of Object.keys(legacy)) assert.equal(Object.hasOwn(settingsBounds, key), false);
  assert.deepEqual(validateFrameBudget(legacy), defaultFrameBudget);
  assert.deepEqual(validateFrameBudget({ audioAnalysisMaxTokens: null }), defaultFrameBudget);
  const current = resolveVideoFrameBudget(legacy, { mediaType: 'audio', transcriptTokens: 0,
    mainContextLimit: 0, spectrogramContextLimit: 1000, audioAnalysisContextLimit: 40_000 });
  assert.equal(current.audioAnalysisContextLimit, 40_000);
  assert.equal(Object.hasOwn(current, 'audioAnalysisMaxTokens'), false);
});

test('a historical visual byte cap is dropped on read and rejected on new writes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-budget-legacy-bytes-'));
  const file = join(directory, 'budget.json');
  t.after(async () => {
    await rm(file, { force: true });
    await rmdir(directory);
  });
  await writeFile(file, JSON.stringify({ contextTokens: 82_000, maxResponseBytes: 250_000, maxVisualBytes: 30_000 }));
  const store = createFrameBudgetStore(file);
  assert.equal(store.get().contextTokens, 82_000);
  assert.equal(store.get().maxResponseBytes, 250_000);
  assert.equal(Object.hasOwn(store.get(), 'maxVisualBytes'), false);
  assert.equal(Object.hasOwn(settingsBounds, 'maxVisualBytes'), false);

  const before = await readFile(file, 'utf8');
  await assert.rejects(store.updateAsync({ maxVisualBytes: null, fallbackFrameLimit: 32 }),
    { code: 'invalid_budget', message: /maxVisualBytes/ });
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(store.get().fallbackFrameLimit, defaultFrameBudget.fallbackFrameLimit);
  const saved = await store.updateAsync({ fallbackFrameLimit: 32 });
  assert.equal(saved.contextTokens, 82_000);
  assert.equal(saved.maxResponseBytes, 250_000);
  assert.equal(saved.fallbackFrameLimit, 32);
  assert.equal(Object.hasOwn(saved, 'maxVisualBytes'), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), saved);
});

test('OCR range and engine choices validate the complete snapshot', () => {
  assert.deepEqual(settingsBounds.ocrMinTextSharePercent, [25, 0, 90]);
  assert.deepEqual(settingsBounds.ocrMaxTextSharePercent, [75, 0, 90]);
  assert.equal(defaultFrameBudget.ocrShareLocked, false);
  for (const [min, max, locked] of [[0, 0, true], [0, 75, false], [0, 90, false], [25, 25, true], [90, 90, true]]) {
    assert.doesNotThrow(() => validateFrameBudget({ ocrMinTextSharePercent: min, ocrMaxTextSharePercent: max,
      ocrShareLocked: locked }));
  }
  for (const [min, max, locked] of [[25, 25, false], [25, 75, true], [75, 25, false], [1.5, 75, false],
    [-1, 75, false], [0, 91, false], ['25', 75, false], [25, 75, 'false']]) {
    assert.throws(() => validateFrameBudget({ ocrMinTextSharePercent: min, ocrMaxTextSharePercent: max,
      ocrShareLocked: locked }), { code: 'invalid_budget' });
  }
  for (const [key, expected] of Object.entries({
    textCompressorEngine: ['builtin', 'auto', 'llmlingua2_small', 'llmlingua2_large', 'external_local'],
    ocrEngine: ['auto', 'off', 'rapidocr', 'external_local'],
    diarizationEngine: ['auto', 'off', 'sherpa_campplus', 'external_local'],
    audioSeparationEngine: ['auto', 'off', 'audio_separator', 'external_local'],
  })) {
    assert.deepEqual(settingsBounds[key], expected);
    assert.equal(defaultFrameBudget[key], expected[0]);
    assert.throws(() => validateFrameBudget({ [key]: 'remote' }), { code: 'invalid_budget' });
    for (const value of expected) {
      const off = key === 'ocrEngine' && value === 'off';
      const config = validateFrameBudget({ [key]: value, ...(off ? {
        ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 0, ocrShareLocked: true,
      } : {}) });
      assert.equal(resolveVideoFrameBudget(config)[key], value);
    }
  }
  assert.throws(() => validateFrameBudget({ ocrEngine: 'off' }), { code: 'invalid_budget' });
});

test('old OCR off and equal endpoints migrate, while rejected hot patches preserve bytes and revision', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-budget-ocr-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'budget.json');
  const range = ({ ocrMinTextSharePercent: min, ocrMaxTextSharePercent: max, ocrShareLocked: locked }) => [min, max, locked];
  await writeFile(file, JSON.stringify({ ocrEngine: 'off', ocrMinTextSharePercent: 25, ocrMaxTextSharePercent: 75 }));
  const store = createFrameBudgetStore(file);
  assert.deepEqual(range(store.get()), [0, 0, true]);
  assert.equal(store.get().ocrEngine, 'off');
  const next = await store.updateAsync({ ocrEngine: 'auto', ocrMinTextSharePercent: 0,
    ocrMaxTextSharePercent: 90, ocrShareLocked: false });
  assert.deepEqual(range(next), [0, 90, false]);
  const before = await readFile(file, 'utf8');
  await assert.rejects(store.updateAsync({ ocrMinTextSharePercent: 25, ocrMaxTextSharePercent: 25,
    ocrShareLocked: false, textCompressorEngine: 'llmlingua2_large' }), { code: 'invalid_budget' });
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(store.get(), next);
  await writeFile(file, JSON.stringify({ ocrMinTextSharePercent: 20, ocrMaxTextSharePercent: 20 }));
  assert.deepEqual(range(store.reload()), [20, 20, true]);
});

test('note share and model early-stop configuration validate and resolve with safe defaults', () => {
  assert.deepEqual(settingsBounds.noteMaxAudioSharePercent, [50, 25, 75]);
  assert.deepEqual(settingsBounds.allowModelEarlyStop, [false, true]);
  assert.equal(defaultFrameBudget.noteMaxAudioSharePercent, 50);
  assert.equal(defaultFrameBudget.allowModelEarlyStop, false);
  for (const [noteMaxAudioSharePercent, allowModelEarlyStop] of [[25, true], [75, false]]) {
    const saved = validateFrameBudget({ noteMaxAudioSharePercent, allowModelEarlyStop });
    const budget = resolveVideoFrameBudget(saved);
    assert.equal(budget.noteMaxAudioSharePercent, noteMaxAudioSharePercent);
    assert.equal(budget.allowModelEarlyStop, allowModelEarlyStop);
  }
  for (const value of [0, 24, 50.5, 76, 100, '50', null]) {
    assert.throws(() => validateFrameBudget({ noteMaxAudioSharePercent: value }), /noteMaxAudioSharePercent/);
  }
  for (const value of [0, 1, 'false', 'true', null]) {
    assert.throws(() => validateFrameBudget({ allowModelEarlyStop: value }), /allowModelEarlyStop/);
  }
});

test('the mode combinations apply discounts before normalizing M and N', () => {
  for (const [videoMode, deep, notes, expected] of [
    ['all_frames', true, false, [85, 15]], ['all_frames', false, false, [89, 11]],
    ['keyframes', true, false, [76, 24]], ['keyframes', false, false, [82, 18]],
    ['all_frames', true, true, [81, 19]], ['keyframes', true, true, [70, 30]],
    ['all_frames', false, true, [89, 11]],
  ]) {
    const { main, audio } = evidenceModeWeights(videoMode, deep, notes);
    assert.ok(Math.abs(main + audio - 1) < 1e-12);
    assert.deepEqual([Math.round(main * 100), Math.round(audio * 100)], expected);
  }
});

test('the net pool follows the effective M and N ratio until a side meets its demand', () => {
  const needs = { pool: 61_000, pictureDemand: 100_000, pictureFloor: 512,
    deepAudioAnalysis: true, visualChangeRatio: 1, musicCoverage: 1, noteTranscriptionDemand: 0 };
  for (const audioAnalysisDemand of [100_000, 400_000]) {
    const allocation = allocateEvidenceContext({ ...needs, audioAnalysisDemand });
    assert.deepEqual(allocation.informationWeights, { main: 1, audio: 1 });
    assert.deepEqual([allocation.mainContextLimit, allocation.audioContextLimit], [51_850, 9150]);
  }
  const mainSatisfied = allocateEvidenceContext({ ...needs, pictureDemand: 3000, audioAnalysisDemand: 400_000 });
  assert.deepEqual([mainSatisfied.mainContextLimit, mainSatisfied.audioContextLimit], [3000, 58_000]);
  const audioSatisfied = allocateEvidenceContext({ ...needs, audioAnalysisDemand: 3000 });
  assert.deepEqual([audioSatisfied.mainContextLimit, audioSatisfied.audioContextLimit], [58_000, 3000]);
});

test('picture allowance below its floor flows back to transcript and audio demand', () => {
  const needs = { pool: 3500, deepAudioAnalysis: true, visualChangeRatio: 1, speechCoverage: 1, musicCoverage: 1,
    pictureDemand: 3000, pictureFloor: 600, transcriptDemand: 2000,
    spectrogramDemand: 5000, spectrogramFloor: 600, audioAnalysisDemand: 5000 };
  const beforeFloor = allocateEvidenceContext({ ...needs, pictureFloor: 0 });
  assert.equal(beforeFloor.mainContextLimit - needs.transcriptDemand, 388);
  const allocation = allocateEvidenceContext(needs);
  assert.deepEqual(allocation, allocateEvidenceContext({ ...needs, pictureDemand: 0 }));
  assert.equal(allocation.mainContextLimit, needs.transcriptDemand);
  assert.equal(allocation.audioContextLimit, 1500);
  assert.equal(allocation.mainContextLimit + allocation.audioContextLimit, needs.pool);
  const exactFit = allocateEvidenceContext({ ...needs, transcriptDemand: 1788 });
  assert.equal(exactFit.mainContextLimit - 1788, needs.pictureFloor);
});

test('authorized notes take priority within the configured N share, with usable chart and DSP floors', () => {
  const audio = { analysisScope: 'audio', deepAudioAnalysis: true, pool: 4000, spectrogramDemand: 4000,
    spectrogramFloor: 300, audioAnalysisDemand: 4000, noteTranscriptionDemand: 4000 };
  const balanced = allocateEvidenceContext(audio);
  assert.deepEqual([balanced.spectrogramContextLimit, balanced.audioAnalysisContextLimit,
    balanced.noteTranscriptionContextLimit], [1100, 900, 2000]);
  for (const share of [25, 75]) {
    const changed = allocateEvidenceContext({ ...audio, noteMaxAudioSharePercent: share });
    assert.equal(changed.noteTranscriptionContextLimit, 4000 * share / 100);
    assert.equal(changed.spectrogramContextLimit + changed.audioAnalysisContextLimit,
      4000 - changed.noteTranscriptionContextLimit);
  }
  const redistributed = allocateEvidenceContext({ ...audio, pool: 3000, spectrogramDemand: 250,
    spectrogramFloor: 200, audioAnalysisDemand: 600, transcriptDemand: 3000 });
  assert.deepEqual([redistributed.spectrogramContextLimit, redistributed.audioAnalysisContextLimit,
    redistributed.noteTranscriptionContextLimit], [250, 600, 850]);
  assert.equal(redistributed.audioContextLimit, 1700);
  assert.equal(redistributed.mainContextLimit, 1300);

  const dual = allocateEvidenceContext({ ...audio, analysisScope: 'both', pictureDemand: 5000, pictureFloor: 300,
    spectrogramDemand: 350, audioAnalysisDemand: 250, noteTranscriptionDemand: 100 });
  assert.equal(dual.audioContextLimit, 700);
  assert.equal(dual.mainContextLimit, 3300);

  const floors = allocateEvidenceContext({ ...audio, pool: 1624 });
  assert.ok(floors.spectrogramContextLimit >= 300);
  assert.ok(floors.audioAnalysisContextLimit >= 512);
  assert.ok(floors.noteTranscriptionContextLimit >= 512);
  const usableChart = allocateEvidenceContext({ ...audio, pool: 850 });
  assert.ok(usableChart.spectrogramContextLimit >= 300);
  assert.equal(usableChart.spectrogramContextLimit + usableChart.audioAnalysisContextLimit +
    usableChart.noteTranscriptionContextLimit, 850);
  assert.equal(usableChart.noteTranscriptionContextLimit, 425);

  const squeezed = allocateEvidenceContext({ ...audio, pool: 800, noteMaxAudioSharePercent: 75 });
  assert.equal(squeezed.noteTranscriptionContextLimit, 600);
  assert.equal(squeezed.spectrogramContextLimit, 0);
  assert.equal(squeezed.audioAnalysisContextLimit, 200);
});

test('unavailable notes roll the full allocation back to the non-note mode', () => {
  const needs = { analysisScope: 'both', deepAudioAnalysis: true, pool: 4000, pictureDemand: 3600,
    pictureFloor: 400, spectrogramDemand: 1400, spectrogramFloor: 400, audioAnalysisDemand: 1400,
    musicCoverage: 0.85, visualChangeRatio: 0.25 };
  const active = allocateEvidenceContext({ ...needs, noteTranscriptionDemand: 2000 });
  assert.ok(active.noteTranscriptionContextLimit >= 512);
  assert.equal(active.modeWeights.audio, evidenceModeWeights('all_frames', true, true).audio);
  const unavailable = allocateEvidenceContext({ ...needs, noteTranscriptionDemand: 0 });
  assert.equal(unavailable.noteTranscriptionContextLimit, 0);
  assert.equal(unavailable.modeWeights.audio, 0.15);
  assert.equal(unavailable.mainContextLimit + unavailable.spectrogramContextLimit + unavailable.audioAnalysisContextLimit, 4000);

  for (const reason of ['no_obvious_bgm', 'no_audio', 'silent']) {
    const skipped = allocateEvidenceContext({ ...needs, noteTranscriptionDemand: 2000, audioPreflight: { reason } });
    assert.deepEqual(skipped, allocateEvidenceContext({ ...needs, audioPreflight: { reason } }));
    assert.equal(skipped.modeWeights.audio, 0.15);
  }
  const shallow = allocateEvidenceContext({ ...needs, deepAudioAnalysis: false, noteTranscriptionDemand: 2000 });
  assert.equal(shallow.noteTranscriptionContextLimit, 0);
  assert.equal(shallow.modeWeights.audio, evidenceModeWeights('all_frames', false).audio);
});

test('resolved note allowance shares global context with visual, chart and DSP allowances', () => {
  const config = { contextTokens: 12_000, textTokens: 2000, outputReserveTokens: 1000 };
  const options = { transcriptTokens: 1000, mainContextLimit: 3000, spectrogram: true,
    spectrogramContextLimit: 2000, audioAnalysisContextLimit: 5000, noteTranscriptionContextLimit: 1500,
    noteTranscriptionTokens: 1400 };
  const result = resolveVideoFrameBudget(config, options);
  assert.equal(result.imageContextUnits, 2000);
  assert.equal(result.noteTranscriptionContextLimit, 1500);
  assert.equal(result.noteTranscriptionTokens, 1400);
  assert.equal(result.audioAnalysisContextLimit, 2500);
  assert.equal(result.mainContextLimit + result.spectrogramContextLimit + result.audioAnalysisContextLimit +
    result.noteTranscriptionContextLimit, result.netMediaContextUnits);
  assert.throws(() => resolveVideoFrameBudget(config, { ...options, noteTranscriptionTokens: 1501 }),
    /exceeds the note allowance/);
  const capped = resolveVideoFrameBudget({ ...config, noteMaxAudioSharePercent: 25 },
    { ...options, noteTranscriptionTokens: undefined, noteTranscriptionContextLimit: 3200 });
  assert.equal(capped.noteTranscriptionContextLimit, Math.floor(capped.audioContextLimit / 4));
  assert.equal(capped.noteMaxAudioSharePercent, 25);
});

test('music notes stop at their assigned context even when much more global context and MIDI data are available', async () => {
  const ranges = [{ startSeconds: 0, endSeconds: 30, bpm: 120 }];
  const notes = Array.from({ length: 225 }, (_, index) =>
    ({ startSeconds: index / 10, endSeconds: index / 10 + 0.12, midi: 60, amplitude: 0.75 }));
  const transcribe = async () => ({
    status: 'ready', midiPath: 'C:/MIDI/track.mid', midiTimeline: 'segment_relative', noteCount: notes.length, notes,
  });
  const budget = { offset: 0, contextTokens: 75_000, textTokens: 6000, outputReserveTokens: 8000, maxResponseBytes: 1_200_000 };
  const full = await deliverMusicNotes('note-test', ranges, transcribe, { ...budget, mode: 'full' });
  assert.equal(full.status, 'ready');
  assert.equal(full.segments[0].noteCount, notes.length);
  assert.equal(full.segments[0].midiPath, 'C:/MIDI/track.mid');

  for (const [options, expectedLimit] of [
    [{ noteTranscriptionContextLimit: 600 }, 600],
    [{ contextTokens: 14_700, noteTranscriptionContextLimit: 7000 }, 700],
  ]) {
    const limited = await deliverMusicNotes('note-test', ranges, transcribe, { ...budget, ...options, mode: 'full' });
    assert.equal(limited.segments[0].midiPath, 'C:/MIDI/track.mid');
    if (limited.status === 'ready') {
      assert.ok(limited.estimatedTokens <= expectedLimit);
      assert.ok(estimateTranscriptTokens(limited) <= expectedLimit);
    } else {
      assert.equal(limited.status, 'unavailable');
      assert.equal(limited.reason, 'note_retention_too_low');
    }
  }
});

test('dynamic groups fund floors, deliver all evidence that fits, and redistribute saturated demand', () => {
  const needs = { pictureDemand: 1200, pictureFloor: 450, transcriptDemand: 1000,
    spectrogramDemand: 2000, spectrogramFloor: 700, audioAnalysisDemand: 2800, deepAudioAnalysis: true,
    visualChangeRatio: 0.6, speechCoverage: 0.5, musicCoverage: 0.8 };
  const allocate = options => allocateEvidenceContext({ ...needs, ...options });
  const ample = allocate({ pool: 11_000 });
  assert.deepEqual([ample.mainContextLimit, ample.audioContextLimit, ample.spectrogramContextLimit, ample.audioAnalysisContextLimit],
    [2200, 4800, 2000, 2800]);

  const competing = allocate({ pool: 3200 });
  assert.ok(competing.mainContextLimit >= 450 + 512);
  assert.ok(competing.spectrogramContextLimit >= 700);
  assert.ok(competing.audioAnalysisContextLimit >= 512);
  assert.equal(competing.mainContextLimit + competing.spectrogramContextLimit + competing.audioAnalysisContextLimit, 3200);

  const saturated = allocate({ pool: 6100 });
  assert.equal(saturated.mainContextLimit, 2200);
  assert.equal(saturated.audioContextLimit, 3900);
  assert.equal(saturated.spectrogramContextLimit, 2000);
  assert.equal(saturated.audioAnalysisContextLimit, 1900);

  const video = allocate({ pool: 1800, analysisScope: 'video' });
  assert.equal(video.mainContextLimit, 1800);
  assert.equal(video.audioContextLimit, 0);
  const audio = allocate({ pool: 10_000, analysisScope: 'audio', transcriptDemand: 0,
    spectrogramDemand: 20_000, deepAudioAnalysis: false });
  assert.equal(audio.mainContextLimit, 0);
  assert.equal(audio.spectrogramContextLimit, 10_000);
  assert.equal(audio.audioAnalysisContextLimit, 0);
  const undersized = allocate({ pool: 2000, spectrogramFloor: 3000, deepAudioAnalysis: false });
  assert.equal(undersized.mainContextLimit, 2000);
  assert.equal(undersized.audioContextLimit, 0);
});

test('music coverage and arrangement changes raise the audio allocation when the pool is constrained', () => {
  const needs = { pool: 10_000, pictureDemand: 8000, pictureFloor: 500, transcriptDemand: 2000,
    spectrogramDemand: 1000, spectrogramFloor: 250, audioAnalysisDemand: 5000, deepAudioAnalysis: true,
    visualChangeRatio: 0.25, speechCoverage: 0.1, videoMode: 'keyframes' };
  const littleMusic = allocateEvidenceContext({ ...needs, musicCoverage: 0.1 });
  const moreMusic = allocateEvidenceContext({ ...needs, musicCoverage: 0.9 });
  const arrangements = allocateEvidenceContext({ ...needs, musicCoverage: 0.9, musicSegments: true });
  assert.ok(moreMusic.audioContextLimit > littleMusic.audioContextLimit);
  assert.ok(arrangements.audioContextLimit > moreMusic.audioContextLimit);
  const noDsp = allocateEvidenceContext({ ...needs, audioAnalysisDemand: 0 });
  assert.equal(noDsp.informationWeights.audio, 0.25);
  assert.equal(noDsp.spectrogramContextLimit, noDsp.audioContextLimit);
  assert.equal(noDsp.audioAnalysisContextLimit, 0);
});

test('Anthropic and generic use area, while Gemini counts small images and 768px tiles', () => {
  assert.equal(estimateImageContextUnits(1568, 868, 'anthropic'), Math.ceil(1568 * 868 / 750));
  assert.equal(estimateImageContextUnits(1280, 607, 'generic'), Math.ceil(1280 * 607 / 750));
  assert.equal(estimateImageContextUnits(384, 384, 'google'), 258);
  assert.equal(estimateImageContextUnits(768, 769, 'google'), 516);
  assert.equal(estimateImageContextUnits(769, 1536, 'google'), 1032);
  assert.throws(() => estimateImageContextUnits(384, 384, 'unknown'), /profile/);
});

test('profile dimensions fit extreme aspect ratios and plans count complete and tail sheets', () => {
  const ceilings = { openai: 2048, anthropic: 1568, google: 1536, generic: 1280 };
  for (const modelProfile of modelProfiles) {
    const cap = ceilings[modelProfile];
    for (const [sourceWidth, sourceHeight] of [[16, 9], [9, 16], [1, 1], [20, 1], [1, 20]]) {
      for (const tier of ['high', 'medium', 'low']) {
        const layout = computeSheetLayout({ profile: modelProfile, tier, sourceWidth, sourceHeight });
        assert.ok(Math.max(layout.width, layout.height) <= cap);
        assert.equal(layout.width % 32, 0);
        assert.equal(layout.height % 32, 0);
        const budget = resolveVideoFrameBudget({ modelProfile }, { sheetLayout: layout });
        assert.equal(budget.imageTokenCounting.maxDimension, cap);
        const complete = estimateImageContextUnits(layout.width, layout.height, modelProfile) + budget.frameSheetMetadataUnits;
        assert.equal(budget.frameSheetContextUnits, complete);
        const { width, height } = frameSheetDimensions(layout, 1);
        const tail = estimateImageContextUnits(width, height, modelProfile) + budget.frameSheetMetadataUnits;
        const estimate = estimateFrameOutput(layout.framesPerSheet + 1, budget);
        assert.equal(estimate.imageContextUnits, complete + tail);
        const snug = resolveVideoFrameBudget({ modelProfile, maxImageContextUnits: complete + tail }, { sheetLayout: layout });
        assert.ok(snug.maxOutputFrames >= layout.framesPerSheet + 1);
      }
    }
  }
  const original = computeSheetLayout();
  const supplied = { ...original, columns: 6, rows: 2, framesPerSheet: 12,
    width: original.cellWidth * 6, height: (original.cellHeight + original.barHeight) * 2 };
  assert.ok(supplied.width > ceilings.generic);
  const generic = resolveVideoFrameBudget({ modelProfile: 'generic' }, { sheetLayout: supplied });
  assert.ok(generic.sheetLayout.width <= ceilings.generic);
});

test('spectrogram plans and ranges use the same model-specific dimensions and token counts', () => {
  for (const modelProfile of modelProfiles) {
    const budget = resolveVideoFrameBudget({ modelProfile, contextTokens: 250_000 }, {
      durationSeconds: 90, transcriptTokens: 0, spectrogram: true,
    });
    const chart = resolveSpectrogramBudget(budget);
    assert.equal(chart.spectrogramSamplesPerSecond, 30);
    const pages = Array.from({ length: chart.spectrogramCount }, (_, offset) => spectrogramRange(chart, offset));
    assert.ok(pages.length > 1);
    assert.equal(pages[0].width, budget.imageTokenCounting.maxDimension);
    assert.equal(pages.at(-1).endSeconds, budget.durationSeconds);
    assert.equal(pages.reduce((total, page) => total + page.sampleCount, 0), 2700);
    const counts = pages.map(({ width, height }) => estimateImageContextUnits(width, height, modelProfile) + 64);
    assert.deepEqual(pages.map(page => page.contextUnits), counts);
    assert.equal(chart.spectrogramContextUnits, counts.reduce((sum, count) => sum + count, 0));
  }
});

test('all frame sheet tiers fit 32px blocks and choose the closest legal grid for varied aspect ratios', () => {
  const ratios = [[16, 9], [1, 1], [4, 3], [21, 9], [9, 16], [8, 1], [1, 8]];
  const tiers = [
    ['high', 20, 15, [[6, 2], [4, 3], [3, 4]]],
    ['medium', 18, 13, [[8, 2], [4, 4]]],
    ['low', 16, 12, [[10, 2], [5, 4]]],
  ];
  for (const [sourceWidth, sourceHeight] of ratios) {
    for (const [tier, barHeight, fontSize, grids] of tiers) {
      const layout = computeSheetLayout({ tier, sourceWidth, sourceHeight });
      const { width, height, columns, rows, cellWidth, cellHeight, framesPerSheet } = layout;
      const cellTotalHeight = cellHeight + barHeight;
      assert.equal(layout.orientation, sourceWidth >= sourceHeight ? 'landscape' : 'portrait');
      assert.equal(layout.barHeight, barHeight);
      assert.equal(layout.fontSize, fontSize);
      assert.equal(cellHeight % 2, 0);
      assert.equal(cellTotalHeight % 32, 0);
      assert.equal(cellWidth % 32, 0);
      assert(cellWidth >= 128 && cellHeight >= 96);
      assert(width <= 2048 && height <= 2048);
      assert.equal(width, columns * cellWidth);
      assert.equal(height, rows * cellTotalHeight);
      assert.equal(framesPerSheet, grids[0][0] * grids[0][1]);
      const distances = grids.filter(([cols, lines]) => cols * cellWidth <= 2048 && lines * cellTotalHeight <= 2048)
        .map(([cols, lines]) => Math.abs(cols * cellWidth / (lines * cellTotalHeight) - 16 / 9));
      assert.equal(Math.abs(width / height - 16 / 9), Math.min(...distances));
      const budget = resolveVideoFrameBudget({}, { sheetLayout: layout });
      assert.equal(budget.frameSheetContextUnits - budget.frameSheetMetadataUnits,
        Math.ceil((width / 32) * (height / 32) * 1.2));
    }
  }
  assert.deepEqual(computeSheetLayout(), computeSheetLayout({ sourceWidth: 16, sourceHeight: 9 }));
});

test('OpenAI preserves configured frame caps smaller than a sheet', () => {
  for (let maxOutputFrames = 1; maxOutputFrames <= 11; maxOutputFrames += 1) {
    const budget = resolveVideoFrameBudget({ maxOutputFrames });
    assert.equal(budget.maxOutputFrames, maxOutputFrames);
    assert.equal(estimateFrameOutput(maxOutputFrames, budget).sheets, 1);
    assert.equal(visualBudgetReason(budget, estimateFrameOutput(maxOutputFrames, budget)), null);
    assert.equal(visualBudgetReason(budget, estimateFrameOutput(maxOutputFrames + 1, budget)), 'output_frame_budget');
  }
});

test('OpenAI image bytes also fit the configured response envelope', () => {
  assert.equal(resolveVideoFrameBudget({}).maxImageBytes, 750_000);
  const budget = resolveVideoFrameBudget({ maxResponseBytes: 30_000 });
  assert.equal(budget.maxImageBytes, Math.floor((30_000 - 4096) * 3 / 4));
  assert.ok(4 * Math.ceil(budget.maxImageBytes / 3) + 4096 <= budget.maxResponseBytes);
});

test('cropped tails use their real row and column token costs and fit within exact frame limits', () => {
  const layout = computeSheetLayout({ tier: 'medium', sourceWidth: 1, sourceHeight: 1 });
  const budget = resolveVideoFrameBudget({ maxOutputFrames: 17 }, { sheetLayout: layout });
  const perSheet = layout.framesPerSheet;
  assert.equal(perSheet, 16);
  assert.equal(budget.maxOutputFrames, 17);
  const one = frameSheetDimensions(layout, 1);
  const oneTileUnits = estimateImageContextUnits(one.width, one.height) + budget.frameSheetMetadataUnits;
  const candidate = estimateFrameOutput(perSheet + 1, budget);
  assert.equal(candidate.sheets, 2);
  assert.equal(candidate.imageContextUnits, budget.frameSheetContextUnits + oneTileUnits);
  assert.equal(visualBudgetReason(budget, candidate), null);
  assert.equal(visualBudgetReason(budget, estimateFrameOutput(18, budget)), 'output_frame_budget');
  const tailRow = frameSheetDimensions(layout, layout.columns + 1);
  assert.equal(tailRow.columns, layout.columns);
  assert.equal(tailRow.rows, 2);
  const shortBudget = resolveVideoFrameBudget({ maxImageContextUnits: oneTileUnits }, { sheetLayout: layout });
  assert.equal(shortBudget.maxOutputFrames, 1);
  assert.equal(shortBudget.maxVisualPages, 1);
  const oneTile = estimateFrameOutput(1, shortBudget);
  assert.deepEqual([oneTile.width, oneTile.height], [one.width, one.height]);
  assert.equal(visualBudgetReason(shortBudget, oneTile), null);
  assert.equal(visualBudgetReason(shortBudget, estimateFrameOutput(2, shortBudget)), 'image_context_budget');
});

test('the 457-frame candidate and uniform whole-video chart obey a supplied allocation', () => {
  const budget = resolveVideoFrameBudget({}, {
    durationSeconds: 912.4, transcriptTokens: 10000, spectrogram: true,
    mainContextLimit: 57_250, spectrogramContextLimit: 2250, audioAnalysisContextLimit: 1500,
  });
  assert.equal(budget.usableContextTokens, 75_000);
  assert.equal(budget.netMediaContextUnits, 61_000);
  assert.equal(budget.imageContextUnits, 47250);
  assert.equal(budget.maxOutputFrames, 480);
  assert.equal(budget.spectrogramCount, 0);
  assert.equal(budget.imageTokenCounting.exact, false);
  const candidate = estimateFrameOutput(457, budget);
  assert.equal(candidate.imageContextUnits, 45825);
  assert(candidate.pages > 1);
  assert(candidate.estimatedVisualBytes > budget.maxResponseBytes);
  assert.equal(visualBudgetReason(budget, { ...candidate, visualBytes: candidate.estimatedVisualBytes }), null);

  const charts = resolveSpectrogramBudget(budget);
  assert.equal(charts.spectrogramContextLimit, 2250);
  assert.equal(charts.spectrogramCount, 4);
  assert.equal(charts.spectrogramContextUnits, 2007);
  assert.equal(charts.spectrogramSamplesPerSecond, 8);
  assert.equal(charts.spectrogramPointCount, 7300);
  assert.equal(charts.spectrogramMinimum.samplesPerSecond, 5);
  assert.equal(charts.spectrogramMinimum.contextUnits, 1302);
  assert.equal(spectrogramContextDemand(budget).minimum, charts.spectrogramMinimum.contextUnits);
  assert.ok(spectrogramContextDemand(budget).desired > charts.spectrogramContextLimit);
  assert.equal(charts.imageContextUnits, budget.imageContextUnits);
  assert.equal(charts.maxOutputFrames, budget.maxOutputFrames);
  const ranges = Array.from({ length: charts.spectrogramCount }, (_, offset) => spectrogramRange(charts, offset));
  assert.equal(ranges[0].startSeconds, 0);
  assert.equal(ranges.at(-1).endSeconds, 912.4);
  assert(ranges.every(page => page.samplesPerSecond === charts.spectrogramSamplesPerSecond));
  assert(ranges.every((page, offset) => offset === 0 || page.startSeconds === ranges[offset - 1].endSeconds));
  assert(ranges.every((page, offset) => offset === 0 ||
    page.firstSample === ranges[offset - 1].firstSample + ranges[offset - 1].sampleCount));
  assert(ranges.every(page => (page.firstSample + page.sampleCount - 1) / page.samplesPerSecond < page.endSeconds));
  assert.equal(ranges.reduce((sum, page) => sum + page.contextUnits, 0), charts.spectrogramContextUnits);
  assert.equal(spectrogramRange(charts, charts.spectrogramCount), null);
});

test('the retired aggregate byte cap does not reduce chart sampling or coverage', () => {
  const options = {
    durationSeconds: 90, transcriptTokens: 4321, spectrogram: true,
    mainContextLimit: 57_250, spectrogramContextLimit: 2250,
  };
  const retiredByteLimit = 30_000;
  const charts = resolveSpectrogramBudget(resolveVideoFrameBudget({ maxVisualBytes: retiredByteLimit }, options));
  const current = resolveSpectrogramBudget(resolveVideoFrameBudget({}, options));
  assert.deepEqual(charts, current);
  assert.equal(charts.spectrogramCount, 2);
  assert.equal(charts.spectrogramSamplesPerSecond, 30);
  assert.ok(charts.spectrogramVisualBytes > retiredByteLimit);
  assert.equal(spectrogramRange(charts, 0).startSeconds, 0);
  assert.equal(spectrogramRange(charts, charts.spectrogramCount - 1).endSeconds, 90);
});

test('absent music means the whole N allowance can fund the chart', () => {
  const settings = { contextTokens: 75_021 };
  const options = {
    durationSeconds: 1800, transcriptTokens: 7132, spectrogram: true, visualContextLimit: 35_000,
    mainContextLimit: 57_270, spectrogramContextLimit: 2250, audioAnalysisContextLimit: 1500,
  };
  const budget = resolveVideoFrameBudget(settings, options);
  assert.equal(budget.spectrogramContextLimit, 2250);
  assert.equal(budget.audioAnalysisContextLimit, 1500);
  assert.equal(resolveSpectrogramBudget(budget).spectrogramBudgetReason, 'spectrogram_context_budget');

  const reallocated = resolveVideoFrameBudget(settings, { ...options,
    spectrogramContextLimit: 3751, audioAnalysisContextLimit: 0, audioPreflight: { reason: 'no_obvious_bgm' } });
  assert.deepEqual(reallocated, { ...budget, spectrogramContextLimit: 3751, audioAnalysisContextLimit: 0 });
  const charts = resolveSpectrogramBudget(reallocated);
  assert.equal(charts.spectrogramBudgetReason, null);
  assert.equal(charts.spectrogramExhaustive, true);
  assert(charts.spectrogramContextUnits > budget.spectrogramContextLimit);
  for (const audioPreflight of [{}, { failed: true }]) {
    assert.deepEqual(resolveVideoFrameBudget(settings, { ...options, audioPreflight }), budget);
  }
});

test('a video-only plan has the full pool after text and output reserves when audio is omitted, absent or silent', () => {
  const settings = { contextTokens: 80_039, textTokens: 2000, outputReserveTokens: 5001, imageContextPercent: 77 };
  const transcriptTokens = 3300;
  const noAudioSettings = [
    { spectrogram: false },
    { spectrogram: true, audioPreflight: { reason: 'no_audio' } },
    { spectrogram: true, audioPreflight: { reason: 'silent' } },
  ];
  for (const options of noAudioSettings) {
    const budget = resolveVideoFrameBudget(settings, { transcriptTokens, ...options });
    assert.equal(budget.usableContextTokens, 80_039);
    assert.equal(budget.netMediaContextUnits, 80_039 - 2000 - 5001);
    assert.equal(budget.imageContextUnits, 80_039 - 2000 - 5001 - transcriptTokens);
    assert.equal(budget.spectrogramContextLimit, 0);
    assert.equal(budget.audioAnalysisContextLimit, 0);
  }
  const visualFallback = resolveVideoFrameBudget(settings, { transcriptTokens, spectrogram: false, audioAnalysisRequested: true,
    mainContextLimit: 68_000, audioAnalysisContextLimit: 1600 });
  assert.equal(visualFallback.usableContextTokens, 80_039);
  assert.equal(visualFallback.spectrogramContextLimit, 0);
  assert.equal(visualFallback.audioAnalysisContextLimit, 1600);
});

test('audio-only context uses explicit limits and gives unused chart quota back to text', () => {
  const settings = { contextTokens: 20_000, textTokens: 2000, outputReserveTokens: 5001 };
  const options = { mediaType: 'audio', durationSeconds: 120, transcriptTokens: 0,
    mainContextLimit: 0, spectrogramContextLimit: 5000 };
  const beforeChart = resolveVideoFrameBudget(settings, options);
  assert.equal(beforeChart.usableContextTokens, 20_000);
  assert.equal(beforeChart.netAudioContextUnits, 12_999);
  assert.equal(beforeChart.spectrogramContextLimit, 5000);
  assert.equal(beforeChart.audioTextPool, 7999);
  assert.equal(beforeChart.audioAnalysisContextLimit, 7999);

  const charts = resolveSpectrogramBudget(beforeChart);
  assert.equal(charts.spectrogramExhaustive, true);
  assert.ok(charts.spectrogramContextUnits > 0 && charts.spectrogramContextUnits < beforeChart.spectrogramContextLimit);
  const spectrogramContextUsed = charts.spectrogramContextUnits;
  const remaining = beforeChart.netAudioContextUnits - spectrogramContextUsed;
  const music = resolveVideoFrameBudget(settings, { ...options, spectrogramContextUsed });
  const podcast = resolveVideoFrameBudget(settings, { ...options, spectrogramContextUsed, mainContextLimit: remaining, transcriptTokens: remaining,
    spectrogramContextLimit: spectrogramContextUsed,
    audioPreflight: { reason: 'no_obvious_bgm' } });
  const song = resolveVideoFrameBudget(settings, { ...options, spectrogramContextUsed, mainContextLimit: 4000, transcriptTokens: 4000,
    audioAnalysisTokens: 2500 });
  for (const budget of [music, podcast, song]) {
    assert.equal(budget.audioTextPool, remaining);
    assert.equal(budget.spectrogramContextUsed, spectrogramContextUsed);
    assert.equal(budget.outputReserveTokens, 5001);
  }
  assert.equal(music.audioAnalysisContextLimit, remaining);
  assert.equal(podcast.audioAnalysisContextLimit, 0);
  assert.equal(song.audioAnalysisContextLimit, remaining - 4000);
  assert.equal(song.audioAnalysisTokens, 2500);

  const noChart = resolveVideoFrameBudget(settings, { ...options, spectrogramContextUsed: 0 });
  assert.equal(noChart.audioTextPool, 12_999);
  assert.throws(() => resolveVideoFrameBudget(settings, { ...options, spectrogramContextUsed: 5001 }),
    /exceeds the chart allowance/);
});

test('a smaller picture target does not mutate the chart allocation', () => {
  const budget = resolveVideoFrameBudget({}, {
    durationSeconds: 120, transcriptTokens: 10000, spectrogram: true, visualContextLimit: 44650,
    mainContextLimit: 57_250, spectrogramContextLimit: 2250,
  });
  assert.equal(budget.imageContextUnits, 47250);
  assert.equal(budget.maxImageContextUnits, 44650);
  assert.equal(budget.maxOutputFrames, 456);
  assert.equal(budget.visualContextLimitSource, 'allocation');
  assert.equal(visualBudgetReason(budget, estimateFrameOutput(457, budget)), 'image_context_budget');
  const charts = resolveSpectrogramBudget(budget);
  assert.equal(charts.spectrogramContextLimit, 2250);
  assert.equal(charts.spectrogramCount, 2);
  assert.equal(charts.spectrogramSamplesPerSecond, 30);

  const explicit = resolveVideoFrameBudget({ maxImageContextUnits: 2350 }, {
    transcriptTokens: 0, visualContextLimit: 4700,
  });
  assert.equal(explicit.maxOutputFrames, 24);
  assert.equal(explicit.visualContextLimitSource, 'configured');
  const empty = resolveVideoFrameBudget({}, { transcriptTokens: 0, visualContextLimit: 0 });
  assert.equal(empty.maxOutputFrames, 0);
  assert.equal(empty.visualContextLimitSource, 'allocation');
});

test('the entire chart is rejected when five points per second exceed context', () => {
  const budget = resolveVideoFrameBudget({}, { durationSeconds: 1800, transcriptTokens: 0, spectrogram: true,
    mainContextLimit: 58_750, spectrogramContextLimit: 2250 });
  const charts = resolveSpectrogramBudget(budget);
  assert.equal(charts.spectrogramCount, 0);
  assert.equal(charts.spectrogramSamplesPerSecond, null);
  assert.equal(charts.spectrogramBudgetReason, 'spectrogram_context_budget');
  assert.equal(charts.spectrogramMinimum.pointCount, 9000);
  assert(charts.spectrogramMinimum.contextUnits > charts.spectrogramContextLimit);
});

test('chart admission keeps the per-response estimate and allows a measured retry', () => {
  const narrowResponse = resolveVideoFrameBudget({ maxResponseBytes: 30_000 }, {
    durationSeconds: 90, transcriptTokens: 0, spectrogram: true,
  });
  assert.equal(resolveSpectrogramBudget(narrowResponse).spectrogramBudgetReason,
    'spectrogram_response_budget');
  const measured = resolveSpectrogramBudget(narrowResponse, { checkEstimatedWire: false, maxSamplesPerSecond: 17 });
  assert.equal(measured.spectrogramSamplesPerSecond, 17);
  assert.equal(measured.spectrogramBudgetReason, null);
});

test('aggregate transfer size does not reject an otherwise admissible multipage frame plan', () => {
  const budget = resolveVideoFrameBudget({ maxVisualBytes: 30_000 });
  const output = estimateFrameOutput(240, budget);
  assert.ok(output.pages > 1);
  assert.ok(output.estimatedVisualBytes > budget.maxResponseBytes);
  assert.equal(visualBudgetReason(budget, output), null);
  assert.equal(visualBudgetReason(budget, { ...output, visualBytes: 80_000_001 }), null);
});

test('the admission failure names the active context, custom frame, or page count limit', () => {
  const cases = [
    [{ contextTokens: 19000 }, 'image_context_budget'],
    [{ maxOutputFrames: 24 }, 'output_frame_budget'],
    [{ maxVisualPages: 1, maxSheetsPerPage: 2 }, 'tool_call_budget'],
  ];
  for (const [settings, expected] of cases) {
    const budget = resolveVideoFrameBudget(settings, { transcriptTokens: 0 });
    assert.equal(visualBudgetReason(budget, estimateFrameOutput(budget.maxOutputFrames + 1, budget)), expected);
  }
});
