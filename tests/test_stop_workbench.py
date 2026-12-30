import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import unittest


REPOSITORY = Path(__file__).resolve().parents[1]


class StopWorkbenchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.node = shutil.which("node")
        if not cls.node:
            raise RuntimeError("工作台停止测试需要真实 Node.js 24 或更新版本。")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="marchingon-stop-")
        self.base = Path(self.temporary.name).resolve()
        self.root = self.base / "含 空格的工程"
        self.app = self.root / "apps" / "workbench"
        self.app.mkdir(parents=True)
        (self.root / "tools").mkdir()
        shutil.copyfile(REPOSITORY / "tools/stop-workbench.mjs", self.root / "tools/stop-workbench.mjs")
        self.processes = []
        self.streams = []

    def tearDown(self):
        # 开发入口异常退出时也可能留下子进程，因此只回收测试亲自创建的进程组。
        for process in reversed(self.processes):
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)
        for stream in self.streams:
            stream.close()
        self.temporary.cleanup()

    def fixture(self, app, relative="server/index.mjs", name="api"):
        app.mkdir(parents=True, exist_ok=True)
        (app / "package.json").write_text('{"type":"module"}\n')
        script = app / relative
        script.parent.mkdir(parents=True, exist_ok=True)
        script.write_text(
            "import {createServer} from 'node:net';\n"
            "import {writeFileSync, appendFileSync} from 'node:fs';\n"
            f"const name = {json.dumps(name)};\n"
            "const server = createServer(socket => socket.end());\n"
            "server.listen(0, '127.0.0.1', () => {\n"
            "  appendFileSync(`${name}.starts`, `${process.pid}\\n`);\n"
            "  writeFileSync(`${name}.ready`, JSON.stringify({pid:process.pid, ppid:process.ppid, port:server.address().port}));\n"
            "});\n"
            "process.on('SIGTERM', () => {\n"
            "  setTimeout(() => server.close(() => {\n"
            "    writeFileSync(`${name}.stopped`, 'graceful');\n"
            "    process.exit(0);\n"
            "  }), 100);\n"
            "});\n"
        )
        return script

    def launch(self, app, *arguments):
        stream = tempfile.TemporaryFile(mode="w+")
        self.streams.append(stream)
        process = subprocess.Popen(
            [self.node, *arguments], cwd=app, stdout=stream, stderr=stream,
            start_new_session=True,
        )
        self.processes.append(process)
        return process

    def wait_ready(self, app, name):
        target = app / f"{name}.ready"
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if target.exists():
                try:
                    return json.loads(target.read_text())
                except json.JSONDecodeError:
                    pass
            if any(process.poll() is not None for process in self.processes):
                break
            time.sleep(0.05)
        output = []
        for stream in self.streams:
            stream.seek(0)
            output.append(stream.read())
        self.fail(f"测试服务 {name} 没有启动：{output}")

    def stop(self):
        nested = self.app / "src" / "组件"
        nested.mkdir(parents=True, exist_ok=True)
        result = subprocess.run(
            [self.node, str(self.root / "tools/stop-workbench.mjs")],
            cwd=nested, text=True, capture_output=True, timeout=25,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def assert_port_closed(self, port):
        with socket.socket() as connection:
            connection.settimeout(1)
            self.assertNotEqual(connection.connect_ex(("127.0.0.1", port)), 0)

    def test_stop_closes_only_this_workbench_and_can_be_repeated(self):
        self.fixture(self.app)
        self.fixture(self.app, "unrelated.mjs", "unrelated")
        foreign = self.base / "其他工程" / "apps" / "workbench"
        self.fixture(foreign)
        target = self.launch(self.app, "server/index.mjs")
        unrelated = self.launch(self.app, "unrelated.mjs")
        other_project = self.launch(foreign, "server/index.mjs")
        target_info = self.wait_ready(self.app, "api")
        self.wait_ready(self.app, "unrelated")
        self.wait_ready(foreign, "api")
        database = self.app / ".local" / "workbench.sqlite"
        database.parent.mkdir()
        database.write_bytes(b"existing database bytes")

        self.stop()

        self.assertEqual(target.wait(timeout=5), 0)
        self.assertEqual((self.app / "api.stopped").read_text(), "graceful")
        self.assert_port_closed(target_info["port"])
        self.assertIsNone(unrelated.poll())
        self.assertIsNone(other_project.poll())
        self.assertFalse((self.app / "unrelated.stopped").exists())
        self.assertFalse((foreign / "api.stopped").exists())
        self.assertEqual(database.read_bytes(), b"existing database bytes")
        self.stop()
        self.assertIsNone(unrelated.poll())
        self.assertIsNone(other_project.poll())

    def test_development_supervisor_stops_watch_api_and_vite(self):
        self.fixture(self.app)
        self.fixture(self.app, "node_modules/vite/bin/vite.js", "vite")
        (self.app / "scripts").mkdir()
        shutil.copyfile(REPOSITORY / "apps/workbench/scripts/dev.mjs", self.app / "scripts/dev.mjs")
        supervisor = self.launch(self.app, "scripts/dev.mjs")
        api = self.wait_ready(self.app, "api")
        vite = self.wait_ready(self.app, "vite")
        process_table = subprocess.check_output(
            ["ps", "-axo", "pid=,ppid="], text=True,
        )
        children = {
            int(pid) for pid, parent in (line.split() for line in process_table.splitlines())
            if int(parent) == vite["ppid"]
        }
        self.assertEqual(len(children), 2)

        self.stop()

        self.assertEqual(supervisor.wait(timeout=5), 0)
        self.assertEqual((self.app / "api.stopped").read_text(), "graceful")
        self.assertEqual((self.app / "vite.stopped").read_text(), "graceful")
        self.assert_port_closed(api["port"])
        self.assert_port_closed(vite["port"])
        for pid in children | {api["pid"], vite["pid"]}:
            with self.subTest(pid=pid):
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid, 0)
        self.assertEqual((self.app / "api.starts").read_text().splitlines(), [str(api["pid"])])
        self.stop()

if __name__ == "__main__":
    unittest.main()
