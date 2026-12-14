"""Bound the local model allocator while leaving room for the compositor and display."""
from contextlib import contextmanager
import os
import threading


MIB = 1024 ** 2
MIN_FREE = 1024 * MIB


def gpu_budget(free, total):
    reserve = max(1536 * MIB, total // 6)
    return max(0, min(free - reserve, total * 2 // 3))


def configure_cuda(cuda, task):
    if not cuda.is_available():
        raise RuntimeError("CUDA is unavailable")
    free, total = cuda.mem_get_info()
    budget = gpu_budget(free, total)
    minimum = 2048 if task == "segment" else 4480
    if budget < minimum * MIB:
        raise MemoryError("Insufficient free GPU memory for this profile")
    cuda.set_per_process_memory_fraction(budget / total)
    return budget


def check_cuda(cuda):
    free, _ = cuda.mem_get_info()
    if free < MIN_FREE:
        raise MemoryError("GPU reserve needed by another process")


def speech_cuda(weight_bytes, runtime=None):
    # CTranslate2 manages its own allocations. Use the CUDA runtime on
    # logical device zero, respecting the worker's CUDA_VISIBLE_DEVICES.
    if runtime is None:
        from cuda.bindings import runtime

    def sample():
        status, free, total = runtime.cudaMemGetInfo()
        if int(status) != 0 or total <= 0:
            raise RuntimeError("Cannot query CUDA memory")
        return free, total

    # Allow for int8 storage expanded to float16 plus decoding workspace.
    if gpu_budget(*sample()) < max(MIN_FREE, 2 * weight_bytes + 768 * MIB):
        raise MemoryError("Insufficient GPU memory for speech recognition")
    return sample


@contextmanager
def monitor_cuda(sample):
    """Run only inside the isolated, single-request model process."""
    stop = threading.Event()

    def watch():
        while not stop.wait(.5):
            try:
                free, _ = sample()
                if free >= MIN_FREE:
                    continue
            except Exception:
                pass
            # A long native call may not return to a progress callback.
            # The Daemon owns all temporary output and interprets exit 75.
            os._exit(75)

    thread = threading.Thread(target=watch, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=2)


def vace_capacity(budget):
    # A 9-frame 480p window can reserve over 5.4 GiB on an 8 GiB laptop.
    # Shrink only the working set. The requested shot length stays unchanged.
    groups = max(1, (budget // MIB - 4096) // 1024)
    return min(81, 1 + 4 * groups)
