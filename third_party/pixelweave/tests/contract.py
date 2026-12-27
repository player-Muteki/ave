"""Offline compatibility tests for the frozen v1 schemas and public entry points."""

import copy
import json
import subprocess
import sys
from hashlib import sha256
from pathlib import Path

from rpc import job, request, session
from workdir import workspace

from studio import EXE, png, single

SCHEMA = Path(__file__).resolve().parents[1] / "schema"
# A deliberate new major contract gets its own fixture and files.
FROZEN = "8b9ffd3d3d4873739f2b590d12f2b37d3a7c9ca8a5ec3b239d176a6e4534f4b7"


def load():
    raw = (SCHEMA / "manifest-v0.1.json").read_bytes()
    assert sha256(raw).hexdigest() == FROZEN
    manifest = json.loads(raw)
    assert manifest["protocol"] == "pixelweave/0.1"
    assert manifest["report"] == "pixelweave.report/0.1" and manifest["jsonrpc"] == "2.0"
    docs = {}
    for name, entry in manifest["schemas"].items():
        data = (SCHEMA / name).read_bytes()
        assert sha256(data).hexdigest() == entry["sha256"], name
        schema = json.loads(data)
        assert schema["$id"] == entry["uri"]
        docs[schema["$id"]] = schema
    assert len(docs) == 3
    return docs


def validator(docs):
    try:
        from jsonschema import Draft202012Validator
        from referencing import Registry, Resource
    except ImportError:
        if "--strict" in sys.argv:
            raise
        print(
            "Running digest and engine checks only. Use jsonschema >= 4.18 for schema validation."
        )
        return lambda *args, **kwargs: None
    reg = Registry()
    for uri, doc in docs.items():
        Draft202012Validator.check_schema(doc)
        reg = reg.with_resource(uri, Resource.from_contents(doc))

    def check(ref, instance, valid=True):
        name, _, key = ref.partition("/")
        uri = f"urn:pixelweave:{name}:0.1" + (f"#/$defs/{key}" if key else "")
        v = Draft202012Validator({"$ref": uri}, registry=reg)
        if valid:
            v.validate(instance)
        else:
            assert not v.is_valid(instance), (ref, instance)

    return check


def invalid_cases():
    base = job()
    layer = {"op": "over", "layer": "base.png"}
    quad = [[0, 0], [32, 0], [32, 32], [0, 32]]
    yield from (
        ("observe", dict(base, schema="pixelweave/2")),
        ("observe", dict(base, frames=[])),
        ("observe", dict(base, threads=1.5)),
        ("observe", dict(base, lockAlpha=1)),
        ("observe", dict(base, view={"showGate": "yes"})),
        ("observe", dict(base, frames=[{"source": "plate.png", "cut": 1}])),
        ("observe", dict(base, frames=base["frames"] * 2, timeBase=[1, 24])),
        ("observe", dict(base, pins={"plate.png": "BAD"})),
        ("observe", dict(base, holdout={"alpha": "white.png", "trimap": "white.png"})),
        ("observe", dict(base, mask={"file": "white.png", "channel": "red"})),
        ("observe", job("../plate.png")),
        ("observe", job("plate.png\n")),
        ("verify", base),
        ("verify", dict(base, operations=[layer])),
        ("apply", base),
        ("apply", dict(job(frames=single("plate.png", "base.png")["frames"]), operations=[layer])),
    )
    for op in (
        {"op": "grade", "feather": 0.0099999999},
        {"op": "grade", "gain": [1, 2]},
        {"op": "grade", "refine": 1},
        {"op": "grade", "relight": {"normals": "white.png"}},
        {"op": "grade", "keys": [{"pts": 0, "quad": quad}]},
        {"op": "shadow", "layer": "base.png"},
        {"op": "shadow", "sampling": "area"},
        {"op": "over"},
        dict(layer, op="replace", surface={}),
        dict(layer, quad=quad, scale=1),
        dict(layer, sampling="nearest"),
        dict(layer, keys=[{"pts": 0, "quad": quad}, {"pts": 1, "at": [0, 0]}]),
        dict(layer, keys=[{"pts": 0, "quad": quad}, {"pts": 1}]),
        dict(layer, keys=[{"pts": 0, "ev": -1}]),
        dict(layer, unsupported=True),
    ):
        yield "apply", dict(base, operations=[op])


def check_contract(check):
    for name, value in (("plate", 12000), ("base", 31000), ("white", 65535)):
        png(name + ".png", 32, 32, lambda x, y, c=value: (c, c, c, 65535), gamma=100000)
    view = {
        "maxSide": 32,
        "sample": [0, 0],
        "showGate": True,
        "locate": [{"quad": [[0, 0], [32, 0], [32, 32], [0, 32]]}],
    }
    layer = {
        "op": "over",
        "layer": "base.png",
        "extract": {"trimap": "white.png"},
        "matchContext": "white.png",
        "surface": {"black": [0.0, 0.1, 0.2]},
    }
    cases = [
        ("observe", job(threads=1.0, view=view), "observed"),
        ("apply", job(operations=[layer], holdout={"alpha": "white.png"}, view=view), "candidate"),
        (
            "apply",
            job(
                region=[8, 8, 16, 16],
                operations=[{"op": "grade", "ev": -2, "feather": 0.01}],
                lockAlpha=True,
                seamThreshold=0,
            ),
            "review",
        ),
        ("verify", job(frames=single("plate.png", "base.png")["frames"], view=view), "passed"),
        (
            "verify",
            job(frames=single("plate.png", "base.png")["frames"], protect="white.png"),
            "failed",
        ),
        (
            "verify",
            job(
                timeBase=[1, 24],
                frames=[
                    {"source": "plate.png", "pts": i, "candidate": name + ".png"}
                    for i, name in enumerate(("plate", "base", "plate"))
                ],
            ),
            "review",
        ),
    ]
    with session() as client:
        batch = [
            request(method, ident=i)
            for i, method in enumerate(("capabilities", "cache.stats", "cache.clear"))
        ]
        batch[1]["id"] = "帧" * 256
        check("rpc/requestLine", request("capabilities", ident="帧" * 257), False)
        check("rpc/requestLine", batch)
        answer = client.send(batch)
        assert answer[0]["result"]["contractSha256"] == FROZEN
        check("rpc/responseLine", answer)
        for n, (action, spec, status) in enumerate(cases):
            check("request/" + action, spec)
            out = f"job-{n}"
            call = request(action, {"request": spec, "output": out})
            check("rpc/requestLine", call)
            response = client.send(call)
            check("rpc/responseLine", response)
            summary = response["result"]
            assert summary["status"] == status, summary
            report = (Path(out) / "report.json").read_bytes()
            assert sha256(report).hexdigest() == summary["reportSha256"]
            doc = json.loads(report)
            check("report", doc)
            replay = (Path(out) / "replay.json").read_bytes()
            assert sha256(replay).hexdigest() == doc["replaySha256"]
            check("request/" + action, json.loads(replay))
            assert doc["status"] == status
            for frame in doc["frames"]:
                if "audit" in frame:
                    assert "worstPixel" in frame["audit"]["boundary"]
            invalid = copy.deepcopy(doc)
            invalid["status"] = "candidate" if action != "apply" else "passed"
            check("report", invalid, False)
            invalid = copy.deepcopy(response)
            invalid["result"]["exitCode"] = 0 if status == "failed" else 3
            check("rpc/responseLine", invalid, False)
            Path("job.json").write_text(json.dumps(spec))
            p = subprocess.run(
                [EXE, action, "job.json", out + "-cli"],
                capture_output=True,
                timeout=20,
                check=False,
            )
            assert p.returncode == summary["exitCode"]
            check("rpc/cliSummary", json.loads(p.stdout))
            assert not p.stderr
        for i, (action, invalid) in enumerate(invalid_cases()):
            check("request/" + action, invalid, False)
            name = f"bad-{i}"
            call = request(action, {"request": invalid, "output": name})
            check("rpc/requestLine", call, False)
            response = client.send(call)
            check("rpc/responseLine", response)
            assert response.get("error", {}).get("code") == -32602, (invalid, response)
            assert not Path(name).exists()
        for value in (b"{", {}, request("unknown")):
            response = client.send(value)
            check("rpc/responseLine", response)
            assert "error" in response
        Path("job.json").write_text("{}")
        p = subprocess.run(
            [EXE, "apply", "job.json", "refused"], capture_output=True, timeout=20, check=False
        )
        assert p.returncode == 2 and not p.stdout
        check("rpc/cliError", json.loads(p.stderr))
    print("Verified", FROZEN, len(cases), "published reports and", i + 1, "invalid jobs")


if __name__ == "__main__":
    validate = validator(load())
    with workspace():
        check_contract(validate)
