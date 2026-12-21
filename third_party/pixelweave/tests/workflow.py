"""A complete local repair with no hand-edited SVG or internal API."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import subprocess

from studio import EXE, png, decode
from workdir import workspace


def run(*args, code=0, reason=None):
    proc = subprocess.run([EXE, *args], text=True, capture_output=True, timeout=30)
    assert proc.returncode == code, (args, proc.stdout, proc.stderr)
    value = json.loads(proc.stderr if code else proc.stdout)
    if code:
        assert not value["publicReady"] and value["exitCode"] == code
        if reason:
            assert value["reason"] == reason, value
    assert not list(Path().glob(".pixelweave-job-*"))
    return value


def request(file, data):
    Path(file).write_text(json.dumps(data))


def job(action, data, out, **kwargs):
    request("job.json", data)
    res = run(action, "--protocol", "0.2-draft.2", "job.json", out, **kwargs)
    if kwargs.get("code"):
        assert not Path(out).exists()
    else:
        assert res == json.loads((Path(out) / "report.json").read_bytes())
    return res


def setup():
    w, h = 96, 64

    def inside(x, y):
        return 32 <= x < 61 and 22 <= y < 41

    def texture(x, y):
        if inside(x, y):
            return (251, 1, 3, 255)
        if x < 48:
            return (20 + (x*17 + y*9) % 29, 90 + (y % 4) * 8, 117, 255)
        return (100 + (x*9 + y*27) % 31, 30, 50, 255)

    png("photo.png", w, h, texture, depth=8)
    initial = run("project", "import", "photo.png", "--project", "demo")
    for name, mask in {
        "permit": inside,
        "hole": inside,
        "protect": lambda x, y: x == 35,
        "exclude": lambda x, y: x == 12,
        "donor": lambda x, y: 5 <= x < 90 and 5 <= y < 59,
        "empty": lambda x, y: False,
    }.items():
        png(name+".png", w, h, lambda x, y: (255*mask(x, y),), depth=8, gray=True)
        run("project", "asset", name+".png", "--project", "demo", "--name", name)
    parent = {"schema": "pixelweave/0.2-draft.2", "project": "demo", "revision": initial["revision"]}
    operation = {"op": "inpaint", "variants": 3, "seed": 11, "mask": "hole",
                 "donorMask": "donor", "exclude": "exclude",
                 "guides": [{"type": "barrier", "points": [[48, 0], [48, 64]]}]}
    repair = dict(parent, mask="permit", operations=[operation], lockAlpha=True, threads=1)
    return parent, repair


def suite():
    parent, spec = setup()
    root = parent["revision"]
    look = job("observe", dict(parent, view={"grid": 8, "crop": [12, 8, 72, 40]}), "inspect")
    assert look["status"] == "observed"
    assert list(Path("inspect").glob("*.png"))
    problem = job("apply", dict(spec, protect="protect"), "forbidden", code=3, reason="GUIDE_CONFLICT")
    assert problem["targetRect"][:2] == [35, 22]
    bad = deepcopy(spec)
    bad["operations"][0]["donorMask"] = "empty"
    job("apply", bad, "invalid", code=3, reason="NO_VALID_DONOR")
    bad = deepcopy(spec)
    bad["operations"][0]["guides"][0]["points"][1][1] = 40
    job("apply", bad, "invalid", code=3, reason="GUIDE_CONFLICT")
    bad = deepcopy(spec)
    bad["operations"][0]["variants"] = 5
    job("apply", bad, "invalid", code=2)
    job("apply", dict(spec, unexpected=1), "invalid", code=2)
    for bad in ([], [[95, 0, 2, 1]], [[1.5, 0, 4, 4]], [[1, 1, 0, 1]], [[0, 0, 1, 1]]*65):
        job("apply", dict(spec, excludeRects=bad), "invalid", code=2)
    job("apply", dict(spec, excludeRects=[[0, 0, 48, 64]]), "invalid", code=3,
        reason="NO_VALID_DONOR")
    spec["excludeRects"] = [[61, 0, 4, 64]]
    result = job("apply", spec, "variants")
    choices = result["candidates"]
    assert 1 < len(choices) <= 3 and len(choices) + result["duplicates"] == 3
    assert result["status"] == "review" and not result["publicReady"]
    again = job("apply", dict(spec, threads=8), "again")
    assert [v["pixels"] for v in choices] == [v["pixels"] for v in again["candidates"]]
    assert [v["sources"] for v in choices] == [v["sources"] for v in again["candidates"]]
    original = decode("photo.png")
    for v in choices:
        assert v["pixelAudit"]["outsideChanged"] == v["pixelAudit"]["alphaChanged"] == 0
        assert v["pixelAudit"]["changed"] == 29*19
        assert len(v["diagnostics"]["checks"]) == 4
        assert v["sourceAudit"]["status"] == "passed"
        candidate = decode(Path("variants") / v["file"])
        maps = decode(Path("variants") / v["file"].replace(".png", "-sources-1.png"))
        for y, row in enumerate(candidate):
            for x, pixel in enumerate(row):
                u, t, radius, a = maps[y][x]
                if 32 <= x < 61 and 22 <= y < 41:
                    assert a == 65535
                    assert pixel == original[t-1][u-1]
                    assert (pixel[0] < 60) == (x < 48)
                    for sy in range(t-1-radius, t+radius):
                        for sx in range(u-1-radius, u+radius):
                            assert (sx < 48) == (x < 48) and sx != 12 and not 61 <= sx < 65
                            assert 5 <= sx < 90 and 5 <= sy < 59
                            assert not (32 <= sx < 61 and 22 <= sy < 41)
                else:
                    assert a == 0 and pixel == original[y][x]
    ids = [v["candidate"] for v in choices]
    comparison = run("compare", "--project", "demo", "--candidates", *ids, "--output", "compare")
    assert len(comparison["candidates"]) == len(ids)
    verify = dict(parent, candidate=ids[0], authorization=result["authorization"])
    job("verify", dict(verify, authorization="wrong"), "invalid", code=3, reason="STALE_INPUT")
    verified = job("verify", verify, "evidence")
    assert verified["replay"] == "passed"
    decision = dict(parent, candidate=ids[0], decision="accept", reason="Inspected both materials",
                    verification=verified["verification"])
    accept = ["project", "accept", "--project", "demo", "--parent", root,
              "--candidate", ids[0], "--decision", "decision.json"]
    request("decision.json", dict(decision, verification=choices[1]["verification"]))
    run(*accept, code=3, reason="STALE_INPUT")
    request("decision.json", decision)
    adopted = run(*accept)
    run(*accept, code=5, reason="STALE_REVISION")
    assert adopted["revision"] != root
    assert adopted["pixels"] == choices[0]["pixels"]
    delivery = dict(parent, approval=adopted["approval"], profile="flat-exact",
                    formats=["png", "svg", "svgz"], precision="srgb8-exact", history="none",
                    require=["pixelAudit", "diagnostics", "deliveryAudit"])
    delivery["revision"] = adopted["revision"]
    request("deliver.json", dict(delivery, approval="wrong"))
    publish = ["export", "--request", "deliver.json", "--output", "public"]
    run(*publish, code=3, reason="STALE_INPUT")
    assert not Path("public").exists()
    request("deliver.json", delivery)
    published = run(*publish)
    assert published["status"] == "published" and published["publicReady"]
    public = Path("public")
    assert sorted(f.name for f in public.iterdir()) == ["final.png", "final.svg", "final.svgz", "manifest.json"]
    assert decode(public / "final.png") == decode(Path("variants") / choices[0]["file"])
    assert sha256((public / "manifest.json").read_bytes()).hexdigest() == published["manifestSha256"]
    audit = ["audit", "--request", "deliver.json", "--input", "public", "--output"]
    checked = run(*audit, "check")
    assert checked["deliveryAudit"] == published["deliveryAudit"]
    (public / "secret.txt").write_text("extra")
    run(*audit, "dirty", code=3, reason="PACKAGE_CONTAMINATED")
    assert not Path("dirty").exists()
    assert run("project", "undo", "--project", "demo", "--parent", adopted["revision"])["revision"] == root
    run("project", "pack", "--project", "demo", "--output", "full.pwproject")
    restored = run("project", "unpack", "full.pwproject", "--project", "copy")
    assert restored["revision"] == root and restored["canRedo"]
    assert run("project", "redo", "--project", "copy", "--parent", root)["pixels"] == choices[0]["pixels"]
    assert run("project", "redo", "--project", "demo", "--parent", root)["pixels"] == choices[0]["pixels"]
    selected = run("project", "pack", "--project", "demo", "--revision", adopted["revision"],
                   "--output", "chosen.pwproject")
    assert selected["includesOriginal"] and not selected["publicReady"]
    assert selected["versions"] == 2
    run("project", "unpack", "chosen.pwproject", "--project", "portable")
    assert not (Path("portable") / "objects" / ids[1]).exists()
    assert "empty" not in run("project", "show", "--project", "portable")["assets"]
    request("portable.json", dict(delivery, project="portable"))
    reexport = run("export", "--request", "portable.json", "--output", "repeat")
    assert reexport["manifestSha256"] == published["manifestSha256"]
    run("project", "pack", "--project", "demo", "--revision", root, "--output", "base.pwproject")
    base = run("project", "unpack", "base.pwproject", "--project", "base")
    assert base["revisionCount"] == 1 and not base["assets"]


if __name__ == "__main__":
    with workspace():
        suite()
