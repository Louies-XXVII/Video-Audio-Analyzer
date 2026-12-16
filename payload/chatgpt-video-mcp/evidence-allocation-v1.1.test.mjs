import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateEvidenceContext, evidenceWeights, selectEvidenceAllocation } from './evidence-allocation.mjs';

const visualChangeRatio = score => (score - 0.15) / 0.85;
const speechCoverage = score => score ? (score - 0.25) / 0.55 : 0;

function scene({ main, audio, visual, speech, ocr, pool = 60_000, ...options }) {
  const [pictureDemand, transcriptDemand, ocrDemand] = main;
  const [spectrogramDemand = 0, audioAnalysisDemand = 0, noteTranscriptionDemand = 0] = audio;
  return { pool, pictureDemand, transcriptDemand, ocrDemand, pictureFloor: 1000,
    spectrogramDemand, audioAnalysisDemand, noteTranscriptionDemand, spectrogramFloor: 600,
    visualChangeRatio: visualChangeRatio(visual), speechCoverage: speechCoverage(speech),
    ocrInformation: ocr, ...options };
}

function ledger(allocation, legacyTranscript = 0) {
  return [
    allocation.mainContextLimit, allocation.audioContextLimit,
    allocation.pictureContextLimit ?? allocation.mainContextLimit - legacyTranscript,
    allocation.transcriptContextLimit ?? legacyTranscript, allocation.ocrContextLimit ?? 0,
    allocation.spectrogramContextLimit, allocation.audioAnalysisContextLimit, allocation.noteTranscriptionContextLimit,
  ];
}

const musicVideo = scene({ main: [60_000, 2200, 0], audio: [12_000, 9000, 8000],
  visual: 0.76, speech: 0.58, ocr: 0, deepAudioAnalysis: true, musicCoverage: 0.95, musicSegments: true });

test('scene A preserves the v1.0 allocation and unchanged video/transcript planner', () => {
  const allocation = allocateEvidenceContext(musicVideo);
  const profile = { nativeRetainedFrameCount: 60, nativeChangeRatio: musicVideo.visualChangeRatio,
    originalFrameCount: 60, timeFloorRetainedFrameCount: 10 };
  const weights = evidenceWeights(profile, [{ startSeconds: 0, endSeconds: musicVideo.speechCoverage * 100 }], 100);
  const raw = { count: { tokens: 2200 }, payload: { delivery: 'raw' } };
  const speech = selectEvidenceAllocation({
    profile, weights, raw, keyframeLimit: 48, frameCost: frames => frames * 1000,
    budget: { imageContextUnits: allocation.mainContextLimit, maxOutputFrames: 60,
      frameSheetContextUnits: 1000, framesPerSheet: 1 },
    makeChoice: limit => limit >= 2200 ? raw : { count: { tokens: 0 }, payload: { delivery: 'deferred' } },
  });
  assert.deepEqual(ledger(allocation, speech.count.tokens), [43_492, 16_508, 41_292, 2200, 0, 4679, 3829, 8000]);
  assert.equal(Object.hasOwn(allocation, 'ocrShareUnits'), false);
  assert.equal(Object.hasOwn(allocation, 'pictureContextLimit'), false);
});

const revisedScenes = [
  {
    name: 'B: the small title demand releases its unused text share',
    inputs: scene({ main: [56_000, 9000, 480], audio: [7500], visual: 0.32, speech: 0.72, ocr: 0.0625 }),
    expected: [56_689, 3311, 47_209, 9000, 480, 3311, 0, 0], share: 250_000,
  },
  {
    name: 'C: the OCR division rounds down, retaining the next unit for transcription',
    inputs: scene({ main: [65_000, 35_000, 42_000], audio: [3500], visual: 0.60, speech: 0.65, ocr: 0.79515 }),
    expected: [57_669, 2331, 22_640, 15_756, 19_273, 2331, 0, 0], share: 550_220,
  },
  {
    name: 'D: silent slides allow OCR to fill the entire text pool',
    inputs: scene({ main: [49_000, 0, 70_000], audio: [], visual: 0.38, speech: 0, ocr: 0.7344,
      audioPreflight: { reason: 'silent' } }),
    expected: [60_000, 0, 20_459, 0, 39_541, 0, 0, 0], share: 1_000_000,
  },
  {
    name: 'E: the larger interview still uses the same proportions and rounding',
    inputs: scene({ main: [125_000, 140_000, 50_000], audio: [9500], visual: 0.46, speech: 0.75,
      ocr: 0.352625, pool: 185_000 }),
    expected: [176_598, 8402, 62_577, 77_557, 36_464, 8402, 0, 0], share: 319_805,
  },
];

for (const { name, inputs, expected, share } of revisedScenes) {
  test(`scene ${name}`, () => {
    const allocation = allocateEvidenceContext(inputs);
    assert.deepEqual(ledger(allocation), expected);
    assert.equal(allocation.ocrShareUnits, share);
  });
}

test('zero OCR and locked 0/0 keep the complete legacy plan for all scopes and modes', () => {
  const { ocrDemand, ocrInformation, ...legacy } = musicVideo;
  for (const analysisScope of ['both', 'audio', 'video']) {
    for (const videoMode of ['all_frames', 'keyframes']) {
      for (const pool of [0, 700, 1000, 1510, 60_000]) {
        const inputs = { ...legacy, pool, analysisScope, videoMode };
        const baseline = allocateEvidenceContext(inputs);
        assert.deepEqual(allocateEvidenceContext({ ...inputs, ocrDemand: 0, ocrInformation: 1 }), baseline);
        assert.deepEqual(allocateEvidenceContext({ ...inputs, ocrDemand: 100_000, ocrInformation: 1,
          ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 0 }), baseline);
        if (analysisScope === 'audio') {
          assert.deepEqual(allocateEvidenceContext({ ...inputs, ocrDemand: 100_000, ocrInformation: 1 }), baseline);
        }
      }
    }
  }
});

test('text competition floors OCR at one unit and at the maximum supported pool', () => {
  const shared = { ocrInformation: 1, ocrMinTextSharePercent: 90, ocrMaxTextSharePercent: 90 };
  for (const [pool, demand, ocr, transcript] of [[1, 10, 0, 1], [2_000_000, 2_000_000, 1_800_000, 200_000]]) {
    const allocation = allocateEvidenceContext({ ...shared, pool, ocrDemand: demand, transcriptDemand: demand });
    assert.equal(allocation.ocrShareUnits, 900_000);
    assert.deepEqual([allocation.ocrContextLimit, allocation.transcriptContextLimit], [ocr, transcript]);
  }
  const largeDemands = allocateEvidenceContext({ ...shared, pool: 2_000_000, ocrDemand: Number.MAX_SAFE_INTEGER,
    transcriptDemand: Number.MAX_SAFE_INTEGER });
  assert.deepEqual([largeDemands.ocrContextLimit, largeDemands.transcriptContextLimit], [1_800_000, 200_000]);
});

test('either satisfied text modality releases the balance with a zero competition lower bound', () => {
  const inputs = { pool: 39_541, ocrDemand: 100_000, ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 75,
    ocrInformation: 1 };
  const singleModality = allocateEvidenceContext(inputs);
  assert.deepEqual([singleModality.ocrContextLimit, singleModality.transcriptContextLimit], [39_541, 0]);
  const shortSpeech = allocateEvidenceContext({ ...inputs, transcriptDemand: 30 });
  assert.deepEqual([shortSpeech.ocrContextLimit, shortSpeech.transcriptContextLimit], [39_511, 30]);
  const zeroShare = allocateEvidenceContext({ ...inputs, transcriptDemand: 20_000, ocrInformation: 0,
    ocrMaxTextSharePercent: 90 });
  assert.deepEqual([zeroShare.ocrShareUnits, zeroShare.ocrContextLimit, zeroShare.transcriptContextLimit],
    [0, 19_541, 20_000]);
});

test('adding three seconds of speech preserves the OCR weight transition and gives the short transcript its demand', () => {
  const inputs = { ...revisedScenes[2].inputs, ocrDemand: 100_000 };
  const withSpeech = allocateEvidenceContext({ ...inputs, transcriptDemand: 30, speechCoverage: 3 / 600 });
  assert.deepEqual(ledger(withSpeech), [60_000, 0, 20_435, 30, 39_535, 0, 0, 0]);
  assert.equal(withSpeech.ocrShareUnits, 743_960);
  const charts = { ...inputs, visualChangeRatio: visualChangeRatio(0.9), ocrInformation: 0.2,
    audioPreflight: undefined, spectrogramDemand: 6000 };
  const silent = allocateEvidenceContext(charts);
  const openingWords = allocateEvidenceContext({ ...charts, transcriptDemand: 30, speechCoverage: 3 / 600 });
  assert.ok(Math.abs(silent.informationWeights.main - 0.91) < 1e-12);
  assert.equal(openingWords.informationWeights.main, silent.informationWeights.main);
  assert.equal(openingWords.mainContextLimit, silent.mainContextLimit);
});

test('the OCR path withdraws unusable picture demand and keeps feasible competing floors', () => {
  const needs = { pool: 700, pictureFloor: 1000, pictureDemand: 3000, transcriptDemand: 450, ocrDemand: 450,
    ocrInformation: 0.5 };
  const small = allocateEvidenceContext(needs);
  assert.deepEqual(ledger(small), [700, 0, 0, 250, 450, 0, 0, 0]);
  assert.deepEqual(ledger(allocateEvidenceContext({ ...needs, pool: 0 })), Array(8).fill(0));
  const undersizedPicture = allocateEvidenceContext({ ...needs, pictureDemand: 999, pool: 3000 });
  assert.deepEqual(ledger(undersizedPicture), [900, 0, 0, 450, 450, 0, 0, 0]);

  const conflicting = { ...needs, pool: 1000, pictureFloor: 700, visualChangeRatio: visualChangeRatio(0.5),
    transcriptDemand: 600, ocrDemand: 600 };
  assert.deepEqual(ledger(allocateEvidenceContext(conflicting)), [1000, 0, 700, 100, 200, 0, 0, 0]);
  const textWins = allocateEvidenceContext({ ...conflicting, visualChangeRatio: 0, ocrInformation: 0.25 });
  assert.deepEqual(ledger(textWins), [1000, 0, 0, 500, 500, 0, 0, 0]);
  const onlyPictureFits = allocateEvidenceContext({ pool: 1, pictureFloor: 1, pictureDemand: 100,
    ocrDemand: 100, ocrInformation: 1 });
  assert.deepEqual(ledger(onlyPictureFits), [1, 0, 1, 0, 0, 0, 0, 0]);
});
