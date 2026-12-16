// Run with node --test media-review.test.mjs from the plugin source directory.
// Set VIDEOMCP_SOURCE if the plugin lives elsewhere. Requires FFmpeg and ffprobe.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const source = resolve(process.env.VIDEOMCP_SOURCE ?? process.cwd());
const load = file => import(pathToFileURL(join(source, file)).href);
const { createClipStore } = await load('clip-store.mjs');
const { readSubtitleTrack } = await load('subtitle-source.mjs');
const { fetchLinkedRange, inspectLinkedTracks } = await load('linked-video.mjs');
const { ffmpegPath, cleanEnv } = await load('windows-runtime.mjs');
const canonical = 'https://example.com/video';

test('a successful clip stays in its original authorization version, including segment reuse', async () => {
  const store = createClipStore();
  const spec = { startSeconds: 0, endSeconds: 5, frames: 1, transcript: true,
    maxHeight: 720, deliveryKey: 'budget' };
  const response = { content: [{ type: 'text', text: '{"title":"fixture"}' }] };
  await store.track(canonical, spec, Promise.resolve(response), 'account-a');
  const hits = version => ({
    exact: store.find(canonical, spec, version)?.response === response,
    segmented: store.completed(canonical, spec.deliveryKey, undefined, version).length,
  });
  assert.deepEqual([hits('account-a'), hits('account-b'), hits('')], [
    { exact: true, segmented: 1 },
    { exact: false, segmented: 0 },
    { exact: false, segmented: 0 },
  ]);
});

test('manual VTT retains negation and repeated sentences across adjacent cue boundaries', async () => {
  const readPair = async (language, first, second) => {
    const data = [
      'WEBVTT', '', '00:00.000 --> 00:02.000', first, '',
      '00:02.000 --> 00:03.000', second, '',
    ].join('\n');
    const track = { format: 'vtt', id: 'fixture', origin: 'manual', confidence: 'high', language, data };
    const result = await readSubtitleTrack({ track, durationMs: 3000 });
    return result.cues.map(cue => cue.text);
  };
  assert.deepEqual([
    await readPair('en', 'Absolutely not.', 'Not safe.'),
    await readPair('zh', '不行。', '不行。'),
  ], [
    ['Absolutely not.', 'Not safe.'],
    ['不行。', '不行。'],
  ]);
});

test('a ten-second audio track cannot mask a one-second video track in a direct clip', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'videomcp-clip-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const fixture = join(dir, 'input.mp4');
  await promisify(execFile)(ffmpegPath, [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=8:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=200:duration=10', '-c:v', 'libx264', '-c:a', 'aac',
    '-movflags', '+faststart', fixture,
  ], { windowsHide: true, env: cleanEnv(), timeout: 15000 });
  const input = await inspectLinkedTracks(fixture);
  assert.ok(input.duration >= 9.9 && input.videoDuration === 1);
  const bytes = await readFile(fixture);

  // Only FFmpeg's loopback relay is real. All upstream DNS and HTTPS calls are mocked.
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (_target, options, respond) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(options.headers.Range ?? '');
      const start = Number(range?.[1] ?? 0);
      const limit = range?.[2] ? Math.min(Number(range[2]) + 1, bytes.length) : bytes.length;
      const body = bytes.subarray(start, limit);
      const stream = Readable.from([body]);
      stream.statusCode = range ? 206 : 200;
      stream.headers = {
        'content-length': String(body.length), 'content-type': 'video/mp4', 'accept-ranges': 'bytes',
        ...(range && { 'content-range': 'bytes ' + start + '-' + (limit - 1) + '/' + bytes.length }),
      };
      respond(stream);
    };
    return req;
  });
  syncBuiltinESMExports();
  const media = [{ url: 'https://example.com/clip.mp4', protocol: 'https', vcodec: 'avc1',
    height: 64, acodec: 'aac' }];
  const info = { media, fullSourceCandidates: [{ kind: 'progressive', height: 64, media }] };
  const clip = end => fetchLinkedRange(info, dir, 0, end, { canonical, signal: AbortSignal.timeout(15000) });
  assert.equal((await clip(1)).status, 'ok', 'control clip should be readable through the mock relay');
  const result = await clip(10);
  assert.notEqual(result.status, 'ok', 'the requested interval lacks nine seconds of video');
});
