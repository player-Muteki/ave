"""G07 Real-browser progressive loading test (negative control vs 0.1.9 direct-edit single-cover)."""
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zlib

EXE = Path(sys.argv[1]).resolve()
REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "tools"))
import progressive_browser_test as pbt  # noqa: E402


def make_png(path: Path, w: int, h: int, color_type: int, pixel_fn):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            v = pixel_fn(x, y)
            if color_type == 0:
                raw.append(v)
            else:
                raw.extend(v)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, color_type, 0, 0, 0)
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw)))
        + chunk(b"IEND", b"")
    )


def main():
    if not pbt.find_browser():
        print("progressive: skipped (no Chrome/Edge binary found)")
        return

    with tempfile.TemporaryDirectory(prefix="pw-prog-") as tmp:
        work = Path(tmp)
        w, h = 128, 128
        old_rgb = (34, 119, 153)
        new_rgb = (255, 68, 34)
        # Create a 128x128 base with subtle texture so the SVG has many path segments for progressive pausing.
        def base_fn(x, y):
            if 20 <= x < 68 and 20 <= y < 68:
                return old_rgb
            return (34 + ((x // 8) % 3) * 10, 119, 153)

        def new_fn(x, y):
            if 20 <= x < 68 and 20 <= y < 68:
                return new_rgb
            return base_fn(x, y)

        base_png = work / "base.png"
        make_png(base_png, w, h, 2, base_fn)
        base_svg = work / "base.svg"
        subprocess.run([EXE, "export", str(base_png), "--profile", "flat-exact", "--output", str(base_svg)],
                       check=True, timeout=30)

        # 1. Negative control: legacy stacked --overlay SVG (still has old_rgb drawn BEFORE new_rgb!)
        art_svg = work / "art.svg"
        art_svg.write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128">'
            '<rect x="20" y="20" width="48" height="48" fill="#ff4422"/></svg>'
        )
        legacy_svg = work / "legacy.svg"
        subprocess.run(
            [EXE, "edit", str(base_svg), "--overlay", str(art_svg), "--region", "20", "20", "48", "48", str(legacy_svg)],
            check=True,
            timeout=30,
        )

        # 2. Positive 0.1.9 direct-edit single-cover SVG
        mask_png = work / "m.png"
        make_png(mask_png, w, h, 0, lambda x, y: 255 if (20 <= x < 68 and 20 <= y < 68) else 0)
        (work / "g.json").write_text(json.dumps({"color": list(new_rgb)}))
        subprocess.run([EXE, "direct", "import", str(base_svg), "--project", str(work / "p"), "--name", "p"], check=True)
        subprocess.run([EXE, "direct", "mask", str(mask_png), "--project", str(work / "p"), "--name", "m"], check=True)
        subprocess.run([EXE, "direct", "guide", str(work / "g.json"), "--project", str(work / "p"), "--name", "g"], check=True)
        ep = json.loads(subprocess.check_output([EXE, "direct", "show", "--project", str(work / "p")], text=True))["epoch"]
        (work / "prep.json").write_text(json.dumps({
            "schema": "pixelweave/direct-edit/0.1-draft.1",
            "phase": "prepare",
            "requestId": "prog-p1",
            "base": {"project": "p", "revision": "r01", "epoch": ep},
            "intent": "Direct replace block for progressive browser test",
            "selection": {"bounds": [20, 20, 48, 48], "mask": "m", "protect": "none"},
            "changes": [{"kind": "recolor", "guide": "g"}],
            "candidates": 1,
            "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
        }))
        subprocess.run([EXE, "edit", str(work / "prep.json"), "--root", str(work)], check=True)
        subprocess.run([EXE, "direct", "authorize", "--project", str(work / "p"),
                        "--prepared", "prog-p1", "--candidate", "candidate-a",
                        "--decision-ref", "prog-d1", "--reason", "g07"], check=True)
        (work / "commit.json").write_text(json.dumps({
            "schema": "pixelweave/direct-edit/0.1-draft.1",
            "phase": "commit",
            "requestId": "prog-c1",
            "base": {"project": "p", "revision": "r01", "epoch": ep},
            "preparedRequestId": "prog-p1",
            "candidate": "candidate-a",
            "decisionRef": "prog-d1",
        }))
        clean_svg = work / "clean.svg"
        subprocess.run([EXE, "edit", str(work / "commit.json"), "--root", str(work), "--deliver", str(clean_svg)], check=True)

        report = pbt.run_progressive_suite(legacy_svg, clean_svg, base_fn, new_fn, w, h, random_cuts=15)
        print(json.dumps(report, indent=2))
        assert report["passed"] is True, report
        assert report["negativeControl"]["detectorCalibrated"] is True, report
        assert report["positiveProgressive"]["oldExposedFrames"] == 0
        for fmt_name, st in report["settled"].items():
            assert st["stable"] is True and st["mismatchedPixels"] == 0, (fmt_name, st)
        print("progressive: G07 real-browser progressive loading & settled-frame check passed")


if __name__ == "__main__":
    main()
