import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createSmartFrameJobs } from './smart-frame-jobs.mjs';
import { defaultFrameBudget } from './video-frame-budget.mjs';
import { ocrFrameFilename } from './frame-sheet-decoder.mjs';
import { registerSmartFrameTools } from './tools/smart-frames.mjs';
import { spectrogramImageGeometry } from './audio-spectrum.mjs';
import { createTranscriptDelivery } from './transcript-delivery.mjs';

const sharp = createRequire(new URL('../video-extract-mcp-0.16.2/package.json', import.meta.url))('sharp');

function modelTools(jobs, duration, mediaType, sessionId) {
  const methods = new Map();
  registerSmartFrameTools({ registerTool(name, _options, callback) { methods.set(name, callback); } }, {
    frameJobs: jobs,
    video: {
      useExtract: async (url, callback) => callback({ canonical: url, platform: 'web' }),
      readMetadata: async () => ({ status: 'ok', duration, mediaType, hasVideo: mediaType === 'video',
        hasAudio: mediaType === 'audio' }),
    },
  });
  return (method, input) => methods.get(method)(input, { sessionId, transport: 'http' });
}

const unpack = message => JSON.parse(message.content[0].text);
const stagedLine = { itemId: 'line-1', ptsMs: 0, startMs: 0, endMs: 1, text: 'The station measured a new temperature.' };

for (const detailedDsp of [true, false]) {
  test(`multi-page excerpts use earned audio credit and can retry after more pages (detailed DSP: ${detailedDsp})`, async t => {
    const duration = 360;
    const music = { status: 'ready', mode: 'music_segments', segments: [
      { status: 'ready', segmentIndex: 0, startSeconds: 40, endSeconds: 80, rhythm: { bpm: 102,
        ...(detailedDsp && { onsetTimes: Array.from({ length: 160 }, (_, i) => 40 + i / 4) }) } },
    ] };
    const jobs = createSmartFrameJobs({
      budget: { ...defaultFrameBudget, noteMaxAudioSharePercent: 50 },
      prepare: async () => ({ status: 'ok', mediaType: 'audio', hasAudio: true, path: 'fixture' }),
      inspectAudio: async () => ({}), analyzeAudio: async () => music,
      renderSpectrogram: async (_source, range) => ({ status: 'ok', mimeType: 'image/png',
        image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount) }),
      transcribeNotes: async (_source, directory, { startSeconds }) => ({
        status: 'ready', midiPath: join(directory, 'clip.mid'), noteCount: 120,
        notes: Array.from({ length: 120 }, (_, i) => ({ startSeconds: startSeconds + i / 3,
          endSeconds: startSeconds + i / 3 + 0.15, midi: [60, 64, 67, 71][i % 4], amplitude: 0.75 })),
      }),
    });
    t.after(() => jobs.close());
    const call = modelTools(jobs, duration, 'audio', 'first-chart-excerpts');
    const { jobId } = unpack(await call('start_video_frames', { url: 'https://fixture.invalid/excerpts',
      question: 'Music excerpts', analysisScope: 'audio', deepAudioAnalysis: true, noteTranscriptionMode: 'excerpts', transcript: false }));
    const chart = unpack(await call('get_video_audio_spectrogram', { jobId, offset: 0 }));
    assert.equal(chart.nextOffset, 1);
    assert.equal(chart.noteTranscription.ranges.length, 1);
    const ask = async () => unpack(await call('transcribe_audio_notes', { jobId, noteTranscriptionMode: 'excerpts' }));
    let notes = await ask();
    if (!detailedDsp) {
      assert.equal(notes.reason, 'note_retention_too_low');
      let offset = chart.nextOffset;
      while (offset !== null) offset = unpack(await call('get_video_audio_spectrogram', { jobId, offset })).nextOffset;
      notes = await ask();
    }
    assert.equal(notes.status, 'ready', JSON.stringify(notes));
    assert.ok(notes.segments[0].excerpts.length);
  });
}

async function pictureFixture(t, { withSpeech = false } = {}) {
  const startGate = Promise.withResolvers();
  const metadata = { estimatedFrameCount: 1, sourceWidth: 640, sourceHeight: 480, durationSeconds: 1 };
  const groups = [{ frameIndex: 0, frameSeconds: 0, startSeconds: 0, endSeconds: 1 }];
  const coverageReport = { status: 'partial', reason: 'ocr_batch_incomplete', recognizedFrames: 1, totalFrames: 2 };
  const archiveDirectory = withSpeech ? await mkdtemp(join(tmpdir(), 'deferred-ocr-speech-')) : undefined;
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, ...(withSpeech && { ocrMinTextSharePercent: 25, ocrMaxTextSharePercent: 25, ocrShareLocked: true }) },
    async prepare() {
      await startGate.promise;
      return { status: 'ok', path: 'fixture', hasVideo: true, hasAudio: withSpeech, mediaType: 'video' };
    },
    probe: async () => metadata,
    plan: async () => ({ ...metadata, groups, scanComplete: true, originalFrameCount: 1, retainedFrameCount: 1,
      outputFrameCount: 1, decodedThroughSeconds: 1, firstFrameSeconds: 0 }),
    ...(withSpeech && {
      transcriptDelivery: createTranscriptDelivery({ archiveDirectory }),
      transcribe: async () => ({ status: 'ready', segments: Array.from({ length: 500 }, (_, index) => ({
        startSeconds: index / 500, endSeconds: (index + 1) / 500, text: `Text-heavy speech segment ${index}. `.repeat(16),
      })) }),
    }),
    async *decode(_path, _directory, { layout, ocrCaptureDirectory }) {
      const image = await sharp({ create: { width: layout.width, height: layout.height, channels: 3, background: '#555' } }).jpeg().toBuffer();
      if (ocrCaptureDirectory) await writeFile(join(ocrCaptureDirectory, ocrFrameFilename(0)), image);
      yield { image, ...layout, frameTimes: [0] };
    },
    frameOcr: { available: () => ({}), analyze: async () => ({ status: 'partial', coverageReport,
      ocrInformation: 1, items: [stagedLine] }) },
  });
  t.after(async () => {
    startGate.resolve();
    await jobs.close();
    if (archiveDirectory) await rm(archiveDirectory, { recursive: true, force: true });
  });
  const session = 'terminal-ocr';
  const call = modelTools(jobs, 1, 'video', session);
  const { jobId } = unpack(await call('start_video_frames', { url: 'https://fixture.invalid/ocr', mode: 'all_frames',
    question: 'Screen text', analysisScope: withSpeech ? 'both' : 'video', transcript: withSpeech, spectrogram: false }));
  assert.ok(jobId);
  return { call, jobId, session, startGate, jobs, coverageReport };
}

function oversizeOcr(fixture, candidate) {
  const data = { ...candidate.data, ocr: { archiveId: fixture.jobId, delivery: 'full',
    items: [{ ...stagedLine, text: '字'.repeat(62_000) }] } };
  return fixture.jobs.admitDelivery('get_video_frame_page', fixture.jobId, fixture.session,
    { content: [{ type: 'text', text: JSON.stringify(data) }, ...candidate.images] }, { offset: 0, generation: 0 });
}

test('stripping the last picture schedules the archived text', async t => {
  const fixture = await pictureFixture(t);
  const { call, jobId, session, startGate, jobs, coverageReport } = fixture;
  startGate.resolve();
  const candidate = await jobs.read(jobId, session, 0);
  assert.ok(candidate.data?.ocr?.items?.length);
  assert.deepEqual(candidate.data.ocrCoverage, coverageReport);
  const admitted = oversizeOcr(fixture, candidate);
  assert.equal(admitted.content[1].type, 'image');
  const picture = unpack(admitted);
  assert.equal(picture.ocr, undefined);
  assert.equal(picture.status, 'running');
  assert.equal(picture.nextOffset, 1);
  assert.equal(unpack(await call('get_video_frame_page', { jobId, offset: 0 })).nextOffset, 1);
  const textPage = unpack(await call('get_video_frame_page', { jobId, offset: 1 }));
  assert.equal(textPage.nextOffset, null);
  assert.ok(textPage.ocr.items.some(row => row.itemId === 'line-1'), JSON.stringify(textPage));
});

test('stripped terminal OCR with no prefix credit is explicitly deferred and ends pagination', async t => {
  const fixture = await pictureFixture(t, { withSpeech: true });
  const { call, jobId, session, startGate, jobs } = fixture;
  startGate.resolve();
  const candidate = await jobs.read(jobId, session, 0);
  assert.equal(candidate.data.ocr, undefined);
  assert.equal(candidate.data.nextOffset, null);
  const reply = oversizeOcr(fixture, candidate);
  assert.equal(reply.content[1].type, 'image');
  const picture = unpack(reply);
  assert.equal(picture.ocrDelivery, 'deferred');
  assert.equal(picture.ocrArchiveId, jobId);
  assert.equal(picture.nextOffset, null);
  assert.equal(unpack(await call('get_video_frame_page', { jobId, offset: 0 })).ocrDelivery, 'deferred');
  const speech = unpack(await call('get_video_frame_transcript', { jobId, offset: 0 }));
  assert.equal(speech.delivery, 'compressed');
  assert.ok(speech.segments.length > 0);
});

test('control waits cannot consume the evidence reserved for an already rendered spectrogram', async t => {
  const receipts = [];
  const jobs = createSmartFrameJobs({
    budget: defaultFrameBudget,
    onDelivery: receipt => receipts.push(receipt),
    prepare: async () => ({ status: 'ok', path: 'fixture', mediaType: 'audio', hasAudio: true }),
    inspectAudio: async () => ({}),
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
  });
  t.after(() => jobs.close());
  const session = 'chart-wait';
  const call = modelTools(jobs, 12, 'audio', session);
  const { jobId } = unpack(await call('start_video_frames', { url: 'https://fixture.invalid/chart-wait', mode: 'all_frames',
    question: 'Chart', analysisScope: 'audio', deepAudioAnalysis: false, transcript: false }));
  const offset = 0;
  const tool = 'get_video_audio_spectrogram';
  const staged = await jobs.spectrogram(jobId, session, offset);
  assert.equal(staged.images.length, 1);
  for (const status of ['unavailable', 'media_context_budget', 'invalid_offset']) {
    const text = JSON.stringify({ jobId, offset, nextOffset: offset, status, padding: '字'.repeat(65_000) });
    const reply = jobs.admitDelivery(tool, jobId, session, { isError: true, content: [{ type: 'text', text }] }, { offset });
    assert.equal(unpack(reply).status, status);
    assert.equal(unpack(reply).nextOffset, offset);
  }
  assert.equal(receipts.at(-1).pendingByLeaf.control, 0);
  assert.equal(receipts.at(-1).spent, receipts.at(-2).spent);
  const chart = await call(tool, { jobId, offset });
  assert.equal(chart.content[1]?.type, 'image');
  assert.equal(unpack(chart).status, 'completed');
  assert.equal(unpack(chart).nextOffset, null);
});

async function checkMixedDelivery(t, durationSeconds) {
  const longTimeline = durationSeconds === 690;
  const maximumFrames = 72;
  const contextTokens = longTimeline ? 32_000 : 9_200;
  const directory = await mkdtemp(join(tmpdir(), 'mixed-text-delivery-test-'));
  const admission = [];
  const profile = { durationSeconds, originalFrameCount: maximumFrames * 2, nativeRetainedFrameCount: maximumFrames,
    timeFloorRetainedFrameCount: 7, nativeChangeRatio: 1, visualChangeRatio: 1 };
  const metadata = { durationSeconds, sourceWidth: 640, sourceHeight: 480, estimatedFrameCount: maximumFrames };
  const speechCount = longTimeline ? 690 : 19;
  const spokenRows = Array.from({ length: speechCount }, (_, index) => ({
    startSeconds: index * durationSeconds / speechCount, endSeconds: (index + 1) * durationSeconds / speechCount,
    text: `The station measured a long temperature sequence number ${index}.`.repeat(longTimeline ? 5 : 1),
  }));
  const screenRows = Array.from({ length: longTimeline ? 690 : 9 }, (_, index) => ({
    itemId: `line-${index}`, ptsMs: index * 1000, startMs: index * 1000, endMs: index * 1000 + 1,
    text: `Important status code ${index} is visible on the status panel.`.repeat(longTimeline ? 4 : 1),
  }));
  const picturePlans = [];
  let frameCount;
  const preparation = Promise.withResolvers();
  const jobs = createSmartFrameJobs({
    budget: { ...defaultFrameBudget, contextTokens, textTokens: 0, outputReserveTokens: 0,
      fullFrameThreshold: 1, maxSheetsPerPage: 1, frameSheetMetadataUnits: 0 },
    onDelivery: receipt => admission.push(receipt),
    prepare: async () => {
      if (longTimeline) await preparation.promise;
      return { status: 'ok', path: 'fixture', hasVideo: true, hasAudio: true, mediaType: 'video' };
    },
    probe: async () => metadata,
    async plan({ onNativePlan, budget, keyframesOnly }) {
      const preferred = await onNativePlan?.(profile);
      frameCount = keyframesOnly ? 7 : Math.min(maximumFrames, preferred?.maxOutputFrames ?? budget.maxOutputFrames);
      const groups = Array.from({ length: frameCount }, (_, index) => ({
        frameIndex: index, frameSeconds: index * durationSeconds / frameCount,
        startSeconds: index * durationSeconds / frameCount, endSeconds: (index + 1) * durationSeconds / frameCount,
      }));
      picturePlans.push(frameCount);
      return { ...metadata, ...profile, groups, firstFrameSeconds: 0, decodedThroughSeconds: durationSeconds,
        originalFrameCount: maximumFrames, retainedFrameCount: frameCount, outputFrameCount: frameCount,
        scanComplete: true, modeUsed: 'compressed',
        keyframes: { groups: groups.slice(0, 7) } };
    },
    transcribe: async () => ({ status: 'ready', source: 'asr', segments: spokenRows }),
    transcriptDelivery: createTranscriptDelivery({ archiveDirectory: directory }),
    inspectAudio: async () => ({}),
    renderSpectrogram: async (_source, range) => ({
      status: 'ok', mimeType: 'image/png', image: Buffer.from('png'), ...spectrogramImageGeometry(range.pointCount),
    }),
    async *decode(_path, _directory, { layout, selectedFrameIndices, ocrCaptureDirectory }) {
      const image = await sharp({ create: { width: layout.width, height: layout.height, channels: 3, background: '#555' } }).jpeg().toBuffer();
      if (ocrCaptureDirectory) await writeFile(join(ocrCaptureDirectory, ocrFrameFilename(0)), image);
      const indices = selectedFrameIndices ?? Array.from({ length: frameCount }, (_, index) => index);
      for (let offset = 0; offset < indices.length; offset += layout.framesPerSheet) {
        const frameTimes = indices.slice(offset, offset + layout.framesPerSheet).map(index => index * durationSeconds / frameCount);
        yield { image, ...layout, frameTimes };
      }
    },
    frameOcr: { available: () => ({}), analyze: async () => ({ status: 'ready', ocrInformation: 1, items: screenRows }) },
  });
  t.after(async () => { preparation.resolve(); await jobs.close(); await rm(directory, { recursive: true, force: true }); });
  const session = 'mixed-text-delivery';
  const call = modelTools(jobs, durationSeconds, 'video', session);
  const { jobId } = unpack(await call('start_video_frames', {
    url: 'https://fixture.invalid/mixed', mode: 'all_frames', question: 'Read speech and screen text', analysisScope: 'both',
    deepAudioAnalysis: false, transcript: true,
  }));
  const speechInput = { jobId, offset: 0 };
  const awaitingSpeech = call('get_video_frame_transcript', speechInput);
  if (longTimeline) {
    const pending = Symbol();
    assert.equal(await Promise.race([awaitingSpeech, wait(15, pending)]), pending);
    preparation.resolve();
  }
  const speech = unpack(await awaitingSpeech);
  assert.equal(speech.status, 'ready');
  assert.ok(speech.segments?.length);
  async function checkReplays(method, input, original) {
    const spent = admission.at(-1).spent;
    for (let replay = 0; replay < 3; replay++) {
      const again = unpack(await call(method, input));
      const { ocr, ocrFrameLinks, ...picture } = original;
      assert.deepEqual(again, method === 'get_video_frame_page' && !again.ocr && !again.ocrFrameLinks ? picture : original);
      assert.equal(admission.at(-1).spent, spent);
    }
  }
  if (longTimeline) {
    assert.equal(speech.delivery, 'compressed');
    await checkReplays('get_video_frame_transcript', speechInput, speech);
  }
  if (!longTimeline) {
    const ocr = unpack(await call('get_video_ocr_range', { jobId, startMs: 0, endMs: 6000, maxUnits: 600 }));
    assert.equal(ocr.status, 'ready');
    assert.ok(ocr.items?.length);
  }
  let offset = 0;
  let picture;
  for (;;) {
    const page = await call('get_video_frame_page', { jobId, offset });
    assert.equal(page.content[1]?.type, 'image', page.content[0]?.text);
    picture = unpack(page);
    if (longTimeline && offset === 0) {
      assert.ok(picture.nextOffset > 0);
      await checkReplays('get_video_frame_page', { jobId, offset }, picture);
    }
    if (picture.nextOffset === null) break;
    assert.ok(picture.nextOffset > offset);
    offset = picture.nextOffset;
  }
  assert.equal(picture.status, 'completed');
  assert.equal(picture.modeUsed, 'compressed');
  if (!longTimeline) assert.ok(picturePlans.some(count => count > picture.framesReturned));
  const chart = await call('get_video_audio_spectrogram', { jobId, offset: 0 });
  assert.equal(chart.content[1]?.type, 'image');
  let spectrum = unpack(chart);
  while (spectrum.nextOffset !== null) {
    const next = await call('get_video_audio_spectrogram', { jobId, offset: spectrum.nextOffset });
    assert.equal(next.content[1]?.type, 'image');
    const previous = spectrum.nextOffset;
    spectrum = unpack(next);
    assert.ok(spectrum.nextOffset === null || spectrum.nextOffset > previous);
  }
  assert.equal(spectrum.status, 'completed');
  assert.ok(admission.every(({ spent, pending, remaining }) => remaining >= 0 && spent + pending + remaining === contextTokens));
}

test('a thinner picture plan delivers speech, OCR and a chart under a tight shared budget', t => checkMixedDelivery(t, 12));
test('a 690-second text-heavy video completes in a single wait for each evidence page', t => checkMixedDelivery(t, 690));

test('single-page chart commits on admission and whole-track note segment zero matches the implicit segment', async () => {
  const music={status:'ready',content:{kind:'music'},coverage:{startSeconds:0,endSeconds:12,complete:true},durationSeconds:12,rhythm:{bpm:120}};
  const jobs=createSmartFrameJobs({budget:{...defaultFrameBudget,noteMaxAudioSharePercent:75},
    prepare:async()=>({status:'ok',path:'fixture',mediaType:'audio',hasAudio:true}),inspectAudio:async()=>({}),
    analyzeAudio:async(_input,{onMusicAnalysis})=>{onMusicAnalysis?.(music);return music;},
    renderSpectrogram:async(_src,range)=>({status:'ok',mimeType:'image/png',image:Buffer.from('png'),...spectrogramImageGeometry(range.pointCount)}),
    transcribeNotes:async(_src,path,{startSeconds,endSeconds})=>({status:'ready',notes:Array.from({length:8},(_,i)=>({
      startSeconds:startSeconds+i,endSeconds:Math.min(startSeconds+i+.7,endSeconds),midi:[60,64,67,69][i%4],amplitude:.75})),
      noteCount:8,pitchRange:{minMidi:60,maxMidi:69},midiPath:join(path,'fixture.mid'),midiTimeline:'segment_relative'})});
  const handlers=new Map();
  let forceOverBudget=false;
  const rpcJobs=new Proxy(jobs,{get(target,key){
    if(key!=='spectrogram')return target[key];
    return async(...args)=>{
      const reply=await target.spectrogram(...args);
      if(!forceOverBudget || !reply.images?.length)return reply;
      forceOverBudget=false;
      return {...reply,data:{...reply.data,auditPadding:'字'.repeat(65000)}};
    };
  }});
  registerSmartFrameTools({registerTool(name,config,cb){handlers.set(name,cb);}},
    {frameJobs:rpcJobs,video:{useExtract:async(url,cb)=>cb({canonical:url,platform:'web'}),
      readMetadata:async()=>({status:'ok',duration:12,mediaType:'audio',hasVideo:false,hasAudio:true})}});
  const call=async(name,params)=>JSON.parse((await handlers.get(name)(params,{sessionId:'music-demo'})).content[0].text);
  try{
    const {jobId}=await call('start_video_frames',{url:'https://fixture.invalid/music',mode:'all_frames',question:'Music notes',
      analysisScope:'audio',deepAudioAnalysis:true,noteTranscriptionMode:'full',transcript:false});
    const first=await call('get_video_audio_spectrogram',{jobId,offset:0});
    const byIndex=await call('transcribe_audio_notes',{jobId,segmentIndex:0,noteTranscriptionMode:'full'});
    const all=await call('transcribe_audio_notes',{jobId,noteTranscriptionMode:'full'});
    assert.equal(first.noteTranscription.ranges[0].segmentIndex, 0);
    assert.equal(byIndex.status, all.status);
    assert.ok(['ready','completed','partial'].includes(byIndex.status), JSON.stringify(byIndex));
    const audioJob=await call('start_video_frames',{url:'https://fixture.invalid/simple',mode:'all_frames',question:'Chart',
      analysisScope:'audio',deepAudioAnalysis:false,transcript:false});
    forceOverBudget=true;
    const rejected=await call('get_video_audio_spectrogram',{jobId:audioJob.jobId,offset:0});
    const summary=await call('get_video_frame_page',{jobId:audioJob.jobId,offset:0});
    const replay=await call('get_video_audio_spectrogram',{jobId:audioJob.jobId,offset:0});
    assert.equal(rejected.status, 'media_context_budget');
    assert.equal(rejected.nextOffset, 0);
    assert.notEqual(summary.status, 'completed');
    assert.equal(summary.spectrogramNextOffset, 0);
    assert.equal(replay.nextOffset, null);
    assert.notEqual(replay.status, 'media_context_budget');
    const third=await call('start_video_frames',{url:'https://fixture.invalid/third',mode:'all_frames',question:'Chart',
      analysisScope:'audio',deepAudioAnalysis:true,transcript:false});
    forceOverBudget=true;
    assert.equal((await call('get_video_audio_spectrogram',{jobId:third.jobId,offset:0})).nextOffset,0);
    forceOverBudget=true;
    const terminal=await call('get_video_audio_spectrogram',{jobId:third.jobId,offset:0});
    assert.equal(terminal.nextOffset, null);
    assert.equal((await call('get_video_audio_spectrogram',{jobId:third.jobId,offset:0})).nextOffset,null);
    assert.equal((await call('transcribe_audio_notes',{jobId:third.jobId})).reason,'audio_analysis_omitted_budget');
  }finally{await jobs.close();}
});
