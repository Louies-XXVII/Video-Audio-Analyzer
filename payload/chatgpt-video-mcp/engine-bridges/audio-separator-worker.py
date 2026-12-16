"""Offline two-stem Audio Separator bridge."""

import logging
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from bridge import Unavailable, asset, cli, local_file, package_present, serve


ROLES = {"vocals": "Vocals", "instrumental": "Instrumental"}
SAMPLE_RATE = 44100
LOCAL_MODEL_DATA = ("download_checks.json", "vr_model_data.json", "mdx_model_data.json")


def ready(args):
    return (
        local_file(args.model)
        and local_file(args.ffmpeg)
        and all(local_file(args.model.parent / filename) for filename in LOCAL_MODEL_DATA)
        and package_present("audio_separator", "onnxruntime", "soundfile", "torch")
    )


def copy_pcm(soundfile, source, target, *, start_ms=0, end_ms=None):
    with soundfile.SoundFile(str(source)) as incoming:
        rate = incoming.samplerate
        start = round(start_ms * rate / 1000)
        end = len(incoming) if end_ms is None else min(len(incoming), round(end_ms * rate / 1000))
        if start < 0 or start >= end:
            raise ValueError("Requested stem range has no audio samples")
        incoming.seek(start)
        frames = end - start
        with soundfile.SoundFile(str(target), mode="x", samplerate=rate, channels=incoming.channels,
                                 format="WAV", subtype="PCM_16") as outgoing:
            # Bound memory even when the upstream separator processes a long clip in blocks.
            remaining = frames
            while remaining:
                block = incoming.read(min(65536, remaining), dtype="float32", always_2d=True)
                if not len(block):
                    raise ValueError("Unexpected end of audio asset")
                outgoing.write(block)
                remaining -= len(block)
    return rate, frames


def predict(args, request, directory):
    source = asset(request, request["input"]["audioRef"], "read", directory)
    interval = request["input"]["range"]
    start_ms, end_ms = interval["startMs"], interval["endMs"]
    if not isinstance(start_ms, int) or not isinstance(end_ms, int) or not 0 <= start_ms < end_ms <= request["durationMs"]:
        raise ValueError("Invalid stem time range")
    requested = request["input"]["stems"]
    targets = {
        item["role"]: (item["outputRef"], asset(request, item["outputRef"], "write", directory))
        for item in requested
    }
    if not targets or not targets.keys() <= ROLES.keys() or len(targets) != len(requested):
        raise ValueError("Invalid stem roles")

    with TemporaryDirectory(dir=directory, prefix="stems-", ignore_cleanup_errors=True) as temporary:
        work = Path(temporary)
        os.environ["PATH"] = str(args.ffmpeg.parent) + os.pathsep + os.environ.get("PATH", "")
        os.environ["MPLCONFIGDIR"] = str(work / "matplotlib")
        os.environ["NUMBA_CACHE_DIR"] = str(work / "numba")
        os.environ.pop("AUDIO_SEPARATOR_MODEL_DIR", None)

        import onnxruntime
        import soundfile
        import torch
        from audio_separator.separator import Separator

        class OfflineSeparator(Separator):
            def download_file_if_not_exists(self, _url, output_path, verify_checksum=False):
                file = Path(output_path).resolve()
                if not file.is_relative_to(args.model.parent.resolve()) or not local_file(file):
                    raise Unavailable()

            def setup_torch_device(self, system_info):
                if args.device == "cpu":
                    self.torch_device_cpu = self.torch_device = torch.device("cpu")
                    self.onnx_execution_provider = ["CPUExecutionProvider"]
                    return
                if args.device == "cuda" and (not torch.cuda.is_available() or
                        "CUDAExecutionProvider" not in onnxruntime.get_available_providers()):
                    raise Unavailable()
                super().setup_torch_device(system_info)
                if args.device == "directml" and "DmlExecutionProvider" not in (self.onnx_execution_provider or []):
                    raise Unavailable()

        clip = work / "mix.wav"
        input_rate, input_frames = copy_pcm(soundfile, source, clip, start_ms=start_ms, end_ms=end_ms)
        if abs(input_frames * 1000 / input_rate - (end_ms - start_ms)) > 20:
            raise ValueError("Mixed audio does not cover the requested stem range")

        separator = OfflineSeparator(
            model_file_dir=str(args.model.parent),
            output_dir=str(work),
            output_format="WAV",
            sample_rate=SAMPLE_RATE,
            use_soundfile=True,
            log_level=logging.WARNING,
            use_directml=args.device == "directml",
            chunk_duration=45,
        )
        separator.load_model(model_filename=args.model.name)
        names = {label: f"local-{role}" for role, label in ROLES.items()}
        separator.separate(str(clip), names)

        stems = []
        for role, (ref, target) in targets.items():
            stem = work / f"local-{role}.wav"
            sample_rate, sample_count = copy_pcm(soundfile, stem, target)
            if abs(sample_count * 1000 / sample_rate - (end_ms - start_ms)) > 20:
                raise ValueError("Separated stem duration differs from the requested mix")
            stems.append({
                "role": role, "audioRef": ref, "originMs": start_ms,
                "sampleRate": sample_rate, "sampleCount": sample_count,
            })
        return {"stems": stems}


if __name__ == "__main__":
    parser = cli(__doc__, "audio-separator-local")
    parser.add_argument("--model", type=Path)
    parser.add_argument("--ffmpeg", type=Path)
    parser.add_argument("--device", choices=("auto", "cpu", "cuda", "directml"), default="auto")
    serve(parser, "audio_separation", "audio-separator", ready, predict)
