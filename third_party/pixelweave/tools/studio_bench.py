"""Fixed end-to-end workloads. Includes process startup and verified PNG publication."""
import argparse
import json
from pathlib import Path
import shutil
import statistics
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def bench(exe, count):
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        shutil.copyfile(ROOT / "examples" / "dog.png", work / "dog.png")
        cases = {
            "local": {"region": [572, 0, 128, 128],
                      "operations": [{"op": "grade", "ev": -.8, "feather": 10}]},
            "full": {"operations": [{"op": "grade", "ev": -.8}]},
            "views": {"region": [572, 0, 128, 128], "view": {"maxSide": 960},
                      "operations": [{"op": "grade", "ev": -.8, "feather": 10}]},
        }
        for name, params in cases.items():
            request = {"schema": "pixelweave/0.1", "frames": [{"source": "dog.png"}], **params}
            path = work / "request.json"
            path.write_text(json.dumps(request))
            times, engine, sizes = [], [], []
            digest = None
            for iteration in range(count + 1):
                out = work / f"{name}-{iteration}"
                start = time.perf_counter()
                subprocess.run([exe, "apply", path, out], stdout=subprocess.PIPE,
                               check=True, timeout=120)
                wall = 1000*(time.perf_counter()-start)
                frame = json.loads((out / "report.json").read_text())["frames"][0]
                assert frame["audit"]["passed"] and frame["audit"]["changed"] > 0
                assert not digest or frame["sha256"] == digest
                digest = frame["sha256"]
                if iteration:
                    times.append(wall)
                    engine.append(frame["composeMs"])
                    sizes.append((out / "0.png").stat().st_size)
                shutil.rmtree(out)
            print(json.dumps(dict(case=name, runs=count, medianMs=statistics.median(times),
                                  composeMedianMs=statistics.median(engine), bytes=sizes[-1],
                                  dirtyTiles=frame["dirtyTiles"], sha256=digest,
                                  wallMs=times)), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("exe", type=Path)
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    bench(args.exe.resolve(), args.runs)
