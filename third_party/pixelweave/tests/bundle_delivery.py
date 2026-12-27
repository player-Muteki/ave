"""End-to-end 0.3.0 4-artifact bundle delivery & 7-tool MCP contract test."""
import json
import subprocess
import tempfile
from pathlib import Path

from direct_edit import EXE, make_png, rpc_session, run_json

SCHEMA3 = "pixelweave/direct-edit/0.3"


def main():
    with tempfile.TemporaryDirectory(prefix="pw-v30-bundle-") as td:
        w = Path(td)

        # 1. Create original.png (64x64 two-tone pattern)
        src_png = w / "original.png"
        make_png(src_png, 64, 64, 2,
                 lambda x, y: (40 + x * 2, 70 + y * 2, 120 + ((x + y) % 16)))
        orig_bytes = src_png.read_bytes()

        # 2. Verify MCP 7-tool list + single write tool invariant
        tools_reply = rpc_session(w, "mcp", [
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
        ])[0]
        tools = tools_reply["result"]["tools"]
        names = {t["name"] for t in tools}
        assert names == {"convert", "observe", "edit", "verify", "render", "audit"}, names
        readonly_tools = {t["name"] for t in tools if t["annotations"].get("readOnlyHint")}
        write_tools = {t["name"] for t in tools if not t["annotations"].get("readOnlyHint")}
        assert readonly_tools == {"observe", "verify", "audit"}, readonly_tools
        assert write_tools == {"edit", "convert", "render"}, write_tools

        # 3. Call MCP `convert` (PNG -> pure-vector SVG) and `render` (SVG -> PNG)
        conv_rep, rend_rep = rpc_session(w, "mcp", [
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "convert", "arguments": {"input": "original.png", "output": "converted.svg", "mode": "spans"}}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
             "params": {"name": "render", "arguments": {"input": "converted.svg", "output": "rendered.png"}}},
        ])
        assert conv_rep["result"]["structuredContent"]["status"] == "ok"
        assert rend_rep["result"]["structuredContent"]["status"] == "ok"
        assert (w / "converted.svg").is_file()
        assert (w / "rendered.png").is_file()
        assert "<image" not in (w / "converted.svg").read_text()

        # 4. Flat CLI import -> observe -> draft -> prepare -> authorize -> commit --deliver-dir
        imp = run_json(w, "import", src_png, "--project", w / "proj", "--name", "proj")
        assert imp["docClass"] == "A"
        rev = imp["revision"]
        epoch = imp["epoch"]

        # Mask covering [16..48, 16..48]
        mask_png = w / "mask.png"
        make_png(mask_png, 64, 64, 0, lambda x, y: 255 if (16 <= x < 48 and 16 <= y < 48) else 0)
        run_json(w, "mask", mask_png, "--project", w / "proj", "--name", "m1")
        st = run_json(w, "show", "--project", w / "proj")
        epoch = st["epoch"]

        base = {"project": "proj", "revision": rev, "epoch": epoch}
        sel = {"bounds": [16, 16, 32, 32], "mask": "m1", "protect": "none"}
        changes = [{"kind": "adjust", "guide": {"exposureEv": 0.25, "featherPx": 2}}]
        out_spec = {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"}

        # Draft (0.3 schema, zero ledger mutation)
        draft_req = w / "draft.json"
        draft_req.write_text(json.dumps({
            "schema": SCHEMA3, "phase": "draft", "requestId": "d1", "base": base,
            "intent": "paint red square", "selection": sel, "changes": changes, "output": out_spec
        }))
        dres = run_json(w, "edit", draft_req, "--root", w)
        assert dres["schema"] == "pixelweave.direct-edit.report/0.3"
        assert dres["status"] == "drafted", dres

        # Prepare
        prep_req = w / "prep.json"
        prep_req.write_text(json.dumps({
            "schema": SCHEMA3, "phase": "prepare", "requestId": "p1", "base": base,
            "intent": "paint red square", "selection": sel, "changes": changes,
            "candidates": 1, "output": out_spec
        }))
        pres = run_json(w, "edit", prep_req, "--root", w)
        assert pres["schema"] == "pixelweave.direct-edit.report/0.3"
        assert pres["status"] == "prepared"

        # Authorize + Commit with --deliver-dir (4-artifact atomic bundle!)
        run_json(w, "authorize", "--project", w / "proj", "--prepared", "p1",
                 "--candidate", "candidate-a", "--decision-ref", "dec1", "--reason", "ok")
        st2 = run_json(w, "show", "--project", w / "proj")
        commit_req = w / "commit.json"
        commit_req.write_text(json.dumps({
            "schema": SCHEMA3, "phase": "commit", "requestId": "c1",
            "base": {"project": "proj", "revision": st2["revision"], "epoch": st2["epoch"]},
            "preparedRequestId": "p1", "candidate": "candidate-a", "decisionRef": "dec1"
        }))
        bundle_dir = w / "bundle"
        cres = run_json(w, "edit", commit_req, "--root", w, "--deliver-dir", bundle_dir)
        assert cres["schema"] == "pixelweave.direct-edit.report/0.3"
        assert cres["status"] == "published" and cres["publicReady"] is True
        assert "bundle" in cres

        # Verify all 4 files exist and pass strict invariants
        for fname in ("original.png", "original.svg", "edited.svg", "edited.png"):
            fp = bundle_dir / fname
            assert fp.is_file() and fp.stat().st_size > 0, fname
        assert (bundle_dir / "original.png").read_bytes() == orig_bytes
        for svgn in ("original.svg", "edited.svg"):
            xml = (bundle_dir / svgn).read_text()
            assert "<image" not in xml and "<desc" not in xml and "<metadata" not in xml and "<script" not in xml
        assert (bundle_dir / "original.svg").read_bytes() != (bundle_dir / "edited.svg").read_bytes()
        assert (bundle_dir / "original.png").read_bytes() != (bundle_dir / "edited.png").read_bytes()

        # Independent standalone audit: edited.svg vs edited.png
        aud = run_json(w, "audit", bundle_dir / "edited.svg", "--reference", bundle_dir / "edited.png")
        assert aud["status"] == "passed" and aud["publicReady"] is True

        # Standalone deliver-bundle CLI subcommand
        bundle2 = w / "bundle2"
        b2 = run_json(w, "deliver-bundle", "--project", w / "proj", "--output", bundle2)
        assert b2["status"] == "published"
        assert (bundle2 / "edited.svg").read_bytes() == (bundle_dir / "edited.svg").read_bytes()
        assert (bundle2 / "edited.png").read_bytes() == (bundle_dir / "edited.png").read_bytes()

        print("bundle_delivery: ALL PASSED")


if __name__ == "__main__":
    main()
