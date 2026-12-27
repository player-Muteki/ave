"""End-to-end tests for the Pixelweave 0.2.0 contract (draft / prepare / commit):

V2-G02 single write entry, no authorize from draft, submask and W narrowing
V2-G03 vector primitive whitelist/limits inside the real edit pipeline
V2-G04 mesh_warp fold refusal and real texture reuse
V2-G05 draft previews, observe metrics and MCP image content blocks
"""
from copy import deepcopy
import base64
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import zlib

EXE = Path(sys.argv[1]).resolve()
ROOT_REPO = Path(__file__).resolve().parents[1]
WIRE = "pixelweave/direct-edit/0.2"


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


def run_json(cwd: Path, *args, expect_code=0):
    p = subprocess.run([EXE, *map(str, args)], cwd=cwd, capture_output=True, text=True,
                       timeout=120)
    assert p.returncode == expect_code, (args, p.returncode, p.stdout, p.stderr)
    stream = p.stdout if expect_code == 0 else p.stderr
    return json.loads(stream)


def rpc_session(cwd: Path, protocol: str, messages: list):
    payload = "\n".join(json.dumps(m) for m in messages) + "\n"
    p = subprocess.run(
        [EXE, "serve", "--stdio", "--root", str(cwd), "--protocol", protocol],
        input=payload, capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, (p.returncode, p.stderr)
    return [json.loads(line) for line in p.stdout.splitlines() if line.strip()]


def textured(x, y):
    v = 70 + ((x // 4 + y // 4) % 2) * 60 + (x % 4) * 3
    return (v % 256, (v * 2 + 40) % 256, (255 - v) % 256)


def setup_project(tmp: Path) -> dict:
    work = tmp / "v2"
    work.mkdir()
    base = work / "base.png"
    make_png(base, 96, 96, 2, textured)
    make_png(work / "m_all.png", 96, 96, 0, lambda x, y: 255)
    make_png(work / "m_block.png", 96, 96, 0,
             lambda x, y: 255 if (16 <= x < 64 and 16 <= y < 64) else 0)
    make_png(work / "m_right.png", 96, 96, 0, lambda x, y: 255 if x >= 48 else 0)
    make_png(work / "m_protect.png", 96, 96, 0,
             lambda x, y: 255 if (24 <= x < 28 and 24 <= y < 28) else 0)
    project = work / "v2proj"
    imp = run_json(work, "direct", "import", base, "--project", project, "--name", "v2proj")
    assert imp["docClass"] == "A" and imp["revision"] == "r01"
    for name, png in (("m_all", work / "m_all.png"), ("m_block", work / "m_block.png"),
                      ("m_right", work / "m_right.png"), ("m_protect", work / "m_protect.png")):
        run_json(work, "direct", "mask", png, "--project", project, "--name", name)
    state = run_json(work, "direct", "show", "--project", project)
    return {"work": work, "project": project, "revision": state["revision"],
            "epoch": state["epoch"]}


def base_request(ctx, request_id, phase, changes, **extra):
    req = {
        "schema": WIRE,
        "phase": phase,
        "requestId": request_id,
        "base": {"project": "v2proj", "revision": ctx["revision"], "epoch": ctx["epoch"]},
        "intent": "Pixelweave 0.2.0 contract exercise",
        "selection": {"bounds": [16, 16, 48, 48], "mask": "m_block", "protect": "m_protect"},
        "changes": changes,
        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
    }
    if phase == "prepare":
        req["candidates"] = 1
    req.update(extra)
    return req


def vector_svg(size=96, x=28, y=28, w=16, h=16, fill="#802020", extra=""):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}">'
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{fill}"{extra}/></svg>')


def steps():
    return [
        {"id": "warp", "kind": "mesh_warp", "mask": "m_block", "guide": {
            "mode": "grid", "cols": 2, "rows": 2,
            "srcPoints": [[24, 24], [40, 24], [24, 40], [40, 40]],
            "dstPoints": [[26, 26], [42, 26], [26, 42], [42, 42]],
            "featherPx": 1.0, "matchLighting": "local", "sampleSource": "original"}},
        {"id": "paint", "kind": "vector", "mask": "m_block", "guide": {
            "svg": vector_svg(), "blendMode": "multiply", "opacity": 0.9, "featherPx": 1.5,
            "matchCamera": True, "lockAlpha": True, "seed": 77}},
        {"id": "shape", "kind": "adjust", "mask": "m_right", "guide": {
            "exposureEv": 0.2, "temperature": 0.1, "featherPx": 6.0}},
    ]


def test_draft_previews_and_no_ledger(ctx):
    """V2-G02/V2-G05: draft returns previews, never bumps the epoch, and cannot be authorized."""
    req = base_request(ctx, "draft-1", "draft", steps(),
                       preview={"includeStepPreviews": True, "roi": [16, 16, 48, 48],
                                "zoom": 2, "returnInlineImages": True,
                                "maxImageBytes": 262144})
    path = ctx["work"] / "draft-1.json"
    path.write_text(json.dumps(req))
    res = run_json(ctx["work"], "edit", path, "--root", ctx["work"])
    assert res["phase"] == "draft" and res["status"] == "drafted"
    assert res["publicReady"] is False
    assert res["schema"] == "pixelweave.direct-edit.report/0.2"
    assert res["epoch"] == ctx["epoch"], "draft must not advance the epoch"
    names = [p["name"] for p in res["previews"]]
    assert "base-roi" in names and "candidate-candidate-a" in names, names
    assert "candidate-a-step-01" in names and "candidate-a-step-03" in names, names
    for preview in res["previews"]:
        if "data" in preview:
            raw = base64.b64decode(preview["data"])
            assert raw.startswith(b"\x89PNG"), preview["name"]
            assert preview["width"] == 48 * 2 and preview["height"] == 48 * 2

    state = run_json(ctx["work"], "direct", "show", "--project", ctx["project"])
    assert state["revision"] == ctx["revision"] and state["epoch"] == ctx["epoch"]
    assert state["revisionCount"] == 1

    # A draft can never be authorized.
    p = subprocess.run([EXE, "direct", "authorize", "--project", str(ctx["project"]),
                        "--prepared", "draft-1", "--candidate", "candidate-a",
                        "--decision-ref", "dec-draft", "--reason", "should fail"],
                       cwd=ctx["work"], capture_output=True, text=True, timeout=60)
    assert p.returncode == 2, (p.returncode, p.stdout, p.stderr)
    err = json.loads(p.stderr)
    assert err["reason"] == "DRAFT_CANNOT_AUTHORIZE", err


def test_prepare_commit_with_inline_primitives(ctx):
    """V2-G03/V2-G04: prepare -> authorize -> commit with inline warp/vector/adjust."""
    req = base_request(ctx, "prep-1", "prepare", steps(),
                       preview={"includeStepPreviews": True, "roi": [16, 16, 48, 48]})
    path = ctx["work"] / "prep-1.json"
    path.write_text(json.dumps(req))
    res = run_json(ctx["work"], "edit", path, "--root", ctx["work"])
    assert res["phase"] == "prepare" and res["status"] == "prepared"
    assert res["schema"] == "pixelweave.direct-edit.report/0.2"
    cand = res["candidates"][0]
    assert cand["candidate"] == "candidate-a"
    assert cand["unchanged"] is False and cand["changedPixels"] > 0, cand["changedPixels"]
    kinds = [entry["kind"] for entry in cand["provenance"]]
    assert kinds == ["mesh_warp", "vector", "adjust"], kinds
    diag = {c["name"]: c for c in cand["diagnostics"]["checks"]}
    assert len(diag) == 10, sorted(diag)
    for name in ("vector_seam", "warp_distortion"):
        assert name in diag, sorted(diag)
        assert diag[name]["status"] in ("passed", "warning"), diag[name]
    assert [p["name"] for p in res["previews"]][:1] == ["candidate-a-roi"]

    run_json(ctx["work"], "direct", "authorize", "--project", ctx["project"],
             "--prepared", "prep-1", "--candidate", "candidate-a",
             "--decision-ref", "dec-prep-1", "--reason", "visual review ok")
    deliver = ctx["work"] / "public.svg"
    commit = {
        "schema": WIRE,
        "phase": "commit",
        "requestId": "commit-1",
        "base": {"project": "v2proj", "revision": ctx["revision"], "epoch": ctx["epoch"]},
        "preparedRequestId": "prep-1",
        "candidate": "candidate-a",
        "decisionRef": "dec-prep-1",
    }
    cpath = ctx["work"] / "commit-1.json"
    cpath.write_text(json.dumps(commit))
    cres = run_json(ctx["work"], "edit", cpath, "--root", ctx["work"], "--deliver", deliver)
    assert cres["status"] == "published" and cres["publicReady"] is True
    assert cres["schema"] == "pixelweave.direct-edit.report/0.2"
    assert cres["audit"]["history"] == "none"
    assert cres["audit"]["overdrawPixels"] == 0
    public = deliver.read_bytes()
    assert public.count(b"<svg") == 1
    for forbidden in (b"<image", b"<metadata", b"<desc", b"<script"):
        assert forbidden not in public, forbidden
    ctx["revision"], ctx["epoch"] = cres["revision"], cres["epoch"]


def expect_edit_error(ctx, name, request, code, reason):
    path = ctx["work"] / f"{name}.json"
    path.write_text(json.dumps(request))
    p = subprocess.run([EXE, "edit", str(path), "--root", str(ctx["work"])],
                       cwd=ctx["work"], capture_output=True, text=True, timeout=120)
    assert p.returncode == code, (name, p.returncode, p.stdout, p.stderr)
    body = json.loads(p.stderr)
    assert body["reason"] == reason, (name, body)


def test_refusals(ctx):
    """V2-G02/V2-G03/V2-G04 refusal matrix on the real pipeline."""
    # Unregistered per-step submask.
    bad = base_request(ctx, "neg-submask", "prepare", [
        {"kind": "adjust", "mask": "m_missing", "guide": {"exposureEv": 0.1}}])
    expect_edit_error(ctx, "neg-submask", bad, 5, "SUBMASK_NOT_REGISTERED")

    # Dangerous SVG in an inline vector guide.
    bad = base_request(ctx, "neg-script", "prepare", [
        {"kind": "vector", "guide": {"svg": vector_svg(extra="") .replace(
            "/>", "/><script>alert(1)</script>", 1)}}])
    expect_edit_error(ctx, "neg-script", bad, 3, "SVG_UNSAFE_NODE")

    # Oversized inline SVG is rejected before rendering.
    big = vector_svg(w=8, h=8) + "<!--" + "x" * (512 * 1024) + "-->"
    bad = base_request(ctx, "neg-big", "prepare", [{"kind": "vector", "guide": {"svg": big}}])
    expect_edit_error(ctx, "neg-big", bad, 3, "SVG_COMPLEXITY_LIMIT")

    # Flipped warp grid.
    flipped = base_request(ctx, "neg-fold", "prepare", [
        {"kind": "mesh_warp", "guide": {
            "mode": "grid", "cols": 2, "rows": 2,
            "srcPoints": [[24, 24], [40, 24], [24, 40], [40, 40]],
            "dstPoints": [[40, 24], [24, 24], [24, 40], [40, 40]]}}])
    expect_edit_error(ctx, "neg-fold", flipped, 4, "WARP_FOLD_INVERTED")

    # Legacy kinds still require a registered guide id.
    bad = base_request(ctx, "neg-legacy", "prepare", [
        {"kind": "recolor", "guide": {"color": [255, 0, 0]}}])
    expect_edit_error(ctx, "neg-legacy", bad, 2, "INVALID_INPUT")

    # The 0.1.9 contract must not accept 0.2.0-only fields.
    legacy = deepcopy(base_request(ctx, "neg-v1", "prepare", [
        {"kind": "mesh_warp", "guide": {
            "mode": "grid", "cols": 2, "rows": 2,
            "srcPoints": [[24, 24], [40, 24], [24, 40], [40, 40]],
            "dstPoints": [[26, 26], [42, 26], [26, 42], [42, 42]]}}]))
    legacy["schema"] = "pixelweave/direct-edit/0.1-draft.1"
    expect_edit_error(ctx, "neg-v1", legacy, 2, "INVALID_INPUT")


def test_observe_metrics_and_mcp_images(ctx):
    """V2-G05: observe ROI read-out plus MCP image content blocks."""
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
         "params": {"name": "observe", "arguments": {
             "project": "v2proj",
             "view": {"crop": [20, 20, 24, 24], "zoom": 4, "sampleMetrics": True,
                      "returnInlineImage": True}}}},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
         "params": {"name": "edit", "arguments": base_request(
             ctx, "draft-mcp", "draft",
             [{"kind": "vector", "guide": {"svg": vector_svg(), "blendMode": "normal"}}],
             preview={"returnInlineImages": True, "roi": [16, 16, 48, 48]})}},
    ]
    replies = rpc_session(ctx["work"], "mcp", messages)
    assert len(replies) == 3
    tools = replies[0]["result"]["tools"]
    edit = next(t for t in tools if t["name"] == "edit")
    branches = edit["inputSchema"]["oneOf"]
    assert len(branches) == 11, [b["properties"]["phase"] for b in branches]
    phases = [b["properties"]["phase"]["const"] for b in branches]
    assert phases == ["prepare", "commit", "draft", "prepare", "commit", "draft", "prepare", "commit", "draft", "prepare", "commit"], phases
    readonly_tools = {t["name"] for t in tools if t["annotations"]["readOnlyHint"] is True}
    write_tools = {t["name"] for t in tools if t["annotations"]["readOnlyHint"] is False}
    assert readonly_tools == {"observe", "verify", "audit"}, readonly_tools
    assert write_tools == {"edit", "convert", "render"}, write_tools

    obs = replies[1]["result"]
    assert obs["isError"] is False
    metrics = obs["structuredContent"]["metrics"]
    assert metrics["colorStats"]["pixels"] == 24 * 24
    mean = metrics["colorStats"]["meanRgb"]
    assert all(0.0 <= c <= 1.0 for c in mean), mean
    assert len(metrics["colorStats"]["palette"]) >= 1
    psf = metrics["camera"]["estimatedPsfSigma"]
    assert 0.25 <= psf <= 1.45, psf
    light = metrics["lighting"]["estimatedLightDir"]
    assert abs(sum(v * v for v in light) - 1.0) < 1e-2, light
    images = [c for c in obs["content"] if c["type"] == "image"]
    assert len(images) == 1 and images[0]["mimeType"] == "image/png"
    assert base64.b64decode(images[0]["data"]).startswith(b"\x89PNG")

    draft = replies[2]["result"]
    assert draft["isError"] is False, draft
    assert draft["structuredContent"]["status"] == "drafted"
    draft_images = [c for c in draft["content"] if c["type"] == "image"]
    assert len(draft_images) >= 2, len(draft_images)
    frame = json.dumps(replies[2])
    assert len(frame.encode()) < 8 << 20, "MCP frame must stay under the 8 MiB budget"
    # Regression: MCP must transmit each PNG base64 payload ONCE (no 3x duplication into text/structuredContent).
    obs_frame = json.dumps(replies[1])
    assert "data" not in obs["structuredContent"]["image"], "structuredContent duplicated observe base64"
    assert obs_frame.count(images[0]["data"]) == 1, "observe base64 appeared more than once in MCP frame"
    for p in draft["structuredContent"]["previews"]:
        assert "data" not in p, f"structuredContent duplicated preview base64 for {p['name']}"
    for img in draft_images:
        assert frame.count(img["data"]) == 1, "draft preview base64 appeared more than once in MCP frame"


def test_audit_regressions(ctx):
    """Permanent regressions for audited P0/P1/P2 fixes."""
    # 1. draft must NOT pollute root_/objects/ with blobs.
    objs_before = set(os.listdir(ctx["project"] / "objects"))
    req = base_request(ctx, "draft-no-obj", "draft", [
        {"kind": "vector", "guide": {"svg": vector_svg(fill="#11aa44"), "blendMode": "normal"}},
        {"kind": "repair", "mask": "m_right", "guide": {"quality": "preview", "seed": 5}},
    ], preview={"roi": [16, 16, 48, 48], "returnInlineImages": True})
    p = ctx["work"] / "draft-no-obj.json"
    p.write_text(json.dumps(req))
    res = run_json(ctx["work"], "edit", p, "--root", ctx["work"])
    assert res["status"] == "drafted"
    objs_after = set(os.listdir(ctx["project"] / "objects"))
    assert objs_after == objs_before, f"draft wrote unexpected objects: {objs_after - objs_before}"

    # 2. repair with changes[k].mask must strictly honor W_k (zero leak outside m_right: x >= 48).
    rep_req = base_request(ctx, "prep-rep-submask", "prepare", [
        {"kind": "repair", "mask": "m_right", "guide": {"quality": "preview", "seed": 11}}])
    rp = ctx["work"] / "prep-rep-submask.json"
    rp.write_text(json.dumps(rep_req))
    rep_res = run_json(ctx["work"], "edit", rp, "--root", ctx["work"])
    cb = rep_res["candidates"][0]["changedBounds"]
    assert cb[0] >= 48, f"repair leaked left of m_right submask (x>=48): changedBounds={cb}"

    # 3. Total inline guides > 2 MiB across steps must refuse with SVG_COMPLEXITY_LIMIT.
    pad = "<!--" + "a" * (480 * 1024) + "-->"
    # Use whitespace padding (valid SVG, no comment) so per-step check passes (<512 KiB)
    # while cumulative 5 steps (~2.3 MiB) trigger the 2 MiB total inline guide limit.
    big_step_svg = vector_svg(w=8, h=8) + (" " * (480 * 1024))
    too_big = base_request(ctx, "neg-total-2mb", "prepare", [
        {"kind": "vector", "guide": {"svg": big_step_svg}} for _ in range(5)])
    expect_edit_error(ctx, "neg-total-2mb", too_big, 3, "SVG_COMPLEXITY_LIMIT")

    # 4. mesh_warp ribbon accepts nu/nv and warp_distortion reports true Jacobian stretch > 4x.
    stretch_req = base_request(ctx, "prep-warp-jac", "prepare", [
        {"kind": "mesh_warp", "guide": {
            "mode": "ribbon",
            "srcCenterline": [[24, 32], [32, 32]],
            "dstCenterline": [[20, 32], [60, 32]],
            "srcWidths": [8, 8], "dstWidths": [8, 8],
            "nu": 12, "nv": 6, "featherPx": 2.0, "matchLighting": "none"}}])
    sp = ctx["work"] / "prep-warp-jac.json"
    sp.write_text(json.dumps(stretch_req))
    sres = run_json(ctx["work"], "edit", sp, "--root", ctx["work"])
    diag = {c["name"]: c for c in sres["candidates"][0]["diagnostics"]["checks"]}
    wd = diag["warp_distortion"]
    assert wd["status"] == "warning" and wd["maxStretchRatio"] > 4.0 and wd["measuredCells"] > 0, wd

    # 5. vector_seam must audit the actually-changed edge inside a larger write_mask.
    seam_req = base_request(ctx, "prep-inner-seam", "prepare", [
        {"kind": "vector", "guide": {
            "svg": vector_svg(x=28, y=28, w=20, h=20, fill="#ffffff"),
            "blendMode": "normal", "featherPx": 0.0, "matchCamera": False}}])
    smp = ctx["work"] / "prep-inner-seam.json"
    smp.write_text(json.dumps(seam_req))
    smres = run_json(ctx["work"], "edit", smp, "--root", ctx["work"])
    sdiag = {c["name"]: c for c in smres["candidates"][0]["diagnostics"]["checks"]}
    assert sdiag["vector_seam"]["boundaryPixels"] > 40, sdiag["vector_seam"]
    assert sdiag["vector_seam"]["maxStep"] > 0.2, sdiag["vector_seam"]

    # 6. observe zoom bounds & grid & maxImageBytes.
    bad_view = ctx["work"] / "bad_view.json"
    bad_view.write_text(json.dumps({"crop": [20, 20, 16, 16], "zoom": 64, "returnInlineImage": True}))
    run_json(ctx["work"], "direct", "observe", "--project", ctx["project"],
             "--view", bad_view, expect_code=2)
    grid_view = ctx["work"] / "grid_view.json"
    grid_view.write_text(json.dumps({"crop": [20, 20, 16, 16], "zoom": 4, "grid": 4,
                                     "returnInlineImage": True, "maxImageBytes": 16384}))
    g_obs = run_json(ctx["work"], "direct", "observe", "--project", ctx["project"], "--view", grid_view)
    assert "data" in g_obs["image"] and g_obs["image"]["width"] == 64

    # 7. privacy=redacted with 0.2.0 vector + repair passes 3-counterfactual proof.
    make_png(ctx["work"] / "m_sens.png", 96, 96, 0,
             lambda x, y: 255 if (34 <= x < 46 and 34 <= y < 46) else 0)
    make_png(ctx["work"] / "m_sens_fill.png", 96, 96, 0,
             lambda x, y: 255 if (32 <= x < 48 and 32 <= y < 48) else 0)
    run_json(ctx["work"], "direct", "mask", ctx["work"] / "m_sens.png",
             "--project", ctx["project"], "--name", "m_sens")
    m_res = run_json(ctx["work"], "direct", "mask", ctx["work"] / "m_sens_fill.png",
                     "--project", ctx["project"], "--name", "m_sens_fill")
    ctx["epoch"] = m_res["epoch"]
    red_req = base_request(ctx, "prep-v2-redacted", "prepare", [
        {"kind": "repair", "mask": "m_sens_fill",
         "guide": {"sensitiveMask": "m_sens", "marginPx": 1,
                   "quality": "preview", "seed": 19}},
        {"kind": "vector", "mask": "m_sens_fill",
         "guide": {"svg": vector_svg(x=34, y=34, w=12, h=12, fill="#406080"),
                   "blendMode": "normal", "featherPx": 1.0, "matchCamera": True}},
    ], output={"format": "svg", "precision": "srgb8-exact", "privacy": "redacted"})
    rrp = ctx["work"] / "prep-v2-redacted.json"
    rrp.write_text(json.dumps(red_req))
    rres = run_json(ctx["work"], "edit", rrp, "--root", ctx["work"])
    proof = rres["candidates"][0]["privacyProof"]
    assert proof["status"] == "passed" and proof["counterfactuals"] == 3 and proof["byteIdentical"], proof

    # 8. Disjoint textureSourceMask on synthesize actually transfers donor variation.
    make_png(ctx["work"] / "m_donor.png", 96, 96, 0,
             lambda x, y: 255 if (4 <= x < 14 and 4 <= y < 14) else 0)
    run_json(ctx["work"], "direct", "mask", ctx["work"] / "m_donor.png",
             "--project", ctx["project"], "--name", "m_donor")
    g_base = {"centerline": [[32, 22], [32, 54]], "widthProfile": [6, 6], "seed": 7}
    g_tex = dict(g_base, textureSourceMask="m_donor")
    (ctx["work"] / "g_synth_base.json").write_text(json.dumps(g_base))
    (ctx["work"] / "g_synth_tex.json").write_text(json.dumps(g_tex))
    run_json(ctx["work"], "direct", "guide", ctx["work"] / "g_synth_base.json",
             "--project", ctx["project"], "--name", "g_synth_base")
    g_res = run_json(ctx["work"], "direct", "guide", ctx["work"] / "g_synth_tex.json",
                     "--project", ctx["project"], "--name", "g_synth_tex")
    ctx["epoch"] = g_res["epoch"]
    sb_p = ctx["work"] / "prep-sb.json"
    st_p = ctx["work"] / "prep-st.json"
    sb_p.write_text(json.dumps(base_request(ctx, "prep-sb", "prepare",
                                            [{"kind": "synthesize", "guide": "g_synth_base"}])))
    st_p.write_text(json.dumps(base_request(ctx, "prep-st", "prepare",
                                            [{"kind": "synthesize", "guide": "g_synth_tex"}])))
    rb = run_json(ctx["work"], "edit", sb_p, "--root", ctx["work"])
    rt = run_json(ctx["work"], "edit", st_p, "--root", ctx["work"])
    assert rb["candidates"][0]["bindingDigest"] != rt["candidates"][0]["bindingDigest"], \
        "disjoint textureSourceMask had no effect on synthesize output"


def main():
    import tempfile
    with tempfile.TemporaryDirectory(prefix="pw-v2-") as tmp:
        ctx = setup_project(Path(tmp))
        test_draft_previews_and_no_ledger(ctx)
        test_prepare_commit_with_inline_primitives(ctx)
        test_refusals(ctx)
        test_observe_metrics_and_mcp_images(ctx)
        test_audit_regressions(ctx)
    print("direct_v2_contract ok")


if __name__ == "__main__":
    main()
