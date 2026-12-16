"""Local RapidOCR ONNX worker. No model downloads during requests."""

from importlib.util import find_spec
from pathlib import Path

from bridge import cli, local_file, package_present, serve
from ocr_wire import recognize_frames


def ready(args):
    if not package_present("rapidocr_onnxruntime", "onnxruntime", "PIL"):
        return False
    paths = [args.det_model, args.cls_model, args.rec_model]
    if any(paths):
        return all(local_file(path) for path in paths)
    root = Path(find_spec("rapidocr_onnxruntime").origin).parent / "models"
    return all(any(root.glob(f"*_{role}_*.onnx")) for role in ("det", "cls", "rec"))


def predict(args, request, directory):
    from rapidocr_onnxruntime import RapidOCR

    paths = {role + "_model_path": str(path) for role, path in
             (("det", args.det_model), ("cls", args.cls_model), ("rec", args.rec_model)) if path}
    # RapidOCR defaults to enlarging the shorter side to 736 px. Keep the
    # detector inside the same longest-edge limit as the captured frame.
    engine = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1, max_side_len=960,
                      det_limit_type="max", det_limit_side_len=960, **paths)

    def recognize(path, _image):
        rows, _ = engine(str(path))
        for polygon, text, score in rows or []:
            yield text, polygon, score

    return recognize_frames(request, directory, recognize)


if __name__ == "__main__":
    parser = cli(__doc__, "rapidocr-onnxruntime")
    for name in ("det", "cls", "rec"):
        parser.add_argument(f"--{name}-model", type=Path)
    serve(parser, "ocr", "rapidocr-onnxruntime", ready, predict)
