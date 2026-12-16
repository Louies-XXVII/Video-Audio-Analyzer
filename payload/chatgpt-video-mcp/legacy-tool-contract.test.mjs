import assert from 'node:assert/strict';
import test from 'node:test';
import { registerApprovalCard } from './approval-card.mjs';
import { createFrameJobs } from './frame-jobs.mjs';
import { registerInfoAndClipTools } from './tools/info-and-clip.mjs';
import { chooseReading, result, z } from './tools/tool-contract.mjs';

const payload = response => JSON.parse(response.content[0].text);

test('an approval tied to a conversation requires its matching session', async () => {
  let decide;
  let runs = 0;
  const requestApproval = registerApprovalCard({
    registerResource() {},
    registerTool(_name, _config, handler) { decide = handler; },
  }, z, () => false);
  const session = { _meta: { 'openai/session': 'fixture-conversation' } };
  const request = requestApproval({
    canonical: 'https://example.invalid/video',
    title: 'Synthetic media',
    duration: 3601,
    operation: { type: 'clip', startSeconds: 0, endSeconds: 1 },
    run() { runs++; return result({ status: 'approved' }); },
  }, session);
  const token = request._meta.longVideoApprovalToken;

  assert.equal(payload(await decide({ token, approve: true })).status, 'confirmation_expired');
  assert.equal(runs, 0);
  assert.equal(payload(await decide({ token, approve: true }, session)).status, 'approved');
  assert.equal(runs, 1);
  assert.equal(payload(await decide({ token, approve: true }, session)).status, 'confirmation_expired');
  assert.equal(runs, 1);
});

test('an identical legacy frame request retries after a temporary source failure', async () => {
  let preparations = 0;
  const jobs = createFrameJobs({
    prepare: async () => ++preparations === 1
      ? { status: 'range_timeout' }
      : { status: 'ok', path: 'fixture' },
    async *decode() {
      yield { image: Buffer.from('fixture'), columns: 1, rows: 1, frameTimes: [0] };
    },
  });
  const spec = { url: 'https://example.invalid/video', conversation: 'retry-fixture', question: 'Inspect a frame',
    durationSeconds: 1, includeTranscript: false };
  const { data: first } = jobs.start(spec);
  assert.equal(jobs.start(spec).data.jobId, first.jobId);
  const failed = await jobs.read(first.jobId, spec.conversation, 0);
  assert.equal(failed.data.status, 'failed');
  assert.equal(failed.data.reason, 'range_timeout');

  const { data: retry } = jobs.start(spec);
  assert.notEqual(retry.jobId, first.jobId);
  const completed = await jobs.read(retry.jobId, spec.conversation, 0);
  assert.equal(completed.data.status, 'completed');
  assert.equal(completed.data.framesReturned, 1);
  assert.equal(jobs.start(spec).data.jobId, retry.jobId);
  assert.equal(preparations, 2);
});

test('the analysis instructions name the duration field returned by the metadata tool', async () => {
  const handlers = new Map();
  registerInfoAndClipTools({
    registerTool(name, _config, handler) { handlers.set(name, handler); },
  }, {
    readYoutubeMetadata: async () => ({ status: 'ok', title: 'Synthetic media', duration: 42 }),
  });

  const response = await handlers.get('get_video_info')({ url: 'https://youtu.be/fixture1234' });
  const metadata = payload(response);
  assert.equal(metadata.durationSeconds, 42);
  const instructions = /Reuse verified (.*?)\./.exec(chooseReading)?.[1].split(', ');
  assert.ok(instructions?.includes('durationSeconds'));
  assert.ok(!instructions.includes('duration'));
});
