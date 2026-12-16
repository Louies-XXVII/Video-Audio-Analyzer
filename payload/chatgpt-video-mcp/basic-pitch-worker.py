import argparse
from contextlib import redirect_stdout
import json
import logging
from math import isfinite
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4
import wave


MIN_MIDI = 28
MAX_MIDI = 100
MIN_NOTE_SECONDS = 0.080
CHUNK_SECONDS = 120
OVERLAP_SECONDS = 1
CPU_PROVIDER = "CPUExecutionProvider"


class ModelUnavailable(Exception):
    pass


def load_engine():
    # Basic Pitch probes optional runtimes when importing. Disable them in this
    # worker so a shared environment can never change the chosen ONNX backend.
    for optional in ("tensorflow", "coremltools", "tflite_runtime"):
        sys.modules[optional] = None
    import onnxruntime
    import pretty_midi
    from basic_pitch import FilenameSuffix, build_icassp_2022_model_path
    from basic_pitch.inference import Model, predict

    model_path = build_icassp_2022_model_path(FilenameSuffix.onnx)
    if not model_path.is_file() or CPU_PROVIDER not in onnxruntime.get_available_providers():
        raise ModelUnavailable
    session_options = onnxruntime.SessionOptions()
    session_options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    session_options.inter_op_num_threads = 1
    session = onnxruntime.InferenceSession(str(model_path), sess_options=session_options, providers=[CPU_PROVIDER])
    # Use Basic Pitch's prediction and post-processing with the explicitly
    # configured ONNX session rather than its automatic runtime selection.
    model = Model.__new__(Model)
    model.model_type = Model.MODEL_TYPES.ONNX
    model.model = session
    return model, predict, pretty_midi


def slice_audio(audio, path, from_frame, to_frame):
    audio.setpos(from_frame)
    with wave.open(str(path), "wb") as clip:
        clip.setnchannels(audio.getnchannels())
        clip.setsampwidth(audio.getsampwidth())
        clip.setframerate(audio.getframerate())
        clip.writeframes(audio.readframes(to_frame - from_frame))


def transcribe(audio_path, start, end, bpm, model, predict, pretty_midi):
    notes = []
    with wave.open(str(audio_path), "rb") as audio:
        rate = audio.getframerate()
        total = audio.getnframes()
        first = min(total, round(start * rate))
        last = total if end is None else min(total, round(end * rate))
        if first >= last:
            return
        chunk_size = rate * CHUNK_SECONDS
        overlap = rate * OVERLAP_SECONDS
        with TemporaryDirectory(prefix="basic-pitch-") as temporary:
            clip = Path(temporary) / "chunk.wav"
            for left in range(first, last, chunk_size):
                right = min(last, left + chunk_size)
                clip_first = max(first, left - overlap)
                clip_last = min(last, right + overlap)
                slice_audio(audio, clip, clip_first, clip_last)
                _, _, detected = predict(
                    clip, model, onset_threshold=0.60, frame_threshold=0.36,
                    minimum_note_length=MIN_NOTE_SECONDS * 1000,
                    minimum_frequency=pretty_midi.note_number_to_hz(MIN_MIDI),
                    maximum_frequency=pretty_midi.note_number_to_hz(MAX_MIDI),
                    midi_tempo=bpm,
                )
                origin = clip_first / rate
                core_start, core_end = left / rate, right / rate
                for note_start, note_end, key, amplitude, _ in detected:
                    note_start += origin
                    note_end += origin
                    if not all(isfinite(value) for value in (note_start, note_end, amplitude)):
                        continue
                    if not MIN_MIDI <= key <= MAX_MIDI or note_end - note_start < MIN_NOTE_SECONDS:
                        continue
                    # Overlap is for context. Attribute each note to one core.
                    midpoint = (note_start + note_end) / 2
                    if not core_start <= midpoint < core_end:
                        continue
                    notes.append((max(note_start, first / rate), min(note_end, last / rate),
                                  int(key), min(1.0, max(0.0, float(amplitude)))))

    notes = sorted(note for note in notes if note[1] - note[0] >= MIN_NOTE_SECONDS)
    return first / rate, last / rate, notes


def write_midi(path, start, notes, bpm, pretty_midi):
    midi = pretty_midi.PrettyMIDI(initial_tempo=bpm)
    instrument = pretty_midi.Instrument(program=0)
    for note_start, end, key, amplitude in notes:
        instrument.notes.append(pretty_midi.Note(velocity=max(1, round(127 * amplitude)), pitch=key,
                                                   start=note_start - start, end=end - start))
    if instrument.notes:
        midi.instruments.append(instrument)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as output:
        midi.write(output)


def note_event(note):
    begin, finish, pitch, amplitude = note
    return {"startSeconds": round(begin, 6), "endSeconds": round(finish, 6),
            "midi": pitch, "amplitude": round(amplitude, 4)}


def write_note_events(path, notes):
    with path.open("x", encoding="utf-8") as output:
        output.write("[")
        for index, note in enumerate(notes):
            if index:
                output.write(",")
            output.write(json.dumps(note_event(note), separators=(",", ":"), allow_nan=False))
        output.write("]")


def note_result(start, end, notes, path, max_events):
    counts = [0] * 12
    for _, _, pitch, _ in notes:
        counts[pitch % 12] += 1
    pitch_range = {"minMidi": min(note[2] for note in notes), "maxMidi": max(note[2] for note in notes)} if notes else None
    # Keep a chronological sample spanning the whole track when capping JSON.
    if len(notes) > max_events:
        selected = [notes[round(index * (len(notes) - 1) / (max_events - 1))]
                    for index in range(max_events)] if max_events > 1 else notes[:max_events]
    else:
        selected = notes
    events = [note_event(note) for note in selected]
    return {
        "status": "ready", "engine": "basic-pitch", "provider": CPU_PROVIDER, "noteCount": len(notes),
        "pitchRange": pitch_range, "pitchClassCounts": counts, "notes": events,
        "omittedNoteCount": len(notes) - len(events), "midiPath": str(path), "midiTimeline": "segment_relative",
        "startSeconds": round(start, 6), "endSeconds": round(end, 6),
    }


def main():
    parser = argparse.ArgumentParser(description="Transcribe a PCM WAV using Basic Pitch on ONNX CPU.")
    parser.add_argument("audio", nargs="?", type=Path)
    parser.add_argument("--start-seconds", type=float, default=0)
    parser.add_argument("--end-seconds", type=float)
    parser.add_argument("--bpm", type=float, default=120)
    parser.add_argument("--output-midi", type=Path)
    parser.add_argument("--output-note-events", type=Path)
    parser.add_argument("--max-events", type=int, default=2048)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if ((not args.check and args.audio is None) or not isfinite(args.start_seconds) or args.start_seconds < 0 or
            (args.end_seconds is not None and (not isfinite(args.end_seconds) or args.end_seconds <= args.start_seconds)) or
            not isfinite(args.bpm) or not 20 <= args.bpm <= 400 or not 1 <= args.max_events <= 10_000):
        parser.error("Provide a WAV and a valid time range, BPM and event limit.")
    try:
        with redirect_stdout(sys.stderr):
            try:
                model, predict, pretty_midi = load_engine()
            except ImportError:
                result = {"status": "unavailable", "reason": "basic_pitch_not_installed"}
            except ModelUnavailable:
                result = {"status": "unavailable", "reason": "basic_pitch_model_unavailable"}
            else:
                if args.check:
                    result = {"status": "ready", "engine": "basic-pitch", "provider": CPU_PROVIDER,
                              "providers": model.model.get_providers()}
                else:
                    transcribed = transcribe(args.audio, args.start_seconds, args.end_seconds, args.bpm, model, predict, pretty_midi)
                    if transcribed is None:
                        result = {"status": "unavailable", "reason": "audio_range_unavailable"}
                    else:
                        start, end, notes = transcribed
                        output = args.output_midi or args.audio.with_name(f"{args.audio.stem}-notes-{uuid4().hex}.mid")
                        output = output.resolve()
                        write_midi(output, start, notes, args.bpm, pretty_midi)
                        result = note_result(start, end, notes, output, args.max_events)
                        if args.output_note_events and result["omittedNoteCount"]:
                            write_note_events(args.output_note_events, notes)
    except (OSError, RuntimeError, ValueError, wave.Error):
        logging.exception("Basic Pitch processing failed")
        result = {"status": "failed", "reason": "basic_pitch_failed"}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()

