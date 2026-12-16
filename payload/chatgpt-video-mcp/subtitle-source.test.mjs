import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  embeddedSubtitleTracks, linkedSubtitleTracks, parseSubtitleTrack, probeSubtitleMetadata, readSubtitleTrack,
  selectSubtitleTrack, subtitleMetadataFromProbe,
} from './subtitle-source.mjs';
import { ffmpegPath } from './windows-runtime.mjs';

const exec = promisify(execFile);
const row = (index, codec_name, language = 'eng', disposition = {}, title) =>
  ({ index, codec_type: 'subtitle', codec_name, tags: { language, title }, disposition });
const srt = '1\n00:00:05,000 --> 00:00:06,500\nLine (literal) <limit>\nNext line\n';

test('text tracks keep their provenance and filter graphics, commentary, forced, translated and described tracks', () => {
  const streams = [
    row(1, 'hdmv_pgs_subtitle'), row(2, 'dvd_subtitle'), row(3, 'dvb_subtitle'),
    row(4, 'subrip', 'eng'), row(5, 'ass', 'zh-Hant', { default: 1 }), row(6, 'ssa', 'eng', { forced: 1 }),
    row(7, 'mov_text', 'eng', { comment: 1 }), row(8, 'webvtt', 'eng', { visual_impaired: 1 }),
    row(9, 'subrip', 'eng', {}, 'Director commentary'), row(10, 'subrip', 'eng', {}, 'English translation'),
    row(11, 'webvtt', 'eng', { default: 1 }), row(12, 'ass', 'eng', {}, 'Automatic ASR'), row(13, 'ass', 'und'),
    { codec_type: 'audio', tags: { language: 'eng' }, disposition: { default: 1 } },
  ];
  const metadata = subtitleMetadataFromProbe({ streams, format: { duration: '9.200', start_time: '2.000' } });
  assert.equal(metadata.audioLanguage, 'en');
  assert.equal(metadata.originSeconds, 2);
  assert.equal(metadata.durationMs, 9200);
  const embedded = embeddedSubtitleTracks(metadata);
  assert.deepEqual(embedded.map(track => track.streamIndex), [4, 5, 11, 12, 13]);
  assert.deepEqual(embedded.map(track => [track.origin, track.confidence]), [
    ['embedded', 'high'], ['embedded', 'high'], ['embedded', 'high'], ['embedded', 'low'], ['embedded', 'low'],
  ]);
  assert.equal(selectSubtitleTrack(embedded, { audioLanguage: 'en-NZ' }).id, 'embedded-11');
  assert.equal(selectSubtitleTrack(embedded, { language: 'zh-hant', audioLanguage: 'en' }).id, 'embedded-5');
  assert.equal(selectSubtitleTrack(embedded, { audioLanguage: 'en',
    reliableAlignment: new Map([['embedded-4', 0.9], ['embedded-11', 0.5]]) }).id, 'embedded-4');
  const linked = linkedSubtitleTracks({
    subtitles: {
      en: [{ ext: 'srt', data: srt }],
      ja: [{ ext: 'vtt', url: 'https://example.test/timedtext?lang=de&tlang=ja' }],
      fr: [{ ext: 'vtt', url: 'https://example.test:8443/captions' }],
      'en-forced': [{ ext: 'vtt', url: 'https://example.test/forced' }],
    },
    automatic_captions: {
      'en-orig': [{ ext: 'vtt', url: 'https://example.test/timedtext?lang=en&tlang=en' }],
      en: [{ ext: 'vtt', url: 'http://example.test/captions' }],
    },
  });
  assert.deepEqual(linked.map(track => [track.id, track.origin, track.language, track.confidence]), [
    ['manual-en', 'manual', 'en', 'high'], ['auto-en-orig', 'auto', 'en', 'low'],
  ]);
  assert.equal(selectSubtitleTrack(linked, { audioLanguage: 'en' }).id, 'manual-en');
});

test('absolute, full media and clip-relative subtitles share one media clock and preserve original cue data', () => {
  const ranges = options => parseSubtitleTrack(srt, { format: 'srt', durationMs: 6250, ...options })
    .map(cue => [cue.startMs, cue.endMs, cue.origStartMs, cue.origEndMs, cue.text]);
  assert.deepEqual(ranges({ originSeconds: 2, clock: 'absolute_pts', clipStartMs: 400 }),
    [[3000, 4500, 5000, 6500, 'Line (literal) <limit>\nNext line']]);
  assert.deepEqual(ranges({ originSeconds: 2, clock: 'media', clipStartMs: 400 }),
    [[5000, 6250, 5000, 6500, 'Line (literal) <limit>\nNext line']]);
  assert.deepEqual(ranges({ originSeconds: 2, clock: 'clip', clipStartMs: 800, clipEndMs: 6000 }),
    [[5800, 6000, 5000, 6500, 'Line (literal) <limit>\nNext line']]);
});

test('VTT MPEG PTS mapping handles the media origin and rollover and rejects an unparseable map', () => {
  const fixture = 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:01.000,MPEGTS:360000\n\n' +
    'cue-12\n00:02.000 --> 00:03.000 align:start\n<v A><b>two &amp; three</b></v>\n';
  const cues = parseSubtitleTrack(fixture, { format: 'vtt', durationMs: 6000, originSeconds: 2 });
  assert.deepEqual(cues.map(cue => [cue.startMs, cue.endMs, cue.origStartMs, cue.originalCueId, cue.text]),
    [[3000, 4000, 2000, 'cue-12', 'two & three']]);
  const wrapped = parseSubtitleTrack(fixture.replace('LOCAL:00:00:01.000,MPEGTS:360000',
    'MPEGTS:90000,LOCAL:00:00:02.000'), { format: 'vtt', durationMs: 6000, originSeconds: (2 ** 33 - 90000) / 90000 });
  assert.deepEqual(wrapped.map(cue => [cue.startMs, cue.endMs]), [[2000, 3000]]);
  assert.equal(parseSubtitleTrack(fixture.replace('MPEGTS:360000', 'MPEGTS:unknown'), { format: 'vtt', durationMs: 6000 }),
    undefined);
});

test('VTT rolls off only adjacent overlapping repetitions and preserves captions, literal punctuation and line breaks', () => {
  const text = 'WEBVTT\n\nNOTE ignore metadata\n\n' +
    '00:00.000 --> 00:02.500\n<v Alice><c.old>We are singing</c></v>\n\n' +
    '00:02.000 --> 00:04.000\n<v Alice>singing <00:02.400>today!\n(again) &lt;outside&gt; <marker></v>\n\n' +
    '00:03.000 --> 00:04.500\n<v B>- today!\n(again) &lt;outside&gt; <marker></v>\n\n' +
    '00:07.000 --> 00:09.500\nWe are singing\n';
  const cues = parseSubtitleTrack(text, { format: 'vtt', durationMs: 9000 });
  assert.deepEqual(cues.map(cue => [cue.text, cue.endMs]), [
    ['We are singing', 2500], ['today!\n(again) <outside> <marker>', 4000],
    ['- today!\n(again) <outside> <marker>', 4500], ['We are singing', 9000],
  ]);
});

test('ASS strips override commands and vector drawing while preserving dialogue punctuation and line breaks', () => {
  const text = '[Events]\nFormat: Layer, Start, End, Style, Text\n' +
    'Comment: 0,0:00:00.00,0:00:01.00,Default,Never show\n' +
    'Dialogue: 0,0:00:02.25,0:00:03.85,Default,{\\an7\\bord2}First (sung) [line], <lim>\\N' +
    '{\\p1}m 0 0 l 10 10{\\pbo0}l 15 20{\\p0}{\\i1}Second{\\i0} {literal}\n';
  const cues = parseSubtitleTrack(text, { format: 'ass', durationMs: 5000 });
  assert.deepEqual(cues.map(cue => [cue.text, cue.startMs, cue.endMs]),
    [['First (sung) [line], <lim>\nSecond {literal}', 2250, 3850]]);
});

test('subtitle readers consume inline captions without a fetch and return no URL or authentication fields', async () => {
  const inline = linkedSubtitleTracks({ subtitles: { en: [{ ext: 'srt', data: srt }] } })[0];
  const never = () => assert.fail('inline data should not be fetched');
  const first = await readSubtitleTrack({ track: inline, durationMs: 8000, loadRemote: never });
  assert.equal(first.cues[0].text, 'Line (literal) <limit>\nNext line');
  const remote = linkedSubtitleTracks({ automatic_captions: { en: [
    { ext: 'srt', url: 'https://example.test/cue?t=private', http_headers: { Referer: 'https://example.test/' } },
  ] } })[0];
  const second = await readSubtitleTrack({ track: remote, durationMs: 8000, loadRemote: track => {
    assert.equal(track, remote);
    return Buffer.from(srt);
  } });
  assert.equal(second.cues[0].origin, 'auto');
  assert.equal(second.cues[0].confidence, 'low');
  assert.deepEqual(Object.keys(second).sort(), ['confidence', 'cues', 'id', 'language', 'origin']);
  assert.equal(await readSubtitleTrack({ track: remote, durationMs: 8000, loadRemote: () => Buffer.from([0xff]) }), undefined);
});

test('FFmpeg extracts the selected embedded track with original timing despite delayed audio', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-subtitle-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(directory, 'track.srt');
  const path = join(directory, 'movie.mkv');
  await writeFile(input, '1\n00:00:04,500 --> 00:00:05,000\nDelayed spoken line\n');
  await exec(ffmpegPath, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    'color=black:size=32x32:rate=10:duration=6', '-itsoffset', '4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
    '-i', input, '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', '-c:s',
    'srt', '-metadata:s:a:0', 'language=eng', '-metadata:s:s:0', 'language=eng',
    '-output_ts_offset', '2', path], { cwd: directory, windowsHide: true, timeout: 20_000 });
  const metadata = await probeSubtitleMetadata(path, { directory });
  assert.equal(metadata.originSeconds, 2);
  assert.equal(metadata.audioLanguage, 'en');
  const track = selectSubtitleTrack(embeddedSubtitleTracks(metadata), { audioLanguage: metadata.audioLanguage });
  const extracted = await readSubtitleTrack({ track, path, directory, ...metadata });
  assert.deepEqual(extracted?.cues.map(cue => [cue.startMs, cue.endMs, cue.origStartMs, cue.text]),
    [[4500, 5000, 6500, 'Delayed spoken line']]);
});

test('rolling VTT removes a repeated prefix across a 50 ms gap and keeps it across a longer gap', () => {
  for (const [start, expected] of [['00:01.050', 'new words'], ['00:01.051', 'same phrase new words']]) {
    const vtt = 'WEBVTT\n\n00:00.000 --> 00:01.000\nFirst same phrase\n\n' +
      start + ' --> 00:02.000\nsame phrase new words\n';
    const cues = parseSubtitleTrack(vtt, { format: 'vtt', durationMs: 3000 });
    assert.equal(cues[1].text, expected);
  }
});

