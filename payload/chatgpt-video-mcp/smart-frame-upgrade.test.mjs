import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { spectrogramImageGeometry } from './audio-spectrum.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { defaultFrameBudget, estimateImageContextUnits, resolveVideoFrameBudget,
  spectrogramContextDemand } from './video-frame-budget.mjs';
import { readFrameTranscript } from './frame-transcript.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');
const metadata = { estimatedFrameCount: 9000, sourceWidth: 1080, sourceHeight: 1920, durationSeconds: 30 };
const group = { frameIndex: 0, frameSeconds: 0, startSeconds: 0, endSeconds: 30 };
const profile = { durationSeconds: 30, originalFrameCount: 9000, nativeRetainedFrameCount: 1,
  timeFloorRetainedFrameCount: 1, nativeChangeRatio: 0.1 };
const complete = { ...metadata, originalFrameCount: 9000, retainedFrameCount: 1, outputFrameCount: 1,
  scanComplete: true, firstFrameSeconds: 0, decodedThroughSeconds: 30, groups: [group], modeUsed: 'compressed',
  keyframes: { groups: [group] }, sampling: { strategy: 'native', sampledFrameCount: 9000 } };
const spec = { url: 'https://example.com/video', platform: 'web', conversation: 'visual-upgrade',
  durationSeconds: 30, requestedMode: 'all_frames', includeTranscript: false };

async function* decodedSheet(_path, _directory, { layout }) {
  const image = await sharp({ create: { width: layout.width, height: layout.height,
    channels: 3, background: '#69696a' } }).jpeg().toBuffer();
  yield { image, frameTimes: [0], columns: layout.columns, rows: layout.rows,
    cellWidth: layout.cellWidth, cellHeight: layout.cellHeight, barHeight: layout.barHeight };
}

test('Windows retries a nested cache path failure in TEMP once without restarting the frame job', async t => {
  if (process.platform !== 'win32') return;
  const fixture = await mkdtemp(join(tmpdir(), 'media-cache-retry-'));
  const temp = join(fixture, 'temp');
  const cache = join(fixture, 'cache');
  const saved = Object.fromEntries(['TEMP', 'TMP', 'VIDEO_ANALYSIS_CACHE_DIR'].map(key => [key, process.env[key]]));
  await mkdir(temp);
  process.env.TEMP = process.env.TMP = temp;
  process.env.VIDEO_ANALYSIS_CACHE_DIR = cache;
  const attempts = [];
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare(job, dir) {
      attempts.push({ id: job.id, dir });
      if (dirname(dirname(dir)) === cache || job.question === 'also fails in TEMP') {
        throw Object.assign(new Error('Nested cache creation failed'), {
          code: 'ENAMETOOLONG', path: join(dir, 'linked-source-test'),
        });
      }
      if (job.question === 'genuine download failure') return { status: 'source_download_failed' };
      return { status: 'ok', path: 'fixture', hasVideo: true };
    },
    probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
    plan: async () => ({ ...complete, modeUsed: 'full' }),
    decode: decodedSheet,
  });
  t.after(async () => {
    await jobs.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(fixture, { recursive: true, force: true, maxRetries: 4 });
  });
  for (const [question, status, reason] of [
    ['migration succeeds', 'completed', undefined],
    ['also fails in TEMP', 'failed', 'cache_path_too_long'],
    ['genuine download failure', 'failed', 'source_download_failed'],
  ]) {
    const { data: start } = jobs.start({ ...spec, question });
    const { data } = await jobs.read(start.jobId, spec.conversation, 0);
    assert.equal(data.status, status);
    assert.equal(data.reason, reason);
    assert.deepEqual(attempts.splice(0).map(({ id, dir }) => [id, dirname(dirname(dir))]), [
      [start.jobId, cache], [start.jobId, temp],
    ]);
    assert.deepEqual(await readdir(cache), []);
  }
});

test('model overrides select the measurement profile without changing defaults or sharing cached jobs', async t => {
  let configured = { ...defaultFrameBudget, modelProfile: 'generic', maxResponseBytes: 8_000_000 };
  const jobs = createSmartFrameJobs({
    getBudget: () => configured,
    prepare: async () => ({ status: 'ok', path: 'fixture', sourceHeightUsed: 1080 }),
    probe: async () => metadata,
    async plan({ onNativePlan }) {
      await onNativePlan(profile);
      return complete;
    },
    decode: decodedSheet,
  });
  t.after(() => jobs.close());
  const original = jobs.start(spec).data;
  const override = jobs.start({ ...spec, modelProfile: 'google' }).data;
  assert.equal(original.modelProfile, 'generic');
  assert.equal(override.modelProfile, 'google');
  assert.notEqual(override.jobId, original.jobId);
  assert.equal(jobs.start({ ...spec, modelProfile: 'google' }).data.jobId, override.jobId);
  configured = { ...configured, modelProfile: 'anthropic' };
  const afterUpdate = jobs.start(spec).data;
  assert.notEqual(afterUpdate.jobId, original.jobId);
  for (const [job, cap] of [[original, 2_000_000], [override, 4_000_000], [afterUpdate, 4_000_000]]) {
    const { data } = await jobs.read(job.jobId, spec.conversation, 0);
    assert.equal(data.status, 'completed', data.reason);
    assert.equal(data.budget.modelProfile, job.modelProfile);
    assert.equal(data.budget.maxResponseBytes, cap);
    const { width, height, imageTokens } = data.sheets[0];
    assert.equal(imageTokens, estimateImageContextUnits(width, height, job.modelProfile));
  }
});

test('the whole-video tool exposes model overrides and prevents oversized serialized visual pages', async () => {
  const registrations = new Map();
  const jobId = '64066020-aec4-481f-a6a5-b3fc286fd339';
  const frame = { type: 'image', mimeType: 'image/jpeg', data: 'a'.repeat(1_210_000) };
  let maxResponseBytes = 1_200_000;
  let selected;
  registerSmartFrameTools({
    registerTool(name, settings, callback) { registrations.set(name, { settings, callback }); },
  }, {
    frameJobs: {
      start(options) {
        selected = options.modelProfile;
        return { data: { jobId } };
      },
      async read() {
        return { data: { jobId, offset: 0, budget: { maxResponseBytes }, sheets: [{}] }, images: [frame] };
      },
    },
    video: {
      useExtract: (_url, operation) => operation({ canonical: spec.url, platform: 'web' }),
      readMetadata: async () => ({ status: 'ok', duration: 30 }),
    },
  });
  const start = registrations.get('start_video_frames');
  assert.equal(start.settings.inputSchema.modelProfile.safeParse('google').success, true);
  assert.equal(start.settings.inputSchema.modelProfile.safeParse('unknown').success, false);
  await start.callback({ url: spec.url, question: spec.question, modelProfile: 'google' });
  assert.equal(selected, 'google');
  const get = registrations.get('get_video_frame_page').callback;
  const rejected = await get({ jobId, offset: 0 });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.content.length, 1);
  assert.deepEqual(JSON.parse(rejected.content[0].text), {
    status: 'tool_response_budget', jobId, offset: 0, maxResponseBytes: 1_200_000,
    retryWith: 'report_video_frame_limit', error: 'payload_too_large',
  });
  maxResponseBytes = 4_000_000;
  assert.equal((await get({ jobId, offset: 0 })).content[1], frame);
});

for (const target of ['medium', 'low', 'keyframes']) {
  test(`visual budget backoff delivers ${target} locally, using the minimum tier before keyframes`, async t => {
    let downloads = 0;
    const tiers = [];
    const jobs = createSmartFrameJobs({
      budget: defaultFrameBudget,
      async prepare() {
        downloads += 1;
        return { status: 'ok', path: 'fixture', sourceHeightUsed: 1080, availableResolutions: [1080, 720, 480] };
      },
      probe: async () => metadata,
      async plan({ fullOnly, budget, onNativePlan }) {
        assert.ok(!fullOnly, 'the impossible intact scan should be skipped');
        tiers.push(budget.sheetTier);
        await onNativePlan(profile);
        const rejected = (target === 'medium' || target === 'keyframes') && budget.sheetTier !== target;
        return rejected ? { ...complete, fallbackReason: 'image_context_budget' } : complete;
      },
      async *decode(path, directory, options) {
        if (target === 'low' && options.layout.tier !== 'low') {
          throw Object.assign(new Error('Fixture transfer limit'), { code: 'sheet_too_large' });
        }
        yield* decodedSheet(path, directory, options);
      },
      analyzeAudio: async () => ({ status: 'ready', compacted: false }),
      renderSpectrogram: async () => assert.fail('The chart is disabled on keyframe fallback'),
    });
    t.after(() => jobs.close());
    const { data: { jobId } } = jobs.start({ ...spec, includeSpectrogram: target === 'keyframes' });
    const { data } = await jobs.read(jobId, spec.conversation, 0);
    assert.equal(data.status, 'completed', data.reason);
    assert.equal(data.modeUsed, target === 'keyframes' ? 'keyframes' : 'compressed');
    assert.equal(data.sourceHeightUsed, 1080);
    assert.equal(data.sheetTier, target === 'keyframes' ? 'high' : target);
    assert.equal(data.sheetOrientation, 'portrait');
    assert.equal(data.framesPerSheet, { medium: 16, low: 20, keyframes: 12 }[target]);
    assert.equal(data.intactCheck.reason, 'estimated_frame_count_over_budget');
    assert.deepEqual(tiers, target === 'medium' ? ['high', 'medium'] : ['high', 'medium', 'low']);
    assert.equal(downloads, 1);
    assert.equal(data.fallbackTriggered, target === 'keyframes');
    if (target === 'keyframes') {
      assert.equal(data.spectrogramDisabledReason, 'keyframe_fallback');
      assert.equal(data.spectrogramNextOffset, 0);
      const result = await jobs.spectrogram(jobId, spec.conversation, 0);
      assert.equal(result.data.reason, 'keyframe_fallback');
      assert.equal(result.data.audioAnalysis.status, 'ready');
      assert.equal(result.images, undefined);
    }
  });
}

test('a source scan timeout downloads the next recognized height while the original speech task runs', {
  timeout: 10_000, skip: process.platform !== 'win32',
}, async t => {
  const speechStarted = Promise.withResolvers();
  const lowerScanStarted = Promise.withResolvers();
  const completeSpeech = Promise.withResolvers();
  const attempts = [];
  const speechSources = [];
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare(job, directory) {
      const height = job.maxHeight ?? 1080;
      attempts.push({ height, excluded: [...job.excludedSourceIdentities] });
      const path = join(directory, 'fixture');
      await writeFile(path, 'fixture');
      return { status: 'ok', path, sourceHeightUsed: height, sourceStreamIdentity: 'stream-' + height,
        availableResolutions: [1080, 600, 360] };
    },
    probe: async () => metadata,
    async transcribe(source) {
      speechSources.push(source.sourceHeightUsed);
      speechStarted.resolve(source.path);
      await completeSpeech.promise;
      await access(source.path);
      return { status: 'ready', segments: [{ startSeconds: 0, endSeconds: 20, text: 'original speech' }] };
    },
    async plan({ source, onNativePlan }) {
      if (source.sourceHeightUsed === 1080) return { ...complete, scanComplete: false, fallbackReason: 'frame_scan_timeout' };
      lowerScanStarted.resolve();
      await onNativePlan(profile);
      return complete;
    },
    decode: decodedSheet,
  });
  t.after(async () => {
    completeSpeech.resolve();
    await jobs.close();
  });
  const { data: { jobId } } = jobs.start({ ...spec, includeTranscript: true });
  const [originalPath] = await Promise.all([speechStarted.promise, lowerScanStarted.promise]);
  try {
    await access(originalPath);
    assert.deepEqual(attempts, [{ height: 1080, excluded: [] }, { height: 600, excluded: ['stream-1080'] }]);
    assert.deepEqual(speechSources, [1080]);
    assert.equal(jobs.monitorJobs().length, 1);
    assert.equal(jobs.monitorJobs()[0].stage, 'budget_check');
  } finally {
    completeSpeech.resolve();
  }
  const { data } = await jobs.read(jobId, spec.conversation, 0);
  assert.equal(data.status, 'completed', data.reason);
  assert.equal(data.sourceHeightUsed, 600);
  assert.equal(data.sourceHeightRequested, 1080);
  assert.equal(data.sourceDowngradeReason, 'frame_scan_timeout');
  assert.equal(data.sheetTier, 'medium');
  assert.equal(data.transcriptStatus, 'ready');
});

test('an eligible intact scan overlaps speech and reserves the verified text before encoding', {
  timeout: 10_000,
}, async t => {
  const scanStarted = Promise.withResolvers();
  const completeSpeech = Promise.withResolvers();
  let rendered = false;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', sourceHeightUsed: 720 }),
    probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
    async transcribe() {
      await completeSpeech.promise;
      return { status: 'ready', segments: [{ startSeconds: 0, endSeconds: 20, text: 'intact speech' }] };
    },
    async plan({ fullOnly, budget }) {
      assert.ok(fullOnly);
      assert.equal(budget.transcriptTokens, 0);
      scanStarted.resolve();
      return { ...complete, modeUsed: 'full', originalFrameCount: 1 };
    },
    async *decode(path, directory, options) {
      rendered = true;
      yield* decodedSheet(path, directory, options);
    },
  });
  t.after(async () => {
    completeSpeech.resolve();
    await jobs.close();
  });
  const { data: { jobId } } = jobs.start({ ...spec, includeTranscript: true });
  await scanStarted.promise;
  try {
    assert.ok(!rendered);
  } finally {
    completeSpeech.resolve();
  }
  const { data } = await jobs.read(jobId, spec.conversation, 0);
  assert.equal(data.status, 'completed', data.reason);
  assert.equal(data.modeUsed, 'full');
  assert.equal(data.transcriptStatus, 'ready');
  assert.ok(data.budget.transcriptTokens > 0);
});

test('a failed lower download retains the local source for keyframe recovery', {
  skip: process.platform !== 'win32',
}, async t => {
  const attempts = [];
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare(job, directory) {
      attempts.push(job.maxHeight);
      if (job.maxHeight === 480) return { status: 'range_timeout' };
      const path = join(directory, 'fixture');
      await writeFile(path, 'fixture');
      return { status: 'ok', path, sourceHeightUsed: 1080, availableResolutions: [1080, 480] };
    },
    probe: async () => metadata,
    plan: async () => ({ ...complete, scanComplete: false, fallbackReason: 'frame_scan_timeout' }),
    async seekKeyframes({ source }) {
      await access(source.path);
      return { groups: [group], complete: true, decoderFor: () => decodedSheet };
    },
    decode: decodedSheet,
  });
  t.after(() => jobs.close());
  const { data: { jobId } } = jobs.start(spec);
  const { data } = await jobs.read(jobId, spec.conversation, 0);
  assert.deepEqual(attempts, [undefined, 480]);
  assert.equal(data.status, 'completed', data.reason);
  assert.equal(data.modeUsed, 'keyframes');
  assert.equal(data.fallbackReason, 'frame_scan_timeout');
  assert.equal(data.sourceRetryFailure, 'range_timeout');
  assert.equal(data.sourceHeightUsed, 1080);
});

test('whole-video jobs survive the idle deadline while a source is being prepared', async t => {
  const sourceStarted = Promise.withResolvers();
  const sourceReady = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget, idleTimeoutMs: 30,
    async prepare(_job, _directory, signal) {
      sourceStarted.resolve(signal);
      signal.addEventListener('abort', () => sourceReady.resolve(), { once: true });
      await sourceReady.promise;
      return { status: 'range_timeout' };
    },
  });
  t.after(() => jobs.close());
  const started = jobs.start(spec).data;
  const signal = await sourceStarted.promise;
  await wait(90);
  assert.equal(signal.aborted, false);
  sourceReady.resolve();
  const failed = await jobs.read(started.jobId, spec.conversation, 0);
  assert.equal(failed.data.reason, 'range_timeout');
  await wait(100);
  assert.equal((await jobs.read(started.jobId, spec.conversation, 0)).error, 'unknown_job');
});

const watchdogBudget = { ...defaultFrameBudget, jobStallTimeoutSeconds: 60, jobMaxDurationMinutes: 10 };

function stalledFrameJob(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const enteredProbe = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const diagnostics = [];
  const jobs = createSmartFrameJobs({
    budget: watchdogBudget,
    now: () => Date.now(),
    prepare: async () => ({ status: 'ok', path: 'fixture', cleanup: () => cleaned.resolve() }),
    async probe({ signal }) {
      const stopped = Promise.withResolvers();
      signal.addEventListener('abort', stopped.resolve, { once: true });
      enteredProbe.resolve(signal);
      await stopped.promise;
      signal.throwIfAborted();
    },
    onStage: event => diagnostics.push(event),
  });
  t.after(() => jobs.close());
  const { data: { jobId } } = jobs.start(spec);
  return { jobs, jobId, signal: enteredProbe.promise, cleaned: cleaned.promise, diagnostics };
}

test('a disconnected stalled frame worker gets one grace interval, then aborts and disposes its source', async t => {
  const { jobs, jobId, signal: started, cleaned, diagnostics } = stalledFrameJob(t);
  const signal = await started;
  t.mock.timers.tick(60_000);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(59_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await cleaned;
  assert.equal((await jobs.read(jobId, spec.conversation, 0)).error, 'unknown_job');
  assert.equal(diagnostics.at(-1).reason, 'job_stall_timeout');
});

test('recent client activity cannot extend the absolute watchdog deadline', async t => {
  const { jobs, jobId, signal: started, cleaned, diagnostics } = stalledFrameJob(t);
  const signal = await started;
  for (let elapsed = 50_000; elapsed < 600_000; elapsed += 50_000) {
    t.mock.timers.tick(50_000);
    assert.equal(jobs.repeatedRanges(jobId, spec.conversation, 0).data.jobId, jobId);
    assert.equal(signal.aborted, false);
  }
  t.mock.timers.tick(50_000);
  assert.equal(signal.aborted, true);
  await cleaned;
  assert.equal((await jobs.read(jobId, spec.conversation, 0)).error, 'unknown_job');
  assert.equal(diagnostics.at(-1).reason, 'job_max_duration_exceeded');
});

test('finished spectrogram pages keep the watchdog alive without any client polls', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const entered = Array.from({ length: 4 }, () => Promise.withResolvers());
  const rendered = Array.from({ length: 4 }, () => Promise.withResolvers());
  const diagnostics = [];
  let pageCount = 0;
  const jobs = createSmartFrameJobs({
    budget: watchdogBudget,
    now: () => Date.now(),
    prepare: async () => ({ status: 'ok', path: 'fixture', mediaType: 'audio', hasAudio: true }),
    inspectAudio: async () => ({}),
    async renderSpectrogram(_source, range, _directory, signal) {
      const index = pageCount++;
      const unblock = () => rendered[index].resolve();
      signal.addEventListener('abort', unblock, { once: true });
      entered[index].resolve(signal);
      await rendered[index].promise;
      signal.removeEventListener('abort', unblock);
      signal.throwIfAborted();
      return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount) };
    },
    onStage: event => diagnostics.push(event),
  });
  t.after(() => jobs.close());
  jobs.start({ ...spec, mediaType: 'audio', analysisScope: 'audio', deepAudioAnalysis: false, durationSeconds: 720 });
  const signal = await entered[0].promise;
  for (let index = 0; index < 3; index++) {
    t.mock.timers.tick(50_000);
    assert.equal(signal.aborted, false);
    rendered[index].resolve();
    await entered[index + 1].promise;
  }
  assert.equal(diagnostics.some(event => event.stage === 'expired'), false);
});

test('newly scanned frames keep a keyframe job alive without any client polls', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const scanning = Promise.withResolvers();
  const scanResult = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: watchdogBudget,
    now: () => Date.now(),
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: false }),
    probe: async () => metadata,
    async plan({ keyframesOnly, signal, onProgress }) {
      scanning.resolve({ keyframesOnly, signal, onProgress });
      return scanResult.promise;
    },
    decode: decodedSheet,
  });
  t.after(() => { scanResult.resolve(complete); return jobs.close(); });
  const { data: { jobId } } = jobs.start({ ...spec, requestedMode: 'keyframes' });
  const { keyframesOnly, signal, onProgress } = await scanning.promise;
  assert.equal(keyframesOnly, true);
  for (let time = 50_000; time <= 150_000; time += 50_000) {
    t.mock.timers.tick(50_000);
    assert.equal(signal.aborted, false);
    onProgress();
  }
  scanResult.resolve(complete);
  const page = await jobs.read(jobId, spec.conversation, 0);
  assert.equal(page.data.status, 'completed');
  assert.equal(page.images.length, 1);
});

test('a budget change starts a fresh job for the same request', async t => {
  let budget = defaultFrameBudget;
  const jobs = createSmartFrameJobs({
    getBudget: () => budget,
    prepare: async () => ({ status: 'ok', path: 'fixture' }),
    probe: async () => metadata,
    plan: async () => complete,
    decode: decodedSheet,
  });
  t.after(() => jobs.close());
  const first = jobs.start(spec).data;
  assert.equal((await jobs.read(first.jobId, spec.conversation, 0)).data.status, 'completed');
  assert.equal(jobs.start(spec).data.jobId, first.jobId);
  budget = { ...budget, maxOutputFrames: 7 };
  const second = jobs.start(spec).data;
  assert.notEqual(second.jobId, first.jobId);
  assert.equal((await jobs.read(second.jobId, spec.conversation, 0)).data.budget.maxOutputFrames, 7);
});

test('direct keyframe planning waits briefly for timestamped speech cues', async t => {
  const speechStarted = Promise.withResolvers();
  const finishSpeech = Promise.withResolvers();
  const cue = { startSeconds: 3, endSeconds: 4, text: 'A question' };
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture' }),
    probe: async () => metadata,
    async transcribe() {
      speechStarted.resolve();
      await finishSpeech.promise;
      return { status: 'ready', segments: [cue] };
    },
    async plan({ speechSegments }) {
      assert.deepEqual(speechSegments, [cue]);
      return complete;
    },
    decode: decodedSheet,
  });
  t.after(() => { finishSpeech.resolve(); return jobs.close(); });
  const started = jobs.start({ ...spec, requestedMode: 'keyframes', includeTranscript: true }).data;
  await speechStarted.promise;
  await wait(20);
  finishSpeech.resolve();
  assert.equal((await jobs.read(started.jobId, spec.conversation, 0)).data.status, 'completed');
});

test('cancelling an in-progress local video releases its worker and permits a fresh request', async t => {
  const speechSignal = Promise.withResolvers();
  let preparations = 0;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare() { preparations++; return { status: 'ok', path: 'fixture' }; },
    probe: async () => metadata,
    transcribe: (source, directory, signal) => readFrameTranscript(source, directory, signal,
      async (_item, _dir, _stage, _cookies, engineSignal) => {
        speechSignal.resolve(engineSignal);
        await wait(2_000, undefined, { signal: engineSignal });
        return { status: 'ok', warnings: ['the video has no audio track'] };
      }),
    plan: async () => complete,
    decode: decodedSheet,
  });
  t.after(() => jobs.close());
  const local = { localVideoId: 'fixture', conversation: spec.conversation, durationSeconds: 30, includeTranscript: true };
  const first = jobs.start(local).data;
  const runningSignal = await speechSignal.promise;
  const cancelled = await jobs.cancelLocal(first.jobId, local.conversation);
  assert.equal(runningSignal.aborted, true);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal((await jobs.read(first.jobId, local.conversation, 0)).data.nextOffset, null);
  const second = jobs.start(local).data;
  assert.notEqual(second.jobId, first.jobId);
  assert.equal((await jobs.read(second.jobId, local.conversation, 0)).data.status, 'completed');
  assert.equal(preparations, 2);
});

test('user cancellation stops an online job even when model early stopping is disabled', async t => {
  const scanning = Promise.withResolvers();
  let cleaned = false;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', cleanup: () => { cleaned = true; } }),
    async probe({ signal }) {
      scanning.resolve(signal);
      await wait(5_000, undefined, { signal });
    },
  });
  t.after(() => jobs.close());
  const { data: { jobId, allowModelEarlyStop } } = jobs.start(spec);
  const signal = await scanning.promise;
  assert.equal(allowModelEarlyStop, false);
  assert.equal(jobs.finish(jobId, spec.conversation).error, 'early_stop_disabled');
  assert.equal((await jobs.cancelLocal(jobId, spec.conversation)).error, 'unknown_job');
  assert.equal((await jobs.cancel(jobId, 'different-conversation')).error, 'unknown_job');
  assert.equal(signal.aborted, false);
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await jobs.cancel(jobId, spec.conversation);
    assert.equal(reply.data.status, 'cancelled');
    assert.equal(reply.data.nextOffset, null);
  }
  assert.equal(signal.aborted, true);
  assert.equal(cleaned, true);
});


test('completed silent videos do not occupy active slots while their no-audio result remains readable', async t => {
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: false }),
    probe: async () => metadata,
    async plan({ onNativePlan }) {
      await onNativePlan(profile);
      return complete;
    },
    decode: decodedSheet,
    transcribe: () => assert.fail('Do not transcribe a source without an audio track'),
    renderSpectrogram: () => assert.fail('Do not render an absent audio track'),
    analyzeAudio: () => assert.fail('Do not run DSP on an absent audio track'),
  });
  t.after(() => jobs.close());
  const ids = [];
  for (let index = 0; index < 4; index++) {
    const request = jobs.start({ ...spec, question: String(index), includeSpectrogram: true, includeTranscript: true });
    assert.equal(request.error, undefined);
    ids.push(request.data.jobId);
    const { data } = await jobs.read(request.data.jobId, spec.conversation, 0);
    assert.equal(data.status, 'completed', data.reason);
    assert.equal(data.budget.usableContextTokens, data.budget.contextTokens);
    assert.equal(data.budget.spectrogramContextLimit, 0);
  }
  assert.deepEqual(jobs.monitorJobs(), []);
  const audio = await jobs.spectrogram(ids[0], spec.conversation, 0);
  assert.equal(audio.data.reason, 'no_audio');
  assert.equal(audio.data.audioAnalysis.reason, 'no_audio');
});

test('DSP opt-in controls optional audio work and an engine error leaves frames and speech independent', async t => {
  const calls = { preflight: 0, dsp: 0, chart: 0, transcript: 0 };
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture' }),
    probe: async () => metadata,
    async plan({ onNativePlan }) {
      await onNativePlan(profile);
      return complete;
    },
    decode: decodedSheet,
    async transcribe() {
      calls.transcript++;
      return { status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'spoken words' }] };
    },
    async renderSpectrogram() {
      calls.chart++;
      return { status: 'unavailable', reason: 'fixture_chart_unavailable' };
    },
    async inspectAudio() {
      calls.preflight++;
      return {};
    },
    analyzeAudio(_path, { mediaType }) {
      calls.dsp++;
      assert.equal(mediaType, 'video');
      throw Error('Broken optional engine');
    },
  });
  t.after(() => jobs.close());

  const off = jobs.start({ ...spec, includeSpectrogram: false, includeTranscript: true }).data;
  const { data: offPicture } = await jobs.read(off.jobId, spec.conversation, 0);
  assert.equal(offPicture.status, 'completed');
  assert.equal(offPicture.budget.usableContextTokens, offPicture.budget.contextTokens);
  assert.deepEqual(calls, { preflight: 0, dsp: 0, chart: 0, transcript: 1 });
  assert.equal((await jobs.spectrogram(off.jobId, spec.conversation, 0)).error, 'spectrogram_not_selected');

  const on = jobs.start({ ...spec, includeSpectrogram: true, includeTranscript: true }).data;
  assert.equal((await jobs.read(on.jobId, spec.conversation, 0)).data.status, 'completed');
  const audio = await jobs.spectrogram(on.jobId, spec.conversation, 0);
  assert.equal(audio.data.audioAnalysis.status, 'failed');
  assert.equal(audio.data.audioAnalysis.reason, 'audio_analysis_failed');
  const speech = await jobs.transcript(on.jobId, spec.conversation, { offset: 0 });
  assert.equal(speech.data.status, 'ready');
  assert.equal(speech.data.segments[0].text, 'spoken words');
  assert.deepEqual(calls, { preflight: 1, dsp: 1, chart: 1, transcript: 2 });
});

test('an opted-in video waits for preflight before allocating its no-BGM chart on demand', async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const config = { ...defaultFrameBudget, contextTokens: 80_039 };
  const calls = { preflight: 0, picture: 0, chart: 0, dsp: 0 };
  const jobs = createSmartFrameJobs({
    budget: config,
    prepare: async () => ({ status: 'ok', path: 'spoken-video.mkv', audioPath: 'spoken-track.wav', hasAudio: true }),
    probe: async () => metadata,
    async plan({ onNativePlan }) {
      calls.picture++;
      await onNativePlan(profile);
      return complete;
    },
    decode: decodedSheet,
    transcribe: async () => ({ status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'Spoken words' }] }),
    inspectAudio(input, options) {
      calls.preflight++;
      entered.resolve();
      assert.equal(input, 'spoken-track.wav');
      assert.equal(options.mediaType, 'video');
      return gate.promise;
    },
    async renderSpectrogram(_source, range) {
      calls.chart++;
      return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount) };
    },
    async analyzeAudio() { calls.dsp++; },
  });
  t.after(() => { gate.resolve({}); return jobs.close(); });
  const { data: start } = jobs.start({ ...spec, includeSpectrogram: true, includeTranscript: true });
  await entered.promise;
  assert.equal(calls.preflight, 1);
  assert.equal(calls.chart, 0);
  assert.equal(calls.dsp, 0);
  gate.resolve({ reason: 'no_obvious_bgm' });
  const picture = await jobs.read(start.jobId, spec.conversation, 0);
  assert.equal(picture.data.status, 'completed');
  assert.equal(picture.data.spectrogramEnabled, true);
  assert.equal(picture.data.budget.usableContextTokens, config.contextTokens);
  const chart = await jobs.spectrogram(start.jobId, spec.conversation, 0);
  assert.equal(chart.data.status, 'completed');
  assert.equal(chart.images.length, 1);
  assert.deepEqual(chart.data.audioAnalysis, { status: 'skipped', reason: 'no_obvious_bgm',
    summary: '未检测到明显背景音乐，已跳过乐理与音色分析' });
  const { data: final } = await jobs.read(start.jobId, spec.conversation, 0);
  assert.equal(final.budget.spectrogramContextLimit, final.spectrogramBudget.actual.contextUnits);
  assert.ok(final.spectrogramBudget.contextLimit >= final.budget.spectrogramContextLimit);
  assert.equal(final.budget.mainContextLimit + final.budget.audioContextLimit + final.budget.lifecycleContextUnits,
    final.budget.netMediaContextUnits);
  assert.equal(final.budget.audioAnalysisContextLimit, 0);
  assert.equal(final.budget.imageContextUnits, picture.data.budget.imageContextUnits);
  assert.equal((await jobs.transcript(start.jobId, spec.conversation, { offset: 0 })).data.segments[0].text, 'Spoken words');
  assert.deepEqual(calls, { preflight: 1, picture: 1, chart: 1, dsp: 0 });
});

test('digital silence returns the full context to opted-in video before frame encoding', async t => {
  let resolvedBudget;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'silent.mp4', hasAudio: true }),
    probe: async () => metadata,
    async plan({ onNativePlan, budget }) {
      resolvedBudget = budget;
      await onNativePlan(profile);
      return complete;
    },
    decode: decodedSheet,
    inspectAudio: async () => ({ reason: 'silent' }),
    renderSpectrogram: () => assert.fail('A digitally silent track cannot produce a chart'),
    analyzeAudio: () => assert.fail('A digitally silent track cannot start either DSP engine'),
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, includeSpectrogram: true });
  const { data: picture } = await jobs.read(start.jobId, spec.conversation, 0);
  assert.equal(picture.status, 'completed');
  assert.equal(resolvedBudget.usableContextTokens, resolvedBudget.contextTokens);
  assert.equal(picture.budget.usableContextTokens, picture.budget.contextTokens);
  const { data: chart } = await jobs.spectrogram(start.jobId, spec.conversation, 0);
  assert.equal(chart.reason, 'silent');
  assert.equal(chart.audioAnalysis.status, 'skipped');
});

test('frame pages reject a future offset and replay delivered pages without advancing twice', async t => {
  const durationSeconds = 48;
  const groups = Array.from({ length: durationSeconds }, (_, index) => ({
    frameIndex: index, frameSeconds: index, startSeconds: index, endSeconds: index + 1,
  }));
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxSheetsPerPage: 1, frameSheetMetadataUnits: 2000 },
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: true }),
    probe: async () => ({ ...metadata, estimatedFrameCount: groups.length, durationSeconds }),
    plan: async () => ({ ...complete, modeUsed: 'full', visualChangeRatio: 1, durationSeconds, decodedThroughSeconds: durationSeconds,
      groups, retainedFrameCount: groups.length, outputFrameCount: groups.length, originalFrameCount: groups.length }),
    inspectAudio: async () => ({}),
    analyzeAudio: async () => ({ status: 'ready', content: { kind: 'music' }, analyzedSeconds: durationSeconds,
      timeSeries: Array.from({ length: 4000 }, (_, index) => ({ t: index / 100, stereoWidth: 0.6 })) }),
    renderSpectrogram: async (_source, { pointCount }) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(pointCount),
    }),
    async *decode(_path, _directory, { layout }) {
      const image = await sharp({ create: { width: layout.width, height: layout.height,
        channels: 3, background: '#69696a' } }).jpeg().toBuffer();
      for (let index = 0; index < groups.length; index += layout.framesPerSheet) {
        yield { image, ...layout, frameTimes: groups.slice(index, index + layout.framesPerSheet).map(group => group.frameSeconds) };
      }
    },
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, analysisScope: 'both', deepAudioAnalysis: true, durationSeconds });
  const read = offset => jobs.read(start.jobId, spec.conversation, offset);
  const first = await read(0);
  assert.ok(first.data.budget && first.data.coverage && first.data.deliveredCoverage);
  const secondOffset = first.data.nextOffset;
  const thirdOffset = secondOffset * 2;
  const preview = await read(thirdOffset);
  assert.deepEqual(preview, { error: 'invalid_offset', nextOffset: secondOffset });
  const second = await read(secondOffset);
  assert.equal(second.data.nextOffset, thirdOffset);
  for (const key of ['budget', 'sampling', 'coverage', 'deliveredCoverage', 'intactCheck']) {
    assert.ok(!Object.hasOwn(second.data, key), key);
  }
  assert.equal(second.data.lastFrameSeconds, second.data.sheets.at(-1).frameRanges.at(-1)[0] / 1000);
  assert.ok(second.data.sheets.every(sheet => !Object.hasOwn(sheet, 'frameTimes') &&
    sheet.frameRanges.every(range => range.length === 2)));
  assert.deepEqual(await read(0), first);
  const ordered = [first, second];
  let page = await read(thirdOffset);
  assert.equal(page.data.framesReturned, page.data.nextOffset ?? durationSeconds);
  for (;;) {
    ordered.push(page);
    if (page.data.nextOffset === null) break;
    page = await read(page.data.nextOffset);
  }
  assert.equal(page.data.status, 'completed');
  assert.equal(page.data.framesReturned, durationSeconds);
  assert.equal(page.data.coverage.complete, true);
  assert.equal(page.data.deliveredCoverage.complete, true);
  assert.ok(page.data.budget && page.data.sampling);
  const { frameMetadataBudget: measured, visualBudgetUsed: visual } = page.data;
  assert.equal(measured.estimatedMetadataUnits, ordered.reduce((sum, reply) => sum + estimateTranscriptTokens(reply.data), 0));
  assert.equal(measured.reservedMetadataUnits, visual.imageContextUnits - visual.imageTokens);
  assert.ok(measured.releasedMetadataUnits > 0);
  assert.equal(measured.pictureContextUnits, visual.imageContextUnits - measured.releasedMetadataUnits);
  const { budget } = page.data;
  const audioWithoutRelease = budget.evidenceContextUnits - visual.imageContextUnits;
  assert.ok(budget.audioContextLimit > audioWithoutRelease);
  assert.ok(budget.audioContextLimit + measured.pictureContextUnits <= budget.netMediaContextUnits);
  assert.deepEqual(await read(secondOffset), second);
  assert.deepEqual(await read(0), first);
  assert.equal((await read(1)).error, 'invalid_offset');
  assert.deepEqual(await read(page.data.offset), page);
});

function budgetedVisualFixture(budget, withAudio = false, overrides = {}) {
  const durationSeconds = 48;
  const fullGroups = Array.from({ length: durationSeconds }, (_, frameIndex) => ({
    frameIndex, frameSeconds: frameIndex, startSeconds: frameIndex, endSeconds: frameIndex + 1,
  }));
  const representative = { frameIndex: 2, frameSeconds: 2, startSeconds: 0, endSeconds: durationSeconds };
  const sourceMetadata = { estimatedFrameCount: fullGroups.length, sourceWidth: 1920, sourceHeight: 1080, durationSeconds };
  let chartRenders = 0;
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxSheetsPerPage: 1, frameSheetMetadataUnits: 0, ...budget },
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: withAudio, sourceHeightUsed: 1080 }),
    probe: async () => sourceMetadata,
    async plan({ fullOnly, onNativePlan }) {
      const groups = fullOnly ? fullGroups : [representative];
      await onNativePlan?.({ ...profile, durationSeconds, originalFrameCount: fullGroups.length,
        nativeRetainedFrameCount: groups.length });
      return { ...complete, ...sourceMetadata, modeUsed: fullOnly ? 'full' : 'compressed', groups,
        retainedFrameCount: groups.length, outputFrameCount: groups.length, originalFrameCount: fullGroups.length,
        decodedThroughSeconds: durationSeconds, keyframes: { groups: [representative] } };
    },
    async *decode(_path, _directory, { layout, selectedFrameIndices }) {
      const groups = selectedFrameIndices?.length ? selectedFrameIndices.map(index => fullGroups[index]) : fullGroups;
      const image = await sharp({ create: { width: layout.width, height: layout.height, channels: 3, background: '#555' } })
        .jpeg().toBuffer();
      for (let index = 0; index < groups.length; index += layout.framesPerSheet) {
        yield { image, ...layout, frameTimes: groups.slice(index, index + layout.framesPerSheet).map(group => group.frameSeconds) };
      }
    },
    inspectAudio: async () => ({}),
    analyzeAudio: async () => ({ status: 'ready', content: { kind: 'music' }, rhythm: { bpm: 120 }, analyzedSeconds: durationSeconds }),
    async renderSpectrogram(_source, { pointCount }) {
      chartRenders++;
      return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(pointCount) };
    },
    ...overrides,
  });
  const { data: start } = jobs.start({ ...spec, durationSeconds, analysisScope: withAudio ? 'both' : 'video' });
  return { jobs, start, jobId: start.jobId, read: offset => jobs.read(start.jobId, spec.conversation, offset),
    chart: offset => jobs.spectrogram(start.jobId, spec.conversation, offset), chartRenders: () => chartRenders };
}

test('an unpayable second picture page closes the cursor and settles the independent chart', async t => {
  const fixture = budgetedVisualFixture({}, true);
  const { jobs, jobId } = fixture;
  t.after(() => jobs.close());
  const encode = (data, images = []) => ({ content: [{ type: 'text', text: JSON.stringify(data) }, ...images] });
  const admit = (tool, data, images, offset) => jobs.admitDelivery(tool, jobId, spec.conversation,
    encode(data, images), { offset, generation: jobs.deliveryGeneration(jobId, spec.conversation) });
  assert.ok(!admit('start_video_frames', fixture.start).isError);
  const first = await fixture.read(0);
  const firstMessage = admit('get_video_frame_page', first.data, first.images, 0);
  const accepted = JSON.parse(firstMessage.content[0].text);
  assert.ok(accepted.nextOffset > 0);
  assert.ok(firstMessage.content.some(block => block.type === 'image'));
  const offset = accepted.nextOffset;
  const second = await fixture.read(offset);
  assert.ok(second.images?.length);
  // Stay within the wire byte limit, but exceed the remaining context at the admission boundary.
  const data = { ...second.data, padding: '字'.repeat(80_000) };
  assert.ok(Buffer.byteLength(JSON.stringify(encode(data, second.images))) < second.maxResponseBytes);
  const partial = JSON.parse(admit('get_video_frame_page', data, second.images, offset).content[0].text);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.reason, 'media_context_budget');
  assert.equal(partial.nextOffset, null);
  assert.equal(partial.framesReturned, accepted.framesReturned);
  assert.deepEqual(partial.deliveredCoverage, accepted.deliveredCoverage);
  const repeat = await fixture.read(offset);
  assert.equal((repeat.data ?? repeat).nextOffset, null);
  const chart = await fixture.chart(0);
  const delivered = admit('get_video_audio_spectrogram', chart.data, chart.images, 0);
  const spectrum = JSON.parse(delivered.content[0].text);
  if (spectrum.status === 'unavailable') {
    assert.equal(spectrum.reason, 'media_context_budget');
  } else {
    assert.equal(spectrum.status, 'completed');
    assert.ok(delivered.content.some(block => block.type === 'image'));
  }
});

test('pictures and spectrogram can exceed the retired byte total while respecting individual page limits', async t => {
  const legacyByteTotal = 30_000;
  const renderSpectrogram = async (_source, { pointCount }) => ({
    status: 'ok', mimeType: 'image/png', image: Buffer.alloc(40_000), ...spectrogramImageGeometry(pointCount),
  });
  const fixture = budgetedVisualFixture({ maxVisualBytes: legacyByteTotal, maxResponseBytes: 120_000 }, true,
    { renderSpectrogram });
  t.after(() => fixture.jobs.close());
  let bytes = 0;
  function inspectPage(page) {
    assert.ok(page.images?.length, page.data.reason);
    const response = { content: [{ type: 'text', text: JSON.stringify(page.data) }, ...page.images] };
    const responseBytes = Buffer.byteLength(JSON.stringify(response));
    assert.ok(responseBytes <= page.maxResponseBytes);
    bytes += responseBytes;
  }
  for (let offset = 0; offset !== null;) {
    const page = await fixture.read(offset);
    inspectPage(page);
    assert.equal(page.data.modeUsed, 'full');
    offset = page.data.nextOffset;
  }
  const chart = await fixture.chart(0);
  inspectPage(chart);
  assert.equal(chart.data.status, 'completed');
  assert.ok(bytes > legacyByteTotal);

  const smallerPage = budgetedVisualFixture({ maxResponseBytes: 45_000 }, true, { renderSpectrogram });
  t.after(() => smallerPage.jobs.close());
  const blocked = await smallerPage.chart(0);
  assert.equal(blocked.data.reason, 'spectrogram_response_budget');
  assert.equal(blocked.images, undefined);
});

test('the final picture page freezes the live chart cursor after interleaved delivery', async t => {
  const fixture = budgetedVisualFixture({}, true);
  t.after(() => fixture.jobs.close());
  const first = await fixture.read(0);
  assert.equal(first.data.spectrogramNextOffset, 0);
  const chart = await fixture.chart(0);
  assert.equal(chart.data.status, 'completed');
  assert.equal(chart.data.nextOffset, null);
  const pages = [first];
  while (pages.at(-1).data.nextOffset !== null) pages.push(await fixture.read(pages.at(-1).data.nextOffset));
  const last = pages.at(-1);
  assert.equal(last.data.status, 'completed');
  assert.equal(last.data.spectrogramNextOffset, null);
  assert.equal(last.data.frameMetadataBudget.estimatedMetadataUnits,
    pages.reduce((sum, page) => sum + estimateTranscriptTokens(page.data), 0));
  assert.deepEqual(await fixture.read(0), first);
  assert.deepEqual(await fixture.read(last.data.offset), last);
});

test('serialized page metadata above its reserve is charged before visual evidence is admitted', async t => {
  const full = budgetedVisualFixture({});
  t.after(() => full.jobs.close());
  const pages = [];
  for (let offset = 0; offset !== null;) {
    const { data } = await full.read(offset);
    pages.push(data);
    offset = data.nextOffset;
  }
  const complete = pages.at(-1);
  const { estimatedMetadataUnits, chargedMetadataUnits, releasedMetadataUnits, pictureContextUnits } = complete.frameMetadataBudget;
  assert.equal(complete.modeUsed, 'full');
  assert.equal(complete.frameMetadataBudget.reservedMetadataUnits, 0);
  assert.equal(chargedMetadataUnits, estimatedMetadataUnits);
  assert.equal(chargedMetadataUnits, pages.reduce((sum, page) => sum + estimateTranscriptTokens(page), 0));
  assert.equal(releasedMetadataUnits, 0);
  assert.equal(pictureContextUnits, complete.visualBudgetUsed.imageTokens + chargedMetadataUnits);

  const maxImageContextUnits = pictureContextUnits - 800;
  const constrained = budgetedVisualFixture({ maxImageContextUnits });
  t.after(() => constrained.jobs.close());
  const { data } = await constrained.read(0);
  assert.equal(data.status, 'completed', data.reason);
  assert.equal(data.modeUsed, 'compressed');
  assert.equal(data.intactCheck.reason, 'image_context_budget');
  assert.ok(data.frameMetadataBudget.pictureContextUnits <= maxImageContextUnits);
  assert.deepEqual(data.sheets[0].frameRanges, [[2000, 0, 48000]]);
  assert.ok(!Object.hasOwn(data.sheets[0], 'frameTimes'));
});

test('an inaccessible separate audio track keeps visual coverage and reports its real reason to each tool', async t => {
  for (const audioSourceFailure of ['auth_required', 'auth_expired', 'rate_limited']) {
    const jobs = createSmartFrameJobs({
      budget: defaultFrameBudget,
      prepare: async () => ({ status: 'ok', path: 'fixture', hasVideo: true, mediaType: 'video', audioSourceFailure }),
      probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
      plan: async () => ({ ...complete, modeUsed: 'full' }),
      decode: decodedSheet,
      transcribe: () => assert.fail('A blocked source audio track must not go to ASR'),
      inspectAudio: () => assert.fail('A blocked audio track must not be probed as digital silence'),
      analyzeAudio: () => assert.fail('A blocked source audio track must not go to DSP'),
      renderSpectrogram: () => assert.fail('A blocked source audio track must not generate a chart'),
    });
    t.after(() => jobs.close());
    const request = { ...spec, analysisScope: 'both', includeTranscript: true };
    const { data: start } = jobs.start(request);
    const page = await jobs.read(start.jobId, spec.conversation, 0);
    assert.equal(page.data.status, 'partial');
    assert.equal(page.data.coverage.complete, true);
    assert.equal(page.data.audioSourceStatus, 'unavailable');
    assert.equal(page.data.audioSourceFailure, audioSourceFailure);
    assert.equal(page.images.length, 1);
    const transcript = await jobs.transcript(start.jobId, spec.conversation, { offset: 0 });
    assert.equal(transcript.data.status, 'unavailable');
    assert.equal(transcript.data.reason, audioSourceFailure);
    const chart = await jobs.spectrogram(start.jobId, spec.conversation, 0);
    assert.equal(chart.data.reason, audioSourceFailure);
    assert.deepEqual(chart.data.audioAnalysis, { status: 'unavailable', reason: audioSourceFailure });
    assert.equal(chart.images, undefined);
    assert.notEqual(jobs.start(request).data.jobId, start.jobId, 'a later retry should attempt audio recovery');
  }
});

test('host payload fallback keeps chart and DSP and subtracts delivered picture tokens and pages', async t => {
  const fixture = budgetedVisualFixture({ maxVisualPages: 4 }, true);
  t.after(() => fixture.jobs.close());
  const { data: first } = await fixture.read(0);
  const { data: rejected } = await fixture.read(first.nextOffset);
  const chart = await fixture.chart(0);
  assert.equal(chart.data.audioAnalysis.status, 'ready');
  const chartRenders = fixture.chartRenders();
  const { data: fallback } = fixture.jobs.reportHostLimit(fixture.jobId, spec.conversation, rejected.offset);
  assert.equal(fallback.fallbackReason, 'host_payload_limit');
  assert.equal(fallback.budget.maxVisualPages, 3);
  const firstPageUnits = estimateTranscriptTokens(first) + first.sheets.reduce((sum, sheet) => sum + sheet.imageTokens, 0);
  assert.equal(fallback.budget.frameContextUnits, first.budget.frameContextUnits - firstPageUnits);
  assert.equal(fallback.budget.spectrogramContextUsed, first.budget.spectrogramContextUsed);
  assert.equal(fallback.budget.audioAnalysisTokens, first.budget.audioAnalysisTokens);
  const { data: page, images } = await fixture.read(0);
  assert.equal(page.modeUsed, 'keyframes');
  assert.equal(page.status, 'completed', page.reason);
  assert.equal(page.framesBeforeFallback, rejected.offset);
  assert.equal(page.spectrogramEnabled, true);
  assert.equal(images.length, 1);
  const actual = firstPageUnits + page.frameMetadataBudget.pictureContextUnits + page.budget.transcriptTokens +
    page.budget.spectrogramContextUsed + page.budget.audioAnalysisTokens + page.budget.noteTranscriptionContextLimit;
  assert.ok(actual <= page.budget.netMediaContextUnits);
  assert.deepEqual(await fixture.chart(0), chart);
  assert.equal(fixture.chartRenders(), chartRenders);

  const automatic = budgetedVisualFixture({}, true);
  t.after(() => automatic.jobs.close());
  const { data: automaticFirst } = await automatic.read(0);
  const { data: automaticRejected } = await automatic.read(automaticFirst.nextOffset);
  const afterLimit = automatic.jobs.reportHostLimit(automatic.jobId, spec.conversation, automaticRejected.offset);
  assert.equal(afterLimit.data.budget.maxVisualPages, automaticFirst.budget.maxVisualPages - 1);
});

test('host fallback keeps a chartless first audio page and preserves only accepted picture frames at early stop', async t => {
  const fixture = budgetedVisualFixture({ allowModelEarlyStop: true }, true, {
    renderSpectrogram: async () => ({ status: 'unavailable', reason: 'fixture_chart_unavailable' }),
  });
  t.after(() => fixture.jobs.close());
  const first = await fixture.read(0);
  const rejected = await fixture.read(first.data.nextOffset);
  const audio = await fixture.chart(0);
  assert.equal(audio.images, undefined);
  assert.equal(audio.data.audioAnalysis.status, 'ready');
  const { data: fallback } = fixture.jobs.reportHostLimit(fixture.jobId, spec.conversation, rejected.data.offset);
  assert.equal(fallback.nextOffset, 0);
  assert.equal(fallback.framesReturned, 0);
  assert.deepEqual(await fixture.chart(0), audio);
  const { data: stopped } = fixture.jobs.finish(fixture.jobId, spec.conversation, 'Seen enough.');
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.nextOffset, null);
  assert.equal(stopped.framesReturned, first.data.framesReturned);
  assert.equal(stopped.deliveredFrames, first.data.deliveredFrames);
  assert.deepEqual(stopped.deliveredCoverage.covered, first.data.deliveredCoverage.covered);
  assert.equal(stopped.deliveredCoverage.complete, false);
});

test('host fallback decoding failure reports partial delivery and keeps the chartless audio page', async t => {
  let failDecode = false;
  const fixture = budgetedVisualFixture({}, true, {
    renderSpectrogram: async () => ({ status: 'unavailable', reason: 'fixture_chart_unavailable' }),
    async *decode(_path, _directory, { layout, selectedFrameIndices }) {
      if (failDecode) throw new Error('Fallback decoder failed');
      const image = await sharp({ create: { width: layout.width, height: layout.height,
        channels: 3, background: '#555' } }).jpeg().toBuffer();
      const frameIndices = selectedFrameIndices ?? Array.from({ length: 48 }, (_, index) => index);
      for (let index = 0; index < frameIndices.length; index += layout.framesPerSheet) {
        yield { image, ...layout, frameTimes: frameIndices.slice(index, index + layout.framesPerSheet) };
      }
    },
  });
  t.after(() => fixture.jobs.close());
  const first = await fixture.read(0);
  const rejected = await fixture.read(first.data.nextOffset);
  const audio = await fixture.chart(0);
  assert.equal(audio.images, undefined);
  assert.equal(audio.data.audioAnalysis.status, 'ready');
  failDecode = true;
  fixture.jobs.reportHostLimit(fixture.jobId, spec.conversation, rejected.data.offset);
  const { data } = await fixture.read(0);
  assert.equal(data.status, 'partial');
  assert.equal(data.reason, 'frame_decode_failed');
  assert.equal(data.nextOffset, null);
  assert.equal(data.framesReturned, first.data.framesReturned);
  assert.deepEqual(data.deliveredCoverage.covered, first.data.deliveredCoverage.covered);
  assert.deepEqual(await fixture.chart(0), audio);
});

test('the default rejects model early stop without interrupting the pending source', async t => {
  const entered = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare(_job, _directory, signal) {
      entered.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { status: 'cancelled' };
    },
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start(spec);
  const signal = await entered.promise;
  assert.equal(start.allowModelEarlyStop, false);
  assert.deepEqual(jobs.finish(start.jobId, spec.conversation, 'Enough evidence'), {
    error: 'early_stop_disabled', nextOffset: 0,
  });
  assert.equal(signal.aborted, false);
  assert.equal(jobs.monitorJobs().length, 1);
});

test('enabled model early stop aborts background work and immediately clears the monitor entry', async t => {
  const entered = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, allowModelEarlyStop: true },
    async prepare(_job, _directory, signal) {
      entered.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      aborted.resolve();
      return { status: 'cancelled' };
    },
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, analysisScope: 'both' });
  await entered.promise;
  assert.equal(start.allowModelEarlyStop, true);
  assert.equal(jobs.monitorJobs().length, 1);
  assert.equal(jobs.finish(start.jobId, 'other conversation').error, 'unknown_job');
  const { data: stopped } = jobs.finish(start.jobId, spec.conversation, 'Enough evidence');
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stage, 'finished');
  assert.equal(stopped.earlyStopReason, 'Enough evidence');
  assert.equal(stopped.nextOffset, null);
  assert.equal(stopped.spectrogramNextOffset, null);
  assert.equal(stopped.framesReturned, 0);
  assert.deepEqual(stopped.deliveredCoverage.unprocessed, [{ startSeconds: 0, endSeconds: spec.durationSeconds }]);
  assert.deepEqual(jobs.monitorJobs(), []);
  await aborted.promise;
  assert.equal((await jobs.read(start.jobId, spec.conversation, 0)).data.status, 'stopped');
  assert.equal((await jobs.spectrogram(start.jobId, spec.conversation, 0)).data.status, 'stopped');
  assert.equal(jobs.finish(start.jobId, spec.conversation, 'different reason').data.earlyStopReason, 'Enough evidence');
});

test('stopping during staged chart rendering cannot install a picture page or restore running state', {
  timeout: 5_000,
}, async t => {
  const chartEntered = Promise.withResolvers();
  const releaseChart = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, allowModelEarlyStop: true },
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: true }),
    probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
    plan: async () => ({ ...complete, modeUsed: 'full' }),
    decode: decodedSheet,
    inspectAudio: async () => ({}),
    async renderSpectrogram(_source, _range, directory, signal) {
      chartEntered.resolve({ directory, signal });
      await releaseChart.promise;
      return { status: 'spectrogram_unavailable' };
    },
  });
  t.after(async () => { releaseChart.resolve(); await jobs.close(); });
  const { data: start } = jobs.start({ ...spec, analysisScope: 'both', deepAudioAnalysis: false });
  const pending = jobs.read(start.jobId, spec.conversation, 0);
  const { directory, signal } = await chartEntered.promise;
  assert.ok((await readdir(directory)).some(name => name.startsWith('visual-')));
  assert.equal(jobs.finish(start.jobId, spec.conversation).data.status, 'stopped');
  assert.equal(signal.aborted, true);
  releaseChart.resolve();
  const result = await pending;
  assert.equal(result.data.status, 'stopped');
  assert.equal(result.data.stage, 'finished');
  assert.equal(result.data.nextOffset, null);
  assert.equal(result.data.framesReturned, 0);
  assert.equal(result.images, undefined);
  assert.deepEqual(jobs.monitorJobs(), []);
  await jobs.close();
  await assert.rejects(access(directory), { code: 'ENOENT' });
});

test('an early stop at the end of a timed-out scan prevents a lower-source restart', {
  skip: process.platform !== 'win32',
}, async t => {
  const heights = [];
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, allowModelEarlyStop: true },
    async prepare({ maxHeight }) {
      heights.push(maxHeight);
      return { status: 'ok', path: 'fixture', sourceHeightUsed: 1080, availableResolutions: [1080, 480] };
    },
    probe: async () => metadata,
    async plan() {
      assert.equal(jobs.finish(jobId, spec.conversation).data.status, 'stopped');
      return { ...complete, fallbackReason: 'frame_scan_timeout' };
    },
  });
  t.after(() => jobs.close());
  const { data: { jobId } } = jobs.start({ ...spec, maxHeight: 1080 });
  const { data } = await jobs.read(jobId, spec.conversation, 0);
  assert.deepEqual(heights, [1080]);
  assert.equal(data.status, 'stopped');
  assert.equal(data.stage, 'finished');
  assert.equal(data.nextOffset, null);
});

test('local cancellation stays terminal when a pending audio analysis returns', { timeout: 5_000 }, async t => {
  const analysisEntered = Promise.withResolvers();
  const finishAnalysis = Promise.withResolvers();
  let chartRenders = 0;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', mediaType: 'audio', hasAudio: true }),
    inspectAudio: async () => ({}),
    async analyzeAudio(_source, { signal }) {
      analysisEntered.resolve(signal);
      await finishAnalysis.promise;
      return { status: 'ready', content: { kind: 'music' } };
    },
    renderSpectrogram: async () => { chartRenders++; },
  });
  t.after(async () => { finishAnalysis.resolve(); await jobs.close(); });
  const local = { localVideoId: 'fixture', conversation: spec.conversation, durationSeconds: 30, mediaType: 'audio' };
  const { data: { jobId } } = jobs.start(local);
  const signal = await analysisEntered.promise;
  const pending = jobs.spectrogram(jobId, local.conversation, 0);
  const cancelled = jobs.cancelLocal(jobId, local.conversation);
  assert.equal(signal.aborted, true);
  finishAnalysis.resolve();
  const { data } = await cancelled;
  assert.equal(data.status, 'cancelled');
  assert.equal(data.stage, 'finished');
  assert.equal(data.spectrogramNextOffset, null);
  assert.equal((await pending).data.status, 'cancelled');
  assert.equal(chartRenders, 0);
  assert.deepEqual(jobs.monitorJobs(), []);
});

test('early stop retains only the coverage actually delivered to the caller', async t => {
  const groups = Array.from({ length: 24 }, (_, index) => ({
    frameIndex: index, frameSeconds: index, startSeconds: index, endSeconds: index + 1,
  }));
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, allowModelEarlyStop: true, maxSheetsPerPage: 1 },
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: false }),
    probe: async () => ({ ...metadata, estimatedFrameCount: groups.length, durationSeconds: groups.length }),
    plan: async () => ({ ...complete, modeUsed: 'full', durationSeconds: groups.length, decodedThroughSeconds: groups.length,
      groups, retainedFrameCount: groups.length, outputFrameCount: groups.length, originalFrameCount: groups.length }),
    async *decode(_path, _directory, { layout }) {
      const image = await sharp({ create: { width: layout.width, height: layout.height,
        channels: 3, background: '#69696a' } }).jpeg().toBuffer();
      for (let index = 0; index < groups.length; index += layout.framesPerSheet) {
        yield { image, ...layout, frameTimes: groups.slice(index, index + layout.framesPerSheet).map(group => group.frameSeconds) };
      }
    },
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, durationSeconds: groups.length });
  const { data: first } = await jobs.read(start.jobId, spec.conversation, 0);
  assert.ok(first.nextOffset > 0 && first.nextOffset < groups.length);
  const { data: stopped } = jobs.finish(start.jobId, spec.conversation);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.plannedOutputFrameCount, groups.length);
  assert.equal(stopped.framesReturned, first.framesReturned);
  assert.deepEqual(stopped.deliveredCoverage, first.deliveredCoverage);
  assert.equal(stopped.deliveredCoverage.complete, false);
  assert.deepEqual(jobs.monitorJobs(), []);
});

test('explicit keyframes and shallow audio still deliver a chart and use their mode weight', async t => {
  let charts = 0;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: true }),
    probe: async () => metadata,
    plan: async () => complete,
    decode: decodedSheet,
    inspectAudio: async (_path, { detectMusic }) => {
      assert.equal(detectMusic, false);
      return {};
    },
    analyzeAudio: () => assert.fail('Shallow audio does not invoke DSP'),
    renderSpectrogram: async (_source, range) => {
      charts++;
      return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount) };
    },
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, analysisScope: 'both', requestedMode: 'keyframes', deepAudioAnalysis: false });
  const { data: picture } = await jobs.read(start.jobId, spec.conversation, 0);
  assert.equal(picture.modeUsed, 'keyframes');
  assert.equal(picture.spectrogramEnabled, true);
  const modeWeight = (0.85 * 0.55) / (0.85 * 0.55 + 0.15 * 0.70);
  assert.ok(Math.abs(picture.evidenceModeWeights.main - modeWeight) < 1e-9);
  const chart = await jobs.spectrogram(start.jobId, spec.conversation, 0);
  assert.equal(chart.images.length, 1);
  assert.equal(chart.data.audioAnalysis.reason, 'deep_audio_analysis_disabled');
  assert.equal(chart.data.noteTranscription, undefined);
  assert.ok(charts > 0);
});

test('one event-driven read waits 12 seconds for the page and preserves the evidence allowance', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const release = Promise.withResolvers();
  const preparing = Promise.withResolvers();
  let preparations = 0;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare() {
      preparations++;
      const latency = new Promise(resolve => setTimeout(resolve, 12_000));
      preparing.resolve();
      await Promise.race([latency, release.promise]);
      return { status: 'ok', path: 'fixture', hasVideo: true };
    },
    probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
    plan: async () => ({ ...complete, modeUsed: 'full' }),
    decode: decodedSheet,
  });
  t.after(async () => { release.resolve(); await jobs.close(); });
  const { data: start } = jobs.start(spec);
  const read = () => jobs.read(start.jobId, spec.conversation, 0);
  let resolved = false;
  const waiting = read().then(reply => {
    resolved = true;
    return reply;
  });
  await preparing.promise;
  t.mock.timers.tick(11_999);
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.equal(start.retryAfterSeconds, undefined);
  t.mock.timers.tick(1);
  const result = await waiting;
  const { data: delivered } = result;
  assert.equal(delivered.status, 'completed');
  assert.equal(preparations, 1);
  const controlUnits = estimateTranscriptTokens(start);
  assert.ok(controlUnits <= delivered.budget.lifecycleContextUnits);
  assert.ok(delivered.frameMetadataBudget.pictureContextUnits + controlUnits <= 61_000);
  assert.equal(delivered.budget.evidenceContextUnits + delivered.budget.lifecycleContextUnits, 61_000);
  assert.deepEqual(await read(), result);
});

test('an undersized net pool rejects startup before it runs a source worker', async t => {
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, contextTokens: 14_001 },
    prepare: () => assert.fail('An unbudgetable job must not start preparing a source'),
  });
  t.after(() => jobs.close());
  assert.deepEqual(jobs.start(spec), { error: 'media_context_budget' });
});

test('startup reserves a small control allowance and requires space for evidence', async t => {
  const uuid = 'abcd0000-abcd-4000-b000-abcdef123456';
  const random = t.mock.method(crypto, 'randomUUID', () => uuid);
  syncBuiltinESMExports();
  t.after(() => { random.mock.restore(); syncBuiltinESMExports(); });
  const scaffold = createSmartFrameJobs({ budget: defaultFrameBudget, modelDelivery: false,
    prepare: async () => ({ status: 'cancelled' }) });
  t.after(() => scaffold.close());
  const startupUnits = estimateTranscriptTokens(scaffold.start(spec).data);
  const contextTokens = defaultFrameBudget.textTokens + defaultFrameBudget.outputReserveTokens + Math.max(600, startupUnits + 240);
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, contextTokens },
    prepare: () => assert.fail('A job with no evidence space must not start'),
  });
  t.after(() => jobs.close());
  assert.deepEqual(jobs.start(spec), { error: 'media_context_budget' });
  const admitted = createSmartFrameJobs({ budget: { ...defaultFrameBudget, contextTokens: contextTokens + 1 },
    prepare: async () => ({ status: 'cancelled' }) });
  t.after(() => admitted.close());
  assert.equal(admitted.start(spec).data.status, 'preparing');
});

test('intact allocation recalculates chart demand after first-page audio metadata becomes available', async t => {
  const raw = { status: 'skipped', reason: 'fixture', summary: 'wide first page '.repeat(55) };
  const startedScan = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasVideo: true, hasAudio: true }),
    probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
    plan: async () => {
      startedScan.resolve();
      return { ...complete, modeUsed: 'full' };
    },
    decode: decodedSheet,
    inspectAudio: async () => ({}),
    analyzeAudio: async () => { await startedScan.promise; return raw; },
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, analysisScope: 'both' });
  const { data: picture } = await jobs.read(start.jobId, spec.conversation, 0);
  const expected = spectrogramContextDemand(resolveVideoFrameBudget(defaultFrameBudget, {
    durationSeconds: 30, spectrogram: true, spectrogramMetadataUnits: 512,
    spectrogramFirstPageMetadataUnits: estimateTranscriptTokens({ audioAnalysis: raw }),
  }));
  assert.equal(picture.intactCheck.accepted, true);
  assert.equal(picture.intactCheck.budget.spectrogramContextLimit, expected.desired);
  assert.equal((await jobs.spectrogram(start.jobId, spec.conversation, 0)).images.length, 1);
});

test('an explicit picture request rejects a downloaded audio-only source before invoking analysis', async t => {
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async job => {
      assert.equal(job.requestedAnalysisScope, 'video');
      return { status: 'ok', path: 'audio-only', mediaType: 'audio', hasVideo: false, hasAudio: true };
    },
    transcribe: () => assert.fail('This request has no selected audio evidence'),
    inspectAudio: () => assert.fail('This request has no selected audio evidence'),
    probe: () => assert.fail('The source has no picture'),
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ ...spec, mediaType: 'video', hasVideo: true, analysisScope: 'video' });
  const { data } = await jobs.read(start.jobId, spec.conversation, 0);
  assert.equal(data.status, 'failed');
  assert.equal(data.reason, 'analysis_scope_unavailable');
  assert.equal(data.analysisScope, 'video');
  assert.equal(data.framesReturned, 0);
});

test('cancelling while encoded pictures await the chart removes the staged visual state', async t => {
  const chartStarted = Promise.withResolvers();
  const releaseChart = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: true }),
    probe: async () => ({ ...metadata, estimatedFrameCount: 1 }),
    plan: async () => ({ ...complete, modeUsed: 'keyframes', scanComplete: false }),
    decode: decodedSheet,
    inspectAudio: async () => ({}),
    async renderSpectrogram() {
      chartStarted.resolve();
      await releaseChart.promise;
      return { status: 'unavailable', reason: 'fixture_chart_cancelled' };
    },
  });
  t.after(async () => { releaseChart.resolve(); await jobs.close(); });
  const { data: start } = jobs.start({ ...spec, url: undefined, localVideoId: 'local-cancel-fixture',
    requestedMode: 'keyframes', analysisScope: 'both', deepAudioAnalysis: false });
  await chartStarted.promise;
  const pending = jobs.cancelLocal(start.jobId, spec.conversation);
  const assertCancelled = ({ data }) => {
    assert.equal(data.status, 'cancelled');
    assert.equal(data.reason, undefined);
    assert.equal(data.framesReturned, 0);
    assert.equal(data.plannedOutputFrameCount, 0);
    assert.equal(data.encodedFrames, 0);
    assert.equal(data.visualBudgetUsed, undefined);
    assert.deepEqual(data.deliveredCoverage.covered, []);
  };
  assertCancelled(await jobs.read(start.jobId, spec.conversation, 0));
  releaseChart.resolve();
  assertCancelled(await pending);
  assertCancelled(await jobs.read(start.jobId, spec.conversation, 0));
});
