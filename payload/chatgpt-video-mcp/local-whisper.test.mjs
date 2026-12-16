import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFrameTranscript } from './frame-transcript.mjs';
import { resolveWhisperPython, transcribeLocalWhisper } from './local-whisper.mjs';
import { cleanEnv, ffmpegDir, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(execFile);

test('the Python worker adapts sparse VAD transcripts without promoting hallucinations', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for the Whisper worker check.');
  const worker = fileURLToPath(new URL('./whisper-worker.py', import.meta.url));
  const harness = `
import json
from pathlib import Path
import runpy
import struct
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import wave

worker, fixture = sys.argv[1:]
fixture = json.loads(fixture)
calls = []
models = []

class FakeWhisperModel:
    def __init__(self, model, **options):
        models.append(model)

    def transcribe(self, audio, **options):
        retry = not options["vad_filter"]
        duration = fixture["duration"]
        start = None
        if Path(audio) != full_track:
            with wave.open(audio, "rb") as fragment:
                assert fragment.getframerate() == 16000
                assert fragment.getnchannels() == 1
                assert fragment.getsampwidth() == 2
                duration = fragment.getnframes() / fragment.getframerate()
                start = struct.unpack("<h", fragment.readframes(1))[0]
            calls.append({**options, "window": [start, duration]})
        else:
            calls.append(options)
        if retry and fixture.get("retryError"):
            raise RuntimeError("simulated decode failure")
        if start in fixture.get("localErrors", []):
            raise RuntimeError("simulated gap decode failure")
        source = (fixture.get("local", {}).get(str(start), []) if start is not None
                  else fixture.get("second" if retry else "first", []))
        segments = (SimpleNamespace(start=s[0], end=s[1], text=s[2],
                    compression_ratio=1.0, no_speech_prob=s[3] if len(s) > 3 else 0.1,
                    avg_logprob=s[4] if len(s) > 4 else -0.2) for s in source)
        return segments, SimpleNamespace(duration=duration, language="zh" if retry else "en")

sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=FakeWhisperModel)
with TemporaryDirectory() as directory:
    full_track = Path(directory) / "full-track.wav"
    with wave.open(str(full_track), "wb") as source:
        source.setparams((1, 2, 16000, fixture["duration"] * 16000, "NONE", "not compressed"))
        for second in range(fixture["duration"]):
            # The first sample in a slice identifies the source second it was read from.
            silent = any(start <= second < end for start, end in fixture.get("silent", []))
            source.writeframesraw(struct.pack("<h", 0 if silent else second) * 16000)
    sys.argv = [worker, str(full_track), "--model", "fixture-model", "--device", "cpu"]
    try:
        runpy.run_path(worker, run_name="__main__")
    finally:
        assert list(Path(directory).iterdir()) == [full_track]
        json.dump({"calls": calls, "models": models}, sys.stderr)
`;
  const firstPass = { language: null, vad_filter: true, vad_parameters: { min_silence_duration_ms: 500 } };
  const recoveryPass = { language: null, vad_filter: false, condition_on_previous_text: false,
    no_speech_threshold: 0.65, compression_ratio_threshold: 2.2 };
  const recalled = [[2, 7, '第一段歌词'], [10, 16, '第二段歌词'], [28, 35, '副歌歌词'], [37, 44, '结尾歌词']];
  const bogus = [[17, 20, '[Music]'], [20, 25, '谢谢观看'.repeat(8)],
    ...Array.from({ length: 4 }, (_, i) => [26 + i * 0.1, 27 + i * 0.1, 'Thank you for watching']),
    [35, 37, 'Unsupported guess', 0.9, -1.2]];
  const sparse = [[10, 11, '第二段歌词']];
  const ordinary = [[1, 10, 'Podcast introduction'], [14, 26, 'Interview response']];
  const spokenIntro = [[0, 16, 'This is the opening interview'], [21, 40, 'Here comes the performance']];
  const songRecovery = [
    [0, 3, '请不吝点赞、订阅、转发'],
    [10, 18, '越过山川，追着那道光'],
    [22, 26, '谢谢观看'], [43, 49, '字幕由 Amara.org 社区提供'],
    [53, 62, '跟着风声唱一遍'], [67, 72, 'Thank you for watching'],
    [84, 91, '回来的路上，我听见你轻声说谢谢观看这片星海'],
  ];
  const gapSpeech = [[18, 28, 'The first section'], [46, 61, 'The second section'], [80, 85, 'The last section']];
  const repeatedChorus = [[2, 5], [11, 14], [21, 24], [33, 36]].map(([start, end]) => [start, end, '把副歌再次唱响']);
  const cases = [
    { name: 'recalls lyrics across the original timeline', duration: 45, first: sparse,
      second: [...recalled.slice(0, 2), ...bogus.slice(0, 6), recalled[2], bogus.at(-1), recalled[3]],
      retry: true, expected: recalled, language: 'zh' },
    { name: 'retries when only one short utterance exceeds five percent of the media duration',
      duration: 45, first: [[10, 13, '第二段歌词']],
      second: recalled, retry: true, expected: recalled, language: 'zh' },
    { name: 'does not double-count overlapping first-pass timestamps',
      duration: 45, first: [[10, 12, '第一段歌词'], [10, 12, '第二段歌词']],
      second: recalled, retry: true, expected: recalled, language: 'zh' },
    { name: 'keeps ordinary speech with gaps below the retry threshold on the first pass',
      duration: 42, first: ordinary, expected: ordinary },
    { name: 'does not retry a clip of exactly twenty seconds', duration: 20, first: sparse, expected: sparse },
    { name: 'keeps pure instrumental music free of repeat loops', duration: 45, second: bogus,
      retry: true, expected: [] },
    { name: 'does not run full-track recovery on all-zero PCM', duration: 45, silent: [[0, 45]],
      second: [[0, 12, 'Thank you.']], expected: [] },
    { name: 'discards silent full-track guesses while keeping recovered lyrics over audible samples',
      duration: 45, silent: [[0, 20]], first: [[24, 25, 'Spoken introduction']],
      second: [[1, 19, 'Thank you.'], [24, 33, 'Recovered song']],
      retry: true, expected: [[24, 33, 'Recovered song']], language: 'zh' },
    { name: 'does not count silent full-track guesses towards the minimum recovery coverage',
      duration: 45, silent: [[0, 9]], first: sparse,
      second: [[0, 8, 'Thank you.'], [16, 17, 'Short new lyric']], retry: true, expected: sparse },
    { name: 'preserves a chorus repeated in separated parts of the song', duration: 45, first: sparse,
      second: repeatedChorus, retry: true, expected: repeatedChorus, language: 'zh' },
    { name: 'requires additional audible words as well as longer timestamps', duration: 45, first: sparse,
      silent: [[0, 9]], second: [[0, 8, 'Thank you.'], [10, 36, sparse[0][2]]], retry: true, expected: sparse },
    { name: 'keeps the first pass when the recovery pass fails', duration: 45, first: sparse,
      retryError: true, retry: true, expected: sparse },
    { name: 'preserves a 40-second spoken intro and recovers lyrics from its 120-second tail without stock hallucinations',
      duration: 160, first: spokenIntro, local: { 40: songRecovery }, windows: [[40, 120]],
      expected: [...spokenIntro, ...[1, 4, 6].map(index => {
        const [start, end, text] = songRecovery[index];
        return [start + 40, end + 40, text];
      })] },
    { name: 'recovers from exact 18-second leading and internal gaps and ignores brief guesses',
      duration: 87, first: gapSpeech, windows: [[0, 18], [28, 18], [61, 19]],
      local: { 0: [[2, 4, 'Early vocals']], 28: [[1, 2, 'One brief guess']], 61: [[9, 11, 'Music before the closing speech']] },
      expected: [[2, 4, 'Early vocals'], ...gapSpeech.slice(0, 2), [70, 72, 'Music before the closing speech'], gapSpeech[2]] },
    { name: 'a failed local decode does not lose speech or other recovered gaps',
      duration: 87, first: gapSpeech, windows: [[0, 18], [28, 18], [61, 19]], localErrors: [28],
      local: { 0: [[2, 4, 'Early vocals']], 61: [[9, 11, 'Music before the closing speech']] },
      expected: [[2, 4, 'Early vocals'], ...gapSpeech.slice(0, 2), [70, 72, 'Music before the closing speech'], gapSpeech[2]] },
    { name: 'skips a wholly silent leading window and rejects silent timestamps in a mixed music window',
      duration: 80, silent: [[0, 30], [39, 63]], first: [[30, 39, 'Spoken introduction'], [71, 80, 'Closing speech']],
      local: { 0: [[0, 23.78, 'Thank you.'], [25, 31, 'Recovered song']] }, windows: [[0, 32]],
      expected: [[30, 39, 'Spoken introduction'], [64, 70, 'Recovered song'], [71, 80, 'Closing speech']] },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const { stdout, stderr } = await run(python, ['-E', '-B', '-X', 'utf8', '-c', harness, worker, JSON.stringify(fixture)],
        { env: cleanEnv(), windowsHide: true, timeout: 15_000 });
      const recoveries = fixture.retry ? [recoveryPass] :
        (fixture.windows ?? []).map(window => ({ ...recoveryPass, window }));
      assert.deepEqual(JSON.parse(stderr), { models: ['fixture-model'], calls: [firstPass, ...recoveries] });
      assert.deepEqual(JSON.parse(stdout), { status: 'ready', source: 'faster-whisper',
        language: fixture.language ?? 'en',
        segments: fixture.expected.map(([startSeconds, endSeconds, text]) => {
          const fromFirstPass = fixture.first?.some(([start, end, caption]) =>
            start === startSeconds && end === endSeconds && caption === text);
          const recovered = fixture.language === 'zh' || (fixture.windows && !fromFirstPass);
          return { startSeconds, endSeconds, text, ...(recovered && { confidence: 'low' }) };
        }),
      });
    });
  }
});

test('the Python worker writes an unexpected error traceback to stderr and leaves stdout empty', async t => {
  const python = await resolveWhisperPython();
  if (!python) return t.skip('A local Python runtime is required for the Whisper worker check.');
  const worker = fileURLToPath(new URL('./whisper-worker.py', import.meta.url));
  const harness = `
import runpy
import sys
from types import SimpleNamespace

class FailingWhisperModel:
    def __init__(self, *args, **options):
        print("fixture model startup")
        raise RuntimeError("fixture model initialization failed")

sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=FailingWhisperModel)
worker = sys.argv[1]
sys.argv = [worker, "fixture.wav", "--model", "fixture-model", "--device", "cpu"]
runpy.run_path(worker, run_name="__main__")
`;
  await assert.rejects(run(python, ['-E', '-B', '-X', 'utf8', '-c', harness, worker],
    { env: cleanEnv(), windowsHide: true, timeout: 15_000 }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /fixture model startup/);
    assert.match(error.stderr, /Traceback \(most recent call last\):/);
    assert.match(error.stderr, /whisper-worker\.py.*in main/);
    assert.match(error.stderr, /<string>.*in __init__/);
    assert.match(error.stderr, /RuntimeError: fixture model initialization failed/);
    return true;
  });
});

test('Windows transcription rejects a venv with an unavailable or app-alias base', {
  skip: process.platform !== 'win32',
}, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'local-whisper-test-')));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const scripts = join(directory, 'Scripts');
  const config = join(directory, 'pyvenv.cfg');
  const python = join(scripts, 'python.exe');
  const base = join(directory, 'native');
  const alias = join(directory, 'WindowsApps', 'python.exe');
  await mkdir(scripts);
  await mkdir(base);
  await mkdir(join(directory, 'WindowsApps'));
  await Promise.all([python, join(base, 'python.exe'), alias].map(entry => writeFile(entry, 'path check fixture')));
  await writeFile(config, 'home = ' + base + '\n');
  assert.equal(await resolveWhisperPython(python), python);
  assert.equal(await resolveWhisperPython(alias), undefined);
  assert.equal(await resolveWhisperPython(join(scripts, 'pythonw.exe')), undefined);
  await writeFile(config, 'home = ' + join(directory, 'missing') + '\n');
  assert.equal(await resolveWhisperPython(python), undefined);
  await writeFile(config, 'home = ' + base + '\nexecutable = ' + alias + '\n');
  assert.equal(await resolveWhisperPython(python), undefined);
});

test('local transcription distinguishes no audio from decoder failures', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'local-whisper-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const path = join(directory, 'silent.mp4');
  await run(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=32x32:duration=1', '-an', '-c:v', 'mpeg4', path,
  ], { env: cleanEnv(), windowsHide: true });

  assert.deepEqual(await transcribeLocalWhisper({ path }, directory), { status: 'unavailable', reason: 'no_audio' });
  assert.deepEqual(await transcribeLocalWhisper({ path: join(directory, 'missing.mp4') }, directory),
    { status: 'failed', reason: 'audio_processing_failed' });
  assert.deepEqual(await readdir(directory), ['silent.mp4']);
});

test('a failed Python launch cleans the temporary WAV and uses the built-in transcript', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'local-whisper-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const path = join(directory, 'speech.m4a');
  await run(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', path,
  ], { env: cleanEnv(), windowsHide: true });
  const previousPython = process.env.VIDEO_ASR_PYTHON;
  const previousEngine = process.env.VIDEO_ASR_ENGINE;
  process.env.VIDEO_ASR_PYTHON = join(directory, 'missing-python.exe');
  process.env.VIDEO_ASR_ENGINE = 'faster-whisper';
  t.after(() => {
    if (previousPython === undefined) delete process.env.VIDEO_ASR_PYTHON;
    else process.env.VIDEO_ASR_PYTHON = previousPython;
    if (previousEngine === undefined) delete process.env.VIDEO_ASR_ENGINE;
    else process.env.VIDEO_ASR_ENGINE = previousEngine;
  });

  assert.deepEqual(await transcribeLocalWhisper({ path }, directory), {
    status: 'failed', reason: 'speech_transcript_unavailable',
  });
  const transcript = await readFrameTranscript({ path }, directory, AbortSignal.timeout(10_000), async input => {
    assert.deepEqual(input, { pathOrUrl: path, frames: 'none', transcript: true });
    return {
      status: 'ok', transcript: { source: 'builtin-fixture', language: 'zh',
        segments: [{ start: 0.2, end: 0.8, text: '回退测试' }] },
    };
  });
  const { rawTranscript, fusedTranscript, ...delivered } = transcript;
  assert.deepEqual(delivered, {
    status: 'ready', source: 'builtin-fixture', language: 'zh',
    segments: [{ startSeconds: 0.2, endSeconds: 0.8, text: '回退测试', segmentId: 'asr-0', source: 'asr' }],
  });
  assert.deepEqual(fusedTranscript, delivered);
  assert.deepEqual(rawTranscript.segments, [{ startSeconds: 0.2, endSeconds: 0.8, text: '回退测试', segmentId: 'asr-0' }]);
  assert.deepEqual(await readdir(directory), ['speech.m4a']);
});

for (const stopping of ['cancellation', 'deadline']) {
  test('Whisper ' + stopping + ' terminates the launcher and child before deleting its WAV', {
    skip: process.platform !== 'win32',
  }, async t => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'local-whisper-cancel-')));
    const signal = new AbortController();
    t.after(async () => {
      signal.abort();
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    });
    const marker = join(directory, 'pids.json');
    const worker = join(directory, 'whisper-tree.cjs');
    await writeFile(worker, [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { windowsHide: true });",
      "writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]));",
      "setInterval(() => {}, 10000);",
    ].join('\n'));
    const media = join(directory, 'speech.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', media],
      { env: cleanEnv(), windowsHide: true });
    const nativeExec = childProcess.execFile;
    const mock = t.mock.method(childProcess, 'execFile', (command, args, options, callback) =>
      args.some(arg => arg.endsWith('whisper-worker.py'))
        ? nativeExec(process.execPath, [worker, marker], options, callback)
        : nativeExec(command, args, options, callback));
    syncBuiltinESMExports();
    let fireDeadline;
    if (stopping === 'deadline') {
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
        if (delay === 5 * 60_000) fireDeadline = () => callback(...args);
        return schedule(callback, delay, ...args);
      });
    }
    try {
      const stopped = new Error('test cancelled Whisper');
      const transcription = transcribeLocalWhisper({ path: media }, directory, signal.signal);
      const completed = stopping === 'cancellation'
        ? assert.rejects(transcription, error => error === stopped)
        : transcription.then(speech => assert.deepEqual(speech, {
          status: 'failed', reason: 'speech_transcript_unavailable',
        }));
      void completed.catch(() => {});
      let pids;
      try {
        const deadline = Date.now() + 6_000;
        for (;;) {
          try {
            pids = JSON.parse(await readFile(marker, 'utf8'));
            assert.ok(pids.every(pid => Number.isInteger(pid) && pid > 0));
            break;
          } catch (error) {
            if (Date.now() >= deadline) throw error;
            await wait(40);
          }
        }
        pids.forEach(pid => process.kill(pid, 0));
        if (stopping === 'deadline') {
          assert.equal(typeof fireDeadline, 'function', 'the worker must have a five-minute minimum deadline');
          fireDeadline();
        } else {
          signal.abort(stopped);
        }
        await completed;
      } finally {
        signal.abort(stopped);
        await completed.catch(() => {});
      }
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.ok(!(await readdir(directory)).some(path => path.startsWith('whisper-') && path !== 'whisper-tree.cjs'));
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

function firstAudibleSample(wav) {
  for (let offset = 12; offset + 8 <= wav.length;) {
    const length = wav.readUInt32LE(offset + 4);
    if (wav.toString('ascii', offset, offset + 4) === 'data') {
      const start = offset + 8;
      for (let byte = start; byte + 2 <= Math.min(start + length, wav.length); byte += 2) {
        if (Math.abs(wav.readInt16LE(byte)) > 100) return (byte - start) / 32_000;
      }
      break;
    }
    offset += 8 + length + (length % 2);
  }
  throw Error('No audible sample was decoded.');
}

test('built-in PCM follows media zero and Whisper timestamps are not shifted twice', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'speech-timeline-test-'));
  const priorPath = process.env.PATH;
  const priorEngine = process.env.VIDEO_ASR_ENGINE;
  process.env.PATH = ffmpegDir + delimiter + (priorPath ?? '');
  process.env.VIDEO_ASR_ENGINE = 'builtin';
  t.after(async () => {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    if (priorEngine === undefined) delete process.env.VIDEO_ASR_ENGINE;
    else process.env.VIDEO_ASR_ENGINE = priorEngine;
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const normal = join(directory, 'normal.mkv');
  const delayed = join(directory, 'delayed.mkv');
  const independent = join(directory, 'independent.mka');
  const threeSeconds = join(directory, 'three-seconds.mkv');
  const overlong = join(directory, 'overlong.mka');
  const badPts = join(directory, 'bad-pts.mka');
  const picture = ['-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=5:d=6'];
  const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1'];
  const encode = args => run(ffmpegPath, ['-nostdin', '-v', 'error', ...args], { env: cleanEnv(), windowsHide: true });
  await Promise.all([
    encode([...picture, ...tone, '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', normal]),
    encode([...picture, '-itsoffset', '4', ...tone, '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', delayed]),
    encode(['-itsoffset', '4', ...tone, '-c:a', 'pcm_s16le', independent]),
    encode(['-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=5:d=3', '-an', '-c:v', 'mpeg4', threeSeconds]),
    encode(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=6', '-c:a', 'pcm_s16le', overlong]),
    encode(['-itsoffset', '3600', ...tone, '-c:a', 'pcm_s16le', badPts]),
  ]);

  const { extractAudio } = await import('../video-extract-mcp-0.16.2/dist/media/ffmpeg.js');
  const detectWithBuiltinPcm = async item => {
    const { audio } = await extractAudio(item.pathOrUrl, directory, item.timelineReferencePath);
    assert.ok(audio);
    const start = firstAudibleSample(await readFile(audio));
    return { status: 'ok', transcript: { source: 'builtin-fixture', language: 'en',
      segments: [{ start, end: start + 0.5, text: 'test phrase' }, { start: -2, end: -1, text: 'outside media' }] } };
  };
  const read = source => readFrameTranscript({ ...source, hasAudio: true }, directory,
    AbortSignal.timeout(15_000), detectWithBuiltinPcm);
  const check = (speech, expected) => {
    assert.equal(speech.status, 'ready', speech.reason);
    assert.equal(speech.segments.length, 1);
    assert.ok(Math.abs(speech.segments[0].startSeconds - expected) < 0.02,
      'Expected onset ' + expected + 's, received ' + speech.segments[0].startSeconds);
  };
  await t.test('ordinary media starts at zero', async () => check(await read({ path: normal }), 0));
  await t.test('a four-second delay is retained for muxed and independent audio', async () => {
    check(await read({ path: delayed }), 4);
    check(await read({ path: normal, audioPath: independent }), 4);
  });
  await t.test('an independent three-second picture caps built-in PCM before timestamp padding', async () => {
    const readPcm = async track => {
      const { audio } = await extractAudio(track, directory, threeSeconds);
      assert.ok(audio);
      return readFile(audio);
    };
    const anomalous = await readPcm(badPts);
    assert.ok(anomalous.length < 1_000, 'An out-of-window track must not expand into silence');
    const longAudio = await readPcm(overlong);
    assert.ok(longAudio.length >= 3.25 * 32_000 && longAudio.length < 3.25 * 32_000 + 1_000);
    assert.ok(firstAudibleSample(longAudio) < 0.02);
  });
  await t.test('the Whisper path applies the offset only once', async t => {
    const worker = join(directory, 'whisper-timeline-fixture.cjs');
    await writeFile(worker, `const fs = require('node:fs');
${firstAudibleSample.toString()}
const startSeconds = firstAudibleSample(fs.readFileSync(process.argv[2]));
console.log(JSON.stringify({ status: 'ready', source: 'faster-whisper', language: 'en',
  segments: [{ startSeconds, endSeconds: startSeconds + 0.5, text: 'test phrase' }] }));`);
    const nativeExec = childProcess.execFile;
    const mock = t.mock.method(childProcess, 'execFile', (command, args, options, callback) =>
      args.some(arg => arg.endsWith('whisper-worker.py'))
        ? nativeExec(process.execPath, [worker, args.at(-1)], options, callback)
        : nativeExec(command, args, options, callback));
    syncBuiltinESMExports();
    process.env.VIDEO_ASR_ENGINE = 'faster-whisper';
    try {
      const speech = await read({ path: normal, audioPath: independent });
      check(speech, 4);
      assert.equal(speech.source, 'faster-whisper');
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
  await t.test('Whisper caps companion PCM and returned timestamps at the reference window', async t => {
    const nativeExec = childProcess.execFile;
    const byteCounts = [];
    const mock = t.mock.method(childProcess, 'execFile', (command, args, options, callback) => {
      if (!args.some(arg => arg.endsWith('whisper-worker.py'))) return nativeExec(command, args, options, callback);
      const fakeWorker = `
const { size } = require('node:fs').statSync(process.argv[1]);
console.log(JSON.stringify({ status: 'ready', source: 'faster-whisper', language: 'en',
  segments: [{ startSeconds: 2.5, endSeconds: 3.5, text: String(size) },
    { startSeconds: 3.5, endSeconds: 5, text: 'beyond the reference' }] }));`;
      return nativeExec(process.execPath, ['-e', fakeWorker, args.at(-1)], options, callback);
    });
    syncBuiltinESMExports();
    try {
      for (const audioPath of [badPts, overlong]) {
        const speech = await transcribeLocalWhisper({ path: threeSeconds, audioPath }, directory, AbortSignal.timeout(15_000));
        assert.equal(speech.status, 'ready', speech.reason);
        assert.deepEqual(speech.segments.map(({ startSeconds, endSeconds }) => [startSeconds, endSeconds]), [[2.5, 3.25]]);
        byteCounts.push(Number(speech.segments[0].text));
      }
      assert.ok(byteCounts[0] < 1_000, 'An out-of-window companion must not expand into silence');
      assert.ok(byteCounts[1] >= 3.25 * 32_000 && byteCounts[1] < 3.25 * 32_000 + 1_000);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});
