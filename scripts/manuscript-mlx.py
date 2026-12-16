"""Network-disabled local text inference for an owner-only manuscript."""
import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path

import mlx.core as mx
mx.set_default_device(mx.gpu)
mx.set_cache_limit(64 * 1024 * 1024)
from mlx_lm import load, stream_generate
from mlx_lm.sample_utils import make_sampler


def main():
    job = json.load(sys.stdin)
    folder = Path(job["directory"])
    weights = folder / "model.safetensors"
    with weights.open("rb") as handle:
        sha = hashlib.file_digest(handle, "sha256").hexdigest()
    if sha != job["weights"] or weights.is_symlink():
        raise ValueError("Unexpected model digest")
    if any(item.is_symlink() or not item.is_file() or item.suffix not in
           (".txt", ".json", ".jinja", ".safetensors") or
           (item.suffix == ".safetensors" and item != weights) for item in folder.iterdir()):
        raise ValueError("Unsupported model package")
    model, tokenizer = load(str(folder), lazy=True, tokenizer_config={"trust_remote_code": False})
    prompts = job["prompt"]
    if isinstance(prompts, str):
        prompts = [prompts]
    if not isinstance(prompts, list) or not 1 <= len(prompts) <= 16:
        raise ValueError("Unexpected number of sections")
    mx.random.seed(71)
    sections = [generate(model, tokenizer, prompt) for prompt in prompts]
    json.dump({
        "weights": sha, "runtime": importlib.metadata.version("mlx-lm"),
        "text": "\n\n".join(item["text"] for item in sections),
        "usage": {key: sum(row[key] for row in sections) for key in ("input_tokens", "output_tokens")},
        "sections": sections,
    }, sys.stdout, ensure_ascii=False)


def generate(model, tokenizer, prompt):
    messages = [{"role": "user", "content": prompt}]
    tokens = tokenizer.apply_chat_template(
        messages, tokenize=True, add_generation_prompt=True, enable_thinking=False
    )
    if hasattr(tokens, "input_ids"):
        tokens = tokens.input_ids
    if not tokens or len(tokens) > 16384:
        raise ValueError("Unexpected prompt length")
    output = []
    for response in stream_generate(
        model, tokenizer, prompt=tokens, sampler=make_sampler(temp=0.35, top_p=0.9),
        max_tokens=4096, prefill_step_size=64
    ):
        output.append(response.text)
    if response.finish_reason != "stop":
        raise ValueError("Incomplete inference")
    return {"text": "".join(output), "input_tokens": response.prompt_tokens,
            "output_tokens": response.generation_tokens}


if __name__ == "__main__":
    main()
