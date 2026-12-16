"""Normalize native OCR lines without changing their text or the frame IDs."""

import math

from bridge import asset


def line(text, polygon, confidence, width, height):
    if not isinstance(text, str) or not text.strip() or len(text) > 8192:
        return None
    if confidence is None or not polygon:
        return None
    xs, ys = zip(*polygon)
    coordinates = [float(min(xs)), float(min(ys)), float(max(xs)), float(max(ys)), float(confidence)]
    if not all(math.isfinite(value) for value in coordinates):
        return None
    left, top, right, bottom, score = coordinates
    x1, x2 = sorted(max(0, min(1, x / width)) for x in (left, right))
    y1, y2 = sorted(max(0, min(1, y / height)) for y in (top, bottom))
    if x1 >= x2 or y1 >= y2 or not 0 <= score <= 1:
        return None
    return {"text": text, "box": [x1, y1, x2, y2], "score": score}


def recognize_frames(request, directory, recognize):
    from PIL import Image

    frames = []
    for frame in request["input"]["frames"]:
        path = asset(request, frame["imageRef"], "read", directory)
        with Image.open(path) as opened:
            image = opened.convert("RGB")
            lines = []
            for text, polygon, score in recognize(path, image):
                result = line(text, polygon, score, image.width, image.height)
                if result is not None:
                    lines.append(result)
                if len(lines) >= 2048:
                    break
        frames.append({"frameId": frame["frameId"], "lines": lines})
    return {"frames": frames}
