import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createClipStore } from './clip-store.mjs';
import { cleanEnv, ffmpegDir, ffmpegPath, ffprobePath } from './windows-runtime.mjs';

const youtube = 'https://www.youtube.com/watch?v=fixture1234';
const customPortClip = 'https://www.bilibili.com:8443/video/BV1test23456/';
const ytDlp = 'fixture-yt-dlp.exe';
const require = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url));

test('clip cache defaults to accepting successful entries when the admission callback is omitted', async () => {
  const store = createClipStore();
  const spec = { startSeconds: 1, endSeconds: 3, frames: 1, transcript: true, deliveryKey: 'fixture' };
  const response = { content: [{ type: 'text', text: '{}' }] };
  await store.track(youtube, spec, Promise.resolve(response));
  assert.equal(store.find(youtube, spec).response, response);
  assert.deepEqual(store.completed(youtube, spec.deliveryKey).map(item => item.response), [response]);
  assert.equal(store.find(youtube, spec, undefined, () => false), undefined);
  assert.deepEqual(store.completed(youtube, spec.deliveryKey, () => false), []);
});

test('Windows YouTube clips cut near the original timestamps, trim overrun, and retry transient failures once', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'youtube-clip-test-'));
  const fixture = join(directory, 'fixture.mp4');
  const oversized = join(directory, 'oversized.mp4');
  const originalExec = childProcess.execFile;
  const originalLookup = dns.lookup;
  const exec = promisify(originalExec);
  const oldCookies = [process.env.VIDEO_ANALYSIS_COOKIES_DIR, process.env.VIDEO_ANALYSIS_COOKIES_FILE];
  process.env.VIDEO_ANALYSIS_COOKIES_DIR = join(directory, 'cookies');
  process.env.VIDEO_ANALYSIS_COOKIES_FILE = '';
  t.after(async () => {
    childProcess.execFile = originalExec;
    dns.lookup = originalLookup;
    syncBuiltinESMExports();
    for (const [index, key] of ['VIDEO_ANALYSIS_COOKIES_DIR', 'VIDEO_ANALYSIS_COOKIES_FILE'].entries()) {
      if (oldCookies[index] === undefined) delete process.env[key];
      else process.env[key] = oldCookies[index];
    }
    if (dirname(await realpath(directory)) === root) await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  await exec(ffmpegPath, [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=25',
    '-t', '2', '-c:v', 'mpeg4', fixture,
  ], { env: cleanEnv(), windowsHide: true });
  await exec(ffmpegPath, [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=25',
    '-t', '14', '-c:v', 'mpeg4', oversized,
  ], { env: cleanEnv(), windowsHide: true });

  const downloads = [];
  const selectors = [];
  const resolvedHosts = [];
  const downloadErrors = [];
  let downloadFixture = fixture;
  let blockDownload;
  const mockedExec = (...args) => originalExec(...args);
  Object.defineProperty(mockedExec, promisify.custom, {
    value: async (file, args, options) => {
      assert.ok(!(file === ffmpegPath && args.some(arg => /^http:\/\/127\.0\.0\.1:\d+\//.test(arg))),
        'A Windows YouTube clip must skip the remote seek relay');
      if (file === ffprobePath) {
        assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file');
      }
      if (file !== ytDlp) return exec(file, args, options);
      if (args.includes('--skip-download')) throw Object.assign(new Error('command failed'), {
        code: 1, stderr: 'ERROR: The read operation timed out',
      });
      downloads.push(args[args.indexOf('--download-sections') + 1]);
      selectors.push(args[args.indexOf('-f') + 1]);
      assert.equal(options.timeout, 90_000);
      const proxy = args[args.indexOf('--proxy') + 1];
      assert.match(proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
      const inputFlags = args[args.indexOf('--downloader-args') + 1];
      assert.ok(inputFlags.includes('-http_proxy ' + proxy));
      assert.match(inputFlags, /-protocol_whitelist https,tls,tcp,httpproxy,crypto\b/);
      assert.match(inputFlags, /-format_whitelist mov,matroska,webm,hls,dash,mpegts,aac\b/);
      assert.match(inputFlags, /-rw_timeout 30000000 -accurate_seek\b/);
      assert.match(args[args.indexOf('--postprocessor-args') + 1], /^ffmpeg_i:-protocol_whitelist file\b/);
      assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4');
      if (args.at(-1) === youtube) {
        assert.equal(args[args.indexOf('--remote-components') + 1], 'ejs:github');
        assert.ok(args[args.indexOf('--js-runtimes') + 1].startsWith('deno:'));
      } else {
        assert.ok(args.includes('--no-remote-components'));
      }
      assert.ok(args.includes('--force-keyframes-at-cuts'));
      if (downloadErrors.length) throw downloadErrors.shift();
      if (blockDownload) await blockDownload;
      const target = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
      await copyFile(downloadFixture, target);
      return { stdout: '', stderr: '' };
    },
  });
  dns.lookup = async hostname => {
    resolvedHosts.push(hostname);
    return [{ address: '8.8.8.8', family: 4 }];
  };
  childProcess.execFile = mockedExec;
  syncBuiltinESMExports();

  const { fetchLinkedRange, fetchYoutubeRange, resolveLinkedVideo } = await import('./linked-video.mjs');
  const { publicVideo, registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
  const { defaultFrameBudget, estimateImageContextUnits, MAX_RESPONSE_BYTES, resolveVideoFrameBudget } = await import('./video-frame-budget.mjs');
  const { estimateTranscriptTokens } = await import('./transcript-delivery.mjs');
  const sharp = require('sharp');
  let progressive = false;
  let clipBudget = defaultFrameBudget;
  let compressibleFrames = false;
  let portraitFrames = false;
  const inputs = [];
  const tools = new Map();
  const video = registerInfoAndClipTools({
    registerTool(name, _description, handler) { tools.set(name, handler); },
  }, {
    ytDlp,
    readYoutubeMetadata: async () => ({
      status: 'ok', duration: 2_520,
      media: progressive ? [{ url: 'https://media.example/fixture.mp4' }] : [],
    }),
    readLinkedMetadata: async url => {
      assert.equal(url, customPortClip);
      return { status: 'ok', title: 'Generic range fixture', duration: 120 };
    },
    async analyzeOneVideo(args, workspace) {
      inputs.push(args);
      assert.ok(isAbsolute(args.pathOrUrl));
      assert.deepEqual(await readFile(args.pathOrUrl), await readFile(fixture));
      assert.equal(args.transcript, false);
      const detailed = args.maxFrames === 4;
      const picture = portraitFrames
        ? sharp({ create: { width: 720, height: 1280, channels: 3, background: '#668888' } })
        : detailed
        ? compressibleFrames
          ? sharp({ create: { width: 1280, height: 720, channels: 3, background: '#668888' } })
          : sharp(randomBytes(960 * 540 * 3), { raw: { width: 960, height: 540, channels: 3 } })
        : sharp({ create: { width: 100, height: 50, channels: 3, background: '#008888' } });
      await picture
        .jpeg().toFile(join(workspace, 'frame.jpg'));
      const frames = Array.from({ length: args.maxFrames }, (_, index) => ({ image: 'frame.jpg', timestamp: 0.125 + index * 0.25 }));
      await writeFile(join(workspace, 'manifest.json'), JSON.stringify({ frames }));
      return { status: 'ok', title: 'Fixture' };
    },
    async transcribeClip(source) {
      assert.deepEqual(await readFile(source.path), await readFile(fixture));
      return { status: 'ready', source: 'fixture', segments: [{ startSeconds: 0.25, endSeconds: 0.5, text: 'fixture' }] };
    },
    loadSharp: () => sharp,
    getFrameBudget: () => clipBudget,
    transcriptDelivery: {
      archive: async (_id, speech) => speech,
      deliverForBudget: speech => speech,
    },
  });
  const payload = reply => JSON.parse(reply.content[0].text);
  const clip = startSeconds => ({ url: youtube, startSeconds, endSeconds: startSeconds + 2, frames: 1, transcript: true });

  const fragmented = await tools.get('analyze_youtube_clip')(clip(5));
  assert.deepEqual(payload(fragmented).frameTimes, [5.125]);
  assert.equal(payload(fragmented).segments[0].startSeconds, 5.25);
  assert.equal(fragmented.content[1].type, 'image');
  progressive = true;
  const deep = await tools.get('analyze_video_clip')(clip(2_100));
  assert.deepEqual(payload(deep).frameTimes, [2_100.125]);
  const background = await video.analyzeVideoClip(clip(2_400), undefined, { url: youtube, durationSeconds: 2_520 });
  assert.deepEqual(payload(background).frameTimes, [2_400.125]);
  assert.deepEqual(downloads, ['*5-7', '*2100-2102', '*2400-2402']);
  assert.ok(inputs.every(input => input.start === undefined && input.end === undefined));

  const firstHeight = await tools.get('analyze_video_clip')({ ...clip(100), maxHeight: 480 });
  const secondHeight = await tools.get('analyze_video_clip')({ ...clip(100), maxHeight: 360 });
  assert.deepEqual(payload(firstHeight).frameTimes, [100.125]);
  assert.deepEqual(payload(secondHeight).frameTimes, [100.125]);
  assert.match(selectors.at(-2), /\[height<=480\]/);
  assert.match(selectors.at(-1), /\[height<=360\]/);
  assert.notEqual(payload(secondHeight).reused, true);

  const detailed = await tools.get('analyze_video_clip')({ ...clip(110), frames: 4 });
  assert.equal(detailed.isError, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(detailed), 'utf8') <= MAX_RESPONSE_BYTES);
  const delivered = payload(detailed).frameTimes.length;
  assert.ok(delivered > 0 && delivered <= 4);
  assert.equal(detailed.content.length, delivered + 1);
  const again = await tools.get('analyze_video_clip')({ ...clip(110), frames: 4 });
  assert.equal(payload(again).reused, true);
  assert.ok(Buffer.byteLength(JSON.stringify(again), 'utf8') <= MAX_RESPONSE_BYTES);

  await t.test('charges the emitted image dimensions and the exact clip text together', async t => {
    t.after(() => { clipBudget = defaultFrameBudget; compressibleFrames = false; });
    compressibleFrames = true;
    clipBudget = { ...defaultFrameBudget, contextTokens: 15_500, textTokens: 7_000, outputReserveTokens: 8_000 };
    const budget = clipBudget.contextTokens - clipBudget.textTokens - clipBudget.outputReserveTokens;
    const constrained = await tools.get('analyze_video_clip')({ ...clip(115), frames: 4 });
    assert.equal(constrained.isError, undefined);
    const [body, ...images] = constrained.content;
    assert.ok(images.length > 0 && images.length < 4);
    assert.equal(images.length, payload(constrained).frameTimes.length);
    assert.equal(payload(constrained).segments[0].text, 'fixture');
    let used = estimateTranscriptTokens(body.text);
    for (const image of images) {
      const { width, height } = await sharp(Buffer.from(image.data, 'base64')).metadata();
      used += estimateImageContextUnits(width, height, clipBudget.modelProfile);
    }
    assert.ok(used <= budget, `Delivered ${used} context units in a ${budget}-unit media pool`);
  });

  await t.test('reloads the clip when the response byte cap is lowered and caches only matching delivery', async t => {
    t.after(() => { clipBudget = defaultFrameBudget; });
    clipBudget = { ...defaultFrameBudget, maxResponseBytes: 30_000 };
    assert.ok(Buffer.byteLength(JSON.stringify(again), 'utf8') > clipBudget.maxResponseBytes);
    assert.equal(video.completedClips(youtube).length, 0);
    const previousDownloads = downloads.length;
    const input = { ...clip(110), frames: 4 };
    const next = await tools.get('analyze_video_clip')(input);
    const replay = await tools.get('analyze_video_clip')(input);
    assert.equal(next.isError, undefined);
    assert.equal(payload(next).reused, undefined);
    assert.equal(payload(replay).reused, true);
    assert.ok(next.content.some(block => block.type === 'image'));
    assert.equal(downloads.length - previousDownloads, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(next), 'utf8') <= clipBudget.maxResponseBytes);
    assert.ok(Buffer.byteLength(JSON.stringify(replay), 'utf8') <= clipBudget.maxResponseBytes);
    assert.equal(video.completedClips(youtube).length, 1);
  });

  await t.test('revalidates cache and new clips against the visual units, byte cap and labeled dimensions', async t => {
    t.after(() => { clipBudget = defaultFrameBudget; portraitFrames = false; });
    const input = { ...clip(110), frames: 4 };
    const before = downloads.length;
    clipBudget = { ...defaultFrameBudget, maxResponseBytes: 30_000, maxImageContextUnits: 500 };
    assert.equal(video.completedClips(youtube).length, 0);
    const tighter = await tools.get('analyze_video_clip')(input);
    const replay = await tools.get('analyze_video_clip')(input);
    assert.equal(tighter.isError, undefined, tighter.content[0].text);
    assert.equal(payload(tighter).reused, undefined);
    assert.equal(payload(replay).reused, true);
    assert.equal(downloads.length, before + 1);
    const { maxImageBytes, imageTokenCounting: { maxDimension } } = resolveVideoFrameBudget(clipBudget);
    for (const response of [tighter, replay]) {
      assert.ok(response.content.length > 1);
      assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= clipBudget.maxResponseBytes);
      let imageUnits = 0;
      for (const image of response.content.slice(1)) {
        const jpeg = Buffer.from(image.data, 'base64');
        assert.ok(jpeg.length <= maxImageBytes);
        const { width, height } = await sharp(jpeg).metadata();
        assert.ok(Math.max(width, height) <= maxDimension);
        imageUnits += estimateImageContextUnits(width, height, clipBudget.modelProfile);
      }
      assert.ok(imageUnits <= clipBudget.maxImageContextUnits);
    }

    portraitFrames = true;
    clipBudget = { ...defaultFrameBudget, modelProfile: 'generic' };
    const portrait = await tools.get('analyze_video_clip')(clip(116));
    const portraitReplay = await tools.get('analyze_video_clip')(clip(116));
    assert.equal(portrait.isError, undefined, portrait.content[0].text);
    assert.equal(payload(portraitReplay).reused, true);
    assert.equal(portrait.content[1].data, portraitReplay.content[1].data);
    const { width, height } = await sharp(Buffer.from(portrait.content[1].data, 'base64')).metadata();
    assert.equal(height, 1280, 'Scale the pre-label image to 1280 minus the timestamp bar');
    assert.ok(width < 720, 'Preserve the source aspect ratio');
  });

  await t.test('protects the generic range fallback and preserves nondefault HTTPS ports', async () => {
    assert.deepEqual(publicVideo(customPortClip), { canonical: customPortClip, platform: 'web', part: 1 });
    const before = downloads.length;
    const reply = await tools.get('analyze_video_clip')({
      url: customPortClip, startSeconds: 24, endSeconds: 26, frames: 1, transcript: false, maxHeight: 360,
    });
    assert.equal(reply.isError, undefined, reply.content[0].text);
    assert.deepEqual(payload(reply).frameTimes, [24.125]);
    assert.equal(payload(reply).url, customPortClip);
    assert.equal(payload(reply).platform, 'web');
    assert.equal(resolvedHosts.at(-1), 'www.bilibili.com.');
    assert.equal(downloads.length, before + 1);
    assert.equal(downloads.at(-1), '*24-26');
    assert.match(selectors.at(-1), /\[height<=\?360\]/);
    assert.match(selectors.at(-1), /\[url~="\^https:\/\//);
    assert.doesNotMatch(selectors.at(-1), /\/(?:best|bv\*)$/);
  });

  for (const protocol of ['m3u8_native', 'http_dash_segments']) {
    const format = `best*[format_id=${protocol}][height=360]`;
    const ranged = await fetchLinkedRange({ media: [], fullSourceCandidates: [
      { kind: 'native', height: 720, format: 'unused' }, { kind: 'native', height: 360, format },
    ] }, directory, 120, 122, { ytDlp, canonical: 'https://fixture.example/video', maxHeight: 360 });
    assert.equal(ranged.status, 'ok');
    assert.equal(selectors.at(-1), format);
    assert.equal(downloads.at(-1), '*120-122');
  }

  assert.equal((await fetchYoutubeRange(ytDlp, youtube, directory, 0, 10)).status, 'range_unavailable');
  downloadFixture = oversized;
  const trimmed = await fetchYoutubeRange(ytDlp, youtube, directory, 1_500, 1_502);
  assert.equal(trimmed.status, 'ok');
  const inspected = await exec(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1',
    trimmed.path], { env: cleanEnv(), windowsHide: true });
  assert.ok(Math.abs(Number(inspected.stdout) - 2) < 0.1);
  downloadFixture = fixture;

  const timeout = () => Object.assign(new Error('timeout'), {
    killed: true,
    stderr: 'WARNING: Cookie fixture=private\nError opening input: Downloader stalled at https://www.youtube.com/?secret=test-value',
  });
  let stderr = '';
  const capture = t.mock.method(process.stderr, 'write', data => { stderr += data; return true; });
  try {
    let previousDownloads = downloads.length;
    downloadErrors.push(new Error('connection reset by peer'));
    assert.equal((await fetchYoutubeRange(ytDlp, youtube, directory, 1_800, 1_802)).status, 'ok');
    assert.equal(downloads.length - previousDownloads, 2);
    previousDownloads = downloads.length;
    downloadErrors.push(timeout(), timeout());
    assert.equal((await fetchYoutubeRange(ytDlp, youtube, directory, 0, 2)).status, 'range_timeout');
    assert.equal(downloads.length - previousDownloads, 2);
    previousDownloads = downloads.length;
    downloadErrors.push(Object.assign(new Error('Command failed: fixture --socket-timeout 10'), { code: 1 }));
    assert.equal((await fetchYoutubeRange(ytDlp, youtube, directory, 0, 2)).status, 'range_unavailable');
    assert.equal(downloads.length - previousDownloads, 1);
    downloadErrors.push(Object.assign(new Error('command failed'), { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden' }));
    assert.equal((await fetchYoutubeRange(ytDlp, youtube, directory, 0, 2)).status, 'media_rejected');
    assert.equal(downloads.length - previousDownloads, 2);
    assert.equal((await resolveLinkedVideo(ytDlp, youtube)).status, 'range_timeout');
  } finally {
    capture.mock.restore();
  }
  assert.match(stderr, /youtube_range_download:.*clip download failed.*attempt 2.*time limit.*Downloader stalled/);
  assert.match(stderr, /metadata:.*exit code 1.*timed out/);
  assert.doesNotMatch(stderr, /fixture=private|test-value/);

  let finishDownload;
  blockDownload = new Promise(resolve => { finishDownload = resolve; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const input = clip(2_000);
    const previousDownloads = downloads.length;
    const pending = tools.get('analyze_youtube_clip')(input);
    t.mock.timers.tick(28_000);
    assert.equal(payload(await pending).status, 'in_progress');
    assert.equal(payload(await tools.get('get_video_clip_progress')({ url: youtube })).clips
      .find(item => item.startSeconds === input.startSeconds).status, 'in_progress');
    assert.equal(payload(await tools.get('analyze_youtube_clip')(input)).status, 'in_progress');
    const cached = video.analyzeVideoClip(input, undefined, { url: youtube, durationSeconds: 2_520 });
    finishDownload();
    assert.deepEqual(payload(await cached).frameTimes, [2_000.125]);
    assert.equal(downloads.length - previousDownloads, 1);
  } finally {
    finishDownload();
    t.mock.timers.reset();
  }
});

test('Windows even sampling reports the actual PTS of the selected decoded frame', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'even-pts-test-'));
  const previousPath = process.env.PATH;
  process.env.PATH = ffmpegDir + delimiter + previousPath;
  t.after(async () => {
    process.env.PATH = previousPath;
    if (dirname(await realpath(directory)) === root) await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const path = join(directory, 'timestamps.mp4');
  await promisify(childProcess.execFile)(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=2:duration=2', '-c:v', 'mpeg4', path,
  ], { env: cleanEnv(), windowsHide: true });
  const { sampleEven } = await import('../video-extract-mcp-0.16.2/dist/vision/even.js');
  const frames = await sampleEven(path, 0, 2, 3, directory);
  assert.deepEqual(frames.map(frame => frame.timestamp), [0, 1, 1.5]);
  const single = await sampleEven(path, 0.67, 0.67, 1, directory);
  assert.deepEqual(single.map(frame => frame.timestamp), [1]);
});
