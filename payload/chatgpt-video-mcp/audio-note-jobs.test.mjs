import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';
import { spectrogramImageGeometry } from './audio-spectrum.mjs';
import { compactAudioAnalysis } from './audio-analysis-delivery.mjs';
import { defaultFrameBudget, estimateImageContextUnits } from './video-frame-budget.mjs';
import { estimateTranscriptTokens } from './transcript-delivery.mjs';

const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));
const sharp = require('sharp');
const splitMusic = {
  status: 'ready', mode: 'music_segments', timelineOffsetSeconds: 2, durationSeconds: 58,
  segments: [
    { status: 'ready', segmentIndex: 2, startSeconds: 0, endSeconds: 25, rhythm: { bpm: 90 },
      tonality: { key: 'C major' }, chords: { mainChords: ['C', 'F'] } },
    { status: 'ready', segmentIndex: 5, startSeconds: 25, endSeconds: 54,
      rhythm: { bpm: 131 }, tonality: { key: 'E minor' }, melody: { medianNote: 'E4' } },
  ],
};

function fixture(t, mediaType, options = {}) {
  const analyses = options.analysis ?? splitMusic;
  const cleaned = Promise.withResolvers();
  let cleanupCount = 0;
  const pitchCalls = [];
  const handlers = new Map();
  const durationSeconds = options.durationSeconds ?? 58;
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, noteMaxAudioSharePercent: 75, ...options.budget },
    idleTimeoutMs: options.idleTimeoutMs,
    prepare: async () => ({ status: 'ok', path: 'fixture', hasAudio: true, mediaType,
      cleanup: async () => { cleanupCount++; cleaned.resolve(); } }),
    plan: async () => ({
      durationSeconds, originalFrameCount: 1, retainedFrameCount: 1, outputFrameCount: 1, decodedFrameCount: 1,
      scanComplete: true, firstFrameSeconds: 0, decodedThroughSeconds: durationSeconds,
      groups: [{ frameIndex: 0, frameSeconds: 0, startSeconds: 0, endSeconds: durationSeconds }],
    }),
    async *decode() {
      const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#000000' } }).jpeg().toBuffer();
      yield { image, frameTimes: [0], columns: 4, rows: 3 };
    },
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
    inspectAudio: async () => options.preflight ?? {},
    transcribe: async () => ({ status: 'ready', segments: [{ startSeconds: 0, endSeconds: 1, text: 'Test speech' }] }),
    analyzeAudio: async (_input, { onMusicAnalysis }) => {
      await options.audioGate;
      onMusicAnalysis?.(analyses);
      return options.returnedAnalysis ?? analyses;
    },
    async transcribeNotes(source, directory, selection) {
      assert.equal(source.path, 'fixture');
      assert.equal(cleanupCount, 0);
      pitchCalls.push(selection);
      const supplied = options.pitchResultForRange?.(selection) ?? options.pitchResult;
      if (supplied) return supplied;
      const count = options.noteCount ?? 1;
      const spacing = (selection.endSeconds - selection.startSeconds) / count;
      const notes = Array.from({ length: count }, (_, index) => {
        const startSeconds = selection.startSeconds + index * spacing;
        return { startSeconds, endSeconds: Math.min(selection.endSeconds, startSeconds +
          Math.max(0.08, Math.min(0.8, spacing * 0.8))), midi: [60, 64, 67, 69, 65][index % 5], amplitude: 0.75 };
      });
      return { status: 'ready', noteCount: notes.length, notes, pitchRange: { minMidi: 60, maxMidi: count > 4 ? 69 : 60 },
        midiPath: join(directory, 'fixture-' + pitchCalls.length + '.mid'), midiTimeline: 'segment_relative' };
    },
  });
  t.after(() => jobs.close());
  registerSmartFrameTools({
    registerTool(name, _options, handler) { handlers.set(name, handler); },
  }, { frameJobs: jobs, video: {} });
  const spec = { conversation: 'notes', localVideoId: 'fixture', mediaType,
    includeSpectrogram: true, durationSeconds, noteTranscription: options.noteTranscription,
    includeTranscript: options.includeTranscript,
    noteTranscriptionMode: options.noteTranscriptionMode, deepAudioAnalysis: options.deepAudioAnalysis };
  const { data: { jobId } } = jobs.start(spec);
  async function ask(selection = {}, conversation = 'notes') {
    const response = await handlers.get('transcribe_audio_notes')({
      jobId, noteTranscriptionMode: options.noteTranscriptionMode ?? 'full', ...selection,
    }, { sessionId: conversation });
    return JSON.parse(response.content[0].text);
  }
  async function readAudio() {
    if (mediaType === 'video') await jobs.read(jobId, 'notes', 0);
    let offset = 0;
    let first;
    while (offset !== null) {
      const page = await jobs.spectrogram(jobId, 'notes', offset);
      if (page.data?.status === 'in_progress') continue;
      assert.ok(page.data, JSON.stringify(page));
      first ??= page.data;
      offset = page.data.nextOffset;
    }
    return first;
  }
  return { jobId, jobs, spec, ask, readAudio, pitchCalls, cleaned: cleaned.promise, cleanupCount: () => cleanupCount };
}

for (const mediaType of ['audio', 'video']) {
  test(`${mediaType} note tool uses stabilized segment indices, original timestamps and individual musical metrics`, async t => {
    const f = fixture(t, mediaType, { returnedAnalysis: { ...splitMusic, segments: splitMusic.segments.slice(1) } });
    assert.equal((await f.ask()).reason, 'music_analysis_required');
    assert.equal((await f.ask({}, 'another-conversation')).status, 'unknown_job');
    const audio = await f.readAudio();
    assert.equal(audio.noteTranscription.tool, 'transcribe_audio_notes');
    assert.deepEqual(audio.noteTranscription.ranges.map(({ segmentIndex, startSeconds, endSeconds }) =>
      [segmentIndex, startSeconds, endSeconds]), [[2, 2, 27], [5, 27, 56]]);
    await wait(20);
    assert.equal(f.cleanupCount(), 0);
    assert.equal((await f.ask({ segmentIndex: 1 })).status, 'invalid_note_segment');
    assert.equal((await f.ask({ segmentIndex: 5, startSeconds: 27, endSeconds: 30 })).status, 'invalid_note_range');
    const selected = await f.ask({ segmentIndex: 5 });
    assert.equal(selected.status, 'ready');
    assert.equal(selected.segments[0].segmentIndex, 5);
    assert.equal(selected.segments[0].startSeconds, 27);
    assert.match(selected.segments[0].score, /C4/);
    assert.equal(selected.segments[0].key, 'E minor');
    assert.equal(selected.segments[0].bpm, 131);
    assert.equal(f.pitchCalls.length, 1);
    assert.equal(f.pitchCalls[0].startSeconds, 25);
    assert.equal(f.pitchCalls[0].endSeconds, 54);
    assert.deepEqual(await f.ask({ segmentIndex: 5 }), selected);
    assert.equal(f.pitchCalls.length, 1);
    const both = await f.ask();
    assert.deepEqual(both.segments.map(({ bpm, key }) => [bpm, key]), [[90, 'C major'], [131, 'E minor']]);
    const precise = await f.ask({ startSeconds: 43, endSeconds: 47 });
    assert.equal(f.pitchCalls.at(-1).startSeconds, 41);
    assert.equal(f.pitchCalls.at(-1).endSeconds, 45);
    assert.equal(precise.segments[0].startSeconds, 43);
  });
}

test('pure audio keeps the continuous range and full MIDI file when context cannot fit the score', async t => {
  const f = fixture(t, 'audio', { noteCount: 300,
    budget: { contextTokens: 15_000, textTokens: 6000, outputReserveTokens: 8000 }, analysis: {
    status: 'ready', content: { kind: 'music' }, analyzedSeconds: 58, rhythm: { bpm: 106 },
  } });
  const page = await f.readAudio();
  assert.deepEqual(page.noteTranscription.ranges, [{ startSeconds: 0, endSeconds: 58, bpm: 106, segmentIndex: 0 }]);
  const result = await f.ask();
  const [segment] = result.segments;
  assert.equal(segment.noteCount, 300);
  assert.equal(result.reason, 'note_retention_too_low');
  assert.match(segment.midiPath, /\.mid$/);
  assert.ok(result.estimatedTokens <= 1000);
});

test('note tool reports missing dependencies without failing DSP or discarding the source', async t => {
  const pitchResult = { status: 'unavailable', reason: 'basic_pitch_not_installed', installCommand: 'fixture install command' };
  const f = fixture(t, 'audio', { pitchResult });
  assert.equal((await f.readAudio()).audioAnalysis.status, 'ready');
  assert.deepEqual(await f.ask(), { jobId: f.jobId, ...pitchResult });
  assert.equal(f.cleanupCount(), 0);
});

test('audio sources retained for notes are released on idle, and skipped BGM is never offered', async t => {
  const f = fixture(t, 'audio', { idleTimeoutMs: 200 });
  assert.ok((await f.readAudio()).noteTranscription);
  assert.equal(f.cleanupCount(), 0);
  await wait(250);
  await f.cleaned;
  assert.equal((await f.ask()).status, 'unknown_job');
  const other = fixture(t, 'audio', { preflight: { reason: 'no_obvious_bgm' } });
  assert.equal((await other.readAudio()).noteTranscription, undefined);
  assert.equal((await other.ask()).reason, 'no_obvious_bgm');
  assert.equal(other.pitchCalls.length, 0);
});

test('after chart delivery the note tool preserves the reason DSP could not supply a score', async t => {
  for (const [analysis, reason] of [
    [{ status: 'ready', content: { kind: 'speech' } }, 'no_music_segments'],
    [{ status: 'ready', mode: 'music_segments', segments: [] }, 'no_music_segments'],
    [{ status: 'omitted_budget' }, 'audio_analysis_omitted_budget'],
    [{ status: 'unavailable', reason: 'audio_analysis_response_budget' }, 'audio_analysis_omitted_budget'],
    [{ status: 'failed', reason: 'audio_analysis_failed' }, 'audio_analysis_failed'],
  ]) {
    const f = fixture(t, 'audio', { analysis, durationSeconds: 180 });
    assert.equal((await f.ask()).reason, 'music_analysis_required');
    const chart = await f.readAudio();
    assert.equal(chart.audioAnalysis.status, analysis.status);
    assert.equal(chart.noteTranscription, undefined);
    assert.equal((await f.ask()).reason, reason);
    assert.equal(f.pitchCalls.length, 0);
  }
});

test('a compacted music offer and its image can replay after later chart pages', async t => {
  const content = { ...splitMusic, compacted: true, segments: splitMusic.segments.slice(1) };
  const f = fixture(t, 'audio', { durationSeconds: 180, returnedAnalysis: content });
  const page = offset => f.jobs.spectrogram(f.jobId, 'notes', offset);
  const first = await page(0);
  const second = await page(first.data.nextOffset);
  const third = await page(second.data.nextOffset);
  assert.equal(third.data.nextOffset, null);
  assert.ok(first.data.audioAnalysis.compacted);
  assert.deepEqual(first.data.noteTranscription.ranges.map(range => range.segmentIndex), [2, 5]);
  assert.equal(second.data.audioAnalysis, undefined);
  assert.deepEqual(await page(0), first);
  assert.deepEqual(await page(1), second);
  assert.deepEqual(await page(2), third);
  assert.equal((await page(3)).error, 'invalid_offset');
});

test('spectrogram pages refuse an undelivered future offset and accept a delivered replay', async t => {
  const f = fixture(t, 'audio', { durationSeconds: 180 });
  const page = offset => f.jobs.spectrogram(f.jobId, 'notes', offset);
  const first = await page(0);
  assert.equal(first.data.nextOffset, 1);
  assert.deepEqual(await page(2), { error: 'invalid_offset', nextOffset: 1 });
  const second = await page(1);
  assert.equal(second.data.nextOffset, 2);
  const third = await page(2);
  assert.equal(third.data.nextOffset, null);
  assert.deepEqual(await page(0), first);
  assert.deepEqual(await page(1), second);
});

test('chart pages remain replayable after releasing a source with no note offer', async t => {
  const f = fixture(t, 'audio', { durationSeconds: 180, preflight: { reason: 'no_obvious_bgm' } });
  const page = offset => f.jobs.spectrogram(f.jobId, 'notes', offset);
  const first = await page(0);
  const second = await page(first.data.nextOffset);
  await page(second.data.nextOffset);
  await Promise.race([f.cleaned, wait(1000)]);
  assert.equal(f.cleanupCount(), 1);
  assert.deepEqual(await page(0), first);
  assert.deepEqual(await page(1), second);
});

test('early stop in a pure audio job reports the sound chart pages actually delivered', async t => {
  const f = fixture(t, 'audio', { durationSeconds: 180, budget: { allowModelEarlyStop: true } });
  const first = await f.jobs.spectrogram(f.jobId, 'notes', 0);
  assert.equal(first.data.nextOffset, 1);
  const { data } = f.jobs.finish(f.jobId, 'notes', 'Enough audio evidence');
  assert.equal(data.status, 'stopped');
  assert.equal(data.spectrogramNextOffset, null);
  assert.equal(data.plannedOutputFrameCount, 0);
  assert.equal(data.deliveredCoverage.kind, 'spectrogram_pages');
  assert.deepEqual(data.deliveredCoverage.covered, [{ startSeconds: 0, endSeconds: first.data.endSeconds }]);
  assert.deepEqual(data.deliveredCoverage.unprocessed, [{ startSeconds: first.data.endSeconds, endSeconds: 180 }]);
});

test('authorized music measures real note demand and delivers cached results within the shared pool', async t => {
  const f = fixture(t, 'video', { noteTranscription: true, noteCount: 8,
    budget: { contextTokens: 25_000, noteMaxAudioSharePercent: 75 } });
  const chart = await f.readAudio();
  assert.equal(chart.noteTranscription.tool, 'transcribe_audio_notes');
  const { data } = await f.jobs.read(f.jobId, 'notes', 0);
  const { budget } = data;
  const notes = await f.ask();
  assert.ok(Math.abs(data.evidenceModeWeights.main - 0.85 / (0.85 + 0.15 * 1.35)) < 1e-9,
    JSON.stringify({ notes, budget }));
  assert.ok(budget.noteTranscriptionContextLimit > 0);
  assert.ok(budget.noteTranscriptionContextLimit <= Math.floor(budget.audioContextLimit * 0.75));
  assert.ok(data.frameMetadataBudget.pictureContextUnits + budget.transcriptTokens + budget.spectrogramContextUsed +
    budget.audioAnalysisTokens + budget.noteTranscriptionContextLimit <= budget.netMediaContextUnits);
  assert.equal(f.pitchCalls.length, 2);
  assert.equal(notes.status, 'ready', JSON.stringify(notes));
  assert.ok(notes.compacted);
  assert.ok(notes.retentionRatio >= 0.5);
  assert.equal(new Set(notes.segments.map(segment => segment.midiPath)).size, 2);
  assert.ok(notes.estimatedTokens <= budget.noteTranscriptionContextLimit);
  assert.equal(f.pitchCalls.length, 2);
  assert.deepEqual(await f.ask(), notes);
  assert.equal(f.pitchCalls.length, 2);
});

test('the 61000-unit media pool covers serialized evidence from every selected track', async t => {
  const f = fixture(t, 'video', { noteTranscriptionMode: 'full', noteCount: 24, includeTranscript: true,
    budget: { frameSheetMetadataUnits: 0 } });
  const { data: frame } = await f.jobs.read(f.jobId, 'notes', 0);
  const chart = await f.readAudio();
  const speech = (await f.jobs.transcript(f.jobId, 'notes', { offset: 0 })).data;
  const notes = await f.ask();
  assert.equal(frame.status, 'completed');
  assert.equal(chart.audioAnalysis.status, 'ready');
  assert.equal(speech.status, 'ready');
  assert.equal(notes.status, 'ready');
  const { budget, frameMetadataBudget, visualBudgetUsed } = frame;
  const { width, height } = chart.spectrogram;
  const used = visualBudgetUsed.imageTokens + estimateTranscriptTokens(frame) +
    estimateImageContextUnits(width, height, budget.modelProfile) + estimateTranscriptTokens(chart) +
    estimateTranscriptTokens(speech) + estimateTranscriptTokens(notes);
  assert.equal(frameMetadataBudget.chargedMetadataUnits, estimateTranscriptTokens(frame));
  assert.equal(budget.netMediaContextUnits, 61_000);
  assert.ok(used <= budget.netMediaContextUnits);
});

test('picture delivery includes note usage from an earlier on-demand call', async t => {
  const f = fixture(t, 'video');
  const chart = await f.jobs.spectrogram(f.jobId, 'notes', 0);
  assert.equal(chart.data.audioAnalysis.status, 'ready');
  const notes = await f.ask();
  assert.equal(notes.status, 'ready');
  const frame = await f.jobs.read(f.jobId, 'notes', 0);
  assert.equal(frame.data.budget.noteTranscriptionTokens, notes.estimatedTokens);
  assert.equal(frame.data.frameMetadataBudget.estimatedMetadataUnits, estimateTranscriptTokens(frame.data));
  assert.deepEqual(await f.jobs.read(f.jobId, 'notes', 0), frame);
});

test('excerpts mode keeps independent MIDI files and off never starts additional inference', async t => {
  const f = fixture(t, 'video', { noteTranscriptionMode: 'excerpts', noteCount: 20 });
  await f.readAudio();
  const { data } = await f.jobs.read(f.jobId, 'notes', 0);
  assert.equal(data.noteTranscriptionMode, 'excerpts');
  const notes = await f.ask();
  assert.equal(notes.status, 'ready', JSON.stringify(notes));
  assert.equal(notes.modeUsed, 'excerpts');
  assert.ok(notes.segments.every(segment => segment.excerpts?.length > 0));
  assert.equal(new Set(notes.segments.map(segment => segment.midiPath)).size, 2);
  assert.equal((await f.ask({ noteTranscriptionMode: 'off' })).reason, 'note_transcription_off');
  assert.equal(f.pitchCalls.length, 2);
});

test('a retention fuse returns MIDI locations and makes the entire note reservation available to other evidence', async t => {
  const segments = Array.from({ length: 8 }, (_, index) => ({
    segmentIndex: index, startSeconds: index * 7, endSeconds: (index + 1) * 7,
    status: 'ready', rhythm: { bpm: 120 },
  }));
  const options = { analysis: { ...splitMusic, segments }, noteCount: 24,
    budget: { contextTokens: 15_400, noteMaxAudioSharePercent: 25 } };
  const fused = fixture(t, 'audio', { ...options, noteTranscriptionMode: 'full' });
  const off = fixture(t, 'audio', options);
  const fusedChart = await fused.readAudio();
  const offChart = await off.readAudio();
  const { data: fusedJob } = await fused.jobs.read(fused.jobId, 'notes', 0);
  const { data: offJob } = await off.jobs.read(off.jobId, 'notes', 0);
  assert.equal(fusedJob.budget.noteTranscriptionContextLimit, 0);
  assert.deepEqual(fusedJob.evidenceModeWeights, offJob.evidenceModeWeights);
  assert.equal(fusedChart.samplesPerSecond, offChart.samplesPerSecond);
  assert.equal(fusedChart.windowCount, offChart.windowCount);
  const dspDemand = compactAudioAnalysis(options.analysis).estimatedTokens;
  for (const { budget } of [fusedJob, offJob]) {
    assert.equal(budget.audioAnalysisContextLimit,
      Math.min(dspDemand, budget.evidenceContextUnits - budget.spectrogramContextUsed - budget.transcriptTokens));
  }
  const notes = await fused.ask();
  assert.equal(notes.reason, 'note_retention_too_low', JSON.stringify(notes));
  assert.equal(notes.estimatedTokens, 0);
  assert.equal(new Set(notes.segments.map(segment => segment.midiPath)).size, 8);
  assert.equal(fused.pitchCalls.length, 8);
  assert.equal(off.pitchCalls.length, 0);
});

test('unavailable Basic Pitch and absent music release the entire reserved note share', async t => {
  for (const options of [
    { pitchResult: { status: 'unavailable', reason: 'basic_pitch_not_installed' } },
    { preflight: { reason: 'no_obvious_bgm' } },
    { deepAudioAnalysis: false },
  ]) {
    const f = fixture(t, 'video', { noteTranscription: true, ...options });
    const chart = await f.readAudio();
    const { data } = await f.jobs.read(f.jobId, 'notes', 0);
    assert.equal(data.budget.noteTranscriptionContextLimit, 0);
    const alpha = options.deepAudioAnalysis === false ? 0.70 : 1;
    assert.ok(Math.abs(data.evidenceModeWeights.main - 0.85 / (0.85 + 0.15 * alpha)) < 1e-9);
    if (options.pitchResult) {
      assert.equal(chart.audioAnalysis.status, 'ready');
      assert.equal((await f.ask()).reason, 'basic_pitch_not_installed');
      assert.equal(f.pitchCalls.length, 1);
    } else {
      assert.equal(chart.noteTranscription, undefined);
      assert.equal((await f.ask()).reason, options.preflight?.reason ?? 'deep_audio_analysis_disabled');
      assert.equal(f.pitchCalls.length, 0);
    }
  }
});

test('a reply authorizing all detected music can join the same job before budget allocation', async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const f = fixture(t, 'video', { audioGate: gate.promise });
  const { data: updated } = f.jobs.start({ ...f.spec, noteTranscription: true });
  assert.equal(updated.jobId, f.jobId);
  assert.equal(updated.noteTranscriptionRequested, true);
  assert.equal(f.pitchCalls.length, 0);
  gate.resolve();
  await f.readAudio();
  const { data } = await f.jobs.read(f.jobId, 'notes', 0);
  assert.ok(data.budget.noteTranscriptionContextLimit > 0);
  assert.equal((await f.ask()).status, 'ready');
  assert.equal(f.pitchCalls.length, 2);
});

test('opening or upgrading notes after allocation reuses the job and advertises an on-demand call', async t => {
  for (const planned of ['off', 'excerpts']) {
    const f = fixture(t, 'video', { noteTranscriptionMode: planned, noteCount: 20 });
    const firstPage = await f.jobs.read(f.jobId, 'notes', 0);
    assert.equal(firstPage.data.status, 'completed');
    const request = { ...f.spec, noteTranscriptionMode: 'full' };
    const { data: waitingForMusic } = f.jobs.start(request);
    assert.equal(waitingForMusic.jobId, f.jobId);
    assert.equal(waitingForMusic.noteTranscriptionFollowUp.readAudioAnalysisFirst, true);
    await f.readAudio();
    const { data: updated } = f.jobs.start(request);
    assert.equal(updated.jobId, f.jobId);
    assert.deepEqual(updated.noteTranscriptionFollowUp, {
      tool: 'transcribe_audio_notes', arguments: { jobId: f.jobId, noteTranscriptionMode: 'full' },
    });
    const notes = await f.ask(updated.noteTranscriptionFollowUp.arguments);
    assert.equal(notes.status, 'ready', JSON.stringify({ planned, notes }));
    assert.ok(notes.modeUsed === 'full' || notes.downgradedToExcerpts === true);
  }
});

test('omitted notes mode follows the planned mode or runs a full on-demand request after off', async t => {
  for (const planned of ['off', 'excerpts']) {
    const f = fixture(t, 'audio', { noteTranscriptionMode: planned, noteCount: planned === 'excerpts' ? 20 : 1 });
    await f.readAudio();
    const notes = await f.ask({ noteTranscriptionMode: undefined });
    assert.equal(notes.status, 'ready', JSON.stringify({ planned, notes }));
    assert.equal(notes.modeUsed, planned === 'off' ? 'full' : 'excerpts');
    assert.equal((await f.ask({ noteTranscriptionMode: 'off', noteTranscription: true })).reason, 'note_transcription_off');
  }
});

test('segment selection stays independent when precomputed notation is unavailable', async t => {
  const empty = { status: 'ready', noteCount: 0, notes: [], midiPath: 'empty.mid' };
  const mixed = fixture(t, 'audio', { noteTranscriptionMode: 'full', noteCount: 16,
    pitchResultForRange: ({ startSeconds }) => startSeconds > 0 ? empty : undefined });
  await mixed.readAudio();
  const usable = await mixed.ask({ segmentIndex: 2 });
  assert.equal(usable.status, 'ready', JSON.stringify(usable));
  assert.equal(usable.segments[0].segmentIndex, 2);
  assert.equal(mixed.pitchCalls.length, 2);
  const unavailable = await mixed.ask({ segmentIndex: 5 });
  assert.equal(unavailable.segments[0].reason, 'no_notes_detected');
  assert.equal(unavailable.segments[0].midiPath, 'empty.mid');
  assert.equal(mixed.pitchCalls.length, 2);

  const allWeak = fixture(t, 'audio', { noteTranscriptionMode: 'full',
    pitchResultForRange: ({ startSeconds, endSeconds }) => endSeconds - startSeconds > 10 ? empty : undefined });
  await allWeak.readAudio();
  const failed = await allWeak.ask({ segmentIndex: 2 });
  assert.equal(failed.reason, 'no_notes_detected');
  assert.equal(failed.segments.length, 1);
  const selected = await allWeak.ask({ startSeconds: 25, endSeconds: 29 });
  assert.equal(selected.status, 'ready', JSON.stringify(selected));
  assert.equal(allWeak.pitchCalls.length, 3);

  const noModel = fixture(t, 'audio', { noteTranscriptionMode: 'full',
    pitchResult: { status: 'unavailable', reason: 'basic_pitch_model_unavailable' } });
  await noModel.readAudio();
  assert.equal((await noModel.ask({ segmentIndex: 5 })).reason, 'basic_pitch_model_unavailable');
  assert.equal(noModel.pitchCalls.length, 1);
});
