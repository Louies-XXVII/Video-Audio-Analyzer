import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { copyFile, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const videoUrl = 'https://www.youtube.com/watch?v=fixture1234';
const fakeYtDlp = 'fixture-yt-dlp.exe';
const originalExecFile = childProcess.execFile;
const originalLookup = dns.lookup;
const originalRequest = https.request;
const extract = promisify(originalExecFile);

test('an authenticated fragmented YouTube source reaches MCP frame encoding', { skip: process.platform !== 'win32' }, async t => {
  const temporaryRoot = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'youtube-fragmented-test-'));
  const cookies = join(directory, 'site-cookies');
  const fixture = join(directory, 'source-fixture.mp4');
  const env = {
    TEMP: directory, TMP: directory, HTTPS_PROXY: '',
    VIDEO_ANALYSIS_COOKIES_DIR: cookies, VIDEO_ANALYSIS_COOKIES_FILE: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    dns.lookup = originalLookup;
    https.request = originalRequest;
    syncBuiltinESMExports();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (dirname(await realpath(directory)) === temporaryRoot) await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });

  const { cleanEnv, ffmpegPath } = await import('./windows-runtime.mjs');
  await extract(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=25',
    '-frames:v', '25', '-c:v', 'mpeg4', fixture,
  ], { env: cleanEnv(), windowsHide: true });

  const calls = [];
  const fragmented = height => ({
    format_id: 'native-' + height,
    protocol: 'm3u8_native', url: 'https://www.youtube.com/fragmented-fixture-' + height,
    ext: 'mp4', height, fps: 25, vcodec: 'avc1', acodec: 'mp4a', fragments: [{ path: 'fixture-fragment' }],
  });
  const format = fragmented(360);
  const metadata = {
    id: 'fixture1234', title: 'Authorized fixture', extractor_key: 'Youtube',
    duration: 1, availability: 'needs_auth', live_status: 'not_live', formats: [format],
  };
  let diagnostic;
  let blockMedia;
  let failureMessage;
  let missingFormatsMessage;
  let expectedDownloadHeight = 360;
  let onNativeDownload;
  let directFailure;
  async function fixtureRun(file, args, options) {
    if (file !== fakeYtDlp) return extract(file, args, options);
    calls.push(args);
    assert.equal(args.at(-1), videoUrl);
    assert.match(args[args.indexOf('--proxy') + 1], /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(args.includes('--ignore-config'));
    assert.ok(args.includes('--no-cookies-from-browser'));
    assert.ok(!args.includes('--no-remote-components'));
    assert.equal(args[args.indexOf('--remote-components') + 1], 'ejs:github');

    const cookieIndex = args.indexOf('--cookies');
    if (cookieIndex === -1) throw Object.assign(new Error('fixture auth'), {
      stderr: 'ERROR: [youtube] Sign in to confirm you are not a bot',
    });
    const jarPath = args[cookieIndex + 1];
    const jar = await readFile(jarPath, 'utf8');
    assert.match(jar, /^#HttpOnly_\.youtube\.com\tTRUE\t\/\tTRUE\t0\tfixture\t(?:synthetic|refreshed)$/m);
    if (diagnostic) throw Object.assign(new Error('fixture failure'), {
      stderr: 'ERROR: [youtube] Fixture pipeline error 741\nWARNING: "' + jarPath + '" ' + diagnostic,
    });
    if (failureMessage) throw Object.assign(new Error('fixture failure'), { stderr: failureMessage });
    if (args.includes('--skip-download') && missingFormatsMessage) {
      return { stdout: JSON.stringify({ ...metadata, formats: [] }), stderr: missingFormatsMessage };
    }
    if (args.includes('--skip-download')) return { stdout: JSON.stringify(metadata), stderr: '' };
    if (blockMedia) throw Object.assign(new Error('fixture expired during download'), {
      stderr: 'ERROR: [youtube] Sign in to confirm you are not a bot',
    });

    const outputIndex = args.findIndex(arg => arg === '-o' || arg === '--output');
    assert.notEqual(outputIndex, -1);
    const output = args[outputIndex + 1].replace('%(ext)s', 'mp4');
    assert.ok(isAbsolute(output));
    assert.equal(args[args.indexOf('--downloader') + 1], 'native');
    const selector = args[args.findIndex(arg => arg === '-f' || arg === '--format') + 1];
    const match = /^best\*\[format_id=native-(\d+)\]\[height=\1\]/.exec(selector);
    assert.ok(match, `Expected a pinned native video format, got ${selector}`);
    const height = Number(match[1]);
    if (!onNativeDownload) assert.equal(height, expectedDownloadHeight);
    assert.ok(output.endsWith('.mp4'));
    await onNativeDownload?.(height, output);
    await copyFile(fixture, output);
    return { stdout: output + '\n', stderr: '' };
  }
  const fixtureExec = (...args) => originalExecFile(...args);
  Object.defineProperty(fixtureExec, promisify.custom, { value: fixtureRun });
  childProcess.execFile = fixtureExec;
  dns.lookup = async hostname => {
    assert.equal(hostname, 'www.youtube.com.');
    return [{ address: '8.8.8.8', family: 4 }];
  };
  const directRequests = [];
  https.request = (url, _options, onResponse) => {
    directRequests.push(url.pathname);
    const outgoing = new EventEmitter();
    outgoing.setTimeout = () => {};
    outgoing.end = () => {
      const failure = directFailure?.(url.pathname);
      if (failure) {
        outgoing.emit('error', failure);
        return;
      }
      const media = createReadStream(fixture);
      media.statusCode = 200;
      media.headers = {};
      onResponse(media);
    };
    return outgoing;
  };
  syncBuiltinESMExports();

  const { resolveLinkedVideo } = await import('./linked-video.mjs');
  const { prepareFrameSource } = await import('./frame-sheet-source.mjs');
  const { importSiteCookies } = await import('./site-authorization.mjs');
  const denoPath = join(directory, 'fixture-deno.exe');
  const readMetadata = () => resolveLinkedVideo(fakeYtDlp, videoUrl, { denoPath });
  assert.equal((await readMetadata()).status, 'auth_required');

  const exported = join(directory, 'synthetic-cookies.txt');
  await writeFile(exported, '# Netscape HTTP Cookie File\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tfixture\tsynthetic\n');
  await importSiteCookies(videoUrl, exported, cookies);
  const resolved = await readMetadata();
  assert.equal(resolved.status, 'ok');
  assert.equal(resolved.duration, metadata.duration);
  assert.equal(resolved.youtubeDownload, true);
  assert.equal(resolved.allFrameMedia.length, 0);
  assert.deepEqual(resolved.availableResolutions, [360]);

  const { createSmartFrameJobs } = await import('./smart-frame-jobs.mjs');
  const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
  const { registerSmartFrameTools } = await import('./tools/smart-frames.mjs');
  const { planVideoFrames } = await import('./smart-frame-plan.mjs');
  const { seekKeyframeEvidence } = await import('./seek-keyframe-evidence.mjs');
  const { decodeFrameSheets } = await import('./frame-sheet-decoder.mjs');
  const { defaultFrameBudget } = await import('./video-frame-budget.mjs');
  const { createVideoAuthorizationAlerts } = await import('./video-authorization-alerts.mjs');
  const stages = new Set();
  const frameJobs = createSmartFrameJobs({
    getBudget: () => ({ ...defaultFrameBudget, maxOutputFrames: 12 }),
    prepare: (job, workspace, signal) => prepareFrameSource({ ytDlp: fakeYtDlp, ...job }, workspace, signal),
    plan(options) {
      stages.add(frameJobs.monitorJobs()[0]?.stage);
      return planVideoFrames(options);
    },
    seekKeyframes: seekKeyframeEvidence,
    decode(...args) {
      stages.add(frameJobs.monitorJobs()[0]?.stage);
      return decodeFrameSheets(...args);
    },
  });
  const tools = new Map();
  const server = { registerTool(name, _description, handle) { tools.set(name, handle); } };
  const statusPath = join(directory, 'video-analysis-monitor-10000000000000000000000000000000.json');
  const video = registerInfoAndClipTools(server, {
    ytDlp: fakeYtDlp, readYoutubeMetadata: readMetadata,
    reportAuthorizationRequired: createVideoAuthorizationAlerts(statusPath),
  });
  registerSmartFrameTools(server, { frameJobs, video });
  const input = {
    url: videoUrl, question: 'Inspect the fixture', mode: 'all_frames', transcript: false, spectrogram: false,
  };
  blockMedia = true;
  const rejected = JSON.parse((await tools.get('start_video_frames')(input)).content[0].text);
  const failed = await tools.get('get_video_frame_page')({ jobId: rejected.jobId, offset: 0 });
  assert.equal(JSON.parse(failed.content[0].text).reason, 'auth_expired');
  const repeated = JSON.parse((await tools.get('start_video_frames')(input)).content[0].text);
  assert.notEqual(repeated.jobId, rejected.jobId);
  const failedRetry = await tools.get('get_video_frame_page')({ jobId: repeated.jobId, offset: 0 });
  assert.equal(JSON.parse(failedRetry.content[0].text).reason, 'auth_expired');
  blockMedia = false;
  await writeFile(exported, '# Netscape HTTP Cookie File\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tfixture\trefreshed\n');
  await importSiteCookies(videoUrl, exported, cookies);

  const started = await tools.get('start_video_frames')(input);
  const initial = JSON.parse(started.content[0].text);
  assert.equal(started.isError, undefined, initial.message);
  assert.notEqual(initial.jobId, rejected.jobId);
  assert.equal(initial.stage, 'source_preparation');

  const page = await tools.get('get_video_frame_page')({ jobId: initial.jobId, offset: 0 });
  const evidence = JSON.parse(page.content[0].text);
  assert.ok(stages.has('visual_profile'), 'Observed stages: ' + [...stages].join(', '));
  assert.ok(stages.has('encoding'), 'Job did not reach encoding');
  assert.ok(evidence.deliveredFrames > 0, JSON.stringify(evidence));
  assert.ok(page.content.some(block => block.type === 'image' && block.mimeType === 'image/jpeg'));
  assert.equal(calls.filter(args => !args.includes('--skip-download')).length, 3);

  for (const [error, status] of [
    ['ERROR: [youtube] Human verification is required', 'auth_expired'],
    ['WARNING: [youtube] HTTP Error 429\nERROR: [youtube] Verify that you are not a robot', 'auth_expired'],
    ['ERROR: [youtube] HTTP Error 403: Forbidden', 'media_rejected'],
    ['WARNING: [youtube] You may sign in\nERROR: [youtube] HTTP Error 429: Too Many Requests', 'rate_limited'],
  ]) {
    failureMessage = error;
    assert.equal((await readMetadata()).status, status);
  }
  failureMessage = undefined;

  missingFormatsMessage = 'WARNING: [youtube] 请先完成人机验证';
  const originalUrl = 'https://youtu.be/fixture1234?t=42';
  const info = await tools.get('get_video_info')({ url: originalUrl });
  assert.equal(JSON.parse(info.content[0].text).status, 'auth_expired');
  let posted;
  const noticePath = statusPath.replace(/\.json$/, '.auth.json');
  for (let attempt = 0; attempt < 10; attempt++) {
    posted = await readFile(noticePath, 'utf8').then(JSON.parse, () => undefined);
    if (posted) break;
    await wait(15);
  }
  assert.equal(posted?.requests[0]?.url, originalUrl);
  assert.equal(posted.requests[0].host, 'www.youtube.com');

  missingFormatsMessage = 'WARNING: [youtube] n challenge solving failed: no matching scripts available';
  let solverLog = '';
  const captureSolver = t.mock.method(process.stderr, 'write', chunk => { solverLog += String(chunk); return true; });
  try { assert.equal((await readMetadata()).status, 'unsupported'); }
  finally { captureSolver.mock.restore(); }
  assert.match(solverLog, /n challenge solving failed/);
  missingFormatsMessage = undefined;

  diagnostic = 'with Cookie: fixture=synthetic';
  let log = '';
  const capture = t.mock.method(process.stderr, 'write', chunk => { log += String(chunk); return true; });
  try { assert.equal((await readMetadata()).status, 'unsupported'); }
  finally { capture.mock.restore(); }
  assert.match(log, /Fixture pipeline error 741/);
  assert.doesNotMatch(log, /video-site-cookie-use-|cookies\.txt|fixture=synthetic/i);

  diagnostic = undefined;
  const progressive = [360, 480, 720, 1080].map((height, rank) => ({
    protocol: 'https', url: 'https://www.youtube.com/stream-' + height,
    height, fps: 25 + rank * 20, ext: 'mp4', vcodec: 'avc1', acodec: 'none',
  }));
  const audio = { protocol: 'https', url: 'https://www.youtube.com/audio',
    ext: 'm4a', vcodec: 'none', acodec: 'mp4a' };
  metadata.formats = [...progressive, audio];
  for (const [duration, maxHeight, expectedHeight] of [
    [900, undefined, 1080],
    [901, undefined, 1080],
    [2520, 480, 480],
    [900, 1080, 1080],
  ]) {
    metadata.duration = duration;
    const resolved = await readMetadata();
    assert.equal(resolved.status, 'ok');
    const extractionsBeforePrepare = calls.length;
    directRequests.length = 0;
    const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
      metadata: resolved, maxHeight }, directory);
    assert.equal(source.status, 'ok');
    assert.equal(source.sourceHeightUsed, expectedHeight);
    assert.ok(source.audioPath);
    assert.deepEqual(directRequests, ['/stream-' + expectedHeight, '/audio']);
    assert.equal(calls.length, extractionsBeforePrepare);
  }

  metadata.formats = [format, fragmented(480), progressive[2]];
  metadata.duration = 2520;
  expectedDownloadHeight = 360;
  directRequests.length = 0;
  const mixed = await readMetadata();
  assert.equal(mixed.status, 'ok');
  assert.equal(mixed.allFrameMedia[0].height, 720);
  const callsBeforeFallback = calls.length;
  const fallback = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
    metadata: mixed, maxHeight: 360 }, directory);
  assert.equal(fallback.status, 'ok');
  assert.deepEqual(directRequests, []);
  assert.equal(calls.length, callsBeforeFallback + 1);
  assert.ok(!calls.at(-1).includes('--skip-download'));

  expectedDownloadHeight = 480;
  const configured = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
    metadata: mixed, maxHeight: 480 }, directory);
  assert.equal(configured.status, 'ok');
  assert.deepEqual(directRequests, []);

  await t.test('whole-video downloads descend after timeouts and stop on storage limits', async t => {
    const capture = t.mock.method(process.stderr, 'write', () => true);
    t.after(() => {
      capture.mock.restore();
      onNativeDownload = undefined;
      directFailure = undefined;
    });
    const timeout = () => Object.assign(new Error('Fixture download timed out'), { killed: true });
    metadata.duration = 900;
    metadata.formats = [240, 360, 480, 720, 1080].map(fragmented);
    const nativeOnly = await readMetadata();
    assert.equal(nativeOnly.status, 'ok');
    for (const [maxHeight, expected, stopsAt, failure] of [
      [720, [720, 480, 360], 360],
      [720, [720, 480, 360, 240], undefined],
      [undefined, [1080, 720, 480, 360], 360],
      [480, [480], undefined, 'source_storage_limit'],
      [360, [360], undefined, 'source_storage_limit'],
      [240, [240], undefined],
    ]) {
      const attemptDirectory = await mkdtemp(join(directory, 'timeout-ladder-'));
      const attempts = [];
      onNativeDownload = async (height, output) => {
        attempts.push(height);
        if (height === stopsAt) return;
        // A failed download can leave a partial file before the process times out.
        await writeFile(output + '.part', 'incomplete');
        if (failure === 'source_storage_limit') {
          throw Object.assign(new Error('Fixture storage exhausted'), { code: 'ENOSPC' });
        }
        throw timeout();
      };
      const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
        metadata: nativeOnly, maxHeight }, attemptDirectory);
      assert.deepEqual(attempts, expected);
      assert.equal(source.status, stopsAt ? 'ok' : (failure ?? 'range_timeout'));
      assert.deepEqual(await readdir(attemptDirectory), stopsAt ? [basename(dirname(source.path))] : []);
      if (stopsAt) {
        assert.equal(source.sourceHeightUsed, stopsAt);
        assert.deepEqual(await readdir(dirname(source.path)), ['source.mp4']);
      }
    }

    for (const [status, makeError] of [
      ['auth_expired', () => Object.assign(new Error('Fixture blocked'), {
        stderr: 'ERROR: [youtube] Sign in to confirm you are not a bot',
      })],
      ['cancelled', controller => { controller.abort(); return timeout(); }],
    ]) {
      const controller = new AbortController();
      const attemptDirectory = await mkdtemp(join(directory, 'terminal-download-'));
      const attempts = [];
      onNativeDownload = height => {
        attempts.push(height);
        throw makeError(controller);
      };
      const source = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
        metadata: nativeOnly }, attemptDirectory, controller.signal);
      assert.equal(source.status, status);
      assert.deepEqual(attempts, [1080]);
      assert.deepEqual(await readdir(attemptDirectory), []);
    }

    // A progressive video can finish before its separate audio stream times out.
    // After downgrading, there is no suitable progressive format for that cap.
    metadata.formats = [format, fragmented(480), progressive[2], audio];
    metadata.duration = 900;
    const progressiveOrNative = await readMetadata();
    const attemptDirectory = await mkdtemp(join(directory, 'mixed-timeout-ladder-'));
    const attempts = [];
    directRequests.length = 0;
    directFailure = path => path === '/audio' ? new Error('Media request timed out') : undefined;
    onNativeDownload = height => { attempts.push(height); };
    const lower = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
      metadata: progressiveOrNative }, attemptDirectory);
    assert.equal(lower.status, 'ok');
    assert.deepEqual(directRequests, ['/stream-720', '/audio', '/audio', '/audio']);
    assert.deepEqual(attempts, [480]);
    assert.deepEqual(await readdir(attemptDirectory), [basename(dirname(lower.path))]);

    const deadlineDirectory = await mkdtemp(join(directory, 'attempt-deadline-'));
    const deadline = t.mock.method(AbortSignal, 'timeout', () =>
      AbortSignal.abort(new DOMException('Test attempt deadline', 'TimeoutError')));
    try {
      const expired = await prepareFrameSource({ ytDlp: fakeYtDlp, url: videoUrl, platform: 'youtube',
        metadata: nativeOnly }, deadlineDirectory);
      assert.equal(expired.status, 'range_timeout');
      assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), Array(5).fill(300_000));
      assert.deepEqual(await readdir(deadlineDirectory), []);
    } finally {
      deadline.mock.restore();
    }
  });
});
