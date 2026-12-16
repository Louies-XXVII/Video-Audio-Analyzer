// From chatgpt-video-mcp with the matching sibling video-extract-mcp-0.16.2
// and its installed sharp/zod dependencies, run with Node 25:
// node --test --test-isolation=none <path-to-this-file>
// Or set VIDEOMCP_SOURCE to the absolute chatgpt-video-mcp directory.
// No network, external services, real media, or account profile required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const source = resolve(process.env.VIDEOMCP_SOURCE ?? process.cwd());
const load = name => import(pathToFileURL(join(source, name)));
const { createSmartFrameJobs } = await load('smart-frame-jobs.mjs');
const { registerSmartFrameTools } = await load('tools/smart-frames.mjs');
const { defaultFrameBudget } = await load('video-frame-budget.mjs');
const sharp = createRequire(join(source, '../video-extract-mcp-0.16.2/package.json'))('sharp');
const conversation = 'test-session';
const spec = { url: 'https://fixture.invalid/test', conversation, durationSeconds: 360,
  analysisScope: 'video', requestedMode: 'all_frames', includeTranscript: false };

async function isolate(t) {
  const folder = await mkdtemp(join(tmpdir(), 'mcp-review-'));
  const names = ['TEMP', 'TMP', 'TMPDIR', 'VIDEO_ANALYSIS_CACHE_DIR', 'VIDEO_MCP_STATE_DIR'];
  const saved = names.map(name => [name, process.env[name]]);
  for (const name of names) process.env[name] = folder;
  t.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(folder, { recursive: true, force: true, maxRetries: 4 });
  });
}

test('completed keyframe fallbacks without a chart or DSP must release all three slots', async t => {
  await isolate(t);
  const metadata = { estimatedFrameCount: 9000, sourceWidth: 1080, sourceHeight: 1920, durationSeconds: 30 };
  const group = { frameIndex: 0, frameSeconds: 0, startSeconds: 0, endSeconds: 30 };
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasVideo: true, hasAudio: true, sourceHeightUsed: 1080 }),
    probe: async () => metadata, inspectAudio: async () => ({}), analyzeAudio: async () => ({ status: 'ready' }),
    async plan({ onNativePlan }) {
      await onNativePlan({ durationSeconds: 30, originalFrameCount: 9000, nativeRetainedFrameCount: 1,
        timeFloorRetainedFrameCount: 1, nativeChangeRatio: 0.1 });
      return { ...metadata, originalFrameCount: 9000, retainedFrameCount: 1, outputFrameCount: 1,
        scanComplete: true, firstFrameSeconds: 0, decodedThroughSeconds: 30, groups: [group], modeUsed: 'compressed',
        keyframes: { groups: [group] }, sampling: { strategy: 'native', sampledFrameCount: 9000 },
        fallbackReason: 'image_context_budget' };
    },
    async *decode(_path, _directory, { layout }) {
      const image = await sharp({ create: { width: layout.width, height: layout.height,
        channels: 3, background: '#69696a' } }).jpeg().toBuffer();
      yield { ...layout, image, frameTimes: [0] };
    },
  });
  const tools = new Map();
  registerSmartFrameTools({ registerTool: (name, _cfg, handler) => tools.set(name, handler) }, {
    frameJobs: jobs, video: { useExtract: async (url, fn) => fn({ canonical: url }),
      readMetadata: async () => ({ status: 'ok', duration: 30, hasAudio: true, hasVideo: true }) },
  });
  const call = async (name, args) => {
    const reply = await tools.get(name)(args, { sessionId: conversation, transport: 'http' });
    return JSON.parse(reply.content[0].text);
  };
  const start = i => call('start_video_frames', { url: spec.url + i, question: 'inspect', analysisScope: 'both',
    deepAudioAnalysis: false, transcript: false, mode: 'all_frames' });
  try {
    for (let i = 0; i < 3; i++) {
      const { jobId } = await start(i);
      const data = await call('get_video_frame_page', { jobId, offset: 0 });
      assert.equal(data.status, 'completed');
      assert.equal(data.spectrogramDisabledReason, 'keyframe_fallback');
      assert.equal(data.nextOffset, null);
      if (data.spectrogramNextOffset === 0) await call('get_video_audio_spectrogram', {jobId, offset: 0});
    }
    t.diagnostic('Monitor stages after all advertised pages: ' + jobs.monitorJobs().map(j => j.stage));
    assert.notEqual((await start(3)).status, 'busy');
  } finally { await jobs.close(); }
});

function frames(image, options = {}, disconnect = false) {
  const metadata = { estimatedFrameCount: 144, sourceWidth: 1280, sourceHeight: 720, durationSeconds: 360 };
  const groups = Array.from({ length: 144 }, (_, i) => ({
    frameIndex: i, frameSeconds: i * 2.5, startSeconds: i * 2.5, endSeconds: (i + 1) * 2.5,
  }));
  return createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxSheetsPerPage: 1 },
    prepare: async () => ({ status: 'ok', path: 'fixture', hasVideo: true, hasAudio: true }),
    probe: async () => metadata,
    plan: async () => ({ ...metadata, groups, firstFrameSeconds: 0, decodedThroughSeconds: 360, scanComplete: true,
      originalFrameCount: groups.length, retainedFrameCount: groups.length, outputFrameCount: groups.length, modeUsed: 'full' }),
    async *decode(_path, _directory, { layout }) {
      for (let i = 0; i < groups.length; i += layout.framesPerSheet) {
        if (disconnect && i === 72) throw Object.assign(new Error('test reset'), { code: 'ECONNRESET' });
        yield { image, ...layout, frameTimes: groups.slice(i, i + layout.framesPerSheet).map(g => g.frameSeconds) };
      }
    },
    ...options,
  });
}

test('cancelling after interruption must not strand the snapshot in the manager past its TTL', async t => {
  await isolate(t);
  const image = await sharp({ create: { width: 200, height: 120, channels: 3, background: '#69696a' } }).jpeg().toBuffer();
  const pack = (data, images = []) => ({ content: [{ type: 'text', text: JSON.stringify(data) }, ...images] });
  for (const cancel of [false, true]) {
    const jobs = frames(image, { snapshotTtlMs: 450, persistSnapshots: true });
    try {
      const start = jobs.start(spec).data;
      const { jobId } = start;
      jobs.admitDelivery('start_video_frames', jobId, conversation, pack(start));
      const page = await jobs.read(jobId, conversation, 0);
      jobs.admitDelivery('get_video_frame_page', jobId, conversation, pack(page.data, page.images), { offset: 0 });
      assert.ok(jobs.onClientDisconnect(jobId, conversation));
      const initial = await jobs.read(jobId, conversation);
      const expiry = JSON.parse(initial.keyframes.content[0].text).snapshotExpiresAt;
      if (cancel) await jobs.cancel(jobId, conversation);
      await wait(Math.max(0, expiry - Date.now()) + 120);
      assert.equal((await jobs.read(jobId, conversation)).error, 'unknown_job');
      t.diagnostic('cancel=' + cancel + ', cached images=' + (initial.keyframes.content.length - 1)
        + ', generation after expiry=' + jobs.deliveryGeneration(jobId, conversation));
      assert.equal(jobs.deliveryGeneration(jobId, conversation), undefined);
    } finally { await jobs.close(); }
  }
});

test('a recoverable 1.7 MB picture page should not vanish under a 4 MB model budget', async t => {
  await isolate(t);
  let n = 173;
  const raw = Buffer.alloc(800 * 500 * 3);
  for (let i = 0; i < raw.length; i++) {
    n = (Math.imul(1664525, n) + 1013904223) >>> 0;
    raw[i] = n >>> 24;
  }
  const image = await sharp(raw, { raw: { width: 800, height: 500, channels: 3 } }).jpeg({ quality: 70 }).toBuffer();
  const budget = { ...defaultFrameBudget, maxSheetsPerPage: 6, modelProfile: 'anthropic', maxResponseBytes: 4_000_000 };
  for (const disconnect of [false, true]) {
    const jobs = frames(image, { budget }, disconnect);
    try {
      const { jobId } = jobs.start(spec).data;
      const page = await jobs.read(jobId, conversation, 0);
      if (!disconnect) {
        const bytes = Buffer.byteLength(JSON.stringify(page));
        t.diagnostic('Normal page bytes=' + bytes + ', profile cap=' + page.data.budget.maxResponseBytes);
        assert.ok(bytes > 1_200_000 && bytes < budget.maxResponseBytes);
        assert.equal(page.images.length, 6);
      } else {
        const data = JSON.parse(page.keyframes.content[0].text);
        assert.equal(data.generatedPages, 1);
        t.diagnostic('Recovery omittedBudgetOffsets=' + JSON.stringify(data.omittedBudgetOffsets));
        assert.ok(page.keyframes.content.length > 1 || data.remainingCachedOffsets.includes(0));
      }
    } finally { await jobs.close(); }
  }
});
