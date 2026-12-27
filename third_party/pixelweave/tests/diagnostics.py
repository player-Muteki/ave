"""Self-contained v0.1.7 diagnostics contract, detection, budget, RPC and determinism tests."""

from hashlib import sha256
import json
import math
from pathlib import Path
import struct
import subprocess
import sys
import zlib

from workdir import workspace

EXE = Path(sys.argv[1]).resolve()
STRICT = "--strict" in sys.argv
REPO = Path(__file__).resolve().parents[1]
SCHEMA_V1 = REPO / "schema"
SCHEMA_DRAFT = REPO / "docs" / "plans" / "v0.1.7" / "draft"


def write_png_rgba8(path, width, height, rows):
    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data))
        )

    raw = b"".join(b"\0" + bytes(row) for row in rows)
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    Path(path).write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(raw, 1))
        + chunk(b"IEND", b"")
    )


def make_grid(width, height, fn):
    rows = []
    for y in range(height):
        row = bytearray(width * 4)
        for x in range(width):
            r, g, b, a = fn(x, y)
            o = x * 4
            row[o] = r
            row[o + 1] = g
            row[o + 2] = b
            row[o + 3] = a
        rows.append(row)
    return rows


def clone_grid(rows):
    return [bytearray(r) for r in rows]


def hash2d(x, y, seed):
    h = ((x * 374761393) ^ (y * 668265263) ^ (seed * 1442695041)) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    return h ^ (h >> 16)


def rich_texture(x, y, seed=11, wave_seed=None):
    ws = seed if wave_seed is None else wave_seed
    # Smooth multi-frequency base + crisp micro-grain (non-periodic, textured everywhere).
    base = (
        118.0
        + 26.0 * math.sin(x * 0.041 + y * 0.023 + ws)
        + 22.0 * math.cos(x * 0.019 - y * 0.053 + ws * 0.7)
        + 14.0 * math.sin((x + y) * 0.11 + seed * 0.3)
    )
    n1 = ((hash2d(x, y, seed) & 255) - 128) * 0.28
    n2 = ((hash2d(x // 2, y // 2, seed + 7) & 255) - 128) * 0.20
    v = int(max(18, min(238, round(base + n1 + n2))))
    r = int(max(10, min(245, v + 8)))
    g = v
    b = int(max(10, min(245, v - 10)))
    return (r, g, b, 255)


def make_validator():
    try:
        from jsonschema import Draft202012Validator
        from referencing import Registry, Resource
    except ImportError:
        if STRICT:
            raise
        return lambda uri, instance, valid=True: None

    reg = Registry()
    for path in list(SCHEMA_V1.glob("*-v0.1.json")) + list(SCHEMA_DRAFT.glob("*.json")):
        if path.name == "manifest-v0.1.json":
            continue
        doc = json.loads(path.read_text(encoding="utf-8"))
        Draft202012Validator.check_schema(doc)
        reg = reg.with_resource(doc["$id"], Resource.from_contents(doc))

    def check(uri, instance, valid=True):
        v = Draft202012Validator({"$ref": uri}, registry=reg)
        if valid:
            v.validate(instance)
        else:
            assert not v.is_valid(instance), (uri, instance)

    return check


def run_cli(action, req_obj, out_name, draft=True, expect_code=0):
    req_path = Path(out_name + ".json")
    req_path.write_text(json.dumps(req_obj), encoding="utf-8")
    cmd = [str(EXE), action]
    if draft:
        cmd += ["--experimental-schema", "0.2-draft.1"]
    cmd += [str(req_path), out_name]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
    assert p.returncode == expect_code, (cmd, p.returncode, p.stdout, p.stderr)
    if expect_code in (0, 3):
        summary = json.loads(p.stdout)
        rep_bytes = (Path(out_name) / "report.json").read_bytes()
        assert sha256(rep_bytes).hexdigest() == summary["reportSha256"]
        return summary, json.loads(rep_bytes)
    err = json.loads(p.stderr)
    return err, None


def strip_timings(report):
    cleaned = json.loads(json.dumps(report))
    cleaned.pop("elapsedMs", None)
    for frame in cleaned["frames"]:
        frame.pop("frameMs", None)
        frame.pop("composeMs", None)
        if "diagnostics" in frame:
            frame["diagnostics"].pop("elapsedMs", None)
            for chk in frame["diagnostics"]["checks"]:
                chk.pop("elapsedMs", None)
    return cleaned


class RpcClient:
    def __init__(self, root, draft=False):
        cmd = [str(EXE), "serve", "--stdio", "--root", str(root), "--cache-mib", "64"]
        if draft:
            cmd += ["--experimental-schema", "0.2-draft.1"]
        self.proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
        )

    def send(self, payload):
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        assert line, self.proc.stderr.read()
        return json.loads(line)

    def close(self):
        self.proc.stdin.close()
        assert self.proc.wait(timeout=15) == 0


def run_tests(check):
    w, h = 256, 256
    base_rows = make_grid(w, h, lambda x, y: rich_texture(x, y, 11))
    write_png_rgba8("base.png", w, h, base_rows)

    # 1. Exact copy-move fixture: copy 64x80 block from (32, 36) to (156, 116) -> offset (-124, -80).
    copy_rows = clone_grid(base_rows)
    for dy in range(80):
        for dx in range(64):
            o_src = (32 + dx) * 4
            o_dst = (156 + dx) * 4
            copy_rows[116 + dy][o_dst : o_dst + 4] = base_rows[36 + dy][o_src : o_src + 4]
    write_png_rgba8("copy_exact.png", w, h, copy_rows)

    copy_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "copy_exact.png"}],
        "diagnostics": {
            "intent": "repair",
            "checks": ["copy"],
            "maxFindings": 6,
            "previewBytes": 32768,
        },
    }
    check("urn:pixelweave:request:0.2-draft.1#/$defs/verify", copy_req)

    # 1a. Default CLI without --experimental-schema rejects draft request with exit 2.
    err, _ = run_cli("verify", copy_req, "reject-no-flag", draft=False, expect_code=2)
    assert err["status"] == "invalid"
    assert not Path("reject-no-flag").exists()

    # 1b. Draft CLI detects exact offset (-124, -80), renders preview within 32 KiB.
    summary, rep = run_cli("verify", copy_req, "out-copy", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep)
    assert summary["status"] == "review" and rep["status"] == "review"
    diag = rep["frames"][0]["diagnostics"]
    expected_exact = sum(
        1
        for y in range(h)
        for x in range(w)
        if copy_rows[y][x * 4 : x * 4 + 4] != base_rows[y][x * 4 : x * 4 + 4]
    )
    assert diag["footprint"]["exactChanged"] == expected_exact
    assert diag["footprint"]["exactChanged"] > 4800
    assert diag["checks"][0]["status"] == "flagged"
    assert len(diag["findings"]) >= 1
    f0 = diag["findings"][0]
    assert f0["code"] == "exact_copy_offset"
    assert f0["offset"] == [-124, -80]
    assert f0["targetRect"] == [156, 116, 64, 80]
    assert f0["sourceRect"] == [32, 36, 64, 80]
    assert f0["evidence"]["sourceSelfMatchRatio"] < 0.05
    assert "previews" in diag and len(diag["previews"]) == 1
    pv = diag["previews"][0]
    assert pv["bytes"] <= 32768
    assert sha256((Path("out-copy") / pv["file"]).read_bytes()).hexdigest() == pv["sha256"]

    # 1c. Closed-loop observe directly using finding.inspect on standard pixelweave/0.1!
    obs_req = {
        "schema": "pixelweave/0.1",
        "frames": [{"source": "base.png", "candidate": "copy_exact.png"}],
        "view": {
            "crop": f0["inspect"]["crop"],
            "zoom": f0["inspect"]["zoom"],
            "grid": f0["inspect"]["grid"],
            "byteBudget": 262144,
        },
    }
    check("urn:pixelweave:request:0.1#/$defs/observe", obs_req)
    obs_sum, obs_rep = run_cli("observe", obs_req, "out-obs-loop", draft=False, expect_code=0)
    check("urn:pixelweave:report:0.1", obs_rep)
    assert obs_sum["status"] == "observed"
    assert obs_rep["frames"][0]["views"]["candidate"]["sourceRect"] == f0["inspect"]["crop"]

    # 2. Re-toned approximate copy-move fixture (M2 ZNCC): gain + brightness shift -> 0 exact matches!
    approx_rows = clone_grid(base_rows)
    for dy in range(80):
        for dx in range(64):
            o_src = (24 + dx) * 4
            o_dst = (148 + dx) * 4
            for k in range(3):
                v = base_rows[28 + dy][o_src + k]
                approx_rows[124 + dy][o_dst + k] = min(255, int(round(v * 0.85 + 22)))
            approx_rows[124 + dy][o_dst + 3] = 255
    write_png_rgba8("copy_approx.png", w, h, approx_rows)
    approx_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "copy_approx.png"}],
        "diagnostics": {"intent": "repair", "checks": ["copy"], "previewBytes": 0},
    }
    _, rep_ap = run_cli("verify", approx_req, "out-approx", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_ap)
    assert rep_ap["status"] == "review"
    f_ap = rep_ap["frames"][0]["diagnostics"]["findings"][0]
    assert f_ap["code"] == "approx_copy_offset"
    assert abs(f_ap["offset"][0] - (-124)) <= 2 and abs(f_ap["offset"][1] - (-96)) <= 2

    # 3. Legitimate periodic brick texture: must NOT emit high-severity exact_copy_offset!
    def brick_pixel(x, y):
        bx = x % 32
        by = y % 16
        mortar = (by == 0) or (bx == (0 if (y // 16) % 2 == 0 else 16))
        if mortar:
            return (175, 170, 165, 255)
        shade = 115 + int(22 * math.sin(bx * 0.25)) + int(12 * math.cos(by * 0.5))
        return (shade + 25, shade - 10, shade - 25, 255)

    brick_base = make_grid(w, h, brick_pixel)
    brick_cand = clone_grid(brick_base)
    # Shift one 64x64 interior tile by one exact brick period (-32, -32) + tiny 1-code jitter.
    for dy in range(64):
        for dx in range(64):
            o_src = (64 + dx) * 4
            o_dst = (96 + dx) * 4
            for k in range(3):
                brick_cand[96 + dy][o_dst + k] = min(255, brick_base[64 + dy][o_src + k] + 2)
    write_png_rgba8("brick_base.png", w, h, brick_base)
    write_png_rgba8("brick_cand.png", w, h, brick_cand)
    brick_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "brick_base.png", "candidate": "brick_cand.png"}],
        "diagnostics": {
            "intent": "repair",
            "checks": ["copy"],
            "ignoreRegularPattern": True,
            "previewBytes": 0,
        },
    }
    _, rep_brick = run_cli("verify", brick_req, "out-brick", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_brick)
    assert all(
        f["severity"] != "high" for f in rep_brick["frames"][0]["diagnostics"]["findings"]
    ), rep_brick["frames"][0]["diagnostics"]["findings"]

    # 4. Zero-change control -> not_applicable & status == passed!
    zero_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "base.png"}],
        "diagnostics": {
            "intent": "repair",
            "checks": ["copy", "structure", "light", "detail"],
            "previewBytes": 0,
        },
    }
    _, rep_zero = run_cli("verify", zero_req, "out-zero", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_zero)
    assert rep_zero["status"] == "passed"
    assert all(
        c["status"] == "not_applicable" for c in rep_zero["frames"][0]["diagnostics"]["checks"]
    )

    # 5. Flat sky edit -> insufficient_evidence MUST force status == review!
    flat_base = make_grid(w, h, lambda x, y: (120, 145, 190, 255))
    flat_cand = clone_grid(flat_base)
    for dy in range(64):
        for dx in range(64):
            o = (96 + dx) * 4
            flat_cand[96 + dy][o : o + 4] = bytes((125, 150, 195, 255))
    write_png_rgba8("flat_base.png", w, h, flat_base)
    write_png_rgba8("flat_cand.png", w, h, flat_cand)
    flat_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "flat_base.png", "candidate": "flat_cand.png"}],
        "diagnostics": {
            "intent": "repair",
            "checks": ["copy", "structure", "light", "detail"],
            "previewBytes": 0,
        },
    }
    _, rep_flat = run_cli("verify", flat_req, "out-flat", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_flat)
    assert rep_flat["status"] == "review"
    flat_statuses = {c["check"]: c["status"] for c in rep_flat["frames"][0]["diagnostics"]["checks"]}
    assert flat_statuses["copy"] == "insufficient_evidence"
    assert flat_statuses["structure"] == "insufficient_evidence"
    assert flat_statuses["detail"] == "insufficient_evidence"

    # 6. Independent clean textured repair (same low-freq light, fresh grain) -> all clean!
    clean_rows = clone_grid(base_rows)
    for dy in range(72):
        for dx in range(72):
            o = (92 + dx) * 4
            r, g, b, a = rich_texture(92 + dx, 92 + dy, seed=97, wave_seed=11)
            clean_rows[92 + dy][o : o + 4] = bytes((r, g, b, a))
    write_png_rgba8("clean_repair.png", w, h, clean_rows)
    clean_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "clean_repair.png"}],
        "diagnostics": {"intent": "repair", "checks": ["copy", "light", "detail"], "previewBytes": 0},
    }
    _, rep_clean = run_cli("verify", clean_req, "out-clean", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_clean)
    assert rep_clean["status"] == "passed", rep_clean["frames"][0]["diagnostics"]

    # 7. Structure check: horizontal stripes shifted half a cycle (6 px of period 12 px).
    def stripe_px(x, y, phase_y=0):
        s = 128.0 + 62.0 * math.sin(2.0 * math.pi * (y + phase_y) / 12.0)
        n = ((hash2d(x, y, 5) & 15) - 8) * 0.4
        v = int(max(12, min(244, round(s + n))))
        return (v, v, v, 255)

    st_base = make_grid(w, h, lambda x, y: stripe_px(x, y, 0))
    st_shift = clone_grid(st_base)
    st_aligned = clone_grid(st_base)
    for dy in range(72):
        for dx in range(72):
            o = (92 + dx) * 4
            st_shift[92 + dy][o : o + 4] = bytes(stripe_px(92 + dx, 92 + dy, 6))
            # Aligned stripes with slight non-zero jitter (differs from base, 0 phase shift)
            v = stripe_px(92 + dx, 92 + dy, 0)[0]
            v2 = min(255, v + 5)
            st_aligned[92 + dy][o : o + 4] = bytes((v2, v2, v2, 255))
    write_png_rgba8("stripe_base.png", w, h, st_base)
    write_png_rgba8("stripe_shift.png", w, h, st_shift)
    write_png_rgba8("stripe_aligned.png", w, h, st_aligned)

    st_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "stripe_base.png", "candidate": "stripe_shift.png"}],
        "diagnostics": {"intent": "repair", "checks": ["structure"], "previewBytes": 0},
    }
    _, rep_st = run_cli("verify", st_req, "out-stripe-shift", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_st)
    assert rep_st["status"] == "review"
    assert rep_st["frames"][0]["diagnostics"]["checks"][0]["status"] == "flagged"
    assert any(
        f["code"] == "stripe_phase_shift" for f in rep_st["frames"][0]["diagnostics"]["findings"]
    ), rep_st["frames"][0]["diagnostics"]["findings"]

    st_ok_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "stripe_base.png", "candidate": "stripe_aligned.png"}],
        "diagnostics": {"intent": "repair", "checks": ["structure"], "previewBytes": 0},
    }
    _, rep_st_ok = run_cli("verify", st_ok_req, "out-stripe-ok", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_st_ok)
    assert rep_st_ok["status"] == "passed", rep_st_ok["frames"][0]["diagnostics"]

    # Fine diagonal grain can dominate the derivative tensor even though
    # the long, low-frequency grooves carry most of the image contrast.
    for grain in (16, 22, 31):
        def striped(x, y, phase=0):
            v = (120 + 48 * math.cos(math.tau * (y + 0.08 * x + phase) / 14)
                 + grain * math.cos(math.tau * (y + 0.5 * x) / 3.5))
            return v

        for shift in (0, 6):
            def patch(x, y):
                return (striped(x, y, shift) + 6 if 60 <= x < 132 and 52 <= y < 140
                        else striped(x, y))

            for name, fn in [("grain.png", striped), ("test.png", patch)]:
                grid = make_grid(192, 192, lambda x, y: (int(fn(x, y)),) * 3 + (255,))
                write_png_rgba8(name, 192, 192, grid)
            req = dict(st_req, frames=[dict(source="grain.png", candidate="test.png")])
            _, rep = run_cli("verify", req, f"grain-{grain}-{shift}")
            diag = rep["frames"][0]["diagnostics"]
            assert diag["checks"][0]["status"] == ("flagged" if shift else "clean"), diag
            assert any(f["code"] == "stripe_phase_shift" for f in diag["findings"]) == bool(shift)

    st_comp_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "stripe_base.png", "candidate": "stripe_shift.png"}],
        "diagnostics": {"intent": "composite", "checks": ["structure"], "previewBytes": 0},
    }
    _, rep_st_comp = run_cli("verify", st_comp_req, "out-stripe-comp", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_st_comp)
    assert rep_st_comp["frames"][0]["diagnostics"]["checks"][0]["status"] == "not_applicable"

    # 8. Light check: vertical hard shadow boundary + bright crescent reversal inside dark side.
    def shadow_px(x, y):
        # sRGB ~68 (linear ~0.058) left of x=188, sRGB ~152 (linear ~0.31) right of x=188
        v = 68 if x < 188 else 152
        n = ((hash2d(x, y, 21) & 15) - 8) // 2
        c = max(10, min(245, v + n))
        return (c, c, c, 255)

    sh_base = make_grid(w, h, shadow_px)
    sh_cand = clone_grid(sh_base)
    for y in range(72, 184):
        for x in range(100, 182):
            o = x * 4
            # Bright crescent near right side of patch (x in 154..176 -> sRGB 178, linear ~0.44)
            v = 178 if x >= 152 else 74
            sh_cand[y][o : o + 4] = bytes((v, v, v, 255))
    write_png_rgba8("shadow_base.png", w, h, sh_base)
    write_png_rgba8("shadow_cand.png", w, h, sh_cand)

    lt_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "shadow_base.png", "candidate": "shadow_cand.png"}],
        "diagnostics": {"intent": "repair", "checks": ["light"], "previewBytes": 0},
    }
    _, rep_lt = run_cli("verify", lt_req, "out-light", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_lt)
    assert rep_lt["status"] == "review"
    lt_f = rep_lt["frames"][0]["diagnostics"]["findings"]
    assert any(f["code"] == "shadow_profile_reversal" for f in lt_f), lt_f
    rev_f = [f for f in lt_f if f["code"] == "shadow_profile_reversal"][0]
    assert len(rev_f["evidence"]["profile"]) == 4

    # The far interior station must stay on the same patch. A uniform narrow
    # object is not a shadow reversal. An actual bright rim on it still is.
    for width in (18, 28, 40, 60):
        for hot in (False, True):
            def strip(x, y):
                if not (56 <= x < 56 + width and 40 <= y < 152):
                    return 72
                return 215 if not hot or 58 <= x < 56 + min(width // 2 + 1, 18) else 90

            for name, fn in [("neutral.png", lambda x, y: 72), ("narrow.png", strip)]:
                grid = make_grid(192, 192, lambda x, y: (fn(x, y),) * 3 + (255,))
                write_png_rgba8(name, 192, 192, grid)
            req = dict(lt_req, frames=[dict(source="neutral.png", candidate="narrow.png")],
                       diagnostics=dict(lt_req["diagnostics"], intent="composite"))
            _, rep = run_cli("verify", req, f"light-{width}-{int(hot)}")
            diag = rep["frames"][0]["diagnostics"]
            assert diag["checks"][0]["status"] == ("flagged" if hot else "clean"), diag
            assert any(f["code"] == "shadow_profile_reversal" for f in diag["findings"]) == hot

    # Removing a large dark or bright occluder from a uniform wall must
    # recover the same light field, independent of what was in the hole.
    for old, new in [(12, 134), (245, 134), (12, 210)]:
        def wall(level):
            return make_grid(w, h, lambda x, y: ((level if 48 <= x < 208 and 48 <= y < 208
                                                   else 134),) * 3 + (255,))
        write_png_rgba8("covered.png", w, h, wall(old))
        write_png_rgba8("repaired.png", w, h, wall(new))
        repair = dict(lt_req, frames=[dict(source="covered.png", candidate="repaired.png")])
        _, result = run_cli("verify", repair, f"recover-{old}-{new}", draft=True, expect_code=0)
        findings = result["frames"][0]["diagnostics"]["findings"]
        assert any(f["code"] == "interior_illumination_drift" for f in findings) == (
            new != 134), (old, new, findings)

    lt_grade_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "shadow_base.png", "candidate": "shadow_cand.png"}],
        "diagnostics": {"intent": "grade", "checks": ["light"], "previewBytes": 0},
    }
    _, rep_lt_g = run_cli("verify", lt_grade_req, "out-light-grade", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_lt_g)
    assert rep_lt_g["frames"][0]["diagnostics"]["checks"][0]["status"] == "not_applicable"

    # 9. Detail check: heavily blurred interior patch on textured image -> sharpness_drop / grain_loss.
    blur_rows = clone_grid(base_rows)
    for y in range(84, 172):
        for x in range(84, 172):
            acc = [0, 0, 0]
            cnt = 0
            for ky in range(-4, 5):
                for kx in range(-4, 5):
                    o2 = (x + kx) * 4
                    for k in range(3):
                        acc[k] += base_rows[y + ky][o2 + k]
                    cnt += 1
            o = x * 4
            blur_rows[y][o : o + 4] = bytes((acc[0] // cnt, acc[1] // cnt, acc[2] // cnt, 255))
    write_png_rgba8("blur_cand.png", w, h, blur_rows)
    det_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "blur_cand.png"}],
        "diagnostics": {"intent": "repair", "checks": ["detail"], "previewBytes": 0},
    }
    _, rep_det = run_cli("verify", det_req, "out-detail", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_det)
    assert rep_det["status"] == "review"
    det_f = rep_det["frames"][0]["diagnostics"]["findings"]
    assert any(f["code"] in ("sharpness_drop", "grain_loss") for f in det_f), det_f

    # 10. Exclude mask + pins enforcement.
    excl_rows = make_grid(
        w, h, lambda x, y: (255, 255, 255, 255) if (156 <= x < 220 and 116 <= y < 196) else (0, 0, 0, 255)
    )
    write_png_rgba8("excl.png", w, h, excl_rows)
    excl_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "copy_exact.png"}],
        "pins": {
            "base.png": sha256(Path("base.png").read_bytes()).hexdigest(),
            "copy_exact.png": sha256(Path("copy_exact.png").read_bytes()).hexdigest(),
            "excl.png": sha256(Path("excl.png").read_bytes()).hexdigest(),
        },
        "diagnostics": {
            "intent": "repair",
            "checks": ["copy"],
            "exclude": "excl.png",
            "previewBytes": 0,
        },
    }
    _, rep_excl = run_cli("verify", excl_req, "out-excl", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_excl)
    assert "excl.png" in rep_excl["inputs"]
    assert rep_excl["frames"][0]["diagnostics"]["footprint"]["visibleChanged"] == 0

    # 11. Hard constraint violation (outside region) MUST beat diagnostics review -> failed (exit 3)!
    hard_req = {
        "schema": "pixelweave/0.2-draft.1",
        "region": [0, 0, 64, 64],
        "frames": [{"source": "base.png", "candidate": "copy_exact.png"}],
        "diagnostics": {"intent": "repair", "checks": ["copy"], "previewBytes": 0},
    }
    hard_sum, hard_rep = run_cli("verify", hard_req, "out-hard-fail", draft=True, expect_code=3)
    check("urn:pixelweave:report:0.2-draft.1", hard_rep)
    assert hard_sum["status"] == "failed" and hard_rep["status"] == "failed"

    # 12. Invalid requests: observe without candidate + diagnostics, bad previewBytes, bad budgetMs.
    for idx, bad in enumerate(
        [
            (
                "observe",
                {
                    "schema": "pixelweave/0.2-draft.1",
                    "frames": [{"source": "base.png"}],
                    "diagnostics": {"checks": ["copy"]},
                },
            ),
            (
                "verify",
                {
                    "schema": "pixelweave/0.2-draft.1",
                    "frames": [{"source": "base.png", "candidate": "copy_exact.png"}],
                    "diagnostics": {"checks": ["copy"], "previewBytes": 100},
                },
            ),
            (
                "verify",
                {
                    "schema": "pixelweave/0.2-draft.1",
                    "frames": [{"source": "base.png", "candidate": "copy_exact.png"}],
                    "diagnostics": {"checks": ["copy"], "budgetMs": 10},
                },
            ),
        ]
    ):
        err_b, _ = run_cli(bad[0], bad[1], f"out-bad-{idx}", draft=True, expect_code=2)
        assert err_b["status"] == "invalid"

    # 13. Multi-frame sequence with diagnostics.indices + apply with diagnostics.
    seq_req = {
        "schema": "pixelweave/0.2-draft.1",
        "timeBase": [1, 24],
        "frames": [
            {"source": "base.png", "candidate": "base.png", "pts": 0},
            {"source": "base.png", "candidate": "copy_exact.png", "pts": 1},
            {"source": "base.png", "candidate": "base.png", "pts": 2},
        ],
        "diagnostics": {"intent": "repair", "checks": ["copy"], "indices": [1], "previewBytes": 0},
    }
    _, rep_seq = run_cli("verify", seq_req, "out-seq", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_seq)
    assert "diagnostics" not in rep_seq["frames"][0]
    assert "diagnostics" in rep_seq["frames"][1]
    assert "diagnostics" not in rep_seq["frames"][2]

    apply_diag_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png"}],
        "operations": [
            {
                "op": "replace",
                "region": [156, 116, 64, 80],
                "layer": "copy_exact.png",
            }
        ],
        "diagnostics": {"intent": "repair", "checks": ["copy"], "previewBytes": 0},
    }
    _, rep_app = run_cli("apply", apply_diag_req, "out-apply-diag", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_app)
    assert rep_app["status"] == "review"
    assert rep_app["frames"][0]["diagnostics"]["checks"][0]["status"] == "flagged"

    # 14. Thread determinism (threads=1 vs threads=8) + RPC default vs draft capabilities + warm cache.
    det_t1 = dict(copy_req, threads=1)
    det_t8 = dict(copy_req, threads=8)
    _, rep_t1 = run_cli("verify", det_t1, "out-t1", draft=True, expect_code=0)
    _, rep_t8 = run_cli("verify", det_t8, "out-t8", draft=True, expect_code=0)
    n_t1, n_t8 = strip_timings(rep_t1), strip_timings(rep_t8)
    for d in (n_t1, n_t8):
        d.pop("requestSha256", None)
        d.pop("replaySha256", None)
    assert n_t1 == n_t8, (n_t1, n_t8)
    assert (Path("out-t1") / "0-diag-overview.png").read_bytes() == (
        Path("out-t8") / "0-diag-overview.png"
    ).read_bytes()

    # RPC default mode: frozen v1 capabilities, rejects 0.2-draft.1.
    c_v1 = RpcClient(Path.cwd(), draft=False)
    try:
        caps1 = c_v1.send({"jsonrpc": "2.0", "id": 1, "method": "capabilities"})
        check("urn:pixelweave:rpc:0.1#/$defs/responseLine", caps1)
        assert "experimentalSchemas" not in caps1["result"]
        rej = c_v1.send(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "verify",
                "params": {"output": "rpc-v1-rej", "request": det_t8},
            }
        )
        assert rej["error"]["code"] == -32602
    finally:
        c_v1.close()

    # RPC draft mode: draftCapabilities, accepts both v1 and 0.2-draft.1, matches CLI byte-for-byte!
    c_d = RpcClient(Path.cwd(), draft=True)
    try:
        caps_d = c_d.send({"jsonrpc": "2.0", "id": 1, "method": "capabilities"})
        check("urn:pixelweave:rpc:0.2-draft.1#/$defs/responseLine", caps_d)
        assert caps_d["result"]["experimentalSchemas"] == ["pixelweave/0.2-draft.1"]

        r_rpc1 = c_d.send(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "verify",
                "params": {"output": "rpc-d1", "request": det_t8},
            }
        )
        assert r_rpc1["result"]["status"] == "review" and r_rpc1["result"]["exitCode"] == 0
        r_rpc2 = c_d.send(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "verify",
                "params": {"output": "rpc-d2", "request": det_t8},
            }
        )
        assert r_rpc2["result"]["status"] == "review"
        rep_rpc = json.loads((Path("rpc-d2") / "report.json").read_text(encoding="utf-8"))
        check("urn:pixelweave:report:0.2-draft.1", rep_rpc)
        # Strip requestSha256 (inline vs file serialization) and timings -> identical diagnostics!
        a_norm = strip_timings(rep_t1)
        b_norm = strip_timings(rep_rpc)
        a_norm.pop("requestSha256", None)
        b_norm.pop("requestSha256", None)
        a_norm.pop("replaySha256", None)
        b_norm.pop("replaySha256", None)
        assert a_norm == b_norm

        stats = c_d.send({"jsonrpc": "2.0", "id": 4, "method": "cache.stats"})
        assert stats["result"]["hits"] >= 2
    finally:
        c_d.close()

    # 15. Re-toned approximate copy 1-thread vs 8-thread bit-identical determinism.
    ap_t1 = dict(approx_req, threads=1)
    ap_t8 = dict(approx_req, threads=8)
    _, rep_ap1 = run_cli("verify", ap_t1, "out-ap-t1", draft=True, expect_code=0)
    _, rep_ap8 = run_cli("verify", ap_t8, "out-ap-t8", draft=True, expect_code=0)
    na1, na8 = strip_timings(rep_ap1), strip_timings(rep_ap8)
    for d in (na1, na8):
        d.pop("requestSha256", None)
        d.pop("replaySha256", None)
    assert na1 == na8, (na1, na8)

    # 16. Pure-red periodic stripes (G == 0, B == 0 everywhere): 3-channel self-similarity must
    #     detect periodicity instead of dropping every block as flat green.
    def red_stripe_pixel(x, y):
        rx = x % 24
        ry = y % 24
        v = int(128 + 90 * math.sin(2.0 * math.pi * rx / 24.0) * math.cos(2.0 * math.pi * ry / 24.0))
        return (max(20, min(240, v)), 0, 0, 255)

    red_base = make_grid(w, h, red_stripe_pixel)
    red_cand = clone_grid(red_base)
    # Shift interior 64x64 patch by exact period (-24, -24) with +3 R jitter -> unique match test.
    for dy in range(64):
        for dx in range(64):
            o_src = (48 + dx) * 4
            o_dst = (72 + dx) * 4
            red_cand[72 + dy][o_dst] = min(255, red_base[48 + dy][o_src] + 3)
    write_png_rgba8("red_base.png", w, h, red_base)
    write_png_rgba8("red_cand.png", w, h, red_cand)
    red_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "red_base.png", "candidate": "red_cand.png"}],
        "diagnostics": {
            "intent": "repair",
            "checks": ["copy"],
            "ignoreRegularPattern": True,
            "previewBytes": 0,
        },
    }
    _, rep_red = run_cli("verify", red_req, "out-red-periodic", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_red)
    assert all(
        f["severity"] != "high" for f in rep_red["frames"][0]["diagnostics"]["findings"]
    ), rep_red["frames"][0]["diagnostics"]["findings"]

    # 17. Overlapping component bounding boxes: an L-shaped non-cloned edit enclosing a cloned
    #     square must not cross-contaminate exact-changed pixel accounting.
    ov_rows = clone_grid(base_rows)
    # Cloned 48x48 square at (140, 140) copied from (20, 20) -> offset (-120, -120)
    for dy in range(48):
        for dx in range(48):
            osrc = (20 + dx) * 4
            odst = (140 + dx) * 4
            ov_rows[140 + dy][odst : odst + 4] = base_rows[20 + dy][osrc : osrc + 4]
    # Separate L-shaped independent texture patch at x in [110..210], y in [110..128] and x in [110..128], y in [110..210]
    for y in range(110, 210):
        for x in range(110, 210):
            if y < 128 or x < 128:
                o = x * 4
                ov_rows[y][o : o + 4] = bytes(rich_texture(x, y, seed=131, wave_seed=11))
    write_png_rgba8("overlap_bbox.png", w, h, ov_rows)
    ov_req = {
        "schema": "pixelweave/0.2-draft.1",
        "frames": [{"source": "base.png", "candidate": "overlap_bbox.png"}],
        "diagnostics": {"intent": "repair", "checks": ["copy"], "previewBytes": 0},
    }
    _, rep_ov = run_cli("verify", ov_req, "out-overlap", draft=True, expect_code=0)
    check("urn:pixelweave:report:0.2-draft.1", rep_ov)
    ov_diag = rep_ov["frames"][0]["diagnostics"]
    assert ov_diag["footprint"]["components"] == 2
    ov_exact = [f for f in ov_diag["findings"] if f["code"] == "exact_copy_offset"]
    assert len(ov_exact) == 1
    assert ov_exact[0]["offset"] == [-120, -120]
    assert ov_exact[0]["targetRect"] == [140, 140, 48, 48]

    print("Diagnostics suite passed (structure, illumination, schema, determinism and RPC verified).")


if __name__ == "__main__":
    validate = make_validator()
    with workspace():
        run_tests(validate)
