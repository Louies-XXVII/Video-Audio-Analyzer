import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { readFrameTranscript } from './frame-transcript.mjs';
import { probeLocalMedia } from './local-file-analysis.mjs';
import { linkedSubtitleTracks } from './subtitle-source.mjs';
import { mergeTranscriptWithSubtitles, transcriptAtMediaOffset } from './subtitle-transcript.mjs';
import { createTranscriptDelivery } from './transcript-delivery.mjs';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'subtitle-transcript-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  return directory;
}

test('a fully covered protected transcript exits before a candidate stream probe, download or parser', async () => {
  const linkedTracks = linkedSubtitleTracks({ subtitles: { en: [{ ext: 'vtt', url: 'https://captions.example/text' }] } });
  assert.equal(linkedTracks.length, 1);
  const original = { status: 'ready', language: 'en', source: 'whisper', segments: [
    { startSeconds: 0, endSeconds: 6, text: 'Protected speech', confidence: 'normal' },
  ] };
  const source = { inspectEmbeddedSubtitles: true, subtitleMetadata: { durationMs: 6000, linkedTracks } };
  const forbidden = async () => assert.fail('complete protected ASR must not access subtitle candidates');
  let calls = 0;
  const counted = async () => { calls++; return forbidden(); };
  const merged = await mergeTranscriptWithSubtitles(original, source, undefined, new AbortController().signal, {
    readTrack: counted, probeMetadata: counted,
  });
  assert.equal(calls, 0);
  assert.equal(merged.segments[0].source, 'asr');
  assert.equal(merged.rawTranscript.segments[0].text, 'Protected speech');
});

test('lightweight subtitle discovery runs alongside raw ASR and fused evidence is visible before speaker labeling', async () => {
  const order = [];
  const probed = Promise.withResolvers();
  const rawStarted = Promise.withResolvers();
  const releaseDiarization = Promise.withResolvers();
  const fused = Promise.withResolvers();
  const work = readFrameTranscript({ path: 'fixture', hasAudio: true, inspectEmbeddedSubtitles: true }, 'subtitle-fixture', undefined,
    async () => {
      order.push('raw-asr');
      rawStarted.resolve();
      await probed.promise;
      return { status: 'ok', transcript: { language: 'en', segments: [{ start: 0, end: 2, text: 'One protected line.' }] } };
    }, {
      selection: 'builtin', durationMs: 5000,
      subtitleProbe: async () => {
        order.push('subtitle-metadata');
        await rawStarted.promise;
        probed.resolve();
        return { streams: [], durationMs: 5000 };
      },
      onFused(result) { order.push('fused'); fused.resolve(result); },
      async labelSpeakers(_raw, result) {
        order.push('diarization');
        await releaseDiarization.promise;
        return result;
      },
    });
  const evidence = await fused.promise;
  assert.equal(evidence.segments[0].source, 'asr');
  assert.deepEqual(new Set(order.slice(0, 2)), new Set(['subtitle-metadata', 'raw-asr']));
  releaseDiarization.resolve();
  assert.equal((await work).status, 'ready');
  assert.deepEqual(order.slice(2), ['fused', 'diarization']);
});

test('media and clip clocks match a platform caption once and archive both timelines without private URLs', async t => {
  const directory = await fixture(t);
  const vtt = `WEBVTT\n\n00:00:11.250 --> 00:00:12.550\nKeep the earth in view.\n\n00:00:26.250 --> 00:00:27.550\nKeep the earth in view.\n`;
  const linkedTracks = linkedSubtitleTracks({ subtitles: { en: [{ ext: 'vtt', url: 'https://captions.example/private?v=opaque' }] } });
  let fetches = 0;
  const source = { subtitleClipStartMs: 10000, subtitleMetadata: { durationMs: 4000, remoteDurationMs: 30000,
    audioLanguage: 'en', linkedTracks, loadRemote: async () => { fetches++; return vtt; } } };
  const raw = { status: 'ready', language: 'en', source: 'faster-whisper', segments: [
    { startSeconds: 1.2, endSeconds: 2.6, text: 'Keep the earth in view', confidence: 'low',
      words: [{ startMs: 1200, endMs: 1420, text: 'Keep' }] },
  ] };
  const result = await mergeTranscriptWithSubtitles(raw, source, directory, new AbortController().signal);
  assert.equal(fetches, 1);
  assert.equal(result.segments[0].source, 'subtitle');
  assert.equal(result.segments[0].startSeconds, 1.25);
  const timestamped = transcriptAtMediaOffset(result, 10, 14);
  const delivery = createTranscriptDelivery({ archiveDirectory: join(directory, 'archive') });
  const archived = await delivery.archive('fixture-caption-clip', timestamped);
  assert.equal(archived.status, 'ready');
  assert.deepEqual(archived.segments, [
    { startSeconds: 11.25, endSeconds: 12.55, text: 'Keep the earth in view.', source: 'subtitle', subtitleOrigin: 'manual' },
  ]);
  const restored = await delivery.readRawTranscript('fixture-caption-clip');
  assert.equal(restored.segments[0].startSeconds, 11.2);
  assert.equal(restored.segments[0].words[0].startMs, 11200);
  const saved = await readFile(join(directory, 'archive', 'fixture-caption-clip.json'), 'utf8');
  assert.doesNotMatch(saved, /captions\.example|opaque/);
  assert.equal(JSON.parse(saved).fusedTranscript.subtitleTrack.cues[0].startMs, 11250);
});

test('media offset shifts and clamps words crossing clip boundaries', () => {
  const segment = { startSeconds: -0.2, endSeconds: 1.3, text: 'before start middle end after', words: [
    { startMs: -200, endMs: 0, text: 'before' },
    { startMs: -40, endMs: 120, text: 'start' },
    { startMs: 130, endMs: 800, text: 'middle' },
    { startMs: 895, endMs: 1100, text: 'end' },
    { startMs: 1000, endMs: 1300, text: 'after' },
  ] };
  const speech = { status: 'ready', segments: [segment], rawTranscript: { segments: [segment] } };
  const result = transcriptAtMediaOffset(speech, 10, 11);
  assert.deepEqual(result.segments[0].words, [
    { startMs: 10_000, endMs: 10_120, text: 'start' },
    { startMs: 10_130, endMs: 10_800, text: 'middle' },
    { startMs: 10_895, endMs: 11_000, text: 'end' },
  ]);
  assert.deepEqual(result.rawTranscript.segments, result.segments);
  const unclamped = transcriptAtMediaOffset(speech, 10, 11, false);
  assert.deepEqual(unclamped.segments[0].words, segment.words.map(word =>
    ({ ...word, startMs: word.startMs + 10_000, endMs: word.endMs + 10_000 })));
});

test('reliable alignment chooses one same-language track over the default and ignores a pure translation', async () => {
  const candidates = linkedSubtitleTracks({ subtitles: {
    en: [{ ext: 'vtt', url: 'https://captions.example/default', is_default: true }],
    'en-US': [{ ext: 'vtt', url: 'https://captions.example/alternate' }],
    fr: [{ ext: 'vtt', url: 'https://captions.example/translation' }],
  } });
  const anchors = ['The patient observer named three planets.', 'Only the smallest moon was visible.', 'The telescope continued to track the planet.'];
  const original = { status: 'ready', language: 'en', source: 'whisper', segments: [
    ...anchors.map((text, index) => ({ startSeconds: index * 2, endSeconds: index * 2 + 1, text, confidence: 'normal' })),
    { startSeconds: 7, endSeconds: 8.5, text: 'We saw the moon lift', confidence: 'low' },
  ] };
  const source = { subtitleMetadata: { audioLanguage: 'en', durationMs: 9500, linkedTracks: candidates } };
  const calls = [];
  const result = await mergeTranscriptWithSubtitles(original, source, undefined, new AbortController().signal, {
    requestedLanguage: 'fr',
    readTrack: async ({ track }) => {
      calls.push(track.id);
      const strong = track.id === 'manual-en-US';
      const cue = { id: 'c', startMs: 7000, endMs: 8500, text: strong ? 'We saw the moon lift.' : 'We saw the moon left.' };
      const reliable = anchors.map((text, index) => ({ id: `a-${index}`, startMs: index * 2000, endMs: index * 2000 + 1000, text }));
      return { ...track, cues: strong ? [...reliable, cue] : [cue] };
    },
  });
  assert.deepEqual(calls, ['manual-en', 'manual-en-US']);
  assert.equal(result.fusedTranscript.subtitleTrack.id, 'manual-en-US');
  assert.equal(result.segments.at(-1).text, 'We saw the moon lift.');
  assert.deepEqual(result.segments.slice(0, 3).map(segment => segment.source), ['asr', 'asr', 'asr']);

  let compared = false;
  const fallback = await mergeTranscriptWithSubtitles(original, source, undefined, new AbortController().signal, {
    timeoutMs: 50,
    readTrack: async ({ track, signal }) => {
      if (track.id === 'manual-en') return { ...track, cues: [
        { id: 'fallback', startMs: 7000, endMs: 8500, text: 'We saw the moon lift.' },
      ] };
      compared = true;
      await new Promise(resolve => {
        const watchdog = setTimeout(resolve, 300);
        signal.addEventListener('abort', () => { clearTimeout(watchdog); resolve(); }, { once: true });
      });
    },
  });
  assert.equal(compared, true);
  assert.equal(fallback.fusedTranscript.subtitleTrack.id, 'manual-en');
});

test('the real local probe and demuxer fuse an embedded caption against delayed-audio ASR', async t => {
  const directory = await fixture(t);
  const subtitle = join(directory, 'embedded.srt');
  const path = join(directory, 'delayed.mkv');
  await writeFile(subtitle, '1\n00:00:03,200 --> 00:00:04,500\nWe kept the final line.\n', 'utf8');
  await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x36:rate=5:duration=5',
    '-itsoffset', '3', '-f', 'lavfi', '-i', 'sine=frequency=740:sample_rate=16000:duration=2', '-i', subtitle,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:s:0', 'language=eng', '-disposition:s:0', 'default', path],
  { env: cleanEnv(), timeout: 10_000, windowsHide: true });
  const { subtitleMetadata, hasAudio } = await probeLocalMedia(path, AbortSignal.timeout(8_000));
  assert.equal(hasAudio, true);
  assert.equal(subtitleMetadata.streams.length, 1);
  let asrRuns = 0;
  const speech = await readFrameTranscript({ path, subtitleMetadata, hasAudio }, directory, AbortSignal.timeout(10_000), async () => {
    asrRuns++;
    return { status: 'ok', transcript: { source: 'builtin', language: 'en',
      segments: [{ start: 3.15, end: 4.55, text: 'We kept the final line', confidence: 'low' }] } };
  }, { selection: 'builtin' });
  assert.equal(asrRuns, 1);
  assert.equal(speech.segments[0].startSeconds, 3.2);
  assert.equal(speech.segments[0].subtitleOrigin, 'embedded');
  assert.equal(speech.rawTranscript.segments[0].startSeconds, 3.15);
});
