"""Measure the Pixelweave 0.2.0 primitives through the persistent direct-edit server.

Each workload runs one warm-up plus 31 measured iterations (P95 is the 30th sorted sample, matching
docs/validation-0.1.8.md). Timings include protocol parsing, solver work, SpanIndex updates and
preview encoding, but exclude host approval and external delivery.
"""
import json
import math
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

W, H = 1254, 1254
ROI = [595, 595, 128, 128]
WIRE = "pixelweave/direct-edit/0.2"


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


def percentile(values):
    ordered = sorted(values)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


def build_fixtures(work: Path):
    def rgb(x, y):
        return bytes(((x // 16 * 13 + y // 16 * 7) % 180 + 40,
                      (x // 32 * 11 + y // 8 * 5) % 160 + 50,
                      (y // 16 * 17) % 140 + 60))

    make_png(work / "base.png", W, H, 2, [b"".join(rgb(x, y) for x in range(W)) for y in range(H)])

    def mask_row(fn):
        rows = []
        for y in range(H):
            row = bytearray(W)
            for x in range(W):
                if fn(x, y):
                    row[x] = 255
            rows.append(bytes(row))
        return rows

    make_png(work / "roi.png", W, H, 0,
             mask_row(lambda x, y: ROI[0] <= x < ROI[0] + ROI[2] and ROI[1] <= y < ROI[1] + ROI[3]))
    make_png(work / "half.png", W, H, 0,
             mask_row(lambda x, y: ROI[0] <= x < ROI[0] + ROI[2] // 2 and
                      ROI[1] <= y < ROI[1] + ROI[3]))
    make_png(work / "protect.png", W, H, 0,
             mask_row(lambda x, y: ROI[0] + 40 <= x < ROI[0] + 48 and
                      ROI[1] + 40 <= y < ROI[1] + 48))


def vector_svg(paths=96):
    body = []
    for i in range(paths):
        x = ROI[0] + (i % 12) * 8
        y = ROI[1] + (i // 12) * 8
        body.append(
            f'<path d="M{x},{y} C{x + 4},{y + 2} {x + 7},{y + 5} {x + 8},{y + 8} '
            f'L{x},{y + 8} Z" fill="#{40 + i % 200:02x}3050"/>')
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}">'
            f'<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
            f'<stop offset="0%" stop-color="#8a3a2a" stop-opacity="0.7"/>'
            f'<stop offset="100%" stop-color="#8a3a2a" stop-opacity="0"/></linearGradient></defs>'
            + "".join(body) + '</svg>')


def main():
    exe = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory(prefix="pw-bench20-") as tmp:
        work = Path(tmp)
        build_fixtures(work)

        def host(*args):
            data = subprocess.check_output([exe, "direct", *args, "--project", "p"],
                                           cwd=work, timeout=120, text=True)
            return json.loads(data)

        host("import", "base.png", "--name", "p")
        for name in ("roi", "half", "protect"):
            host("mask", f"{name}.png", "--name", name)
        state = host("show")

        mesh = {
            "mode": "grid", "cols": 3, "rows": 3,
            "srcPoints": [[ROI[0] + 20, ROI[1] + 20], [ROI[0] + 60, ROI[1] + 20],
                          [ROI[0] + 100, ROI[1] + 20],
                          [ROI[0] + 20, ROI[1] + 60], [ROI[0] + 60, ROI[1] + 60],
                          [ROI[0] + 100, ROI[1] + 60],
                          [ROI[0] + 20, ROI[1] + 100], [ROI[0] + 60, ROI[1] + 100],
                          [ROI[0] + 100, ROI[1] + 100]],
            "dstPoints": [[ROI[0] + 22, ROI[1] + 18], [ROI[0] + 62, ROI[1] + 16],
                          [ROI[0] + 102, ROI[1] + 18],
                          [ROI[0] + 18, ROI[1] + 62], [ROI[0] + 58, ROI[1] + 60],
                          [ROI[0] + 98, ROI[1] + 62],
                          [ROI[0] + 22, ROI[1] + 102], [ROI[0] + 62, ROI[1] + 100],
                          [ROI[0] + 102, ROI[1] + 102]],
            "featherPx": 4.0, "matchLighting": "local", "sampleSource": "original",
        }
        workloads = {
            "observe4x": dict(kind="observe", view=dict(crop=[ROI[0], ROI[1], 256, 256], zoom=4,
                                                        sampleMetrics=True,
                                                        returnInlineImage=True)),
            "vectorDraft": dict(kind="draft", changes=[dict(
                kind="vector", guide=dict(svg=vector_svg(), blendMode="multiply", featherPx=1.5,
                                          matchCamera=True, seed=7))]),
            "meshWarpDraft": dict(kind="draft", changes=[dict(
                kind="mesh_warp", guide=mesh)]),
            "mixedDraft": dict(kind="draft", changes=[
                dict(kind="mesh_warp", guide=mesh),
                dict(kind="vector", guide=dict(svg=vector_svg(24), blendMode="soft-light",
                                               featherPx=2.0, matchCamera=True, seed=11)),
                dict(kind="adjust", guide=dict(exposureEv=-0.2, temperature=0.05,
                                               featherPx=8.0))]),
        }

        args = [str(exe), "serve", "--stdio", "--protocol", "direct-edit", "--root", str(work)]
        results = {}
        with subprocess.Popen(args, cwd=work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True) as server:
            counter = [0]

            def call(workload):
                counter[0] += 1
                ident = counter[0]
                if workload["kind"] == "observe":
                    message = dict(jsonrpc="2.0", id=ident, method="observe",
                                   params=dict(project="p", view=workload["view"]))
                else:
                    request = dict(
                        schema=WIRE, phase="draft", requestId=f"d{ident}",
                        base=dict(project="p", revision=state["revision"], epoch=state["epoch"]),
                        intent="2.0 benchmark",
                        selection=dict(bounds=ROI, mask="roi", protect="protect"),
                        changes=workload["changes"],
                        output=dict(format="svg", precision="srgb8-exact", privacy="clean"),
                        preview=dict(includeStepPreviews=False, roi=ROI, zoom=1,
                                     returnInlineImages=False))
                    message = dict(jsonrpc="2.0", id=ident, method="edit", params=request)
                start = time.perf_counter()
                server.stdin.write(json.dumps(message) + "\n")
                server.stdin.flush()
                line = server.stdout.readline()
                elapsed = (time.perf_counter() - start) * 1000
                reply = json.loads(line)
                if reply.get("id") != ident or "result" not in reply:
                    raise RuntimeError(reply)
                if reply["result"].get("status") not in ("observed", "drafted"):
                    raise RuntimeError(reply["result"])
                return elapsed

            for name, workload in workloads.items():
                call(workload)  # warm-up
                samples = [call(workload) for _ in range(31)]
                results[name] = dict(
                    p50Ms=round(sorted(samples)[len(samples) // 2], 2),
                    p95Ms=round(percentile(samples), 2),
                    minMs=round(min(samples), 2), maxMs=round(max(samples), 2), runs=31)

        epoch_after = host("show")["epoch"]
        print(json.dumps(dict(canvas=[W, H], roi=ROI, protocol=WIRE,
                              epochAfterDrafts=epoch_after,
                              expectedEpoch=state["epoch"],
                              workloads=results), indent=2))


if __name__ == "__main__":
    main()
