import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { registerEvidenceTools } from './tools/evidence-bridge.mjs';
import { publicVideo } from './tools/info-and-clip.mjs';
import { saveBrowserCookies } from './site-authorization.mjs';
import { failure, result } from './tools/tool-contract.mjs';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from './frame-evidence-output.mjs';
import { SEGMENT_RETRY_COOLDOWN_MS } from './segmented-jobs.mjs';
import { MAX_RESPONSE_BYTES } from './video-frame-budget.mjs';

const url = 'https://youtu.be/fixture1234';
const canonical = 'https://www.youtube.com/watch?v=fixture1234';
const body = response => JSON.parse(response.content[0].text);

const firstConversation = { _meta: { 'openai/session': 'test-first' } };
const otherConversation = { _meta: { 'openai/session': 'test-other' } };
const testImage = { type: 'image', mimeType: 'image/jpeg', data: 'abc' };

async function createFixtureWorkspace(t) {
  const base = await realpath(tmpdir());
  const workspace = await mkdtemp(join(base, 'video-evidence-bridge-test-'));
  const cookiesDirectory = join(workspace, 'cookies');
  const env = {
    TEMP: workspace, TMP: workspace, TMPDIR: workspace, VIDEO_ANALYSIS_CACHE_DIR: workspace,
    VIDEO_ANALYSIS_COOKIES_DIR: cookiesDirectory, VIDEO_ANALYSIS_COOKIES_FILE: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (dirname(await realpath(workspace)) === base) {
      await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  return { cookiesDirectory };
}

function clipWithSpeech(startSeconds, endSeconds) {
  return result({ transcriptStatus: 'ready', transcriptSource: 'fixture', frameTimes: [startSeconds],
    segments: [{ startSeconds, endSeconds, text: 'fixture speech' }],
  }, [testImage]);
}

function registerForTest(configuredUrl, {
  duration = 2,
  mediaType = 'video',
  extractClip = ({ startSeconds, endSeconds }) => clipWithSpeech(startSeconds, endSeconds),
  startUpstream = () => ({ structuredContent: { ok: true, job_id: 'test-job', status: 'queued' } }),
  reportAuthorizationRequired,
  completedClips = () => [],
  getFrameBudget,
} = {}) {
  const handlers = new Map();
  const requests = [];
  const segments = [];
  const server = { registerTool(name, _settings, handler) { handlers.set(name, handler); } };
  const video = {
    useExtract: (url, operation) => operation(publicVideo(url)),
    readMetadata: async () => ({ status: 'ok', title: 'Fixture', duration, mediaType }),
    completedClips,
    analyzeVideoClip: async ({ startSeconds, endSeconds }) => {
      segments.push([startSeconds, endSeconds]);
      return extractClip({ startSeconds, endSeconds });
    },
  };
  class StreamableHTTPClientTransport {
    constructor(endpoint) { this.endpoint = endpoint.href; }
  }
  class Client {
    connect(transport) { this.endpoint = transport.endpoint; }
    async callTool({ name, arguments: args }) {
      requests.push({ endpoint: this.endpoint, name, args });
      if (name === 'search_videos') {
        return { structuredContent: { ok: true, status: 'completed', results: [
          { availability: 'public', is_live: false, url, title: 'Fixture', channel: 'Fixture', duration_seconds: 2 },
          { availability: 'private', is_live: false },
        ] } };
      }
      return startUpstream(args);
    }
    close() {}
  }
  registerEvidenceTools(server, { configuredUrl, Client, StreamableHTTPClientTransport, video, getFrameBudget,
    reportAuthorizationRequired });
  return { handlers, requests, segments, call: async (name, args, extra = firstConversation) => body(await handlers.get(name)(args, extra)) };
}

async function waitForSegments(call, jobId) {
  const deadline = Date.now() + 2_500;
  for (;;) {
    const job = await call('get_video_evidence', { jobId });
    if (job.status !== 'queued' && job.status !== 'running') return job;
    assert.ok(Date.now() < deadline, 'segment processing did not complete');
    await wait(10);
  }
}

test('evidence bridge uses the default or configured service for search and analysis', async t => {
  await createFixtureWorkspace(t);
  for (const [configured, endpoint] of [
    [undefined, 'http://127.0.0.1:8787/mcp'],
    [' https://bridge.example/configured ', 'https://bridge.example/configured'],
  ]) {
    const { handlers, requests, call } = registerForTest(configured);
    assert.equal(handlers.size, 7);
    assert.deepEqual(await call('search_youtube_videos', { query: 'Fixture' }), {
      results: [{ url, title: 'Fixture', channel: 'Fixture', durationSeconds: 2 }],
    });
    assert.deepEqual(await call('start_video_evidence', { url, question: 'Fixture' }), {
      jobId: 'test-job', status: 'queued', retryAfterSeconds: 15,
    });
    assert.deepEqual(requests, [
      { endpoint, name: 'search_videos', args: { query: 'Fixture', platforms: ['youtube'], max_results: 6 } },
      { endpoint, name: 'start_video_analysis', args: { url: canonical, question: 'Fixture', depth: 'quick', max_frames: 8 } },
    ]);
  }
});

test('whole video evidence fits the serialized response limit, including cached replays', async t => {
  await createFixtureWorkspace(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let maxResponseBytes = 1_200_000;
  const report = {
    metadata: { title: 'Fixture', duration_seconds: 30 },
    relevant_transcript: [{ text: 'An excerpt' }], timeline: [{ text: '界'.repeat(30_000) }],
    frame_timestamps: [3, 12], ocr_cues: [],
  };
  const { handlers, call } = registerForTest(undefined, {
    getFrameBudget: () => ({ maxResponseBytes }),
    startUpstream: args => args.job_id
      ? { structuredContent: { ok: true, status: 'completed', evidence: report },
        content: [{ ...testImage, data: 'A'.repeat(1_666_668) }] }
      : { structuredContent: { ok: true, job_id: 'whole-test', status: 'queued' } },
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Fixture whole result' });
  t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  for (const cap of [1_200_000, 30_000]) {
    maxResponseBytes = cap;
    const response = await handlers.get('get_video_evidence')({ jobId }, firstConversation);
    assert.ok(Buffer.byteLength(JSON.stringify(response)) + FRAME_RESPONSE_ENVELOPE_BYTES <= cap);
    assert.equal(response.content.length, 1);
    assert.equal(body(response).status, 'completed');
    assert.equal(body(response).responseTruncated, true);
    assert.deepEqual(body(response).relevantTranscript, report.relevant_transcript);
    assert.deepEqual(body(response).timeline, cap === 30_000 ? [] : report.timeline);
  }
});

test('cached whole video evidence restores the original image and timeline when the response limit rises', async t => {
  await createFixtureWorkspace(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let maxResponseBytes = 30_000;
  const image = { ...testImage, data: 'A'.repeat(130_000) };
  const report = {
    metadata: { title: 'Fixture', duration_seconds: 30 },
    relevant_transcript: [{ text: 'An excerpt' }], timeline: [{ text: '界'.repeat(12_000) }],
    frame_timestamps: [3, 12], ocr_cues: [],
  };
  const { handlers, call, requests } = registerForTest(undefined, {
    getFrameBudget: () => ({ maxResponseBytes }),
    startUpstream: args => args.job_id
      ? { structuredContent: { ok: true, status: 'completed', evidence: report }, content: [image] }
      : { structuredContent: { ok: true, job_id: 'whole-test', status: 'queued' } },
  });
  const args = { url, question: 'Fixture with a larger cached result' };
  const { jobId } = await call('start_video_evidence', args);
  t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));

  const first = await handlers.get('get_video_evidence')({ jobId }, firstConversation);
  assert.equal(body(first).status, 'completed');
  assert.equal(body(first).responseTruncated, true);
  assert.equal(first.content.length, 1);
  assert.deepEqual(body(first).timeline, []);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) + FRAME_RESPONSE_ENVELOPE_BYTES <= maxResponseBytes);

  maxResponseBytes = 1_200_000;
  const restored = await handlers.get('get_video_evidence')({ jobId }, firstConversation);
  assert.equal(body(restored).jobId, jobId);
  assert.equal(body(restored).responseTruncated, undefined);
  assert.deepEqual(body(restored).timeline, report.timeline);
  assert.deepEqual(restored.content.slice(1), [image]);
  assert.ok(Buffer.byteLength(JSON.stringify(restored)) + FRAME_RESPONSE_ENVELOPE_BYTES <= maxResponseBytes);
  assert.deepEqual(await handlers.get('start_video_evidence')(args, firstConversation), restored);
  assert.deepEqual(requests.map(({ name }) => name), ['start_video_analysis', 'get_video_analysis']);
});

test('both video evidence tools route audio-only sources to full audio analysis before starting any job', async t => {
  await createFixtureWorkspace(t);
  const { handlers, requests, segments } = registerForTest(undefined, { duration: 300, mediaType: 'audio' });
  for (const [name, input] of [
    ['start_video_evidence', 'https://fixture.invalid/audio.wav'],
    ['start_youtube_evidence', url],
  ]) {
    const response = await handlers.get(name)({ url: input, question: 'Inspect the source' }, firstConversation);
    assert.equal(response.isError, true);
    assert.equal(body(response).status, 'audio_use_full_analysis');
    assert.match(body(response).message, /start_video_frames/);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(segments, []);
});

test('a terminal clip failure keeps previous evidence and marks the rest as unprocessed', async t => {
  await createFixtureWorkspace(t);
  for (const reason of ['audio_use_full_analysis', 'unsupported', 'not_found']) {
    const { call, segments } = registerForTest('disabled', {
      duration: 180,
      extractClip: ({ startSeconds, endSeconds }) => startSeconds === 0
        ? clipWithSpeech(startSeconds, endSeconds) : failure(reason, 'Fixture cannot read any later range.'),
    });
    const { jobId } = await call('start_video_evidence', { url, question: 'Read all available evidence' });
    const job = await waitForSegments(call, jobId);
    assert.equal(job.status, 'partial');
    assert.equal(job.processedThroughSeconds, 90);
    assert.deepEqual(job.unprocessed, { startSeconds: 90, endSeconds: 180, reason });
    assert.deepEqual(segments, [[0, 45], [45, 90]]);
    const page = await call('get_video_segment_results', { jobId, offset: 0, limit: 4 });
    assert.equal(page.nextOffset, null);
    assert.deepEqual(page.segments.map(segment => segment.status), ['completed', 'failed']);
    assert.equal(page.segments[1].reason, reason);
  }
});

test('a range-specific timeout lets segmented evidence cover the later ranges', async t => {
  await createFixtureWorkspace(t);
  const { call, segments } = registerForTest('disabled', {
    duration: 95,
    extractClip: ({ startSeconds, endSeconds }) => startSeconds === 45
      ? failure('range_timeout', 'Fixture range timed out.') : clipWithSpeech(startSeconds, endSeconds),
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Inspect the source' });
  const job = await waitForSegments(call, jobId);
  assert.equal(job.status, 'partial');
  assert.equal(job.processedThroughSeconds, 95);
  assert.equal(job.unprocessed, undefined);
  assert.deepEqual(segments, [[0, 45], [45, 90], [90, 95]]);
  const page = await call('get_video_segment_results', { jobId, offset: 0, limit: 4 });
  assert.deepEqual(page.segments.map(segment => segment.status), ['completed', 'failed', 'completed']);
  assert.equal(page.segments[1].reason, 'range_timeout');
});

test('segment pages fit the actual UTF-8 response with protocol room, then continue at the missing row', async t => {
  await createFixtureWorkspace(t);
  const frame = { ...testImage, data: 'abcd'.repeat(149_950) };
  const fixtureSpeech = '较长的转写内容'.repeat(54);
  const { handlers, call } = registerForTest('disabled', {
    duration: 135,
    extractClip: ({ startSeconds, endSeconds }) => result({ transcriptStatus: 'ready', frameTimes: [startSeconds],
      segments: [{ startSeconds, endSeconds, text: fixtureSpeech }],
    }, [frame]),
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Read the bounded evidence pages' });
  assert.equal((await waitForSegments(call, jobId)).status, 'completed');
  const pages = handlers.get('get_video_segment_results');
  for (const offset of [0, 1, 2]) {
    const reply = await pages({ jobId, offset, limit: 3 }, firstConversation);
    assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES <= MAX_RESPONSE_BYTES);
    assert.equal(reply.content.length, 2);
    const page = body(reply);
    assert.equal(page.nextOffset, offset === 2 ? null : offset + 1);
    assert.equal(page.availableSegments, 3);
    assert.deepEqual(page.segments.map(({ startSeconds, imageIndex }) => [startSeconds, imageIndex]), [[offset * 45, 0]]);
    assert.equal(page.segments[0].segments[0].text, fixtureSpeech);
  }
});

test('an individually oversized legacy row reports the omitted image and advances without dropping speech', async t => {
  await createFixtureWorkspace(t);
  const { handlers, call } = registerForTest('disabled', {
    duration: 46,
    extractClip: ({ startSeconds, endSeconds }) => startSeconds === 0
      ? result({ transcriptStatus: 'ready', frameTimes: [0], segments: [{ startSeconds, endSeconds, text: 'keep me' }] },
        [{ ...testImage, data: 'abcd'.repeat(300_000) }])
      : clipWithSpeech(startSeconds, endSeconds),
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Read without oversized responses' });
  await waitForSegments(call, jobId);
  const reply = await handlers.get('get_video_segment_results')({ jobId, offset: 0, limit: 3 }, firstConversation);
  const data = body(reply);
  assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES <= MAX_RESPONSE_BYTES);
  assert.equal(data.nextOffset, 1);
  assert.equal(reply.content.length, 1);
  assert.equal(data.segments[0].status, 'partial');
  assert.equal(data.segments[0].imageOmittedReason, 'tool_response_budget');
  assert.deepEqual(data.segments[0].frameTimes, []);
  assert.equal(data.segments[0].segments[0].text, 'keep me');
});

test('configured response bytes include the envelope on each segment page and preserve replays', async t => {
  await createFixtureWorkspace(t);
  let maxResponseBytes = MAX_RESPONSE_BYTES;
  const frame = { ...testImage, data: 'abcd'.repeat(3_725) };
  const { handlers, call, segments } = registerForTest('disabled', {
    duration: 135,
    getFrameBudget: () => ({ maxResponseBytes }),
    extractClip: ({ startSeconds, endSeconds }) => result({ transcriptStatus: 'ready', frameTimes: [startSeconds],
      segments: [{ startSeconds, endSeconds, text: '回放' }],
    }, [frame]),
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Read with the configured page limit' });
  assert.equal((await waitForSegments(call, jobId)).status, 'completed');
  const page = (offset, limit) => handlers.get('get_video_segment_results')({ jobId, offset, limit }, firstConversation);
  const twoRows = await page(0, 2);
  const bodyBytes = Buffer.byteLength(JSON.stringify(twoRows), 'utf8');
  assert.equal(body(twoRows).segments.length, 2);
  assert.ok(bodyBytes >= 30_000);
  maxResponseBytes = bodyBytes + FRAME_RESPONSE_ENVELOPE_BYTES - 1;
  assert.equal(body(await page(0, 3)).nextOffset, 1);
  maxResponseBytes = bodyBytes + FRAME_RESPONSE_ENVELOPE_BYTES;
  assert.deepEqual(await page(0, 3), twoRows);

  maxResponseBytes = 30_000;
  for (const offset of [0, 1, 2]) {
    const reply = await page(offset, 3);
    assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') + FRAME_RESPONSE_ENVELOPE_BYTES <= maxResponseBytes);
    assert.equal(reply.content.length, 2);
    const data = body(reply);
    assert.equal(data.nextOffset, offset === 2 ? null : offset + 1);
    assert.deepEqual(data.segments.map(row => row.startSeconds), [offset * 45]);
    assert.deepEqual(await page(offset, 3), reply);
  }
  assert.deepEqual(segments, [[0, 45], [45, 90], [90, 135]]);
});

test('an overlapping clip with no surviving evidence does not skip fresh extraction for its uncovered tail', async t => {
  await createFixtureWorkspace(t);
  const { call, segments } = registerForTest('disabled', {
    duration: 70,
    completedClips: () => [
      { spec: { startSeconds: 0, endSeconds: 30 }, response: clipWithSpeech(0, 30) },
      { spec: { startSeconds: 25, endSeconds: 70 }, response: clipWithSpeech(25, 30) },
    ],
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Cover the actual evidence gaps' });
  assert.equal((await waitForSegments(call, jobId)).status, 'completed');
  assert.deepEqual(segments, [[30, 70]]);
  const page = await call('get_video_segment_results', { jobId, offset: 0, limit: 3 });
  assert.deepEqual(page.segments.map(row => [row.startSeconds, row.endSeconds, row.reused, row.frameTimes[0]]),
    [[0, 30, true, 0], [30, 70, false, 30]]);
});

test('a rate-limited segmented job is reused during cooldown but its historical ID survives a fresh retry', async t => {
  await createFixtureWorkspace(t);
  const startedAt = Date.now();
  let now = startedAt;
  t.mock.method(Date, 'now', () => now);
  let rateLimited = true;
  const { call, segments } = registerForTest('disabled', {
    duration: 170,
    extractClip: ({ startSeconds, endSeconds }) => rateLimited
      ? failure('rate_limited', 'Fixture limit.') : clipWithSpeech(startSeconds, endSeconds),
  });
  const request = { url, question: 'Retry after the upstream recovers' };
  const start = () => call('start_video_evidence', request);
  const first = await start();
  const blocked = await waitForSegments(call, first.jobId);
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.unprocessed.reason, 'rate_limited');
  assert.equal(segments.length, 1);
  rateLimited = false;
  now = startedAt + SEGMENT_RETRY_COOLDOWN_MS - 1;
  assert.equal((await start()).jobId, first.jobId);
  assert.equal(segments.length, 1);
  now += 1;
  const replacement = await start();
  assert.notEqual(replacement.jobId, first.jobId);
  assert.equal((await waitForSegments(call, replacement.jobId)).status, 'completed');
  assert.equal((await start()).jobId, replacement.jobId);
  assert.equal((await call('get_video_evidence', { jobId: first.jobId })).status, 'failed');
  assert.deepEqual(segments, [[0, 45], [0, 45], [45, 90], [90, 135], [135, 170]]);
});

test('disabled and empty evidence URLs omit both search tools and use local segmented evidence', async t => {
  await createFixtureWorkspace(t);

  for (const configured of ['', ' disabled ']) {
    const { handlers, requests, segments, call } = registerForTest(configured);
    assert.equal(handlers.size, 5);
    assert.equal(handlers.has('search_public_videos'), false);
    assert.equal(handlers.has('search_youtube_videos'), false);
    const { jobId, mode, wholeFailure } = await call('start_video_evidence', { url, question: 'Fixture' });
    assert.equal(mode, 'segmented');
    assert.deepEqual(wholeFailure, { reason: 'whole_video_service_unavailable' });
    assert.equal((await call('start_youtube_evidence', { url, question: 'Fixture' })).jobId, jobId);
    const different = await call('start_youtube_evidence', { url, question: 'Another question' });
    assert.notEqual(different.jobId, jobId);
    assert.equal((await waitForSegments(call, jobId)).status, 'completed');
    assert.equal((await waitForSegments(call, different.jobId)).status, 'completed');
    assert.deepEqual(segments, [[0, 2], [0, 2]]);
    const page = await call('get_video_segment_results', { jobId, offset: 0, limit: 3 });
    assert.deepEqual(page.segments.map(segment => [segment.startSeconds, segment.endSeconds]), [[0, 2]]);
    assert.equal(page.nextOffset, null);
    assert.deepEqual(requests, []);
  }
});

test('an active segmented job provides a polling cursor and preserves the missing transcript status', { timeout: 10_000 }, async t => {
  await createFixtureWorkspace(t);
  const second = Promise.withResolvers();
  const mayFinish = Promise.withResolvers();
  const { call } = registerForTest('disabled', {
    duration: 100,
    async extractClip({ startSeconds, endSeconds }) {
      if (startSeconds === 45) {
        second.resolve();
        await mayFinish.promise;
        return result({ frameTimes: [startSeconds], transcriptSource: 'fixture',
          transcriptStatus: 'ready', transcript: { deliveryReason: 'transcript_budget' },
        }, [testImage]);
      }
      if (startSeconds === 90) return clipWithSpeech(startSeconds, endSeconds);
      return result({ frameTimes: [startSeconds], transcriptSource: 'fixture',
        transcriptStatus: 'unavailable', transcript: { reason: 'no_transcribed_speech' },
      }, [testImage]);
    },
  });
  const { jobId } = await call('start_video_evidence', { url, question: 'Inspect both segments' });
  try {
    await second.promise;
    const page = await call('get_video_segment_results', { jobId, offset: 0, limit: 2 });
    assert.equal(page.status, 'running');
    assert.equal(page.nextOffset, 1);
    assert.equal(page.retryAfterSeconds, 15);
    assert.equal(page.segments[0].status, 'partial');
    assert.equal(page.segments[0].transcriptStatus, 'unavailable');
    assert.equal(page.segments[0].transcriptReason, 'no_transcribed_speech');
    const waiting = await call('get_video_segment_results', { jobId, offset: 1, limit: 2 });
    assert.deepEqual(waiting.segments, []);
    assert.equal(waiting.nextOffset, 1);
    assert.equal(waiting.retryAfterSeconds, 15);
    assert.equal((await call('get_video_segment_results', { jobId, offset: 0, limit: 2 }, otherConversation)).status, 'unknown_job');
    assert.equal((await call('get_youtube_evidence', { jobId }, otherConversation)).status, 'unknown_job');
  } finally {
    mayFinish.resolve();
    assert.equal((await waitForSegments(call, jobId)).status, 'partial');
  }
  const last = await call('get_video_segment_results', { jobId, offset: 1, limit: 2 });
  assert.equal(last.nextOffset, null);
  assert.equal(last.retryAfterSeconds, undefined);
  assert.equal(last.segments[0].status, 'partial');
  assert.equal(last.segments[0].transcriptStatus, 'ready');
  assert.equal(last.segments[0].transcriptReason, 'transcript_budget');
  assert.equal(last.segments[1].status, 'completed');
  assert.equal(last.segments[1].transcriptStatus, 'ready');
});

test('a changed question starts its own upstream evidence job and lookups stay in the owning conversation', async t => {
  await createFixtureWorkspace(t);
  const { call, requests } = registerForTest(undefined);
  const first = await call('start_video_evidence', { url, question: 'First topic' });
  const again = await call('start_video_evidence', { url, question: 'First topic' });
  const second = await call('start_video_evidence', { url, question: 'Different topic' });
  assert.equal(again.jobId, first.jobId);
  assert.notEqual(second.jobId, first.jobId);
  assert.deepEqual(requests.map(request => request.args.question), ['First topic', 'Different topic']);
  assert.equal((await call('get_video_evidence', { jobId: first.jobId })).status, 'queued');
  assert.equal((await call('get_video_evidence', { jobId: first.jobId }, otherConversation)).status, 'unknown_job');
});

test('saving site authorization invalidates old failed segmented evidence without queuing repeated blocked clips', {
  skip: process.platform !== 'win32',
}, async t => {
  const { cookiesDirectory } = await createFixtureWorkspace(t);
  const siteUrl = 'https://fixture.invalid/video';
  const request = { url: siteUrl, question: 'Read the whole video' };
  let saved = false;
  const { call, segments } = registerForTest('disabled', {
    duration: 100,
    extractClip: ({ startSeconds, endSeconds }) => saved
      ? clipWithSpeech(startSeconds, endSeconds) : failure('auth_expired', 'Fixture needs authorization.'),
  });
  const first = await call('start_video_evidence', request);
  const blocked = await waitForSegments(call, first.jobId);
  assert.equal(blocked.status, 'failed');
  assert.deepEqual(blocked.unprocessed, { startSeconds: 45, endSeconds: 100, reason: 'auth_expired' });
  assert.deepEqual(segments, [[0, 45]]);
  assert.equal((await call('start_video_evidence', request)).jobId, first.jobId);
  await saveBrowserCookies('fixture.invalid', [
    { domain: 'fixture.invalid', path: '/', name: 'fixture', value: 'authorized-test', secure: true },
  ], cookiesDirectory);
  saved = true;
  const replacement = await call('start_video_evidence', request);
  assert.notEqual(replacement.jobId, first.jobId);
  assert.equal((await waitForSegments(call, replacement.jobId)).status, 'completed');
  assert.deepEqual(segments, [[0, 45], [0, 45], [45, 90], [90, 100]]);
});

test('a whole-evidence authorization rejection reports the block without starting clip extraction', async t => {
  await createFixtureWorkspace(t);
  const authorizationNotices = [];
  const { call, segments } = registerForTest(undefined, {
    startUpstream: () => ({ structuredContent: { ok: false, status: 'failed', error_code: 'auth_required' } }),
    reportAuthorizationRequired: (...args) => authorizationNotices.push(args),
  });
  const started = await call('start_video_evidence', { url, question: 'Read the whole video' });
  assert.equal(started.status, 'failed');
  assert.equal(started.mode, 'segmented');
  assert.deepEqual(started.wholeFailure, { reason: 'auth_required' });
  assert.deepEqual(started.unprocessed, { startSeconds: 0, endSeconds: 2, reason: 'auth_required' });
  assert.deepEqual(authorizationNotices, [[url, canonical]]);
  assert.deepEqual(segments, []);
});
