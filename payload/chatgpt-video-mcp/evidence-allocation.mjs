import { defaultFrameBudget, frameContextCapacity, noteAudioSharePercent } from './video-frame-budget.mjs';

const PICTURE_MULTIPLIER = 1.2;
const BALANCED_WEIGHT_GAP = 0.10;
const MINIMUM_TEXT_EVIDENCE_TOKENS = 512;
const NOTE_AUDIO_MODE_WEIGHT = 1.35;
const OCR_SHARE_SCALE = 1_000_000;

const contextUnits = value => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
const unitInterval = value => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

export function evidenceModeWeights(videoMode, deepAudioAnalysis, hasNotes = false) {
  const main = 0.85 * (videoMode === 'keyframes' ? 0.55 : 1);
  const audio = 0.15 * (deepAudioAnalysis ? (hasNotes ? NOTE_AUDIO_MODE_WEIGHT : 1) : 0.70);
  return { main: main / (main + audio), audio: audio / (main + audio) };
}

// Weighted log utility splits the unconstrained pool in proportion to the
// weights. The bounds reserve floors and return unused demand to the other side.
function allocatePair(pool, left, right) {
  const total = Math.min(pool, left.demand + right.demand);
  if (!left.demand || !right.demand) return left.demand ? [total, 0] : [0, total];
  if (total === left.demand + right.demand) return [left.demand, right.demand];

  let leftFloor = Math.min(left.minimum, left.demand);
  let rightFloor = Math.min(right.minimum, right.demand);
  if (leftFloor + rightFloor > total) {
    // A complete floor remains useful when both floors cannot coexist.
    if (leftFloor <= total && (left.weight >= right.weight || rightFloor > total)) rightFloor = 0;
    else if (rightFloor <= total) leftFloor = 0;
    else leftFloor = rightFloor = 0;
  }
  const low = Math.max(leftFloor, total - right.demand);
  const high = Math.min(left.demand, total - rightFloor);
  const weightSum = left.weight + right.weight;
  const target = Math.round(weightSum > 0 ? total * left.weight / weightSum : total / 2);
  const leftUnits = Math.max(low, Math.min(high, target));
  return [leftUnits, total - leftUnits];
}

export function allocateEvidenceContext({
  pool, analysisScope = 'both', videoMode = 'all_frames', deepAudioAnalysis = false,
  pictureDemand, pictureFloor, transcriptDemand, spectrogramDemand, spectrogramFloor, audioAnalysisDemand,
  noteTranscriptionDemand, noteMaxAudioSharePercent,
  visualChangeRatio, speechCoverage, musicCoverage, musicSegments, audioPreflight,
  ocrDemand, ocrInformation,
  ocrMinTextSharePercent = defaultFrameBudget.ocrMinTextSharePercent,
  ocrMaxTextSharePercent = defaultFrameBudget.ocrMaxTextSharePercent,
}) {
  const available = contextUnits(pool);
  const minimumPictures = contextUnits(pictureFloor);
  const minimumChart = contextUnits(spectrogramFloor);
  const pictureContextDemand = analysisScope !== 'audio' && minimumPictures <= available ? contextUnits(pictureDemand) : 0;
  const transcript = contextUnits(transcriptDemand);
  const ocr = analysisScope === 'audio' || (ocrMinTextSharePercent === 0 && ocrMaxTextSharePercent === 0)
    ? 0 : contextUnits(ocrDemand);
  const audible = analysisScope !== 'video' && !['no_audio', 'silent'].includes(audioPreflight?.reason);
  const chart = audible && minimumChart <= available ? contextUnits(spectrogramDemand) : 0;
  const dsp = audible && deepAudioAnalysis && audioPreflight?.reason !== 'no_obvious_bgm'
    ? contextUnits(audioAnalysisDemand) : 0;
  // The job measures a positive demand only for pre-authorized, usable music notes.
  const notes = dsp > 0 ? contextUnits(noteTranscriptionDemand) : 0;
  const share = noteAudioSharePercent(noteMaxAudioSharePercent);
  const dspMinimum = Math.min(dsp, MINIMUM_TEXT_EVIDENCE_TOKENS);
  const speechCoverageRatio = unitInterval(speechCoverage);
  const speechInformation = transcript ? 0.25 + 0.55 * speechCoverageRatio : 0;
  const netOcrInformation = ocr ? unitInterval(ocrInformation) : 0;
  const cappedSpeechInformation = Math.min(speechInformation, speechCoverageRatio);
  const textInformation = cappedSpeechInformation + (1 - cappedSpeechInformation) * netOcrInformation;
  // A single OCR modality may use the whole text pool. The competition share uses the raw speech score.
  const ocrShareUnits = !ocr ? 0 : !transcript ? OCR_SHARE_SCALE : Math.round(OCR_SHARE_SCALE *
    Math.max(ocrMinTextSharePercent / 100, Math.min(ocrMaxTextSharePercent / 100,
      netOcrInformation / (netOcrInformation + speechInformation))));
  // Preserve both feasible allocations and the text floor while bounding the sum of raw demands.
  const demandCap = Math.max(available, MINIMUM_TEXT_EVIDENCE_TOKENS);
  const textDemand = ocr ? Math.min(transcript, demandCap) + Math.min(ocr, demandCap) : transcript;
  const textMinimum = Math.min(textDemand, MINIMUM_TEXT_EVIDENCE_TOKENS);
  function plan(pictures, chartDemand, requestedNotes) {
    const mainDemand = pictures + textDemand;
    const pictureMinimum = Math.min(pictures, minimumPictures);
    const mainMinimum = pictureMinimum + textMinimum;
    const visualInformation = pictures ? 0.15 + 0.85 * unitInterval(visualChangeRatio) : 0;
    let mainInformation = pictures && transcript
      ? (visualInformation + speechInformation) / 2 : visualInformation + speechInformation;
    if (ocr) {
      mainInformation = pictures
        ? Math.max(visualInformation + (1 - visualInformation) * netOcrInformation / 2,
          (visualInformation + textInformation) / 2)
        : textInformation;
    }
    const nonNoteDemand = chartDemand + dsp;
    // A note allocation can grow only with the chart and DSP allocation supporting its share.
    const noteDemand = Math.min(requestedNotes, Math.floor(nonNoteDemand * share / (100 - share)));
    const hasNotes = noteDemand > 0;
    const audioOnlyRatio = hasNotes ? NOTE_AUDIO_MODE_WEIGHT : 1;
    const modeWeights = analysisScope === 'audio'
      ? { main: 1 / (1 + audioOnlyRatio), audio: audioOnlyRatio / (1 + audioOnlyRatio) }
      : analysisScope === 'video' ? { main: 1, audio: 0 } : evidenceModeWeights(videoMode, deepAudioAnalysis, hasNotes);
    const chartMinimum = Math.min(chartDemand, minimumChart);
    const nonNoteMinimum = chartMinimum + dspMinimum;
    // Find the smallest group allocation that preserves both floors after the capped notes are paid.
    const audioMinimum = hasNotes
      ? Math.min(nonNoteMinimum + noteDemand, Math.floor((nonNoteMinimum - 1) * 100 / (100 - share)) + 1)
      : nonNoteMinimum;
    const informationWeights = {
      main: mainInformation,
      audio: dsp ? 0.35 + 0.65 * unitInterval(musicCoverage) + (musicSegments ? 0.10 : 0) : chartDemand ? 0.25 : 0,
    };
    const groupWeights = { main: modeWeights.main * informationWeights.main, audio: modeWeights.audio * informationWeights.audio };
    const [mainContextLimit, audioContextLimit] = allocatePair(available,
      { demand: mainDemand, minimum: mainMinimum, weight: groupWeights.main },
      { demand: nonNoteDemand + noteDemand, minimum: audioMinimum, weight: groupWeights.audio });
    const noteTranscriptionContextLimit = Math.min(noteDemand, Math.floor(audioContextLimit * share / 100));
    const [spectrogramContextLimit, audioAnalysisContextLimit] = allocatePair(
      audioContextLimit - noteTranscriptionContextLimit,
      { demand: chartDemand, minimum: chartMinimum, weight: 0.55 },
      { demand: dsp, minimum: dspMinimum, weight: 0.45 });
    const allocation = { mainContextLimit, audioContextLimit, spectrogramContextLimit, audioAnalysisContextLimit, noteTranscriptionContextLimit,
      modeWeights, informationWeights, groupWeights };
    if (!ocr) return allocation;

    const [pictureContextLimit, textContextLimit] = allocatePair(mainContextLimit,
      { demand: pictures, minimum: pictureMinimum, weight: visualInformation },
      { demand: textDemand, minimum: textMinimum, weight: textInformation });
    const ocrMinimum = Math.max(0, textContextLimit - transcript);
    const ocrMaximum = Math.min(textContextLimit, ocr);
    const ocrTarget = Math.floor(textContextLimit * ocrShareUnits / OCR_SHARE_SCALE);
    const ocrContextLimit = Math.max(ocrMinimum, Math.min(ocrMaximum, ocrTarget));
    return { ...allocation, pictureContextLimit, transcriptContextLimit: textContextLimit - ocrContextLimit,
      ocrContextLimit, ocrShareUnits };
  }
  function withUsableChart(pictures, requestedNotes) {
    const allocation = plan(pictures, chart, requestedNotes);
    // The chart planner cannot emit a partial-duration result below its minimum rate.
    return chart > 0 && allocation.spectrogramContextLimit < minimumChart
      ? plan(pictures, 0, requestedNotes) : allocation;
  }
  function allocate(pictures) {
    const allocation = withUsableChart(pictures, notes);
    return notes > 0 && allocation.noteTranscriptionContextLimit === 0 ? withUsableChart(pictures, 0) : allocation;
  }
  if (ocr) {
    const pictures = pictureContextDemand >= minimumPictures ? Math.min(pictureContextDemand, available) : 0;
    const allocation = allocate(pictures);
    return pictures > 0 && allocation.pictureContextLimit < minimumPictures ? allocate(0) : allocation;
  }
  const allocation = allocate(pictureContextDemand);
  const availablePictures = allocation.mainContextLimit - Math.min(transcript, allocation.mainContextLimit);
  return pictureContextDemand > 0 && availablePictures < minimumPictures ? allocate(0) : allocation;
}

export function evidenceWeights(profile, segments, durationSeconds, { cellHeight, highCellHeight } = {}) {
  const observedChangeRatio = Math.max(0, Math.min(1, profile.nativeChangeRatio));
  const distinctFrameRatio = Math.min(1, profile.nativeRetainedFrameCount / Math.max(1, profile.originalFrameCount));
  const visualChangeRatio = Math.min(observedChangeRatio, distinctFrameRatio);
  const speechRanges = (segments ?? []).map(({ startSeconds, endSeconds }) => ({ startSeconds, endSeconds }))
    .sort((left, right) => left.startSeconds - right.startSeconds);
  let speechSeconds = 0;
  let through = 0;
  for (const { startSeconds, endSeconds } of speechRanges) {
    const end = Math.min(endSeconds, durationSeconds);
    speechSeconds += Math.max(0, end - Math.max(through, startSeconds));
    through = Math.max(through, end);
  }
  const speechCoverage = durationSeconds > 0 ? speechSeconds / durationSeconds : 0;
  const pictureScore = 0.15 + 0.85 * visualChangeRatio;
  const textScore = speechRanges.length ? 0.25 + 0.55 * speechCoverage : 0;
  const pictureWeight = pictureScore / (pictureScore + textScore);
  const textWeight = 1 - pictureWeight;
  const resolutionWeightFactor = cellHeight > 0 && highCellHeight > 0 ? Math.min(1.8, highCellHeight / cellHeight) : 1;
  const pictureMultiplier = PICTURE_MULTIPLIER * resolutionWeightFactor;
  const pictureShare = pictureMultiplier * pictureWeight / (pictureMultiplier * pictureWeight + textWeight);
  const priority = Math.abs(pictureWeight - textWeight) <= BALANCED_WEIGHT_GAP
    ? 'balanced' : pictureWeight > textWeight ? 'picture_first' : 'text_first';
  return { priority, pictureWeight, textWeight, pictureShare, textShare: 1 - pictureShare,
    visualChangeRatio, speechCoverage, resolutionWeightFactor, pictureMultiplier, textMultiplier: 1 };
}

export function selectEvidenceAllocation({ profile, weights, budget, frameCost, makeChoice, raw, keyframeLimit }) {
  const pool = budget.imageContextUnits;
  const pictureQuota = Math.floor(pool * weights.pictureShare);
  const nativeCost = frameCost(profile.nativeRetainedFrameCount);
  const floorCost = frameCost(profile.timeFloorRetainedFrameCount);
  const imageMinimum = Math.min(pool, frameCost(1));
  const pictureFirst = pool - Math.min(pictureQuota, nativeCost);
  const textFirst = Math.max(pool - pictureQuota, pool - nativeCost);
  const first = weights.priority === 'picture_first' ? pictureFirst : textFirst;
  const textOptions = [
    first, pool - pictureQuota, raw.count.tokens, pool - Math.min(floorCost, nativeCost), pool - imageMinimum,
  ].map(limit => Math.max(0, Math.min(limit, pool - imageMinimum, raw.count.tokens)));
  let best;
  for (const limit of new Set(textOptions)) {
    const choice = makeChoice(limit);
    if (choice.count.tokens > pool) continue;
    const pictureCapacity = Math.min(budget.maxOutputFrames, frameContextCapacity(pool - choice.count.tokens, budget));
    const pictureFrames = profile.nativeRetainedFrameCount <= pictureCapacity
      ? profile.nativeRetainedFrameCount : profile.timeFloorRetainedFrameCount <= pictureCapacity
        ? pictureCapacity : Math.min(pictureCapacity, keyframeLimit);
    const pictureReference = Math.max(1, Math.min(profile.nativeRetainedFrameCount, budget.maxOutputFrames));
    const textQuality = choice.payload.delivery === 'deferred' ? 0 :
      Math.min(1, Math.sqrt(choice.count.tokens / Math.max(1, raw.count.tokens)));
    const score = weights.pictureShare * Math.min(1, pictureFrames / pictureReference) +
      weights.textShare * textQuality;
    if (!best || score > best.score) best = { choice, score };
  }
  return best?.choice ?? makeChoice(0);
}

