"""FunASR AutoModel template for a locally installed, timed speech model."""

import math
import os
from pathlib import Path
import tempfile
import wave

from bridge import asset, cli, local_directory, package_present, serve


def ready(args):
    return (local_directory(args.model_dir)
            and all(path is None or local_directory(path) for path in (args.vad_model_dir, args.punctuation_model_dir))
            and package_present("funasr", "torch"))


def bounds(row, offset, end):
    start_ms, end_ms = row
    if not all(isinstance(value, (float, int)) and math.isfinite(value) for value in (start_ms, end_ms)):
        return None
    start = max(offset, offset + round(start_ms))
    stop = min(end, offset + round(end_ms))
    return (start, stop) if start < stop else None


def native_words(row, text, start, stop, origin):
    explicit = row.get("words")
    if isinstance(explicit, list):
        entries = [(word.get("text", word.get("word")), [word.get("start"), word.get("end")])
                   for word in explicit if isinstance(word, dict)]
    else:
        words = row.get("tokens", row.get("raw_text"))
        if isinstance(words, str):
            words = words.split()
        timestamps = row.get("timestamp")
        if not isinstance(words, list) or not isinstance(timestamps, list) or len(words) != len(timestamps):
            return []
        entries = zip(words, timestamps)
    mapped = []
    text_through = 0
    previous = start
    for token, timing in entries:
        if not isinstance(token, str) or not token.strip() or not isinstance(timing, (tuple, list)) or len(timing) != 2:
            continue
        position = text.find(token, text_through)
        if not all(isinstance(value, (int, float)) and math.isfinite(value) for value in timing):
            continue
        interval = [origin + round(value) for value in timing]
        if position < 0 or not previous <= interval[0] < interval[1] <= stop:
            continue
        mapped.append({"text": token, "startMs": interval[0], "endMs": interval[1]})
        previous = interval[1]
        text_through = position + len(token)
        if len(mapped) >= 10000:
            break
    return mapped


def segments(results, origin, end):
    output = []
    for result in results:
        rows = result.get("sentence_info") or [result]
        for row in rows:
            text = row.get("text")
            if not isinstance(text, str) or not text.strip() or len(text) > 32768:
                continue
            timing = [row.get("start"), row.get("end")]
            timestamps = row.get("timestamp")
            if (None in timing and isinstance(timestamps, list) and timestamps
                    and all(isinstance(pair, (tuple, list)) and len(pair) == 2 for pair in (timestamps[0], timestamps[-1]))):
                timing = [timestamps[0][0], timestamps[-1][1]]
            interval = bounds(timing, origin, end)
            if interval:
                output.append((interval, text, row))
    output.sort(key=lambda item: item[0])
    mapped = []
    for index, ((start, stop), text, row) in enumerate(output[:10000]):
        segment = {"segmentId": f"funasr-{index}", "startMs": start, "endMs": stop,
                   "text": text, "confidence": "unknown"}
        words = native_words(row, text, start, stop, origin)
        if words:
            segment["words"] = words
        mapped.append(segment)
    return mapped


def predict(args, request, directory):
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    from funasr import AutoModel

    data = request["input"]
    path = asset(request, data["audioRef"], "read", directory)
    lower, upper = data["range"]["startMs"], data["range"]["endMs"]
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        clip = Path(temp) / "clip.wav"
        with wave.open(str(path), "rb") as source:
            if source.getframerate() != 16000 or source.getnchannels() != 1 or source.getsampwidth() != 2:
                raise ValueError("Expected media-zero mono 16 kHz PCM WAV")
            start = min(source.getnframes(), lower * 16)
            source.setpos(start)
            samples = source.readframes((upper - lower) * 16)
            if not samples:
                return {"lang": data["lang"], "segments": []}
            with wave.open(str(clip), "wb") as target:
                target.setparams(source.getparams())
                target.writeframes(samples)
        options = {key: str(value) for key, value in {"vad_model": args.vad_model_dir,
                                                     "punc_model": args.punctuation_model_dir}.items() if value}
        model = AutoModel(model=str(args.model_dir), device=args.device, disable_update=True, **options)
        native = model.generate(input=str(clip), sentence_timestamp=True, return_raw_text=True)
    return {"lang": data["lang"], "segments": segments(native, lower, upper)}


if __name__ == "__main__":
    parser = cli(__doc__, "funasr-local")
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--vad-model-dir", type=Path)
    parser.add_argument("--punctuation-model-dir", type=Path)
    parser.add_argument("--device", default="cpu")
    serve(parser, "asr", "funasr", ready, predict)
