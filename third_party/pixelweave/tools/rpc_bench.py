"""Measure local CLI vs stdio with identical on-disk requests, inputs and evidence."""

import argparse
import json
import shutil
import statistics
import subprocess
import tempfile
import time
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def worker(exe, folder, mib):
    proc = subprocess.Popen(
        [exe, "serve", "--stdio", "--root", folder, "--cache-mib", str(mib)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    with proc:

        def call(method, params):
            data = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
            proc.stdin.write(json.dumps(data) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError("unexpected EOF from worker")
            response = json.loads(line)
            if "error" in response:
                raise RuntimeError(response)
            return response["result"]

        try:
            assert call("capabilities", {})["protocol"] == "pixelweave/0.1"
            yield call
            proc.stdin.close()
            assert proc.wait(timeout=10) == 0
        finally:
            if proc.poll() is None:
                proc.kill()


def bench(exe, count):
    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        for animal in ("dog", "cat"):
            shutil.copyfile(ROOT / "examples" / f"{animal}.png", folder / f"{animal}.png")
        for action, spec in (
            (
                "observe",
                {
                    "frames": [{"source": "dog.png"}],
                    "view": {"crop": [565, 475, 96, 96], "zoom": 2},
                },
            ),
            ("verify", {"frames": [{"source": "dog.png", "candidate": "cat.png"}]}),
        ):
            path = folder / "job.json"
            path.write_text(json.dumps({"schema": "pixelweave/0.1", **spec}))
            signature = set()
            with worker(exe, folder, 0) as uncached, worker(exe, folder, 192) as warm:
                cases = [("cli", None), ("stdio-0", uncached), ("stdio-192", warm)]
                times = {key: [] for key, _ in cases}
                for index in range(count + 1):
                    # Rotate visit order to reduce noise from background CPU load.
                    cases = cases[1:] + cases[:1]
                    for name, fn in cases:
                        out = folder / f"{action}-{name}-{index}"
                        start = time.perf_counter()
                        if fn:
                            summary = fn(action, {"requestFile": path.name, "output": out.name})
                        else:
                            summary = json.loads(
                                subprocess.check_output([exe, action, path, out], timeout=120)
                            )
                        ms = 1000 * (time.perf_counter() - start)
                        raw = (out / "report.json").read_bytes()
                        assert sha256(raw).hexdigest() == summary["reportSha256"]
                        report = json.loads(raw)
                        assert report["status"] in ("observed", "passed")
                        for frame in report["frames"]:
                            del frame["frameMs"]
                        del report["elapsedMs"]
                        signature.add(json.dumps(report, sort_keys=True))
                        assert len(signature) == 1
                        if index:
                            times[name].append(ms)
                        shutil.rmtree(out)
                stats = warm("cache.stats", {})
                assert stats["hits"] == count * (1 if action == "observe" else 2)
                assert uncached("cache.stats", {})["hits"] == 0
                print(
                    json.dumps(
                        {
                            "action": action,
                            "runs": count,
                            "medianMs": {
                                key: round(statistics.median(values), 3)
                                for key, values in times.items()
                            },
                            "cache": stats,
                        }
                    ),
                    flush=True,
                )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--runs", type=int, default=15)
    opts = parser.parse_args()
    if opts.runs < 1:
        parser.error("--runs must be positive")
    bench(opts.exe.resolve(), opts.runs)
