"""Common local CLI transport for EngineAdapter 1.1 templates."""

import argparse
from contextlib import contextmanager
from importlib.metadata import PackageNotFoundError, version
from importlib.util import find_spec
import json
import os
from pathlib import Path
import re
import sys
import tempfile


ID = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")


class Unavailable(Exception):
    pass


def cli(description, model_id):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("--health", action="store_true")
    parser.add_argument("--request", type=Path)
    parser.add_argument("--response", type=Path)
    parser.add_argument("--lang")
    parser.add_argument("--model-id", default=model_id)
    parser.add_argument("--model-revision")
    return parser


def package_present(*names):
    return all(find_spec(name) is not None for name in names)


def local_file(path):
    return path is not None and path.is_absolute() and not str(path).startswith(("\\\\", "//")) and path.is_file()


def local_directory(path):
    return path is not None and path.is_absolute() and not str(path).startswith(("\\\\", "//")) and path.is_dir()


def package_version(package):
    try:
        return version(package)
    except PackageNotFoundError:
        return "unavailable"


@contextmanager
def log_to_stderr():
    """Capture library startup logs including writes to stdout by native code."""
    sys.stdout.flush()
    saved = os.dup(sys.stdout.fileno())
    try:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        yield
    finally:
        sys.stdout.flush()
        os.dup2(saved, sys.stdout.fileno())
        os.close(saved)


def asset(request, ref, access, directory):
    matches = [item for item in request["assets"] if item.get("ref") == ref and item.get("access") == access]
    if len(matches) != 1:
        raise ValueError("Invalid asset reference")
    path = Path(matches[0]["path"])
    if not path.is_absolute() or str(path).startswith(("\\\\", "//")):
        raise ValueError("Invalid local asset path")
    resolved = path.resolve(strict=access == "read")
    if not resolved.is_relative_to(directory) or resolved == directory or (
            access == "read" and not resolved.is_file()) or (access == "write" and path.is_symlink()):
        raise ValueError("Asset is outside the request directory")
    return resolved


def atomic_json(file, payload):
    with tempfile.NamedTemporaryFile(mode="wb", dir=file.parent, prefix=".response-", delete=False) as temporary:
        pending = Path(temporary.name)
        try:
            temporary.write(payload)
        except BaseException:
            temporary.close()
            pending.unlink(missing_ok=True)
            raise
    try:
        os.replace(pending, file)
    finally:
        pending.unlink(missing_ok=True)


def serve(parser, slot, package, ready=None, predict=None):
    args = parser.parse_args()
    if args.health and (args.request or args.response):
        parser.error("--health cannot be combined with --request or --response")
    if not args.health and args.request is None:
        parser.error("--request is required")
    if not args.model_id.strip() or len(args.model_id) > 200 or (
            args.model_revision is not None and (not args.model_revision.strip() or len(args.model_revision) > 128)):
        parser.error("invalid model identification")

    if args.health:
        with log_to_stderr():
            available = bool(ready and ready(args))
        reply = {"kind": "health", "version": "1.1", "slots": [slot], "ready": available,
                 "modelId": args.model_id, "modelRevision": args.model_revision or package_version(package),
                 "supportsCancel": False}
    else:
        directory = args.request.resolve(strict=True).parent
        with args.request.open(encoding="utf-8") as source:
            request = json.load(source)
        if (not isinstance(request, dict) or request.get("version") != "1.1" or request.get("kind") != "request"
                or request.get("slot") != slot or request.get("clock") != "media_ms"
                or any(not isinstance(request.get(key), str) or not ID.fullmatch(request[key])
                       for key in ("jobId", "requestId"))):
            parser.error("invalid EngineAdapter request identity")
        reply = {"kind": "response", "version": "1.1", "slot": slot,
                 "jobId": request["jobId"], "requestId": request["requestId"]}
        try:
            with log_to_stderr():
                if ready is None or not ready(args):
                    raise Unavailable()
                output = predict(args, request, directory)
            if output is None:
                reply.update(status="skipped", reason="no_data")
            else:
                reply.update(status="ok", output=output)
        except Unavailable:
            reply.update(status="skipped", reason="unavailable")
        except Exception as error:
            print(f"{slot} bridge error: {type(error).__name__}", file=sys.stderr)
            reply.update(status="failed", reason="engine_error")
    payload = (json.dumps(reply, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")
    if args.response:
        path = args.response.resolve()
        if path.parent != directory or path == args.request.resolve():
            parser.error("response must be a separate file in the request directory")
        atomic_json(path, payload)
    else:
        sys.stdout.buffer.write(payload)
