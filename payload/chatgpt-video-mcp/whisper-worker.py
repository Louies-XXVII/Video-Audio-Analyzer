import argparse
from contextlib import ExitStack, redirect_stdout
import json
from math import ceil, floor, isfinite
import os
from pathlib import Path
import re
import sys
import sysconfig
from tempfile import TemporaryDirectory
import traceback
import wave


RETRY_NO_SPEECH_THRESHOLD = 0.65
RETRY_COMPRESSION_RATIO_THRESHOLD = 2.2
LOCAL_RETRY_GAP_SECONDS = 18
LOCAL_RETRY_MIN_COVERAGE_SECONDS = 2
PCM_SAMPLE_RATE = 16_000
PCM_SAMPLE_BYTES = 2
PCM_PARAMETERS = (1, PCM_SAMPLE_BYTES, PCM_SAMPLE_RATE)

RETRY_CREDITS = re.compile(
    r"(?:本(?:片|影片|视频|視頻))?字幕(?:由|来自|來自).{1,64}(?:提供|制作|製作|翻译|翻譯)"
    r"|(?:subtitles|captions)(?:provided|created|translated)by[a-z0-9]{1,64}"
)
RETRY_PROMOTION = re.compile(
    r"请(?:大家|各位)?(?:不吝|记得|記得|帮忙|幫忙)?"
    r"(?:(?:和|与|與|及|并|並)?(?:点赞|點讚|订阅|訂閱|转发|轉發|打赏|打賞|分享))+"
    r"(?:支持(?:本(?:频道|頻道|栏目|欄目)|明镜与点点栏目|明鏡與點點欄目)?)?"
)
RETRY_THANKS = {
    "谢谢观看", "謝謝觀看", "感谢观看", "感謝觀看", "感谢收看", "感謝收看",
    "thankyouforwatching", "thanksforwatching",
}


def default_model():
    if sys.prefix != sys.base_prefix:
        installed = Path(sys.prefix).parent / "models" / "large-v3-turbo"
        if (installed / "model.bin").is_file() and (installed / "tokenizer.json").is_file():
            return str(installed)
    return "large-v3-turbo"


def register_windows_cuda(stack):
    if sys.platform != "win32":
        return
    nvidia = Path(sysconfig.get_path("purelib")) / "nvidia"
    components = ("cuda_runtime", "cuda_nvrtc", "cublas", "cudnn")
    directories = [path for name in components if (path := nvidia / name / "bin").is_dir()]
    for path in directories:
        stack.enter_context(os.add_dll_directory(path))
    if directories:
        # CTranslate2 can also load cuBLAS on demand through the Windows loader.
        original_path = os.environ.get("PATH", "")
        stack.callback(os.environ.__setitem__, "PATH", original_path)
        os.environ["PATH"] = os.pathsep.join([*(str(path) for path in directories), original_path])


def normalized(text):
    return "".join(character for character in text.casefold() if character.isalnum())


def repeated_phrase(text):
    # Catch a dominant text loop even when Whisper's segment compression ratio is inconclusive.
    for period in range(1, min(64, len(text) // 6) + 1):
        phrase = text[:period]
        end = period
        while text.startswith(phrase, end):
            end += period
        if end >= period * 6 and end >= len(text) * 0.9:
            return True
    return False


def collect_segments(segments, duration, *, reject_loops=False):
    result = []
    for segment in segments:
        text = segment.text.strip()
        key = normalized(text)
        if not key or not isfinite(segment.start) or not isfinite(segment.end):
            continue
        start = max(0, segment.start)
        end = min(segment.end, duration)
        if end <= start:
            continue
        if text.startswith(("[", "(", "［", "（", "【")) and text.endswith(("]", ")", "］", "）", "】")):
            if key in {"music", "instrumental", "silence", "applause", "inaudible", "noise", "音乐", "纯音乐", "掌声", "静音"}:
                continue
        if reject_loops:
            likely_silence = (getattr(segment, "no_speech_prob", 0) >= RETRY_NO_SPEECH_THRESHOLD and
                              getattr(segment, "avg_logprob", 0) < -1.0)
            if (getattr(segment, "compression_ratio", 0) > RETRY_COMPRESSION_RATIO_THRESHOLD or
                    likely_silence or repeated_phrase(key) or key in RETRY_THANKS or
                    RETRY_PROMOTION.fullmatch(key) or RETRY_CREDITS.fullmatch(key)):
                continue
        result.append({"startSeconds": start, "endSeconds": end, "text": text})
    if not reject_loops:
        return result
    filtered = []
    run = []
    last_key = None
    for item in result:
        key = normalized(item["text"])
        # A chorus repeated later in the song is separate from a local text loop.
        if run and (key != last_key or item["startSeconds"] > run[-1]["endSeconds"] + 1.0):
            if len(run) < 4:
                filtered.extend(run)
            run = []
        run.append(item)
        last_key = key
    if len(run) < 4:
        filtered.extend(run)
    return filtered


def covered_seconds(segments):
    end = 0
    covered = 0
    for segment in sorted(segments, key=lambda item: item["startSeconds"]):
        start = max(end, segment["startSeconds"])
        end = max(end, segment["endSeconds"])
        covered += end - start
    return covered


def retry_without_vad(model, audio_path, language, duration):
    segments, info = model.transcribe(
        audio_path,
        language=language,
        vad_filter=False,
        condition_on_previous_text=False,
        no_speech_threshold=RETRY_NO_SPEECH_THRESHOLD,
        compression_ratio_threshold=RETRY_COMPRESSION_RATIO_THRESHOLD,
    )
    recovered = collect_segments(segments, duration, reject_loops=True)
    return [{**segment, "confidence": "low"} for segment in recovered], info.language


def long_gaps(segments, duration):
    end = 0
    for segment in sorted(segments, key=lambda item: item["startSeconds"]):
        start = segment["startSeconds"]
        if start - end >= LOCAL_RETRY_GAP_SECONDS:
            yield end, start
        end = max(end, segment["endSeconds"])
    if duration - end >= LOCAL_RETRY_GAP_SECONDS:
        yield end, duration


def pcm_blocks(source, first_frame, frame_count):
    source.setpos(first_frame)
    remaining = frame_count
    while remaining > 0:
        data = source.readframes(min(remaining, PCM_SAMPLE_RATE * 15))
        if not data or len(data) % PCM_SAMPLE_BYTES:
            raise EOFError("Truncated Whisper PCM source.")
        remaining -= len(data) // PCM_SAMPLE_BYTES
        yield data


def has_signal(data):
    # A signed PCM16 sample has zero energy exactly when both bytes are zero.
    return data.count(b"\0") != len(data)


def write_pcm_slice(source, destination, first_frame, frame_count):
    audible = False
    with wave.open(str(destination), "wb") as sliced:
        sliced.setnchannels(1)
        sliced.setsampwidth(PCM_SAMPLE_BYTES)
        sliced.setframerate(PCM_SAMPLE_RATE)
        # Copy in bounded blocks even for a long gap.
        for data in pcm_blocks(source, first_frame, frame_count):
            audible = audible or has_signal(data)
            sliced.writeframesraw(data)
    return audible


def candidate_has_signal(source, segment, first_frame, end_frame):
    start = first_frame + ceil(segment["startSeconds"] * PCM_SAMPLE_RATE)
    end = min(end_frame, first_frame + floor(segment["endSeconds"] * PCM_SAMPLE_RATE))
    return end > start and any(has_signal(data) for data in pcm_blocks(source, start, end - start))


def recover_gaps(model, audio_path, language, gaps):
    recovered = []
    try:
        with wave.open(str(audio_path), "rb") as source:
            if source.getparams()[:3] != PCM_PARAMETERS:
                return recovered
            with TemporaryDirectory(prefix="whisper-gap-", dir=Path(audio_path).parent) as directory:
                sliced = Path(directory) / "slice.wav"
                for start, end in gaps:
                    first_frame = ceil(start * PCM_SAMPLE_RATE)
                    end_frame = min(floor(end * PCM_SAMPLE_RATE), source.getnframes())
                    if end_frame <= first_frame:
                        continue
                    try:
                        frames = end_frame - first_frame
                        if not write_pcm_slice(source, sliced, first_frame, frames):
                            continue
                        candidate, _ = retry_without_vad(model, str(sliced), language, frames / PCM_SAMPLE_RATE)
                        candidate = [
                            segment for segment in candidate
                            if candidate_has_signal(source, segment, first_frame, end_frame)
                        ]
                        if covered_seconds(candidate) < LOCAL_RETRY_MIN_COVERAGE_SECONDS:
                            continue
                        offset = first_frame / PCM_SAMPLE_RATE
                        for segment in candidate:
                            recovered.append({
                                **segment,
                                "startSeconds": max(start, offset + segment["startSeconds"]),
                                "endSeconds": min(end, offset + segment["endSeconds"]),
                            })
                    except Exception:
                        # Other valid gaps and the first pass remain available.
                        continue
    except (OSError, EOFError, wave.Error):
        pass
    return recovered


def transcribe_audio(model, audio_path, language, on_activity=None):
    segments, info = model.transcribe(
        audio_path,
        language=language,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 500},
    )
    duration = info.duration
    primary = collect_segments(segments, duration)
    coverage = covered_seconds(primary)
    if on_activity and getattr(info, "duration_after_vad", 0) - coverage >= 3:
        on_activity()
    sparse = coverage < duration * 0.05 or (len(primary) < 2 and coverage < 5)
    if duration > 20 and sparse:
        try:
            with wave.open(str(audio_path), "rb") as source:
                frame_count = source.getnframes()
                if (source.getparams()[:3] != PCM_PARAMETERS or
                        not any(has_signal(data) for data in pcm_blocks(source, 0, frame_count))):
                    return primary, info.language
                candidate, retry_language = retry_without_vad(model, audio_path, language, duration)
                candidate = [
                    segment for segment in candidate
                    if candidate_has_signal(source, segment, 0, frame_count)
                ]
            retry_coverage = covered_seconds(candidate)
            primary_text = "".join(normalized(segment["text"]) for segment in primary)
            has_new_text = any(normalized(segment["text"]) not in primary_text for segment in candidate)
            if has_new_text and retry_coverage >= max(coverage * 2, coverage + 1):
                return candidate, retry_language
        except Exception:
            # A failed retry still leaves the first pass available.
            pass
        return primary, info.language

    gaps = list(long_gaps(primary, duration))
    if gaps:
        primary.extend(recover_gaps(model, audio_path, language, gaps))
        primary.sort(key=lambda item: item["startSeconds"])
    return primary, info.language


def main():
    parser = argparse.ArgumentParser(description="Transcribe a local WAV with faster-whisper.")
    parser.add_argument("audio")
    parser.add_argument("--model", default=os.environ.get("VIDEO_ASR_MODEL") or default_model())
    parser.add_argument("--device", default=os.environ.get("VIDEO_ASR_DEVICE") or "cuda")
    parser.add_argument("--compute-type", default=os.environ.get("VIDEO_ASR_COMPUTE_TYPE") or "float16")
    parser.add_argument("--language", default=os.environ.get("VIDEO_ASR_LANGUAGE") or None)
    parser.add_argument("--speech-activity", action="store_true")
    config = parser.parse_args()

    try:
        # Keep stdout reserved for the result, including during model initialization.
        with ExitStack() as stack:
            stack.enter_context(redirect_stdout(sys.stderr))
            if config.device in ("cuda", "auto"):
                register_windows_cuda(stack)
            from faster_whisper import WhisperModel

            model = WhisperModel(
                config.model,
                device=config.device,
                compute_type=config.compute_type,
                local_files_only=Path(config.model).is_dir(),
            )
            activity = []

            def read_speech_activity():
                try:
                    from faster_whisper.audio import decode_audio
                    from faster_whisper.vad import VadOptions, get_speech_timestamps

                    audio = decode_audio(config.audio, sampling_rate=PCM_SAMPLE_RATE)
                    for interval in get_speech_timestamps(audio, VadOptions(min_silence_duration_ms=500)):
                        activity.append({"startMs": round(interval["start"] * 1000 / PCM_SAMPLE_RATE),
                                         "endMs": round(interval["end"] * 1000 / PCM_SAMPLE_RATE)})
                except Exception:
                    activity.clear()

            segments, language = transcribe_audio(
                model, config.audio, config.language, read_speech_activity if config.speech_activity else None
            )
            result = {
                "status": "ready",
                "source": "faster-whisper",
                "language": language,
                "segments": segments,
                **({"speechActivity": activity} if activity else {}),
            }
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8"))
        return 0
    except Exception:
        traceback.print_exc(file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
