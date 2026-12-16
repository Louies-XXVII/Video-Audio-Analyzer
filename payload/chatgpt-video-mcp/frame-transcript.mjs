import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareEngineAsrAudio, transcribeLocalWhisper } from './local-whisper.mjs';
import { probe } from './audio-dsp/audio.js';
import { mediaInterruption } from './frame-evidence-output.mjs';
import { noAudioTrack } from './audio-track-status.mjs';
import { cleanEnv, ffmpegPath, localVideoInputArgs } from './windows-runtime.mjs';
import { createEngineAdapter, createLocalEngineAdapter } from './engine-adapter.mjs';
import { builtinEngineConfiguration } from './engine-contract.mjs';
import { discoverTranscriptSubtitles, mergeTranscriptWithSubtitles, transcriptAtMediaOffset } from './subtitle-transcript.mjs';

const transcriptWorker = fileURLToPath(new URL('./frame-transcript-worker.mjs', import.meta.url));
const engineAdapter = createLocalEngineAdapter();
const nativeAdapter = createEngineAdapter({ getConfiguration: builtinEngineConfiguration });
const ASR_SLICE_MS = 120_000;
const confidenceLevels = new Set(['normal', 'unknown', 'low', 'very_low']);
const runNative = promisify(execFile);

function timedWords(words) {
  if (!Array.isArray(words) || !words.length) return;
  const mapped = words.map(word => ({ text: word?.text,
    startMs: word?.startMs ?? Math.round(word?.start * 1000), endMs: word?.endMs ?? Math.round(word?.end * 1000) }));
  return mapped.every(word => typeof word.text === 'string' && word.text.trim() && Number.isSafeInteger(word.startMs) &&
    Number.isSafeInteger(word.endMs) && word.startMs >= 0 && word.endMs > word.startMs) ? mapped : undefined;
}

function stopTranscriptWorker(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  // Terminate FFmpeg and the ASR worker before the workspace can be reused or removed.
  return new Promise(resolve => {
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, timeout: 3_000, env: cleanEnv(),
    }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill();
      resolve();
    });
  });
}

async function analyzeBuiltin(item, directory, signal) {
  if (process.platform !== 'win32') {
    const { analyzeOneVideo } = await import('../video-extract-mcp-0.16.2/dist/agent/analyzeTool.js');
    return analyzeOneVideo(item, directory, undefined, false);
  }
  signal.throwIfAborted();
  const env = {
    ...cleanEnv(),
    VIDEO_EXTRACT_AUTO_FETCH_MODELS: process.env.VIDEO_EXTRACT_AUTO_FETCH_MODELS ?? '0',
    VIDEO_EXTRACT_STATUS_PORT: '0',
  };
  if (process.env.VIDEO_EXTRACT_MODELS_DIR) env.VIDEO_EXTRACT_MODELS_DIR = process.env.VIDEO_EXTRACT_MODELS_DIR;
  const child = fork(transcriptWorker, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env, execArgv: [] });
  let response, termination;
  const abort = () => { termination ??= stopTranscriptWorker(child); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const exit = new Promise(resolve => child.once('close', resolve));
    child.once('message', payload => { response = payload; });
    child.on('error', () => {});
    child.send({ item, directory }, error => { if (error) abort(); });
    if (signal.aborted) abort();
    await exit;
    await termination;
    signal.throwIfAborted();
    return response ?? { status: 'extractor_failed' };
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function readLegacyFrameTranscript(source, directory, signal, analyzeOneVideo, useWhisper, speechActivity) {
  const path = source.audioPath ?? source.path;
  let speech;
  try {
    if (useWhisper) {
      const local = await transcribeLocalWhisper(source, directory, signal, { speechActivity });
      if (local.reason === 'no_audio') return noAudioTrack();
      if (local.status !== 'failed' || mediaInterruption(local)) return local;
    }
    const item = { pathOrUrl: path, frames: 'none', transcript: true,
      ...(speechActivity && { speechActivity: true }),
      ...(path !== source.path && source.path && { timelineReferencePath: source.path }) };
    const work = join(directory, 'transcript');
    const analysis = await (analyzeOneVideo
      ? analyzeOneVideo(item, work, undefined, false, signal) : analyzeBuiltin(item, work, signal));
    signal.throwIfAborted();
    const warnings = Array.isArray(analysis?.warnings) ? analysis.warnings.join(' ') : '';
    if (analysis?.reason === 'no_audio' || /video has no audio track/i.test(warnings)) return noAudioTrack();
    speech = analysis?.transcript ?? (analysis?.transcriptPath
      ? JSON.parse(await readFile(analysis.transcriptPath, 'utf8')) : null);
    if (!speech && /asr failed: speech models for .+? are not installed/i.test(warnings)) {
      return { status: 'unavailable', reason: 'asr_models_missing' };
    }
    if (!speech) return { status: 'failed', reason: analysis?.status === 'ok'
      ? 'speech_transcript_unavailable' : 'audio_processing_failed' };
  } catch (error) {
    signal.throwIfAborted();
    if (error?.code === 'no_audio') return noAudioTrack();
    return { status: 'failed', reason: 'audio_processing_failed' };
  }
  const segments = (speech.segments ?? []).filter(segment => Number.isFinite(segment?.start) && Number.isFinite(segment.end))
    .map(segment => {
      const words = timedWords(segment.words);
      return { startSeconds: Math.max(0, segment.start), endSeconds: segment.end, text: segment.text,
        ...(typeof segment.segmentId === 'string' && { segmentId: segment.segmentId }),
        ...(confidenceLevels.has(segment.confidence) && { confidence: segment.confidence }), ...(words && { words }) };
    }).filter(segment => segment.endSeconds > segment.startSeconds);
  if (!segments.length) return { status: 'unavailable', reason: 'no_transcribed_speech',
    ...(Array.isArray(speech.speechActivity) && { speechActivity: speech.speechActivity }) };
  return {
    status: 'ready', source: speech.source, language: speech.language,
    segments, ...(Array.isArray(speech.speechActivity) && { speechActivity: speech.speechActivity }),
  };
}

async function readAdapterTranscript(job, source, directory, signal, language, deadlineMs = Infinity, onlyProvider, onSegmentProgress) {
  const prepTime = Math.min(ASR_SLICE_MS, Math.floor(deadlineMs - Date.now()));
  if (prepTime <= 0) return undefined;
  const workspace = await mkdtemp(join(directory, 'asr-adapter-'));
  try {
    const preparation = AbortSignal.any([signal, AbortSignal.timeout(prepTime)]);
    const audio = await prepareEngineAsrAudio(source, workspace, preparation);
    if (!audio) return undefined;
    const segments = [];
    let sourceId, detectedLanguage;
    for (let startMs = 0; startMs < audio.durationMs; startMs += ASR_SLICE_MS) {
      signal.throwIfAborted();
      const endMs = Math.min(audio.durationMs, startMs + ASR_SLICE_MS);
      const { response, providerId, interruption } = await job.run({
        kind: 'request', version: '1.1', slot: 'asr', jobId: job.jobId, requestId: randomUUID(),
        clock: 'media_ms', durationMs: audio.durationMs, deadlineMs: Date.now() + ASR_SLICE_MS,
        assets: [{ ref: 'audio', path: audio.path, access: 'read' }], input: { audioRef: 'audio', range: { startMs, endMs }, lang: language },
      }, { directory: workspace, onlyProvider });
      signal.throwIfAborted();
      if (interruption) return { status: segments.length ? 'ready' : 'failed', reason: interruption,
        source: sourceId, language: detectedLanguage, segments };
      if (response.status === 'skipped' && response.reason === 'no_data') continue;
      if (response.status !== 'ok') return undefined;
      sourceId ??= providerId;
      detectedLanguage ??= response.output.lang;
      for (const { segmentId, startMs, endMs, text, confidence, words } of response.output.segments) {
        segments.push({ startSeconds: startMs / 1000, endSeconds: endMs / 1000, text,
          segmentId: `${startMs}-${segmentId}`, confidence, ...(words?.length && { words }) });
      }
      if (segments.length) onSegmentProgress?.({ status: 'ready', source: sourceId, language: detectedLanguage, segments: [...segments] });
    }
    return segments.length ? { status: 'ready', source: sourceId, language: detectedLanguage, segments } : undefined;
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

async function readRawFrameTranscript(source, directory, signal, analyzeOneVideo, { adapter, jobId, deadlineMs, selection,
  speechActivity = false, onSegmentProgress }) {
  signal.throwIfAborted();
  if (source.audioSourceFailure) return { status: 'unavailable', reason: source.audioSourceFailure };
  if (source.hasAudio === false) return noAudioTrack();
  if (selection === 'off') return { status: 'unavailable', reason: 'speech_transcript_unavailable' };
  if (source.hasAudio !== true) {
    const path = source.audioPath ?? source.path;
    const inputArgs = source.inputArgs ?? ['-protocol_whitelist', 'file'];
    const info = await probe(path, { inputArgs, signal }).catch(() => undefined);
    signal.throwIfAborted();
    if (info?.hasVideo && !info.hasAudio) return noAudioTrack();
  }

  const settings = { asrEngine: selection };
  let job;
  try { job = adapter.createJob({ jobId, settings, signal, deadlineMs }); }
  catch { job = nativeAdapter.createJob({ jobId, settings, signal, deadlineMs }); }
  if (job.hasExternalProvider('asr')) {
    const lang = process.env.VIDEO_ASR_LANGUAGE?.trim() || 'auto';
    for (const provider of job.asrProviders?.() ?? [{}]) {
      const result = provider.engine === 'faster-whisper' && provider.provider === 'managed_venv'
        ? await job.runLegacyAsr(active => transcribeLocalWhisper(source, directory, active, { speechActivity }))
        : await readAdapterTranscript(job, source, directory, signal, lang, deadlineMs, provider.id, onSegmentProgress)
          .catch(() => undefined);
      signal.throwIfAborted();
      if (result && (result.status !== 'failed' || mediaInterruption(result))) return result;
    }
  }
  const useWhisper = selection === 'faster-whisper' && !job.asrProviders?.().some(provider => provider.engine === 'faster-whisper');
  return job.runLegacyAsr(active => readLegacyFrameTranscript(source, directory, active, analyzeOneVideo, useWhisper,
    speechActivity));
}

function weakSpeech(segment) {
  return segment.confidence === 'low' || segment.confidence === 'very_low';
}

const intersects = (left, right) => Math.min(left.endSeconds, right.endSeconds) - Math.max(left.startSeconds, right.startSeconds);
const comparableSpeech = text => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');

export function mergeRecoveredVocals(raw, recovered) {
  const original = raw.segments ?? [];
  const replaced = new Set();
  const adopted = [];
  for (const segment of recovered) {
    if (segment.confidence === 'very_low' || !segment.text?.trim()) continue;
    const text = comparableSpeech(segment.text);
    if (!text || adopted.some(other => intersects(segment, other) > 0)) continue;
    const overlapping = original.filter(other => intersects(segment, other) > 0.05);
    if (overlapping.some(other => !weakSpeech(other) ||
        intersects(segment, other) < (other.endSeconds - other.startSeconds) * 0.85)) continue;
    if (overlapping.length && overlapping.every(other => comparableSpeech(other.text) === text)) continue;
    overlapping.forEach(other => replaced.add(other));
    adopted.push(segment);
  }
  if (!adopted.length) return raw;
  const segments = [...original.filter(segment => !replaced.has(segment)), ...adopted].sort((a, b) => a.startSeconds - b.startSeconds);
  return { ...raw, status: 'ready', reason: undefined, segments };
}

async function readVocalSlice(stem, { startMs, endMs }, directory, signal, options) {
  const first = Math.max(stem.originMs, startMs);
  const last = Math.min(endMs, stem.originMs + Math.floor(stem.sampleCount * 1000 / stem.sampleRate));
  if (!(last > first)) return;
  const workspace = await mkdtemp(join(directory, 'vocal-asr-'));
  try {
    const slice = join(workspace, 'voice.wav');
    await runNative(ffmpegPath, ['-nostdin', '-v', 'error', ...localVideoInputArgs({ audio: true }),
      '-ss', ((first - stem.originMs) / 1000).toFixed(3), '-i', stem.path, '-t', ((last - first) / 1000).toFixed(3),
      '-map', '0:a:0', '-c:a', 'pcm_s16le', '-ac', '1', '-ar', '16000', slice],
    { signal, timeout: 30_000, windowsHide: true, env: cleanEnv(), maxBuffer: 65_536 });
    const speech = await readRawFrameTranscript({ path: slice, hasAudio: true }, workspace, signal, undefined,
      { ...options, speechActivity: false });
    const shifted = transcriptAtMediaOffset(speech, first / 1000, last / 1000);
    return shifted.status === 'ready' ? { ...shifted, segments: shifted.segments.map((segment, index) =>
      ({ ...segment, segmentId: `vocals-${first}-${index}` })) } : shifted;
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

export async function readFrameTranscript(source, directory, signal = new AbortController().signal, analyzeOneVideo, {
  adapter = engineAdapter, jobId, deadlineMs, durationMs,
  refineRaw, labelSpeakers, onFused, onPhase, onSegmentProgress, speechActivity = false,
  subtitleProbe,
  selection = process.env.VIDEO_ANALYSIS_ASR_ENGINE ?? process.env.VIDEO_ASR_ENGINE ?? 'auto',
} = {}) {
  const options = { adapter, jobId, deadlineMs, selection, speechActivity, onSegmentProgress };
  const report = (phase, started, result) => {
    try {
      onPhase?.({ phase, elapsedMs: Math.round(performance.now() - started),
        status: result.status, segments: result.segments?.length ?? 0 });
    } catch { /* Local timing diagnostics cannot change the transcript. */ }
  };
  let started = performance.now();
  const subtitleDiscovery = selection === 'off' ? undefined : discoverTranscriptSubtitles(source, directory, signal, subtitleProbe);
  const raw = await readRawFrameTranscript(source, directory, signal, analyzeOneVideo, options);
  report('raw_asr', started, raw);
  if (selection === 'off' || mediaInterruption(raw)) {
    onFused?.(raw);
    return raw;
  }
  let enhanced = raw;
  try {
    if (refineRaw) {
      started = performance.now();
      const recovered = await refineRaw(raw, (stem, range) => readVocalSlice(stem, range, directory, signal, options));
      enhanced = mergeRecoveredVocals(raw, recovered ?? []);
      report('vocal_asr_recovery', started, enhanced);
    }
  } catch { signal.throwIfAborted(); }
  started = performance.now();
  const fused = await mergeTranscriptWithSubtitles(enhanced, source, directory, signal, {
    durationMs, requestedLanguage: process.env.VIDEO_ASR_LANGUAGE, subtitleDiscovery,
  });
  report('subtitle_fusion', started, fused);
  onFused?.(fused.fusedTranscript ?? fused);
  await subtitleDiscovery;
  signal.throwIfAborted();
  if (enhanced === raw && !labelSpeakers) return fused;
  if (fused.status !== 'ready') return fused;
  const original = enhanced === raw ? fused.rawTranscript : { ...raw, segments: (raw.segments ?? []).map((segment, index) =>
    ({ ...segment, segmentId: segment.segmentId ?? `asr-${index}` })) };
  let display = fused.fusedTranscript ?? fused;
  try {
    if (labelSpeakers) {
      started = performance.now();
      display = await labelSpeakers(raw, display) ?? display;
      report('speaker_label_mapping', started, display);
    }
  } catch { signal.throwIfAborted(); }
  return { ...display, ...(original && { rawTranscript: original }), fusedTranscript: display };
}
