import { createRequire } from 'node:module';

const require = createRequire(new URL('../../video-extract-mcp-0.16.2/package.json', import.meta.url));
export const { z } = require('zod');

const readingQuestion = '这次是读取关键帧，还是读取视频？';
export const chooseReading = [
  process.platform === 'win32'
    ? 'Before asking analysis questions, call get_video_info for an online URL or list_local_videos for a file staged in the Windows monitor.'
    : 'Before asking analysis questions, call get_video_info for an online URL.',
  'Reuse verified hasVideo, hasAudio, mediaType, title, durationSeconds, chapters when available, and availableResolutions.',
  'For metadata-only requests, give the result directly. If duration is unknown, stop before starting media work.',
  'When asking about the plan, ask only about unresolved choices and give a complete AI recommendation suited to the request in one ordinary chat message. Recommend the track scope, applicable video mode and resolution, deep audio analysis, and the note transcription mode when applicable.',
  'For a source with both tracks, offer 「仅分析视频 / 仅分析音频 / 音视频一起」. With only one track, skip scope selection and offer the applicable mode choices. If track availability is unverified, explain the uncertainty.',
  process.platform === 'win32'
    ? `For a scope that includes video, ask 「${readingQuestion}」 and list the available starting resolutions. Recommend automatic resolution when none are reported.`
    : `For a scope that includes video, ask 「${readingQuestion}」.`,
  'Honor the choices already specified in the first message. If the first message specifies every applicable choice, start immediately. A clear go-ahead such as 「按你推荐的 / 默认 / 随便 / 开始吧 / 可以 / 行 / 走吧」 starts immediately using the AI recommendation for unanswered choices.',
  'After providing the recommendation, any clear, consistent choice such as 「640p 就行」 starts analysis immediately. Keep the explicit choices and fill the remaining options from the recommendation without asking again.',
  'If the reply is wholly unclear or contains conflicting choices, ask at most one brief follow-up that lists the confirmed choices and recommended defaults. After that reply, apply the defaults to any unresolved options and start without a second follow-up.',
  'For sources over 3600 seconds, ask once for explicit approval in the same message as the options and wait for affirmative consent to analyze the long source. This approval is required even when the user supplies every analysis choice or gives a general go-ahead.',
  'When the user explicitly asks to stop a task started with start_video_frames, immediately call cancel_video_frames with its jobId. This applies to online and staged local jobs regardless of allowModelEarlyStop.',
].join(' ');
export const chooseAudioAnalysis = [
  'Include 「是否开启深度音频分析？」 with the other applicable choices when a scope includes audio. Either choice requests a spectrogram for audible media. Deep analysis also enables DSP when the track contains suitable music. For an audio-only scope, omit the video mode and resolution questions.',
  'For deep audio analysis, include 「完整扒谱 / 片段扒谱 / 不扒谱」 in the same message. Pass noteTranscriptionMode full, excerpts or off according to the selected plan. Full and excerpts apply when music is detected and save a complete local MIDI per music segment. The text score can fall back to representative excerpts.',
].join(' ');

export const readonly = { readOnlyHint: true, openWorldHint: true };
export const urlField = z.string().trim().max(8192).describe('Public HTTPS video or audio page, or direct media URL.');
export const result = (value, images = []) => ({ content: [{ type: 'text', text: JSON.stringify(value) }, ...images] });
export const failure = (status, message) => ({ ...result({ status, message }), isError: true });

export const jobInput = { url: urlField, question: z.string().trim().min(1).max(350) };

export function conversationKey(extra) {
  const openaiSession = extra?._meta?.['openai/session'];
  if (typeof openaiSession === 'string' && openaiSession) return openaiSession;
  const mcpSession = extra?.sessionId;
  return typeof mcpSession === 'string' && mcpSession ? mcpSession : 'local-default';
}
