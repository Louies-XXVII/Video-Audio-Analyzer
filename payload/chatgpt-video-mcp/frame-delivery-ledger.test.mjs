import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from './frame-evidence-output.mjs';
import { createFrameDeliveryLedger, measureFrameDelivery } from './frame-delivery-ledger.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';
import { defaultFrameBudget, estimateImageContextUnits } from './video-frame-budget.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');
const profile = 'openai';
const content = (data, images = []) => ({ content: [{ type: 'text', text: JSON.stringify(data) }, ...images] });
const image = { type: 'image', mimeType: 'image/png', data: 'AAA=' };
const rpc = 'get_video_frame_page';
const page = content({ offset: 0, nextOffset: null, sheets: [{ width: 256, height: 128 }],
  ocr: { items: [{ text: '错误码 E401', startMs: 0, endMs: 10 }] } }, [image]);

test('final serialized picture/ocr and chart/dsp response costs close on exact app bytes and image model geometry', () => {
  const picture = measureFrameDelivery(rpc, page, profile);
  assert.equal(picture.units.total, estimateTranscriptTokens(page.content[0].text) + estimateImageContextUnits(256, 128, profile));
  assert.equal(picture.units.total, picture.units.picture + picture.units.ocr);
  assert.equal(picture.bytes, Buffer.byteLength(JSON.stringify(page)) + FRAME_RESPONSE_ENVELOPE_BYTES);
  const chart = content({ offset: 0, spectrogram: { width: 256, height: 128 }, audioAnalysis: { status: 'ready', statusText: '调性' } }, [image]);
  const spectrum = measureFrameDelivery('get_video_audio_spectrogram', chart, profile);
  assert.equal(spectrum.units.total, estimateTranscriptTokens(chart.content[0].text) + estimateImageContextUnits(256, 128, profile));
  assert.equal(spectrum.units.total, spectrum.units.chart + spectrum.units.dsp);
  assert.ok(spectrum.units.dsp);
  const analysis = { status: 'ready', statusText: '调性' };
  const offer = { tool: 'transcribe_audio_notes', ranges: [{ startSeconds: 40, endSeconds: 80 }] };
  const withOffer = measureFrameDelivery('get_video_audio_spectrogram', content({
    offset: 0, spectrogram: { width: 256, height: 128 }, audioAnalysis: analysis, noteTranscription: offer,
  }, [image]), profile);
  assert.equal(withOffer.units.dsp, estimateTranscriptTokens(analysis));
  assert.ok(withOffer.units.chart > spectrum.units.chart);
});

test('all outstanding evidence is protected and a 413 refunds only the latest measured replay', () => {
  const events = [];
  const tracked = createFrameDeliveryLedger({ jobId: 'test', netMediaContextUnits: 61000,
    lifecycleContextUnits: 1000, profile, onDelivery: item => events.push(item) });
  const { units } = measureFrameDelivery(rpc, page, profile);
  assert.ok(tracked.plan({ picture: units.picture, ocr: units.ocr, speech: 60000 - units.total }));
  assert.equal(tracked.snapshot().remaining, 0);
  assert.equal(tracked.planDeficit({ notes: 1 }), 1);
  assert.equal(tracked.plan({ notes: 1 }), false);
  const opts = { key: 'page:0', drain: ['picture', 'ocr'], maxResponseBytes: 1_200_000 };
  assert.equal(tracked.commit(rpc, page, opts), true);
  assert.ok(tracked.isReplay(opts.key, page));
  assert.ok(!tracked.isReplay(opts.key, content({ ...JSON.parse(page.content[0].text), changed: true }, [image])));
  assert.equal(tracked.commit(rpc, page, { ...opts, maxResponseBytes: 10 }), false);
  assert.equal(tracked.commit(rpc, page, opts), true);
  assert.equal(tracked.rejectFrame(0), 'replay');
  assert.equal(tracked.snapshot().spent, units.total);
  tracked.nextGeneration();
  assert.equal(tracked.commit(rpc, page, { ...opts, expectedGeneration: 0 }), false);
  assert.deepEqual(events.map(event => [event.direction, event.replay]), [['commit', false], ['commit', true], ['release', true]]);
  assert.ok(events.every(event => event.spent + event.pending + event.remaining === 61000));
  assert.ok(events.every(event => event.remaining >= 0));
  assert.equal(events[1].units.total, units.total);
  assert.equal(events[1].chargedUnits.total, 0);
});

test('compact control and interruption headers preserve reserved evidence and resumable media is charged', () => {
  const events = [];
  const picture = content({ offset: 0, sheets: [{ width: 256, height: 128 }] }, [image]);
  const cost = measureFrameDelivery(rpc, picture, profile).units.total;
  const ledger = createFrameDeliveryLedger({ jobId: 'interrupted', netMediaContextUnits: cost + 13,
    lifecycleContextUnits: 13, profile, onDelivery: event => events.push(event) });
  assert.ok(ledger.plan({ picture: cost }));
  const header = content({ status: 'interrupted', disconnected: true, disconnectReason: 'gateway_deadline_flush',
    remainingCachedOffsets: [0], jobId: 'interrupted' });
  assert.ok(ledger.commit(rpc, header, { useControl: true }));
  assert.equal(ledger.snapshot().spentByLeaf.control, 13);
  assert.equal(ledger.snapshot().controlOverflow, 0);
  assert.equal(ledger.snapshot().effectiveEvidenceCeiling, cost);
  assert.equal(ledger.snapshot().remaining, 0);
  assert.ok(ledger.commit(rpc, picture, { key: 'frame:0', drain: ['picture'] }));
  for (const options of [{}, { useControl: true }]) {
    assert.ok(ledger.commit(rpc, { ...header, isError: true }, options));
    assert.equal(events.at(-1).chargedUnits.total, 0);
    assert.ok(events.at(-1).units.total > 0);
  }
  assert.equal(ledger.commit(rpc, picture, { useControl: true }), false);
  assert.equal(ledger.snapshot().spent, cost + 13);
});

test('a frame replay may omit already delivered inline OCR and links, but may not introduce new evidence', () => {
  const plain = { offset: 0, sheets: [{ width: 256, height: 128 }] };
  const inline = { ...plain, ocr: { items: [{ text: 'admitted text' }] }, ocrFrameLinks: [{ id: 1 }] };
  const original = content(inline, [image]);
  const picture = content(plain, [image]);
  const ledger = createFrameDeliveryLedger({ jobId: 'ocr-replay', profile, lifecycleContextUnits: 0,
    netMediaContextUnits: measureFrameDelivery(rpc, original, profile).units.total });
  const options = { key: 'frame:0:0', drain: ['picture', 'ocr'] };
  assert.ok(ledger.commit(rpc, original, options));
  const initial = ledger.snapshot();
  for (const replay of [picture, original, picture]) {
    assert.ok(ledger.isReplay(options.key, replay));
    assert.ok(ledger.commit(rpc, replay, options));
  }
  for (const changed of [
    content({ ...inline, ocr: { items: [{ text: 'new OCR' }] } }, [image]),
    content({ ...plain, ocrFrameLinks: [{ id: 2 }] }, [image]),
    content({ ...plain, offset: 1 }, [image]),
    content(plain, [{ ...image, data: 'BBB=' }]),
  ]) {
    assert.equal(ledger.isReplay(options.key, changed), false);
    assert.equal(ledger.commit(rpc, changed, options), false);
  }
  assert.deepEqual(ledger.snapshot(), initial);
  assert.equal(ledger.rejectFrame(0), 'replay');
  assert.ok(ledger.isReplay(options.key, original));
  assert.ok(ledger.isReplay(options.key, picture));
});

test('live ceiling and deficit track actual control overage without mutating the accepted evidence plan', () => {
  const ledger = createFrameDeliveryLedger({ jobId: 'control-overflow', netMediaContextUnits: 500, lifecycleContextUnits: 12, profile });
  const notice = content({ status: 'ready', summary: 'media summary '.repeat(15) });
  assert.ok(ledger.commit('get_video_info', notice));
  const { controlOverflow, effectiveEvidenceCeiling, spent, remaining } = ledger.snapshot();
  assert.ok(spent > 12);
  assert.equal(controlOverflow, spent - 12);
  assert.equal(effectiveEvidenceCeiling, 500 - spent);
  assert.equal(remaining, effectiveEvidenceCeiling);
  assert.ok(ledger.plan({ speech: effectiveEvidenceCeiling }));
  const before = ledger.snapshot();
  assert.equal(ledger.planDeficit({ speech: effectiveEvidenceCeiling, notes: 8 }), 8);
  assert.equal(ledger.plan({ notes: 8 }), false);
  assert.deepEqual(ledger.snapshot(), before);
  assert.ok(ledger.commit(rpc, content({ status: 'interrupted', disconnected: true }), { useControl: true }));
  assert.deepEqual(ledger.snapshot(), before);
});

test('real MCP handlers keep the picture without overbudget OCR and replay it without consuming additional units', async t => {
  const events = [];
  const source = { status: 'ok', hasVideo: true, hasAudio: false, path: 'fixture' };
  const frame = await sharp({ create: { width: 48, height: 48, background: '#777', channels: 3 } }).jpeg().toBuffer();
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, contextTokens: 75_000, textTokens: 6000, outputReserveTokens: 8000 },
    prepare: async () => source,
    plan: async () => ({
      durationSeconds: 1, originalFrameCount: 1, retainedFrameCount: 1, outputFrameCount: 1,
      scanComplete: true, firstFrameSeconds: 0, decodedThroughSeconds: 1,
      groups: [{ frameIndex: 0, frameSeconds: 0, startSeconds: 0, endSeconds: 1 }],
    }),
    async *decode() { yield { image: frame, frameTimes: [0], columns: 4, rows: 3 }; },
    onDelivery: event => events.push(event),
  });
  t.after(() => jobs.close());
  const methods = new Map();
  registerSmartFrameTools({ registerTool(name, _options, callback) { methods.set(name, callback); } }, {
    frameJobs: jobs,
    video: { useExtract: async (url, callback) => callback({ canonical: url, platform: 'web' }),
      readMetadata: async () => ({ status: 'ok', duration: 1, mediaType: 'video', hasVideo: true, hasAudio: false }) },
  });
  const call = (method, args) => methods.get(method)(args, { sessionId: 'ledger-61k' });
  const start = await call('start_video_frames', { url: 'https://fixture.test/video', mode: 'all_frames',
    question: 'Frame ledger', analysisScope: 'video', transcript: false });
  const { jobId } = JSON.parse(start.content[0].text);
  const staged = await jobs.read(jobId, 'ledger-61k', 0);
  const recovered = jobs.admitDelivery(rpc, jobId, 'ledger-61k', content({
    ...staged.data, ocr: { items: [{ text: '字'.repeat(62_000) }] },
  }, staged.images), { offset: 0, generation: 0 });
  assert.equal(JSON.parse(recovered.content[0].text).ocr, undefined);
  assert.equal(recovered.content[1]?.type, 'image');
  const first = await call(rpc, { jobId, offset: 0 });
  assert.equal(first.content[1]?.type, 'image', first.content[0]?.text);
  assert.deepEqual(first, recovered);
  assert.equal(events.length, 3);
  assert.equal(events[2].replay, true);
  assert.equal(events[2].chargedUnits.total, 0);
  assert.equal(events[1].units.total, measureFrameDelivery(rpc, first, profile).units.total);
  assert.ok(events.every(event => event.spent + event.pending + event.remaining === 61000));

  await t.test('an oversized first-page summary closes on the actual picture without requiring a retry', async () => {
    const started = await call('start_video_frames', { url: 'https://fixture.test/large-summary', mode: 'all_frames',
      question: 'Picture with a large envelope', analysisScope: 'video', transcript: false });
    const id = JSON.parse(started.content[0].text).jobId;
    const candidate = await jobs.read(id, 'ledger-61k', 0);
    const admitted = jobs.admitDelivery(rpc, id, 'ledger-61k', content({
      ...candidate.data, visualMetadata: '字'.repeat(62_000),
    }, candidate.images), { offset: 0, generation: 0 });
    const data = JSON.parse(admitted.content[0].text);
    assert.equal(data.nextOffset, null);
    assert.equal(admitted.content[1]?.type, 'image');
    assert.equal(data.visualMetadata, undefined);
    assert.deepEqual(await call(rpc, { jobId: id, offset: 0 }), admitted);
  });
});

test('early stop closes pending generation and the waiting model RPC emits no evidence', async t => {
  const events = [];
  const waiting = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, contextTokens: 75_000, textTokens: 6000, outputReserveTokens: 8000,
      allowModelEarlyStop: true },
    async prepare(_job, _directory, signal) {
      waiting.resolve();
      await new Promise(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
      aborted.resolve(signal.aborted);
      signal.throwIfAborted();
    },
    onDelivery: event => events.push(event),
  });
  t.after(() => jobs.close());
  const methods = new Map();
  registerSmartFrameTools({ registerTool(name, _options, callback) { methods.set(name, callback); } }, {
    frameJobs: jobs,
    video: { useExtract: async (url, callback) => callback({ canonical: url, platform: 'web' }),
      readMetadata: async () => ({ status: 'ok', duration: 1, mediaType: 'video', hasVideo: true, hasAudio: false }) },
  });
  const call = (method, args) => methods.get(method)(args, { sessionId: 'ledger-stop' });
  const start = await call('start_video_frames', { url: 'https://fixture.test/video', mode: 'all_frames',
    question: 'Stop while pending', analysisScope: 'video', transcript: false });
  const { jobId } = JSON.parse(start.content[0].text);
  await waiting.promise;
  const pending = call(rpc, { jobId, offset: 0 });
  const stopped = await call('finish_video_frames', { jobId, reason: 'fixture' });
  assert.equal(JSON.parse(stopped.content[0].text).status, 'stopped');
  assert.equal(await aborted.promise, true);
  const closed = await pending;
  assert.equal(JSON.parse(closed.content[0].text).status, 'stopped');
  assert.equal(closed.content.length, 1);
  assert.ok(events.every(event => event.units.picture === 0 && event.spent + event.pending + event.remaining === 61000));
  assert.deepEqual(events.map(event => event.generation), [0, 1, 1]);
});

test('identical speech replays are free, whereas changed speech and unkeyed range lookups remain billable', () => {
  const ledger = createFrameDeliveryLedger({ jobId: 'credit', netMediaContextUnits: 61_000, lifecycleContextUnits: 1000, profile });
  const speech = content({ segments: [{ startSeconds: 0, endSeconds: 2, text: 'A recorded line.' }] });
  const units = measureFrameDelivery('get_video_frame_transcript', speech, profile).units.speech;
  for (const key of ['speech', 'speech', 'speech', 'speech']) {
    assert.ok(ledger.commit('get_video_frame_transcript', speech, { key, drain: ['speech'] }));
    assert.equal(ledger.snapshot().spentByLeaf.speech, units);
    assert.equal(ledger.snapshot().speechCredit, units);
  }
  assert.ok(ledger.commit('get_video_frame_transcript', speech));
  assert.equal(ledger.snapshot().spentByLeaf.speech, 2 * units);
  const changed = content({ segments: [{ startSeconds: 0, endSeconds: 2, text: 'Another line.' }] });
  const changedUnits = measureFrameDelivery('get_video_frame_transcript', changed, profile).units.speech;
  assert.equal(ledger.isReplay('speech', changed), false);
  assert.ok(ledger.commit('get_video_frame_transcript', changed, { key: 'speech', drain: ['speech'] }));
  assert.equal(ledger.snapshot().spentByLeaf.speech, 2 * units + changedUnits);
  assert.equal(ledger.snapshot().speechCredit, units);
  const picture = content({ offset: 4, sheets: [{ width: 256, height: 128 }] }, [image]);
  assert.ok(ledger.commit(rpc, picture, { key: 'frame:4' }));
  assert.equal(ledger.rejectFrame(3), undefined);
  assert.equal(ledger.rejectFrame(4), 'first');
  assert.equal(ledger.snapshot().spentByLeaf.picture, 0);
});

test('spectrogram and DSP replays pay context only once toward the notes allowance', () => {
  const ledger = createFrameDeliveryLedger({ jobId: 'audio-credit', netMediaContextUnits: 61_000, lifecycleContextUnits: 1000, profile });
  const tool = 'get_video_audio_spectrogram';
  const chart = content({ offset: 0, spectrogram: { width: 256, height: 128 },
    audioAnalysis: { status: 'ready', statusText: '调性' } }, [image]);
  const { units } = measureFrameDelivery(tool, chart, profile);
  const opts = { key: 'chart:0', drain: ['chart', 'dsp'] };
  assert.ok(ledger.commit(tool, chart, { ...opts, preview: true }));
  assert.equal(ledger.snapshot().audioCredit, 0);
  assert.ok(ledger.commit(tool, chart, opts));
  assert.ok(ledger.commit(tool, chart, opts));
  const { audioCredit, spentByLeaf } = ledger.snapshot();
  assert.equal(audioCredit, units.chart + units.dsp);
  assert.equal(spentByLeaf.chart, units.chart);
  assert.equal(spentByLeaf.dsp, units.dsp);
});

test('replaying an older picture does not prevent refund of the latest delivered offset', () => {
  const ledger = createFrameDeliveryLedger({ jobId: 'picture-replay', netMediaContextUnits: 61_000, lifecycleContextUnits: 1000, profile });
  const send = offset => ledger.commit(rpc, content({ offset, sheets: [{ width: 256, height: 128 }] }, [image]),
    { key: 'frame:' + offset, drain: ['picture'] });
  assert.ok(send(0));
  const firstCost = ledger.snapshot().spent;
  assert.ok(send(1));
  assert.ok(send(0));
  assert.equal(ledger.rejectFrame(0), undefined);
  assert.equal(ledger.rejectFrame(1), 'first');
  assert.equal(ledger.snapshot().spent, firstCost);
});

