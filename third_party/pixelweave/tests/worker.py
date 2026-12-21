"""Private worker control remains available during long repairs."""
import json
import subprocess
import sys
import time
from pathlib import Path
from hashlib import sha256
from workflow import setup, request, run
from studio import png, EXE
from workdir import workspace


def registry():
    path = Path(__file__).resolve().parents[1] / "schema"
    raw = (path / "manifest-v0.2-draft.2.json").read_bytes()
    docs = {}
    for name, item in json.loads(raw)["schemas"].items():
        body = (path / name).read_bytes()
        assert sha256(body).hexdigest() == item["sha256"]
        docs[item["uri"]] = json.loads(body)
    assert len(docs) == 4
    try:
        from jsonschema import Draft202012Validator
        from referencing import Registry, Resource
    except ImportError:
        if "--strict" in sys.argv:
            raise
        return sha256(raw).hexdigest(), lambda *args: None
    index = Registry()
    for uri, doc in docs.items():
        Draft202012Validator.check_schema(doc)
        index = index.with_resource(uri, Resource.from_contents(doc))

    def validate(kind, value, valid=True):
        validator = Draft202012Validator({"$ref": "urn:pixelweave:" + kind + ":0.2-draft.2"},
                                        registry=index)
        if valid:
            validator.validate(value)
        else:
            assert not validator.is_valid(value), value
    return sha256(raw).hexdigest(), validate


digest, validate = registry()


class Worker:
    def __init__(self):
        self.p = subprocess.Popen([EXE, "serve", "--stdio", "--protocol", "0.2-draft.2"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.i = 0
        self.killed = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        if args[0]:
            self.p.kill()
        self.p.stdin.close()
        self.p.wait(timeout=30)
        self.p.stdout.close()
        if not args[0]:
            assert bool(self.p.returncode) == self.killed

    def call(self, method, params=None, error=None):
        self.i += 1
        record = dict(jsonrpc="2.0", id=self.i, method=method, params=params or {})
        self.p.stdin.write(json.dumps(record) + "\n")
        self.p.stdin.flush()
        answer = json.loads(self.p.stdout.readline())
        assert answer["id"] == self.i
        if not error:
            validate("rpc", record)
        validate("rpc", answer)
        if error:
            assert answer["error"]["code"] == error, answer
            return answer["error"].get("data")
        assert "result" in answer, answer
        return answer["result"]

    def wait(self, job, stage="done"):
        start = time.monotonic()
        while True:
            response = self.call("job.status", {"jobId": job})
            if response["stage"] == stage:
                return response
            assert response["stage"] != "done" and time.monotonic()-start < 20, response
            time.sleep(.01)


def suite():
    parent, spec = setup()
    with Worker() as worker:
        call = worker.call
        caps = call("capabilities")
        assert caps["protocol"] == spec["schema"] and "job.cancel" in caps["methods"]
        assert caps["contractSha256"] == digest
        validate("request", spec)
        validate("request", dict(spec, extra=True), False)
        validate("request", dict(spec, revision="bad"), False)
        validate("rpc", dict(jsonrpc="2.0", method="project.import", params={"project":"demo"}), False)
        call("cache.clear", error=-32601)
        call("job.status", dict(jobId="../bad"), -32602)
        call("project.show", dict(project="../demo"), -32602)
        call("project.show", dict(project="demo", workspace="."), -32602)
        call("project.show", dict(project="demo", idempotencyKey="x"), -32602)
        call("project.show", dict(project="demo", extra=False), -32602)
        params = dict(project="second", input="photo.png")
        call("project.import", params, -32602)
        err = call("project.import", dict(params, sha256="0"*64), -32000)
        assert err["reason"] == "STALE_INPUT" and not Path("second").exists()
        sha = sha256(Path("photo.png").read_bytes()).hexdigest()
        info = call("project.import", dict(params, sha256=sha))
        assert info["sourceSha256"] == sha
        assert call("project.history", dict(project="second"))["revision"] == info["revision"]
        request("job.json", spec)
        data = {"requestFile": "job.json", "output": "choices", "async": True,
                "idempotencyKey": "inspect"}
        receipt = call("apply", data)
        job = receipt["jobId"]
        assert call("apply", data)["jobId"] == job
        request("job.json", dict(spec, threads=2))
        assert call("apply", data, -32000)["reason"] == "IDEMPOTENCY_CONFLICT"
        complete = worker.wait(job)
        assert not call("job.cancel", dict(jobId=job))["cancelAccepted"]
        report = complete["result"]
        assert report["candidates"] == json.loads(Path("choices/report.json").read_bytes())["candidates"]
        choice = report["candidates"][0]["candidate"]
        call("observe", dict(request=dict(parent, view={"grid": 4}), output="look"))
        call("compare", dict(request=dict(parent, candidates=[choice]), output="compare"))
        v = call("verify", dict(request=dict(parent, candidate=choice,
                      authorization=report["authorization"]), output="verification"))
        decision = dict(parent, candidate=choice, decision="accept", reason="both sides reviewed",
                        verification=v["verification"])
        accept = dict(project="demo", candidate=choice, parent=parent["revision"], decision=decision)
        revision = call("project.accept", accept)
        assert call("project.accept", accept, -32000)["exitCode"] == 5
        pub = dict(parent, revision=revision["revision"], approval=revision["approval"],
                   formats=["png", "svgz"], history="none", precision="srgb8-exact",
                   require=["pixelAudit", "deliveryAudit", "diagnostics"], profile="flat-exact")
        published = call("export", {"request": pub, "output": "public", "async": True})
        final = worker.wait(published["jobId"])
        assert final["publicReady"] and final["result"]["status"] == "published"
        audit = call("audit", dict(request=pub, input="public", output="audit"))
        assert audit["manifestSha256"] == final["result"]["manifestSha256"]
        validate("report", dict(audit, publicReady=True), False)
        for path in Path("demo/ledger").iterdir():
            validate("project", json.loads(path.read_bytes()))
        for version in call("project.history", {"project": "demo"})["versions"]:
            version.pop("revision")
            validate("project", version)
        packed = call("project.pack", dict(project="demo", output="project.pwproject"))
        path = dict(project="unpacked", input="project.pwproject")
        call("project.unpack", dict(path, archiveSeal="0"*64), -32000)
        assert not Path("unpacked").exists()
        assert call("project.unpack", dict(path, archiveSeal=packed["archiveSeal"]))["revision"] == revision["revision"]
    with Worker() as worker:
        assert worker.call("job.status", dict(jobId=job)) == complete
        request("job.json", spec)
        assert worker.call("apply", data) == complete
    assert run("job", "status", "--root", ".", "--id", job) == complete


def query(action, key):
    return json.loads(subprocess.check_output(
        [EXE, "job", action, "--root", ".", "--id", key], timeout=10))


def cancel(crash):
    n = 512
    png("tile.png", n, n, lambda x,y: (x%201, y%199, (x+y)%250, 255), depth=8)
    png("edit.png", n, n, lambda x,y: (255*int(48 <= x < n-48 and 48 <= y < n-48),),
        gray=True, depth=8)
    root = run("project", "import", "tile.png", "--project", "demo")
    run("project", "asset", "edit.png", "--project", "demo", "--name", "mask")
    spec = {"schema": "pixelweave/0.2-draft.2", "project": "demo", "revision": root["revision"],
            "mask": "mask", "operations": [dict(op="inpaint", variants=4, mask="mask")]}
    with Worker() as worker:
        def dispatch(name):
            return worker.call("apply", {"output": name, "request": spec, "async": True})["jobId"]
        a = dispatch("first")
        b = dispatch("second")
        worker.wait(a, "search")
        assert query("status", b)["status"] == "queued"
        if crash:
            worker.p.kill()
            worker.p.wait(timeout=5)
            for key in (a, b):
                state = query("status", key)
                assert state["status"] == "interrupted" and state["publication"] == "none"
            worker.killed = True
        else:
            assert worker.call("job.cancel", dict(jobId=b))["cancelAccepted"]
            assert query("cancel", a)["cancelAccepted"]
            for key in (a, b):
                response = worker.wait(key)
                assert response["exitCode"] == 6 and response["status"] == "cancelled"
            assert not list(Path().glob(".pixelweave-job-*"))
        assert not Path("first").exists() and not Path("second").exists()


if __name__ == "__main__":
    with workspace():
        suite()
    for terminate in (False, True):
        with workspace():
            cancel(terminate)
