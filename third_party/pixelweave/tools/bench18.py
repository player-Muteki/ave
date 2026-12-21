"""Measure one 1.8 CLI workload per process. All writes go to a disposable copy."""
import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time


def require(ok, detail):
    if not ok:
        raise RuntimeError(detail)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def peak_mib():
    try:
        import resource
    except ImportError:
        return None
    rss = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    return round(rss / (1048576 if sys.platform == "darwin" else 1024), 2)


def large_fixture(exe, root):
    from selfcheck import fixture

    root.mkdir(mode=0o700)
    op = fixture(root, size=4096, side=512)
    op["variants"] = 3
    base = subprocess.check_output([exe, "project", "import", "source.png", "--project", "demo"],
                                   cwd=root, timeout=60)
    subprocess.run([exe, "project", "asset", "edit.png", "--name", "edit", "--project", "demo"],
                   cwd=root, check=True, stdout=subprocess.DEVNULL, timeout=60)
    spec = dict(schema="pixelweave/0.2-draft.2", project="demo", revision=json.loads(base)["revision"],
                mask="edit", lockAlpha=True, operations=[op], threads=8,
                diagnostics=dict(budgetMs=60000))
    (root / "repair.json").write_text(json.dumps(spec, indent=2), encoding="ascii")


def prepare(args, root):
    if args.case == "export":
        shutil.copyfile(args.input, root / "master.png")
        return ["export", "master.png", "--output", "final.svg"], digest(root / "master.png")
    job = json.loads(args.input.read_bytes())
    project = job["project"]
    require(project.isascii() and project.replace("-", "").replace("_", "").isalnum(),
            "expected a simple project name")
    src = args.input.parent / project
    require(not src.is_symlink() and all(not p.is_symlink() for p in src.rglob("*")),
            "use a standalone project without links")
    shutil.copytree(src, root / project)
    if args.case == "observe":
        job = {key: job[key] for key in ("schema", "project", "revision")}
        job["view"] = {"crop": [*args.origin, 512, 512], "grid": 64}
    else:
        job["threads"] = 8
        require(all(op.get("quality", "final") == "final" for op in job["operations"]),
                "production benchmark requires final quality")
    spec = root / "request.json"
    spec.write_text(json.dumps(job, sort_keys=True), encoding="ascii")
    return [args.case, "--protocol", "0.2-draft.2", spec.name, "output"], digest(spec)


def validate(case, result, root):
    if case == "export":
        audit = result["deliveryAudit"]
        require(result["publicReady"] and audit["status"] == "passed" and
                audit["changedPixels"] == audit["overdrawPixels"] == audit["missingPixels"] == 0
                and digest(root / "final.svg") == audit["sha256"], audit)
        return audit
    out = root / "output"
    require(not result["publicReady"] and json.loads((out / "report.json").read_bytes()) == result,
            "inconsistent project report")
    if case == "observe":
        images = sorted(out.glob("*.png"))
        require(result["status"] == "observed" and images, "missing preview")
        return {"images": [digest(p) for p in images], "pixels": result["pixels"]}
    choices = result["candidates"]
    require(result["requested"] == len(choices) == 3, "expected three distinct candidates")
    for c in choices:
        d = c["diagnostics"]
        require(c["quality"] == "final" and not d["budgetExceeded"] and len(d["checks"]) == 4
                and c["pixelAudit"]["passed"] and c["sourceAudit"]["status"] == "passed"
                and digest(out / c["file"]) == c["sha256"] and c["sources"],
                "incomplete repair or verification")
        for i, key in enumerate(c["sources"], 1):
            name = Path(c["file"]).stem + f"-sources-{i}.png"
            require(digest(out / name) == key, "source map changed")
    return {"candidates": [c["pixels"] for c in choices],
            "sources": [c["sources"] for c in choices],
            "allowedPixels": choices[0]["pixelAudit"]["allowedPixels"]}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("exe", type=Path)
    ap.add_argument("case", choices=["observe", "apply", "export", "generate-4k"])
    ap.add_argument("input", type=Path, help="project request JSON, PNG for export or new fixture folder")
    ap.add_argument("--origin", nargs=2, type=int, default=[0, 0], metavar=("X", "Y"))
    ap.add_argument("--runs", type=int, default=31)
    args = ap.parse_args()
    if args.runs < 1:
        ap.error("--runs must be positive")
    exe = args.exe.resolve(strict=True)
    if args.case == "generate-4k":
        large_fixture(exe, args.input)
        return
    version = subprocess.check_output([exe, "--version"], text=True, timeout=10).strip()
    samples = []
    with tempfile.TemporaryDirectory(prefix="pixelweave-bench-") as tmp:
        root = Path(tmp)
        cmd, key = prepare(args, root)
        for i in range(args.runs + 1):
            start = time.perf_counter_ns()
            proc = subprocess.run([exe, *cmd], cwd=root, capture_output=True, timeout=300)
            elapsed = round((time.perf_counter_ns() - start) / 1e6, 3)
            require(proc.returncode == 0, proc.stderr.decode(errors="replace"))
            facts = validate(args.case, json.loads(proc.stdout), root)
            if i:
                require(facts == reference, f"replay mismatch on run {i}")
                samples.append(elapsed)
            else:
                reference = facts
            if args.case == "export":
                (root / "final.svg").unlink()
            else:
                shutil.rmtree(root / "output")
            print(f"{args.case} {i}/{args.runs} {elapsed} ms", file=sys.stderr, flush=True)
    print(json.dumps(dict(case=args.case, version=version, binarySha256=digest(exe),
                          inputSha256=key, system=platform.platform(), runs=len(samples),
                          p50Ms=statistics.median(samples),
                          p95Ms=sorted(samples)[math.ceil(.95 * len(samples)) - 1],
                          peakMiB=peak_mib(), samplesMs=samples, result=reference), indent=2))


if __name__ == "__main__":
    main()
