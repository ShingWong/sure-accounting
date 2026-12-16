# SPDX-License-Identifier: MIT
"""Committed sure-web-testing browser matrix for sure-accounting Phase 4B.

The runner owns host startup/teardown; this module drives the real UI through
sure-web-testing's BrowserManager (primary session) and independent Playwright
browser contexts for the second/third clients and mobile viewport. No named
password literals are stored here: the runner generates them at runtime.
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import struct
import subprocess
import time
from pathlib import Path

UI_URL = os.environ["SURE_ACCOUNTING_E2E_UI_URL"]
OWNER_EMAIL = os.environ["SURE_ACCOUNTING_E2E_OWNER_EMAIL"]
OWNER_PASSWORD = os.environ["SURE_ACCOUNTING_E2E_OWNER_PASSWORD"]
CONTROLLER_EMAIL = os.environ["SURE_ACCOUNTING_E2E_CONTROLLER_EMAIL"]
CONTROLLER_PASSWORD = os.environ["SURE_ACCOUNTING_E2E_CONTROLLER_PASSWORD"]
WORK = os.environ.get("SURE_ACCOUNTING_E2E_WORK", "")


def _ok(result: dict, what: str) -> dict:
    if result.get("status") != "ok":
        raise AssertionError(f"{what}: {result.get('error', result)}")
    return result


def _poll(fn, predicate=bool, timeout: float = 12.0, interval: float = 0.1, message: str = ""):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = fn()
            if predicate(last):
                return last
        except Exception as error:  # noqa: BLE001 - retry transient DOM states
            last = error
        time.sleep(interval)
    raise AssertionError(f"{message or 'condition not met'} (last={last!r})")


def _body(page) -> str:
    return page.inner_text("body")


def _wait_body(page, needle: str, timeout: float = 12.0) -> str:
    return _poll(lambda: _body(page), lambda text: needle in text, timeout=timeout, message=f"body never contained {needle!r}")


def _click_nav(page, label: str) -> None:
    page.locator("#sa-nav button", has_text=label).first.click()
    page.wait_for_timeout(120)


def _submit(page, form_title: str, button_text: str | None = None) -> None:
    form = page.locator(f'form[aria-label="{form_title}"]').first
    form.wait_for(state="visible", timeout=10000)
    button = form.locator('button[type="submit"]').first
    if button_text:
        button = form.locator("button", has_text=button_text).first
    button.click()


def _wait_form_value(page, selector: str, expected: str, timeout: float = 10.0) -> None:
    _poll(
        lambda: page.locator(selector).first.input_value(),
        lambda value: value == expected,
        timeout=timeout,
        message=f"{selector} never became {expected!r}",
    )


def _no_horizontal_overflow(page) -> bool:
    return page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1")


def _assert_print_document(target, expected_text: str) -> None:
    body = target.inner_text("body")
    if "@layer" in body or "--sure-" in body:
        raise AssertionError(f"raw CSS text rendered visibly in report body: {body[:160]!r}")
    if expected_text not in body:
        raise AssertionError(f"report body missing expected text {expected_text!r}")
    info = target.evaluate(
        """() => {
          const style = document.querySelector("head style");
          const meta = document.querySelector('meta[charset="utf-8"]');
          const cell = document.querySelector(".sure-table__cell");
          const padding = cell ? getComputedStyle(cell).paddingTop : null;
          const fontSize = cell ? getComputedStyle(cell).fontSize : null;
          const clippedRows = [];
          for (const sheet of document.querySelectorAll(".sure-document__sheet")) {
            const sr = sheet.getBoundingClientRect();
            for (const tr of sheet.querySelectorAll("tbody tr")) {
              const r = tr.getBoundingClientRect();
              if (r.height > 0 && (r.bottom > sr.bottom + 1 || r.top < sr.top - 1)) {
                clippedRows.push({ rowBottom: r.bottom, sheetBottom: sr.bottom });
              }
            }
          }
          const overflowSheets = [...document.querySelectorAll(".sure-document__sheet")]
            .filter((sheet) => sheet.scrollHeight > sheet.clientHeight + 1).length;
          return {
            style: Boolean(style && style.textContent.includes("@page")),
            lang: document.documentElement.lang,
            charset: Boolean(meta),
            padding,
            fontSize,
            clippedRows,
            overflowSheets,
          };
        }"""
    )
    if not info["style"] or info["lang"] != "en" or not info["charset"]:
        raise AssertionError(f"report HTML shell/style framing invalid: {info}")
    if info["clippedRows"] or info["overflowSheets"]:
        raise AssertionError(f"report rows clipped inside sheets: {info}")
    if info["fontSize"] is None or float(info["fontSize"].replace("px", "")) > 12:
        raise AssertionError(f"report cell font not compact: {info}")
    if info["padding"] is None or float(info["padding"].replace("px", "")) > 3:
        raise AssertionError(f"report cell padding not compact: {info}")


def _totp(secret_b32: str, timestamp: float | None = None) -> str:
    cleaned = secret_b32.strip().upper().replace("=", "")
    pad = "=" * ((8 - len(cleaned) % 8) % 8)
    key = base64.b32decode(cleaned + pad)
    counter = int((timestamp if timestamp is not None else time.time()) // 30)
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{code:06d}"


def _safe_totp(secret_b32: str) -> str:
    remaining = 30 - (time.time() % 30)
    if remaining < 2.0:
        time.sleep(remaining + 0.25)
    return _totp(secret_b32)


def _next_step_totp(secret_b32: str) -> str:
    # Wait for the next 30-second TOTP window so a freshly confirmed time step
    # cannot be replayed during verification.
    remaining = 30 - (time.time() % 30)
    time.sleep(remaining + 0.35)
    return _totp(secret_b32)


def _login(page, email: str, password: str) -> None:
    page.goto(UI_URL, wait_until="load")
    _poll(lambda: page.locator('form[aria-label="Sign in"]').count(), bool, timeout=15, message="login form did not appear")
    page.fill('form[aria-label="Sign in"] #field-email', email)
    page.fill('form[aria-label="Sign in"] #field-password', password)
    _submit(page, "Sign in")
    _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=20, message="app shell did not open")


def run_all_tests(mgr) -> list[tuple[str, str, str]]:
    results: list[tuple[str, str, str]] = []
    errors: list[str] = []

    def track(page, name: str, ignore: tuple[str, ...] = ()) -> None:
        page.on("pageerror", lambda err: errors.append(f"{name}: {err}"))
        def on_console(msg) -> None:
            if msg.type == "error" and not any(needle in msg.text for needle in ignore):
                errors.append(f"{name} console: {msg.text}")
        page.on("console", on_console)

    def step(name: str, fn) -> None:
        print(f"\n  -- {name} --")
        try:
            detail = fn()
            results.append((name, "PASS", "" if detail is None else str(detail)))
            print(f"  PASS {name}")
        except Exception as error:  # noqa: BLE001
            results.append((name, "FAIL", str(error)))
            print(f"  FAIL {name}: {error}")

    _ok(mgr.launch(headless=True, viewport={"width": 1280, "height": 900}), "launch")
    page = mgr.get_page()
    track(page, "owner")
    browser = page.context.browser
    extra_contexts = []
    page_b = None

    def new_context(viewport: dict | None = None, block_ws: bool = False):
        context = browser.new_context(viewport=viewport or {"width": 1280, "height": 900})
        if block_ws:
            context.add_init_script(
                """
                window.WebSocket = class DisabledWebSocket {
                  constructor() { throw new Error('websocket disabled by 409 test'); }
                };
                """
            )
        extra_contexts.append(context)
        return context

    def auth_load() -> str:
        _ok(mgr.goto(UI_URL), "goto")
        _poll(lambda: page.locator("form").count(), bool, timeout=15, message="auth forms did not render")
        return UI_URL

    step("load login view", auth_load)

    def register_owner() -> str:
        page.locator(".sa-auth button", has_text="Register").first.click()
        _poll(lambda: page.locator('form[aria-label="Create owner account"]').count(), bool, timeout=10, message="register form")
        page.fill('#field-displayName', "Owner")
        page.fill('#field-email', OWNER_EMAIL)
        page.fill('#field-password', OWNER_PASSWORD)
        _submit(page, "Create owner account")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=20, message="app shell after register")
        _wait_body(page, OWNER_EMAIL)
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=10, message="websocket live")
        db_path = Path(WORK) / "ledger.db"
        connection = sqlite3.connect(str(db_path), timeout=5)
        try:
            connection.execute("UPDATE users SET is_system_admin = 1 WHERE email = ?", (OWNER_EMAIL.lower(),))
            connection.commit()
        finally:
            connection.close()
        return "first-run owner registered (system_admin for gated backup/restore); session cookie + WS connected"

    step("register first-run owner", register_owner)

    def apply_coa() -> str:
        _poll(lambda: page.locator('form[aria-label="Apply sample chart of accounts"]').count(), bool, timeout=12, message="coa form")
        page.select_option('form[aria-label="Apply sample chart of accounts"] #field-templateId', "us-small-business-gaap")
        _submit(page, "Apply sample chart of accounts")
        _wait_body(page, "Applied us-small-business-gaap")
        _wait_body(page, "Business Checking")
        _wait_body(page, "Service Revenue")
        return "MIT COA template applied; tree-table rendered"

    step("apply COA and render tree-table", apply_coa)

    def add_and_update_account() -> str:
        page.fill('form[aria-label="Account"] #field-code', "1990")
        page.fill('form[aria-label="Account"] #field-name', "E2E Petty Cash")
        page.select_option('form[aria-label="Account"] #field-accountType', "CASH")
        page.fill('form[aria-label="Account"] #field-description', "Till drawer")
        _submit(page, "Account")
        _wait_body(page, "E2E Petty Cash")
        page.locator(".sure-tree-table__row", has_text="E2E Petty Cash").first.click()
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Petty Cash")
        page.fill('form[aria-label="Account"] #field-name', "E2E Petty Cash Updated")
        _submit(page, "Account")
        _wait_body(page, "E2E Petty Cash Updated")
        return "account added and version-fenced update persisted"

    step("account CRUD via generated form + tree", add_and_update_account)

    def settings_users_and_themes() -> str:
        _click_nav(page, "Settings")
        _wait_body(page, "Users & roles")
        theme_names = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"]
        for theme in theme_names:
            page.select_option("#sure-theme-switcher", theme)
            _poll(
                lambda: page.evaluate("() => document.getElementById('sure-ui-theme')?.dataset.sureTheme"),
                lambda value, theme=theme: value == theme,
                timeout=3,
                message=f"theme {theme}",
            )
        page.select_option("#sure-theme-switcher", "nord")
        page.fill('form[aria-label="Create user"] #field-email', CONTROLLER_EMAIL)
        page.fill('form[aria-label="Create user"] #field-password', CONTROLLER_PASSWORD)
        page.fill('form[aria-label="Create user"] #field-displayName', "Controller")
        page.select_option('form[aria-label="Create user"] #field-newRole', "controller")
        _submit(page, "Create user")
        _wait_body(page, CONTROLLER_EMAIL)
        _wait_body(page, "TOTP MFA enrollment")
        unique_ids = page.evaluate(
            "() => { const ids = [...document.querySelectorAll('[id]')].map((el) => el.id); "
            "return ids.length === new Set(ids).size; }"
        )
        if not unique_ids:
            raise AssertionError("settings screen rendered duplicate DOM ids")
        return "7 sure-ui themes switched; controller user created; unique DOM ids"

    step("settings themes and user management", settings_users_and_themes)

    def live_websocket_update() -> str:
        nonlocal page_b
        context_b = new_context()
        page_b = context_b.new_page()
        track(page_b, "controller")
        _login(page_b, CONTROLLER_EMAIL, CONTROLLER_PASSWORD)
        _wait_body(page_b, "E2E Petty Cash Updated")
        # Both clients are on Accounts; owner renames and controller sees the
        # push without a reload.
        page.locator("#sa-nav button", has_text="Accounts").first.click()
        page.wait_for_timeout(150)
        page.locator(".sure-tree-table__row", has_text="E2E Petty Cash Updated").first.click()
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Petty Cash Updated")
        page.fill('form[aria-label="Account"] #field-name', "E2E Sync Target")
        _submit(page, "Account")
        _wait_body(page, "E2E Sync Target")
        _poll(lambda: _body(page_b), lambda text: "E2E Sync Target" in text, timeout=8, message="controller did not receive live WS push")
        return "second session received account update live via WebSocket"

    step("live WebSocket push between two sessions", live_websocket_update)

    def dirty_edit_survives_store_update() -> str:
        page.locator("#sa-nav button", has_text="Accounts").first.click()
        page.wait_for_timeout(150)
        page.locator(".sure-tree-table__row", has_text="E2E Sync Target").first.click()
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Sync Target")
        page.fill('form[aria-label="Account"] #field-name', "Owner Unsaved Draft")
        # The second session adds an account, causing a WS store refresh while
        # the owner form is dirty; the dirty input must not be clobbered.
        page_b.fill('form[aria-label="Account"] #field-code', "1991")
        page_b.fill('form[aria-label="Account"] #field-name', "E2E Trigger Account")
        page_b.select_option('form[aria-label="Account"] #field-accountType', "ASSET")
        _submit(page_b, "Account")
        _wait_body(page_b, "E2E Trigger Account")
        page.wait_for_timeout(400)
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "Owner Unsaved Draft")
        return "dirty account edit preserved across WebSocket store refresh"

    step("dirty account edit survives store refresh", dirty_edit_survives_store_update)

    def conflict_409_resync() -> str:
        context_c = new_context(block_ws=True)
        page_c = context_c.new_page()
        track(page_c, "stale-client", ignore=("status of 409",))
        _login(page_c, CONTROLLER_EMAIL, CONTROLLER_PASSWORD)
        _wait_body(page_c, "E2E Sync Target")
        page_c.locator(".sure-tree-table__row", has_text="E2E Sync Target").first.click()
        _wait_form_value(page_c, 'form[aria-label="Account"] #field-name', "E2E Sync Target")
        # Owner advances the account version while the third client has no WS.
        page.locator("#sa-nav button", has_text="Accounts").first.click()
        page.wait_for_timeout(150)
        page.locator(".sure-tree-table__row", has_text="E2E Sync Target").first.click()
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Sync Target")
        page.fill('form[aria-label="Account"] #field-name', "E2E Conflict Final")
        _submit(page, "Account")
        _wait_body(page, "E2E Conflict Final")
        # Stale client submits with the previous expectedVersion -> 409.
        page_c.fill('form[aria-label="Account"] #field-name', "E2E Conflict Loser")
        _submit(page_c, "Account")
        _poll(lambda: page_c.locator("#sa-conflict-banner").is_visible(), bool, timeout=10, message="conflict banner")
        _wait_body(page_c, "Conflict detected (409)")
        _wait_body(page_c, "E2E Conflict Final")
        # The finally block from the failed mountForm must not clobber the
        # fresh resynced form with the stale expectedVersion (no 409 loop):
        # the editor is freshly reset instead of showing the stale submitted value.
        _wait_form_value(page_c, 'form[aria-label="Account"] #field-name', "")
        page_c.locator(".sure-tree-table__row", has_text="E2E Conflict Final").first.click()
        _wait_form_value(page_c, 'form[aria-label="Account"] #field-name', "E2E Conflict Final")
        page_c.fill('form[aria-label="Account"] #field-name', "E2E Conflict Recovered")
        _submit(page_c, "Account")
        _wait_body(page_c, "E2E Conflict Recovered")
        _poll(
            lambda: page_c.locator("#sa-conflict-banner").is_visible(),
            lambda visible: visible is False,
            timeout=8,
            message="conflict banner cleared after successful resynced update",
        )
        page_c.close()
        return "stale client got 409, resynced fresh form and next submit succeeded without a 409 loop"

    step("409 conflict detection and resync", conflict_409_resync)

    def journal_lifecycle() -> str:
        _click_nav(page_b, "Journals")
        _wait_body(page_b, "Journal composer")
        today = datetime.date.today().isoformat()
        page_b.fill('form[aria-label="Journal entry"] #field-description', "E2E Service Sale")
        page_b.fill('form[aria-label="Journal entry"] #field-num', "JE-E2E-1")
        page_b.fill('form[aria-label="Journal entry"] #field-postDate', today)
        editor = page_b.locator('form[aria-label="Journal lines"]')
        editor.wait_for(state="visible", timeout=10000)
        rows = editor.locator("tbody tr")
        rows.nth(0).locator("input").nth(0).fill("1010")
        rows.nth(0).locator("input").nth(2).fill("250.50")
        rows.nth(1).locator("input").nth(0).fill("4020")
        rows.nth(1).locator("input").nth(3).fill("250.50")
        _poll(lambda: _body(page_b), lambda text: "Balanced" in text, timeout=5, message="split editor never balanced")
        submit_label = page_b.locator('form[aria-label="Journal lines"] button[type="submit"]').first.inner_text().strip()
        if submit_label != "Save draft":
            raise AssertionError(f"split-line editor submit label was {submit_label!r}, expected 'Save draft'")
        _submit(page_b, "Journal entry", "Save draft")
        _wait_body(page_b, "E2E Service Sale")
        _poll(lambda: _body(page_b), lambda text: "draft" in text, timeout=8, message="draft status")
        # Owner approves and posts the controller's draft (SoD creator != approver).
        _click_nav(page, "Journals")
        _wait_body(page, "E2E Service Sale")
        page.locator(".sure-table__row", has_text="E2E Service Sale").first.click()
        _wait_body(page, "Journal ")
        _poll(lambda: page.locator('section[role="region"] button', has_text="Approve").count(), bool, timeout=8, message="approve action")
        page.locator('section[role="region"] button', has_text="Approve").first.click()
        _wait_body(page, "pending_approval")
        _poll(lambda: page.locator('section[role="region"] button', has_text="Post").count(), bool, timeout=8, message="post action")
        page.locator('section[role="region"] button', has_text="Post").first.click()
        _wait_body(page, "posted")
        # Second draft is voided by its creator.
        _click_nav(page_b, "Journals")
        page_b.fill('form[aria-label="Journal entry"] #field-description', "E2E Void Me")
        page_b.fill('form[aria-label="Journal entry"] #field-num', "JE-E2E-2")
        page_b.fill('form[aria-label="Journal entry"] #field-postDate', today)
        editor_b = page_b.locator('form[aria-label="Journal lines"]')
        rows_b = editor_b.locator("tbody tr")
        rows_b.nth(0).locator("input").nth(0).fill("1010")
        rows_b.nth(0).locator("input").nth(2).fill("10.00")
        rows_b.nth(1).locator("input").nth(0).fill("4020")
        rows_b.nth(1).locator("input").nth(3).fill("10.00")
        _poll(lambda: _body(page_b), lambda text: "Balanced" in text, timeout=5, message="second split editor balanced")
        _submit(page_b, "Journal entry", "Save draft")
        _wait_body(page_b, "E2E Void Me")
        page_b.locator(".sure-table__row", has_text="E2E Void Me").first.click()
        _poll(lambda: page_b.locator('section[role="region"] button', has_text="Void").count(), bool, timeout=8, message="void action")
        page_b.locator('section[role="region"] button', has_text="Void").first.click()
        _wait_body(page_b, "voided")
        # Owner reverses the posted entry.
        _click_nav(page, "Journals")
        page.locator(".sure-table__row", has_text="E2E Service Sale").first.click()
        _poll(lambda: page.locator('section[role="region"] button', has_text="Reverse").count(), bool, timeout=8, message="reverse action")
        page.locator('section[role="region"] button', has_text="Reverse").first.click()
        _poll(lambda: _body(page), lambda text: "Reversal of E2E Service Sale" in text, timeout=10, message="reversal row")
        return "draft -> approve -> post -> void -> reverse lifecycle across two users"

    step("journal draft/approve/post/void/reverse", journal_lifecycle)

    def split_line_exact_decimals() -> str:
        _click_nav(page_b, "Journals")
        _wait_body(page_b, "Journal composer")
        today = datetime.date.today().isoformat()
        page_b.fill('form[aria-label="Journal entry"] #field-description', "E2E KWD Exact")
        page_b.fill('form[aria-label="Journal entry"] #field-num', "JE-KWD-1")
        page_b.fill('form[aria-label="Journal entry"] #field-postDate', today)
        page_b.fill('form[aria-label="Journal entry"] #field-currency', "USD")
        editor = page_b.locator('form[aria-label="Journal lines"]')
        editor.wait_for(state="visible", timeout=10000)
        rows = editor.locator("tbody tr")
        rows.nth(0).locator("input").nth(0).fill("1010")
        rows.nth(0).locator("input").nth(2).fill("1.005")
        rows.nth(1).locator("input").nth(0).fill("4020")
        rows.nth(1).locator("input").nth(3).fill("1.005")
        _poll(
            lambda: page_b.locator('form[aria-label="Journal lines"] button[type="submit"]').is_disabled(),
            bool,
            timeout=5,
            message="USD 1.005 should be rejected as over-precision",
        )
        _wait_body(page_b, "Invalid amount")
        # Switching to a 3-decimal currency re-renders the exact BigInt editor
        # and accepts 1.005 + 1.005 = 2.010.
        page_b.fill('form[aria-label="Journal entry"] #field-currency', "KWD")
        _poll(lambda: _body(page_b), lambda text: "Balanced" in text, timeout=6, message="KWD split editor never balanced")
        rows_kwd = page_b.locator('form[aria-label="Journal lines"] tbody tr')
        rows_kwd.nth(0).locator("input").nth(2).wait_for(state="visible")
        _submit(page_b, "Journal entry", "Save draft")
        _wait_body(page_b, "E2E KWD Exact")
        _poll(
            lambda: page_b.locator(".sure-table__row", has_text="E2E KWD Exact").first.inner_text(),
            lambda text: "draft" in text,
            timeout=8,
            message="KWD draft row",
        )
        return "1.005 rejected for USD and accepted exactly for 3-decimal KWD"

    step("split line exact decimal arithmetic", split_line_exact_decimals)

    def reports() -> str:
        _click_nav(page, "Register")
        _wait_body(page, "Account register")
        page.select_option('form[aria-label="Account register"] #field-account', "1010")
        _submit(page, "Account register")
        _wait_body(page, "E2E Service Sale")
        _wait_body(page, "closing")
        _click_nav(page, "Trial Balance")
        _wait_body(page, "Trial balance")
        page.fill('form[aria-label="Trial balance"] #field-currency', "USD")
        _submit(page, "Trial balance")
        _wait_body(page, "BALANCED")
        _wait_body(page, "debit 0.00")
        _wait_body(page, "credit 0.00")
        return "register and trial balance balanced after reversal (net zero)"

    step("register and trial balance", reports)

    def reports_export() -> str:
        _click_nav(page, "Reports")
        _wait_body(page, "Reports & exports")
        _poll(lambda: page.locator('form[aria-label="Generate report"]').count(), bool, timeout=10, message="report query form")
        base_currency = page.evaluate(
            "async () => (await (await fetch('/api/session')).json()).data.baseCurrency"
        )
        page.select_option('form[aria-label="Generate report"] #field-reportType', "journal-register")
        page.select_option('form[aria-label="Generate report"] #field-currency', base_currency)
        page.fill('form[aria-label="Generate report"] #field-fromDate', "2026-01-01")
        page.fill('form[aria-label="Generate report"] #field-toDate', "2026-12-31")
        _submit(page, "Generate report")
        _wait_body(page, "Journal Entry Register")
        _wait_body(page, "E2E Service Sale")
        # Export HTML (print-ready @page artifact) through the download flow.
        with page.expect_download() as html_download_info:
            page.locator('button', has_text="Download HTML").first.click()
        html_download = html_download_info.value
        html_path = Path(WORK) / "report-journal-register.html"
        html_download.save_as(str(html_path))
        html_text = html_path.read_text(encoding="utf-8")
        if "@page" not in html_text or "sure-document__sheet" not in html_text:
            raise AssertionError("downloaded HTML report is not point-accurate sure-document output")
        if "Journal Entry Register" not in html_text:
            raise AssertionError("downloaded HTML report missing expected title")
        # Export CSV and JSON download flows.
        with page.expect_download() as csv_download_info:
            page.locator('button', has_text="Download CSV").first.click()
        csv_download = csv_download_info.value
        csv_path = Path(WORK) / "report-journal-register.csv"
        csv_download.save_as(str(csv_path))
        csv_text = csv_path.read_text(encoding="utf-8")
        if not csv_text.startswith("Date,Journal / Ref,Status"):
            raise AssertionError(f"unexpected CSV report header: {csv_text[:120]!r}")
        with page.expect_download() as json_download_info:
            page.locator('button', has_text="Download JSON").first.click()
        json_download = json_download_info.value
        json_path = Path(WORK) / "report-journal-register.json"
        json_download.save_as(str(json_path))
        parsed = json.loads(json_path.read_text(encoding="utf-8"))
        if parsed.get("reportType") != "journal-register" or parsed.get("guardStatus") != "passed":
            raise AssertionError("downloaded JSON report envelope was invalid")
        # Open the downloaded HTML file in a real browser page and verify shell,
        # style execution, zero raw CSS body text and zero clipped rows.
        html_page = page.context.new_page()
        html_page.goto(html_path.as_uri(), wait_until="load")
        _assert_print_document(html_page, "E2E Service Sale")
        if html_page.locator("head style").count() == 0:
            raise AssertionError("downloaded HTML has no <style> element in <head>")
        html_page.close()
        # Open print view uses query-scoped scope params and renders in a popup.
        with page.expect_popup() as popup_info:
            page.locator('button', has_text="Open print view").first.click()
        popup = popup_info.value
        popup.wait_for_load_state("load")
        _assert_print_document(popup, "E2E Service Sale")
        if "format=html" not in popup.url or "companyId=" not in popup.url or "bookId=" not in popup.url:
            raise AssertionError(f"print view URL missing html/scope query params: {popup.url}")
        popup.close()
        return "Reports screen preview + HTML/CSV/JSON downloads, opened HTML & print view with style/CSP framing and zero raw CSS/clipped rows"

    step("reports screen and export downloads", reports_export)

    def company_b_print_view() -> str:
        seed_script = Path(__file__).resolve().parent / "seed_company_b.mjs"
        seeded = subprocess.run(
            [
                "node",
                str(seed_script),
                str(Path(WORK) / "ledger.db"),
                OWNER_EMAIL,
            ],
            cwd=str(Path.cwd()),
            env={**os.environ, "NODE_NO_WARNINGS": "1"},
            capture_output=True,
            text=True,
            timeout=60,
        )
        if seeded.returncode != 0:
            raise AssertionError(f"seed_company_b failed: {seeded.stdout}{seeded.stderr}")
        ids = json.loads(seeded.stdout.strip().splitlines()[-1])
        page.reload(wait_until="load")
        _wait_body(page, "E2E Conflict Recovered")
        _click_nav(page, "Settings")
        _wait_body(page, "Users & roles")
        _poll(
            lambda: page.locator('form[aria-label="Active company"]').count(),
            bool,
            timeout=10,
            message="company switch form did not render",
        )
        page.select_option('form[aria-label="Active company"] #field-companyId', ids["companyBId"])
        _submit(page, "Active company", "Switch company")
        _poll(
            lambda: page.locator('form[aria-label="Active company"] #field-companyId').input_value(),
            lambda value: value == ids["companyBId"],
            timeout=12,
            message="active company did not switch to company-b",
        )
        _click_nav(page, "Reports")
        _wait_body(page, "Reports & exports")
        _poll(
            lambda: page.locator('form[aria-label="Generate report"]').count(),
            bool,
            timeout=10,
            message="report form for company B",
        )
        page.select_option('form[aria-label="Generate report"] #field-reportType', "trial-balance")
        page.fill('form[aria-label="Generate report"] #field-asOf', "2026-12-31")
        _submit(page, "Generate report")
        _wait_body(page, "B Revenue")
        _wait_body(page, "777.77")
        with page.expect_popup() as popup_info:
            page.locator('button', has_text="Open print view").first.click()
        popup = popup_info.value
        popup.wait_for_load_state("load")
        _assert_print_document(popup, "B Revenue")
        if "companyId=company-b" not in popup.url:
            raise AssertionError(f"Company B print URL missing query scope: {popup.url}")
        if "E2E Service Sale" in popup.inner_text("body"):
            raise AssertionError("Company B print view leaked Company A data")
        popup.close()
        # Switch back to the primary company for subsequent steps.
        _click_nav(page, "Settings")
        _wait_body(page, "Users & roles")
        _poll(
            lambda: page.locator('form[aria-label="Active company"]').count(),
            bool,
            timeout=10,
            message="company switch form after company B",
        )
        page.select_option('form[aria-label="Active company"] #field-companyId', ids["companyAId"])
        _submit(page, "Active company", "Switch company")
        _poll(
            lambda: page.locator('form[aria-label="Active company"] #field-companyId').input_value(),
            lambda value: value == ids["companyAId"],
            timeout=12,
            message="active company did not switch back",
        )
        return "Company B switched active scope; print view URL carries companyId/bookId and renders Company B data with no Company A leak"

    step("Company B print view scope", company_b_print_view)

    def periods() -> str:
        _click_nav(page, "Periods")
        _wait_body(page, "Open accounting period")
        page.fill('form[aria-label="Open accounting period"] #field-name', "2026-01")
        page.fill('form[aria-label="Open accounting period"] #field-startDate', "2026-01-01")
        page.fill('form[aria-label="Open accounting period"] #field-endDate', "2026-01-31")
        _submit(page, "Open accounting period")
        _wait_body(page, "2026-01")
        page.locator(".sure-table__row", has_text="2026-01").first.click()
        _poll(lambda: page.locator('section[role="region"] button', has_text="Hard close").count(), bool, timeout=8, message="hard close action")
        page.locator('section[role="region"] button', has_text="Hard close").first.click()
        _wait_body(page, "hard_closed")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="2026-01").first.locator("td").nth(3).inner_text().strip(),
            lambda status: status == "hard_closed",
            timeout=8,
            message="period row hard_closed",
        )
        _poll(lambda: page.locator('section[role="region"] button', has_text="Reopen").count(), bool, timeout=8, message="reopen action")
        page.locator('section[role="region"] button', has_text="Reopen").first.click()
        _poll(
            lambda: page.locator(".sure-table__row", has_text="2026-01").first.locator("td").nth(3).inner_text().strip(),
            lambda status: status == "open",
            timeout=8,
            message="period row status never transitioned to open",
        )
        _wait_body(page, "Active locks")
        return "period opened, hard-closed and reopened (row status hard_closed -> open); active lock inspector rendered"

    step("periods and locks", periods)

    def year_end_close_ui() -> str:
        _click_nav(page, "Periods")
        _wait_body(page, "Open accounting period")
        page.locator(".sure-table__row", has_text="2026-01").first.click()
        _poll(lambda: page.locator('section[role="region"] button', has_text="Year-end close").count(), bool, timeout=8, message="year-end close action")
        page.locator('section[role="region"] button', has_text="Year-end close").first.click()
        _poll(
            lambda: page.locator(".sure-table__row", has_text="2026-01").first.locator("td").nth(3).inner_text().strip(),
            lambda status: status == "hard_closed",
            timeout=10,
            message="period row did not transition to hard_closed via Year-end close",
        )
        _wait_body(page, "hard_closed")
        return "year-end close UI action closed the period and reloaded the row as hard_closed"

    step("year-end close UI", year_end_close_ui)

    def worm_rbac_denial() -> str:
        _click_nav(page_b, "WORM")
        _wait_body(page_b, "WORM archival")
        _wait_body(page_b, "Sync requires company_owner or system_admin")
        for label in ("Sync pending", "Create backup", "Restore backup"):
            if page_b.locator("button", has_text=label).count() != 0:
                raise AssertionError(f"read-only controller unexpectedly sees admin button {label!r}")
        return "read-only controller sees WORM verify/proof but no sync/backup/restore admin buttons"

    step("WORM RBAC denial in UI", worm_rbac_denial)

    def worm_ui() -> str:
        _click_nav(page, "WORM")
        _wait_body(page, "WORM archival")
        _wait_body(page, "WORM outbox")
        _poll(lambda: _body(page), lambda text: "Mode" in text and "strict" in text, timeout=10, message="WORM status did not load strict mode")
        page.locator('section[role="region"] button', has_text="Sync pending").first.click()
        _poll(
            lambda: page.locator("pre.sa-pre").first.inner_text(),
            lambda text: "\"synced\"" in text,
            timeout=15,
            message="WORM sync result not rendered",
        )
        _submit(page, "Verify WORM chain", "Verify WORM")
        _poll(
            lambda: page.locator("pre.sa-pre").first.inner_text(),
            lambda text: "\"ok\": true" in text and "\"mode\": \"db-vs-s3\"" in text,
            timeout=25,
            message="WORM verify result not rendered",
        )
        posted_txs = page.evaluate(
            "async () => { const r = await fetch('/api/transactions?statuses=posted'); "
            "const j = await r.json(); return (j.data?.transactions ?? []).map((t) => ({id: t.id, description: t.description})); }"
        )
        target = next((tx for tx in posted_txs if tx.get("description") == "E2E Service Sale"), None)
        if target is None:
            target = next((tx for tx in posted_txs if tx.get("description")), None)
        if target is None:
            raise AssertionError("no posted transaction available for WORM proof export")
        page.fill('form[aria-label="Export WORM proof"] #field-wormProofTx', target["id"])
        _submit(page, "Export WORM proof", "Export proof")
        _poll(
            lambda: page.locator("pre.sa-pre").first.inner_text(),
            lambda text: "\"verified\": true" in text and "tx.posted" in text,
            timeout=20,
            message="WORM proof not rendered",
        )
        page.select_option('form[aria-label="Create WORM backup"] #field-wormBackupMode', "full")
        page.select_option('form[aria-label="Create WORM backup"] #field-wormBackupGranularity', "monthly")
        page.fill('form[aria-label="Create WORM backup"] #field-wormBackupDate', "2026-12-15")
        page.fill('form[aria-label="Create WORM backup"] #field-wormBackupRetentionDays', "30")
        _submit(page, "Create WORM backup", "Create backup")
        backup_text = _poll(
            lambda: page.locator("pre.sa-pre").first.inner_text(),
            lambda text: "manifestId" in text and "epoch-2026-12" in text,
            timeout=30,
            message="WORM backup result not rendered",
        )
        backup = json.loads(backup_text)
        page.fill('form[aria-label="Restore WORM backup"] #field-wormRestoreManifest', backup["manifestId"])
        page.select_option('form[aria-label="Restore WORM backup"] #field-wormRestoreReplay', "true")
        secret_key = (Path(WORK) / "offline-keys" / "backup-secret-key.json").read_text(encoding="utf-8")
        page.fill('form[aria-label="Restore WORM backup"] #field-wormRestoreSecretKey', secret_key)
        _submit(page, "Restore WORM backup", "Restore backup")
        restore_text = _poll(
            lambda: page.locator("pre.sa-pre").first.inner_text(),
            lambda text: "\"restored\": true" in text,
            timeout=30,
            message="WORM restore result not rendered",
        )
        restore_result = json.loads(restore_text)
        if not restore_result.get("replay") or not restore_result["replay"].get("ok"):
            raise AssertionError(f"restore replay did not succeed: {restore_result}")
        if not restore_result.get("sessionsInvalidated"):
            raise AssertionError("restore did not invalidate sessions")
        # Restore invalidates all sessions; sign the owner back in for later steps.
        _login(page, OWNER_EMAIL, OWNER_PASSWORD)
        _wait_body(page, "WORM")
        return "WORM screen: status strict, sync, full verify, proof export, encrypted backup and replay=true restore (sessions invalidated)"

    step("WORM archival UI flows", worm_ui)

    def worm_certificate_ui() -> str:
        _click_nav(page, "Reports")
        _wait_body(page, "Reports & exports")
        _poll(
            lambda: page.locator('form[aria-label="Generate report"]').count(),
            bool,
            timeout=10,
            message="report form for worm certificate",
        )
        page.select_option('form[aria-label="Generate report"] #field-reportType', "worm-certificate")
        _submit(page, "Generate report")
        _wait_body(page, "WORM Provenance Verification Certificate")
        _wait_body(page, "tx.posted")
        with page.expect_popup() as popup_info:
            page.locator('button', has_text="Open print view").first.click()
        popup = popup_info.value
        popup.wait_for_load_state("load")
        popup_text = popup.inner_text("body")
        if "@layer" in popup_text or "tx.posted" not in popup_text:
            raise AssertionError("worm-certificate print view missing chain entry or leaked raw CSS")
        if "WORM Provenance Verification Certificate" not in popup_text:
            raise AssertionError("worm-certificate print view missing title")
        popup.close()
        return "worm-certificate report generated in UI with verified tx.posted rows and print-ready HTML"

    step("WORM certificate report UI flow", worm_certificate_ui)

    def gnucash() -> str:
        _click_nav(page, "GnuCash")
        _wait_body(page, "GnuCash import / export")
        _wait_body(page, "Import GnuCash XML or SQLite")
        with page.expect_download() as download_info:
            _submit(page, "Export GnuCash file")
        download = download_info.value
        _wait_body(page, "Exported")
        exported = Path(WORK) / "账簿-export.gnucash"
        download.save_as(str(exported))
        page.locator('input[type="file"]').set_input_files(str(exported))
        page.locator('button', has_text="Import file").first.click()
        result_text = _poll(
            lambda: page.locator('section', has_text="Import GnuCash XML or SQLite").locator("pre").first.inner_text(),
            lambda text: "transactionsSkipped" in text or "accountsReused" in text,
            timeout=15,
            message="GnuCash import result never rendered",
        )
        result = json.loads(result_text)
        if result.get("dryRun") is not False:
            raise AssertionError(f"GnuCash import did not complete: {result}")
        if "path" in result:
            raise AssertionError("GnuCash import response leaked temporary path")
        return "GnuCash export downloaded and re-imported from a non-Latin filename via the UI"

    step("GnuCash screen", gnucash)

    def real_totp_mfa() -> str:
        mfa_email = "mfa-e2e@example.test"
        mfa_password = f"Mfa-{secrets.token_hex(4)}A1"
        _click_nav(page, "Settings")
        _wait_body(page, "Users & roles")
        page.fill('form[aria-label="Create user"] #field-email', mfa_email)
        page.fill('form[aria-label="Create user"] #field-password', mfa_password)
        page.fill('form[aria-label="Create user"] #field-displayName', "MFA User")
        page.select_option('form[aria-label="Create user"] #field-newRole', "company_owner")
        _submit(page, "Create user")
        _wait_body(page, mfa_email)

        context_mfa = new_context()
        page_mfa = context_mfa.new_page()
        track(page_mfa, "mfa-user")
        _login(page_mfa, mfa_email, mfa_password)
        _click_nav(page_mfa, "Settings")
        _wait_body(page_mfa, "TOTP MFA enrollment")
        page_mfa.locator('section[role="region"] button', has_text="Enroll MFA").first.click()
        enrollment_text = _poll(
            lambda: page_mfa.locator("pre.sa-pre").first.inner_text(),
            lambda text: "otpauthUri" in text,
            timeout=11,
            message="MFA enrollment secret never rendered",
        )
        enrollment = json.loads(enrollment_text)
        secret = enrollment["secret"]
        _poll(
            lambda: page_mfa.locator('form[aria-label="Confirm MFA enrollment"]').count(),
            bool,
            timeout=8,
            message="MFA confirm form",
        )
        page_mfa.fill('form[aria-label="Confirm MFA enrollment"] #field-confirmCode', _safe_totp(secret))
        _submit(page_mfa, "Confirm MFA enrollment")
        _wait_body(page_mfa, "MFA enabled.")
        _click_nav(page_mfa, "Sign out")
        _poll(lambda: page_mfa.locator('form[aria-label="Sign in"]').count(), bool, timeout=10, message="login after MFA enrollment")
        page_mfa.fill('form[aria-label="Sign in"] #field-email', mfa_email)
        page_mfa.fill('form[aria-label="Sign in"] #field-password', mfa_password)
        _submit(page_mfa, "Sign in")
        _poll(
            lambda: page_mfa.locator('form[aria-label="Two-factor verification"]').count(),
            bool,
            timeout=12,
            message="MFA challenge form",
        )
        # Pending-MFA state must survive a full page reload.
        page_mfa.reload(wait_until="load")
        _poll(
            lambda: page_mfa.locator('form[aria-label="Two-factor verification"]').count(),
            bool,
            timeout=12,
            message="MFA challenge form after reload",
        )
        page_mfa.fill('form[aria-label="Two-factor verification"] #field-code', _next_step_totp(secret))
        _submit(page_mfa, "Two-factor verification")
        _poll(lambda: page_mfa.locator("#sa-nav").count(), bool, timeout=15, message="app shell after MFA verify")
        _click_nav(page_mfa, "Settings")
        _wait_body(page_mfa, "Users & roles")
        page_mfa.fill('form[aria-label="Disable MFA"] #field-disableCode', enrollment["recoveryCodes"][1])
        _submit(page_mfa, "Disable MFA")
        _wait_body(page_mfa, "MFA disabled.")
        _click_nav(page_mfa, "Sign out")
        _poll(lambda: page_mfa.locator('form[aria-label="Sign in"]').count(), bool, timeout=10, message="login after disable MFA")
        page_mfa.fill('form[aria-label="Sign in"] #field-email', mfa_email)
        page_mfa.fill('form[aria-label="Sign in"] #field-password', mfa_password)
        _submit(page_mfa, "Sign in")
        _poll(lambda: page_mfa.locator("#sa-nav").count(), bool, timeout=15, message="login without MFA after disable")
        return "real TOTP enroll/confirm, pending-MFA reload, TOTP verify and disable"

    step("real TOTP MFA flow", real_totp_mfa)

    def mobile_matrix() -> str:
        context_m = new_context(viewport={"width": 390, "height": 844})
        page_m = context_m.new_page()
        track(page_m, "mobile")
        _login(page_m, OWNER_EMAIL, OWNER_PASSWORD)
        _wait_body(page_m, "E2E Conflict Recovered")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("accounts screen overflows horizontally on mobile")
        _click_nav(page_m, "Journals")
        _wait_body(page_m, "Journal composer")
        if page_m.locator('form[aria-label="Journal lines"]').locator('xpath=ancestor::div[contains(@class,"sa-table-wrap")]').count() == 0:
            raise AssertionError("split-line editor is not wrapped in .sa-table-wrap")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("journals screen overflows horizontally on mobile")
        _click_nav(page_m, "Register")
        _wait_body(page_m, "Account register")
        page_m.select_option('form[aria-label="Account register"] #field-account', "1010")
        _submit(page_m, "Account register")
        _wait_body(page_m, "E2E Service Sale")
        _click_nav(page_m, "Trial Balance")
        _wait_body(page_m, "Trial balance")
        _submit(page_m, "Trial balance")
        _wait_body(page_m, "BALANCED")
        _click_nav(page_m, "Periods")
        _wait_body(page_m, "2026-01")
        _click_nav(page_m, "WORM")
        _wait_body(page_m, "WORM archival")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("WORM screen overflows horizontally on mobile")
        _click_nav(page_m, "Reports")
        _wait_body(page_m, "Reports & exports")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("reports screen overflows horizontally on mobile")
        _poll(lambda: page_m.locator('form[aria-label="Generate report"]').count(), bool, timeout=10, message="mobile report form")
        page_m.select_option('form[aria-label="Generate report"] #field-reportType', "trial-balance")
        page_m.select_option('form[aria-label="Generate report"] #field-comparative', "true")
        page_m.fill('form[aria-label="Generate report"] #field-asOf', "2026-12-31")
        _submit(page_m, "Generate report")
        _wait_body(page_m, "PRIOR")
        _wait_body(page_m, "4,321.00")
        _poll(lambda: page_m.locator(".sure-table__row").count(), lambda count: count > 0, timeout=10, message="mobile comparative report rows")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("mobile comparative report overflows horizontally")
        _click_nav(page_m, "Subledgers")
        _wait_body(page_m, "Customers and vendors")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("subledgers screen overflows horizontally on mobile")
        _click_nav(page_m, "Settings")
        _wait_body(page_m, "Appearance")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("settings screen overflows horizontally on mobile")
        page_m.close()
        return "390x844 mobile: accounts, journals, register, trial balance, periods, reports, subledgers, settings"

    step("mobile viewport GL screens", mobile_matrix)

    def subledger_rbac_denial() -> str:
        auditor_email = "auditor-e2e@example.test"
        auditor_password = f"Aud-{secrets.token_hex(4)}A1"
        _click_nav(page, "Settings")
        _wait_body(page, "Users & roles")
        page.fill('form[aria-label="Create user"] #field-email', auditor_email)
        page.fill('form[aria-label="Create user"] #field-password', auditor_password)
        page.fill('form[aria-label="Create user"] #field-displayName', "Auditor")
        page.select_option('form[aria-label="Create user"] #field-newRole', "auditor")
        _submit(page, "Create user")
        _wait_body(page, auditor_email)
        context_aud = new_context()
        page_aud = context_aud.new_page()
        track(page_aud, "auditor", ignore=("403 (Forbidden)",))
        _login(page_aud, auditor_email, auditor_password)
        _click_nav(page_aud, "Subledgers")
        _wait_body(page_aud, "Customers and vendors")
        mutation_forms = [
            "New customer", "New vendor", "New invoice or bill", "Invoice/bill workflow",
            "Apply invoice or bill payment", "Import bank statement", "Match and reconcile",
            "Exchange rate / FX actions", "Budget setup", "Recurring journal",
            "AI document ingestion", "Review AI proposal",
        ]
        for form_title in mutation_forms:
            if page_aud.locator(f'form[aria-label="{form_title}"]').count() != 0:
                raise AssertionError(f"read-only auditor unexpectedly sees mutation form {form_title}")
        denied = page_aud.evaluate(
            """async () => {
              const session = await (await fetch('/api/session')).json();
              const response = await fetch('/api/customers', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-csrf-token': session.data.csrfToken },
                body: JSON.stringify({ name: 'Forbidden Auditor Customer' }),
              });
              return { status: response.status, body: await response.json() };
            }"""
        )
        if denied["status"] != 403 or denied["body"].get("code") != "E_AUTH_DENIED":
            raise AssertionError(f"auditor mutation was not denied: {denied}")
        page_aud.close()
        return "auditor sees subledger read lists but zero mutation forms; POST /api/customers -> 403 E_AUTH_DENIED"

    step("Subledger RBAC denial in UI", subledger_rbac_denial)

    def subledgers_ui() -> str:
        context_sub = new_context()
        page_ctrl = context_sub.new_page()
        track(page_ctrl, "subledger-controller", ignore=("403 (Forbidden)",))
        _login(page_ctrl, CONTROLLER_EMAIL, CONTROLLER_PASSWORD)
        # Real MFA is required for auth-active AI approval; enroll + confirm TOTP now.
        _click_nav(page_ctrl, "Settings")
        _wait_body(page_ctrl, "Users & roles")
        if page_ctrl.locator('section[role="region"] button', has_text="Enroll MFA").count() == 0:
            raise AssertionError("controller MFA enrollment action missing")
        page_ctrl.locator('section[role="region"] button', has_text="Enroll MFA").first.click()
        enrollment_text = _poll(
            lambda: page_ctrl.locator("pre.sa-pre").first.inner_text(),
            lambda text: "otpauthUri" in text,
            timeout=11,
            message="controller MFA enrollment secret never rendered",
        )
        controller_secret = json.loads(enrollment_text)["secret"]
        page_ctrl.fill('form[aria-label="Confirm MFA enrollment"] #field-confirmCode', _safe_totp(controller_secret))
        _submit(page_ctrl, "Confirm MFA enrollment")
        _wait_body(page_ctrl, "MFA enabled.")
        _click_nav(page, "Subledgers")
        _wait_body(page, "Customers and vendors")
        _click_nav(page_ctrl, "Subledgers")
        _wait_body(page_ctrl, "Customers and vendors")

        def fetch_json(page_obj, path: str):
            return page_obj.evaluate(
                "async (path) => { const response = await fetch(path); return await response.json(); }",
                path,
            )

        # Contacts + live cross-session push.
        page.fill('form[aria-label="New customer"] #field-customerName', "E2E Sub Customer")
        page.fill('form[aria-label="New customer"] #field-customerEmail', "sub@example.test")
        _submit(page, "New customer", "Add customer")
        _wait_body(page, "E2E Sub Customer")
        _poll(
            lambda: _body(page_ctrl),
            lambda text: "E2E Sub Customer" in text,
            timeout=8,
            message="controller did not receive live customer push",
        )
        page.fill('form[aria-label="New vendor"] #field-vendorName', "E2E Sub Vendor")
        page.fill('form[aria-label="New vendor"] #field-vendorTaxId', "12-3456789")
        page.select_option('form[aria-label="New vendor"] #field-vendorIs1099', "true")
        _submit(page, "New vendor", "Add vendor")
        _wait_body(page, "E2E Sub Vendor")

        customers = fetch_json(page, "/api/customers")["data"]["customers"]
        vendors = fetch_json(page, "/api/vendors")["data"]["vendors"]
        customer_id = next(item["id"] for item in customers if item["name"] == "E2E Sub Customer")
        vendor_id = next(item["id"] for item in vendors if item["name"] == "E2E Sub Vendor")

        # Invoice + bill draft creation through generated forms.
        inv_form = 'form[aria-label="New invoice or bill"]'
        page.select_option(f"{inv_form} #field-invoiceDocType", "invoice")
        page.fill(f"{inv_form} #field-invoiceNumber", "E2E-INV-1")
        page.fill(f"{inv_form} #field-invoiceContactId", customer_id)
        page.fill(f"{inv_form} #field-invoiceIssueDate", "2026-03-01")
        page.fill(f"{inv_form} #field-invoiceDueDate", "2026-04-01")
        page.fill(f"{inv_form} #field-invoiceCurrency", "USD")
        page.fill(
            f"{inv_form} #field-invoiceLines",
            '[{"account":"4020","description":"UI services","amount":"100.00"}]',
        )
        _submit(page, "New invoice or bill", "Create draft")
        _wait_body(page, "E2E-INV-1")
        _poll(
            lambda: _body(page_ctrl),
            lambda text: "E2E-INV-1" in text,
            timeout=8,
            message="controller did not receive live invoice push",
        )
        page.select_option(f"{inv_form} #field-invoiceDocType", "bill")
        page.fill(f"{inv_form} #field-invoiceNumber", "E2E-BILL-1")
        page.fill(f"{inv_form} #field-invoiceContactId", vendor_id)
        page.fill(f"{inv_form} #field-invoiceIssueDate", "2026-03-05")
        page.fill(f"{inv_form} #field-invoiceDueDate", "2026-04-05")
        page.fill(f"{inv_form} #field-invoiceCurrency", "USD")
        page.fill(
            f"{inv_form} #field-invoiceLines",
            '[{"account":"5100","description":"UI supplies","amount":"40.00"}]',
        )
        _submit(page, "New invoice or bill", "Create draft")
        _wait_body(page, "E2E-BILL-1")

        invoices = fetch_json(page, "/api/invoices?docType=invoice")["data"]["invoices"]
        bills = fetch_json(page, "/api/bills?docType=bill")["data"]["invoices"]
        invoice_id = next(item["id"] for item in invoices if item["number"] == "E2E-INV-1")
        bill_id = next(item["id"] for item in bills if item["number"] == "E2E-BILL-1")

        # Controller approves/posts owner-created documents (SoD across users).
        wf = 'form[aria-label="Invoice/bill workflow"]'
        page_ctrl.fill(f"{wf} #field-workflowInvoiceId", invoice_id)
        page_ctrl.select_option(f"{wf} #field-workflowKind", "invoice")
        page_ctrl.select_option(f"{wf} #field-workflowAction", "approve")
        _submit(page_ctrl, "Invoice/bill workflow", "Run workflow action")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-INV-1").first.inner_text(),
            lambda text: "approved" in text,
            timeout=10,
            message="invoice approved row",
        )
        page_ctrl.select_option(f"{wf} #field-workflowAction", "post")
        _submit(page_ctrl, "Invoice/bill workflow", "Run workflow action")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-INV-1").first.inner_text(),
            lambda text: "posted" in text,
            timeout=10,
            message="invoice posted row",
        )
        page_ctrl.fill(f"{wf} #field-workflowInvoiceId", bill_id)
        page_ctrl.select_option(f"{wf} #field-workflowKind", "bill")
        page_ctrl.select_option(f"{wf} #field-workflowAction", "approve")
        _submit(page_ctrl, "Invoice/bill workflow", "Run workflow action")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-BILL-1").first.inner_text(),
            lambda text: "approved" in text,
            timeout=10,
            message="bill approved row",
        )
        page_ctrl.select_option(f"{wf} #field-workflowAction", "post")
        _submit(page_ctrl, "Invoice/bill workflow", "Run workflow action")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-BILL-1").first.inner_text(),
            lambda text: "posted" in text,
            timeout=10,
            message="bill posted row",
        )

        # Payment application closes the invoice and posts the bank receipt.
        pay_form = 'form[aria-label="Apply invoice or bill payment"]'
        page.fill(f"{pay_form} #field-paymentInvoiceId", invoice_id)
        page.fill(f"{pay_form} #field-paymentDate", "2026-03-15")
        page.fill(f"{pay_form} #field-paymentAmount", "100.00")
        page.fill(f"{pay_form} #field-paymentMethod", "bank")
        page.fill(f"{pay_form} #field-paymentReference", "PAY-UI-1")
        _submit(page, "Apply invoice or bill payment", "Apply payment")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-INV-1").first.inner_text(),
            lambda text: "paid" in text,
            timeout=10,
            message="invoice paid row",
        )

        # Bank statement import + rule/candidate matching through UI.
        bank = 'form[aria-label="Import bank statement"]'
        page.select_option(f"{bank} #field-bankAccount", "1010")
        page.fill(f"{bank} #field-bankFilename", "e2e-statement.csv")
        page.select_option(f"{bank} #field-bankFormat", "csv")
        page.fill(
            f"{bank} #field-bankContent",
            "Date,Description,Amount,Reference\n2026-03-15,CUSTOMER PAYMENT E2E-INV-1,100.00,PAY-UI-1",
        )
        _submit(page, "Import bank statement", "Import statement")
        _wait_body(page, "e2e-statement.csv")
        statements = fetch_json(page, "/api/bank/statements")["data"]["statements"]
        statement_id = next(item["id"] for item in statements if item["filename"] == "e2e-statement.csv")
        rec = 'form[aria-label="Match and reconcile"]'
        page.fill(f"{rec} #field-matchStatementId", statement_id)
        page.select_option(f"{rec} #field-matchAction", "match")
        _submit(page, "Match and reconcile", "Run reconciliation action")
        _poll(
            lambda: page.evaluate(
                "async (id) => { const r = await (await fetch('/api/bank/statements')).json(); "
                "const s = r.data.statements.find((x) => x.id === id); "
                "return s && s.lines ? s.lines.filter((l) => l.reconcileState === 'matched').length : 0; }",
                statement_id,
            ),
            lambda count: count >= 1,
            timeout=10,
            message="bank statement line did not match",
        )

        # FX rate feed (seeded 3-decimal KWD currency).
        fx = 'form[aria-label="Exchange rate / FX actions"]'
        page.fill(f"{fx} #field-fxFrom", "KWD")
        page.fill(f"{fx} #field-fxTo", "USD")
        page.fill(f"{fx} #field-fxRate", "3.25")
        page.fill(f"{fx} #field-fxDate", "2026-03-31")
        page.select_option(f"{fx} #field-fxAction", "set-rate")
        _submit(page, "Exchange rate / FX actions", "Run FX action")
        _wait_body(page, "Rate KWD/USD stored for 2026-03-31.")

        # Budget setup + variance against posted bill actuals.
        bud = 'form[aria-label="Budget setup"]'
        page.select_option(f"{bud} #field-budgetAction", "create")
        page.fill(f"{bud} #field-budgetName", "E2E Budget")
        page.fill(f"{bud} #field-budgetYear", "2026")
        _submit(page, "Budget setup", "Save budget")
        _wait_body(page, "E2E Budget")
        budgets = fetch_json(page, "/api/budgets")["data"]["budgets"]
        budget_id = next(item["id"] for item in budgets if item["name"] == "E2E Budget")
        page.select_option(f"{bud} #field-budgetAction", "set-amount")
        page.fill(f"{bud} #field-budgetId", budget_id)
        page.select_option(f"{bud} #field-budgetAccount", "5100")
        page.fill(f"{bud} #field-budgetPeriod", "2026-03")
        page.fill(f"{bud} #field-budgetAmount", "500.00")
        _submit(page, "Budget setup", "Save budget")
        _poll(
            lambda: page.evaluate(
                "async (id) => { const r = await (await fetch('/api/budgets')).json(); "
                "const b = r.data.budgets.find((x) => x.id === id); return b && b.amounts ? b.amounts.length : 0; }",
                budget_id,
            ),
            lambda count: count >= 1,
            timeout=10,
            message="budget amount not saved",
        )
        page.select_option(f"{bud} #field-budgetAction", "variance")
        page.fill(f"{bud} #field-budgetId", budget_id)
        _submit(page, "Budget setup", "Save budget")
        _wait_body(page, "460.00")

        # Recurring journal create + idempotent run through UI.
        sch = 'form[aria-label="Recurring journal"]'
        page.fill(f"{sch} #field-scheduleName", "E2E Monthly Rent")
        page.select_option(f"{sch} #field-scheduleFrequency", "monthly")
        page.fill(f"{sch} #field-scheduleStart", "2026-03-01")
        page.select_option(f"{sch} #field-scheduleAction", "create")
        _submit(page, "Recurring journal", "Run schedule action")
        _wait_body(page, "E2E Monthly Rent")
        page.fill(f"{sch} #field-scheduleRunAsOf", "2026-03-20")
        page.select_option(f"{sch} #field-scheduleAction", "run")
        _submit(page, "Recurring journal", "Run schedule action")
        _poll(
            lambda: fetch_json(page, "/api/scheduled/runs")["data"].get("runs", []),
            lambda runs: len(runs) >= 1,
            timeout=10,
            message="scheduled run not recorded",
        )

        # AI document ingestion -> controller MFA/RBAC approval with post -> posted bill.
        ai = 'form[aria-label="AI document ingestion"]'
        page.fill(f"{ai} #field-aiFilename", "ui-receipt.txt")
        page.fill(f"{ai} #field-aiMimeType", "text/plain")
        page.fill(
            f"{ai} #field-aiContent",
            "Vendor: E2E Sub Vendor\nDate: 2026-03-20\nTotal: 30.00\nAccount: 5100\n",
        )
        _submit(page, "AI document ingestion", "Create AI proposal")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="document-ingestion").count(),
            bool,
            timeout=10,
            message="AI proposal row not rendered",
        )
        proposals = fetch_json(page, "/api/ai/proposals")["data"]["proposals"]
        proposal = next(item for item in proposals if item["skillName"] == "document-ingestion" and item["status"] == "pending")
        _poll(
            lambda: _body(page_ctrl),
            lambda text: "document-ingestion" in text,
            timeout=8,
            message="controller did not receive AI proposal push",
        )
        review = 'form[aria-label="Review AI proposal"]'
        page_ctrl.fill(f"{review} #field-aiProposalId", proposal["id"])
        page_ctrl.select_option(f"{review} #field-aiDecision", "approve")
        page_ctrl.select_option(f"{review} #field-aiPost", "true")
        _submit(page_ctrl, "Review AI proposal", "Submit review")
        _poll(
            lambda: page.evaluate(
                "async (id) => { const r = await (await fetch('/api/ai/proposals')).json(); "
                "const p = r.data.proposals.find((x) => x.id === id); return p ? p.status : ''; }",
                proposal["id"],
            ),
            lambda status: status == "applied",
            timeout=15,
            message="AI proposal not applied",
        )
        ai_bill_number = f"AI-{proposal['id'][:8]}"
        _wait_body(page, ai_bill_number)

        # Read-only financial Q&A + month-end checklist.
        qa = 'form[aria-label="Financial Q&A / month-end checklist"]'
        page.fill(f"{qa} #field-aiQuestion", "What is the cash balance?")
        page.select_option(f"{qa} #field-aiQaAction", "ask")
        _submit(page, "Financial Q&A / month-end checklist", "Ask / run checklist")
        _poll(
            lambda: page.evaluate(
                "() => [...document.querySelectorAll('p.sa-muted[role=\"status\"]')].map((el) => el.textContent).join(' | ')"
            ),
            lambda text: "Matching accounts" in text or "No ledger accounts" in text,
            timeout=10,
            message="QA answer not rendered",
        )
        page.fill(f"{qa} #field-aiAsOf", "2026-12-31")
        page.select_option(f"{qa} #field-aiQaAction", "checklist")
        _submit(page, "Financial Q&A / month-end checklist", "Ask / run checklist")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="Pending WORM archival").count(),
            bool,
            timeout=10,
            message="month-end checklist not rendered",
        )
        return (
            "subledgers UI: customers/vendors, invoice+bill create/approve/post across users, payment, "
            "bank import+match, FX rate, budget variance, scheduled run, AI ingest/approve/GL post, Q&A/checklist"
        )

    step("Phase 6B subledgers, bank, FX, budget, schedule and AI UI flows", subledgers_ui)

    def logout_step() -> str:
        _click_nav(page, "Sign out")
        _poll(lambda: page.locator('form[aria-label="Sign in"]').count(), bool, timeout=12, message="login form after logout")
        cookie_names = page.evaluate("() => document.cookie")
        if "sure_accounting_session" in cookie_names:
            raise AssertionError("session cookie must be HttpOnly and unreadable from JS")
        return "logout cleared the HttpOnly session and returned to login"

    step("logout", logout_step)

    if errors:
        results.append(("browser console/page errors", "FAIL", "; ".join(errors[:5])))
    else:
        results.append(("browser console/page errors", "PASS", "zero page/console errors"))

    for context in extra_contexts:
        try:
            context.close()
        except Exception:  # noqa: BLE001
            pass
    return results


def print_summary(results: list[tuple[str, str, str]]) -> bool:
    print("\nsummary")
    for name, status, detail in results:
        print(f"  {status:4} {name}{(': ' + detail) if detail else ''}")
    failed = [item for item in results if item[1] != "PASS"]
    print(f"  {len(results) - len(failed)}/{len(results)} passed")
    return len(failed) == 0
