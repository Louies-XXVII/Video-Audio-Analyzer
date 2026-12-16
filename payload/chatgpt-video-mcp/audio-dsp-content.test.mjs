import assert from 'node:assert/strict';
import test from 'node:test';
import { contentKind } from './audio-dsp/analyze.js';

function windowContent({ keyConfidence, voicedFraction, lowBandShare, vocalBandShare = 0.7 }) {
  return contentKind({
    rhythm: { tracked: { pulseClarity: 3 }, tempo: { score: 0.2 } },
    structure: { sections: [{ lowBandShare, vocalBandShare }] },
    tonal: { key: { key: 'C major', confidence: keyConfidence }, melody: { voicedFraction } },
  });
}

test('beatless music passes with a stable key supported by pitch or low frequencies', () => {
  const pitches = windowContent({ keyConfidence: 0.55, voicedFraction: 0.3, lowBandShare: 0.08 });
  const bass = windowContent({ keyConfidence: 0.65, voicedFraction: 0.1, lowBandShare: 0.18 });
  for (const result of [pitches, bass]) {
    assert.equal(result.kind, 'music');
    assert.equal(result.score, 3, 'the music decision is supported even below the ordinary score threshold');
    assert.doesNotMatch(result.reasons.join(' '), /脉冲不清晰|速度不自证/);
  }
});

test('moderate tonal evidence avoids the double rhythm penalty in beatless windows', () => {
  const result = windowContent({ keyConfidence: 0.45, voicedFraction: 0.45, lowBandShare: 0.18 });
  assert.equal(result.kind, 'music');
  assert.equal(result.score, 4);
  const softer = windowContent({ keyConfidence: 0.35, voicedFraction: 0.25, lowBandShare: 0.18 });
  assert.equal(softer.kind, 'unclear');
  assert.equal(softer.score, 3);
});

test('vocal-band speech without a stable key retains the rhythm penalties', () => {
  const result = windowContent({ keyConfidence: 0.34, voicedFraction: 0.45, lowBandShare: 0.1 });
  assert.equal(result.kind, 'speech');
  assert.equal(result.score, -4);
  assert.match(result.reasons.join(' '), /人声频段占.*脉冲不清晰.*速度不自证/);
});
