import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { promisify } from 'node:util';
import { ffprobePath } from './windows-runtime.mjs';

const videoUrl = 'https://www.bilibili.com/video/BV1test23456';
const genericUrl = 'https://video.example.org/watch/fixture';
const fakeYtDlp = 'fixture-yt-dlp.exe';

function progressive(height, stream = String(height)) {
  return {
    format_id: `video-${height}`, protocol: 'https', url: `https://cdn.example.com/${stream}`,
    height, fps: 30, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a',
  };
}

test('Windows whole-video timeout retries work on non-YouTube sources', { skip: process.platform !== 'win32' }, async t => {
  const temporaryRoot = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'full-source-ladder-test-'));
  const env = {
    VIDEO_ANALYSIS_COOKIES_DIR: join(directory, 'unused-cookies'), VIDEO_ANALYSIS_COOKIES_FILE: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);

  let formats;
  let outcomes;
  let downloadedTracks = {};
  const metadataRequests = [];
  const requests = [];
  const requestPorts = [];
  const nativeRequests = [];
  const diagnostics = [];
  const bytes = Buffer.from('synthetic media response');
  const responseBytes = address => Object.hasOwn(downloadedTracks, address) ? Buffer.from(address) : bytes;
  const fixtureExec = () => assert.fail('Use the promisified extractor');
  Object.defineProperty(fixtureExec, promisify.custom, { value: async (file, args) => {
    if (file === ffprobePath) {
      const address = await readFile(args.at(-1), 'utf8');
      const tracks = downloadedTracks[address];
      if (!tracks) throw new Error('No track probe is specified for this response');
      return { stdout: JSON.stringify({ format: { duration: '42' },
        streams: tracks.map(codec_type => ({ codec_type, duration: '42' })) }), stderr: '' };
    }
    assert.equal(file, fakeYtDlp);
    assert.ok([videoUrl, genericUrl].includes(args.at(-1)));
    assert.ok(args.includes('--no-cookies'));
    if (!args.includes('--skip-download')) {
      const selector = args[args.indexOf('-f') + 1];
      const match = /^(?:best\*|bv)\[format_id=video-(\d+)(-backup)?\]\[height=\1\]/.exec(selector);
      const loose = /^bv\*?\[height=(\d+)\]/.exec(selector);
      const audio = /^ba\[format_id="([^"]+)"\]/.exec(selector);
      assert.ok(match || loose || audio, `Expected a native format, got ${selector}`);
      const address = match ? 'native:' + match[1] + (match[2] ?? '')
        : loose ? 'loose:' + loose[1] : 'audio:' + audio[1];
      requests.push(address);
      nativeRequests.push(args);
      const outcome = outcomes[address];
      if (outcome === 200) {
        const path = args[args.indexOf('-o') + 1].replace('%(ext)s', audio ? 'm4a' : 'mp4');
        await writeFile(path, responseBytes(address));
        return { stdout: '', stderr: '' };
      }
      if (outcome === 'failed') {
        throw Object.assign(new Error('Fixture native download failed'), {
          stderr: 'ERROR: Native media transfer failed', code: 1,
        });
      }
      if (outcome === 'auth_required' || outcome === 'rate_limited' || outcome?.diagnostic) {
        const message = outcome.diagnostic ?? (outcome === 'auth_required' ? 'You must sign in' : 'HTTP Error 429: Too Many Requests');
        throw Object.assign(new Error('Fixture audio access failed'), { stderr: 'ERROR: ' + message, code: 1 });
      }
      if (outcome === 403 || outcome === 404) {
        throw Object.assign(new Error('Fixture native rendition rejected'), {
          stderr: 'ERROR: HTTP Error ' + outcome, code: 1,
        });
      }
      throw Object.assign(new Error('Fixture native download timed out'), { killed: true });
    }
    metadataRequests.push(args);
    return {
      stdout: JSON.stringify({ title: 'Non-YouTube fixture', duration: 42, formats }), stderr: '',
    };
  } });
  const originalExecFile = childProcess.execFile;
  childProcess.execFile = fixtureExec;
  const wait = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms, ...rest) => wait(ms === 300 || ms === 800 ? 0 : ms, ...rest));
  t.mock.method(dns, 'lookup', async hostname => {
    assert.ok(['www.bilibili.com.', 'video.example.org.', 'cdn.example.com.', 'backup.example.com.'].includes(hostname));
    return [{ address: '8.8.8.8', family: 4 }];
  });
  t.mock.method(https, 'request', (url, _options, onResponse) => {
    requests.push(url.pathname);
    requestPorts.push(Number(url.port || 443));
    assert.ok(Object.hasOwn(outcomes, url.pathname), `Unexpected request for ${url.pathname}`);
    const replies = outcomes[url.pathname];
    const outcome = Array.isArray(replies) ? replies.shift() : replies;
    assert.notEqual(outcome, undefined, 'Unexpected repeated request to ' + url.pathname);
    const outgoing = new EventEmitter();
    outgoing.setTimeout = () => {};
    outgoing.end = () => {
      if (outcome === 'timeout') {
        outgoing.emit('error', new Error('Media request timed out'));
        return;
      }
      if (outcome === 'reset') {
        outgoing.emit('error', Object.assign(new Error('The CDN reset the connection'), { code: 'ECONNRESET' }));
        return;
      }
      const body = outcome.body ? Buffer.from(outcome.body) : responseBytes(url.pathname);
      const media = Readable.from([body]);
      media.statusCode = typeof outcome === 'number' ? outcome : outcome.status ?? 200;
      const length = outcome === 'storage' ? Number.MAX_SAFE_INTEGER : outcome === 'truncated' ? body.length + 3 : body.length;
      media.headers = { 'content-length': String(length), ...outcome.headers };
      if (outcome === 'encoding') media.headers['content-encoding'] = 'gzip';
      onResponse(media);
      outcome.afterResponse?.();
    };
    return outgoing;
  });
  t.mock.method(process.stderr, 'write', data => { diagnostics.push(String(data)); return true; });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (dirname(await realpath(directory)) === temporaryRoot) await rm(directory, { recursive: true, force: true });
  });

  const { prepareFrameSource } = await import('./frame-sheet-source.mjs');
  const { resolveLinkedVideo } = await import('./linked-video.mjs');
  async function run(variants, replies, expectedRequests, expectedStatus, maxHeight, expectedHeight, excludedSourceIdentities, pageUrl = videoUrl) {
    formats = variants;
    outcomes = replies;
    requests.length = 0;
    requestPorts.length = 0;
    nativeRequests.length = 0;
    diagnostics.length = 0;
    metadataRequests.length = 0;
    const staging = await mkdtemp(join(directory, 'source-'));
    const metadata = await resolveLinkedVideo(fakeYtDlp, pageUrl);
    assert.equal(metadata.status, 'ok');
    const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: pageUrl, platform: pageUrl === videoUrl ? 'bilibili' : 'web', metadata,
      maxHeight, excludedSourceIdentities, includeSpectrogram: false }, staging);
    assert.equal(source.status, expectedStatus);
    const transientOutcomes = [408, 500, 502, 503, 504, 'timeout', 'reset'];
    const expectedAttempts = expectedRequests.flatMap(address =>
      address.startsWith('/') && transientOutcomes.includes(replies[address]) ? [address, address, address] : [address]);
    assert.deepEqual(requests, expectedAttempts);
    assert.equal(metadataRequests.length, 1);
    const entry = source.path && (dirname(source.path) === staging ? basename(source.path) : basename(dirname(source.path)));
    const entries = [entry, source.audioPath && basename(source.audioPath)].filter(Boolean).sort();
    assert.deepEqual(await readdir(staging), expectedStatus === 'ok' ? entries : []);
    if (expectedStatus === 'ok') {
      assert.deepEqual(await readFile(source.path), bytes);
      assert.deepEqual(source.availableResolutions, metadata.availableResolutions);
      assert.equal(source.sourceHeightUsed, expectedHeight);
    }
    return source;
  }

  const variants = [360, 480, 720, 1080].map(height => progressive(height));
  await t.test('stops on authorization and rate-limit responses before another request', async () => {
    const picture = progressive(720, 'protected?signature=secret-fixture');
    const protectedBody = message => ({ status: 403, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, detail: 'private-response-fixture' }) });
    const cases = [
      [401, 'auth_required'], [429, 'rate_limited'],
      [{ status: 403, headers: { 'www-authenticate': 'Bearer' } }, 'auth_required'],
      [protectedBody('请先登录'), 'auth_required'],
      [protectedBody('captcha required'), 'auth_required'],
      [protectedBody('members-only'), 'media_rejected'],
      [protectedBody('仅限大会员观看'), 'media_rejected'],
      [protectedBody('没有观看权限'), 'media_rejected'],
      [protectedBody('You do not have permission to view this video'), 'media_rejected'],
      [protectedBody('This video is private'), 'media_rejected'],
      [protectedBody('当前地区不支持观看'), 'media_rejected'],
    ];
    for (const [reply, expected] of cases) {
      await run([progressive(480), picture], { '/protected': reply }, ['/protected'], expected, 720);
      const log = diagnostics.join('');
      assert.match(log, /cdn\.example\.com:443/);
      assert.match(log, /track=video/);
      assert.doesNotMatch(log, /secret-fixture|private-response-fixture|\?signature=|https:\/\/cdn\.example\.com/);
    }
  });

  await t.test('reports a login response at the redirected endpoint without leaking signed URLs', async () => {
    const location = 'https://cdn.example.com:8082/login?signature=private-redirect-fixture';
    await run([progressive(720, 'redirect?signature=private-entry-fixture')], {
      '/redirect': { status: 302, headers: { location } },
      '/login': { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>Sign in</html>' },
    }, ['/redirect', '/login'], 'auth_required', 720);
    const log = diagnostics.join('');
    assert.match(log, /BV1test23456/);
    assert.match(log, /cdn\.example\.com:8082/);
    assert.match(log, /redirected=true/);
    assert.doesNotMatch(log, /private-redirect-fixture|private-entry-fixture|\?signature=|https:\/\/cdn\.example\.com/);
  });

  await t.test('never continues after the native extractor identifies a login gate', async () => {
    const native = { ...progressive(720), protocol: 'm3u8_native' };
    for (const diagnostic of ['HTTP Error 401', 'Sign in to watch', 'captcha required']) {
      await run([progressive(480), native], { 'native:720': { diagnostic } }, ['native:720'], 'auth_required', 720);
    }
    await run([progressive(480), native], { 'native:720': { diagnostic: 'members-only video' } },
      ['native:720'], 'media_rejected', 720);
    await run([progressive(480), native], { 'native:720': 'rate_limited' }, ['native:720'], 'rate_limited', 720);
  });

  await t.test('recovers a transient rejection with the same published media URL', async () => {
    await run([progressive(720, 'temporary')], { '/temporary': [403, 200] }, ['/temporary', '/temporary'], 'ok', 720, 720);
  });

  await t.test('cancelling after the first media response prevents a second attempt', async () => {
    formats = [progressive(720, 'cancelled')];
    const controller = new AbortController();
    outcomes = { '/cancelled': { status: 403, afterResponse: () => controller.abort() } };
    requests.length = 0;
    const staging = await mkdtemp(join(directory, 'cancelled-403-'));
    const metadata = await resolveLinkedVideo(fakeYtDlp, videoUrl);
    assert.equal(metadata.status, 'ok');
    const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'bilibili', metadata },
      staging, controller.signal);
    assert.equal(source.status, 'cancelled');
    assert.deepEqual(requests, ['/cancelled']);
    assert.deepEqual(await readdir(staging), []);
  });
  await t.test('starts at the highest available resolution and descends when each download times out', async () => {
    const source = await run(variants, { '/1080': 'timeout', '/720': 'timeout', '/480': 'timeout', '/360': 200 },
      ['/1080', '/720', '/480', '/360'], 'ok', undefined, 360);
    assert.equal(source.sourceHeightRequested, 1080);
    assert.equal(source.sourceDowngradeReason, 'range_timeout');
  });

  await t.test('obeys the configured cap and retries a gateway timeout', async () => {
    await run(variants, { '/480': 504, '/360': 200 }, ['/480', '/360'], 'ok', 600, 360);
  });

  await t.test('retries a direct HTTP failure through yt-dlp at the same resolution', async () => {
    const source = await run(variants, { '/720': 500, 'native:720': 200 }, ['/720', 'native:720'], 'ok', 720, 720);
    assert.equal(source.hasAudio, undefined);
    const metadataArgs = metadataRequests[0];
    const nativeArgs = nativeRequests[0];
    assert.equal(metadataArgs[metadataArgs.lastIndexOf('--retries') + 1], '2');
    assert.equal(nativeArgs[nativeArgs.lastIndexOf('--retries') + 1], '0');
    assert.equal(nativeArgs[nativeArgs.lastIndexOf('--fragment-retries') + 1], '0');
    const logged = diagnostics.join('');
    assert.match(logged, /source_download_failed.*HTTP 500/i);
    assert.doesNotMatch(logged, /https:\/\/cdn\.example\.com|https:\/\/www\.bilibili\.com/);
  });

  await t.test('tries a lower resolution if the pinned native retry also fails', async () => {
    const source = await run(variants, { '/720': 'truncated', 'native:720': 'failed', 'loose:720': 'failed', '/480': 200 },
      ['/720', 'native:720', 'loose:720', '/480'], 'ok', 720, 480);
    assert.equal(source.sourceHeightRequested, 720);
    assert.equal(source.sourceDowngradeReason, 'source_download_failed');
    assert.match(diagnostics.join(''), /downloaded\/expected bytes 24\/27/i);
    assert.match(diagnostics.join(''), /source_download_failed.*720p/i);
  });

  await t.test('excludes aliases of the actual native fallback on a later source retry', async () => {
    const direct = { ...progressive(720, 'direct-without-id'), format_id: undefined };
    const native = { ...progressive(720, 'shared-stream'), protocol: 'm3u8_native' };
    const lower = progressive(480, 'shared-stream');
    const variants = [progressive(360), lower, native, direct];
    const source = await run(variants, { '/direct-without-id': 500, 'native:720': 200 },
      ['/direct-without-id', 'native:720'], 'ok', 720, 720);
    await run(variants, { '/360': 200 }, ['/360'], 'ok', 480, 360, [source.sourceStreamIdentity]);
  });

  await t.test('pairs the 720p HTTPS 443 picture with the only companion audio on 8082', async () => {
    const direct = { ...progressive(720, 'video-443'), acodec: 'none' };
    const companion = {
      format_id: 'audio-8082', protocol: 'https', url: 'https://cdn.example.com:8082/audio-8082',
      ext: 'm4a', vcodec: 'none', acodec: 'mp4a',
    };
    const blockedVideo = {
      ...progressive(720, 'native-blocked'), protocol: 'http_dash_segments', fps: 60,
      url: 'https://cdn.example.com:8082/native-blocked', acodec: 'none',
    };
    const source = await run([progressive(480), direct, companion, blockedVideo],
      { '/video-443': 200, '/audio-8082': 200 }, ['/video-443', '/audio-8082'], 'ok', 720, 720);
    assert.deepEqual(await readFile(source.audioPath), bytes);
    assert.deepEqual(requestPorts, [443, 8082]);
    assert.equal(source.sourceHeightRequested, undefined);
    assert.equal(source.sourceDowngradeReason, undefined);
  });

  await t.test('uses an HTTPS 443 backup of an advertised 8082 stream before lowering quality', async () => {
    const withBackups = {
      ...progressive(720),
      url: 'https://cdn.example.com:8082/primary',
      backup_urls: [
        'http://cdn.example.com/unencrypted',
        'https://cdn.example.com:8082/also-blocked',
        'https://cdn.example.com:443/backup',
      ],
    };
    await run([progressive(480), withBackups],
      { '/backup': 200, '/480': 200 }, ['/backup'], 'ok', 720, 720);
    assert.deepEqual(requestPorts, [443]);
  });

  await t.test('uses the same-height 8082 stream when every 443 endpoint fails', async () => {
    const stream = { ...progressive(720), url: 'https://cdn.example.com:8082/broad',
      backup_urls: ['https://cdn.example.com:1023/rejected', 'https://cdn.example.com:443/standard'] };
    await run([progressive(480), stream], { '/standard': 500, '/broad': 200 },
      ['/standard', '/broad'], 'ok', 720, 720);
    assert.deepEqual(requestPorts, [443, 443, 443, 8082]);
  });

  await t.test('tries the same format HTTPS backup after a primary CDN connection reset', async () => {
    const primary = {
      ...progressive(720, 'format-primary'),
      backup_urls: [
        'https://cdn.example.com/format-primary',
        'https://cdn.example.com/format-backup',
      ],
    };
    const source = await run([progressive(480), primary],
      { '/format-primary': 'reset', '/format-backup': 200 }, ['/format-primary', '/format-backup'], 'ok', 720, 720);
    assert.deepEqual(source.availableResolutions, [720, 480]);
  });

  await t.test('tries another same-height HTTPS 443 stream before native extraction or lowering quality', async () => {
    const alternate = progressive(720, 'alternate');
    const preferred = { ...progressive(720, 'preferred'), fps: 60 };
    await run([progressive(480), alternate, preferred],
      { '/preferred': 500, '/alternate': 200, '/480': 200 }, ['/preferred', '/alternate'], 'ok', 720, 720);
  });

  await t.test('keeps validated same-height HTTPS backups for non-Bilibili URLs', async () => {
    const primary = {
      ...progressive(720, 'unused-on-8082'),
      url: 'https://cdn.example.com:8082/unused-on-8082',
      backup_urls: ['http://cdn.example.com/insecure', 'https://cdn.example.com:8082/blocked'],
      backup_url: ['https://cdn.example.com:443/mirror-first'],
      backupUrl: ['https://cdn.example.com/mirror-first', 'https://cdn.example.com/mirror-second'],
    };
    const alternate = { ...progressive(720, 'same-height-other-stream'), fps: 25 };
    const source = await run([progressive(480), alternate, primary],
      { '/mirror-first': 500, '/mirror-second': 'reset', '/same-height-other-stream': 200 },
      ['/mirror-first', '/mirror-second', '/same-height-other-stream'], 'ok', 720, 720, undefined, genericUrl);
    assert.deepEqual(source.availableResolutions, [720, 480]);
  });

  await t.test('recovers a drifting format ID with one unpinned HTTPS 443 attempt at the same height', async () => {
    const direct = progressive(720, 'stream-443');
    const native = { ...progressive(720, 'fragmented-443'), protocol: 'm3u8_native', format_id: 'video-720-backup' };
    await run([progressive(480), native, direct],
      { '/stream-443': 500, 'native:720': 'failed', 'native:720-backup': 'failed', 'loose:720': 200 },
      ['/stream-443', 'native:720', 'native:720-backup', 'loose:720'], 'ok', 720, 720, undefined, genericUrl);
    const loose = nativeRequests.at(-1);
    const selector = loose[loose.indexOf('-f') + 1];
    assert.doesNotMatch(selector, /format_id/);
    const urlPatterns = [...selector.matchAll(/\[url~="([^"]+)"\]/g)].map(match => new RegExp(match[1]));
    const highPort = 'https://cdn.example.com:8082/manifest';
    const firstBroadRoute = urlPatterns.findIndex(pattern => pattern.test(highPort));
    assert.ok(firstBroadRoute >= 2);
    assert.ok(urlPatterns.every(pattern => pattern.test('https://cdn.example.com:443/manifest')));
    assert.ok(urlPatterns.every(pattern => !pattern.test('https://cdn.example.com:1023/manifest')));
    assert.ok(urlPatterns.every(pattern => !pattern.test('http://cdn.example.com:8082/manifest')));
    assert.match(selector, /height=720/);
  });

  const audioWithBackup = {
    format_id: 'aac', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', protocol: 'https',
    url: 'https://cdn.example.com/primary-audio',
    backup_urls: ['https://cdn.example.com:443/primary-audio', 'https://cdn.example.com:8082/blocked-audio',
      'https://cdn.example.com/backup-audio'],
  };
  const fragmentedAudio = { ...audioWithBackup, protocol: 'm3u8_native', backup_urls: [],
    url: 'https://cdn.example.com/fragmented-audio' };
  async function recoverAudio({ variants, replies, tracks, analysisScope = 'both', expectedStatus = 'ok', allowSilentFallback = false }) {
    formats = variants;
    outcomes = replies;
    downloadedTracks = tracks;
    requests.length = 0;
    nativeRequests.length = 0;
    const staging = await mkdtemp(join(directory, 'recover-audio-'));
    try {
      const metadata = await resolveLinkedVideo(fakeYtDlp, genericUrl);
      assert.equal(metadata.status, 'ok');
      assert.equal(metadata.hasVideo, true);
      assert.equal(metadata.hasAudio, true);
      const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: genericUrl, platform: 'web', metadata,
        // An explicit audio scope independently enables track verification.
        analysisScope, includeSpectrogram: false, allowSilentFallback }, staging);
      assert.equal(source.status, expectedStatus);
      return { source, staging };
    } finally {
      downloadedTracks = {};
    }
  }

  await t.test('repairs a video advertised as muxed by verifying and attaching a separate audio backup', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(720, 'silent-720'), audioWithBackup],
      replies: { '/silent-720': 200, '/primary-audio': 200, '/backup-audio': 200 },
      tracks: { '/silent-720': ['video'], '/primary-audio': ['video'], '/backup-audio': ['audio'] },
    });
    assert.deepEqual(requests, ['/silent-720', '/primary-audio', '/backup-audio']);
    assert.equal(source.sourceHeightUsed, 720);
    assert.equal(source.hasAudio, true);
    assert.equal(source.hasVideo, true);
    assert.equal(await readFile(source.path, 'utf8'), '/silent-720');
    assert.equal(await readFile(source.audioPath, 'utf8'), '/backup-audio');
    assert.deepEqual((await readdir(staging)).sort(), [basename(source.path), basename(source.audioPath)].sort());
  });

  await t.test('attaches a verified independent native audio format to the retained video', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(720, 'silent-720'), fragmentedAudio],
      replies: { '/silent-720': 200, 'audio:aac': 200 },
      tracks: { '/silent-720': ['video'], 'audio:aac': ['audio'] },
    });
    assert.deepEqual(requests, ['/silent-720', 'audio:aac']);
    assert.equal(source.sourceHeightUsed, 720);
    assert.equal(source.hasAudio, true);
    assert.equal(await readFile(source.path, 'utf8'), '/silent-720');
    assert.equal(await readFile(source.audioPath, 'utf8'), 'audio:aac');
    const attachedEntry = dirname(source.audioPath) === staging ? basename(source.audioPath) : basename(dirname(source.audioPath));
    assert.deepEqual((await readdir(staging)).sort(), [basename(source.path), attachedEntry].sort());
  });

  await t.test('an expired companion URL reports incomplete audio until a final preparation', async () => {
    const picture = { ...progressive(720, 'picture'), acodec: 'none' };
    const audio = { ...audioWithBackup, backup_urls: [] };
    const expired = { status: 403, headers: { 'content-type': 'text/plain' }, body: 'The signed URL has expired' };
    const fixture = {
      variants: [picture, audio],
      replies: { '/picture': 200, '/primary-audio': expired, 'audio:aac': 'failed', 'native:720': 'failed', 'loose:720': 'failed' },
      tracks: { '/picture': ['video'] },
    };
    const initial = await recoverAudio({ ...fixture, expectedStatus: 'media_rejected' });
    assert.equal(initial.source.directMediaRejected, true);
    assert.equal(initial.source.audioDirectRejection, true);
    assert.deepEqual(await readdir(initial.staging), []);
    const final = await recoverAudio({ ...fixture, allowSilentFallback: true });
    assert.equal(final.source.hasVideo, true);
    assert.equal(final.source.hasAudio, false);
    assert.equal(final.source.audioSourceFailure, 'media_rejected');
    assert.deepEqual(await readdir(final.staging), [basename(final.source.path)]);
  });

  await t.test('insufficient storage on a companion track stops and cleans up the downloaded picture', async () => {
    const picture = { ...progressive(720, 'split-picture'), acodec: 'none' };
    const { staging } = await recoverAudio({ variants: [picture, audioWithBackup],
      replies: { '/split-picture': 200, '/primary-audio': 'storage' }, tracks: { '/split-picture': ['video'] },
      expectedStatus: 'source_storage_limit' });
    assert.deepEqual(requests, ['/split-picture', '/primary-audio']);
    assert.deepEqual(await readdir(staging), []);
  });

  await t.test('freshly resolved companion audio restores sound to the whole-video job', async () => {
    const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
    const video = registerInfoAndClipTools({ registerTool() {} }, { ytDlp: fakeYtDlp });
    const staging = await mkdtemp(join(directory, 'refreshed-audio-'));
    const signal = new AbortController().signal;
    const picture = { ...progressive(720, 'picture'), acodec: 'none' };
    const initialAudio = { ...audioWithBackup, backup_urls: [], url: 'https://cdn.example.com/old-companion' };
    const freshAudio = { ...initialAudio, url: 'https://cdn.example.com/new-companion' };
    metadataRequests.length = 0;
    formats = [picture, initialAudio];
    const initial = await video.readMetadata(genericUrl, 'web', undefined, signal);
    assert.equal(initial.status, 'ok');
    formats = [picture, freshAudio];
    downloadedTracks = { '/picture': ['video'], '/new-companion': ['audio'] };
    outcomes = { '/picture': 200, '/new-companion': 200, '/old-companion': {
      status: 403, headers: { 'content-type': 'text/plain' }, body: 'The signed URL has expired',
    }, 'audio:aac': 'failed', 'native:720': 'failed', 'loose:720': 'failed' };
    const preparations = [];
    try {
      const source = await video.withMetadataRecovery(genericUrl, 'web', initial, signal, async (metadata, allowSilentFallback) => {
        assert.deepEqual(await readdir(staging), []);
        const result = await prepareFrameSource({ ytDlp: fakeYtDlp, url: genericUrl, platform: 'web', metadata,
          analysisScope: 'both', allowSilentFallback }, staging, signal);
        preparations.push(result);
        return result;
      });
      assert.equal(metadataRequests.length, 2);
      assert.deepEqual(preparations.map(result => result.status), ['media_rejected', 'ok']);
      assert.equal(preparations[0].audioDirectRejection, true);
      assert.equal(source.hasVideo, true);
      assert.equal(source.hasAudio, true);
      assert.equal(source.audioSourceFailure, undefined);
      assert.equal(await readFile(source.audioPath, 'utf8'), '/new-companion');
      assert.deepEqual((await readdir(staging)).sort(), [basename(source.path), basename(source.audioPath)].sort());
    } finally {
      downloadedTracks = {};
    }
  });

  await t.test('tries an independent audio backup after a temporary server failure', async () => {
    const picture = { ...progressive(720, 'split-picture'), acodec: 'none' };
    const { source } = await recoverAudio({
      variants: [picture, audioWithBackup],
      replies: { '/split-picture': 200, '/primary-audio': 500, '/backup-audio': 200 },
      tracks: { '/split-picture': ['video'], '/backup-audio': ['audio'] },
    });
    assert.deepEqual(requests, ['/split-picture', '/primary-audio', '/primary-audio', '/primary-audio', '/backup-audio']);
    assert.equal(source.hasAudio, true);
    assert.equal(source.audioSourceFailure, undefined);
    assert.equal(await readFile(source.audioPath, 'utf8'), '/backup-audio');
  });

  await t.test('clears a companion access failure when the picture file already carries audio', async () => {
    const picture = { ...progressive(720, 'split-picture'), acodec: 'none' };
    const { source } = await recoverAudio({
      variants: [picture, audioWithBackup],
      replies: { '/split-picture': 200, '/primary-audio': 401, '/backup-audio': 500, '/blocked-audio': 500 },
      tracks: { '/split-picture': ['video', 'audio'] },
    });
    assert.deepEqual(requests, ['/split-picture', '/primary-audio']);
    assert.equal(source.hasAudio, true);
    assert.equal(source.audioSourceFailure, undefined);
    assert.equal(source.audioPath, undefined);
  });

  await t.test('stops when an unverified picture has a companion that requires login', async () => {
    const picture = { ...progressive(720, 'unprobed-picture'), acodec: 'none' };
    const { staging } = await recoverAudio({
      variants: [picture, audioWithBackup],
      replies: { '/unprobed-picture': 200, '/primary-audio': 401 },
      tracks: {}, expectedStatus: 'auth_required',
    });
    assert.deepEqual(requests, ['/unprobed-picture', '/primary-audio']);
    assert.deepEqual(await readdir(staging), []);
  });

  await t.test('stops after a separate audio request is rate limited and preserves the verified picture', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(720, 'silent-720'), audioWithBackup],
      replies: { '/silent-720': 200, '/primary-audio': 429 },
      tracks: { '/silent-720': ['video'] },
    });
    assert.deepEqual(requests, ['/silent-720', '/primary-audio']);
    assert.equal(source.hasVideo, true);
    assert.equal(source.audioSourceFailure, 'rate_limited');
    assert.deepEqual(await readdir(staging), [basename(source.path)]);
  });

  await t.test('keeps a verified picture and reports the first companion access failure precisely', async () => {
    for (const [httpStatus, expectedReason] of [[401, 'auth_required'], [429, 'rate_limited']]) {
      const picture = { ...progressive(720, 'split-picture'), acodec: 'none' };
      const { source, staging } = await recoverAudio({
        variants: [picture, audioWithBackup],
        replies: { '/split-picture': 200, '/primary-audio': httpStatus },
        tracks: { '/split-picture': ['video'] },
      });
      assert.deepEqual(requests, ['/split-picture', '/primary-audio']);
      assert.equal(source.mediaType, 'video');
      assert.equal(source.hasVideo, true);
      assert.equal(source.hasAudio, undefined);
      assert.equal(source.audioSourceFailure, expectedReason);
      assert.equal(await readFile(source.path, 'utf8'), '/split-picture');
      assert.deepEqual(await readdir(staging), [basename(source.path)]);
    }
  });

  await t.test('reports a terminal access failure for audio-only scope on its first audio request', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(720, 'silent-720'), audioWithBackup],
      replies: { '/primary-audio': 401 },
      tracks: {},
      analysisScope: 'audio', expectedStatus: 'auth_required',
    });
    assert.deepEqual(requests, ['/primary-audio']);
    assert.deepEqual(source, { status: 'auth_required' });
    assert.deepEqual(await readdir(staging), []);
  });

  await t.test('audio-only scope can recover an advertised video audio track via a native format', async () => {
    const { source } = await recoverAudio({
      variants: [progressive(720, 'unused-picture'), fragmentedAudio],
      replies: { 'audio:aac': 200 },
      tracks: { 'audio:aac': ['audio'] },
      analysisScope: 'audio',
    });
    assert.deepEqual(requests, ['audio:aac']);
    assert.equal(source.hasAudio, true);
    assert.equal(source.mediaType, 'audio');
    assert.equal(await readFile(source.path, 'utf8'), 'audio:aac');
    assert.deepEqual(source.availableResolutions, []);
  });

  await t.test('retries a silently downloaded candidate with a sound-required native format at the same height', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(480, 'unused-lower'), progressive(720, 'silent-720')],
      replies: { '/silent-720': 200, 'native:720': 200, 'loose:720': 200 },
      tracks: { '/silent-720': ['video'], 'native:720': ['video', 'audio'], 'loose:720': ['video', 'audio'] },
    });
    assert.equal(requests[0], '/silent-720');
    assert.equal(requests.length, 2);
    assert.match(requests[1], /^(native|loose):720$/);
    const selector = nativeRequests[0][nativeRequests[0].indexOf('-f') + 1];
    assert.match(selector, /\+ba\[/);
    assert.ok(selector.split(/\/(?=bv\*?\[)/).filter(branch => branch.startsWith('bv'))
      .every(branch => branch.includes('+ba[')));
    assert.equal(source.sourceHeightUsed, 720);
    assert.equal(source.hasAudio, true);
    assert.equal(source.audioPath, undefined);
    assert.equal(await readFile(source.path, 'utf8'), requests[1]);
    assert.deepEqual(await readdir(staging), [basename(dirname(source.path))]);
  });

  await t.test('keeps looking for audio at lower resolutions after the same-height retry is silent', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(480, 'sound-480'), progressive(720, 'silent-720')],
      replies: { '/silent-720': 200, 'native:720': 200, 'loose:720': 200, '/sound-480': 200 },
      tracks: { '/silent-720': ['video'], 'native:720': ['video'], 'loose:720': ['video'],
        '/sound-480': ['video', 'audio'] },
    });
    assert.equal(requests[0], '/silent-720');
    assert.ok(requests.slice(1, -1).some(address => /^(native|loose):720$/.test(address)));
    assert.equal(requests.at(-1), '/sound-480');
    assert.equal(source.sourceHeightUsed, 480);
    assert.equal(source.sourceHeightRequested, 720);
    assert.equal(source.sourceDowngradeReason, 'source_audio_missing');
    assert.equal(source.hasAudio, true);
    assert.equal(await readFile(source.path, 'utf8'), '/sound-480');
    assert.deepEqual(await readdir(staging), [basename(source.path)]);
  });

  await t.test('returns verified silent video only after exhausting candidates advertised with sound', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(480, 'silent-480'), progressive(720, 'silent-720')],
      replies: { '/silent-720': 200, 'native:720': 'failed', 'loose:720': 'failed',
        '/silent-480': 200, 'native:480': 'failed', 'loose:480': 'failed' },
      tracks: { '/silent-720': ['video'], '/silent-480': ['video'] },
    });
    assert.ok(requests.includes('/silent-480'));
    assert.ok(requests.some(address => /^(native|loose):480$/.test(address)));
    assert.equal(source.sourceHeightUsed, 720);
    assert.equal(source.hasAudio, false);
    assert.equal(source.audioPath, undefined);
    assert.equal(await readFile(source.path, 'utf8'), '/silent-720');
    assert.deepEqual(await readdir(staging), [basename(source.path)]);
  });

  await t.test('reuses downloaded picture while retrying its companion audio on an HTTPS backup', async () => {
    const picture = { ...progressive(720, 'split-picture'), acodec: 'none' };
    const source = await run([picture, audioWithBackup],
      { '/split-picture': 200, '/primary-audio': 'reset', '/backup-audio': 200 },
      ['/split-picture', '/primary-audio', '/backup-audio'], 'ok', 720, 720, undefined, genericUrl);
    assert.deepEqual(await readFile(source.audioPath), bytes);
  });

  await t.test('recovers a transient audio direct-link rejection on the same URL', async () => {
    const source = await run([audioWithBackup], { '/primary-audio': [403, 200] },
      ['/primary-audio', '/primary-audio'], 'ok', undefined, undefined, undefined, genericUrl);
    assert.equal(source.mediaType, 'audio');
  });

  await t.test('recovers pure audio after a temporary error or a missing rendition', async () => {
    const source = await run([audioWithBackup], { '/primary-audio': 500, '/backup-audio': 200 },
      ['/primary-audio', '/backup-audio'], 'ok', undefined, undefined, undefined, genericUrl);
    assert.equal(source.mediaType, 'audio');
    const fallback = await run([audioWithBackup], { '/primary-audio': 404, '/backup-audio': 200 },
      ['/primary-audio', '/backup-audio'], 'ok', undefined, undefined, undefined, genericUrl);
    assert.equal(fallback.mediaType, 'audio');
    const native = await run([audioWithBackup],
      { '/primary-audio': 404, '/backup-audio': 404, '/blocked-audio': 404, 'audio:aac': 200 },
      ['/primary-audio', '/backup-audio', '/blocked-audio', 'audio:aac'], 'ok', undefined, undefined, undefined, genericUrl);
    assert.equal(native.mediaType, 'audio');
  });

  await t.test('audio-only scope tries muxed sources after independent renditions return 404', async () => {
    const { source, staging } = await recoverAudio({
      variants: [progressive(720, 'muxed'), audioWithBackup],
      replies: { '/primary-audio': 404, '/backup-audio': 404, '/blocked-audio': 404,
        'audio:aac': 404, '/muxed': 404, 'native:720': 200 },
      tracks: { 'native:720': ['video', 'audio'] },
      analysisScope: 'audio',
    });
    assert.deepEqual(requests, ['/primary-audio', '/backup-audio', '/blocked-audio', 'audio:aac', '/muxed', 'native:720']);
    assert.equal(source.hasAudio, true);
    assert.equal(source.audioSourceFailure, undefined);
    assert.deepEqual(source.availableResolutions, []);
    assert.deepEqual(await readdir(staging), [basename(dirname(source.path))]);
  });

  await t.test('audio scope on dual-track online media downloads the separate audio without the picture', async () => {
    formats = [progressive(720, 'unused-muxed-video'), audioWithBackup];
    outcomes = { '/primary-audio': 500, '/backup-audio': 200 };
    requests.length = 0;
    const metadata = await resolveLinkedVideo(fakeYtDlp, genericUrl);
    assert.equal(metadata.hasVideo, true);
    assert.equal(metadata.hasAudio, true);
    const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: genericUrl, platform: 'web',
      metadata, analysisScope: 'audio', includeSpectrogram: true }, directory);
    assert.equal(source.status, 'ok', source.status);
    assert.deepEqual(source.availableResolutions, []);
    assert.deepEqual(requests, ['/primary-audio', '/primary-audio', '/primary-audio', '/backup-audio']);
    assert.deepEqual(await readFile(source.path), bytes);
  });

  const signedPicture = { ...progressive(720, 'preferred?sign=fixture-secret'),
    backup_urls: ['https://backup.example.com:8082/alternate?sign=backup-secret'] };
  const expiredAddress = { status: 403, headers: { 'content-type': 'text/plain' },
    body: 'AccessDenied: Request has expired' };

  await t.test('uses the published replacement for an expired signed address after three attempts', async () => {
    await run([progressive(480), signedPicture],
      { '/preferred': expiredAddress, '/alternate': 200 },
      ['/preferred', '/preferred', '/preferred', '/alternate'], 'ok', 720, 720);
    assert.deepEqual(requestPorts, [443, 443, 443, 8082]);
    assert.equal(nativeRequests.length, 0);
  });

  await t.test('tries native format selection at the same resolution before lowering quality', async () => {
    const directFailures = { '/preferred': expiredAddress, '/alternate': expiredAddress,
      'native:720': { diagnostic: 'HTTP Error 403: Signed URL expired' } };
    const sameHeightAttempts = ['/preferred', '/preferred', '/preferred', '/alternate', '/alternate', '/alternate', 'native:720', 'loose:720'];
    await run([progressive(480), signedPicture], { ...directFailures, 'loose:720': 200 },
      sameHeightAttempts, 'ok', 720, 720);
    const source = await run([progressive(480), signedPicture],
      { ...directFailures, 'loose:720': 'failed', '/480': 200 },
      [...sameHeightAttempts, '/480'], 'ok', 720, 480);
    assert.equal(source.sourceDowngradeReason, 'media_rejected');
    assert.match(diagnostics.join(''), /backup\.example\.com:8082/);
    assert.doesNotMatch(diagnostics.join(''), /fixture-secret|backup-secret|\?sign=/);
  });

  await t.test('retains media_rejected after exhausting the signed sources and lower resolutions', async () => {
    const source = await run([progressive(480), signedPicture], {
      '/preferred': expiredAddress, '/alternate': expiredAddress,
      'native:720': 'failed', 'loose:720': 'failed', '/480': 'timeout',
    }, ['/preferred', '/preferred', '/preferred', '/alternate', '/alternate', '/alternate', 'native:720', 'loose:720', '/480'],
    'media_rejected', 720);
    assert.equal(source.directMediaRejected, true);
  });

  await t.test('local storage exhaustion takes precedence over a stale native manifest', async () => {
    const native = { ...progressive(720, 'manifest'), protocol: 'm3u8_native' };
    const source = await run([progressive(480), native],
      { 'native:720': { diagnostic: 'HTTP Error 403: Signed URL expired' }, 'loose:720': 'failed', '/480': 'storage' },
      ['native:720', 'loose:720', '/480'], 'source_storage_limit', 720);
    assert.equal(source.directMediaRejected, undefined);
  });

  await t.test('an authorization or rate-limit response during direct retry stops the ladder', async () => {
    for (const [httpStatus, status] of [[401, 'auth_required'], [429, 'rate_limited']]) {
      await run([progressive(480), signedPicture], { '/preferred': [expiredAddress, httpStatus] },
        ['/preferred', '/preferred'], status, 720);
      assert.equal(nativeRequests.length, 0);
    }
  });

  await t.test('diagnoses reset and unexpected encoding without leaking the media URL', async () => {
    await run(variants, { '/720': 'reset', 'native:720': 'failed', 'loose:720': 'failed', '/480': 'encoding', 'native:480': 200 },
      ['/720', 'native:720', 'loose:720', '/480', 'native:480'], 'ok', 720, 480);
    const logged = diagnostics.join('');
    assert.match(logged, /Direct media download failed[^\r\n]*ECONNRESET/i);
    assert.match(logged, /unexpected Content-Encoding.*expected identity/i);
    assert.doesNotMatch(logged, /https:\/\/cdn\.example\.com/);
  });

  await t.test('keeps the muxed audio when a faster stream has no separate audio to pair', async () => {
    const muxed = progressive(720, 'muxed');
    const fast = { ...progressive(720, 'fast'), fps: 60, acodec: 'none' };
    await run([muxed, fast], { '/muxed': 200 }, ['/muxed'], 'ok', 720, 720);
  });

  await t.test('does not reuse a Bilibili clip authorization failure after an import', async () => {
    const { saveBrowserCookies } = await import('./site-authorization.mjs');
    const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
    const handlers = new Map();
    let extractorCalls = 0;
    registerInfoAndClipTools({ registerTool: (name, _def, handle) => handlers.set(name, handle) }, {
      readLinkedMetadata: async () => ({ status: ++extractorCalls === 1 ? 'auth_required' : 'not_found' }),
    });
    const clip = { url: videoUrl, startSeconds: 0, endSeconds: 2, frames: 1, transcript: false };
    const start = async () => JSON.parse((await handlers.get('analyze_video_clip')(clip)).content[0].text);
    assert.equal((await start()).status, 'auth_required');
    const reused = await start();
    assert.equal(reused.status, 'auth_required');
    assert.equal(reused.reused, true);
    await saveBrowserCookies('www.bilibili.com', [{
      domain: '.bilibili.com', name: 'fixture', value: 'synthetic', path: '/', secure: true, expires: 0,
    }], env.VIDEO_ANALYSIS_COOKIES_DIR);
    assert.equal((await start()).status, 'not_found');
    assert.equal(extractorCalls, 2);
    await rm(env.VIDEO_ANALYSIS_COOKIES_DIR + '/site-www.bilibili.com.txt');
  });

  await t.test('stops when there is insufficient storage for the selected source', async () => {
    await run([progressive(1080), progressive(720), progressive(600), progressive(360)],
      { '/720': 'storage' }, ['/720'], 'source_storage_limit', 720);
  });

  await t.test('a segmented non-YouTube stream can time out before a lower direct stream succeeds', async () => {
    const segmented = { ...progressive(720), protocol: 'm3u8_native' };
    await run([progressive(480), segmented], { '/480': 200 }, ['native:720', '/480'], 'ok', undefined, 480);
  });

  await t.test('tries another same-height compatible native format before lowering quality', async () => {
    const native = { ...progressive(720, 'manifest-primary'), protocol: 'm3u8_native' };
    const backup = { ...progressive(720, 'manifest-backup'), protocol: 'm3u8_native', format_id: 'video-720-backup' };
    await run([progressive(480), backup, native], { 'native:720': 'failed', 'native:720-backup': 200 },
      ['native:720', 'native:720-backup'], 'ok', 720, 720);
    assert.ok(nativeRequests.every(args => args[args.indexOf('-f') + 1].includes('(?::443)?')));
  });

  await t.test('skips an alias of the attempted stream and returns the final timeout across empty rungs', async () => {
    await run([progressive(440, 'low'), progressive(600), progressive(720, 'same'), progressive(1080, 'same')],
      { '/same': 'timeout', '/600': 'timeout', '/low': 'timeout' }, ['/same', '/600', '/low'], 'range_timeout', 1080);
  });

  await t.test('lower-source re-entry skips stream identities already used by the job', async () => {
    const aliases = [progressive(1080, 'same'), progressive(720, 'same'), progressive(480)];
    const first = await run(aliases, { '/same': 200 }, ['/same'], 'ok', undefined, 1080);
    await run(aliases, { '/480': 200 }, ['/480'], 'ok', 720, 480, [first.sourceStreamIdentity]);
  });

  await t.test('stops for authorization even after a higher stream timed out', async () => {
    await run(variants, { '/720': 'timeout', '/480': 401 }, ['/720', '/480'], 'auth_required', 720);
  });

  await t.test('continues to download a source with no advertised resolution', async () => {
    const { height, ...unknownHeight } = progressive(720);
    await run([unknownHeight], { '/720': 200 }, ['/720'], 'ok', undefined, null);
  });

  await t.test('recovers a source without a resolution ladder after transient server errors', async () => {
    const { height, ...primary } = progressive(720, 'default-source');
    const { height: _backupHeight, ...backup } = progressive(720, 'backup-source');
    const metadata = { status: 'ok', mediaType: 'video', hasAudio: true,
      progressiveVideo: [primary, backup], allFrameMedia: [primary] };
    requests.length = 0;
    outcomes = { '/default-source': 503, '/backup-source': 200 };
    const staging = await mkdtemp(join(directory, 'no-resolution-ladder-'));
    const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: genericUrl, platform: 'web', metadata }, staging);
    assert.equal(source.status, 'ok');
    assert.deepEqual(requests, ['/default-source', '/default-source', '/default-source', '/backup-source']);
    assert.deepEqual(await readFile(source.path), bytes);
  });

  await t.test('attempts an only stream at most once', async () => {
    await run([progressive(360)], { '/360': 'timeout' }, ['/360'], 'range_timeout');
  });

  await t.test('publishes real sorted resolutions and passes the selected cap to the frame job', async () => {
    formats = [progressive(360), progressive(600), progressive(1080), progressive(600, 'higher-rate')];
    metadataRequests.length = 0;
    const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
    const { registerSmartFrameTools } = await import('./tools/smart-frames.mjs');
    const registered = new Map();
    const server = { registerTool: (name, definition, handle) => registered.set(name, { definition, handle }) };
    const video = registerInfoAndClipTools(server, { ytDlp: fakeYtDlp });
    const frameJobs = { start: job => ({ data: { maxHeight: job.maxHeight, heights: job.metadata.availableResolutions,
      analysisScope: job.analysisScope, deepAudioAnalysis: job.deepAudioAnalysis, hasVideo: job.hasVideo, hasAudio: job.hasAudio } }) };
    registerSmartFrameTools(server, { frameJobs, video });
    const body = response => JSON.parse(response.content[0].text);
    const info = body(await registered.get('get_video_info').handle({ url: videoUrl }));
    assert.equal(info.platform, 'bilibili');
    assert.equal(info.hasVideo, true);
    assert.equal(info.hasAudio, true);
    assert.deepEqual(info.availableResolutions, [1080, 600, 360]);
    const start = registered.get('start_video_frames');
    assert.equal(start.definition.inputSchema.maxHeight.safeParse(0).success, false);
    assert.equal(start.definition.inputSchema.maxHeight.safeParse(360.5).success, false);
    assert.equal(start.definition.inputSchema.maxHeight.safeParse(undefined).success, true);
    assert.deepEqual(body(await start.handle({ url: videoUrl, question: 'Fixture', maxHeight: 600 })),
      { maxHeight: 600, heights: [1080, 600, 360], hasVideo: true, hasAudio: true });
    assert.deepEqual(body(await start.handle({
      url: videoUrl, question: 'Analyze audio', maxHeight: 600, analysisScope: 'audio', deepAudioAnalysis: false,
    })), { heights: [1080, 600, 360], analysisScope: 'audio', deepAudioAnalysis: false, hasVideo: true, hasAudio: true });
    assert.equal(metadataRequests.length, 1);
  });
});
