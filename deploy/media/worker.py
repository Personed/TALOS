"""Offline TALOS media worker. One process per private spool. See ADR 9016."""

import argparse
import gc
import io
import json
import logging
import os
import re
import tempfile
import threading
import time
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", TRANSFORMERS_VERBOSITY="error",
                  DIFFUSERS_VERBOSITY="error", TOKENIZERS_PARALLELISM="false")
# Never echo prompts or tokenizer warnings, including truncated text, to container logs.
logging.disable(logging.WARNING)

PIPELINES = {"image": "StableDiffusionPipeline", "video": "WanPipeline"}
SIZES = {"image": {"1:1": (512, 512), "16:9": (512, 288), "9:16": (288, 512)},
         "video": {"16:9": (768, 432), "9:16": (432, 768)}}
JOB = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}\.json")


def installed(models, kind):
    path = models / kind
    try:
        index = json.loads((path / "model_index.json").read_text())
        weights = "unet" if kind == "image" else "transformer"
        return (index["_class_name"] == PIPELINES[kind]
                and (path / "tokenizer").is_dir()
                and all(any((path / part).glob("*.safetensors")) for part in (weights, "vae", "text_encoder")))
    except (OSError, ValueError, TypeError, KeyError):
        return False


def publish(path, data):
    # The app and the worker only read complete files.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(data)
    os.replace(temp.name, path)


def heartbeat(spool, models):
    while True:
        state = {kind: installed(models, kind) for kind in PIPELINES}
        publish(spool / "status.json", json.dumps(state).encode())
        time.sleep(5)


class Generator:
    def __init__(self, models):
        self.models = models
        self.current = self.pipe = None

    def load(self, kind):
        import torch
        from diffusers import AutoencoderKLWan, StableDiffusionPipeline, UniPCMultistepScheduler, WanPipeline

        if self.current == kind:
            return self.pipe
        self.current = self.pipe = None
        gc.collect()
        gpu = torch.cuda.is_available()
        if gpu:
            torch.cuda.empty_cache()
        path = str(self.models / kind)
        options = dict(local_files_only=True, use_safetensors=True)
        if kind == "image":
            pipe = StableDiffusionPipeline.from_pretrained(
                path, torch_dtype=torch.float16 if gpu else torch.float32, **options)
        else:
            vae = AutoencoderKLWan.from_pretrained(path, subfolder="vae", torch_dtype=torch.float32, **options)
            dtype = torch.bfloat16 if gpu and torch.cuda.is_bf16_supported() else torch.float32
            pipe = WanPipeline.from_pretrained(path, vae=vae, torch_dtype=dtype, **options)
            pipe.scheduler = UniPCMultistepScheduler.from_config(pipe.scheduler.config, flow_shift=3.0)
        pipe.set_progress_bar_config(disable=True)
        if gpu:
            pipe.enable_model_cpu_offload()
        self.current, self.pipe = kind, pipe
        return pipe

    def generate(self, kind, prompt, aspect, seconds):
        if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 4000 or not installed(self.models, kind):
            raise ValueError("Invalid request")
        width, height = SIZES[kind][aspect]
        if type(seconds) is not int or seconds not in ((2, 4) if kind == "video" else (0,)):
            raise ValueError("Invalid duration")
        pipe = self.load(kind)
        if kind == "image":
            result = pipe(prompt=prompt, height=height, width=width, num_inference_steps=20)
            if result.nsfw_content_detected and any(result.nsfw_content_detected):
                raise ValueError("Rejected output")
            image = io.BytesIO()
            result.images[0].save(image, format="PNG")
            return image.getvalue()
        from diffusers.utils import export_to_video
        frames = pipe(prompt=prompt, height=height, width=width, num_frames=16 * seconds + 1,
                      num_inference_steps=30, guidance_scale=5.0).frames[0]
        with tempfile.TemporaryDirectory() as tmp:
            video = Path(tmp) / "clip.mp4"
            export_to_video(frames[:16 * seconds], str(video), fps=16)
            return video.read_bytes()


def process(path, generator):
    output = path.with_suffix(".out")
    error = path.with_suffix(".error")
    if not JOB.fullmatch(path.name) or path.is_symlink():
        return
    try:
        info = path.stat()
        if time.time() - info.st_mtime > 86400:
            # A deleted workspace or interrupted cleanup can leave an orphan in the private spool.
            for item in (output, error, path):
                item.unlink(missing_ok=True)
            return
        if output.exists() or error.exists():
            return
        if info.st_size > 32768 or time.time() - info.st_mtime > 7200:
            raise ValueError("Expired or oversized request")
        data = generator.generate(**json.loads(path.read_text()))
        if path.exists():
            publish(output, data)
    except FileNotFoundError:
        if path.exists():
            publish(error, b"failed")
    except Exception as exc:
        # Neither the exception's text nor the input leaves the worker.
        print("Local generation failed", type(exc).__name__, flush=True)
        if path.exists():
            publish(error, b"failed")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--spool", type=Path, default=Path("/run/talos-media"))
    parser.add_argument("--models", type=Path, default=Path("/models"))
    args = parser.parse_args()
    os.umask(0o077)
    generator = Generator(args.models)
    pulse = threading.Thread(target=heartbeat, args=(args.spool, args.models), daemon=True)
    pulse.start()
    while pulse.is_alive():
        jobs = []
        for path in args.spool.glob("*.json"):
            if JOB.fullmatch(path.name):
                try:
                    jobs.append((path.stat().st_mtime, path))
                except FileNotFoundError:
                    continue
        for _, path in sorted(jobs):
            process(path, generator)
        time.sleep(1)
    raise SystemExit("Cannot update the media worker heartbeat")


if __name__ == "__main__":
    main()
