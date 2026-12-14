"""Prepare MV2V conditioning images and map candidates back to square-pixel working frames."""
from dataclasses import dataclass
import gc
from tempfile import TemporaryDirectory
import time

import numpy as np
from PIL import Image


@dataclass(frozen=True)
class VaceCanvas:
    source_size: tuple[int, int]
    model_size: tuple[int, int]

    def __post_init__(self):
        if any(type(n) is not int or n <= 0 for n in (*self.source_size, *self.model_size)):
            raise ValueError("invalid frame geometry")
        if any(n % 16 for n in self.model_size):
            raise ValueError("VACE dimensions must be multiples of 16")

    @property
    def content_box(self):
        """One integer rectangle shared by RGB, binary labels and the inverse mapping."""
        width, height = self.source_size
        mw, mh = self.model_size
        if width * mh >= height * mw:
            w, h = mw, max(1, (height * mw + width // 2) // width)
        else:
            w, h = max(1, (width * mh + height // 2) // height), mh
        left, top = (mw - w) // 2, (mh - h) // 2
        return left, top, left + w, top + h

    def condition(self, rgb, raw_mask, allowed_region):
        """Return model video, white-edit mask and derived alpha on the source grid."""
        width, height = self.source_size
        if rgb.shape != (height, width, 3) or rgb.dtype != np.uint8:
            raise ValueError("RGB24 working frame does not match source geometry")
        if raw_mask.shape != (height, width) or raw_mask.dtype != np.uint8:
            raise ValueError("object label does not match source geometry")
        if np.any((raw_mask != 0) & (raw_mask != 255)):
            raise ValueError("expected a binary 0/255 object label")
        if allowed_region.shape != (height, width) or allowed_region.dtype != np.bool_:
            raise ValueError("allowed region must be boolean on the source grid")
        alpha = np.where(allowed_region, raw_mask, np.uint8(0))
        left, top, right, bottom = self.content_box
        size = right - left, bottom - top
        scaled = np.asarray(Image.fromarray(rgb).resize(size, Image.Resampling.LANCZOS))
        mw, mh = self.model_size
        padded = np.pad(scaled, ((top, mh - bottom), (left, mw - right), (0, 0)), mode="edge")
        mask = Image.new("L", self.model_size, 0)
        mask.paste(Image.fromarray(alpha).resize(size, Image.Resampling.NEAREST), (left, top))
        condition = Image.fromarray(padded)
        condition.paste((127, 127, 127), mask=mask)
        return condition, mask.convert("RGB"), alpha

    def restore(self, candidate):
        if candidate.size != self.model_size or candidate.mode != "RGB":
            raise ValueError("candidate is not an RGB frame on the model canvas")
        return np.asarray(candidate.crop(self.content_box).resize(self.source_size, Image.Resampling.LANCZOS))


def _encode_prompts(model, offload, prompt, negative_prompt):
    import torch
    from diffusers import WanVACEPipeline
    from transformers import AutoTokenizer, UMT5EncoderModel

    tokenizer = AutoTokenizer.from_pretrained(model / "tokenizer", local_files_only=True)
    encoder = UMT5EncoderModel.from_pretrained(
        model / "text_encoder", torch_dtype=torch.bfloat16, use_safetensors=True, device_map="auto",
        max_memory={0: "3584MiB", "cpu": "1GiB"}, offload_folder=str(offload), local_files_only=True,
    )
    text = WanVACEPipeline(tokenizer, encoder, None, None)
    pos, neg = text.encode_prompt(prompt, negative_prompt=negative_prompt, device=torch.device("cuda"),
                                  max_sequence_length=128)
    return pos.cpu(), neg.cpu()


def windows(count, capacity):
    """Yield (first conditioning index, first new index, exclusive end)."""
    if count <= 0 or capacity < 2:
        raise ValueError("invalid temporal capacity")
    overlap = min(4, max(1, capacity // 4))
    start = 0
    while start < count:
        first = max(0, start - overlap)
        end = min(count, first + capacity)
        yield first, start, end
        start = end


def align_controls(video, masks, period):
    if not video or len(video) != len(masks) or period <= 0:
        raise ValueError("one mask is required for every input frame")
    pad = (1 - len(video)) % period
    return video + [video[-1]] * pad, masks + [masks[-1]] * pad


def configure_offload(pipe, device, budget):
    if budget < 7 * 1024 ** 3:
        from accelerate import dispatch_model

        # Bound the FP32 decoder's feature maps as well as the denoiser.
        # Keep a 48px blend overlap and align every boundary to the VAE grid.
        pipe.vae.enable_tiling(tile_sample_min_height=160, tile_sample_min_width=160,
                               tile_sample_stride_height=112, tile_sample_stride_width=112)

        # Keep the main denoiser blocks on device. Only condition blocks
        # stream one at a time from CPU, avoiding a second full copy in RAM.
        model = pipe.transformer
        placement = {name: device for name, _ in model.named_children()}
        placement.update({name: device for name, _ in model.named_parameters(recurse=False)})
        placement["vace_blocks"] = "cpu"
        dispatch_model(model, device_map=placement, main_device=device,
                       preload_module_classes=["WanVACETransformerBlock"])
        pipe.vae.to(device)
    else:
        pipe.vae.enable_tiling()
        pipe.enable_model_cpu_offload()


class VaceSession:
    """One prompt and one lazy pipeline per job, shared by all temporal windows."""

    def __init__(self, model, scratch, *, prompt, negative_prompt, steps, seed, budget=None):
        self.budget = budget
        self.model, self.scratch = model, scratch
        self.prompt, self.negative_prompt = prompt, negative_prompt
        self.steps, self.seed = steps, seed
        self.pipe = None
        self.text_seconds = 0

    def _load(self):
        import torch
        from diffusers import AutoencoderKLWan, WanVACEPipeline

        if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
            raise RuntimeError("VACE requires a BF16-capable CUDA device")
        if self.budget is None:
            if __package__:
                from .memory_budget import configure_cuda
            else:
                from memory_budget import configure_cuda
            self.budget = configure_cuda(torch.cuda, "generate")
        torch.cuda.reset_peak_memory_stats()
        start = time.perf_counter()
        with TemporaryDirectory(dir=self.scratch) as offload:
            self.pos, self.neg = _encode_prompts(self.model, offload, self.prompt, self.negative_prompt)
            gc.collect()
            torch.cuda.empty_cache()
        self.text_seconds = time.perf_counter() - start
        vae = AutoencoderKLWan.from_pretrained(self.model / "vae", torch_dtype=torch.float32,
                                              use_safetensors=True, local_files_only=True)
        self.pipe = WanVACEPipeline.from_pretrained(
            self.model, text_encoder=None, tokenizer=None, vae=vae,
            torch_dtype=torch.bfloat16, use_safetensors=True, local_files_only=True)
        configure_offload(self.pipe, torch.device("cuda"), self.budget)

    def render(self, controls, masks, progress=None):
        """Pad only the model's latent time axis. Return the requested interval."""
        import torch

        original = len(controls)
        if any(image.mode != "RGB" or image.size != (832, 480) for image in [*controls, *masks]):
            raise ValueError("the 480p shot profile requires 832x480 RGB inputs")

        def after_step(pipe, i, _time, _values):
            progress(i + 1, pipe.num_timesteps)
            return {}

        with torch.inference_mode():
            if self.pipe is None:
                self._load()
            controls, masks = align_controls(controls, masks, self.pipe.vae_scale_factor_temporal)
            frames = self.pipe(
                video=controls, mask=masks, width=832, height=480, num_frames=len(controls),
                prompt_embeds=self.pos.cuda(), negative_prompt_embeds=self.neg.cuda(),
                num_inference_steps=self.steps, guidance_scale=5.0,
                generator=torch.Generator("cpu").manual_seed(self.seed), output_type="pil",
                callback_on_step_end=after_step if progress else None,
            ).frames[0]
        if len(frames) != len(controls):
            raise ValueError("incomplete VACE shot")
        return frames[:original]


def generate_shot(model, scratch, controls, masks, *, prompt, negative_prompt, steps, seed):
    """Single-shot diagnostic entry, with measured runtime for the offline checks."""
    import diffusers
    import torch
    import transformers

    session = VaceSession(model, scratch, prompt=prompt, negative_prompt=negative_prompt, steps=steps, seed=seed)
    start = time.perf_counter()
    frames = session.render(controls, masks)
    return frames, {
        "gpu": torch.cuda.get_device_name(), "torch": torch.__version__,
        "cuda": torch.version.cuda, "diffusers": diffusers.__version__,
        "transformers": transformers.__version__, "textSeconds": session.text_seconds,
        "generationSeconds": time.perf_counter() - start - session.text_seconds,
        "peakAllocatedBytes": torch.cuda.max_memory_allocated(),
        "peakReservedBytes": torch.cuda.max_memory_reserved(),
    }
