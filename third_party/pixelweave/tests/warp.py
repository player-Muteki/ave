"""Test the pull sampler with an independent forward projection of source pixel cells."""

import math
from pathlib import Path

from workdir import workspace

from studio import decode, png, run, single


def clip(poly, axis, edge, direction):
    out = []
    if not poly:
        return out
    a = poly[-1]
    for b in poly:
        pa = (a[axis] - edge) * direction
        pb = (b[axis] - edge) * direction
        if (pa < 0) != (pb < 0):
            t = pa / (pa - pb)
            out.append([(1 - t) * a[k] + t * b[k] for k in (0, 1)])
        if pb >= 0:
            out.append(b)
        a = b
    return out


def area(poly, x, y):
    for axis, lo in enumerate((x, y)):
        poly = clip(poly, axis, lo, 1)
        poly = clip(poly, axis, lo + 1, -1)
    return abs(sum((a[0] - b[0]) * (a[1] + b[1]) for a, b in zip(poly, poly[1:] + poly[:1]))) * 0.5


def oracle(width, height, cell, warp, w, h):
    rows = [[[0.0] * 4 for x in range(w)] for y in range(h)]
    for j in range(height):
        for i in range(width):
            poly = [warp(i + u, j + v) for u, v in ((0, 0), (1, 0), (1, 1), (0, 1))]
            xx, yy = zip(*poly)
            r, g, b, a = cell(i, j)
            for y in range(max(0, math.floor(min(yy))), min(h, math.ceil(max(yy)))):
                for x in range(max(0, math.floor(min(xx))), min(w, math.ceil(max(xx)))):
                    s = area(poly, x, y)
                    for k, c in enumerate((r * a / 65535, g * a / 65535, b * a / 65535, a)):
                        rows[y][x][k] += s * c
    return rows


def check(name, width, height, cell, warp, transform, size=(21, 19)):
    w, h = size
    png("empty.png", w, h, lambda x, y: (0, 0, 0, 0), gamma=100000)
    png("pattern.png", width, height, cell, gamma=100000)
    spec = dict(
        single("empty.png"), operations=[{"op": "over", "layer": "pattern.png", **transform}]
    )
    run("apply", name, spec)
    candidate = decode(f"{name}/0.png")
    reference = oracle(width, height, cell, warp, w, h)
    errors = []
    for y, row in enumerate(candidate):
        for x, (r, g, b, a) in enumerate(row):
            expected = reference[y][x]
            errors.extend(
                abs(value - target)
                for value, target in zip((r * a / 65535, g * a / 65535, b * a / 65535, a), expected)
            )
    print(name, "premultiplied max / mean", max(errors), sum(errors) / len(errors))
    assert max(errors) <= 1.05, (name, max(errors))
    return spec


def reductions():
    def scene(i, j):
        return (65535 * ((i + j) % 2), 65535 * (i % 2), 65535 * (j % 2), 65535)

    def rotate(i, j):
        return (5.22 + (0.8 * i - 0.6 * j) / 8, 1.33 + (0.6 * i + 0.8 * j) / 8)

    check(
        "rotated",
        64,
        48,
        scene,
        rotate,
        {"at": [5.22, 1.33], "rotate": math.degrees(math.atan2(3, 4)), "scale": 0.125},
    )


def extreme():
    # Long source runs, fractional edges, transparent samples and steep perspective.
    def color(x, y):
        return (
            x * 289 % 65536,
            y * 7313 % 65536,
            (x * 19 + y * 29) % 65536,
            (x * 73 + y * 2613) % 65536,
        )

    def micro(i, j):
        q = 1 + 0.003 * i + 0.014 * j
        return ((0.013 * i - 0.003 * j + 1.31) / q, (0.006 * i + 0.009 * j + 1.33) / q)

    def narrow(i, j):
        q = 1 + 0.0007 * j
        return ((0.43 * i + 1.15 + 0.0008 * j) / q, (0.31 * i + 0.0021 * j + 0.235) / q)

    def mirror(i, j):
        return (4.8 - 0.0025 * i - 0.0017 * j, 0.1 + 0.0016 * j)

    def stretched(i, j):
        d = 1 + 0.00013 * j + 0.12 * i
        return ((18 * i + 0.0004 * j + 0.4) / d, (4.8 * i + 0.001 * j + 0.2) / d)

    def upright(i, j):
        d = 1 - 0.00055 * i + 0.24 * j
        return ((0.001 * i + 0.23 * j + 1.8) / d, (14.1 * j + 0.55) / d)

    for which, (width, height, warp) in enumerate(
        (
            (385, 128, micro),
            (4, 1259, narrow),
            (513, 179, mirror),
            (1, 1293, stretched),
            (1201, 1, upright),
        )
    ):
        q = [warp(x, y) for x, y in ((0, 0), (width, 0), (width, height), (0, height))]
        spec = check(f"tiny{which}", width, height, color, warp, {"quad": q}, (6, 6))
        run("apply", f"single{which}", dict(spec, threads=1))
        assert Path(f"tiny{which}/0.png").read_bytes() == Path(f"single{which}/0.png").read_bytes()

    # A 1x32767 source is stretched along one axis and crushed along the other.
    # A per-output walk over all rows performs over a billion clips.
    png("thin.png", 1, 32767, lambda x, y: (65535 * (y % 2), 2 * y, 0, 65535), gamma=100000)
    png("wide.png", 32767, 1, lambda x, y: (0, 0, 0, 0), gamma=100000)
    op = {"op": "over", "layer": "thin.png", "quad": [[0, 0], [32767, 0], [32767, 1], [0, 1]]}
    run("apply", "thin", dict(single("wide.png"), threads=1, operations=[op]))
    pixels = set(decode("thin/0.png")[0])
    assert len(pixels) == 1
    red, green, blue, alpha = pixels.pop()
    assert abs(red - 65535 * 16383 / 32767) < 0.501
    assert (green, blue, alpha) == (32766, 0, 65535)

    # Do not narrow a replace operation to the non-transparent layer rectangle.
    png("back.png", 31, 13, lambda x, y: (65535,) * 4, gamma=100000)
    png("dot.png", 1, 1, lambda x, y: (65535, 0, 0, 65535), gamma=100000)
    for kind in ("over", "replace"):
        op = {"op": kind, "layer": "dot.png", "at": [10, 4], "feather": 2, "region": [1, 1, 19, 10]}
        run("apply", kind, dict(single("back.png"), operations=[op]))
        data = decode(f"{kind}/0.png")
        assert data[4][10][1:3] == (2816, 2816), data[4][10]
        assert data[5][8][3] == (65535 if kind == "over" else 0)
        assert data[5][20] == (65535,) * 4

    # A scaled bilinear kernel extends half a source pixel past the four corners.
    op = {"op": "over", "layer": "dot.png", "at": [12, 4], "scale": 6}
    run("apply", "halo", dict(single("back.png"), operations=[op]))
    assert decode("halo/0.png")[7][9][1] < 65535


def projective():
    # The reference maps every source cell forward. One side of the vanishing
    # line is in the output canvas, well beyond all four transformed corners.
    def texture(x, y):
        return (
            (x * 997 + y * 391) % 65536,
            (x ^ y) * 791 % 65536,
            63411,
            (0, 1, 35000, 65535, 65535)[(3 * x + y) % 5],
        )

    def perspective(i, j):
        d = 1 + 0.06 * i + 0.02 * j
        return ((0.95 * i - 0.08 * j + 2.9) / d, (0.19 * i + 0.92 * j + 2.1) / d)

    def mirror(i, j):
        d = 1 + 0.055 * i - 0.03 * j
        return ((-0.5 * i + 0.24 * j + 13) / d, (0.22 * i + 1.17 * j - 2.7) / d)

    for which, project in enumerate((perspective, mirror)):
        quad = [project(i, j) for i, j in ((0, 0), (39, 0), (39, 22), (0, 22))]
        check(f"perspective{which}", 39, 22, texture, project, {"quad": quad, "sampling": "area"})
    quad = [[0, 0], [4, 0], [4, 4], [0, 4]]
    check("aligned", 4, 4, texture, lambda i, j: (i, j), {"quad": quad})

    # A one-cell source can cover parts of many destination pixels.
    def stretch(i, j):
        return (2 + 7.5 * i + 3 * j, 0.3 - 1.7 * i + 11 * j)

    q = [stretch(i, j) for i, j in ((0, 0), (1, 0), (1, 1), (0, 1))]
    check(
        "stretch",
        1,
        1,
        lambda i, j: (1200, 20000, 3110, 48829),
        stretch,
        {"quad": q, "sampling": "area"},
    )
    for n, bad in enumerate(
        [
            {"quad": [[0, 0], [10, 10], [0, 10], [10, 0]]},
            {"quad": [[0, 0], [0, 1], [0, 1], [1, 0]]},
            {"quad": [[0, 0], [10, 0], [2, 2], [0, 10]]},
            {"quad": [[0, 0], [10, 0], [11, 0], [12, 0]]},
            {"quad": [[0, 0], [10, 0], [10, 1e-16], [0, 1e-16]]},
            {"quad": [[0, 0], [10, 0], [10, 10], [65537, 0]]},
            {"quad": quad[:3]},
            {"quad": quad, "at": [0, 0]},
            {"quad": quad, "scale": 1},
            {"quad": quad, "rotate": 0},
            {"sampling": "magic"},
        ]
    ):
        spec = dict(single("empty.png"), operations=[{"op": "over", "layer": "pattern.png", **bad}])
        run("apply", f"invalid{n}", spec, 2)
    run(
        "apply",
        "grade-quad",
        dict(single("empty.png"), operations=[{"op": "grade", "quad": quad}]),
        2,
    )


def animation():
    white = (65535,) * 4
    png("chip.png", 4, 4, lambda x, y: white, gamma=100000)
    frames = [{"source": "empty.png", "pts": t} for t in (0, 2, 3, 5, 11)]
    a = [[1, 1], [5, 1], [5, 5], [1, 5]]
    b = [[9, 1], [13, 1], [13, 5], [9, 5]]
    k = [{"pts": 2, "quad": a}, {"pts": 10, "quad": b}]
    op = {"op": "over", "layer": "chip.png", "keys": k}
    spec = {"frames": frames, "timeBase": [1, 30], "operations": [op]}
    run("apply", "moving", spec)
    for index, left in enumerate((1, 1, 2, 4, 9)):
        image = decode(f"moving/{index}.png")
        assert image[1][left] == white
        assert image[4][left + 3] == white
        assert sum(p[3] > 0 for row in image for p in row) == 16
    # Missing key properties use the layer default. Opacity can animate with a quad.
    keys = [{"pts": 2, "opacity": 0}, {"pts": 10, "quad": b}]
    run("apply", "anchored", dict(spec, operations=[dict(op, quad=a, keys=keys)]))
    assert decode("anchored/2.png")[1][2][3] == 8192
    invalid = [
        dict(op, keys=[{"pts": 0, "quad": a}, {"pts": 8}]),
        dict(op, quad=a, keys=[{"pts": 0, "scale": 1}]),
        dict(op, rotate=10),
        # Both keyframes look valid. Halfway through, opposite corners meet.
        # Reject even if no requested frame happens to land there.
        dict(op, keys=[{"pts": 0, "quad": a}, {"pts": 8, "quad": a[2:] + a[:2]}]),
        dict(op, keys=[{"pts": 0, "quad": a}, {"pts": 9, "quad": a[::-1]}]),
    ]
    for i, bad in enumerate(invalid):
        run("apply", f"bad-move-{i}", dict(spec, operations=[bad]), 2)


def surface():
    # White ink returns the paper exactly. Black ink leaves a finite
    # reflectance plus the light from the glass. Only the overlap is tinted.
    paper = (48213, 39466, 29711)
    glare = (3100, 4601, 2800)
    floor = (0.025, 0.03, 0.05)

    def print_pixel(x, y):
        return ((0, 0, 0, 65535), (65535,) * 4, (31901, 4803, 34777, 31415), (65535, 0, 65535, 0))[
            x % 4
        ]

    def substrate(x, y):
        return (*paper, (65535, 35535, 0)[y])

    png("white-plate.png", 8, 3, substrate, gamma=100000)
    png("glass.png", 8, 3, lambda x, y: (*glare, 65535), gamma=100000)
    png("print.png", 8, 3, print_pixel, gamma=100000)
    png("shield.png", 8, 3, lambda x, y: (int(x == 4),), gray=True)
    op = {
        "op": "over",
        "layer": "print.png",
        "opacity": 0.8,
        "surface": {"black": floor, "glare": "glass.png"},
    }
    spec = dict(single("white-plate.png"), operations=[op], protect="shield.png")
    frame = run("apply", "print", spec)["frames"][0]
    assert frame["audit"]["outsideChanged"] == 0
    for y, row in enumerate(decode("print/0.png")):
        for x, p in enumerate(row):
            if x % 4 == 3 or x == 4 or (x % 4 == 1 and y == 0):
                assert p == substrate(x, y)
                continue
            sa = print_pixel(x, y)[3] * 0.8 / 65535
            da = substrate(x, y)[3] / 65535
            oa = sa + da * (1 - sa)
            assert abs(p[3] - oa * 65535) < 1
            for k in range(3):
                ink = print_pixel(x, y)[k] / 65535
                reflected = glare[k] + (paper[k] - glare[k]) * (floor[k] + (1 - floor[k]) * ink)
                expected = (
                    (1 - sa) * da * paper[k] + sa * (1 - da) * ink * 65535 + sa * da * reflected
                )
                assert abs(p[k] * oa - expected) < 1.1, (p, k, expected)
    run("apply", "bad-surface", dict(spec, operations=[dict(op, op="replace")]), 2)
    run("apply", "bad-glass", dict(spec, operations=[dict(op, surface={"glare": "chip.png"})]), 2)
    run("apply", "bad-floor", dict(spec, operations=[dict(op, surface={"black": [0, -0.1, 0]})]), 2)


def locate():
    # Known fractional edges under a small blur, a foreground occluder
    # and noise. Full-resolution fitting is independent of preview size.
    truth = [(17.45, 11.9), (173.75, 25.51), (158.4, 132.56), (35.17, 119.82)]
    guide = [[20, 9], [169, 23], [163, 129], [36, 125]]

    def distance(x, y, a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        return (dx * (y - a[1]) - dy * (x - a[0])) / math.hypot(dx, dy)

    def pixel(x, y):
        if x > 128 and 54 < y < 79:
            return (3599, 39522, 10533, 65535)
        d = min(distance(x + 0.5, y + 0.5, p, q) for p, q in zip(truth, truth[1:] + truth[:1]))
        light = round(31000 + 13700 * math.erf(d / 1.4)) + (
            (33 * x + 91 * y + 289 * x * y) % 1191 - 595
        )
        return (light, light, light, 65535)

    png("desk.png", 192, 150, pixel)
    guides = [{"quad": guide, "radius": 9}, {"quad": guide[::-1], "radius": 9}]

    def spec(src, side):
        return dict(single(src), view={"maxSide": side, "locate": guides})

    first = run("observe", "located", spec("desk.png", 32))["frames"][0]["locations"]
    second = run("observe", "large-guide", spec("desk.png", 256))["frames"][0]["locations"]
    assert first == second
    for fit, expected in zip(first, [truth, truth[::-1]]):
        assert fit["found"], fit
        peak = max(math.dist(u, v) for u, v in zip(fit["quad"], expected))
        print("registration", peak)
        assert peak < 0.15, fit
        assert len(fit["edges"]) == 4 and all(e["rms"] < 0.25 for e in fit["edges"])
    png("blank.png", 192, 150, lambda x, y: (x * 300, y * 300, 32000, 0))
    lost = run("observe", "unseen", spec("blank.png", 64))["frames"][0]["locations"]
    assert all(not v["found"] and "quad" not in v for v in lost)
    guides[0]["radius"] = 1000
    run("observe", "bad-search", spec("desk.png", 64), 2)


if __name__ == "__main__":
    with workspace():
        reductions()
        extreme()
        projective()
        animation()
        surface()
        locate()
