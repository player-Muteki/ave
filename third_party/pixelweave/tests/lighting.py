"""Known linear-light shadows, chromatic ramps and forbidden-context probes."""
import math
import statistics
from pathlib import Path
from studio import png, decode
from workflow import run, job
from workdir import workspace


W, H = 128, 96


def make(image, mask, **assets):
    png("base.png", W, H, lambda x, y: tuple(round(c*65535) for c in image(x+.5, y+.5))+(65535,),
        depth=16, gamma=100000)
    start = run("project", "import", "base.png", "--project", "project")
    for name, fn in dict(assets, edit=mask).items():
        png(name+".png", W, H, lambda x, y: (round(255*fn(x+.5, y+.5)),), depth=8, gray=True)
        run("project", "asset", name+".png", "--project", "project", "--name", name)
    return {"schema":"pixelweave/0.2-draft.2", "project":"project", "revision":start["revision"],
            "mask":"edit", "threads":2}


def repair(base, name="run", **params):
    operation = {"op":"inpaint", "mask":"edit", **params}
    result = job("apply", dict(base, operations=[operation]), name)
    choice = result["candidates"][0]
    assert choice["pixelAudit"]["outsideChanged"] == 0
    return decode(Path(name) / choice["file"]), choice["statistics"][0], choice


def hole(x, y):
    return 37 < x < 91 and 26 < y < 70


def known_shadow(angle, width, bias=0, manual=False):
    color = (.56, .4, .31)
    ratio = (.41, .52, .46)

    def truth(x, y):
        distance = (y - 48 - angle*(x-64)) / math.hypot(1, angle) - bias
        factor = 1 / (1 + math.exp(-4.394449154672439*distance/width))
        return [c*(r + (1-r)*factor) for c,r in zip(color, ratio)]

    base = make(lambda x,y: (.99,.1,.2) if hole(x,y) else truth(x,y), hole)
    shadow = {"type":"shadow", "mode":"auto", "litPoint":[64,89],
              "points":[[12,48-angle*52],[116,48+angle*52]]}
    if manual:
        shadow.update(mode="manual", ratio=ratio, penumbraPx=width)
    image, stats, _ = repair(base, guides=[shadow], blend="multiband-screened", match="spatial",
                             illumination="local")
    fitted = stats["lighting"]["shadows"][0]
    solver = stats["blend"]["solver"]
    assert solver["residualLinf"] < 1e-6 and solver["levels"] > 1 and solver["boundaryEdges"]
    for endpoint in ("start", "end"):
        fit = fitted[endpoint]
        assert abs(fit["penumbraPx"]-width) <= 1 and abs(fit["offsetPx"]-bias) <= 1, fit
        assert max(abs(r-s) for r,s in zip(ratio,fit["ratio"])) < .05, fit
    errors=[]
    for x in range(37, 91):
        profile = []
        for y in range(26, 70):
            actual = [k/65535 for k in image[y][x][:3]]
            expected = truth(x+.5, y+.5)
            errors.extend(abs(a-b) for a,b in zip(actual, expected))
            profile.append(actual[0])
        assert min(b-a for a,b in zip(profile,profile[1:])) > -.003
    assert statistics.mean(errors)<.002, (fitted, statistics.mean(errors))
    return fitted


def gradient():
    def truth(x,y):
        return (.15+.5*x/W, .5-.22*y/H, .4+.13*x/W+.22*y/H)

    base = make(lambda x,y: (.8,.1,.1) if hole(x,y) else truth(x,y), hole)
    def test(mode):
        image, stats, _ = repair(base, mode, match=mode)
        errors = [abs(sample/65535-reference) for x in range(37,91) for y in range(26,70)
                  for sample,reference in zip(image[y][x],truth(x+.5,y+.5))]
        return statistics.mean(errors), stats
    baseline, _ = test("global")
    spatial, report = test("spatial")
    assert report["lighting"]["materials"][0]["selected"] == "spatial"
    assert spatial < baseline*.8 and spatial < .001, (spatial, baseline)
    print("Gradient MAE", baseline, spatial)


def protected_band(poison):
    def band(x, y):
        return min(1, max(0, min(x-31, 97-x, y-20, 76-y)/6))

    def image(x, y):
        if hole(x,y) or 10<x<25:
            return poison
        if x<64:
            return (.07+(int(x+y)%3)*.03,.2,.5)
        return (.8,.5,.3)

    base = make(image, band, masked=lambda x,y: 10<x<25)
    im, stats, choice = repair(base, exclude="masked", match="spatial", illumination="local",
                               blend="multiband-screened",
                               guides=[dict(type="barrier", points=[[64,0],[64,H]])])
    assert stats["blend"]["transition"] and stats["blend"]["bands"] == 4
    assert stats["blend"]["solver"]["residualLinf"] <= 1e-6
    pixels=[]
    for y in range(H):
        for x in range(W):
            if band(x+.5,y+.5):
                assert (im[y][x][0] < 30000) == (x<64)
                pixels.append(im[y][x])
    return pixels, choice["sources"]


def rejected():
    base = make(lambda x,y: (.6,.6,.6) if y>=48 else (.3,.3,.3), hole, masked=lambda x,y: x>91)
    shadow = dict(type="shadow", mode="auto", litPoint=[60,80], points=[[16,48],[116,48]])
    op = dict(op="inpaint", mask="edit", exclude="masked", guides=[shadow])
    result = job("apply", dict(base, operations=[op]), "refuse", code=4, reason="SHADOW_UNRELIABLE")
    assert result["targetRect"][:2] == [116,48]
    op["guides"][0]["litPoint"]=[64,48]
    job("apply", dict(base, operations=[op]), "refuse", code=3, reason="GUIDE_CONFLICT")


if __name__ == "__main__":
    for args in [(0,2), (.18,4,.6), (-.25,1.7,-.4), (.2,6,0,True)]:
        with workspace():
            print(known_shadow(*args))
    with workspace():
        first = protected_band((0.,0.,0.))
    with workspace():
        assert first == protected_band((1.,1.,1.))
    for run_test in (gradient, rejected):
        with workspace():
            run_test()
