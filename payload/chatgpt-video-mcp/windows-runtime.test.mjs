import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { stageFrameEvidence } from './frame-evidence-output.mjs';
import { decodeFrameSheets } from './frame-sheet-decoder.mjs';
import { seekKeyframeEvidence } from './seek-keyframe-evidence.mjs';
import { planVideoFrames, probeFrameSource } from './smart-frame-plan.mjs';
import { cleanupStaleVideoWorkspaces, createVideoWorkspace } from './stale-video-workspaces.mjs';
import { computeSheetLayout, estimateFrameOutput, measuredImageBytes, PAGE_METADATA_BYTES,
  resolveVideoFrameBudget } from './video-frame-budget.mjs';
import { cleanEnv, ffmpegPath, stopEngineProcessTree, windowsEngineSupervisor } from './windows-runtime.mjs';

const run = promisify(execFile);

test('Windows Job Object supervisor compiles with WINDIR when SystemRoot is absent',
    { skip: process.platform !== 'win32' }, async () => {
  const runtime = new URL('./windows-runtime.mjs', import.meta.url).href;
  const script = `
    process.env.WINDIR ??= process.env.SystemRoot;
    delete process.env.SystemRoot;
    const { windowsEngineSupervisor } = await import(${JSON.stringify(runtime)});
    if (await windowsEngineSupervisor()) process.stdout.write('compiled');
  `;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], { windowsHide: true });
  assert.equal(stdout, 'compiled');
});

test('Windows Job Object reaps CLI descendants after a successful early exit and on cancel',
    { skip: process.platform !== 'win32' }, async t => {
  const host = await windowsEngineSupervisor();
  assert.ok(host, 'The Windows CLI supervisor must compile on the test machine');
  const directory = await mkdtemp(join(tmpdir(), 'engine-job-object-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const fixture = join(directory, 'engine host fixture.mjs');
  await writeFile(fixture, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "const [mode, marker, ...args] = process.argv.slice(2);",
    "if (mode === 'leaf') {",
    "  setTimeout(() => process.exit(27), 15_000);",
    "} else {",
    "  const child = spawn(process.execPath, [process.argv[1], 'leaf'], { stdio: 'inherit', windowsHide: true });",
    "  child.once('spawn', () => {",
    "    writeFileSync(marker, String(child.pid));",
    "    if (mode === 'cancel') setTimeout(() => process.exit(28), 15_000);",
    "    else { child.unref(); process.stdout.write(JSON.stringify(args)); process.exitCode = 7; }",
    "  });",
    "}",
  ].join('\n'));
  for (const mode of ['early-exit', 'cancel']) {
    const marker = join(directory, mode + '-pid.txt');
    const output = join(directory, mode + '-stdout.json');
    const log = await open(output, 'wx');
    const args = ['letters 中文', 'embedded "quote"', 'terminal backslash\\'];
    const child = spawn(host, [process.execPath, fixture, mode, marker, ...args], {
      stdio: ['ignore', log.fd, 'inherit'], windowsHide: true, timeout: 10_000,
    });
    const closed = once(child, 'close');
    let pid;
    try {
      for (let i = 0; i < 120 && !pid; i++) {
        pid = Number(await readFile(marker, 'utf8').catch(() => ''));
        if (!pid) await sleep(25);
      }
      assert.ok(pid > 0, 'The CLI started a genuine descendant');
      if (mode === 'cancel') {
        process.kill(pid, 0);
        await stopEngineProcessTree(child);
      }
      const [code] = await closed;
      if (mode === 'early-exit') {
        assert.equal(code, 7);
        assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), args);
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (pid) {
        try { process.kill(pid); } catch { /* The Job Object already removed the fixture. */ }
      }
      await closed.catch(() => {});
      await log.close();
    }
  }
});

test('sheet admission counts imageIndex when deciding whether to open a new page', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-page-wire-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const sharp = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url))('sharp');
  const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#222' } }).jpeg().toBuffer();
  const groups = [0, 1].map(frameSeconds => ({ frameSeconds, startSeconds: frameSeconds, endSeconds: frameSeconds + 1 }));
  const budget = resolveVideoFrameBudget({ maxSheetsPerPage: 2 });
  const stage = options => stageFrameEvidence({
    source: { path: 'fixture' }, directory, groups, expectedCount: 2, kind: 'every_frame',
    budget: { ...budget, ...options }, signal: new AbortController().signal,
    async *decode() {
      for (const { frameSeconds } of groups) yield { image, columns: 1, rows: 1, frameTimes: [frameSeconds] };
    },
  });
  const initial = await stage({});
  const [first, { imageIndex: _unused, ...second }] = initial.pages[0].sheets;
  const limit = PAGE_METADATA_BYTES + 2 * measuredImageBytes(image.length) +
    2 * Buffer.byteLength(JSON.stringify([first, second]));
  const split = await stage({ maxResponseBytes: limit });
  assert.equal(split.partial, false);
  assert.deepEqual(split.pages.map(page => page.sheets.map(sheet => sheet.imageIndex)), [[0], [0]]);
  assert.ok(split.pages.every(page => page.visualBytes <= limit));
});

test('video scan and timestamped sheets keep all 25 frames and count each page budget', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-runtime-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const source = { path: join(directory, 'fixture.mp4') };
  await run(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=25',
    '-frames:v', '25', '-c:v', 'mpeg4', source.path,
  ], { env: cleanEnv(), windowsHide: true });

  const layout = computeSheetLayout({ sourceWidth: 192, sourceHeight: 108 });
  const budget = resolveVideoFrameBudget({ maxSheetsPerPage: 2 }, { sheetLayout: layout });
  const signal = AbortSignal.timeout(20_000);
  const plan = await planVideoFrames({ source, directory, signal, budget, fullOnly: true });
  assert.equal(plan.originalFrameCount, 25);
  const output = await stageFrameEvidence({
    source, directory, decode: decodeFrameSheets, signal, budget, groups: plan.groups,
    expectedCount: 25, kind: 'every_frame',
  });
  assert.equal(output.partial, false);
  const sheets = output.pages.flatMap(page => page.sheets);
  assert.deepEqual(sheets.map(sheet => sheet.frameRanges.length), [12, 12, 1]);
  assert.deepEqual(sheets.flatMap(sheet => sheet.frameRanges.map(range => range[0])),
    plan.groups.map(frame => Math.round(frame.frameSeconds * 1000)));
  assert.equal(sheets[0].width, layout.width);
  assert.equal(sheets[0].height, layout.height);
  assert.equal(sheets[2].columns, 1);
  assert.equal(sheets[2].rows, 1);
  assert.equal(sheets[2].width, layout.cellWidth);
  assert.equal(sheets[2].height, layout.cellHeight + layout.barHeight);
  assert.equal(output.counts.imageContextUnits, estimateFrameOutput(25, budget).imageContextUnits);
  for (const page of output.pages) {
    const units = page.sheets.reduce((sum, sheet) => sum + sheet.imageTokens + budget.frameSheetMetadataUnits, 0);
    assert.equal(page.imageContextUnits, units);
  }
  assert.equal(output.pages.reduce((sum, page) => sum + page.imageContextUnits, 0), output.counts.imageContextUnits);
});

test('native portrait encoding and whole-source seek honor the selected grid and crop unused rows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-layout-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const source = { path: join(directory, 'portrait.mp4') };
  const sourceWidth = 160;
  const sourceHeight = 180;
  const layout = computeSheetLayout({ tier: 'medium', sourceWidth, sourceHeight });
  const frameCount = layout.framesPerSheet + layout.columns + 1;
  await run(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${sourceWidth}x${sourceHeight}:rate=25`,
    '-frames:v', String(frameCount), '-c:v', 'mpeg4', source.path,
  ], { env: cleanEnv(), windowsHide: true });
  const budget = resolveVideoFrameBudget({}, { sheetLayout: layout });
  const signal = AbortSignal.timeout(20_000);
  const plan = await planVideoFrames({ source, directory, signal, budget, fullOnly: true });
  const output = await stageFrameEvidence({
    source, directory, decode: decodeFrameSheets, signal, budget, groups: plan.groups, expectedCount: frameCount, kind: 'every_frame',
  });
  assert.equal(output.partial, false);
  const [first, tail] = output.pages.flatMap(page => page.sheets);
  assert.deepEqual([first.width, first.height], [layout.width, layout.height]);
  assert.equal(tail.frameRanges.length, layout.columns + 1);
  assert.equal(tail.rows, 2);
  assert.equal(tail.columns, layout.columns);
  assert(tail.height < first.height);
  assert.equal(output.counts.imageContextUnits, estimateFrameOutput(frameCount, budget).imageContextUnits);

  const seekLayout = computeSheetLayout({ sourceWidth, sourceHeight });
  const seekBudget = resolveVideoFrameBudget({}, { sheetLayout: seekLayout });
  const seek = await seekKeyframeEvidence({ source, directory, durationSeconds: frameCount / 25,
    layout: seekLayout, maxFrames: 2, signal });
  assert.equal(seek.complete, true);
  const sought = await stageFrameEvidence({ source, directory, decode: seek.decode, signal, budget: seekBudget,
    groups: seek.groups, expectedCount: seek.groups.length, kind: 'sampled_keyframes' });
  assert.equal(sought.partial, false);
  const [sheet] = sought.pages.flatMap(page => page.sheets);
  assert.equal(sheet.width, seekLayout.cellWidth * 2);
  assert.equal(sheet.height, seekLayout.cellHeight + seekLayout.barHeight);
  assert.deepEqual(sheet.frameRanges.map(range => range[0]), seek.groups.map(group => Math.round(group.frameSeconds * 1000)));
});

test('a separate audio track preserves its tail beyond the final video frame', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-separated-tracks-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const source = { path: join(directory, 'video.mp4'), audioPath: join(directory, 'audio.m4a') };
  const options = { env: cleanEnv(), windowsHide: true };
  await Promise.all([
    run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=25',
      '-frames:v', '25', '-c:v', 'mpeg4', source.path], options),
    run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.25',
      '-c:a', 'aac', source.audioPath], options),
  ]);
  const signal = AbortSignal.timeout(20_000);
  const metadata = await probeFrameSource({ source, directory, signal });
  assert.equal(metadata.visualEndSeconds, 1);
  assert.ok(Math.abs(metadata.durationSeconds - 1.25) < 0.003);
  assert.equal(metadata.estimatedFrameCount, 25);
  const plan = await planVideoFrames({ source, directory, signal, sourceMetadata: metadata, fullOnly: true });
  assert.equal(plan.durationSeconds, metadata.durationSeconds);
  assert.equal(plan.decodedThroughSeconds, 1);
  assert.equal(plan.originalFrameCount, 25);
});

test('companion container end timestamps do not extend the video by a second copy of the offset', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'video-companion-offset-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  const path = join(directory, 'video.mp4');
  const cases = [
    { offset: 0.02, expected: 3.02, audioPath: join(directory, 'short-tail.mka') },
    { offset: 3600, expected: 3, audioPath: join(directory, 'misaligned.mka') },
  ];
  const options = { env: cleanEnv(), windowsHide: true };
  await Promise.all([
    run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=25:duration=3',
      '-c:v', 'mpeg4', path], options),
    ...cases.map(({ offset, audioPath }) => run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440:sample_rate=48000:duration=3', '-c:a', 'pcm_s16le',
      '-output_ts_offset', String(offset), audioPath], options)),
  ]);
  for (const { audioPath, expected } of cases) {
    const metadata = await probeFrameSource({ source: { path, audioPath }, directory, signal: AbortSignal.timeout(20_000) });
    assert.equal(metadata.visualEndSeconds, 3);
    assert.equal(metadata.durationSeconds, expected);
    assert.equal(metadata.estimatedFrameCount, 75);
  }
});

test('startup cleanup removes old workspaces and leaves live and recent directories alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'video-cleanup-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const now = Date.now();
  const stale = new Date(now - 25 * 60 * 60 * 1000);
  const expired = ['chatgpt-video-frames-aaaaaa', 'chatgpt-video-segments-bbbbbb', 'chatgpt-public-video-cccccc'];
  const owned = 'chatgpt-video-frames-' + process.pid + '-dddddd';
  const recent = 'chatgpt-public-video-eeeeee';
  const target = 'unrelated-directory';
  for (const name of [...expired, owned, recent, target]) await mkdir(join(root, name));
  await writeFile(join(root, recent, 'recent.txt'), 'Recently touched');
  for (const name of [...expired, owned, recent, target]) await utimes(join(root, name), stale, stale);

  await cleanupStaleVideoWorkspaces({ root, now });

  assert.deepEqual((await readdir(root)).sort(), [owned, recent, target].sort());
});

test('custom cache creates workspaces off TEMP and falls back if the configured directory is unavailable', async t => {
  const tempRoot = await realpath(tmpdir());
  const root = await mkdtemp(join(tempRoot, 'video-cache-test-'));
  const saved = { cache: process.env.VIDEO_ANALYSIS_CACHE_DIR, temp: process.env.TEMP, tmp: process.env.TMP,
    tmpdir: process.env.TMPDIR };
  t.after(async () => {
    for (const [name, value] of Object.entries({ VIDEO_ANALYSIS_CACHE_DIR: saved.cache,
      TEMP: saved.temp, TMP: saved.tmp, TMPDIR: saved.tmpdir })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), tempRoot);
    assert.match(basename(resolved), /^video-cache-test-[a-z\d]{6}$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const temp = join(root, 'system-temp');
  await mkdir(temp);
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
  const cache = join(root, 'another drive fixture', 'cache');
  process.env.VIDEO_ANALYSIS_CACHE_DIR = cache;
  assert.equal(dirname(await createVideoWorkspace('chatgpt-video-frames-')), cache);
  for (const count of [202, 212]) {
    const longCache = join(root, 'x'.repeat(count - root.length - 1));
    process.env.VIDEO_ANALYSIS_CACHE_DIR = longCache;
    const jobDirectory = await createVideoWorkspace('chatgpt-video-frames-');
    assert.equal(dirname(jobDirectory), process.platform === 'win32' ? temp : longCache);
    await mkdtemp(join(jobDirectory, 'source-'));
  }
  const longCache = process.env.VIDEO_ANALYSIS_CACHE_DIR;
  // Cache cleanup must still be able to see workspaces created before the
  // workspace length check was introduced.
  const old = join(longCache, 'chatgpt-video-frames-bbbbbb');
  await mkdir(old);
  await utimes(old, new Date(0), new Date(0));
  assert.equal((await cleanupStaleVideoWorkspaces({ cacheDirectory: longCache, includeTemporary: false })).removed, 1);
  const unavailable = join(root, 'file-instead-of-directory');
  await writeFile(unavailable, 'fixture');
  process.env.VIDEO_ANALYSIS_CACHE_DIR = unavailable;
  assert.equal(dirname(await createVideoWorkspace('chatgpt-video-segments-')), temp);
});

test('cleanup immediately removes recent dead-PID workspaces from current and previous cache roots', async t => {
  const tempRoot = await realpath(tmpdir());
  const root = await mkdtemp(join(tempRoot, 'video-cache-cleanup-test-'));
  t.after(async () => {
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), tempRoot);
    assert.match(basename(resolved), /^video-cache-cleanup-test-[a-z\d]{6}$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const cacheDirectory = join(root, 'current');
  const previousCacheDirectory = join(root, 'previous');
  const child = execFile(process.execPath, ['-e', ''], { windowsHide: true });
  await once(child, 'close');
  const live = 'chatgpt-video-frames-' + process.pid + '-aaaaaa';
  const dead = 'chatgpt-video-segments-' + child.pid + '-bbbbbb';
  for (const directory of [cacheDirectory, previousCacheDirectory]) {
    await mkdir(join(directory, live), { recursive: true });
    await mkdir(join(directory, dead), { recursive: true });
  }
  assert.deepEqual(await cleanupStaleVideoWorkspaces({ cacheDirectory, previousCacheDirectory, includeTemporary: false }),
    { removed: 2, preserved: 2, failed: 0 });
  assert.deepEqual(await readdir(cacheDirectory), [live]);
  assert.deepEqual(await readdir(previousCacheDirectory), [live]);
});

test('startup cleanup does not traverse a Windows junction', async t => {
  const root = await mkdtemp(join(tmpdir(), 'video-cleanup-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const target = join(root, 'unrelated-directory');
  const workspace = join(root, 'chatgpt-video-segments-ffffff');
  await mkdir(target);
  await mkdir(workspace);
  try {
    await symlink(target, join(workspace, 'junction'), 'junction');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    t.skip('This environment does not allow creating Windows junctions.');
    return;
  }
  await cleanupStaleVideoWorkspaces({ root, now: Date.now() + 25 * 60 * 60 * 1000 });

  assert.deepEqual(await readdir(workspace), ['junction']);
  assert.deepEqual(await readdir(target), []);
});
