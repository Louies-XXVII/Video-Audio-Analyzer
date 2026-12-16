import assert from 'node:assert/strict';
import test from 'node:test';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';
import { spectrogramImageGeometry } from './audio-spectrum.mjs';
import { countTranscriptPayload, createTranscriptDelivery } from './transcript-delivery.mjs';

test('an audio-only job budgets actual DSP demand before chart render and attaches DSP only at offset zero', async t => {
  const audioAnalysis = { status: 'ready', compacted: false, musicalStructure: { bpm: 120 } };
  const stages = [];
  let selected;
  let visualCalls = 0;
  const noVideo = () => { visualCalls++; throw Error('Audio should never call a video stage'); };
  const frames = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, contextTokens: 80_000, textTokens: 6000, outputReserveTokens: 9000 },
    prepare: async () => ({ status: 'ok', path: 'audio.wav', mediaType: 'audio' }),
    probe: noVideo, plan: noVideo, decode: noVideo, seekKeyframes: noVideo,
    transcribe: async () => ({ status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'Hello' }] }),
    async analyzeAudio(input, options) {
      selected = { input, limit: options.contextLimit };
      stages.push('dsp');
      return audioAnalysis;
    },
    async renderSpectrogram(_source, range) {
      stages.push('chart');
      return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount) };
    },
  });
  t.after(() => frames.close());
  const start = frames.start({ url: 'https://audio.invalid/file.wav', conversation: 'one', durationSeconds: 140,
    mediaType: 'audio', requestedMode: 'keyframes', includeSpectrogram: false, includeTranscript: true }).data;
  assert.equal(start.modeUsed, 'audio');
  assert.equal(start.nextOffset, null);
  assert.equal(start.spectrogramNextOffset, 0);
  const first = await frames.spectrogram(start.jobId, 'one', 0);
  assert.equal(first.data.audioAnalysis.status, 'ready');
  assert.equal(first.data.audioAnalysis.compacted, false);
  assert.deepEqual(first.data.audioAnalysis.musicalStructure, audioAnalysis.musicalStructure);
  assert.equal(first.images.length, 1);
  assert.equal(first.data.nextOffset, 1);
  assert.equal(selected.input, 'audio.wav');
  const { data: { budget } } = await frames.read(start.jobId, 'one', 0);
  assert.equal(budget.netAudioContextUnits, 65_000);
  assert.equal(selected.limit, budget.evidenceContextUnits);
  assert.equal(stages[0], 'dsp');
  assert.equal(stages[1], 'chart');
  assert.deepEqual((await frames.spectrogram(start.jobId, 'one', 0)).data, first.data);
  const second = await frames.spectrogram(start.jobId, 'one', 1);
  assert.ok(!Object.hasOwn(second.data, 'audioAnalysis'));
  const speech = await frames.transcript(start.jobId, 'one', { offset: 0 });
  assert.equal(speech.data.segments[0].text, 'Hello');
  assert.equal(visualCalls, 0);
});

test('audio-only scope on a video skips visual work and respects the independent depth switch', async t => {
  const gates = [];
  const prepared = [];
  let dspCalls = 0;
  let visualCalls = 0;
  const noVideo = () => { visualCalls++; throw Error('Audio should never call a video stage'); };
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    async prepare({ analysisScope, maxHeight }) {
      prepared.push({ analysisScope, maxHeight });
      return { status: 'ok', path: 'video.mp4', mediaType: 'video', hasAudio: true, hasVideo: true };
    },
    probe: noVideo, plan: noVideo, decode: noVideo, seekKeyframes: noVideo,
    async inspectAudio(_path, options) {
      gates.push(options.detectMusic);
      return {};
    },
    async analyzeAudio() {
      dspCalls++;
      return { status: 'ready', content: { kind: 'music' }, rhythm: { bpm: 120 } };
    },
    transcribe: async () => ({ status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'Track speech' }] }),
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(() => jobs.close());
  for (const deepAudioAnalysis of [false, true]) {
    const { data: start } = jobs.start({ mediaType: 'video', analysisScope: 'audio', deepAudioAnalysis, maxHeight: 720,
      conversation: String(deepAudioAnalysis), durationSeconds: 4, includeTranscript: true });
    assert.equal(start.analysisScope, 'audio');
    assert.equal(start.sourceMediaType, 'video');
    assert.equal(start.modeUsed, 'audio');
    assert.equal(start.nextOffset, null);
    assert.equal(start.pageTool, undefined);
    const { data: page, images } = await jobs.spectrogram(start.jobId, String(deepAudioAnalysis), 0);
    assert.equal(page.status, 'completed');
    assert.equal(images.length, 1);
    assert.equal(page.audioAnalysis.status, deepAudioAnalysis ? 'ready' : 'skipped');
    if (!deepAudioAnalysis) {
      assert.equal(page.audioAnalysis.reason, 'deep_audio_analysis_disabled');
      assert.equal(page.noteTranscription, undefined);
      assert.equal(dspCalls, 0);
    }
    const speech = await jobs.transcript(start.jobId, String(deepAudioAnalysis), { offset: 0 });
    assert.equal(speech.data.segments[0].text, 'Track speech');
  }
  assert.deepEqual(gates, [false, true]);
  assert.deepEqual(prepared, [{ analysisScope: 'audio', maxHeight: undefined }, { analysisScope: 'audio', maxHeight: undefined }]);
  assert.equal(dspCalls, 1);
  assert.equal(visualCalls, 0);
});

test('picture failure leaves available spectrogram pages and DSP readable on the same job', async t => {
  const audioAnalysis = { status: 'ready', content: { kind: 'music' }, rhythm: { bpm: 120 } };
  const segments = [{ startSeconds: 0, endSeconds: 3, text: 'Speech on the surviving audio track.' }];
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasVideo: true, hasAudio: true }),
    async probe() { throw Error('Picture cannot be decoded'); },
    analyzeAudio: async () => audioAnalysis,
    transcribe: async () => ({ status: 'ready', segments }),
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(() => jobs.close());
  const { data: { jobId } } = jobs.start({ url: 'https://example.com/video', conversation: 'available-audio',
    mediaType: 'video', analysisScope: 'both', durationSeconds: 140, requestedMode: 'keyframes',
    includeTranscript: true });
  const picture = await jobs.read(jobId, 'available-audio', 0);
  assert.equal(picture.data.status, 'failed');
  assert.equal(picture.data.reason, 'frame_preflight_failed');
  const first = await jobs.spectrogram(jobId, 'available-audio', 0);
  assert.equal(first.data.status, 'ready');
  assert.equal(first.data.nextOffset, 1);
  assert.equal(first.images.length, 1);
  assert.equal(first.data.audioAnalysis.status, 'ready');
  assert.equal(first.data.audioAnalysis.rhythm.bpm, 120);
  assert.equal((await jobs.spectrogram(jobId, 'available-audio', 1)).images.length, 1);
  assert.deepEqual((await jobs.spectrogram(jobId, 'available-audio', 0)).data, first.data);
  const speech = await jobs.transcript(jobId, 'available-audio', { offset: 0 });
  assert.equal(speech.data.status, 'ready');
  assert.deepEqual(speech.data.segments, segments);
});

test('chart retries at a lower sampling rate across the complete audio timeline after a measured wire failure', async t => {
  const attemptedRates = [];
  const durationSeconds = 12.25;
  const frames = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxResponseBytes: 30_000 },
    prepare: async () => ({ status: 'ok', path: 'audio.wav', mediaType: 'audio' }),
    analyzeAudio: async () => ({ status: 'ready', compacted: false }),
    async renderSpectrogram(_source, range) {
      attemptedRates.push(range.pointsPerSecond);
      return { status: 'ok', mimeType: 'image/png', image: Buffer.alloc(range.pointsPerSecond > 10 ? 24_000 : 2_000),
        ...spectrogramImageGeometry(range.pointCount) };
    },
  });
  t.after(() => frames.close());
  const { data: started } = frames.start({ mediaType: 'audio', conversation: 'one', durationSeconds });
  const { data } = await frames.spectrogram(started.jobId, 'one', 0);
  assert.equal(attemptedRates[0], 30);
  assert.equal(attemptedRates.at(-1), 10);
  assert.equal(data.status, 'completed');
  assert.equal(data.samplesPerSecond, 10);
  assert.equal(data.startSeconds, 0);
  assert.equal(data.endSeconds, durationSeconds);
  assert.equal(data.exhaustive, true);
  assert.equal(data.nextOffset, null);
});

test('chart failure still delivers DSP at offset zero for a pure audio source', async t => {
  const frames = createSmartFrameJobs({
    budget: defaultFrameBudget,
    prepare: async () => ({ status: 'ok', path: 'audio.wav', mediaType: 'audio' }),
    analyzeAudio: async () => ({ status: 'ready', compacted: false }),
    renderSpectrogram: async () => ({ status: 'spectrum_unavailable', reason: 'audio_decode_failed' }),
  });
  t.after(() => frames.close());
  const { data: started } = frames.start({ mediaType: 'audio', conversation: 'one', durationSeconds: 5 });
  const { data } = await frames.spectrogram(started.jobId, 'one', 0);
  assert.equal(data.status, 'unavailable');
  assert.equal(data.reason, 'audio_decode_failed');
  assert.equal(data.audioAnalysis.status, 'ready');
  assert.equal(data.nextOffset, null);
});

test('audio-only speech can use more than 20% of the net pool for the chart and retain speech', async t => {
  let dspCalls = 0;
  const config = { ...defaultFrameBudget, contextTokens: 19_000, textTokens: 6000, outputReserveTokens: 9000 };
  const jobs = createSmartFrameJobs({
    budget: config,
    prepare: async () => ({ status: 'ok', path: 'speech.wav', mediaType: 'audio' }),
    inspectAudio: async (_input, { mediaType }) => {
      assert.equal(mediaType, 'audio');
      return { reason: 'no_obvious_bgm' };
    },
    analyzeAudio: async () => { dspCalls++; },
    transcribe: async () => ({ status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'Podcast intro' }] }),
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(() => jobs.close());
  const { data: start } = jobs.start({ mediaType: 'audio', conversation: 'speech', durationSeconds: 140, includeTranscript: true });
  const first = await jobs.spectrogram(start.jobId, 'speech', 0);
  assert.equal(first.images.length, 1);
  assert.equal(first.data.audioAnalysis.status, 'skipped');
  assert.equal(first.data.audioAnalysis.reason, 'no_obvious_bgm');
  assert.equal(first.audioAnalysisContextLimit, 0);
  const { data: read } = await jobs.read(start.jobId, 'speech', 0);
  const { budget } = read;
  assert.equal(budget.outputReserveTokens, 9000);
  assert.ok(budget.transcriptTokens > 0);
  assert.equal(budget.usableContextTokens, config.contextTokens);
  assert.equal(budget.netAudioContextUnits, config.contextTokens - 6000 - 9000);
  assert.ok(budget.spectrogramContextUsed > 0.2 * budget.netAudioContextUnits);
  assert.ok(read.spectrogramBudget.contextLimit >= budget.spectrogramContextUsed);
  assert.equal(budget.spectrogramContextUsed, read.spectrogramBudget.actual.contextUnits);
  assert.ok(budget.spectrogramContextUsed <= budget.spectrogramContextLimit);
  assert.equal(budget.audioTextPool, budget.evidenceContextUnits - budget.spectrogramContextUsed);
  assert.equal(budget.audioAnalysisContextLimit, 0);
  let chart = first;
  while (chart.data.nextOffset !== null) {
    chart = await jobs.spectrogram(start.jobId, 'speech', chart.data.nextOffset);
    assert.equal(chart.images.length, 1);
    assert.ok(!Object.hasOwn(chart.data, 'audioAnalysis'));
  }
  assert.equal(chart.data.status, 'completed');
  assert.equal(chart.data.endSeconds, 140);
  assert.equal((await jobs.read(start.jobId, 'speech', 0)).data.status, 'completed');
  assert.equal((await jobs.transcript(start.jobId, 'speech', { offset: 0 })).data.segments[0].text, 'Podcast intro');
  assert.equal(dspCalls, 0);
});

for (const kind of ['instrumental', 'podcast', 'lyrics_fit', 'lyrics_over_budget']) {
  test(`${kind} shares the text pool dynamically and returns measured unused chart context`, async t => {
    const config = { ...defaultFrameBudget, contextTokens: 11_000, textTokens: 2000, outputReserveTokens: 3000 };
    const isInstrumental = kind === 'instrumental';
    const isPodcast = kind === 'podcast';
    const oversized = kind === 'lyrics_over_budget' || isPodcast;
    const transcript = { status: 'ready', segments: Array.from({ length: oversized ? 60 : 3 }, (_, index) => ({
      startSeconds: 2 * index, endSeconds: 2 * index + 1,
      text: ('Words from a voice with distinct ideas about the rhythm and the river. ').repeat(oversized ? 20 : 1) + index,
    })) };
    const rawDsp = { status: 'ready', rhythm: { bpm: 120 }, tonality: { key: 'C major' },
      melody: { contour: Array.from({ length: oversized ? 660 : 5 }, (_, index) =>
        ({ t: index / 6, note: 'A4', hz: 440 })) } };
    const delivery = createTranscriptDelivery({ archiveDirectory: 'unused-in-memory-fixture' });
    const jobs = createSmartFrameJobs({
      budget: config,
      prepare: async () => ({ status: 'ok', path: 'audio.wav', mediaType: 'audio' }),
      inspectAudio: async () => isPodcast ? { reason: 'no_obvious_bgm' } : {},
      transcriptDelivery: { ...delivery, archive: async (_id, speech) => speech },
      transcribe: async () => isInstrumental ? { status: 'unavailable', reason: 'no_transcribed_speech' } : transcript,
      analyzeAudio: async (_input, { deferCompaction }) => {
        assert.equal(deferCompaction, true);
        return rawDsp;
      },
      renderSpectrogram: async (_source, range) => ({
        status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
      }),
    });
    t.after(() => jobs.close());
    const { data: start } = jobs.start({ mediaType: 'audio', conversation: kind, durationSeconds: 120, includeTranscript: true });
    const first = await jobs.spectrogram(start.jobId, kind, 0);
    assert.equal(first.images.length, 1);
    const { data: speech } = await jobs.transcript(start.jobId, kind, { offset: 0 });
    const { data: { budget, spectrogramBudget } } = await jobs.read(start.jobId, kind, 0);
    const analysis = first.data.audioAnalysis;
    assert.equal(budget.usableContextTokens, 11_000);
    assert.equal(budget.outputReserveTokens, 3000);
    assert.equal(budget.netAudioContextUnits, 6000);
    assert.ok(budget.spectrogramContextUsed > 0);
    assert.ok(budget.spectrogramContextUsed <= spectrogramBudget.contextLimit);
    assert.equal(budget.spectrogramContextUsed, spectrogramBudget.actual.contextUnits);
    assert.equal(budget.audioTextPool, budget.evidenceContextUnits - budget.spectrogramContextUsed);
    assert.ok(budget.transcriptTokens + budget.audioAnalysisTokens <= budget.audioTextPool);
    assert.equal(budget.audioAnalysisTokens, analysis.estimatedTokens ?? 0);
    assert.equal(budget.transcriptTokens, isInstrumental ? 0 : countTranscriptPayload(speech).tokens);
    if (isInstrumental) {
      assert.equal(speech.status, 'unavailable');
      assert.equal(budget.audioAnalysisContextLimit, analysis.estimatedTokens);
    } else {
      assert.equal(speech.delivery, oversized ? 'compressed' : 'raw_only');
      assert.equal(speech.segments[0].startSeconds, 0);
      assert.equal(speech.segments.at(-1).endSeconds, transcript.segments.at(-1).endSeconds);
    }
    if (isPodcast) {
      assert.equal(analysis.reason, 'no_obvious_bgm');
      assert.equal(budget.audioAnalysisContextLimit, 0);
      assert.deepEqual(speech, delivery.deliverForBudget(transcript, {
        availableTokens: budget.audioTextPool, jobId: start.jobId,
      }));
    } else {
      assert.equal(analysis.status, 'ready');
      assert.equal(analysis.rhythm.bpm, 120);
      assert.equal(analysis.compacted, oversized);
      assert.ok(budget.audioAnalysisContextLimit <= budget.audioTextPool - budget.transcriptTokens);
      if (!oversized) assert.equal(budget.audioAnalysisContextLimit, analysis.estimatedTokens);
    }
  });
}

test('pure instrumental paging spends the global pool on DSP beyond removed legacy caps', async t => {
  const rawAnalysis = { status: 'ready', content: { kind: 'music' }, rhythm: { bpm: 96 },
    melody: { contour: Array.from({ length: 3000 }, (_, index) => ({ t: index / 40, note: 'E4', hz: 329.6 })) } };
  assert.ok(countTranscriptPayload(rawAnalysis).tokens > 55_000);
  let contextTokens = 28_000;
  const jobs = createSmartFrameJobs({
    getBudget: () => ({ ...defaultFrameBudget, contextTokens, textTokens: 2000, outputReserveTokens: 7000,
      audioAnalysisMaxTokens: 4000 }),
    prepare: async () => ({ status: 'ok', path: 'music.wav', mediaType: 'audio' }),
    inspectAudio: async () => ({}),
    analyzeAudio: async (_input, { deferCompaction, maxDeliveryTokens }) => {
      assert.equal(deferCompaction, true);
      assert.equal(maxDeliveryTokens, undefined);
      return rawAnalysis;
    },
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(() => jobs.close());
  const spec = { mediaType: 'audio', conversation: 'instrumental', durationSeconds: 75 };
  async function deliver() {
    const { data: start } = jobs.start(spec);
    const { data: { audioAnalysis: analysis } } = await jobs.spectrogram(start.jobId, spec.conversation, 0);
    const { data: { budget } } = await jobs.read(start.jobId, spec.conversation, 0);
    assert.equal(budget.netMediaContextUnits, contextTokens - 9000);
    assert.equal(budget.transcriptTokens, 0);
    assert.equal(Object.hasOwn(budget, 'audioAnalysisMaxTokens'), false);
    assert.equal(analysis.status, 'ready');
    assert.equal(analysis.compacted, true);
    assert.equal(analysis.rhythm.bpm, 96);
    assert.equal(analysis.estimatedTokens, countTranscriptPayload(analysis).tokens);
    assert.ok(analysis.estimatedTokens <= budget.audioTextPool);
    assert.equal(budget.audioAnalysisTokens, analysis.estimatedTokens);
    assert.equal(analysis.melody.contour[0].t, 0);
    assert.equal(analysis.melody.contour.at(-1).t, rawAnalysis.melody.contour.at(-1).t);
    return { jobId: start.jobId, tokens: analysis.estimatedTokens };
  }
  const low = await deliver();
  contextTokens = 64_000;
  const high = await deliver();
  assert.notEqual(high.jobId, low.jobId);
  assert.ok(low.tokens > 4000);
  assert.ok(high.tokens > 12_000);
  assert.ok(high.tokens > low.tokens);
});

for (const reason of ['no_audio', 'silent']) {
  test(`a ${reason} result from preflight skips chart rendering and DSP`, async t => {
    let chartCalls = 0;
    let dspCalls = 0;
    const jobs = createSmartFrameJobs({
      budget: defaultFrameBudget,
      prepare: async () => ({ status: 'ok', path: 'sound.wav', mediaType: 'audio' }),
      inspectAudio: async () => ({ reason }),
      analyzeAudio: async () => { dspCalls++; },
      renderSpectrogram: async () => { chartCalls++; },
    });
    t.after(() => jobs.close());
    const { data: start } = jobs.start({ mediaType: 'audio', conversation: 'silent', durationSeconds: 10 });
    const chart = await jobs.spectrogram(start.jobId, 'silent', 0);
    assert.equal(chart.data.status, 'unavailable');
    assert.equal(chart.data.reason, reason);
    assert.equal(chart.data.nextOffset, null);
    assert.equal(chart.images, undefined);
    assert.equal(chart.data.audioAnalysis.status, 'skipped');
    assert.equal(chart.data.audioAnalysis.reason, reason);
    const { data: read } = await jobs.read(start.jobId, 'silent', 0);
    assert.equal(read.spectrogramEnabled, false);
    assert.equal(read.spectrogramDisabledReason, reason);
    assert.equal(chartCalls, 0);
    assert.equal(dspCalls, 0);
  });
}

test('offset zero compacts an oversized combined response to retain the chart and the core DSP results', async () => {
  const { registerSmartFrameTools } = await import('./tools/smart-frames.mjs');
  const chart = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(26_000) };
  const audioAnalysis = { status: 'ready', compacted: false, engines: ['dsh-better-ears'],
    analyzedSeconds: 20, truncated: false, rhythm: { bpm: 120 },
    melody: { contour: Array.from({ length: 500 }, (_, i) => ({ t: i / 25, note: 'A4', hz: 440 })) } };
  let handler;
  registerSmartFrameTools({
    registerTool(name, _settings, call) { if (name === 'get_video_audio_spectrogram') handler = call; },
  }, {
    video: {},
    frameJobs: {
      async spectrogram() {
        return { maxResponseBytes: 30_000, audioAnalysisContextLimit: 30_000,
          data: { jobId: 'audio', offset: 0, nextOffset: null, status: 'completed', audioAnalysis },
          images: [chart] };
      },
    },
  });
  const reply = await handler({ jobId: 'audio', offset: 0 });
  assert.ok(!reply.isError, reply.content[0].text);
  assert.equal(reply.content[1], chart);
  const data = JSON.parse(reply.content[0].text);
  assert.equal(data.audioAnalysis.compacted, true);
  assert.equal(data.audioAnalysis.rhythm.bpm, 120);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) + 512 <= 30_000);
});
