# SPDX-License-Identifier: MIT
"""Run the sure-accounting browser matrix against the real host.

The runner owns the throw-away ledger directory, runtime credentials and the
real CLI server process:

    node packages/cli/bin/sure-accounting.mjs serve --db <tmp>/ledger.db --port 0 --no-open --auth

The browser is created through sure-web-testing's BrowserManager (same package
as sure-agent-term / sure-examples). See e2e/README.md.
"""

from __future__ import annotations

import os
import re
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OWNER_EMAIL = "owner@example.com"
CONTROLLER_EMAIL = "controller@example.com"
_NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _wait_for_urls(log_path: Path, process: subprocess.Popen, timeout: float = 25.0) -> tuple[str, str]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"host exited with {process.returncode} before printing its URLs")
        try:
            text = log_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        ui = re.search(r"^UI on (http://\S+)", text, re.MULTILINE)
        relay = re.search(r"^relay on (ws://\S+)", text, re.MULTILINE)
        if ui is not None and relay is not None:
            return ui.group(1).rstrip("/"), relay.group(1).rstrip("/")
        time.sleep(0.05)
    raise RuntimeError("host did not print the UI and relay URLs within the timeout")


def _wait_for_health(ui_url: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    target = f"{ui_url}/api/health"
    while time.time() < deadline:
        try:
            with _NO_PROXY.open(target, timeout=1.0) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(0.1)
    raise RuntimeError(f"host health endpoint did not become ready at {target}")


def _seed_kwd_commodity(db_path: Path) -> None:
    """Add a 3-decimal currency so the browser split editor can be exercised
    with exact KWD 1.005 amounts (never via a UI commodity admin endpoint)."""
    connection = sqlite3.connect(str(db_path), timeout=5)
    try:
        row = connection.execute("SELECT company_id FROM books ORDER BY created_at LIMIT 1").fetchone()
        company_id = row[0] if row else "default"
        connection.execute(
            "INSERT OR IGNORE INTO commodities "
            "(id, company_id, namespace, mnemonic, fullname, fraction, quote_flag, version) "
            "VALUES (?, ?, 'CURRENCY', 'KWD', 'Kuwaiti Dinar', 1000, 0, 1)",
            ("e2e-kwd-commodity", company_id),
        )
        connection.commit()
    finally:
        connection.close()


def _terminate(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def _ensure_sure_web_testing() -> type:
    try:
        from src.browser import BrowserManager  # type: ignore
        return BrowserManager
    except ImportError:
        pass
    candidates = []
    configured = os.environ.get("SURE_WEB_TESTING_SRC")
    if configured:
        candidates.append(Path(configured))
    candidates.extend([
        ROOT.parent / "sure-web-testing" / "src",
        ROOT.parent.parent / "sure-web-testing" / "src",
    ])
    for candidate in candidates:
        if (candidate / "browser.py").is_file():
            sys.path.insert(0, str(candidate))
            from browser import BrowserManager  # type: ignore
            return BrowserManager
    raise RuntimeError(
        "sure-web-testing is not importable. Install it (pip install -e <checkout>) "
        "or set SURE_WEB_TESTING_SRC to its src directory. See e2e/README.md."
    )


def main() -> int:
    if shutil.which("node") is None:
        print("e2e: node is not on PATH", file=sys.stderr)
        return 1
    if not (ROOT / "packages" / "cli" / "bin" / "sure-accounting.mjs").is_file():
        print("e2e: CLI entrypoint is missing", file=sys.stderr)
        return 1
    if not (ROOT / "ui" / "dist" / "index.html").is_file():
        print("e2e: ui/dist/index.html is missing; run npm run build", file=sys.stderr)
        return 1
    os.environ["ALLOW_EVALUATE"] = "true"
    try:
        BrowserManager = _ensure_sure_web_testing()
    except RuntimeError as error:
        print(f"e2e: {error}", file=sys.stderr)
        return 1

    work = Path(tempfile.mkdtemp(prefix="sure-accounting-e2e-"))
    db = work / "ledger.db"
    offline_keys = work / "offline-keys"
    log_path = work / "host.log"
    keygen = subprocess.run(
        ["node", "packages/cli/bin/sure-accounting.mjs", "worm", "keygen-backup", "--out-dir", str(offline_keys)],
        cwd=ROOT,
        env={**os.environ, "SURE_ACCOUNTING_DATA_DIR": str(work / "data")},
        capture_output=True,
        text=True,
        timeout=60,
    )
    if keygen.returncode != 0:
        print(f"e2e: offline key generation failed: {keygen.stdout}{keygen.stderr}", file=sys.stderr)
        return 1
    host = None
    manager = None
    success = False
    try:
        owner_password = f"E2e-{secrets.token_hex(8)}-A1"
        controller_password = f"E2e-{secrets.token_hex(8)}-B2"
        env = os.environ.copy()
        env.update({
            "SURE_ACCOUNTING_DATA_DIR": str(work / "data"),
            "SURE_ACCOUNTING_DB_ENGINE": "sqlite",
            "SURE_ACCOUNTING_MFA_KEY": secrets.token_hex(32),
            "SURE_ACCOUNTING_WORM_SIMULATOR": "fs",
            "SURE_ACCOUNTING_WORM_BUCKET": "e2e-worm-bucket",
            "SURE_ACCOUNTING_WORM_STORE_DIR": str(work / "worm-store"),
            "SURE_ACCOUNTING_WORM_KEY_DIR": str(work / "worm-keys"),
            "SURE_ACCOUNTING_WORM_RETENTION_DAYS": "30",
            "SURE_ACCOUNTING_WORM_BACKUP_PUBLIC_KEY": str(offline_keys / "backup-public-key.json"),
            "SURE_ACCOUNTING_ALLOW_HTTP_RESTORE": "1",
            "NODE_NO_WARNINGS": "1",
        })
        print("e2e: starting the real host")
        with log_path.open("w", encoding="utf-8") as log:
            host = subprocess.Popen(
                [
                    "node",
                    "packages/cli/bin/sure-accounting.mjs",
                    "serve",
                    "--db",
                    str(db),
                    "--port",
                    "0",
                    "--no-open",
                    "--auth",
                    "--multi-company",
                    "--worm",
                    "--advanced-gl",
                    "--ai",
                    "--subledgers",
                    "--ui-dir",
                    str(ROOT / "ui" / "dist"),
                ],
                cwd=ROOT,
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        ui_url, relay_url = _wait_for_urls(log_path, host)
        if urllib.parse.urlparse(ui_url).port != urllib.parse.urlparse(relay_url).port:
            raise SystemExit(f"relay did not share the UI port: {ui_url} vs {relay_url}")
        _wait_for_health(ui_url)
        _seed_kwd_commodity(db)
        print(f"e2e: UI {ui_url}")

        os.environ.update({
            "SURE_ACCOUNTING_E2E_UI_URL": ui_url,
            "SURE_ACCOUNTING_E2E_RELAY_URL": relay_url,
            "SURE_ACCOUNTING_E2E_OWNER_EMAIL": OWNER_EMAIL,
            "SURE_ACCOUNTING_E2E_OWNER_PASSWORD": owner_password,
            "SURE_ACCOUNTING_E2E_CONTROLLER_EMAIL": CONTROLLER_EMAIL,
            "SURE_ACCOUNTING_E2E_CONTROLLER_PASSWORD": controller_password,
            "SURE_ACCOUNTING_E2E_WORK": str(work),
        })
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_accounting import print_summary, run_all_tests

        manager = BrowserManager()
        results = run_all_tests(manager)
        success = print_summary(results)
    except Exception as error:  # noqa: BLE001
        print(f"e2e: {error}", file=sys.stderr)
        try:
            print("---- host log ----", file=sys.stderr)
            print(log_path.read_text(encoding="utf-8", errors="replace"), file=sys.stderr)
        except OSError:
            pass
        success = False
    finally:
        if manager is not None:
            try:
                manager.close()
            except Exception:  # noqa: BLE001
                pass
        if host is not None:
            _terminate(host)
        if success:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print(f"e2e: artifacts kept at {work}", file=sys.stderr)
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
