import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { countTranscriptPayload, createTranscriptDelivery, estimateTranscriptTokens } from './transcript-delivery.mjs';

async function fixture(t, options = {}) {
  const archiveDirectory = await mkdtemp(join(tmpdir(), 'video-speech-test-'));
  t.after(() => rm(archiveDirectory, { recursive: true, force: true }));
  return { archiveDirectory, delivery: createTranscriptDelivery({ archiveDirectory, ...options }) };
}

function speech(count) {
  return {
    status: 'ready', source: 'asr', language: 'zh',
    segments: Array.from({ length: count }, (_, index) => ({
      startSeconds: index * 5 + 0.123, endSeconds: index * 5 + 4.987,
      text: `第${index + 1}节讲解。本文分析镜头调度、场景布光与人物表演，之后有音乐设计和声音示例。`,
    })),
  };
}

test('short speech is delivered exactly and is archived independently of delivery', async t => {
  const { archiveDirectory, delivery } = await fixture(t);
  const data = speech(3);
  data.segments[0].text = '  保留换行和原始空格。\n🎬  ';
  data.segments[0].confidence = 'low';
  const archived = await delivery.archive('short-transcript', data);
  const output = delivery.deliver(archived);
  assert.equal(archived.archiveStatus, 'saved');
  assert.equal(output.delivery, 'raw_only');
  assert.equal(output.summary, undefined);
  assert.deepEqual(output.segments, data.segments);
  assert.deepEqual(delivery.deliver(archived, { preferSummaryOnly: true }), output);
  assert.equal(output.estimatedTokens, estimateTranscriptTokens(output));
  const newDelivery = createTranscriptDelivery({ archiveDirectory });
  const lookup = await newDelivery.readRange('short-transcript', { startSeconds: 0, endSeconds: 5 });
  assert.deepEqual(lookup.segments, [data.segments[0]]);
  assert.equal(lookup.nextOffset, null);
  assert.equal(delivery.deliver(archived, { availableTokens: 20 }).delivery, 'deferred');
});

test('cancelled archive writes leave neither a partial file nor a modified earlier transcript', async t => {
  const { archiveDirectory, delivery } = await fixture(t);
  const original = speech(1);
  await delivery.archive('keep-transcript', original);
  const controller = new AbortController();
  const write = delivery.archive('cancelled-transcript', speech(1200), { signal: controller.signal });
  const reason = new Error('fixture cancellation during archive I/O');
  controller.abort(reason);
  await assert.rejects(write, reason);
  await assert.rejects(delivery.archive('keep-transcript', speech(2), { signal: controller.signal }), reason);
  assert.deepEqual(await readdir(archiveDirectory), ['keep-transcript.json']);
  assert.deepEqual((await delivery.readRawTranscript('keep-transcript')).segments, original.segments);
});

test('long speech uses the same precise delivery target at every configured allowance', async t => {
  const { delivery } = await fixture(t, { shortTokenLimit: 50, maxRawTokenLimit: 75 });
  const data = speech(300);
  const archived = await delivery.archive('long-precise-transcript', data);
  const intact = delivery.deliver(archived);
  assert.equal(intact.delivery, 'raw_only');
  assert.deepEqual(intact.segments, data.segments);
  assert.ok(intact.estimatedTokens > 15_756);
  const fit = delivery.deliver(archived, { availableTokens: intact.estimatedTokens });
  assert.deepEqual(fit, intact);
  let previousCount = 0;
  for (const availableTokens of [1200, 4500, 15_756]) {
    const options = { availableTokens, jobId: 'tool-payload' };
    const output = delivery.deliverForBudget(archived, options);
    assert.deepEqual(delivery.deliver(archived, options), output);
    assert.equal(output.delivery, 'compressed');
    assert.equal(output.estimatedTokens, countTranscriptPayload(output).tokens);
    assert.ok(output.estimatedTokens <= availableTokens);
    assert.ok(output.segments.length > previousCount);
    previousCount = output.segments.length;
  }
});

test('budget counts the final transcript JSON and identifies estimate provenance', async t => {
  const { delivery } = await fixture(t);
  const jobId = 'payload-token-count';
  const archived = await delivery.archive(jobId, speech(48));
  const both = delivery.deliver(archived);
  const only = delivery.deliver(archived, { availableTokens: 2100 });
  const payload = { ...both, jobId, nextOffset: null };
  const measured = countTranscriptPayload(payload);
  assert.deepEqual(measured, countTranscriptPayload(JSON.stringify(payload)));
  assert.equal(measured.exact, false);
  assert.equal(measured.method, 'serialized_json_estimate');
  assert.equal(measured.reason, 'gpt_6_chat_tokenizer_unavailable');
  assert.ok(measured.tokens > countTranscriptPayload(both).tokens);
  assert.ok(measured.tokens > countTranscriptPayload({ ...only, jobId, nextOffset: null }).tokens);
});

test('available context can fit the complete source above the legacy limits', async t => {
  const { delivery } = await fixture(t);
  const jobId = 'budgeted-full-transcript';
  const data = speech(180);
  data.segments[0].text = ' 保留原始空白。\n🎬 ';
  const archived = await delivery.archive(jobId, data);
  const result = delivery.deliverForBudget(archived, { availableTokens: 60_000, jobId });
  assert.equal(result.delivery, 'raw_only');
  assert.equal(result.sourceSegmentCount, data.segments.length);
  assert.equal(result.nextOffset, null);
  assert.equal(result.summary, undefined);
  assert.ok(countTranscriptPayload(result).tokens > 9000);
  assert.deepEqual(result.segments, data.segments);
});

test('compression covers the timeline and retains original segment timestamps', async t => {
  const { delivery } = await fixture(t);
  const jobId = 'budgeted-compressed-transcript';
  const data = speech(180);
  data.segments[14].endSeconds = 77.1;
  const archived = await delivery.archive(jobId, data);
  const budget = 1100;
  const result = delivery.deliverForBudget(archived, { availableTokens: budget, jobId });
  assert.equal(result.delivery, 'compressed');
  assert.equal(result.jobId, jobId);
  assert.equal(result.sourceSegmentCount, data.segments.length);
  assert.ok(result.estimatedTokens <= budget);
  assert.equal(countTranscriptPayload(result).tokens, result.estimatedTokens);
  assert.equal(result.summary, undefined);
  const positions = new Set();
  for (const quote of result.segments) {
    const original = data.segments.find(segment => segment.startSeconds === quote.startSeconds);
    assert.equal(quote.endSeconds, original.endSeconds);
    for (const sentence of quote.text.split(' … ')) assert.ok(original.text.includes(sentence), sentence);
    positions.add(Math.floor(quote.startSeconds / 150));
  }
  assert.deepEqual([...positions], [0, 1, 2, 3, 4, 5]);
  const looser = delivery.deliverForBudget(archived, { availableTokens: 2200, jobId });
  assert.ok(looser.segments.length > result.segments.length);
  assert.equal(delivery.deliverForBudget(archived, { availableTokens: 0, jobId }).delivery, 'deferred');
});

test('compressed transcript keeps original corrections and pivots away from group starts', async t => {
  const { delivery } = await fixture(t);
  const data = speech(16);
  for (const segment of data.segments) {
    segment.text = '这里是很长的普通铺垫。'.repeat(16);
  }
  const correction = '不是 15，而是 50。';
  const pivot = 'But actually Orion Lab measured 71.';
  Object.assign(data.segments[4], { text: correction, confidence: 'low' });
  data.segments[11].text = pivot;
  const archived = await delivery.archive('salient-clauses', data);
  const budget = 625;
  const output = delivery.deliverForBudget(archived, { availableTokens: budget, jobId: 'test-job' });
  assert.equal(output.delivery, 'compressed');
  assert.ok(countTranscriptPayload(output).tokens <= budget);
  const first = output.segments.find(segment => segment.text.includes(correction));
  const later = output.segments.find(segment => segment.text.includes(pivot));
  assert.ok(first && later, JSON.stringify(output.segments));
  assert.equal(first.confidence, 'low');
  assert.ok(first.startSeconds <= data.segments[4].startSeconds && first.endSeconds >= data.segments[4].endSeconds);
  assert.ok(later.startSeconds <= data.segments[11].startSeconds && later.endSeconds >= data.segments[11].endSeconds);
  assert.ok(first.startSeconds <= later.startSeconds);
});

test('archive publication is atomic, immutable and does not create archives for failures', async t => {
  const { archiveDirectory, delivery } = await fixture(t);
  const data = speech(3);
  const first = await Promise.all([
    delivery.archive('identical-transcript', data),
    delivery.archive('identical-transcript', data),
  ]);
  assert.deepEqual(first.map(result => result.archiveStatus), ['saved', 'saved']);
  const archivePath = join(archiveDirectory, 'identical-transcript.json');
  const before = await readFile(archivePath, 'utf8');
  const changed = await delivery.archive('identical-transcript', speech(4));
  assert.equal(changed.archiveStatus, 'failed');
  assert.equal(await readFile(archivePath, 'utf8'), before);
  const failure = await delivery.archive('failed-transcript', { status: 'failed', reason: 'audio_decoder_failed' });
  assert.equal(delivery.deliver(failure).reason, 'audio_decoder_failed');
  assert.deepEqual(await readdir(archiveDirectory), ['identical-transcript.json']);
});

test('raw ASR and fused quotation archives stay distinct and only public provenance is delivered', async t => {
  const { archiveDirectory, delivery } = await fixture(t);
  const id = 'dual-transcript';
  const words = [{ text: 'misheard', startMs: 123, endMs: 790 }];
  const raw = speech(2);
  Object.assign(raw.segments[0], { text: 'misheard', confidence: 'very_low', segmentId: 'asr-1', words });
  const fused = speech(2);
  Object.assign(fused.segments[0], { text: 'correct caption', source: 'subtitle', subtitleOrigin: 'auto',
    cueIds: ['cue-a'], replacedSegmentIds: ['asr-1'] });
  Object.assign(fused.segments[1], { segmentId: 'asr-2', confidence: 'unknown' });
  fused.subtitleTrack = { id: 'track-a', origin: 'auto', language: 'zh',
    cues: [{ cueId: 'cue-a', originalStartMs: 123, originalEndMs: 4987, text: 'correct caption' }] };
  const archived = await delivery.archive(id, { rawTranscript: raw, fusedTranscript: fused });
  assert.equal(archived.archiveStatus, 'saved');
  const file = JSON.parse(await readFile(join(archiveDirectory, `${id}.json`), 'utf8'));
  assert.deepEqual(file.rawTranscript.segments, raw.segments);
  assert.deepEqual(file.fusedTranscript.subtitleTrack, fused.subtitleTrack);
  assert.deepEqual(file.fusedTranscript.segments[0].cueIds, ['cue-a']);
  assert.deepEqual(file.fusedTranscript.segments[0].replacedSegmentIds, ['asr-1']);
  const reopened = createTranscriptDelivery({ archiveDirectory });
  assert.deepEqual((await reopened.readRawTranscript(id)).segments, raw.segments);
  const expected = [
    { startSeconds: 0.123, endSeconds: 4.987, text: 'correct caption', source: 'subtitle', subtitleOrigin: 'auto', confidence: 'low' },
    { ...speech(2).segments[1], source: 'asr' },
  ];
  assert.deepEqual(delivery.deliver(archived).segments, expected);
  assert.deepEqual(delivery.deliverForBudget(archived).segments, expected);
  assert.deepEqual((await reopened.readRange(id, { startSeconds: 0, endSeconds: 10 })).segments, expected);
  for (const privateKey of ['rawTranscript', 'fusedTranscript', 'subtitleTrack']) assert.equal(Object.hasOwn(archived, privateKey), false);
  raw.segments[0].text = 'mutated original';
  assert.equal((await reopened.readRawTranscript(id)).segments[0].text, 'misheard');
});

test('subtitle-only fallback archives failed ASR, and v1 archives are readable through both lookup methods', async t => {
  const { archiveDirectory, delivery } = await fixture(t);
  const raw = { status: 'failed', reason: 'audio_processing_failed', segments: [] };
  const fused = { status: 'ready', source: 'subtitle', language: 'en', segments: [
    { startSeconds: 0, endSeconds: 1, text: 'Official caption', source: 'subtitle', subtitleOrigin: 'manual' },
  ] };
  const archived = await delivery.archive('subtitle-only', { ...fused, rawTranscript: raw, fusedTranscript: fused });
  assert.equal(archived.archiveStatus, 'saved');
  assert.deepEqual(await delivery.readRawTranscript('subtitle-only'), raw);
  const old = speech(2);
  await writeFile(join(archiveDirectory, 'previous-layout.json'), JSON.stringify(old));
  assert.deepEqual(await delivery.readRawTranscript('previous-layout'), old);
  const range = await delivery.readRange('previous-layout', { startSeconds: 0, endSeconds: 5 });
  assert.deepEqual(range.segments, [old.segments[0]]);
  await assert.rejects(delivery.readRawTranscript('../outside'), /Invalid transcript archive ID/u);
});

test('the compact output keeps trusted speaker and subtitle provenance on original quotes', async t => {
  const { delivery } = await fixture(t);
  const raw = speech(48);
  const fused = speech(48);
  for (const [index, segment] of fused.segments.entries()) {
    const block = index % 8;
    segment.text = [
      'The commentary covers practical framing choices and the limits of this technique.',
      'The description covers the lighting patterns and the practical choice of placement.',
      'We can verify these steps closely and keep an observation record for comparison.',
      'The changes in framing preserve a different aspect of the arrangement and its relationships.',
    ][(index + Math.floor(index / 8)) % 4];
    segment.speaker = block === 2 || block === 3 ? 'S2' : 'S1';
    if (segment.speaker === 'S2') Object.assign(segment, { source: 'subtitle', subtitleOrigin: 'manual' });
  }
  const archived = await delivery.archive('mixed-provenance', { rawTranscript: raw, fusedTranscript: fused });
  const options = { availableTokens: 1600, jobId: 'coverage-test' };
  const result = delivery.deliverForBudget(archived, options);
  const unlabelled = await delivery.archive('unlabelled-interview', { ...fused, segments: fused.segments.map(({ speaker, ...segment }) => segment) });
  const baseline = delivery.deliverForBudget(unlabelled, options);
  const transitions = new Set(fused.segments.filter(({ speaker }, index) => index && speaker !== fused.segments[index - 1].speaker)
    .map(({ startSeconds }) => startSeconds));
  const retainedTransitions = result => result.segments.filter(({ startSeconds }) => transitions.has(startSeconds)).length;
  const spread = result => new Set(result.segments.map(segment => Math.floor(segment.startSeconds / 30))).size;
  assert.equal(result.delivery, 'compressed');
  assert.ok(countTranscriptPayload(result).tokens <= options.availableTokens);
  assert.ok(spread(result) >= spread(baseline));
  assert.ok(retainedTransitions(result) > retainedTransitions(baseline));
  assert.deepEqual([...new Set(result.segments.map(segment => segment.speaker))].sort(), ['S1', 'S2']);
  for (const quote of result.segments) {
    const original = archived.segments.find(segment => segment.startSeconds === quote.startSeconds);
    assert.deepEqual(quote, original);
  }
});

test('a long single caption retains whole distinct sentences without inventing timestamps', async t => {
  const { delivery } = await fixture(t);
  const data = speech(1);
  data.segments[0].text = [
    '开场讨论布光。', ...Array(60).fill('上半场例句。'),
    '中间讨论剪辑。', ...Array(60).fill('下半场例句。'), '结尾讨论配乐。',
  ].join('');
  const output = delivery.deliver(await delivery.archive('single-long-transcript', data), { availableTokens: 500 });
  assert.equal(output.delivery, 'compressed');
  assert.ok(output.estimatedTokens <= 500);
  assert.equal(output.segments.length, 1);
  const { startSeconds, endSeconds, text } = output.segments[0];
  assert.equal(startSeconds, data.segments[0].startSeconds);
  assert.equal(endSeconds, data.segments[0].endSeconds);
  assert.deepEqual([...text.matchAll(/([^。 …]+\u3002)/gu)].map(match => match[0]),
    ['开场讨论布光。', '上半场例句。', '中间讨论剪辑。', '下半场例句。', '结尾讨论配乐。']);
});

test('the pluggable engine receives the assigned host target and can only nominate complete original sentences', async t => {
  const { delivery } = await fixture(t);
  const data = speech(24);
  for (const [index, segment] of data.segments.entries()) {
    segment.speaker = index % 2 ? 'S2' : 'S1';
    segment.source = 'asr';
    segment.text = 'Do not call parseFrame(). Error ECONNRESET lasted 17 ms. The later explanation provides a comparison of several examples and their results.';
  }
  const archived = await delivery.archive('compressor-protected', data);
  const options = { availableTokens: 1200, jobId: 'test-job' };
  let calls = 0;
  const result = await delivery.deliverWithCompressor(archived, { ...options, compress: async input => {
    calls++;
    assert.equal(input.textType, 'transcript');
    assert.ok(input.targetTokens > 0 && input.targetTokens < options.availableTokens);
    for (const token of ['S1:', 'S2:', 'not', 'parseFrame', 'ECONNRESET', '17 ms']) assert.ok(input.forceTokens.includes(token), token);
    return { response: { status: 'ok', output: { estimatedTokens: 1, segments: input.segments.filter((_, index) => index % 3 === 1) } } };
  } });
  assert.equal(calls, 1);
  assert.equal(result.compressionMethod, 'semantic_complete_sentences');
  assert.equal(result.estimatedTokens, countTranscriptPayload(result).tokens);
  assert.ok(result.estimatedTokens <= options.availableTokens);
  assert.ok(result.segments.some(segment => segment.text.includes('Error ECONNRESET lasted 17 ms.')));

  const fallback = delivery.deliverForBudget(archived, options);
  const timedOut = await delivery.deliverWithCompressor(archived, { ...options, compress: async () => {
    throw Object.assign(new Error('compressor timed out'), { code: 'timeout' });
  } });
  assert.deepEqual(timedOut, fallback);
  const changed = await delivery.deliverWithCompressor(archived, { ...options, compress: async ({ segments }) =>
    ({ status: 'ok', output: { segments: [{ ...segments[0], speaker: 'S9', text: 'Call parseFrame().' }] } }) });
  assert.deepEqual(changed, fallback);
  calls = 0;
  const full = await delivery.deliverWithCompressor(archived, { availableTokens: 60_000, compress: async () => { calls++; } });
  assert.equal(full.delivery, 'raw_only');
  assert.equal(calls, 0);
});

test('an unaffordable transcript batch retains its allowance for the next time window', async t => {
  const { delivery } = await fixture(t);
  const data = speech(2);
  const firstText = 'Keep the earlier sentence.';
  // The archive retains whitespace, while the compressor receives trimmed sentences.
  data.segments[0].text = firstText + ' '.repeat(1000);
  Object.assign(data.segments[1], { startSeconds: 200, endSeconds: 204, text: 'Keep the later sentence.' });
  const archived = await delivery.archive('batch-too-large', data);
  const objectCosts = [firstText, data.segments[1].text].map((text, i) =>
    estimateTranscriptTokens({ id: `sentence-${i}-0`, startMs: Math.round(data.segments[i].startSeconds * 1000),
      endMs: Math.round(data.segments[i].endSeconds * 1000), text }));
  // One unit below both proportional demands makes the first target exactly its object cost.
  const target = objectCosts[0] + objectCosts[1] + 1;
  const overhead = estimateTranscriptTokens({ ...delivery.deliver(archived), segments: [], delivery: 'compressed',
    compressionMethod: 'semantic_complete_sentences', estimatedTokens: target });
  const availableTokens = overhead + target;
  const calls = [];
  const result = await delivery.deliverWithCompressor(archived, { availableTokens, compress: async input => {
    calls.push(input);
    return { status: 'ok', output: { segments: input.segments } };
  } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].segments.map(unit => unit.text), [data.segments[1].text]);
  assert.equal(calls[0].targetTokens, target);
  assert.ok(result.estimatedTokens <= availableTokens);
});

test('a no-data transcript batch preserves the budget and still sends later time windows', async t => {
  const { delivery } = await fixture(t);
  const data = speech(30);
  for (const [i, segment] of data.segments.entries()) {
    segment.startSeconds += Math.floor(i / 10) * 200;
    segment.endSeconds += Math.floor(i / 10) * 200;
  }
  const archived = await delivery.archive('batch-no-data', data);
  const options = { availableTokens: 1200, jobId: 'compress-batches' };
  async function select(skipFirst) {
    const calls = [];
    const result = await delivery.deliverWithCompressor(archived, { ...options, compress: async input => {
      calls.push(input);
      return { response: skipFirst && calls.length === 1 ? { status: 'skipped', reason: 'no_data' }
        : { status: 'ok', output: { segments: [input.segments[0]] } } };
    } });
    assert.equal(result.delivery, 'compressed');
    assert.ok(result.estimatedTokens <= options.availableTokens);
    return calls;
  }
  const baseline = await select(false);
  const afterSkip = await select(true);
  assert.equal(baseline.length, 3);
  assert.deepEqual(afterSkip.map(input => input.segments), baseline.map(input => input.segments));
  assert.equal(afterSkip.slice(1).reduce((sum, input) => sum + input.targetTokens, 0),
    baseline.reduce((sum, input) => sum + input.targetTokens, 0));
});

test('compressed quotes keep their original times, negations, and speaker even after archive lookup', async t => {
  const { delivery } = await fixture(t);
  const data = speech(2);
  data.segments[0].text = '提问者不是 Alice。';
  data.segments[0].speaker = 'S1';
  data.segments[1].speaker = 'S2';
  const id = 'speaker-archive';
  const archived = await delivery.archive(id, data);
  const range = await delivery.readRange(id, { jobId: id, startSeconds: 0, endSeconds: 9, maxTokens: 300 });
  assert.equal(range.segments[0].speaker, 'S1');
  assert.deepEqual(range.segments[0], archived.segments[0]);
  assert.equal(range.estimatedTokens, countTranscriptPayload(range).tokens);
  assert.equal(range.jobId, id);
});

test('lookup can continue an oversized original caption losslessly by time and offset', async t => {
  const { delivery } = await fixture(t);
  const data = speech(3);
  data.segments[1].text = '片段原文👩🏽‍💻e\u0301  \n'.repeat(175);
  data.segments[1].confidence = 'low';
  await delivery.archive('time-range-transcript', data);
  const range = { startSeconds: 5, endSeconds: 10, maxTokens: 400 };
  let recovered = '';
  let offset = 0;
  let textOffset = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const page = await delivery.readRange('time-range-transcript', { ...range, offset, textOffset });
    assert.equal(page.status, 'ready');
    assert.ok(page.estimatedTokens <= range.maxTokens);
    assert.equal(page.segments[0].startSeconds, data.segments[1].startSeconds);
    assert.equal(page.segments[0].endSeconds, data.segments[1].endSeconds);
    assert.equal(page.segments[0].confidence, 'low');
    recovered += page.segments[0].text;
    if (page.nextOffset === null) break;
    assert.ok(page.nextTextOffset > textOffset);
    ({ nextOffset: offset, nextTextOffset: textOffset } = page);
  }
  assert.equal(recovered, data.segments[1].text);
  await assert.rejects(delivery.readRange('../outside', range), /Invalid transcript archive ID/u);
});
