import assert from 'node:assert/strict';
import test from 'node:test';
import { spectrogramImageGeometry } from './audio-spectrum.mjs';
import { readFrameTranscript } from './frame-transcript.mjs';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';
import { createVocalSeparation } from './vocal-separation.mjs';

test('vocal recovery runs before fusion while diarization and the private raw archive retain original ASR', async () => {
  const segments = [{ start: 0, end: 6, text: 'Intact introduction' },
    { start: 17, end: 21, text: 'Wrong lyric', confidence: 'low' }];
  let original;
  const reading = await readFrameTranscript({ path: 'fixture', hasAudio: true }, 'fixture-directory', undefined,
    async () => ({ status: 'ok', transcript: { language: 'en', segments } }), {
      selection: 'video-extract', durationMs: 48_000,
      refineRaw: async raw => {
        original = raw;
        return [{ startSeconds: 0, endSeconds: 6, text: 'Would replace intact speech' },
          { startSeconds: 17, endSeconds: 21, text: 'Recovered lyric' }];
      },
      labelSpeakers: async (raw, fused) => {
        assert.equal(raw, original);
        assert.deepEqual(raw.segments.map(item => item.text), ['Intact introduction', 'Wrong lyric']);
        return { ...fused, segments: fused.segments.map((segment, index) => ({ ...segment, speaker: `S${index + 1}` })) };
      },
    });
  assert.deepEqual(reading.segments.map(item => [item.text, item.speaker]),
    [['Intact introduction', 'S1'], ['Recovered lyric', 'S2']]);
  assert.deepEqual(reading.rawTranscript.segments.map(item => [item.text, item.speaker]),
    [['Intact introduction', undefined], ['Wrong lyric', undefined]]);
  assert.deepEqual(reading.fusedTranscript.segments, reading.segments);
});

for (const failedSeparation of [false, true]) {
  test(`the audio job keeps the mix for DSP and uses ${failedSeparation ? 'the mix after a failure' : 'the timed instrumental for notes'}`, async t => {
    const reads = [];
    const engineJob = { hasExternalProvider: () => false };
    const source = { status: 'ok', mediaType: 'audio', path: 'mix.wav', hasAudio: true };
    const durationSeconds = 42;
    const stem = { path: 'instrumental.wav', originMs: 2000, sampleRate: 16000, sampleCount: 640000 };
    const jobs = createSmartFrameJobs({
      engineAdapter: { createJob: () => engineJob },
      vocalSeparation: {
        available: instance => instance === engineJob,
        async separate(spec) {
          reads.push(['separator', spec.source === source, spec.range.vocals, spec.range.instrumental]);
          if (failedSeparation) throw new Error('Injected worker failure');
          return { instrumental: stem };
        },
      },
      budget: { ...defaultFrameBudget, noteMaxAudioSharePercent: 75 },
      prepare: async () => source,
      inspectAudio: async () => ({}),
      async analyzeAudio(input) {
        reads.push(['dsp', input]);
        return { status: 'ready', content: { kind: 'music' }, analyzedSeconds: 40, timelineOffsetSeconds: 2, rhythm: { bpm: 120 } };
      },
      async renderSpectrogram(input, options) {
        reads.push(['chart', input.audioPath ?? input.path]);
        return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(options.pointCount) };
      },
      async transcribeNotes(input, _directory, { startSeconds, endSeconds }) {
        reads.push(['notes', input.path, startSeconds, endSeconds]);
        return { status: 'ready', noteCount: 1, notes: [{ midi: 60, amplitude: 0.8, startSeconds, endSeconds: startSeconds + 0.5 }],
          pitchRange: { minMidi: 60, maxMidi: 60 }, midiTimeline: 'segment_relative', midiPath: 'fixture.mid',
          startSeconds, endSeconds };
      },
    });
    t.after(() => jobs.close());
    const { data: start } = jobs.start({ url: 'https://fixture.test/music', mediaType: 'audio', durationSeconds,
      noteTranscriptionMode: 'full', conversation: 'mix-check', includeTranscript: false });
    const { data: audio } = await jobs.spectrogram(start.jobId, 'mix-check', 0);
    assert.equal(audio.audioAnalysis.status, 'ready');
    const { data: notes } = await jobs.transcribeNotes(start.jobId, 'mix-check', { noteTranscriptionMode: 'full' });
    assert.equal(notes.segments[0].status, 'ready', JSON.stringify(notes));
    assert.equal(notes.segments[0].startSeconds, 2);
    assert.deepEqual(reads.filter(([stage]) => stage !== 'chart'), [
      ['dsp', 'mix.wav'], ['separator', true, undefined, true],
      ['notes', failedSeparation ? 'mix.wav' : 'instrumental.wav', 0, 40],
    ]);
    assert.ok(reads.some(([stage, name]) => stage === 'chart' && name === 'mix.wav'));
  });
}

test('preauthorized vocals and score share one engine request and retry ASR once per music range', async t => {
  const requests = [];
  const vocalReads = [];
  const noteReads = [];
  const coverage = { musicCoverage: 1, musicRanges: [{ startMs: 2000, endMs: 42000 }] };
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, noteMaxAudioSharePercent: 75 },
    engineAdapter: { createJob: ({ jobId }) => ({
      jobId, hasExternalProvider: slot => slot === 'audio_separation',
      async run({ input }) {
        requests.push(input);
        return { response: { status: 'ok', output: { stems: input.stems.map(({ role, outputRef }) => ({
          role, audioRef: outputRef, originMs: 2000, sampleRate: 16000, sampleCount: 640000,
        })) } }, assets: new Map(input.stems.map(({ role }) => [role, { path: `${role}.wav` }])) };
      },
    }) },
    vocalSeparation: createVocalSeparation({ prepareAudio: async () => ({ path: 'zero-based.wav', durationMs: 42000 }) }),
    prepare: async () => ({ status: 'ok', mediaType: 'audio', path: 'mix.wav', hasAudio: true }),
    inspectAudio: async () => coverage,
    analyzeAudio: async () => ({ status: 'ready', content: { kind: 'music' },
      analyzedSeconds: 40, timelineOffsetSeconds: 2, rhythm: { bpm: 120 } }),
    async transcribe(_source, _directory, _signal, _override, { refineRaw }) {
      const raw = { status: 'ready', segments: [
        { startSeconds: 5, endSeconds: 7, text: 'Uncertain lyrics A', confidence: 'low' },
        { startSeconds: 15, endSeconds: 17, text: 'Uncertain lyrics B', confidence: 'low' },
      ] };
      await refineRaw(raw, async (stem, range) => {
        vocalReads.push([stem.path, range]);
        return raw;
      });
      return raw;
    },
    async renderSpectrogram(_input, options) {
      return { status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(options.pointCount) };
    },
    async transcribeNotes(input, _directory, range) {
      noteReads.push([input.path, range.startSeconds, range.endSeconds]);
      return { status: 'ready', noteCount: 0, notes: [], startSeconds: 0, endSeconds: 40, midiPath: 'silent.mid' };
    },
  });
  t.after(() => jobs.close());
  const { data: { jobId } } = jobs.start({ url: 'https://fixture.test/authorized-music', mediaType: 'audio',
    durationSeconds: 42, noteTranscriptionMode: 'full', conversation: 'both-stems', includeTranscript: true });
  await jobs.spectrogram(jobId, 'both-stems', 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].stems.map(stem => stem.role), ['vocals', 'instrumental']);
  assert.deepEqual(vocalReads, [['vocals.wav', { startMs: 5000, endMs: 17000 }]]);
  assert.deepEqual(noteReads, [['instrumental.wav', 0, 40]]);
});
