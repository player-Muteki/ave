#!/usr/bin/env python3
"""Restore missing, detached Git checkouts or verify the lock without modifying existing trees."""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import unquote
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "research" / "upstream.json"


def git(*args: str, cwd: Path | None = None, timeout: int = 90) -> str:
    result = subprocess.run(
        ["git", "-c", "http.version=HTTP/1.1", *args], cwd=cwd or ROOT,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        capture_output=True, text=True, timeout=timeout,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or f"git {args[0]} failed")
    return result.stdout.strip()


def verify(reference: dict, checkout: Path | None = None) -> str:
    checkout = checkout or ROOT / reference["path"]
    if not (checkout / ".git").is_dir() or checkout.is_symlink():
        raise RuntimeError("缺少独立仓库，请运行 --restore")
    if git("config", "--get", "remote.origin.url", cwd=checkout) != reference["url"]:
        raise RuntimeError("origin 与锁文件不一致")
    if git("rev-parse", "--abbrev-ref", "HEAD", cwd=checkout) != "HEAD":
        raise RuntimeError("需处于 detached HEAD，保留现有分支")
    actual = git("rev-parse", "HEAD", cwd=checkout)
    if actual != reference["commit"]:
        raise RuntimeError(f"HEAD {actual} 与锁定提交不符")
    tag = reference["tag"]
    if tag and git("rev-parse", f"refs/tags/{tag}^{{commit}}", cwd=checkout) != actual:
        raise RuntimeError("标签与提交不一致")
    if git("status", "--porcelain", "--untracked-files=normal", cwd=checkout):
        raise RuntimeError("有本地改动，未触碰")
    return f"{reference['path']}: {tag or '无标签的快照'} {actual[:12]} 已锁定且干净"


def restore(reference: dict) -> str:
    checkout = ROOT / reference["path"]
    if checkout.exists() or checkout.is_symlink():
        return verify(reference)
    if not checkout.resolve().is_relative_to(ROOT) or not re.fullmatch("[0-9a-f]{40}", reference["commit"]):
        raise ValueError("非法路径或提交编号")
    checkout.parent.mkdir(parents=True, exist_ok=True)
    # Failed network operations must not leave an empty repository at the real path.
    with tempfile.TemporaryDirectory(dir=checkout.parent, prefix=".ave-ref-") as tmp:
        work = Path(tmp) / "repo"
        git("init", str(work))
        git("remote", "add", "origin", reference["url"], cwd=work)
        tag = reference["tag"]
        refspec = f"refs/tags/{tag}:refs/tags/{tag}" if tag else reference["commit"]
        git("fetch", "--depth=1", "--no-tags", "origin", refspec, cwd=work, timeout=1200)
        git("checkout", "--detach", reference["commit"], cwd=work, timeout=300)
        message = verify(reference, work)
        work.rename(checkout)
        return message


def remote_read(read: Callable[[], str]) -> str:
    for delay in (1, 2, 3, 4):
        try:
            return read()
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            time.sleep(delay)
    return read()


def stable_tag(repo: str) -> str:
    headers = {"Cache-Control": "no-cache"}
    try:
        api = Request(f"https://api.github.com/repos/{repo}/releases/latest", headers=headers)
        with urlopen(api, timeout=30) as response:
            release = json.load(response)
        if release["draft"] or release["prerelease"]:
            raise RuntimeError("上游返回的发布尚未稳定")
        return release["tag_name"]
    except HTTPError as error:
        if error.code not in (403, 429, 500, 502, 503, 504):
            raise
    except OSError:
        pass

    # GitHub's official release redirect remains available when the public
    # REST quota is exhausted. Keep tag selection separate from Git pin checks.
    base = f"https://github.com/{repo}/releases/"

    def resolve_redirect() -> str:
        request = Request(base + "latest", method="HEAD", headers=headers)
        with urlopen(request, timeout=25) as response:
            return response.geturl()

    location = remote_read(resolve_redirect)
    if not location.startswith(base + "tag/"):
        raise RuntimeError("无法确认此仓库的正式发布页")
    return unquote(location.removeprefix(base + "tag/"))


def check_latest(reference: dict) -> None:
    """Read-only release check. A branch snapshot never counts as a stable release."""
    url, tag = reference["url"], reference["tag"]
    repo = url.removeprefix("https://github.com/").removesuffix(".git")
    refs = ["HEAD", "refs/tags/*"]
    if tag and repo != "FFmpeg/FFmpeg":
        latest = stable_tag(repo)
        if latest != tag:
            raise RuntimeError(f"上游正式版为 {latest}，请复核后显式更新")
        refs = [f"refs/tags/{tag}", f"refs/tags/{tag}^{{}}"]
    lines = remote_read(lambda: git("ls-remote", url, *refs))
    remote = {name: sha for sha, name in (line.split() for line in lines.splitlines())}
    if repo == "FFmpeg/FFmpeg":
        versions = [k.split("/")[-1] for k in remote if re.fullmatch(r"refs/tags/n\d+\.\d+(?:\.\d+)?", k)]
        latest = max(versions, key=lambda version: tuple(map(int, version[1:].split("."))))
        if latest != tag:
            raise RuntimeError(f"FFmpeg 最新稳定标签为 {latest}")
    if not tag and set(remote) != {"HEAD"}:
        raise RuntimeError("上游已有标签，请检查正式发布情况")
    ref = f"refs/tags/{tag}" if tag else "HEAD"
    if remote.get(ref + "^{}", remote.get(ref)) != reference["commit"]:
        raise RuntimeError(f"远端 {ref} 已变化，请复核锁定提交")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restore", action="store_true", help="克隆缺失仓库，不覆盖已有目录")
    parser.add_argument("--latest", action="store_true", help="额外联网核对稳定版本和远端标签")
    parser.add_argument("--only", action="append", help="只处理指定路径，可重复")
    args = parser.parse_args()
    refs = json.loads(CONFIG.read_text(encoding="utf-8"))["references"]
    if args.only:
        if set(args.only) - {r["path"] for r in refs}:
            parser.error("未知参考仓库")
        refs = [r for r in refs if r["path"] in args.only]

    def run(reference: dict) -> bool:
        try:
            if args.latest:
                check_latest(reference)
            print(restore(reference) if args.restore else verify(reference))
            return True
        except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired) as error:
            print(f"{reference['path']}: {error}", file=sys.stderr)
            return False

    with ThreadPoolExecutor(max_workers=4) as pool:
        return int(not all(list(pool.map(run, refs))))


if __name__ == "__main__":
    raise SystemExit(main())
