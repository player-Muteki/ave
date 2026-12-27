"""Black-box project import, digest binding, private recovery and branch controls."""
import gzip
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from studio import EXE, decode, png
from workdir import workspace


def project(*args, folder="私有", code=0):
    proc = subprocess.run([EXE, "project", *args, "--project", folder], timeout=20,
                          text=True, capture_output=True)
    assert proc.returncode == code, (proc.stdout, proc.stderr)
    result = json.loads(proc.stderr if code else proc.stdout)
    assert not result["publicReady"]
    if code:
        assert result["exitCode"] == code
    else:
        assert result["private"] and not proc.stderr
    return result


def suite():
    png("input.png", 7, 4, lambda x, y: (1000, x, 11, y * 1234), gamma=100000)
    source = Path("input.png").read_bytes()
    digest = sha256(source).hexdigest()
    root = project("import", "input.png")
    rev = root["revision"]
    assert root["sourceSha256"] == digest and len(rev) == 64
    assert root["depth"] == 16 and root["transfer"] == "linear"
    assert root == project("show")
    project("import", "input.png", code=2)
    project("undo", "--parent", rev, code=2)
    assert project("branch", "--parent", "wrong", "--name", "b", code=5)["reason"] == "STALE_REVISION"
    project("branch", "--parent", rev, "--name", "../bad", code=2)
    branch = project("branch", "--parent", rev, "--name", "b")
    assert branch["branch"] == "b" and branch["revision"] == rev
    assert project("checkout", "--parent", rev, "--name", "main")["branch"] == "main"
    asset = project("asset", "input.png", "--name", "mask")
    assert asset["sha256"] == digest
    assert project("asset", "input.png", "--name", "mask") == asset
    png("input.png", 1, 1, lambda x, y: (0, 0, 123, 1))
    project("asset", "input.png", "--name", "mask", code=2)
    saved = project("restore", "--original", "--output", "original.png")
    assert saved["sha256"] == digest and Path("original.png").read_bytes() == source
    project("restore", "--revision", rev, "--output", "samples.png")
    assert decode("samples.png") == decode("original.png")
    project("restore", "--original", "--output", "samples.png", code=2)
    versions = project("history")["versions"]
    assert len(versions) == 1 and versions[0]["revision"] == rev
    # Pending writes never become selected revisions.
    tree = Path("私有")
    (tree / "ledger" / ".pixelweave.tmp.orphan").write_text("stopped")
    (tree / "objects" / ("0" * 64)).write_text("uncommitted")
    assert project("show")["revision"] == rev
    (tree / "objects" / digest).write_bytes(b"stale")
    assert project("restore", "--original", "--output", "bad.png", code=3)["reason"] == "STALE_INPUT"
    assert not Path("bad.png").exists()
    event = tree / "ledger" / "000000000001.json"
    event.rename("gap.json")
    project("show", code=3)
    Path("gap.json").rename(event)
    value = json.loads(event.read_bytes())
    value["body"]["name"] = "tampered"
    event.write_text(json.dumps(value))
    project("show", code=3)
    svgz = gzip.compress(b'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1">'
                         b'<rect width="1" height="1" fill="#fff"/></svg>', mtime=582)
    Path("source.svgz").write_bytes(svgz)
    project("import", "source.svgz", folder="vector")
    project("restore", "--output", "vector.png", folder="vector")
    assert decode("vector.png") == [[(255, 255, 255, 255), (0, 0, 0, 0)]]
    project("restore", "--original", "--output", "back.svgz", folder="vector")
    assert Path("back.svgz").read_bytes() == svgz
    packed = project("pack", "--output", "vector.pwproject", folder="vector")
    replacement = project("unpack", "vector.pwproject", folder="host")
    assert replacement["archiveSeal"] == packed["archiveSeal"]
    project("restore", "--original", "--output", "original.svgz", folder="host")
    assert Path("original.svgz").read_bytes() == svgz
    project("unpack", "vector.pwproject", folder="host", code=2)
    archive = Path("vector.pwproject").read_bytes()
    for data in (archive[:12], archive[:-1], archive + b"tail", archive.replace(svgz, b"a"*len(svgz))):
        Path("bad.pwproject").write_bytes(data)
        project("unpack", "bad.pwproject", folder="broken", code=3)
        assert not Path("broken").exists() and not list(Path().glob(".pixelweave-job-*"))


if __name__ == "__main__":
    with workspace():
        suite()
