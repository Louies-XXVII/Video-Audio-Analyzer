import { readFileSync, statSync } from 'node:fs';
import { updateJsonFile, updateJsonFileAsync } from './json-file-update.mjs';
import {
  SPECTROGRAM_MAX_POINTS_PER_SECOND,
  SPECTROGRAM_MIN_POINTS_PER_SECOND,
  spectrogramImageGeometry,
  spectrogramPagePointLimit,
  spectrogramTimelinePointCount,
} from './audio-spectrum.mjs';

// Kept for callers of the legacy frame pager. New jobs pack by measured wire size.
export const SHEETS_PER_PAGE = 2;
export const FRAMES_PER_SHEET = 12;
export const MAX_IMAGE_BYTES = 750_000;
export const MAX_RESPONSE_BYTES = 1_200_000;
export const FRAME_SHEET_WIDTH = 1290;
export const FRAME_SHEET_HEIGHT = 608;
export const PAGE_METADATA_BYTES = 4_096;
export const SPECTROGRAM_METADATA_UNITS = 64;
const MIN_CHART_RESPONSE_BYTES = PAGE_METADATA_BYTES + 256;
const legacyAllocationSettings = new Set(['audioAnalysisMaxTokens', 'imageContextPercent', 'spectrogramSharePercent', 'maxVisualBytes']);
export const modelProfiles = Object.freeze(['openai', 'anthropic', 'google', 'generic']);
const choiceSettings = {
  modelProfile: modelProfiles,
  asrEngine: ['auto', 'builtin', 'faster-whisper', 'external_local'],
  textCompressorEngine: ['builtin', 'auto', 'llmlingua2_small', 'llmlingua2_large', 'external_local'],
  ocrEngine: ['auto', 'off', 'rapidocr', 'external_local'],
  diarizationEngine: ['auto', 'off', 'sherpa_campplus', 'external_local'],
  audioSeparationEngine: ['auto', 'off', 'audio_separator', 'external_local'],
};

export const settingsBounds = Object.freeze({
  ...choiceSettings,
  fullFrameThreshold: [360, 1, 10_000],
  similarityThreshold: [0.90, 0.80, 1],
  minimumSamplingFps: [0.5, 0.001, 240],
  contextTokens: [75_000, 1_000, 2_000_000],
  textTokens: [6_000, 0, 2_000_000],
  transcriptShortTokens: [2_250, 1, 200_000],
  transcriptRawTokens: [9_000, 1, 200_000],
  outputReserveTokens: [8_000, 0, 2_000_000],
  noteMaxAudioSharePercent: [50, 25, 75],
  ocrMinTextSharePercent: [25, 0, 90],
  ocrMaxTextSharePercent: [75, 0, 90],
  ocrShareLocked: [false, true],
  allowModelEarlyStop: [false, true],
  frameSheetMetadataUnits: [240, 0, 10_000],
  estimatedSpectrogramVisualBytes: [undefined, 1_000, MAX_RESPONSE_BYTES],
  maxResponseBytes: [MAX_RESPONSE_BYTES, 30_000, 8_000_000],
  fallbackFrameLimit: [48, 1, 96],
  scanTimeoutSeconds: [900, 10, 7200],
  jobStallTimeoutSeconds: [900, 60, 7200],
  jobMaxDurationMinutes: [120, 10, 720],
  youtubeMaxHeight: [720, 144, 2160],
  youtubeLongMaxHeight: [360, 144, 2160],
  // Allow existing custom files to supply their own tighter limits.
  maxOutputFrames: [undefined, 1, 100_000],
  maxVisualPages: [undefined, 1, 10_000],
  maxImageContextUnits: [undefined, 1, 2_000_000],
  maxSheetsPerPage: [undefined, 1, 1_000],
});
for (const limits of Object.values(settingsBounds)) Object.freeze(limits);
export const defaultFrameBudget = Object.freeze(Object.fromEntries(
  Object.entries(settingsBounds).filter(([key, [value]]) => key !== 'asrEngine' && value !== undefined)
    .map(([key, [value]]) => [key, value]),
));

export function loadFrameBudget(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return validateFrameBudget(migrateFrameBudget(saved));
  } catch (error) {
    if (error.code === 'ENOENT') return defaultFrameBudget;
    throw error;
  }
}

function migrateFrameBudget(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return saved;
  const migrated = configuredSettings(saved);
  if (migrated.ocrEngine === 'off' && !Object.hasOwn(migrated, 'ocrShareLocked')) {
    migrated.ocrMinTextSharePercent = 0;
    migrated.ocrMaxTextSharePercent = 0;
    migrated.ocrShareLocked = true;
  } else if (!Object.hasOwn(migrated, 'ocrShareLocked') &&
      (migrated.ocrMinTextSharePercent ?? defaultFrameBudget.ocrMinTextSharePercent) ===
      (migrated.ocrMaxTextSharePercent ?? defaultFrameBudget.ocrMaxTextSharePercent)) {
    migrated.ocrShareLocked = true;
  }
  return migrated;
}

function invalidBudget(message) {
  return Object.assign(new Error(message), { code: 'invalid_budget' });
}

export function validateFrameBudget(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw invalidBudget('Video frame budget must be a JSON object.');
  }
  if (Object.hasOwn(settings, 'maxVisualBytes')) throw invalidBudget('maxVisualBytes is retired.');
  const currentSettings = configuredSettings(settings);
  for (const [key, value] of Object.entries(currentSettings)) {
    if (Object.hasOwn(choiceSettings, key)) {
      if (!choiceSettings[key].includes(value)) throw invalidBudget('Invalid video frame budget setting: ' + key);
      continue;
    }
    if (key === 'allowModelEarlyStop' || key === 'ocrShareLocked') {
      if (typeof value !== 'boolean') throw invalidBudget('Invalid video frame budget setting: ' + key);
      continue;
    }
    const limits = Object.hasOwn(settingsBounds, key) && settingsBounds[key];
    const acceptsFraction = key === 'similarityThreshold' || key === 'minimumSamplingFps';
    if (!limits || !Number.isFinite(value) || value < limits[1] || value > limits[2] ||
        (!acceptsFraction && !Number.isInteger(value)) ||
        (key === 'minimumSamplingFps' && Math.round(value * 1000) / 1000 !== value)) {
      throw invalidBudget('Invalid video frame budget setting: ' + key);
    }
  }
  const validated = { ...defaultFrameBudget, ...currentSettings };
  const { ocrMinTextSharePercent, ocrMaxTextSharePercent, ocrShareLocked, ocrEngine } = validated;
  if (ocrMinTextSharePercent > ocrMaxTextSharePercent ||
      ocrShareLocked !== (ocrMinTextSharePercent === ocrMaxTextSharePercent)) {
    throw invalidBudget('Invalid OCR share range or ocrShareLocked.');
  }
  if (ocrEngine === 'off' && (ocrMinTextSharePercent !== 0 || ocrMaxTextSharePercent !== 0)) {
    throw invalidBudget('ocrEngine off requires a locked OCR share of 0/0.');
  }
  if (validated.contextTokens <= validated.textTokens + validated.outputReserveTokens) {
    throw invalidBudget('contextTokens must exceed textTokens plus outputReserveTokens.');
  }
  if (validated.transcriptShortTokens < 1 || validated.transcriptRawTokens < validated.transcriptShortTokens) {
    throw invalidBudget('Invalid transcript token limits.');
  }
  if (validated.jobMaxDurationMinutes * 60 < validated.jobStallTimeoutSeconds) {
    throw invalidBudget('jobMaxDurationMinutes must cover at least jobStallTimeoutSeconds.');
  }
  return Object.freeze(validated);
}

function configuredSettings(settings) {
  return Object.fromEntries(Object.entries(settings ?? {}).filter(([key]) => !legacyAllocationSettings.has(key)));
}

export function createFrameBudgetStore(file) {
  let snapshot = defaultFrameBudget;
  let revision;
  function read(force = false) {
    try {
      const info = statSync(file, { throwIfNoEntry: false });
      const current = info && `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}`;
      if (force || current !== revision) {
        snapshot = loadFrameBudget(file);
        revision = current;
      }
    } catch {
      // Keep the last good snapshot if another editor writes invalid JSON.
    }
    return snapshot;
  }
  read(true);
  function applyPatch(patch, updateFile) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw invalidBudget('Video frame budget patch must be a JSON object.');
    }
    if (Object.hasOwn(patch, 'maxVisualBytes')) throw invalidBudget('maxVisualBytes is retired.');
    return updateFile(file, () => validateFrameBudget({ ...loadFrameBudget(file), ...patch }));
  }
  function saveSnapshot(updated) {
    snapshot = updated;
    revision = undefined;
    return snapshot;
  }
  return {
    get: () => read(),
    reload: () => read(true),
    update: patch => saveSnapshot(applyPatch(patch, updateJsonFile)),
    updateAsync: async patch => saveSnapshot(await applyPatch(patch, updateJsonFileAsync)),
  };
}

// OpenAI's API image input cost calculator publishes this high-detail sizing
// profile for GPT-5.6 Sol. It is a proxy for the ChatGPT vision route.
// https://developers.openai.com/api/docs/guides/images-vision#calculating-costs
export const imageTokenCounting = Object.freeze({
  method: 'openai_api_patch_calculator',
  model: 'gpt-5.6-sol',
  detail: 'high',
  patchSize: 32,
  maxDimension: 2048,
  maxPatches: 2500,
  multiplier: 1.2,
  exact: false,
});

const visionRules = Object.freeze({
  openai: imageTokenCounting,
  anthropic: Object.freeze({ method: 'image_area', model: 'anthropic', maxDimension: 1568, exact: false }),
  google: Object.freeze({ method: 'image_tiles', model: 'google', maxDimension: 1536, exact: false }),
  generic: Object.freeze({ method: 'image_area', model: 'generic', maxDimension: 1280, exact: false }),
});
const profileResponseCaps = Object.freeze({ openai: MAX_RESPONSE_BYTES, anthropic: 4_000_000,
  google: 4_000_000, generic: 2_000_000 });

export function responseByteLimit(profile, requested) {
  const cap = Object.hasOwn(profileResponseCaps, profile) ? profileResponseCaps[profile] : MAX_RESPONSE_BYTES;
  return Math.min(cap, Number.isSafeInteger(requested) && requested > 0 ? requested : MAX_RESPONSE_BYTES);
}

function rulesForProfile(profile) {
  if (!Object.hasOwn(visionRules, profile)) throw new RangeError('Unknown video model profile.');
  return visionRules[profile];
}

export function estimateImageContextUnits(width, height, profile = defaultFrameBudget.modelProfile) {
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new RangeError('Expected positive integer image dimensions.');
  }
  const rules = rulesForProfile(profile);
  if (profile === 'google') {
    return width <= 384 && height <= 384 ? 258 : Math.ceil(width / 768) * Math.ceil(height / 768) * 258;
  }
  if (profile !== 'openai') return Math.ceil(width * height / 750);
  const { patchSize, maxDimension, maxPatches, multiplier } = rules;
  const fit = Math.min(1, maxDimension / Math.max(width, height));
  let fittedWidth = Math.max(1, Math.round(width * fit));
  let fittedHeight = Math.max(1, Math.round(height * fit));
  const patches = () => Math.ceil(fittedWidth / patchSize) * Math.ceil(fittedHeight / patchSize);
  if (patches() > maxPatches) {
    const scale = Math.sqrt((patchSize ** 2 * maxPatches) / (fittedWidth * fittedHeight));
    const wide = fittedWidth * scale / patchSize;
    const high = fittedHeight * scale / patchSize;
    const adjusted = scale * Math.min(Math.floor(wide) / wide, Math.floor(high) / high);
    fittedWidth = Math.max(1, Math.floor(fittedWidth * adjusted));
    fittedHeight = Math.max(1, Math.floor(fittedHeight * adjusted));
  }
  return Math.ceil(patches() * multiplier);
}

const sheetTiers = {
  high: { area: 55_000, barHeight: 20, fontSize: 15, grids: [[6, 2], [4, 3], [3, 4]] },
  medium: { area: 36_000, barHeight: 18, fontSize: 13, grids: [[8, 2], [4, 4]] },
  low: { area: 21_500, barHeight: 16, fontSize: 12, grids: [[10, 2], [5, 4]] },
};

export function computeSheetLayout({ tier = 'high', sourceWidth, sourceHeight, orientation,
  profile = defaultFrameBudget.modelProfile } = {}) {
  if (!Object.hasOwn(sheetTiers, tier)) throw new RangeError('Unknown frame sheet tier.');
  const { maxDimension } = rulesForProfile(profile);
  const { area, barHeight, fontSize, grids } = sheetTiers[tier];
  const targetRatio = 16 / 9;
  const validSource = [sourceWidth, sourceHeight].every(value => Number.isFinite(value) && value > 0);
  const ratio = validSource ? Math.max(0.45, Math.min(2.4, sourceWidth / sourceHeight))
    : orientation === 'portrait' ? 1 / targetRatio : targetRatio;
  const idealWidth = Math.sqrt(area * ratio);
  const patch = imageTokenCounting.patchSize;
  const cellWidth = Math.max(128, Math.round(idealWidth / patch) * patch);
  const cellTotalHeight = Math.max(Math.ceil((96 + barHeight) / patch),
    Math.round((area / idealWidth + barHeight) / patch)) * patch;
  const shapes = grids.map(([columns, rows]) => ({
    columns, rows, width: columns * cellWidth, height: rows * cellTotalHeight,
  })).filter(({ width, height }) => width <= maxDimension && height <= maxDimension);
  const [shape] = shapes.sort((left, right) =>
    Math.abs(left.width / left.height - targetRatio) - Math.abs(right.width / right.height - targetRatio));
  return Object.freeze({
    tier, orientation: ratio < 1 ? 'portrait' : 'landscape', ...shape,
    framesPerSheet: shape.columns * shape.rows, cellWidth, cellHeight: cellTotalHeight - barHeight, barHeight, fontSize,
  });
}

export function frameSheetDimensions(layout, frameCount) {
  const rows = Math.ceil(frameCount / layout.columns);
  const columns = rows === 1 ? frameCount : layout.columns;
  return { rows, columns, width: columns * layout.cellWidth, height: rows * (layout.cellHeight + layout.barHeight) };
}

export function frameContextCapacity(contextLimit, budget) {
  const {
    sheetLayout, framesPerSheet = FRAMES_PER_SHEET, frameSheetContextUnits,
    frameSheetMetadataUnits = defaultFrameBudget.frameSheetMetadataUnits,
    modelProfile = defaultFrameBudget.modelProfile,
  } = budget;
  const fullSheets = Math.floor(Math.max(0, contextLimit) / frameSheetContextUnits);
  const fullFrames = fullSheets * framesPerSheet;
  if (!sheetLayout || contextLimit === Infinity) return fullFrames;
  const remaining = contextLimit - fullSheets * frameSheetContextUnits;
  for (let count = framesPerSheet - 1; count > 0; count -= 1) {
    const { width, height } = frameSheetDimensions(sheetLayout, count);
    if (estimateImageContextUnits(width, height, modelProfile) + frameSheetMetadataUnits <= remaining) return fullFrames + count;
  }
  return fullFrames;
}

const estimatedSheetVisualBytes = 150_000;

function nonnegativeInteger(value, defaultValue) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : defaultValue;
}

export function noteAudioSharePercent(value) {
  const [defaultValue, minimum, maximum] = settingsBounds.noteMaxAudioSharePercent;
  return Number.isInteger(value) && value >= minimum && value <= maximum ? value : defaultValue;
}

export function resolveVideoFrameBudget(config, options = {}) {
  const settings = { ...defaultFrameBudget, ...configuredSettings(config) };
  const noteMaxAudioSharePercent = noteAudioSharePercent(settings.noteMaxAudioSharePercent);
  const modelProfile = options.modelProfile ?? settings.modelProfile;
  const tokenCounting = rulesForProfile(modelProfile);
  const contextTokens = Math.min(settings.contextTokens, nonnegativeInteger(options.contextTokens, settings.contextTokens));
  const textTokens = nonnegativeInteger(options.textTokens, settings.textTokens);
  const outputReserveTokens = nonnegativeInteger(options.outputReserveTokens, settings.outputReserveTokens);
  const transcriptTokens = nonnegativeInteger(options.transcriptTokens,
    settings.transcriptShortTokens + settings.transcriptRawTokens);
  const mediaType = options.mediaType === 'audio' ? 'audio' : 'video';
  const audioOnly = mediaType === 'audio';
  const spectrogramRequested = audioOnly || options.spectrogram === true;
  const audioAnalysisRequested = options.audioAnalysisRequested ?? spectrogramRequested;
  const audioReason = options.audioPreflight?.reason;
  const audibleAudio = audioReason !== 'no_audio' && audioReason !== 'silent';
  const analyzeAudio = audioAnalysisRequested && audibleAudio && audioReason !== 'no_obvious_bgm';
  const netMediaContextUnits = Math.max(0, contextTokens - textTokens - outputReserveTokens);
  const lifecycleContextUnits = Math.min(netMediaContextUnits, nonnegativeInteger(options.lifecycleContextUnits, 0));
  const evidenceContextUnits = netMediaContextUnits - lifecycleContextUnits;
  // Unallocated chart callers can probe the whole net pool. Combined delivery passes an explicit split.
  const combinedAllocation = options.mainContextLimit !== undefined ||
    options.audioContextLimit !== undefined || options.spectrogramContextLimit !== undefined ||
    options.audioAnalysisContextLimit !== undefined || options.noteTranscriptionContextLimit !== undefined;
  const remainingAfterSpeech = Math.max(0, evidenceContextUnits - transcriptTokens);
  const mainContextLimit = Math.min(evidenceContextUnits, nonnegativeInteger(options.mainContextLimit,
    audioOnly ? transcriptTokens : evidenceContextUnits));
  const ocrContextLimit = audioOnly ? 0 : Math.min(mainContextLimit, nonnegativeInteger(options.ocrContextLimit, 0));
  const availableAudioContext = combinedAllocation ? evidenceContextUnits - mainContextLimit : remainingAfterSpeech;
  const audioCapacity = Math.min(availableAudioContext, nonnegativeInteger(options.audioContextLimit, availableAudioContext));
  const spectrogramContextLimit = spectrogramRequested && audibleAudio ?
    Math.min(audioCapacity, nonnegativeInteger(options.spectrogramContextLimit, audioCapacity)) : 0;
  const spectrogramContextUsed = nonnegativeInteger(options.spectrogramContextUsed, undefined);
  if (spectrogramContextUsed > spectrogramContextLimit) {
    throw new RangeError('Measured spectrogram context exceeds the chart allowance.');
  }
  const audioTextPool = audioOnly ? evidenceContextUnits - (spectrogramContextUsed ?? spectrogramContextLimit) : undefined;
  const availableAudioText = audioCapacity - (spectrogramContextUsed ?? spectrogramContextLimit);
  const noteTranscriptionContextLimit = analyzeAudio
    ? Math.min(availableAudioText, Math.floor(audioCapacity * noteMaxAudioSharePercent / 100),
      nonnegativeInteger(options.noteTranscriptionContextLimit, 0)) : 0;
  const availableDspContext = availableAudioText - noteTranscriptionContextLimit;
  const audioAnalysisContextLimit = analyzeAudio ?
    Math.min(availableDspContext, nonnegativeInteger(options.audioAnalysisContextLimit, availableDspContext)) : 0;
  const audioAnalysisTokens = nonnegativeInteger(options.audioAnalysisTokens, undefined);
  const noteTranscriptionTokens = nonnegativeInteger(options.noteTranscriptionTokens, undefined);
  if (noteTranscriptionTokens > noteTranscriptionContextLimit) {
    throw new RangeError('Measured note transcription exceeds the note allowance.');
  }
  const imageContextUnits = audioOnly ? 0 : Math.max(0, mainContextLimit - transcriptTokens - ocrContextLimit);
  const maxResponseBytes = responseByteLimit(modelProfile, settings.maxResponseBytes);
  const responseImageBytes = Math.floor((maxResponseBytes - PAGE_METADATA_BYTES) * 3 / 4);
  const maxImageBytes = modelProfile === 'openai' ? Math.min(MAX_IMAGE_BYTES, responseImageBytes) : responseImageBytes;
  const durationSeconds = Number.isFinite(options.durationSeconds) ? Math.max(0, options.durationSeconds) : 0;
  const configuredVisualContextLimit = settings.maxImageContextUnits ?? Infinity;
  const visualContextLimit = nonnegativeInteger(options.visualContextLimit, undefined);
  const sharedVisualContextLimit = Math.min(imageContextUnits, configuredVisualContextLimit);
  const maxImageContextUnits = audioOnly ? 0 : Math.min(sharedVisualContextLimit, visualContextLimit ?? Infinity);
  let visualContextLimitSource = configuredVisualContextLimit < imageContextUnits ? 'configured' : 'shared_context';
  if (maxImageContextUnits < sharedVisualContextLimit) visualContextLimitSource = 'allocation';
  let sheetLayout = options.sheetLayout;
  if (sheetLayout && Math.max(sheetLayout.width, sheetLayout.height) > tokenCounting.maxDimension) {
    const { tier, orientation, cellWidth, cellHeight, analysisHeightLimit } = sheetLayout;
    sheetLayout = { ...computeSheetLayout({ tier, orientation, profile: modelProfile,
      sourceWidth: options.sourceWidth ?? cellWidth, sourceHeight: options.sourceHeight ?? cellHeight }),
      ...(analysisHeightLimit && { analysisHeightLimit }) };
  } else if (!sheetLayout && (modelProfile !== 'openai' || options.sheetTier ||
      options.orientation || options.sourceWidth || options.sourceHeight)) {
    sheetLayout = computeSheetLayout({ tier: options.sheetTier, orientation: options.orientation,
      sourceWidth: options.sourceWidth, sourceHeight: options.sourceHeight, profile: modelProfile });
  }
  const framesPerSheet = sheetLayout?.framesPerSheet ?? FRAMES_PER_SHEET;
  const frameSheetWidth = sheetLayout?.width ?? options.frameSheetWidth ?? FRAME_SHEET_WIDTH;
  const frameSheetHeight = sheetLayout?.height ?? options.frameSheetHeight ?? FRAME_SHEET_HEIGHT;
  const frameSheetContextUnits = estimateImageContextUnits(frameSheetWidth, frameSheetHeight, modelProfile) + settings.frameSheetMetadataUnits;
  const contextFrameCapacity = frameContextCapacity(maxImageContextUnits,
    { sheetLayout, framesPerSheet, frameSheetContextUnits, frameSheetMetadataUnits: settings.frameSheetMetadataUnits, modelProfile });
  const contextSheetCapacity = Math.ceil(contextFrameCapacity / framesPerSheet);
  const maxSheetsPerPage = Math.min(settings.maxSheetsPerPage ?? Infinity, Math.max(1, contextSheetCapacity));
  const configuredFrameCapacity = settings.maxOutputFrames ?? Infinity;
  const pageFrameCapacity = (settings.maxVisualPages ?? Infinity) * maxSheetsPerPage * framesPerSheet;
  const maxOutputFrames = Math.min(contextFrameCapacity, configuredFrameCapacity, pageFrameCapacity);
  let outputFrameBudgetReason = 'image_context_budget';
  if (maxOutputFrames < contextFrameCapacity) {
    outputFrameBudgetReason = maxOutputFrames === configuredFrameCapacity ? 'output_frame_budget' : 'tool_call_budget';
  }
  // A large encoded sheet may fill a response by itself.
  const maxVisualPages = Math.min(Math.ceil(maxOutputFrames / framesPerSheet), settings.maxVisualPages ?? Infinity);

  return Object.freeze({
    ...settings,
    noteMaxAudioSharePercent,
    allowModelEarlyStop: settings.allowModelEarlyStop === true,
    modelProfile,
    contextTokens, usableContextTokens: contextTokens, textTokens, outputReserveTokens, transcriptTokens,
    netMediaContextUnits, lifecycleContextUnits, evidenceContextUnits, mainContextLimit,
    ...(ocrContextLimit > 0 && { ocrContextLimit }),
    audioContextLimit: combinedAllocation ? audioCapacity
      : spectrogramContextLimit + audioAnalysisContextLimit + noteTranscriptionContextLimit,
    ...(audioOnly && { netAudioContextUnits: netMediaContextUnits, audioTextPool }),
    ...(spectrogramContextUsed !== undefined && { spectrogramContextUsed }),
    ...(audioAnalysisTokens !== undefined && { audioAnalysisTokens }),
    ...(noteTranscriptionTokens !== undefined && { noteTranscriptionTokens }),
    imageContextUnits, imageTokenCounting: tokenCounting, maxImageContextUnits, frameSheetContextUnits, frameSheetWidth, frameSheetHeight,
    framesPerSheet, ...(sheetLayout && { sheetLayout, sheetTier: sheetLayout.tier, sheetOrientation: sheetLayout.orientation }),
    visualContextLimit, visualContextLimitSource,
    maxOutputFrames, outputFrameBudgetReason,
    maxResponseBytes, maxImageBytes, maxVisualPages, maxSheetsPerPage,
    durationSeconds, mediaType, spectrogramRequested, spectrogramContextLimit, audioAnalysisContextLimit,
    spectrogramMetadataUnits: options.spectrogramMetadataUnits ?? SPECTROGRAM_METADATA_UNITS,
    spectrogramFirstPageMetadataUnits: options.spectrogramFirstPageMetadataUnits ?? 0,
    noteTranscriptionContextLimit, spectrogramCount: 0,
    spectrogramContextUnits: 0, spectrogramVisualBytes: 0,
    spectrogramSamplesPerSecond: null, spectrogramPointCount: 0,
    spectrogramExhaustive: false, spectrogramBudgetReason: null,
  });
}

function chartPage(pointCount, profile, metadataUnits) {
  const { width, height } = spectrogramImageGeometry(pointCount);
  const imageContextUnits = estimateImageContextUnits(width, height, profile);
  return {
    width, height, imageContextUnits,
    contextUnits: imageContextUnits + metadataUnits,
    estimatedVisualBytes: measuredImageBytes(Math.ceil(width * height / 2)) + PAGE_METADATA_BYTES,
  };
}

function chartCandidate(budget, samplesPerSecond, pointsPerPage) {
  const { durationSeconds, modelProfile, spectrogramMetadataUnits = SPECTROGRAM_METADATA_UNITS,
    spectrogramFirstPageMetadataUnits = 0 } = budget;
  const pointCount = spectrogramTimelinePointCount(durationSeconds, samplesPerSecond);
  if (!pointCount) return null;
  const fullPages = Math.floor(pointCount / pointsPerPage);
  const tailPoints = pointCount % pointsPerPage;
  const full = fullPages ? chartPage(pointsPerPage, modelProfile, spectrogramMetadataUnits) : null;
  const tail = tailPoints ? chartPage(tailPoints, modelProfile, spectrogramMetadataUnits) : null;
  return {
    samplesPerSecond, pointCount, count: fullPages + !!tail,
    contextUnits: fullPages * (full?.contextUnits ?? 0) + (tail?.contextUnits ?? 0) + spectrogramFirstPageMetadataUnits,
    estimatedVisualBytes: fullPages * (full?.estimatedVisualBytes ?? 0) + (tail?.estimatedVisualBytes ?? 0),
    estimatedMaxResponseBytes: Math.max(full?.estimatedVisualBytes ?? 0, tail?.estimatedVisualBytes ?? 0),
  };
}

export function spectrogramContextDemand(budget) {
  const { modelProfile, spectrogramRequested } = budget;
  if (!spectrogramRequested) return { minimum: 0, desired: 0 };
  const pointsPerPage = spectrogramPagePointLimit(rulesForProfile(modelProfile).maxDimension);
  const minimum = chartCandidate(budget, SPECTROGRAM_MIN_POINTS_PER_SECOND, pointsPerPage);
  const desired = chartCandidate(budget, SPECTROGRAM_MAX_POINTS_PER_SECOND, pointsPerPage);
  return { minimum: minimum?.contextUnits ?? 0, desired: desired?.contextUnits ?? 0 };
}

export function resolveSpectrogramBudget(frameBudget, {
  maxSamplesPerSecond = SPECTROGRAM_MAX_POINTS_PER_SECOND, checkEstimatedWire = true,
} = {}) {
  if (!frameBudget.spectrogramRequested) return frameBudget;
  if (!Number.isInteger(maxSamplesPerSecond) || maxSamplesPerSecond < SPECTROGRAM_MIN_POINTS_PER_SECOND) {
    throw new RangeError('Expected a chart rate of at least five samples per second.');
  }
  const { maxResponseBytes, spectrogramContextLimit, modelProfile } = frameBudget;
  const pointsPerPage = spectrogramPagePointLimit(rulesForProfile(modelProfile).maxDimension);
  const minimum = chartCandidate(frameBudget, SPECTROGRAM_MIN_POINTS_PER_SECOND, pointsPerPage);
  const chartPlan = { ...frameBudget, spectrogramMinimum: minimum,
    spectrogramPagePointLimit: pointsPerPage };
  function budgetReason(candidate) {
    if (candidate.contextUnits > spectrogramContextLimit) return 'spectrogram_context_budget';
    const responseBytes = checkEstimatedWire ? candidate.estimatedMaxResponseBytes : MIN_CHART_RESPONSE_BYTES;
    if (responseBytes > maxResponseBytes) return 'spectrogram_response_budget';
    return null;
  }
  if (!minimum) return Object.freeze({ ...chartPlan, spectrogramBudgetReason: 'spectrogram_duration_unavailable' });
  const reason = budgetReason(minimum);
  if (reason) return Object.freeze({ ...chartPlan, spectrogramBudgetReason: reason });
  let selected = minimum;
  for (let rate = Math.min(SPECTROGRAM_MAX_POINTS_PER_SECOND, maxSamplesPerSecond);
    rate > SPECTROGRAM_MIN_POINTS_PER_SECOND; rate--) {
    const candidate = chartCandidate(frameBudget, rate, pointsPerPage);
    if (!candidate || budgetReason(candidate)) continue;
    selected = candidate;
    break;
  }
  return Object.freeze({
    ...chartPlan,
    spectrogramSamplesPerSecond: selected.samplesPerSecond, spectrogramCount: selected.count,
    spectrogramPointCount: selected.pointCount, spectrogramContextUnits: selected.contextUnits,
    spectrogramVisualBytes: selected.estimatedVisualBytes, spectrogramExhaustive: true,
    spectrogramBudgetReason: null,
  });
}

export function spectrogramRange(budget, offset) {
  const { durationSeconds, spectrogramCount, spectrogramPointCount, spectrogramSamplesPerSecond: samplesPerSecond,
    spectrogramPagePointLimit: pointsPerPage, modelProfile, spectrogramMetadataUnits = SPECTROGRAM_METADATA_UNITS,
    spectrogramFirstPageMetadataUnits = 0 } = budget;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= spectrogramCount) return null;
  const firstSample = offset * pointsPerPage;
  const sampleCount = Math.min(spectrogramPointCount - firstSample, pointsPerPage);
  const startSeconds = firstSample / samplesPerSecond;
  const endSeconds = Math.min(durationSeconds, (firstSample + sampleCount) / samplesPerSecond);
  return {
    startSeconds, endSeconds, firstSample, sampleCount, samplesPerSecond,
    startPoint: firstSample, pointCount: sampleCount, pointsPerSecond: samplesPerSecond,
    ...chartPage(sampleCount, modelProfile, spectrogramMetadataUnits + (offset === 0 ? spectrogramFirstPageMetadataUnits : 0)),
  };
}

export function estimateFrameOutput(frameCount, budget = defaultFrameBudget) {
  if (!Number.isSafeInteger(frameCount) || frameCount < 0) return null;
  const perSheet = budget.framesPerSheet ?? FRAMES_PER_SHEET;
  const fullSheets = Math.floor(frameCount / perSheet);
  const remaining = frameCount % perSheet;
  const sheets = fullSheets + Number(remaining > 0);
  const width = budget.frameSheetWidth ?? FRAME_SHEET_WIDTH;
  const height = budget.frameSheetHeight ?? FRAME_SHEET_HEIGHT;
  const metadataUnits = budget.frameSheetMetadataUnits ?? defaultFrameBudget.frameSheetMetadataUnits;
  const fullContextUnits = budget.frameSheetContextUnits ?? estimateImageContextUnits(width, height, budget.modelProfile) + metadataUnits;
  const tail = remaining && budget.sheetLayout ? frameSheetDimensions(budget.sheetLayout, remaining) : null;
  const visualBytes = (wide, high) => Math.ceil(estimatedSheetVisualBytes * wide * high / (FRAME_SHEET_WIDTH * FRAME_SHEET_HEIGHT));
  const fullBytes = budget.sheetLayout ? visualBytes(width, height) : estimatedSheetVisualBytes;
  const tailBytes = remaining ? (tail ? visualBytes(tail.width, tail.height) : fullBytes) : 0;
  const responseBytes = (budget.maxResponseBytes ?? MAX_RESPONSE_BYTES) - PAGE_METADATA_BYTES;
  const maxSheetsPerPage = budget.maxSheetsPerPage ?? Infinity;
  const sheetsPerPage = Math.min(maxSheetsPerPage, Math.max(1, Math.floor(responseBytes / fullBytes)));
  let pages = Math.ceil(fullSheets / sheetsPerPage);
  if (remaining) {
    const lastPageSheets = fullSheets ? (fullSheets - 1) % sheetsPerPage + 1 : 0;
    if (!lastPageSheets || lastPageSheets >= maxSheetsPerPage ||
      lastPageSheets * fullBytes + tailBytes > responseBytes) pages += 1;
  }
  const tailContextUnits = remaining ? (tail ? estimateImageContextUnits(tail.width, tail.height, budget.modelProfile) + metadataUnits
    : fullContextUnits) : 0;
  return {
    frames: frameCount, sheets, pages,
    width: !fullSheets && tail ? tail.width : width,
    height: !fullSheets && tail ? tail.height : height,
    estimatedVisualBytes: fullSheets * fullBytes + tailBytes + pages * PAGE_METADATA_BYTES,
    imageContextUnits: fullSheets * fullContextUnits + tailContextUnits,
  };
}

export function measuredImageBytes(size) {
  return 4 * Math.ceil(size / 3) + 256;
}

export function visualBudgetReason(budget, { frames, pages, imageContextUnits }) {
  if (frames > budget.maxOutputFrames) return budget.outputFrameBudgetReason ?? 'output_frame_budget';
  if (pages > budget.maxVisualPages) return 'tool_call_budget';
  if (imageContextUnits > budget.maxImageContextUnits) return 'image_context_budget';
  return null;
}

export function fallbackFrameLimit(budget) {
  const frameBudget = budget.frameSheetContextUnits === undefined ? resolveVideoFrameBudget(budget) : budget;
  return Math.min(frameBudget.fallbackFrameLimit, frameBudget.maxOutputFrames);
}
