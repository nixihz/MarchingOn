#!/usr/bin/env python3
"""隔离启动阶段四本机演练，不修改已有 Conduit 实例。"""

import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import urllib.error
import urllib.request
import uuid


APP_ROOT = Path(__file__).resolve().parent.parent
BUILDER_DEMO = os.environ.get("MARCHINGON_REHEARSAL") == "builder-tool-demo"
PROFILE = "builder-tool-demo" if BUILDER_DEMO else "stage4"
STATE_DIR = APP_ROOT / ".local" / ("tool-demo/conduit" if BUILDER_DEMO else "conduit-stage4")
CONDUIT_ROOT = Path("/path/to/acme/public/infra/refactor/conduit")
CONDUIT_BINARY = CONDUIT_ROOT / "target" / "debug" / "conduit"
DATABASE = "marchingon_builder_demo" if BUILDER_DEMO else "marchingon_stage4"
PG_CONTAINER = "conduit-postgres-1"
CONDUIT_PORT = "18181" if BUILDER_DEMO else "18180"
CONDUIT_URL = f"http://127.0.0.1:{CONDUIT_PORT}"
PROVIDER_URL = "http://127.0.0.1:4147" if BUILDER_DEMO else "http://127.0.0.1:4146"
PROVIDER_ID = "builder-demo-provider" if BUILDER_DEMO else "stage4-provider"
USER_EXTERNAL_ID = "builder-tool-demo" if BUILDER_DEMO else "stage4-rehearsal"
USER_LABEL = "Builder 工具实操操作员（非业务审批人）" if BUILDER_DEMO else "阶段四本机演练操作员（非业务审批人）"
WORKSPACE_NAME = "MarchingOn Builder 工具实操" if BUILDER_DEMO else "MarchingOn阶段四本机演练"
MAINTAINER = "本机 Builder 工具实操" if BUILDER_DEMO else "本机阶段四验收"
SCHEMA = "marchingon.conduit-local-runtime/v1"
SHIPYARD_TARGETS = [
    "shipyard://demo-demand/test",
    "shipyard://demo-demand/prod",
]


def run(argv, *, input_text=None, env=None):
    result = subprocess.run(
        argv, input=input_text, text=True, capture_output=True, env=env,
        timeout=60, check=False,
    )
    if result.returncode:
        raise RuntimeError(f"固定初始化命令失败：{Path(argv[0]).name}（退出 {result.returncode}）；未继续操作。")
    return result.stdout.strip()


def sql(statement, database=DATABASE):
    return run(
        ["docker", "exec", "-i", PG_CONTAINER, "psql", "-U", "conduit", "-d", database,
         "-v", "ON_ERROR_STOP=1", "-Atq"],
        input_text=statement,
    )


def private_write(path, content):
    temporary = path.with_name(path.name + ".new")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        stream.write(content)
    os.replace(temporary, path)
    path.chmod(0o600)


def runtime():
    record = json.loads((STATE_DIR / "runtime.json").read_text())
    if record.get("schema") != SCHEMA or record.get("database") != DATABASE:
        raise RuntimeError("阶段四运行元信息不匹配；没有尝试接管其他数据库。")
    if record.get("profile", "stage4") != PROFILE:
        raise RuntimeError("Conduit 运行配置不属于当前演练 profile。")
    for field in ["userId", "workspaceId"]:
        uuid.UUID(record[field])
    if record.get("conduitUrl") != CONDUIT_URL or record.get("providerUrl") != PROVIDER_URL:
        raise RuntimeError("本机演练地址不匹配。")
    if record.get("actorId") != record["userId"] or record.get("baseUrl") != CONDUIT_URL:
        raise RuntimeError("本机演练身份或桥接地址不匹配。")
    if record.get("secretFile") != str(STATE_DIR / "provider.secret"):
        raise RuntimeError("本机演练密钥文件位置不匹配。")
    if record.get("configFile") != str(STATE_DIR / "conduit.yaml"):
        raise RuntimeError("本机演练能力配置文件位置不匹配。")
    return record


def conduit_environment():
    environment = {
        key: os.environ[key]
        for key in ["PATH", "HOME", "USER", "TMPDIR", "LANG", "LC_ALL"]
        if key in os.environ
    }
    # 既有 PostgreSQL 容器的演练账号只用于本机隔离数据库，不带入真实系统凭据。
    environment["DATABASE_URL"] = f"postgres://conduit:conduit@127.0.0.1:5432/{DATABASE}"
    return environment


def configured_actions(shipyard_targets):
    actions = [
        ("本机发布演练", "local-release://demo-demand", "release.preflight", "auto"),
        ("本机发布演练", "local-release://demo-demand", "release.activate", "confirm"),
        ("本机发布演练", "local-release://demo-demand", "release.verify", "auto"),
    ]
    for target in sorted(set(shipyard_targets)):
        if target not in SHIPYARD_TARGETS:
            raise RuntimeError("Shipyard 目标未在阶段四只读清单中登记。")
        actions.append(("Shipyard只读观测", target, "shipyard.observe", "auto"))
    return actions


def configuration(record, actions):
    content = [
        "# 本机隔离演练：不连接生产写入，不代表业务发布批准。",
        f"workspace_id: {record['workspaceId']}",
        "providers:",
        f"  - id: {PROVIDER_ID}",
        "    kind: agent",
        f"    base_url: {PROVIDER_URL}",
        f"    secret_file: {STATE_DIR / 'provider.secret'}",
        "whitelist:",
    ]
    for system, target, capability, level in actions:
        content += [
            f"  - system: {system}", f"    target: {target}",
            f"    action: {capability}", f"    level: {level}",
            "    irreversible: false", f"    maintainer: {MAINTAINER}",
        ]
    content.append("bindings:")
    for system, target, capability, _ in actions:
        content += [
            f"  - system: {system}", f"    capability: {capability}",
            f"    target: {target}", f"    provider: {PROVIDER_ID}",
            "    receive: [poll]", f"    resource_key: {target}",
        ]
    content += [
        "scheduler:", "  enabled: true", "  interval_seconds: 2",
        "  poll_after_seconds: 1", "  poll_backoff_max_seconds: 30",
        "  remind_after_minutes: 15", "  escalate_after_hours: 8",
        "  recover_after_seconds: 60", "",
    ]
    return "\n".join(content)


def initialize(args):
    actions = configured_actions(args.shipyard_target)
    if not CONDUIT_BINARY.is_file():
        raise RuntimeError("现有 Conduit 二进制不存在；没有重建或修改其源码。")
    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    STATE_DIR.chmod(0o700)
    state_file = STATE_DIR / "runtime.json"
    if state_file.exists():
        record = runtime()
    else:
        user_id = str(uuid.uuid4())
        record = {
            "schema": SCHEMA, "mode": "local-rehearsal", "profile": PROFILE,
            "database": DATABASE, "conduitUrl": CONDUIT_URL, "providerUrl": PROVIDER_URL,
            "baseUrl": CONDUIT_URL, "actorId": user_id, "userId": user_id,
            "workspaceId": str(uuid.uuid4()),
            "secretFile": str(STATE_DIR / "provider.secret"),
            "configFile": str(STATE_DIR / "conduit.yaml"),
            "userLabel": USER_LABEL,
        }
        private_write(state_file, json.dumps(record, ensure_ascii=False, indent=2) + "\n")
    secret_path = STATE_DIR / "provider.secret"
    if not secret_path.exists():
        private_write(secret_path, secrets.token_hex(32))
    if len(secret_path.read_bytes()) < 32:
        raise RuntimeError("本机提供方密钥长度不足；没有自动替换既有密钥。")
    secret_path.chmod(0o600)
    present = sql(f"SELECT datname FROM pg_database WHERE datname = '{DATABASE}';", "postgres")
    if not present:
        sql(f'CREATE DATABASE "{DATABASE}";', "postgres")
    marker = sql("SELECT to_regclass('public.marchingon_runtime_owner');")
    if not marker:
        table_count = int(sql("SELECT count(*) FROM information_schema.tables WHERE table_schema='public';"))
        if table_count:
            raise RuntimeError("同名数据库已有未知数据且缺少所有权标记；没有接管或删除。")
        sql("CREATE TABLE marchingon_runtime_owner (schema text PRIMARY KEY);"
            f"INSERT INTO marchingon_runtime_owner(schema) VALUES ('{SCHEMA}');")
    if sql("SELECT schema FROM marchingon_runtime_owner;") != SCHEMA:
        raise RuntimeError("数据库所有权标记不匹配。")
    environment = conduit_environment()
    run([str(CONDUIT_BINARY), "migrate"], env=environment)
    sql(f"""
        INSERT INTO app_user(id, provider, external_user_id, name, status, is_platform_admin)
        VALUES ('{record['userId']}', 'local', '{USER_EXTERNAL_ID}',
                '{USER_LABEL}', 'active', true)
        ON CONFLICT(id) DO NOTHING;
        INSERT INTO workspace(id, name, description, status, created_by)
        VALUES ('{record['workspaceId']}', '{WORKSPACE_NAME}',
                '独立数据库；不代表真实发布身份或审批', 'active', '{record['userId']}')
        ON CONFLICT(id) DO NOTHING;
        INSERT INTO workspace_member(workspace_id, user_id, role, status)
        VALUES ('{record['workspaceId']}', '{record['userId']}', 'admin', 'active')
        ON CONFLICT(workspace_id,user_id) DO NOTHING;
    """)
    config = configuration(record, actions)
    config_file = STATE_DIR / "conduit.yaml"
    previous = config_file.read_text() if config_file.exists() else None
    if previous is not None and previous != config and not args.replace_bindings:
        raise RuntimeError("能力配置已有差异；需明确 --replace-bindings，并重新审阅受影响计划。")
    private_write(config_file, config)
    run([str(CONDUIT_BINARY), "check-config", "--config", str(config_file)], env=environment)
    # 每次核对登记，以便初始化在迁移或进程中断后仍可按原配置恢复。
    argv = [str(CONDUIT_BINARY), "bindings", "sync", "--config", str(config_file),
            "--workspace", record["workspaceId"]]
    if args.replace_bindings:
        argv.append("--replace")
    run(argv, env=environment)
    print(json.dumps({
        "runtimeFile": str(state_file), "conduitUrl": CONDUIT_URL,
        "providerUrl": PROVIDER_URL, "userId": record["userId"],
        "workspaceId": record["workspaceId"],
    }, ensure_ascii=False))


def request(path, record):
    headers = {"x-conduit-user": record["userId"], "x-conduit-workspace": record["workspaceId"]}
    with urllib.request.urlopen(
        urllib.request.Request(CONDUIT_URL + path, headers=headers), timeout=10,
    ) as response:
        return json.load(response)


def status():
    record = runtime()
    health = request("/healthz", record)
    session = request("/api/auth/session", record)
    me = request("/api/me", record)
    capabilities = request("/api/capabilities", record)
    print(json.dumps({
        "mode": record["mode"], "url": CONDUIT_URL, "health": health,
        "identityConfigured": session.get("identity_configured"),
        "activeWorkspaceId": me.get("active_workspace_id"),
        "bindings": [{key: binding.get(key) for key in ["capability", "target", "provider", "receive"]}
                     for binding in capabilities.get("bindings", [])],
    }, ensure_ascii=False))


def start():
    runtime()
    try:
        with urllib.request.urlopen(CONDUIT_URL + "/healthz", timeout=2):
            raise RuntimeError(f"{CONDUIT_PORT} 已有服务，未启动第二个进程；请先核实其归属。")
    except urllib.error.HTTPError as error:
        # 错误响应仍证明端口已有服务，不能把不健康或其他 HTTP 服务当成空闲端口。
        raise RuntimeError(f"{CONDUIT_PORT} 已有服务（HTTP {error.code}），未启动第二个进程；请先核实其归属。") from error
    except urllib.error.URLError:
        pass
    os.chdir(CONDUIT_ROOT)
    os.execve(str(CONDUIT_BINARY), [
        str(CONDUIT_BINARY), "serve", "--host", "127.0.0.1", "--port", CONDUIT_PORT,
        "--config", str(STATE_DIR / "conduit.yaml"), "--public-url", CONDUIT_URL,
        "--web-root", str(CONDUIT_ROOT / "web" / "dist"),
    ], conduit_environment())


def main():
    parser = argparse.ArgumentParser(description="隔离阶段四本机 Conduit 演练；不操作已有实例")
    subparsers = parser.add_subparsers(dest="command", required=True)
    initialize_parser = subparsers.add_parser("init")
    initialize_parser.add_argument("--shipyard-target", action="append", default=SHIPYARD_TARGETS)
    initialize_parser.add_argument("--replace-bindings", action="store_true")
    subparsers.add_parser("start")
    subparsers.add_parser("status")
    args = parser.parse_args()
    try:
        if args.command == "init":
            initialize(args)
        elif args.command == "start":
            start()
        else:
            status()
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
