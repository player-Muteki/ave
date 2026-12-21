"""Rebuild the cat and Labrador examples with a native trimap or optional ViTMatte weights."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from hashlib import sha256
from pathlib import Path

tools = Path(__file__).resolve().parent
examples = tools.parent / "examples"


def run(exe, folder, action, name, spec):
    request = folder / f"{name}.json"
    request.write_text(json.dumps({"schema": "pixelweave/0.1", **spec}, indent=2) + "\n")
    result = subprocess.check_output([exe, action, request, folder / name], timeout=600)
    response = json.loads(result)
    info = (folder / name / "report.json").read_bytes()
    if sha256(info).hexdigest() != response["reportSha256"]:
        raise ValueError("report digest mismatch")
    report = json.loads(info)
    if report["status"] == "review":
        raise ValueError(f"{name} needs review: {report['frames'][0]}")
    shutil.copyfile(folder / name / "replay.json", folder / f"{name}-pinned.json")
    return report["frames"][0]


def labels(exe, folder, name):
    src = f"{name}-trimap.svg"
    for file in (src, f"{name}.png"):
        shutil.copyfile(examples / file, folder / file)
    stamp = f"labels-{name}"
    frame = run(
        exe, folder, "observe", stamp, {"frames": [{"source": src}], "view": {"maxSide": 1254}}
    )
    view = frame["views"]["source"]
    if (view["width"], view["height"]) != (1254, 1254):
        raise ValueError("trimap render was scaled")
    shutil.copyfile(folder / stamp / view["file"], folder / f"{name}-labels.png")


def predict(args, folder):
    pairs = [
        folder / file for name in ("cat", "dog") for file in (f"{name}.png", f"{name}-labels.png")
    ]
    model = folder / "predictions"
    response = json.loads(
        subprocess.check_output(
            [
                sys.executable,
                tools / "vitmatte.py",
                args.weights,
                model,
                *pairs,
                "--device",
                args.device,
                "--passes",
                "4",
            ],
            timeout=3600,
        )
    )
    report = (model / "report.json").read_bytes()
    if sha256(report).hexdigest() != response["reportSha256"]:
        raise ValueError("prediction report digest mismatch")
    for i, name in enumerate(("cat", "dog")):
        row = json.loads(report)["frames"][i]
        files = (pairs[i * 2], pairs[i * 2 + 1], model / f"{i}.npy")
        for path, key in zip(files, ("sourceSha256", "trimapSha256", "sha256"), strict=True):
            if sha256(path.read_bytes()).hexdigest() != row[key]:
                raise ValueError("prediction binding mismatch")
        shutil.copyfile(files[2], folder / f"{name}.npy")


def render(exe, folder, name, title, detail, grade, view):
    source = f"{name}.png"
    spec = (
        {"alpha": f"{name}.npy"}
        if (folder / f"{name}.npy").exists()
        else {"trimap": f"{name}-trimap.svg"}
    )
    rules = {"holdout": spec, "lockAlpha": True}
    if name == "cat":
        rules["region"] = [195, 0, 1059, 953]
    canvas = {"svg": '<svg xmlns="http://www.w3.org/2000/svg" width="1254" height="1254"/>'}
    cut = f"{name}-cutout"
    run(
        exe,
        folder,
        "apply",
        cut,
        {
            "frames": [{"source": canvas}],
            "operations": [{"op": "over", "layer": source, "extract": spec}],
        },
    )
    shutil.copyfile(folder / cut / "0.png", folder / f"{cut}.png")
    frame = run(
        exe,
        folder,
        "apply",
        title,
        {
            **rules,
            "frames": [{"source": source}],
            "operations": [{"op": "grade", **grade}],
            "view": {"maxSide": 760, "showGate": True},
        },
    )
    output = f"{title}.png"
    shutil.copyfile(folder / title / "0.png", folder / output)
    if sha256((folder / output).read_bytes()).hexdigest() != frame["sha256"]:
        raise ValueError("candidate digest mismatch")
    checked = run(
        exe,
        folder,
        "verify",
        detail,
        {**rules, "frames": [{"source": source, "candidate": output}], "view": view},
    )
    if frame["audit"] != checked["audit"]:
        raise ValueError("independent verify disagrees")
    print(title, frame["audit"]["changed"], "changes", frame["audit"]["outsideChanged"], "outside")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--weights", type=Path, help="path to pinned ViTMatte files")
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    args = parser.parse_args()
    if os.path.lexists(args.output):
        parser.error("provide a fresh directory name")
    with tempfile.TemporaryDirectory(dir=args.output.parent, prefix=".portraits-") as tmp:
        folder = Path(tmp)
        for name in ("cat", "dog"):
            labels(args.exe, folder, name)
        if args.weights:
            predict(args, folder)
        shutil.copyfile(examples / "cat-wall.svg", folder / "cat-wall.svg")
        render(
            args.exe,
            folder,
            "cat",
            "teal",
            "whiskers",
            {"mask": "cat-wall.svg", "feather": 2, "gain": [0.095, 0.53, 1.32], "ev": -0.42},
            {"crop": [380, 214, 524, 235], "zoom": 2, "diffGain": 4},
        )
        render(
            args.exe,
            folder,
            "dog",
            "autumn",
            "paws",
            {"gain": [1.68, 0.73, 0.38], "ev": -0.13},
            {"crop": [645, 970, 145, 121], "zoom": 5},
        )
        command = [sys.executable, tools / "proof.py", folder / "proof.html"]
        for label, key in (
            ("暹罗猫", "teal"),
            ("胡须", "whiskers"),
            ("拉布拉多", "autumn"),
            ("爪边", "paws"),
        ):
            command.extend(["--report", label, folder / key])
        subprocess.run(command, check=True, timeout=120)
        if os.path.lexists(args.output):
            raise FileExistsError(args.output)
        folder.rename(args.output)


if __name__ == "__main__":
    main()
