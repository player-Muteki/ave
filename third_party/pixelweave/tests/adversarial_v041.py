"""Permanent adversarial regression suite for PixelWeave v0.4.1.

Covers every audited bug class fixed across W411-W417:
  1. Malformed empty-array JSONs (handles / diffusion_curves / sculpt) -> exit 2 JSON, zero crash
  2. `pixelweave edit --bogus` -> exit 2 structured JSON (never null-deref crash)
  3. `deliver-bundle` on r01, format=svgz, and unchanged revision + audited original.svg[z]
  4. `privacy=redacted` refuses `deliver-bundle` & `commit --deliver-dir` (single-file --deliver works)
  5. `commit --deliver-dir`: idempotent same-dir replay, tamper -> ID_CONFLICT, post-undo -> STALE_PARENT
  6. `pixel_patch` / `sculpt` / `diffusion_curves` with `lockAlpha: false` actually modify alpha
  7. `svg_safety`: `svg.evil.com` URL bypass, nesting > 96, MCP `render` rejecting `<desc>` SVG
  8. MCP `convert`/`render` `readOnlyHint: false`, no silent overwrite (`force: false` default),
     standalone `audit` & retired `precision: vector` rejection, MCP 0.4 `commit` `deliverDir` + `compress`
  9. `0.3` `draft` does not emit `compare-roi.png`; `0.4` `draft` `includeContext: true` emits `context-1x.png`;
     `observe` `includePixels: true` keeps 64-hex `pixels` and emits `pixelValues`
 10. `edit` with `output.order: "bands"` emits strict 128px non-crossing banded SVG and passes audit
"""
from hashlib import sha256
import json
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from direct_edit import EXE, make_png, rpc_session, run_json

SCHEMA3 = "pixelweave/direct-edit/0.3"
SCHEMA4 = "pixelweave/direct-edit/0.4"


def run_raw(cwd: Path, *args):
    return subprocess.run([EXE, *map(str, args)], cwd=cwd, capture_output=True, text=True, timeout=60)


def sha256_file(path: Path) -> str:
    return sha256(path.read_bytes()).hexdigest()


def assert_strict_bands(svg_text: str, height: int, band_h: int = 128):
    root = ET.fromstring(svg_text)
    groups = [el for el in list(root) if el.tag.endswith("g")]
    expected = (height + band_h - 1) // band_h
    assert len(groups) >= expected, (len(groups), expected)
    seen = []
    for gidx, grp in enumerate(groups):
        ys = []
        for el in grp.iter():
            tag = el.tag.rsplit("}", 1)[-1]
            if tag == "rect":
                y = float(el.attrib["y"])
                h = float(el.attrib["height"])
                ys.extend((y, y + h))
            elif tag == "path":
                tokens = re.findall(r"[A-Za-z]|[-+]?\d+(?:\.\d+)?", el.attrib.get("d", ""))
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
        assert ys, f"empty <g>[{gidx}]"
        min_y, max_y = min(ys), max(ys)
        bidx = int(min_y // band_h)
        y_lo = bidx * band_h
        y_hi = min(height, (bidx + 1) * band_h)
        assert min_y >= y_lo - 1e-6 and max_y <= y_hi + 1e-6, (gidx, bidx, min_y, max_y, y_lo, y_hi)
        if seen:
            assert bidx >= seen[-1], (seen, bidx)
        seen.append(bidx)
    assert set(seen) == set(range(expected)), (seen, expected)


def make_project(w: Path, name: str, width: int = 64, height: int = 64, rgba: bool = False):
    src = w / f"{name}_src.png"
    if rgba:
        make_png(src, width, height, 6, lambda x, y: (60 + (x * 2) % 160, 90 + (y * 2) % 140, 140, 128))
    else:
        make_png(src, width, height, 2, lambda x, y: (50 + (x * 3) % 180, 70 + (y * 2) % 160, 110 + ((x ^ y) % 90)))
    proj = w / name
    imp = run_json(w, "import", src, "--project", proj, "--name", name)
    mask = w / f"{name}_mask.png"
    make_png(mask, width, height, 0, lambda x, y: 255 if (12 <= x < width - 12 and 12 <= y < height - 12) else 0)
    run_json(w, "mask", mask, "--project", proj, "--name", "m1")
    st = run_json(w, "show", "--project", proj)
    return proj, src, st


def test_1_and_2_malformed_json_and_bogus_cli(w: Path):
    # Item 2: `pixelweave edit --bogus` must return exit 2 structured JSON (never segfault)
    p = run_raw(w, "edit", "--bogus")
    assert p.returncode == 2, (p.returncode, p.stdout, p.stderr)
    err = json.loads(p.stderr)
    assert err["reason"] == "INVALID_INPUT" and err["publicReady"] is False and "schema" in err, err

    # Item 1: 3 malformed empty-array JSONs (handles / diffusion_curves / sculpt) -> exit 2 JSON
    proj, _, st = make_project(w, "mal")
    base = {"project": "mal", "revision": st["revision"], "epoch": st["epoch"]}
    sel = {"bounds": [12, 12, 40, 40], "mask": "m1", "protect": "none"}
    bad_cases = [
        ("empty_handles", {"kind": "mesh_warp", "guide": {"mode": "handles", "handles": []}}),
        ("malformed_pin", {"kind": "mesh_warp", "guide": {
            "mode": "handles", "pins": [{}],
            "handles": [{"at": [32, 32], "delta": [2, 2], "radius": 8, "mode": "push"}],
        }}),
        ("empty_curves", {"kind": "diffusion_curves", "guide": {"curves": []}}),
        ("empty_curve_pts", {"kind": "diffusion_curves", "guide": {
            "curves": [{"points": [], "leftColor": [255, 0, 0], "rightColor": [0, 0, 255]}]
        }}),
        ("empty_sculpt_shapes", {"kind": "sculpt", "guide": {"shapes": []}}),
        ("empty_sculpt_pts", {"kind": "sculpt", "guide": {
            "shapes": [{"type": "capsule", "points": [], "radius": 4, "height": 1.0}]
        }}),
    ]
    for label, change in bad_cases:
        req = w / f"bad_{label}.json"
        req.write_text(json.dumps({
            "schema": SCHEMA4, "phase": "draft", "requestId": f"bad-{label}",
            "base": base, "intent": label, "selection": sel,
            "changes": [change], "output": {"format": "svg"},
        }))
        res = run_json(w, "edit", req, "--root", w, expect_code=2)
        assert res["reason"] == "INVALID_INPUT" and res["publicReady"] is False, (label, res)


def test_3_and_5_bundle_matrix_and_commit_idempotency(w: Path):
    proj, _, st = make_project(w, "bun")

    # Item 3a: deliver-bundle directly on initial r01 (svg + svgz) + independent audit on original.svg[z]
    b_r01 = w / "bun_r01"
    r01_res = run_json(w, "deliver-bundle", "--project", proj, "--output", b_r01)
    assert r01_res["status"] == "published"
    aud_orig = run_json(w, "audit", b_r01 / "original.svg", "--reference", b_r01 / "original.png")
    aud_edit = run_json(w, "audit", b_r01 / "edited.svg", "--reference", b_r01 / "edited.png")
    assert aud_orig["status"] == "passed" and aud_edit["status"] == "passed"

    b_r01_gz = w / "bun_r01_gz"
    r01_gz = run_json(w, "deliver-bundle", "--project", proj, "--output", b_r01_gz, "--compress")
    assert r01_gz["compressed"] is True
    assert run_json(w, "audit", b_r01_gz / "original.svgz", "--reference", b_r01_gz / "original.png")["status"] == "passed"
    assert run_json(w, "audit", b_r01_gz / "edited.svgz", "--reference", b_r01_gz / "edited.png")["status"] == "passed"

    # Item 3b: unchanged (no-op) commit with --deliver-dir
    noop_prep = w / "noop_prep.json"
    noop_prep.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-noop",
        "base": {"project": "bun", "revision": st["revision"], "epoch": st["epoch"]},
        "intent": "zero exposure no-op",
        "selection": {"bounds": [12, 12, 40, 40], "mask": "m1", "protect": "none"},
        "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.0}}],
        "candidates": 1,
        "output": {"format": "svgz", "precision": "srgb8-exact", "privacy": "clean"},
    }))
    np_res = run_json(w, "edit", noop_prep, "--root", w)
    assert np_res["candidates"][0]["unchanged"] is True
    run_json(w, "authorize", "--project", proj, "--prepared", "p-noop",
             "--candidate", "candidate-a", "--decision-ref", "dec-noop", "--reason", "ok")
    noop_commit = w / "noop_commit.json"
    noop_commit.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-noop",
        "base": {"project": "bun", "revision": st["revision"], "epoch": st["epoch"]},
        "preparedRequestId": "p-noop", "candidate": "candidate-a", "decisionRef": "dec-noop",
    }))
    b_noop = w / "bun_noop"
    nc_res = run_json(w, "edit", noop_commit, "--root", w, "--deliver-dir", b_noop)
    assert nc_res["publicReady"] is True and "bundle" in nc_res
    assert run_json(w, "audit", b_noop / "edited.svgz", "--reference", b_noop / "edited.png")["status"] == "passed"

    # Item 5: real edit -> commit --deliver-dir -> idempotent replay -> tamper ID_CONFLICT -> undo STALE_PARENT
    st1 = run_json(w, "show", "--project", proj)
    prep = w / "bun_prep.json"
    prep.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-real",
        "base": {"project": "bun", "revision": st1["revision"], "epoch": st1["epoch"]},
        "intent": "real brightening",
        "selection": {"bounds": [12, 12, 40, 40], "mask": "m1", "protect": "none"},
        "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.35}}],
        "candidates": 1,
        "output": {"format": "svg", "precision": "srgb8-exact"},
    }))
    run_json(w, "edit", prep, "--root", w)
    run_json(w, "authorize", "--project", proj, "--prepared", "p-real",
             "--candidate", "candidate-a", "--decision-ref", "dec-real", "--reason", "ok")
    commit = w / "bun_commit.json"
    commit.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-real",
        "base": {"project": "bun", "revision": st1["revision"], "epoch": st1["epoch"]},
        "preparedRequestId": "p-real", "candidate": "candidate-a", "decisionRef": "dec-real",
    }))
    bdir = w / "bun_live"
    c1 = run_json(w, "edit", commit, "--root", w, "--deliver-dir", bdir)
    assert c1["status"] == "published" and c1["publicReady"] is True
    hashes1 = {f: sha256_file(bdir / f) for f in ("original.png", "original.svg", "edited.svg", "edited.png")}

    # Replay exact same commit with same --deliver-dir -> idempotent success
    c2 = run_json(w, "edit", commit, "--root", w, "--deliver-dir", bdir)
    assert c2["status"] == "published" and c2["revision"] == c1["revision"]
    hashes2 = {f: sha256_file(bdir / f) for f in ("original.png", "original.svg", "edited.svg", "edited.png")}
    assert hashes1 == hashes2

    # Tamper bundle file -> replay MUST return exit 5 ID_CONFLICT
    orig_bytes = (bdir / "edited.svg").read_bytes()
    (bdir / "edited.svg").write_bytes(orig_bytes + b"<!-- tampered -->")
    tamper_err = run_json(w, "edit", commit, "--root", w, "--deliver-dir", bdir, expect_code=5)
    assert tamper_err["reason"] == "ID_CONFLICT", tamper_err
    # Restore clean file, then undo -> replay MUST return exit 5 STALE_PARENT
    (bdir / "edited.svg").write_bytes(orig_bytes)
    st_after = run_json(w, "show", "--project", proj)
    run_json(w, "undo", "--project", proj, "--revision", st_after["revision"], "--epoch", str(st_after["epoch"]))
    stale_err = run_json(w, "edit", commit, "--root", w, "--deliver-dir", bdir, expect_code=5)
    assert stale_err["reason"] == "STALE_PARENT", stale_err


def test_4_redacted_blocks_bundle_delivery(w: Path):
    proj, _, st = make_project(w, "red")
    sens = w / "red_sens.png"
    make_png(sens, 64, 64, 0, lambda x, y: 255 if (24 <= x < 40 and 24 <= y < 40) else 0)
    m2 = run_json(w, "mask", sens, "--project", proj, "--name", "m_sens")
    epoch = m2["epoch"]

    prep = w / "red_prep.json"
    prep.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-red",
        "base": {"project": "red", "revision": "r01", "epoch": epoch},
        "intent": "redact sensitive square",
        "selection": {"bounds": [12, 12, 40, 40], "mask": "m1", "protect": "none"},
        "changes": [{"kind": "repair", "guide": {"quality": "preview", "seed": 7, "sensitiveMask": "m_sens"}}],
        "candidates": 1,
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "redacted"},
    }))
    run_json(w, "edit", prep, "--root", w)
    run_json(w, "authorize", "--project", proj, "--prepared", "p-red",
             "--candidate", "candidate-a", "--decision-ref", "dec-red", "--reason", "ok")
    commit = w / "red_commit.json"
    commit.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-red",
        "base": {"project": "red", "revision": "r01", "epoch": epoch},
        "preparedRequestId": "p-red", "candidate": "candidate-a", "decisionRef": "dec-red",
    }))
    # commit --deliver-dir MUST refuse redacted revision
    err1 = run_json(w, "edit", commit, "--root", w, "--deliver-dir", w / "red_bundle_bad", expect_code=3)
    assert err1["reason"] == "PRIVACY_UNPROVEN", err1
    assert not (w / "red_bundle_bad").exists()

    # Single-file --deliver MUST succeed
    single = w / "red_single.svg"
    ok = run_json(w, "edit", commit, "--root", w, "--deliver", single)
    assert ok["status"] == "published" and ok["publicReady"] is True and single.is_file()

    # Standalone deliver-bundle MUST refuse redacted revision
    err2 = run_json(w, "deliver-bundle", "--project", proj, "--output", w / "red_bundle_bad2", expect_code=3)
    assert err2["reason"] == "PRIVACY_UNPROVEN", err2
    assert not (w / "red_bundle_bad2").exists()


def test_6_lock_alpha_false_parity(w: Path):
    # Semi-transparent RGBA canvas (alpha = 128 everywhere). Verify pixel_patch, sculpt,
    # and diffusion_curves with lockAlpha=false ALL modify alpha when committed.
    for kind, guide in [
        ("pixel_patch", {
            "pixels": [{"x": 32, "y": 32, "rgba": [250, 40, 30, 255]}, {"x": 33, "y": 32, "rgba": [250, 40, 30, 255]}],
            "blend": "replace", "lockAlpha": False,
        }),
        ("sculpt", {
            "shapes": [{"type": "capsule", "points": [[24, 32], [40, 32]], "radius": 6, "height": 2.0}],
            "albedo": [230, 90, 60], "opacity": 0.9, "lockAlpha": False,
        }),
        ("diffusion_curves", {
            "curves": [{"points": [[22, 32], [42, 32]], "leftColor": [240, 70, 50], "rightColor": [50, 120, 230]}],
            "opacity": 0.9, "lockAlpha": False,
        }),
    ]:
        proj, _, st = make_project(w, f"alpha_{kind}", rgba=True)
        prep = w / f"prep_{kind}.json"
        prep.write_text(json.dumps({
            "schema": SCHEMA4, "phase": "prepare", "requestId": f"p-{kind}",
            "base": {"project": f"alpha_{kind}", "revision": st["revision"], "epoch": st["epoch"]},
            "intent": f"modify alpha via {kind}",
            "selection": {"bounds": [12, 12, 40, 40], "mask": "m1", "protect": "none"},
            "changes": [{"kind": kind, "guide": guide}],
            "candidates": 1,
            "output": {"format": "svg", "precision": "srgb8-exact"},
        }))
        pres = run_json(w, "edit", prep, "--root", w)
        assert pres["status"] == "prepared", (kind, pres)
        run_json(w, "authorize", "--project", proj, "--prepared", f"p-{kind}",
                 "--candidate", "candidate-a", "--decision-ref", f"d-{kind}", "--reason", "ok")
        commit = w / f"commit_{kind}.json"
        commit.write_text(json.dumps({
            "schema": SCHEMA4, "phase": "commit", "requestId": f"c-{kind}",
            "base": {"project": f"alpha_{kind}", "revision": st["revision"], "epoch": st["epoch"]},
            "preparedRequestId": f"p-{kind}", "candidate": "candidate-a", "decisionRef": f"d-{kind}",
        }))
        run_json(w, "edit", commit, "--root", w)
        view = w / f"view_{kind}.json"
        view.write_text(json.dumps({"crop": [28, 28, 8, 8], "includePixels": True}))
        obs = run_json(w, "observe", "--project", proj, "--view", view)
        alphas = [px[3] for row in obs["pixelValues"]["rows"] for px in row]
        assert any(a != 128 for a in alphas), f"{kind} with lockAlpha=false failed to modify alpha: {set(alphas)}"


def test_7_and_8_svg_safety_and_mcp_surface(w: Path):
    # Item 7a: svg.evil.com URL bypass rejected on import
    evil_url = w / "evil_url.svg"
    evil_url.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg.evil.com" width="16" height="16">'
        '<rect x="0" y="0" width="16" height="16" fill="#ff0000"/></svg>'
    )
    e1 = run_json(w, "import", evil_url, "--project", w / "p_evil1", "--name", "p_evil1", expect_code=3)
    assert e1["reason"] == "DANGEROUS_INPUT" and "http://" in e1["message"], e1

    # Item 7b: Deep nesting (> 96 levels) rejected
    depth = 110
    deep_svg = w / "deep.svg"
    deep_svg.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">'
        + "<g>" * depth + '<rect x="0" y="0" width="16" height="16" fill="#00ff00"/>' + "</g>" * depth
        + "</svg>"
    )
    e2 = run_json(w, "import", deep_svg, "--project", w / "p_evil2", "--name", "p_evil2", expect_code=3)
    assert e2["reason"] == "DANGEROUS_INPUT" and "nesting depth" in e2["message"], e2

    # Item 7c: MCP `render` refuses `<desc>` history metadata SVG
    desc_svg = w / "history_desc.svg"
    desc_svg.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">'
        '<desc>secret history</desc><rect x="0" y="0" width="16" height="16" fill="#123456"/></svg>'
    )
    # Item 8: MCP annotations, no silent overwrite, standalone audit, and MCP 0.4 commit deliverDir+compress
    src = w / "mcp_src.png"
    make_png(src, 32, 32, 2, lambda x, y: (30 + x * 4, 80 + y * 3, 150))
    proj = w / "mcp_proj"
    run_json(w, "import", src, "--project", proj, "--name", "mcp_proj")
    mask = w / "mcp_mask.png"
    make_png(mask, 32, 32, 0, lambda x, y: 255 if (8 <= x < 24 and 8 <= y < 24) else 0)
    run_json(w, "mask", mask, "--project", proj, "--name", "m1")
    st = run_json(w, "show", "--project", proj)

    replies = rpc_session(w, "mcp", [
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
         "params": {"name": "render", "arguments": {"input": "history_desc.svg", "output": "desc_out.png"}}},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
         "params": {"name": "convert", "arguments": {"input": "mcp_src.png", "output": "conv1.svg", "mode": "spans", "order": "bands"}}},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
         "params": {"name": "convert", "arguments": {"input": "mcp_src.png", "output": "conv1.svg", "mode": "spans"}}},
        {"jsonrpc": "2.0", "id": 5, "method": "tools/call",
         "params": {"name": "render", "arguments": {"input": "conv1.svg", "output": "rend1.png"}}},
        {"jsonrpc": "2.0", "id": 6, "method": "tools/call",
         "params": {"name": "render", "arguments": {"input": "conv1.svg", "output": "rend1.png"}}},
        {"jsonrpc": "2.0", "id": 7, "method": "tools/call",
         "params": {"name": "audit", "arguments": {"file": "conv1.svg", "reference": "mcp_src.png"}}},
        {"jsonrpc": "2.0", "id": 8, "method": "tools/call",
         "params": {"name": "audit", "arguments": {"file": "conv1.svg", "reference": "mcp_src.png", "precision": "vector"}}},
        {"jsonrpc": "2.0", "id": 9, "method": "tools/call",
         "params": {"name": "edit", "arguments": {
             "schema": SCHEMA4, "phase": "prepare", "requestId": "mcp-p1",
             "base": {"project": "mcp_proj", "revision": st["revision"], "epoch": st["epoch"]},
             "intent": "mcp banded commit",
             "selection": {"bounds": [8, 8, 16, 16], "mask": "m1", "protect": "none"},
             "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.25}}],
             "candidates": 1,
             "output": {"format": "svg", "order": "bands"},
         }}},
    ])
    tools = {t["name"]: t for t in replies[0]["result"]["tools"]}
    assert tools["convert"]["annotations"]["readOnlyHint"] is False
    assert tools["render"]["annotations"]["readOnlyHint"] is False
    assert tools["edit"]["annotations"]["readOnlyHint"] is False
    assert tools["observe"]["annotations"]["readOnlyHint"] is True
    assert tools["verify"]["annotations"]["readOnlyHint"] is True
    assert tools["audit"]["annotations"]["readOnlyHint"] is True

    # MCP render refused <desc>
    assert replies[1]["result"]["isError"] is True
    assert replies[1]["result"]["structuredContent"]["reason"] == "HISTORY_PRESENT", replies[1]
    assert not (w / "desc_out.png").exists()

    # First convert succeeded; second convert without force=true refused!
    assert replies[2]["result"]["isError"] is False and replies[2]["result"]["structuredContent"]["order"] == "bands"
    assert replies[3]["result"]["isError"] is True and replies[3]["result"]["structuredContent"]["reason"] == "INVALID_INPUT"

    # First render succeeded; second render without force=true refused!
    assert replies[4]["result"]["isError"] is False
    assert replies[5]["result"]["isError"] is True and replies[5]["result"]["structuredContent"]["reason"] == "INVALID_INPUT"

    # Standalone MCP audit passed; retired precision=vector rejected!
    assert replies[6]["result"]["isError"] is False and replies[6]["result"]["structuredContent"]["status"] == "passed"
    assert replies[7]["result"]["isError"] is True and replies[7]["result"]["structuredContent"]["reason"] == "INVALID_INPUT"

    # Authorize and commit via MCP with deliverDir + compress
    assert replies[8]["result"]["isError"] is False
    run_json(w, "authorize", "--project", proj, "--prepared", "mcp-p1",
             "--candidate", "candidate-a", "--decision-ref", "mcp-dec-1", "--reason", "ok")
    c_rep = rpc_session(w, "mcp", [{
        "jsonrpc": "2.0", "id": 10, "method": "tools/call",
        "params": {"name": "edit", "arguments": {
            "schema": SCHEMA4, "phase": "commit", "requestId": "mcp-c1",
            "base": {"project": "mcp_proj", "revision": st["revision"], "epoch": st["epoch"]},
            "preparedRequestId": "mcp-p1", "candidate": "candidate-a", "decisionRef": "mcp-dec-1",
            "deliverDir": "mcp_bundle_out", "compress": True,
        }},
    }])[0]["result"]
    assert c_rep["isError"] is False, c_rep
    assert c_rep["structuredContent"]["status"] == "published"
    assert (w / "mcp_bundle_out" / "edited.svgz").is_file()
    assert (w / "mcp_bundle_out" / "original.svgz").is_file()


def test_9_and_10_draft_gating_observe_and_output_order_bands(w: Path):
    # 300px tall canvas -> 3 strict 128px bands
    proj, _, _ = make_project(w, "band_proj", width=96, height=300)
    band_mask = w / "band_mask.png"
    make_png(band_mask, 96, 300, 0, lambda x, y: 255 if (12 <= x < 84 and 100 <= y < 160) else 0)
    run_json(w, "mask", band_mask, "--project", proj, "--name", "m_band")
    st = run_json(w, "show", "--project", proj)
    base = {"project": "band_proj", "revision": st["revision"], "epoch": st["epoch"]}
    sel = {"bounds": [4, 92, 88, 76], "mask": "m_band", "protect": "none"}

    # Item 9a: observe includePixels=true keeps pixels SHA-256 string AND emits pixelValues
    view = w / "obs_view.json"
    view.write_text(json.dumps({"crop": [0, 0, 8, 8], "includePixels": True}))
    obs = run_json(w, "observe", "--project", proj, "--view", view)
    assert isinstance(obs["pixels"], str) and len(obs["pixels"]) == 64
    assert "pixelValues" in obs and len(obs["pixelValues"]["rows"]) == 8

    # Item 9b: 0.3 draft MUST NOT emit compare-roi.png
    d3 = w / "d3.json"
    d3.write_text(json.dumps({
        "schema": SCHEMA3, "phase": "draft", "requestId": "d3-gate", "base": base,
        "intent": "v03 no compare-roi", "selection": sel,
        "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.2}}],
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
    }))
    p3 = w / "prev_v3"
    r3 = run_json(w, "edit", d3, "--root", w, "--preview-dir", p3)
    assert not (p3 / "compare-roi.png").exists()
    assert all(p["name"] != "compare-roi" for p in r3["previews"])

    # Item 9c: 0.4 draft with includeContext=true emits BOTH compare-roi.png and context-1x.png
    d4 = w / "d4.json"
    d4.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "draft", "requestId": "d4-ctx", "base": base,
        "intent": "v04 context preview", "selection": sel,
        "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.2}}],
        "output": {"format": "svg", "order": "bands"},
        "preview": {"includeContext": True, "returnInlineImages": True},
    }))
    p4 = w / "prev_v4"
    r4 = run_json(w, "edit", d4, "--root", w, "--preview-dir", p4)
    assert (p4 / "compare-roi.png").is_file() and (p4 / "context-1x.png").is_file()
    names4 = {p["name"] for p in r4["previews"]}
    assert "compare-roi" in names4 and "context-1x" in names4

    # Item 10: edit with output.order="bands" produces strict 128px non-crossing banded SVG + passes audit
    prep = w / "band_prep.json"
    prep.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "prepare", "requestId": "p-bands", "base": base,
        "intent": "banded edit crossing y=128 boundary", "selection": sel,
        "changes": [{"kind": "adjust", "guide": {"exposureEv": 0.15, "featherPx": 6.0}}],
        "candidates": 1,
        "output": {"format": "svg", "precision": "srgb8-exact", "order": "bands"},
    }))
    run_json(w, "edit", prep, "--root", w)
    run_json(w, "authorize", "--project", proj, "--prepared", "p-bands",
             "--candidate", "candidate-a", "--decision-ref", "d-bands", "--reason", "ok")
    commit = w / "band_commit.json"
    commit.write_text(json.dumps({
        "schema": SCHEMA4, "phase": "commit", "requestId": "c-bands", "base": base,
        "preparedRequestId": "p-bands", "candidate": "candidate-a", "decisionRef": "d-bands",
    }))
    bdir = w / "band_bundle"
    cres = run_json(w, "edit", commit, "--root", w, "--deliver-dir", bdir)
    assert cres["status"] == "published" and cres["publicReady"] is True
    assert_strict_bands((bdir / "edited.svg").read_text(encoding="utf-8"), 300, 128)
    assert_strict_bands((bdir / "original.svg").read_text(encoding="utf-8"), 300, 128)
    aud = run_json(w, "audit", bdir / "edited.svg", "--reference", bdir / "edited.png")
    assert aud["status"] == "passed" and aud["publicReady"] is True


def main():
    with tempfile.TemporaryDirectory(prefix="pw-v041-adv-") as td:
        w = Path(td)
        test_1_and_2_malformed_json_and_bogus_cli(w)
        test_3_and_5_bundle_matrix_and_commit_idempotency(w)
        test_4_redacted_blocks_bundle_delivery(w)
        test_6_lock_alpha_false_parity(w)
        test_7_and_8_svg_safety_and_mcp_surface(w)
        test_9_and_10_draft_gating_observe_and_output_order_bands(w)
        print("adversarial_v041: ALL 10 ADVERSARIAL CHECKS PASSED")


if __name__ == "__main__":
    main()
