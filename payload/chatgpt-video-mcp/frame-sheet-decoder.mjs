import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { computeSheetLayout, MAX_IMAGE_BYTES } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath, ffmpegVideoThreads, frameTileFilters, localVideoInputArgs } from './windows-runtime.mjs';

// A sparsely filled last sheet can shrink below the transfer cap after cropping.
const JPEG_STAGING_LIMIT = MAX_IMAGE_BYTES * 4;
const BOUNDARY = '--frame-sheet';
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
export const OCR_SNAPSHOT_SCALE = "scale=w='max(2,min(960,iw*sar))':h='max(2,min(960,ih))':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1";
export const ocrFrameFilename = index => `ocr-${String(index).padStart(6, '0')}.jpg`;

function collectFrameTimes(stderr, framesPerSheet) {
  const pending = [];
  let denominator, numerator, error, ended = false, notify;
  let frameCount = 0;
  function wake() {
    const resume = notify;
    notify = undefined;
    resume?.();
  }
  const lines = createInterface({ input: stderr, crlfDelay: Infinity });
  lines.on('line', line => {
    const message = /^\[Parsed_showinfo_\d+ @ (?:0x)?[\da-f]+\]\s+(.*)$/i.exec(line)?.[1];
    if (!message || error) return;
    const timeBase = /^config in time_base:\s*(\d+)\/(\d+)/.exec(message);
    if (timeBase) {
      numerator = Number(timeBase[1]);
      denominator = Number(timeBase[2]);
      return;
    }
    const frame = /^n:\s*(\d+)\s+pts:\s*(\S+)/.exec(message);
    if (!frame) return;
    const pts = frame[2] === 'NOPTS' ? NaN : Number(frame[2]);
    if (Number(frame[1]) !== frameCount || !denominator || !numerator || !Number.isSafeInteger(pts)) {
      error = new Error('The original frame timestamps could not be tracked.');
    } else {
      frameCount += 1;
      pending.push(pts * numerator / denominator);
    }
    wake();
  });
  lines.on('error', failure => {
    error = failure;
    wake();
  });
  lines.on('close', () => {
    ended = true;
    wake();
  });
  return {
    async next() {
      while (pending.length < framesPerSheet && !ended && !error) await new Promise(resolve => { notify = resolve; });
      if (error) throw error;
      return pending.splice(0, framesPerSheet);
    },
    verifyFinished() {
      if (error) throw error;
      if (pending.length) throw new Error('The decoder did not return every video frame.');
    },
  };
}

async function* readSheets(stdout) {
  let buffer = Buffer.alloc(0);
  let partSize;
  for await (const chunk of stdout.iterator({ destroyOnReturn: false })) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length) {
      if (partSize === undefined) {
        const end = buffer.indexOf(HEADER_SEPARATOR);
        if (end === -1) {
          if (buffer.length > 512) throw new Error('Invalid frame-sheet stream header.');
          break;
        }
        const header = buffer.toString('ascii', 0, end).trimStart();
        const length = /(?:^|\r\n)Content-length:\s*([0-9]+)\s*$/i.exec(header)?.[1];
        if (!header.startsWith(BOUNDARY + '\r\n') || !length) throw new Error('Invalid frame-sheet stream header.');
        partSize = Number(length);
        if (partSize <= 0) throw new Error('The frame-sheet image is empty.');
        if (partSize > JPEG_STAGING_LIMIT) {
          const error = new Error('The frame sheet exceeds the JPEG transfer limit.');
          error.code = 'sheet_too_large';
          throw error;
        }
        buffer = buffer.subarray(end + HEADER_SEPARATOR.length);
      }
      if (buffer.length < partSize) break;
      const image = buffer.subarray(0, partSize);
      buffer = buffer.subarray(partSize);
      partSize = undefined;
      yield image;
    }
  }
  if (partSize !== undefined || (buffer.length && buffer.toString('ascii').trim() !== BOUNDARY)) {
    throw new Error('The frame-sheet stream ended before the image was complete.');
  }
}

function selectionExpression(indices, start, end) {
  const first = indices[start];
  const last = indices[end - 1];
  if (first === last) return `eq(n,${first})`;
  if (last - first === end - start - 1) return `between(n,${first},${last})`;
  const middle = Math.floor((start + end) / 2);
  return `if(lt(n,${indices[middle]}),${selectionExpression(indices, start, middle)},${selectionExpression(indices, middle, end)})`;
}

export async function* decodeFrameSheets(inputPath, directory, {
  inputArgs = localVideoInputArgs(), selectedFrameIndices, annotateTime = false, signal,
  layout = computeSheetLayout(), ocrCaptureDirectory,
} = {}) {
  signal?.throwIfAborted();
  if (selectedFrameIndices && (!selectedFrameIndices.length ||
      selectedFrameIndices.some((index, position) => !Number.isSafeInteger(index) || index < 0 ||
        (position > 0 && index <= selectedFrameIndices[position - 1])))) {
    throw new Error('Expected increasing original video frame indices.');
  }
  const sheetLayout = annotateTime ? layout : { ...layout, barHeight: 0 };
  const select = selectedFrameIndices && selectionExpression(selectedFrameIndices, 0, selectedFrameIndices.length);
  const beforeTile = [
    'sidedata=mode=delete:type=SEI_UNREGISTERED',
    ...(select ? [`select='${select}'`] : []),
    // Capture integer presentation timestamps before the tile filter changes the time base.
    'showinfo=checksum=0',
  ].join(',');
  const tile = [
    ...frameTileFilters(sheetLayout, annotateTime),
    `tile=${layout.columns}x${layout.rows}:padding=0:margin=0:color=black`,
    // The multipart JPEG stream only needs to be ordered. Original times come from showinfo.
    'setpts=N',
  ].join(',');
  const filters = ocrCaptureDirectory ? `[0:V:0]${beforeTile},split=2[tiles][ocr];[tiles]${tile}[sheet];` +
    `[ocr]${OCR_SNAPSHOT_SCALE},setpts=N[ocr-frame]` : `${beforeTile},${tile}`;
  if (!select && !ocrCaptureDirectory) {
    yield* renderSheets(inputPath, directory, inputArgs, ['-vf', filters], signal, sheetLayout, ocrCaptureDirectory);
    return;
  }
  // A filter file bypasses the Windows command line length limit for large selections.
  const filterDirectory = await mkdtemp(join(directory, 'sheet-filter-'));
  try {
    const filterPath = join(filterDirectory, 'selection.txt');
    await writeFile(filterPath, filters);
    const filterOption = ocrCaptureDirectory ? '-/filter_complex' : '-/filter:v';
    yield* renderSheets(inputPath, directory, inputArgs, [filterOption, filterPath], signal, sheetLayout, ocrCaptureDirectory);
  } finally {
    await rm(filterDirectory, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function* renderSheets(inputPath, directory, inputArgs, filterArgs, signal, layout, ocrCaptureDirectory) {
  const snapshotOutput = ocrCaptureDirectory ? [
    '-map', '[ocr-frame]', '-map_metadata', '-1', '-an', '-sn', '-dn',
    '-c:v', 'mjpeg', '-threads:v', '1', '-q:v', '4', '-pix_fmt', 'yuvj420p',
    '-fps_mode', 'passthrough', '-enc_time_base', 'filter', '-start_number', '0',
    '-f', 'image2', '-atomic_writing', '1', join(ocrCaptureDirectory.replaceAll('%', '%%'), 'ocr-%06d.jpg'),
  ] : [];
  const child = spawn(ffmpegPath, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-xerror',
    '-filter_threads', '1', ...(ocrCaptureDirectory ? ['-filter_complex_threads', '1'] : []),
    ...inputArgs, '-reinit_filter', '0', '-i', inputPath,
    '-map', ocrCaptureDirectory ? '[sheet]' : '0:V:0', '-map_metadata', '-1', '-an', '-sn', '-dn', ...filterArgs,
    '-c:v', 'mjpeg', '-threads:v', ffmpegVideoThreads(), '-q:v', '5', '-pix_fmt', 'yuvj420p',
    '-fps_mode', 'passthrough', '-enc_time_base', 'filter', '-f', 'mpjpeg', '-boundary_tag', BOUNDARY.slice(2), 'pipe:1',
    ...snapshotOutput,
  ], { cwd: directory, env: cleanEnv(), signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let spawnError;
  child.once('error', error => { spawnError = error; });
  const closed = new Promise(resolve => { child.once('close', resolve); });
  let networkFailure = false;
  child.stderr.on('data', chunk => {
    networkFailure ||= /connection (?:reset|aborted)|broken pipe|network connection lost/i.test(chunk.toString());
  });
  const times = collectFrameTimes(child.stderr, layout.framesPerSheet);
  try {
    for await (const image of readSheets(child.stdout)) {
      signal?.throwIfAborted();
      const frameTimes = await times.next();
      if (!frameTimes.length) throw new Error('The frame-sheet image is missing its timestamps.');
      const { columns, rows, cellWidth, cellHeight, barHeight } = layout;
      yield { image, frameTimes, columns, rows, cellWidth, cellHeight, barHeight };
    }
    const code = await closed;
    if (spawnError) throw spawnError;
    if (code !== 0) throw new Error('FFmpeg could not decode the complete video.');
    times.verifyFinished();
  } catch (error) {
    signal?.throwIfAborted();
    if (child.signalCode || networkFailure) {
      const code = networkFailure ? 'upstream_disconnected' : 'engine_disconnected';
      throw Object.assign(new Error('The video decoder stopped unexpectedly.'), { code });
    }
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.stdout.resume();
    await closed;
  }
}
