import { extractFailure } from './info-and-clip.mjs';
import { chooseAudioAnalysis, chooseReading, conversationKey, failure, jobInput, result, z } from './tool-contract.mjs';
import { modelProfiles } from '../video-frame-budget.mjs';
import { compactAudioAnalysis } from '../audio-analysis-delivery.mjs';
import { FRAME_RESPONSE_ENVELOPE_BYTES } from '../frame-evidence-output.mjs';

const responseEnvelopeBytes = FRAME_RESPONSE_ENVELOPE_BYTES;
const noteModes = z.enum(['full', 'excerpts', 'off']);
// Preserve omission so an explicit off always wins over a legacy opt-in.
const startNoteModeInput = noteModes.optional().describe('Select full score, representative excerpts, or off. Defaults to off.')
  .meta({ default: 'off' });
const legacyNoteOptIn = z.boolean().default(false).describe('Legacy opt-in to full note transcription when no mode is supplied.');

function resolveNoteMode(mode, legacy, alias) {
  return mode ?? alias ?? (legacy === true ? 'full' : undefined);
}

function waitOptions(extra, snapshotToken) {
  return { signal: extra?.signal, transport: extra?.transport, onProgress: extra?.sendProgress, snapshotToken };
}

export function registerSmartFrameTools(server, { frameJobs, video, getStagedVideo, listLocalVideos }) {
  const { useExtract, readMetadata } = video;

  async function startWhileConnected(handler, args, extra) {
    const signal = extra?.signal;
    const conversation = conversationKey(extra);
    let jobId;
    const disconnect = () => {
      if (jobId) frameJobs.onClientDisconnect?.(jobId, conversation);
    };
    signal?.addEventListener('abort', disconnect, { once: true });
    try {
      if (signal?.aborted) return failure('cancelled', 'The start request was cancelled.');
      return await handler(args, extra, spec => {
        if (signal?.aborted) return failure('cancelled', 'The start request was cancelled.');
        const reply = frameJobs.start(spec);
        jobId = reply.data?.jobId;
        if (signal?.aborted) disconnect();
        return frameResult(reply);
      });
    } finally {
      signal?.removeEventListener('abort', disconnect);
    }
  }

  function registerFrameTool(tool, config, handler) {
    server.registerTool(tool, config, (args, extra) => {
      const conversation = conversationKey(extra);
      const generation = tool === 'get_video_frame_page' ? frameJobs.deliveryGeneration?.(args.jobId, conversation, args.snapshotToken) : undefined;
      const attach = payload => frameJobs.admitDelivery(tool, args.jobId, conversation, payload, {
        generation, offset: args.offset, snapshotToken: args.snapshotToken,
        isRange: tool === 'get_video_frame_transcript' && (args.startSeconds !== undefined || args.endSeconds !== undefined),
      });
      const reply = tool === 'start_video_frames' ? startWhileConnected(handler, args, extra) : handler(args, extra);
      if (!frameJobs.admitDelivery) return reply;
      return reply?.then ? reply.then(attach) : attach(reply);
    });
  }

  function frameResult(reply) {
    if (reply.error) {
      const message = {
        unknown_job: 'Use the frame job ID from this conversation, or its snapshot token before the snapshot expires.',
        already_delivered: 'This offset was already delivered. Use the original reply, or omit offset to read the snapshot summary.',
        snapshot_busy: 'This snapshot is being recovered. Retry the same request shortly.',
        snapshot_asset_unavailable: 'A cached image for this page is unavailable. The remaining snapshot pages and transcript can still be requested.',
        invalid_offset: 'Use the required nextOffset, or replay an offset you already received.',
        analysis_scope_unavailable: 'The requested analysis scope needs a track that this source does not have. Choose a scope supported by the source.',
        invalid_transcript_range: 'Give both startSeconds and endSeconds for an interval of up to 180 seconds within the video.',
        invalid_ocr_range: 'Use startMs and endMs for a nonempty interval on the original video timeline.',
        invalid_ocr_cursor: 'Use the nextCursor returned for this job and the same OCR interval.',
        invalid_note_range: 'Select only segmentIndex, or provide both startSeconds and endSeconds within the analyzed audio track.',
        invalid_note_segment: 'Use a segmentIndex from the audio result noteTranscription ranges.',
        note_selection_busy: 'Another note selection is already being transcribed for this job.',
        early_stop_disabled: 'Model-initiated early stop is disabled. Continue reading nextOffset until it is null.',
        spectrogram_not_selected: 'No spectrogram is available for this job. Speech transcription is separate.',
        busy: 'All-frame jobs are already running. Try again after an active job completes.',
        media_context_budget: 'The configured media context is too small to start this job. Increase the media context allowance.',
      }[reply.error];
      return { ...result({ status: reply.error, message, nextOffset: reply.nextOffset }), isError: true };
    }
    let payload = reply.keyframes ?? result(reply.data, reply.images);
    const maxResponseBytes = reply.maxResponseBytes ?? reply.data?.budget?.maxResponseBytes;
    const exceedsLimit = value => Buffer.byteLength(JSON.stringify(value), 'utf8') + responseEnvelopeBytes > maxResponseBytes;
    if (maxResponseBytes && reply.data?.audioAnalysis && exceedsLimit(payload)) {
      const { audioAnalysis, noteTranscription, ...page } = reply.data;
      const baseline = result({ ...page, ...(noteTranscription && { noteTranscription }) }, reply.images);
      const remaining = maxResponseBytes - responseEnvelopeBytes - Buffer.byteLength(JSON.stringify(baseline), 'utf8');
      const compacted = compactAudioAnalysis(audioAnalysis, {
        contextLimit: reply.audioAnalysisContextLimit,
        // A JSON text block is serialized again by MCP, so quotes can cost two bytes.
        maxBytes: Math.max(0, Math.floor((remaining - 32) / 2)),
      });
      payload = result({ ...page, ...(compacted?.status === 'ready' && noteTranscription && { noteTranscription }),
        audioAnalysis: compacted ?? {
        status: 'unavailable', reason: 'audio_analysis_response_budget', compacted: true,
      } }, reply.images);
    }
    if (maxResponseBytes && reply.images?.length && exceedsLimit(payload)) {
      const { jobId, offset, sheets } = reply.data;
      if (sheets?.length) {
        return { ...result({ status: 'tool_response_budget', jobId, offset, maxResponseBytes,
          retryWith: 'report_video_frame_limit', error: 'payload_too_large' }), isError: true };
      }
      return failure('tool_response_budget', 'The serialized spectrogram page exceeds the configured response limit.');
    }
    return payload;
  }

  const frameId = z.string().uuid();
  const frameOffset = z.number().int().nonnegative().default(0);
  const snapshotToken = z.string().min(1).max(256).optional()
    .describe('Token returned when starting this job. Supply it when reading the saved snapshot from a new session.');
  registerFrameTool('cancel_video_frames', {
    description: 'Call when the user explicitly asks to stop an online or staged local job started with start_video_frames. Cancels background processing for that job in this conversation regardless of allowModelEarlyStop.',
    inputSchema: { jobId: frameId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ jobId }, extra) => frameResult(await frameJobs.cancel(jobId, conversationKey(extra))));
  const localVideosEnabled = process.platform === 'win32' && Boolean(getStagedVideo && listLocalVideos);
  if (localVideosEnabled) {
    server.registerTool('list_local_videos', {
      description: 'List media staged in the Windows 视频分析监视器. Returns mediaType, known hasVideo and hasAudio flags, display metadata, available resolutions and local media IDs without file paths.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async () => {
      try { return result(await listLocalVideos()); }
      catch { return failure('local_registry_unavailable', 'The local staging list is unavailable. Check 本地视频 in the Windows monitor.'); }
    });

    registerFrameTool('cancel_local_video_frames', {
      description: 'Cancel a staged local video frame job in this conversation when the user asks to stop it.',
      inputSchema: { jobId: frameId },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, async ({ jobId }, extra) => frameResult(await frameJobs.cancelLocal(jobId, conversationKey(extra))));
  }
  registerFrameTool('start_video_frames', {
    description: `${chooseReading} ${chooseAudioAnalysis} Start the selected scope and use its job ID for evidence. An audio-only scope skips frame pages, even if the source also has a video track.`,
    inputSchema: {
      ...jobInput,
      ...(localVideosEnabled && { url: jobInput.url.optional(), localVideoId: frameId.optional() }),
      mode: z.enum(['all_frames', 'keyframes']).default('all_frames'),
      analysisScope: z.enum(['both', 'video', 'audio']).optional()
        .describe('Both tracks, video only, or audio only. Omit for legacy calls using spectrogram.'),
      deepAudioAnalysis: z.boolean().optional()
        .describe('When the scope includes audio, true enables DSP with the spectrogram and false requests the spectrogram without DSP.'),
      noteTranscriptionMode: startNoteModeInput,
      noteTranscription: legacyNoteOptIn,
      modelProfile: z.enum(modelProfiles).optional().describe('Vision budget for this job. Omit to use the saved monitor setting.'),
      ...(process.platform === 'win32' && { maxHeight: z.number().int().positive().optional()
        .describe('The starting resolution selected from get_video_info or list_local_videos. Omit for the highest available resolution.') }),
      transcript: z.boolean().default(true),
      spectrogram: z.boolean().default(false)
        .describe('Legacy all-frame audio opt-in when analysisScope is omitted. Audio scopes request the spectrogram automatically.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ url, localVideoId, question, mode, transcript, spectrogram, maxHeight, modelProfile,
    analysisScope, deepAudioAnalysis, noteTranscriptionMode, noteTranscription }, extra, start) => {
    const options = { question, conversation: conversationKey(extra), maxHeight, modelProfile,
      requestedMode: mode, includeTranscript: transcript, includeSpectrogram: spectrogram,
      analysisScope, deepAudioAnalysis, noteTranscriptionMode: resolveNoteMode(noteTranscriptionMode, noteTranscription) ?? 'off' };
    if (localVideosEnabled && Boolean(url) === Boolean(localVideoId)) {
      return failure('invalid_source', 'Provide either a public HTTPS URL or one staged local video ID.');
    }
    if (localVideosEnabled && localVideoId) {
      let staged;
      try { staged = await getStagedVideo(localVideoId); }
      catch (error) {
        const status = error.code === 'local_file_changed' ? 'local_file_changed' : 'local_video_not_found';
        return failure(status, 'Re-add the current file in the Windows monitor, or select an available staged file.');
      }
      if (!(staged.durationSeconds > 0 && Number.isFinite(staged.durationSeconds))) {
        return failure('unknown_duration', 'The local video duration could not be verified.');
      }
      const skipVisuals = staged.mediaType === 'audio' || analysisScope === 'audio';
      if (!skipVisuals && maxHeight && !staged.availableResolutions.some(height => height <= maxHeight)) {
        return failure('local_resolution_unavailable', 'Choose an available resolution returned by list_local_videos.');
      }
      return start({ ...options, localVideoId, title: staged.title,
        durationSeconds: staged.durationSeconds, mediaType: staged.mediaType, hasVideo: staged.hasVideo, hasAudio: staged.hasAudio,
        ...(skipVisuals && { maxHeight: undefined }) });
    }
    return useExtract(url, async (video, directory, signal) => {
      const requestSignal = extra?.signal;
      const combined = requestSignal && signal ? AbortSignal.any([requestSignal, signal]) : requestSignal ?? signal;
      const metadata = await readMetadata(video.canonical, video.platform, directory, combined);
      if (combined?.aborted) return failure('cancelled', 'The start request was cancelled.');
      if (metadata.status !== 'ok') return extractFailure(metadata.status);
      if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) {
        return failure('unknown_duration', 'The video duration could not be verified.');
      }
      return start({ ...options, url: video.canonical, platform: video.platform, part: video.part,
        originalUrl: url, title: metadata.title, durationSeconds: metadata.duration, mediaType: metadata.mediaType,
        hasVideo: metadata.hasVideo, hasAudio: metadata.hasAudio, metadata,
        ...((metadata.mediaType === 'audio' || analysisScope === 'audio') && { maxHeight: undefined }) });
    });
  });

  registerFrameTool('get_video_frame_page', {
    description: 'Wait for the requested evidence and read timestamp-labeled sheets from the same job in full, compressed or keyframe mode. Follow nextOffset until null. If allowModelEarlyStop is true and you choose to stop reading early, first call finish_video_frames. On reconnection, omit offset to read the snapshot summary, then use the remaining cached offsets. Each frameRanges tuple corresponds to a tile in row-major order and uses milliseconds: [timestamp, end] when the interval starts at that timestamp, otherwise [timestamp, start, end].',
    inputSchema: { jobId: frameId, offset: z.number().int().nonnegative().optional(), snapshotToken },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ jobId, offset, snapshotToken }, extra) =>
    frameResult(await frameJobs.read(jobId, conversationKey(extra), offset, waitOptions(extra, snapshotToken))));

  registerFrameTool('finish_video_frames', {
    description: 'When the job reports allowModelEarlyStop true, synchronously finish the same video frame job before stopping reads early. Returns delivered coverage and frame counts. If early stop is disabled, continue reading nextOffset until null.',
    inputSchema: { jobId: frameId, reason: z.string().trim().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ jobId, reason }, extra) => frameResult(await frameJobs.finish(jobId, conversationKey(extra), reason)));

  registerFrameTool('get_video_frame_transcript', {
    description: 'Read original or compacted timestamped speech after evidence allocation. Segments with confidence low are tentative text recovered without VAD. To verify a specific claim against retained original speech, provide both timestamps for a range up to 180 seconds and follow continuation offsets.',
    inputSchema: { jobId: frameId, offset: frameOffset, snapshotToken, startSeconds: z.number().finite().nonnegative().optional(),
      endSeconds: z.number().finite().positive().optional(), textOffset: frameOffset },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ jobId, snapshotToken, ...request }, extra) =>
    frameResult(await frameJobs.transcript(jobId, conversationKey(extra), request, waitOptions(extra, snapshotToken))));

  registerFrameTool('get_video_ocr_range', {
    description: 'Wait for and read retained on-screen text for [startMs, endMs) on the original timeline. Follow nextCursor within the same interval.',
    inputSchema: { jobId: frameId, snapshotToken, startMs: z.number().int().nonnegative(), endMs: z.number().int().positive(),
      cursor: z.string().max(512).optional(), maxUnits: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ jobId, snapshotToken, ...request }, extra) =>
    frameResult(await frameJobs.ocrRange(jobId, conversationKey(extra), request, waitOptions(extra, snapshotToken))));

  registerFrameTool('get_video_repeated_ranges', {
    description: 'Read verified repeat intervals, their retained reference intervals and omitted frame counts. Follow nextOffset until null. Speech continues on the complete original time axis.',
    inputSchema: { jobId: frameId, offset: frameOffset },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ jobId, offset }, extra) => frameResult(frameJobs.repeatedRanges(jobId, conversationKey(extra), offset)));

  registerFrameTool('get_video_audio_spectrogram', {
    description: 'Read a contiguous spectrogram page and the audioAnalysis result at offset zero. Confirmed music also provides noteTranscription on that page. Audio analysis can still be returned when no chart is available. Follow nextOffset and replay only offsets already delivered. Timestamps and sample indices refer to the original timeline.',
    inputSchema: { jobId: frameId, offset: frameOffset, snapshotToken },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ jobId, offset, snapshotToken }, extra) =>
    frameResult(await frameJobs.spectrogram(jobId, conversationKey(extra), offset, waitOptions(extra, snapshotToken))));

  registerFrameTool('transcribe_audio_notes', {
    description: 'Read a ready get_video_audio_spectrogram result with noteTranscription first. Use the selected noteTranscriptionMode to retrieve a full condensed score or representative excerpts and the local MIDI for each music segment. Off performs no transcription. Use a zero-based segmentIndex, both startSeconds and endSeconds on the original media timeline, or neither for all detected ranges. Score time ranges use the original timeline. MIDI time is relative to each segment. The call waits for the selected results.',
    inputSchema: { jobId: frameId, snapshotToken, noteTranscriptionMode: noteModes.optional()
      .describe('Select full score, representative excerpts, or off. Omit to use the planned mode, or full for an on-demand request.'),
      noteTranscription: legacyNoteOptIn,
      mode: noteModes.optional().describe('Alias for noteTranscriptionMode.'),
      segmentIndex: z.number().int().nonnegative().optional(),
      startSeconds: z.number().finite().nonnegative().optional(), endSeconds: z.number().finite().positive().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ jobId, snapshotToken, noteTranscriptionMode, noteTranscription, mode, ...selection }, extra) =>
    frameResult(await frameJobs.transcribeNotes(jobId, conversationKey(extra), {
      ...selection, noteTranscriptionMode: resolveNoteMode(noteTranscriptionMode, noteTranscription, mode),
    }, waitOptions(extra, snapshotToken))));

  registerFrameTool('report_video_frame_limit', {
    description: 'Report an explicit payload-size error or HTTP 413 for the latest get_video_frame_page. Switches the same job to whole-timeline keyframes, or ends visual delivery if a keyframe page was too large. Use the returned nextOffset. Speech continues separately.',
    inputSchema: { jobId: frameId, offset: frameOffset, error: z.literal('payload_too_large') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, ({ jobId, offset }, extra) => frameResult(frameJobs.reportHostLimit(jobId, conversationKey(extra), offset)));
}
