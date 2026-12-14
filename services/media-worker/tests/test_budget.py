from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from memory_budget import configure_cuda, gpu_budget, vace_capacity


MIB = 1024 ** 2


def test_caps_pytorch_below_free_memory_and_reserves_space_for_the_display():
    for total in (4096, 8192, 24576, 49152):
        for free in (128, total // 2, total - 100):
            budget = gpu_budget(free * MIB, total * MIB)
            assert 0 <= budget <= max(0, free - 1536) * MIB
            assert budget <= total * MIB * .75


def test_busy_gpu_declined_before_allocating_any_weights():
    gpu = SimpleNamespace(is_available=lambda: True, mem_get_info=lambda: (2300 * MIB, 8192 * MIB),
                          set_per_process_memory_fraction=Mock())
    with pytest.raises(MemoryError):
        configure_cuda(gpu, "generate")
    gpu.set_per_process_memory_fraction.assert_not_called()


def test_low_memory_profile_uses_short_overlapping_groups_and_limits_the_allocator():
    gpu = SimpleNamespace(is_available=lambda: True, mem_get_info=lambda: (6600 * MIB, 8192 * MIB),
                          set_per_process_memory_fraction=Mock())
    budget = configure_cuda(gpu, "generate")
    gpu.set_per_process_memory_fraction.assert_called_once_with(budget / (8192 * MIB))
    assert vace_capacity(budget) == 5
    assert vace_capacity(12 * 1024 * MIB) > vace_capacity(budget)
    assert vace_capacity(12 * 1024 * MIB) % 4 == 1


def test_whisper_cuda_checks_memory_before_loading_even_when_torch_is_absent():
    from memory_budget import speech_cuda

    runtime = SimpleNamespace(cudaMemGetInfo=Mock(return_value=(0, 6600 * MIB, 8192 * MIB)))
    sample = speech_cuda(76 * MIB, runtime)
    assert sample() == (6600 * MIB, 8192 * MIB)
    with pytest.raises(MemoryError):
        speech_cuda(3000 * MIB, runtime)
    runtime.cudaMemGetInfo.return_value = (0, 1900 * MIB, 8192 * MIB)
    with pytest.raises(MemoryError):
        speech_cuda(76 * MIB, runtime)
    runtime.cudaMemGetInfo.return_value = (2, 0, 0)
    with pytest.raises(RuntimeError):
        speech_cuda(76 * MIB, runtime)


def test_cuda_monitor_stops_a_busy_worker_before_any_more_inference_steps():
    import subprocess
    import sys
    from pathlib import Path

    script = """
import sys, time
sys.path.insert(0, sys.argv[1])
from memory_budget import MIB, monitor_cuda

def sample():
    return 750 * MIB, 8192 * MIB

with monitor_cuda(sample):
    time.sleep(5)
"""
    result = subprocess.run([sys.executable, "-I", "-B", "-c", script, str(Path(__file__).resolve().parents[1])],
                            capture_output=True, timeout=4)
    assert result.returncode == 75
    assert result.stderr == b""


def test_gpu_monitor_is_joined_on_failure():
    import threading
    from memory_budget import monitor_cuda

    before = set(threading.enumerate())
    with pytest.raises(RuntimeError):
        with monitor_cuda(lambda: (5000 * MIB, 8192 * MIB)):
            raise RuntimeError("model failed")
    assert not set(threading.enumerate()) - before


def test_small_gpu_never_loads_the_entire_transformer_at_once(monkeypatch):
    import sys
    from vace_shot import configure_offload

    dispatch = Mock()
    monkeypatch.setitem(sys.modules, "accelerate", SimpleNamespace(dispatch_model=dispatch))
    pipeline = Mock()
    pipeline.transformer.named_children.return_value = [("blocks", None), ("vace_blocks", None)]
    pipeline.transformer.named_parameters.return_value = [("scale_shift_table", None)]
    configure_offload(pipeline, "cuda", 4900 * MIB)
    # The 256px default causes an allocator rejection on this profile during decode.
    pipeline.vae.enable_tiling.assert_called_once_with(
        tile_sample_min_height=160, tile_sample_min_width=160,
        tile_sample_stride_height=112, tile_sample_stride_width=112)
    pipeline.vae.to.assert_called_once_with("cuda")
    dispatch.assert_called_once_with(pipeline.transformer,
                                     device_map={"blocks": "cuda", "vace_blocks": "cpu", "scale_shift_table": "cuda"},
                                     main_device="cuda", preload_module_classes=["WanVACETransformerBlock"])
    pipeline.enable_model_cpu_offload.assert_not_called()
    pipeline.transformer.enable_group_offload.assert_not_called()
    large = Mock()
    configure_offload(large, "cuda", 12 * 1024 * MIB)
    large.enable_model_cpu_offload.assert_called_once()
