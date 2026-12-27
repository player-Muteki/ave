"""Exercise the installed-style CLI with deterministic, dependency-free PNGs."""
import gzip
import os
from pathlib import Path
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET
import zlib

from workdir import workspace

EXE = Path(sys.argv[1]).resolve()


def png(width, height, raw, color_type=6, palette=b""):
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data)))

    hdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", hdr)
            + (chunk(b"PLTE", palette) if palette else b"")
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def run(*args, code=0):
    p = subprocess.run([EXE, *args], capture_output=True, timeout=30, text=True)
    assert p.returncode == code, (args, p.returncode, p.stdout, p.stderr)
    return p.stdout


def inspect(path):
    data = Path(path).read_bytes()
    if path.endswith(".svgz"):
        data = gzip.decompress(data)
    root = ET.fromstring(data)
    tags = {"svg", "g", "path", "linearGradient", "radialGradient", "defs", "stop", "mask"}
    for node in root.iter():
        assert node.tag in {"{http://www.w3.org/2000/svg}" + s for s in tags}
        for key, value in node.items():
            assert "href" not in key
            assert "url(" not in value or value.startswith("url(#")
    return data


def suite():
    run("--help")
    assert run("--version").strip() == run("--help").split(" |")[0]
    im = Path("蓝猫.png")
    raw = b"".join(b"\0" + bytes([n for x in range(51)
                                   for n in (x*5, y*12, x+y, 255)]) for y in range(17))
    im.write_bytes(png(51, 17, raw))
    for opt in (["--jobs", "0"], ["--jobs", "7"], ["--bad"], ["--mode", "bad"], ["--tile"], ["--tile", "0"],
                ["--mode", "trace", "--simplify", "nan"], ["--colors", "2"],
                ["--mode", "gradient", "--tolerance", "256"]):
        run(*opt, im, "invalid.svg", code=2)
    assert not Path("invalid.svg").exists()
    run(im, "bad.jpg", code=2)
    run("nonexistent", "absent.svg", code=1)
    run(im, "missing/dir.svg", code=1)
    for ext in ("svg", "svgz"):
        dest = "render." + ext
        info = run("--verbose", im, dest)
        assert "max_error=0 changed=0" in info
        data = inspect(dest)
        run(im, dest, code=2)
        run("--force", im, dest)
        assert inspect(dest) == data
    assert inspect("render.svg") != b""
    # Ensure candidate order and compressed bytes do not depend on scheduling.
    wide = Path("wide.png")
    rows = b"".join(b"\0"+bytes((x*19+y*13)%251 for x in range(128)) for y in range(128))
    wide.write_bytes(png(128, 128, rows, 0))
    for jobs in ("1", "3"):
        run("--jobs", jobs, wide, "jobs"+jobs+".svgz")
    assert len(inspect("jobs1.svgz")) > 65536
    assert Path("jobs1.svgz").read_bytes() == Path("jobs3.svgz").read_bytes()
    before = Path("render.svg").read_bytes()
    for bad in [b"x", im.read_bytes()[:52], png(32768, 1, b"")]:
        Path("bad.png").write_bytes(bad)
        run("--force", "bad.png", "render.svg", code=1)
        assert Path("render.svg").read_bytes() == before
    if hasattr(os, "pathconf") and os.pathconf(".", "PC_NAME_MAX") >= 255:
        long_path = "x"*251 + ".svg"
        run(im, long_path)
        assert inspect(long_path) == before
    if hasattr(os, "mkfifo"):
        os.mkfifo("special.svg")
        run("--force", im, "special.svg", code=2)
        assert Path("special.svg").is_fifo()
    if os.name == "nt":
        Path("special.svg").mkdir()
        run("--force", im, "special.svg", code=2)
        assert Path("special.svg").is_dir()
    else:
        Path("symlink.svg").symlink_to("render.svg")
        run("--force", im, "symlink.svg", code=2)
        assert Path("symlink.svg").is_symlink()
    os.link(im, "alias.svg")
    run("--force", im, "alias.svg", code=2)
    for name, data in {
        "gray": png(2, 1, b"\0\x00\xff", 0),
        "pal": png(2, 1, b"\0\x00\x01", 3, b"\xff\0\0\0\0\xff"),
        "alpha": png(256, 1, b"\0"+b"".join(bytes([9, 42, 203, i]) for i in range(256))),
        "empty": png(1, 1, b"\0\xff\xff\xff\0"),
    }.items():
        Path(name).write_bytes(data)
        assert "changed=0" in run(name, name+".svgz")
        inspect(name+".svgz")
    for mode in ("trace", "gradient"):
        dest = mode + "-alpha.svg"
        run("--fast", "--mode", mode, "alpha", dest)
        assert b"<mask" in inspect(dest)
        assert "changed=0" in run("--mode", mode, "empty", mode+"-empty.svg")
        run("--fast", "--mode", mode, im, mode+".svg")
        inspect(mode+".svg")
    for tol in (0, 1, 8, 255):
        info = run("--mode", "gradient", "--force", "--tolerance", str(tol),
                   "--tile", "4", im, "g.svgz")
        stats = dict(item.split("=") for item in info.split())
        assert int(stats["max_error"]) <= tol
    # Only one publisher may claim the same output without --force.
    writers = [subprocess.Popen([EXE, im, "race.svg"], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE) for _ in range(5)]
    for proc in writers:
        proc.communicate(timeout=20)
    assert [p.returncode for p in writers].count(0) == 1
    assert inspect("race.svg") == before
    assert not list(Path(".").glob("*.tmp.*"))


with workspace():
    suite()
