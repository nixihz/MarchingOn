#!/usr/bin/env python3
"""生成只读上下文清单，不输出文档正文。"""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys


DEFAULT_ROOTS = (
    "/path/to/workspace",
    "/path/to/org/codetree",
    "/path/to/acme/public/infra/refactor/conduit",
)
EXCLUDED_DIRECTORIES = {
    ".git", "node_modules", "target", "dist", "build", "bin",
    "cache", "caches", ".cache", "__pycache__", ".pytest_cache",
    ".mypy_cache", ".ruff_cache", ".venv", "venv", "env", ".env",
    ".next", ".nuxt", ".idea", ".local", ".apps-local",
}
SENSITIVE_NAME = re.compile(
    r"(^|[._-])env($|[._-])|secret|credential|password|passwd|token|"
    r"private.?key|kubeconfig|(^|[._-])id_(rsa|dsa|ecdsa|ed25519)"
)
SENSITIVE_SUFFIXES = {".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".keystore"}
DOCUMENT_SUFFIXES = {".md", ".mdx", ".rst", ".txt", ".yaml", ".yml"}
NAMED_DOCUMENTS = {
    "agents.md": "agent-instructions",
    "glossary.md": "glossary",
    "context-map.md": "context-map",
    "context.md": "context-map",
    "spec.md": "specification",
    "design.md": "design",
    "skill.md": "skill",
    "taskfile.yml": "task-catalog",
    "taskfile.yaml": "task-catalog",
}


def timestamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat().replace("+00:00", "Z")


def within(path, root):
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def excluded(name):
    lower = name.lower()
    return (
        lower in EXCLUDED_DIRECTORIES
        or bool(SENSITIVE_NAME.search(lower))
        or Path(lower).suffix in SENSITIVE_SUFFIXES
    )


def document_type(path, root):
    lower = path.name.lower()
    if lower in NAMED_DOCUMENTS:
        return NAMED_DOCUMENTS[lower]
    if lower == "readme" or lower.startswith("readme."):
        return "readme" if not path.suffix or path.suffix.lower() in DOCUMENT_SUFFIXES else None
    parts = tuple(part.lower() for part in path.relative_to(root).parts)
    if path.suffix.lower() not in DOCUMENT_SUFFIXES:
        return None
    if any(parts[index:index + 2] == ("docs", "agents") for index in range(len(parts) - 1)):
        return "agent-policy"
    if any(parts[index:index + 2] == ("docs", "adr") for index in range(len(parts) - 1)):
        return "architecture-decision"
    if "knowledge" in parts[:-1] or root.name.lower() == "knowledge":
        return "knowledge-document"
    return None


def inventory(roots, max_depth=7):
    result = {
        "schema_version": "1.0",
        "generated_at": timestamp(datetime.now(timezone.utc).timestamp()),
        "discovery_status": "evidence-candidates",
        "max_depth": max_depth,
        "roots": [],
        "repositories": [],
        "documents": [],
        "warnings": [],
    }
    repositories = {}
    documents = {}
    git = shutil.which("git")

    def warn(code, path, message):
        result["warnings"].append({"code": code, "path": str(path), "message": message})

    def git_value(directory, arguments):
        if git is None:
            return None
        # 避免调用者的 Git 环境变量把查询重定向到另一个仓库。
        environment = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        environment.update({
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
        })
        try:
            process = subprocess.run(
                [git, "-C", str(directory), "rev-parse", *arguments],
                capture_output=True, text=True, timeout=5, env=environment, check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            warn("git-query-failed", directory, f"Git 只读查询失败：{type(error).__name__}")
            return None
        if process.returncode:
            # stderr 可能包含本地配置内容，因此只记录退出码。
            warn("git-query-failed", directory, f"Git 只读查询退出码：{process.returncode}")
            return None
        return process.stdout.strip() or None

    if git is None:
        warn("git-unavailable", "", "未找到 git；仓库仍会登记，提交与分支为空。")

    for requested_root in roots:
        root_path = Path(requested_root).expanduser().absolute()
        root_record = {"path": str(root_path), "exists": False, "is_directory": False}
        result["roots"].append(root_record)
        try:
            if root_path.is_symlink():
                root_record.update({"exists": True, "is_symlink": True})
                warn("root-symlink", root_path, "扫描根本身是符号链接，已跳过；请显式指定目标目录。")
                continue
            root = root_path.resolve(strict=True)
            root_stat = root.stat()
            root_record.update({
                "exists": True,
                "is_directory": stat.S_ISDIR(root_stat.st_mode),
                "resolved_path": str(root),
            })
        except FileNotFoundError:
            warn("root-missing", root_path, "根目录不存在。")
            continue
        except (OSError, RuntimeError) as error:
            root_record["exists"] = None
            warn("root-unavailable", root_path, f"无法读取根目录：{type(error).__name__}")
            continue
        if not root_record["is_directory"]:
            warn("root-not-directory", root, "指定根路径不是目录。")
            continue

        visited = set()
        pending = [root]
        while pending:
            directory = pending.pop()
            if directory in visited:
                continue
            visited.add(directory)
            try:
                entries = sorted(directory.iterdir(), key=lambda item: item.name)
            except OSError as error:
                warn("directory-unreadable", directory, f"无法枚举目录：{type(error).__name__}")
                continue

            marker = next((entry for entry in entries if entry.name == ".git"), None)
            if marker is not None and str(directory) not in repositories:
                try:
                    marker_mode = marker.lstat().st_mode
                    if stat.S_ISLNK(marker_mode):
                        warn("git-marker-symlink", marker, "未查询使用符号链接作为 .git 标记的仓库。")
                    elif stat.S_ISREG(marker_mode) or stat.S_ISDIR(marker_mode):
                        repositories[str(directory)] = {
                            "path": str(directory),
                            "git_marker": "file" if stat.S_ISREG(marker_mode) else "directory",
                            "head": git_value(directory, ["--verify", "HEAD"]),
                            "branch": git_value(directory, ["--abbrev-ref", "HEAD"]),
                        }
                except OSError as error:
                    warn("git-marker-unreadable", marker, f"无法读取 Git 标记：{type(error).__name__}")

            for entry in entries:
                if excluded(entry.name):
                    continue
                try:
                    candidate = entry
                    expected = entry.lstat()
                    if stat.S_ISLNK(expected.st_mode):
                        candidate = entry.resolve(strict=True)
                        if not within(candidate, root):
                            warn("symlink-outside-root", entry, "符号链接目标位于当前扫描根目录之外，已跳过。")
                            continue
                        if any(excluded(part) for part in candidate.relative_to(root).parts):
                            continue
                        expected = candidate.lstat()
                    if stat.S_ISDIR(expected.st_mode):
                        # 使用真实目录深度，避免深层别名抢先访问后截断浅层目录。
                        if len(candidate.relative_to(root).parts) <= max_depth:
                            pending.append(candidate)
                        else:
                            warn("depth-limit", entry, "已达到目录深度上限，未继续扫描。")
                        continue
                    if not stat.S_ISREG(expected.st_mode):
                        continue
                    kind = document_type(entry, root)
                    if kind is None or str(entry) in documents:
                        continue
                    digest = hashlib.sha256()
                    # 拒绝最终路径被换成链接或特殊文件，避免竞态导致越界读取或阻塞。
                    descriptor = os.open(candidate, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    with os.fdopen(descriptor, "rb") as stream:
                        before = os.fstat(stream.fileno())
                        if not stat.S_ISREG(before.st_mode) or (
                            before.st_dev, before.st_ino
                        ) != (expected.st_dev, expected.st_ino):
                            warn("document-changed", entry, "文档在打开前被替换，已跳过。")
                            continue
                        # 分块计算指纹，避免把大型文档加载到内存或输出正文。
                        for block in iter(lambda: stream.read(65536), b""):
                            digest.update(block)
                        after = os.fstat(stream.fileno())
                    if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                        after.st_size, after.st_mtime_ns, after.st_ctime_ns
                    ):
                        warn("document-changed", entry, "文档在计算指纹时发生变化，已跳过。")
                        continue
                    documents[str(entry)] = {
                        "path": str(entry),
                        "resolved_path": str(candidate),
                        "type": kind,
                        "size": after.st_size,
                        "mtime": timestamp(after.st_mtime),
                        "sha256": digest.hexdigest(),
                        "repository": None,
                    }
                except (OSError, RuntimeError) as error:
                    warn("path-unreadable", entry, f"无法读取路径：{type(error).__name__}")

    ordered_repositories = sorted(repositories, key=lambda path: len(Path(path).parts), reverse=True)
    for document in documents.values():
        for repository in ordered_repositories:
            if within(Path(document["path"]), Path(repository)):
                document["repository"] = repository
                break
    result["repositories"] = [repositories[key] for key in sorted(repositories)]
    result["documents"] = [documents[key] for key in sorted(documents)]
    result["warnings"].sort(key=lambda item: (item["path"], item["code"]))
    return result


def main():
    parser = argparse.ArgumentParser(description="只读扫描仓库版本与上下文文档元数据，输出 JSON。")
    parser.add_argument("--root", action="append", help="扫描根目录，可重复；省略时扫描三个约定目录。")
    parser.add_argument("--max-depth", type=int, default=7, help="目录扫描深度，根目录为 0，默认 7。")
    args = parser.parse_args()
    if args.max_depth < 0 or args.max_depth > 32:
        parser.error("--max-depth 必须在 0 到 32 之间")
    result = inventory(args.root or DEFAULT_ROOTS, args.max_depth)
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
