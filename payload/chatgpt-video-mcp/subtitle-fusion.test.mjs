import assert from 'node:assert/strict';
import test from 'node:test';
import { fuseSubtitleTranscript, needsSubtitleFusion, subtitleAlignmentCoverage } from './subtitle-fusion.mjs';

const asr = (segmentId, startMs, endMs, text, confidence = 'normal', extra) =>
  ({ segmentId, startMs, endMs, text, confidence, ...extra });
const cue = (id, startMs, endMs, text, origin = 'manual', extra) => ({ id, startMs, endMs, text, origin, ...extra });
const fuse = (segments, cues, more) => fuseSubtitleTranscript({ segments, cues, durationMs: 20_000,
  language: 'en', subtitleLanguage: 'eng', ...more });
const subtitles = result => result.segments.filter(item => item.source === 'subtitle');

test('fully covered reliable ASR skips subtitle discovery and guarded gaps or low confidence request it', () => {
  const segments = [{ startSeconds: 0, endSeconds: 10, text: 'Speech without native confidence.' }];
  assert.equal(needsSubtitleFusion({ segments, durationMs: 10_000 }), false);
  assert.equal(needsSubtitleFusion({ segments, durationMs: 10_649 }), false);
  assert.equal(needsSubtitleFusion({ segments, durationMs: 10_650 }), true);
  assert.equal(needsSubtitleFusion({ segments: [{ ...segments[0], confidence: 'very_low' }], durationMs: 10_000 }), true);
  assert.equal(needsSubtitleFusion({ segments: [], durationMs: 10_000 }), true);
});

test('official lyrics replace one low ASR segment with multiple cues, with neither duplicated nor erased refrains', () => {
  const segments = [asr('heard-1', 1000, 3000, 'Raise the lites let the night begin', 'low'),
    asr('heard-2', 8000, 10_000, 'Raise the lites let the night begin', 'low')];
  const track = [cue('first-a', 1000, 1900, 'Raise the lights'), cue('first-dupe', 1000, 1900, 'Raise the lights'),
    cue('first-b', 1900, 3000, 'Let the night begin'), cue('again-a', 8000, 8900, 'Raise the lights'),
    cue('again-b', 8900, 10_000, 'Let the night begin')];
  const actual = fuse(segments, track);
  assert.deepEqual(actual.segments.map(item => [item.startMs, item.source, item.subtitleOrigin, item.text, item.replacedSegmentIds]), [
    [1000, 'subtitle', 'manual', 'Raise the lights', ['heard-1']],
    [1900, 'subtitle', 'manual', 'Let the night begin', ['heard-1']],
    [8000, 'subtitle', 'manual', 'Raise the lights', ['heard-2']],
    [8900, 'subtitle', 'manual', 'Let the night begin', ['heard-2']],
  ]);
  assert.equal(actual.matchedCueCount, 4);
});

test('auto captions never replace normal or unknown or ordinary-low ASR', () => {
  const segments = [asr('normal', 0, 1000, 'Keep every normal word.'), asr('unknown', 1100, 2200, 'Keep the unknown words.', 'unknown'),
    asr('low', 2500, 3500, 'Hear the bell.', 'low'), asr('very-low', 4000, 5200, 'Here the rain fall.', 'very_low')];
  const track = [cue('auto-0', 0, 1000, 'Keep every normal word.', 'auto'),
    cue('auto-1', 1100, 2200, 'Keep the unknown words.', 'auto'), cue('auto-2', 2500, 3500, 'Hear the bell.', 'auto'),
    cue('auto-3', 4000, 5200, 'Hear the rain fall.', 'auto')];
  const actual = fuse(segments, track);
  assert.equal(subtitles(actual).filter(item => item.replacedSegmentIds.some(id => id === 'normal' || id === 'unknown')).length, 0);
  assert.deepEqual(actual.segments.slice(0, 3), segments.slice(0, 3).map(item => ({ ...item, source: 'asr' })));
  assert.deepEqual(subtitles(actual), [{ startMs: 4000, endMs: 5200, text: 'Hear the rain fall.', source: 'subtitle',
    subtitleOrigin: 'auto', confidence: 'low', cueIds: ['auto-3'], replacedSegmentIds: ['very-low'] }]);
  assert.equal(fuse(segments, [{ ...track[2], origin: 'embedded', confidence: 'low' }]).matchedCueCount, 0);
});

test('a cue crossing protected speech is skipped without native words and cut to the anchored suffix with them', () => {
  const nativeWords = [
    [{ startMs: 1000, endMs: 1250, text: 'Keep' }, { startMs: 1260, endMs: 1580, text: 'it' }],
    [{ startMs: 1850, endMs: 2150, text: 'New' }, { startMs: 2150, endMs: 2600, text: 'words' }],
  ];
  const segments = [asr('protected', 1000, 1800, 'Keep it.'), asr('low', 1800, 2700, 'New words!', 'low')];
  const track = [cue('crosses', 1000, 2700, 'Keep it.\nNew words!')];
  assert.equal(fuse(segments, track).matchedCueCount, 0);
  const result = fuse(segments.map((item, i) => ({ ...item, words: nativeWords[i] })), track);
  assert.deepEqual(result.segments.map(({ source, startMs, endMs, text }) => [source, startMs, endMs, text]),
    [['asr', 1000, 1800, 'Keep it.'], ['subtitle', 1850, 2600, 'New words!']]);
  assert.deepEqual(subtitles(result)[0].cueIds, ['crosses']);
  assert.deepEqual(subtitles(result)[0].replacedSegmentIds, ['low']);
  const forged = [{ ...segments[0], words: [{ ...nativeWords[0][0], text: 'Forged' }, nativeWords[0][1]] },
    { ...segments[1], words: nativeWords[1] }];
  assert.equal(fuse(forged, track).matchedCueCount, 0);
  const ligature = fuse([asr('a', 1000, 1500, 'ff', 'normal', { words: [{ startMs: 1000, endMs: 1500, text: 'ff' }] }),
    asr('b', 1500, 2000, 'i', 'low', { words: [{ startMs: 1500, endMs: 2000, text: 'i' }] })],
  [cue('split-grapheme', 1000, 2000, 'ﬃ')]);
  assert.equal(ligature.matchedCueCount, 0);
});

test('median offset requires three matching reliable anchors with small dispersion', () => {
  const phrases = ['This is the first anchor.', 'The second anchor is distinct.', 'The third anchor is also distinct.'];
  const reliable = phrases.map((text, index) => asr(`s-${index}`, 1000 + 3500 * index, 2500 + 3500 * index, text));
  const track = reliable.map((item, index) => cue(`c-${index}`, item.startMs - 500, item.endMs - 500, item.text));
  const segments = [...reliable, asr('low', 12_000, 14_000, 'Correct the last phrase', 'low')];
  track.push(cue('final', 11_500, 13_500, 'Correct the last phrase'));
  assert.equal(subtitleAlignmentCoverage(segments, track, { language: 'en', subtitleLanguage: 'eng' }), 1);
  assert.equal(subtitleAlignmentCoverage(segments, track, { language: 'en', subtitleLanguage: 'zh-CN' }), 0);
  const result = fuse(segments, track);
  assert.equal(result.offsetMs, 500);
  assert.deepEqual(subtitles(result).map(item => [item.startMs, item.endMs]), [[12_000, 14_000]]);
  assert.equal(fuse(segments, track.slice(1)).offsetMs, 0);
  const jittered = track.map((item, index) => ({ ...item, startMs: item.startMs + (index === 0 ? 900 : index === 2 ? -900 : 0),
    endMs: item.endMs + (index === 0 ? 900 : index === 2 ? -900 : 0) }));
  assert.equal(fuse(segments, jittered).offsetMs, 0);
});

test('two-sided exact short-phrase anchors can justify a local shift without changing protected segments', () => {
  const segments = [asr('left', 1000, 2000, 'Before the local shift.'), asr('weak', 4000, 4800, 'Now the turn', 'low'),
    asr('right', 7000, 8000, 'After the local shift.')];
  const track = [cue('left', 1000, 2000, segments[0].text), cue('weak', 4990, 5790, segments[1].text),
    cue('right', 7000, 8000, segments[2].text)];
  const result = fuse(segments, track);
  assert.equal(result.offsetMs, 0);
  assert.deepEqual(subtitles(result).map(item => [item.startMs, item.endMs, item.replacedSegmentIds]), [[4000, 4800, ['weak']]]);
  assert.equal(fuse(segments, track.slice(1), { durationMs: 5500 }).matchedCueCount, 0);
});

test('guarded gaps require suitable time, matching language and voice activity for automatic captions', () => {
  const segments = [asr('a', 0, 1000, 'Protected start.'), asr('b', 3000, 4000, 'Protected end.'),
    asr('uncorrected', 5000, 6000, 'Uncorrected ASR.', 'low')];
  const track = [cue('too-close', 1000, 1700, 'Too close to speech.'), cue('can-fill', 1400, 2300, 'The recovered phrase.', 'auto'),
    cue('covers-retained', 5800, 6600, 'This cue touches unreplaced ASR.'),
    cue('duplicate', 1500, 2400, 'The recovered phrase.', 'auto')];
  assert.equal(fuse(segments, track).matchedCueCount, 0);
  const result = fuse(segments, track, { speechActivity: [{ startMs: 1450, endMs: 2100 }] });
  assert.deepEqual(subtitles(result).map(item => item.cueIds), [['can-fill']]);
  assert.equal(fuse(segments, track, { subtitleLanguage: 'fr', speechActivity: [{ startMs: 1000, endMs: 3000 }] }).matchedCueCount, 0);
  assert.equal(fuse([], [track[1]], { asrUnavailable: true }).matchedCueCount, 1);
  assert.equal(fuse([], [track[1]], { asrUnavailable: true, language: 'auto' }).matchedCueCount, 0);
});

test('a short cue inside a long ASR segment cannot erase the rest of its words', () => {
  const segments = [asr('long', 1000, 11_000, 'One short phrase then many more words that should remain recorded.', 'low')];
  const track = [cue('short', 1200, 2200, 'One short phrase')];
  assert.equal(fuse(segments, track).matchedCueCount, 0);
  assert.equal(fuse(segments, track).segments[0].text, segments[0].text);
  const partial = [asr('largely-aligned', 1000, 4000, 'One short phrase, and more.', 'low')];
  assert.equal(fuse(partial, [cue('partial', 1000, 3400, 'One short phrase')]).matchedCueCount, 0);
  assert.equal(fuse(partial, [cue('music-symbols', 1000, 4000, '♪♪')]).matchedCueCount, 0);
});

test('missing track language can be inferred by a substantial reliable text anchor without shifting the clock', () => {
  const segments = [asr('anchor', 0, 1000, 'A distinct English anchor.'),
    asr('low', 3000, 4000, 'Find the right phrase.', 'low')];
  const track = [cue('anchor', 0, 1000, segments[0].text), cue('low', 3000, 4000, 'Find the right phrase.')];
  const result = fuse(segments, track, { subtitleLanguage: undefined });
  assert.deepEqual(subtitles(result).map(item => item.cueIds), [['low']]);
  assert.equal(result.offsetMs, 0);
  assert.equal(fuse(segments, track.slice(1), { subtitleLanguage: undefined }).matchedCueCount, 0);
});

test('a cue mostly inside an ASR gap clips at the protected padding without a word timestamp', () => {
  const segments = [asr('left', 0, 1000, 'Existing first sentence.'), asr('right', 4000, 5000, 'Existing last sentence.')];
  const track = [cue('new', 1050, 2350, 'This part of the recording was missed.')];
  const result = fuse(segments, track);
  assert.deepEqual(subtitles(result).map(item => [item.startMs, item.endMs, item.text]),
    [[1250, 2350, track[0].text]]);
});

test('a cue crossing the padding on either side of the same retained phrase is deduplicated', () => {
  const text = 'The city council adopted the budget.';
  const segments = [asr('speech', 5000, 7000, text)];
  const track = [cue('before', 3500, 4950, text), cue('after', 7050, 8500, text),
    cue('later-repetition', 8800, 10_000, text)];
  const result = fuse(segments, track);
  assert.deepEqual(subtitles(result).map(item => item.cueIds), [['later-repetition']]);
});

