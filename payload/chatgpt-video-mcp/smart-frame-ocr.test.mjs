import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ocrFrameFilename } from './frame-sheet-decoder.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');
const conversation = 'ocr-test-owner';
const durationSeconds = 48;
const groups = Array.from({ length: durationSeconds }, (_, frameIndex) => ({
  frameIndex, frameSeconds: frameIndex, startSeconds: frameIndex, endSeconds: frameIndex + 1,
}));
const representatives = [
  { ...groups[2], startSeconds: 0, endSeconds: 5 },
  { ...groups[7], startSeconds: 5, endSeconds: durationSeconds },
];
const metadata = { estimatedFrameCount: groups.length, sourceWidth: 1920, sourceHeight: 1080, durationSeconds };
const evidence = (itemId, ptsMs, text) => ({ itemId, ptsMs, startMs: ptsMs, endMs: ptsMs + 1, text });

function fixture(t, items, customBudget, {
  rejectPictures = false, omitOcrFrames = false, afterAnalyze, coverageReport, onDelivery,
} = {}) {
  const calls = { available: 0, analyze: 0, captures: 0 };
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxSheetsPerPage: 1, ...customBudget },
    onDelivery,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasVideo: true, hasAudio: false, mediaType: 'video' }),
    probe: async () => metadata,
    plan: async ({ fullOnly }) => ({
      ...metadata, scanComplete: true, originalFrameCount: groups.length, firstFrameSeconds: 0,
      groups: fullOnly ? groups : representatives, retainedFrameCount: fullOnly ? groups.length : representatives.length,
      outputFrameCount: fullOnly ? groups.length : representatives.length,
      decodedThroughSeconds: durationSeconds, keyframes: { groups: representatives },
      modeUsed: fullOnly ? 'full' : 'compressed',
    }),
    async *decode(_path, _directory, { layout, selectedFrameIndices, ocrCaptureDirectory }) {
      const selected = selectedFrameIndices?.map(index => groups[index]) ?? groups;
      const image = await sharp({ create: { width: layout.width, height: layout.height,
        channels: 3, background: '#555' } }).jpeg().toBuffer();
      if (ocrCaptureDirectory) {
        calls.captures++;
        if (!omitOcrFrames) {
          await Promise.all(selected.map((_, index) => writeFile(join(ocrCaptureDirectory, ocrFrameFilename(index)), image)));
        }
      }
      for (let offset = 0; offset < selected.length; offset += layout.framesPerSheet) {
        yield { image: rejectPictures ? Buffer.from('invalid JPEG') : image, ...layout,
          frameTimes: selected.slice(offset, offset + layout.framesPerSheet).map(frame => frame.frameSeconds) };
      }
    },
    frameOcr: {
      available() { calls.available++; return {}; },
      async analyze({ frames, signal, registerCheckpoint }) {
        calls.analyze++;
        assert.deepEqual(frames.map(frame => frame.ptsMs), groups.slice(0, rejectPictures ? 12 : groups.length)
          .map(frame => frame.frameSeconds * 1000));
        await afterAnalyze?.(signal, registerCheckpoint);
        return { status: coverageReport ? 'partial' : 'ready', ocrInformation: 0.5, items, coverageReport };
      },
    },
  });
  t.after(() => jobs.close());
  const tools = new Map();
  registerSmartFrameTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) },
    { frameJobs: jobs, video: {} });
  const { data: start } = jobs.start({ url: 'https://example.com/ocr-fixture', platform: 'web', conversation,
    durationSeconds, analysisScope: 'video', requestedMode: 'all_frames', includeTranscript: false });
  return { jobs, jobId: start.jobId, start, calls, tools,
    read: offset => jobs.read(start.jobId, conversation, offset) };
}


test('disconnect during OCR returns text recognized by completed batches', async t => {
  const batchReady = Promise.withResolvers();
  const recognized = evidence('ocr-checkpoint', 2000, 'The setup wizard reports 42 MB');
  const { jobs, jobId } = fixture(t, [], {}, {
    async afterAnalyze(signal, registerCheckpoint) {
      registerCheckpoint(() => [recognized]);
      batchReady.resolve();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const controller = new AbortController();
  const pending = jobs.read(jobId, conversation, 0, { transport: 'http', signal: controller.signal });
  await batchReady.promise;
  controller.abort();
  const interrupted = await pending;
  const data = JSON.parse(interrupted.keyframes.content[0].text);
  assert.equal(data.disconnectReason, 'client_disconnected');
  assert.equal(data.ocr.items[0].text, recognized.text);
  assert.ok(data.generatedPages > 0);
});

test('an interrupted OCR range retains observed and inferred appearances of the same line', async t => {
  const batchReady = Promise.withResolvers();
  const recognized = {
    itemId: 'ocr-repeated', text: 'The setup wizard reports 42 MB',
    ptsMs: 1001, startMs: 1000, endMs: 1005, frameIds: ['first', 'second'],
    observations: [
      { frameId: 'first', ptsMs: 1001, startMs: 1000, endMs: 1005 },
      { frameId: 'second', ptsMs: 1600, startMs: 1600, endMs: 1601 },
    ],
    inferredRanges: [{ frameId: 'first', startMs: 4000, endMs: 4010 }],
  };
  const { jobs, jobId, tools } = fixture(t, [], {}, {
    async afterAnalyze(signal, registerCheckpoint) {
      registerCheckpoint(() => [recognized]);
      batchReady.resolve();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const controller = new AbortController();
  const pending = jobs.read(jobId, conversation, 0, { transport: 'http', signal: controller.signal });
  await batchReady.promise;
  controller.abort();
  await pending;

  const { handler } = tools.get('get_video_ocr_range');
  async function readRange(startMs, endMs) {
    const reply = await handler({ jobId, startMs, endMs }, { sessionId: conversation });
    const data = JSON.parse(reply.content[0].text);
    assert.equal(data.status, 'interrupted');
    return data.ocr.items;
  }
  const { itemId, text } = recognized;
  assert.deepEqual(await readRange(1600, 1610), [{ itemId, text, ptsMs: 1600, startMs: 1600, endMs: 1601 }]);
  assert.deepEqual(await readRange(1000, 1010), [{ itemId, text, ptsMs: 1001, startMs: 1000, endMs: 1005 }]);
  assert.deepEqual(await readRange(4000, 4010), [{ itemId, text, startMs: 4000, endMs: 4010 }]);
  assert.deepEqual(await readRange(1200, 1400), []);
});

test('413 reselects frames using the same OCR archive with zero recognition work and no repeated text', async t => {
  const fixtureJob = fixture(t, [
    evidence('ocr-1', 2000, 'build(parser): expected integer 42'),
    evidence('ocr-2', 34000, 'All diagnostics have finished'),
  ]);
  const { jobs, jobId, calls, read } = fixtureJob;
  const first = (await read(0)).data;
  assert.equal(first.modeUsed, 'full', first.reason);
  assert.equal(first.ocr.archiveId, jobId);
  assert.deepEqual(first.ocr.items.map(item => item.itemId), ['ocr-1', 'ocr-2']);
  assert.deepEqual(first.ocrFrameLinks, [{ ptsMs: 2000, itemIds: ['ocr-1'] }],
    JSON.stringify({ sheets: first.sheets, ocr: first.ocr, budget: first.budget.ocrContextLimit }));
  assert.equal((await read(0)).data.ocr, undefined);
  const rejected = (await read(first.nextOffset)).data;
  assert.deepEqual(calls, { available: 1, analyze: 1, captures: 1 });
  assert.equal(jobs.reportHostLimit(jobId, conversation, rejected.offset).data.fallbackReason, 'host_payload_limit');
  const fallback = (await read(0)).data;
  assert.equal(fallback.modeUsed, 'keyframes', fallback.reason);
  assert.equal(fallback.ocrArchiveId, first.ocr.archiveId);
  assert.deepEqual(fallback.ocrFrameLinks, [{ ptsMs: 2000, itemIds: ['ocr-1'] }]);
  assert.equal(fallback.ocr, undefined);
  assert.deepEqual(calls, { available: 1, analyze: 1, captures: 1 });
});

test('OCR range tool enforces conversation ownership and paginates by the original timestamps', async t => {
  const rows = Array.from({ length: 22 }, (_, index) => evidence(`ocr-${index}`, 2000 + index * 1000,
    `第 ${index + 1} 条日志记录 Error E${200 + index}, checkValidFrame() at frame ${index * 89}.`));
  const { jobId, tools, read } = fixture(t, rows);
  const tool = tools.get('get_video_ocr_range');
  assert.equal(tool.config.annotations.readOnlyHint, true);
  const { data: first } = await read(0);
  assert.equal(first.ocr.archiveId, jobId);
  const input = { jobId, startMs: 2000, endMs: 4500, maxUnits: 200 };
  const call = async (input, sessionId = conversation) => JSON.parse(
    (await tool.handler(input, { sessionId })).content[0].text);
  assert.equal((await call(input, 'another-connection')).status, 'unknown_job');
  assert.equal((await call({ ...input, endMs: input.startMs })).status, 'invalid_ocr_range');
  const page = await call(input);
  assert.equal(page.status, 'ready', JSON.stringify(page));
  assert.equal(page.items[0].ptsMs, 2000);
  assert.ok(page.nextCursor);
  assert.equal((await call({ ...input, endMs: 5000, cursor: page.nextCursor })).status, 'invalid_ocr_cursor');
  const next = await call({ ...input, cursor: page.nextCursor });
  assert.equal(next.status, 'ready', JSON.stringify(next));
  assert.notDeepEqual(next.items, page.items);
  assert.ok(next.items.every(item => item.ptsMs >= input.startMs && item.ptsMs < input.endMs));
});

test('zero OCR settings leave visual output unchanged and never prepare or capture OCR', async t => {
  const { read, calls } = fixture(t, [], { ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 0, ocrShareLocked: true });
  const first = await read(0);
  assert.ok(first.images.length);
  assert.equal(first.data.ocr, undefined);
  assert.equal(first.data.budget.ocrContextLimit, undefined);
  assert.deepEqual(calls, { available: 0, analyze: 0, captures: 0 });
});

test('a rendered multi-page job without OCR snapshots stops returning polling replies', async t => {
  const { jobId, tools, read, calls } = fixture(t, [], {}, { omitOcrFrames: true });
  const first = await read(0);
  assert.ok(first.images.length);
  assert.equal(first.data.status, 'running');
  assert.ok(first.data.nextOffset > 0);
  assert.deepEqual(calls, { available: 1, analyze: 0, captures: 1 });
  const { handler } = tools.get('get_video_ocr_range');
  const request = { jobId, startMs: 0, endMs: 1000 };
  const reply = await handler(request, { sessionId: conversation });
  assert.deepEqual(JSON.parse(reply.content[0].text), { status: 'unavailable', reason: 'ocr_archive_unavailable' });
});

test('OCR coverage metadata is reserved for intermediate picture pages before transmission', async t => {
  let receipt;
  const coverageReport = { status: 'partial', reason: 'ocr_deadline', recognizedFrames: 3, totalFrames: 48 };
  const { jobs, jobId, start, tools } = fixture(t, [], {}, {
    coverageReport, onDelivery: event => { receipt = event; },
  });
  const pack = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
  jobs.admitDelivery('start_video_frames', jobId, conversation, pack(start));
  const pageTool = tools.get('get_video_frame_page');
  const read = async offset => {
    const reply = await pageTool.handler({ jobId, offset }, { sessionId: conversation });
    assert.equal(reply.content[1]?.type, 'image', reply.content[0]?.text);
    const data = JSON.parse(reply.content[0].text);
    assert.deepEqual(data.ocrCoverage, coverageReport);
    return data.nextOffset;
  };
  let offset = await read(0);
  // Consume unreserved evidence with an explicit transcript range, so this
  // fixture does not depend on control receipts spending the lifecycle reserve.
  const padding = { status: 'ready', segments: [{ text: '' }] };
  const spareUnits = 10;
  padding.segments[0].text = '!'.repeat(receipt.remaining - estimateTranscriptTokens(padding) - spareUnits);
  const reserve = jobs.admitDelivery('get_video_frame_transcript', jobId, conversation, pack(padding), { isRange: true });
  assert.equal(reserve.isError, undefined);
  assert.equal(receipt.remaining, spareUnits);
  let pageCount = 1;
  while (offset !== null) {
    offset = await read(offset);
    pageCount++;
  }
  assert.ok(pageCount >= 3);
});

test('simultaneous waiting callers get the picture and deliver OCR once', async t => {
  const { read } = fixture(t, [evidence('ocr-1', 2000, 'Final build configuration')], {}, {
    afterAnalyze: () => wait(90),
  });
  const deliveries = await Promise.all([read(0), read(0)]);
  assert.ok(deliveries.every(page => page.images?.length));
  assert.equal(deliveries.filter(page => page.data.ocr).length, 1);
  assert.equal((await read(0)).data.ocr, undefined);
});

test('an unrenderable picture still delivers the captured OCR as a text-only terminal page', async t => {
  const { read, calls } = fixture(t, [
    evidence('ocr-1', 2000, 'Compiler resume checkpoint number 42'),
    evidence('ocr-2', 9000, 'Next chapter displays a verified segment'),
  ], {}, { rejectPictures: true });
  const { data, images } = await read(0);
  assert.equal(images, undefined);
  assert.equal(data.status, 'partial', JSON.stringify(data));
  assert.equal(data.nextOffset, null);
  assert.equal(data.ocr.delivery, 'full', JSON.stringify(data));
  assert.deepEqual(data.ocr.items.map(item => item.itemId), ['ocr-1', 'ocr-2']);
  assert.deepEqual(calls, { available: 1, analyze: 1, captures: 1 });
});
