"""Independent integer PNG oracle and black-box agent protocol tests."""
from hashlib import sha256
from pathlib import Path
import json
import math
import os
import struct
import subprocess
import sys
import zlib

from workdir import workspace

EXE = Path(sys.argv[1]).resolve()


def png(name, width, height, pixel, depth=16, gamma=None, gray=False):
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data +
                struct.pack(">I", zlib.crc32(tag + data)))
    kind = 0 if gray else 6
    fmt = ">" + ("B" if depth == 8 else "H") * (1 if gray else 4)
    raw = b"".join(b"\0" + b"".join(struct.pack(fmt, *pixel(x, y)) for x in range(width))
                   for y in range(height))
    header = struct.pack(">IIBBBBB", width, height, depth, kind, 0, 0, 0)
    Path(name).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                           + (chunk(b"gAMA", struct.pack(">I", gamma)) if gamma else b"")
                           + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def decode(path):
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    w, h, depth, kind = struct.unpack_from(">IIBB", data, 16)
    assert kind == 6
    step = depth // 2
    compressed = bytearray()
    offset = 8
    while offset < len(data):
        length = struct.unpack_from(">I", data, offset)[0]
        section = data[offset+4:offset+length+8]
        assert zlib.crc32(section) == struct.unpack_from(">I", data, offset+8+length)[0]
        if section[:4] == b"IDAT":
            compressed += section[4:]
        offset += 12 + length
    raw = zlib.decompress(compressed)
    rows = []
    stride = step*w
    assert len(raw) == h*(stride+1)
    above = bytearray(stride)
    for start in range(0, len(raw), stride+1):
        mode = raw[start]
        row = bytearray(raw[start+1:start+1+stride])
        for i in range(stride):
            a, b, c = (row[i-step] if i >= step else 0), above[i], (above[i-step] if i >= step else 0)
            p = a+b-c
            paeth = min((a, b, c), key=lambda x: abs(x-p))
            row[i] = (row[i]+[0, a, b, (a+b)//2, paeth][mode]) % 256
        rows.append(list(struct.iter_unpack(">4H" if depth == 16 else ">4B", row)))
        above = row
    return rows


def run(action, out, spec, code=0):
    path = Path("job.json")
    path.write_text(spec if isinstance(spec, str) else json.dumps({"schema": "pixelweave/0.1", **spec}))
    result = subprocess.run([EXE, action, path, out], text=True, capture_output=True, timeout=20)
    assert result.returncode == code, (out, result.returncode, result.stdout, result.stderr)
    assert "runtime error:" not in result.stderr and "Sanitizer" not in result.stderr
    assert not list(Path(".").glob(".pixelweave-job-*"))
    if code in (1, 2):
        assert json.loads(result.stderr)["status"] in {"invalid", "error"}
        assert not Path(out).exists()
        return
    report = json.loads((Path(out)/"report.json").read_text())
    assert report["requestSha256"] == sha256(path.read_bytes()).hexdigest()
    assert report["status"] == json.loads(result.stdout)["status"]
    assert sha256((Path(out)/"report.json").read_bytes()).hexdigest() == json.loads(result.stdout)["reportSha256"]
    return report


def single(source, candidate=None):
    return {"frames": [{"source": source, **({"candidate": candidate} if candidate else {})}]}


def linear(v):
    c = v / 65535
    return c/12.92 if c <= .04045 else ((c+.055)/1.055)**2.4


def srgb(v):
    return round(65535*(12.92*v if v <= .0031308 else 1.055*v**(1/2.4)-.055))


def precision():
    def sample(x, y):
        return ((x*509+y) % 65536, 7+y, 65534-x, (x*179+y*71) % 65536)
    png("base.png", 135, 67, sample)
    png("protect.png", 135, 67, lambda x, y: (int(x == 65),), gray=True)
    png("allow.png", 135, 67, lambda x, y: (0, 0, 0, int(y < 64)*65535))
    spec = dict(single("base.png"), region=[62, 61, 8, 6], protect="protect.png", lockAlpha=True,
                mask={"file": "allow.png", "channel": "alpha"}, operations=[{"op": "grade", "ev": -1}])
    report = run("apply", "grade", spec)
    frame = report["frames"][0]
    assert frame["audit"]["changed"] == 21 and frame["audit"]["outsideChanged"] == 0
    assert frame["dirtyTiles"] == 2
    result = decode("grade/0.png")
    for y, row in enumerate(result):
        for x, p in enumerate(row):
            ref = sample(x, y)
            if 62 <= x < 70 and x != 65 and 61 <= y < 64:
                assert p[3] == ref[3]
                assert max(abs(a-srgb(linear(b)*.5)) for a, b in zip(p[:3], ref)) <= 1
            else:
                assert p == ref
    run("apply", "pinned", dict(spec, pins=report["inputs"], threads=1))
    assert Path("pinned/0.png").read_bytes() == Path("grade/0.png").read_bytes()
    run("apply", "stale", dict(spec, pins={"base.png": "0"*64}), 2)
    png("linear.png", 9, 4, lambda x, y: (12000, 40000, 38000, 65535), gamma=100000)
    run("apply", "twice", dict(single("linear.png"), operations=[{"op": "grade", "ev": 1},
                                                              {"op": "grade", "ev": -1}]))
    assert decode("twice/0.png") == decode("linear.png")
    assert b"gAMA"+struct.pack(">I", 100000) in Path("twice/0.png").read_bytes()
    png("black.png", 9, 4, lambda x, y: (0, 0, 0, 255), 8)
    png("white.png", 9, 4, lambda x, y: (65535,)*4)
    run("apply", "over", dict(single("black.png"), operations=[
        {"op": "over", "layer": "white.png", "at": [.5, 0]}]))
    assert decode("over/0.png")[0][0] == (srgb(.5),)*3+(65535,)
    png("edge.png", 2, 1, lambda x, y: (0, 255, 0, 0) if x else (255, 0, 0, 255), 8)
    run("apply", "fringe", dict(single("black.png"), operations=[
        {"op": "over", "layer": "edge.png", "at": [.5, 0]}]))
    assert decode("fringe/0.png")[0][1] == (srgb(.5), 0, 0, 65535)
    png("gray.png", 9, 4, lambda x, y: (128,), depth=8, gray=True)
    run("apply", "shadow", dict(single("white.png"), operations=[
        {"op": "shadow", "mask": "gray.png", "refine": 2, "feather": 1.5}]))
    assert abs(decode("shadow/0.png")[1][2][0]-srgb(127/255)) <= 1
    Path("box.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2">'
                               '<rect width="3" height="2" fill="red"/></svg>')
    run("apply", "vector", dict(single("black.png"), operations=[
        {"op": "over", "layer": "box.svg", "at": [6, 2]}]))
    assert decode("vector/0.png")[3][8] == (65535, 0, 0, 65535)


def model_inputs():
    # A matte plus a depth map should suppress the near half of the frame.
    png("depth.png", 9, 4, lambda x, y: (65535 if x > 3 else 0,), gray=True)
    depth = dict(single("black.png"), operations=[{"op": "over", "layer": "white.png",
                 "occlusion": {"depth": "depth.png", "plane": .5, "softness": .1}}])
    view = run("apply", "occlude", depth)
    assert view["frames"][0]["audit"]["bbox"] == [4, 0, 5, 4]
    png("normals.png", 9, 4, lambda x, y: (32768, 32768, 65535 if x > 4 else 0, 65535))
    run("apply", "normal", dict(single("white.png"), operations=[{"op": "grade",
        "relight": {"normals": "normals.png", "direction": [0, 0, 1], "ambient": .25}}]))
    pixels = decode("normal/0.png")[0]
    assert pixels[0][0] == srgb(.25) and pixels[-1][0] == 65535
    run("apply", "illumination", dict(single("white.png"), operations=[{"op": "grade",
        "relight": {"map": "gray.png"}}]))
    assert decode("illumination/0.png")[0][0][0] == srgb(128/255)
    # Known linear cast, estimated only from the unchanged surroundings.
    for k in (1, 2):
        png(f"cast{k}.png", 9, 4, lambda x, y: (k*(2500*x+400*y+1),)*3+(65535,), gamma=100000)
    view = run("apply", "calibrated", dict(single("cast2.png"), operations=[
        {"op": "over", "layer": "cast1.png", "matchContext": "white.png"}]))
    assert view["frames"][0]["audit"]["maxError16"] <= 1
    assert view["frames"][0]["calibration"][0]["samples"] == 36
    png("checker.png", 8, 8, lambda x, y: (255*((x+y) % 2),)*3+(255,), depth=8)
    run("apply", "down", dict(single("black.png"), operations=[
        {"op": "over", "layer": "checker.png", "scale": .125}]))
    assert decode("down/0.png")[0][0] == (srgb(.5),)*3+(65535,)
    ink = {"svg": Path("box.svg").read_text()}
    run("apply", "inline", dict(single("black.png"), operations=[
        {"op": "over", "layer": ink, "at": [6, 2]}]))
    assert decode("inline/0.png") == decode("vector/0.png")
    for size in (0, 6):
        qa = run("apply", f"fade{size}", dict(single("base.png"), region=[18, 12, 96, 43],
                 operations=[{"op": "grade", "ev": -2, "feather": size}]))
        peak = qa["frames"][0]["audit"]["boundary"]["peak"]
        assert peak < .002 if size else peak > .02
    budget = run("observe", "budget", dict(single("base.png", "tamper.png"),
                 protect="protect.png", view={"showGate": True, "byteBudget": 4096}))
    views = budget["frames"][0]["views"]
    assert set(views) == {"gate", "source", "candidate", "diff"}
    assert sum(v["bytes"] for v in views.values()) <= 4096
    assert len({v["width"] for v in views.values()}) == 1


def validation():
    png("tamper.png", 135, 67, lambda x, y: (1, 7, 65534, 0) if (x, y) == (0, 0)
        else ((x*509+y) % 65536, 7+y, 65534-x, (x*179+y*71) % 65536))
    spec = dict(single("base.png", "tamper.png"), region=[1, 0, 134, 67],
                view={"sample": [0, 0], "maxSide": 16, "diffGain": 65535})
    qa = run("verify", "failed", spec, 3)["frames"][0]
    assert qa["audit"]["outsideChanged"] == 1 and qa["audit"]["outsideMaxError16"] == 1
    assert decode("failed/0-diff.png")[0][0][0] == 255
    stats = run("observe", "zoom", dict(single("base.png"), view={
        "crop": [0, 1, 4, 2], "zoom": 8, "grid": 1, "sample": [0, 1]}))
    assert stats["frames"][0]["views"]["source"]["width"] == 32
    assert stats["frames"][0]["sample"]["source16"] == [1, 8, 65534, 71]
    run("apply", "discard", dict(single("base.png"), lockAlpha=True,
                                 operations=[{"op": "replace", "layer": "white.png"}]), 1)
    run("observe", "dup", '{"schema":"pixelweave/0.1","frames":[],"frames":[]}', 2)
    Path("truncated.png").write_bytes(Path("base.png").read_bytes()[:60])
    if os.name == "nt":
        Path("alias.png").mkdir()
    else:
        Path("alias.png").symlink_to("base.png")
    for n, case in enumerate([single("truncated.png"), single("alias.png"), dict(single("base.png"), threads=2**64-1), single("../base.png"), dict(single("base.png"), extras=True),
                              dict(single("base.png"), view={"zoom": -1}),
                              dict(single("base.png"), protect="white.png"),
                              dict(single("base.png"), region=[1, 2, 135, 67])]):
        run("observe", "bad"+str(n), case, 2)
    run("apply", "partial", {"timeBase": [1, 24], "frames": [{"source": "base.png", "pts": 0},
        {"source": "missing.png", "pts": 1}], "operations": [{"op": "grade", "ev": -1}]}, 2)


def sequence():
    frames = [{"source": "black.png", "pts": t} for t in (0, 1, 4, 7, 8)]
    op = {"op": "over", "layer": "white.png", "keys": [
        {"pts": 0, "opacity": 0}, {"pts": 4, "opacity": 1}, {"pts": 8, "opacity": 0}]}
    seq = {"timeBase": [1, 30], "frames": frames, "operations": [op]}
    report = run("apply", "flash", seq)
    assert report["status"] == "review"
    assert report["frames"][2]["temporal"]["flaggedBlocks"] == 1
    assert decode("flash/1.png")[0][0][0] == srgb(.25)
    frames[2]["cut"] = True
    assert run("apply", "cut", seq)["status"] == "candidate"
    frames[2]["pts"] = 1
    run("apply", "badpts", seq, 2)
    for i in range(3):
        png(f"s{i}.png", 64, 48, lambda x, y: (((x-i)*1231+y*221) % 55000, 4000, 50, 65535))
    moved = [{"source": f"s{i}.png", "pts": i} for i in range(3)]
    report = run("apply", "motion", {"frames": moved, "timeBase": [1, 25],
                                    "operations": [{"op": "grade", "ev": -.5}]})
    assert report["frames"][1]["temporal"]["testedBlocks"] >= 6
    assert report["status"] == "candidate"
    steady = [{"source": "black.png", "candidate": c, "pts": i}
              for i, c in enumerate(["black.png", "white.png", "white.png"])]
    spec = {"frames": steady, "timeBase": [1, 24], "view": {"indices": [1]}}
    qa = run("verify", "step", spec)
    assert qa["status"] == "passed" and qa["frames"][1]["temporal"]["peak"] == 0
    assert ["views" in f for f in qa["frames"]] == [False, True, False]
    steady[2]["candidate"] = "black.png"
    assert run("verify", "blip", spec)["status"] == "review"
    timeline = {"frames": [{"source": "black.png", "pts": i} for i in range(3)],
                "timeBase": [1, 24], "operations": [{"op": "over",
                "layer": ["box.svg"]*3, "keys": [{"pts": 0, "at": [0, 0]},
                                                {"pts": 2, "at": [6, 2]}]}]}
    qa = run("apply", "move", timeline)
    assert qa["frames"][1]["audit"]["bbox"] == [3, 1, 3, 2]


if __name__ == "__main__":
    with workspace():
        precision()
        validation()
        run("observe", "观察 结果", single("base.png"))
        model_inputs()
        sequence()
