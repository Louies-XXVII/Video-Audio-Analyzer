import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import { ffmpegPath, cleanEnv } from './windows-runtime.mjs';
import { fetchLinkedRange } from './linked-video.mjs';
import { registerInfoAndClipTools } from './tools/info-and-clip.mjs';

const url = 'https://example.com/video';
const direct403 = { status: 'media_rejected', directMediaRejected: true };
const ok = { status: 'ok' };
const metadata = revision => ({ status: 'ok', media: [{ url: 'https://example.com/track?revision=' + revision }] });
function reader(resolve) {
  return registerInfoAndClipTools({ registerTool() {} }, { readLinkedMetadata: resolve });
}

test('concurrent 403s use the newer signed URL and an old failure cannot erase it', async () => {
  let lookups = 0;
  const video = reader(() => metadata(++lookups));
  const stale = await video.readMetadata(url, 'web');
  const delayed403 = Promise.withResolvers();
  const delayed = video.withMetadataRecovery(url, 'web', stale, new AbortController().signal,
    source => source === stale ? delayed403.promise : ok);
  const task = new AbortController();
  assert.equal(await video.withMetadataRecovery(url, 'web', stale, task.signal, source => source === stale ? direct403 : ok), ok);
  delayed403.resolve(direct403);
  assert.equal(await delayed, ok);
  assert.equal(lookups, 2);
  const fresh = await video.readMetadata(url, 'web');
  assert.deepEqual(fresh, metadata(2));
  const used = [];
  const rejectedAgain = await video.withMetadataRecovery(url, 'web', stale, task.signal, source => {
    used.push(source);
    return direct403;
  });
  assert.equal(rejectedAgain, direct403);
  assert.deepEqual(used, [fresh]);
  assert.equal(lookups, 2);
  assert.deepEqual(await video.readMetadata(url, 'web'), metadata(3));
});

test('a second 403 or an unchanged refreshed URL is evicted, with one reparse per task', async () => {
  for (const changed of [true, false]) {
    let lookups = 0;
    let downloads = 0;
    const video = reader(() => {
      lookups++;
      return metadata(changed ? lookups : 1);
    });
    const stale = await video.readMetadata(url, 'web');
    const task = new AbortController();
    const download = () => {
      downloads++;
      return direct403;
    };
    const result = await video.withMetadataRecovery(url, 'web', stale, task.signal, download);
    assert.equal(result, direct403);
    assert.equal(await video.withMetadataRecovery(url, 'web', stale, task.signal, download), direct403);
    assert.equal(lookups, 2);
    assert.equal(downloads, changed ? 2 : 1);
    await video.readMetadata(url, 'web');
    assert.equal(lookups, 3);
  }
});

test('explicit authorization, rate limits and generic media rejections do not start a metadata retry', async () => {
  for (const status of ['auth_required', 'auth_expired', 'rate_limited', 'media_rejected']) {
    let lookups = 0;
    const video = reader(() => metadata(++lookups));
    const stale = await video.readMetadata(url, 'web');
    const result = await video.withMetadataRecovery(url, 'web', stale, new AbortController().signal, () => ({ status }));
    assert.equal(result.status, status);
    assert.equal(await video.readMetadata(url, 'web'), stale);
    assert.equal(lookups, 1);
  }
});

test('fresh authorization and rate-limit failures are returned without a second media request', async () => {
  for (const status of ['auth_required', 'rate_limited']) {
    let lookups = 0;
    let downloads = 0;
    const video = reader(() => ++lookups === 1 ? metadata(1) : { status });
    const stale = await video.readMetadata(url, 'web');
    const result = await video.withMetadataRecovery(url, 'web', stale, new AbortController().signal, () => {
      downloads++;
      return direct403;
    });
    assert.equal(result.status, status);
    assert.equal(downloads, 1);
    assert.equal(lookups, 2);
  }
});

test('the clip tool reparses a cached Bilibili page after a bare relay 403 only', { skip: process.platform !== 'win32' }, async t => {
  const canonical = 'https://www.bilibili.com/video/BV1test23456';
  let status, body;
  const requested = [];
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (target, _options, respond) => {
    requested.push(target.search);
    const outgoing = new EventEmitter();
    outgoing.setTimeout = () => {};
    outgoing.end = () => {
      const incoming = Readable.from([Buffer.from(body)]);
      incoming.statusCode = status;
      incoming.headers = { 'content-type': 'text/plain' };
      respond(incoming);
    };
    return outgoing;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const [code, message, expected, refresh] of [
    [403, 'AccessDenied', 'media_rejected', true],
    [403, 'This video requires you to sign in', 'auth_required', false],
    [403, 'You do not have permission to watch this private video', 'media_rejected', false],
    [429, 'Too many requests', 'rate_limited', false],
  ]) {
    status = code;
    body = message;
    let lookups = 0;
    requested.length = 0;
    const handlers = new Map();
    const video = registerInfoAndClipTools({ registerTool: (name, _definition, handler) => handlers.set(name, handler) }, {
      readLinkedMetadata: () => ({ ...metadata(++lookups), title: 'Fixture', duration: 5 }),
    });
    await video.readMetadata(canonical, 'bilibili');
    const response = await handlers.get('analyze_video_clip')({ url: canonical, startSeconds: 0, endSeconds: 1,
      frames: 1, transcript: false });
    assert.equal(JSON.parse(response.content[0].text).status, expected);
    assert.equal(lookups, refresh ? 2 : 1);
    assert.deepEqual(requested, refresh
      ? [...Array(3).fill('?revision=1'), ...Array(3).fill('?revision=2')] : ['?revision=1']);
    await video.readMetadata(canonical, 'bilibili');
    assert.equal(lookups, refresh ? 3 : expected === 'media_rejected' ? 2 : 1);
  }
});

test('YouTube shares the linked cache, refresh signal and one-reparse ceiling', async () => {
  const youtube = 'https://www.youtube.com/watch?v=1234567890a';
  let reads = 0;
  const video = reader((canonical, options) => {
    assert.equal(canonical, youtube);
    assert.ok(options.signal instanceof AbortSignal);
    return metadata(++reads);
  });
  const original = await video.readMetadata(youtube, 'youtube');
  assert.equal(await video.readMetadata(youtube, 'youtube'), original);
  const attempts = [];
  const response = await video.withMetadataRecovery(youtube, 'youtube', original, new AbortController().signal,
    (info, allowSilentFallback) => {
      attempts.push([info.media[0].url, allowSilentFallback]);
      return allowSilentFallback ? ok : direct403;
    });
  assert.equal(response, ok);
  assert.deepEqual(attempts, [[metadata(1).media[0].url, false], [metadata(2).media[0].url, true]]);
  assert.deepEqual(await video.readMetadata(youtube, 'youtube'), metadata(2));
  assert.equal(reads, 2);
});

test('a refreshed manifest with only a new fallback endpoint reruns the download', async () => {
  let reads = 0;
  const video = reader(() => ({
    ...metadata(1),
    progressiveVideo: [{ url: 'https://example.com:8443/fallback?revision=' + ++reads }],
  }));
  const stale = await video.readMetadata(url, 'web');
  const result = await video.withMetadataRecovery(url, 'web', stale, new AbortController().signal,
    info => info.progressiveVideo[0].url.endsWith('=2') ? ok : direct403);
  assert.equal(result, ok);
  assert.equal(reads, 2);
});

test('a foreground metadata timeout cancels its resolver and releases the extraction lock', async t => {
  const handlers = new Map();
  const started = Promise.withResolvers();
  let reads = 0;
  const video = registerInfoAndClipTools({ registerTool: (name, _def, fn) => handlers.set(name, fn) }, {
    readLinkedMetadata(canonical, { signal }) {
      if (++reads > 1) return { status: 'ok', duration: 1 };
      started.resolve(signal);
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true }));
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = handlers.get('get_video_info')({ url });
  const signal = await started.promise;
  t.mock.timers.tick(95_000);
  assert.equal(JSON.parse((await first).content[0].text).status, 'timeout');
  // Workspace cleanup happens before the next extraction is admitted.
  t.mock.timers.reset();
  for (let i = 0; i < 100 && video.monitorJobs().length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(video.monitorJobs().length, 0);
  assert.equal(signal.aborted, true);
  assert.equal((await handlers.get('get_video_info')({ url })).isError, undefined);
});

test('FFmpeg reads a same-height backup port after the direct relay exhausts one endpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'video-range-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const fixture = join(dir, 'input.mp4');
  await promisify(execFile)(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=96x64:rate=8:duration=2', '-an', '-c:v', 'libx264', '-movflags', '+faststart', fixture],
    { windowsHide: true, env: cleanEnv(), timeout: 15_000 });
  const mp4 = await readFile(fixture);
  const ports = [];
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (target, options, respond) => {
    ports.push(target.port || '443');
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => {
      const range = /^bytes=(\d+)-$/.exec(options.headers.Range ?? '');
      const start = range ? Number(range[1]) : 0;
      const denied = !target.port;
      const body = denied ? Buffer.from('AccessDenied') : mp4.subarray(start);
      const stream = Readable.from([body]);
      stream.statusCode = denied ? 403 : range ? 206 : 200;
      stream.headers = { 'content-length': String(body.length), 'content-type': denied ? 'text/plain' : 'video/mp4',
        ...(!denied && { 'accept-ranges': 'bytes' }),
        ...(!denied && range && { 'content-range': 'bytes ' + start + '-' + (mp4.length - 1) + '/' + mp4.length }) };
      respond(stream);
    };
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const media = [{ url: 'https://example.com/movie', protocol: 'https', vcodec: 'avc1', height: 64, acodec: 'none' }];
  const alternate = { ...media[0], url: 'https://example.com:8443/movie' };
  const info = { media, fullSourceCandidates: [
    { kind: 'progressive', height: 64, media, alternates: [{ media: [alternate] }] },
  ] };
  const result = await fetchLinkedRange(info, dir, 0, 1, { canonical: url, signal: AbortSignal.timeout(15_000) });
  assert.equal(result.status, 'ok');
  assert.ok((await stat(result.path)).size > 0);
  assert.deepEqual(ports.slice(0, 3), ['443', '443', '443']);
  assert.ok(ports.length > 3 && ports.slice(3).every(port => port === '8443'));
});
