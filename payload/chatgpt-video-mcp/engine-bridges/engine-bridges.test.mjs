import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveWhisperPython } from '../local-whisper.mjs';

const run = promisify(execFile);
const directory = fileURLToPath(new URL('.', import.meta.url));
const scripts = {
  'funasr-bridge.py': 'asr', 'paddleocr-bridge.py': 'ocr', 'surya-bridge.py': 'ocr',
  'rapidocr-worker.py': 'ocr', 'sherpa-diarize-worker.py': 'diarization',
  'audio-separator-worker.py': 'audio_separation', 'llmlingua2-worker.py': 'compressor',
};
const flags = ['-E', '-S', '-B', '-X', 'utf8'];
const options = { windowsHide: true, timeout: 5000 };

test('each optional Python bridge emits one JSON health document without loading dependencies', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for bridge health checks.');
  const checks = Object.entries(scripts).map(async ([file, slot]) => {
    const { stdout, stderr } = await run(python, [...flags, join(directory, file), '--health'], options);
    const health = JSON.parse(stdout);
    assert.equal(stderr, '');
    assert.equal(health.kind, 'health');
    assert.equal(health.version, '1.1');
    assert.deepEqual(health.slots, [slot]);
    assert.equal(health.ready, false);
    assert.equal(health.supportsCancel, false);
    assert.match(health.modelId, /\S/);
    assert.match(health.modelRevision, /\S/);
  });
  await Promise.all(checks);
});

test('staged skeleton requests preserve wire identity with file or stdout delivery', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for bridge wire checks.');
  const parent = resolve(tmpdir());
  const scratch = await mkdtemp(join(parent, 'engine-bridges-'));
  assert.ok(resolve(scratch).startsWith(join(parent, 'engine-bridges-')) && scratch.includes(sep));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const source = join(scratch, 'input.json');
  const response = join(scratch, 'output.json');
  const request = { kind: 'request', version: '1.1', jobId: 'test', requestId: 'bridge', slot: 'diarization',
    clock: 'media_ms', durationMs: 1000, deadlineMs: Date.now() + 5000,
    assets: [{ ref: 'audio', path: join(scratch, 'audio.wav'), access: 'read' }],
    input: { audioRef: 'audio', speech: [{ segmentId: 's1', startMs: 100, endMs: 700 }] } };
  await writeFile(source, JSON.stringify(request));
  const script = join(directory, 'sherpa-diarize-worker.py');
  const direct = await run(python, [...flags, script, '--request', source], options);
  const viaFile = await run(python, [...flags, script, '--request', source, '--response', response], options);
  const expected = { kind: 'response', version: '1.1', slot: 'diarization', jobId: 'test', requestId: 'bridge',
    status: 'skipped', reason: 'unavailable' };
  assert.deepEqual(JSON.parse(direct.stdout), expected);
  assert.equal(viaFile.stdout, '');
  assert.deepEqual(JSON.parse(await readFile(response, 'utf8')), expected);
});

test('bridge mapping normalizes boxes, drops invalid word anchors and delivers whole units within budget', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for bridge mapping checks.');
  const harness = String.raw`
from pathlib import Path
import os
import runpy
import sys

sys.path.insert(0, sys.argv[1])
from bridge import log_to_stderr
from ocr_wire import line

root = Path(sys.argv[1])
ocr = line(" 中文 ", [[-2, 30], [50, 22], [50, 10], [-2, 10]], .8, 40, 40)
assert ocr == {"text": " 中文 ", "box": [0, .25, 1, .75], "score": .8}, ocr
assert line('   ', [[0, 0], [20, 20]], .8, 40, 40) is None
assert line('X', [[0, 10], [0, 30]], .8, 40, 40) is None

mapper = runpy.run_path(str(root / 'funasr-bridge.py'))['segments']
rows = [{'sentence_info': [{'text': '你 好！', 'start': 205, 'end': 450,
         'words': [{'word': '你', 'start': 205, 'end': 260}, {'word': '好', 'start': 260, 'end': 410},
                   {'word': '！', 'start': 410, 'end': 600}, {'word': '无关', 'start': 410, 'end': 430}]}]}]
assert mapper(rows, 1000, 2000) == [{'segmentId': 'funasr-0', 'startMs': 1205, 'endMs': 1450, 'text': '你 好！',
         'confidence': 'unknown', 'words': [{'text': '你', 'startMs': 1205, 'endMs': 1260},
                                         {'text': '好', 'startMs': 1260, 'endMs': 1410}]}]

select = runpy.run_path(str(root / 'llmlingua2-worker.py'))['select_units']
units = [{'id': str(i), 'text': text, 'startMs': i, 'endMs': i + 1, 'source': 'asr'}
         for i, text in enumerate(('编译耗时。' * 30, '核对 61000。', '应保持完整句。' * 30))]
decoder = lambda text: text.encode('utf-8')
assert select(units, [.9, .1, .9], 180, decoder, ['61000'])['segments'] == units[1:2]
assert select(units, [.9, .1, .9], 1, decoder, ['61000']) is None

pair = [
    {'id':'s-0', 'startMs':0, 'endMs':1000, 'speaker':'A', 'source':'asr',
     'text':'预算核对先验证 61000 与 allocatePair；之后按输入顺序展示完整句。'},
    {'id':'s-7', 'startMs':7000, 'endMs':8000, 'speaker':'A', 'source':'asr',
     'text':'The evidence available for this conversation should be read and accounted for as a sequence of verified records.'},
]
compact_encoder = lambda text: range((len(text) + 3) // 4)
result = select(pair, [.9, .9], 150, compact_encoder, ['61000'])
assert result['segments'] == pair[:1], result

with log_to_stderr():
    print('startup log')
    os.write(sys.stdout.fileno(), b'native log\n')
print('{"ok":true}')
`;
  const { stdout, stderr } = await run(python, [...flags, '-c', harness, directory], options);
  assert.deepEqual(JSON.parse(stdout), { ok: true });
  assert.match(stderr, /startup log/);
  assert.match(stderr, /native log/);
});

test('Paddle results accept ordinary polygon lists and CAM++ ignores windows beyond PCM', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for bridge fixtures.');
  const scratch = await mkdtemp(join(tmpdir(), 'bridge-geometry-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 4 }));
  const harness = [
    'from pathlib import Path',
    'from types import SimpleNamespace',
    'import runpy, sys, wave',
    'root, work = (Path(value) for value in sys.argv[1:3])',
    'sys.path.insert(0, str(root))',
    'box = [[0, 0], [2, 0], [2, 2], [0, 2]]',
    'class Paddle:',
    '    def __init__(self, **kwargs): pass',
    '    def predict(self, path):',
    '        return [{"rec_texts": ["word"], "rec_polys": [box], "rec_scores": [0.9]}]',
    'sys.modules["paddleocr"] = SimpleNamespace(PaddleOCR=Paddle)',
    'predict = runpy.run_path(str(root / "paddleocr-bridge.py"))["predict"]',
    'predict.__globals__["recognize_frames"] = lambda req, folder, read: list(read("frame.png", None))',
    'assert predict(SimpleNamespace(det_model_dir="det", rec_model_dir="rec", device="cpu"), {}, work) == [("word", box, 0.9)]',
    'pcm = work / "short.wav"',
    'with wave.open(str(pcm), "wb") as audio:',
    '    audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))',
    '    audio.writeframes(bytes(16000))',
    'worker = runpy.run_path(str(root / "sherpa-diarize-worker.py"))',
    'ranges = [{"startMs": 0, "endMs": 1700}, {"startMs": 1000, "endMs": 2500}]',
    'assert worker["extract"](pcm, ranges, None, None) == []',
  ].join('\n');
  const result = spawnSync(python, [...flags, '-c', harness, directory, scratch], {
    stdio: 'inherit', windowsHide: true, timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0);
});

