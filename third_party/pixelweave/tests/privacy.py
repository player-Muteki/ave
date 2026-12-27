"""Compare every public byte from independently created, dissimilar private sources."""
from pathlib import Path
from studio import png, decode
from workflow import job, request, run
from workdir import workspace


def exercise(method, pattern, transparent=False):
    size = 44

    def target(x, y):
        return 14 <= x < 28 and 14 <= y < 28

    def image(x, y):
        if target(x, y):
            light = [False, True, (x * y) % 5 < 3, (x//4 + y//4) % 2 == 1][pattern]
            return (255*light, 80*pattern, 255*(not light), 47 if transparent else 255)
        return (x*3, 100 + y, 105, 255)

    png("input.png", size, size, image, depth=8)
    imported = run("project", "import", "input.png", "--project", "demo")
    for name, fn in [("zone", lambda x, y: 16 <= x < 26 and 16 <= y < 26),
                     ("full", target)]:
        png(name+".png", size, size, lambda x, y: (255*fn(x, y),), depth=8, gray=True)
        run("project", "asset", name+".png", "--project", "demo", "--name", name)
    policy = {"sensitiveMask": "zone", "marginPx": 2, "method": method,
              "completeCoverage": True, "counterfactual": True}
    ops = [{"op": "inpaint", "mask": "full"}]
    if method == "solid":
        ops = []
        policy["color"] = [7, 20, 39]
    root = {"schema": "pixelweave/0.2-draft.2", "project": "demo", "revision": imported["revision"]}
    spec = dict(root, mask="full", removal=policy, operations=ops, lockAlpha=not transparent)
    if transparent:
        job("apply", dict(spec, lockAlpha=True), "unsafe", code=3, reason="PRIVACY_UNPROVEN")
    job("apply", dict(spec, removal=dict(policy, marginPx=3)), "unsafe", code=3, reason="PRIVACY_UNPROVEN")
    candidate = job("apply", spec, "candidates")["candidates"][0]
    decision = dict(root, candidate=candidate["candidate"], verification=candidate["verification"],
                    decision="accept", reason="Checked the entire removal and two-pixel margin")
    request("accept.json", decision)
    accepted = run("project", "accept", "--project", "demo", "--parent", root["revision"],
                   "--candidate", candidate["candidate"], "--decision", "accept.json")
    data = dict(root, approval=accepted["approval"], profile="redacted", removal=policy,
                precision="srgb8-exact", formats=["png", "svg", "svgz"], history="none",
                require=["pixelAudit", "diagnostics", "deliveryAudit", "privacyAudit"])
    data["revision"] = accepted["revision"]
    request("mismatch.json", dict(data, removal=dict(policy, marginPx=1)))
    run("export", "--request", "mismatch.json", "--output", "unsafe", code=3, reason="PRIVACY_UNPROVEN")
    assert not Path("unsafe").exists()
    request("delivery.json", data)
    report = run("export", "--request", "delivery.json", "--output", "public")
    proof = report["privacyAudit"]
    assert proof["status"] == "passed" and proof["covered"] == 196 and proof["counterfactuals"] == 3
    audited = run("audit", "--request", "delivery.json", "--input", "public", "--output", "audit")
    assert audited["privacyAudit"] == proof
    rows = decode("public/final.png")
    for y, row in enumerate(rows):
        for x, pixel in enumerate(row):
            if target(x, y):
                assert pixel[3] == 255
                if method == "solid":
                    assert pixel == (7, 20, 39, 255)
            else:
                assert pixel == image(x, y)
    files = {file.name: file.read_bytes() for file in Path("public").iterdir()}
    assert len(files) == 4
    assert all(imported["sourceSha256"].encode() not in data for data in files.values())
    return files


if __name__ == "__main__":
    for strategy in ("solid", "isolated-inpaint"):
        with workspace():
            reference = exercise(strategy, 0)
        for value in (1, 2, 3):
            with workspace():
                assert reference == exercise(strategy, value, value == 3)
