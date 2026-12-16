"""Run LLMLingua-2 as a ranker and deliver complete, unmodified evidence units."""

import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

from bridge import cli, local_directory, package_present, serve


ENCODING_URL = "https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken"
ENCODING_NAME = hashlib.sha1(ENCODING_URL.encode("utf-8")).hexdigest()
ENCODING_SHA256 = "223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7"
METHOD = "llmlingua2_complete_units"
HOST_RUNS = re.compile(r"[A-Za-z]+|[0-9]+| +|[^\x00-\x7f]|.", re.DOTALL)


def tokenizer_cache(args):
    configured = os.environ.get("TIKTOKEN_CACHE_DIR") or os.environ.get("DATA_GYM_CACHE_DIR")
    return args.tokenizer_cache or (Path(configured) if configured else Path(tempfile.gettempdir()) / "data-gym-cache")


def ready(args):
    if not local_directory(args.model_dir) or not package_present("llmlingua", "torch", "transformers", "tiktoken"):
        return False
    root = args.model_dir
    if not all((root / name).is_file() for name in ("config.json", "tokenizer_config.json", "model.safetensors")):
        return False
    if not (root / "tokenizer.json").is_file():
        return False
    try:
        with (tokenizer_cache(args) / ENCODING_NAME).open("rb") as cache:
            return hashlib.file_digest(cache, "sha256").hexdigest() == ENCODING_SHA256
    except OSError:
        return False


def serialize(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def host_estimated_tokens(value):
    # Match estimateTranscriptTokens in transcript-delivery.mjs. The host rechecks the result.
    cost = 0
    for match in HOST_RUNS.finditer(serialize(value)):
        part = match.group()
        if part[0] in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz":
            cost += (len(part) + 2) // 3
        elif part[0] in "0123456789 ":
            cost += (len(part) + 1) // 2
        else:
            cost += max(1, len(part.encode("utf-8")) - 1)
    return cost


def fits(output, tokenizer_tokens, limit):
    return tokenizer_tokens <= limit and host_estimated_tokens(output["segments"]) <= limit


def output_for(segments, indices, encoder):
    output = {"segments": [segments[index] for index in sorted(indices)], "estimatedTokens": 0, "method": METHOD}
    # Account for the diagnostic's own decimal digits as well as the segment metadata.
    for _ in range(4):
        count = len(encoder(serialize(output)))
        if count == output["estimatedTokens"]:
            break
        output["estimatedTokens"] = count
    return output, len(encoder(serialize(output)))


def select_units(segments, scores, limit, encoder, forces):
    ranked = sorted(range(len(segments)), key=lambda index: (
        -sum(token in segments[index]["text"] for token in forces), -scores[index], index))
    selected = []
    _, spent = output_for(segments, [], encoder)
    host_spent = host_estimated_tokens([])
    for index in ranked:
        segment = segments[index]
        cost = len(encoder(serialize(segment))) + bool(selected)
        host_cost = host_estimated_tokens(segment) + bool(selected)
        if spent + cost <= limit and host_spent + host_cost <= limit:
            selected.append(index)
            spent += cost
            host_spent += host_cost
    while selected:
        output, actual = output_for(segments, selected, encoder)
        if fits(output, actual, limit):
            return output
        selected.pop()
    # An exact boundary may still fit a single unit when tokenization merges the JSON envelope.
    for index in ranked:
        output, actual = output_for(segments, [index], encoder)
        if fits(output, actual, limit):
            return output
    return None


def predict(args, request, _directory):
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", TOKENIZERS_PARALLELISM="false",
                      TIKTOKEN_CACHE_DIR=str(tokenizer_cache(args)))
    import tiktoken
    import torch
    from llmlingua import PromptCompressor

    data = request["input"]
    segments = data["segments"]
    limit = data["targetTokens"]
    if request["assets"] or not segments or type(limit) is not int or limit < 1:
        raise ValueError("Invalid compressor request")
    encoder = tiktoken.get_encoding("cl100k_base").encode_ordinary
    intact, actual = output_for(segments, range(len(segments)), encoder)
    if fits(intact, actual, limit):
        return intact
    _, envelope = output_for(segments, [], encoder)
    if envelope >= limit:
        return None
    device = ("cuda" if torch.cuda.is_available() else "cpu") if args.device == "auto" else args.device
    model = PromptCompressor(model_name=str(args.model_dir), device_map=device, use_llmlingua2=True,
                             model_config={"local_files_only": True, "trust_remote_code": False})
    texts = [item["text"] for item in segments]
    forces = list(dict.fromkeys(data.get("forceTokens", [])))
    if any(not token.strip() for token in forces):
        raise ValueError("Invalid forceTokens value")
    # The model has a fixed number of reserved placeholders. Rank intact units using all forces below.
    proposed = model.compress_prompt(texts, target_token=limit, force_tokens=forces[:model.max_force_token],
                                     force_reserve_digit=True, use_context_level_filter=False)["compressed_prompt_list"]
    if len(proposed) != len(texts) or any(not isinstance(text, str) for text in proposed):
        raise ValueError("Unexpected LLMLingua output shape")
    scores = [len(encoder(excerpt)) / max(1, len(encoder(original))) for original, excerpt in zip(texts, proposed)]
    return select_units(segments, scores, limit, encoder, forces)


if __name__ == "__main__":
    parser = cli(__doc__, "llmlingua-2-local")
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--tokenizer-cache", type=Path)
    parser.add_argument("--device", choices=("auto", "cpu", "cuda"), default="auto")
    serve(parser, "compressor", "llmlingua", ready, predict)
