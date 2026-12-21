"""Integration contracts for reversible SVG edits. No third-party dependencies."""
import gzip
from pathlib import Path
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET
import zlib

from workdir import workspace

EXE = Path(sys.argv[1]).resolve()


def run(*args, ok=True):
    p = subprocess.run([EXE, *map(str, args)], capture_output=True, timeout=30, text=True)
    assert (p.returncode == 0 if ok else p.returncode in (1, 2)), (args, p.stdout, p.stderr)
    assert "Sanitizer" not in p.stderr and "runtime error:" not in p.stderr
    return p.stdout


def svg(body, w=16, h=12):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}">'
            f'{body}</svg>\n').encode()


def patch():
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data)))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 1, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes([0, 255, 1, 1, 128, 1, 1, 1, 0])))
            + chunk(b"IEND", b""))


def suite():
    assert "--replace" in run("edit", "--help")
    assert "undo" in run("undo", "-h")
    original = svg('<rect id="pw1-clip" width="16" height="12" fill="#123456"/>')
    Path("base.svg").write_bytes(original)
    Path("art.svg").write_bytes(svg('<rect id="pw1-clip" width="16" height="12" fill="red"/>'))
    Path("mask.svg").write_bytes(svg('<rect width="7" height="10" fill="white"/>'))
    args = ("edit", "base.svg", "--overlay", "art.svg")
    stats = run(*args, "--mask", "mask.svg", "--region", 3, 4, 9, 7, "--name", "ink",
                "--preserve-outside", "--output", "one.svgz")
    assert "changed=24 outside_changed=0 bbox=3,4,4,6" in stats
    first = gzip.decompress(Path("one.svgz").read_bytes())
    assert first.count(original) == 1 and b'pw2-layer-ink' in first
    ids = [e.get("id") for e in ET.fromstring(first).iter() if e.get("id")]
    assert len(ids) == len(set(ids))
    Path("soft.svg").write_bytes(svg(
        '<defs><linearGradient id="pw1-clip"><stop offset="0" stop-color="white"/>'
        '<stop offset="1" stop-color="#999"/></linearGradient></defs>'
        '<rect width="8" height="12" fill="url(#pw1-clip)"/>'
        '<rect x="8" width="8" height="12" fill="black"/>'))
    stats = run(*args, "--mask", "soft.svg", "soft-out.svg")
    assert "changed=96 outside_changed=0 bbox=0,0,8,12" in stats
    assert b'url(#pw2-m-pw1-clip)' in Path("soft-out.svg").read_bytes()
    Path("patch.png").write_bytes(patch())
    stats = run("edit", "one.svgz", "--pad-top", 5, "--overlay", "patch.png",
                "--at", 4, 2, "two.svg")
    assert "changed=1 outside_changed=0 bbox=4,2,1,1" in stats
    assert b"<image" not in Path("two.svg").read_bytes()
    run("undo", "two.svg", "first.svg")
    assert Path("first.svg").read_bytes() == first
    run("undo", "first.svg", "base.svgz")
    assert gzip.decompress(Path("base.svgz").read_bytes()) == original
    Path("corrupt.svg").write_bytes(first.replace(b"123456", b"111111"))
    run("undo", "corrupt.svg", "fail.svg", ok=False)
    run("undo", "base.svg", "fail.svg", ok=False)
    run(*args, "--force", "base.svg", ok=False)
    run(*args, "--force", "art.svg", ok=False)
    assert Path("base.svg").read_bytes() == original
    run(*args, "--scale", .5, "--rotate", 90, "--at", 9, 1, "--opacity", .5, "small.svg")
    stats = run("edit", "base.svg", "--overlay", "patch.png", "--replace",
                "--at", 2, 3, "--region", 2, 3, 2, 1, "replace.svg")
    assert "changed=2 outside_changed=0 bbox=2,3,2,1" in stats
    run("undo", "replace.svg", "back.svg")
    assert Path("back.svg").read_bytes() == original
    for bad in [("--replace",), ("--at", 200, 0), ("--name", "<"), ("--opacity", "nan"), ("--scale", 0),
                ("--region", 4, 6, 16, 12), ("--mask", "mask.svg", "--pad-top", 10)]:
        run(*args, *bad, "fail.svg", ok=False)
    for body in ['<script/>', '<image/>', '<g onclick="x"/>', '<g style="fill:red"/>',
                 '<path fill="url(https://example.org)"/>', '<path fill="url(#missing)"/>',
                 '<g id="a"/><g id="a"/>', '<!DOCTYPE svg>', '<?xml-stylesheet?>']:
        Path("bad.svg").write_bytes(svg(body))
        run("edit", "base.svg", "--overlay", "bad.svg", "fail.svg", ok=False)
    Path("broken.svgz").write_bytes(gzip.compress(original)[:-4])
    run("edit", "broken.svgz", "--overlay", "art.svg", "fail.svg", ok=False)
    assert not Path("fail.svg").exists()

    # Flattened single-pass SVG editing + undo/render separation (--flatten, --undo-out, --no-undo)
    # 1. Standalone reversible --flatten: no dead original <rect>, zero <g opacity> on opaque result,
    #    undo payload lives strictly in non-rendering <desc>, and undo restores original byte-for-byte.
    stats = run(*args, "--mask", "soft.svg", "--flatten", "flat-standalone.svg")
    assert "changed=96 outside_changed=0 flattened=1 bbox=0,0,8,12" in stats
    flat_xml = Path("flat-standalone.svg").read_bytes()
    assert b"<g opacity=" not in flat_xml
    assert b"pixelweave-v0.2-z " in flat_xml
    assert original not in flat_xml
    run("undo", "flat-standalone.svg", "flat-restored.svg")
    assert Path("flat-restored.svg").read_bytes() == original

    # 2. Sidecar undo separation (--flatten --undo-out / undo --undo-from): pure render SVG with
    #    only a compact SHA-256 header; rejects tampered sidecar or missing --undo-from.
    stats = run(
        *args,
        "--mask",
        "soft.svg",
        "--flatten",
        "--undo-out",
        "flat-undo.svgz",
        "flat-sidecar.svg",
    )
    assert "changed=96 outside_changed=0 flattened=1" in stats
    sidecar_xml = Path("flat-sidecar.svg").read_bytes()
    assert b"<g opacity=" not in sidecar_xml
    assert b"pixelweave-v0.2-sidecar " in sidecar_xml
    run("undo", "flat-sidecar.svg", "fail.svg", ok=False)
    run("undo", "flat-sidecar.svg", "--undo-from", "flat-undo.svgz", "flat-sidecar-restored.svg")
    assert Path("flat-sidecar-restored.svg").read_bytes() == original
    Path("tampered-undo.svgz").write_bytes(gzip.compress(original.replace(b"123456", b"654321")))
    run("undo", "flat-sidecar.svg", "--undo-from", "tampered-undo.svgz", "fail.svg", ok=False)

    # Local history is private, non-recursive, and outside the drawing tree.
    stats = run(*args, "--region", 3, 2, 4, 2, "--flatten", "--history", "pixel-delta", "pixel.svg")
    assert "history=pixel-delta depth=1 private=1" in stats
    saved = Path("pixel.svg").read_bytes()
    assert saved.count(b"<metadata>") == 1 and saved.index(b"<metadata>") > saved.rindex(b"<path")
    assert b"<desc>" not in saved and original not in saved
    assert ET.fromstring(saved)[-1].tag.endswith("metadata")
    run("undo", "pixel.svg", "--require-level", "xml", "fail.svg", ok=False)
    run("undo", "pixel.svg", "--require-level", "pixel", "pixel-restored.svg")
    run("export", "base.svg", "--output", "expected.svg")
    assert Path("expected.svg").read_bytes() == Path("pixel-restored.svg").read_bytes()
    run("export", "pixel.svg", "--output", "public.svg")
    assert Path("public.svg").read_bytes() == saved.split(b"<metadata>")[0] + b"</svg>"
    run("edit", "pixel.svg", "--overlay", "art.svg", "--region", 1, 1, 1, 1, "--flatten",
        "--history", "xml-delta", "second.svgz")
    assert gzip.decompress(Path("second.svgz").read_bytes()).count(b"<metadata>") == 1
    run("undo", "second.svgz", "--require-level", "xml", "again.svg")
    assert Path("again.svg").read_bytes() == saved
    run("edit", "again.svg", "--overlay", "art.svg", "--pad-top", 3, "--flatten",
        "--history", "pixel-delta", "bigger.svg")
    run("undo", "bigger.svg", "smaller.svg")
    assert Path("smaller.svg").read_bytes() == saved
    run("undo", "smaller.svg", "smaller-restored.svg")
    assert Path("smaller-restored.svg").read_bytes() == Path("expected.svg").read_bytes()
    run(*args, "--flatten", "--history", "xml-delta", "xml.svg")
    run("undo", "xml.svg", "--require-level", "xml", "xml-restored.svg")
    assert Path("xml-restored.svg").read_bytes() == original
    Path("unrelated.svg").write_bytes(b'<svg width="16" height="12" xmlns="http://www.w3.org/2000/svg"/>')
    snap = ("edit", "unrelated.svg", "--overlay", "art.svg", "--flatten", "--history", "xml-delta")
    run(*snap, "fail.svg", ok=False)
    assert "xml-snapshot" in run(*snap, "--allow-snapshot", "snapshot.svg")
    run("undo", "snapshot.svg", "original-again.svg")
    assert Path("original-again.svg").read_bytes() == Path("unrelated.svg").read_bytes()
    for changed in [saved.replace(b"<pw:chunk>", b"<pw:chunk>AAAA", 1),
                    saved.replace(b"<metadata>", b"<metadata wrong>", 1),
                    saved.replace(b"<path ", b"<path  ", 1), saved[:-10]]:
        Path("invalid-local.svg").write_bytes(changed)
        run("undo", "invalid-local.svg", "fail.svg", ok=False)
    assert not Path("fail.svg").exists()

    # 3. Pure render-only --flatten --no-undo + invalid option combinations rejected.
    stats = run(*args, "--mask", "soft.svg", "--flatten", "--no-undo", "flat-noundo.svg")
    assert "flattened=1" in stats
    noundo_xml = Path("flat-noundo.svg").read_bytes()
    assert b"<g opacity=" not in noundo_xml and b"<desc>" not in noundo_xml
    run("undo", "flat-noundo.svg", "fail.svg", ok=False)
    for bad in [
        ("--no-undo",),
        ("--undo-out", "u.svgz"),
        ("--flatten", "--no-undo", "--undo-out", "u.svgz"),
    ]:
        run(*args, *bad, "fail.svg", ok=False)


with workspace():
    suite()
