"""Surya OCR v0.17.x template for local recognition and detection checkpoints."""

import os
from pathlib import Path

from bridge import cli, local_directory, package_present, package_version, serve
from ocr_wire import recognize_frames


def ready(args):
    return (local_directory(args.det_model_dir) and local_directory(args.rec_model_dir)
            and package_present("surya", "PIL", "torch") and package_version("surya-ocr").startswith("0.17."))


def predict(args, request, directory):
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    from surya.detection import DetectionPredictor
    from surya.foundation import FoundationPredictor
    from surya.recognition import RecognitionPredictor

    detection = DetectionPredictor(checkpoint=str(args.det_model_dir), device=args.device)
    foundation = FoundationPredictor(checkpoint=str(args.rec_model_dir), device=args.device)
    recognition = RecognitionPredictor(foundation)

    def recognize(_path, image):
        prediction, = recognition([image], det_predictor=detection)
        for item in prediction.text_lines:
            yield item.text, item.polygon, item.confidence

    return recognize_frames(request, directory, recognize)


if __name__ == "__main__":
    parser = cli(__doc__, "surya-ocr-local")
    parser.add_argument("--det-model-dir", type=Path)
    parser.add_argument("--rec-model-dir", type=Path)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    serve(parser, "ocr", "surya-ocr", ready, predict)
