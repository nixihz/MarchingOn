import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.error
import uuid


SCRIPT = Path(__file__).resolve().parents[1] / "apps/workbench/scripts/conduit-stage4-runtime.py"


def load_runtime(profile=None):
    with patch.dict(os.environ, {}, clear=False):
        os.environ.pop("MARCHINGON_REHEARSAL", None)
        if profile:
            os.environ["MARCHINGON_REHEARSAL"] = profile
        spec = importlib.util.spec_from_file_location(f"conduit_runtime_{uuid.uuid4().hex}", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module


class ConduitProfileTests(unittest.TestCase):
    def test_init_with_unregistered_target_leaves_files_and_database_untouched(self):
        for profile in ("stage4", "builder-tool-demo"):
            with self.subTest(profile=profile), tempfile.TemporaryDirectory() as temporary:
                runtime = load_runtime(profile)
                runtime.STATE_DIR = Path(temporary) / "conduit"
                runtime.CONDUIT_BINARY = Path(temporary) / "conduit-bin"
                runtime.CONDUIT_BINARY.touch()

                def sql(statement, database=None):
                    if "SELECT datname" in statement:
                        return runtime.DATABASE
                    if "to_regclass" in statement:
                        return "marchingon_runtime_owner"
                    if "SELECT schema" in statement:
                        return runtime.SCHEMA
                    return ""

                options = SimpleNamespace(shipyard_target=["unregistered-fixture"], replace_bindings=False)
                with patch.object(runtime, "sql", side_effect=sql) as database, \
                        patch.object(runtime, "run", return_value="") as conduit:
                    with self.assertRaisesRegex(RuntimeError, "目标未在阶段四只读清单中登记"):
                        runtime.initialize(options)
                self.assertFalse(runtime.STATE_DIR.exists())
                database.assert_not_called()
                conduit.assert_not_called()

    def test_default_profile_keeps_existing_ports_and_database(self):
        runtime = load_runtime()
        self.assertEqual(runtime.DATABASE, "marchingon_stage4")
        self.assertEqual(runtime.CONDUIT_URL, "http://127.0.0.1:18180")
        self.assertEqual(runtime.PROVIDER_URL, "http://127.0.0.1:4146")
        record = {"workspaceId": str(uuid.uuid4())}
        config = runtime.configuration(record, runtime.configured_actions([]))
        self.assertIn("id: stage4-provider", config)
        self.assertIn("provider: stage4-provider", config)
        self.assertIn("maintainer: 本机阶段四验收", config)

    def test_demo_initialization_uses_new_identity_secret_database_and_bindings(self):
        runtime = load_runtime("builder-tool-demo")
        with tempfile.TemporaryDirectory() as temporary:
            runtime.STATE_DIR = Path(temporary) / "conduit"
            runtime.CONDUIT_BINARY = Path(temporary) / "conduit-bin"
            runtime.CONDUIT_BINARY.write_text("test binary")
            commands = []
            statements = []

            def sql(statement, database=None):
                statements.append((statement, database))
                if "SELECT datname" in statement:
                    return runtime.DATABASE
                if "to_regclass" in statement:
                    return "marchingon_runtime_owner"
                if "SELECT schema" in statement:
                    return runtime.SCHEMA
                return ""

            args = type("Args", (), {"shipyard_target": [], "replace_bindings": False})()
            with patch.object(runtime, "sql", side_effect=sql), patch.object(runtime, "run", side_effect=lambda argv, **kwargs: commands.append((argv, kwargs)) or ""):
                with contextlib.redirect_stdout(io.StringIO()):
                    runtime.initialize(args)
                first = runtime.runtime()
                secret = (runtime.STATE_DIR / "provider.secret").read_bytes()
                with contextlib.redirect_stdout(io.StringIO()):
                    runtime.initialize(args)
                second = runtime.runtime()
            self.assertEqual(first, second)
            self.assertEqual(secret, (runtime.STATE_DIR / "provider.secret").read_bytes())
            self.assertGreaterEqual(len(secret), 32)
            self.assertEqual(first["database"], "marchingon_builder_demo")
            self.assertEqual(first["profile"], "builder-tool-demo")
            self.assertEqual(first["providerUrl"], "http://127.0.0.1:4147")
            self.assertEqual(first["baseUrl"], "http://127.0.0.1:18181")
            config = (runtime.STATE_DIR / "conduit.yaml").read_text()
            self.assertIn("id: builder-demo-provider", config)
            self.assertIn("provider: builder-demo-provider", config)
            self.assertNotIn("stage4-provider", config)
            self.assertIn(first["workspaceId"], config)
            self.assertTrue(all("marchingon_builder_demo" in call[1]["env"]["DATABASE_URL"] for call in commands))
            self.assertTrue(any("'builder-tool-demo'" in statement for statement, _ in statements))
            self.assertNotEqual(first["userId"], first["workspaceId"])

    def test_start_uses_profile_port_and_refuses_cross_profile_record(self):
        runtime = load_runtime("builder-tool-demo")
        with tempfile.TemporaryDirectory() as temporary:
            runtime.STATE_DIR = Path(temporary)
            user_id = str(uuid.uuid4())
            record = {
                "schema": runtime.SCHEMA, "profile": "builder-tool-demo", "database": runtime.DATABASE,
                "userId": user_id, "actorId": user_id, "workspaceId": str(uuid.uuid4()),
                "baseUrl": runtime.CONDUIT_URL, "conduitUrl": runtime.CONDUIT_URL, "providerUrl": runtime.PROVIDER_URL,
                "secretFile": str(runtime.STATE_DIR / "provider.secret"), "configFile": str(runtime.STATE_DIR / "conduit.yaml"),
            }
            path = runtime.STATE_DIR / "runtime.json"
            path.write_text(json.dumps(record))
            with patch.object(runtime.urllib.request, "urlopen", side_effect=urllib.error.URLError("unused")), patch.object(runtime.os, "chdir"), patch.object(runtime.os, "execve") as execute:
                runtime.start()
            _, argv, environment = execute.call_args.args
            self.assertEqual(argv[argv.index("--port") + 1], "18181")
            self.assertTrue(environment["DATABASE_URL"].endswith("/marchingon_builder_demo"))
            path.write_text(json.dumps({**record, "profile": "stage4"}))
            with self.assertRaisesRegex(RuntimeError, "profile"):
                runtime.runtime()

    def test_start_refuses_existing_http_service_even_when_health_check_fails(self):
        runtime = load_runtime()
        for status in (404, 503):
            with self.subTest(status=status):
                error = urllib.error.HTTPError(runtime.CONDUIT_URL + "/healthz", status, "unhealthy", {}, None)
                with patch.object(runtime, "runtime"), \
                        patch.object(runtime.urllib.request, "urlopen", side_effect=error), \
                        patch.object(runtime.os, "chdir") as chdir, \
                        patch.object(runtime.os, "execve") as execute:
                    with self.assertRaisesRegex(RuntimeError, f"HTTP {status}"):
                        runtime.start()
                chdir.assert_not_called()
                execute.assert_not_called()
                error.close()


if __name__ == "__main__":
    unittest.main()
