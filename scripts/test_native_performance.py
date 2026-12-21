import argparse
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import check_native_performance as performance
from check_native_performance import budget_blockers


class PerformanceBudgetTests(unittest.TestCase):
    def test_missing_reference_and_limits_are_explicit_blockers(self):
        budget = {
            "schemaVersion": 1,
            "status": "blocked",
            "reference": {"status": "missing", "blocker": "no frozen reference"},
            "workloads": [
                {"name": "4K multi-layer", "status": "missing", "blocker": "no frozen p95 budget"},
            ],
        }

        blockers = budget_blockers({"workloads": []}, budget)

        self.assertTrue(any("no frozen reference" in blocker for blocker in blockers))
        self.assertTrue(any("4K multi-layer" in blocker and "no frozen p95 budget" in blocker
                            for blocker in blockers))

    def test_sample_counts_must_be_positive(self):
        self.assertEqual(performance.positive_int("3"), 3)
        for value in ["0", "-1"]:
            with self.assertRaises(argparse.ArgumentTypeError):
                performance.positive_int(value)

    def test_host_records_fixed_toolchain_conditions(self):
        conditions = performance.host()

        self.assertRegex(conditions["gitCommit"], r"^[0-9a-f]{40}$")
        self.assertIsInstance(conditions["worktreeDirty"], bool)
        self.assertRegex(conditions["packageLockSha256"], r"^[0-9a-f]{64}$")
        self.assertRegex(conditions["worktreeStatusSha256"], r"^[0-9a-f]{64}$")
        self.assertIn("ffmpeg version", conditions["ffmpeg"])
        self.assertIn("ffprobe version", conditions["ffprobe"])
        self.assertTrue(conditions["tsx"])
        self.assertTrue(conditions["cpuModel"])
        self.assertIn("memoryMax", conditions["cgroup"])

    def test_workload_plan_covers_all_required_local_workloads(self):
        workloads = performance.workload_definitions(samples=7, stress_samples=2)
        by_name = {workload["name"]: workload for workload in workloads}

        self.assertEqual(set(by_name), {
            "short timeline", "long timeline", "4K multi-layer",
            "dual-candidate concurrency", "disk-pressure", "cancellation",
        })
        self.assertEqual(by_name["short timeline"]["samples"], 7)
        self.assertEqual(by_name["dual-candidate concurrency"]["samples"], 7)
        self.assertEqual(by_name["4K multi-layer"]["samples"], 2)
        self.assertEqual(by_name["disk-pressure"]["samples"], 2)
        self.assertEqual(by_name["cancellation"]["samples"], 2)
        self.assertEqual(by_name["long timeline"]["frames"], 90_000)
        self.assertEqual(by_name["long timeline"]["fps"], 25)
        self.assertEqual(by_name["long timeline"]["durationSeconds"], 3600)
        self.assertEqual(by_name["disk-pressure"]["tmpfsBytes"], 32 * 1024 * 1024)

    def test_timeline_measurement_labels_planning_and_cold_hot_state(self):
        result = performance.run_node(performance.MEASURE, {
            "kind": "timeline", "frames": 20, "clips": 2, "samples": 2,
        })

        self.assertIn("firstFramePlan", result)
        self.assertIn("firstFramePlanHot", result)
        self.assertEqual(len(result["rawSamples"]["firstFramePlan"]), 2)
        self.assertNotIn("firstFrame", result)
        self.assertEqual(result["nativeServiceReady"]["samples"], 1)
        self.assertRegex(result["engineIdentity"], r"^[0-9a-f]{64}$")
        self.assertEqual(result["states"]["createProject"], "hot-process/new-project")
        self.assertEqual(result["displayedFirstFrame"]["status"], "blocked")
        self.assertEqual(result["realRendering"]["status"], "not-measured")
        self.assertEqual(result["cache"]["hits"], 0)
        self.assertEqual(result["failures"]["count"], 0)

    def test_dual_candidate_workload_uses_scheduler_and_records_queueing(self):
        result = performance.run_node(performance.MEASURE_CANDIDATES, {
            "kind": "candidates", "frames": 100, "clips": 4, "samples": 2,
        })

        self.assertEqual(result["samples"], 2)
        self.assertEqual(result["candidateEdit"]["samples"], 4)
        self.assertEqual(result["interactivePlan"]["samples"], 2)
        self.assertEqual(result["dualCandidateWall"]["samples"], 2)
        self.assertLessEqual(result["maxBackgroundActive"], 1)
        self.assertLessEqual(result["maxTotalActive"], 2)
        self.assertEqual(result["failures"]["count"], 0)
        self.assertEqual(result["queueStarvation"]["status"], "not-proven")
        self.assertEqual(result["realRendering"]["status"], "not-measured")
        self.assertEqual(result["displayedFirstFrame"]["status"], "blocked")
        self.assertEqual(result["residualProcesses"], [])

    def test_disk_pressure_fails_cleans_and_retries_real_render(self):
        result = performance.run_node(performance.MEASURE_DISK, {
            "samples": 1, "tmpfsBytes": 32 * 1024 * 1024,
        })

        self.assertEqual(result["expectedPressureFailures"], 1)
        self.assertEqual(result["pressureErrorCount"], 1)
        self.assertEqual(result["spaceProbeErrorCodes"], ["ENOSPC"])
        self.assertEqual(result["retryDecodedFrames"], [20])
        self.assertTrue(all(result["cleanupVerified"]))
        self.assertEqual(result["cache"]["hits"], 1)
        self.assertEqual(result["cache"]["misses"], 1)
        self.assertGreater(result["tempDiskPeakBytes"], 0)
        self.assertEqual(result["tempDisk"]["method"], "private-tmpfs-statfs-polling")
        self.assertEqual(result["realRendering"]["status"], "measured-pressure-failure-and-successful-retry")
        self.assertEqual(result["displayedFirstFrame"]["status"], "blocked")
        self.assertEqual(result["failures"]["count"], 0)
        self.assertEqual(result["residualProcesses"], [])

    def test_stress_workloads_keep_complete_raw_latency_samples(self):
        four_k = performance.run_node(performance.MEASURE_4K, {"samples": 1})
        cancellation = performance.run_node(performance.MEASURE_CANCELLATION, {"samples": 1})
        disk = performance.run_node(performance.MEASURE_DISK, {
            "samples": 1, "tmpfsBytes": 32 * 1024 * 1024,
        })

        self.assertEqual(len(four_k["rawSamples"]["renderCold"]), 1)
        self.assertEqual(len(four_k["rawSamples"]["renderHotCacheHit"]), 1)
        self.assertEqual(len(cancellation["rawSamples"]["cancelToDirectChildExit"]), 1)
        self.assertEqual(len(cancellation["rawSamples"]["cancelToCleanup"]), 1)
        self.assertEqual(len(disk["rawSamples"]["renderPressure"]), 1)
        self.assertEqual(len(disk["rawSamples"]["retryAfterCleanup"]), 1)

    def test_private_tmpfs_produces_real_enospc(self):
        script = r"""
import { statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
let errorCode = null;
try {
  await writeFile(join(input.root, "fill.bin"), Buffer.alloc(input.tmpfsBytes * 2));
} catch (error) {
  errorCode = error.code ?? null;
}
const info = await statfs(input.root, { bigint: true });
process.stdout.write(JSON.stringify({
  totalBytes: Number(info.blocks * info.bsize),
  freeBytes: Number(info.bavail * info.bsize),
  errorCode,
}));
"""
        size = 16 * 1024 * 1024
        result = performance.run_node(script, {"tmpfsBytes": size})

        self.assertEqual(result["totalBytes"], size)
        self.assertEqual(result["errorCode"], "ENOSPC")
        self.assertEqual(result["residualProcesses"], [])

    def test_4k_multilayer_renders_and_verifies_cold_hot_cache(self):
        result = performance.run_node(performance.MEASURE_4K, {"samples": 1})

        self.assertEqual(result["width"], 3840)
        self.assertEqual(result["height"], 2160)
        self.assertEqual(result["layerCount"], 4)
        self.assertEqual(result["renderCold"]["samples"], 1)
        self.assertEqual(result["renderHotCacheHit"]["samples"], 1)
        self.assertEqual(result["coldDecodedFrames"], [1])
        self.assertEqual(result["hotDecodedFrames"], [1])
        self.assertEqual(result["cache"]["hits"], 1)
        self.assertEqual(result["cache"]["misses"], 1)
        self.assertTrue(all(result["cacheHitHashMatched"]))
        self.assertTrue(all(result["cleanupVerified"]))
        self.assertEqual(result["realRendering"]["status"], "measured-and-decoded")
        self.assertEqual(result["displayedFirstFrame"]["status"], "blocked")
        self.assertEqual(result["failures"]["count"], 0)
        self.assertEqual(result["residualProcesses"], [])

    def test_cancellation_measures_child_exit_and_cleanup(self):
        result = performance.run_node(performance.MEASURE_CANCELLATION, {"samples": 2})

        self.assertEqual(result["cancelToDirectChildExit"]["samples"], 2)
        self.assertEqual(result["cancelToCleanup"]["samples"], 2)
        self.assertEqual(result["expectedCancellations"], 2)
        self.assertEqual(result["failures"]["count"], 0)
        self.assertTrue(all(result["cleanupVerified"]))
        self.assertEqual(result["realRendering"]["status"], "started-and-cancelled")
        self.assertEqual(result["displayedFirstFrame"]["status"], "blocked")
        self.assertEqual(result["residualProcesses"], [])

    def test_run_node_records_process_tree_and_temp_disk_peaks(self):
        script = r"""
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
await writeFile(join(input.root, "payload.bin"), Buffer.alloc(2 * 1024 * 1024));
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 200)"], { stdio: "ignore" });
await new Promise(resolve => child.once("close", resolve));
process.stdout.write(JSON.stringify({ ok: true }));
"""

        result = performance.run_node(script, {})

        self.assertTrue(result["ok"])
        self.assertGreater(result["memoryPeak"]["parentRssBytes"], 0)
        self.assertGreaterEqual(result["memoryPeak"]["totalRssBytes"],
                                result["memoryPeak"]["parentRssBytes"])
        self.assertGreater(result["memoryPeak"]["samples"], 0)
        self.assertGreaterEqual(result["tempDiskPeakBytes"], 2 * 1024 * 1024)
        self.assertGreater(result["tempDisk"]["samples"], 0)
        self.assertEqual(result["residualProcesses"], [])

    def test_budget_version_and_workload_coverage_are_required(self):
        budget = {
            "schemaVersion": 999, "status": "blocked",
            "reference": {"status": "frozen"}, "workloads": [],
        }
        report = {"workloads": [{"name": "4K multi-layer"}]}

        blockers = budget_blockers(report, budget)

        self.assertTrue(any("schemaVersion" in blocker for blocker in blockers))
        self.assertTrue(any("not frozen" in blocker for blocker in blockers))
        self.assertTrue(any("4K multi-layer" in blocker and "budget entry" in blocker
                            for blocker in blockers))

    def test_incomplete_evidence_cannot_pass_even_with_frozen_budget(self):
        workload = {
            "name": "4K multi-layer", "kind": "4k", "status": "measured-partial",
            "renderCold": {"samples": 0, "p50": None, "p95": None},
            "states": {"renderCold": "hot-process/cold-cache"},
            "memoryPeak": {"totalRssBytes": 0, "samples": 0},
            "tempDisk": {"samples": 0}, "tempDiskPeakBytes": None,
            "cache": {"hits": 0, "misses": 0},
            "failures": {"count": 1}, "residualProcesses": [{"pid": 123}],
            "cleanupVerified": [False],
            "realRendering": {"status": "not-measured"},
            "displayedFirstFrame": {"status": "blocked"},
        }

        blockers = performance.evidence_blockers(workload)

        for expected in ["zero samples", "memory peak", "temp-disk peak", "cache failures",
                         "unexpected failures", "residual processes", "cleanup", "displayed"]:
            self.assertTrue(any(expected in blocker for blocker in blockers),
                            (expected, blockers))

    def test_cli_fails_clearly_when_budget_file_is_missing(self):
        summary = {"samples": 1, "p50": 1.0, "p95": 1.0, "max": 1.0, "mean": 1.0}

        def fake_measurement(_script, payload):
            return {
                "frames": payload.get("frames", 1),
                "clips": payload.get("clips", 1),
                "samples": payload.get("samples", 1),
                "createProject": summary,
                "firstFramePlan": summary,
                "evaluate": summary,
                "peakRssBytes": 1024,
                "heapUsedBytes": 1024,
            }

        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "evidence.json"
            missing = Path(directory) / "missing-budget.json"
            argv = [
                "check_native_performance.py", "--output", str(output),
                "--budget", str(missing), "--samples", "1", "--stress-samples", "1",
            ]
            stdout = io.StringIO()
            with mock.patch.object(performance, "host", return_value={
                "cpus": 1, "totalMemoryBytes": 1024, "node": "test",
            }), mock.patch.object(performance, "run_node", side_effect=fake_measurement), \
                    mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(stdout):
                result = performance.main()

            self.assertEqual(result, 2)
            self.assertIn("P6-05 BLOCKED", stdout.getvalue())
            report = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(report["acceptance"]["status"], "blocked")
            self.assertTrue(any(str(missing) in blocker
                                for blocker in report["acceptance"]["blockers"]))


if __name__ == "__main__":
    unittest.main()
