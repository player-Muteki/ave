"""Recover a pair after killing its writer, with and without previous files."""
from pathlib import Path
import subprocess
import sys

from workdir import workspace

EXE, CRASH = (Path(arg).resolve() for arg in sys.argv[1:3])


def run(command, expected):
    p = subprocess.run(command, text=True, capture_output=True, timeout=15)
    assert p.returncode == expected, (command, p.stdout, p.stderr)
    return p.stdout


def suite(step, previous):
    main = Path("out.svg")
    side = Path("side/history.svgz")
    side.parent.mkdir()
    if previous:
        main.write_text("old output")
        side.write_text("old side")
    run([CRASH, str(step)], 42 if step < 3 else 3)
    if step < 3:
        assert len(list(Path().glob(".pixelweave-pair-*.journal"))) == 1
        assert main.exists() == (previous or step == 2)
        if step >= 1:
            assert side.read_text() == "new side"
        run([EXE, "recover", main, "--undo-out", "side/unrelated.svgz"], 1)
        if step == 1:
            side.write_text("unrelated")
            run([EXE, "recover", main, "--undo-out", side], 1)
            assert side.read_text() == "unrelated"
            side.write_text("new side")
        status = run([EXE, "recover", main, "--undo-out", side], 0)
        assert ("committed" if step == 2 else "rolled-back") in status
    if step == 2:
        assert main.read_text() == "new output" and side.read_text() == "new side"
    elif previous:
        assert main.read_text() == "old output" and side.read_text() == "old side"
    else:
        assert not main.exists() and not side.exists()
    assert not list(Path().rglob(".pixelweave*"))


for previous in (True, False):
    for step in range(4):
        with workspace():
            suite(step, previous)
