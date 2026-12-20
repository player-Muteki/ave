"""Execute every negative example through the real CLI in a separate workspace."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys
from threading import Barrier

from lighting import hole, make
from studio import EXE, png
from workdir import workspace
from workflow import job, request, run, setup


CASES = Path(__file__).resolve().parents[1] / "docs/plans/v0.1.8/fixtures/failure-cases.json"
INTERRUPT = Path(sys.argv[2]).resolve()
OBJECTS = Path("demo/objects")


def protect_meets_core(reason):
    _, spec = setup()
    result = job("apply", dict(spec, protect="protect"), "out", code=3, reason=reason)
    assert result["targetRect"] == [35, 22, 1, 1]


def halo_touch(reason):
    # Each four-column interpolation footprint contains a forbidden column,
    # while the guide still has legal integer samples at both ends.
    parent = make(lambda x, y: (.2, .3, .4), hole, stripes=lambda x, y: int(x) % 4 == 3)
    line = dict(type="structure", points=[[12.3, 43], [116.3, 53]])
    op = dict(op="inpaint", mask="edit", guides=[line])
    job("apply", dict(parent, operations=[op]), "control")
    blocked = dict(op, exclude="stripes")
    error = job("apply", dict(parent, operations=[blocked]), "out", code=3, reason=reason)
    assert "interpolation support" in error["message"]


def barrier_leak(reason):
    _, spec = setup()
    spec["operations"][0]["guides"][0]["points"][1] = [48, 39]
    job("apply", spec, "out", code=3, reason=reason)


def uncertain_light(reason):
    parent = make(lambda x, y: (.6,)*3 if y >= 48 else (.3,)*3, hole, missing=lambda x, y: x > 91)
    shadow = dict(type="shadow", mode="auto", litPoint=[60, 80], points=[[16, 48], [116, 48]])
    op = dict(op="inpaint", mask="edit", exclude="missing", guides=[shadow])
    error = job("apply", dict(parent, operations=[op]), "out", code=4, reason=reason)
    assert error["status"] == "review" and error["targetRect"][:2] == [116, 48]


def accept_args(parent, choice):
    request("decision.json", dict(parent, candidate=choice["candidate"], decision="accept",
                                  verification=choice["verification"], reason="synthetic test"))
    return ["project", "accept", "--project", "demo", "--parent", parent["revision"],
            "--candidate", choice["candidate"], "--decision", "decision.json"]


def edit_race(reason):
    parent, spec = setup()
    choice = job("apply", spec, "choices")["candidates"][0]
    cmd = [EXE, *accept_args(parent, choice)]
    gate = Barrier(12, timeout=20)

    def writer(_):
        gate.wait()
        return subprocess.run(cmd, capture_output=True, timeout=45)

    with ThreadPoolExecutor(max_workers=12) as workers:
        replies = list(workers.map(writer, range(12)))
    assert sorted(p.returncode for p in replies) == [0] + [5]*11, [p.stderr for p in replies]
    for p in replies:
        result = json.loads(p.stderr if p.returncode else p.stdout)
        assert not result["publicReady"]
        if p.returncode:
            assert result["reason"] == reason and result["exitCode"] == 5
    current = run("project", "show", "--project", "demo")
    assert current["revisionCount"] == 2 and current["parent"] == parent["revision"]
    assert current["pixels"] == choice["pixels"]


def altered_svg(reason, alter):
    png("source.png", 5, 1, lambda x, y: (17, 34, 51, 255), depth=8)
    run("export", "source.png", "--output", "clean.svg")
    data = Path("clean.svg").read_bytes()
    path = re.search(b"<path [^>]*>", data)[0]
    Path("test.svg").write_bytes(data.replace(path, alter(path)))
    return run("audit", "test.svg", "--reference", "source.png", code=3, reason=reason)


def private_desc(reason):
    altered_svg(reason, lambda p: b"<desc>private previous version</desc>" + p)


def clip_only(reason):
    altered_svg(reason, lambda p: b'<clipPath id="empty"/><g clip-path="url(#empty)">' + p + b"</g>" + p)


def extra_layer(reason):
    assert altered_svg(reason, lambda p: p + p)["targetRect"] == [0, 0, 1, 1]


def unknown_target(reason):
    png("master.png", 3, 2, lambda x, y: (101, 233, 317, 65535), gamma=100000)
    before = Path("master.png").read_bytes()
    run("export", "master.png", "--output", "out.svg", code=3, reason=reason)
    assert Path("master.png").read_bytes() == before


def nondeterministic(reason):
    parent, spec = setup()
    first = job("apply", spec, "one")
    again = job("apply", dict(spec, threads=8), "eight")
    a, b = first["candidates"][:2]
    assert a["sources"] == again["candidates"][0]["sources"] != b["sources"]
    # Simulate a divergent worker. Use another legal map and rehash the
    # record so the independent solver, not the blob checksum, detects it.
    original = (OBJECTS / a["candidate"]).read_bytes()
    divergent = original.replace(a["sources"][0].encode(), b["sources"][0].encode())
    key = sha256(divergent).hexdigest()
    (OBJECTS / key).write_bytes(divergent)
    verify = dict(parent, candidate=key, authorization=first["authorization"])
    error = job("verify", verify, "out", code=3, reason=reason)
    assert "sampling" in error["message"]


def inexact_undo(reason):
    for name, color in [("base", "red"), ("patch", "blue")]:
        Path(name+".svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">'
                                     f'<rect width="8" height="8" fill="{color}"/></svg>')
    subprocess.run([EXE, "edit", "base.svg", "--overlay", "patch.svg", "--flatten", "--history",
                    "pixel-delta", "private.svg"], check=True, capture_output=True, timeout=15)
    p = subprocess.run([EXE, "undo", "private.svg", "--require-level", "xml", "out.svg"],
                       capture_output=True, text=True, timeout=15)
    assert p.returncode == 2 and reason in p.stderr, p


def removal(size, alpha):
    png("base.png", size, size, lambda x, y: (17, 90, 255, alpha), depth=8)
    png("zone.png", size, size, lambda x, y: (255,), depth=8, gray=True)
    source = run("project", "import", "base.png", "--project", "demo")
    run("project", "asset", "zone.png", "--name", "zone", "--project", "demo")
    parent = dict(schema="pixelweave/0.2-draft.2", project="demo", revision=source["revision"])
    policy = dict(sensitiveMask="zone", method="solid", marginPx=0,
                  color=[40, 20, 1], completeCoverage=True, counterfactual=True)
    return parent, dict(parent, operations=[], removal=policy, lockAlpha=True, mask="zone")


def unsafe_alpha(reason):
    _, spec = removal(16, 42)
    error = job("apply", spec, "out", code=3, reason=reason)
    assert error["targetRect"] == [0, 0, 1, 1]


def approved():
    parent, spec = setup()
    choice = job("apply", spec, "choices")["candidates"][0]
    current = run(*accept_args(parent, choice))
    return dict(parent, revision=current["revision"], approval=current["approval"],
                formats=["png", "svg"], profile="flat-exact", history="none",
                precision="srgb8-exact", require=["pixelAudit", "diagnostics", "deliveryAudit"])


def extra_asset(reason):
    request("export.json", approved())
    run("export", "--request", "export.json", "--output", "package")
    Path("package/secret.png").write_bytes(Path("choices/variant-1-sources-1.png").read_bytes())
    run("audit", "--request", "export.json", "--input", "package", "--output", "out",
        code=3, reason=reason)


def tainted_context(reason):
    # A normal first edit has already read the sensitive image. No later
    # declaration can retroactively isolate that revision's dependencies.
    data = approved()
    data["profile"] = "redacted"
    data["require"].append("privacyAudit")
    data["removal"] = dict(sensitiveMask="hole", method="isolated-inpaint", marginPx=0,
                           completeCoverage=True, counterfactual=True)
    request("export.json", data)
    error = run("export", "--request", "export.json", "--output", "out", code=3, reason=reason)
    assert "first edit" in error["message"]


def budget_hit(reason):
    parent, spec = removal(512, 255)
    spec["diagnostics"] = dict(budgetMs=1, previewBytes=0)
    result = job("apply", spec, "choices")
    choice = result["candidates"][0]
    assert choice["diagnostics"]["budgetExceeded"] and choice["reason"] == reason
    assert result["status"] == "review" and not result["publicReady"]
    assert run(*accept_args(parent, choice), code=4, reason=reason)["status"] == "review"
    assert run("project", "show", "--project", "demo")["revision"] == parent["revision"]


def partial_commit(reason):
    Path("side").mkdir()
    assert subprocess.run([INTERRUPT, "1"], timeout=15).returncode == 42
    side = Path("side/history.svgz")
    assert side.is_file() and not Path("out.svg").exists()
    def recover(file):
        return subprocess.run([EXE, "recover", "out.svg", "--undo-out", file],
                              text=True, capture_output=True, timeout=15)
    refused = recover("side/unrelated.svgz")
    assert refused.returncode == 1 and reason in refused.stderr, refused
    rollback = recover(side)
    assert rollback.returncode == 0 and "rolled-back" in rollback.stdout and not side.exists()


def hash_mismatch(reason):
    parent, spec = setup()
    result = job("apply", spec, "choices")
    path = OBJECTS / run("project", "show", "--project", "demo")["assets"]["donor"]
    path.write_bytes(Path("empty.png").read_bytes())
    verify = dict(parent, candidate=result["candidates"][0]["candidate"],
                  authorization=result["authorization"])
    job("verify", verify, "out", code=3, reason=reason)


def public_fallback(reason):
    png("approved.png", 4, 4, lambda x, y: (x, y, 99, 255), depth=8)
    cmd = ["export", "approved.png", "--output"]
    size = run(*cmd, "control.svg")["deliveryAudit"]["bytes"]
    run(*cmd, "equal.svg", "--max-bytes", str(size))
    before = set(Path().iterdir())
    run(*cmd, "out.svg", "--max-bytes", str(size-1), code=3, reason=reason)
    for bad in ["0", "-1", "8x", "268435457"]:
        run(*cmd, "out.svg", "--max-bytes", bad, code=2)
    assert set(Path().iterdir()) == before


if __name__ == "__main__":
    fixtures = json.loads(CASES.read_bytes())
    tests = {fn.__name__: fn for fn in (
        protect_meets_core, halo_touch, barrier_leak, uncertain_light, edit_race,
        private_desc, clip_only, extra_layer, unknown_target, nondeterministic,
        inexact_undo, unsafe_alpha, extra_asset, tainted_context, budget_hit,
        partial_commit, hash_mismatch, public_fallback)}
    assert len(fixtures) == len(tests) and {f["id"] for f in fixtures} == tests.keys()
    for case in fixtures:
        with workspace():
            assert case["publicReady"] is False
            tests[case["id"]](case["reason"])
            assert not Path("out").exists() and not Path("out.svg").exists()
            assert not list(Path().rglob(".pixelweave*"))
            print(case["id"], case["reason"], flush=True)
