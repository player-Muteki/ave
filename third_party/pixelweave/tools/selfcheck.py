"""Verify a Pixelweave 0.4.1 installation end-to-end (offline, zero third-party deps)."""
import argparse
import base64
from hashlib import sha256
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib


SHARE = Path(__file__).resolve().parent
EXE = SHARE.parents[1] / "bin" / ("pixelweave.exe" if sys.platform == "win32" else "pixelweave")

# Minimal valid 32x32 baseline RGB JPEG fixture (894 bytes, generated offline).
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


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def execute(root, *args, message=None):
    p = subprocess.run([EXE, *map(str, args)], cwd=root, input=message, capture_output=True, timeout=60)
    if p.returncode:
        raise RuntimeError(f"{args[0]} failed ({p.returncode}) {p.stderr.decode(errors='replace')}")
    return p.stdout


def rpc_session(root, protocol, messages):
    data = ("\n".join(json.dumps(m) for m in messages) + "\n").encode("utf-8")
    out = execute(root, "serve", "--stdio", "--root", str(root), "--protocol", protocol, message=data)
    return [json.loads(line) for line in out.decode("utf-8").splitlines() if line.strip()]


def rpc(root, protocol, method, **params):
    replies = rpc_session(root, protocol, [{"jsonrpc": "2.0", "id": 1, "method": method, "params": params}])
    require(len(replies) == 1, f"unexpected rpc reply count: {replies}")
    reply = replies[0]
    require(reply.get("id") == 1 and reply.get("jsonrpc") == "2.0" and "result" in reply, str(reply))
    return reply["result"]


def contracts(root, build):
    version = build["version"]
    require(execute(root, "--version").decode().strip() == "pixelweave " + version,
            "CLI version mismatch")

    # Verify both frozen 0.4 and backward-compat 0.2 direct-edit manifests
    manifests = {}
    for ver, expected_proto in (
        ("0.4", "pixelweave/direct-edit/0.4"),
        ("0.2", "pixelweave/direct-edit/0.2"),
    ):
        mpath = SHARE / f"manifest-direct-edit-{ver}.json"
        require(mpath.is_file(), f"missing installed manifest {mpath.name}")
        reg = json.loads(mpath.read_bytes())
        require(reg["protocol"] == expected_proto, f"wrong protocol in {mpath.name}")
        require(reg["writeTools"] == ["edit"], f"unexpected writeTools in {mpath.name}")
        require(len(reg["schemas"]) == 3, f"expected 3 schemas in {mpath.name}")
        for name, entry in sorted(reg["schemas"].items()):
            sfile = SHARE / name
            require(sfile.is_file(), f"missing installed schema {name}")
            require(digest(sfile) == entry["sha256"], f"sha256 mismatch for {name}")
            require(json.loads(sfile.read_bytes())["$id"] == entry["uri"], f"$id mismatch for {name}")
        manifests[ver] = (mpath, reg)

    # Verify direct-edit JSON-RPC capabilities
    dcaps = rpc(root, "direct-edit", "capabilities")
    require(dcaps["version"] == version, "capabilities version mismatch")
    require(dcaps["protocol4"] == "pixelweave/direct-edit/0.4", "missing protocol4")
    require(dcaps["contract4Sha256"] == digest(manifests["0.4"][0]), "contract4Sha256 mismatch")
    require(dcaps["contractSha256"] == digest(manifests["0.2"][0]), "contractSha256 mismatch")
    require(dcaps["writeMethods"] == ["edit"], f"unexpected writeMethods: {dcaps['writeMethods']}")
    require(set(dcaps["methods"]) == {"capabilities", "convert", "observe", "edit", "verify", "render", "audit"},
            f"unexpected RPC methods: {dcaps['methods']}")

    # Verify installed skill files
    for skill in ("skill/SKILL.md", "skill/mcp.json"):
        require((SHARE / skill).is_file(), f"missing installed skill file {skill}")
    skill_text = (SHARE / "skill/SKILL.md").read_text(encoding="utf-8")
    require("pixelweave-direct-edit" in skill_text and "compare-roi.png" in skill_text,
            "installed SKILL.md is out of date")

    # Verify MCP 6-tool surface and corrected annotations
    mcp_tools = rpc(root, "mcp", "tools/list")["tools"]
    names = {t["name"] for t in mcp_tools}
    require(names == {"convert", "observe", "edit", "verify", "render", "audit"}, f"unexpected MCP tools: {names}")
    ro_tools = {t["name"] for t in mcp_tools if t.get("annotations", {}).get("readOnlyHint") is True}
    rw_tools = {t["name"] for t in mcp_tools if t.get("annotations", {}).get("readOnlyHint") is False}
    require(ro_tools == {"observe", "verify", "audit"}, f"unexpected readOnly tools: {ro_tools}")
    require(rw_tools == {"edit", "convert", "render"}, f"unexpected file/ledger write tools: {rw_tools}")

    edit_tool = next(t for t in mcp_tools if t["name"] == "edit")
    branches = edit_tool["inputSchema"]["oneOf"]
    v4_branches = [b for b in branches if b["properties"]["schema"]["const"] == "pixelweave/direct-edit/0.4"]
    require(len(v4_branches) == 3, f"expected 3 v0.4 branches in MCP edit schema, got {len(v4_branches)}")
    v4_commit = next(b for b in v4_branches if b["properties"]["phase"]["const"] == "commit")
    require("deliverDir" in v4_commit["properties"] and "compress" in v4_commit["properties"],
            "MCP 0.4 commit schema missing deliverDir/compress")

    audit_tool = next(t for t in mcp_tools if t["name"] == "audit")
    require("oneOf" in audit_tool["inputSchema"] and len(audit_tool["inputSchema"]["oneOf"]) == 2,
            "MCP audit schema must offer project and standalone branches")
    return {"direct-edit/0.4": dcaps["methods"], "mcpTools": sorted(names)}


def make_png(file, w, h, color_type, pixel_fn):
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
    file.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw)))
        + chunk(b"IEND", b"")
    )


def exercise(root, build):
    def run(*args):
        return json.loads(execute(root, *args).decode("utf-8"))

    def write(name, spec):
        (root / name).write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")

    # 1. Synthetic PNG (64x64) + mask
    make_png(root / "source.png", 64, 64, 2,
             lambda x, y: (45 + (x * 3) % 160, 75 + (y * 2) % 140, 120 + ((x + y) % 80)))
    make_png(root / "edit.png", 64, 64, 0,
             lambda x, y: 255 if (16 <= x < 48 and 16 <= y < 48) else 0)

    # 2. Convert PNG -> banded lossless SVG -> render PNG -> standalone audit
    conv_out = execute(root, "convert", "source.png", "--mode", "exact", "--order", "bands",
                       "-o", "source_bands.svg").decode("utf-8")
    require("max_error=0" in conv_out and "changed=0" in conv_out, f"convert failed: {conv_out}")
    rend = run("render", "source_bands.svg", "source_rendered.png")
    require(rend["status"] == "rendered" and rend["publicReady"], f"render failed: {rend}")
    aud = run("audit", "source_bands.svg", "--reference", "source.png")
    require(aud["status"] == "passed" and aud["publicReady"], f"standalone audit failed: {aud}")

    # 3. Native JPEG convert + import (when JPEG backend is active)
    jpeg_status = "skipped"
    if build.get("dependencies", {}).get("jpeg", "none") != "none":
        (root / "photo.jpg").write_bytes(base64.b64decode(SAMPLE_JPEG_B64))
        jconv = execute(root, "convert", "photo.jpg", "--mode", "exact", "-o", "photo.svg").decode("utf-8")
        require("max_error=0" in jconv, f"JPEG convert failed: {jconv}")
        jimp = run("import", "photo.jpg", "--project", "jpg_proj", "--name", "jpg_proj")
        require(jimp["docClass"] == "A" and jimp["width"] == 32 and jimp["height"] == 32, f"JPEG import failed: {jimp}")
        jpeg_status = "passed"

    # 4. Unified 0.4 project workflow: import -> mask -> observe -> draft -> prepare -> authorize -> MCP commit
    imp = run("import", "source.png", "--project", "demo", "--name", "demo")
    require(imp["docClass"] == "A" and imp["revision"] == "r01", f"import failed: {imp}")
    run("mask", "edit.png", "--project", "demo", "--name", "m1")
    st = run("show", "--project", "demo")
    epoch0 = st["epoch"]

    # Observe via MCP: verify pixelValues (non-colliding with pixels SHA-256) + inline image block
    mcp_obs = rpc(root, "mcp", "tools/call", name="observe", arguments={
        "project": "demo",
        "view": {"crop": [16, 16, 16, 16], "zoom": 2, "sampleMetrics": True,
                 "includePixels": True, "returnInlineImage": True},
    })
    require(mcp_obs["isError"] is False, f"MCP observe failed: {mcp_obs}")
    obs_sc = mcp_obs["structuredContent"]
    require(isinstance(obs_sc["pixels"], str) and len(obs_sc["pixels"]) == 64, "observe pixels digest broken")
    require("pixelValues" in obs_sc and len(obs_sc["pixelValues"]["rows"]) == 16, "observe pixelValues missing")
    require(obs_sc.get("spanCount", 0) > 0 and obs_sc.get("tileSize") == 64, "observe spanCount missing")
    obs_imgs = [c for c in mcp_obs["content"] if c.get("type") == "image"]
    require(len(obs_imgs) == 1 and "data" not in obs_sc.get("image", {}), "MCP observe image block invalid")

    # Draft 0.4 with includeContext=true -> compare-roi.png + context-1x.png, zero epoch bump
    changes = [
        {"kind": "mesh_warp", "guide": {
            "mode": "handles", "cols": 10, "rows": 10,
            "pins": [{"at": [18, 18], "radius": 6}],
            "handles": [{"at": [32, 32], "delta": [3, -2], "radius": 10, "mode": "push"}],
            "featherPx": 1.5,
        }},
        {"kind": "sculpt", "guide": {
            "shapes": [{"type": "capsule", "points": [[24, 34], [40, 34]], "radius": 4, "height": 1.2}],
            "lightDir": [0.3, -0.5, 0.8],
        }},
        {"kind": "adjust", "guide": {"exposureEv": 0.15, "featherPx": 2.0}},
    ]
    draft_req = {
        "schema": "pixelweave/direct-edit/0.4",
        "phase": "draft",
        "requestId": "sc-v4-draft",
        "base": {"project": "demo", "revision": "r01", "epoch": epoch0},
        "intent": "Selfcheck 0.4 draft with handles, sculpt, and context preview",
        "selection": {"bounds": [16, 16, 32, 32], "mask": "m1", "protect": "none"},
        "changes": changes,
        "output": {"format": "svg", "order": "bands"},
        "preview": {"includeContext": True, "roi": [16, 16, 32, 32], "zoom": 2, "returnInlineImages": True},
    }
    write("v4_draft.json", draft_req)
    drafted = run("edit", "v4_draft.json", "--root", ".", "--preview-dir", "draft_prev")
    require(drafted["status"] == "drafted" and not drafted["publicReady"], f"draft failed: {drafted}")
    require(drafted["epoch"] == epoch0, "draft advanced epoch")
    require((root / "draft_prev" / "compare-roi.png").is_file(), "draft missing compare-roi.png")
    require((root / "draft_prev" / "context-1x.png").is_file(), "draft missing context-1x.png")

    bad_auth = subprocess.run(
        [EXE, "authorize", "--project", "demo", "--prepared", "sc-v4-draft",
         "--candidate", "candidate-a", "--decision-ref", "sc-bad", "--reason", "must fail"],
        cwd=root, capture_output=True, timeout=60,
    )
    require(bad_auth.returncode == 2 and b"DRAFT_CANNOT_AUTHORIZE" in bad_auth.stderr,
            "draft must never be authorizable")

    # Prepare 0.4 -> 10 diagnostics -> authorize -> MCP commit with deliverDir + compress
    prep_req = dict(draft_req, phase="prepare", requestId="sc-v4-prep", candidates=1)
    prep_req.pop("preview")
    write("v4_prep.json", prep_req)
    prepared = run("edit", "v4_prep.json", "--root", ".")
    require(prepared["status"] == "prepared" and not prepared["publicReady"], f"prepare failed: {prepared}")
    checks = {c["name"]: c for c in prepared["candidates"][0]["diagnostics"]["checks"]}
    require(len(checks) == 10 and "vector_seam" in checks and "warp_distortion" in checks,
            f"expected 10 diagnostic checks, got {sorted(checks)}")

    run("authorize", "--project", "demo", "--prepared", "sc-v4-prep",
        "--candidate", "candidate-a", "--decision-ref", "sc-dec-1", "--reason", "selfcheck")

    mcp_commit = rpc(root, "mcp", "tools/call", name="edit", arguments={
        "schema": "pixelweave/direct-edit/0.4",
        "phase": "commit",
        "requestId": "sc-v4-commit",
        "base": {"project": "demo", "revision": "r01", "epoch": epoch0},
        "preparedRequestId": "sc-v4-prep",
        "candidate": "candidate-a",
        "decisionRef": "sc-dec-1",
        "deliverDir": "mcp_bundle",
        "compress": True,
    })
    require(mcp_commit["isError"] is False, f"MCP commit failed: {mcp_commit}")
    csc = mcp_commit["structuredContent"]
    require(csc["status"] == "published" and csc["publicReady"] is True and "bundle" in csc,
            f"MCP commit did not publish bundle: {csc}")
    for fname in ("original.png", "original.svgz", "edited.svgz", "edited.png"):
        require((root / "mcp_bundle" / fname).is_file(), f"missing bundle artifact {fname}")

    # Standalone deliver-bundle --compress + MCP standalone audit + MCP overwrite protection
    run("deliver-bundle", "--project", "demo", "--output", "cli_bundle", "--compress", "--order", "bands")
    mcp_aud = rpc(root, "mcp", "tools/call", name="audit", arguments={
        "file": "source_bands.svg", "reference": "source.png",
    })
    require(mcp_aud["isError"] is False and mcp_aud["structuredContent"]["status"] == "passed",
            f"MCP standalone audit failed: {mcp_aud}")

    # MCP convert/render must refuse silent overwrite when force is omitted
    mcp_dup = rpc(root, "mcp", "tools/call", name="convert", arguments={
        "input": "source.png", "output": "source_bands.svg", "mode": "spans",
    })
    require(mcp_dup["isError"] is True and mcp_dup["structuredContent"]["reason"] == "INVALID_INPUT",
            f"MCP convert silently overwrote existing file: {mcp_dup}")
    mcp_force = rpc(root, "mcp", "tools/call", name="convert", arguments={
        "input": "source.png", "output": "source_bands.svg", "mode": "spans", "order": "bands", "force": True,
    })
    require(mcp_force["isError"] is False and mcp_force["structuredContent"]["order"] == "bands",
            f"MCP convert force=true failed: {mcp_force}")

    # Pack / unpack / undo / restore / redo round-trip
    pack = run("pack", "--project", "demo", "--output", "demo.pwproject")
    restored = run("unpack", "demo.pwproject", "--project", "restored")
    require(pack["archiveSeal"] == restored["archiveSeal"], "archive seal mismatch")
    rst = run("show", "--project", "restored")
    back = run("undo", "--project", "restored", "--revision", rst["revision"], "--epoch", str(rst["epoch"]))
    require(back["revision"] == "r01", f"undo failed: {back}")
    run("restore", "--original", "--project", "restored", "--output", "restored_orig.png")
    require(digest(root / "restored_orig.png") == digest(root / "source.png"), "restored original mismatch")
    fwd = run("redo", "--project", "restored", "--revision", back["revision"], "--epoch", str(back["epoch"]))
    require(fwd["revision"] == rst["revision"], f"redo failed: {fwd}")

    return {
        "convertBands": "passed",
        "jpeg": jpeg_status,
        "observe": "passed",
        "draft": "passed",
        "diagnostics": len(checks),
        "mcpCommitBundle": "passed",
        "mcpAudit": "passed",
        "mcpNoOverwrite": "passed",
        "recovery": "passed",
    }


def check(root):
    build = json.loads((SHARE / "build-info.json").read_bytes())
    for name, key in build["tools"].items():
        require(digest(SHARE / name) == key, f"installed tool mismatch {name}")
    found = shutil.which(EXE.name)
    target = Path(found).resolve() if found else None
    return {
        "status": "passed",
        "version": build["version"],
        "executableSha256": digest(EXE),
        "executable": str(EXE.resolve()),
        "pathExecutable": str(target) if target else None,
        "pathMatches": EXE.resolve() == target,
        "compiler": build["compiler"],
        "dependencies": build["dependencies"],
        "capabilities": contracts(root, build),
        "synthetic": exercise(root, build),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--example", type=Path, help="keep generated fixtures in a new private folder")
    args = parser.parse_args()
    try:
        if args.example:
            args.example.mkdir(mode=0o700)
            report = check(args.example.resolve())
        else:
            with tempfile.TemporaryDirectory(prefix="pixelweave-check-") as tmp:
                report = check(Path(tmp))
    except (OSError, RuntimeError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError) as e:
        print(json.dumps({"status": "failed", "message": str(e)}), file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
