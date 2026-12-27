# SPDX-License-Identifier: MIT
"""Stage 4 Enterprise Modules browser matrix.

Runs against a Flag-ON host (SURE_ACCOUNTING_ENTERPRISE_DEMO=1) with the
4-company Louisiana demo suite: all 4 companies, all 11 optional screens,
both settings extensions, payroll_clerk isolation, layout audit of the new
sure-document reports, desktop/tablet/phone viewports and zero console/CSP
errors.

Run with: pytest -q e2e/test_enterprise_modules.py
The fixture owns the throw-away SQLite database, runtime credentials and the
real CLI server process; no credential is stored in the tree.
"""

from __future__ import annotations

import json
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

import pytest
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from layout_audit import audit_html, audit_url  # noqa: E402

_NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))
OWNER_EMAIL = "enterprise-owner@example.test"
OWNER_PASSWORD = "OwnerPass123A"


def _wait_for_urls(log_path: Path, process: subprocess.Popen, timeout: float = 30.0) -> tuple[str, str]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            text = log_path.read_text(encoding="utf-8", errors="replace")
            raise RuntimeError(f"host exited with {process.returncode}: {text}")
        text = log_path.read_text(encoding="utf-8", errors="replace")
        ui = re.search(r"^UI on (http://\S+)", text, re.MULTILINE)
        relay = re.search(r"^relay on (ws://\S+)", text, re.MULTILINE)
        if ui and relay:
            return ui.group(1).rstrip("/"), relay.group(1).rstrip("/")
        time.sleep(0.05)
    raise RuntimeError("host did not print the UI and relay URLs in time")


def _wait_for_health(ui_url: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with _NO_PROXY.open(f"{ui_url}/api/health", timeout=1.0) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(0.1)
    raise RuntimeError("host health endpoint did not become ready")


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


def _poll(fn, predicate=bool, timeout: float = 15.0, interval: float = 0.1, message: str = ""):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = fn()
            if predicate(last):
                return last
        except Exception as error:  # noqa: BLE001 - retry transient DOM/API states
            last = error
        time.sleep(interval)
    raise AssertionError(f"{message or 'condition not met'} (last={last!r})")


def _submit(page, form_title: str, button_text: str | None = None) -> None:
    form = page.locator(f'form[aria-label="{form_title}"]').first
    form.wait_for(state="visible", timeout=12000)
    button = form.locator('button[type="submit"]').first
    if button.count() == 0 or not button.is_visible():
        button = form.locator("button", has_text=button_text or "").first
    button.evaluate("el => el.click()")


def _api(page, path: str, method: str = "GET", body=None, company_id: str | None = None) -> dict:
    return page.evaluate(
        """async ({ path, method, body, companyId }) => {
          const headers = {};
          if (companyId) headers['x-company-id'] = companyId;
          if (method !== 'GET') {
            const session = await (await fetch('/api/session')).json();
            headers['content-type'] = 'application/json';
            headers['x-csrf-token'] = session.data.csrfToken;
          }
          const response = await fetch(path, {
            method,
            headers,
            ...(body !== null && body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
          let payload = null;
          try { payload = await response.json(); } catch { payload = null; }
          return { status: response.status, body: payload };
        }""",
        {"path": path, "method": method, "body": body, "companyId": company_id},
    )


def _close_settings(page) -> None:
    dialog = page.locator("#sa-settings-dialog")
    if dialog.count() and dialog.first.is_visible():
        page.locator("#sa-settings-dialog #sa-settings-close").first.click()
        _poll(lambda: page.locator("#sa-settings-dialog").count(), lambda n: n == 0, timeout=6, message="settings did not close")


def _open_settings(page, section: str):
    if page.locator("#sa-settings-dialog").count() == 0:
        page.locator("#sa-toolbar-settings").first.click()
        page.locator("#sa-settings-dialog").first.wait_for(state="visible", timeout=8000)
    tab = page.locator(f'#sa-settings-dialog [data-settings-section="{section}"]').first
    tab.wait_for(state="visible", timeout=8000)
    tab.click()
    page.wait_for_timeout(120)


def _open_demo_company(page, company_id: str) -> None:
    _open_settings(page, "example-company")
    page.locator(f'#sa-settings-dialog [data-demo-open="{company_id}"]').first.wait_for(state="visible", timeout=8000)
    page.locator(f'#sa-settings-dialog [data-demo-open="{company_id}"]').first.click()
    _poll(
        lambda: page.locator("#sa-active-company").get_attribute("data-company-id"),
        lambda value: value == company_id,
        timeout=12,
        message=f"company switch to {company_id} failed",
    )
    page.wait_for_timeout(300)
    _close_settings(page)


def _goto_screen(page, screen: str) -> None:
    _close_settings(page)
    page.wait_for_selector("#sa-nav", state="attached", timeout=10000)
    toggle = page.locator("#sa-nav-toggle")
    if toggle.count() and toggle.first.is_visible():
        is_open = page.evaluate("() => document.querySelector('#sa-nav')?.classList.contains('is-open') === true")
        if not is_open:
            toggle.first.click()
            _poll(
                lambda: page.evaluate("() => document.querySelector('#sa-nav')?.classList.contains('is-open') === true"),
                bool,
                timeout=5,
                message=f"nav drawer did not open before {screen}",
            )
            page.wait_for_timeout(190)
    target = page.locator(f'#sa-nav [data-screen="{screen}"]').first
    target.wait_for(state="attached", timeout=8000)
    if not target.is_visible():
        menu = target.locator(
            'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " sa-menu ")][1]'
        )
        if menu.count():
            trigger = menu.locator(".sa-menu__trigger").first
            if trigger.count():
                trigger.click()
                page.wait_for_timeout(120)
    target.wait_for(state="visible", timeout=6000)
    target.click()
    page.wait_for_timeout(350)
    _poll(
        lambda: page.locator("#sa-main h1").count(),
        bool,
        timeout=8,
        message=f"screen {screen} did not render",
    )


def _assert_screen_ids(page, label: str, ids: list[str]) -> None:
    missing = [item for item in ids if page.locator(f"#{item}").count() == 0]
    if missing:
        raise AssertionError(f"{label} missing required DOM IDs: {missing}")


def _assert_unique_ids(page, label: str) -> None:
    duplicates = page.evaluate(
        "() => { const ids = [...document.querySelectorAll('[id]')].map((el) => el.id); "
        "return ids.filter((id, index) => id && ids.indexOf(id) !== index); }"
    )
    if duplicates:
        raise AssertionError(f"{label} rendered duplicate DOM IDs: {duplicates[:8]!r}")


def _assert_no_overflow(page, label: str) -> None:
    overflow = page.evaluate(
        """() => {
          const width = window.innerWidth;
          const docOverflow = document.documentElement.scrollWidth > width + 1;
          const bad = [];
          for (const el of document.querySelectorAll('#sa-main *')) {
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.right > width + 2 && !el.closest('.sa-table-wrap') && !el.closest('dialog')) {
              bad.push(`${el.tagName.toLowerCase()}.${el.className}`);
            }
          }
          return { docOverflow, bad: bad.slice(0, 5) };
        }"""
    )
    if overflow["docOverflow"] or overflow["bad"]:
        raise AssertionError(f"{label} horizontal overflow: {overflow}")


def _session_company(page, company_id: str) -> dict:
    result = _api(page, "/api/session", company_id=company_id)
    if result["status"] != 200:
        raise AssertionError(f"session lookup failed for {company_id}: {result}")
    return result["body"]["data"]


@pytest.fixture(scope="module")
def enterprise_env():
    work = Path(tempfile.mkdtemp(prefix="sure-accounting-enterprise-e2e-"))
    db = work / "ledger.sqlite"
    log_path = work / "host.log"
    pii_key = secrets.token_hex(32)
    env = os.environ.copy()
    env.update(
        {
            "SURE_ACCOUNTING_ENTERPRISE_DEMO": "1",
            "SURE_ACCOUNTING_DATA_DIR": str(work / "data"),
            "SURE_ACCOUNTING_DB_ENGINE": "sqlite",
            "SURE_ACCOUNTING_PII_KEY": pii_key,
            "SURE_ACCOUNTING_MFA_KEY": secrets.token_hex(32),
            "NODE_NO_WARNINGS": "1",
        }
    )
    log_file = log_path.open("w", encoding="utf-8")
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
            "--subledgers",
            "--advanced-gl",
            "--ai",
            "--ui-dir",
            str(ROOT / "ui" / "dist"),
        ],
        cwd=ROOT,
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    browser = None
    playwright_ctx = None
    try:
        base, _relay = _wait_for_urls(log_path, host)
        _wait_for_health(base)
        playwright_ctx = sync_playwright().start()
        browser = playwright_ctx.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        console_errors: list[str] = []
        page_errors: list[str] = []
        page.on(
            "console",
            lambda msg: console_errors.append(f"{msg.type}: {msg.text}") if msg.type in ("error",) else None,
        )
        page.on("pageerror", lambda error: page_errors.append(str(error)))
        page.goto(base, wait_until="load")
        page.locator(".sa-auth button", has_text="Register").first.click()
        page.wait_for_selector('form[aria-label="Create owner account"]')
        page.fill("#field-displayName", "Enterprise Owner")
        page.fill("#field-email", OWNER_EMAIL)
        page.fill("#field-password", OWNER_PASSWORD)
        _submit(page, "Create owner account")
        page.wait_for_selector("#sa-nav", timeout=20000)
        _poll(lambda: page.locator("#sa-kpi-cash").count(), bool, timeout=15, message="overview KPIs after register")
        connection = sqlite3.connect(str(db), timeout=5)
        try:
            connection.execute("UPDATE users SET is_system_admin = 1 WHERE email = ?", (OWNER_EMAIL.lower(),))
            connection.commit()
        finally:
            connection.close()
        page.reload(wait_until="load")
        page.wait_for_selector("#sa-nav", timeout=20000)
        page.wait_for_timeout(600)
        # Create the 4-company Louisiana suite through the Settings UI.
        _open_settings(page, "example-company")
        page.wait_for_selector("#sa-demo-create", timeout=8000)
        page.locator("#sa-demo-create").click()
        page.wait_for_selector("#sa-demo-clerk-notice:not([hidden])", timeout=45000)
        clerk_email = page.locator("#sa-demo-clerk-email").first.inner_text().strip()
        clerk_password = page.locator("#sa-demo-clerk-password").first.inner_text().strip()
        page.wait_for_timeout(400)
        assert clerk_email and "@" in clerk_email
        assert len(clerk_password) >= 12
        # Ensure the refreshed workspace reopened the demo panel with all 4 open buttons.
        _poll(
            lambda: page.locator("#sa-settings-dialog [data-demo-open]").count(),
            lambda n: n == 4,
            timeout=12,
            message="demo panel did not expose all 4 company open buttons",
        )
        _close_settings(page)
        session = _api(page, "/api/session")["body"]["data"]
        book_ids = {}
        for company in session["companies"]:
            if company.get("isDemo"):
                data = _session_company(page, company["id"])
                book_ids[company["id"]] = data["activeBookId"]
        yield {
            "work": work,
            "base": base,
            "db": db,
            "log": log_path,
            "browser": browser,
            "context": context,
            "page": page,
            "console_errors": console_errors,
            "page_errors": page_errors,
            "clerk_email": clerk_email,
            "clerk_password": clerk_password,
            "book_ids": book_ids,
        }
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:  # noqa: BLE001
                pass
        if playwright_ctx is not None:
            try:
                playwright_ctx.stop()
            except Exception:  # noqa: BLE001
                pass
        _terminate(host)
        try:
            log_file.close()
        except Exception:  # noqa: BLE001
            pass
        if not os.environ.get("SURE_ACCOUNTING_E2E_KEEP"):
            shutil.rmtree(work, ignore_errors=True)


def test_enterprise_demo_suite_ui_all_four_companies(enterprise_env):
    page = enterprise_env["page"]
    errors = enterprise_env["console_errors"]
    page_errors = enterprise_env["page_errors"]
    # Notice holds the one-time runtime generated credential, not a static secret.
    _open_settings(page, "example-company")
    page.wait_for_selector("#sa-demo-clerk-notice:not([hidden])")
    notice = page.locator("#sa-demo-clerk-notice").inner_text()
    assert enterprise_env["clerk_password"] in notice
    assert enterprise_env["clerk_email"] in notice
    _assert_screen_ids(page, "demo panel", ["sa-demo-create", "sa-demo-reset", "sa-demo-remove", "sa-demo-clerk-notice"])
    _close_settings(page)

    # Owner portfolio aggregates all demo companies.
    assert page.locator('#sa-nav [data-screen="portfolio"]').count() >= 1
    _goto_screen(page, "portfolio")
    _assert_screen_ids(page, "portfolio", ["sa-portfolio-kpis", "sa-portfolio-table"])
    assert page.locator('[data-portfolio-switch^="example-la-"]').count() >= 4
    body = page.locator("#sa-main").inner_text()
    for needle in ["Bayou Table Kitchens LLC", "Pelican Goods Retail LLC", "Bayou Advisory Consulting LLC", "Gulf Coast Mechanical Systems LLC"]:
        assert needle in body

    company_screens = {
        "example-la-restaurant": [
            ("inventory-items", ["sa-inv-kpis", "sa-inv-new-item", "sa-inv-receive", "sa-inv-transfer", "sa-inv-items-table", "sa-inv-item-drawer", "sa-inv-edit-item"]),
            ("inventory-movements", ["sa-inv-movements-table", "sa-inv-serials-table"]),
            ("inventory-counts", ["sa-inv-new-count", "sa-inv-counts-table", "sa-inv-count-sheet", "sa-inv-count-approve", "sa-inv-count-post"]),
            ("payroll-runs", ["sa-pay-preview-banner", "sa-pay-kpis", "sa-pay-new-run", "sa-pay-runs-table", "sa-payroll-sheet", "sa-pay-location-filter", "sa-pay-pull-projects", "sa-pay-sheet-grid", "sa-pay-calculate", "sa-pay-approve", "sa-pay-post", "sa-pay-reverse", "sa-pay-run-drawer", "sa-pay-nacha-download", "sa-pay-register-open", "sa-pay-stub-open"]),
            ("payroll-employees", ["sa-emp-new", "sa-emp-table", "sa-emp-drawer", "sa-emp-add-deduction"]),
            ("payroll-settings", ["sa-pay-schedules-table", "sa-pay-plans-table", "sa-pay-tax-preview"]),
        ],
        "example-la-retail": [
            ("inventory-items", ["sa-inv-kpis", "sa-inv-items-table"]),
            ("payroll-runs", ["sa-pay-runs-table", "sa-payroll-sheet", "sa-pay-sheet-grid"]),
            ("payroll-settings", ["sa-pay-schedules-table", "sa-pay-plans-table", "sa-pay-tax-preview"]),
        ],
        "example-la-consulting": [
            ("self-employed-tax", ["sa-se-kpis", "sa-se-breakdown-table", "sa-se-quarterly-table", "sa-se-record-draw", "sa-se-print"]),
        ],
        "example-la-mechanical": [
            ("proposals", ["sa-prop-kpis", "sa-prop-new", "sa-proposals-table", "sa-proposal-sheet", "sa-proposal-drawer", "sa-prop-win", "sa-prop-convert", "sa-prop-print"]),
            ("project-te", ["sa-te-kpis", "sa-te-new-time", "sa-te-new-expense", "sa-te-bill-selected", "sa-te-time-table", "sa-te-expense-table", "sa-te-margin-table"]),
            ("commissions", ["sa-comm-kpis", "sa-comm-new", "sa-comm-approve-bulk", "sa-comm-table", "sa-comm-drawer"]),
            ("payroll-runs", ["sa-pay-runs-table", "sa-payroll-sheet", "sa-pay-sheet-grid"]),
            ("inventory-movements", ["sa-inv-movements-table", "sa-inv-serials-table"]),
        ],
    }
    for company_id, screens in company_screens.items():
        _open_demo_company(page, company_id)
        assert page.locator("#sa-demo-banner").count() == 1
        nav_text = page.locator("#sa-nav").inner_text()
        if company_id == "example-la-consulting":
            assert "Self-Employed Tax" in nav_text
            assert page.locator('#sa-nav [data-menu-trigger="inventory"]').count() == 0
            assert page.locator('#sa-nav [data-menu-trigger="projects"]').count() == 0
        elif company_id == "example-la-mechanical":
            assert "Projects" in nav_text and "Payroll" in nav_text and "Inventory" in nav_text
        elif company_id == "example-la-restaurant":
            assert "Payroll" in nav_text and "Inventory" in nav_text
            assert page.locator('#sa-nav [data-menu-trigger="projects"]').count() == 0
        for screen, required_ids in screens:
            _goto_screen(page, screen)
            _assert_screen_ids(page, f"{company_id}:{screen}", required_ids)
            _assert_unique_ids(page, f"{company_id}:{screen}")
            if screen == "payroll-runs":
                table_text = page.locator("#sa-pay-runs-table").inner_text().lower()
                assert "accounting" in table_text and "payment" in table_text
                statuses = page.locator("#sa-pay-runs-table [data-status]").evaluate_all(
                    "els => els.map((el) => el.getAttribute('data-status'))"
                )
                assert any(value in statuses for value in ("posted", "calculated", "draft"))
                assert "not_generated" in statuses or "exported" in statuses
            if company_id == "example-la-mechanical" and screen == "proposals":
                assert page.locator("#sa-proposals-table .sure-table__row").count() == 4
                assert "GCM-P-2026-003" in page.locator("#sa-proposals-table").inner_text()
            if company_id == "example-la-mechanical" and screen == "commissions":
                assert page.locator("#sa-comm-table .sure-table__row").count() == 2
            if company_id == "example-la-mechanical" and screen == "project-te":
                assert page.locator("#sa-te-time-table .sure-table__row").count() >= 2
                assert page.locator("#sa-te-expense-table .sure-table__row").count() >= 1
            if company_id == "example-la-consulting" and screen == "self-employed-tax":
                text = page.locator("#sa-se-breakdown-table").inner_text()
                assert "Schedule C Net Profit" in text and "Owner Draws" in text
                assert "Q1" in page.locator("#sa-se-quarterly-table").inner_text()

    # Quick New items on the mechanical company (projects + inventory + payroll).
    _open_demo_company(page, "example-la-mechanical")
    _goto_screen(page, "overview")
    page.locator("#sa-toolbar-new").click()
    page.wait_for_timeout(150)
    for kind in ["proposal", "time-entry", "project-expense", "inventory-item", "inventory-receipt", "payroll-run", "employee"]:
        assert page.locator(f'#sa-toolbar-new-menu [data-quick-new="{kind}"], .sa-menu [data-quick-new="{kind}"]').count() >= 1, f"missing Quick New {kind}"
    page.keyboard.press("Escape")
    assert not errors, f"console errors during company UI sweep: {errors[:10]}"
    assert not page_errors, f"page errors during company UI sweep: {page_errors[:10]}"


def test_enterprise_settings_modules_users_and_demo_panel(enterprise_env):
    page = enterprise_env["page"]
    _open_demo_company(page, "example-la-restaurant")
    _open_settings(page, "modules")
    _assert_screen_ids(page, "settings modules", ["sa-mod-inventory", "sa-mod-payroll", "sa-mod-projects", "sa-mod-self-employed"])
    inv = page.locator("#sa-mod-inventory")
    assert inv.is_checked()
    inv.click()
    _poll(lambda: page.locator("#sa-mod-inventory").is_checked(), lambda value: value is False, timeout=12, message="inventory module toggle did not disable")
    page.locator("#sa-mod-inventory").click()
    _poll(lambda: page.locator("#sa-mod-inventory").is_checked(), bool, timeout=12, message="inventory module toggle did not re-enable")

    _open_settings(page, "users-roles")
    page.locator("#sa-settings-dialog .sure-table__row", has_text=OWNER_EMAIL).first.click()
    _assert_screen_ids(page, "users roles", ["sa-user-role-payroll_clerk", "sa-user-role-payroll_approver"])

    _open_settings(page, "example-company")
    panel_text = page.locator('#sa-settings-dialog [data-settings-panel="example-company"]').inner_text()
    for needle in ["Bayou Table Kitchens LLC", "Pelican Goods Retail LLC", "Bayou Advisory Consulting LLC", "Gulf Coast Mechanical Systems LLC", "152"]:
        assert needle in panel_text
    assert "Example Companies" in page.locator('#sa-settings-dialog [data-settings-section="example-company"]').inner_text()
    for company_id in ["example-la-restaurant", "example-la-retail", "example-la-consulting", "example-la-mechanical"]:
        assert page.locator(f'#sa-settings-dialog [data-demo-open="{company_id}"]').count() == 1
    _close_settings(page)


def test_enterprise_demo_clerk_login_isolation_and_ui_gating(enterprise_env):
    browser = enterprise_env["browser"]
    base = enterprise_env["base"]
    context = browser.new_context(viewport={"width": 1280, "height": 900})
    page = context.new_page()
    errors: list[str] = []
    page_errors: list[str] = []
    page.on("console", lambda msg: errors.append(f"{msg.type}: {msg.text}") if msg.type == "error" else None)
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.goto(base, wait_until="load")
    page.fill('form[aria-label="Sign in"] #field-email', enterprise_env["clerk_email"])
    page.fill('form[aria-label="Sign in"] #field-password', enterprise_env["clerk_password"])
    _submit(page, "Sign in")
    page.wait_for_selector("#sa-nav", timeout=20000)
    session = _api(page, "/api/session")["body"]["data"]
    ids = sorted(company["id"] for company in session["companies"])
    assert ids == ["example-la-mechanical", "example-la-restaurant", "example-la-retail"]
    assert all(company["isDemo"] for company in session["companies"])
    # Production company default is not visible or reachable.
    prod_session_res = context.request.get(f"{base}/api/session", headers={"x-company-id": "default"})
    assert prod_session_res.status == 200
    prod_session_data = prod_session_res.json()["data"]
    assert all(company["id"] != "default" for company in prod_session_data["companies"])
    prod_payroll_res = context.request.get(f"{base}/api/payroll/employees", headers={"x-company-id": "default"})
    assert prod_payroll_res.status == 404
    # Demo clerk sees Payroll but not Inventory/Projects groups, and Settings has no demo admin tab.
    nav_text = page.locator("#sa-nav").inner_text()
    assert "Payroll" in nav_text
    assert page.locator('#sa-nav [data-menu-trigger="inventory"]').count() == 0
    assert page.locator('#sa-nav [data-menu-trigger="projects"]').count() == 0
    _open_settings(page, "appearance")
    assert page.locator('#sa-settings-dialog [data-settings-section="example-company"]').count() == 0
    _close_settings(page)
    _goto_screen(page, "payroll-runs")
    _assert_screen_ids(page, "clerk payroll-runs", ["sa-pay-runs-table", "sa-pay-approve", "sa-pay-post"])
    assert page.locator("#sa-pay-post").is_disabled()
    # Clerk can prepare (new run button enabled) but cannot approve/post/reverse.
    assert page.locator("#sa-pay-new-run").is_enabled()
    assert page.locator("#sa-pay-approve").is_disabled()
    _goto_screen(page, "payroll-employees")
    assert page.locator("#sa-emp-new").is_enabled()
    assert not errors, f"console errors for clerk session: {errors[:10]}"
    assert not page_errors, f"page errors for clerk session: {page_errors[:10]}"
    context.close()


def test_enterprise_reports_layout_audit(enterprise_env):
    page = enterprise_env["page"]
    context = page.context
    audit_page = context.new_page()
    base = enterprise_env["base"]
    book_ids = enterprise_env["book_ids"]
    checks = [
        ("example-la-restaurant", "inventory-valuation", "Bayou Table Kitchens LLC"),
        ("example-la-restaurant", "inventory-reorder", "Bayou Table Kitchens LLC"),
        ("example-la-restaurant", "payroll-tax-summary", "Bayou Table Kitchens LLC"),
        ("example-la-retail", "inventory-reorder", "Pelican Goods Retail LLC"),
        ("example-la-retail", "payroll-tax-summary", "Pelican Goods Retail LLC"),
        ("example-la-mechanical", "inventory-serials", "Gulf Coast Mechanical Systems LLC"),
        ("example-la-mechanical", "project-profitability", "Gulf Coast Mechanical Systems LLC"),
        ("example-la-mechanical", "commission-statement", "Gulf Coast Mechanical Systems LLC"),
        ("example-la-consulting", "self-employed-tax", "Bayou Advisory Consulting LLC"),
    ]
    results = []
    for company_id, report_type, company_name in checks:
        book_id = book_ids[company_id]
        query = urllib.parse.urlencode(
            {
                "companyId": company_id,
                "bookId": book_id,
                "format": "html",
                "generatedAt": "2026-12-18T12:00:00.000Z",
                "taxYear": "2026",
                "filingStatus": "single",
                "asOf": "2026-12-18",
            }
        )
        url = f"{base}/api/reports/{report_type}?{query}"
        results.append(
            audit_url(
                audit_page,
                url,
                f"stage4:{report_type}:{company_id}",
                kind="report",
                headers={"x-company-id": company_id},
                expected_texts=[company_name],
                expected_scope=(company_id, book_id),
            )
        )
    # Proposal quote + payroll register/stub are entity documents; audit their
    # rendered sure-document HTML body layout (header checks are covered by API tests).
    proposals = _api(page, "/api/projects/proposals", company_id="example-la-mechanical")
    assert proposals["status"] == 200
    proposal_id = proposals["body"]["data"]["proposals"][0]["id"]
    mech_book = book_ids["example-la-mechanical"]
    quote_url = (
        f"{base}/api/projects/proposals/{urllib.parse.quote(proposal_id)}/document?"
        + urllib.parse.urlencode(
            {
                "companyId": "example-la-mechanical",
                "bookId": mech_book,
                "format": "html",
                "generatedAt": "2026-12-18T12:00:00.000Z",
            }
        )
    )
    quote_response = context.request.get(quote_url, headers={"x-company-id": "example-la-mechanical"})
    assert quote_response.status == 200
    results.append(
        audit_html(
            audit_page,
            quote_response.text(),
            "stage4:proposal-quote",
            kind="report",
            expected_texts=["Authorized signature", "Gulf Coast Mechanical Systems LLC"],
        )
    )
    runs = _api(page, "/api/payroll/runs", company_id="example-la-mechanical")
    posted = next(run for run in runs["body"]["data"]["runs"] if run["accountingStatus"] == "posted")
    employee_id = posted["lines"][0]["employeeId"]
    register_url = (
        f"{base}/api/payroll/runs/{urllib.parse.quote(posted['id'])}/register?"
        + urllib.parse.urlencode(
            {
                "companyId": "example-la-mechanical",
                "bookId": mech_book,
                "format": "html",
                "generatedAt": "2026-12-18T12:00:00.000Z",
            }
        )
    )
    register_response = context.request.get(register_url, headers={"x-company-id": "example-la-mechanical"})
    assert register_response.status == 200
    results.append(audit_html(audit_page, register_response.text(), "stage4:payroll-register", kind="report"))
    stub_url = (
        f"{base}/api/payroll/runs/{urllib.parse.quote(posted['id'])}/stubs/{urllib.parse.quote(employee_id)}?"
        + urllib.parse.urlencode(
            {
                "companyId": "example-la-mechanical",
                "bookId": mech_book,
                "format": "html",
                "generatedAt": "2026-12-18T12:00:00.000Z",
            }
        )
    )
    stub_response = context.request.get(stub_url, headers={"x-company-id": "example-la-mechanical"})
    assert stub_response.status == 200
    results.append(audit_html(audit_page, stub_response.text(), "stage4:payroll-stub", kind="report"))
    audit_page.close()
    failed = [item for item in results if item.get("status") != "PASS"]
    assert not failed, f"layout audit failures: {json.dumps(failed, default=str)[:3000]}"


def test_enterprise_desktop_tablet_phone_and_zero_console_errors(enterprise_env):
    page = enterprise_env["page"]
    errors = enterprise_env["console_errors"]
    page_errors = enterprise_env["page_errors"]
    viewports = {
        "desktop": (1280, 900),
        "tablet": (768, 1024),
        "phone": (390, 844),
    }
    plan = [
        ("example-la-mechanical", ["portfolio", "proposals", "project-te", "commissions", "payroll-runs", "inventory-items"]),
        ("example-la-restaurant", ["payroll-runs", "inventory-items", "inventory-counts"]),
        ("example-la-retail", ["inventory-movements", "payroll-settings"]),
        ("example-la-consulting", ["self-employed-tax"]),
    ]
    for viewport_name, (width, height) in viewports.items():
        page.set_viewport_size({"width": width, "height": height})
        page.wait_for_timeout(200)
        for company_id, screens in plan:
            _open_demo_company(page, company_id)
            for screen in screens:
                if screen == "portfolio" and width < 700:
                    # Portfolio is present on phone as nav direct link too.
                    pass
                _goto_screen(page, screen)
                _assert_unique_ids(page, f"{viewport_name}:{company_id}:{screen}")
                _assert_no_overflow(page, f"{viewport_name}:{company_id}:{screen}")
        _close_settings(page)
    assert not errors, f"console errors during viewport sweep: {errors[:10]}"
    assert not page_errors, f"page errors during viewport sweep: {page_errors[:10]}"


def test_enterprise_demo_reset_remove_never_touches_production(enterprise_env):
    page = enterprise_env["page"]
    old_password = enterprise_env["clerk_password"]
    _open_settings(page, "example-company")
    page.locator("#sa-demo-reset").click()
    page.locator("#sa-confirm-dialog #sa-confirm-confirm").first.wait_for(state="visible", timeout=8000)
    page.locator("#sa-confirm-dialog #sa-confirm-confirm").first.click()
    _poll(
        lambda: page.locator("#sa-demo-clerk-notice:not([hidden]) #sa-demo-clerk-password").inner_text().strip()
        if page.locator("#sa-demo-clerk-notice:not([hidden]) #sa-demo-clerk-password").count()
        else "",
        lambda value: len(value) >= 12 and value != old_password,
        timeout=30000,
        message="reset did not show rotated demo clerk credential",
    )
    new_password = page.locator("#sa-demo-clerk-notice #sa-demo-clerk-password").first.inner_text().strip()
    assert len(new_password) >= 12 and new_password != old_password
    _poll(
        lambda: page.locator("#sa-settings-dialog [data-demo-open]").count(),
        lambda n: n == 4,
        timeout=15000,
        message="reset did not restore all 4 demo company open buttons",
    )
    page.locator("#sa-demo-remove").click()
    page.locator("#sa-confirm-dialog #sa-confirm-confirm").first.wait_for(state="visible", timeout=8000)
    page.locator("#sa-confirm-dialog #sa-confirm-confirm").first.click()
    _poll(
        lambda: _api(page, "/api/demo/status")["body"]["data"]["status"]["companyStatus"],
        lambda value: value == "absent",
        timeout=30000,
        message="demo remove did not clear suite status",
    )
    _close_settings(page)
    session = _api(page, "/api/session")["body"]["data"]
    assert all(company["id"] != "example-la-mechanical" for company in session["companies"])
    assert any(company["id"] == "default" and not company.get("isDemo") for company in session["companies"])
    assert not enterprise_env["console_errors"], f"console errors: {enterprise_env['console_errors'][:10]}"
    assert not enterprise_env["page_errors"], f"page errors: {enterprise_env['page_errors'][:10]}"
