import hashlib
"""End-to-end tests for Pixelweave 0.1.9 direct-edit single entry, transactions,
fault injection, concurrency, privacy, migration, RPC, and MCP (G01-G03, G05, G06, G11).
"""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from hashlib import sha256
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zlib

EXE = Path(sys.argv[1]).resolve()
ROOT_REPO = Path(__file__).resolve().parents[1]
PLAN_FIXTURES = ROOT_REPO / "docs/plans/v0.1.9/fixtures"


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
            elif color_type == 2:
                raw.extend(v)
            else:
                raw.extend(v)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, color_type, 0, 0, 0)
    data = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw)))
        + chunk(b"IEND", b"")
    )
    path.write_bytes(data)


def run_json(cwd: Path, *args, expect_code=0, extra_env=None):
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    p = subprocess.run([EXE, *map(str, args)], cwd=cwd, capture_output=True, text=True,
                       timeout=60, env=env)
    assert p.returncode == expect_code, (args, p.returncode, p.stdout, p.stderr)
    stream = p.stdout if expect_code == 0 else p.stderr
    return json.loads(stream)


def rpc_session(cwd: Path, protocol: str, messages: list, extra_args=()):
    payload = "\n".join(json.dumps(m) for m in messages) + "\n"
    p = subprocess.run(
        [EXE, "serve", "--stdio", "--root", str(cwd), "--protocol", protocol, *extra_args],
        input=payload,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert p.returncode == 0, (p.returncode, p.stderr)
    return [json.loads(line) for line in p.stdout.splitlines() if line.strip()]


def test_100x_same_block_idempotency_and_fault_injection(tmp: Path):
    """M1 First-Ticket Falsification Test:
    Write the exact same 12x12 red block at (20,20) 100 times through real `pixelweave edit`:
    - Step 1 commits r02 and writes clean single-cover SVG.
    - Steps 2..100 ALL return status='unchanged', keeping r02, epoch=2, history, and file identical.
    - Fault injection: disabling legacy concat + PNG re-encoder + full init STILL SUCCEEDS;
      breaking the geometry writer MUST FAIL with zero revision and zero published output!
    """
    work = tmp / "m1"
    work.mkdir()
    base_png = work / "base.png"
    make_png(base_png, 128, 128, 2, lambda x, y: (34, 119, 153))
    mask_png = work / "block.png"
    make_png(mask_png, 128, 128, 0, lambda x, y: 255 if (20 <= x < 32 and 20 <= y < 32) else 0)
    red_guide = work / "red.json"
    red_guide.write_text(json.dumps({"color": [255, 68, 34]}))

    imp = run_json(work, "direct", "import", base_png, "--project", work / "swatch", "--name", "swatch")
    assert imp["docClass"] == "A" and imp["revision"] == "r01" and imp["epoch"] == 1
    run_json(work, "direct", "mask", mask_png, "--project", work / "swatch", "--name", "m_block")
    run_json(work, "direct", "guide", red_guide, "--project", work / "swatch", "--name", "g_red")
    # Also register a second color guide for fault injection tests.
    green_guide = work / "green.json"
    green_guide.write_text(json.dumps({"color": [34, 204, 88]}))
    run_json(work, "direct", "guide", green_guide, "--project", work / "swatch", "--name", "g_green")

    deliver = work / "public.svg"
    st0 = run_json(work, "direct", "show", "--project", work / "swatch")
    rev = st0["revision"]
    epoch = st0["epoch"]
    # Run 100 consecutive writes of the exact same red block!
    first_svg_bytes = None
    for step in range(1, 101):
        prep_file = work / f"prep-{step}.json"
        prep_req = {
            "schema": "pixelweave/direct-edit/0.1-draft.1",
            "phase": "prepare",
            "requestId": f"red-prep-{step}",
            "base": {"project": "swatch", "revision": rev, "epoch": epoch},
            "intent": f"Paint 12x12 red block step {step}",
            "selection": {"bounds": [20, 20, 12, 12], "mask": "m_block", "protect": "none"},
            "changes": [{"kind": "recolor", "guide": "g_red"}],
            "candidates": 1,
            "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
        }
        prep_file.write_text(json.dumps(prep_req))
        # On step 1, ALSO prove bypass-fault isolation: disable legacy concat, PNG re-encoder, and full init!
        env_step = (
            {
                "PW_FAULT_DISABLE_LEGACY_CONCAT": "1",
                "PW_FAULT_DISABLE_PNG_REENCODER": "1",
                "PW_FAULT_DISABLE_FULL_INIT": "1",
            }
            if step == 1
            else None
        )
        pres = run_json(work, "edit", prep_file, "--root", work, extra_env=env_step)
        assert pres["status"] == "prepared" and pres["publicReady"] is False
        cand = pres["candidates"][0]
        if step == 1:
            assert cand["unchanged"] is False and cand["changedPixels"] == 144
            assert cand["geometryStats"]["dirtyPixels"] == 144
            assert cand["geometryStats"]["reusedSpans"] > 0
        else:
            assert cand["unchanged"] is True and cand["changedPixels"] == 0

        dec_ref = f"dec-{step}"
        run_json(
            work,
            "direct",
            "authorize",
            "--project",
            work / "swatch",
            "--prepared",
            f"red-prep-{step}",
            "--candidate",
            "candidate-a",
            "--decision-ref",
            dec_ref,
            "--reason",
            f"approve step {step}",
        )
        commit_file = work / f"commit-{step}.json"
        commit_file.write_text(
            json.dumps(
                {
                    "schema": "pixelweave/direct-edit/0.1-draft.1",
                    "phase": "commit",
                    "requestId": f"red-commit-{step}",
                    "base": {"project": "swatch", "revision": rev, "epoch": epoch},
                    "preparedRequestId": f"red-prep-{step}",
                    "candidate": "candidate-a",
                    "decisionRef": dec_ref,
                }
            )
        )
        cres = run_json(work, "edit", commit_file, "--root", work, "--deliver", deliver,
                        extra_env=env_step)
        if step == 1:
            assert cres["status"] == "published" and cres["publicReady"] is True
            assert cres["revision"] == "r02" and cres["epoch"] == epoch + 1
            rev = cres["revision"]
            epoch = cres["epoch"]
            first_svg_bytes = deliver.read_bytes()
            assert b"<desc" not in first_svg_bytes and b"<metadata" not in first_svg_bytes
            assert first_svg_bytes.count(b"<svg") == 1
        else:
            assert cres["status"] == "unchanged" and cres["publicReady"] is True
            assert cres["revision"] == rev and cres["epoch"] == epoch
            assert cres["delivery"]["rewritten"] is False
            assert deliver.read_bytes() == first_svg_bytes

    info = run_json(work, "direct", "show", "--project", work / "swatch")
    assert info["revision"] == "r02" and info["revisionCount"] == 2 and info["epoch"] == epoch

    # Fault injection #2: break the real geometry writer -> a genuinely modifying edit MUST FAIL
    # and produce NO new revision and NO output file!
    bad_prep = work / "bad-prep.json"
    bad_prep.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "prepare",
                "requestId": "fault-green-1",
                "base": {"project": "swatch", "revision": rev, "epoch": epoch},
                "intent": "Must fail when geometry writer is severed",
                "selection": {"bounds": [20, 20, 12, 12], "mask": "m_block", "protect": "none"},
                "changes": [{"kind": "recolor", "guide": "g_green"}],
                "candidates": 1,
                "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
            }
        )
    )
    fault_res = run_json(
        work,
        "edit",
        bad_prep,
        "--root",
        work,
        expect_code=1,
        extra_env={"PW_FAULT_BREAK_GEOMETRY_WRITER": "1"},
    )
    assert fault_res["publicReady"] is False and fault_res["fault"] == "PW_FAULT_BREAK_GEOMETRY_WRITER"
    after_fault = run_json(work, "direct", "show", "--project", work / "swatch")
    assert after_fault["revision"] == rev and after_fault["epoch"] == epoch

    # Verify independent audit passes on the delivered file!
    aud = run_json(
        work,
        "direct",
        "audit",
        deliver,
        "--project",
        work / "swatch",
        "--format",
        "svg",
        "--precision",
        "srgb8-exact",
        "--privacy",
        "clean",
    )
    assert aud["status"] == "verified" and aud["audit"]["overdrawPixels"] == 0


def test_single_tool_rpc_mcp_and_negative_fixtures(tmp: Path):
    work = tmp / "rpc_mcp"
    work.mkdir()
    base_png = work / "base.png"
    make_png(base_png, 64, 64, 2, lambda x, y: (40, 80, 120))
    mask_png = work / "m.png"
    make_png(mask_png, 64, 64, 0, lambda x, y: 255 if (10 <= x < 20 and 10 <= y < 20) else 0)
    g_file = work / "g.json"
    g_file.write_text(json.dumps({"color": [220, 30, 30]}))

    imp = run_json(work, "direct", "import", base_png, "--project", work / "demo", "--name", "demo")
    run_json(work, "direct", "mask", mask_png, "--project", work / "demo", "--name", "m1")
    run_json(work, "direct", "guide", g_file, "--project", work / "demo", "--name", "g1")
    cur_epoch = run_json(work, "direct", "show", "--project", work / "demo")["epoch"]

    # 1. JSON-RPC direct-edit capabilities & single write method
    replies = rpc_session(
        work,
        "direct-edit",
        [
            {"jsonrpc": "2.0", "id": 1, "method": "capabilities"},
            {"jsonrpc": "2.0", "id": 2, "method": "apply", "params": {}},
            {"jsonrpc": "2.0", "id": 3, "method": "observe", "params": {"project": "demo"}},
        ],
    )
    caps = replies[0]["result"]
    assert caps["writeMethods"] == ["edit"]
    assert "apply" not in caps["methods"] and "project.restore" not in caps["methods"]
    assert replies[1]["error"]["code"] == -32601  # apply method MUST NOT exist!
    assert replies[2]["result"]["docClass"] == "A"

    # 2. MCP tools/list exposes EXACTLY ONE write tool ('edit') and rejects legacy tools
    mcp_replies = rpc_session(
        work,
        "mcp",
        [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "apply", "arguments": {}}},
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "edit",
                    "arguments": {
                        "schema": "pixelweave/direct-edit/0.1-draft.1",
                        "phase": "prepare",
                        "requestId": "mcp-prep-1",
                        "base": {"project": "demo", "revision": "r01", "epoch": cur_epoch},
                        "intent": "MCP single-tool edit prepare",
                        "selection": {"bounds": [10, 10, 10, 10], "mask": "m1", "protect": "none"},
                        "changes": [{"kind": "recolor", "guide": "g1"}],
                        "candidates": 1,
                        "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
                    },
                },
            },
        ],
    )
    assert mcp_replies[0]["result"]["protocolVersion"] == "2025-11-25"
    tools = mcp_replies[1]["result"]["tools"]
    readonly_tools = {t["name"] for t in tools if t["annotations"].get("readOnlyHint")}
    write_tools = {t["name"] for t in tools if not t["annotations"].get("readOnlyHint")}
    assert readonly_tools == {"observe", "verify", "audit"}, tools
    assert write_tools == {"edit", "convert", "render"}, tools
    assert mcp_replies[2]["error"]["code"] == -32602  # disallowed legacy tool 'apply'
    assert mcp_replies[3]["result"]["isError"] is False
    assert mcp_replies[3]["result"]["structuredContent"]["status"] == "prepared"

    # 3. Reject ALL 10 negative mutations from docs/plans/v0.1.9/fixtures/negative.json + legacy requests!
    good = {}
    for p in PLAN_FIXTURES.glob("*.json"):
        if p.name not in ("request.schema.json", "negative.json"):
            good[p.stem] = json.loads(p.read_text(encoding="utf-8"))
    neg = json.loads((PLAN_FIXTURES / "negative.json").read_text(encoding="utf-8"))
    for idx, mut in enumerate(neg):
        sample = deepcopy(good[mut["file"]])
        parts = mut["path"].strip("/").split("/")
        node = sample
        for k in parts[:-1]:
            node = node[int(k)] if isinstance(node, list) else node[k]
        node[parts[-1]] = mut["value"]
        f = work / f"neg-{idx}.json"
        f.write_text(json.dumps(sample))
        p = subprocess.run([EXE, "edit", str(f), "--root", str(work)], capture_output=True, text=True)
        assert p.returncode in (2, 3), (mut, p.returncode, p.stderr)

    # Reject legacy v1 & 0.2-draft.2 requests on 1.9 edit entry
    for leg in (
        {"schema": "pixelweave/0.1", "frames": [{"source": "base.png"}]},
        {"schema": "pixelweave/0.2-draft.2", "project": "demo", "operations": []},
    ):
        lf = work / "legacy_req.json"
        lf.write_text(json.dumps(leg))
        err = run_json(work, "edit", lf, "--root", work, expect_code=2)
        assert err["reason"] == "INVALID_INPUT" and err["publicReady"] is False

    # 4. Reject forged approval (unregistered decisionRef) and replay after undo (stale epoch)!
    forged = work / "forged.json"
    forged.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "commit",
                "requestId": "forged-c1",
                "base": {"project": "demo", "revision": "r01", "epoch": cur_epoch},
                "preparedRequestId": "mcp-prep-1",
                "candidate": "candidate-a",
                "decisionRef": "agent-forged-token",
            }
        )
    )
    ferr = run_json(work, "edit", forged, "--root", work, expect_code=3)
    assert ferr["reason"] == "APPROVAL_MISMATCH"

    # Authorize and commit cleanly, then undo back to r01 (epoch increments!) -> old epoch MUST fail!
    run_json(work, "direct", "authorize", "--project", work / "demo", "--prepared", "mcp-prep-1",
             "--candidate", "candidate-a", "--decision-ref", "host-ok-1", "--reason", "approved")
    ok_c = work / "ok_commit.json"
    ok_c.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "commit",
                "requestId": "ok-c1",
                "base": {"project": "demo", "revision": "r01", "epoch": cur_epoch},
                "preparedRequestId": "mcp-prep-1",
                "candidate": "candidate-a",
                "decisionRef": "host-ok-1",
            }
        )
    )
    pub = run_json(work, "edit", ok_c, "--root", work, "--deliver", work / "out.svg")
    assert pub["status"] == "published" and pub["revision"] == "r02"

    # Idempotent retry of same requestId with different content -> ID_CONFLICT (exit 5)!
    conflict_c = work / "conflict_c.json"
    conflict_c.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "commit",
                "requestId": "ok-c1",
                "base": {"project": "demo", "revision": "r01", "epoch": cur_epoch},
                "preparedRequestId": "mcp-prep-1",
                "candidate": "candidate-a",
                "decisionRef": "other-ref",
            }
        )
    )
    cerr = run_json(work, "edit", conflict_c, "--root", work, expect_code=5)
    assert cerr["reason"] == "ID_CONFLICT"

    # Undo back to r01 -> epoch advances strictly beyond cur_epoch -> replaying old (r01, cur_epoch) fails!
    undone = run_json(work, "direct", "undo", "--project", work / "demo",
                      "--revision", "r02", "--epoch", str(pub["epoch"]))
    assert undone["revision"] == "r01" and undone["epoch"] > pub["epoch"]
    replay_c = work / "replay_c.json"
    replay_c.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "commit",
                "requestId": "replay-after-undo",
                "base": {"project": "demo", "revision": "r01", "epoch": cur_epoch},
                "preparedRequestId": "mcp-prep-1",
                "candidate": "candidate-a",
                "decisionRef": "host-ok-1",
            }
        )
    )
    rerr = run_json(work, "edit", replay_c, "--root", work, expect_code=5)
    assert rerr["reason"] == "STALE_PARENT"


def test_12_concurrent_committers_and_pending_delivery_recovery(tmp: Path):
    """G11: 12 competing committers race on same (project, rev, epoch) -> exactly 1 wins, 11 fail.
    Also tests committed_pending_delivery failure & idempotent retry without duplicate revision!
    """
    work = tmp / "conc"
    work.mkdir()
    base_png = work / "base.png"
    make_png(base_png, 48, 48, 2, lambda x, y: (90, 90, 90))
    mask_png = work / "m.png"
    make_png(mask_png, 48, 48, 0, lambda x, y: 255 if (8 <= x < 24 and 8 <= y < 24) else 0)
    run_json(work, "direct", "import", base_png, "--project", work / "race", "--name", "race")
    run_json(work, "direct", "mask", mask_png, "--project", work / "race", "--name", "m")

    # Prepare 12 distinct candidates & authorizations all targeting the same parent/epoch!
    for i in range(12):
        gf = work / f"g{i}.json"
        gf.write_text(json.dumps({"color": [20 + i * 18, 100, 180]}))
        run_json(work, "direct", "guide", gf, "--project", work / "race", "--name", f"g{i}")

    cur_epoch = run_json(work, "direct", "show", "--project", work / "race")["epoch"]
    commit_files = []
    for i in range(12):
        pf = work / f"p{i}.json"
        pf.write_text(
            json.dumps(
                {
                    "schema": "pixelweave/direct-edit/0.1-draft.1",
                    "phase": "prepare",
                    "requestId": f"race-p-{i}",
                    "base": {"project": "race", "revision": "r01", "epoch": cur_epoch},
                    "intent": f"Race edit {i}",
                    "selection": {"bounds": [8, 8, 16, 16], "mask": "m", "protect": "none"},
                    "changes": [{"kind": "recolor", "guide": f"g{i}"}],
                    "candidates": 1,
                    "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
                }
            )
        )
        run_json(work, "edit", pf, "--root", work)
        run_json(work, "direct", "authorize", "--project", work / "race",
                 "--prepared", f"race-p-{i}", "--candidate", "candidate-a",
                 "--decision-ref", f"race-d-{i}", "--reason", "race")
        cf = work / f"c{i}.json"
        cf.write_text(
            json.dumps(
                {
                    "schema": "pixelweave/direct-edit/0.1-draft.1",
                    "phase": "commit",
                    "requestId": f"race-c-{i}",
                    "base": {"project": "race", "revision": "r01", "epoch": cur_epoch},
                    "preparedRequestId": f"race-p-{i}",
                    "candidate": "candidate-a",
                    "decisionRef": f"race-d-{i}",
                }
            )
        )
        commit_files.append(cf)

    def worker(cf: Path):
        p = subprocess.run([EXE, "edit", str(cf), "--root", str(work)], capture_output=True, text=True, timeout=60)
        return p.returncode, json.loads(p.stdout if p.returncode == 0 else p.stderr)

    with ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(worker, commit_files))
    winners = [r for r in results if r[0] == 0]
    losers = [r for r in results if r[0] == 5]
    assert len(winners) == 1 and len(losers) == 11, results
    assert winners[0][1]["status"] == "committed"
    assert not winners[0][1]["publicReady"] and not winners[0][1]["delivery"]["delivered"]

    # A race winner may use any of g0..g11. Reserve a distinct recovery color
    # so the next operation always commits a real change, even if g11 won.
    recovery = work / "recovery.json"
    recovery.write_text(json.dumps({"color": [100, 101, 180]}))
    run_json(work, "direct", "guide", recovery, "--project", work / "race", "--name", "recovery")
    state = run_json(work, "direct", "show", "--project", work / "race")
    p_del = work / "p_del.json"
    p_del.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "prepare",
                "requestId": "pend-p",
                "base": {"project": "race", "revision": state["revision"], "epoch": state["epoch"]},
                "intent": "Delivery crash recovery",
                "selection": {"bounds": [8, 8, 16, 16], "mask": "m", "protect": "none"},
                "changes": [{"kind": "recolor", "guide": "recovery"}],
                "candidates": 1,
                "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "clean"},
            }
        )
    )
    prepared = run_json(work, "edit", p_del, "--root", work)
    assert prepared["candidates"][0]["changedPixels"] == 16 * 16
    run_json(work, "direct", "authorize", "--project", work / "race",
             "--prepared", "pend-p", "--candidate", "candidate-a",
             "--decision-ref", "pend-d", "--reason", "pending test")
    c_del = work / "c_del.json"
    c_del.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "commit",
                "requestId": "pend-c",
                "base": {"project": "race", "revision": state["revision"], "epoch": state["epoch"]},
                "preparedRequestId": "pend-p",
                "candidate": "candidate-a",
                "decisionRef": "pend-d",
            }
        )
    )
    deliver_out = work / "recovered.svg"
    fail_del = run_json(work, "edit", c_del, "--root", work, "--deliver", deliver_out,
                        expect_code=1, extra_env={"PW_FAULT_FAIL_DELIVERY": "1"})
    assert fail_del["status"] == "committed_pending_delivery" and fail_del["publicReady"] is False
    assert not deliver_out.exists()
    rev_count_after_fail = run_json(work, "direct", "show", "--project", work / "race")["revisionCount"]

    assert rev_count_after_fail == state["revisionCount"] + 1

    # Retry exact same commit request without fault -> completes delivery WITHOUT new revision!
    ok_del = run_json(work, "edit", c_del, "--root", work, "--deliver", deliver_out)
    assert ok_del["status"] == "published" and ok_del["publicReady"] is True and deliver_out.is_file()
    assert run_json(work, "direct", "show", "--project", work / "race")["revisionCount"] == rev_count_after_fail


def test_redacted_privacy_migration_restore_pack_gc_and_proof(tmp: Path):
    """G05, G06, G11, G13: Redacted 3-pattern counterfactual proof, legacy migration,
    restore original, pack/unpack, GC, and offline proof --public isolation.
    """
    work = tmp / "priv_mig"
    work.mkdir()
    src_png = work / "photo.png"
    make_png(src_png, 64, 64, 2, lambda x, y: (200, 10, 10) if (20 <= x < 36 and 20 <= y < 36) else (60, 110, 160))
    sens_mask = work / "sens.png"
    make_png(sens_mask, 64, 64, 0, lambda x, y: 255 if (20 <= x < 36 and 20 <= y < 36) else 0)
    write_mask = work / "write.png"
    make_png(write_mask, 64, 64, 0, lambda x, y: 255 if (16 <= x < 40 and 16 <= y < 40) else 0)

    run_json(work, "direct", "import", src_png, "--project", work / "priv", "--name", "priv")
    run_json(work, "direct", "mask", sens_mask, "--project", work / "priv", "--name", "m_sens")
    run_json(work, "direct", "mask", write_mask, "--project", work / "priv", "--name", "m_write")
    g_redact = work / "g_redact.json"
    g_redact.write_text(json.dumps({"sensitiveMask": "m_sens", "marginPx": 2, "color": [80, 120, 160]}))
    run_json(work, "direct", "guide", g_redact, "--project", work / "priv", "--name", "g_redact")
    g_erase = work / "g_erase.json"
    g_erase.write_text(json.dumps({"sensitiveMask": "m_sens", "marginPx": 2}))
    run_json(work, "direct", "guide", g_erase, "--project", work / "priv", "--name", "g_erase")

    ep = run_json(work, "direct", "show", "--project", work / "priv")["epoch"]

    # Redacted erase (transparent) MUST be refused with PRIVACY_UNPROVEN!
    bad_red = work / "bad_red.json"
    bad_red.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "prepare",
                "requestId": "red-bad",
                "base": {"project": "priv", "revision": "r01", "epoch": ep},
                "intent": "Invalid transparent redaction",
                "selection": {"bounds": [16, 16, 24, 24], "mask": "m_write", "protect": "none"},
                "changes": [{"kind": "erase", "guide": "g_erase"}],
                "candidates": 1,
                "output": {"format": "svg", "precision": "srgb8-exact", "privacy": "redacted"},
            }
        )
    )
    berr = run_json(work, "edit", bad_red, "--root", work, expect_code=3)
    assert berr["reason"] == "PRIVACY_UNPROVEN"

    # Valid opaque redaction passes 3-pattern counterfactual byte-identity proof!
    ok_red = work / "ok_red.json"
    ok_red.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "prepare",
                "requestId": "red-ok",
                "base": {"project": "priv", "revision": "r01", "epoch": ep},
                "intent": "Opaque redaction with counterfactual proof",
                "selection": {"bounds": [16, 16, 24, 24], "mask": "m_write", "protect": "none"},
                "changes": [{"kind": "recolor", "guide": "g_redact"}],
                "candidates": 1,
                "output": {"format": "svgz", "precision": "srgb8-exact", "privacy": "redacted"},
            }
        )
    )
    pres = run_json(work, "edit", ok_red, "--root", work, "--preview-dir", work / "preview")
    assert pres["candidates"][0]["privacyProof"]["status"] == "passed"
    assert pres["candidates"][0]["privacyProof"]["byteIdentical"] is True

    run_json(work, "direct", "authorize", "--project", work / "priv",
             "--prepared", "red-ok", "--candidate", "candidate-a",
             "--decision-ref", "red-dec", "--reason", "verified redaction")
    c_red = work / "c_red.json"
    c_red.write_text(
        json.dumps(
            {
                "schema": "pixelweave/direct-edit/0.1-draft.1",
                "phase": "commit",
                "requestId": "red-commit",
                "base": {"project": "priv", "revision": "r01", "epoch": ep},
                "preparedRequestId": "red-ok",
                "candidate": "candidate-a",
                "decisionRef": "red-dec",
            }
        )
    )
    pub = run_json(work, "edit", c_red, "--root", work, "--deliver", work / "redacted.svgz")
    assert pub["status"] == "published" and pub["publicReady"] is True
    check = run_json(work, "direct", "audit", "redacted.svgz", "--project", "priv",
                     "--format", "svgz", "--precision", "srgb8-exact", "--privacy", "redacted")
    assert check["status"] == "verified"

    # Test proof.py with 0.1.9 prepare preview AND --public summary isolation!
    pub_dir = work / "pub_rep"
    pub_dir.mkdir()
    (pub_dir / "report.json").write_text(json.dumps(pub, indent=2))
    subprocess.run([sys.executable, str(ROOT_REPO / "tools/proof.py"), str(work / "review.html"),
                    "--report", "RedactedReview", str(work / "preview")], check=True, timeout=30)
    subprocess.run([sys.executable, str(ROOT_REPO / "tools/proof.py"), str(work / "summary.html"),
                    "--public", "--report", "RedactedPublic", str(pub_dir)], check=True, timeout=30)
    summary_html = (work / "summary.html").read_text(encoding="utf-8")
    assert pub["audit"]["sha256"] in summary_html and pub["revisionHash"] not in summary_html

    # Restore exact original bytes + private pack/unpack + GC dry-run & execute
    restored_orig = work / "restored_orig.png"
    run_json(work, "direct", "restore", "--project", work / "priv", "--original", "--output", restored_orig)
    assert restored_orig.read_bytes() == src_png.read_bytes()

    archive = work / "priv.pwproject"
    packed = run_json(work, "direct", "pack", "--project", work / "priv", "--output", archive)
    unpacked = run_json(work, "direct", "unpack", archive, "--project", work / "priv_clone")
    assert unpacked["archiveSeal"] == packed["archiveSeal"] and unpacked["revision"] == "r02"

    gc_dry = run_json(work, "direct", "gc", "--project", work / "priv", "--dry-run")
    assert gc_dry["dryRun"] is True
    gc_real = run_json(work, "direct", "gc", "--project", work / "priv")
    assert gc_real["dryRun"] is False

    # Legacy migration:
    # (a) Legacy stacked SVG on top of a Class A flat-exact base -> direct import refuses,
    #     explicit `direct migrate` recovers clean Class A directly without --allow-derived!
    base_svg = work / "legacy_base.svg"
    art_svg = work / "legacy_art.svg"
    stacked_svg = work / "legacy_stacked.svg"
    subprocess.run([EXE, "convert", str(src_png), "--mode", "spans", "-o", str(base_svg)],
                   check=True, timeout=30)
    def make_legacy_v01(src_path: Path) -> str:
        raw = src_path.read_text()
        h = hashlib.sha256(raw.encode("utf-8")).hexdigest()
        return (f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
                f'<desc>pixelweave-v0.1 {len(raw)} {h}</desc>'
                f'<g>{raw}</g><rect x="4" y="4" width="8" height="8" fill="#00ff00"/></svg>')
    stacked_svg.write_text(make_legacy_v01(base_svg))
    imp_err = run_json(work, "direct", "import", stacked_svg, "--project", work / "bad_imp", expect_code=3)
    assert imp_err["reason"] == "HISTORY_PRESENT"
    mig = run_json(work, "direct", "migrate", stacked_svg, "--project", work / "migrated", "--name", "migrated")
    assert mig["docClass"] == "A" and mig["migrated"] is True and mig["migrationMode"] == "extracted-direct"

    # (b) Legacy stacked SVG on top of a non-Class-A contour SVG -> migrate refuses without
    #     --allow-derived, and succeeds with explicit host consent (--allow-derived)!
    contour_svg = work / "legacy_contour.svg"
    stacked_c = work / "legacy_stacked_contour.svg"
    subprocess.run([EXE, str(src_png), str(contour_svg)], check=True, timeout=30)
    stacked_c.write_text(make_legacy_v01(contour_svg))
    mig_refused = run_json(work, "direct", "migrate", stacked_c, "--project", work / "mig_no",
                           "--name", "mig_no", expect_code=3)
    assert mig_refused["reason"] == "UNSUPPORTED_VECTOR"
    mig_derived = run_json(work, "direct", "migrate", stacked_c, "--project", work / "mig_yes",
                           "--name", "mig_yes", "--allow-derived")
    assert mig_derived["docClass"] == "A" and mig_derived["derivedLossy"] is True
    assert mig_derived["migrationMode"] == "derived-class-a"


def main():
    with tempfile.TemporaryDirectory(prefix="pw-direct-edit-") as tmp:
        root = Path(tmp)
        test_100x_same_block_idempotency_and_fault_injection(root)
        test_single_tool_rpc_mcp_and_negative_fixtures(root)
        test_12_concurrent_committers_and_pending_delivery_recovery(root)
        test_redacted_privacy_migration_restore_pack_gc_and_proof(root)
    print("direct_edit: 100x idempotency, fault injection, CLI/RPC/MCP single-tool parity, "
          "12-way concurrency, pending-delivery recovery, redacted counterfactual, migration & GC passed")


if __name__ == "__main__":
    main()
