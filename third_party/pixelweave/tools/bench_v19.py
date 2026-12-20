"""Measure G11 growth and G12 latency through a persistent direct-edit server."""
import math
import statistics
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import zlib


def make_png(path: Path, w: int, h: int, color_type: int, raw_rows):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    comp = zlib.compressobj(level=1)
    idat = bytearray()
    for row in raw_rows:
        idat.extend(comp.compress(b"\x00" + row))
    idat.extend(comp.flush())
    ihdr = struct.pack(">IIBBBBB", w, h, 8, color_type, 0, 0, 0)
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", bytes(idat)) + chunk(b"IEND", b"")
    )


def main():
    exe = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory(prefix="pw-bench19-") as tmp:
        work = Path(tmp)
        # 1254x1254 textured canvas matching G12 flagship dimensions
        w, h = 1254, 1254
        rows = []
        for y in range(h):
            row = bytearray(w * 3)
            by = (y // 16 * 17) % 140 + 60
            for x in range(w):
                row[3 * x + 0] = (x // 16 * 13 + y // 16 * 7) % 180 + 40
                row[3 * x + 1] = (x // 32 * 11 + y // 8 * 5) % 160 + 50
                row[3 * x + 2] = by
            rows.append(bytes(row))
        make_png(work / "base.png", w, h, 2, rows)

        mask_rows = []
        cx0, cy0 = (w - 64) // 2, (h - 64) // 2
        for y in range(h):
            row = bytearray(w)
            if cy0 <= y < cy0 + 64:
                row[cx0 : cx0 + 64] = b"\xff" * 64
            mask_rows.append(bytes(row))
        make_png(work / "center64.png", w, h, 0, mask_rows)

        def host(*args):
            data = subprocess.check_output([exe, "direct", *args, "--project", "p"],
                                           cwd=work, timeout=60, text=True)
            return json.loads(data)

        def size():
            return sum(f.stat().st_size for f in (work / "p").rglob("*") if f.is_file())

        host("import", "base.png", "--name", "p")
        host("mask", "center64.png", "--name", "m")
        initial = size()
        measurements = []
        args = [exe, "serve", "--stdio", "--protocol", "direct-edit", "--root", work]
        with subprocess.Popen(args, cwd=work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True) as server:
            def edit(index, params):
                message = json.dumps(dict(jsonrpc="2.0", id=index, method="edit", params=params))
                start = time.perf_counter()
                server.stdin.write(message + "\n")
                server.stdin.flush()
                line = server.stdout.readline()
                duration = (time.perf_counter() - start) * 1000
                reply = json.loads(line)
                if reply.get("id") != index or "result" not in reply:
                    raise RuntimeError(reply)
                return reply["result"], duration

            # Exclude guide registration and host approval. Include all protocol,
            # solver, diagnostic, audit and persistence work for both phases.
            for i in range(101):
                (work / "g.json").write_text(json.dumps({"color": [40 + i, 120, 175]}))
                host("guide", "g.json", "--name", f"g{i}")
                st = host("show")
                old = size()
                common = dict(schema="pixelweave/direct-edit/0.1-draft.1",
                              base=dict(project="p", revision=st["revision"], epoch=st["epoch"]))
                prep, a = edit(2*i, dict(
                    **common, phase="prepare", requestId=f"p{i}", intent="recolor center",
                    selection=dict(bounds=[cx0, cy0, 64, 64], mask="m", protect="none"),
                    changes=[dict(kind="recolor", guide=f"g{i}")], candidates=1,
                    output=dict(format="svg", precision="srgb8-exact", privacy="clean")))
                candidate = prep["candidates"][0]
                if candidate["changedPixels"] != 4096 or candidate["hardFailed"]:
                    raise RuntimeError("benchmark did not change the full region")
                host("authorize", "--prepared", f"p{i}", "--candidate", "candidate-a",
                     "--decision-ref", f"d{i}", "--reason", "isolated benchmark")
                result, b = edit(2*i+1, dict(
                    **common, phase="commit", requestId=f"c{i}", preparedRequestId=f"p{i}",
                    candidate="candidate-a", decisionRef=f"d{i}"))
                if (result["status"] != "committed" or result["publicReady"] or
                        result["revision"] == st["revision"]):
                    raise RuntimeError("missing private revision or invalid publication")
                revision = work / "p" / "objects" / result["revisionHash"]
                checkpoint = "checkpoint" in json.loads(revision.read_bytes())
                measurements.append(dict(
                    step=i, prepareMs=round(a, 3), commitMs=round(b, 3), totalMs=round(a+b, 3),
                    diagnosticsMs=candidate["diagnostics"]["elapsedMs"],
                    revision=result["revision"], growthBytes=size()-old,
                    checkpoint=checkpoint))

        hot = measurements[1:]
        before = size()
        host("gc")
        after = size()

        def percentile(key, runs):
            return sorted(x[key] for x in runs)[math.ceil(0.95 * len(runs))-1]

        print(json.dumps(dict(
            canvas=[w, h], roi=[cx0, cy0, 64, 64], initialBytes=initial,
            beforeGcBytes=before, afterGcBytes=after, warmup=measurements[0],
            medianGrowthBytes=statistics.median(m["growthBytes"] for m in hot),
            medianWithoutCheckpoints=statistics.median(m["growthBytes"] for m in hot
                                                        if not m["checkpoint"]),
            p95First31Ms={k: percentile(k, hot[:31]) for k in ("prepareMs", "commitMs", "totalMs")},
            p95AllMs=percentile("totalMs", hot), runs=hot), indent=2))


if __name__ == "__main__":
    main()
