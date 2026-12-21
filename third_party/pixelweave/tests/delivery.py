"""Audit public files independently of their edit history or original format."""
import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess

from studio import EXE, decode, png
from workdir import workspace


def call(*args, code=0, reason=None):
    result = subprocess.run([EXE, *args], capture_output=True, text=True, timeout=30)
    assert result.returncode == code, (args, result.stdout, result.stderr)
    assert not list(Path().glob(".pixelweave.tmp.*"))
    report = json.loads(result.stderr if code else result.stdout)
    if code:
        assert not report["publicReady"] and report["exitCode"] == code
        if reason:
            assert report["reason"] == reason, report
    else:
        assert not result.stderr
        assert report["privacyAudit"]["status"] == "not-applicable"
        assert report["pixelAudit"]["status"] == "unverified"
        assert report["deliveryAudit"]["status"] == "passed"
    return report


def export(source, output, *flags):
    report = call("export", source, "--profile", "flat-exact", "--output", output, *flags)
    assert report["publicReady"]
    audit = report["deliveryAudit"]
    data = Path(output).read_bytes()
    assert audit["sha256"] == hashlib.sha256(data).hexdigest()
    assert audit["bytes"] == len(data)
    checked = call("audit", output, "--reference", source, *flags)
    assert checked["deliveryAudit"] == audit
    assert not checked["publicReady"] and checked["status"] == "verified"
    return audit


def simple():
    png("one.png", 5, 1, lambda x, y: (17, 34, 51, 255), depth=8)
    audit = export("one.png", "成品.svg")
    assert audit["paths"] == audit["segments"] == 1
    assert audit["visiblePixels"] == 5 and audit["opacityGroups"] == 0
    data = Path("成品.svg").read_bytes()
    path = re.search(b"<path [^>]*>", data)[0]
    assert b'M0 0h5' in path
    for reason, changed in [
        ("OVERDRAW", data.replace(path, path * 2)),
        ("HISTORY_PRESENT", data.replace(path, b"<desc>secret</desc>" + path)),
        ("HISTORY_PRESENT", data.replace(path, b"<metadata/>" + path)),
        ("NONCANONICAL_SVG", data.replace(path, b"<clipPath/>" + path)),
        ("NONCANONICAL_SVG", data.replace(b"h5", b"h6")),
        ("NONCANONICAL_SVG", data.replace(b"h5", b"h0")),
        ("NONCANONICAL_SVG", data.replace(b"h5", b"h999999999999999999999999")),
        ("NONCANONICAL_SVG", data.replace(b"h5", b"h05")),
        ("NONCANONICAL_SVG", data + b" "),
        ("NONCANONICAL_SVG", data.replace(b"<g ", b'<g id="hidden" ')),
        ("MISSING_PAINT", data.replace(b"h5", b"h4").replace(b"h-5", b"h-4")),
        ("PIXEL_MISMATCH", data.replace(b"#123", b"#fff")),
    ]:
        Path("bad.svg").write_bytes(changed)
        report = call("audit", "bad.svg", "--reference", "one.png", code=3, reason=reason)
        if reason == "OVERDRAW":
            assert report["targetRect"] == [0, 0, 1, 1]
        if reason == "MISSING_PAINT":
            assert report["targetRect"] == [4, 0, 1, 1]
    call("export", "one.png", "--output", "成品.svg", code=2)
    assert Path("成品.svg").read_bytes() == data
    call("export", "one.png", "--output", "bad.png", "--profile", "redacted",
         code=3, reason="PRIVACY_UNPROVEN")
    assert not Path("bad.png").exists()
    for args in [[], ["--output", "one.png"], ["--force", "ok.svg"],
                 ["--output", "ok.svg", "--output", "ok.svg"]]:
        call("export", "one.png", *args, code=2)
    assert not Path("ok.svg").exists()
    export("one.png", "small.svgz")
    blob = Path("small.svgz").read_bytes()
    assert blob[3:8] == b"\0" * 5
    for changed in [blob + blob, blob + b"hidden", blob[:-1],
                    blob[:4] + b"\1" + blob[5:], gzip.decompress(blob)]:
        Path("bad.svgz").write_bytes(changed)
        call("audit", "bad.svgz", "--reference", "one.png", code=3, reason="NONCANONICAL_SVG")
    export("small.svgz", "same.svg")
    assert Path("same.svg").read_bytes() == data


def transparency():
    for name, hidden in [("a", 44), ("b", 201)]:
        def pixel(x, y):
            return (100, x, y, x) if x else (hidden, 7, 12, 0)

        png(name + ".png", 256, 2, pixel, depth=8)
        stats = export(name + ".png", name + ".svg")
        assert stats["visiblePixels"] == 510 and stats["opacityGroups"] >= 254
        assert stats["hiddenRgbPixels"] == stats["changedPixels"] == 0
    assert Path("a.svg").read_bytes() == Path("b.svg").read_bytes()
    alpha = Path("a.svg").read_bytes()
    assert b' opacity="0.999999"' in alpha
    for replacement in (b'', b' opacity="0.999"', b' opacity="1"'):
        Path("bad-alpha.svg").write_bytes(alpha.replace(b' opacity="0.999999"', replacement))
        call("audit", "bad-alpha.svg", "--reference", "a.png", code=3, reason="NONCANONICAL_SVG")
    export("a.svg", "from-svg.png")
    for x, (r, g, b, a) in enumerate(decode("from-svg.png")[1]):
        assert a == x
        for channel, original in zip((r, g, b), (100, x, 1)):
            assert (channel * x + 127) // 255 == (original * x + 127) // 255
    png("empty.png", 2, 2, lambda x, y: (1, 2, 3, 0), depth=8)
    assert export("empty.png", "empty.svg")["paths"] == 0
    # Relative movements, many subpaths, split at 4,096 runs.
    png("checker.png", 129, 129, lambda x, y: (255, 0, 0, ((x+y) % 2) * 255), depth=8)
    assert export("checker.png", "checker.svg")["paths"] == 3
    assert b"m" in Path("checker.svg").read_bytes()


def precision():
    png("linear.png", 3, 2, lambda x, y: (100, 200, 300, 65535 if x else 0), gamma=100000)
    call("export", "linear.png", "--output", "fail.svg", code=3, reason="LOSSY_TARGET")
    assert not Path("fail.svg").exists()
    stats = export("linear.png", "master.png")
    assert stats["transfer"] == "linear" and stats["bitDepth"] == 16
    assert decode("linear.png") == decode("master.png")
    Path("extra.png").write_bytes(Path("master.png").read_bytes() + b"old data")
    call("audit", "extra.png", "--reference", "linear.png", code=3, reason="NONCANONICAL_PNG")
    stats = export("linear.png", "derived.svg", "--precision", "srgb8-derived")
    assert stats["quantizedPixels"] == 6 and stats["bitDepth"] == 8
    png("scalable.png", 3, 2, lambda x, y: (257, 514, x * 257, 65535))
    assert export("scalable.png", "exact.svg")["quantizedPixels"] == 0


def legacy():
    def art(color):
        return ('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="1">'
                f'<rect width="5" height="1" fill="{color}"/></svg>')

    Path("source.svg").write_text(art("#f00"))
    Path("cover.svg").write_text(art("#123"))
    for i, options in enumerate([[], ["--flatten"], ["--replace", "--region", "0", "0", "5", "1"]]):
        path = f"private{i}.svg"
        subprocess.run([EXE, "edit", "source.svg", "--overlay", "cover.svg", *options, path],
                       check=True, capture_output=True, timeout=15)
        assert b"desc" in Path(path).read_bytes() or b"#f00" in Path(path).read_bytes()
        export(path, f"public{i}.svg")
        assert Path(f"public{i}.svg").read_bytes() == Path("成品.svg").read_bytes()


if __name__ == "__main__":
    with workspace():
        simple()
        transparency()
        precision()
        legacy()
