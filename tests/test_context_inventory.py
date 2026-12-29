import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "context_inventory.py"
SPEC = importlib.util.spec_from_file_location("context_inventory", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class InventoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.base = Path(self.temporary.name).resolve()
        self.root = self.base / "scan"
        self.root.mkdir()

    def tearDown(self):
        self.temporary.cleanup()

    def git(self, directory, *arguments):
        environment = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        environment.update({
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0",
        })
        return subprocess.check_output(
            ["git", "-c", f"core.hooksPath={os.devnull}", "-c", "commit.gpgsign=false",
             "-c", "tag.gpgsign=false", "-C", str(directory), *arguments],
            text=True, stderr=subprocess.DEVNULL, env=environment,
        ).strip()

    def repository(self, directory):
        directory.mkdir(parents=True, exist_ok=True)
        self.git(directory, "init", "-b", "main")
        self.git(directory, "config", "user.name", "Inventory Test")
        self.git(directory, "config", "user.email", "inventory@example.invalid")
        (directory / "README.md").write_text("仅用于验证的文档\n")
        self.git(directory, "add", "README.md")
        self.git(directory, "commit", "-m", "initial")
        return self.git(directory, "rev-parse", "HEAD")

    @unittest.skipUnless(shutil.which("git"), "需要 git 执行真实仓库行为测试")
    def test_repository_worktree_and_document_fingerprint(self):
        source = self.root / "source"
        head = self.repository(source)
        worktree = self.root / "feature"
        self.git(source, "worktree", "add", "-b", "feature/test", str(worktree))
        nested = source / "nested"
        self.repository(nested)

        result = MODULE.inventory([str(self.root)])
        repos = {item["path"]: item for item in result["repositories"]}
        self.assertEqual(repos[str(source)]["head"], head)
        self.assertEqual(repos[str(worktree)]["head"], head)
        self.assertEqual(repos[str(worktree)]["branch"], "feature/test")
        self.assertEqual(repos[str(worktree)]["git_marker"], "file")
        documents = {item["path"]: item for item in result["documents"]}
        readme = nested / "README.md"
        self.assertEqual(documents[str(readme)]["repository"], str(nested))
        self.assertEqual(documents[str(readme)]["sha256"], hashlib.sha256(readme.read_bytes()).hexdigest())
        self.assertNotIn("仅用于验证的文档", json.dumps(result, ensure_ascii=False))

    def test_deep_directory_alias_keeps_shallow_documents(self):
        policy = self.root / "a/docs/agents/policy.md"
        policy.parent.mkdir(parents=True)
        policy.write_text("fixture")
        (self.root / "z").mkdir()
        (self.root / "z/link").symlink_to(self.root / "a", target_is_directory=True)
        result = MODULE.inventory([str(self.root)], max_depth=3)
        self.assertEqual([item["path"] for item in result["documents"]], [str(policy)])

    def test_file_alias_keeps_entry_role_and_repository(self):
        (self.root / ".git").mkdir()
        shared = self.root / "shared"
        shared.mkdir()
        (shared / ".git").mkdir()
        source = shared / "shared-rules.md"
        source.write_text("fixture")
        (self.root / "AGENTS.md").symlink_to(source)
        (self.root / "README.md").symlink_to(source)
        with patch.object(MODULE.shutil, "which", return_value=None):
            result = MODULE.inventory([str(self.root)])
        documents = {Path(item["path"]).name: item for item in result["documents"]}
        self.assertEqual(set(documents), {"AGENTS.md", "README.md"})
        self.assertEqual(documents["AGENTS.md"]["type"], "agent-instructions")
        self.assertEqual(documents["README.md"]["type"], "readme")
        self.assertEqual(documents["AGENTS.md"]["resolved_path"], str(source))
        self.assertEqual(documents["AGENTS.md"]["repository"], str(self.root))

    def test_exclusions_links_depth_and_missing_root(self):
        for relative in [
            "node_modules/README.md", ".git/README.md", "dist/SKILL.md",
            ".env/README.md", "secrets/README.md", "knowledge/token-notes.md",
            "safe/docs/agents/policy.md", "deep/deeper/README.md",
        ]:
            path = self.root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture")
        outside = self.base / "outside"
        outside.mkdir()
        (outside / "README.md").write_text("outside")
        (self.root / "outside-link").symlink_to(outside, target_is_directory=True)
        (self.root / "node-link").symlink_to(self.root / "node_modules", target_is_directory=True)
        (self.root / "inside-link").symlink_to(self.root / "safe", target_is_directory=True)
        (self.root / "safe" / "loop").symlink_to(self.root, target_is_directory=True)
        missing = self.base / "missing"

        result = MODULE.inventory([str(self.root), str(missing)], max_depth=3)
        paths = {item["path"] for item in result["documents"]}
        self.assertEqual(paths, {
            str(self.root / "safe/docs/agents/policy.md"),
            str(self.root / "deep/deeper/README.md"),
        })
        self.assertFalse(result["roots"][1]["exists"])
        self.assertIn("symlink-outside-root", {item["code"] for item in result["warnings"]})
        shallow = MODULE.inventory([str(self.root)], max_depth=0)
        self.assertEqual(shallow["documents"], [])
        self.assertIn("depth-limit", {item["code"] for item in shallow["warnings"]})

    def test_cli_repeated_roots_produces_one_json_document(self):
        (self.root / "AGENTS.md").write_text("fixture")
        process = subprocess.run(
            [sys.executable, str(SCRIPT), "--root", str(self.root),
             "--root", str(self.base / "missing")],
            capture_output=True, text=True, check=True,
        )
        result = json.loads(process.stdout)
        self.assertEqual(len(result["roots"]), 2)
        self.assertEqual(len(result["documents"]), 1)
        self.assertEqual(process.stderr, "")

    def test_root_symlink_is_not_followed(self):
        (self.root / "README.md").write_text("fixture")
        link = self.base / "root-link"
        link.symlink_to(self.root, target_is_directory=True)
        result = MODULE.inventory([str(link)])
        self.assertEqual(result["documents"], [])
        self.assertIn("root-symlink", {item["code"] for item in result["warnings"]})

    def test_missing_git_keeps_repository_and_documents(self):
        (self.root / ".git").mkdir()
        (self.root / "README.md").write_text("fixture")
        with patch.object(MODULE.shutil, "which", return_value=None):
            result = MODULE.inventory([str(self.root)])
        self.assertEqual(len(result["repositories"]), 1)
        self.assertIsNone(result["repositories"][0]["head"])
        self.assertIsNone(result["repositories"][0]["branch"])
        self.assertEqual(len(result["documents"]), 1)
        self.assertIn("git-unavailable", {item["code"] for item in result["warnings"]})

    def test_file_replaced_by_symlink_before_open_is_not_read(self):
        document = self.root / "AGENTS.md"
        document.write_text("fixture")
        outside = self.base / "outside.md"
        outside.write_text("outside fixture")
        original_open = os.open

        def replace_then_open(path, flags, *args, **kwargs):
            if Path(path) == document:
                document.unlink()
                document.symlink_to(outside)
            return original_open(path, flags, *args, **kwargs)

        with patch.object(MODULE.os, "open", side_effect=replace_then_open):
            result = MODULE.inventory([str(self.root)])
        self.assertEqual(result["documents"], [])
        self.assertIn("path-unreadable", {item["code"] for item in result["warnings"]})

    def test_permission_failure_keeps_other_results(self):
        blocked = self.root / "blocked"
        blocked.mkdir()
        (blocked / "README.md").write_text("unavailable")
        (self.root / "AGENTS.md").write_text("available")
        blocked.chmod(0)
        try:
            try:
                list(blocked.iterdir())
            except PermissionError:
                pass
            else:
                self.skipTest("当前用户可绕过目录权限")
            result = MODULE.inventory([str(self.root)])
            self.assertEqual([item["path"] for item in result["documents"]], [str(self.root / "AGENTS.md")])
            self.assertIn("directory-unreadable", {item["code"] for item in result["warnings"]})
        finally:
            blocked.chmod(0o700)


if __name__ == "__main__":
    unittest.main()
