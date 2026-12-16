import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { copyFile, lstat, mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

const run = promisify(childProcess.execFile);
const audioUrl = 'https://media.example.com/episode.flac';

async function isolatedDirectory(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'audio-source-test-'));
  t.after(async () => {
    const directory = await realpath(root);
    assert.equal(dirname(directory), parent);
    assert.match(basename(directory), /^audio-source-test-[a-z\d]+$/i);
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  t.mock.method(process.stderr, 'write', () => true);
  return root;
}

function setTestEnvironment(t, root) {
  const settings = {
    LOCALAPPDATA: root,
    VIDEO_ANALYSIS_COOKIES_DIR: join(root, 'site-cookies'),
    VIDEO_ANALYSIS_COOKIES_FILE: '',
  };
  for (const [name, value] of Object.entries(settings)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test('a WAV file and an MP3 with embedded cover art are staged and prepared as pure audio', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await isolatedDirectory(t);
  setTestEnvironment(t, root);
  const { stageLocalVideo, getStagedVideo, listLocalVideos, prepareStagedVideo } = await import('./local-video-registry.mjs');
  const wav = join(root, '录音.wav');
  const mp3 = join(root, '片头音乐.mp3');
  const cover = join(root, 'cover.jpg');
  const opts = { windowsHide: true, env: cleanEnv(), timeout: 15_000 };
  const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1'];
  await run(ffmpegPath, ['-v', 'error', ...tone, wav], opts);
  await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=64x64',
    '-frames:v', '1', cover], opts);
  await run(ffmpegPath, ['-v', 'error', ...tone, '-i', cover, '-map', '0:a', '-map', '1:v',
    '-c:v', 'copy', '-disposition:v', 'attached_pic', mp3], opts);

  for (const path of [wav, mp3]) {
    const staged = await stageLocalVideo(path);
    assert.equal(staged.mediaType, 'audio');
    assert.deepEqual(staged.availableResolutions, []);
    assert.ok(staged.durationSeconds >= 1);
    assert.deepEqual(await getStagedVideo(staged.localVideoId), staged);
    const source = await prepareStagedVideo(staged.localVideoId, undefined, AbortSignal.timeout(15_000));
    assert.equal(source.status, 'ok');
    assert.equal(source.mediaType, 'audio');
    assert.equal(source.path, path);
  }
  assert.deepEqual((await listLocalVideos()).videos.map(media => media.mediaType), ['audio', 'audio']);
});

test('staged local IDs survive Windows read-only changes and still detect modified or replaced media', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await isolatedDirectory(t);
  setTestEnvironment(t, root);
  const { stageLocalVideo, getStagedVideo, listLocalVideos, prepareStagedVideo } = await import('./local-video-registry.mjs');
  const media = join(root, 'staged.wav');
  const registry = join(root, 'VideoAnalysis', 'local-videos.json');
  const attrib = join(process.env.SystemRoot ?? process.env.WINDIR ?? 'C:/Windows', 'System32', 'attrib.exe');
  const options = { windowsHide: true, env: cleanEnv(), timeout: 15_000 };
  await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', media], options);
  const originalTime = new Date('2025-01-01T00:00:00Z');
  await utimes(media, originalTime, originalTime);
  const staged = await stageLocalVideo(media);
  const stagedRows = JSON.parse(await readFile(registry, 'utf8'));
  const before = await lstat(media);
  const fingerprint = [before.dev, before.ino, before.size, before.mtimeMs].join(':');
  assert.equal(stagedRows[0].revision, fingerprint);
  // Exercise an existing registry row before explicitly staging the file again.
  stagedRows[0].revision = fingerprint + ':' + before.ctimeMs;
  const legacyRegistry = JSON.stringify(stagedRows);
  await writeFile(registry, legacyRegistry);

  await run(attrib, ['+R', media], options);
  try {
    const readOnly = await lstat(media);
    assert.notEqual(readOnly.ctimeMs, before.ctimeMs);
    assert.deepEqual(await getStagedVideo(staged.localVideoId), staged);
    assert.equal((await listLocalVideos()).latestLocalVideoId, staged.localVideoId);
    assert.equal((await prepareStagedVideo(staged.localVideoId, undefined, AbortSignal.timeout(15_000))).status, 'ok');
    assert.equal(await readFile(registry, 'utf8'), legacyRegistry);

    assert.equal((await stageLocalVideo(media)).localVideoId, staged.localVideoId);
    assert.equal(JSON.parse(await readFile(registry, 'utf8'))[0].revision, fingerprint);
    assert.deepEqual(await getStagedVideo(staged.localVideoId), staged);
  } finally {
    await run(attrib, ['-R', media], options);
  }

  const changed = await readFile(media);
  changed[changed.length - 1] ^= 1;
  await writeFile(media, changed);
  assert.equal((await lstat(media)).size, before.size);
  await assert.rejects(getStagedVideo(staged.localVideoId), { code: 'local_file_changed' });

  const changedTime = new Date('2025-01-02T00:00:00Z');
  await utimes(media, changedTime, changedTime);
  const updated = await stageLocalVideo(media);
  const previous = await lstat(media);
  const oldPath = join(root, 'old.wav');
  await rename(media, oldPath);
  await copyFile(oldPath, media);
  await utimes(media, changedTime, changedTime);
  const replacement = await lstat(media);
  assert.equal(replacement.size, previous.size);
  assert.equal(replacement.mtimeMs, previous.mtimeMs);
  assert.notEqual(replacement.ino, previous.ino);
  assert.equal((await listLocalVideos()).latestLocalVideoId, null);
  assert.equal((await prepareStagedVideo(updated.localVideoId, undefined, AbortSignal.timeout(15_000))).status, 'local_file_changed');
});

test('online metadata and source preparation classify progressive and fragmented audio with no resolutions', async t => {
  const root = await isolatedDirectory(t);
  setTestEnvironment(t, root);
  const requests = [];
  const downloadedBytes = Buffer.from('synthetic media response');
  const fragmentedUrl = 'https://media.example.com/music';
  const ytDlp = 'fixture-yt-dlp.exe';
  const execFixture = () => assert.fail('Use the promisified extractor');
  Object.defineProperty(execFixture, promisify.custom, { value: async (file, args) => {
    if (file === ytDlp) {
      const fragmented = args.at(-1) === fragmentedUrl;
      if (args.includes('--dump-single-json')) {
        const format = fragmented ? { format_id: '128', protocol: 'm3u8_native', ext: 'm4a',
          vcodec: 'none', acodec: 'aac', url: 'https://media.example.com/audio.m3u8' }
          : { protocol: 'https', ext: 'flac', url: audioUrl };
        const storyboard = { protocol: 'mhtml', ext: 'mhtml', height: 64, vcodec: 'images' };
        return { stdout: JSON.stringify({ title: 'Audio fixture', ...(fragmented && { duration: 35 }),
          formats: fragmented ? [format, storyboard] : [format] }), stderr: '' };
      }
      assert.ok(fragmented);
      assert.match(args[args.indexOf('-f') + 1], /^ba\[format_id="128"\]\[ext=m4a\]/);
      assert.ok(args.includes('--proxy'));
      assert.ok(!args.includes('--merge-output-format'));
      await writeFile(args[args.indexOf('-o') + 1].replace('%(ext)s', 'm4a'), downloadedBytes);
      return { stdout: '', stderr: '' };
    }
    assert.ok(args.includes('json'));
    const input = args.at(-1);
    if (!/^http:\/\/127\.0\.0\.1:/.test(input)) {
      assert.deepEqual(await readFile(input), downloadedBytes);
    }
    return { stdout: JSON.stringify({ format: { duration: '17.5' }, streams: [{ codec_type: 'audio' }] }), stderr: '' };
  } });
  const original = childProcess.execFile;
  childProcess.execFile = execFixture;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (url, _options, onResponse) => {
    requests.push(url.href);
    const outgoing = new EventEmitter();
    outgoing.setTimeout = () => {};
    outgoing.end = () => {
      const media = Readable.from([downloadedBytes]);
      media.statusCode = 200;
      media.headers = { 'content-length': String(downloadedBytes.length) };
      onResponse(media);
    };
    return outgoing;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  const { resolveLinkedVideo } = await import('./linked-video.mjs');
  const { prepareFrameSource } = await import('./frame-sheet-source.mjs');
  const metadata = await resolveLinkedVideo(ytDlp, audioUrl);
  assert.equal(metadata.status, 'ok');
  assert.equal(metadata.mediaType, 'audio');
  assert.equal(metadata.duration, 17.5);
  assert.deepEqual(metadata.availableResolutions, []);
  const source = await prepareFrameSource({ ytDlp, url: audioUrl, platform: 'web', metadata }, root);
  assert.equal(source.status, 'ok');
  assert.equal(source.mediaType, 'audio');
  assert.equal(source.hasAudio, true);
  assert.deepEqual(source.availableResolutions, []);
  assert.deepEqual(await readFile(source.path), downloadedBytes);
  assert.deepEqual(requests, [audioUrl]);

  const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
  const handlers = new Map();
  registerInfoAndClipTools({ registerTool: (name, _schema, handler) => handlers.set(name, handler) }, { ytDlp });
  const info = await handlers.get('get_video_info')({ url: audioUrl });
  const result = JSON.parse(info.content[0].text);
  assert.equal(result.mediaType, 'audio');
  assert.deepEqual(result.availableResolutions, []);

  if (process.platform === 'win32') {
    const fragmented = await resolveLinkedVideo(ytDlp, fragmentedUrl);
    assert.equal(fragmented.mediaType, 'audio');
    assert.equal(fragmented.duration, 35);
    assert.deepEqual(fragmented.availableResolutions, []);
    assert.deepEqual(fragmented.allFrameMedia, []);
    const native = await prepareFrameSource({ ytDlp, url: fragmentedUrl, platform: 'web', metadata: fragmented }, root);
    assert.equal(native.status, 'ok');
    assert.equal(native.mediaType, 'audio');
    assert.equal(native.hasAudio, true);
    assert.deepEqual(await readFile(native.path), downloadedBytes);
  }
});
