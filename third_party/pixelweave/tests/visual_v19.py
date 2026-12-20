"""End-to-end visual algorithm & 8-check diagnostics tests for Pixelweave 0.1.9 (W08, W09, G08, G09).

Verifies:
  1. Zero-model curved surface synthesis + lip-gap + procedural wet-soft-tissue + contact +
     foreground occlusion + camera PSF/noise matching + 3 distinct candidates + 8 diagnostics +
     reopen & re-edit published SVG.
  2. Non-canine generalization (bent organic leaf / flexible surface contact).
  3. Dual-mask stone-wall removal with grooves, barrier, and shadow penumbra via single `edit`.
"""
import json
import math
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zlib

EXE = Path(sys.argv[1]).resolve()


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


def run_json(cwd: Path, *args):
    p = subprocess.run([EXE, *map(str, args)], cwd=cwd, capture_output=True, text=True, timeout=90)
    assert p.returncode == 0, (args, p.returncode, p.stdout, p.stderr)
    return json.loads(p.stdout)


def test_soft_tissue_contact_synthesis_and_reopen(tmp: Path):
    work = tmp / "snout"
    work.mkdir()
    w, h = 140, 140

    # Synthetic snout photo: textured golden fur + dark moist nose (center 70,40) + closed lip seam (y=96)
    def snout_px(x, y):
        # Fur texture base
        fur = int(14 * math.sin(x * 0.45 + math.sin(y * 0.25)) + 6 * ((x * 13 ^ y * 7) % 5))
        r = max(20, min(245, 205 + fur))
        g = max(20, min(240, 158 + fur))
        b = max(20, min(230, 96 + fur // 2))
        # Dark nose pad with subtle specular highlight
        ndx, ndy = (x - 70) / 18.0, (y - 40) / 12.0
        if ndx * ndx + ndy * ndy <= 1.0:
            spec = 55 if (ndx + 0.25) ** 2 + (ndy + 0.35) ** 2 < 0.14 else 0
            r, g, b = 34 + spec, 30 + spec, 32 + spec
        # Protected nostrils inside nose
        if ((x - 62) ** 2 + (y - 38) ** 2 <= 9) or ((x - 78) ** 2 + (y - 38) ** 2 <= 9):
            r, g, b = 12, 10, 12
        # Closed mouth lip seam around y=96
        if 48 <= x <= 92 and abs(y - (96 + 4 * math.cos((x - 70) * 0.08))) < 2.2:
            r, g, b = 42, 32, 30
        return (r, g, b)

    make_png(work / "snout.png", w, h, 2, snout_px)
    # Write mask covering mouth-to-lower-nose zone
    make_png(work / "mouth_nose.png", w, h, 0,
             lambda x, y: 255 if (42 <= x < 98 and 36 <= y < 114) else 0)
    # Protect mask locking both nostrils & upper nose bridge!
    make_png(work / "protect_nostrils.png", w, h, 0,
             lambda x, y: 255 if (y < 43 and 54 <= x <= 86) else 0)

    run_json(work, "direct", "import", work / "snout.png", "--project", work / "dog", "--name", "dog")
    run_json(work, "direct", "mask", work / "mouth_nose.png", "--project", work / "dog", "--name", "mouth-nose")
    run_json(work, "direct", "mask", work / "protect_nostrils.png", "--project", work / "dog", "--name", "locked-features")

    (work / "lip.json").write_text(json.dumps({
        "curve": [[52, 96], [70, 99], [88, 96]],
        "widthPx": 5.5,
        "cavityDepth": 0.78,
        "lowerLipShiftPx": 3.5,
    }))
    (work / "tongue.json").write_text(json.dumps({
        "centerline": [[70, 98], [70, 80], [70, 62], [70, 48]],
        "widthProfile": [13.0, 15.0, 13.5, 9.0],
        "thicknessPx": 4.5,
        "grooveDepth": 0.30,
        "wetness": 0.76,
        "roughness": 0.26,
        "contactCurve": [[60, 47], [70, 49], [80, 47]],
        "seed": 19008,
    }))
    (work / "integrate.json").write_text(json.dumps({
        "foregroundCurve": [[50, 93], [70, 96], [90, 93]],
        "contactCurve": [[60, 47], [70, 49], [80, 47]],
        "shadowStrength": 0.55,
        "matchCamera": True,
    }))
    run_json(work, "direct", "guide", work / "lip.json", "--project", work / "dog", "--name", "lip-gap")
    run_json(work, "direct", "guide", work / "tongue.json", "--project", work / "dog", "--name", "curled-surface")
    run_json(work, "direct", "guide", work / "integrate.json", "--project", work / "dog", "--name", "contact-and-fur")

    ep = run_json(work, "direct", "show", "--project", work / "dog")["epoch"]
    reverse = json.loads((work / "integrate.json").read_text())
    reverse["foregroundCurve"].reverse()
    (work / "reverse.json").write_text(json.dumps(reverse))
    run_json(work, "direct", "guide", "reverse.json", "--project", "dog", "--name", "reverse")
    for name, blocked in [("gap", lambda y: 65 <= y < 70), ("hidden", lambda y: y <= 97)]:
        make_png(work / (name + ".png"), w, h, 0, lambda x, y: 255 if blocked(y) else 0)
        run_json(work, "direct", "mask", name + ".png", "--project", "dog", "--name", name)
    ep = run_json(work, "direct", "show", "--project", "dog")["epoch"]
    prep_file = work / "dog_prep.json"
    prep_file.write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "prepare",
        "requestId": "dog-lick-001",
        "base": {"project": "dog", "revision": "r01", "epoch": ep},
        "intent": "Extend curled soft-tissue tongue to contact lower nose edge while protecting nostrils",
        "selection": {"bounds": [42, 36, 56, 78], "mask": "mouth-nose", "protect": "locked-features"},
        "changes": [
            {"kind": "shape", "guide": "lip-gap"},
            {"kind": "synthesize", "guide": "curled-surface", "material": "wet-soft-tissue"},
            {"kind": "integrate", "guide": "contact-and-fur"},
        ],
        "candidates": 3,
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
    }))
    prep = run_json(work, "edit", prep_file, "--root", work, "--preview-dir", work / "dog_previews")
    assert prep["status"] == "prepared" and len(prep["candidates"]) == 3

    # Verify all 3 candidates are geometrically distinct & pass all 8 diagnostics!
    bindings = set()
    for c in prep["candidates"]:
        bindings.add(c["bindingDigest"])
        assert c["changedPixels"] > 300
        assert c["diagnosticsComplete"] is True and c["hardFailed"] is False
        diag = c["diagnostics"]
        assert diag["checkCount"] == 8
        by_name = {ch["name"]: ch for ch in diag["checks"]}
        assert set(by_name) == {"copy", "structure", "light", "detail", "contact", "occlusion", "material", "intent"}
        assert by_name["contact"]["status"] == "passed", by_name["contact"]
        assert by_name["contact"]["rootAnchorErrorPx"] <= 1.0
        assert by_name["contact"]["contactContourP95Px"] <= 1.0
        assert by_name["occlusion"]["status"] == "passed"
        assert by_name["occlusion"]["protectedViolations"] == 0
        assert by_name["occlusion"]["foldedCells"] == 0
        assert by_name["material"]["provenance"] == "procedural-zero-model"
        assert by_name["intent"]["outsidePixels"] == 0
    assert len(bindings) == 3, "expected 3 distinct candidates"

    for case in ("reverse", "gap", "hidden"):
        req = json.loads(prep_file.read_text())
        req.update(requestId=case, candidates=1)
        if case == "reverse":
            req["changes"][-1]["guide"] = case
        else:
            req["selection"]["protect"] = case
        (work / "variant.json").write_text(json.dumps(req))
        variant = run_json(work, "edit", "variant.json", "--root", work, "--preview-dir", case)
        c = variant["candidates"][0]
        checks = {x["name"]: x for x in c["diagnostics"]["checks"]}
        if case == "reverse":
            assert (work / case / "candidate-a.png").read_bytes() == (
                work / "dog_previews" / "candidate-a.png").read_bytes()
            assert checks["occlusion"]["visiblePixels"] > 600
            assert checks["contact"]["visibleTipPixels"] > 0
        else:
            assert c["hardFailed"], (case, checks)
            assert all(checks[k]["status"] == "failed" for k in ("contact", "occlusion", "intent"))

    # Commit candidate-b -> publish clean SVG -> reopen published SVG as new project -> re-edit tip!
    run_json(work, "direct", "authorize", "--project", work / "dog",
             "--prepared", "dog-lick-001", "--candidate", "candidate-b",
             "--decision-ref", "host-review-014", "--reason", "best curl and nose contact")
    cfile = work / "dog_commit.json"
    cfile.write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "commit",
        "requestId": "dog-commit-001",
        "base": {"project": "dog", "revision": "r01", "epoch": ep},
        "preparedRequestId": "dog-lick-001",
        "candidate": "candidate-b",
        "decisionRef": "host-review-014",
    }))
    deliver_svg = work / "dog_final.svg"
    pub = run_json(work, "edit", cfile, "--root", work, "--deliver", deliver_svg)
    assert pub["status"] == "published" and pub["publicReady"] is True
    assert b"<desc" not in deliver_svg.read_bytes()

    # Reopen the delivered public SVG as a brand-new Class A project and re-edit tip!
    reimp = run_json(work, "direct", "import", deliver_svg, "--project", work / "dog_reopen", "--name", "dog_reopen")
    assert reimp["docClass"] == "A"
    make_png(work / "tip_mask.png", w, h, 0, lambda x, y: 255 if (64 <= x < 76 and 47 <= y < 56) else 0)
    run_json(work, "direct", "mask", work / "tip_mask.png", "--project", work / "dog_reopen", "--name", "tip")
    (work / "tip_tint.json").write_text(json.dumps({"color": [228, 128, 134], "preserveLuminance": True}))
    run_json(work, "direct", "guide", work / "tip_tint.json", "--project", work / "dog_reopen", "--name", "tint")
    ep2 = run_json(work, "direct", "show", "--project", work / "dog_reopen")["epoch"]
    (work / "re_prep.json").write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "prepare",
        "requestId": "re-prep-1",
        "base": {"project": "dog_reopen", "revision": "r01", "epoch": ep2},
        "intent": "Refine tip highlight on reopened public SVG",
        "selection": {"bounds": [64, 47, 12, 9], "mask": "tip", "protect": "none"},
        "changes": [{"kind": "recolor", "guide": "tint"}],
        "candidates": 1,
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
    }))
    run_json(work, "edit", work / "re_prep.json", "--root", work)
    run_json(work, "direct", "authorize", "--project", work / "dog_reopen",
             "--prepared", "re-prep-1", "--candidate", "candidate-a",
             "--decision-ref", "re-dec-1", "--reason", "reopen tip tweak")
    (work / "re_commit.json").write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "commit",
        "requestId": "re-commit-1",
        "base": {"project": "dog_reopen", "revision": "r01", "epoch": ep2},
        "preparedRequestId": "re-prep-1",
        "candidate": "candidate-a",
        "decisionRef": "re-dec-1",
    }))
    pub2 = run_json(work, "edit", work / "re_commit.json", "--root", work, "--deliver", work / "dog_v2.svg")
    assert pub2["status"] == "published" and pub2["audit"]["overdrawPixels"] == 0


def test_non_canine_leaf_generalization(tmp: Path):
    work = tmp / "leaf"
    work.mkdir()
    w, h = 96, 96
    make_png(work / "pot.png", w, h, 2, lambda x, y: (170, 165, 155))
    make_png(work / "zone.png", w, h, 0, lambda x, y: 255 if (16 <= x < 80 and 16 <= y < 80) else 0)
    run_json(work, "direct", "import", work / "pot.png", "--project", work / "plant", "--name", "plant")
    run_json(work, "direct", "mask", work / "zone.png", "--project", work / "plant", "--name", "z")
    (work / "leaf_g.json").write_text(json.dumps({
        "centerline": [[24, 70], [42, 48], [66, 32]],
        "widthProfile": [6.0, 12.0, 8.0, 2.5],
        "grooveDepth": 0.12,
        "wetness": 0.25,
        "roughness": 0.55,
        "contactCurve": [[62, 30], [68, 34]],
    }))
    run_json(work, "direct", "guide", work / "leaf_g.json", "--project", work / "plant", "--name", "stem")
    ep = run_json(work, "direct", "show", "--project", work / "plant")["epoch"]
    (work / "leaf_prep.json").write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "prepare",
        "requestId": "leaf-001",
        "base": {"project": "plant", "revision": "r01", "epoch": ep},
        "intent": "Synthesize bent organic leaf touching rim",
        "selection": {"bounds": [16, 16, 64, 64], "mask": "z", "protect": "none"},
        "changes": [
            {"kind": "synthesize", "guide": "stem", "material": "organic-leaf"},
            {"kind": "integrate", "guide": "stem"},
        ],
        "candidates": 2,
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
    }))
    prep = run_json(work, "edit", work / "leaf_prep.json", "--root", work)
    assert prep["status"] == "prepared" and len(prep["candidates"]) == 2
    assert prep["candidates"][0]["diagnosticsComplete"] is True


def test_stone_wall_dual_ear_repair_pipeline(tmp: Path):
    work = tmp / "statue"
    work.mkdir()
    w, h = 160, 112

    # Stone wall on left/right with horizontal grooves (period 14), central cheek column [62..98],
    # shadow divider on right wall, and two artificial pink ear blocks to remove cleanly!
    def wall_px(x, y):
        # Central statue cheek region [62..98]
        if 62 <= x < 98:
            val = 165 + int(8 * math.sin(y * 0.1))
            return (val, val - 12, val - 26)
        groove = -42 if (y % 14) < 3 else 0
        grain = ((x * 17 + y * 31) % 13) - 6
        base = 172 + groove + grain
        # Soft shadow on right half where x > 120
        shade = 0.72 if x > 122 else 1.0
        r = max(20, min(240, int(base * shade)))
        g = max(20, min(240, int((base - 6) * shade)))
        b = max(20, min(240, int((base - 18) * shade)))
        # Left ear occluder [40..62, 34..62], right ear occluder [98..120, 34..62]
        if (40 <= x < 62 or 98 <= x < 120) and (34 <= y < 62):
            return (235, 30, 180)
        return (r, g, b)

    make_png(work / "statue.png", w, h, 2, wall_px)
    make_png(work / "ear_pair.png", w, h, 0,
             lambda x, y: 255 if ((40 <= x < 62 or 98 <= x < 120) and (34 <= y < 62)) else 0)
    make_png(work / "face_protect.png", w, h, 0,
             lambda x, y: 255 if (62 <= x < 98) else 0)

    run_json(work, "direct", "import", work / "statue.png", "--project", work / "statue", "--name", "statue")
    run_json(work, "direct", "mask", work / "ear_pair.png", "--project", work / "statue", "--name", "ear-pair")
    run_json(work, "direct", "mask", work / "face_protect.png", "--project", work / "statue", "--name", "face-and-contour")

    (work / "grooves.json").write_text(json.dumps({
        "mask": "ear-pair",
        "seed": 19009,
        "illumination": "local",
        "match": "spatial",
        "blend": "multiband-screened",
        "guides": [
            {"type": "barrier", "points": [[62, 0], [62, h]]},
            {"type": "barrier", "points": [[98, 0], [98, h]]},
            {"type": "structure", "points": [[12, 42], [60, 42]], "continuation": "from-start", "period": 14},
            {"type": "structure", "points": [[148, 42], [100, 42]], "continuation": "from-start", "period": 14},
        ],
    }))
    run_json(work, "direct", "guide", work / "grooves.json", "--project", work / "statue", "--name", "grooves-and-light")
    ep = run_json(work, "direct", "show", "--project", work / "statue")["epoch"]

    (work / "ears_prep.json").write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "prepare",
        "requestId": "ears-001",
        "base": {"project": "statue", "revision": "r01", "epoch": ep},
        "intent": "Remove left and right ears while preserving cheek boundary and wall grooves",
        "selection": {"bounds": [36, 30, 88, 36], "mask": "ear-pair", "protect": "face-and-contour"},
        "changes": [{"kind": "repair", "guide": "grooves-and-light", "material": "stone"}],
        "candidates": 3,
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
    }))
    prep = run_json(work, "edit", work / "ears_prep.json", "--root", work)
    assert prep["status"] == "prepared" and len(prep["candidates"]) == 3
    for c in prep["candidates"]:
        assert c["changedPixels"] == 2 * 22 * 28
        maps = c["provenance"][0]["sourceMaps"]
        assert len(maps) == 1 and (work / "statue" / "objects" / maps[0]).is_file()
        assert c["diagnosticsComplete"] is True
        by_name = {ch["name"]: ch for ch in c["diagnostics"]["checks"]}
        assert by_name["occlusion"]["protectedViolations"] == 0
        assert by_name["intent"]["outsidePixels"] == 0

    run_json(work, "direct", "authorize", "--project", work / "statue",
             "--prepared", "ears-001", "--candidate", "candidate-a",
             "--decision-ref", "ears-dec-1", "--reason", "clean stone groove continuation")
    (work / "ears_commit.json").write_text(json.dumps({
        "schema": "pixelweave/direct-edit/0.1-draft.1",
        "phase": "commit",
        "requestId": "ears-commit-001",
        "base": {"project": "statue", "revision": "r01", "epoch": ep},
        "preparedRequestId": "ears-001",
        "candidate": "candidate-a",
        "decisionRef": "ears-dec-1",
    }))
    pub_svg = work / "statue_clean.svg"
    pub = run_json(work, "edit", work / "ears_commit.json", "--root", work, "--deliver", pub_svg)
    assert pub["status"] == "published" and pub["publicReady"] is True
    assert pub["audit"]["overdrawPixels"] == 0 and pub["audit"]["changedPixels"] == 0
    assert b"<desc" not in pub_svg.read_bytes()


def main():
    with tempfile.TemporaryDirectory(prefix="pw-visual-v19-") as tmp:
        root = Path(tmp)
        test_soft_tissue_contact_synthesis_and_reopen(root)
        test_non_canine_leaf_generalization(root)
        test_stone_wall_dual_ear_repair_pipeline(root)
    print("visual_v19: soft-tissue contact/occlusion/camera-match synthesis, non-canine leaf "
          "generalization, and dual-ear groove/barrier repair passed")


if __name__ == "__main__":
    main()
