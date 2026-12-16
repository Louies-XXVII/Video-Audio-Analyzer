import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { ocrFrameFilename } from './frame-sheet-decoder.mjs';
import {
  estimateFrameOutput, estimateImageContextUnits, frameSheetDimensions, measuredImageBytes,
  MAX_IMAGE_BYTES, PAGE_METADATA_BYTES, SHEETS_PER_PAGE, visualBudgetReason,
} from './video-frame-budget.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');
export const FRAME_RESPONSE_ENVELOPE_BYTES = 512;

export function describeCoverage(groups, durationSeconds, kind, pictureRange, repeatedRanges = []) {
  const covered = [];
  const repeated = repeatedRanges.filter(repeat => {
    const start = groups.findIndex(group => group.startSeconds <= repeat.referenceStartSeconds + 0.000_001 &&
      group.endSeconds >= repeat.referenceStartSeconds - 0.000_001);
    if (start < 0) return false;
    let cursor = groups[start].endSeconds;
    for (let index = start + 1; cursor < repeat.referenceEndSeconds - 0.000_001 && index < groups.length; index += 1) {
      if (groups[index].startSeconds > cursor + 0.000_001) break;
      cursor = Math.max(cursor, groups[index].endSeconds);
    }
    return cursor >= repeat.referenceEndSeconds - 0.000_001;
  });
  const ranges = repeated.length ? [...groups, ...repeated].sort((a, b) => a.startSeconds - b.startSeconds) : groups;
  for (const group of ranges) {
    const startSeconds = Math.max(0, Math.min(group.startSeconds, durationSeconds));
    const endSeconds = Math.max(startSeconds, Math.min(group.endSeconds, durationSeconds));
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
    const last = covered.at(-1);
    if (last && startSeconds <= last.endSeconds + 0.000_001) {
      last.endSeconds = Math.max(last.endSeconds, endSeconds);
    } else {
      covered.push({ startSeconds, endSeconds });
    }
  }
  const unprocessed = [];
  const expectedStart = pictureRange?.startSeconds ?? 0;
  const expectedEnd = pictureRange?.endSeconds ?? durationSeconds;
  const noPicture = [];
  if (expectedStart > 0.000_001) noPicture.push({ startSeconds: 0, endSeconds: expectedStart });
  if (expectedEnd < durationSeconds - 0.000_001) noPicture.push({ startSeconds: expectedEnd, endSeconds: durationSeconds });
  let cursor = expectedStart;
  for (const range of covered) {
    if (range.startSeconds > cursor + 0.000_001) unprocessed.push({ startSeconds: cursor, endSeconds: range.startSeconds });
    cursor = Math.max(cursor, range.endSeconds);
  }
  if (expectedEnd > cursor + 0.000_001) unprocessed.push({ startSeconds: cursor, endSeconds: expectedEnd });
  return { kind, covered, unprocessed, noPicture, complete: covered.length > 0 && !unprocessed.length,
    ...(repeated.length && { coverageIncludesRepeatedReferences: true }) };
}

function pageBytes(sheets, imageBytes) {
  return imageBytes + PAGE_METADATA_BYTES + 2 * Buffer.byteLength(JSON.stringify(sheets), 'utf8');
}

export function framePageResponseBytes(page, data) {
  const envelope = { content: [{ type: 'text', text: JSON.stringify(data) }] };
  return page.imageBytes + Buffer.byteLength(JSON.stringify(envelope), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES;
}

function toMilliseconds(seconds) {
  return Math.round(seconds * 1000);
}

// Tuples follow tile order. A timestamp equal to the interval's start needs only two entries.
function compactFrameRanges(groups) {
  return groups.map(({ frameSeconds, startSeconds, endSeconds }) => {
    const time = toMilliseconds(frameSeconds);
    const start = toMilliseconds(startSeconds);
    const end = toMilliseconds(endSeconds);
    return time === start ? [time, end] : [time, start, end];
  });
}

async function cropTailSheet(sheet) {
  const { frameTimes, cellWidth, cellHeight, barHeight } = sheet;
  if (frameTimes.length >= sheet.columns * sheet.rows ||
      ![cellWidth, cellHeight, barHeight].every(Number.isSafeInteger)) return sheet;
  const { rows, columns, width, height } = frameSheetDimensions(sheet, frameTimes.length);
  if (rows === sheet.rows && columns === sheet.columns) return sheet;
  const image = await sharp(sheet.image).extract({ left: 0, top: 0, width, height }).jpeg({ quality: 86 }).toBuffer();
  return { ...sheet, image, rows, columns };
}

async function attachOcrFrames(result, capture, durationSeconds) {
  const files = await readdir(capture.directory, { withFileTypes: true }).catch(() => []);
  const names = new Set(files.filter(file => file.isFile()).map(file => file.name));
  const durationMs = Number.isFinite(durationSeconds) && durationSeconds > 0 ? toMilliseconds(durationSeconds) : Infinity;
  const ocrFrames = capture.groups.flatMap((group, index) => {
    const filename = ocrFrameFilename(index);
    const ptsMs = toMilliseconds(group.frameSeconds);
    if (!Number.isSafeInteger(ptsMs) || ptsMs < 0 || ptsMs >= durationMs || !names.has(filename)) return [];
    // A visual planner's sampled window does not prove any particular text is visible throughout that window.
    return [{ frameId: `frame-${group.frameIndex ?? index}`, path: join(capture.directory, filename), ptsMs,
      startMs: ptsMs, endMs: ptsMs + 1, ...(group.sceneId !== undefined && { sceneId: group.sceneId }) }];
  });
  return ocrFrames.length ? { ...result, ocrDirectory: capture.directory, ocrFrames } : result;
}

export function mediaInterruption(error) {
  const code = error?.code ?? error?.reason ?? error?.status;
  if (/^(?:upstream_disconnected|ECONNRESET|ECONNABORTED|EPIPE|ENETRESET|UND_ERR_SOCKET)$/.test(code ?? '')) return 'upstream_disconnected';
  if (code === 'engine_disconnected' || code === 'ERR_IPC_CHANNEL_CLOSED' || error?.signal ||
      /(?:engine|worker|ffmpeg|whisper).{0,60}(?:crashed|unexpectedly exited|disconnected)/i.test(error?.message ?? '')) {
    return 'engine_disconnected';
  }
}

export async function stageFrameEvidence({ source, directory, decode, groups, expectedCount, kind, budget, signal,
  captureOcr = false, onPage, retainOnAbort }) {
  const estimate = estimateFrameOutput(expectedCount, budget);
  const excluded = visualBudgetReason(budget, estimate ?? {});
  if (excluded) return { budgetReason: excluded, phase: 'budget_check', encodedFrames: 0 };

  const captureDirectory = captureOcr && await mkdtemp(join(directory, 'ocr-frames-')).catch(() => undefined);
  const capture = captureDirectory ? { directory: captureDirectory, groups: [] } : undefined;
  let result;
  try {
    result = await stageVisualPages({ source, directory, decode, groups, expectedCount, kind, budget, signal, capture,
      onPage, retainOnAbort });
    if (capture?.groups.length && !signal.aborted) result = await attachOcrFrames(result, capture, budget.durationSeconds);
    return result;
  } finally {
    if (capture && !result?.ocrDirectory) await rm(capture.directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

async function stageVisualPages({ source, directory, decode, groups, expectedCount, kind, budget, signal, capture,
  onPage, retainOnAbort }) {
  const out = await mkdtemp(join(directory, 'visual-'));
  const pages = [];
  const deliveredGroups = [];
  let page, stored = false, partial = false;
  let encodedFrames = 0;
  const counts = { frames: 0, pages: 0, imageTokens: 0, imageContextUnits: 0, visualBytes: 0 };
  const rejected = (budgetReason, rejectedUsage) => ({ budgetReason, phase: 'encoding', encodedFrames, rejectedUsage });
  function resetPage() {
    return { offset: counts.frames, sheets: [], inputs: [], imageBytes: 0, imageContextUnits: 0, groups: [] };
  }
  function savePage() {
    if (!page?.sheets.length) return;
    page.visualBytes = pageBytes(page.sheets, page.imageBytes);
    counts.visualBytes += page.visualBytes;
    pages.push(page);
    page = undefined;
  }

  try {
    const iterator = decode(source.path, directory, {
      inputArgs: source.inputArgs,
      ...(kind !== 'every_frame' && groups.every(group => Number.isSafeInteger(group.frameIndex)) && {
        selectedFrameIndices: groups.map(group => group.frameIndex),
      }),
      signal,
      annotateTime: true,
      layout: budget.sheetLayout,
      ...(capture && { ocrCaptureDirectory: capture.directory }),
    });
    try {
      for await (const nativeSheet of iterator) {
        signal.throwIfAborted();
        encodedFrames += nativeSheet.frameTimes.length;
        const planned = groups.slice(counts.frames, counts.frames + nativeSheet.frameTimes.length);
        if (planned.length !== nativeSheet.frameTimes.length || planned.some((group, index) =>
          Math.abs((group.frameSeconds ?? group.startSeconds) - nativeSheet.frameTimes[index]) > 0.005)) {
          throw new Error('The rendered frame timestamps differ from the preflight plan.');
        }
        const ranges = planned.map((group, index) => ({ ...group, frameSeconds: nativeSheet.frameTimes[index] }));
        if (capture) for (const range of ranges) capture.groups.push(range);
        const { image, columns, rows, frameTimes } = await cropTailSheet(nativeSheet);
        if (image.length > (budget.maxImageBytes ?? MAX_IMAGE_BYTES)) {
          return rejected('image_transfer_limit', { imageBytes: image.length });
        }
        const { width, height } = await sharp(image).metadata();
        if (Math.max(width, height) > budget.imageTokenCounting?.maxDimension) {
          return rejected('image_transfer_limit', { width, height, maxDimension: budget.imageTokenCounting.maxDimension });
        }
        const imageTokens = estimateImageContextUnits(width, height, budget.modelProfile);
        const imageContextUnits = imageTokens + budget.frameSheetMetadataUnits;
        const firstFrame = counts.frames;
        const value = { columns, rows, firstFrame, frameRanges: compactFrameRanges(ranges), width, height, imageTokens };
        const wire = measuredImageBytes(image.length);
        if (page && (page.sheets.length >= (budget.maxSheetsPerPage ?? SHEETS_PER_PAGE) ||
            pageBytes([...page.sheets, { ...value, imageIndex: page.inputs.length }],
              page.imageBytes + wire) > budget.maxResponseBytes)) savePage();
        page ??= resetPage();
        const sheets = [...page.sheets, { ...value, imageIndex: page.inputs.length }];
        const responseBytes = pageBytes(sheets, page.imageBytes + wire);
        if (responseBytes > budget.maxResponseBytes) return rejected('tool_response_budget', { responseBytes });
        const prospective = {
          frames: counts.frames + frameTimes.length,
          pages: pages.length + 1,
          imageContextUnits: counts.imageContextUnits + imageContextUnits,
          visualBytes: counts.visualBytes + responseBytes,
        };
        const reason = visualBudgetReason(budget, prospective);
        if (reason) return rejected(reason, prospective);
        const input = join(out, `${counts.frames}.jpg`);
        await writeFile(input, image);
        page.sheets = sheets;
        page.inputs.push(input);
        page.groups.push(...ranges);
        page.imageBytes += wire;
        page.imageContextUnits += imageContextUnits;
        counts.imageTokens += imageTokens;
        counts.frames = prospective.frames;
        counts.imageContextUnits = prospective.imageContextUnits;
        deliveredGroups.push(...ranges);
        if (onPage) onPage({ ...page, inputs: [...page.inputs], groups: [...page.groups] });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      if (error?.code === 'sheet_too_large') return rejected('image_transfer_limit');
      const interruption = mediaInterruption(error);
      if (interruption) {
        savePage();
        stored = pages.length > 0;
        return { interruption, pages, groups: deliveredGroups, counts, encodedFrames };
      }
      partial = true;
    }

    savePage();
    if (!pages.length) return { failure: partial ? 'frame_decode_failed' : 'no_video_frames', encodedFrames };
    counts.pages = pages.length;
    stored = true;
    const { width, height } = pages[0].sheets[0];
    return { directory: out, pages, groups: deliveredGroups, counts, encodedFrames,
      partial: partial || counts.frames !== expectedCount, width, height };
  } finally {
    if (!stored && !(signal.aborted && retainOnAbort?.())) {
      await rm(out, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    }
  }
}

export async function loadFramePage(page) {
  return Promise.all(page.inputs.map(async input => ({
    type: 'image', mimeType: 'image/jpeg', data: (await readFile(input)).toString('base64'),
  })));
}

export function measureFramePageMetadata(counts, payloads) {
  const reservedMetadataUnits = counts.imageContextUnits - counts.imageTokens;
  const estimatedMetadataUnits = payloads.reduce((sum, data) => sum + estimateTranscriptTokens(data), 0);
  const chargedMetadataUnits = estimatedMetadataUnits;
  return { reservedMetadataUnits, estimatedMetadataUnits, chargedMetadataUnits,
    releasedMetadataUnits: Math.max(0, reservedMetadataUnits - chargedMetadataUnits),
    pictureContextUnits: counts.imageTokens + chargedMetadataUnits };
}
