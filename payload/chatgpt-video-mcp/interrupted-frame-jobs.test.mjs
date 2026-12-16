import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { spectrogramImageGeometry } from './audio-spectrum.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';
import { createTranscriptDelivery } from './transcript-delivery.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';

const sharp = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url))('sharp');
const durationSeconds = 360;
const metadata = { estimatedFrameCount: 144, sourceWidth: 1280, sourceHeight: 720, durationSeconds };
const groups = Array.from({ length: metadata.estimatedFrameCount }, (_, frameIndex) => ({
  frameIndex, frameSeconds: frameIndex * 2.5, startSeconds: frameIndex * 2.5, endSeconds: (frameIndex + 1) * 2.5,
}));
const spec = { url: 'https://fixture.invalid/interruption', conversation: 'first-client',
  durationSeconds, analysisScope: 'video', requestedMode: 'all_frames', includeTranscript: true };
const spoken = { startSeconds: 4, endSeconds: 8, text: 'The opening speech was transcribed.' };

function frameFixture(t, { disconnect, continueDecoding, ...options } = {}) {
  const decoderWaiting = Promise.withResolvers();
  const decoderStopped = Promise.withResolvers();
  const sourceCleaned = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxSheetsPerPage: 1 },
    async prepare(job, directory) {
      const path = join(directory, job.url === spec.url ? 'original.mp4' : 'other.mp4');
      await writeFile(path, 'fixture original');
      return { status: 'ok', hasAudio: true, hasVideo: true, path, async cleanup() {
        await rm(path, { force: true });
        if (job.url === spec.url) sourceCleaned.resolve(path);
      } };
    },
    probe: async () => metadata,
    plan: async () => ({ ...metadata, groups, firstFrameSeconds: 0, decodedThroughSeconds: durationSeconds, scanComplete: true,
      originalFrameCount: groups.length, retainedFrameCount: groups.length, outputFrameCount: groups.length, modeUsed: 'full' }),
    transcribe: async () => ({ status: 'ready', segments: [spoken] }),
    async *decode(path, _directory, { layout, signal }) {
      const image = await sharp({ create: { width: 200, height: 120, channels: 3, background: '#69696a' } }).jpeg().toBuffer();
      try {
        const middle = groups.length / 2;
        for (let index = 0; index < middle; index += layout.framesPerSheet) {
          yield { image, ...layout,
            frameTimes: groups.slice(index, Math.min(middle, index + layout.framesPerSheet)).map(group => group.frameSeconds) };
        }
        if (path.endsWith('original.mp4')) decoderWaiting.resolve();
        if (disconnect) throw Object.assign(new Error('Fixture stopped mid-stream'), { code: disconnect });
        if (continueDecoding) {
          await continueDecoding;
          signal.throwIfAborted();
          for (let index = middle; index < groups.length; index += layout.framesPerSheet) {
            yield { image, ...layout, frameTimes: groups.slice(index, index + layout.framesPerSheet).map(group => group.frameSeconds) };
          }
          return;
        }
        if (!signal.aborted) await once(signal, 'abort');
        signal.throwIfAborted();
      } finally {
        if (path.endsWith('original.mp4')) decoderStopped.resolve();
      }
    },
    ...options,
  });
  t.after(() => jobs.close());
  return { jobs, decoderWaiting: decoderWaiting.promise, decoderStopped: decoderStopped.promise, sourceCleaned: sourceCleaned.promise };
}

function payload(result) {
  assert.ok(result.keyframes?.content?.length, JSON.stringify(result));
  return JSON.parse(result.keyframes.content[0].text);
}

for (const [code, reason] of [['ECONNRESET', 'upstream_disconnected'], ['ERR_IPC_CHANNEL_CLOSED', 'engine_disconnected']]) {
  test('returns three minutes of completed pictures and speech after ' + reason, { timeout: 6000 }, async t => {
    const { jobs, sourceCleaned } = frameFixture(t, { disconnect: code });
    const { data: { jobId } } = jobs.start(spec);
    const result = await jobs.read(jobId, spec.conversation, 0, { transport: 'http' });
    const data = payload(result);
    assert.equal(data.status, 'interrupted');
    assert.equal(data.disconnected, true);
    assert.equal(data.disconnectReason, reason);
    assert.equal(data.generatedPages, 6);
    assert.deepEqual(data.analyzedCoverage.covered, [{ startSeconds: 0, endSeconds: 180 }]);
    assert.deepEqual(data.deliveredCoverage.covered, data.analyzedCoverage.covered);
    assert.deepEqual(data.analyzedCoverage.unprocessed, [{ startSeconds: 180, endSeconds: 360 }]);
    assert.equal(data.transcript.segments[0].text, spoken.text);
    assert.equal(result.keyframes.content.filter(block => block.type === 'image').length, 6);
    await assert.rejects(access(await sourceCleaned), { code: 'ENOENT' });
  });
}

test('aborting a live HTTP read frees a slot and keeps only authorized, expiring evidence', { timeout: 6500 }, async t => {
  const fixture = frameFixture(t, { snapshotTtlMs: 300 });
  const { jobs } = fixture;
  const { data: started } = jobs.start(spec);
  const makeJob = index => jobs.start({ ...spec, url: spec.url + '/' + index });
  assert.ok(makeJob(2).data.jobId);
  assert.ok(makeJob(3).data.jobId);
  assert.equal(makeJob(4).error, 'busy');
  const controller = new AbortController();
  const reading = jobs.read(started.jobId, spec.conversation, 0, { transport: 'http', signal: controller.signal });
  await fixture.decoderWaiting;
  controller.abort();
  assert.equal(payload(await reading).disconnectReason, 'client_disconnected');
  await fixture.decoderStopped;
  await assert.rejects(access(await fixture.sourceCleaned), { code: 'ENOENT' });
  assert.ok(makeJob(4).data.jobId);
  assert.equal((await jobs.read(started.jobId, 'new-client', 0, { snapshotToken: 'wrong' })).error, 'unknown_job');
  const recovered = await jobs.read(started.jobId, 'new-client', 0, { snapshotToken: started.snapshotToken });
  assert.equal(payload(recovered).generatedPages, 6);
  assert.equal(payload(recovered).transcript.segments[0].text, spoken.text);
  await wait(Math.max(0, payload(recovered).snapshotExpiresAt - Date.now()) + 20);
  assert.equal((await jobs.read(started.jobId, 'new-client', 0, { snapshotToken: started.snapshotToken })).error, 'unknown_job');
});

test('stdio sends a progress checkpoint before a simulated gateway closes and preserves evidence on actual disconnect', { timeout: 6500 }, async t => {
  const { jobs, decoderWaiting, decoderStopped, sourceCleaned } = frameFixture(t, { gatewayWaitMs: 65, progressIntervalMs: 10 });
  const { data: { jobId } } = jobs.start(spec);
  await decoderWaiting;
  const progress = [];
  const simulatedGateway = Symbol('gateway-close');
  const response = await Promise.race([
    jobs.read(jobId, spec.conversation, 0, { transport: 'stdio', onProgress: event => progress.push(event) }),
    wait(650, simulatedGateway, { ref: false }),
  ]);
  assert.notEqual(response, simulatedGateway);
  const { data } = response;
  assert.equal(data.status, 'background_processing');
  assert.equal(data.reason, 'gateway_wait_limit');
  assert.equal(data.backgroundRunning, true);
  assert.equal(data.encodedFrames, groups.length / 2);
  assert.equal(data.retryAfterSeconds, undefined);
  assert.ok(progress.length > 0);
  assert.ok(progress.every((entry, index) => entry.progress === index + 1 && entry.message === 'encoding'));
  assert.equal(await Promise.race([decoderStopped.then(() => 'stopped'), wait(20, 'active')]), 'active');
  const controller = new AbortController();
  const subsequentRead = jobs.read(jobId, spec.conversation, 0, { transport: 'stdio', signal: controller.signal });
  controller.abort();
  const interrupted = payload(await subsequentRead);
  assert.equal(interrupted.disconnectReason, 'client_disconnected');
  assert.equal(interrupted.generatedPages, 6);
  await decoderStopped;
  await assert.rejects(access(await sourceCleaned), { code: 'ENOENT' });
});

test('a stdio checkpoint during source preparation is free and the same job completes', { timeout: 6500 }, async t => {
  const preparedFile = Promise.withResolvers();
  const releasePreparation = Promise.withResolvers();
  const receipts = [];
  let sourceSignal;
  const { jobs } = frameFixture(t, {
    gatewayWaitMs: 60, continueDecoding: Promise.resolve(),
    onDelivery: receipt => receipts.push(receipt),
    async prepare(_job, directory, signal) {
      sourceSignal = signal;
      const path = join(directory, 'original.mp4');
      await writeFile(path, 'fixture original');
      preparedFile.resolve(path);
      await releasePreparation.promise;
      signal.throwIfAborted();
      return { status: 'ok', mediaType: 'video', hasVideo: true, hasAudio: false, path };
    },
  });
  const tools = new Map();
  registerSmartFrameTools({ registerTool: (name, _config, handler) => tools.set(name, handler) }, {
    frameJobs: jobs, video: {
      useExtract: (url, run) => run({ canonical: url, platform: 'web' }),
      readMetadata: async () => ({ status: 'ok', duration: durationSeconds, hasVideo: true, hasAudio: false }),
    },
  });
  const call = async (name, args, transport = 'stdio') => {
    const reply = await tools.get(name)(args, { sessionId: spec.conversation, transport });
    return { data: JSON.parse(reply.content[0].text), images: reply.content.slice(1) };
  };
  const { data: start } = await call('start_video_frames', { url: spec.url, mode: 'all_frames',
    analysisScope: 'video', transcript: false, question: 'Inspect the fixture' });
  try {
    const path = await preparedFile.promise;
    const before = receipts.length;
    const checkpoint = await call('get_video_frame_page', { jobId: start.jobId, offset: 0 });
    assert.equal(checkpoint.data.status, 'background_processing');
    assert.equal(checkpoint.data.stage, 'source_preparation');
    assert.equal(checkpoint.data.backgroundRunning, true);
    assert.equal(checkpoint.images.length, 0);
    assert.equal(receipts.length, before);
    assert.equal(sourceSignal.aborted, false);
    await access(path);
    releasePreparation.resolve();
    let offset = 0, page;
    do {
      page = await call('get_video_frame_page', { jobId: start.jobId, offset }, 'http');
      assert.ok(page.images.length);
      offset = page.data.nextOffset;
    } while (offset !== null);
    assert.equal(page.data.status, 'completed');
    assert.equal(page.data.framesReturned, groups.length);
  } finally { releasePreparation.resolve(); }
});

test('speech waits through visual failure and settles quickly if source preparation never started speech', { timeout: 6500 }, async t => {
  const releaseSpeech = Promise.withResolvers();
  const speechStarted = Promise.withResolvers();
  const directory = await mkdtemp(join(tmpdir(), 'speech-after-picture-'));
  const jobs = createSmartFrameJobs({ budget: defaultFrameBudget,
    prepare: async ({ url }) => url.endsWith('/missing') ? { status: 'not_found' }
      : { status: 'ok', hasVideo: true, hasAudio: true, path: 'fixture' },
    probe: async () => { throw new Error('Fixture visual preflight failed'); },
    transcriptDelivery: createTranscriptDelivery({ archiveDirectory: directory }),
    transcribe: () => { speechStarted.resolve(); return releaseSpeech.promise; },
  });
  t.after(async () => {
    releaseSpeech.resolve({ status: 'unavailable' });
    await jobs.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const readSpeech = jobId => jobs.transcript(jobId, spec.conversation, { offset: 0, startSeconds: 0, endSeconds: 10 });
  const visual = jobs.start(spec).data.jobId;
  await speechStarted.promise;
  assert.equal((await jobs.read(visual, spec.conversation, 0)).data.reason, 'frame_preflight_failed');
  const pending = readSpeech(visual);
  assert.equal(await Promise.race([pending, wait(30, 'waiting')]), 'waiting');
  releaseSpeech.resolve({ status: 'ready', segments: [spoken] });
  const answer = await pending;
  assert.equal(answer.data.status, 'ready');
  assert.equal(answer.data.segments[0].text, spoken.text);
  const missing = jobs.start({ ...spec, url: spec.url + '/missing' }).data.jobId;
  const unavailable = await Promise.race([readSpeech(missing), wait(1500, null, { ref: false })]);
  assert.equal(unavailable?.data.status, 'unavailable');
});

test('retrying an offset delivered before disconnection never substitutes the initial snapshot packet', { timeout: 6500 }, async t => {
  const { jobs } = frameFixture(t, { continueDecoding: Promise.resolve() });
  const start = jobs.start({ ...spec, analysisScope: 'video', includeTranscript: false }).data;
  const pack = (data, images = []) => ({ content: [{ type: 'text', text: JSON.stringify(data) }, ...images] });
  jobs.admitDelivery('start_video_frames', start.jobId, spec.conversation, pack(start));
  const page = await jobs.read(start.jobId, spec.conversation, 0);
  const admitted = jobs.admitDelivery('get_video_frame_page', start.jobId, spec.conversation, pack(page.data, page.images), { offset: 0 });
  assert.ok(admitted.content.length > 1);
  assert.ok(jobs.onClientDisconnect(start.jobId, spec.conversation));
  const read = offset => jobs.read(start.jobId, 'reconnected', offset, { snapshotToken: start.snapshotToken });
  assert.deepEqual(await read(0), { error: 'already_delivered' });
  const initial = payload(await read(undefined));
  assert.ok(initial.picturePages.every(item => item.offset > 0));
  assert.deepEqual(await read(0), { error: 'already_delivered' });
});

test('an interrupted snapshot survives job-manager shutdown and expires on disk', { timeout: 6500 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'readonly-cache-'));
  const previous = process.env.VIDEO_ANALYSIS_CACHE_DIR;
  process.env.VIDEO_ANALYSIS_CACHE_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.VIDEO_ANALYSIS_CACHE_DIR;
    else process.env.VIDEO_ANALYSIS_CACHE_DIR = previous;
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });

  const fixture = frameFixture(t, { persistSnapshots: true, snapshotTtlMs: 850, disconnect: 'ECONNRESET' });
  const { data: started } = fixture.jobs.start(spec);
  const first = await fixture.jobs.read(started.jobId, spec.conversation, 0, { transport: 'http' });
  assert.equal(payload(first).generatedPages, 6);
  await fixture.jobs.close();
  const reopened = createSmartFrameJobs({ budget: defaultFrameBudget, persistSnapshots: true });
  t.after(() => reopened.close());
  const snapshotPath = join(directory, 'video-readonly-snapshots', started.jobId);
  await access(snapshotPath);
  const recovery = { snapshotToken: started.snapshotToken };
  assert.equal((await reopened.read(started.jobId, 'new-client', 0)).error, 'unknown_job');
  assert.equal((await reopened.read(started.jobId, 'new-client', 0, { snapshotToken: 'bad-token' })).error, 'unknown_job');
  assert.deepEqual(await reopened.read(started.jobId, 'new-client', 0, recovery), first);
  await wait(Math.max(0, payload(first).snapshotExpiresAt - Date.now()) + 75);
  assert.equal((await reopened.read(started.jobId, 'new-client', 0, recovery)).error, 'unknown_job');
  await assert.rejects(access(snapshotPath), { code: 'ENOENT' });
});

test('a spectrogram worker crash preserves its finished chart pages for an explicit read', { timeout: 6500 }, async t => {
  let rendered = 0;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', hasAudio: true, mediaType: 'audio', path: 'fixture' }),
    inspectAudio: async () => ({}),
    async renderSpectrogram(_source, range) {
      if (++rendered > 1) throw Object.assign(new Error('Fixture worker crashed'), { code: 'engine_disconnected' });
      const dimensions = spectrogramImageGeometry(range.pointCount);
      const image = await sharp({ create: { ...dimensions, channels: 3, background: '#202020' } }).png().toBuffer();
      return { status: 'ok', mimeType: 'image/png', image, ...dimensions };
    },
  });
  t.after(() => jobs.close());
  const { data: { jobId } } = jobs.start({ ...spec, durationSeconds: 690, mediaType: 'audio', analysisScope: 'audio',
    includeTranscript: false, deepAudioAnalysis: false });
  const result = await jobs.spectrogram(jobId, spec.conversation, 0, { transport: 'http' });
  const data = payload(result);
  assert.equal(data.disconnectReason, 'engine_disconnected');
  assert.deepEqual(data.remainingSpectrogramOffsets, [0]);
  const cached = await jobs.spectrogram(jobId, spec.conversation, 0);
  assert.equal(cached.keyframes.content[1]?.mimeType, 'image/png');
  assert.deepEqual(payload(cached).remainingSpectrogramOffsets, []);
});


