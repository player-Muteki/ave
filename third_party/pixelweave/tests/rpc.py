"""Exercise the resident process through its public pipes and published files."""

import json
import os
import queue
import shutil
import subprocess
import threading
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path

from workdir import workspace

from studio import EXE, decode, png, run, single


def request(method, params=None, ident=1):
    call = {"jsonrpc": "2.0", "method": method, "id": ident}
    if params is not None:
        call["params"] = params
    return call


def job(src="plate.png", **options):
    return {"schema": "pixelweave/0.1", **single(src), **options}


def wire(data):
    if isinstance(data, bytes):
        return data
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()


class Client:
    def __init__(self, process):
        self.process = process
        self.lines = queue.Queue()
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        for line in self.process.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def write(self, data):
        self.process.stdin.write(wire(data) + b"\n")
        self.process.stdin.flush()

    def send(self, data):
        self.write(data)
        line = self.lines.get(timeout=20)
        assert line, "process exited without returning a response"
        return json.loads(line)

    def call(self, method, params=None, ident=1, error=None):
        response = self.send(request(method, params, ident))
        assert response["id"] == ident and response["jsonrpc"] == "2.0", response
        if error is not None:
            assert "result" not in response and response["error"]["code"] == error, response
            return response["error"]
        assert "error" not in response, response
        return response["result"]

    def audit(self, method, output, spec, error=None, **kwargs):
        params = {"output": output, "request": spec, **kwargs}
        result = self.call(method, params, ident=output, error=error)
        path = Path(kwargs.get("workspace", ".")) / output
        if error is not None:
            assert not path.exists()
            return result
        report = (path / "report.json").read_bytes()
        assert result["reportSha256"] == sha256(report).hexdigest()
        assert result["report"] == "report.json" and result["output"] == output
        data = json.loads(report)
        assert data["status"] == result["status"]
        assert result["exitCode"] == (3 if data["status"] == "failed" else 0)
        assert data["action"] == method and result["frameCount"] == len(spec["frames"])
        return data


@contextmanager
def session(*args, full=True):
    command = [EXE, *(["serve"] if full else []), "--stdio", "--root", Path.cwd(), *args]
    proc = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    with proc:
        try:
            c = Client(proc)
            yield c
            proc.stdin.close()
            assert proc.wait(timeout=15) == 0, proc.stderr.read()
            c.reader.join(timeout=3)
            assert c.lines.get(timeout=2) is None, "unmatched response"
            err = proc.stderr.read()
            assert not err, err
        finally:
            if proc.poll() is None:
                proc.kill()


def transport():
    with session() as c:
        caps = c.call("capabilities", ident="读 / 1")
        assert caps["protocol"] == "pixelweave/0.1"
        reported = subprocess.check_output([EXE, "--version"], text=True).strip()
        assert reported == "pixelweave " + caps["version"]
        assert caps["version"].count(".") == 2 and caps["version"][0].isdigit()
        assert caps["reportSchema"] == "pixelweave.report/0.1"
        assert set(caps["methods"]) == {
            "capabilities",
            "cache.stats",
            "cache.clear",
            "observe",
            "apply",
            "verify",
        }
        assert caps["limits"]["cacheBytes"] == 192 << 20
        assert c.call("capabilities", {}, None) == caps
        assert c.call("capabilities", [], -38) == caps
        assert c.call("capabilities", {}, 1.0) == caps
        assert c.call("capabilities", {}, "帧" * 256) == caps
        c.call("bad-method", error=-32601)
        for params in ({"typo": 1}, [0]):
            c.call("cache.stats", params, error=-32602)
        for invalid in (
            {},
            [],
            3,
            {"jsonrpc": "1.0", "method": "apply"},
            request("apply", ident=True),
            request("apply", ident=2**53),
            request("apply", ident=0.5),
            request("apply", ident="x" * 257),
            request("apply", ident="帧" * 257),
        ):
            response = c.send(invalid)
            assert response["id"] is None and response["error"]["code"] == -32600
        for raw in (b"", b"{", b'{"jsonrpc":"2.0"}\0trailing', b'"\xff"', b"1e999"):
            response = c.send(raw)
            assert response["id"] is None and response["error"]["code"] == -32700, response
        assert c.send(b'{"id":9,"id":8}')["error"]["code"] == -32600
        nested = b"[" * 300 + b"]" * 300
        assert c.send(nested)["error"]["code"] == -32600
        notify = {"jsonrpc": "2.0", "method": "cache.clear"}
        c.write(notify)
        c.write([notify, dict(notify, method="missing")])
        c.write(dict(notify, method="apply", params={}))
        answer = c.send(
            [None, request("missing", ident=2), notify, request("cache.stats", ident=3)]
        )
        assert [v["id"] for v in answer] == [None, 2, 3], answer
        assert answer[0]["error"]["code"] == -32600 and answer[1]["error"]["code"] == -32601
        assert answer[2]["result"]["entries"] == 0
        batch = [request("cache.stats", ident=n) for n in range(caps["limits"]["batch"])]
        assert [r["id"] for r in c.send(batch)] == list(range(len(batch)))
        assert c.send([notify] * (caps["limits"]["batch"] + 1))["error"]["code"] == -32600
        raw = wire(request("cache.stats"))
        limit = caps["limits"]["lineBytes"]
        assert "result" in c.send(raw.ljust(limit))
        assert "result" in c.send(raw.ljust(limit) + b"\r")
        for extra in (1, 4096):
            assert c.send(raw.ljust(limit + extra))["error"]["code"] == -32600
            assert c.call("capabilities") == caps
        assert c.send(b"\x1a")["error"]["code"] == -32700
        assert c.send(raw + b"\r")["result"]["entries"] == 0
        assert c.call("capabilities") == caps

    # An unterminated last record at EOF still receives a response.
    p = subprocess.run([EXE, "--stdio"], input=raw, capture_output=True, timeout=10, check=True)
    assert json.loads(p.stdout)["result"]["entries"] == 0 and not p.stderr


def processing():
    png("plate.png", 32, 16, lambda x, y: (12000, 8000 + x, 5000 + y, 65535), gamma=100000)
    old = Path("plate.png").read_bytes()
    apply = job(lockAlpha=True, region=[1, 2, 10, 8], operations=[{"op": "grade", "ev": -1}])
    with session() as c:
        assert c.call("cache.stats")["entries"] == 0
        look = job(view={"sample": [1, 1]})
        seen = c.audit("observe", "see", look)
        assert seen["frames"][0]["sample"]["source16"][0] == 12000
        assert c.call("cache.stats")["misses"] == 1
        made = c.audit("apply", "edit", apply)
        stats = c.call("cache.stats")
        assert stats["hits"] == 1 and stats["entries"] == 2 and stats["bytes"] == 2 * 32 * 16 * 8, (
            stats
        )
        assert made["frames"][0]["audit"]["outsideChanged"] == 0
        shutil.copyfile("edit/0.png", "candidate.png")
        verify = {k: v for k, v in apply.items() if k != "operations"}
        verify["frames"] = single("plate.png", "candidate.png")["frames"]
        assert c.audit("verify", "qa", verify)["status"] == "passed"
        assert c.call("cache.stats")["hits"] == 3
        assert c.audit("verify", "failed", dict(verify, region=[0, 0, 1, 1]))["status"] == "failed"
        path = Path("job.json")
        path.write_text(json.dumps(apply, indent=4))
        from_file = c.call("apply", {"requestFile": path.name, "output": "file"})
        assert from_file["status"] == made["status"]
        assert (
            json.loads(Path("file/report.json").read_bytes())["requestSha256"]
            == sha256(path.read_bytes()).hexdigest()
        )
        unchanged = Path("edit/report.json").read_bytes()
        c.call("apply", {"output": "edit", "request": apply}, error=-32602)
        assert Path("edit/report.json").read_bytes() == unchanged
        run("apply", "cli", apply)
        assert (
            Path("edit/0.png").read_bytes()
            == Path("cli/0.png").read_bytes()
            == Path("file/0.png").read_bytes()
        )
        stale = dict(apply, pins={"plate.png": "a" * 64})
        c.audit("apply", "stale", stale, error=-32602)
        # Same name, same length, same mtime. Never trust a path-only cache hit.
        when = Path("plate.png").stat().st_mtime_ns
        png("plate.png", 32, 16, lambda x, y: (12001, 8000 + x, 5000 + y, 65535), gamma=100000)
        new = Path("plate.png").read_bytes()
        size = max(len(new), len(old))
        Path("plate.png").write_bytes(old.ljust(size, b"\0"))
        os.utime("plate.png", ns=(when, when))
        before = c.audit("observe", "before", look)
        Path("plate.png").write_bytes(new.ljust(size, b"\0"))
        os.utime("plate.png", ns=(when, when))
        c.audit("observe", "changed", dict(look, pins=before["inputs"]), error=-32602)
        fresh = c.audit("observe", "fresh", look)
        assert fresh["frames"][0]["sample"]["source16"][0] == 12001
        Path("plate.png").write_bytes(old)
        bad = job(
            lockAlpha=True, operations=[{"op": "replace", "layer": "plate.png", "at": [1, 0]}]
        )
        fail = c.audit("apply", "discard", bad, error=-32000)
        assert fail["data"]["exitCode"] == 1
        assert not list(Path(".").glob(".pixelweave-job-*"))
        assert c.audit("observe", "recovered", look)["status"] == "observed"
        png("clear.png", 32, 16, lambda x, y: (0, 0, 0, 65535))
        mismatch = job(frames=single("plate.png", "clear.png")["frames"])
        c.audit("verify", "wrong-transfer", mismatch, error=-32602)
        png("clear.png", 32, 16, lambda x, y: (0, 0, 0, 65535), gamma=100000)
        seq = job()
        seq.update(
            timeBase=[1, 24],
            frames=[
                {"source": "plate.png", "pts": i, "candidate": p}
                for i, p in enumerate(("plate.png", "clear.png", "plate.png"))
            ],
        )
        review = c.audit("verify", "flash", seq)
        assert review["status"] == "review" and review["frames"][1]["temporal"]["flaggedBlocks"] > 0
        c.call("cache.clear")
        assert c.call("cache.stats")["entries"] == 0


def isolation():
    Path("nested").mkdir()
    png("nested/plate.png", 32, 16, lambda x, y: (5, 9, 11, 65535), gamma=100000)
    params = {"output": "private", "request": job()}
    with session() as c:
        for bad in (
            {"output": "../escape"},
            {"output": "/tmp/escape"},
            {"output": "."},
            {"output": "nested/child"},
            {"output": "a\\b"},
            {"output": "test:bad"},
            {"requestFile": "also.json"},
            {"workspace": "../tmp"},
            {"workspace": "missing"},
            {"request": job("../plate.png")},
            {"request": job(frames=[])},
            {"unused": True},
        ):
            c.call("observe", dict(params, **bad), error=-32602)
        c.call("observe", {"output": "private", "requestFile": "../job.json"}, error=-32602)
        if os.name != "nt":
            Path("shortcut").symlink_to("nested", target_is_directory=True)
            c.call("observe", dict(params, workspace="shortcut"), error=-32602)
        else:
            for reserved in ("CON", "nul.txt", "prn.png", "CoM2", "LPT1", "trailing."):
                c.call("observe", dict(params, output=reserved), error=-32602)
        assert not Path("private").exists()
        spec = job(view={"sample": [0, 0]})
        c.audit("observe", "primary", spec)
        obs = c.audit("observe", "child", spec, workspace="nested")
        assert obs["frames"][0]["sample"]["source16"] == [5, 9, 11, 65535]
        png("map.png", 32, 16, lambda x, y: (0, 0, 0, 65535))
        for role, n in (("gray", 0), ("alpha", 512)):
            grade = job(
                mask={"file": "map.png", "channel": role}, operations=[{"op": "grade", "ev": -1}]
            )
            assert c.audit("apply", role, grade)["frames"][0]["audit"]["changed"] == n
        # A color image's transfer must not be bypassed by loading it as a map first.
        png("gamma.png", 32, 16, lambda x, y: (0, 0, 0, 65535), gamma=12345)
        c.audit("observe", "maskonly", job(mask="gamma.png"))
        c.audit("observe", "invalid-gamma", job("gamma.png"), error=-32602)
        assert decode("gray/0.png") == decode("plate.png")


def limits():
    with session("--cache-mib", "1", full=False) as c:
        # Each image costs exactly half of the cache. A B A C should evict B.
        def card(n):
            return {
                "svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="{n}" height="5"/></svg>'
            }

        for i, n in enumerate((1, 2, 1, 3, 1, 2)):
            c.audit("observe", f"lru{i}", job(card(n), view={"maxSide": 16}))
        stats = c.call("cache.stats")
        assert stats["bytes"] == stats["limitBytes"] == 1048576
        assert stats["entries"] == 2 and stats["hits"] == 2 and stats["evictions"] == 2, stats
        huge = {"svg": '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="512"/>'}
        c.audit("observe", "oversize", job(huge, view={"maxSide": 16}))
        assert c.call("cache.stats")["entries"] == 2
        assert c.call("cache.stats")["bypassed"] == 1
        # Tiny images reach the entry ceiling before the byte budget.
        c.call("cache.clear")
        capacity = c.call("capabilities")["limits"]["cacheEntries"]
        frames = [
            {
                "source": {
                    "svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="#{n:06x}"/></svg>'
                },
                "pts": n,
            }
            for n in range(capacity + 3)
        ]
        spec = job(frames=frames, timeBase=[1, 24], view={"indices": [0]})
        c.audit("observe", "many", spec)
        stats = c.call("cache.stats")
        assert stats["entries"] == capacity and stats["evictions"] == 3
        assert stats["bytes"] == capacity * 8
        c.audit("observe", "newest", job(frames[-1]["source"]))
        c.audit("observe", "oldest", job(frames[0]["source"]))
        stats = c.call("cache.stats")
        assert stats["hits"] == 1 and stats["evictions"] == 4, stats
    with session("--cache-mib", "0") as c:
        for n in range(2):
            c.audit("observe", f"disabled{n}", job())
        stats = c.call("cache.stats")
        assert stats["entries"] == stats["bytes"] == stats["hits"] == 0
        # Disabling inter-job reuse must not retain 128 independent copies of the
        # same layer within a single frame. Count one source, one layer and output.
        c.call("cache.clear")
        spec = job(operations=[{"op": "over", "layer": card(1), "opacity": 0}] * 128)
        c.audit("apply", "repeated", spec)
        assert c.call("cache.stats")["bypassed"] == 3
    for flags in (
        ["serve"],
        ["--stdio", "--cache-mib", "-1"],
        ["--stdio", "--cache-mib", "2049"],
        ["--stdio", "--root", "not-present"],
        ["--stdio", "--root", ".", "--root", "."],
    ):
        p = subprocess.run([EXE, *flags], input=b"", capture_output=True, timeout=5, check=False)
        assert p.returncode == 2 and not p.stdout, (flags, p.returncode, p.stdout)


if __name__ == "__main__":
    with workspace("会话 1"):
        transport()
        processing()
        isolation()
        limits()
