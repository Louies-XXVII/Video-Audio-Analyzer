"""PaddleOCR 3.x Python pipeline template using locally installed det/rec models."""

import os
from pathlib import Path

from bridge import cli, local_directory, package_present, serve
from ocr_wire import recognize_frames


def ready(args):
    return local_directory(args.det_model_dir) and local_directory(args.rec_model_dir) and package_present(
        "paddleocr", "paddle", "PIL")


def predict(args, request, directory):
    os.environ["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True"
    from paddleocr import PaddleOCR

    engine = PaddleOCR(text_detection_model_dir=str(args.det_model_dir),
                       text_recognition_model_dir=str(args.rec_model_dir), device=args.device,
                       use_doc_orientation_classify=False, use_doc_unwarping=False,
                       use_textline_orientation=False)

    def recognize(path, _image):
        for result in engine.predict(str(path)):
            for text, polygon, score in zip(result["rec_texts"], result["rec_polys"], result["rec_scores"], strict=True):
                yield text, polygon.tolist() if hasattr(polygon, "tolist") else list(polygon), score

    return recognize_frames(request, directory, recognize)


if __name__ == "__main__":
    parser = cli(__doc__, "paddleocr-local")
    parser.add_argument("--det-model-dir", type=Path)
    parser.add_argument("--rec-model-dir", type=Path)
    parser.add_argument("--device", default="cpu")
    serve(parser, "ocr", "paddleocr", ready, predict)
