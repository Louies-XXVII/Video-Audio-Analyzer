const PITCH_CLASSES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const CHORDS = [
  ['', [0, 4, 7]], ['m', [0, 3, 7]], ['dim', [0, 3, 6]], ['aug', [0, 4, 8]],
  ['sus2', [0, 2, 7]], ['sus4', [0, 5, 7]], ['7', [0, 4, 7, 10]], ['m7', [0, 3, 7, 10]],
];
const TICKS_PER_BEAT = 4;
const MINIMUM_AMPLITUDE = 0.12;
const BAR_REPETITION_THRESHOLD = 0.86;
const EXCERPT_ROLES = [
  ['intro', 'peak', 'transition', 'outro'], ['intro', 'peak', 'transition'], ['intro', 'peak', 'outro'],
  ['intro', 'peak'], ['intro', 'outro'], ['peak', 'transition'], ['transition', 'outro'],
];

const round = (number, digits = 3) => Number(number.toFixed(digits));
const pitchName = pitch => PITCH_CLASSES[pitch % 12] + (Math.floor(pitch / 12) - 1);

function gridFor(range, offset) {
  const knownTempo = Number.isFinite(range.bpm) && range.bpm >= 20 && range.bpm <= 400;
  const bpm = knownTempo ? range.bpm : 120;
  const meter = Number.isSafeInteger(range.beatsPerBar) && range.beatsPerBar >= 2 && range.beatsPerBar <= 12
    ? range.beatsPerBar : 4;
  const tickSeconds = 60 / bpm / TICKS_PER_BEAT;
  const barTicks = meter * TICKS_PER_BEAT;
  const barSeconds = barTicks * tickSeconds;
  const start = range.startSeconds;
  const beatOrigin = Number.isFinite(range.firstBeatSeconds) ? range.firstBeatSeconds + offset : null;
  // Prefer an observed beat phase near the start. B1 may then begin at a clipped pickup.
  const phase = beatOrigin !== null ? (beatOrigin - start) % barSeconds : 0;
  const origin = start + (phase > 0 ? phase - barSeconds : phase);
  const count = Math.max(1, Math.ceil((range.endSeconds - origin) / barSeconds - 1e-8));
  return { bpm, meter, tickSeconds, barTicks, barSeconds, origin, count, knownTempo, start, end: range.endSeconds };
}

function chordName(weights, bass) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const present = weights.flatMap((weight, pitch) => weight >= total * 0.055 && weight > 0 ? [pitch] : []);
  if (present.length < 3) return present.map(pitch => PITCH_CLASSES[pitch]).join('+') || '-';

  let best;
  for (const root of present) {
    for (const [quality, intervals] of CHORDS) {
      const pitches = intervals.map(interval => (root + interval) % 12);
      if (!pitches.every(pitch => present.includes(pitch))) continue;
      const explain = pitches.reduce((sum, pitch) => sum + weights[pitch], 0) / total;
      if (explain < 0.62) continue;
      const score = explain + (root === bass % 12 ? 0.06 : 0) - 0.025 * (pitches.length - 3);
      if (!best || score > best.score) best = { score, label: PITCH_CLASSES[root] + quality };
    }
  }
  return best?.label ?? present.map(pitch => PITCH_CLASSES[pitch]).join('+');
}

function melodyRuns(skyline) {
  let active = -1;
  const runs = [];
  for (let tick = 0; tick <= skyline.length; tick++) {
    const pitch = skyline[tick] ?? -1;
    if (pitch === active) continue;
    if (active !== -1) runs.at(-1).end = tick;
    if (pitch !== -1) runs.push({ tick, pitch });
    active = pitch;
  }
  return runs;
}

function barScore(barNumber, melody, harmony, halfTicks) {
  const line = melody.map(({ tick, pitch, end }) => (tick + 1) + ':' + pitchName(pitch) + '/' + (end - tick));
  const accompaniment = harmony.map(({ bass, chord }, index) => (index * halfTicks + 1) + ':' +
    (bass === null ? '-' : pitchName(bass)) + '/' + chord);
  if (accompaniment[1]?.slice(accompaniment[1].indexOf(':')) === accompaniment[0].slice(accompaniment[0].indexOf(':'))) {
    accompaniment.pop();
  }
  return 'B' + barNumber + ' M ' + (line.join(' ') || '-') + ' | H ' + accompaniment.join(' ');
}

function summarizeBars(grid, notes, offset) {
  const halfTicks = Math.ceil(grid.barTicks / 2);
  const bars = Array.from({ length: grid.count }, () => ({
    skyline: new Int16Array(grid.barTicks).fill(-1),
    halves: Array.from({ length: 2 }, () => ({ bass: null, weights: new Array(12).fill(0) })),
    energy: 0, onsets: 0,
  }));
  let acceptedSignal = 0;
  let rawSignal = 0;
  let quantizationQuality = 0;

  for (const note of notes) {
    if (!Number.isSafeInteger(note.midi) || note.midi < 0 || note.midi > 127) continue;
    const start = Math.max(grid.start, note.startSeconds + offset);
    const end = Math.min(grid.end, note.endSeconds + offset);
    const amplitude = Number.isFinite(note.amplitude) ? note.amplitude : 1;
    if (!(end > start)) continue;
    const intensity = (end - start) * amplitude;
    rawSignal += intensity;
    if (amplitude < MINIMUM_AMPLITUDE || end - start < Math.min(0.095, grid.tickSeconds * 0.65)) continue;

    const unroundedStart = (start - grid.origin) / grid.tickSeconds;
    const unroundedEnd = (end - grid.origin) / grid.tickSeconds;
    const lastTick = grid.count * grid.barTicks;
    const first = Math.min(lastTick - 1, Math.max(0, Math.round(unroundedStart)));
    const finish = Math.min(lastTick, Math.max(first + 1, Math.round(unroundedEnd)));
    const quantizationError = (Math.abs(first - unroundedStart) + Math.abs(finish - unroundedEnd)) / 2;
    quantizationQuality += intensity * (1 - Math.min(1, quantizationError));
    acceptedSignal += intensity;
    bars[Math.floor(first / grid.barTicks)].onsets++;

    for (let tick = first; tick < finish;) {
      const bar = bars[Math.floor(tick / grid.barTicks)];
      const local = tick % grid.barTicks;
      const half = local < halfTicks ? 0 : 1;
      const through = Math.min(finish, tick - local + (half ? grid.barTicks : halfTicks));
      const span = through - tick;
      const harmony = bar.halves[half];
      harmony.bass = Math.min(harmony.bass ?? note.midi, note.midi);
      harmony.weights[note.midi % 12] += span * amplitude;
      bar.energy += span * amplitude;
      for (let i = local; i < local + span; i++) bar.skyline[i] = Math.max(bar.skyline[i], note.midi);
      tick = through;
    }
  }

  return {
    bars: bars.map(({ skyline, halves, energy, onsets }, index) => {
      const melody = melodyRuns(skyline);
      const harmony = halves.map(({ bass, weights }) => ({ bass, chord: chordName(weights, bass) }));
      const chords = [...new Set(harmony.map(half => half.chord))];
      const activity = energy + onsets;
      return { skyline, melody, chords, activity, line: barScore(index + 1, melody, harmony, halfTicks),
        harmonyKey: harmony.map(half => half.bass + '/' + half.chord).join('|') };
    }),
    quality: acceptedSignal > 0 ? 0.85 + 0.10 * quantizationQuality / acceptedSignal +
      0.05 * acceptedSignal / rawSignal : 0,
  };
}

function blockSimilarity(bars, index, prior, length) {
  let matchingHarmony = 0;
  let melody = 0;
  let active = 0;
  for (let bar = 0; bar < length; bar++) {
    const left = bars[index + bar];
    const right = bars[prior + bar];
    if (left.harmonyKey === right.harmonyKey) matchingHarmony++;
    for (const [tick, pitch] of left.skyline.entries()) {
      const other = right.skyline[tick];
      if (pitch === -1 && other === -1) continue;
      active++;
      if (pitch === other) melody++;
    }
  }
  return active ? 0.7 * melody / active + 0.3 * matchingHarmony / length : 0;
}

const barSpan = (first, end) => end - first === 1 ? 'B' + (first + 1) : 'B' + (first + 1) + '-B' + end;

function foldRepetition(bars, phraseLength) {
  const history = new Map();
  const lines = [];
  let similarityLoss = 0;

  function findRepeat(index) {
    for (const size of [8, 4]) {
      if (index + size > bars.length || !bars[index].activity) continue;
      const key = size + ':' + bars[index].harmonyKey;
      for (const prior of history.get(key) ?? []) {
        if (prior + size > index) continue;
        const similarity = blockSimilarity(bars, index, prior, size);
        if (similarity >= BAR_REPETITION_THRESHOLD) return { size, prior, similarity };
      }
    }
  }

  for (let index = 0; index < bars.length;) {
    if (!bars[index].activity) {
      const first = index++;
      while (index < bars.length && !bars[index].activity) index++;
      if (phraseLength === 1 || index - first >= phraseLength) {
        lines.push(barSpan(first, index) + ' rest');
        continue;
      }
      index = first;
    }
    const repeat = findRepeat(index);
    if (repeat) {
      const end = index + repeat.size;
      lines.push(barSpan(index, end) + ' ≈ ' + barSpan(repeat.prior, repeat.prior + repeat.size) + ' (repeat)');
      similarityLoss += (1 - repeat.similarity) * repeat.size / bars.length;
      index = end;
      continue;
    }

    const end = Math.min(bars.length, index + phraseLength);
    const phrase = bars.slice(index, end);
    if (phraseLength === 1) lines.push(phrase[0].line);
    else {
      const harmony = phrase.map(bar => bar.chords.join('/')).join(' ');
      const melody = phrase.map(bar => {
        const pitches = bar.melody.map(run => run.pitch);
        if (!pitches.length) return '-';
        return [...new Set([pitches[0], Math.max(...pitches), pitches.at(-1)])].map(pitchName).join('>');
      }).join(' ');
      lines.push(barSpan(index, end) + ' H ' + harmony + ' | M ' + melody);
    }
    for (let prior = index; prior < end; prior++) {
      if (!bars[prior].activity) continue;
      for (const size of [8, 4]) {
        if (prior + size > bars.length) continue;
        const key = size + ':' + bars[prior].harmonyKey;
        history.set(key, [prior, ...(history.get(key) ?? []).slice(0, 11)]);
      }
    }
    index = end;
  }
  return { score: lines.join('\n'), similarityLoss };
}

function excerptOptions(bars, grid, quality) {
  const sum = bars.reduce((total, bar) => total + bar.activity, 0);
  if (!sum) return [];
  const firstActive = bars.findIndex(bar => bar.activity > 0);
  const lastActive = bars.findLastIndex(bar => bar.activity > 0);
  const activeSpan = lastActive - firstActive + 1;
  const activity = bars.map(bar => bar.activity);
  const transition = activity.map((value, index) => index > 0 ?
    Math.abs(value - activity[index - 1]) / Math.max(1, value + activity[index - 1]) +
    (bars[index].harmonyKey !== bars[index - 1].harmonyKey ? 1 : 0) : 0);

  const candidates = new Map();
  for (const width of [8, 6, 4]) {
    const size = Math.min(width, bars.length);
    const minimum = Math.min(2, Math.floor(activeSpan / size));
    const windows = [];
    let weight = activity.slice(0, size).reduce((total, value) => total + value, 0);
    for (let first = 0; first + size <= bars.length; first++) {
      if (first) weight += activity[first + size - 1] - activity[first - 1];
      if (weight > 1e-6) {
        const center = first + Math.floor(size / 2);
        windows.push({ first, end: first + size, weight, novelty: transition[center] ?? 0 });
      }
    }
    const first = Math.min(firstActive, bars.length - size);
    const last = Math.max(0, lastActive + 1 - size);
    const ranked = {
      intro: windows.filter(window => window.first === first),
      peak: [...windows].sort((a, b) => b.weight - a.weight || a.first - b.first),
      transition: windows.filter(window => window.novelty > 0.07)
        .sort((a, b) => b.novelty - a.novelty || b.weight - a.weight),
      outro: windows.filter(window => window.first === last),
    };

    for (const roles of EXCERPT_ROLES) {
      const selected = [];
      for (const label of roles) {
        const slot = ranked[label].find(window => selected.every(prior => window.first >= prior.end || window.end <= prior.first));
        if (slot) selected.push({ ...slot, label });
      }
      if (selected.length < Math.max(1, minimum)) continue;
      const coveredActivity = selected.reduce((total, excerpt) => total + excerpt.weight, 0);
      selected.sort((a, b) => a.first - b.first);
      const timelineSpread = Math.min(1, (selected.at(-1).end - selected[0].first) / activeSpan);
      // Local score quality plus evidence from energy peaks and structural positions. This is not the
      // percentage of the timeline shown; ranges specify that coverage explicitly.
      const representativeness = 0.45 + 0.28 * Math.min(1, coveredActivity / sum) + 0.13 * timelineSpread +
        0.14 * Math.min(1, selected.length / Math.max(2, Math.min(4, Math.floor(bars.length / 4))));
      const excerpts = selected.map(({ first, end, label }) => ({
        label, firstBar: first + 1, lastBar: end,
        startSeconds: round(Math.max(grid.start, grid.origin + first * grid.barSeconds), 6),
        endSeconds: round(Math.min(grid.end, grid.origin + end * grid.barSeconds), 6),
        score: bars.slice(first, end).map(bar => bar.line).join('\n'),
      }));
      const key = JSON.stringify(excerpts.map(({ firstBar, lastBar }) => [firstBar, lastBar]));
      if (candidates.has(key)) continue;
      candidates.set(key, {
        scoreLevel: 'excerpts', retentionRatio: round(quality * representativeness), excerpts,
      });
    }
  }
  return [...candidates.values()].sort((a, b) => b.retentionRatio - a.retentionRatio ||
    b.excerpts.length - a.excerpts.length);
}

export function buildMusicScore(range, result, offset) {
  const grid = gridFor(range, offset);
  const notes = result.notes ?? [];
  const totalNotes = Number.isSafeInteger(result.noteCount) && result.noteCount > 0 ? result.noteCount : notes.length;
  const { bars, quality } = summarizeBars(grid, notes, offset);
  const rate = Math.min(1, notes.length / Math.max(1, totalNotes));
  const barsQuality = quality * rate;
  const detailed = foldRepetition(bars, 1);
  const outline = foldRepetition(bars, 4);
  const activeBars = bars.filter(bar => bar.activity > 0);
  const contourShare = activeBars.reduce((total, bar) => total + Math.min(1, 3 / Math.max(1, bar.melody.length)), 0) /
    Math.max(1, activeBars.length);
  const scores = [
    { scoreLevel: 'bars', score: detailed.score, retentionRatio: round(barsQuality * (1 - detailed.similarityLoss)) },
    { scoreLevel: 'phrases', score: outline.score, retentionRatio: round((0.55 + 0.25 * contourShare) *
      barsQuality * (1 - outline.similarityLoss)) },
  ];
  return {
    scores, excerpts: excerptOptions(bars, grid, barsQuality),
    grid: {
      bpm: grid.bpm, beatsPerBar: grid.meter, startSeconds: round(grid.origin, 6),
      ...(grid.knownTempo ? {} : { tempoEstimated: true }),
      ...(range.beatsPerBar === grid.meter ? {} : { meterAssumed: true }),
    },
  };
}
