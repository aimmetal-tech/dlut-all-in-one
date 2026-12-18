import os
import re
import secrets
import subprocess
import sys
from pathlib import Path
from time import sleep
from urllib.parse import quote

import psycopg
from psycopg import sql

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"


def _docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def _backend(args):
    container = None
    try:
        url = os.getenv("TEST_DATABASE_URL")
        if not url:
            password = secrets.token_hex(24)
            container = _docker(
                "run",
                "--rm",
                "-d",
                "--publish",
                "127.0.0.1::5432",
                "-e",
                "POSTGRES_PASSWORD=" + password,
                "--tmpfs",
                "/var/lib/postgresql/data",
                "pgvector/pgvector:pg17-bookworm",
            )
            address = _docker("port", container, "5432/tcp")
            if not re.fullmatch(r"127\.0\.0\.1:[0-9]+", address):
                raise RuntimeError("未能识别测试数据库端口。")
            url = f"postgresql://postgres:{password}@{address}/postgres"
        for attempt in range(60):
            try:
                conn = psycopg.connect(url, autocommit=True, connect_timeout=2)
                break
            except psycopg.OperationalError:
                if attempt == 59:
                    raise RuntimeError("测试数据库连接失败。") from None
                sleep(0.3)
        schema = "pytest_" + secrets.token_hex(8)
        with conn:
            conn.execute("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public")
            conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
            try:
                separator = "&" if "?" in url else "?"
                isolated = (
                    url + separator + "options=" + quote(f"-csearch_path={schema},public", safe="")
                )
                env = {
                    **os.environ,
                    "TEST_DATABASE_URL": isolated,
                    "DLUT_TEST_SCHEMA": schema,
                    "DATABASE_URL": "",
                    "LLM_API_KEY": "",
                    "LLM_BASE_URL": "",
                    "OLLAMA_BASE_URL": "",
                    "NOTICE_MODEL_PROVIDER": "ollama",
                    "COZELOOP_TRACING": "false",
                    "COZELOOP_CAPTURE_CONTENT": "false",
                    "COZELOOP_API_TOKEN": "",
                }
                return subprocess.run(
                    [sys.executable, "-m", "pytest", "-q", *args], cwd=BACKEND, env=env, check=False
                ).returncode
            finally:
                conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
    finally:
        if container:
            _docker("stop", "-t", "2", container)


def main(args):
    backend_only = args[:1] == ["--backend"]
    backend = _backend(args[1:] if backend_only else []) if backend_only or not args else 0
    if backend_only:
        return backend
    frontend = subprocess.run(
        ["node", "--test", "--test-concurrency=4", *(args or ["tests/*.test.ts"])], cwd=ROOT, check=False
    ).returncode
    return backend or frontend


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
