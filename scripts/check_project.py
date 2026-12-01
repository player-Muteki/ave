#!/usr/bin/env python3
"""Validate project documentation, team data, links, and generated SVGs."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
MARKDOWN_LINK = re.compile(r"(?<!!)\[[^]]*\]\(([^)]+)\)|!\[[^]]*\]\(([^)]+)\)")
VALID_STATUSES = {"planned", "in_progress", "blocked", "done"}


def fail(errors: list[str], message: str) -> None:
    errors.append(message)


def markdown_files() -> list[Path]:
    files = [ROOT / name for name in (
        "README.md", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "ROADMAP.md",
        "demo.md", "findings.md", "task_plan.md", "progress.md",
    )]
    files.extend((ROOT / "demo").glob("**/*.md"))
    files.extend((ROOT / "docs").glob("**/*.md"))
    return sorted({path for path in files if path.exists()})


def check_markdown(path: Path, errors: list[str]) -> None:
    content = path.read_text(encoding="utf-8")
    if content.count("```") % 2:
        fail(errors, f"{path.relative_to(ROOT)}: 代码围栏未成对")
    for match in MARKDOWN_LINK.finditer(content):
        target = (match.group(1) or match.group(2)).strip()
        if target.startswith("<") and target.endswith(">"):
            target = target[1:-1]
        target = target.split(" ", 1)[0]
        if not target or target.startswith(("#", "http://", "https://", "mailto:", "data:")):
            continue
        local = unquote(target.split("#", 1)[0])
        resolved = (path.parent / local).resolve()
        try:
            resolved.relative_to(ROOT)
        except ValueError:
            fail(errors, f"{path.relative_to(ROOT)}: 链接越出仓库 {target}")
            continue
        if not resolved.exists():
            fail(errors, f"{path.relative_to(ROOT)}: 死链 {target}")


def check_svg(path: Path, errors: list[str]) -> None:
    try:
        root = ET.parse(path).getroot()
    except (ET.ParseError, OSError) as error:
        fail(errors, f"{path.name}: SVG 无法解析：{error}")
        return
    if not root.tag.endswith("svg") or "viewBox" not in root.attrib:
        fail(errors, f"{path.name}: 缺少 svg/viewBox")
    for element in root.iter():
        name = element.tag.rsplit("}", 1)[-1]
        if name in {"script", "foreignObject", "animate", "set"}:
            fail(errors, f"{path.name}: 禁止动态/脚本元素 {name}")
        for key, value in element.attrib.items():
            if key.rsplit("}", 1)[-1] == "href" and not value.startswith("#"):
                fail(errors, f"{path.name}: 禁止外部资源 {value}")


def check_team(errors: list[str]) -> None:
    data = json.loads((ROOT / "research" / "team.json").read_text(encoding="utf-8"))
    members = data.get("members", [])
    workstreams = data.get("workstreams", [])
    member_ids = [member["id"] for member in members]
    if len(member_ids) != len(set(member_ids)):
        fail(errors, "team.json: member id 重复")
    known = set(member_ids)
    stream_ids = [item["id"] for item in workstreams]
    if len(stream_ids) != len(set(stream_ids)):
        fail(errors, "team.json: workstream id 重复")
    for item in workstreams:
        if item.get("status") not in VALID_STATUSES:
            fail(errors, f"team.json: {item.get('id')} 状态非法")
        if not item.get("owners") or not set(item.get("owners", [])) <= known:
            fail(errors, f"team.json: {item.get('id')} owners 缺失或未知")
        evidence_value = item.get("evidence", "").strip()
        if item.get("status") == "done" and not evidence_value:
            fail(errors, f"team.json: {item['id']} 已完成但缺少证据")
        for evidence in evidence_value.split(";"):
            evidence = evidence.strip()
            if evidence and not (ROOT / evidence).exists():
                fail(errors, f"team.json: {item['id']} 证据不存在 {evidence}")


def check_division_contents(errors: list[str]) -> None:
    """Every member and every workstream in team.json must appear in DIVISION.svg.

    This used to regenerate the graphic and compare it byte for byte, which tied
    `check_project` to HEAD: the SVG embeds the head tree hash and the counters, so
    *any* commit made it stale and every feature commit had to carry a
    three-line `chore(stats): refresh division`. Half of the last 104 commits were
    exactly that. The graphic is a dated snapshot (it says so in its own label) and
    `.github/workflows/stats-refresh.yml` regenerates it on a schedule, so what is
    checked here is the part that would be a real defect: the graphic was produced
    from this team.json — same members, same workstreams — rather than hand-edited
    or forgotten when the roster changed.

    `scripts/update_division.py --check` still exists and still fails on any
    difference; the stats workflow runs it right after generating.
    """
    path = ROOT / "DIVISION.svg"
    team = ROOT / "research" / "team.json"
    if not path.exists() or not team.exists():
        return
    try:
        data = json.loads(team.read_text(encoding="utf-8"))
        svg = path.read_text(encoding="utf-8")
    except (json.JSONDecodeError, OSError) as error:
        fail(errors, f"DIVISION.svg / team.json 无法读取：{error}")
        return
    workstreams = data.get("workstreams", [])
    for member in data.get("members", []):
        if member.get("name") and member["name"] not in svg:
            fail(errors, f"DIVISION.svg: 缺少成员 {member['name']}（先跑 update_division.py）")
            continue
        # The per-member progress line is the graphic's only derived number, and the
        # one a roster change can silently invalidate: same formula as
        # `update_division.member_progress`, so the two cannot read differently.
        assigned = [item for item in workstreams if member.get("id") in item.get("owners", [])]
        done = sum(item.get("status") == "done" for item in assigned)
        progress = round(100 * done / len(assigned)) if assigned else 0
        line = f"{progress}%（{done}/{len(assigned)} 项）"
        if line not in svg:
            fail(errors, f"DIVISION.svg: {member['name']} 的进度不是 {line}（先跑 update_division.py）")


def main() -> int:
    errors: list[str] = []
    for document in markdown_files():
        check_markdown(document, errors)
    for name in ("ARCHITECTURE.svg", "DIVISION.svg"):
        path = ROOT / name
        if path.exists():
            check_svg(path, errors)
        else:
            fail(errors, f"缺少 {name}")
    check_team(errors)
    # `packages/contracts/src/v1.schema.json` is generated from the zod contract.
    # The generator refuses to be a no-op when the bundle is stale, and CI runs it
    # that way — so running it here too keeps a field that was added to `v1.ts`
    # without regenerating the bundle from passing every local gate.
    node = shutil.which("node")
    schema_generator = ROOT / "packages" / "contracts" / "scripts" / "generate-schema.mjs"
    if node and schema_generator.exists():
        res = subprocess.run(
            [node, str(schema_generator)],
            cwd=ROOT,
            check=False,
            capture_output=True,
            text=True,
        )
        if res.returncode:
            fail(errors, res.stderr.strip() or res.stdout.strip())
    for gate_name in ("check_native_rpc_surface.py", "check_native_boundaries.py"):
        gate_script = ROOT / "scripts" / gate_name
        if gate_script.exists():
            res = subprocess.run(
                [sys.executable, str(gate_script)],
                cwd=ROOT,
                check=False,
                capture_output=True,
                text=True,
            )
            if res.returncode:
                fail(errors, res.stdout.strip() or res.stderr.strip())
    check_division_contents(errors)
    if errors:
        print("项目校验失败：", file=sys.stderr)
        for error in errors:
            print(f"- {error}", file=sys.stderr)
        return 1
    print(f"项目校验通过：{len(markdown_files())} 份 Markdown、2 份 SVG、团队数据与链接一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
