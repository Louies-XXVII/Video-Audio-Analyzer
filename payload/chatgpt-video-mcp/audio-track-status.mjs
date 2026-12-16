const noAudioMessage = 'The source has no audio track.';

const skippedMessages = Object.freeze({
  no_audio: noAudioMessage,
  silent: '音轨没有可辨识的声音，已跳过乐理与音色分析。',
  no_obvious_bgm: '未检测到明显背景音乐，已跳过乐理与音色分析',
  deep_audio_analysis_disabled: '本次选择只生成声谱图，已跳过乐理与音色分析。',
});

export function noAudioTrack() {
  return { status: 'unavailable', reason: 'no_audio', message: noAudioMessage };
}

export function skippedAudioAnalysis(reason) {
  const explanation = skippedMessages[reason];
  return { status: 'skipped', reason,
    ...(reason === 'no_obvious_bgm' ? { summary: explanation } : { message: explanation }) };
}
