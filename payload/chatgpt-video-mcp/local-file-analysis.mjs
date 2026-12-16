import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, join, parse, relative, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { decodeFrameSheets } from './frame-sheet-decoder.mjs';
import { readFrameTranscript } from './frame-transcript.mjs';
import { seekKeyframeEvidence } from './seek-keyframe-evidence.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { mediaDuration, planVideoFrames, probeFrameSource } from './smart-frame-plan.mjs';
import { createTranscriptDelivery } from './transcript-delivery.mjs';
import { subtitleMetadataFromProbe } from './subtitle-source.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegDir, ffprobePath, localVideoInputArgs } from './windows-runtime.mjs';

const run = promisify(execFile);
const finalStatuses = new Set(['completed', 'partial', 'failed']);
const mediaInput = localVideoInputArgs();

function localError(code) {
  return Object.assign(new Error(code), { code });
}

export function selectedPath(file) {
  // Require a drive letter and ordinary Windows path components. This also
  // rules out alternate streams, UNC and NT device names before opening a handle.
  const parts = typeof file === 'string' && /^[a-z]:[\\/]/i.test(file) && file.slice(3).split(/[\\/]/);
  if (!parts || parts.some(part => !part || /[:<>"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con(?:in\$|out\$)?|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw localError('local_file_invalid');
  }
  return win32.normalize(file);
}

async function checkLocalDrive(root, signal) {
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(shell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[int]([IO.DriveInfo]::new($env:VIDEO_ANALYSIS_CHECK_DRIVE).DriveType)',
  ], { windowsHide: true, timeout: 8_000, signal, env: { ...cleanEnv(), VIDEO_ANALYSIS_CHECK_DRIVE: root } });
  // Removable, Fixed, CDRom, Ram. In particular a mapped share can look
  // like a normal drive-letter path and still report Network.
  if (![2, 3, 5, 6].includes(Number(stdout.trim()))) throw localError('local_file_invalid');
}

export async function checkedPath(path, signal, { createDirectories = false } = {}) {
  const { root } = parse(path);
  await checkLocalDrive(root, signal);
  let current = root;
  for (const part of path.slice(root.length).split('\\')) {
    signal.throwIfAborted();
    current = join(current, part);
    const entry = await lstat(current).catch(async error => {
      if (error.code !== 'ENOENT' || !createDirectories) throw error;
      await mkdir(current, { mode: 0o700 }).catch(mkdirError => {
        if (mkdirError.code !== 'EEXIST') throw mkdirError;
      });
      return lstat(current);
    });
    const isExpectedKind = createDirectories || current !== path ? entry.isDirectory() : entry.isFile();
    if (entry.isSymbolicLink() || !isExpectedKind) {
      throw localError('local_file_invalid');
    }
  }
  const resolved = await realpath(path);
  if (relative(path, resolved)) throw localError('local_file_invalid');
  return resolved;
}

async function probeLocalFile(path, signal, allowAudio, runProbe = run) {
  const { stdout } = await runProbe(ffprobePath, [
    '-v', 'error', ...(allowAudio ? localVideoInputArgs({ audio: true }) : mediaInput),
    '-show_entries', 'stream=index,codec_type,codec_name,start_time,duration,width,height,sample_rate:stream_tags=language,title,handler_name:stream_disposition=attached_pic,default,forced,comment,hearing_impaired,visual_impaired,descriptions,dub,metadata:stream_side_data=rotation:format=format_name,duration,start_time',
    '-of', 'json', '-i', path,
  ], { env: cleanEnv(), windowsHide: true, timeout: 20_000, maxBuffer: 65_536, signal });
  const { streams = [], format } = JSON.parse(stdout);
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic &&
    stream.width > 0 && stream.height > 0);
  const audio = streams.find(stream => stream.codec_type === 'audio' && stream.codec_name && Number(stream.sample_rate) > 0);
  const selected = video ?? (allowAudio ? audio : undefined);
  const durationSeconds = mediaDuration(format, selected);
  if (!selected || !(durationSeconds > 0)) throw localError('local_file_invalid');
  const subtitleMetadata = subtitleMetadataFromProbe({ streams, format });
  if (!video) return { durationSeconds, mediaType: 'audio', hasAudio: true, subtitleMetadata };
  const rotation = video.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation ?? 0;
  const rotated = Math.abs(rotation % 180) === 90;
  return { durationSeconds, width: rotated ? video.height : video.width, height: rotated ? video.width : video.height,
    subtitleMetadata, ...(allowAudio && { mediaType: 'video', hasAudio: streams.some(stream => stream.codec_type === 'audio') }) };
}

export const probeLocalVideo = (path, signal) => probeLocalFile(path, signal, false);
export const probeLocalMedia = (path, signal, runProbe) => probeLocalFile(path, signal, true, runProbe);

function configureProcessing(settings) {
  const values = {
    PATH: [ffmpegDir, process.env.PATH].filter(Boolean).join(delimiter),
    VIDEO_EXTRACT_MODELS_DIR: fileURLToPath(new URL('../extract-models/', import.meta.url)),
    VIDEO_EXTRACT_AUTO_FETCH_MODELS: '0',
    VIDEO_EXTRACT_STATUS_PORT: '0',
    VIDEO_ASR_ENGINE: ['builtin', 'faster-whisper'].includes(settings.asrEngine) ? settings.asrEngine : undefined,
    VIDEO_ASR_DENOISE: typeof settings.asrDenoise === 'boolean' ? Number(settings.asrDenoise) : undefined,
    VIDEO_ASR_PYTHON: typeof settings.asrPythonPath === 'string' ? settings.asrPythonPath : undefined,
    VIDEO_FFMPEG_THREADS: Number.isInteger(settings.ffmpegThreads) && settings.ffmpegThreads >= 0 &&
      settings.ffmpegThreads <= 256 ? settings.ffmpegThreads : undefined,
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = String(value);
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function timestamp(seconds) {
  const total = Math.max(0, Math.round(seconds * 1000));
  const time = [Math.floor(total / 3_600_000), Math.floor(total / 60_000) % 60, Math.floor(total / 1000) % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  return time + '.' + String(total % 1000).padStart(3, '0');
}

async function readReadyPage(frames, jobId, conversation, offset, signal) {
  let page;
  do {
    signal.throwIfAborted();
    page = await frames.read(jobId, conversation, offset);
    signal.throwIfAborted();
    if (!page.data || page.error) throw localError('local_analysis_failed');
  } while (page.data.status === 'in_progress');
  return page;
}

async function collectFramePages(frames, jobId, record, staging, firstPage, signal) {
  const sheets = [];
  let offset = 0;
  let summary;
  do {
    signal.throwIfAborted();
    const page = offset === 0 ? firstPage : await readReadyPage(frames, jobId, record.id, offset, signal);
    summary = page.data;
    const pageSheets = summary.sheets ?? [];
    for (const sheet of pageSheets) {
      const { imageIndex, ...timestamps } = sheet;
      const image = page.images?.[imageIndex];
      if (image?.mimeType !== 'image/jpeg' || typeof image.data !== 'string') throw localError('local_analysis_failed');
      const file = 'frames-' + String(sheets.length + 1).padStart(3, '0') + '.jpg';
      await writeFile(join(staging, file), Buffer.from(image.data, 'base64'), { flag: 'wx', signal });
      sheets.push({ file, ...timestamps, frameTimes: timestamps.frameRanges.map(([time]) => time / 1000) });
    }
    record.deliveredFrames = summary.deliveredFrames ?? 0;
    record.plannedFrames = summary.plannedOutputFrameCount ?? 0;
    if (summary.nextOffset !== null && (!Number.isInteger(summary.nextOffset) || summary.nextOffset <= offset)) {
      throw localError('local_analysis_failed');
    }
    offset = summary.nextOffset;
  } while (offset !== null);
  if (!finalStatuses.has(summary.status)) throw localError('local_analysis_failed');
  return { summary, sheets };
}

function collectRepeatRanges(frames, jobId, conversation) {
  const ranges = [];
  let offset = 0;
  do {
    const reply = frames.repeatedRanges(jobId, conversation, offset);
    if (!reply.data || reply.error) break;
    ranges.push(...reply.data.ranges);
    offset = reply.data.nextOffset;
  } while (offset !== null);
  return ranges;
}

async function publishResults(record, frames, jobId, staging, firstPage, signal) {
  const { summary, sheets } = await collectFramePages(frames, jobId, record, staging, firstPage, signal);
  signal.throwIfAborted();
  record.stage = 'saving';
  const transcript = record.transcript;
  const speech = { status: summary.transcriptStatus, reason: summary.transcriptReason };
  if (transcript?.status === 'ready') {
    const lines = transcript.segments.map(({ startSeconds, endSeconds, text }) =>
      `[${timestamp(startSeconds)}–${timestamp(endSeconds)}] ${text.replace(/\s+/g, ' ').trim()}`);
    await writeFile(join(staging, 'transcript.txt'), lines.join('\n') + '\n', { encoding: 'utf8', flag: 'wx', signal });
    speech.file = 'transcript.txt';
    speech.source = transcript.source;
    speech.language = transcript.language;
  }
  const result = {
    title: record.title, status: summary.status, durationSeconds: summary.durationSeconds,
    mode: summary.modeUsed, deliveredFrames: summary.deliveredFrames, originalFrameCount: summary.originalFrameCount,
    fallbackReason: summary.fallbackReason, reason: summary.reason, coverage: summary.deliveredCoverage,
    repeatedRanges: collectRepeatRanges(frames, jobId, record.id), sheets, transcript: speech,
  };
  await writeFile(join(staging, 'result.json'), JSON.stringify(result, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', signal });
  return result;
}

async function removeOwnedDirectory(root, path) {
  try {
    const resolved = await realpath(path);
    if (!relative(path, resolved) && !relative(root, dirname(resolved))) {
      await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
    }
  } catch {}
}

export function createLocalFileAnalyzer({
  directory, getBudget = () => defaultFrameBudget, getLauncherSettings = async () => ({}),
} = {}) {
  let current;
  let closed = false;

  function closeFrames(record) {
    if (record.frames) return record.framesClose ??= record.frames.close();
  }

  async function analyze(record, selection, budget) {
    const signal = record.controller.signal;
    let root;
    let staging;
    let restore;
    try {
      let source;
      let durationSeconds;
      try {
        const path = await checkedPath(selection, signal);
        const file = await probeLocalVideo(path, signal);
        ({ durationSeconds } = file);
        source = { status: 'ok', path, inputArgs: mediaInput, subtitleMetadata: file.subtitleMetadata };
      } catch {
        signal.throwIfAborted();
        throw localError('local_file_invalid');
      }
      signal.throwIfAborted();
      root = await checkedPath(selectedPath(directory), signal, { createDirectories: true });
      restore = configureProcessing(await getLauncherSettings());
      signal.throwIfAborted();
      let delivery;
      const frames = record.frames = createSmartFrameJobs({
        getBudget: () => budget,
        modelDelivery: false,
        async prepare(_job, workspace) {
          delivery = createTranscriptDelivery({ archiveDirectory: join(workspace, 'transcript-archive') });
          return source;
        },
        transcribe: (media, workspace, taskSignal, analyze, options) => readFrameTranscript(media, workspace,
          AbortSignal.any([signal, taskSignal]), analyze, options),
        probe: probeFrameSource, plan: planVideoFrames, decode: decodeFrameSheets, seekKeyframes: seekKeyframeEvidence,
        transcriptDelivery: {
          async archive(...args) {
            return record.transcript = await delivery.archive(...args);
          },
          deliverForBudget: (...args) => delivery.deliverForBudget(...args),
        },
      });
      signal.throwIfAborted();
      const started = frames.start({
        url: record.id, conversation: record.id, title: record.title, durationSeconds,
        requestedMode: record.mode, includeTranscript: true,
      });
      const jobId = started.data.jobId;
      const firstPage = await readReadyPage(frames, jobId, record.id, 0, signal);
      staging = await mkdtemp(join(root, '.processing-'));
      const result = await publishResults(record, frames, jobId, staging, firstPage, signal);
      await closeFrames(record);
      record.frames = undefined;
      delete record.transcript;
      signal.throwIfAborted();
      const output = join(root, 'video-' + record.id);
      await rename(staging, output);
      staging = undefined;
      record.directory = output;
      record.status = result.status;
      record.reason = result.reason;
      record.stage = 'finished';
    } catch (error) {
      record.status = signal.aborted ? 'cancelled' : 'failed';
      record.reason = signal.aborted ? undefined : error.code === 'local_file_invalid' ? error.code : 'local_analysis_failed';
      record.stage = 'finished';
    } finally {
      try {
        await closeFrames(record);
        if (staging) await removeOwnedDirectory(root, staging);
      } finally {
        restore?.();
        delete record.frames;
        delete record.framesClose;
        delete record.transcript;
        record.work = undefined;
      }
    }
  }

  function find(id) {
    if (typeof id !== 'string' || id !== current?.id) throw localError('local_job_not_found');
    return current;
  }

  function snapshot(record) {
    const { id, title, status, mode, directory, reason } = record;
    const progress = record.frames?.monitorJobs()[0];
    return { job: { id, title, mode, status, directory, reason,
      stage: record.stage === 'source_preparation' ? progress?.stage ?? record.stage : record.stage,
      deliveredFrames: record.deliveredFrames,
      plannedFrames: Math.max(record.plannedFrames, progress?.planned ?? 0),
    } };
  }

  function cancel(id) {
    const record = find(id);
    if (record.status === 'running') {
      record.stage = 'cancelling';
      record.controller.abort();
      void closeFrames(record)?.catch(() => {});
    }
    return snapshot(record);
  }

  return {
    start(file, mode = 'all_frames') {
      if (closed || current?.work) throw localError('local_file_busy');
      if (!['all_frames', 'keyframes'].includes(mode)) throw localError('local_file_invalid');
      const path = selectedPath(file);
      const record = current = {
        id: randomUUID(), title: basename(path), mode, status: 'running', stage: 'source_preparation',
        controller: new AbortController(), deliveredFrames: 0, plannedFrames: 0,
      };
      record.work = analyze(record, path, getBudget());
      return snapshot(record);
    },
    status: id => snapshot(find(id)),
    cancel,
    async close() {
      closed = true;
      if (!current?.work) return;
      cancel(current.id);
      await current.work;
    },
  };
}
