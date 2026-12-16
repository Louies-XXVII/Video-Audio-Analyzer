import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

test('MCP downloads and pages a silent fragmented online video whose extractor omits height', {
  skip: process.platform !== 'win32',
}, async t => {
  const tempRoot = await realpath(tmpdir());
  const directory = await mkdtemp(join(tempRoot, 'silent-video-mcp-'));
  const fixture = join(directory, 'silent.mp4');
  const fakeYtDlp = 'silent-fixture-yt-dlp.exe';
  const url = 'https://www.youtube.com/watch?v=silent12345';
  const client = new Client({ name: 'Silent video integration test', version: '1.0.0' });
  const originalExec = childProcess.execFile;
  const originalLookup = dns.lookup;
  const exec = promisify(originalExec);
  let jobs;
  const env = {
    VIDEO_ANALYSIS_CACHE_DIR: directory,
    VIDEO_ANALYSIS_COOKIES_DIR: join(directory, 'site-cookies'),
    VIDEO_ANALYSIS_COOKIES_FILE: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    try {
      await client.close();
      await jobs?.close();
    } finally {
      childProcess.execFile = originalExec;
      dns.lookup = originalLookup;
      syncBuiltinESMExports();
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      const resolved = await realpath(directory);
      if (dirname(resolved) === tempRoot) await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
    }
  });

  const { cleanEnv, ffmpegPath, ffprobePath } = await import('./windows-runtime.mjs');
  await exec(ffmpegPath, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12:duration=3', '-an',
    '-c:v', 'libx264', fixture,
  ], { env: cleanEnv(), windowsHide: true, timeout: 15_000 });
  const { stdout } = await exec(ffprobePath, [
    '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', fixture,
  ], { env: cleanEnv(), windowsHide: true, timeout: 15_000 });
  assert.deepEqual(JSON.parse(stdout).streams.map(stream => stream.codec_type), ['video']);

  const metadata = {
    title: 'Silent online fixture',
    duration: 3,
    formats: [{
      format_id: 'silent-fragmented', protocol: 'm3u8_native', ext: 'mp4',
      url: 'https://www.youtube.com/fixture.m3u8', vcodec: 'avc1', acodec: 'none',
      fragments: [{ path: 'fixture-part-1' }],
    }],
  };
  let downloaded = 0;
  const fixtureExec = (...args) => originalExec(...args);
  Object.defineProperty(fixtureExec, promisify.custom, { value: async (command, args, options) => {
    if (command !== fakeYtDlp) return exec(command, args, options);
    assert.equal(args.at(-1), url);
    assert.match(args[args.indexOf('--proxy') + 1], /^http:\/\/127\.0\.0\.1:\d+$/);
    if (args.includes('--skip-download')) return { stdout: JSON.stringify(metadata), stderr: '' };
    const selector = args[args.indexOf('-f') + 1];
    const standaloneVideo = /^(?:bv|bestvideo|best\*\[format_id="?silent-fragmented"?\])/;
    assert.ok(selector.split('/').some(branch => !branch.includes('+') && standaloneVideo.test(branch)),
      'yt-dlp must be able to choose this video without a companion audio stream');
    const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
    await copyFile(fixture, output);
    downloaded += 1;
    return { stdout: '', stderr: '' };
  } });
  childProcess.execFile = fixtureExec;
  dns.lookup = async host => {
    assert.equal(host, 'www.youtube.com.');
    return [{ address: '8.8.8.8', family: 4 }];
  };
  syncBuiltinESMExports();

  const { resolveLinkedVideo } = await import('./linked-video.mjs');
  const { prepareFrameSource } = await import('./frame-sheet-source.mjs');
  const { createSmartFrameJobs } = await import('./smart-frame-jobs.mjs');
  const { planVideoFrames, probeFrameSource } = await import('./smart-frame-plan.mjs');
  const { decodeFrameSheets } = await import('./frame-sheet-decoder.mjs');
  const { seekKeyframeEvidence } = await import('./seek-keyframe-evidence.mjs');
  const { readFrameTranscript } = await import('./frame-transcript.mjs');
  const { createTranscriptDelivery } = await import('./transcript-delivery.mjs');
  const { renderUniformAudioSpectrum } = await import('./audio-spectrum.mjs');
  const { analyzeAudioEvidence } = await import('./audio-analysis-delivery.mjs');
  const { defaultFrameBudget } = await import('./video-frame-budget.mjs');
  const { registerInfoAndClipTools } = await import('./tools/info-and-clip.mjs');
  const { registerSmartFrameTools } = await import('./tools/smart-frames.mjs');
  const transcriptDelivery = createTranscriptDelivery({ archiveDirectory: join(directory, 'speech') });
  jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, maxSheetsPerPage: 1 },
    prepare: (job, workspace, signal) => prepareFrameSource({ ytDlp: fakeYtDlp, ...job }, workspace, signal),
    probe: probeFrameSource, plan: planVideoFrames, decode: decodeFrameSheets, seekKeyframes: seekKeyframeEvidence,
    transcribe: readFrameTranscript, transcriptDelivery,
    renderSpectrogram: renderUniformAudioSpectrum, analyzeAudio: analyzeAudioEvidence,
  });
  const server = new McpServer({ name: 'Silent video fixture', version: '1.0.0' });
  const video = registerInfoAndClipTools(server, {
    ytDlp: fakeYtDlp, readYoutubeMetadata: url => resolveLinkedVideo(fakeYtDlp, url),
  });
  registerSmartFrameTools(server, { frameJobs: jobs, video });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  async function call(name, args) {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
    const data = JSON.parse(reply.content[0].text);
    assert.ok(!reply.isError, JSON.stringify(data));
    return { data, content: reply.content };
  }
  async function ready(name, args) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await call(name, args);
      if (!['in_progress', 'pending'].includes(response.data.status)) return response;
    }
    assert.fail(name + ' did not finish');
  }

  const { data: info } = await call('get_video_info', { url });
  assert.equal(info.mediaType, 'video');
  assert.equal(info.durationSeconds, 3);
  const { data: start } = await call('start_video_frames', {
    url, question: 'Inspect the silent online fixture', mode: 'all_frames', transcript: true, spectrogram: true,
  });
  let offset = 0;
  let pageCount = 0;
  let ended;
  while (offset !== null) {
    assert.ok(pageCount < 6, 'Frame pagination must terminate');
    const { data, content } = await ready('get_video_frame_page', { jobId: start.jobId, offset });
    assert.equal(data.mediaType, 'video');
    assert.ok(content.some(item => item.type === 'image' && item.mimeType === 'image/jpeg'),
      JSON.stringify({ status: data.status, reason: data.reason, downloaded }));
    if (data.nextOffset !== null) assert.ok(data.nextOffset > offset);
    ended = data;
    offset = data.nextOffset;
    ++pageCount;
  }
  assert.ok(pageCount > 1, 'Expected multiple frame pages');
  assert.equal(ended.status, 'completed');
  assert.equal(ended.deliveredFrames, 36);
  assert.equal(downloaded, 1);

  const { data: speech } = await ready('get_video_frame_transcript', { jobId: start.jobId, offset: 0 });
  assert.ok(['no_audio', 'unavailable'].includes(speech.status));
  assert.equal(speech.reason, 'no_audio');
  assert.match(speech.message, /no audio track/i);
  const { data: sound, content } = await ready('get_video_audio_spectrogram', { jobId: start.jobId, offset: 0 });
  assert.ok(['no_audio', 'unavailable'].includes(sound.status));
  assert.equal(sound.reason, 'no_audio');
  assert.match(sound.message, /no audio track/i);
  assert.equal(sound.audioAnalysis.status, 'skipped');
  assert.equal(sound.audioAnalysis.reason, 'no_audio');
  assert.match(sound.audioAnalysis.message, /no audio track/i);
  assert.equal(sound.nextOffset, null);
  assert.ok(content.every(item => item.type !== 'image'));
});
