import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFrameOcr, selectOcrProbeFrames } from './frame-ocr.mjs';

function frame(ptsMs, extra) { return { frameId: `f-${ptsMs}`, ptsMs, ...extra }; }
function row(text, top = 0.28, options = {}) {
  return { text, score: 0.96, box: [0.19, top, 0.81, top + 0.045], ...options };
}

function samples(rowsForFrame) {
  const calls = [];
  const ocr = createFrameOcr({ recognize: async (frames, { probe }) => {
    calls.push({ probe, pts: frames.map(item => item.ptsMs) });
    return frames.map(item => ({ frameId: item.frameId, lines: rowsForFrame(item) }));
  } });
  return { ocr, calls };
}

test('zero cap, audio, no video and empty representative sets bypass OCR availability and inference', async () => {
  let starts = 0;
  const ocr = createFrameOcr({ adapter: { createJob() { starts++; throw new Error('unexpected adapter'); } } });
  const options = { frames: [frame(100)], durationSeconds: 1 };
  for (const settings of [{ ocrMaxTextSharePercent: 0 }, { ocrMinTextSharePercent: 0, ocrMaxTextSharePercent: 0 }, { ocrEngine: 'off' }]) {
    assert.equal(ocr.available({ ...options, settings }), undefined);
    assert.equal((await ocr.analyze({ ...options, settings })).probeCount, 0);
  }
  for (const extra of [{ hasVideo: false }, { analysisScope: 'audio' }, { frames: [] }, { frames: [frame(1000)] }]) {
    assert.equal((await ocr.analyze({ ...options, ...extra })).probeCount, 0);
  }
  assert.equal(starts, 0);
  assert.equal((await ocr.analyze(options)).reason, 'engine_unavailable');
  assert.equal(starts, 1);
});

test('probe sampling includes observed endpoints and picks early ties before reusing prior results', async () => {
  const points = [0, 100, 400, 600, 850, 1000].map(pts => frame(pts));
  assert.deepEqual(selectOcrProbeFrames(points, 120).map(item => item.ptsMs), [0, 400, 1000]);
  assert.equal(selectOcrProbeFrames(points, 481).length, 5);
  const { ocr, calls } = samples(item => [row(`Weather station measured ${item.ptsMs} degrees today.`)]);
  const result = await ocr.analyze({ frames: points, durationSeconds: 1.1 });
  assert.equal(result.status, 'ready');
  assert.deepEqual(calls, [{ probe: true, pts: [0, 400, 1000] }, { probe: false, pts: [100, 600, 850] }]);
  assert.equal(result.probeCount, 3);
  assert.equal(result.recognitionCount, 3);
});

test('OCR probes while speech is pending and waits for fused text before admitting any full run', async () => {
  const caption = 'The new recording includes exactly one sentence.';
  const { ocr, calls } = samples(() => [row(caption, 0.89)]);
  const fused = Promise.withResolvers();
  const readFused = Promise.withResolvers();
  const work = ocr.analyze({ frames: [0, 1000, 2000, 3000, 4000].map(pts => frame(pts)), durationSeconds: 5,
    getTranscript() { readFused.resolve(); return fused.promise; },
  });
  await readFused.promise;
  assert.deepEqual(calls, [{ probe: true, pts: [0, 2000, 4000] }]);
  fused.resolve([{ startMs: 0, endMs: 5000, text: caption }]);
  const status = await work;
  assert.equal(status.reason, 'probe_below_threshold');
  assert.equal(status.recognitionCount, 0);
});

test('the frame OCR stage sends the warm and cold deadlines through to the adapter', async t => {
  t.mock.method(Date, 'now', () => 1_000_000);
  const calls = [];
  const ocr = createFrameOcr({ now: () => 0, adapter: { createJob() {
    return { hasExternalProvider: slot => slot === 'ocr', async run(request, options) {
      calls.push([options.ocrProbe, request.deadlineMs - Date.now(), request.input.frames.length]);
      return { response: { status: 'ok', output: { frames: request.input.frames.map(({ frameId }) => ({
        frameId, lines: [row('Flight controls and engine status', 0.2)],
      })) } } };
    } };
  } } });
  const frames = [0, 1_000, 2_000, 3_000].map(time => frame(time));
  assert.equal((await ocr.analyze({ frames, durationSeconds: 4 })).status, 'ready');
  assert.equal((await ocr.analyze({ frames, durationSeconds: 4, warmProbe: true })).status, 'ready');
  assert.deepEqual(calls, [['cold', 15_000, 3], [undefined, 30_000, 1],
    ['warm', 10_000, 3], [undefined, 30_000, 1]]);
});

test('slow dense OCR uses bounded batches and samples across the timeline within its shared deadline', async () => {
  let now = 0;
  const batches = [];
  const ocr = createFrameOcr({ now: () => now, async recognize(frames, context) {
    batches.push(frames.map(frame => frame.ptsMs));
    const elapsed = frames.length * 2_000;
    assert.ok(elapsed <= context.remainingMs);
    now += elapsed;
    return frames.map(({ frameId, ptsMs }) => ({ frameId, lines: [row('Station pressure measured at ' + ptsMs)] }));
  } });
  const frames = Array.from({ length: 180 }, (_, index) => frame(index * 1000));
  const result = await ocr.analyze({ frames, durationSeconds: 180 });
  assert.equal(result.status, 'partial');
  assert.equal(result.coverageReport.reason, 'ocr_deadline');
  assert.equal(result.coverageReport.recognizedFrames, 60);
  assert.ok(batches.slice(1).every(batch => batch.length <= 10));
  assert.ok(batches.slice(1, 5).some(batch => batch.some(ptsMs => ptsMs > 140_000)));
  assert.equal(now, 120_000);
});

test('a static silent slide contributes information and suppresses its persistent corner watermark', async () => {
  const title = 'Telemetry overview for the polar research station';
  const { ocr, calls } = samples(() => [row(title, 0.18), row('Channel watermark', 0.03, { box: [0.02, 0.03, 0.13, 0.07] })]);
  const result = await ocr.analyze({ hasVideo: true, analysisScope: 'video', durationSeconds: 5,
    frames: [0, 1000, 2000].map(pts => frame(pts)), transcript: undefined });
  assert.equal(result.status, 'ready');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].text, title);
  assert.equal(result.items[0].endMs, 1);
  assert.deepEqual(result.items[0].observations.map(item => item.ptsMs), [0, 1000, 2000]);
  assert.equal(result.coverage, 1);
  assert.equal(result.change, 0);
  assert.equal(result.ocrInformation, title.replaceAll(' ', '').length / 160);
  assert.equal(calls.length, 1);
});

test('unreadable landscape and gallery fixtures do not run full OCR after their probe', async () => {
  const groups = [() => [], () => [row('camera name in noisy frame', 0.2, { score: 0.79 }),
    row('Stock watermark attributed to a gallery site', 0.03, { box: [0.02, 0.03, 0.13, 0.07] }), row('...')]];
  for (const rows of groups) {
    const { ocr, calls } = samples(rows);
    const result = await ocr.analyze({ durationSeconds: 8, frames: [0, 1000, 2000, 3000, 5000].map(pts => frame(pts)) });
    assert.equal(result.reason, 'probe_below_threshold');
    assert.equal(result.recognitionCount, 0);
    assert.deepEqual(calls, [{ probe: true, pts: [0, 2000, 5000] }]);
  }
});

test('a dense singleton meets the exception only with three distinct confident content rows', async () => {
  const strong = [row('Static rainfall trend is measurable across the valley.', 0.22),
    row('The glacier sample contains three distinct layers.', 0.34), row('Coastal temperatures are expected to rise.', 0.47)];
  const options = { durationSeconds: 2, frames: [frame(1000)] };
  assert.equal((await samples(() => strong).ocr.analyze(options)).status, 'ready');
  assert.equal((await samples(() => strong.slice(0, 2)).ocr.analyze(options)).status, 'skipped');
  assert.equal((await samples(() => strong.map(line => ({ ...line, score: 0.86 }))).ocr.analyze(options)).status, 'skipped');
});

test('removes approved burned captions while preserving technical rows, a name strip and changed numbers', async () => {
  const caption = 'The trial result was reviewed yesterday.';
  const number = 'The alarm limit is 120 kg.';
  const name = 'Alice Walker';
  const code = 'const MAX_PRESSURE = 120;';
  const table = 'Valve result 120 kg';
  const { ocr } = samples(() => [row('Technical summary following scheduled maintenance', 0.18), row(caption, 0.89),
    row(number, 0.78), row(name, 0.60), row(code, 0.70),
    row(table, 0.55, { box: [0.18, 0.55, 0.43, 0.59] }), row('Verified', 0.55, { box: [0.67, 0.55, 0.79, 0.59] })]);
  const frames = [1000, 2000, 3000].map(pts => frame(pts));
  const transcript = [{ startMs: 0, endMs: 5000, text: [caption, 'The alarm limit is 220 kg.', name, code, table].join('\n') }];
  const result = await ocr.analyze({ durationSeconds: 5, frames, transcript });
  const texts = new Set(result.items.map(item => item.text));
  assert.equal(texts.has(caption), false);
  assert.ok([number, name, code, table].every(text => texts.has(text)));
  const independent = await ocr.analyze({ durationSeconds: 5, frames });
  assert.ok(independent.items.some(item => item.text === caption));
});

test('caption fragments align inside longer utterances but cannot drop negation or alter a code identifier', async () => {
  const caption = 'The status stayed green';
  const negative = 'the tenants may enter the room';
  const codeA = 'const updateDatabaseConfigurationVersion = selectedSettingFromTheMenu;';
  const codeB = 'const updateDatabaseConfigurationVersion = selectedSettingsFromTheMenu;';
  const { ocr } = samples(item => [row('Technical summary after scheduled maintenance', 0.18),
    row(caption, 0.76), row(negative, 0.89), row(item.ptsMs === 1000 ? codeA : codeB, 0.34)]);
  const frames = [frame(1000, { endMs: 2000 }), frame(2000, { endMs: 3000 })];
  const transcript = [
    { startMs: 0, endMs: 3000, text: 'In the preliminary run the status stayed green from start to finish' },
    { startMs: 0, endMs: 3000, text: 'The notice never says the tenants may enter the room at midnight' },
  ];
  const result = await ocr.analyze({ durationSeconds: 3, frames, transcript });
  const texts = new Set(result.items.map(item => item.text));
  assert.equal(texts.has(caption), false);
  assert.ok([negative, codeA, codeB].every(text => texts.has(text)));
});

test('scroll overlap emits only new log lines and records distinct observations without filling temporal gaps', async () => {
  const codes = ['Database health check resolved', 'Request route resolver finished', 'Gateway queue recovered', 'Scheduler error code is 72'];
  const samplesFor = new Map([
    [1000, [0, 1]], [1600, [1, 2]], [2500, [2, 3]],
  ]);
  const { ocr } = samples(item => samplesFor.get(item.ptsMs).map((index, rowIndex) =>
    row(`[10:20:${String(item.ptsMs / 100 | 0).padStart(2, '0')}] INFO ${codes[index]}`, 0.31 + rowIndex * 0.06, { kind: 'log' })));
  // Use literal observations. Association to a later scroll row never extends the reported time across a gap.
  const result = await ocr.analyze({ durationSeconds: 4, frames: [1000, 1600, 2500].map(pts => frame(pts)) });
  assert.equal(result.status, 'ready');
  assert.equal(result.items.length, 4);
  const matched = result.items.find(item => item.text.endsWith(codes[1]));
  assert.deepEqual(matched.observations.map(item => item.ptsMs), [1000, 1600]);
  assert.equal(matched.endMs, 1001);
  assert.ok(result.change > 0);
});

test('proof-backed ranges merge only across matching adjacent observations and explicit loop references', async () => {
  const { ocr } = samples(() => [row('The test limits were checked before deployment.', 0.37)]);
  const frames = [frame(1000, { startMs: 900, endMs: 1100, sceneId: 'one' }),
    frame(1100, { endMs: 1200, sceneId: 'one' }), frame(2000, { sceneId: 'two' })];
  const result = await ocr.analyze({ durationSeconds: 7, frames,
    repeats: [{ startMs: 5000, endMs: 5100, referenceStartMs: 900, referenceEndMs: 1000 }] });
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items.map(({ startMs, endMs }) => [startMs, endMs]), [[900, 1200], [2000, 2001]]);
  assert.deepEqual(result.items[0].inferredRanges, [{ startMs: 5000, endMs: 5100, frameId: 'f-1000', kind: 'inferred' }]);
});

test('bottom uppercase captions and dash dialogue deduplicate against speech while uppercase titles remain', async () => {
  const upper = 'THE MEASUREMENT IS COMPLETE';
  const dash = '- Keep the instrument running';
  const title = 'FIELD STATION TEMPERATURE STATUS';
  const { ocr } = samples(() => [row(title, 0.21), row(' ' + upper, 0.74), row(dash, 0.87)]);
  const frames = [0, 1000, 2000].map(pts => frame(pts));
  const result = await ocr.analyze({ durationSeconds: 3, frames, transcript: [
    { startMs: 0, endMs: 3000, text: 'The measurement is complete. Keep the instrument running.' },
  ] });
  assert.deepEqual(result.items.map(item => item.text), [title]);
});

