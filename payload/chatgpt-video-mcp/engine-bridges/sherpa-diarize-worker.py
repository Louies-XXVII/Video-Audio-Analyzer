"""Extract CAM++ speaker embeddings and group turns inside a local worker."""

from collections import Counter, defaultdict
from pathlib import Path
import wave

from bridge import asset, cli, local_file, package_present, serve


SAMPLE_RATE = 16000
WINDOW_MS = 2000
HOP_MS = 1000
MIN_WINDOW_MS = 800
MAX_SEED_WINDOWS = 512
MERGE_COSINE = 0.72
ASSIGN_COSINE = 0.65
ASSIGN_MARGIN = 0.08


def ready(args):
    return local_file(args.model) and package_present("sherpa_onnx", "numpy")


def windows(speech):
    distinct = set()
    for segment in speech:
        start, end = segment["startMs"], segment["endMs"]
        if end - start < MIN_WINDOW_MS:
            continue
        while True:
            through = min(start + WINDOW_MS, end)
            if 0 < end - through < MIN_WINDOW_MS:
                through = end
            distinct.add((start, through))
            if through == end:
                break
            start += HOP_MS
    return sorted(distinct)


def unit(vector, np):
    norm = np.linalg.norm(vector)
    if np.isfinite(norm) and norm > 0:
        return vector / norm
    return None


def extract(path, speech, extractor, np):
    result = []
    with wave.open(str(path), "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (SAMPLE_RATE, 1, 2):
            raise ValueError("Expected zero-based 16 kHz mono PCM")
        duration_ms = audio.getnframes() * 1000 // SAMPLE_RATE
        ranges = ({"startMs": max(0, part["startMs"]), "endMs": min(duration_ms, part["endMs"])} for part in speech)
        for start, end in windows(ranges):
            if end - start < MIN_WINDOW_MS:
                continue
            audio.setpos(start * 16)
            samples = np.frombuffer(audio.readframes((end - start) * 16), dtype="<i2").astype(np.float32) / 32768
            if not samples.size or not np.isfinite(samples).all() or np.mean(samples * samples) <= 1e-8:
                continue
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=SAMPLE_RATE, waveform=samples)
            stream.input_finished()
            if not extractor.is_ready(stream):
                continue
            vector = unit(np.asarray(extractor.compute(stream), dtype=np.float32), np)
            if vector is not None:
                result.append((start, end, vector))
    return result


def seed_indices(length, maximum=MAX_SEED_WINDOWS):
    if length <= maximum:
        return range(length)
    return [round(index * (length - 1) / (maximum - 1)) for index in range(maximum)]


def average_link(embeddings, np):
    size = len(embeddings)
    similarity = np.clip(embeddings @ embeddings.T, -1, 1)
    similarity[np.tril_indices(size)] = -np.inf
    groups = {index: [index] for index in range(size)}
    for _ in range(size - 1):
        left, right = divmod(int(similarity.argmax()), size)
        if similarity[left, right] < MERGE_COSINE:
            break
        left_group, right_group = groups[left], groups.pop(right)
        other = np.fromiter((index for index in groups if index != left), dtype=np.intp)
        left_cells = (np.minimum(left, other), np.maximum(left, other))
        right_cells = (np.minimum(right, other), np.maximum(right, other))
        similarity[left_cells] = (len(left_group) * similarity[left_cells] +
                                  len(right_group) * similarity[right_cells]) / (len(left_group) + len(right_group))
        similarity[right, :] = similarity[:, right] = -np.inf
        left_group.extend(right_group)
    return list(groups.values())


def label_windows(embedded, np):
    positions = list(seed_indices(len(embedded)))
    samples = np.stack([embedded[position][2] for position in positions])
    labels = [None] * len(embedded)
    centers = {}
    for label, cluster in enumerate(average_link(samples, np)):
        centroid = unit(samples[cluster].mean(axis=0), np)
        if centroid is not None:
            centers[label] = centroid
            for index in cluster:
                labels[positions[index]] = label
    if len(positions) < len(embedded) and centers:
        center_labels, matrix = list(centers), np.stack(list(centers.values()))
        seeded = set(positions)
        for index, (_, _, vector) in enumerate(embedded):
            if index in seeded:
                continue
            similarity = matrix @ vector
            ranks = np.argsort(-similarity, kind="stable")
            best = ranks[0]
            if similarity[best] >= ASSIGN_COSINE and (len(ranks) == 1 or
                    similarity[best] - similarity[ranks[1]] >= ASSIGN_MARGIN):
                labels[index] = center_labels[best]
    counts = Counter(label for label in labels if label is not None)
    return [label if counts[label] > 1 else None for label in labels]


def make_turns(embedded, labels):
    starts, ends = defaultdict(list), defaultdict(list)
    for index, (start, end, _) in enumerate(embedded):
        starts[start].append(index)
        ends[end].append(index)
    boundaries = sorted(starts.keys() | ends.keys())
    active = set()
    turns = []

    def add(start, end, label):
        if start >= end:
            return
        cluster = f"campplus-{label}"
        if turns and turns[-1]["endMs"] == start and turns[-1]["clusterId"] == cluster:
            turns[-1]["endMs"] = end
        else:
            turns.append({"startMs": start, "endMs": end, "clusterId": cluster})

    for start, end in zip(boundaries, boundaries[1:]):
        active.difference_update(ends[start])
        active.update(starts[start])
        clusters = {labels[index] for index in active}
        if not clusters or None in clusters:
            continue
        if len(clusters) == 1:
            add(start, end, next(iter(clusters)))
            continue
        if len(clusters) > 2:
            continue
        by_center = sorted(active, key=lambda index: (sum(embedded[index][:2]), index))
        pairs = [(left, right) for left, right in zip(by_center, by_center[1:]) if labels[left] != labels[right]]
        if len(pairs) == 1:
            left, right = pairs[0]
            left_center, right_center = sum(embedded[left][:2]), sum(embedded[right][:2])
            if left_center < right_center:
                cut = max(start, min(end, (left_center + right_center) // 4))
                add(start, cut, labels[left])
                add(cut, end, labels[right])
    return [turns[index] for index in seed_indices(len(turns), 10_000)]


def predict(args, request, directory):
    import numpy as np
    import sherpa_onnx as sherpa

    config = sherpa.SpeakerEmbeddingExtractorConfig(model=str(args.model), num_threads=1, debug=False, provider="cpu")
    if not config.validate():
        return None
    extractor = sherpa.SpeakerEmbeddingExtractor(config)
    content = request["input"]
    source = asset(request, content["audioRef"], "read", directory)
    embedded = extract(source, content["speech"], extractor, np)
    if not embedded:
        return None
    turns = make_turns(embedded, label_windows(embedded, np))
    return {"turns": turns} if turns else None


if __name__ == "__main__":
    parser = cli(__doc__, "sherpa-campplus-local")
    parser.add_argument("--model", type=Path)
    serve(parser, "diarization", "sherpa-onnx", ready, predict)
