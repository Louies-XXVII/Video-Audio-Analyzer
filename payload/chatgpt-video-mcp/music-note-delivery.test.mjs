import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverMusicNotes, formatMusicNotes, selectNoteRanges } from './music-note-delivery.mjs';
import { buildMusicScore } from './music-note-score.mjs';

function timedScore(bars, { start = 0, transpose = 0, repeat = 0, name = 'fixture.mid' } = {}) {
  const notes = [];
  for (let bar = 0; bar < bars; bar++) {
    const pattern = repeat ? bar % repeat : bar;
    const time = start + bar * 2;
    for (const pitch of [48, 52, 55]) {
      notes.push({ startSeconds: time, endSeconds: time + 2, midi: pitch + transpose, amplitude: 0.7 });
    }
    for (let tick = 0; tick < 16; tick += 2) {
      notes.push({
        startSeconds: time + tick / 8, endSeconds: time + (tick + 2) / 8, amplitude: 0.75,
        midi: 60 + transpose + Math.floor(pattern / 12) % 12 + (pattern * ((tick % 3) + 1) + tick) % 12,
      });
    }
  }
  notes.sort((left, right) => left.startSeconds - right.startSeconds);
  return { status: 'ready', midiPath: name, noteCount: notes.length, notes };
}

const selection = (bars, startSeconds = 0, extra = {}) =>
  ({ startSeconds, endSeconds: startSeconds + bars * 2, bpm: 120, ...extra });
const jobId = 'fixture-job';

test('full score quantizes the skyline, records bass and harmony, filters fragments, and folds repeated phrases', () => {
  const input = timedScore(16, { repeat: 8 });
  input.notes.push({ startSeconds: 0.125, endSeconds: 0.19, midi: 99, amplitude: 0.02 });
  input.noteCount++;
  const { status, modeUsed, retentionRatio, segments: [segment] } = formatMusicNotes(jobId, [selection(16)], [input]);
  assert.equal(status, 'ready');
  assert.equal(modeUsed, 'full');
  assert.ok(retentionRatio >= 0.85);
  assert.equal(segment.midiPath, input.midiPath);
  assert.equal(segment.noteCount, input.noteCount);
  assert.equal(segment.scoreLevel, 'bars');
  assert.match(segment.score, /B1 M 1:C4\/2/);
  assert.match(segment.score, /\| H 1:C3\/[^\n]+/);
  assert.match(segment.score, /B9-B16 ≈ B1-B8 \(repeat\)/);
  assert.doesNotMatch(segment.score, /D#7/);
  assert.equal(Object.hasOwn(segment, 'notes'), false);
  assert.deepEqual(segment.beatGrid, { bpm: 120, beatsPerBar: 4, startSeconds: 0, meterAssumed: true });
});

test('full score fits the phrase outline first, then automatically switches to representative excerpts', () => {
  const input = timedScore(64);
  const ranges = [selection(64, 2)];
  const options = { offset: 2, maxResponseBytes: 1_000_000 };
  const full = formatMusicNotes(jobId, ranges, [input], options);
  const phrases = formatMusicNotes(jobId, ranges, [input], { ...options, noteTranscriptionContextLimit: 1450 });
  assert.equal(phrases.segments[0].scoreLevel, 'phrases');
  assert.ok(phrases.retentionRatio >= 0.55 && phrases.retentionRatio <= 0.80);
  assert.ok(phrases.estimatedTokens < full.estimatedTokens && phrases.estimatedTokens <= 1450);
  assert.match(phrases.segments[0].score, /B1-B4 H .* \| M /);

  const excerpt = formatMusicNotes(jobId, ranges, [input], { ...options, noteTranscriptionContextLimit: 1100 });
  assert.equal(excerpt.status, 'ready');
  assert.equal(excerpt.modeUsed, 'excerpts');
  assert.equal(excerpt.downgradedToExcerpts, true);
  assert.ok(excerpt.estimatedTokens <= 1100 && excerpt.retentionRatio >= 0.50);
  const [segment] = excerpt.segments;
  assert.equal(segment.midiPath, input.midiPath);
  assert.equal(segment.noteCount, input.noteCount);
  assert.ok(segment.excerpts.length >= 2 && segment.excerpts.length <= 4);
  assert.equal(segment.excerpts[0].startSeconds, 2);
  assert.ok(segment.excerpts.every(clip => clip.lastBar - clip.firstBar + 1 >= 4 &&
    clip.lastBar - clip.firstBar + 1 <= 8 && clip.startSeconds >= 2 && clip.endSeconds <= 130));
  assert.ok(segment.excerpts.slice(1).every((clip, index) => clip.startSeconds >= segment.excerpts[index].endSeconds));
  assert.ok(segment.excerpts.every(clip => /^(intro|peak|transition|outro)$/.test(clip.label)));
  assert.ok(segment.excerpts.every(clip => clip.score.includes(' | H ')));
});

test('multiple music segments retain individual complete MIDI and receive proportional score quotas', async () => {
  const ranges = [selection(8, 0, { segmentIndex: 0 }), selection(32, 20, { segmentIndex: 1 })];
  const inputs = [
    timedScore(8, { name: 'first.mid' }),
    timedScore(32, { start: 20, transpose: 2, name: 'second.mid' }),
  ];
  const calls = [];
  const score = await deliverMusicNotes(jobId, ranges, range => {
    calls.push(range.segmentIndex);
    return inputs[range.segmentIndex];
  }, { mode: 'full', noteTranscriptionContextLimit: 1200, maxResponseBytes: 10_000 });
  assert.deepEqual(calls, [0, 1]);
  assert.equal(score.status, 'ready');
  assert.ok(score.estimatedTokens <= 1200 && score.retentionRatio >= 0.50);
  assert.deepEqual(score.segments.map(({ midiPath, noteCount }) => [midiPath, noteCount]),
    inputs.map(({ midiPath, noteCount }) => [midiPath, noteCount]));
  assert.ok(score.segments.every(segment => segment.scoreLevel === 'phrases'));
  assert.ok(score.segments[1].score.length > score.segments[0].score.length);
});

test('explicit excerpts work and a retention fuse preserves MIDI metadata without consuming the notes pool', async () => {
  const ranges = [selection(64), selection(16, 130, { segmentIndex: 2 })];
  const inputs = [timedScore(64), timedScore(16, { start: 130, transpose: 3, name: 'second.mid' })];
  const excerpt = formatMusicNotes(jobId, ranges, inputs, { mode: 'excerpts' });
  assert.equal(excerpt.modeUsed, 'excerpts');
  assert.equal(excerpt.downgradedToExcerpts, undefined);
  assert.ok(excerpt.segments.every(segment => segment.excerpts.length >= 2));

  const fuse = formatMusicNotes(jobId, ranges, inputs, { mode: 'full', noteTranscriptionContextLimit: 100 });
  assert.equal(fuse.status, 'unavailable');
  assert.equal(fuse.reason, 'note_retention_too_low');
  assert.equal(fuse.estimatedTokens, 0);
  assert.deepEqual(fuse.segments.map(({ midiPath, noteCount }) => [midiPath, noteCount]),
    inputs.map(({ midiPath, noteCount }) => [midiPath, noteCount]));
  assert.ok(fuse.segments.every(segment => !segment.score && !segment.excerpts));

  const off = await deliverMusicNotes(jobId, ranges, () => assert.fail('off invoked the recognizer'), { mode: 'off' });
  assert.equal(off.reason, 'note_transcription_off');
});

test('very incomplete source coverage cannot claim high retention while retaining the full MIDI path', () => {
  const input = timedScore(64);
  const result = formatMusicNotes(jobId, [selection(64)], [{ ...input, notes: input.notes.slice(0, 8) }]);
  assert.equal(result.reason, 'note_retention_too_low');
  assert.equal(result.segments[0].midiPath, input.midiPath);
  assert.equal(result.segments[0].noteCount, input.noteCount);
});

test('zero-note and low-retention segments keep their MIDIs while valid segments share the score budget', () => {
  const ranges = [selection(8, 0, { segmentIndex: 0 }), selection(8, 16, { segmentIndex: 2 }),
    selection(8, 32, { segmentIndex: 4 }), selection(8, 48, { segmentIndex: 6 })];
  const valid = timedScore(8, { name: 'first.mid' });
  const other = timedScore(8, { start: 48, name: 'last.mid', transpose: 3 });
  const uncertain = timedScore(8, { start: 32, name: 'low-retention.mid' });
  const inputs = [valid, { status: 'ready', midiPath: 'zero-notes.mid', noteCount: 0, notes: [] },
    { ...uncertain, notes: uncertain.notes.slice(0, 1) }, other];
  const result = formatMusicNotes(jobId, ranges, inputs, { noteTranscriptionContextLimit: 2300 });
  assert.equal(result.status, 'partial');
  assert.ok(result.estimatedTokens <= 2300 && result.retentionRatio >= 0.5);
  assert.deepEqual(result.segments.map(segment => segment.midiPath), inputs.map(input => input.midiPath));
  assert.deepEqual(result.segments.filter(segment => segment.scoreLevel).map(segment => segment.segmentIndex), [0, 6]);
  for (const [index, reason] of [[1, 'no_notes_detected'], [2, 'note_retention_too_low']]) {
    assert.equal(result.segments[index].status, 'unavailable');
    assert.equal(result.segments[index].reason, reason);
    assert.equal(result.segments[index].score, undefined);
    assert.equal(result.segments[index].excerpts, undefined);
  }
});

test('all completed zero-note segments report no notes while mixed outcomes retain their reasons', () => {
  const ranges = [selection(4, 0, { segmentIndex: 0 }), selection(4, 8, { segmentIndex: 1 })];
  const empty = name => ({ status: 'ready', midiPath: name, noteCount: 0, notes: [] });
  const result = formatMusicNotes(jobId, ranges, [empty('first.mid'), empty('second.mid')]);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'no_notes_detected');
  assert.equal(result.estimatedTokens, 0);
  assert.deepEqual(result.segments.map(({ reason, noteCount, midiPath }) => [reason, noteCount, midiPath]),
    [['no_notes_detected', 0, 'first.mid'], ['no_notes_detected', 0, 'second.mid']]);
  assert.equal(formatMusicNotes(jobId, ranges.slice(0, 1), [empty('first.mid')]).reason, 'no_notes_detected');

  const failed = { status: 'failed', reason: 'music_transcription_failed' };
  const mixedFailure = formatMusicNotes(jobId, ranges, [empty('first.mid'), failed]);
  assert.notEqual(mixedFailure.reason, 'no_notes_detected');
  assert.equal(mixedFailure.segments[1].reason, failed.reason);
  const tooDense = formatMusicNotes(jobId, ranges, [empty('first.mid'), timedScore(4, { start: 8 })],
    { noteTranscriptionContextLimit: 10 });
  assert.equal(tooDense.reason, 'note_retention_too_low');
});

test('explicit note time boundaries use the clipped nonempty interval for parent metadata', () => {
  const range = { startSeconds: 2, endSeconds: 8, segmentIndex: 4, bpm: 123 };
  const plan = { sourceStart: 2, sourceEnd: 8, ranges: [range] };
  assert.deepEqual(selectNoteRanges(plan, { startSeconds: 1.9995, endSeconds: 8.0005 }), { ranges: [range] });
  assert.deepEqual(selectNoteRanges(plan, { startSeconds: 1.9995, endSeconds: 1.9998 }), { error: 'invalid_note_range' });
  assert.deepEqual(selectNoteRanges(plan, { startSeconds: 8.0002, endSeconds: 8.0005 }), { error: 'invalid_note_range' });
  assert.deepEqual(selectNoteRanges(plan, { startSeconds: 1.998, endSeconds: 4 }), { error: 'invalid_note_range' });
});

test('excerpts keep a single active melody inside a long track with silent bars', () => {
  const input = timedScore(1, { start: 22 });
  const result = formatMusicNotes(jobId, [selection(24)], [input], { mode: 'excerpts' });
  assert.equal(result.status, 'ready');
  const [segment] = result.segments;
  assert.equal(segment.excerpts.length, 1);
  const [excerpt] = segment.excerpts;
  assert.ok(excerpt.startSeconds <= 22 && excerpt.endSeconds >= 24);
  assert.match(excerpt.score, /B12 M 1:C4\/2/);
  assert.ok(segment.retentionRatio >= 0.50);
});

test('missing or invalid note counts use the available note list for score retention', () => {
  const input = timedScore(4);
  const range = selection(4);
  const expected = buildMusicScore(range, input, 0);
  assert.ok(expected.scores[0].retentionRatio >= 0.85);

  for (const noteCount of [undefined, null, 0, -1, 0.5, NaN, Infinity, '44', Number.MAX_SAFE_INTEGER + 1]) {
    const score = buildMusicScore(range, { ...input, noteCount }, 0);
    assert.deepEqual(score, expected, `noteCount = ${noteCount}`);
  }

  const incomplete = buildMusicScore(range, { ...input, noteCount: input.notes.length * 2 }, 0);
  assert.ok(incomplete.scores[0].retentionRatio < expected.scores[0].retentionRatio);
});
