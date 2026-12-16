import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanEnv, ffmpegPath } from './windows-runtime.mjs';

test('MCP delivers pure audio and staged video with explicit track and depth choices', {
  skip: process.platform !== 'win32',
}, async () => {
  const temp = await realpath(tmpdir());
  const workspace = await mkdtemp(join(temp, 'audio-mcp-test-'));
  const client = new Client({ name: 'Audio MCP integration check', version: '1.0.0' });
  const env = { ...(process.env.VIDEO_ANALYSIS_FFMPEG_DIR && { VIDEO_ANALYSIS_FFMPEG_DIR: process.env.VIDEO_ANALYSIS_FFMPEG_DIR }), TEMP: workspace, TMP: workspace, TMPDIR: workspace, LOCALAPPDATA: workspace,
    VIDEO_ANALYSIS_CACHE_DIR: workspace, VIDEO_ANALYSIS_HTTP_PORT: '0', VIDEO_ANALYSIS_ENGINE_MANIFEST: '',
    VIDEO_TRANSCRIPT_ARCHIVE_DIR: join(workspace, 'speech') };
  const response = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
    assert.ok(!reply.isError, reply.content[0].text);
    const data = JSON.parse(reply.content[0].text);
    return { data, content: reply.content };
  };
  function stageLocalMedia(path) {
    const stage = spawnSync(process.execPath, [fileURLToPath(new URL('./video-monitor-config.mjs', import.meta.url))], {
      input: JSON.stringify({ action: 'localfile.stage', file: path }) + '\n', encoding: 'utf8',
      windowsHide: true, timeout: 15_000, env: { ...cleanEnv(), ...env },
    });
    assert.equal(stage.status, 0, stage.stderr);
    const staged = JSON.parse(stage.stdout);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    return staged.video.localVideoId;
  }
  async function getFirstChart(jobId) {
    for (let tries = 0; tries < 8; tries += 1) {
      const chart = await response('get_video_audio_spectrogram', { jobId, offset: 0 });
      if (chart.data.status !== 'in_progress') return chart;
    }
    assert.fail('The first audio page remained in progress');
  }
  try {
    const path = join(workspace, '纯音频.wav');
    const generated = spawnSync(ffmpegPath, [
      '-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.13*(sin(2*PI*261.6*t)+sin(2*PI*329.6*t)+sin(2*PI*392*t)):s=16000:d=4',
      '-af', 'pan=stereo|c0=c0|c1=0.7*c0', '-c:a', 'pcm_s16le', path,
    ], { windowsHide: true, env: cleanEnv(), timeout: 15_000 });
    assert.equal(generated.status, 0, generated.stderr?.toString());
    const localVideoId = stageLocalMedia(path);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env,
    }));
    const { data: list } = await response('list_local_videos', {});
    assert.equal(list.videos[0].mediaType, 'audio');
    assert.equal(list.videos[0].hasVideo, false);
    assert.equal(list.videos[0].hasAudio, true);
    assert.deepEqual(list.videos[0].availableResolutions, []);
    assert.ok(!JSON.stringify(list).includes(workspace));
    const { data: start } = await response('start_video_frames', { localVideoId, mode: 'keyframes',
      spectrogram: false, question: 'Check the tone and stereo field', transcript: false });
    assert.equal(start.modeUsed, 'audio');
    assert.equal(start.nextOffset, null);
    assert.equal(start.spectrogramNextOffset, 0);
    const audio = await getFirstChart(start.jobId);
    assert.equal(audio.data.status, 'completed', JSON.stringify(audio.data));
    assert.equal(audio.content[1].type, 'image');
    assert.equal(audio.data.audioAnalysis.status, 'ready', JSON.stringify(audio.data.audioAnalysis));
    assert.deepEqual(audio.data.audioAnalysis.engines, ['dsh-better-ears', 'audio-analyzer-rs']);
    assert.equal(audio.data.audioAnalysis.timbre.mfcc.length, 13);
    assert.equal(audio.data.noteTranscription?.tool, 'transcribe_audio_notes');
    assert.ok(!JSON.stringify(audio.data.audioAnalysis).includes(path));
    const { data: after } = await response('get_video_frame_page', { jobId: start.jobId, offset: 0 });
    assert.equal(after.status, 'completed');
    assert.equal(after.deliveredFrames, 0);
    assert.equal(after.budget.netMediaContextUnits, after.budget.contextTokens - after.budget.textTokens - after.budget.outputReserveTokens);
    assert.equal(after.budget.spectrogramContextUsed, after.spectrogramBudget.actual.contextUnits);
    assert.ok(after.budget.audioAnalysisTokens <= after.budget.audioAnalysisContextLimit);
    assert.equal(after.budget.audioTextPool, after.budget.evidenceContextUnits - after.budget.spectrogramContextUsed);
    const { data: speech } = await response('get_video_frame_transcript', { jobId: start.jobId, offset: 0 });
    assert.equal(speech.status, 'disabled');

    const voice = fileURLToPath(new URL('../video-extract-mcp-0.16.2/tests/fixtures/speech.wav', import.meta.url));
    const voiceId = stageLocalMedia(voice);
    const { data: voiceStart } = await response('start_video_frames', {
      localVideoId: voiceId, question: 'Read the spectrogram for this dry voice recording', transcript: false,
    });
    assert.equal(voiceStart.modeUsed, 'audio');
    const voiceChart = await getFirstChart(voiceStart.jobId);
    assert.equal(voiceChart.data.status, 'completed', JSON.stringify(voiceChart.data));
    assert.equal(voiceChart.content[1].type, 'image');
    assert.equal(voiceChart.data.audioAnalysis.status, 'skipped');
    assert.equal(voiceChart.data.audioAnalysis.reason, 'no_obvious_bgm');
    const { data: voiceDone } = await response('get_video_frame_page', { jobId: voiceStart.jobId, offset: 0 });
    assert.equal(voiceDone.status, 'completed');
    assert.ok(voiceDone.budget.spectrogramContextUsed > 0);
    assert.equal(voiceDone.budget.audioAnalysisContextLimit, 0);

    const mixed = join(workspace, '有音轨的视频.mp4');
    const muxed = spawnSync(ffmpegPath, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=96x64:r=10:d=4', '-i', path,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mixed,
    ], { windowsHide: true, env: cleanEnv(), timeout: 15_000 });
    assert.equal(muxed.status, 0, muxed.stderr?.toString());
    const mixedId = stageLocalMedia(mixed);
    const { data: mixedList } = await response('list_local_videos', {});
    const mixedMetadata = mixedList.videos.find(item => item.localVideoId === mixedId);
    assert.equal(mixedMetadata.mediaType, 'video');
    assert.equal(mixedMetadata.hasVideo, true);
    assert.equal(mixedMetadata.hasAudio, true);
    const { data: shallowStart } = await response('start_video_frames', {
      localVideoId: mixedId, analysisScope: 'audio', deepAudioAnalysis: false,
      question: 'Read only the spectrogram of the staged video', transcript: false,
    });
    assert.equal(shallowStart.analysisScope, 'audio');
    assert.equal(shallowStart.sourceMediaType, 'video');
    assert.equal(shallowStart.modeUsed, 'audio');
    assert.equal(shallowStart.pageTool, undefined);
    const shallowChart = await getFirstChart(shallowStart.jobId);
    assert.equal(shallowChart.data.status, 'completed');
    assert.equal(shallowChart.content[1].type, 'image');
    assert.equal(shallowChart.data.audioAnalysis?.status, 'skipped');
    assert.equal(shallowChart.data.audioAnalysis?.reason, 'deep_audio_analysis_disabled');
    assert.equal(shallowChart.data.noteTranscription, undefined);
    const { data: shallowDone } = await response('get_video_frame_page', { jobId: shallowStart.jobId, offset: 0 });
    assert.equal(shallowDone.deliveredFrames, 0);
    assert.equal(shallowDone.budget.audioAnalysisContextLimit, 0);

    const { data: combinedStart } = await response('start_video_frames', {
      localVideoId: mixedId, analysisScope: 'both', deepAudioAnalysis: false, mode: 'keyframes',
      question: 'Read the keyframes and spectrogram without deep audio analysis', transcript: false,
    });
    assert.equal(combinedStart.analysisScope, 'both');
    let frame;
    for (let tries = 0; tries < 8; tries += 1) {
      frame = await response('get_video_frame_page', { jobId: combinedStart.jobId, offset: 0 });
      if (frame.data.status !== 'in_progress') break;
    }
    assert.equal(frame.data.modeUsed, 'keyframes');
    assert.ok(frame.data.deliveredFrames > 0);
    assert.equal(frame.content[1].type, 'image');
    const combinedChart = await getFirstChart(combinedStart.jobId);
    assert.equal(combinedChart.data.status, 'completed');
    assert.equal(combinedChart.content[1].type, 'image');
    assert.equal(combinedChart.data.audioAnalysis?.reason, 'deep_audio_analysis_disabled');
  } finally {
    await client.close();
    const resolved = await realpath(workspace);
    if (dirname(resolved) === temp) await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  }
});
