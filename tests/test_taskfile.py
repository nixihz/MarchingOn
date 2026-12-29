import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


REPOSITORY = Path(__file__).resolve().parents[1]


class TaskfileTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.task_binary = shutil.which("task")
        if not cls.task_binary:
            raise RuntimeError("Task 调度测试需要真实 task 命令；缺失不能计为测试通过。")
        if not shutil.which("node"):
            raise RuntimeError("Task 调度测试需要 Node.js 24 或更新版本。")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="marchingon-task-")
        self.base = Path(self.temporary.name).resolve()
        self.root = self.base / "含 空格的工程"
        self.app = self.root / "apps" / "workbench"
        self.nested = self.app / "src" / "组件"
        self.nested.mkdir(parents=True)
        (self.root / "tools").mkdir()
        (self.root / "tests").mkdir()
        shutil.copyfile(REPOSITORY / "Taskfile.yml", self.root / "Taskfile.yml")
        shutil.copyfile(REPOSITORY / "tools" / "context_inventory.py", self.root / "tools" / "context_inventory.py")
        for relative in ("typescript/bin/tsc", "vite/bin/vite.js", "eslint/bin/eslint.js"):
            target = self.app / "node_modules" / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("仅用于 Task 前置条件的临时文件\n")
        self.log = self.base / "calls.jsonl"
        self.bin = self.base / "bin"
        self.bin.mkdir()
        # 替身只记录本轮调度；清单和静态构建保留真实执行以检查路径与产物。
        runner = f"""#!{sys.executable}
import json, os, pathlib, sys
program = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ["TASKFILE_TEST_LOG"], "a") as stream:
    record = {{"program": program, "args": args, "cwd": os.getcwd()}}
    if os.environ.get("TASKFILE_TEST_CAPTURE_PROFILE"):
        record["environment"] = {{key: os.environ.get(key) for key in ["MARCHINGON_REHEARSAL", "MARCHINGON_PORT"]}}
    if program == "pnpm" and args[:3] == ["exec", "node", "--test"]:
        record["workspaceDist"] = os.environ.get("MARCHINGON_WORKSPACE_DIST")
    stream.write(json.dumps(record) + "\\n")
if program == "pnpm" and args == ["--version"]:
    print(os.environ.get("TASKFILE_TEST_PNPM_VERSION", "10.20.0"))
    sys.exit(0)
if program == "python3" and args[:2] == ["-m", "unittest"]:
    action = "tools-test"
elif program == "pnpm" and args[:3] == ["exec", "node", "--test"]:
    action = "workspace-browser-test"
elif program == "npm" and args[:1] == ["run"]:
    action = args[1]
else:
    action = args[0] if args else ""
if action == os.environ.get("TASKFILE_TEST_FAIL"):
    sys.exit(23)
if program == "pnpm" and args == ["build"]:
    pathlib.Path("dist").mkdir(exist_ok=True)
    pathlib.Path("dist/index.html").write_text("本次构建产生的产物")
if program == "python3" and args and (args[0].endswith("context_inventory.py") or args[0] == "build.py"):
    os.execv(sys.executable, [sys.executable, *args])
"""
        for name in ("pnpm", "npm", "python3"):
            path = self.bin / name
            path.write_text(runner)
            path.chmod(0o755)
        # 端口检查的真实行为另行验收；此处避免测试触及既有服务。
        (self.root / "tools" / "check-workbench-ports.mjs").write_text(
            "import {appendFileSync} from 'node:fs';\n"
            "appendFileSync(process.env.TASKFILE_TEST_LOG, JSON.stringify({program:'port-check',"
            "args:process.argv.slice(2),cwd:process.cwd(),"
            "...(process.env.TASKFILE_TEST_CAPTURE_PROFILE?{environment:{MARCHINGON_REHEARSAL:process.env.MARCHINGON_REHEARSAL,MARCHINGON_PORT:process.env.MARCHINGON_PORT}}:{})})+'\\n');\n"
            "if(process.env.TASKFILE_TEST_GUARD_FAIL) process.exit(17);\n"
        )
        (self.root / "tools" / "stop-workbench.mjs").write_text(
            "import {appendFileSync} from 'node:fs';\n"
            "appendFileSync(process.env.TASKFILE_TEST_LOG, JSON.stringify({program:'workbench-stop',"
            "args:process.argv.slice(2),cwd:process.cwd()})+'\\n');\n"
            "if(process.env.TASKFILE_TEST_STOP_FAIL) process.exit(18);\n"
        )
        self.environment = {
            key: value for key, value in os.environ.items()
            if not key.startswith("TASK_") and key not in ("SITE_PORT", "ROOT_DIR", "CLI_ARGS", "MARCHINGON_REHEARSAL", "MARCHINGON_PORT")
        }
        self.environment.update({
            "PATH": str(self.bin) + os.pathsep + os.environ.get("PATH", ""),
            "TASKFILE_TEST_LOG": str(self.log),
            "NO_COLOR": "1",
        })

    def tearDown(self):
        self.temporary.cleanup()

    def run_task(self, *arguments, environment=None, success=True):
        result = subprocess.run(
            [self.task_binary, *arguments], cwd=self.nested,
            env={**self.environment, **(environment or {})},
            text=True, capture_output=True, timeout=30,
        )
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def actions(self):
        return [
            (entry["program"], entry["args"])
            for entry in self.calls()
            if entry["args"] != ["--version"]
        ]

    def reset_observations(self):
        self.log.unlink(missing_ok=True)
        shutil.rmtree(self.app / "dist", ignore_errors=True)

    def site(self):
        target = self.root / "sites" / "marchingon-builder-map"
        target.mkdir(parents=True)
        shutil.copyfile(REPOSITORY / "sites/marchingon-builder-map/build.py", target / "build.py")
        shutil.copytree(REPOSITORY / "sites/marchingon-builder-map/src", target / "src")
        return target

    def test_default_only_lists_tasks_from_nested_directory(self):
        result = self.run_task()
        self.assertIn("site:build", result.stdout + result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertFalse((self.app / "dist").exists())
        self.assertFalse((self.app / ".local").exists())

    def test_check_runs_quality_gates_before_tests_and_build_and_stops_after_failure(self):
        self.run_task("check", environment={"MARCHINGON_WORKSPACE_DIST": str(self.base / "旧 构建")})
        self.assertEqual(self.actions(), [
            ("pnpm", ["lint"]),
            ("pnpm", ["check:architecture"]),
            ("pnpm", ["check:verification"]),
            ("python3", ["-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py", "-v"]),
            ("pnpm", ["test"]),
            ("pnpm", ["exec", "node", "--test", "tests/browser/workspace-navigation.test.mjs"]),
            ("pnpm", ["build"]),
        ])
        self.assertEqual([entry["cwd"] for entry in self.calls() if entry["args"] != ["--version"]],
                         [str(self.app)] * 3 + [str(self.root)] + [str(self.app)] * 3)
        self.assertEqual([entry["workspaceDist"] for entry in self.calls() if "workspaceDist" in entry], [""])
        self.assertEqual((self.app / "dist/index.html").read_text(), "本次构建产生的产物")
        for failure, expected_count in (("lint", 1), ("check:architecture", 2), ("check:verification", 3),
                                        ("tools-test", 4), ("test", 5), ("workspace-browser-test", 6)):
            with self.subTest(failure=failure):
                self.reset_observations()
                self.run_task("check", environment={"TASKFILE_TEST_FAIL": failure}, success=False)
                self.assertEqual(len(self.actions()), expected_count)
                self.assertFalse((self.app / "dist").exists())

    def test_build_only_builds_and_missing_dependencies_keep_prior_artifact(self):
        self.run_task("build")
        self.assertEqual(self.actions(), [("pnpm", ["build"])])
        artifact = self.app / "dist/index.html"
        previous = artifact.read_bytes()
        self.log.unlink()
        (self.app / "node_modules/vite/bin/vite.js").unlink()
        self.run_task("build", success=False)
        self.assertEqual(self.actions(), [])
        self.assertEqual(artifact.read_bytes(), previous)

    def test_isolated_loop_forwards_arguments_and_propagates_failure_without_build(self):
        self.run_task("verification:loop", "--", "--output", "/tmp/isolated-loop-report")
        self.assertEqual(self.actions(), [
            ("pnpm", ["verify:engineering-loop", "--output", "/tmp/isolated-loop-report"]),
        ])
        self.assertEqual(self.calls()[-1]["cwd"], str(self.app))
        self.assertFalse((self.app / "dist").exists())
        self.reset_observations()
        self.run_task("verification:loop", environment={"TASKFILE_TEST_FAIL": "verify:engineering-loop"}, success=False)
        self.assertEqual(self.actions(), [("pnpm", ["verify:engineering-loop"])])
        self.assertFalse((self.app / ".local").exists())

    def test_codex_skill_rehearsal_dispatches_explicitly_and_propagates_failure(self):
        self.run_task("verification:codex-skill")
        self.assertEqual(self.actions(), [("pnpm", ["verify:codex-skill"])])
        self.assertEqual(self.calls()[-1]["cwd"], str(self.app))
        self.reset_observations()
        self.run_task("verification:codex-skill", environment={"TASKFILE_TEST_FAIL": "verify:codex-skill"}, success=False)
        self.assertEqual(self.actions(), [("pnpm", ["verify:codex-skill"])])
        self.assertFalse((self.app / "dist").exists())
        self.assertFalse((self.app / ".local").exists())

    def test_start_without_build_never_invokes_tools_or_changes_database(self):
        database = self.app / ".local/workbench.sqlite"
        database.parent.mkdir()
        database.write_bytes(b"existing database bytes")
        for task in ("start", "run"):
            with self.subTest(task=task):
                self.run_task(task, success=False)
                self.assertEqual(self.calls(), [])
                self.assertEqual(database.read_bytes(), b"existing database bytes")
                self.assertFalse((self.app / "dist").exists())

    def test_context_arguments_use_repository_root_and_stdout_is_json(self):
        selected = self.root / "资料 空间"
        selected.mkdir()
        (selected / "README.md").write_text("正文不应出现在清单输出中")
        result = self.run_task("context:inventory", "--", "--root", "资料 空间", "--max-depth", "0")
        manifest = json.loads(result.stdout)
        self.assertEqual(manifest["roots"][0]["path"], str(selected))
        self.assertEqual(manifest["max_depth"], 0)
        self.assertEqual(manifest["documents"][0]["path"], str(selected / "README.md"))
        self.assertNotIn("正文不应出现在清单输出中", result.stdout)
        self.assertEqual(self.actions(), [
            ("python3", ["tools/context_inventory.py", "--root", "资料 空间", "--max-depth", "0"]),
        ])
        self.assertEqual(self.calls()[0]["cwd"], str(self.root))

    def test_working_directory_cannot_be_redirected_by_root_dir_variable(self):
        other = self.base / "另一份工程"
        (other / "apps/workbench").mkdir(parents=True)
        for name in ("typescript/bin/tsc", "vite/bin/vite.js"):
            target = other / "apps/workbench/node_modules" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("另一个副本的依赖")
        self.run_task("build", f"ROOT_DIR={other}", environment={"ROOT_DIR": str(other)})
        self.assertFalse((other / "apps/workbench/dist").exists())
        self.assertEqual((self.app / "dist/index.html").read_text(), "本次构建产生的产物")

    def test_site_build_preserves_original_map_and_missing_map_stops_before_write(self):
        site = self.site()
        original = (site / "src/builder-map.html").read_bytes()
        self.assertFalse((site / "dist").exists())
        self.run_task("site:build")
        self.assertEqual(self.actions(), [("python3", ["build.py"])])
        self.assertEqual(self.calls()[0]["cwd"], str(site))
        self.assertEqual((site / "dist/builder-map.html").read_bytes(), original)
        for name in ("index.html", "roles.html", "mvp.html", "build-plan.html", "blueprint.html", "six-stages.html"):
            page = (site / "dist" / name).read_text()
            self.assertIn('sandbox="allow-scripts"', page)
            self.assertIn("Content-Security-Policy", page)
        artifacts = {path.name: path.read_bytes() for path in (site / "dist").glob("*.html")}
        self.log.unlink()
        (site / "src/builder-map.html").unlink()
        self.run_task("site:build", success=False)
        self.assertEqual(self.calls(), [])
        for name, content in artifacts.items():
            self.assertEqual((site / "dist" / name).read_bytes(), content)

    def test_site_preview_port_precedence_without_starting_server(self):
        site = self.site()
        (site / "dist").mkdir()
        (site / "dist/index.html").write_text("已有首页")
        (site / "dist/six-stages.html").write_text("已有路线图")
        for arguments, environment, port in (
            ([], {}, "4177"),
            ([], {"SITE_PORT": "4277"}, "4277"),
            (["SITE_PORT=4377"], {"SITE_PORT": "4277"}, "4377"),
        ):
            with self.subTest(arguments=arguments, environment=environment):
                self.log.unlink(missing_ok=True)
                self.run_task("site:preview", *arguments, environment=environment)
                self.assertEqual(self.actions(), [
                    ("python3", ["-m", "http.server", port, "--bind", "127.0.0.1", "--directory", "dist"]),
                ])
                self.assertEqual(self.calls()[0]["cwd"], str(site))
        self.log.unlink()
        (site / "dist/six-stages.html").unlink()
        self.run_task("site:preview", success=False)
        self.assertEqual(self.calls(), [])

    def test_conduit_initialization_only_runs_explicitly_and_preserves_arguments(self):
        self.run_task("conduit:init")
        self.assertEqual(self.actions(), [
            ("python3", ["apps/workbench/scripts/conduit-stage4-runtime.py", "init"]),
        ])
        self.assertFalse((self.app / ".local/conduit-stage4").exists())
        self.log.unlink()
        self.run_task("conduit:init", "--", "--replace-bindings")
        self.assertEqual(self.actions(), [
            ("python3", ["apps/workbench/scripts/conduit-stage4-runtime.py", "init", "--replace-bindings"]),
        ])
        self.log.unlink()
        self.run_task("setup")
        self.assertEqual(self.actions(), [("pnpm", ["install", "--frozen-lockfile"])])
        self.assertFalse((self.app / "dist").exists())
        self.assertFalse((self.app / ".local").exists())

    def test_stage4_conduit_commands_ignore_the_host_demo_profile(self):
        for command in ("init", "start", "status"):
            with self.subTest(command=command):
                self.log.unlink(missing_ok=True)
                self.run_task(f"conduit:{command}", environment={
                    "MARCHINGON_REHEARSAL": "builder-tool-demo",
                    "TASKFILE_TEST_CAPTURE_PROFILE": "1",
                })
                self.assertEqual(self.actions(), [
                    ("python3", ["apps/workbench/scripts/conduit-stage4-runtime.py", command]),
                ])
                self.assertEqual(self.calls()[0]["environment"]["MARCHINGON_REHEARSAL"], "stage4")

    def test_dev_and_start_dispatch_only_after_guard_without_implicit_conduit_or_build(self):
        for task in ("dev", "start"):
            with self.subTest(task=task):
                self.reset_observations()
                if task == "start":
                    (self.app / "dist").mkdir()
                    (self.app / "dist/index.html").write_text("此前固定构建")
                self.run_task(task)
                actions = self.actions()
                self.assertEqual(actions[-1], ("pnpm", [task]))
                self.assertEqual(len(actions), 2)
                self.assertEqual(actions[0][0], "port-check")
                self.assertFalse((self.app / ".local").exists())
                if task == "start":
                    self.assertEqual((self.app / "dist/index.html").read_text(), "此前固定构建")
                else:
                    self.assertFalse((self.app / "dist").exists())

    def test_guard_failure_prevents_application_start_and_preserves_existing_state(self):
        database = self.app / ".local/workbench.sqlite"
        database.parent.mkdir()
        database.write_bytes(b"unchanged live database")
        (self.app / "dist").mkdir()
        (self.app / "dist/index.html").write_text("已有构建")
        for task in ("dev", "start"):
            with self.subTest(task=task):
                self.log.unlink(missing_ok=True)
                self.run_task(task, environment={"TASKFILE_TEST_GUARD_FAIL": "1"}, success=False)
                self.assertEqual(len(self.actions()), 1)
                self.assertEqual(self.actions()[0][0], "port-check")
                self.assertEqual(database.read_bytes(), b"unchanged live database")
                self.assertEqual((self.app / "dist/index.html").read_text(), "已有构建")

    def test_stop_from_nested_directory_needs_no_build_dependencies_or_pnpm(self):
        shutil.rmtree(self.app / "node_modules")
        database = self.app / ".local/workbench.sqlite"
        database.parent.mkdir()
        database.write_bytes(b"preserved database")
        for fail in ("", "1"):
            with self.subTest(fail=fail):
                self.log.unlink(missing_ok=True)
                self.run_task("stop", environment={
                    "TASKFILE_TEST_PNPM_VERSION": "11.22.0",
                    "TASKFILE_TEST_STOP_FAIL": fail,
                }, success=not fail)
                self.assertEqual(self.calls(), [
                    {"program": "workbench-stop", "args": [], "cwd": str(self.app)},
                ])
                self.assertEqual(database.read_bytes(), b"preserved database")
                self.assertFalse((self.app / "dist").exists())

    def test_incompatible_pnpm_blocks_install_build_and_start_before_side_effects(self):
        database = self.app / ".local/workbench.sqlite"
        database.parent.mkdir()
        database.write_bytes(b"preserved database")
        (self.app / "dist").mkdir()
        artifact = self.app / "dist/index.html"
        artifact.write_bytes(b"preserved artifact")
        for task in ("setup", "build", "dev", "start"):
            with self.subTest(task=task):
                self.log.unlink(missing_ok=True)
                self.run_task(task, environment={"TASKFILE_TEST_PNPM_VERSION": "11.22.0"}, success=False)
                self.assertEqual(self.actions(), [])
                self.assertEqual(self.calls(), [
                    {"program": "pnpm", "args": ["--version"], "cwd": str(self.app)},
                ])
                self.assertEqual(database.read_bytes(), b"preserved database")
                self.assertEqual(artifact.read_bytes(), b"preserved artifact")

    def test_demo_start_requires_profile_and_conduit_runtime_then_fixes_environment(self):
        (self.app / "dist").mkdir()
        (self.app / "dist/index.html").write_text("已有构建")
        self.run_task("tools:demo:start", success=False)
        self.assertEqual(self.calls(), [])
        profile = self.app / ".local/tool-demo/profile.json"
        profile.parent.mkdir(parents=True)
        profile.write_text('{"rootPath":"维护者已登记的独立现场"}')
        before = profile.read_bytes()
        missing_runtime = self.run_task("tools:demo:start", success=False)
        self.assertIn("task tools:demo:conduit:init", missing_runtime.stdout + missing_runtime.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(profile.read_bytes(), before)
        runtime = profile.parent / "conduit/runtime.json"
        self.assertFalse(runtime.exists())
        runtime.parent.mkdir()
        runtime.write_text('{"profile":"builder-tool-demo"}')
        runtime_before = runtime.read_bytes()
        self.run_task("tools:demo:start", environment={
            "MARCHINGON_REHEARSAL": "incorrect-profile",
            "MARCHINGON_PORT": "4140",
            "TASKFILE_TEST_CAPTURE_PROFILE": "1",
        })
        invoked = [entry for entry in self.calls() if entry["args"] != ["--version"]]
        self.assertEqual([(entry["program"], entry["args"]) for entry in invoked],
                         [("port-check", ["start"]), ("pnpm", ["start"])])
        for entry in invoked:
            self.assertEqual(entry["environment"], {
                "MARCHINGON_REHEARSAL": "builder-tool-demo",
                "MARCHINGON_PORT": "4141",
            })
            self.assertEqual(entry["cwd"], str(self.app))
        self.assertEqual(profile.read_bytes(), before)
        self.assertEqual(runtime.read_bytes(), runtime_before)
        self.assertFalse((profile.parent / "workbench.sqlite").exists())
        self.log.unlink()
        self.run_task("tools:demo:start", environment={"TASKFILE_TEST_GUARD_FAIL": "1"}, success=False)
        self.assertEqual(self.actions(), [("port-check", ["start"])])

    def test_demo_conduit_commands_are_explicit_and_do_not_use_ordinary_profile(self):
        profile = self.app / ".local/tool-demo/profile.json"
        profile.parent.mkdir(parents=True)
        profile.write_text('{"rootPath":"维护者已登记的独立现场"}')
        runtime = profile.parent / "conduit/runtime.json"
        runtime.parent.mkdir()
        runtime.write_text('{"profile":"builder-tool-demo"}')
        for command in ("init", "start", "status"):
            with self.subTest(command=command):
                self.log.unlink(missing_ok=True)
                arguments = ["tools:demo:conduit:" + command]
                expected = ["apps/workbench/scripts/conduit-stage4-runtime.py", command]
                if command == "init":
                    arguments += ["--", "--replace-bindings"]
                    expected += ["--replace-bindings"]
                self.run_task(*arguments, environment={
                    "MARCHINGON_REHEARSAL": "incorrect-profile",
                    "TASKFILE_TEST_CAPTURE_PROFILE": "1",
                })
                self.assertEqual(self.actions(), [("python3", expected)])
                self.assertEqual(self.calls()[0]["environment"]["MARCHINGON_REHEARSAL"], "builder-tool-demo")
                self.assertEqual(self.calls()[0]["cwd"], str(self.root))
                self.assertFalse((self.app / ".local/conduit-stage4").exists())
        self.log.unlink()
        runtime.unlink()
        self.run_task("tools:demo:conduit:start", success=False)
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
