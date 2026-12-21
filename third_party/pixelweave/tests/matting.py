"""Black-box tests of foreground recovery and compositing against known references."""

import struct
import sys
from pathlib import Path

from workdir import workspace

from studio import decode, png, run, single


def clean_plate():
    # Red fibres shot over green, moved onto blue. All values are linear.
    # The plate and image include an exact 1/65535-coverage hair.
    def a(x):
        return (0, 1, 333, 8192, 32768, 65000, 65535)[x]

    png("blue.png", 7, 2, lambda x, y: (0, 0, 65535, 65535), gamma=100000)
    png("green.png", 7, 2, lambda x, y: (0, 65535, 0, 65535), gamma=100000)
    png("photo.png", 7, 2, lambda x, y: (a(x), 65535 - a(x), 0, 65535), gamma=100000)
    png("alpha.png", 7, 2, lambda x, y: (a(x),), gray=True)
    op = {"op": "over", "layer": "photo.png"}
    spec = dict(single("blue.png"), lockAlpha=True)
    run("apply", "double", dict(spec, operations=[dict(op, mask="alpha.png")]))
    assert decode("double/0.png")[0][4][1] > 16000
    op["extract"] = {"alpha": "alpha.png", "background": "green.png"}
    report = run("apply", "unmix", dict(spec, operations=[op]))
    extract = report["frames"][0]["extractions"][0]
    assert extract["partialPixels"] == 10 and extract["plateConflicts"] == 0
    bad = dict(op, extract=dict(op["extract"], background="blue.png"))
    warning = run("apply", "wrong-plate", dict(spec, operations=[bad]))
    assert warning["status"] == "review"
    assert warning["frames"][0]["extractions"][0]["plateConflicts"] >= 6
    for row in decode("unmix/0.png"):
        assert row == [(a(x), 0, 65535 - a(x), 65535) for x in range(7)], row


def no_plate():
    # A sparse matte with multiple strands, including a long stretch with
    # no pure foreground. The background must be inferred from the photo.
    w, h = 135, 33

    def a(x, y):
        if x < 5:
            return 65535
        if x > 123:
            return 0
        return (x * 91 + y * y * 201 + x * y * 4321) % 51203

    def photo(x, y):
        t = a(x, y) / 65535
        return (round(t * 50000 + (1 - t) * 1000), round(t * 2000 + (1 - t) * 54000), 6800, 65535)

    png("fibres.png", w, h, photo, gamma=100000)
    png("fibres-a.png", w, h, lambda x, y: (a(x, y),), gray=True)
    png("empty.png", w, h, lambda x, y: (0, 0, 0, 0), gamma=100000)
    spec = dict(
        single("empty.png"),
        operations=[{"op": "over", "layer": "fibres.png", "extract": {"alpha": "fibres-a.png"}}],
    )
    run("apply", "inferred", spec)
    for y, row in enumerate(decode("inferred/0.png")):
        for x, (r, g, b, t) in enumerate(row):
            assert t == a(x, y)
            assert max(abs(r - 50000), abs(g - 2000), abs(b - 6800)) * t / 65535 < 8, (
                x,
                y,
                r,
                g,
                b,
                t,
            )


def trimap():
    # Only certain background and foreground labels are supplied. The unknown
    # band contains both continuous transitions and abrupt sub-pixel hairs.
    w, h = 64, 31

    def alpha(x, y):
        if x < 12 or x >= 52:
            return 65535 if x < 12 else 0
        return (73 * y * y + x * 9871) % 65536 if y < 21 else round((52 - x) * 65535 / 40)

    png(
        "labels.png",
        w,
        h,
        lambda x, y: (255 if x < 12 else 0 if x >= 52 else 128,),
        depth=8,
        gray=True,
    )
    png(
        "sample.png",
        w,
        h,
        lambda x, y: (alpha(x, y), 65535 - alpha(x, y), 16384, 65535),
        gamma=100000,
    )
    canvas = {"svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"/>'}
    spec = dict(
        single(canvas),
        operations=[{"op": "over", "layer": "sample.png", "extract": {"trimap": "labels.png"}}],
    )
    report = run("apply", "solved", dict(spec, threads=1))
    run("apply", "solved-multi", dict(spec, threads=8))
    assert Path("solved/0.png").read_bytes() == Path("solved-multi/0.png").read_bytes()
    stats = report["frames"][0]["extractions"][0]["solver"]
    assert stats["unknown"] == 40 * h and stats["converged"]
    assert 0 <= stats["residualRms"] < 1e-6
    errors = [
        abs(t - alpha(x, y))
        for y, row in enumerate(decode("solved/0.png"))
        for x, (_, _, _, t) in enumerate(row)
    ]
    assert max(errors) < 32, (max(errors), sum(errors) / len(errors))


def fine_texture():
    # Branches detached from a trunk by an unknown region. The same surface
    # appears under several lighting levels in both seeded and unseeded areas.
    w, h = 112, 64

    def fg(x, y):
        if x < 12 or x >= w - 12:
            return x < 12
        return (x + y * y // 20) % 11 < 4 or (y + x // 3) % 19 < 3

    def photo(x, y):
        light = 700 + (x * 23119 + y * 15727) % 900
        rgb = (32, 13, 7) if fg(x, y) else (7, 20, 14)
        return tuple(light * c for c in rgb) + (65535,)

    png("tex.png", w, h, photo)
    png(
        "guidance.png",
        w,
        h,
        lambda x, y: (255 if x < 12 else 0 if x >= w - 12 else 128,),
        depth=8,
        gray=True,
    )
    canvas = {"svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"/>'}
    spec = dict(
        single(canvas),
        operations=[{"op": "over", "layer": "tex.png", "extract": {"trimap": "guidance.png"}}],
    )
    run("apply", "detail", spec)
    err = [
        abs(int(fg(x, y)) - t / 65535)
        for y, row in enumerate(decode("detail/0.png"))
        for x, (_, _, _, t) in enumerate(row)
        if 12 <= x < w - 12
    ]
    assert sum(err) / len(err) < 0.02, sum(err) / len(err)


def npy(rows, dtype="<f4", shape="(2, 7)", version=1, order=False):
    fmt = "<H" if version == 1 else "<I"
    header = f"{{'descr': '{dtype}', 'fortran_order': {order}, 'shape': {shape}, }}".encode()
    padding = -(8 + struct.calcsize(fmt) + len(header) + 1) % 64
    header += b" " * padding + b"\n"
    return b"\x93NUMPY" + bytes([version, 0]) + struct.pack(fmt, len(header)) + header + rows


def model_arrays():
    values = [0, 1 / 65535, 333 / 65535, 0.125, 0.5, 65000 / 65535, 1] * 2
    spec = dict(
        single("blue.png"),
        operations=[
            {
                "op": "over",
                "layer": "photo.png",
                "extract": {"alpha": "model.npy", "background": "green.png"},
            }
        ],
    )
    for version, dtype in enumerate(("<f4", ">f8", "<u2"), start=1):
        if dtype.endswith("2"):
            samples = struct.pack("<14H", *(round(x * 65535) for x in values))
        else:
            samples = struct.pack(dtype[:1] + "14" + ("f" if version == 1 else "d"), *values)
        Path("model.npy").write_bytes(npy(samples, dtype, version=version))
        run("apply", f"array{version}", spec)
        assert decode(f"array{version}/0.png") == decode("unmix/0.png")
    for suffix, pixels, dtype, shape, channel in [
        ("bool", bytes([0, 1] * 7), "|b1", "(2,7,1)", "gray"),
        ("rgb", bytes([0, 0, 0, 255, 255, 255] * 7), "|u1", "(2,7,3)", "gray"),
        ("half", struct.pack(">14e", *([0.0, 2**-24] * 7)), ">f2", "(2,7)", "gray"),
        ("rgba", struct.pack("<56f", *([1, 1, 1, 0, 0, 0, 0, 1] * 7)), "<f4", "(2,7,4)", "alpha"),
    ]:
        Path("map.npy").write_bytes(npy(pixels, dtype, shape))
        verify = dict(
            single("blue.png", "photo.png"), protect={"file": "map.npy", "channel": channel}
        )
        assert (
            run("verify", "protect-" + suffix, verify, 3)["frames"][0]["audit"]["outsideChanged"]
            == 7
        )
    for i, data in enumerate(
        [
            npy(b""),
            npy(b"0" * 56, "|O"),
            npy(b"0" * 56, order=True),
            npy(bytes([2] * 14), "|b1"),
            npy(struct.pack("<14e", *([1.5] * 14)), "<f2"),
            npy(struct.pack("<14f", *([-1e-6] * 14))),
            npy(struct.pack("<14f", *([float("nan")] * 14))),
            npy(b"0" * 56, shape="(2,7,5)"),
            npy(b"0" * 57),
        ]
    ):
        Path("model.npy").write_bytes(data)
        run("apply", f"invalid-npy{i}", spec, 2)


def isolated_seeds():
    # A single-pixel foreground island with a known background ring, plus
    # an unrelated unknown patch. Every seed class must be represented.
    png(
        "isolated.png",
        7,
        2,
        lambda x, y: (255 if (x, y) == (1, 1) else 128 if x >= 5 else 0,),
        gray=True,
        depth=8,
    )
    spec = dict(
        single("blue.png"),
        operations=[{"op": "replace", "layer": "photo.png", "extract": {"trimap": "isolated.png"}}],
    )
    run("apply", "island", spec)
    data = decode("island/0.png")
    assert data[1][1][3] == 65535 and data[0][0][3] == 0


def model_prior():
    # A flat image is underconstrained. An external soft prediction should
    # guide the unknowns, but can never override the certain labels.
    png("prior.png", 7, 2, lambda x, y: (32768,), gray=True)
    png(
        "sparse.png",
        7,
        2,
        lambda x, y: (0 if x == 0 else 255 if x == 6 else 128,),
        depth=8,
        gray=True,
    )

    def spec(weight):
        return dict(
            single("blue.png"),
            operations=[
                {
                    "op": "replace",
                    "layer": "green.png",
                    "extract": {
                        "trimap": "sparse.png",
                        "prior": "prior.png",
                        "priorWeight": weight,
                    },
                }
            ],
        )

    run("apply", "prior", spec(30))
    row = [p[3] for p in decode("prior/0.png")[0]]
    assert row[0] == 0 and row[-1] == 65535
    assert abs(row[3] - 32768) <= 2 and abs(row[1] - 32768) < 2000, row
    run("apply", "negative-prior", spec(-1), 2)
    run("apply", "weak-prior", spec(0.001))
    run("apply", "out-of-range-prior", spec(0.000999), 2)


def holdout():
    # Two edits behind translucent hair must not grade its foreground color.
    matte = {"alpha": "alpha.png", "background": "green.png"}
    spec = dict(
        single("photo.png"),
        lockAlpha=True,
        holdout=matte,
        operations=[{"op": "over", "layer": "blue.png"}, {"op": "grade", "ev": -1}],
    )
    report = run("apply", "behind", spec)
    assert report["frames"][0]["audit"]["allowedPixels"] == 12
    out = decode("behind/0.png")
    for y, row in enumerate(decode("photo.png")):
        for x, (red, _, _, _) in enumerate(row):
            r, g, b, t = out[y][x]
            assert r == red and g == 0 and t == 65535 and abs(b - (65535 - red) / 2) <= 1, (
                x,
                r,
                g,
                b,
                t,
            )
    bad = dict(single("photo.png", "blue.png"), holdout=matte)
    failure = run("verify", "bad-holdout", bad, 3)
    assert failure["frames"][0]["audit"]["outsideChanged"] == 2
    # A certain near-white seed must be locked during verification as well as solving.
    png("near.png", 7, 2, lambda x, y: (65500 if x == 1 else 0,), gray=True)
    gated = dict(single("photo.png", "blue.png"), holdout={"trimap": "near.png"})
    audit = run("verify", "near-white", gated, 3)["frames"][0]["audit"]
    assert audit["outsideChanged"] == 2 and audit["allowedPixels"] == 12
    png("hole.png", 7, 2, lambda x, y: (1, 2, 3, 65534))
    run("verify", "invalid-opaque", dict(single("hole.png", "hole.png"), holdout=matte), 2)
    run(
        "apply",
        "alpha-rollback",
        dict(spec, operations=[{"op": "replace", "layer": "hole.png"}]),
        1,
    )


def wide_trimap():
    # Wider than the original sparse system could handle. Deliberately odd
    # dimensions cover the last row/column of every pyramid level.
    w, h = 1857, 933

    def svg(fill):
        return {
            "svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}">{fill}</svg>'
        }

    def panels(mid, left, right):
        return svg(
            f'<rect width="{w}" height="{h}" fill="{mid}"/>'
            f'<rect width="64" height="{h}" fill="{left}"/>'
            f'<rect x="{w - 64}" width="64" height="{h}" fill="{right}"/>'
        )

    labels = panels("#808080", "white", "black")
    photo = panels("#804000", "#ff0000", "#008000")
    spec = dict(
        single(svg("")),
        operations=[{"op": "over", "layer": photo, "extract": {"trimap": labels}}],
        view={"sample": [900, 480], "maxSide": 32},
    )
    frame = run("apply", "hires", spec)["frames"][0]
    stats = frame["extractions"][0]["solver"]
    assert stats["unknown"] == (w - 128) * h and stats["converged"]
    assert abs(frame["sample"]["candidate16"][3] - 32768) < 512


if __name__ == "__main__":
    with workspace():
        clean_plate()
        no_plate()
        trimap()
        fine_texture()
        model_arrays()
        isolated_seeds()
        model_prior()
        holdout()
        if "--large" in sys.argv:
            wide_trimap()
