import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { OCR_SNAPSHOT_SCALE, ocrFrameFilename } from './frame-sheet-decoder.mjs';
import { computeSheetLayout } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath, frameTileFilters, localVideoInputArgs } from './windows-runtime.mjs';

const run = promisify(execFile);
const MAX_FRAME_COUNT = 256;

function presentationTime(stderr) {
  for (const line of stderr.toString('utf8').split(/\r?\n/)) {
    if (!line.startsWith('[Parsed_showinfo_')) continue;
    // Record values from the selected frame's showinfo messages, not the requested seek.
    const base = /config in time_base:\s*(\d+)\/(\d+)/.exec(line);
    if (base?.[2] && Number(base[2])) return readTime(stderr, Number(base[1]) / Number(base[2]));
  }
  return null;
}

function readTime(stderr, timeBase) {
  const frame = /\[Parsed_showinfo_\d+ @ (?:0x)?[\da-f]+\]\s+n:\s*0\s+pts:\s*(-?\d+)\b/i.exec(stderr.toString('utf8'));
  const pts = Number(frame?.[1]);
  return Number.isSafeInteger(pts) && timeBase > 0 ? pts * timeBase : null;
}

function balancedOrder(count) {
  const ordered = [0];
  if (count === 1) return ordered;
  ordered.push(count - 1);
  const pending = [[0, count - 1]];
  // Visit the ending immediately, then successively fill the largest gaps.
  for (const [from, to] of pending) {
    if (to - from < 2) continue;
    const middle = Math.floor((from + to) / 2);
    ordered.push(middle);
    pending.push([from, middle], [middle, to]);
  }
  return ordered;
}

async function seekOne(source, target, directory, layout, tileBytes, signal, ocrPath) {
  const sourceFilters = 'sidedata=mode=delete:type=SEI_UNREGISTERED,showinfo=checksum=0';
  const tileFilters = frameTileFilters(layout, true).join(',');
  const filters = ocrPath ? ['-filter_complex', `[0:V:0]${sourceFilters},split=2[tiles][ocr];` +
    `[tiles]${tileFilters}[tile];[ocr]${OCR_SNAPSHOT_SCALE}[ocr-frame]`] : ['-vf', `${sourceFilters},${tileFilters}`];
  const snapshotOutput = ocrPath ? [
    '-map', '[ocr-frame]', '-map_metadata', '-1', '-an', '-sn', '-dn',
    '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '4', '-pix_fmt', 'yuvj420p', '-threads:v', '1',
    '-f', 'image2', '-atomic_writing', '1', '-update', '1', ocrPath,
  ] : [];
  const { stdout, stderr } = await run(ffmpegPath, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-xerror', '-copyts', '-start_at_zero',
    ...(ocrPath ? ['-y', '-filter_complex_threads', '1'] : []),
    '-filter_threads', '1', ...(source.inputArgs ?? localVideoInputArgs()), '-threads:v', '2',
    '-ss', target.toFixed(7), '-i', source.path, '-map', ocrPath ? '[tile]' : '0:V:0', '-map_metadata', '-1', '-an', '-sn', '-dn',
    ...filters, '-frames:v', '1', '-c:v', 'rawvideo', '-pix_fmt', 'rgb24', '-threads:v', '1',
    '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
    ...snapshotOutput,
  ], { cwd: directory, env: cleanEnv(), signal, timeout: 4_000, windowsHide: true, encoding: 'buffer',
    maxBuffer: Math.max(450_000, tileBytes) });
  const frameSeconds = presentationTime(stderr);
  if (stdout.length !== tileBytes || frameSeconds === null) return null;
  return { frameSeconds, tile: stdout };
}

async function combineTiles(samples, directory, index, layout, tileBytes, signal) {
  const { cellWidth, cellHeight, barHeight, columns, rows } = layout;
  const input = join(directory, 'sheet-input-' + index + '.rgb');
  const tiles = await Promise.all(samples.map(sample => readFile(sample.path)));
  await writeFile(input, Buffer.concat(tiles, tiles.length * tileBytes));
  try {
    const { stdout } = await run(ffmpegPath, [
      '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'error', '-protocol_whitelist', 'file',
      '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', `${cellWidth}x${cellHeight + barHeight}`, '-framerate', '1',
      '-i', input, '-vf', `tile=${columns}x${rows}:padding=0:margin=0:color=black`,
      '-c:v', 'mjpeg', '-threads:v', '1', '-q:v', '5', '-pix_fmt', 'yuvj420p', '-frames:v', '1',
      '-f', 'image2pipe', 'pipe:1',
    ], { cwd: directory, env: cleanEnv(), signal, timeout: 8_000, windowsHide: true, encoding: 'buffer', maxBuffer: 1_500_000 });
    if (stdout.length < 4 || stdout[0] !== 0xff || stdout[1] !== 0xd8) throw new Error('No seek fallback sheet was encoded.');
    return stdout;
  } finally {
    await rm(input, { force: true }).catch(() => {});
  }
}

/**
 * Independently seek throughout a local source when the complete scan is unavailable.
 * A group's bounds describe the sampled window and frameSeconds is the actual verified PTS.
 * Native frame ordinal is unavailable for an independently seeked sample.
 */
export async function seekKeyframeEvidence({
  source, directory, durationSeconds, maxFrames = 48, signal, timeoutSeconds = 45, layout = computeSheetLayout(),
  captureOcr = false,
}) {
  signal?.throwIfAborted();
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isInteger(maxFrames) ||
      maxFrames < 1 || maxFrames > MAX_FRAME_COUNT) throw new RangeError('Invalid local seek fallback budget.');
  const count = Math.min(maxFrames, Math.max(1, Math.ceil(durationSeconds * 4)));
  const resource = await mkdtemp(join(directory, 'seek-samples-'));
  const deadline = AbortSignal.timeout(Math.max(1, Math.min(60_000, Math.round(timeoutSeconds * 1000))));
  const seekSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const order = balancedOrder(count);
  const results = new Array(count);
  const { framesPerSheet, cellWidth, cellHeight, barHeight, columns, rows } = layout;
  const tileBytes = cellWidth * (cellHeight + barHeight) * 3;
  let nextIndex = 0;

  async function work() {
    while (nextIndex < order.length && !seekSignal.aborted) {
      const index = order[nextIndex++];
      const startSeconds = durationSeconds * index / count;
      const endSeconds = durationSeconds * (index + 1) / count;
      const ocrPath = captureOcr ? join(resource, ocrFrameFilename(index)) : undefined;
      for (const target of [(startSeconds + endSeconds) / 2, startSeconds]) {
        if (seekSignal.aborted) break;
        try {
          const sample = await seekOne(source, target, directory, layout, tileBytes, seekSignal, ocrPath);
          if (!sample || sample.frameSeconds < startSeconds - 0.000_001 || sample.frameSeconds >= endSeconds) continue;
          const path = join(resource, index + '.rgb');
          await writeFile(path, sample.tile);
          results[index] = { path, ocrPath, group: { frameSeconds: sample.frameSeconds, startSeconds, endSeconds, frameCount: 1 } };
          break;
        } catch {
          signal?.throwIfAborted();
          // The first position could be after the last decoded frame of the window.
        }
      }
    }
  }

  try {
    const workers = await Promise.allSettled([work(), work()]);
    const failed = workers.find(worker => worker.status === 'rejected');
    if (failed) throw failed.reason;
    signal?.throwIfAborted();
  } catch (error) {
    await rm(resource, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    throw error;
  }

  const samples = results.filter(Boolean);
  const byTime = new Map(samples.map(sample => [sample.group.frameSeconds, sample]));
  const groups = samples.map(sample => sample.group);
  function decoderFor(selection = groups) {
    const selected = selection.map(group => byTime.get(group.frameSeconds));
    if (selected.some(sample => !sample)) throw new Error('The requested seek fallback frame is missing.');
    return async function* decode(_path, _directory, { signal: renderSignal = signal, ocrCaptureDirectory } = {}) {
      for (let i = 0; i < selected.length; i += framesPerSheet) {
        renderSignal?.throwIfAborted();
        const sheet = selected.slice(i, i + framesPerSheet);
        const image = await combineTiles(sheet, resource, i, layout, tileBytes, renderSignal);
        if (ocrCaptureDirectory) await Promise.all(sheet.map((sample, index) => sample.ocrPath &&
          copyFile(sample.ocrPath, join(ocrCaptureDirectory, ocrFrameFilename(i + index))).catch(() => {})));
        yield { image, columns, rows, cellWidth, cellHeight, barHeight, frameTimes: sheet.map(sample => sample.group.frameSeconds) };
      }
    };
  }
  return {
    groups, decode: decoderFor(), decoderFor,
    complete: groups.length === count,
    timedOut: deadline.aborted,
  };
}
