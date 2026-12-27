"""PixelWeave v0.4.1 unified lossless single-pipeline regression test across 5 scenarios:
1. Large (>10 MiB) SVG import + 0.4 default srgb8-derived + compare-roi.png + idempotent commit --deliver-dir + --compress (.svgz) with independent audit & render pixel verification
2. Mixed UI (large flat blocks + 1px detail) PNG: Layout::hybrid outright win over rectangles & adaptive + strict 128px --order bands non-crossing XML verification
3. PixelWeave `convert --mode trace` pixel-SVG import + mesh_warp handles/pins (push + expand + strength) + 0-error audit
4. RGBA semi-transparent image: lossless alpha preservation through unified edit & audit
5. Native JPEG (.jpg) end-to-end: convert + import + edit + deliver-bundle + independent audit
"""
import base64
import json
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from direct_edit import EXE, make_png, rpc_session, run_json

SCHEMA4 = "pixelweave/direct-edit/0.4"

# Valid 32x32 baseline RGB JPEG fixture (894 bytes, pure stdlib, zero external Python deps).
SAMPLE_JPEG_B64 = (
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkI"
    "CQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQ"
    "EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAgACADAREA"
    "AhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQA"
    "AAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3"
    "ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWm"
    "p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEA"
    "AwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSEx"
    "BhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElK"
    "U1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3"
    "uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDx+w0b"
    "/Zr9RxmYb6nwmV4zY6Kw0b/Zr5TGZhvqfoeV4w6Gw0b/AGa+UxmYb6n6JleM2OisNG/2a+UxmYb6"
    "n6HleM2OUsNG/wBmv0jGZhvqfwZleM2OhsNG/wBmvlMZmG+p+h5XjNjorDRv9mvlcZmG+p+iZXjD"
    "obDRv9mvlMZmG+p+h5XjNjlbDRv9mv0jGZhvqfwXleMOhsNG/wBmvlMZmG+p+iZXjNjorDRv9mvl"
    "MZmG+p+h5XjNjobDRv8AZr5TGZhvqfomV4zY5Ww0b/Yr9IxmYb6n8F5XjNjobDRv9mvlMZmG+p+i"
    "ZXjNjobDRv8AZr5TGZhvqfoeV4w6Kw0b/Zr5TGZhvqfomV4zY//Z"
)


def assert_strict_bands_xml(svg_text: str, height: int, band_h: int = 128):
    """Verify every top-level <g> stays strictly inside one 128px band and bands progress top-to-bottom."""
    root = ET.fromstring(svg_text)
    band_groups = [el for el in list(root) if el.tag.endswith("g")]
    expected_bands = (height + band_h - 1) // band_h
    assert len(band_groups) >= expected_bands, (len(band_groups), expected_bands)
    seen_bands = []
    for gidx, grp in enumerate(band_groups):
        ys = []
        for el in grp.iter():
            tag = el.tag.rsplit("}", 1)[-1]
            if tag == "rect":
                y = float(el.attrib["y"])
                h = float(el.attrib["height"])
                ys.extend((y, y + h))
            elif tag == "path":
                d = el.attrib.get("d", "")
                tokens = re.findall(r"[A-Za-z]|[-+]?\d+(?:\.\d+)?", d)
                i = 0
                cy = 0.0
                sub_y = 0.0
                while i < len(tokens):
                    cmd = tokens[i]
                    i += 1
                    if cmd == "M":
                        cy = float(tokens[i + 1])
                        sub_y = cy
                        i += 2
                        ys.append(cy)
                    elif cmd == "m":
                        cy += float(tokens[i + 1])
                        sub_y = cy
                        i += 2
                        ys.append(cy)
                    elif cmd == "v":
                        cy += float(tokens[i])
                        i += 1
                        ys.append(cy)
                    elif cmd == "V":
                        cy = float(tokens[i])
                        i += 1
                        ys.append(cy)
                    elif cmd in ("h", "H"):
                        i += 1
                    elif cmd in ("z", "Z"):
                        cy = sub_y
                    elif cmd in ("L", "l"):
                        cy = float(tokens[i + 1]) if cmd == "L" else cy + float(tokens[i + 1])
                        i += 2
                        ys.append(cy)
        assert ys, f"empty <g> at index {gidx}"
        min_y, max_y = min(ys), max(ys)
        bidx = int(min_y // band_h)
        y_lo = bidx * band_h
        y_hi = min(height, (bidx + 1) * band_h)
        assert min_y >= y_lo - 1e-6 and max_y <= y_hi + 1e-6, (
            f"<g>[{gidx}] y-range [{min_y}, {max_y}] crossed band {bidx} [{y_lo}, {y_hi}]"
        )
        if seen_bands:
            assert bidx >= seen_bands[-1], f"band order regressed: {seen_bands} -> {bidx}"
        seen_bands.append(bidx)
    assert set(seen_bands) == set(range(expected_bands)), (seen_bands, expected_bands)


def test_scenario_a_large_svg_v04_contract_and_idempotent_bundle(w: Path):
    # 1. Verify 6-tool MCP surface (no classify) and protocol4 capability
    tools_reply = rpc_session(w, "mcp", [
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    ])[0]
    names = {t["name"] for t in tools_reply["result"]["tools"]}
    assert names == {"convert", "observe", "edit", "verify", "render", "audit"}, names

    # 2. Generate a >10 MiB pure-vector SVG (noisy 1024x1024) to exercise XML_PARSE_HUGE
    big_png = w / "big_photo.png"
    make_png(
        big_png, 1024, 1024, 2,
        lambda x, y: (
            ((x * 131 + y * 17) ^ (x >> 1)) & 255,
            ((x * 29 + y * 193) ^ (y >> 1)) & 255,
            ((x * 73 + y * 41) ^ (x + y)) & 255,
        ),
    )
    big_svg = w / "big_photo.svg"
    subprocess.run([EXE, "convert", str(big_png), "--mode", "spans", "-o", str(big_svg)],
                   check=True, timeout=60)
    assert big_svg.stat().st_size > 10 * 1024 * 1024, f"expected >10 MiB SVG, got {big_svg.stat().st_size}"

    imp = run_json(w, "import", big_svg, "--project", w / "proj_big", "--name", "proj_big")
    assert imp["docClass"] == "A"

    mask_png = w / "big_mask.png"
    make_png(mask_png, 1024, 1024, 0, lambda x, y: 255 if (100 <= x < 164 and 100 <= y < 164) else 0)
    run_json(w, "mask", mask_png, "--project", w / "proj_big", "--name", "m1")
    st = run_json(w, "show", "--project", w / "proj_big")

    # 0.4 request omitting output.precision and output.privacy -> defaults to srgb8-derived + clean
    base = {"project": "proj_big", "revision": st["revision"], "epoch": st["epoch"]}
    sel = {"bounds": [100, 100, 64, 64], "mask": "m1", "protect": "none"}
    changes = [{"kind": "adjust", "guide": {"exposureEv": 0.3, "featherPx": 2}}]
    out_spec = {"format": "svg"}

    draft_req = w / "big_draft.json"
    draft_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "draft", "requestId": "d4-1", "base": base,
        "intent": "brighten patch", "selection": sel, "changes": changes, "output": out_spec
    }))
    prev_dir = w / "big_preview"
    dres = run_json(w, "edit", draft_req, "--root", w, "--preview-dir", prev_dir)
    assert dres["schema"] == "pixelweave.direct-edit.report/0.4"
    assert dres["status"] == "drafted"
    assert (prev_dir / "compare-roi.png").is_file(), "draft must emit side-by-side compare-roi.png"
    preview_names = {p["name"] for p in dres["previews"]}
    assert "compare-roi" in preview_names, preview_names

    # Prepare + Authorize + Commit WITHOUT --deliver-dir first, then replay WITH --deliver-dir
    prep_req = w / "big_prep.json"
    prep_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p4-1", "base": base,
        "intent": "brighten patch", "selection": sel, "changes": changes,
        "candidates": 1, "output": out_spec
    }))
    pres = run_json(w, "edit", prep_req, "--root", w)
    assert pres["status"] == "prepared"
    run_json(w, "authorize", "--project", w / "proj_big", "--prepared", "p4-1",
             "--candidate", "candidate-a", "--decision-ref", "dec4", "--reason", "ok")
    st2 = run_json(w, "show", "--project", w / "proj_big")
    commit_req = w / "big_commit.json"
    commit_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c4-1",
        "base": {"project": "proj_big", "revision": st2["revision"], "epoch": st2["epoch"]},
        "preparedRequestId": "p4-1", "candidate": "candidate-a", "decisionRef": "dec4"
    }))
    c1 = run_json(w, "edit", commit_req, "--root", w)
    assert c1["status"] == "committed" and c1["publicReady"] is False

    bundle_dir = w / "big_bundle"
    c2 = run_json(w, "edit", commit_req, "--root", w, "--deliver-dir", bundle_dir)
    assert c2["status"] == "published" and c2["publicReady"] is True and "bundle" in c2
    assert (bundle_dir / "edited.svg").is_file() and (bundle_dir / "edited.png").is_file()

    # deliver-bundle --compress -> .svgz verified via independent audit + render pixel identity
    gz_dir = w / "big_bundle_gz"
    bgz = run_json(w, "deliver-bundle", "--project", w / "proj_big", "--output", gz_dir, "--compress")
    assert bgz["compressed"] is True
    assert (gz_dir / "edited.svgz").is_file() and (gz_dir / "original.svgz").is_file()
    assert (gz_dir / "edited.svgz").stat().st_size < (bundle_dir / "edited.svg").stat().st_size
    aud_ed = run_json(w, "audit", gz_dir / "edited.svgz", "--reference", gz_dir / "edited.png")
    assert aud_ed["status"] == "passed" and aud_ed["publicReady"] is True
    aud_or = run_json(w, "audit", gz_dir / "original.svgz", "--reference", gz_dir / "original.png")
    assert aud_or["status"] == "passed" and aud_or["publicReady"] is True
    rend_gz = run_json(w, "render", gz_dir / "edited.svgz", w / "big_gz_rendered.png")
    rend_svg = run_json(w, "render", bundle_dir / "edited.svg", w / "big_svg_rendered.png")
    assert rend_gz["pixels"] == rend_svg["pixels"], "edited.svgz and edited.svg must render identically"


def test_scenario_b_mixed_ui_hybrid_and_strict_bands(w: Path):
    # Mixed UI: large flat panels + 1px borders + 1px sparkline/ticks (300px tall -> 3 bands)
    ui_png = w / "mixed_ui.png"

    def ui_px(x, y):
        if 12 <= x < 244 and 12 <= y < 116:
            if x in (12, 243) or y in (12, 115):
                return (180, 188, 200)
            if y == 64 and 24 <= x < 232 and (x % 3 != 0):
                return (255, 255, 255)
            return (36, 98, 214)
        if 16 <= x < 240 and 136 <= y < 284:
            if x in (16, 239) or y in (136, 283):
                return (160, 170, 185)
            sy = 210 + int(22 * ((x * 7) % 13 - 6) / 6)
            if y == sy:
                return (220, 48, 48)
            if x % 16 == 0 and y % 2 == 0:
                return (225, 228, 234)
            return (255, 255, 255)
        return (242, 244, 248)

    make_png(ui_png, 256, 300, 2, ui_px)

    ui_svg = w / "mixed_ui_exact.svg"
    res = subprocess.run([EXE, "convert", str(ui_png), "--mode", "exact", "--verbose", "-o", str(ui_svg)],
                         capture_output=True, text=True, check=True, timeout=30)
    assert "max_error=0" in res.stdout and "changed=0" in res.stdout, res.stdout
    assert "method=hybrid" in res.stdout, f"expected hybrid to win on mixed UI, got: {res.stdout}\n{res.stderr}"
    cand_sizes = {}
    for line in res.stderr.splitlines():
        m = re.match(r"^(\w+)\s+bytes=(\d+)$", line.strip())
        if m:
            cand_sizes[m.group(1)] = int(m.group(2))
    assert "hybrid" in cand_sizes and "rectangles" in cand_sizes and "adaptive" in cand_sizes, cand_sizes
    assert cand_sizes["hybrid"] < cand_sizes["rectangles"], cand_sizes
    assert cand_sizes["hybrid"] < cand_sizes["adaptive"], cand_sizes

    ui_bands = w / "mixed_ui_bands.svg"
    res_b = subprocess.run([EXE, "convert", str(ui_png), "--mode", "exact", "--order", "bands",
                            "-o", str(ui_bands)],
                           capture_output=True, text=True, check=True, timeout=30)
    assert "max_error=0" in res_b.stdout and "changed=0" in res_b.stdout, res_b.stdout
    xml_b = ui_bands.read_text(encoding="utf-8")
    assert_strict_bands_xml(xml_b, 300, 128)
    aud = run_json(w, "audit", ui_bands, "--reference", ui_png)
    assert aud["status"] == "passed" and aud["publicReady"] is True


def test_scenario_c_traced_pixel_svg_and_handles(w: Path):
    # Convert a PNG with PixelWeave `--mode trace`, import the resulting SVG, and apply handles+pins
    art_png = w / "traced_src.png"

    def art_px(x, y):
        dx, dy = x - 64, y - 64
        r2 = dx * dx + dy * dy
        if r2 <= 38 * 38:
            if abs(dy - 14) <= 2 and abs(dx) <= 20:
                return (34, 24, 18)
            return (217, 122, 74)
        if r2 <= 42 * 42:
            return (59, 38, 24)
        return (240, 236, 228)

    make_png(art_png, 128, 128, 2, art_px)
    traced_svg = w / "pw_traced.svg"
    subprocess.run([EXE, "convert", str(art_png), "--mode", "trace", "--colors", "8", "-o", str(traced_svg)],
                   check=True, timeout=30)

    imp = run_json(w, "import", traced_svg, "--project", w / "proj_traced", "--name", "proj_traced")
    assert imp["docClass"] == "A"

    mask_png = w / "traced_mask.png"
    make_png(mask_png, 128, 128, 0, lambda x, y: 255 if (24 <= x < 104 and 44 <= y < 104) else 0)
    run_json(w, "mask", mask_png, "--project", w / "proj_traced", "--name", "m")
    st = run_json(w, "show", "--project", w / "proj_traced")

    base = {"project": "proj_traced", "revision": st["revision"], "epoch": st["epoch"]}
    sel = {"bounds": [24, 44, 80, 60], "mask": "m", "protect": "none"}
    changes = [{
        "kind": "mesh_warp",
        "guide": {
            "mode": "handles",
            "cols": 20, "rows": 16,
            "pins": [{"at": [36, 54], "radius": 14}, {"at": [92, 54], "radius": 14}],
            "handles": [
                {"at": [64, 78], "delta": [0, 6], "radius": 20, "mode": "push", "strength": 1.0},
                {"at": [64, 68], "radius": 14, "mode": "expand", "strength": 0.12},
            ],
            "featherPx": 3,
        },
    }]
    prep_req = w / "traced_prep.json"
    prep_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-traced", "base": base,
        "intent": "deform traced shape via handles", "selection": sel, "changes": changes,
        "candidates": 1, "output": {"format": "svg"},
    }))
    pres = run_json(w, "edit", prep_req, "--root", w)
    assert pres["candidates"][0]["changedPixels"] > 100
    run_json(w, "authorize", "--project", w / "proj_traced", "--prepared", "p-traced",
             "--candidate", "candidate-a", "--decision-ref", "d-traced", "--reason", "ok")
    st2 = run_json(w, "show", "--project", w / "proj_traced")
    commit_req = w / "traced_commit.json"
    commit_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-traced",
        "base": {"project": "proj_traced", "revision": st2["revision"], "epoch": st2["epoch"]},
        "preparedRequestId": "p-traced", "candidate": "candidate-a", "decisionRef": "d-traced",
    }))
    bdir = w / "traced_bundle"
    cres = run_json(w, "edit", commit_req, "--root", w, "--deliver-dir", bdir)
    assert cres["status"] == "published"
    aud = run_json(w, "audit", bdir / "edited.svg", "--reference", bdir / "edited.png")
    assert aud["status"] == "passed" and aud["publicReady"] is True


def test_scenario_d_rgba_semitransparent_lossless(w: Path):
    rgba_png = w / "semi.png"
    make_png(rgba_png, 64, 64, 6, lambda x, y: (40 + x * 2, 120, 200, (x * 4) & 255))
    imp = run_json(w, "import", rgba_png, "--project", w / "proj_rgba", "--name", "proj_rgba")
    assert imp["docClass"] == "A"
    mask_png = w / "rgba_mask.png"
    make_png(mask_png, 64, 64, 0, lambda x, y: 255 if (20 <= x < 44 and 20 <= y < 44) else 0)
    run_json(w, "mask", mask_png, "--project", w / "proj_rgba", "--name", "m")
    st = run_json(w, "show", "--project", w / "proj_rgba")

    base = {"project": "proj_rgba", "revision": st["revision"], "epoch": st["epoch"]}
    sel = {"bounds": [20, 20, 24, 24], "mask": "m", "protect": "none"}
    changes = [{"kind": "adjust", "guide": {"exposureEv": 0.2, "lockAlpha": True}}]
    prep_req = w / "rgba_prep.json"
    prep_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-rgba", "base": base,
        "intent": "brighten preserving alpha", "selection": sel, "changes": changes,
        "candidates": 1, "output": {"format": "svg", "precision": "srgb8-exact"},
    }))
    run_json(w, "edit", prep_req, "--root", w)
    run_json(w, "authorize", "--project", w / "proj_rgba", "--prepared", "p-rgba",
             "--candidate", "candidate-a", "--decision-ref", "d-rgba", "--reason", "ok")
    st2 = run_json(w, "show", "--project", w / "proj_rgba")
    commit_req = w / "rgba_commit.json"
    commit_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-rgba",
        "base": {"project": "proj_rgba", "revision": st2["revision"], "epoch": st2["epoch"]},
        "preparedRequestId": "p-rgba", "candidate": "candidate-a", "decisionRef": "d-rgba",
    }))
    bdir = w / "rgba_bundle"
    cres = run_json(w, "edit", commit_req, "--root", w, "--deliver-dir", bdir)
    assert cres["status"] == "published"
    aud = run_json(w, "audit", bdir / "edited.svg", "--reference", bdir / "edited.png")
    assert aud["status"] == "passed" and aud["publicReady"] is True


def test_scenario_e_native_jpeg_end_to_end(w: Path):
    jpg_path = w / "photo.jpg"
    jpg_path.write_bytes(base64.b64decode(SAMPLE_JPEG_B64))

    # 1. Direct CLI convert JPG -> lossless SVG
    jpg_svg = w / "photo_exact.svg"
    res = subprocess.run([EXE, "convert", str(jpg_path), "--mode", "exact", "-o", str(jpg_svg)],
                         capture_output=True, text=True, check=True, timeout=30)
    assert "max_error=0" in res.stdout and "changed=0" in res.stdout, res.stdout
    aud0 = run_json(w, "audit", jpg_svg, "--reference", jpg_path)
    assert aud0["status"] == "passed" and aud0["publicReady"] is True

    # 2. Import JPG -> mask -> edit -> commit --deliver-dir -> deliver-bundle --compress -> audit
    imp = run_json(w, "import", jpg_path, "--project", w / "proj_jpg", "--name", "proj_jpg")
    assert imp["docClass"] == "A" and imp["width"] == 32 and imp["height"] == 32
    mask_png = w / "jpg_mask.png"
    make_png(mask_png, 32, 32, 0, lambda x, y: 255 if (8 <= x < 24 and 8 <= y < 24) else 0)
    run_json(w, "mask", mask_png, "--project", w / "proj_jpg", "--name", "m")
    st = run_json(w, "show", "--project", w / "proj_jpg")

    prep_req = w / "jpg_prep.json"
    prep_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-jpg",
        "base": {"project": "proj_jpg", "revision": st["revision"], "epoch": st["epoch"]},
        "intent": "adjust JPEG center patch",
        "selection": {"bounds": [8, 8, 16, 16], "mask": "m", "protect": "none"},
        "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.25, "featherPx": 1.0}}],
        "candidates": 1,
        "output": {"format": "svg", "precision": "srgb8-exact"},
    }))
    pres = run_json(w, "edit", prep_req, "--root", w)
    assert pres["status"] == "prepared" and pres["candidates"][0]["changedPixels"] > 0
    run_json(w, "authorize", "--project", w / "proj_jpg", "--prepared", "p-jpg",
             "--candidate", "candidate-a", "--decision-ref", "d-jpg", "--reason", "ok")
    st2 = run_json(w, "show", "--project", w / "proj_jpg")
    commit_req = w / "jpg_commit.json"
    commit_req.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-jpg",
        "base": {"project": "proj_jpg", "revision": st2["revision"], "epoch": st2["epoch"]},
        "preparedRequestId": "p-jpg", "candidate": "candidate-a", "decisionRef": "d-jpg",
    }))
    bdir = w / "jpg_bundle"
    cres = run_json(w, "edit", commit_req, "--root", w, "--deliver-dir", bdir)
    assert cres["status"] == "published" and cres["publicReady"] is True
    for fname in ("original.png", "original.svg", "edited.svg", "edited.png"):
        assert (bdir / fname).is_file(), fname
    aud_ed = run_json(w, "audit", bdir / "edited.svg", "--reference", bdir / "edited.png")
    aud_or = run_json(w, "audit", bdir / "original.svg", "--reference", bdir / "original.png")
    assert aud_ed["status"] == "passed" and aud_or["status"] == "passed"

    gz_dir = w / "jpg_bundle_gz"
    bgz = run_json(w, "deliver-bundle", "--project", w / "proj_jpg", "--output", gz_dir, "--compress")
    assert bgz["compressed"] is True
    aud_gz = run_json(w, "audit", gz_dir / "edited.svgz", "--reference", gz_dir / "edited.png")
    assert aud_gz["status"] == "passed"


def main():
    with tempfile.TemporaryDirectory(prefix="pw-v041-unified-") as td:
        w = Path(td)
        test_scenario_a_large_svg_v04_contract_and_idempotent_bundle(w)
        test_scenario_b_mixed_ui_hybrid_and_strict_bands(w)
        test_scenario_c_traced_pixel_svg_and_handles(w)
        test_scenario_d_rgba_semitransparent_lossless(w)
        test_scenario_e_native_jpeg_end_to_end(w)
        print("unified_v04: ALL 5 SCENARIOS PASSED")


if __name__ == "__main__":
    main()
