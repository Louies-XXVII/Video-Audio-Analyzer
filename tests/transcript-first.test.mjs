// Run with VIDEOMCP_SOURCE pointing to chatgpt-video-mcp. No speech models are required.
import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const source = resolve(process.env.VIDEOMCP_SOURCE ?? process.cwd());
const load = name => import(pathToFileURL(join(source, name)).href);
const { createSmartFrameJobs } = await load('smart-frame-jobs.mjs');
const { defaultFrameBudget } = await load('video-frame-budget.mjs');
const { spectrogramImageGeometry } = await load('audio-spectrum.mjs');

test('the first transcript request wakes when the audio-only allocation finishes', async t => {
  const old = process.env.VIDEO_ANALYSIS_CACHE_DIR;
  const tmp = await mkdtemp(join(tmpdir(), 'transcript-order-'));
  process.env.VIDEO_ANALYSIS_CACHE_DIR = tmp;
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget, gatewayWaitMs: 1500,
    prepare: async () => ({ status: 'ok', path: 'fixture.wav', mediaType: 'audio', hasAudio: true }),
    transcribe: async () => ({ status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'hello' }] }),
    renderSpectrogram: async (_, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(async () => {
    await jobs.close();
    if (old === undefined) delete process.env.VIDEO_ANALYSIS_CACHE_DIR;
    else process.env.VIDEO_ANALYSIS_CACHE_DIR = old;
    await rm(tmp, {recursive:true, force:true, maxRetries:3});
  });
  const start = jobs.start({ conversation: 'sample', durationSeconds: 3, mediaType: 'audio',
    analysisScope: 'audio', deepAudioAnalysis: false, includeTranscript: true }).data;
  const read = () => jobs.transcript(start.jobId, 'sample', { offset: 0 }, {transport:'stdio'});
  const first = (await read()).data;
  const next = (await read()).data;
  t.diagnostic(JSON.stringify({first:first.status, reason:first.reason, speech:first.speechStatus, second:next.status}));
  assert.equal(next.status, 'ready');
  assert.equal(first.status, 'ready');
  assert.equal(first.segments[0].text, 'hello');
});
