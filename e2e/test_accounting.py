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

from layout_audit import aggregate_summary, audit_url, report_specs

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
    def present():
        text = _body(page)
        if needle in text or needle.lower() in text.lower():
            return True
        # Inline query-bar forms intentionally hide their visible <h2> title
        # while preserving the aria-label; waiting on the form label is exact.
        try:
            if page.locator(f'form[aria-label="{needle}"]').count() > 0:
                return True
        except Exception:  # noqa: BLE001
            return False
        return False

    _poll(present, bool, timeout=timeout, message=f"body never contained {needle!r}")
    return _body(page)


_NAV_SCREEN = {
    "Overview": "overview",
    "Accounts": "accounts",
    "Chart of Accounts": "accounts",
    "Journals": "journals",
    "Register": "register",
    "Account Register": "register",
    "Trial Balance": "trial-balance",
    "Periods": "periods",
    "Periods & Locks": "periods",
    "GnuCash": "gnucash",
    "GnuCash Import/Export": "gnucash",
    "Reports": "reports",
    "All Financial Reports": "reports",
    "WORM": "worm",
    "WORM & Backups": "worm",
    "AI": "ai",
    "AI Assistant": "ai",
    "Settings": "settings",
    "Customers": "customers",
    "Vendors": "vendors",
    "Invoices": "invoices",
    "Invoices & Credit Notes": "invoices",
    "Payments": "ar-payments",
    "Customer Payments": "ar-payments",
    "AR Aging": "ar-aging",
    "Bills": "bills",
    "Bills & Bill Credits": "bills",
    "Payment Batches": "payment-batches",
    "AP Aging": "ap-aging",
    "Vendor 1099/Tax": "vendor-tax",
    "Bank Reconciliation": "bank",
    "Budgets & Dimensions": "budgets",
    "Scheduled Journals": "scheduled",
    "Multi-Currency FX": "fx",
    "Sign out": "logout",
}

_SETTINGS_SECTIONS = {
    "Appearance": "appearance",
    "Companies": "companies",
    "Company": "companies",
    "Invoice Branding": "branding",
    "Invoice branding": "branding",
    "Example Company": "example-company",
    "Demo & Training": "example-company",
    "Security & MFA": "security-mfa",
    "Authentication & MFA": "security-mfa",
    "Users & Roles": "users-roles",
    "Users & roles": "users-roles",
    "Modules & integrations": "modules",
}


def _settings_visible(page) -> bool:
    dlg = page.locator("#sa-settings-dialog")
    return dlg.count() > 0 and dlg.first.is_visible()


def _close_settings(page) -> None:
    if not _settings_visible(page):
        return
    page.locator("#sa-settings-dialog #sa-settings-close").first.click()
    _poll(
        lambda: page.locator("#sa-settings-dialog").count(),
        lambda count: count == 0,
        timeout=6,
        message="settings dialog did not close",
    )


def _open_settings(page, section: str | None = None):
    _close_drawer(page)
    if not _settings_visible(page):
        page.locator("#sa-toolbar-settings").first.click()
        _poll(
            lambda: _settings_visible(page),
            bool,
            timeout=8,
            message="settings modal did not open",
        )
    if section:
        return _settings_section(page, section)
    return page.locator("#sa-settings-dialog").first


def _settings_section(page, section: str):
    if not _settings_visible(page):
        _open_settings(page)
    section_id = _SETTINGS_SECTIONS.get(section, section)
    tab = page.locator(f'#sa-settings-dialog [data-settings-section="{section_id}"]').first
    tab.wait_for(state="visible", timeout=8000)
    tab.click()
    page.wait_for_timeout(80)
    panel = page.locator(f'#sa-settings-dialog [data-settings-panel="{section_id}"]').first
    panel.wait_for(state="visible", timeout=6000)
    _wait_body(page, section)
    return panel


def _accept_confirm(page, timeout: float = 8.0) -> None:
    dialog = page.locator("#sa-confirm-dialog")
    dialog.wait_for(state="visible", timeout=timeout * 1000)
    page.locator("#sa-confirm-confirm").first.click()
    _poll(
        lambda: page.locator("#sa-confirm-dialog").count(),
        lambda count: count == 0,
        timeout=6,
        message="native confirm dialog did not close",
    )


def _close_drawer(page) -> None:
    drawer = page.locator("dialog.sure-drawer[open]")
    if drawer.count() == 0:
        return
    close = drawer.first.locator("#sa-detail-drawer-close")
    if close.count():
        close.first.click()
    else:
        page.keyboard.press("Escape")
    _poll(lambda: page.locator("dialog.sure-drawer[open]").count(), lambda count: count == 0, timeout=6, message="detail drawer did not close")


def _click_nav(page, label: str) -> None:
    _close_drawer(page)
    if label == "Settings":
        _open_settings(page)
        return
    if _settings_visible(page):
        _close_settings(page)
    if label == "Sign out":
        page.locator("#sa-toolbar-logout").first.click()
        page.wait_for_timeout(120)
        return
    screen = _NAV_SCREEN.get(label, label)
    page.locator("#sa-nav").wait_for(state="attached", timeout=10000)
    selector = f'#sa-nav [data-screen="{screen}"]'
    _poll(
        lambda: page.locator(selector).count(),
        bool,
        timeout=8,
        message=f"nav target {label!r} ({screen}) not rendered",
    )
    target = page.locator(selector).first
    toggle = page.locator("#sa-nav-toggle")
    if toggle.count() and toggle.first.is_visible():
        drawer_open = page.evaluate(
            "() => document.querySelector('#sa-nav')?.classList.contains('is-open') === true"
        )
        if not drawer_open:
            toggle.first.click()
            _poll(
                lambda: page.evaluate("() => document.querySelector('#sa-nav')?.classList.contains('is-open') === true"),
                bool,
                timeout=5,
                message=f"navigation drawer did not open for {label!r}",
            )
            page.wait_for_timeout(190)
    if not target.is_visible():
        menu = target.locator(
            'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " sa-menu ")][1]'
        )
        if menu.count():
            trigger = menu.locator(".sa-menu__trigger").first
            if trigger.count():
                trigger.click()
                page.wait_for_timeout(110)
    target.wait_for(state="visible", timeout=6000)
    target.click()
    page.wait_for_timeout(140)


def _submit(page, form_title: str, button_text: str | None = None) -> None:
    form = page.locator(f'form[aria-label="{form_title}"]').first
    form.wait_for(state="visible", timeout=10000)
    button = form.locator('button[type="submit"]').first
    if button_text:
        button = form.locator("button", has_text=button_text).first
    if button.count() == 0 or not button.is_visible():
        # Full-canvas .sure-sheet composers hide the compact metadata form's
        # actions and expose the submit control in .sure-sheet__footer-end.
        dialog = form.locator("xpath=ancestor::dialog[1]")
        if dialog.count():
            if button_text:
                candidate = dialog.locator(".sure-sheet__footer button", has_text=button_text).first
            else:
                candidate = dialog.locator(".sure-sheet__footer-end button").first
            if candidate.count():
                button = candidate
    _poll(
        lambda: button.is_visible() and button.is_enabled(),
        bool,
        timeout=10,
        message=f"submit button for {form_title!r} was not enabled",
    )
    # Submit via the DOM click handler so the synchronous busy re-render in
    # mountForm cannot detach the button between Playwright actionability
    # checks and the click event on slow CI runners.
    button.evaluate("el => el.click()")


def _open_edit_draft(page, row_text: str, drawer_id: str = "sa-doc-drawer", timeout: float = 8.0):
    row = page.locator(".sure-table__row", has_text=row_text).first
    row.wait_for(state="visible", timeout=timeout * 1000)
    row.click()
    drawer = page.locator(f"#{drawer_id}")
    drawer.wait_for(state="visible", timeout=timeout * 1000)
    button = drawer.locator("button", has_text="Edit draft").first
    button.wait_for(state="visible", timeout=timeout * 1000)
    _poll(lambda: button.is_enabled(), bool, timeout=timeout, message=f"Edit draft button stayed disabled for {row_text!r}")
    button.click()
    return _form_dialog(page, timeout)


def _open_account_edit(page, row_text: str, timeout: float = 8.0):
    row = page.locator(".sure-tree-table__row", has_text=row_text).first
    row.wait_for(state="visible", timeout=timeout * 1000)
    row.click()
    drawer = page.locator("#sa-account-drawer")
    drawer.wait_for(state="visible", timeout=timeout * 1000)
    button = drawer.locator("button", has_text="Edit account").first
    button.wait_for(state="visible", timeout=timeout * 1000)
    _poll(lambda: button.is_enabled(), bool, timeout=timeout, message=f"Edit account button stayed disabled for {row_text!r}")
    button.click()
    return _form_dialog(page, timeout)


def _wait_sheet_total(page, label: str, value: str, timeout: float = 12.0) -> None:
    def ok():
        rows = page.locator(".sure-sheet__totals-row")
        for index in range(rows.count()):
            text = rows.nth(index).inner_text()
            if label.lower() in text.lower() and value in text:
                return True
        return False

    _poll(ok, bool, timeout=timeout, message=f"sheet totals missing {label} {value}")


def _form_dialog(page, timeout: float = 8.0):
    dialog = page.locator("#sa-form-dialog")
    dialog.wait_for(state="visible", timeout=timeout * 1000)
    return dialog


def _wait_form_dialog_closed(page, timeout: float = 120.0) -> None:
    _poll(
        lambda: page.locator("#sa-form-dialog").count(),
        lambda count: count == 0,
        timeout=timeout,
        message="form dialog did not close",
    )


def _open_form(page, trigger_selector: str, timeout: float = 8.0):
    _close_drawer(page)
    trigger = page.locator(trigger_selector).first
    trigger.wait_for(state="visible", timeout=timeout * 1000)
    trigger.click()
    _poll(
        lambda: page.locator("#sa-form-dialog").count(),
        bool,
        timeout=timeout,
        message=f"form dialog did not open from {trigger_selector!r}",
    )
    return _form_dialog(page, timeout)


def _close_form_dialog(page, discard: bool = False, timeout: float = 10.0) -> None:
    if page.locator("#sa-form-dialog").count() == 0:
        return
    page.locator("#sa-form-dialog #sa-form-dialog-close").first.click()
    if discard:
        confirm = page.locator("#sa-confirm-dialog")
        confirm.wait_for(state="visible", timeout=8000)
        page.locator("#sa-confirm-confirm").first.click()
    _wait_form_dialog_closed(page, timeout)


def _wait_form_value(page, selector: str, expected: str, timeout: float = 10.0) -> None:
    _poll(
        lambda: page.locator(selector).first.input_value(),
        lambda value: value == expected,
        timeout=timeout,
        message=f"{selector} never became {expected!r}",
    )


def _no_horizontal_overflow(page) -> bool:
    return page.evaluate(
        """() => {
          if (document.documentElement.scrollWidth > window.innerWidth + 1) return false;
          for (const dialog of document.querySelectorAll("dialog[open]")) {
            const rect = dialog.getBoundingClientRect();
            if (rect.left < -1 || rect.right > window.innerWidth + 1) return false;
            if (dialog.scrollWidth > dialog.clientWidth + 1) return false;
            const body = dialog.querySelector(".sure-dialog__body");
            if (body && body.scrollWidth > body.clientWidth + 1) return false;
          }
          return true;
        }"""
    )


def _header_control_overlaps(page) -> list[str]:
    return page.evaluate(
        """() => {
          const visible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
          };
          const overlaps = (a, b) =>
            !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5);
          const label = (el) => el.id || (typeof el.className === "string" && el.className.trim()) || el.tagName.toLowerCase();
          const violations = [];
          const parts = [];
          for (const sel of [".sa-header__brand", ".sa-header__center", ".sa-header__end", ".sa-nav"]) {
            const el = document.querySelector(sel);
            if (visible(el)) parts.push([sel, el.getBoundingClientRect()]);
          }
          for (let i = 0; i < parts.length; i += 1) {
            for (let j = i + 1; j < parts.length; j += 1) {
              if (overlaps(parts[i][1], parts[j][1])) violations.push(`${parts[i][0]} overlaps ${parts[j][0]}`);
            }
          }
          const center = document.querySelector(".sa-header__center");
          const end = document.querySelector(".sa-header__end");
          if (center && end) {
            const centerLeaves = [...center.querySelectorAll("*")].filter(visible);
            const endLeaves = [...end.querySelectorAll("*")].filter(visible);
            for (const a of centerLeaves) {
              for (const b of endLeaves) {
                if (overlaps(a.getBoundingClientRect(), b.getBoundingClientRect())) {
                  violations.push(`${label(a)} overlaps ${label(b)}`);
                }
              }
            }
          }
          return [...new Set(violations)].slice(0, 8);
        }"""
    )


def _assert_unique_ids(page, label: str) -> None:
    duplicate_ids = page.evaluate(
        "() => { const ids = [...document.querySelectorAll('[id]')].map((el) => el.id); "
        "return ids.filter((id, index) => id && ids.indexOf(id) !== index); }"
    )
    if duplicate_ids:
        raise AssertionError(f"{label} rendered duplicate DOM ids: {duplicate_ids[:5]!r}")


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


def _api(page, path: str, method: str = "GET", body=None) -> dict:
    return page.evaluate(
        """async ({ path, method, body }) => {
          const headers = {};
          const activeEl = document.querySelector('#sa-active-company');
          const activeCompany = activeEl && activeEl.getAttribute('data-company-id');
          if (activeCompany) headers['x-company-id'] = activeCompany;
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
        {"path": path, "method": method, "body": body},
    )


def _accounts(page) -> list[dict]:
    result = _api(page, "/api/accounts?includeArchived=true")
    return result["body"]["data"]["accounts"]


def _account_label(accounts: list[dict], code: str) -> str:
    for account in accounts:
        if str(account.get("code")) == str(code) and not account.get("archived"):
            return f"{account.get('code')} {account.get('name')}".strip()
    for account in accounts:
        if str(account.get("code")) == str(code):
            return f"{account.get('code')} {account.get('name')}".strip()
    raise AssertionError(f"account code {code!r} not found")


def _account_id(page, code: str) -> str:
    for account in _accounts(page):
        if str(account.get("code")) == str(code):
            return str(account["id"])
    raise AssertionError(f"account code {code!r} not found")


def _fill_journal_lines(page, rows: list[tuple[str, str, str, str]], editor_label: str = "Journal lines") -> None:
    accounts = _accounts(page)
    editor = page.locator(f'form[aria-label="{editor_label}"]').first
    editor.wait_for(state="visible", timeout=10000)
    while editor.locator("tbody tr").count() < len(rows):
        editor.locator("button", has_text="Add line").first.click()
        page.wait_for_timeout(50)
    for index, (code, memo, debit, credit) in enumerate(rows, start=1):
        if code:
            editor.locator(f'select[aria-label="Line {index} account"]').select_option(label=_account_label(accounts, code))
        if memo:
            editor.locator(f'input[aria-label="Line {index} memo"]').fill(memo)
        editor.locator(f'input[aria-label="Line {index} debit"]').fill(str(debit))
        editor.locator(f'input[aria-label="Line {index} credit"]').fill(str(credit))


def _fill_document_lines(page, form_label: str, rows: list[dict]) -> None:
    accounts = _accounts(page)
    editor = page.locator(f'form[aria-label="{form_label}"]').first
    editor.wait_for(state="visible", timeout=10000)
    while editor.locator("tbody tr").count() < len(rows):
        editor.locator("button", has_text="Add line").first.click()
        page.wait_for_timeout(50)
    for index, row in enumerate(rows, start=1):
        if row.get("description") is not None:
            editor.locator(f'input[aria-label="Line {index} description"]').fill(str(row["description"]))
        editor.locator(f'select[aria-label="Line {index} account"]').select_option(
            label=_account_label(accounts, str(row["account"]))
        )
        if row.get("quantity") is not None:
            editor.locator(f'input[aria-label="Line {index} quantity"]').fill(str(row["quantity"]))
        if row.get("unitPrice") is not None:
            editor.locator(f'input[aria-label="Line {index} unit price"]').fill(str(row["unitPrice"]))
        if row.get("taxCode") is not None:
            editor.locator(f'input[aria-label="Line {index} tax code"]').fill(str(row["taxCode"]))
        if row.get("taxAmount") is not None:
            editor.locator(f'input[aria-label="Line {index} tax amount"]').fill(str(row["taxAmount"]))
        if row.get("costCenter"):
            editor.locator(f'select[aria-label="Line {index} cost center"]').select_option(label=str(row["costCenter"]))
        if row.get("job"):
            editor.locator(f'select[aria-label="Line {index} job"]').select_option(label=str(row["job"]))


def _company_label(page, company_id: str) -> str:
    data = page.evaluate(
        "async () => (await (await fetch('/api/session')).json()).data.companies"
    )
    for company in data:
        if company.get("id") == company_id:
            return f"{company.get('name')}{' [DEMO]' if company.get('isDemo') else ''} ({company.get('id')})"
    raise AssertionError(f"company {company_id!r} not visible in session")


def _contact_label(page, endpoint: str, key: str, name: str) -> str:
    data = _api(page, f"{endpoint}?includeArchived=true&limit=1000")["body"]["data"]
    records = data.get(key, [])
    for record in records:
        if record.get("name") == name:
            email = record.get("email")
            return f"{record.get('name')} — {email}" if email else str(record.get("name"))
    raise AssertionError(f"contact {name!r} not found in {endpoint}")


def _wait_select_has_options(page, selector: str, minimum: int = 2, timeout: float = 12.0) -> None:
    _poll(
        lambda: page.locator(selector).first.locator("option").count(),
        lambda count: count >= minimum,
        timeout=timeout,
        message=f"select {selector} never populated {minimum} options",
    )


def _assert_invoice_document(target, expected_text: str, expect_logo: bool) -> None:
    body = target.inner_text("body")
    if "@layer" in body or "--sure-" in body:
        raise AssertionError(f"raw CSS text rendered in invoice document: {body[:160]!r}")
    if expected_text not in body:
        raise AssertionError(f"invoice document missing {expected_text!r}")
    info = target.evaluate(
        """() => {
          const style = document.querySelector("head style");
          const meta = document.querySelector('meta[charset="utf-8"]');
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
            clippedRows,
            overflowSheets,
            svgCount: document.querySelectorAll("svg").length,
            imgCount: document.querySelectorAll("img").length,
            scriptCount: document.querySelectorAll("script").length,
          };
        }"""
    )
    if not info["style"] or info["lang"] != "en" or not info["charset"]:
        raise AssertionError(f"invoice document HTML shell/style framing invalid: {info}")
    if info["clippedRows"] or info["overflowSheets"]:
        raise AssertionError(f"invoice document rows clipped inside sheets: {info}")
    if info["imgCount"] or info["scriptCount"]:
        raise AssertionError(f"invoice document contains forbidden external/script elements: {info}")
    if expect_logo and info["svgCount"] < 1:
        raise AssertionError("invoice document missing inline SVG logo")
    if not expect_logo and info["svgCount"] != 0:
        raise AssertionError("invoice document should use wordmark fallback with no SVG")


def _assert_demo_popup_scope(target, company_id: str, book_id: str, expected_text: str, expect_logo: bool) -> None:
    target.wait_for_load_state("load")
    if f"companyId={company_id}" not in target.url or f"bookId={book_id}" not in target.url:
        raise AssertionError(f"document print view URL missing scope query: {target.url}")
    _assert_invoice_document(target, expected_text, expect_logo)
    response = target.context.request.get(target.url)
    headers = response.headers
    if response.status != 200 or "default-src 'none'" not in headers.get("content-security-policy", "") or headers.get("x-frame-options") != "DENY" or headers.get("x-content-type-options") != "nosniff":
        raise AssertionError(f"document print view headers not hardened: status={response.status} headers={headers}")


def run_all_tests(mgr) -> list[tuple[str, str, str]]:
    results: list[tuple[str, str, str]] = []
    errors: list[str] = []

    def track(page, name: str, ignore: tuple[str, ...] = ()) -> None:
        page.on("pageerror", lambda err: errors.append(f"{name}: {err}"))
        page.on("dialog", lambda dialog: dialog.accept())
        def on_console(msg) -> None:
            if msg.type == "error" and not any(needle in msg.text for needle in ignore):
                loc = ""
                try:
                    loc = msg.location.get("url", "")
                except Exception:
                    loc = ""
                errors.append(f"{name} console: {msg.text} {loc}")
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
    page.add_init_script(
        """
        window.__saConfirmCalls = 0;
        const __saOriginalConfirm = window.confirm.bind(window);
        window.confirm = (...args) => { window.__saConfirmCalls += 1; return __saOriginalConfirm ? __saOriginalConfirm(...args) : false; };
        """
    )
    track(page, "owner", ignore=("status of 409", "status of 503", "status of 422"))
    browser = page.context.browser
    extra_contexts = []
    page_b = None
    page_ctrl = None
    shared = {}

    def controller_page():
        nonlocal page_ctrl
        if page_ctrl is None:
            context_ctrl = new_context()
            page_ctrl = context_ctrl.new_page()
            track(page_ctrl, "controller-workbench")
            _login(page_ctrl, CONTROLLER_EMAIL, CONTROLLER_PASSWORD)
            _click_nav(page_ctrl, "Accounts")
            _wait_body(page_ctrl, "E2E Conflict Recovered")
        return page_ctrl

    def new_context(viewport: dict | None = None, block_ws: bool = False):
        context = browser.new_context(viewport=viewport or {"width": 1280, "height": 900})
        context.add_init_script(
            """
            window.__saConfirmCalls = 0;
            const __saOriginalConfirm = window.confirm.bind(window);
            window.confirm = (...args) => { window.__saConfirmCalls += 1; return __saOriginalConfirm ? __saOriginalConfirm(...args) : false; };
            """
        )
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
        # Let the Overview KPI requests settle before touching SQLite directly
        # from the test process so the writer cannot race the host's reads.
        _poll(lambda: page.locator("#sa-kpi-cash").count(), bool, timeout=15, message="overview KPIs after registration")
        db_path = Path(WORK) / "ledger.db"
        connection = sqlite3.connect(str(db_path), timeout=5)
        try:
            connection.execute("UPDATE users SET is_system_admin = 1 WHERE email = ?", (OWNER_EMAIL.lower(),))
            connection.commit()
        finally:
            connection.close()
        # Refresh the session so the promoted system_admin role is live in the UI.
        page.reload(wait_until="load")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=20, message="app shell after owner promotion reload")
        _wait_body(page, OWNER_EMAIL)
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=10, message="websocket live after reload")
        return "first-run owner registered (system_admin for gated backup/restore); session cookie + WS connected"

    step("register first-run owner", register_owner)

    def empty_state_demo_prompt() -> str:
        _wait_body(page, "Try the Example Company")
        _poll(lambda: page.locator("#sa-try-demo-create").is_enabled(), bool, timeout=8, message="empty-state demo create button")
        if page.locator("#sa-try-demo-open").is_enabled():
            raise AssertionError("empty-state Open Example Company should stay disabled until created")
        session = _api(page, "/api/session")["body"]["data"]
        if any(company.get("isDemo") for company in session["companies"]):
            raise AssertionError("demo company should not be created automatically")
        demo = _api(page, "/api/demo/status")["body"]["data"]["status"]
        if demo["companyStatus"] != "absent":
            raise AssertionError(f"demo unexpectedly exists: {demo['companyStatus']}")
        return "empty-state Try the Example Company card is non-blocking, explicit and never auto-creates demo data"

    step("empty-state demo prompt", empty_state_demo_prompt)

    def apply_coa() -> str:
        _click_nav(page, "Accounts")
        _wait_body(page, "Chart of accounts")
        if page.locator('form[aria-label="Apply sample chart of accounts"]').count() != 0:
            raise AssertionError("COA form should not be permanently stacked above the tree")
        _open_form(page, "#sa-coa-apply-open")
        page.select_option('form[aria-label="Apply sample chart of accounts"] #field-templateId', "us-small-business-gaap")
        _submit(page, "Apply sample chart of accounts")
        _wait_form_dialog_closed(page)
        _wait_body(page, "Applied us-small-business-gaap")
        _wait_body(page, "Business Checking")
        _wait_body(page, "Service Revenue")
        return "MIT COA template applied via dialog; tree-table rendered"

    step("apply COA and render tree-table", apply_coa)

    def add_and_update_account() -> str:
        if page.locator('form[aria-label="Account"]').count() != 0:
            raise AssertionError("account create form must be dialog-only")
        _open_form(page, "#sa-account-new")
        page.fill('form[aria-label="Account"] #field-code', "1990")
        page.fill('form[aria-label="Account"] #field-name', "E2E Petty Cash")
        page.select_option('form[aria-label="Account"] #field-accountType', "CASH")
        page.fill('form[aria-label="Account"] #field-description', "Till drawer")
        _submit(page, "Account")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Petty Cash")
        _open_account_edit(page, "E2E Petty Cash")
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Petty Cash")
        page.fill('form[aria-label="Account"] #field-name', "E2E Petty Cash Updated")
        _submit(page, "Account")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Petty Cash Updated")
        return "account added and version-fenced update persisted via create/edit dialogs"

    step("account CRUD via generated form + tree", add_and_update_account)

    def settings_users_and_themes() -> str:
        _click_nav(page, "Settings")
        _wait_body(page, "Appearance")
        theme_names = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"]
        for theme in theme_names:
            page.select_option("#sure-theme-switcher", theme)
            _poll(
                lambda: page.evaluate(
                    "() => ({ theme: document.documentElement.dataset.theme, href: document.getElementById('sure-theme-link')?.getAttribute('href') })"
                ),
                lambda value, theme=theme: value.get("theme") == theme and value.get("href") == f"/themes/{theme}.css",
                timeout=4,
                message=f"theme {theme} did not swap stylesheet / data-theme",
            )
        page.select_option("#sure-theme-switcher", "nord")
        _settings_section(page, "Users & Roles")
        _open_form(page, "#sa-user-new")
        page.fill('form[aria-label="Create user"] #field-email', CONTROLLER_EMAIL)
        page.fill('form[aria-label="Create user"] #field-password', CONTROLLER_PASSWORD)
        page.fill('form[aria-label="Create user"] #field-displayName', "Controller")
        page.select_option('form[aria-label="Create user"] #field-newRole', "controller")
        _submit(page, "Create user")
        _wait_form_dialog_closed(page)
        _wait_body(page, CONTROLLER_EMAIL)
        _settings_section(page, "Security & MFA")
        _wait_body(page, "TOTP MFA enrollment")
        duplicate_ids = page.evaluate(
            "() => { const ids = [...document.querySelectorAll('[id]')].map((el) => el.id).filter(Boolean); "
            "return ids.filter((id, index) => ids.indexOf(id) !== index); }"
        )
        if duplicate_ids:
            raise AssertionError(f"settings modal rendered duplicate DOM ids: {duplicate_ids[:6]!r}")
        return "7 sure-ui themes swap via stylesheet link (zero reload); controller user created; unique DOM ids"

    step("settings themes and user management", settings_users_and_themes)

    def live_websocket_update() -> str:
        nonlocal page_b
        context_b = new_context()
        page_b = context_b.new_page()
        track(page_b, "controller")
        _login(page_b, CONTROLLER_EMAIL, CONTROLLER_PASSWORD)
        _click_nav(page_b, "Accounts")
        _wait_body(page_b, "E2E Petty Cash Updated")
        # Both clients are on Accounts; owner renames and controller sees the
        # push without a reload.
        _click_nav(page, "Accounts")
        _open_account_edit(page, "E2E Petty Cash Updated")
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Petty Cash Updated")
        page.fill('form[aria-label="Account"] #field-name', "E2E Sync Target")
        _submit(page, "Account")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Sync Target")
        _poll(lambda: _body(page_b), lambda text: "E2E Sync Target" in text, timeout=8, message="controller did not receive live WS push")
        return "second session received account update live via WebSocket"

    step("live WebSocket push between two sessions", live_websocket_update)

    def dirty_edit_survives_store_update() -> str:
        _click_nav(page, "Accounts")
        _open_account_edit(page, "E2E Sync Target")
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Sync Target")
        page.fill('form[aria-label="Account"] #field-name', "Owner Unsaved Draft")
        # The second session adds an account, causing a WS store refresh while
        # the owner dialog form is dirty; the dirty input must not be clobbered.
        _open_form(page_b, "#sa-account-new")
        page_b.fill('form[aria-label="Account"] #field-code', "1991")
        page_b.fill('form[aria-label="Account"] #field-name', "E2E Trigger Account")
        page_b.select_option('form[aria-label="Account"] #field-accountType', "ASSET")
        _submit(page_b, "Account")
        _wait_form_dialog_closed(page_b)
        _wait_body(page_b, "E2E Trigger Account")
        page.wait_for_timeout(400)
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "Owner Unsaved Draft")
        page.keyboard.press("Escape")
        page.locator("#sa-confirm-dialog").wait_for(state="visible", timeout=8000)
        page.locator("#sa-confirm-confirm").first.click()
        _wait_form_dialog_closed(page)
        return "dirty account edit preserved across WebSocket store refresh"

    step("dirty account edit survives store refresh", dirty_edit_survives_store_update)

    def conflict_409_resync() -> str:
        context_c = new_context(block_ws=True)
        page_c = context_c.new_page()
        track(page_c, "stale-client", ignore=("status of 409",))
        _login(page_c, CONTROLLER_EMAIL, CONTROLLER_PASSWORD)
        _click_nav(page_c, "Accounts")
        _wait_body(page_c, "E2E Sync Target")
        _open_account_edit(page_c, "E2E Sync Target")
        _wait_form_value(page_c, 'form[aria-label="Account"] #field-name', "E2E Sync Target")
        # Owner advances the account version while the third client has no WS.
        _click_nav(page, "Accounts")
        _open_account_edit(page, "E2E Sync Target")
        _wait_form_value(page, 'form[aria-label="Account"] #field-name', "E2E Sync Target")
        page.fill('form[aria-label="Account"] #field-name', "E2E Conflict Final")
        _submit(page, "Account")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Conflict Final")
        # Stale client submits with the previous expectedVersion -> 409.
        page_c.fill('form[aria-label="Account"] #field-name', "E2E Conflict Loser")
        _submit(page_c, "Account")
        _poll(lambda: page_c.locator("#sa-conflict-banner").is_visible(), bool, timeout=10, message="conflict banner")
        _wait_form_dialog_closed(page_c)
        _wait_body(page_c, "Conflict detected (409)")
        _wait_body(page_c, "E2E Conflict Final")
        _open_account_edit(page_c, "E2E Conflict Final")
        _wait_form_value(page_c, 'form[aria-label="Account"] #field-name', "E2E Conflict Final")
        page_c.fill('form[aria-label="Account"] #field-name', "E2E Conflict Recovered")
        _submit(page_c, "Account")
        _wait_form_dialog_closed(page_c)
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
        if page_b.locator('form[aria-label="Journal entry"]').count() != 0:
            raise AssertionError("journal composer must be dialog-only")
        _open_form(page_b, "#sa-journal-new")
        today = datetime.date.today().isoformat()
        page_b.fill('form[aria-label="Journal entry"] #field-description', "E2E Service Sale")
        page_b.fill('form[aria-label="Journal entry"] #field-num', "JE-E2E-1")
        page_b.fill('form[aria-label="Journal entry"] #field-postDate', today)
        page_b.select_option('form[aria-label="Journal entry"] #field-currency', "USD")
        _fill_journal_lines(page_b, [("1010", "", "250.50", ""), ("4020", "", "", "250.50")])
        _poll(lambda: _body(page_b), lambda text: "Balanced" in text, timeout=5, message="split editor never balanced")
        submit_label = page_b.locator("#sa-journal-save").inner_text().strip()
        if submit_label != "Save draft":
            raise AssertionError(f"split-line editor submit label was {submit_label!r}, expected 'Save draft'")
        _submit(page_b, "Journal entry", "Save draft")
        _wait_form_dialog_closed(page_b)
        _wait_body(page_b, "E2E Service Sale")
        _poll(lambda: _body(page_b), lambda text: "draft" in text, timeout=8, message="draft status")
        # Owner approves and posts the controller's draft (SoD creator != approver).
        _click_nav(page, "Journals")
        _wait_body(page, "E2E Service Sale")
        page.locator(".sure-table__row", has_text="E2E Service Sale").first.click()
        page.locator("#sa-journal-drawer").wait_for(state="visible", timeout=8000)
        _wait_body(page, "Journal ")
        _poll(lambda: page.locator('section[role="region"] button', has_text="Approve").count(), bool, timeout=8, message="approve action")
        page.locator('section[role="region"] button', has_text="Approve").first.click()
        _wait_body(page, "pending_approval")
        _poll(lambda: page.locator('section[role="region"] button', has_text="Post").count(), bool, timeout=8, message="post action")
        page.locator('section[role="region"] button', has_text="Post").first.click()
        _wait_body(page, "posted")
        # Second draft is voided by its creator.
        _click_nav(page_b, "Journals")
        _open_form(page_b, "#sa-journal-new")
        page_b.fill('form[aria-label="Journal entry"] #field-description', "E2E Void Me")
        page_b.fill('form[aria-label="Journal entry"] #field-num', "JE-E2E-2")
        page_b.fill('form[aria-label="Journal entry"] #field-postDate', today)
        page_b.select_option('form[aria-label="Journal entry"] #field-currency', "USD")
        _fill_journal_lines(page_b, [("1010", "", "10.00", ""), ("4020", "", "", "10.00")])
        _poll(lambda: _body(page_b), lambda text: "Balanced" in text, timeout=5, message="second split editor balanced")
        _submit(page_b, "Journal entry", "Save draft")
        _wait_form_dialog_closed(page_b)
        _wait_body(page_b, "E2E Void Me")
        page_b.locator(".sure-table__row", has_text="E2E Void Me").first.click()
        page_b.locator("#sa-journal-drawer").wait_for(state="visible", timeout=8000)
        _poll(lambda: page_b.locator('section[role="region"] button', has_text="Void").count(), bool, timeout=8, message="void action")
        page_b.locator('section[role="region"] button', has_text="Void").first.click()
        _accept_confirm(page_b)
        _wait_body(page_b, "voided")
        # Owner reverses the posted entry (confirmation auto-accepted).
        _click_nav(page, "Journals")
        page.wait_for_timeout(120)
        page.locator(".sure-table__row", has_text="E2E Service Sale").first.click()
        _poll(lambda: page.locator('section[role="region"] button', has_text="Reverse").count(), bool, timeout=8, message="reverse action")
        page.locator('section[role="region"] button', has_text="Reverse").first.click()
        _accept_confirm(page)
        _poll(lambda: _body(page), lambda text: "Reversal of E2E Service Sale" in text, timeout=10, message="reversal row")
        return "draft -> approve -> post -> void -> reverse lifecycle across two users"

    step("journal draft/approve/post/void/reverse", journal_lifecycle)

    def split_line_exact_decimals() -> str:
        _click_nav(page_b, "Journals")
        _wait_body(page_b, "Journal composer")
        _open_form(page_b, "#sa-journal-new")
        today = datetime.date.today().isoformat()
        page_b.fill('form[aria-label="Journal entry"] #field-description', "E2E KWD Exact")
        page_b.fill('form[aria-label="Journal entry"] #field-num', "JE-KWD-1")
        page_b.fill('form[aria-label="Journal entry"] #field-postDate', today)
        page_b.select_option('form[aria-label="Journal entry"] #field-currency', "USD")
        # Invalid both-sides line is rejected client-side with an inline alert (no pageerror).
        _fill_journal_lines(page_b, [("1010", "", "1.00", "1.00"), ("4020", "", "", "1.00")])
        _poll(
            lambda: page_b.locator("#sa-journal-save").is_disabled(),
            bool,
            timeout=5,
            message="both-side journal line should disable submit",
        )
        page_b.locator('form[aria-label="Journal lines"]').first.evaluate(
            "f => f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))"
        )
        _poll(
            lambda: page_b.locator('form[aria-label="Journal lines"] [role="alert"]').first.inner_text(),
            lambda text: "cannot set both debit and credit" in text,
            timeout=5,
            message="inline journal line alert missing",
        )
        _fill_journal_lines(page_b, [("1010", "", "1.005", ""), ("4020", "", "", "1.005")])
        _poll(
            lambda: page_b.locator("#sa-journal-save").is_disabled(),
            bool,
            timeout=5,
            message="USD 1.005 should be rejected as over-precision",
        )
        _wait_body(page_b, "Invalid amount")
        # Switching to a 3-decimal currency re-renders the exact BigInt editor
        # and accepts 1.005 + 1.005 = 2.010.
        page_b.select_option('form[aria-label="Journal entry"] #field-currency', "KWD")
        _poll(lambda: _body(page_b), lambda text: "Balanced" in text, timeout=6, message="KWD split editor never balanced")
        # Exercise the sheet footer submit button path.
        page_b.locator("#sa-journal-save").click()
        _wait_form_dialog_closed(page_b)
        _wait_body(page_b, "E2E KWD Exact")
        _poll(
            lambda: page_b.locator(".sure-table__row", has_text="E2E KWD Exact").first.inner_text(),
            lambda text: "draft" in text and "1.005" in text,
            timeout=8,
            message="KWD draft row must render saved 1.005 amount",
        )
        _open_edit_draft(page_b, "E2E KWD Exact", "sa-journal-drawer")
        _wait_form_value(page_b, 'form[aria-label="Journal lines"] input[aria-label="Line 1 debit"]', "1.005")
        _wait_body(page_b, "1.005")
        _close_form_dialog(page_b)
        return "1.005 rejected for USD and accepted/rendered exactly for 3-decimal KWD via split-line submit button"

    step("split line exact decimal arithmetic", split_line_exact_decimals)

    def reports() -> str:
        _click_nav(page, "Register")
        _wait_body(page, "Account register")
        page.select_option('form[aria-label="Account register"] #field-account', label=_account_label(_accounts(page), "1010"))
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
        current_year = datetime.date.today().year
        page.fill('form[aria-label="Generate report"] #field-fromDate', f"{current_year}-01-01")
        page.fill('form[aria-label="Generate report"] #field-toDate', f"{current_year}-12-31")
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
        _click_nav(page, "Accounts")
        _wait_body(page, "E2E Conflict Recovered")
        _click_nav(page, "Settings")
        _settings_section(page, "Companies")
        _poll(
            lambda: page.locator('form[aria-label="Active company"]').count(),
            bool,
            timeout=10,
            message="company switch form did not render",
        )
        page.select_option('form[aria-label="Active company"] #field-companyId', label=_company_label(page, ids["companyBId"]))
        _submit(page, "Active company", "Switch company")
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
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
        _settings_section(page, "Companies")
        _poll(
            lambda: page.locator('form[aria-label="Active company"]').count(),
            bool,
            timeout=10,
            message="company switch form after company B",
        )
        page.select_option('form[aria-label="Active company"] #field-companyId', label=_company_label(page, ids["companyAId"]))
        _submit(page, "Active company", "Switch company")
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == ids["companyAId"],
            timeout=12,
            message="active company did not switch back",
        )
        return "Company B switched active scope; print view URL carries companyId/bookId and renders Company B data with no Company A leak"

    step("Company B print view scope", company_b_print_view)

    def periods() -> str:
        _click_nav(page, "Periods")
        _wait_body(page, "Accounting periods")
        if page.locator('form[aria-label="Open accounting period"]').count() != 0:
            raise AssertionError("open period form must be dialog-only")
        _open_form(page, "#sa-period-new")
        page.fill('form[aria-label="Open accounting period"] #field-name', "2026-01")
        page.fill('form[aria-label="Open accounting period"] #field-startDate', "2026-01-01")
        page.fill('form[aria-label="Open accounting period"] #field-endDate', "2026-01-31")
        _submit(page, "Open accounting period")
        _wait_form_dialog_closed(page)
        _wait_body(page, "2026-01")
        page.locator(".sure-table__row", has_text="2026-01").first.click()
        _poll(lambda: page.locator('section[role="region"] button', has_text="Hard close").count(), bool, timeout=8, message="hard close action")
        page.locator('section[role="region"] button', has_text="Hard close").first.click()
        _accept_confirm(page)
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
        return "period opened via dialog, hard-closed (native confirm) and reopened (row status hard_closed -> open); active lock inspector rendered"

    step("periods and locks", periods)

    def year_end_close_ui() -> str:
        _click_nav(page, "Periods")
        _wait_body(page, "Accounting periods")
        page.locator(".sure-table__row", has_text="2026-01").first.click()
        _poll(lambda: page.locator('section[role="region"] button', has_text="Year-end close").count(), bool, timeout=8, message="year-end close action")
        page.locator('section[role="region"] button', has_text="Year-end close").first.click()
        _accept_confirm(page)
        _poll(
            lambda: page.locator(".sure-table__row", has_text="2026-01").first.locator("td").nth(3).inner_text().strip(),
            lambda status: status == "hard_closed",
            timeout=10,
            message="period row did not transition to hard_closed via Year-end close",
        )
        _wait_body(page, "hard_closed")
        return "year-end close UI action (native confirm) closed the period and reloaded the row as hard_closed"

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
        _click_nav(page, "WORM")
        _wait_body(page, "WORM archival")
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
        _settings_section(page, "Users & Roles")
        _open_form(page, "#sa-user-new")
        page.fill('form[aria-label="Create user"] #field-email', mfa_email)
        page.fill('form[aria-label="Create user"] #field-password', mfa_password)
        page.fill('form[aria-label="Create user"] #field-displayName', "MFA User")
        page.select_option('form[aria-label="Create user"] #field-newRole', "company_owner")
        _submit(page, "Create user")
        _wait_form_dialog_closed(page)
        _wait_body(page, mfa_email)

        context_mfa = new_context()
        page_mfa = context_mfa.new_page()
        track(page_mfa, "mfa-user")
        _login(page_mfa, mfa_email, mfa_password)
        _click_nav(page_mfa, "Settings")
        _settings_section(page_mfa, "Security & MFA")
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
        page_mfa.evaluate(
            "() => { const d = document.querySelector('#sa-settings-dialog'); if (d) d.dataset.saStale = 'enroll'; }"
        )
        _submit(page_mfa, "Confirm MFA enrollment")
        _wait_body(page_mfa, "MFA enabled.")
        _poll(
            lambda: page_mfa.evaluate("() => document.querySelector('#sa-settings-dialog')?.dataset.saStale || ''"),
            lambda value: value == "",
            timeout=8,
            message="MFA settings modal did not refresh after enrollment",
        )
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
        _settings_section(page_mfa, "Security & MFA")
        page_mfa.fill('form[aria-label="Disable MFA"] #field-disableCode', enrollment["recoveryCodes"][1])
        page_mfa.evaluate(
            "() => { const d = document.querySelector('#sa-settings-dialog'); if (d) d.dataset.saStale = 'disable'; }"
        )
        _submit(page_mfa, "Disable MFA")
        _wait_body(page_mfa, "MFA disabled.")
        _poll(
            lambda: page_mfa.evaluate("() => document.querySelector('#sa-settings-dialog')?.dataset.saStale || ''"),
            lambda value: value == "",
            timeout=8,
            message="MFA settings modal did not refresh after disabling",
        )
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
        _click_nav(page_m, "Accounts")
        _wait_body(page_m, "E2E Conflict Recovered")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("accounts screen overflows horizontally on mobile")
        _click_nav(page_m, "Journals")
        _wait_body(page_m, "Journal composer")
        _open_form(page_m, "#sa-journal-new")
        if page_m.locator('form[aria-label="Journal lines"] .sa-table-wrap').count() == 0:
            raise AssertionError("journal line editor is not wrapped in .sa-table-wrap")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("journals composer dialog overflows horizontally on mobile")
        _close_form_dialog(page_m)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("journals screen overflows horizontally on mobile")
        _click_nav(page_m, "Register")
        _wait_body(page_m, "Account register")
        page_m.select_option('form[aria-label="Account register"] #field-account', label=_account_label(_accounts(page_m), "1010"))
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
        _click_nav(page_m, "Customers")
        _wait_body(page_m, "Customer filters")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("customers screen overflows horizontally on mobile")
        _click_nav(page_m, "Invoices")
        _wait_body(page_m, "Invoices")
        _open_form(page_m, "#sa-doc-new")
        page_m.locator('form[aria-label="Invoice details"]').wait_for(state="visible", timeout=8000)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("invoice composer dialog overflows horizontally on mobile")
        _close_form_dialog(page_m)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("invoices screen overflows horizontally on mobile")
        _click_nav(page_m, "AR Aging")
        _wait_body(page_m, "AR Aging filters")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("AR Aging screen overflows horizontally on mobile")
        _click_nav(page_m, "Payment Batches")
        _wait_body(page_m, "Payment batches")
        _open_form(page_m, "#sa-batch-new")
        page_m.locator('form[aria-label="Create payment batch"]').wait_for(state="visible", timeout=8000)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("payment batch dialog overflows horizontally on mobile")
        _close_form_dialog(page_m)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("payment batches screen overflows horizontally on mobile")
        _click_nav(page_m, "Bank Reconciliation")
        _wait_body(page_m, "Bank reconciliation")
        _open_form(page_m, "#sa-bank-import-new")
        page_m.locator('form[aria-label="Import bank statement"]').wait_for(state="visible", timeout=8000)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("bank import dialog overflows horizontally on mobile")
        _close_form_dialog(page_m)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("bank screen overflows horizontally on mobile")
        _click_nav(page_m, "Budgets & Dimensions")
        _wait_body(page_m, "Budget setup")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("budgets screen overflows horizontally on mobile")
        _click_nav(page_m, "Scheduled Journals")
        _wait_body(page_m, "Scheduled journals")
        _open_form(page_m, "#sa-scheduled-new")
        page_m.locator('form[aria-label="Recurring journal"]').wait_for(state="visible", timeout=8000)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("scheduled composer dialog overflows horizontally on mobile")
        _close_form_dialog(page_m)
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("scheduled screen overflows horizontally on mobile")
        _click_nav(page_m, "Multi-Currency FX")
        _wait_body(page_m, "Exchange rate / FX actions")
        _open_form(page_m, "#sa-fx-new")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("FX dialog overflows horizontally on mobile")
        _close_form_dialog(page_m)
        _click_nav(page_m, "Settings")
        _wait_body(page_m, "Appearance")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("settings screen overflows horizontally on mobile")
        settings_width = page_m.evaluate(
            "() => document.querySelector('#sa-settings-dialog')?.getBoundingClientRect().width ?? 0"
        )
        if abs(settings_width - 390) > 2:
            raise AssertionError(f"phone Settings sheet did not resolve to 100vw: width={settings_width}")
        page_m.close()
        return "390x844 mobile: GL/AR/AP/treasury workbenches, forms and settings have no horizontal overflow"

    step("mobile viewport GL/AR/AP workbenches", mobile_matrix)

    def gl_editor_filters_and_errors() -> str:
        ctrl = controller_page()
        _click_nav(ctrl, "Journals")
        _wait_body(ctrl, "Journal composer")
        _open_form(ctrl, "#sa-journal-new")
        today = datetime.date.today().isoformat()
        ctrl.fill('form[aria-label="Journal entry"] #field-description', "E2E Editable Draft")
        ctrl.fill('form[aria-label="Journal entry"] #field-num', "JE-EDIT-1")
        ctrl.fill('form[aria-label="Journal entry"] #field-postDate', today)
        ctrl.select_option('form[aria-label="Journal entry"] #field-currency', "USD")
        _fill_journal_lines(ctrl, [("1010", "", "33.33", ""), ("4020", "", "", "33.33")])
        _poll(lambda: _body(ctrl), lambda text: "Balanced" in text, timeout=5, message="editable draft balanced")
        _submit(ctrl, "Journal entry", "Save draft")
        _wait_form_dialog_closed(ctrl)
        _wait_body(ctrl, "E2E Editable Draft")
        _poll(
            lambda: _api(ctrl, "/api/transactions?q=E2E%20Editable%20Draft")["body"]["data"]["transactions"],
            lambda rows: any(row.get("description") == "E2E Editable Draft" and row.get("status") == "draft" for row in rows),
            timeout=8,
            message="editable draft created",
        )
        # Edit existing draft via PATCH + expectedVersion.
        _open_edit_draft(ctrl, "E2E Editable Draft", "sa-journal-drawer")
        _wait_form_value(ctrl, 'form[aria-label="Journal entry"] #field-description', "E2E Editable Draft")
        ctrl.fill('form[aria-label="Journal entry"] #field-description', "E2E Edited Draft")
        _fill_journal_lines(ctrl, [("1010", "", "44.44", ""), ("4020", "", "", "44.44")])
        _poll(lambda: _body(ctrl), lambda text: "Balanced" in text, timeout=5, message="edited draft balanced")
        _submit(ctrl, "Journal entry", "Update draft")
        _wait_form_dialog_closed(ctrl)
        _wait_body(ctrl, "E2E Edited Draft")
        edited = _poll(
            lambda: _api(ctrl, "/api/transactions?q=E2E%20Edited%20Draft")["body"]["data"]["transactions"],
            lambda rows: any(row.get("description") == "E2E Edited Draft" and row.get("version", 0) >= 2 for row in rows),
            timeout=8,
            message="edited draft persisted",
        )
        edited_tx = next(row for row in edited if row.get("description") == "E2E Edited Draft")
        total_num = sum(int(split["value"]["num"]) * 100 // int(split["value"]["denom"]) for split in edited_tx["splits"] if int(split["value"]["num"]) > 0)
        if total_num != 4444:
            raise AssertionError(f"edited draft debit total not 44.44: {total_num}")
        # Filters (status + q) then reset.
        filter_form = 'form[aria-label="Journal filters"]'
        ctrl.select_option(f'{filter_form} #field-status', "draft")
        ctrl.fill(f'{filter_form} #field-q', "E2E Edited")
        _submit(ctrl, "Journal filters", "Filter journals")
        _wait_body(ctrl, "E2E Edited Draft")
        ctrl.select_option(f'{filter_form} #field-status', "All statuses")
        ctrl.fill(f'{filter_form} #field-q', "")
        _submit(ctrl, "Journal filters", "Filter journals")
        # Attachment metadata count/display.
        digest = "a" * 64
        patched = _api(
            ctrl,
            f"/api/transactions/{edited_tx['id']}",
            "PATCH",
            {"attachments": [digest], "expectedVersion": edited_tx["version"]},
        )
        if patched["status"] != 200:
            raise AssertionError(f"attachment metadata patch failed: {patched}")
        _click_nav(ctrl, "Journals")
        _wait_body(ctrl, "E2E Edited Draft")
        ctrl.locator(".sure-table__row", has_text="E2E Edited Draft").first.click()
        ctrl.locator("#sa-journal-drawer").wait_for(state="visible", timeout=8000)
        _wait_body(ctrl, "Attachments: 1")
        _wait_body(ctrl, digest)
        # Copy to new draft preserves header and split lines.
        ctrl.locator('section[role="region"] button', has_text="Copy to new draft").first.click()
        _form_dialog(ctrl)
        _wait_form_value(ctrl, 'form[aria-label="Journal entry"] #field-description', "Copy of E2E Edited Draft")
        _close_form_dialog(ctrl)
        _open_form(ctrl, "#sa-journal-new")
        # Closed-period draft: draft allowed, posting rejected with E_PERIOD_CLOSED.
        ctrl.fill('form[aria-label="Journal entry"] #field-description', "E2E Closed Draft")
        ctrl.fill('form[aria-label="Journal entry"] #field-num', "JE-CLOSED-1")
        ctrl.fill('form[aria-label="Journal entry"] #field-postDate', "2026-01-15")
        ctrl.select_option('form[aria-label="Journal entry"] #field-currency', "USD")
        _fill_journal_lines(ctrl, [("1010", "", "5.00", ""), ("4020", "", "", "5.00")])
        _poll(lambda: _body(ctrl), lambda text: "Balanced" in text, timeout=5, message="closed-period draft balanced")
        _submit(ctrl, "Journal entry", "Save draft")
        _wait_form_dialog_closed(ctrl)
        _wait_body(ctrl, "E2E Closed Draft")
        _click_nav(page, "Journals")
        _wait_body(page, "E2E Closed Draft")
        page.locator(".sure-table__row", has_text="E2E Closed Draft").first.click()
        page.locator("#sa-journal-drawer").wait_for(state="visible", timeout=8000)
        page.locator('section[role="region"] button', has_text="Approve").first.click()
        _wait_body(page, "pending_approval")
        page.locator('section[role="region"] button', has_text="Post").first.click()
        _wait_body(page, "E_PERIOD_CLOSED")
        closed_rows = _api(page, "/api/transactions?q=E2E%20Closed%20Draft")["body"]["data"]["transactions"]
        if not any(row.get("status") == "pending_approval" for row in closed_rows):
            raise AssertionError("closed-period journal unexpectedly posted")
        # Voucher export via deterministic sure-document report.
        _close_drawer(page)
        page.locator(".sure-table__row", has_text="E2E Service Sale").first.click()
        page.locator("#sa-journal-drawer").wait_for(state="visible", timeout=8000)
        with page.expect_download() as voucher_info:
            page.locator('section[role="region"] button', has_text="Download voucher HTML").first.click()
        voucher = voucher_info.value
        voucher_path = Path(WORK) / "voucher.html"
        voucher.save_as(str(voucher_path))
        voucher_text = voucher_path.read_text(encoding="utf-8")
        if "Journal Entry Register" not in voucher_text or "@page" not in voucher_text:
            raise AssertionError("voucher export is not a sure-document journal register")
        return "journal draft edit PATCH/version, filters, attachment metadata, copy, closed-period E_PERIOD_CLOSED and voucher download"

    step("GL journal edit/filter/closed-period/voucher", gl_editor_filters_and_errors)

    def non_terminating_rational_draft() -> str:
        ctrl = controller_page()
        today = datetime.date.today().isoformat()
        created = _api(
            ctrl,
            "/api/transactions/draft",
            "POST",
            {
                "postDate": today,
                "description": "E2E Third Fraction",
                "num": "JE-FRAC-1",
                "currency": "USD",
                "splits": [
                    {"accountId": _account_id(ctrl, "1010"), "debit": "1/3"},
                    {"accountId": _account_id(ctrl, "4020"), "credit": "1/3"},
                ],
            },
        )
        if created["status"] != 200:
            raise AssertionError(f"fraction draft creation failed: {created}")
        _click_nav(ctrl, "Journals")
        _wait_body(ctrl, "Journal composer")
        filter_form = 'form[aria-label="Journal filters"]'
        ctrl.fill(f'{filter_form} #field-q', "E2E Third Fraction")
        _submit(ctrl, "Journal filters", "Filter journals")
        _wait_body(ctrl, "E2E Third Fraction")
        _open_edit_draft(ctrl, "E2E Third Fraction", "sa-journal-drawer")
        _wait_form_value(ctrl, 'form[aria-label="Journal entry"] #field-description', "E2E Third Fraction")
        _poll(
            lambda: ctrl.locator('form[aria-label="Journal lines"] input[aria-label="Line 1 debit"]').first.input_value(),
            lambda value: value == "1/3",
            timeout=8,
            message="non-terminating debit fraction did not load as 1/3",
        )
        _poll(
            lambda: ctrl.locator('form[aria-label="Journal lines"] input[aria-label="Line 2 credit"]').first.input_value(),
            lambda value: value == "1/3",
            timeout=8,
            message="non-terminating credit fraction did not load as 1/3",
        )
        _poll(lambda: _body(ctrl), lambda text: "Balanced" in text, timeout=5, message="fraction draft never balanced")
        if not ctrl.locator("#sa-journal-save").is_enabled():
            raise AssertionError("fraction draft submit disabled despite balanced 1/3 lines")
        alert = ctrl.locator('form[aria-label="Journal lines"] [role="alert"]').first.inner_text()
        if "invalid characters" in alert.lower():
            raise AssertionError(f"fraction draft reported invalid characters: {alert!r}")
        ctrl.fill('form[aria-label="Journal entry"] #field-description', "E2E Third Fraction Updated")
        _submit(ctrl, "Journal entry", "Update draft")
        _wait_form_dialog_closed(ctrl)
        _wait_body(ctrl, "E2E Third Fraction Updated")
        rows = _poll(
            lambda: _api(ctrl, "/api/transactions?q=E2E%20Third%20Fraction")["body"]["data"]["transactions"],
            lambda items: any(item.get("description") == "E2E Third Fraction Updated" and int(item.get("version", 0)) >= 2 for item in items),
            timeout=8,
            message="fraction draft update did not persist",
        )
        tx = next(item for item in rows if item.get("description") == "E2E Third Fraction Updated")
        debit_split = next(split for split in tx["splits"] if int(split["value"]["num"]) > 0)
        credit_split = next(split for split in tx["splits"] if int(split["value"]["num"]) < 0)
        if int(debit_split["value"]["num"]) * 3 != int(debit_split["value"]["denom"]):
            raise AssertionError(f"fraction debit was altered on update: {debit_split}")
        if int(credit_split["value"]["num"]) * 3 != -int(credit_split["value"]["denom"]):
            raise AssertionError(f"fraction credit was altered on update: {credit_split}")
        ctrl.fill(f'{filter_form} #field-q', "")
        _submit(ctrl, "Journal filters", "Filter journals")
        return "existing 1/3 draft loads as exact fraction inputs, reports balanced without invalid-character errors, and updates/submits preserving 1/3"

    step("non-terminating rational draft", non_terminating_rational_draft)

    def contacts_and_vendors() -> str:
        _click_nav(page, "Customers")
        _wait_body(page, "Customer filters")
        if page.locator('form[aria-label="Customer"]').count() != 0:
            raise AssertionError("customer create form must be dialog-only")
        _open_form(page, "#sa-contact-new")
        customer_email = f"sub-{secrets.token_hex(3)}{chr(64)}example.invalid"
        page.fill('form[aria-label="Customer"] #field-name', "E2E Sub Customer")
        page.fill('form[aria-label="Customer"] #field-email', customer_email)
        page.fill('form[aria-label="Customer"] #field-phone', "555-0100")
        page.fill('form[aria-label="Customer"] #field-billingAddress', "100 Synthetic Way\nDemo City, ST 00000")
        page.select_option('form[aria-label="Customer"] #field-currency', "USD")
        page.fill('form[aria-label="Customer"] #field-termsDays', "30")
        page.fill('form[aria-label="Customer"] #field-taxId', "00-0000101")
        _submit(page, "Customer", "Add customer")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Sub Customer")
        _poll(
            lambda: _api(page, "/api/customers?includeArchived=true")["body"]["data"]["customers"],
            lambda rows: any(row.get("name") == "E2E Sub Customer" for row in rows),
            timeout=8,
            message="customer created",
        )
        page.locator(".sure-table__row", has_text="E2E Sub Customer").first.click()
        _form_dialog(page)
        _wait_form_value(page, 'form[aria-label="Customer"] #field-name', "E2E Sub Customer")
        page.fill('form[aria-label="Customer"] #field-phone', "555-0101")
        page.fill('form[aria-label="Customer"] #field-termsDays', "45")
        _submit(page, "Customer", "Update customer")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/customers?includeArchived=true")["body"]["data"]["customers"],
            lambda rows: any(row.get("name") == "E2E Sub Customer" and row.get("termsDays") == 45 and row.get("phone") == "555-0101" for row in rows),
            timeout=8,
            message="customer updated",
        )
        # Create + archive a temporary customer with confirmation.
        _open_form(page, "#sa-contact-new")
        _wait_form_value(page, 'form[aria-label="Customer"] #field-name', "")
        page.fill('form[aria-label="Customer"] #field-name', "E2E Archive Customer")
        _submit(page, "Customer", "Add customer")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Archive Customer")
        page.locator(".sure-table__row", has_text="E2E Archive Customer").first.click()
        _form_dialog(page)
        _close_form_dialog(page)
        page.locator('section[role="region"] button', has_text="Archive customer").first.click()
        _accept_confirm(page)
        _poll(
            lambda: _api(page, "/api/customers?includeArchived=true")["body"]["data"]["customers"],
            lambda rows: any(row.get("name") == "E2E Archive Customer" and row.get("status") == "archived" for row in rows),
            timeout=8,
            message="customer archived",
        )
        # Customer filters/search.
        page.fill('form[aria-label="Customer filters"] #field-q', "E2E Sub")
        _submit(page, "Customer filters", "Load customers")
        _wait_body(page, "E2E Sub Customer")

        # Vendors incl 1099 + default expense account.
        _click_nav(page, "Vendors")
        _wait_body(page, "Vendor filters")
        _open_form(page, "#sa-contact-new")
        vendor_email = f"vendor-{secrets.token_hex(3)}{chr(64)}example.invalid"
        accounts = _accounts(page)
        page.fill('form[aria-label="Vendor"] #field-name', "E2E Sub Vendor")
        page.fill('form[aria-label="Vendor"] #field-email', vendor_email)
        page.fill('form[aria-label="Vendor"] #field-phone', "555-0200")
        page.fill('form[aria-label="Vendor"] #field-address', "200 Synthetic Ave")
        page.select_option('form[aria-label="Vendor"] #field-currency', "USD")
        page.fill('form[aria-label="Vendor"] #field-termsDays', "30")
        page.fill('form[aria-label="Vendor"] #field-taxId', "00-0000102")
        page.select_option('form[aria-label="Vendor"] #field-is1099', "true")
        page.select_option('form[aria-label="Vendor"] #field-defaultExpenseAccount', label=_account_label(accounts, "5100"))
        _submit(page, "Vendor", "Add vendor")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Sub Vendor")
        vendors = _poll(
            lambda: _api(page, "/api/vendors?includeArchived=true")["body"]["data"]["vendors"],
            lambda rows: any(row.get("name") == "E2E Sub Vendor" and row.get("is1099") for row in rows),
            timeout=8,
            message="vendor created with 1099 flag",
        )
        vendor = next(row for row in vendors if row.get("name") == "E2E Sub Vendor")
        if vendor.get("taxId") != "00-0000102" or not vendor.get("defaultExpenseAccountId"):
            raise AssertionError(f"vendor fields not persisted: {vendor}")
        page.locator(".sure-table__row", has_text="E2E Sub Vendor").first.click()
        _form_dialog(page)
        _wait_form_value(page, 'form[aria-label="Vendor"] #field-name', "E2E Sub Vendor")
        page.fill('form[aria-label="Vendor"] #field-phone', "555-0299")
        page.select_option('form[aria-label="Vendor"] #field-is1099', "true")
        _submit(page, "Vendor", "Update vendor")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/vendors?includeArchived=true")["body"]["data"]["vendors"],
            lambda rows: any(row.get("name") == "E2E Sub Vendor" and row.get("phone") == "555-0299" for row in rows),
            timeout=8,
            message="vendor updated",
        )
        return "customer/vendor list-search-create-edit-archive with currency/terms/tax/1099/expense-account pickers"

    step("AR customers and AP vendors CRUD", contacts_and_vendors)

    def ar_invoice_flow() -> str:
        ctrl = controller_page()
        _click_nav(ctrl, "Invoices")
        _wait_body(ctrl, "Invoices")
        _click_nav(page, "Invoices")
        _wait_body(page, "Invoices")
        if page.locator('form[aria-label="Invoice details"]').count() != 0:
            raise AssertionError("invoice composer must be dialog-only")
        _open_form(page, "#sa-doc-new")
        _wait_select_has_options(page, 'form[aria-label="Invoice details"] #field-contact')
        _assert_unique_ids(page, "Invoices screen with composer dialog")
        customer_id = next(
            row["id"]
            for row in _api(page, "/api/customers")["body"]["data"]["customers"]
            if row.get("name") == "E2E Sub Customer"
        )
        customer_label = _contact_label(page, "/api/customers", "customers", "E2E Sub Customer")
        page.fill('form[aria-label="Invoice details"] #field-number', "E2E-INV-1")
        page.select_option('form[aria-label="Invoice details"] #field-contact', label=customer_label)
        page.fill('form[aria-label="Invoice details"] #field-issueDate', "2026-03-01")
        page.fill('form[aria-label="Invoice details"] #field-dueDate', "2026-04-01")
        page.select_option('form[aria-label="Invoice details"] #field-currency', "USD")
        page.fill('form[aria-label="Invoice details"] #field-memo', "E2E invoice memo")
        _fill_document_lines(
            page,
            "Invoice lines",
            [
                {"description": "UI services", "account": "4020", "quantity": "1", "unitPrice": "100.00", "taxAmount": "0.00"},
                {"description": "Support", "account": "4020", "quantity": "2", "unitPrice": "25.00", "taxCode": "TAX", "taxAmount": "5.00"},
            ],
        )
        _wait_sheet_total(page, "Subtotal", "150.00")
        _wait_sheet_total(page, "Total", "155.00")
        _poll(
            lambda: page.locator('td[data-line-amount="1"]').first.inner_text(),
            lambda text: text == "100.00",
            timeout=5,
            message="live per-line amount for line 1 did not update",
        )
        _poll(
            lambda: page.locator('td[data-line-amount="2"]').first.inner_text(),
            lambda text: text == "50.00",
            timeout=5,
            message="live per-line amount for line 2 did not update",
        )
        _submit(page, "Invoice details", "Create draft")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E-INV-1")
        _poll(
            lambda: _api(page, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-1" and row.get("status") == "draft" for row in rows),
            timeout=8,
            message="invoice draft created",
        )
        _poll(lambda: _body(ctrl), lambda text: "E2E-INV-1" in text, timeout=8, message="controller live invoice push")
        # Update draft via PATCH + expectedVersion.
        _open_edit_draft(page, "E2E-INV-1")
        _wait_form_value(page, 'form[aria-label="Invoice details"] #field-number', "E2E-INV-1")
        page.fill('form[aria-label="Invoice details"] #field-memo', "E2E invoice memo updated")
        page.locator('form[aria-label="Invoice lines"] input[aria-label="Line 2 unit price"]').fill("30.00")
        _wait_sheet_total(page, "Total", "165.00")
        _poll(
            lambda: page.locator('td[data-line-amount="2"]').first.inner_text(),
            lambda text: text == "60.00",
            timeout=5,
            message="live per-line amount did not update to 60.00 while typing",
        )
        _submit(page, "Invoice details", "Update draft")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(
                row.get("number") == "E2E-INV-1"
                and row.get("version", 0) >= 2
                and row.get("total", {}).get("num") == "165"
                and row.get("total", {}).get("denom") == "1"
                for row in rows
            ),
            timeout=8,
            message="invoice draft updated",
        )
        # Owner created the draft: SoD disables owner approval with a reason.
        page.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
        page.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        approve_button = page.locator('section[role="region"] button', has_text="Approve").first
        if not approve_button.is_disabled() or "separation of duties" not in approve_button.inner_text().lower():
            raise AssertionError(f"owner approve not disabled by SoD: {approve_button.inner_text()!r}")
        # Controller approves/posts (cross-user SoD).
        _wait_body(ctrl, "E2E-INV-1")
        ctrl.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
        ctrl.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        ctrl.locator('section[role="region"] button', has_text="Approve").first.click()
        _poll(
            lambda: _api(ctrl, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-1" and row.get("status") == "approved" for row in rows),
            timeout=10,
            message="invoice approved",
        )
        ctrl.locator('section[role="region"] button', has_text="Post").first.click()
        _poll(
            lambda: _api(ctrl, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-1" and row.get("status") == "posted" and row.get("glTxId") for row in rows),
            timeout=10,
            message="invoice posted",
        )
        # Posted invoice is immutable in UI; email action is disabled with hint.
        _close_drawer(page)
        page.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
        page.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        _poll(lambda: _body(page), lambda text: "is posted and immutable" in text, timeout=8, message="immutable posted invoice editor")
        _wait_body(page, "Email disabled")
        if page.locator('form[aria-label="Email invoice"]').count() != 0:
            raise AssertionError("email form rendered while MailPort is disabled")
        email_api = _api(
            page,
            f"/api/invoices/{next(row['id'] for row in _api(page, '/api/invoices?docType=invoice')['body']['data']['invoices'] if row.get('number') == 'E2E-INV-1')}/email",
            "POST",
            {"from": f"billing{chr(64)}example.invalid", "to": customer_label.split(" — ")[1] if " — " in customer_label else f"x{chr(64)}example.invalid"},
        )
        if email_api["status"] != 503 or email_api["body"].get("code") != "E_MAIL_DISABLED":
            raise AssertionError(f"email API not disabled cleanly: {email_api}")
        shared["customer_id"] = customer_id
        shared["customer_label"] = customer_label
        shared["invoice1_id"] = next(row["id"] for row in _api(page, "/api/invoices?docType=invoice")["body"]["data"]["invoices"] if row.get("number") == "E2E-INV-1")
        return "multi-line invoice via real pickers/line editor, draft PATCH, SoD disabled reasons, approve/post, immutable read-only, email disabled hint"

    step("AR invoice draft lifecycle, pickers and line editor", ar_invoice_flow)

    def ar_payments_credit_aging() -> str:
        ctrl = controller_page()
        customer_id = shared["customer_id"]
        customer_label = shared["customer_label"]
        # Apply payment from the posted invoice (pre-selected open invoice).
        _click_nav(page, "Invoices")
        _wait_body(page, "E2E-INV-1")
        page.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
        page.locator('section[role="region"] button', has_text="Apply payment").first.click()
        _wait_body(page, "AR payments")
        _form_dialog(page)
        _wait_body(page, "Apply payment")
        _wait_select_has_options(page, 'form[aria-label="Apply payment"] #field-invoice')
        _poll(
            lambda: page.locator('form[aria-label="Apply payment"] #field-invoice').input_value(),
            lambda value: "E2E-INV-1" in value and "165.00" in value,
            timeout=12,
            message="payment form did not preselect invoice with outstanding balance",
        )
        # Overpayment guard.
        page.fill('form[aria-label="Apply payment"] #field-amount', "999.00")
        _submit(page, "Apply payment", "Apply payment")
        _wait_body(page, "exceeds outstanding balance")
        # Pay full amount with idempotency key.
        page.fill('form[aria-label="Apply payment"] #field-amount', "165.00")
        page.fill('form[aria-label="Apply payment"] #field-paymentDate', "2026-03-15")
        page.select_option('form[aria-label="Apply payment"] #field-method', "bank")
        page.fill('form[aria-label="Apply payment"] #field-reference', "PAY-UI-1")
        page.fill('form[aria-label="Apply payment"] #field-idempotencyKey', "pay-ui-1")
        _submit(page, "Apply payment", "Apply payment")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-1" and row.get("status") == "paid" for row in rows),
            timeout=10,
            message="invoice paid via payment form",
        )
        _wait_body(page, "PAY-UI-1")
        page.locator(".sure-table__row", has_text="PAY-UI-1").first.click()
        _wait_body(page, "Payment 2026-03-15")
        # Credit note from the paid invoice.
        _click_nav(page, "Invoices")
        _wait_body(page, "E2E-INV-1")
        page.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
        page.locator('section[role="region"] button', has_text="Create credit note").first.click()
        _wait_form_value(page, 'form[aria-label="Invoice details"] #field-memo', "Credit for E2E-INV-1")
        page.fill('form[aria-label="Invoice details"] #field-number', "E2E-CN-1")
        _wait_sheet_total(page, "Total", "165.00")
        _submit(page, "Invoice details", "Create draft")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E-CN-1")
        credit = _poll(
            lambda: _api(page, "/api/invoices?docType=credit_note")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-CN-1" and row.get("status") == "draft" for row in rows),
            timeout=8,
            message="credit note draft created",
        )
        _click_nav(ctrl, "Invoices")
        _wait_body(ctrl, "Invoice filters")
        ctrl.select_option('form[aria-label="Invoice filters"] #field-filterDocType', label="Credit notes")
        _submit(ctrl, "Invoice filters", "Load invoices")
        _wait_body(ctrl, "E2E-CN-1")
        ctrl.locator(".sure-table__row", has_text="E2E-CN-1").first.click()
        ctrl.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        ctrl.locator('section[role="region"] button', has_text="Approve").first.click()
        _poll(
            lambda: _api(ctrl, "/api/invoices?docType=credit_note")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-CN-1" and row.get("status") == "approved" for row in rows),
            timeout=10,
            message="credit note approved",
        )
        ctrl.locator('section[role="region"] button', has_text="Post").first.click()
        _poll(
            lambda: _api(ctrl, "/api/invoices?docType=credit_note")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-CN-1" and row.get("status") == "posted" for row in rows),
            timeout=10,
            message="credit note posted",
        )
        # Credit note docType filter.
        _click_nav(page, "Invoices")
        page.select_option('form[aria-label="Invoice filters"] #field-filterDocType', label="Credit notes")
        _submit(page, "Invoice filters", "Load invoices")
        _wait_body(page, "E2E-CN-1")
        page.select_option('form[aria-label="Invoice filters"] #field-filterDocType', label="Invoices")
        _submit(page, "Invoice filters", "Load invoices")
        _wait_body(page, "E2E-INV-1")
        # Standalone invoice + blank amount full payment.
        _click_nav(page, "Invoices")
        new_button = page.locator("#sa-doc-new").first
        if new_button.count() > 0:
            new_button.click()
        else:
            page.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
            page.locator("#sa-doc-new").first.click()
        _poll(
            lambda: page.locator('form[aria-label="Invoice details"] #field-number').input_value(),
            lambda value: value.startswith("INV-"),
            timeout=8,
            message="new invoice number was not suggested",
        )
        page.fill('form[aria-label="Invoice details"] #field-number', "E2E-INV-2")
        page.select_option('form[aria-label="Invoice details"] #field-contact', label=customer_label)
        page.fill('form[aria-label="Invoice details"] #field-issueDate', "2026-03-10")
        page.fill('form[aria-label="Invoice details"] #field-dueDate', "2026-04-10")
        page.select_option('form[aria-label="Invoice details"] #field-currency', "USD")
        _fill_document_lines(
            page,
            "Invoice lines",
            [{"description": "Standalone", "account": "4020", "quantity": "1", "unitPrice": "50.00", "taxAmount": "0.00"}],
        )
        _wait_sheet_total(page, "Total", "50.00")
        _submit(page, "Invoice details", "Create draft")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E-INV-2")
        invoice2 = _poll(
            lambda: _api(page, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-2" and row.get("status") == "draft" for row in rows),
            timeout=8,
            message="second invoice draft",
        )
        invoice2 = next(row for row in invoice2 if row.get("number") == "E2E-INV-2")
        _click_nav(ctrl, "Invoices")
        _wait_body(ctrl, "E2E-INV-2")
        ctrl.locator(".sure-table__row", has_text="E2E-INV-2").first.click()
        ctrl.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        ctrl.locator('section[role="region"] button', has_text="Approve").first.click()
        _poll(
            lambda: _api(ctrl, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-2" and row.get("status") == "approved" for row in rows),
            timeout=10,
            message="second invoice approved",
        )
        ctrl.locator('section[role="region"] button', has_text="Post").first.click()
        _poll(
            lambda: _api(ctrl, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-2" and row.get("status") == "posted" for row in rows),
            timeout=10,
            message="second invoice posted",
        )
        _click_nav(page, "Payments")
        _wait_body(page, "AR payments")
        _open_form(page, "#sa-payment-new")
        _wait_select_has_options(page, 'form[aria-label="Apply payment"] #field-invoice')
        invoice2_label = None
        for option in page.locator('form[aria-label="Apply payment"] #field-invoice option').all_inner_texts():
            if "E2E-INV-2" in option:
                invoice2_label = option
                break
        if not invoice2_label:
            raise AssertionError("open invoice picker missing E2E-INV-2")
        page.select_option('form[aria-label="Apply payment"] #field-invoice', label=invoice2_label)
        page.fill('form[aria-label="Apply payment"] #field-paymentDate', "2026-03-20")
        page.select_option('form[aria-label="Apply payment"] #field-method', "cash")
        page.fill('form[aria-label="Apply payment"] #field-reference', "PAY-UI-2")
        _submit(page, "Apply payment", "Apply payment")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/invoices?docType=invoice")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-INV-2" and row.get("status") == "paid" for row in rows),
            timeout=10,
            message="blank-amount payment paid full outstanding",
        )
        # Seed an open invoice for positive AR aging via API (UI creation already covered).
        inv3 = _api(
            page,
            "/api/invoices",
            "POST",
            {
                "docType": "invoice",
                "number": "E2E-INV-3",
                "contactId": customer_id,
                "issueDate": "2026-03-15",
                "dueDate": "2026-04-15",
                "currencyId": "USD",
                "memo": "Aging invoice",
                "lines": [
                    {
                        "accountId": _account_id(page, "4020"),
                        "description": "Aging service",
                        "quantity": "1",
                        "unitPrice": "75.00",
                        "taxAmount": "0.00",
                    }
                ],
            },
        )
        if inv3["status"] != 200:
            raise AssertionError(f"seed aging invoice failed: {inv3}")
        inv3_id = inv3["body"]["data"]["invoice"]["id"]
        approved3 = _api(ctrl, f"/api/invoices/{inv3_id}/approve", "POST", {"expectedVersion": 1})
        if approved3["status"] != 200:
            raise AssertionError(f"approve aging invoice failed: {approved3}")
        posted3 = _api(ctrl, f"/api/invoices/{inv3_id}/post", "POST", {})
        if posted3["status"] != 200:
            raise AssertionError(f"post aging invoice failed: {posted3}")
        # Document workbench aging filter excludes fully paid documents.
        _click_nav(page, "Invoices")
        _wait_body(page, "Invoice filters")
        page.select_option('form[aria-label="Invoice filters"] #field-filterDocType', label="Invoices")
        page.select_option('form[aria-label="Invoice filters"] #field-filterAging', "90_plus")
        _submit(page, "Invoice filters", "Load invoices")
        _poll(
            lambda: (
                page.locator(".sure-table__row", has_text="E2E-INV-3").count(),
                page.locator(".sure-table__row", has_text="E2E-INV-1").count(),
                page.locator(".sure-table__row", has_text="E2E-INV-2").count(),
                "aging filter 90_plus" in _body(page),
            ),
            lambda counts: counts == (1, 0, 0, True),
            timeout=10,
            message="aging filter did not show only posted overdue invoice and exclude paid documents",
        )
        page.select_option('form[aria-label="Invoice filters"] #field-filterAging', "Any aging")
        _submit(page, "Invoice filters", "Load invoices")
        # AR aging filters, buckets, drill-down and exports.
        _click_nav(page, "AR Aging")
        _wait_body(page, "AR Aging filters")
        page.fill('form[aria-label="AR Aging filters"] #field-asOf', "2026-12-31")
        page.select_option('form[aria-label="AR Aging filters"] #field-currency', "USD")
        _submit(page, "AR Aging filters", "Run AR Aging")
        _wait_body(page, "Total outstanding")
        _wait_body(page, "E2E-INV-3")
        # Report-level exports stay on the page and are reachable without selecting a row.
        with page.expect_download() as aging_download_info:
            page.locator('section[role="region"] button', has_text="Download HTML").first.click()
        aging_download = aging_download_info.value
        aging_path = Path(WORK) / "ar-aging.html"
        aging_download.save_as(str(aging_path))
        aging_html = aging_path.read_text(encoding="utf-8")
        if "Accounts Receivable Aging" not in aging_html or "@page" not in aging_html:
            raise AssertionError("AR aging HTML export is not a sure-document report")
        with page.expect_popup() as aging_popup_info:
            page.locator('section[role="region"] button', has_text="Open print view").first.click()
        aging_popup = aging_popup_info.value
        aging_popup.wait_for_load_state("load")
        if "companyId=" not in aging_popup.url or "bookId=" not in aging_popup.url:
            raise AssertionError(f"AR aging print view missing scope query: {aging_popup.url}")
        if "Accounts Receivable Aging" not in aging_popup.inner_text("body") or "E2E Service Sale" in aging_popup.inner_text("body"):
            raise AssertionError("AR aging print view content/scope mismatch")
        aging_popup.close()
        page.locator(".sure-table__row", has_text="E2E-INV-3").first.click()
        page.locator("#sa-aging-drawer").wait_for(state="visible", timeout=8000)
        _wait_body(page, "Selected E2E-INV-3")
        page.locator('#sa-aging-drawer button', has_text="Open selected invoice").first.click()
        _wait_body(page, "E2E-INV-3")
        return "apply payment (pre-select, overpayment guard, idempotency), credit note flow/filter, blank full payment, paid-doc aging exclusion, AR aging buckets/drill-down/export/print scope"

    step("AR payments, credit notes and AR aging", ar_payments_credit_aging)

    def invoice_document_multipage_credit_void() -> str:
        ctrl = controller_page()
        customer_id = shared["customer_id"]
        account_id = _account_id(page, "4020")
        lines = [
            {
                "accountId": account_id,
                "description": f"Multi-page line {index + 1}",
                "quantity": "1",
                "unitPrice": "10.00",
                "taxAmount": "0.00",
            }
            for index in range(40)
        ]
        created = _api(
            page,
            "/api/invoices",
            "POST",
            {
                "docType": "invoice",
                "number": "E2E-DOC-40",
                "contactId": customer_id,
                "issueDate": "2026-03-01",
                "dueDate": "2026-04-01",
                "currencyId": "USD",
                "memo": "Multi-page guard invoice",
                "lines": lines,
            },
        )
        if created["status"] != 200:
            raise AssertionError(f"multi-page invoice creation failed: {created}")
        inv_id = created["body"]["data"]["invoice"]["id"]
        if _api(ctrl, f"/api/invoices/{inv_id}/approve", "POST", {"expectedVersion": 1})["status"] != 200:
            raise AssertionError("multi-page invoice approve failed")
        if _api(ctrl, f"/api/invoices/{inv_id}/post", "POST", {})["status"] != 200:
            raise AssertionError("multi-page invoice post failed")
        doc_html = page.evaluate(
            "async (id) => { const r = await fetch(`/api/invoices/${id}/document?format=html&generatedAt=2026-12-31`); return await r.text(); }",
            inv_id,
        )
        if "totals.tax_guard" not in doc_html and "Credit Total" in doc_html:
            raise AssertionError("unexpected document content")
        sheets = doc_html.split('<section class="sure-document__sheet"')[1:]
        if len(sheets) < 2:
            raise AssertionError(f"40-line invoice did not paginate cleanly: {len(sheets)} sheets")
        if "Balance Due" in sheets[0]:
            raise AssertionError("first multi-page sheet must not contain totals over rows")
        if "Balance Due" not in sheets[-1] or "400.00" not in sheets[-1]:
            raise AssertionError("final multi-page sheet missing totals")
        import re as _re
        for sheet in sheets:
            for top_text in _re.findall(r"top:([0-9.]+)pt", sheet):
                if float(top_text) > 700:
                    raise AssertionError(f"invoice element top {top_text}pt overlaps footer area")
        # Credit note document uses credit labels/signs, not Balance Due.
        credit = _api(
            page,
            "/api/invoices",
            "POST",
            {
                "docType": "credit_note",
                "number": "E2E-DOC-CN",
                "contactId": customer_id,
                "issueDate": "2026-03-02",
                "dueDate": "2026-04-02",
                "currencyId": "USD",
                "lines": [{"accountId": account_id, "description": "Credit", "quantity": "1", "unitPrice": "40.00", "taxAmount": "0.00"}],
            },
        )
        if credit["status"] != 200:
            raise AssertionError(f"credit note create failed: {credit}")
        cn_id = credit["body"]["data"]["invoice"]["id"]
        _api(ctrl, f"/api/invoices/{cn_id}/approve", "POST", {"expectedVersion": 1})
        _api(ctrl, f"/api/invoices/{cn_id}/post", "POST", {})
        cn_html = page.evaluate(
            "async (id) => { const r = await fetch(`/api/invoices/${id}/document?format=html&generatedAt=2026-12-31`); return await r.text(); }",
            cn_id,
        )
        if "Credit Total" not in cn_html or "Credit Remaining" not in cn_html or "Balance Due" in cn_html:
            raise AssertionError("credit note document labels are incorrect")
        # Voided draft shows VOIDED status and zero balance due.
        voided = _api(
            page,
            "/api/invoices",
            "POST",
            {
                "docType": "invoice",
                "number": "E2E-DOC-VOID",
                "contactId": customer_id,
                "issueDate": "2026-03-03",
                "dueDate": "2026-04-03",
                "currencyId": "USD",
                "lines": [{"accountId": account_id, "description": "Void me", "quantity": "1", "unitPrice": "25.00", "taxAmount": "0.00"}],
            },
        )
        if voided["status"] != 200:
            raise AssertionError(f"voided invoice create failed: {voided}")
        void_id = voided["body"]["data"]["invoice"]["id"]
        if _api(page, f"/api/invoices/{void_id}/void", "POST", {"expectedVersion": 1})["status"] != 200:
            raise AssertionError("void draft failed")
        void_html = page.evaluate(
            "async (id) => { const r = await fetch(`/api/invoices/${id}/document?format=html&generatedAt=2026-12-31`); return await r.text(); }",
            void_id,
        )
        if "VOIDED" not in void_html or "voided" not in void_html.lower() or "0.00" not in void_html:
            raise AssertionError("voided invoice document did not show voided status and 0.00 balance")
        return "40-line multi-page invoice layout, credit-note labels/signs and voided zero-balance document"

    step("invoice document multi-page, credit-note and voided layout", invoice_document_multipage_credit_void)

    def ap_bills_batches_tax() -> str:
        ctrl = controller_page()
        vendor_label = _contact_label(page, "/api/vendors", "vendors", "E2E Sub Vendor")
        vendor_id = next(
            row["id"]
            for row in _api(page, "/api/vendors")["body"]["data"]["vendors"]
            if row.get("name") == "E2E Sub Vendor"
        )
        _click_nav(page, "Bills")
        _wait_body(page, "Bills")
        if page.locator('form[aria-label="Bill details"]').count() != 0:
            raise AssertionError("bill composer must be dialog-only")
        _open_form(page, "#sa-doc-new")
        _wait_select_has_options(page, 'form[aria-label="Bill details"] #field-contact')
        _assert_unique_ids(page, "Bills screen with composer dialog")
        page.fill('form[aria-label="Bill details"] #field-number', "E2E-BILL-1")
        page.select_option('form[aria-label="Bill details"] #field-contact', label=vendor_label)
        page.fill('form[aria-label="Bill details"] #field-issueDate', "2026-03-05")
        page.fill('form[aria-label="Bill details"] #field-dueDate', "2026-04-05")
        page.select_option('form[aria-label="Bill details"] #field-currency', "USD")
        page.fill('form[aria-label="Bill details"] #field-memo', "UI supplies")
        _fill_document_lines(
            page,
            "Bill lines",
            [{"description": "UI supplies", "account": "5100", "quantity": "1", "unitPrice": "40.00", "taxAmount": "0.00"}],
        )
        _wait_sheet_total(page, "Total", "40.00")
        _submit(page, "Bill details", "Create draft")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E-BILL-1")
        bill = _poll(
            lambda: _api(page, "/api/bills?docType=bill")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-BILL-1" and row.get("status") == "draft" for row in rows),
            timeout=8,
            message="bill draft created",
        )
        bill_id = next(row["id"] for row in bill if row.get("number") == "E2E-BILL-1")
        _click_nav(ctrl, "Bills")
        _wait_body(ctrl, "E2E-BILL-1")
        ctrl.locator(".sure-table__row", has_text="E2E-BILL-1").first.click()
        ctrl.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        ctrl.locator('section[role="region"] button', has_text="Approve").first.click()
        _poll(
            lambda: _api(ctrl, "/api/bills?docType=bill")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-BILL-1" and row.get("status") == "approved" for row in rows),
            timeout=10,
            message="bill approved",
        )
        ctrl.locator('section[role="region"] button', has_text="Post").first.click()
        _poll(
            lambda: _api(ctrl, "/api/bills?docType=bill")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-BILL-1" and row.get("status") == "posted" for row in rows),
            timeout=10,
            message="bill posted",
        )
        # Bill credit from bill.
        _click_nav(page, "Bills")
        _wait_body(page, "E2E-BILL-1")
        page.locator(".sure-table__row", has_text="E2E-BILL-1").first.click()
        page.locator('section[role="region"] button', has_text="Create bill credit").first.click()
        _wait_form_value(page, 'form[aria-label="Bill details"] #field-memo', "Credit for E2E-BILL-1")
        page.fill('form[aria-label="Bill details"] #field-number', "E2E-BC-1")
        _wait_sheet_total(page, "Total", "40.00")
        _submit(page, "Bill details", "Create draft")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E-BC-1")
        _click_nav(ctrl, "Bills")
        _wait_body(ctrl, "E2E-BILL-1")
        ctrl.select_option('form[aria-label="Bill filters"] #field-filterDocType', label="Bill credits")
        _submit(ctrl, "Bill filters", "Load bills")
        _wait_body(ctrl, "E2E-BC-1")
        ctrl.locator(".sure-table__row", has_text="E2E-BC-1").first.click()
        ctrl.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        ctrl.locator('section[role="region"] button', has_text="Approve").first.click()
        _poll(
            lambda: _api(ctrl, "/api/bills?docType=bill_credit")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-BC-1" and row.get("status") == "approved" for row in rows),
            timeout=10,
            message="bill credit approved",
        )
        ctrl.locator('section[role="region"] button', has_text="Post").first.click()
        _poll(
            lambda: _api(ctrl, "/api/bills?docType=bill_credit")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-BC-1" and row.get("status") == "posted" for row in rows),
            timeout=10,
            message="bill credit posted",
        )
        # AP aging.
        _click_nav(page, "AP Aging")
        _wait_body(page, "AP Aging filters")
        page.fill('form[aria-label="AP Aging filters"] #field-asOf', "2026-12-31")
        page.select_option('form[aria-label="AP Aging filters"] #field-currency', "USD")
        _submit(page, "AP Aging filters", "Run AP Aging")
        _wait_body(page, "Total outstanding")
        _wait_body(page, "E2E-BILL-1")
        page.locator(".sure-table__row", has_text="E2E-BILL-1").first.click()
        _wait_body(page, "Selected E2E-BILL-1")
        # Vendor 1099/tax summary.
        _click_nav(page, "Vendor 1099/Tax")
        _wait_body(page, "Vendor 1099 filters")
        page.fill('form[aria-label="Vendor 1099 filters"] #field-year', "2026")
        page.select_option('form[aria-label="Vendor 1099 filters"] #field-currency', "USD")
        _submit(page, "Vendor 1099 filters", "Run vendor 1099 report")
        _wait_body(page, "Vendor 1099 / Tax Summary")
        _wait_body(page, "E2E Sub Vendor")
        page.locator(".sure-table__row", has_text="E2E Sub Vendor").first.click()
        _wait_body(page, "Vendor E2E Sub Vendor")
        with page.expect_download() as tax_download_info:
            page.locator('section[role="region"] button', has_text="Download CSV").first.click()
        tax_download = tax_download_info.value
        tax_path = Path(WORK) / "vendor-tax.csv"
        tax_download.save_as(str(tax_path))
        if not tax_path.read_text(encoding="utf-8").startswith("Vendor,Tax ID last 4"):
            raise AssertionError("vendor 1099 CSV export header mismatch")
        # Payment batch create/validate/approve/post with SoD.
        _click_nav(page, "Payment Batches")
        _wait_body(page, "Payment batches")
        _open_form(page, "#sa-batch-new")
        _wait_body(page, "Create payment batch")
        _wait_body(page, "E2E-BILL-1")
        page.locator('input[aria-label="Include E2E-BILL-1"]').first.check()
        page.locator('input[aria-label="Amount E2E-BILL-1"]').first.fill("999.00")
        _poll(lambda: _body(page), lambda text: "exceeds outstanding balance" in text, timeout=5, message="overpayment guard in batch builder")
        if not page.locator("#sa-batch-create").is_disabled():
            raise AssertionError("payment batch create should be disabled while amount exceeds outstanding")
        page.locator('input[aria-label="Amount E2E-BILL-1"]').first.fill("")
        _poll(lambda: _body(page), lambda text: "40.00 USD" in text, timeout=5, message="batch live total not updated")
        page.click("#sa-batch-create")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/payment-batches")["body"]["data"]["batches"],
            lambda batches: any(batch.get("status") == "draft" for batch in batches),
            timeout=10,
            message="payment batch draft created",
        )
        batches = _api(page, "/api/payment-batches")["body"]["data"]["batches"]
        batch = next(batch for batch in batches if batch.get("status") == "draft")
        batch_id = batch["id"]
        _poll(
            lambda: page.locator(".sure-table__row", has_text="draft").count(),
            bool,
            timeout=10,
            message="created payment batch row missing",
        )
        page.locator(".sure-table__row", has_text="draft").first.click()
        page.locator("#sa-batch-drawer").wait_for(state="visible", timeout=8000)
        _wait_body(page, "Payment batch")
        owner_approve = page.locator('section[role="region"] button', has_text="Approve batch").first
        if not owner_approve.is_disabled() or "separation of duties" not in owner_approve.inner_text().lower():
            raise AssertionError(f"owner batch approval not disabled by SoD: {owner_approve.inner_text()!r}")
        _click_nav(ctrl, "Payment Batches")
        _wait_body(ctrl, "Payment batches")
        _wait_body(ctrl, "draft")
        ctrl.locator(".sure-table__row", has_text="draft").first.click()
        ctrl.locator("#sa-batch-drawer").wait_for(state="visible", timeout=8000)
        ctrl.locator('section[role="region"] button', has_text="Approve batch").first.click()
        _poll(
            lambda: _api(ctrl, f"/api/payment-batches/{batch_id}")["body"]["data"]["batch"]["status"],
            lambda status: status == "approved",
            timeout=10,
            message="payment batch approved",
        )
        ctrl.locator('section[role="region"] button', has_text="Post batch").first.click()
        _poll(
            lambda: _api(ctrl, f"/api/payment-batches/{batch_id}")["body"]["data"]["batch"]["status"],
            lambda status: status == "posted",
            timeout=10,
            message="payment batch posted",
        )
        _poll(
            lambda: _api(ctrl, "/api/bills?docType=bill")["body"]["data"]["invoices"],
            lambda rows: any(row.get("number") == "E2E-BILL-1" and row.get("status") == "paid" for row in rows),
            timeout=10,
            message="bill paid by payment batch",
        )
        shared["vendor_id"] = vendor_id
        shared["bill_id"] = bill_id
        return "vendor bill/credit approve/post, AP aging, vendor 1099/tax export, payment batch overpayment guard + SoD approve/post"

    step("AP bills, bill credits, payment batches, aging and 1099", ap_bills_batches_tax)

    def treasury_bank_budget_schedule_fx() -> str:
        accounts = _accounts(page)
        # Bank import + match with account/statement pickers.
        _click_nav(page, "Bank Reconciliation")
        _wait_body(page, "Bank reconciliation")
        if page.locator('form[aria-label="Import bank statement"]').count() != 0:
            raise AssertionError("bank import form must be dialog-only")
        _open_form(page, "#sa-bank-import-new")
        page.select_option('form[aria-label="Import bank statement"] #field-bankAccount', label=_account_label(accounts, "1010"))
        page.fill('form[aria-label="Import bank statement"] #field-bankFilename', "e2e-statement.csv")
        page.select_option('form[aria-label="Import bank statement"] #field-bankFormat', "csv")
        page.fill(
            'form[aria-label="Import bank statement"] #field-bankContent',
            "Date,Description,Amount,Reference\n2026-03-15,CUSTOMER PAYMENT E2E-INV-1,165.00,PAY-UI-1",
        )
        _submit(page, "Import bank statement", "Import statement")
        _wait_form_dialog_closed(page)
        _wait_body(page, "e2e-statement.csv")
        statements = _poll(
            lambda: _api(page, "/api/bank/statements")["body"]["data"]["statements"],
            lambda rows: any(item.get("filename") == "e2e-statement.csv" for item in rows),
            timeout=10,
            message="bank statement listed",
        )
        statement = next(item for item in statements if item.get("filename") == "e2e-statement.csv")
        _open_form(page, "#sa-bank-reconcile-open")
        _wait_body(page, "Match and reconcile")
        statement_label = f"{statement['filename']} — {statement['sourceFormat']} — {statement['status']}"
        page.select_option('form[aria-label="Match and reconcile"] #field-matchStatement', label=statement_label)
        page.select_option('form[aria-label="Match and reconcile"] #field-matchAction', "match")
        page.select_option('form[aria-label="Match and reconcile"] #field-matchAccount', label=_account_label(accounts, "1010"))
        _submit(page, "Match and reconcile", "Run reconciliation action")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/bank/statements")["body"]["data"]["statements"],
            lambda rows: any(
                item.get("id") == statement["id"]
                and any(line.get("reconcileState") == "matched" for line in item.get("lines", []))
                for item in rows
            ),
            timeout=10,
            message="statement line matched",
        )
        # Budget setup + variance + dimensions (all dialogs on demand).
        _click_nav(page, "Budgets & Dimensions")
        _wait_body(page, "Budget setup")
        if page.locator('form[aria-label="Budget setup"]').count() != 0:
            raise AssertionError("budget setup form must be dialog-only for managers")
        _open_form(page, "#sa-budget-new")
        page.select_option('form[aria-label="Budget setup"] #field-budgetAction', "create")
        page.fill('form[aria-label="Budget setup"] #field-budgetName', "E2E Budget")
        page.fill('form[aria-label="Budget setup"] #field-budgetYear', "2026")
        _submit(page, "Budget setup", "Save budget")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Budget")
        budgets = _poll(
            lambda: _api(page, "/api/budgets")["body"]["data"]["budgets"],
            lambda rows: any(row.get("name") == "E2E Budget" for row in rows),
            timeout=8,
            message="budget not created",
        )
        budget_id = next(row["id"] for row in budgets if row.get("name") == "E2E Budget")
        _open_form(page, "#sa-budget-new")
        _poll(
            lambda: page.locator('form[aria-label="Budget setup"] #field-budgetId option').all_inner_texts(),
            lambda texts: any("E2E Budget" in text for text in texts),
            timeout=8,
            message="budget picker not populated",
        )
        budget_label = next(text for text in page.locator('form[aria-label="Budget setup"] #field-budgetId option').all_inner_texts() if "E2E Budget" in text)
        page.select_option('form[aria-label="Budget setup"] #field-budgetAction', "set-amount")
        page.select_option('form[aria-label="Budget setup"] #field-budgetId', label=budget_label)
        page.select_option('form[aria-label="Budget setup"] #field-budgetAccount', label=_account_label(accounts, "5100"))
        page.fill('form[aria-label="Budget setup"] #field-budgetPeriod', "2026-03")
        page.fill('form[aria-label="Budget setup"] #field-budgetAmount', "500.00")
        _submit(page, "Budget setup", "Save budget")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/budgets")["body"]["data"]["budgets"],
            lambda rows: any(row.get("id") == budget_id and len(row.get("amounts", [])) >= 1 for row in rows),
            timeout=8,
            message="budget amount not saved",
        )
        _open_form(page, "#sa-budget-new")
        page.select_option('form[aria-label="Budget setup"] #field-budgetAction', "variance")
        page.select_option('form[aria-label="Budget setup"] #field-budgetId', label=budget_label)
        _submit(page, "Budget setup", "Save budget")
        _wait_form_dialog_closed(page)
        _poll(lambda: _body(page), lambda text: "2026-03" in text and "500.00" in text, timeout=10, message="budget variance not rendered")
        _open_form(page, "#sa-cost-center-new")
        page.fill('form[aria-label="Cost center"] #field-ccCode', "CC-E2E")
        page.fill('form[aria-label="Cost center"] #field-ccName', "E2E Cost Center")
        _submit(page, "Cost center", "Add cost center")
        _wait_form_dialog_closed(page)
        _wait_body(page, "CC-E2E")
        _open_form(page, "#sa-job-new")
        page.fill('form[aria-label="Job"] #field-jobCode', "JOB-E2E")
        page.fill('form[aria-label="Job"] #field-jobName', "E2E Job")
        _submit(page, "Job", "Add job")
        _wait_form_dialog_closed(page)
        _wait_body(page, "JOB-E2E")
        # Scheduled journal create + idempotent run (balanced line editor, no JSON).
        _click_nav(page, "Scheduled Journals")
        _wait_body(page, "Scheduled journals")
        if page.locator('form[aria-label="Recurring journal"]').count() != 0:
            raise AssertionError("scheduled journal composer must be dialog-only")
        _open_form(page, "#sa-scheduled-new")
        page.fill('form[aria-label="Recurring journal"] #field-scheduleName', "E2E Monthly Rent")
        page.select_option('form[aria-label="Recurring journal"] #field-scheduleFrequency', "monthly")
        page.fill('form[aria-label="Recurring journal"] #field-scheduleStart', "2026-03-01")
        page.fill('form[aria-label="Recurring journal"] #field-scheduleDescription', "E2E monthly rent template")
        page.select_option('form[aria-label="Recurring journal"] #field-scheduleAction', "create")
        _fill_journal_lines(page, [("5100", "Rent", "50.00", ""), ("1010", "", "", "50.00")])
        _poll(lambda: _body(page), lambda text: "Balanced" in text, timeout=5, message="schedule template lines balanced")
        _submit(page, "Recurring journal", "Run schedule action")
        _wait_form_dialog_closed(page)
        _wait_body(page, "E2E Monthly Rent")
        _open_form(page, "#sa-scheduled-new")
        page.fill('form[aria-label="Recurring journal"] #field-scheduleRunAsOf', "2026-03-20")
        page.select_option('form[aria-label="Recurring journal"] #field-scheduleAction', "run")
        _submit(page, "Recurring journal", "Run schedule action")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/scheduled/runs")["body"]["data"].get("runs", []),
            lambda runs: len(runs) >= 1,
            timeout=10,
            message="scheduled run not recorded",
        )
        # FX rate feed + consolidation using currency pickers.
        _click_nav(page, "Multi-Currency FX")
        _wait_body(page, "Multi-Currency FX")
        if page.locator('form[aria-label="Exchange rate / FX actions"]').count() != 0:
            raise AssertionError("FX actions form must be dialog-only for managers")
        _open_form(page, "#sa-fx-new")
        page.select_option('form[aria-label="Exchange rate / FX actions"] #field-fxFrom', "KWD")
        page.select_option('form[aria-label="Exchange rate / FX actions"] #field-fxTo', "USD")
        page.fill('form[aria-label="Exchange rate / FX actions"] #field-fxRate', "3.25")
        page.fill('form[aria-label="Exchange rate / FX actions"] #field-fxDate', "2026-03-31")
        page.select_option('form[aria-label="Exchange rate / FX actions"] #field-fxAction', "set-rate")
        _submit(page, "Exchange rate / FX actions", "Run FX action")
        _wait_form_dialog_closed(page)
        _wait_body(page, "Rate KWD/USD stored for 2026-03-31.")
        _open_form(page, "#sa-fx-new")
        page.select_option('form[aria-label="Exchange rate / FX actions"] #field-fxAction', "consolidate")
        _submit(page, "Exchange rate / FX actions", "Run FX action")
        _wait_form_dialog_closed(page)
        _wait_body(page, "Consolidation USD")
        return "bank import+match dialogs, budget setup/variance/dimensions dialogs, scheduled journal balanced template+run dialog, FX rate/consolidation dialog"

    step("bank, budgets/dimensions, scheduled journals and FX screens", treasury_bank_budget_schedule_fx)

    def kwd_currency_decimals() -> str:
        currencies = _api(page, "/api/reports")["body"]["data"].get("currencies", [])
        kwd = next((currency for currency in currencies if str(currency.get("mnemonic")).upper() == "KWD"), None)
        if kwd is None:
            raise AssertionError(f"seeded KWD commodity missing from report currencies: {currencies}")
        kwd_id = str(kwd["id"])

        def ensure_kwd_account(code: str, name: str, account_type: str) -> str:
            existing = next((account for account in _accounts(page) if str(account.get("code")) == code), None)
            if existing is not None:
                return str(existing["id"])
            created = _api(
                page,
                "/api/accounts",
                "POST",
                {"code": code, "name": name, "accountType": account_type, "commodityId": kwd_id},
            )
            if created["status"] != 200:
                raise AssertionError(f"KWD account {code} creation failed: {created}")
            return str(created["body"]["data"]["account"]["id"])

        kwd_expense_id = ensure_kwd_account("5110", "E2E KWD Expense", "EXPENSE")
        ensure_kwd_account("2110", "E2E KWD Payable", "PAYABLE")
        vendor_id = next(
            row["id"]
            for row in _api(page, "/api/vendors?includeArchived=true&limit=1000")["body"]["data"]["vendors"]
            if row.get("name") == "E2E Sub Vendor"
        )

        # KWD payment batch: API metadata + UI 3-decimal list/detail totals.
        bill_resp = _api(
            page,
            "/api/bills",
            "POST",
            {
                "docType": "bill",
                "number": "E2E-KWD-BILL-1",
                "contactId": vendor_id,
                "issueDate": "2026-03-10",
                "dueDate": "2026-04-10",
                "currencyId": kwd_id,
                "memo": "KWD batch source bill",
                "lines": [
                    {
                        "accountId": kwd_expense_id,
                        "description": "KWD supplies",
                        "quantity": "1",
                        "unitPrice": "1.005",
                        "taxAmount": "0.00",
                    }
                ],
            },
        )
        if bill_resp["status"] != 200:
            raise AssertionError(f"KWD bill creation failed: {bill_resp}")
        bill_id = bill_resp["body"]["data"]["invoice"]["id"]
        ctrl = controller_page()
        approved_bill = _api(ctrl, f"/api/bills/{bill_id}/approve", "POST", {"expectedVersion": 1})
        if approved_bill["status"] != 200:
            raise AssertionError(f"KWD bill approval failed: {approved_bill}")
        posted_bill = _api(ctrl, f"/api/bills/{bill_id}/post", "POST", {})
        if posted_bill["status"] != 200:
            raise AssertionError(f"KWD bill posting failed: {posted_bill}")
        batch_resp = _api(
            page,
            "/api/payment-batches",
            "POST",
            {
                "batchDate": "2026-03-20",
                "memo": "E2E KWD batch",
                "items": [{"invoiceId": bill_id}],
            },
        )
        if batch_resp["status"] != 200:
            raise AssertionError(f"KWD payment batch creation failed: {batch_resp}")
        batch = batch_resp["body"]["data"]["batch"]
        if batch.get("currencyId") != kwd_id:
            raise AssertionError(f"payment batch missing KWD currencyId: {batch}")
        if batch.get("total") != {"num": "201", "denom": "200"}:
            raise AssertionError(f"KWD payment batch total mismatch: {batch.get('total')}")
        _click_nav(page, "Payment Batches")
        _wait_body(page, "Payment batches")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E KWD batch").first.inner_text(),
            lambda text: "1.005" in text and "1.01" not in text,
            timeout=10,
            message="KWD payment batch list did not render 3-decimal total",
        )
        page.locator(".sure-table__row", has_text="E2E KWD batch").first.click()
        _poll(
            lambda: _body(page),
            lambda text: "total 1.005" in text,
            timeout=10,
            message="KWD payment batch detail did not render 3-decimal total",
        )

        # KWD budget preview: 3-decimal amount from account currency metadata.
        budget_resp = _api(page, "/api/budgets", "POST", {"name": "E2E KWD Budget", "fiscalYear": 2026})
        if budget_resp["status"] != 200:
            raise AssertionError(f"KWD budget creation failed: {budget_resp}")
        budget_id = budget_resp["body"]["data"]["budget"]["id"]
        amount_resp = _api(
            page,
            f"/api/budgets/{budget_id}/amounts",
            "POST",
            {"accountId": kwd_expense_id, "period": "2026-03", "amount": "1.005"},
        )
        if amount_resp["status"] != 200:
            raise AssertionError(f"KWD budget amount failed: {amount_resp}")
        if amount_resp["body"]["data"]["amount"].get("currencyId") != kwd_id:
            raise AssertionError(f"budget amount missing KWD currencyId: {amount_resp}")
        _click_nav(page, "Budgets & Dimensions")
        _wait_body(page, "E2E KWD Budget")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E KWD Budget").first.inner_text(),
            lambda text: "2026-03 1.005" in text and "2026-03 1.01" not in text,
            timeout=10,
            message="KWD budget preview did not render 3-decimal amount",
        )

        # Post the earlier KWD draft and verify queried-currency trial balance totals.
        txs = _api(page, "/api/transactions?q=E2E%20KWD%20Exact")["body"]["data"]["transactions"]
        kwd_tx = next((row for row in txs if row.get("description") == "E2E KWD Exact"), None)
        if kwd_tx is None:
            raise AssertionError("E2E KWD Exact draft missing for trial balance check")
        if kwd_tx.get("status") == "draft":
            tx_approve = _api(page, f"/api/transactions/{kwd_tx['id']}/approve", "POST", {"expectedVersion": kwd_tx["version"]})
            if tx_approve["status"] != 200:
                raise AssertionError(f"KWD journal approve failed: {tx_approve}")
            tx_post = _api(page, f"/api/transactions/{kwd_tx['id']}/post", "POST", {})
            if tx_post["status"] != 200:
                raise AssertionError(f"KWD journal post failed: {tx_post}")
        _click_nav(page, "Trial Balance")
        _wait_body(page, "Trial balance")
        page.fill('form[aria-label="Trial balance"] #field-currency', "KWD")
        _submit(page, "Trial balance")
        _wait_body(page, "BALANCED")
        _wait_body(page, "debit 2.010")
        _wait_body(page, "credit 2.010")
        _wait_body(page, "difference 0.000")
        return "KWD 3-decimal totals rendered in payment batch list/detail, budget preview and queried-currency trial balance summary"

    step("KWD currency decimals across batch, budget and trial balance", kwd_currency_decimals)

    def ai_workflow() -> str:
        ctrl = controller_page()
        # Real TOTP enrollment for controller so AI approval satisfies MFA policy.
        _click_nav(ctrl, "Settings")
        _settings_section(ctrl, "Security & MFA")
        _wait_body(ctrl, "TOTP MFA enrollment")
        if ctrl.locator('section[role="region"] button', has_text="Enroll MFA").count() == 0:
            raise AssertionError("controller MFA enrollment action missing")
        ctrl.locator('section[role="region"] button', has_text="Enroll MFA").first.click()
        enrollment_text = _poll(
            lambda: ctrl.locator("pre.sa-pre").first.inner_text(),
            lambda text: "otpauthUri" in text,
            timeout=11,
            message="controller MFA enrollment secret never rendered",
        )
        controller_secret = json.loads(enrollment_text)["secret"]
        ctrl.fill('form[aria-label="Confirm MFA enrollment"] #field-confirmCode', _safe_totp(controller_secret))
        _submit(ctrl, "Confirm MFA enrollment")
        _wait_body(ctrl, "MFA enabled.")
        _click_nav(page, "AI")
        _wait_body(page, "AI proposals")
        page.locator("#sa-ai-ingest-open").click()
        _form_dialog(page)
        page.locator('form[aria-label="AI document ingestion"]').wait_for(state="visible", timeout=8000)
        ingest = 'form[aria-label="AI document ingestion"]'
        page.fill(f"{ingest} #field-aiFilename", "ui-receipt.txt")
        page.fill(f"{ingest} #field-aiMimeType", "text/plain")
        page.fill(
            f"{ingest} #field-aiContent",
            "Vendor: E2E Sub Vendor\nDate: 2026-03-20\nTotal: 30.00\nAccount: 5100\n",
        )
        _submit(page, "AI document ingestion", "Create AI proposal")
        _wait_form_dialog_closed(page)
        proposals = _poll(
            lambda: _api(page, "/api/ai/proposals")["body"]["data"]["proposals"],
            lambda rows: any(item.get("skillName") == "document-ingestion" and item.get("status") == "pending" for item in rows),
            timeout=10,
            message="AI proposal not queued",
        )
        proposal = next(item for item in proposals if item.get("skillName") == "document-ingestion" and item.get("status") == "pending")
        _click_nav(ctrl, "AI")
        _wait_body(ctrl, "AI proposals")
        _poll(
            lambda: ctrl.locator(f'button[id="sa-ai-approve-{proposal["id"]}"]').count(),
            bool,
            timeout=10,
            message="inline AI approve action not rendered",
        )
        ctrl.locator('.sure-pill[data-ai-pill="pending"]').click()
        _poll(
            lambda: ctrl.locator('.sure-pill[data-ai-pill="pending"]').get_attribute("aria-pressed"),
            lambda value: value == "true",
            timeout=4,
            message="AI pending pill did not activate",
        )
        ctrl.locator(f'button[id="sa-ai-approve-{proposal["id"]}"]').click()
        confirm = ctrl.locator("#sa-confirm-dialog")
        confirm.wait_for(state="visible", timeout=8000)
        ctrl.locator("#sa-ai-approve-post").check()
        ctrl.locator("#sa-confirm-confirm").first.click()
        _poll(
            lambda: _api(page, "/api/ai/proposals")["body"]["data"]["proposals"],
            lambda rows: any(item.get("id") == proposal["id"] and item.get("status") == "applied" for item in rows),
            timeout=15,
            message="AI proposal not applied",
        )
        ctrl.locator('.sure-pill[data-ai-pill="approved"]').click()
        _poll(
            lambda: ctrl.locator('.sure-pill[data-ai-pill="approved"]').get_attribute("aria-pressed"),
            lambda value: value == "true",
            timeout=4,
            message="AI approved pill did not activate",
        )
        _poll(
            lambda: ctrl.locator(".sure-table__row", has_text="document-ingestion").count(),
            bool,
            timeout=8,
            message="AI approved filter did not show applied proposal",
        )
        ai_bill_number = f"AI-{proposal['id'][:8]}"
        ai_bills = _api(page, f"/api/bills?docType=bill&q={ai_bill_number}")["body"]["data"]["invoices"]
        if not any(row.get("number") == ai_bill_number for row in ai_bills):
            raise AssertionError(f"AI approved/posted bill {ai_bill_number} missing")
        reject_ingest = _api(page, "/api/ai/ingest", "POST", {
            "filename": "ui-reject.txt",
            "mimeType": "text/plain",
            "content": "Vendor: E2E Reject Vendor\nDate: 2026-03-21\nTotal: 19.00\nAccount: 5100\n",
        })
        if reject_ingest["status"] != 200:
            raise AssertionError(f"AI reject proposal ingest failed: {reject_ingest}")
        rejected = _poll(
            lambda: [
                item for item in _api(page, "/api/ai/proposals")["body"]["data"]["proposals"]
                if item.get("id") != proposal["id"] and item.get("status") == "pending"
            ],
            bool,
            timeout=10,
            message="rejectable AI proposal not queued",
        )[0]
        ctrl.locator('.sure-pill[data-ai-pill="pending"]').click()
        reject_button = ctrl.locator(f'button[id="sa-ai-reject-{rejected["id"]}"]')
        reject_button.wait_for(state="visible", timeout=8000)
        reject_button.click()
        ctrl.locator("#sa-confirm-dialog").wait_for(state="visible", timeout=8000)
        ctrl.locator("#sa-confirm-confirm").first.click()
        _poll(
            lambda: _api(page, "/api/ai/proposals")["body"]["data"]["proposals"],
            lambda rows: any(item.get("id") == rejected["id"] and item.get("status") == "rejected" for item in rows),
            timeout=10,
            message="AI proposal not rejected",
        )
        ctrl.locator('.sure-pill[data-ai-pill="rejected"]').click()
        _poll(
            lambda: ctrl.locator(".sure-table__row", has_text="document-ingestion").count(),
            bool,
            timeout=8,
            message="AI rejected filter did not show rejected proposal",
        )
        page.locator("#sa-ai-qa-open").click()
        _form_dialog(page)
        page.locator('form[aria-label="Financial Q&A / month-end checklist"]').wait_for(state="visible", timeout=8000)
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
            lambda: page.locator("#sa-form-dialog .sure-table__row", has_text="Pending WORM archival").count(),
            bool,
            timeout=10,
            message="month-end checklist not rendered",
        )
        _close_form_dialog(page)
        return "real-TOTP controller AI inline approval with GL post confirm, live pills, Q&A modal and month-end checklist modal"

    step("AI proposal approval, Q&A and checklist", ai_workflow)

    def company_create_and_switch() -> str:
        session = _api(page, "/api/session")["body"]["data"]
        primary_id = session["activeCompanyId"]
        shared["primary_company_id"] = primary_id
        _click_nav(page, "Settings")
        _settings_section(page, "Companies")
        _wait_body(page, "Companies")
        if page.locator('form[aria-label="Create company"]').count() != 0:
            raise AssertionError("create company form must be dialog-only")
        _open_form(page, "#sa-company-new")
        page.fill('form[aria-label="Create company"] #field-newCompanyId', "ui-prod-co")
        page.fill('form[aria-label="Create company"] #field-newCompanySlug', "ui-prod-co")
        page.fill('form[aria-label="Create company"] #field-newCompanyLegalName', "UI Production Co")
        page.fill('form[aria-label="Create company"] #field-newCompanyBaseCurrency', "USD")
        page.select_option('form[aria-label="Create company"] #field-newCompanyFiscalYearStartMonth', "1")
        _submit(page, "Create company", "Create company")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == "ui-prod-co",
            timeout=12,
            message="new company was not created/switched active",
        )
        _wait_body(page, "UI Production Co")
        if page.locator("#sa-demo-banner").count() != 0:
            raise AssertionError("demo banner unexpectedly shown for production company")
        companies = _api(page, "/api/companies")["body"]["data"]["companies"]
        if not any(company.get("id") == primary_id for company in companies) or not any(company.get("id") == "ui-prod-co" for company in companies):
            raise AssertionError(f"company create lost existing production company: {companies}")
        page.select_option('form[aria-label="Active company"] #field-companyId', label=_company_label(page, primary_id))
        _submit(page, "Active company", "Switch company")
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == primary_id,
            timeout=12,
            message="could not switch back to primary production company",
        )
        return "create company via Settings POST /api/companies, auto-switch active scope, existing production company retained and switchable"

    step("company create and switch via Settings", company_create_and_switch)

    def demo_create_open_banner() -> str:
        primary_id = shared["primary_company_id"]
        _click_nav(page, "Settings")
        _settings_section(page, "Example Company")
        _wait_body(page, "Demo & Training")
        _wait_body(page, "NO WORM")
        page.locator("#sa-demo-create").first.click()
        _poll(
            lambda: _api(page, "/api/demo/status")["body"]["data"]["status"]["companyStatus"],
            lambda value: value == "demo",
            timeout=30,
            message="demo company not created",
        )
        session = _api(page, "/api/session")["body"]["data"]
        example = next((company for company in session["companies"] if company.get("id") == "example-company"), None)
        if not example or not example.get("isDemo"):
            raise AssertionError(f"demo company missing isDemo flag in session: {session['companies']}")
        if session["activeCompanyId"] != primary_id:
            raise AssertionError("creating demo company must not switch active production company")
        page.locator("#sa-demo-open").first.click()
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == "example-company",
            timeout=15,
            message="Open Example Company did not switch active company",
        )
        _wait_body(page, "Example Company · Synthetic training data")
        _poll(lambda: page.locator("#sa-demo-banner").count(), bool, timeout=8, message="persistent demo banner missing")
        strip = page.evaluate(
            """() => {
              const strip = document.getElementById('sa-demo-banner');
              const back = document.getElementById('sa-demo-return');
              if (!strip || !back) return null;
              const r = strip.getBoundingClientRect();
              return { height: r.height, cls: back.className, primary: back.classList.contains('btn-primary') };
            }"""
        )
        if not strip or strip["height"] > 44 or strip["primary"] or "btn-primary" in strip["cls"]:
            raise AssertionError(f"demo strip geometry/class invalid: {strip}")
        if page.locator("#sa-demo-settings").count() != 1:
            raise AssertionError("demo strip settings link missing")
        if page.locator("#sa-nav button", has_text="WORM").count() != 0:
            raise AssertionError("demo company must not expose WORM navigation/actions")
        _wait_body(page, "DEMO-INV-1001")
        if page.locator("#sa-settings-dialog").count() != 0:
            raise AssertionError("#sa-demo-open left the Settings modal open over Invoices")
        if page.locator("#sa-current-title").inner_text().strip() != "Invoices & Credit Notes":
            raise AssertionError("Open Example Company did not land on Invoices")
        page.locator("#sa-demo-settings").first.click()
        _poll(
            lambda: page.locator('#sa-settings-dialog [data-settings-panel="example-company"]').is_visible(),
            bool,
            timeout=8,
            message="#sa-demo-settings did not open the Example Company section",
        )
        _close_settings(page)
        _wait_body(page, "DEMO-INV-1001")
        if page.locator("#sa-current-title").inner_text().strip() != "Invoices & Credit Notes":
            raise AssertionError("#sa-demo-settings reset the underlying screen away from Invoices")
        _click_nav(page, "AR Aging")
        _wait_body(page, "AR Aging filters")
        page.select_option('form[aria-label="AR Aging filters"] #field-currency', "USD")
        _submit(page, "AR Aging filters", "Run AR Aging")
        _wait_body(page, "Total outstanding")
        _poll(lambda: page.locator(".sure-table__row").count(), lambda count: count > 0, timeout=10, message="demo AR aging rows missing")
        demo_status = _api(page, "/api/demo/status")["body"]["data"]["status"]
        if demo_status.get("wormEnabled") is not False or demo_status.get("companyStatus") != "demo":
            raise AssertionError(f"demo status not WORM-free: {demo_status}")
        if not any(count > 0 for count in (demo_status.get("counts") or {}).values()):
            raise AssertionError("demo status has no synthetic counts")
        # Return to production with one click; production data unaffected.
        page.locator("#sa-demo-return").first.click()
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == primary_id,
            timeout=15,
            message="Return to production company did not switch back",
        )
        _poll(lambda: page.locator("#sa-demo-banner").count(), lambda count: count == 0, timeout=8, message="demo banner remained after returning to production")
        production_txs = _api(page, "/api/transactions?q=E2E%20Service%20Sale")["body"]["data"]["transactions"]
        if not any(row.get("description") == "E2E Service Sale" for row in production_txs):
            raise AssertionError("production company data was affected by demo creation/switch")
        return "Settings demo create/open, persistent banner, demo badge, populated AR aging/invoices, no WORM UI, one-click production return and production isolation"

    step("demo create/open, banner and production isolation", demo_create_open_banner)

    def demo_branding_invoice() -> str:
        # Open Example Company again for branding + branded invoice tests.
        _click_nav(page, "Settings")
        _settings_section(page, "Example Company")
        page.locator("#sa-demo-open").first.click()
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == "example-company",
            timeout=15,
            message="could not reopen Example Company",
        )
        _wait_body(page, "Example Company · Synthetic training data")
        _click_nav(page, "Settings")
        _settings_section(page, "Invoice Branding")
        _wait_body(page, "Invoice branding")
        if page.locator("#sa-branding-wordmark").count() == 0 or page.locator('[data-preview="light"] svg').count() == 0:
            raise AssertionError("demo branding preview/logo not rendered")
        # Text edit.
        page.fill('form[aria-label="Invoice branding"] #field-brandingDisplayName', "Example Company UI")
        page.fill('form[aria-label="Invoice branding"] #field-brandingInvoiceFooter', "Thank you from Demo UI")
        _submit(page, "Invoice branding", "Save branding")
        _poll(
            lambda: _api(page, "/api/branding")["body"]["data"]["branding"]["displayName"],
            lambda value: value == "Example Company UI",
            timeout=10,
            message="branding text update failed",
        )
        # Dirty/409 resync.
        page.fill('form[aria-label="Invoice branding"] #field-brandingDisplayName', "Stale Branding Attempt")
        current = _api(page, "/api/branding")["body"]["data"]["branding"]
        concurrent = _api(
            page,
            "/api/branding",
            "PUT",
            {"displayName": "Concurrent Branding", "expectedVersion": current["version"]},
        )
        if concurrent["status"] != 200:
            raise AssertionError(f"concurrent branding update failed: {concurrent}")
        _submit(page, "Invoice branding", "Save branding")
        _wait_body(page, "Conflict detected (409)")
        _poll(
            lambda: page.locator('form[aria-label="Invoice branding"] #field-brandingDisplayName').input_value(),
            lambda value: value == "Concurrent Branding",
            timeout=10,
            message="branding 409 resync did not reload latest values",
        )
        page.fill('form[aria-label="Invoice branding"] #field-brandingDisplayName', "Example Company UI")
        _submit(page, "Invoice branding", "Save branding")
        _poll(
            lambda: _api(page, "/api/branding")["body"]["data"]["branding"]["displayName"],
            lambda value: value == "Example Company UI",
            timeout=10,
            message="branding displayName restore failed",
        )
        # Logo replace via .svg file with alt/maxHeight/monochrome.
        safe_svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect x="0" y="0" width="20" height="20" fill="#1f5f8b"/><text x="24" y="24" font-size="12">UI</text></svg>'
        svg_path = Path(WORK) / "logo-ui.svg"
        svg_path.write_text(safe_svg, encoding="utf-8")
        page.locator("#sa-branding-file").set_input_files(str(svg_path))
        page.fill("#sa-branding-alt", "Demo UI logo")
        page.fill("#sa-branding-max-height", "40")
        if not page.locator("#sa-branding-monochrome").is_checked():
            page.locator("#sa-branding-monochrome").check()
        before_logo = _api(page, "/api/branding")["body"]["data"]["branding"]
        page.locator("#sa-branding-logo-upload").first.click()
        updated_branding = _poll(
            lambda: _api(page, "/api/branding")["body"]["data"]["branding"],
            lambda branding: branding.get("logoAlt") == "Demo UI logo" and branding.get("version", 0) > before_logo.get("version", 0),
            timeout=12,
            message="logo replace failed",
        )
        if updated_branding.get("logoMonochrome") is not True or "currentColor" not in (updated_branding.get("logoSvg") or ""):
            raise AssertionError(f"logo monochrome/currentColor not stored: {updated_branding}")
        _poll(lambda: page.locator('[data-preview="light"] svg[role="img"]').count(), bool, timeout=8, message="light logo preview missing")
        _poll(lambda: page.locator('[data-preview="monochrome"] svg[data-logo-preview="monochrome"]').count(), bool, timeout=8, message="monochrome logo preview missing")
        if page.locator('[data-preview="light"] svg[role="img"]').first.get_attribute("aria-label") != "Demo UI logo":
            raise AssertionError("logo preview missing alt aria-label")
        _wait_body(page, "max height 40pt")
        # Malicious SVG is rejected by server and does not replace the logo.
        logo_hash = updated_branding.get("logoSha256")
        page.fill("#sa-branding-svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
        page.locator("#sa-branding-logo-upload").first.click()
        _wait_body(page, "E_SVG")
        after_bad = _api(page, "/api/branding")["body"]["data"]["branding"]
        if after_bad.get("logoSha256") != logo_hash:
            raise AssertionError("rejected SVG mutated stored logo")
        page.fill("#sa-branding-svg", "")
        # Branded invoice preview/download/print with query scope and no cross-company leak.
        _click_nav(page, "Invoices")
        _wait_body(page, "DEMO-INV-1001")
        page.locator(".sure-table__row", has_text="DEMO-INV-1001").first.click()
        _wait_body(page, "Invoice DEMO-INV-1001")
        demo_status = _api(page, "/api/demo/status")["body"]["data"]["status"]
        demo_book_id = demo_status["bookId"]
        with page.expect_popup() as popup_info:
            page.locator('section[role="region"] button', has_text="Preview / print view").first.click()
        popup = popup_info.value
        _assert_demo_popup_scope(popup, "example-company", demo_book_id, "DEMO-INV-1001", True)
        popup_body = popup.inner_text("body")
        if "Example Company UI" not in popup_body or "E2E Service Sale" in popup_body or "E2E-INV-1" in popup_body:
            raise AssertionError("branded demo invoice preview missing branding or leaked production data")
        popup.close()
        with page.expect_download() as html_info:
            page.locator('section[role="region"] button', has_text="Download HTML").first.click()
        html_download = html_info.value
        doc_html_path = Path(WORK) / "demo-invoice.html"
        html_download.save_as(str(doc_html_path))
        doc_html = doc_html_path.read_text(encoding="utf-8")
        if "DEMO-INV-1001" not in doc_html or "Example Company UI" not in doc_html or "<svg" not in doc_html:
            raise AssertionError("downloaded branded invoice HTML missing expected content/logo")
        if any(needle in doc_html.lower() for needle in ("<img", "<script", "<link", "@import")):
            raise AssertionError("branded invoice HTML contains external/script elements")
        file_page = page.context.new_page()
        file_page.goto(doc_html_path.as_uri(), wait_until="load")
        _assert_invoice_document(file_page, "DEMO-INV-1001", True)
        file_page.close()
        with page.expect_download() as json_info:
            page.locator('section[role="region"] button', has_text="Download JSON").first.click()
        json_download = json_info.value
        doc_json_path = Path(WORK) / "demo-invoice.json"
        json_download.save_as(str(doc_json_path))
        doc_json = json.loads(doc_json_path.read_text(encoding="utf-8"))
        if doc_json.get("schema") != "sure-accounting-invoice-document/1" or doc_json.get("number") != "DEMO-INV-1001":
            raise AssertionError("branded invoice JSON envelope invalid")
        if doc_json.get("scope", {}).get("companyId") != "example-company":
            raise AssertionError("branded invoice JSON scope mismatch")
        if doc_json.get("branding", {}).get("logoSha256") != logo_hash:
            raise AssertionError("branded invoice JSON missing sanitized logo hash")
        # Clear logo -> wordmark fallback preview + invoice document fallback.
        _click_nav(page, "Settings")
        _settings_section(page, "Invoice Branding")
        _wait_body(page, "Invoice branding")
        page.locator("#sa-branding-logo-remove").first.click()
        _accept_confirm(page)
        _poll(
            lambda: _api(page, "/api/branding")["body"]["data"]["branding"].get("logoSvg"),
            lambda value: value is None,
            timeout=10,
            message="logo clear failed",
        )
        _wait_body(page, "No logo uploaded — wordmark fallback active: Example Company UI")
        if page.locator('[data-preview="light"] svg').count() != 0:
            raise AssertionError("logo preview still rendered after clear")
        _click_nav(page, "Invoices")
        _wait_body(page, "DEMO-INV-1001")
        page.locator(".sure-table__row", has_text="DEMO-INV-1001").first.click()
        _wait_body(page, "Invoice DEMO-INV-1001")
        with page.expect_popup() as fallback_popup_info:
            page.locator('section[role="region"] button', has_text="Preview / print view").first.click()
        fallback_popup = fallback_popup_info.value
        _assert_demo_popup_scope(fallback_popup, "example-company", demo_book_id, "DEMO-INV-1001", False)
        if "Example Company UI" not in fallback_popup.inner_text("body"):
            raise AssertionError("wordmark fallback document missing display name")
        fallback_popup.close()
        # Paste SVG upload flow (no file input).
        _click_nav(page, "Settings")
        _settings_section(page, "Invoice Branding")
        _wait_body(page, "Invoice branding")
        page.fill("#sa-branding-svg", safe_svg.replace("#1f5f8b", "#005577"))
        page.fill("#sa-branding-alt", "Demo UI paste logo")
        page.locator("#sa-branding-logo-upload").first.click()
        _poll(
            lambda: _api(page, "/api/branding")["body"]["data"]["branding"].get("logoAlt"),
            lambda value: value == "Demo UI paste logo",
            timeout=10,
            message="pasted SVG logo upload failed",
        )
        _poll(lambda: page.locator('[data-preview="light"] svg').count(), bool, timeout=8, message="pasted SVG preview missing")
        return "branding text edit, 409 resync, logo replace/validation E_SVG, light/monochrome previews, clear wordmark fallback, paste upload, branded invoice preview/HTML/JSON with scope and no cross-company leak"

    step("branding panel and branded invoice documents", demo_branding_invoice)

    def example_company_document_layout_contract() -> str:
        # Systematic standalone sure-document contract on the real Example
        # Company seed: all accessible reports (multi-page/landscape + quick
        # comparative variants), all existing invoices/bills (33), seeded
        # credit notes/bill credit, plus one isolated deterministic voided
        # draft (cleared later by demo reset/remove).
        if _api(page, "/api/session")["body"]["data"].get("activeCompanyId") != "example-company":
            _click_nav(page, "Settings")
            _settings_section(page, "Example Company")
            page.locator("#sa-demo-open").first.click()
            _poll(
                lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
                lambda value: value == "example-company",
                timeout=15,
                message="document layout audit could not open Example Company",
            )
            _wait_body(page, "Example Company · Synthetic training data")
        demo_status = _api(page, "/api/demo/status")["body"]["data"]["status"]
        if demo_status.get("companyStatus") != "demo":
            raise AssertionError(f"Example Company demo status invalid: {demo_status}")
        company_id = "example-company"
        book_id = demo_status.get("bookId") or "demo-book-example-company"
        scope = f"companyId={company_id}&bookId={book_id}"
        headers = {"x-company-id": company_id, "x-book-id": book_id}
        generated_at = "2026-12-17"
        audit_page = page.context.new_page()
        track(audit_page, "document-layout-audit")
        results: list[dict] = []
        try:
            available_reports = {
                row.get("type")
                for row in _api(page, f"/api/reports?{scope}")["body"]["data"]["reports"]
                if not row.get("requiresWorm")
            }
            budgets = _api(page, f"/api/budgets?{scope}")["body"]["data"].get("budgets", [])
            budget_id = budgets[0]["id"] if budgets else None
            for label, report_type, extra in report_specs(budget_id):
                if report_type not in available_reports:
                    continue
                url = (
                    f"{UI_URL}/api/reports/{report_type}?{scope}&format=html"
                    f"&generatedAt={generated_at}&{extra}"
                )
                results.append(
                    audit_url(
                        audit_page,
                        url,
                        f"report:{label}",
                        kind="report",
                        headers=headers,
                        expected_report_type=report_type,
                        expected_texts=["Example Company"],
                        expected_scope=(company_id, book_id),
                    )
                )
            invoice_rows = _api(page, f"/api/invoices?docType=invoice&{scope}")["body"]["data"]["invoices"]
            credit_rows = _api(page, f"/api/invoices?docType=credit_note&{scope}")["body"]["data"]["invoices"]
            bill_rows = _api(page, f"/api/bills?docType=bill&{scope}")["body"]["data"]["invoices"]
            bill_credit_rows = _api(page, f"/api/bills?docType=bill_credit&{scope}")["body"]["data"]["invoices"]
            if len(invoice_rows) + len(bill_rows) < 33:
                raise AssertionError(
                    f"Example Company seed missing invoices/bills: {len(invoice_rows)} invoices + {len(bill_rows)} bills"
                )
            if not (credit_rows or bill_credit_rows):
                raise AssertionError("Example Company seed has no deterministic credit note / bill credit document")
            invoice_statuses = {row.get("status") for row in invoice_rows}
            if not {"draft", "approved", "posted", "paid"} <= invoice_statuses:
                raise AssertionError(f"Example Company invoice statuses incomplete: {sorted(invoice_statuses)}")
            bill_statuses = {row.get("status") for row in bill_rows}
            if not {"draft", "posted", "paid"} <= bill_statuses:
                raise AssertionError(f"Example Company bill statuses incomplete: {sorted(bill_statuses)}")
            currency_blob = " ".join(
                str(row.get(key) or "")
                for row in invoice_rows + bill_rows
                for key in ("currencyId", "currency", "currencyMnemonic")
            )
            if "USD" not in currency_blob or "EUR" not in currency_blob:
                raise AssertionError("Example Company invoice/bill coverage must include USD and EUR documents")

            # Deterministic voided draft in the demo company; demo reset later
            # restores the canonical seed, and this step runs before reset.
            void_number = "E2E-LAYOUT-VOID"
            existing_void = next((row for row in invoice_rows if row.get("number") == void_number), None)
            if existing_void is None:
                customers = _api(page, f"/api/customers?{scope}")["body"]["data"]["customers"]
                accounts = _api(page, f"/api/accounts?includeArchived=true&{scope}")["body"]["data"]["accounts"]
                if not customers:
                    raise AssertionError("Example Company has no customers for void layout fixture")
                account_id = next(
                    (row["id"] for row in accounts if str(row.get("code")) == "4020"),
                    accounts[0]["id"] if accounts else None,
                )
                if not account_id:
                    raise AssertionError("Example Company has no accounts for void layout fixture")
                currency_id = next(
                    (
                        row.get("currencyId")
                        for row in invoice_rows
                        if row.get("currencyId") and "USD" in str(row.get("currencyId"))
                    ),
                    invoice_rows[0].get("currencyId") if invoice_rows else "demo-commodity-USD",
                )
                created = _api(
                    page,
                    f"/api/invoices?{scope}",
                    "POST",
                    {
                        "docType": "invoice",
                        "number": void_number,
                        "contactId": customers[0]["id"],
                        "issueDate": "2026-03-01",
                        "dueDate": "2026-04-01",
                        "currencyId": currency_id,
                        "memo": "Layout contract void fixture",
                        "lines": [
                            {
                                "accountId": account_id,
                                "description": "Layout audit void line",
                                "quantity": "1",
                                "unitPrice": "12.34",
                                "taxAmount": "0.00",
                            }
                        ],
                    },
                )
                if created["status"] != 200:
                    raise AssertionError(f"void layout fixture creation failed: {created}")
                void_row = created["body"]["data"]["invoice"]
                voided = _api(
                    page,
                    f"/api/invoices/{void_row['id']}/void?{scope}",
                    "POST",
                    {"expectedVersion": void_row.get("version", 1)},
                )
                if voided["status"] != 200:
                    raise AssertionError(f"void layout fixture void failed: {voided}")
                invoice_rows = invoice_rows + [voided["body"]["data"]["invoice"]]

            doc_targets: list[tuple[str, str, dict, list[str]]] = []
            for row in invoice_rows + credit_rows:
                expected = [str(row.get("number") or ""), "Example Company"]
                if row.get("number") == void_number or row.get("status") == "voided":
                    expected.append("VOIDED")
                doc_targets.append(("invoice", "/api/invoices", row, expected))
            for row in bill_rows + bill_credit_rows:
                doc_targets.append(("bill", "/api/bills", row, [str(row.get("number") or ""), "Example Company"]))
            if len({row.get("id") for _, _, row, _ in doc_targets}) < 36:
                raise AssertionError(
                    f"expected 33 invoices/bills + credit docs + voided doc, got {len(doc_targets)} targets"
                )
            for kind, endpoint, row, expected in doc_targets:
                url = (
                    f"{UI_URL}{endpoint}/{row['id']}/document"
                    f"?format=html&{scope}&generatedAt={generated_at}"
                )
                results.append(
                    audit_url(
                        audit_page,
                        url,
                        f"{kind}:{row.get('number') or row.get('id')}",
                        kind=kind,
                        headers=headers,
                        expected_report_type="invoice",
                        expected_texts=expected,
                        expected_scope=(company_id, book_id),
                    )
                )
        finally:
            audit_page.close()

        summary = aggregate_summary(results)
        artifact_path = (Path(WORK) / "document-layout-audit.json") if WORK else None
        if artifact_path is not None:
            artifact_path.write_text(
                json.dumps({"summary": summary, "results": results}, indent=2),
                encoding="utf-8",
            )
        failed = [row for row in results if row.get("status") != "PASS"]
        if failed:
            examples = []
            for row in failed[:4]:
                counts = ", ".join(f"{key}={value}" for key, value in sorted(row["counts"].items()))
                examples.append(f"{row['name']} [{counts}]")
            raise AssertionError(
                f"{len(failed)}/{len(results)} standalone documents failed layout contract; "
                f"totals={summary['totals']}; examples={examples}; artifact={artifact_path}"
            )
        return (
            f"audited {len(results)} standalone documents ({len({r['name'] for r in results if r['kind'] == 'report'})} reports, "
            f"{len({r['name'] for r in results if r['kind'] == 'invoice'})} invoices/credits/void, "
            f"{len({r['name'] for r in results if r['kind'] == 'bill'})} bills): zero furniture-overlap, footer-anchor, "
            f"content-overlap, bounds, clipped-row, header or scope failures; artifact={artifact_path}"
        )

    step("standalone document layout contract", example_company_document_layout_contract)

    def mobile_demo_banner_and_forms() -> str:
        context_m = new_context(viewport={"width": 390, "height": 844})
        page_m = context_m.new_page()
        track(page_m, "mobile-demo")
        _login(page_m, OWNER_EMAIL, OWNER_PASSWORD)
        _wait_body(page_m, "Quick Actions")
        _click_nav(page_m, "Settings")
        _settings_section(page_m, "Example Company")
        page_m.locator("#sa-demo-open").first.click()
        _poll(
            lambda: _api(page_m, "/api/session")["body"]["data"]["activeCompanyId"],
            lambda value: value == "example-company",
            timeout=15,
            message="mobile could not open demo company",
        )
        _wait_body(page_m, "Example Company · Synthetic training data")
        _poll(lambda: page_m.locator("#sa-demo-banner").count(), bool, timeout=8, message="mobile demo banner missing")
        mobile_strip_height = page_m.evaluate("() => document.getElementById('sa-demo-banner')?.getBoundingClientRect().height ?? 999")
        if mobile_strip_height > 56:
            raise AssertionError(f"mobile demo strip height exceeds 56px: {mobile_strip_height}")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("mobile demo banner/settings overflow horizontally")
        _click_nav(page_m, "Invoices")
        _wait_body(page_m, "DEMO-INV-1001")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("mobile demo invoices overflow horizontally")
        _click_nav(page_m, "AR Aging")
        _wait_body(page_m, "AR Aging filters")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("mobile demo AR aging overflow horizontally")
        _click_nav(page_m, "Customers")
        _wait_body(page_m, "Customer filters")
        if not _no_horizontal_overflow(page_m):
            raise AssertionError("mobile demo customers overflow horizontally")
        page_m.close()
        return "390x844 mobile demo banner and AR/AP forms/workbenches have no horizontal overflow"

    step("mobile demo banner and workbench forms", mobile_demo_banner_and_forms)

    def demo_reset_remove_and_rbac() -> str:
        _click_nav(page, "Settings")
        _settings_section(page, "Example Company")
        mutated = _api(page, "/api/bills/demo-bill-draft", "PATCH", {"expectedVersion": 1, "memo": "E2E mutation to reset"})
        if mutated["status"] != 200:
            raise AssertionError(f"could not mutate demo draft before reset: {mutated}")
        page.locator("#sa-demo-reset").first.click()
        _accept_confirm(page)
        _poll(
            lambda: _api(page, "/api/demo/status")["body"]["data"]["status"]["seeded"],
            lambda value: value is True,
            timeout=30,
            message="demo reset did not complete",
        )
        session = _api(page, "/api/session")["body"]["data"]
        if session["activeCompanyId"] != "example-company":
            raise AssertionError("demo reset unexpectedly changed active company")
        if not _api(page, "/api/invoices?docType=invoice&q=DEMO-INV-1001")["body"]["data"]["invoices"]:
            raise AssertionError("demo reset did not restore deterministic DEMO-INV-1001")
        reset_bill = _api(page, "/api/bills/demo-bill-draft")["body"]["data"]["invoice"]
        if reset_bill.get("memo") == "E2E mutation to reset" or int(reset_bill.get("version", 0)) != 1:
            raise AssertionError(f"demo reset did not revert prior draft mutation: {reset_bill}")
        page.locator("#sa-demo-remove").first.click()
        _accept_confirm(page)
        _poll(
            lambda: _api(page, "/api/session")["body"]["data"],
            lambda data: data.get("activeCompanyId") != "example-company"
            and all(not company.get("isDemo") and company.get("id") != "example-company" for company in data.get("companies", [])),
            timeout=30,
            message="demo remove did not complete",
        )
        _poll(
            lambda: page.locator("#sa-active-company").get_attribute("data-company-id"),
            lambda value: value != "example-company",
            timeout=15,
            message="UI did not leave removed demo company scope",
        )
        _poll(
            lambda: _api(page, "/api/demo/status")["body"]["data"]["status"]["companyStatus"],
            lambda value: value == "absent",
            timeout=15,
            message="removed demo status not absent",
        )
        _poll(lambda: page.locator("#sa-demo-banner").count(), lambda count: count == 0, timeout=10, message="demo banner still visible after removal")
        session = _api(page, "/api/session")["body"]["data"]
        if session["activeCompanyId"] == "example-company":
            raise AssertionError("active company remained example-company after removal")
        company_ids = {company.get("id") for company in _api(page, "/api/companies")["body"]["data"]["companies"]}
        if shared["primary_company_id"] not in company_ids or "ui-prod-co" not in company_ids:
            raise AssertionError("production companies missing after demo removal")
        # Switch to primary production to assert data survived.
        if session["activeCompanyId"] != shared["primary_company_id"]:
            _settings_section(page, "Companies")
            page.select_option('form[aria-label="Active company"] #field-companyId', label=_company_label(page, shared["primary_company_id"]))
            _submit(page, "Active company", "Switch company")
            _poll(
                lambda: _api(page, "/api/session")["body"]["data"]["activeCompanyId"],
                lambda value: value == shared["primary_company_id"],
                timeout=12,
                message="could not switch back to primary after demo removal",
            )
        production_txs = _api(page, "/api/transactions?q=E2E%20Service%20Sale")["body"]["data"]["transactions"]
        if not any(row.get("description") == "E2E Service Sale" for row in production_txs):
            raise AssertionError("production data missing after demo reset/remove")
        # Auditor RBAC denial for AR/AP/company/branding/demo mutations.
        auditor_email = f"auditor-{secrets.token_hex(3)}{chr(64)}example.invalid"
        auditor_password = f"Aud-{secrets.token_hex(4)}A1"
        _click_nav(page, "Settings")
        _settings_section(page, "Users & Roles")
        _open_form(page, "#sa-user-new")
        page.fill('form[aria-label="Create user"] #field-email', auditor_email)
        page.fill('form[aria-label="Create user"] #field-password', auditor_password)
        page.fill('form[aria-label="Create user"] #field-displayName', "Auditor")
        page.select_option('form[aria-label="Create user"] #field-newRole', "auditor")
        _submit(page, "Create user")
        _wait_form_dialog_closed(page)
        _wait_body(page, auditor_email)
        context_aud = new_context()
        page_aud = context_aud.new_page()
        track(page_aud, "auditor", ignore=("403 (Forbidden)",))
        _login(page_aud, auditor_email, auditor_password)
        _click_nav(page_aud, "Customers")
        _wait_body(page_aud, "Customer filters")
        _wait_body(page_aud, "E2E Sub Customer")
        if page_aud.locator('form[aria-label="Customer"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees customer mutation form")
        _click_nav(page_aud, "Invoices")
        _wait_body(page_aud, "E2E-INV-1")
        if page_aud.locator('form[aria-label="Invoice details"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees invoice mutation form")
        _click_nav(page_aud, "Settings")
        _settings_section(page_aud, "Invoice Branding")
        _wait_body(page_aud, "Edit branding")
        if page_aud.locator('form[aria-label="Invoice branding"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees branding edit form")
        for hidden_section in ("users-roles", "modules", "example-company"):
            if page_aud.locator(f'#sa-settings-dialog [data-settings-section="{hidden_section}"]').count() != 0:
                raise AssertionError(f"auditor unexpectedly sees Settings tab {hidden_section!r}")
        if page_aud.locator('#sa-nav [data-screen="gnucash"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees GnuCash navigation")
        if page_aud.locator("#sa-demo-create").count() != 0:
            raise AssertionError("auditor unexpectedly can create demo company")
        denied_customer = _api(page_aud, "/api/customers", "POST", {"name": "Forbidden Auditor Customer"})
        if denied_customer["status"] != 403 or denied_customer["body"].get("code") != "E_AUTH_DENIED":
            raise AssertionError(f"auditor customer mutation was not denied: {denied_customer}")
        denied_demo = _api(page_aud, "/api/demo/create", "POST", {})
        if denied_demo["status"] != 403 or denied_demo["body"].get("code") != "E_AUTH_DENIED":
            raise AssertionError(f"auditor demo mutation was not denied: {denied_demo}")
        denied_branding = _api(page_aud, "/api/branding", "PUT", {"displayName": "Auditor Branding"})
        if denied_branding["status"] != 403 or denied_branding["body"].get("code") != "E_AUTH_DENIED":
            raise AssertionError(f"auditor branding mutation was not denied: {denied_branding}")
        # Expanded auditor RBAC checks: GL/period mutations and writes are gated, read-only reports remain available.
        _click_nav(page_aud, "Journals")
        _wait_body(page_aud, "Journal composer")
        if page_aud.locator("#sa-journal-new").count() > 0 and page_aud.locator("#sa-journal-new").first.is_enabled():
            raise AssertionError("auditor unexpectedly can start a new journal draft")
        if page_aud.locator('form[aria-label="Journal entry"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees journal composer form")
        if page_aud.locator('form[aria-label="Journal lines"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees journal line composer form")
        # Trigger an account store WS update while the auditor stays on Journals.
        trigger_account = next((account for account in _accounts(page) if str(account.get("code")) == "1991"), None)
        if trigger_account is None:
            trigger_account = _accounts(page)[0]
        trigger_update = _api(
            page,
            f"/api/accounts/{trigger_account['id']}",
            "PATCH",
            {"description": "Auditor WS RBAC guard trigger", "expectedVersion": trigger_account.get("version")},
        )
        if trigger_update["status"] != 200:
            raise AssertionError(f"could not trigger account WS update: {trigger_update}")
        page_aud.wait_for_timeout(600)
        if page_aud.locator('form[aria-label="Journal lines"]').count() != 0:
            raise AssertionError("auditor Journals WS callback rendered journal lines composer")
        _click_nav(page_aud, "Scheduled Journals")
        _wait_body(page_aud, "Recurring journal composer")
        _wait_body(page_aud, "scheduled:manage")
        if page_aud.locator('form[aria-label="Recurring journal"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees recurring journal composer")
        if page_aud.locator('form[aria-label="Journal lines"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees scheduled line composer")
        trigger_fresh = next(account for account in _accounts(page) if account.get("id") == trigger_account["id"])
        trigger_update2 = _api(
            page,
            f"/api/accounts/{trigger_account['id']}",
            "PATCH",
            {"description": "Auditor WS RBAC guard trigger 2", "expectedVersion": trigger_fresh.get("version")},
        )
        if trigger_update2["status"] != 200:
            raise AssertionError(f"could not trigger second account WS update: {trigger_update2}")
        page_aud.wait_for_timeout(600)
        if page_aud.locator('form[aria-label="Journal lines"]').count() != 0 or page_aud.locator('form[aria-label="Recurring journal"]').count() != 0:
            raise AssertionError("auditor Scheduled Journals WS callback rendered mutation composer")
        _click_nav(page_aud, "Periods")
        _wait_body(page_aud, "Accounting periods")
        if page_aud.locator('form[aria-label="Open period"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees open-period mutation form")
        _wait_body(page_aud, "requires controller or company_owner")
        _click_nav(page_aud, "Accounts")
        _wait_body(page_aud, "Chart of accounts")
        if page_aud.locator('form[aria-label="Account"]').count() != 0:
            raise AssertionError("auditor unexpectedly sees account mutation form")
        denied_period = _api(page_aud, "/api/periods", "POST", {"name": "AUD", "startDate": "2027-01-01", "endDate": "2027-12-31"})
        if denied_period["status"] != 403 or denied_period["body"].get("code") != "E_AUTH_DENIED":
            raise AssertionError(f"auditor period mutation was not denied: {denied_period}")
        _click_nav(page_aud, "Budgets & Dimensions")
        _wait_body(page_aud, "Budgets & Dimensions")
        if page_aud.locator('form[aria-label="Budget variance (read-only)"]').count() != 1:
            raise AssertionError("auditor does not get read-only budget variance access")
        _click_nav(page_aud, "Multi-Currency FX")
        _wait_body(page_aud, "Multi-Currency FX")
        if page_aud.locator('form[aria-label="FX consolidation (read-only)"]').count() != 1:
            raise AssertionError("auditor does not get read-only FX consolidation access")
        page_aud.close()
        return "demo reset/remove confirmations keep production data intact; auditor read-only workbenches and 403 E_AUTH_DENIED for customer/demo/branding mutations"

    step("demo reset/remove and auditor RBAC denial", demo_reset_remove_and_rbac)

    def overview_kpis_and_onboarding() -> str:
        _click_nav(page, "Overview")
        _wait_body(page, "Pending Actions")
        for kpi_id, label in (
            ("sa-kpi-cash", "Cash"),
            ("sa-kpi-ar", "Open AR"),
            ("sa-kpi-ap", "Open AP"),
            ("sa-kpi-net-income", "Net Income YTD"),
        ):
            card = page.locator(f"#{kpi_id}")
            _poll(lambda: card.count(), bool, timeout=6, message=f"overview KPI {kpi_id} missing")
            if label.upper() not in card.inner_text().upper():
                raise AssertionError(f"overview KPI {kpi_id} missing label {label!r}: {card.inner_text()!r}")
            value = card.locator(".sa-kpi-card__value").inner_text().strip()
            if not value:
                raise AssertionError(f"overview KPI {kpi_id} rendered an empty value")
        if page.locator("text=Pending Actions").count() == 0:
            raise AssertionError("overview Pending Actions card missing")
        for action_id in ("sa-overview-new-journal", "sa-overview-new-invoice", "sa-overview-new-bill"):
            if page.locator(f"#{action_id}").count() == 0:
                raise AssertionError(f"overview Quick Action {action_id} missing")
        return "Overview renders 4 live KPI cards, Pending Actions and Quick Actions"

    step("overview KPI cards, pending actions and quick actions", overview_kpis_and_onboarding)

    def skin_layout_theme_zero_reload() -> str:
        _click_nav(page, "Overview")
        _open_settings(page)
        _settings_section(page, "Appearance")
        page.evaluate("() => { window.__saNoReload = 'stay'; }")
        skins = ["classic", "macos", "windows", "linux"]
        layouts = ["desktop", "tablet", "phone"]
        themes = ["positronic", "nord"]
        for skin in skins:
            for layout in layouts:
                for theme in themes:
                    page.select_option("#sa-skin-select", skin)
                    page.select_option("#sa-layout-select", layout)
                    page.select_option("#sure-theme-switcher", theme)
                    _poll(
                        lambda page=page: page.evaluate(
                            """() => ({
                              skin: document.documentElement.dataset.skin,
                              layout: document.documentElement.dataset.layout,
                              theme: document.documentElement.dataset.theme,
                              device: document.documentElement.dataset.device,
                              navMode: document.documentElement.dataset.navMode,
                              skinHref: document.getElementById('sure-skin-link')?.getAttribute('href'),
                              themeHref: document.getElementById('sure-theme-link')?.getAttribute('href'),
                              marker: window.__saNoReload,
                            })"""
                        ),
                        lambda value, skin=skin, layout=layout, theme=theme: (
                            value.get("skin") == skin
                            and value.get("layout") == layout
                            and value.get("theme") == theme
                            and value.get("device") == layout
                            and value.get("skinHref") == f"/skins/{skin}.css"
                            and value.get("themeHref") == f"/themes/{theme}.css"
                            and value.get("marker") == "stay"
                        ),
                        timeout=5,
                        message=f"zero-reload switch {skin}/{layout}/{theme}",
                    )
        if not _no_horizontal_overflow(page):
            raise AssertionError("settings modal overflowed horizontally during skin/layout loop")
        # Persist across reload through localStorage (strip query params first).
        page.evaluate("() => history.replaceState(null, '', location.pathname)")
        page.reload(wait_until="load")
        _poll(
            lambda: page.evaluate(
                "() => ({ skin: document.documentElement.dataset.skin, layout: document.documentElement.dataset.layout, theme: document.documentElement.dataset.theme })"
            ),
            lambda value: value == {"skin": "linux", "layout": "phone", "theme": "nord"},
            timeout=10,
            message="presentation preferences did not persist across reload",
        )
        if not page.locator("#sa-bottom-bar").is_visible():
            raise AssertionError("phone layout did not render sticky bottom action bar")
        if not _no_horizontal_overflow(page):
            raise AssertionError("phone overview overflowed horizontally after persisted reload")
        # URL params apply live (and persist): tablet + windows + dracula.
        page.goto(UI_URL + "?skin=windows&layout=tablet&theme=dracula", wait_until="load")
        _poll(
            lambda: page.evaluate(
                """() => ({
                  skin: document.documentElement.dataset.skin,
                  layout: document.documentElement.dataset.layout,
                  theme: document.documentElement.dataset.theme,
                  device: document.documentElement.dataset.device,
                  skinHref: document.getElementById('sure-skin-link')?.getAttribute('href'),
                  themeHref: document.getElementById('sure-theme-link')?.getAttribute('href'),
                })"""
            ),
            lambda value: value == {
                "skin": "windows",
                "layout": "tablet",
                "theme": "dracula",
                "device": "tablet",
                "skinHref": "/skins/windows.css",
                "themeHref": "/themes/dracula.css",
            },
            timeout=10,
            message="URL params did not select skin/layout/theme",
        )
        if not page.locator("#sa-nav-toggle").is_visible():
            raise AssertionError("tablet layout missing drawer toggle")
        if not _no_horizontal_overflow(page):
            raise AssertionError("tablet overview overflowed horizontally")
        # macOS sidebar chrome must not force the toolbar Quick New dropdown open:
        # it opens/closes like a dropdown and the sidebar nav still renders.
        page.goto(UI_URL + "?skin=macos&layout=desktop&theme=dark", wait_until="load")
        _poll(
            lambda: page.evaluate("() => document.documentElement.dataset.navMode"),
            lambda value: value == "sidebar",
            timeout=10,
            message="macos desktop did not activate sidebar nav mode",
        )
        if not page.locator("#sa-nav .sa-menu").first.is_visible():
            raise AssertionError("macos sidebar navigation menu is not visible")
        quick_panel = page.locator(".sa-tool-menu__panel").first
        if quick_panel.is_visible():
            raise AssertionError("macos sidebar rendered the toolbar Quick New panel before it was opened")
        page.locator("#sa-toolbar-new").click()
        _poll(lambda: quick_panel.is_visible(), bool, timeout=4, message="Quick New menu did not open in macos sidebar mode")
        page.keyboard.press("Escape")
        _poll(lambda: quick_panel.is_visible(), lambda value: value is False, timeout=4, message="Quick New menu remained open in macos sidebar after Escape")
        page.locator("#sa-toolbar-new").click()
        _poll(lambda: quick_panel.is_visible(), bool, timeout=4, message="Quick New menu did not reopen in macos sidebar mode")
        page.locator(".sa-main").first.click(position={"x": 8, "y": 8})
        _poll(lambda: quick_panel.is_visible(), lambda value: value is False, timeout=4, message="Quick New menu remained open in macos sidebar after outside click")
        # Header top-right controls must never collide: the centered
        # company/live/email meta and the right toolbar need separate cells
        # in every skin at desktop widths (1024 and 1280).
        for width in (1024, 1280):
            page.set_viewport_size({"width": width, "height": 800})
            for skin in skins:
                page.goto(UI_URL + f"?skin={skin}&layout=desktop&theme=dark", wait_until="load")
                _poll(
                    lambda skin=skin: page.evaluate(
                        "() => [document.documentElement.dataset.skin, document.documentElement.dataset.layout, document.documentElement.dataset.device].join('/')"
                    ),
                    lambda value, skin=skin: value == f"{skin}/desktop/desktop",
                    timeout=10,
                    message=f"{skin} desktop did not load for header overlap audit",
                )
                _poll(
                    lambda: page.locator(".sa-header__end .sa-tool-btn").count(),
                    lambda count: count >= 3,
                    timeout=10,
                    message=f"{skin}: toolbar controls missing for header overlap audit",
                )
                overlaps = _header_control_overlaps(page)
                if overlaps:
                    raise AssertionError(f"{skin} desktop {width}px header controls overlap: {overlaps}")
        page.set_viewport_size({"width": 1280, "height": 900})
        # Reset to classic/auto/nord for the remaining steps.
        page.goto(UI_URL + "?skin=classic&layout=auto&theme=nord", wait_until="load")
        _poll(
            lambda: page.evaluate(
                "() => [document.documentElement.dataset.skin, document.documentElement.dataset.layout, document.documentElement.dataset.theme, document.documentElement.dataset.device].join('/')"
            ),
            lambda value: value == "classic/auto/nord/desktop",
            timeout=10,
            message="reset to classic/auto/nord failed",
        )
        return "4 skins × 3 explicit layouts × 2 themes switched live with zero reload; persisted in localStorage and URL params"

    step("Skin × Layout × Theme zero-reload switching and persistence", skin_layout_theme_zero_reload)

    def keyboard_menus_toolbar_shortcuts() -> str:
        _click_nav(page, "Overview")
        # Keyboard-accessible nav dropdown: Enter opens, Arrow/Home/End move, Escape closes + restores focus.
        trigger = page.locator('#sa-nav [data-menu-trigger="ledger"]').first
        trigger.focus()
        page.keyboard.press("Enter")
        menu = page.locator('#sa-nav .sa-menu[data-menu="ledger"]').first
        _poll(lambda: menu.get_attribute("data-open"), lambda value: value == "true", timeout=4, message="ledger menu did not open via keyboard")
        focused_first = page.evaluate("() => document.activeElement?.getAttribute('data-screen')")
        if focused_first != "accounts":
            raise AssertionError(f"Enter did not focus first menu item: {focused_first!r}")
        page.keyboard.press("ArrowDown")
        focused_screen = page.evaluate("() => document.activeElement?.getAttribute('data-screen')")
        if focused_screen != "journals":
            raise AssertionError(f"ArrowDown did not move to second menu item: {focused_screen!r}")
        page.keyboard.press("End")
        focused_end = page.evaluate("() => document.activeElement?.getAttribute('data-screen')")
        if focused_end != "quickbooks":
            raise AssertionError(f"End did not focus last menu item: {focused_end!r}")
        page.keyboard.press("Home")
        focused_home = page.evaluate("() => document.activeElement?.getAttribute('data-screen')")
        if focused_home != "accounts":
            raise AssertionError(f"Home did not focus first menu item: {focused_home!r}")
        page.keyboard.press("Escape")
        _poll(lambda: menu.get_attribute("data-open"), lambda value: value == "false", timeout=4, message="Escape did not close nav menu")
        restored = page.evaluate("() => document.activeElement?.getAttribute('data-menu-trigger')")
        if restored != "ledger":
            raise AssertionError(f"Escape did not restore focus to menu trigger: {restored!r}")
        # Outside click closes an open nav dropdown.
        trigger.click()
        _poll(lambda: menu.get_attribute("data-open"), lambda value: value == "true", timeout=4, message="ledger menu did not open on click")
        page.locator(".sa-brand").first.click()
        _poll(lambda: menu.get_attribute("data-open"), lambda value: value == "false", timeout=4, message="outside click did not close nav menu")
        # Toolbar tooltips + Quick New dropdown + shortcuts.
        if page.locator("#sa-toolbar-new").get_attribute("title") != "Quick New (Alt+N)":
            raise AssertionError("Quick New toolbar tooltip mismatch")
        if page.locator("#sa-toolbar-reports").get_attribute("title") != "Reports / Print (Alt+P)":
            raise AssertionError("Reports toolbar tooltip mismatch")
        if page.locator("#sa-toolbar-settings").get_attribute("title") != "Settings (Alt+,)":
            raise AssertionError("Settings toolbar tooltip mismatch")
        page.locator("#sa-toolbar-new").click()
        quick = page.locator(".sa-tool-menu[data-menu='quick-new']").first
        _poll(lambda: quick.get_attribute("data-open"), lambda value: value == "true", timeout=4, message="quick new menu did not open")
        if "New Journal Entry" not in quick.inner_text() or "New Account" not in quick.inner_text():
            raise AssertionError("quick new menu missing RBAC-gated items")
        page.keyboard.press("Escape")
        _poll(lambda: quick.get_attribute("data-open"), lambda value: value == "false", timeout=4, message="Escape did not close quick new menu")
        page.keyboard.press("Alt+n")
        _poll(lambda: quick.get_attribute("data-open"), lambda value: value == "true", timeout=4, message="Alt+N did not open quick new menu")
        page.keyboard.press("Escape")
        page.evaluate("() => { window.__saShortcutMarker = 'stay'; }")
        page.keyboard.press("Alt+p")
        _wait_body(page, "Reports & exports")
        page.keyboard.press("Alt+a")
        _wait_body(page, "AI proposals")
        page.keyboard.press("Alt+w")
        _wait_body(page, "WORM archival")
        if page.evaluate("() => window.__saShortcutMarker") != "stay":
            raise AssertionError("toolbar keyboard shortcut caused a page reload")
        page.keyboard.press("Alt+,")
        _poll(lambda: page.locator("#sa-settings-dialog").count(), bool, timeout=5, message="Alt+, did not open Settings")
        page.keyboard.press("Escape")
        _poll(lambda: page.locator("#sa-settings-dialog").count(), lambda count: count == 0, timeout=5, message="Escape did not close Settings modal")
        # Non-Escape shortcuts are ignored while focus is inside a form field.
        _click_nav(page, "Journals")
        _wait_body(page, "Journal composer")
        _open_form(page, "#sa-journal-new")
        page.locator('form[aria-label="Journal entry"] #field-description').first.focus()
        page.keyboard.press("Alt+p")
        page.wait_for_timeout(250)
        if "Journal composer" not in _body(page) or "Reports & exports" in _body(page):
            raise AssertionError("Alt+P should be ignored while focus is in an input")
        _close_form_dialog(page)
        # Live AI pending-proposal badge updates from the existing push event.
        ingested = _api(page, "/api/ai/ingest", "POST", {
            "filename": "badge-e2e.txt",
            "mimeType": "text/plain",
            "content": "Vendor: Badge Vendor\nDate: 2026-04-01\nTotal: 12.00\nAccount: 5100\n",
        })
        if ingested["status"] != 200:
            raise AssertionError(f"AI badge proposal ingest failed: {ingested}")
        _poll(
            lambda: page.locator("#sa-ai-badge").inner_text() if page.locator("#sa-ai-badge").count() else "",
            lambda value: value.isdigit() and int(value) >= 1,
            timeout=10,
            message="live pending AI proposal badge did not update",
        )
        if page.evaluate("() => window.__saConfirmCalls") != 0:
            raise AssertionError("window.confirm was invoked during the UI flows")
        return "keyboard nav menus, quick-new dropdown, Alt+N/P/A/W/,, Esc, input focus guard, live AI badge and zero window.confirm"

    step("keyboard menus, toolbar shortcuts and live badge", keyboard_menus_toolbar_shortcuts)

    def native_dialog_and_two_pane_settings() -> str:
        dialog_email = f"dialog-{secrets.token_hex(3)}@example.invalid"
        created = _api(page, "/api/customers", "POST", {"name": "E2E Native Dialog Customer", "email": dialog_email})
        if created["status"] != 200:
            raise AssertionError(f"dialog test customer create failed: {created}")
        _click_nav(page, "Customers")
        _wait_body(page, "E2E Native Dialog Customer")
        page.locator(".sure-table__row", has_text="E2E Native Dialog Customer").first.click()
        _form_dialog(page)
        _close_form_dialog(page)
        archive_button = page.locator('section[role="region"] button', has_text="Archive customer").first
        archive_button.click()
        dialog = page.locator("#sa-confirm-dialog")
        dialog.wait_for(state="visible", timeout=8000)
        if page.evaluate("() => document.activeElement?.id") != "sa-confirm-cancel":
            raise AssertionError("destructive native dialog did not focus Cancel by default")
        page.keyboard.press("Escape")
        _poll(lambda: page.locator("#sa-confirm-dialog").count(), lambda count: count == 0, timeout=5, message="Escape did not cancel native confirm dialog")
        still_active = _poll(
            lambda: _api(page, "/api/customers?includeArchived=true")["body"]["data"]["customers"],
            lambda rows: any(row.get("name") == "E2E Native Dialog Customer" and row.get("status") == "active" for row in rows),
            timeout=6,
            message="Escape cancelled confirm dialog but customer was archived",
        )
        if not still_active:
            raise AssertionError("customer state missing after cancelled dialog")
        archive_button.click()
        dialog.wait_for(state="visible", timeout=8000)
        page.locator("#sa-confirm-confirm").click()
        _poll(
            lambda: _api(page, "/api/customers?includeArchived=true")["body"]["data"]["customers"],
            lambda rows: any(row.get("name") == "E2E Native Dialog Customer" and row.get("status") == "archived" for row in rows),
            timeout=8,
            message="native dialog confirm did not archive customer",
        )
        if page.evaluate("() => window.__saConfirmCalls") != 0:
            raise AssertionError("window.confirm was invoked instead of the native <dialog> primitive")
        # Two-pane Settings modal: 7 tabs, 13rem nav on desktop, unique IDs, appearance controls.
        _click_nav(page, "Overview")
        _open_settings(page)
        _settings_section(page, "Appearance")
        modal = page.locator("#sa-settings-dialog")
        if modal.locator('[data-settings-section]').count() != 7:
            raise AssertionError("Settings modal does not list all 7 sections")
        modal_layout = page.evaluate(
            """() => {
              const body = document.querySelector('.sure-settings__body--two-pane');
              const nav = document.querySelector('.sure-settings__nav');
              const cs = body ? getComputedStyle(body) : null;
              const ns = nav ? getComputedStyle(nav) : null;
              return { display: cs?.display, columns: cs?.gridTemplateColumns, navWidth: nav?.getBoundingClientRect().width, nsWidth: ns?.width };
            }"""
        )
        if modal_layout["display"] != "grid" or modal_layout["navWidth"] < 180 or modal_layout["navWidth"] > 230:
            raise AssertionError(f"Settings modal is not two-pane desktop with ~13rem nav: {modal_layout}")
        options = page.locator("#sure-theme-switcher option").all_inner_texts()
        if options != ["positronic", "nord", "forest", "dracula", "dark", "vision-system", "vision-atkinson"]:
            raise AssertionError(f"unexpected theme options: {options}")
        duplicate_ids = page.evaluate(
            "() => { const ids = [...document.querySelectorAll('[id]')].map((el) => el.id).filter(Boolean); "
            "return ids.filter((id, index) => ids.indexOf(id) !== index); }"
        )
        if duplicate_ids:
            raise AssertionError(f"duplicate DOM ids with Settings modal open: {duplicate_ids[:6]!r}")
        _close_settings(page)
        return "two-pane 13rem Settings modal (7 sections/tabs, 7 themes) + native <dialog> confirm with Escape cancel, Cancel focus and zero window.confirm"

    step("native dialog confirm and two-pane Settings modal", native_dialog_and_two_pane_settings)

    def tablet_shell_no_overflow() -> str:
        context_t = new_context(viewport={"width": 768, "height": 1024})
        page_t = context_t.new_page()
        track(page_t, "tablet")
        _login(page_t, OWNER_EMAIL, OWNER_PASSWORD)
        _wait_body(page_t, "Quick Actions")
        if not _no_horizontal_overflow(page_t):
            raise AssertionError("tablet overview overflows horizontally")
        _open_settings(page_t)
        _wait_body(page_t, "Appearance")
        if not _no_horizontal_overflow(page_t):
            raise AssertionError("tablet settings modal overflows horizontally")
        _close_settings(page_t)
        _click_nav(page_t, "Accounts")
        _wait_body(page_t, "Chart of accounts")
        if not _no_horizontal_overflow(page_t):
            raise AssertionError("tablet accounts screen overflows horizontally")
        _click_nav(page_t, "Reports")
        _wait_body(page_t, "Reports & exports")
        if not _no_horizontal_overflow(page_t):
            raise AssertionError("tablet reports screen overflows horizontally")
        page_t.close()
        return "768x1024 tablet shell, drawer navigation, settings modal and workbenches have zero horizontal overflow"

    step("tablet shell and settings zero horizontal overflow", tablet_shell_no_overflow)

    def list_first_dialog_triggers() -> str:
        _click_nav(page, "Overview")
        _wait_body(page, "Quick Actions")

        def check_header(expected_section: str, expected_title: str) -> None:
            headers = page.locator(".sa-screen-header")
            _poll(lambda: headers.count(), lambda count: count == 1, timeout=8, message=f"workbench header missing for {expected_title}")
            text = headers.first.inner_text()
            if expected_section.lower() not in text.lower() or expected_title.lower() not in text.lower():
                raise AssertionError(f"header mismatch: expected {expected_section}/{expected_title}, got {text!r}")

        def open_trigger(trigger_id: str, form_labels: list[str], screen_name: str) -> None:
            trigger = page.locator(trigger_id).first
            trigger.wait_for(state="visible", timeout=8000)
            _poll(lambda: trigger.is_enabled(), bool, timeout=10, message=f"{screen_name}: trigger {trigger_id} stayed disabled")
            trigger.focus()
            trigger.evaluate("el => el.click()")
            dialog = _form_dialog(page)
            for label in form_labels:
                dialog.locator(f'form[aria-label="{label}"]').first.wait_for(state="visible", timeout=8000)
            if page.locator("dialog#sa-form-dialog").count() != 1:
                raise AssertionError(f"{screen_name}: expected a single active form dialog")
            _assert_unique_ids(page, f"{screen_name} dialog {form_labels[0]}")
            page.keyboard.press("Escape")
            _wait_form_dialog_closed(page)
            restored = _poll(
                lambda: page.evaluate("() => document.activeElement?.id || ''"),
                lambda value: value == trigger_id.lstrip("#"),
                timeout=6,
                message=f"{screen_name}: Escape did not restore focus to {trigger_id}",
            )
            if not restored:
                raise AssertionError(f"{screen_name}: focus restore failed")

        _click_nav(page, "Accounts")
        _wait_body(page, "Chart of accounts")
        check_header("Ledger", "Chart of Accounts")
        open_trigger("#sa-account-new", ["Account"], "Accounts")

        _click_nav(page, "Journals")
        _wait_body(page, "Journal filters")
        check_header("Ledger", "Journals")
        if page.locator(".sa-table-wrap .sure-num").count() == 0 and page.locator(".sure-table__row .sure-num").count() == 0:
            raise AssertionError("Journals list monetary cells missing .sure-num")
        open_trigger("#sa-journal-new", ["Journal entry", "Journal lines"], "Journals")

        _click_nav(page, "Customers")
        _wait_body(page, "Customer filters")
        check_header("Receivables", "Customers")
        open_trigger("#sa-contact-new", ["Customer"], "Customers")

        _click_nav(page, "Vendors")
        _wait_body(page, "Vendor filters")
        check_header("Payables", "Vendors")
        open_trigger("#sa-contact-new", ["Vendor"], "Vendors")

        _click_nav(page, "Invoices")
        _wait_body(page, "Invoice filters")
        check_header("Receivables", "Invoices")
        if page.locator(".sa-table-wrap .sure-num, .sure-table__row .sure-num").count() == 0:
            raise AssertionError("Invoices list monetary cells missing .sure-num")
        open_trigger("#sa-doc-new", ["Invoice details", "Invoice lines"], "Invoices")

        _click_nav(page, "Bills")
        _wait_body(page, "Bill filters")
        check_header("Payables", "Bills")
        open_trigger("#sa-doc-new", ["Bill details", "Bill lines"], "Bills")

        _click_nav(page, "Periods")
        _wait_body(page, "Accounting periods")
        check_header("Ledger", "Periods & Locks")
        open_trigger("#sa-period-new", ["Open accounting period"], "Periods")

        _click_nav(page, "Bank Reconciliation")
        _wait_body(page, "Bank statement filters")
        check_header("Treasury", "Bank Reconciliation")
        open_trigger("#sa-bank-import-new", ["Import bank statement"], "Bank import")
        open_trigger("#sa-bank-reconcile-open", ["Match and reconcile"], "Bank reconcile")

        _click_nav(page, "Budgets & Dimensions")
        _wait_body(page, "Budgets & Dimensions")
        check_header("Treasury", "Budgets & Dimensions")
        open_trigger("#sa-budget-new", ["Budget setup"], "Budgets")
        open_trigger("#sa-cost-center-new", ["Cost center"], "Cost center")
        open_trigger("#sa-job-new", ["Job"], "Job")

        _click_nav(page, "Scheduled Journals")
        _wait_body(page, "Scheduled journals")
        check_header("Treasury", "Scheduled Journals")
        open_trigger("#sa-scheduled-new", ["Recurring journal", "Journal lines"], "Scheduled journals")

        _click_nav(page, "Multi-Currency FX")
        _wait_body(page, "Multi-Currency FX")
        check_header("Treasury", "Multi-Currency FX")
        open_trigger("#sa-fx-new", ["Exchange rate / FX actions"], "FX")

        _click_nav(page, "Payments")
        _wait_body(page, "AR payments")
        check_header("Receivables", "Customer Payments")
        open_trigger("#sa-payment-new", ["Apply payment"], "Record payment")

        _click_nav(page, "Settings")
        _wait_body(page, "Appearance")
        _settings_section(page, "Companies")
        company_trigger = page.locator("#sa-company-new").first
        company_trigger.wait_for(state="visible", timeout=8000)
        _poll(lambda: company_trigger.is_enabled(), bool, timeout=10, message="company create trigger stayed disabled")
        company_trigger.evaluate("el => el.click()")
        _form_dialog(page)
        page.locator('form[aria-label="Create company"]').wait_for(state="visible", timeout=8000)
        _assert_unique_ids(page, "Create company dialog")
        page.keyboard.press("Escape")
        _wait_form_dialog_closed(page)
        _settings_section(page, "Users & Roles")
        user_trigger = page.locator("#sa-user-new").first
        user_trigger.wait_for(state="visible", timeout=8000)
        _poll(lambda: user_trigger.is_enabled(), bool, timeout=10, message="user create trigger stayed disabled")
        user_trigger.evaluate("el => el.click()")
        _form_dialog(page)
        page.locator('form[aria-label="Create user"]').wait_for(state="visible", timeout=8000)
        _assert_unique_ids(page, "Create user dialog")
        page.keyboard.press("Escape")
        _wait_form_dialog_closed(page)
        _close_settings(page)

        # Toolbar Quick New navigates and opens the destination create dialog.
        _click_nav(page, "Overview")
        _wait_body(page, "Quick Actions")
        page.locator("#sa-toolbar-new").click()
        quick = page.locator(".sa-tool-menu[data-menu='quick-new']").first
        _poll(lambda: quick.get_attribute("data-open"), lambda value: value == "true", timeout=4, message="Quick New menu did not open")
        quick.locator('[data-quick-new="account"]').first.click()
        _wait_body(page, "Chart of accounts")
        _form_dialog(page)
        page.locator('form[aria-label="Account"]').wait_for(state="visible", timeout=8000)
        _close_form_dialog(page)
        if page.evaluate("() => window.__saConfirmCalls") != 0:
            raise AssertionError("window.confirm was invoked during list-first dialog checks")
        return "list-first Section / Title headers, .sure-num monetary cells, + New dialog triggers across all workbenches (incl Settings/Quick New), single modal, Escape + focus restore, unique IDs"

    step("list-first headers, + New dialog triggers and focus restore", list_first_dialog_triggers)

    def dialog_dirty_guard_and_escape() -> str:
        _click_nav(page, "Customers")
        _wait_body(page, "Customer filters")
        trigger = page.locator("#sa-contact-new").first
        trigger.wait_for(state="visible", timeout=8000)
        _poll(lambda: trigger.is_enabled(), bool, timeout=10, message="customer create trigger stayed disabled")
        trigger.focus()
        trigger.evaluate("el => el.click()")
        dialog = _form_dialog(page)
        page.fill('form[aria-label="Customer"] #field-name', "Unsaved E2E Guard Draft")
        page.keyboard.press("Escape")
        confirm = page.locator("#sa-confirm-dialog")
        confirm.wait_for(state="visible", timeout=8000)
        if page.evaluate("() => document.activeElement?.id") != "sa-confirm-cancel":
            raise AssertionError("dirty-guard confirm did not focus Cancel")
        page.keyboard.press("Escape")
        _poll(lambda: page.locator("#sa-confirm-dialog").count(), lambda count: count == 0, timeout=5, message="Escape did not cancel dirty-guard confirm")
        if not dialog.is_visible() or page.locator('form[aria-label="Customer"] #field-name').input_value() != "Unsaved E2E Guard Draft":
            raise AssertionError("dirty form state was lost after cancelling discard confirm")
        if page.evaluate("() => window.__saConfirmCalls") != 0:
            raise AssertionError("window.confirm was invoked during dirty guard")
        page.keyboard.press("Escape")
        confirm.wait_for(state="visible", timeout=8000)
        page.locator("#sa-confirm-confirm").first.click()
        _wait_form_dialog_closed(page)
        _poll(
            lambda: page.evaluate("() => document.activeElement?.id || ''"),
            lambda value: value == "sa-contact-new",
            timeout=6,
            message="focus was not restored to trigger after dirty discard",
        )
        names = [row.get("name") for row in _api(page, "/api/customers")["body"]["data"]["customers"]]
        if "Unsaved E2E Guard Draft" in names:
            raise AssertionError("dirty guard discarded form unexpectedly created a customer")
        # Clean Escape closes immediately without confirm and restores focus.
        trigger.focus()
        trigger.evaluate("el => el.click()")
        _form_dialog(page)
        page.keyboard.press("Escape")
        _wait_form_dialog_closed(page)
        _poll(
            lambda: page.evaluate("() => document.activeElement?.id || ''"),
            lambda value: value == "sa-contact-new",
            timeout=6,
            message="clean Escape did not restore focus to trigger",
        )
        if page.evaluate("() => window.__saConfirmCalls") != 0:
            raise AssertionError("window.confirm was invoked during clean Escape")
        return "native dialog Escape/dirty-guard/focus restore: Cancel-focused discard confirm, state preserved, clean Escape, zero window.confirm"

    step("dialog Escape, dirty guard and focus restore", dialog_dirty_guard_and_escape)

    def full_viewport_no_overflow() -> str:
        screens = [
            ("Overview", "Quick Actions"),
            ("Accounts", "Chart of accounts"),
            ("Journals", "Journal filters"),
            ("Register", "Account register"),
            ("Trial Balance", "Trial balance"),
            ("Reports", "Generate report"),
            ("Periods", "Accounting periods"),
            ("GnuCash", "GnuCash import / export"),
            ("WORM", "WORM archival"),
            ("Customers", "Customer filters"),
            ("Vendors", "Vendor filters"),
            ("Invoices", "Invoice filters"),
            ("Bills", "Bill filters"),
            ("Payments", "AR payments"),
            ("Payment Batches", "Payment batch filters"),
            ("AR Aging", "AR Aging filters"),
            ("AP Aging", "AP Aging filters"),
            ("Vendor 1099/Tax", "Vendor 1099 filters"),
            ("Bank Reconciliation", "Bank statement filters"),
            ("Budgets & Dimensions", "Budgets & Dimensions"),
            ("Scheduled Journals", "Scheduled journals"),
            ("Multi-Currency FX", "Multi-Currency FX"),
            ("AI", "AI proposals"),
        ]
        dialogs = [
            ("Accounts", "Chart of accounts", "#sa-account-new", ["Account"]),
            ("Journals", "Journal filters", "#sa-journal-new", ["Journal entry", "Journal lines"]),
            ("Customers", "Customer filters", "#sa-contact-new", ["Customer"]),
            ("Vendors", "Vendor filters", "#sa-contact-new", ["Vendor"]),
            ("Invoices", "Invoice filters", "#sa-doc-new", ["Invoice details", "Invoice lines"]),
            ("Bills", "Bill filters", "#sa-doc-new", ["Bill details", "Bill lines"]),
            ("Periods", "Accounting periods", "#sa-period-new", ["Open accounting period"]),
            ("Bank Reconciliation", "Bank statement filters", "#sa-bank-import-new", ["Import bank statement"]),
            ("Payments", "AR payments", "#sa-payment-new", ["Apply payment"]),
            ("Budgets & Dimensions", "Budgets & Dimensions", "#sa-budget-new", ["Budget setup"]),
            ("Scheduled Journals", "Scheduled journals", "#sa-scheduled-new", ["Recurring journal", "Journal lines"]),
            ("Multi-Currency FX", "Multi-Currency FX", "#sa-fx-new", ["Exchange rate / FX actions"]),
        ]

        def sweep(width: int, height: int, label: str, mobile: bool) -> None:
            context = new_context(viewport={"width": width, "height": height})
            p = context.new_page()
            track(p, label)
            _login(p, OWNER_EMAIL, OWNER_PASSWORD)
            for nav_label, needle in screens:
                _click_nav(p, nav_label)
                _wait_body(p, needle)
                _poll(
                    lambda p=p: p.locator(".sa-screen-header").count(),
                    lambda count: count >= 1,
                    timeout=8,
                    message=f"{label}: missing screen header on {nav_label}",
                )
                if "/" not in p.locator(".sa-screen-header").first.inner_text():
                    raise AssertionError(f"{label}: header lacks Section / Title on {nav_label}")
                if not _no_horizontal_overflow(p):
                    raise AssertionError(f"{label}: {nav_label} overflows horizontally")
                _assert_unique_ids(p, f"{label} {nav_label}")
                if nav_label in ("Customers", "Invoices"):
                    _poll(
                        lambda p=p: p.locator(".sa-table-wrap table").count(),
                        bool,
                        timeout=8,
                        message=f"{label}: {nav_label} table did not render",
                    )
                    table_info = p.evaluate(
                        """() => {
                          const wrap = document.querySelector('.sa-table-wrap');
                          const table = wrap ? wrap.querySelector('table') : null;
                          const first = table ? table.querySelector('tbody tr td, thead tr th') : null;
                          return {
                            overflowX: wrap ? getComputedStyle(wrap).overflowX : null,
                            position: first ? getComputedStyle(first).position : null,
                          };
                        }"""
                    )
                    if table_info.get("overflowX") not in ("auto", "scroll"):
                        raise AssertionError(f"{label}: {nav_label} table wrap is not horizontally scrollable: {table_info}")
                    if mobile and table_info.get("position") != "sticky":
                        raise AssertionError(f"{label}: {nav_label} phone sticky first column missing: {table_info}")
            for nav_label, needle, trigger_id, form_labels in dialogs:
                _click_nav(p, nav_label)
                _wait_body(p, needle)
                trigger = p.locator(trigger_id).first
                trigger.wait_for(state="visible", timeout=8000)
                _poll(lambda trigger=trigger: trigger.is_enabled(), bool, timeout=10, message=f"{label}: {trigger_id} stayed disabled")
                trigger.evaluate("el => el.click()")
                dialog = _form_dialog(p)
                for form_label in form_labels:
                    dialog.locator(f'form[aria-label="{form_label}"]').first.wait_for(state="visible", timeout=8000)
                if not _no_horizontal_overflow(p):
                    raise AssertionError(f"{label}: {nav_label} dialog overflows horizontally")
                _assert_unique_ids(p, f"{label} {nav_label} dialog")
                _close_form_dialog(p)
                if not _no_horizontal_overflow(p):
                    raise AssertionError(f"{label}: {nav_label} overflowed after dialog close")
            # Settings modal + nested create dialogs.
            _open_settings(p)
            _wait_body(p, "Appearance")
            if not _no_horizontal_overflow(p):
                raise AssertionError(f"{label}: Settings modal overflows horizontally")
            _settings_section(p, "Companies")
            company_trigger = p.locator("#sa-company-new").first
            company_trigger.wait_for(state="visible", timeout=8000)
            _poll(lambda: company_trigger.is_enabled(), bool, timeout=10, message=f"{label}: company create trigger stayed disabled")
            company_trigger.evaluate("el => el.click()")
            _form_dialog(p)
            p.locator('form[aria-label="Create company"]').wait_for(state="visible", timeout=8000)
            if not _no_horizontal_overflow(p):
                raise AssertionError(f"{label}: Create company dialog overflows horizontally")
            _close_form_dialog(p)
            _settings_section(p, "Users & Roles")
            user_trigger = p.locator("#sa-user-new").first
            user_trigger.wait_for(state="visible", timeout=8000)
            _poll(lambda: user_trigger.is_enabled(), bool, timeout=10, message=f"{label}: user create trigger stayed disabled")
            user_trigger.evaluate("el => el.click()")
            _form_dialog(p)
            p.locator('form[aria-label="Create user"]').wait_for(state="visible", timeout=8000)
            if not _no_horizontal_overflow(p):
                raise AssertionError(f"{label}: Create user dialog overflows horizontally")
            _close_form_dialog(p)
            _close_settings(p)
            if p.evaluate("() => window.__saConfirmCalls") != 0:
                raise AssertionError(f"{label}: window.confirm was invoked during overflow sweep")
            context.close()

        sweep(390, 844, "mobile-overflow", True)
        sweep(768, 1024, "tablet-overflow", False)
        return "390x844 mobile + 768x1024 tablet: all 23 screens and 12 workbench dialogs + Settings/nested dialogs zero horizontal overflow, scrolling table wraps, phone sticky first column, unique IDs"

    step("mobile and tablet full screen/dialog overflow sweep", full_viewport_no_overflow)

    def ui_review_remediation() -> str:
        ctrl = controller_page()
        # REV-ACC-UI-001: strict shell headers on every index spelling and HEAD.
        for raw_path, method in [
            ("/index.html", "GET"),
            ("//", "GET"),
            ("/./", "GET"),
            ("/./index.html", "GET"),
            ("/", "HEAD"),
        ]:
            response = page.context.request.fetch(f"{UI_URL}{raw_path}", method=method)
            headers = response.headers
            csp = headers.get("content-security-policy", "")
            if (
                response.status != 200
                or "style-src 'self';" not in csp
                or "unsafe-inline" in csp
                or "frame-ancestors 'none'" not in csp
                or headers.get("x-frame-options") != "DENY"
                or headers.get("x-content-type-options") != "nosniff"
                or headers.get("referrer-policy") != "no-referrer"
            ):
                raise AssertionError(f"shell path {raw_path} {method} missing strict security headers: {response.status} {headers}")
            if method == "HEAD" and response.body():
                raise AssertionError("HEAD / returned a response body")
        for asset in ("/skins/classic.css", "/app.js"):
            response = page.context.request.fetch(f"{UI_URL}{asset}")
            if (
                response.status != 200
                or response.headers.get("x-content-type-options") != "nosniff"
                or response.headers.get("referrer-policy") != "no-referrer"
            ):
                raise AssertionError(f"static asset {asset} missing nosniff/referrer hardening: {response.status} {response.headers}")

        # REV-ACC-UI-002: aging row selection never renders [object HTMLSpanElement].
        _click_nav(page, "AR Aging")
        _wait_body(page, "AR Aging filters")
        page.fill('form[aria-label="AR Aging filters"] #field-asOf', "2026-12-31")
        page.select_option('form[aria-label="AR Aging filters"] #field-currency', "USD")
        _submit(page, "AR Aging filters", "Run AR Aging")
        _wait_body(page, "Total outstanding")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-DOC-40").count(),
            bool,
            timeout=10,
            message="AR aging open-item rows missing",
        )
        page.locator(".sure-table__row", has_text="E2E-DOC-40").first.click()
        _wait_body(page, "Selected E2E-DOC-40")
        if "[object HTML" in _body(page):
            raise AssertionError("AR aging selected row rendered an HTML element as text")
        if "outstanding " not in _body(page):
            raise AssertionError("AR aging selected detail missing outstanding amount")

        # REV-ACC-UI-004: editing an invoice draft makes SoD disable Approve in the UI.
        customer_id = shared["customer_id"]
        account_id = _account_id(page, "4020")
        created_sod = _api(
            page,
            "/api/invoices",
            "POST",
            {
                "docType": "invoice",
                "number": "E2E-SOD-EDIT",
                "contactId": customer_id,
                "issueDate": "2026-03-15",
                "dueDate": "2026-04-15",
                "currencyId": "USD",
                "memo": "owner draft",
                "lines": [{"accountId": account_id, "description": "SoD edit", "quantity": "1", "unitPrice": "20.00", "taxAmount": "0.00"}],
            },
        )
        if created_sod["status"] != 200:
            raise AssertionError(f"create SoD draft failed: {created_sod}")
        sod_id = created_sod["body"]["data"]["invoice"]["id"]
        edited_sod = _api(ctrl, f"/api/invoices/{sod_id}", "PATCH", {"memo": "controller edit", "expectedVersion": 1})
        if edited_sod["status"] != 200:
            raise AssertionError(f"controller edit SoD draft failed: {edited_sod}")
        _click_nav(ctrl, "Invoices")
        _wait_body(ctrl, "E2E-SOD-EDIT")
        ctrl.locator(".sure-table__row", has_text="E2E-SOD-EDIT").first.click()
        ctrl.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
        _poll(
            lambda: ctrl.locator('section[role="region"] button', has_text="Approve").count(),
            bool,
            timeout=8,
            message="SoD draft approve action missing",
        )
        sod_approve = ctrl.locator('section[role="region"] button', has_text="Approve").first
        if sod_approve.is_enabled() or "separation of duties" not in sod_approve.inner_text().lower():
            raise AssertionError(f"lastEditedBy SoD did not disable approve: {sod_approve.inner_text()!r}")

        # REV-ACC-UI-006: global shortcuts do nothing while a dirty modal is open.
        _click_nav(page, "Customers")
        _wait_body(page, "Customer filters")
        _open_form(page, "#sa-contact-new")
        page.fill('form[aria-label="Customer"] #field-name', "Unsaved Shortcut Guard")
        page.locator('#sa-form-dialog button[type="submit"]').first.focus()
        for shortcut in ("Alt+p", "Alt+a", "Alt+w", "Alt+n", "Alt+,"):
            page.keyboard.press(shortcut)
            page.wait_for_timeout(60)
        if page.locator("#sa-form-dialog").count() != 1 or page.locator("#sa-form-dialog").first.is_visible() is not True:
            raise AssertionError("global shortcut dismissed the dirty modal")
        if page.locator("#sa-current-title").inner_text().strip() != "Customers":
            raise AssertionError("global shortcut navigated under the open modal")
        page.keyboard.press("Escape")
        page.locator("#sa-confirm-dialog").wait_for(state="visible", timeout=8000)
        page.keyboard.press("Escape")
        _poll(lambda: page.locator("#sa-confirm-dialog").count(), lambda count: count == 0, timeout=5, message="dirty confirm did not cancel")
        if page.locator('form[aria-label="Customer"] #field-name').input_value() != "Unsaved Shortcut Guard":
            raise AssertionError("dirty modal state lost after shortcut guard check")
        page.keyboard.press("Escape")
        page.locator("#sa-confirm-dialog").wait_for(state="visible", timeout=8000)
        page.locator("#sa-confirm-confirm").first.click()
        _wait_form_dialog_closed(page)
        if page.locator('dialog[open]').count() != 0:
            raise AssertionError("orphan dialog remained after modal discard")
        _assert_unique_ids(page, "after shortcut guard discard")

        # REV-ACC-UI-016: Settings a11y (orientation, roving tabs, focus restore).
        settings_trigger = page.locator("#sa-toolbar-settings").first
        settings_trigger.focus()
        settings_trigger.click()
        _poll(lambda: _settings_visible(page), bool, timeout=8, message="Settings modal did not open for a11y checks")
        settings_nav = page.locator("#sa-settings-dialog .sure-settings__nav").first
        if settings_nav.get_attribute("aria-orientation") != "vertical":
            raise AssertionError(f"Settings tablist aria-orientation wrong: {settings_nav.get_attribute('aria-orientation')!r}")
        appearance_tab = page.locator('#sa-settings-dialog [data-settings-section="appearance"]').first
        appearance_tab.focus()
        page.keyboard.press("ArrowDown")
        _poll(
            lambda: page.evaluate("() => document.activeElement?.getAttribute('data-settings-section')"),
            lambda value: value == "companies",
            timeout=4,
            message="ArrowDown did not move Settings tab focus to Companies",
        )
        if not page.locator('#sa-settings-dialog [data-settings-panel="companies"]').is_visible():
            raise AssertionError("ArrowDown did not activate Companies panel")
        page.keyboard.press("End")
        _poll(
            lambda: page.evaluate("() => document.activeElement?.getAttribute('data-settings-section')"),
            lambda value: value == "modules",
            timeout=4,
            message="End did not focus last Settings tab",
        )
        page.keyboard.press("Home")
        _poll(
            lambda: page.evaluate("() => document.activeElement?.getAttribute('data-settings-section')"),
            lambda value: value == "appearance",
            timeout=4,
            message="Home did not focus first Settings tab",
        )
        page.keyboard.press("Escape")
        _poll(lambda: page.locator("#sa-settings-dialog").count(), lambda count: count == 0, timeout=6, message="Settings did not close with Escape")
        _poll(
            lambda: page.evaluate("() => document.activeElement?.id || ''"),
            lambda value: value == "sa-toolbar-settings",
            timeout=6,
            message="Settings close did not restore focus to its trigger",
        )

        # Closed Reports menu trigger never claims aria-expanded=true on Reports.
        _click_nav(page, "Reports")
        _wait_body(page, "Reports & exports")
        reports_trigger = page.locator('#sa-nav .sa-menu[data-menu="reports"] .sa-menu__trigger').first
        if reports_trigger.get_attribute("aria-expanded") != "false":
            raise AssertionError("closed Reports menu trigger reported aria-expanded=true")

        # REV-ACC-UI-016: Alt+P opens print view on a report and on an invoice.
        _poll(lambda: page.locator('form[aria-label="Generate report"]').count(), bool, timeout=10, message="report form missing")
        _submit(page, "Generate report")
        _poll(lambda: page.locator('button', has_text="Open print view").count(), bool, timeout=10, message="report preview did not load")
        with page.expect_popup() as report_print_info:
            page.keyboard.press("Alt+p")
        report_popup = report_print_info.value
        report_popup.wait_for_load_state("load")
        if "/api/reports/" not in report_popup.url or "format=html" not in report_popup.url:
            raise AssertionError(f"Alt+P did not open report print view: {report_popup.url}")
        report_popup.close()
        _click_nav(page, "Invoices")
        _wait_body(page, "Invoice filters")
        _poll(
            lambda: page.locator(".sure-table__row", has_text="E2E-INV-1").count(),
            bool,
            timeout=10,
            message="E2E-INV-1 missing for Alt+P check",
        )
        page.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
        _wait_body(page, "Invoice E2E-INV-1")
        with page.expect_popup() as invoice_print_info:
            page.keyboard.press("Alt+p")
        invoice_popup = invoice_print_info.value
        invoice_popup.wait_for_load_state("load")
        if "/api/invoices/" not in invoice_popup.url or "/document" not in invoice_popup.url or "format=html" not in invoice_popup.url:
            raise AssertionError(f"Alt+P did not open invoice print view: {invoice_popup.url}")
        invoice_popup.close()

        # REV-ACC-UI-003/013: busy/double-submit lock + disabled-until-loaded batch trigger.
        vendor_id = shared["vendor_id"]
        expense_id = _account_id(page, "5100")
        remedy_bill = _api(
            page,
            "/api/bills",
            "POST",
            {
                "docType": "bill",
                "number": "E2E-REMED-BILL",
                "contactId": vendor_id,
                "issueDate": "2026-03-16",
                "dueDate": "2026-04-16",
                "currencyId": "USD",
                "memo": "Remediation busy lock",
                "lines": [{"accountId": expense_id, "description": "Busy lock", "quantity": "1", "unitPrice": "12.34", "taxAmount": "0.00"}],
            },
        )
        if remedy_bill["status"] != 200:
            raise AssertionError(f"create remediation bill failed: {remedy_bill}")
        remedy_bill_id = remedy_bill["body"]["data"]["invoice"]["id"]
        approved_remedy = _api(ctrl, f"/api/bills/{remedy_bill_id}/approve", "POST", {"expectedVersion": 1})
        if approved_remedy["status"] != 200:
            raise AssertionError(f"approve remediation bill failed: {approved_remedy}")
        posted_remedy = _api(ctrl, f"/api/bills/{remedy_bill_id}/post", "POST", {})
        if posted_remedy["status"] != 200:
            raise AssertionError(f"post remediation bill failed: {posted_remedy}")
        _click_nav(page, "Payment Batches")
        _wait_body(page, "Payment batches")
        new_batch = page.locator("#sa-batch-new").first
        _poll(lambda: new_batch.is_enabled(), bool, timeout=10, message="batch trigger did not enable after loadAll")
        new_batch.click()
        batch_dialog = _form_dialog(page)
        batch_dialog.locator('input[aria-label="Include E2E-REMED-BILL"]').first.wait_for(state="visible", timeout=10000)
        batch_dialog.locator('input[aria-label="Include E2E-REMED-BILL"]').first.check()
        batch_create = batch_dialog.locator("#sa-batch-create").first
        _poll(lambda: batch_create.is_enabled(), bool, timeout=8, message="batch create stayed disabled after selection")
        page.evaluate(
            """() => {
              const orig = window.fetch;
              window.__saOrigBatchFetch = orig;
              window.__saBatchPosts = 0;
              window.__saBatchBusy = null;
              window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input.url;
                const method = ((init && init.method) || "GET").toUpperCase();
                if (url === "/api/payment-batches" && method === "POST") {
                  window.__saBatchPosts += 1;
                  await new Promise((resolve) => setTimeout(resolve, 500));
                  const dlg = document.getElementById("sa-form-dialog");
                  window.__saBatchBusy = dlg ? dlg.getAttribute("aria-busy") : null;
                }
                return orig(input, init);
              };
            }"""
        )
        batch_create.evaluate("el => { el.click(); el.click(); }")
        page.wait_for_timeout(100)
        page.keyboard.press("Escape")
        if page.locator("#sa-form-dialog").count() != 1:
            raise AssertionError("busy payment batch dialog was dismissed by Escape")
        _wait_form_dialog_closed(page)
        batch_stats = page.evaluate(
            """() => {
              if (window.__saOrigBatchFetch) window.fetch = window.__saOrigBatchFetch;
              return { posts: window.__saBatchPosts, busy: window.__saBatchBusy };
            }"""
        )
        if batch_stats["posts"] != 1 or batch_stats["busy"] != "true":
            raise AssertionError(f"payment batch double-submit/busy lock failed: {batch_stats}")

        # REV-ACC-UI-007: rapid company switch discards a stale slower response.
        race_ctx = new_context(viewport={"width": 1280, "height": 900})
        race_page = race_ctx.new_page()
        track(race_page, "company-race")
        _login(race_page, OWNER_EMAIL, OWNER_PASSWORD)
        companies = _api(race_page, "/api/companies")["body"]["data"]["companies"]
        for cid, legal in (("race-company-a", "Race Company A"), ("race-company-b", "Race Company B")):
            if not any(company.get("id") == cid for company in companies):
                created_race = _api(
                    race_page,
                    "/api/companies",
                    "POST",
                    {"id": cid, "slug": cid, "legalName": legal, "baseCurrency": "USD", "fiscalYearStartMonth": 1},
                )
                if created_race["status"] != 200:
                    raise AssertionError(f"create race company {cid} failed: {created_race}")
        race_page.reload(wait_until="load")
        _poll(lambda: race_page.locator("#sa-nav").count(), bool, timeout=20, message="race page shell missing")
        _poll(lambda: race_page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=10, message="race page WS not live")
        race_page.evaluate(
            """() => {
              const orig = window.fetch;
              window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input.url;
                const headers = (init && init.headers) || {};
                const company = headers["x-company-id"] || headers["X-Company-Id"];
                if (url === "/api/session" && company === "race-company-a" && (!init || !init.method || init.method === "GET")) {
                  await new Promise((resolve) => setTimeout(resolve, 700));
                }
                return orig(input, init);
              };
            }"""
        )

        def switch_company(cid: str) -> None:
            race_page.locator("#sa-active-company").first.click()
            item = race_page.locator(f'.sa-company-menu [data-company-id="{cid}"]').first
            item.wait_for(state="visible", timeout=5000)
            item.click()

        switch_company("race-company-a")
        race_page.wait_for_timeout(80)
        switch_company("race-company-b")
        _poll(
            lambda: race_page.locator("#sa-active-company").get_attribute("data-company-id"),
            lambda value: value == "race-company-b",
            timeout=10,
            message="fast company switch did not apply",
        )
        race_page.wait_for_timeout(1000)
        if race_page.locator("#sa-active-company").get_attribute("data-company-id") != "race-company-b":
            raise AssertionError("stale slower company response overwrote the latest active company")
        race_ctx.close()
        return "shell headers, aging text, SoD lastEditedBy, shortcut modal guard, Settings a11y/focus, closed Reports trigger, Alt+P report/invoice print, batch busy/double-submit and company-switch race"

    step("pre-v1.0.0 UI-overhaul remediation regressions", ui_review_remediation)

    def qbo_ux_geometry_and_drawers() -> str:
        page.set_viewport_size({"width": 1280, "height": 900})
        page.goto(UI_URL + "?skin=classic&layout=desktop&theme=nord", wait_until="load")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=20, message="app shell after desktop reset")
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=15, message="shell not live")

        # Toolbar utility cluster 32x32 hit targets + live theme/skin popover.
        sizes = page.evaluate(
            """() => [...document.querySelectorAll('.sa-header__end .sa-tool-btn')].map((el) => {
              const r = el.getBoundingClientRect();
              return { id: el.id, w: r.width, h: r.height };
            })"""
        )
        if len(sizes) < 4:
            raise AssertionError(f"toolbar utility cluster too small: {sizes}")
        bad_sizes = [row for row in sizes if abs(row["w"] - 32) > 1.5 or abs(row["h"] - 32) > 1.5]
        if bad_sizes:
            raise AssertionError(f"toolbar hit targets not uniform 32x32: {bad_sizes}")
        page.evaluate("() => { window.__saQboReload = 'stay'; }")
        page.locator("#sa-toolbar-theme").click()
        theme_panel = page.locator(".sa-theme-menu__panel")
        theme_panel.wait_for(state="visible", timeout=5000)
        if theme_panel.locator("[data-theme-choice]").count() != 7:
            raise AssertionError("theme popover missing 7 themes")
        if theme_panel.locator("[data-skin-choice]").count() != 4:
            raise AssertionError("theme popover missing 4 skins")
        theme_panel.locator('[data-theme-choice="dark"]').click()
        _poll(
            lambda: page.evaluate(
                "() => [document.documentElement.dataset.theme, document.getElementById('sure-theme-link')?.getAttribute('href'), window.__saQboReload].join('|')"
            ),
            lambda value: value == "dark|/themes/dark.css|stay",
            timeout=5,
            message="theme popover did not apply theme live",
        )
        if not theme_panel.is_visible():
            page.locator("#sa-toolbar-theme").click()
            theme_panel.wait_for(state="visible", timeout=5000)
        theme_panel.locator('[data-skin-choice="macos"]').click()
        _poll(
            lambda: page.evaluate(
                "() => [document.documentElement.dataset.skin, document.documentElement.dataset.navMode, document.getElementById('sure-skin-link')?.getAttribute('href'), window.__saQboReload].join('|')"
            ),
            lambda value: value == "macos|sidebar|/skins/macos.css|stay",
            timeout=5,
            message="skin popover did not apply macos live",
        )
        if theme_panel.locator('[data-theme-choice="dark"]').get_attribute("aria-current") != "true":
            raise AssertionError("theme popover aria-current did not update live")
        if theme_panel.locator('[data-skin-choice="macos"]').get_attribute("aria-current") != "true":
            raise AssertionError("skin popover aria-current did not update live")
        page.keyboard.press("Escape")
        _poll(
            lambda: page.locator(".sa-tool-menu[data-menu='theme']").get_attribute("data-open"),
            lambda value: value == "false",
            timeout=4,
            message="theme popover did not close on Escape",
        )
        # Quick New multi-column grid must survive skin specificity and fit tablet.
        page.goto(UI_URL + "?skin=classic&layout=desktop&theme=nord", wait_until="load")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=15, message="classic shell for quick-new check missing")
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=15, message="shell not live")
        page.locator("#sa-toolbar-new").click()
        quick_panel = page.locator(".sa-quick-new-panel")
        quick_panel.wait_for(state="visible", timeout=5000)
        quick_info = page.evaluate(
            """() => {
              const panel = document.querySelector('.sa-quick-new-panel');
              const cs = getComputedStyle(panel);
              const rect = panel.getBoundingClientRect();
              const cols = [...panel.querySelectorAll('.sa-quick-new__column')];
              const tops = cols.map((c) => Math.round(c.getBoundingClientRect().top));
              const counts = new Map();
              for (const top of tops) counts.set(top, (counts.get(top) || 0) + 1);
              return {
                display: cs.display,
                width: rect.width,
                left: rect.left,
                right: rect.right,
                vw: window.innerWidth,
                columns: cols.length,
                columnsPerRow: Math.max(0, ...counts.values()),
              };
            }"""
        )
        if (
            quick_info["display"] != "grid"
            or quick_info["width"] < 400
            or quick_info["columns"] < 4
            or quick_info["columnsPerRow"] < 2
            or quick_info["left"] < -1
            or quick_info["right"] > quick_info["vw"] + 1
        ):
            raise AssertionError(f"Quick New panel lost multi-column grid: {quick_info}")
        page.keyboard.press("Escape")
        _poll(
            lambda: page.locator(".sa-tool-menu[data-menu='quick-new']").get_attribute("data-open"),
            lambda value: value == "false",
            timeout=4,
            message="Quick New panel did not close on Escape",
        )
        page.goto(UI_URL + "?skin=classic&layout=tablet&theme=nord", wait_until="load")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=15, message="tablet shell for quick-new check missing")
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=15, message="shell not live")
        page.locator("#sa-toolbar-new").click()
        page.locator(".sa-quick-new-panel").wait_for(state="visible", timeout=5000)
        tablet_panel = page.evaluate(
            """() => {
              const panel = document.querySelector('.sa-quick-new-panel');
              const cs = getComputedStyle(panel);
              const r = panel.getBoundingClientRect();
              return { display: cs.display, left: r.left, right: r.right, vw: window.innerWidth };
            }"""
        )
        if tablet_panel["display"] != "grid" or tablet_panel["left"] < -1 or tablet_panel["right"] > tablet_panel["vw"] + 1:
            raise AssertionError(f"Quick New panel clipped on tablet: {tablet_panel}")
        page.keyboard.press("Escape")
        page.goto(UI_URL + "?skin=classic&layout=desktop&theme=nord", wait_until="load")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=15, message="desktop reset after quick-new check missing")
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=15, message="shell not live")

        def assert_sidebar_scroll(skin: str) -> None:
            page.goto(UI_URL + f"?skin={skin}&layout=desktop&theme=dark", wait_until="load")
            _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=15, message=f"{skin}: app shell missing")
            _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=15, message="shell not live")
            info = page.evaluate(
                """() => {
                  const nav = document.getElementById('sa-nav');
                  const cs = getComputedStyle(nav);
                  nav.scrollTop = nav.scrollHeight;
                  const items = [...nav.querySelectorAll('.sa-menu__item, .sa-nav__direct')].filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  });
                  const last = items[items.length - 1];
                  const nr = nav.getBoundingClientRect();
                  const lr = last.getBoundingClientRect();
                  return {
                    overflowY: cs.overflowY,
                    scrollHeight: nav.scrollHeight,
                    clientHeight: nav.clientHeight,
                    scrollTop: nav.scrollTop,
                    navTop: nr.top,
                    navBottom: nr.bottom,
                    lastTop: lr.top,
                    lastBottom: lr.bottom,
                    lastText: last.textContent || '',
                    mask: cs.maskImage || cs.webkitMaskImage || '',
                  };
                }"""
            )
            if info["overflowY"] != "auto":
                raise AssertionError(f"{skin}: sidebar is not vertically scrollable: {info}")
            if info["scrollTop"] <= 0 or info["scrollHeight"] <= info["clientHeight"]:
                raise AssertionError(f"{skin}: sidebar did not scroll to last item: {info}")
            if info["lastTop"] < info["navTop"] - 1 or info["lastBottom"] > info["navBottom"] - 8:
                raise AssertionError(f"{skin}: sidebar last item clipped or touches edge: {info}")
            if "gradient" not in info["mask"]:
                raise AssertionError(f"{skin}: sidebar mask fade missing: {info}")

        assert_sidebar_scroll("macos")
        assert_sidebar_scroll("windows")
        page.goto(UI_URL + "?skin=classic&layout=desktop&theme=nord", wait_until="load")
        _poll(lambda: page.locator("#sa-nav").count(), bool, timeout=15, message="classic reset shell missing")
        _poll(lambda: page.locator("#sa-connection-status").inner_text(), lambda text: text == "Live", timeout=15, message="shell not live")

        # Horizontal inline query bars + Register auto-load.
        for nav_label, wait_text, form_label in (
            ("Register", "Account Register", "Account register"),
            ("Journals", "Journals", "Journal filters"),
            ("Invoices", "Invoices", "Invoice filters"),
            ("Bills", "Bills", "Bill filters"),
        ):
            _click_nav(page, nav_label)
            _wait_body(page, wait_text)
            page.locator(f'form[aria-label="{form_label}"]').wait_for(state="visible", timeout=10000)
            bar_info = page.evaluate(
                """() => {
                  const bars = [...document.querySelectorAll('.sure-query-bar')].filter((el) => el.getBoundingClientRect().height > 0);
                  const bar = bars[0];
                  const inline = bar ? bar.querySelector('form.sure-form--inline') : null;
                  const title = inline ? inline.querySelector('.sure-form__title') : null;
                  return {
                    bars: bars.length,
                    height: bar ? bar.getBoundingClientRect().height : 0,
                    inline: Boolean(inline),
                    hiddenTitle: !title || getComputedStyle(title).display === 'none',
                  };
                }"""
            )
            if bar_info["bars"] < 1 or bar_info["height"] <= 0 or bar_info["height"] > 120:
                raise AssertionError(f"{nav_label}: query bar not compact horizontal (<=120px): {bar_info}")
            if not bar_info["inline"] or not bar_info["hiddenTitle"]:
                raise AssertionError(f"{nav_label}: inline query bar missing inline/hidden title contract: {bar_info}")
            if nav_label == "Register":
                _wait_body(page, "OPENING BALANCE")
                _wait_body(page, "CLOSING BALANCE")
                page.locator(".sure-money-bar__tile").first.wait_for(state="visible", timeout=8000)
                if page.locator(".sure-money-bar__tile").count() != 3:
                    raise AssertionError("Register money bar should render 3 balance tiles")
                _poll(
                    lambda: page.locator(".sa-table-wrap .sure-table__row").count(),
                    lambda count: count > 0,
                    timeout=10,
                    message="Register did not auto-load entries on open",
                )

        # Money bar filtering on Invoices and Bills.
        _click_nav(page, "Invoices")
        page.locator(".sure-money-bar__tile").first.wait_for(state="visible", timeout=8000)
        before_inv = page.locator(".sure-table__row").count()
        draft_tile = page.locator('.sure-money-bar__tile[data-money-bucket="draft"]').first
        draft_tile.click()
        _poll(lambda: draft_tile.get_attribute("aria-pressed"), lambda value: value == "true", timeout=4, message="invoice draft money tile did not activate")
        _poll(
            lambda: page.evaluate(
                "() => [...document.querySelectorAll('.sure-table__row [data-status]')].map((el) => el.getAttribute('data-status'))"
            ),
            lambda values: len(values) > 0 and all(value == "draft" for value in values),
            timeout=8,
            message="invoice draft money tile did not filter rows",
        )
        draft_tile.click()
        _poll(lambda: mode_tile_pressed(draft_tile, "false"), bool, timeout=4, message="invoice draft money tile did not toggle off")
        _poll(lambda: page.locator(".sure-table__row").count(), lambda count: count == before_inv, timeout=8, message="invoice money tile toggle-off did not restore rows")

        _click_nav(page, "Bills")
        page.locator(".sure-money-bar__tile").first.wait_for(state="visible", timeout=8000)
        bill_tiles = page.locator(".sure-money-bar__tile")
        chosen = None
        for index in range(bill_tiles.count()):
            meta = bill_tiles.nth(index).locator(".sure-money-bar__meta").inner_text()
            if not meta.strip().startswith("0 document"):
                chosen = bill_tiles.nth(index)
                break
        if chosen is None:
            raise AssertionError("no non-empty bill money-bar tile available")
        bucket = chosen.get_attribute("data-money-bucket")
        chosen.click()
        _poll(lambda: chosen.get_attribute("aria-pressed"), lambda value: value == "true", timeout=4, message="bill money tile did not activate")
        expected_statuses = {"draft": {"draft"}, "paid": {"paid"}, "open": {"posted", "approved"}, "overdue": {"posted", "approved"}}.get(bucket or "", {"draft", "posted", "approved", "paid", "voided"})
        _poll(
            lambda: page.evaluate(
                "() => [...document.querySelectorAll('.sure-table__row [data-status]')].map((el) => el.getAttribute('data-status'))"
            ),
            lambda values: len(values) > 0 and all(value in expected_statuses for value in values),
            timeout=8,
            message=f"bill money tile {bucket!r} did not filter rows",
        )
        chosen.click()
        _poll(lambda: mode_tile_pressed(chosen, "false"), bool, timeout=4, message="bill money tile did not toggle off")

        # Full-canvas journal sheet: live total + grid + footer, then discard.
        _click_nav(page, "Journals")
        _wait_body(page, "Journal composer")
        _open_form(page, "#sa-journal-new")
        sheet_info = page.evaluate(
            """() => {
              const sheet = document.querySelector('#sa-form-dialog .sure-sheet');
              if (!sheet) return null;
              return {
                header: Boolean(sheet.querySelector('.sure-sheet__header')),
                grid: Boolean(sheet.querySelector('.sure-sheet__grid')),
                totals: Boolean(sheet.querySelector('.sure-sheet__totals')),
                footer: Boolean(sheet.querySelector('.sure-sheet__footer')),
                close: Boolean(document.querySelector('#sa-form-dialog #sa-form-dialog-close')),
              };
            }"""
        )
        if not sheet_info or not all(sheet_info.values()):
            raise AssertionError(f"journal sheet anatomy incomplete: {sheet_info}")
        _fill_journal_lines(page, [("1010", "", "12.34", ""), ("4020", "", "", "12.34")])
        _poll(
            lambda: page.locator("#sa-sheet-total").inner_text().strip(),
            lambda value: value == "12.34",
            timeout=6,
            message="journal sheet live total did not update",
        )
        if not _no_horizontal_overflow(page):
            raise AssertionError("desktop journal sheet overflowed horizontally")
        _close_form_dialog(page, discard=True)

        # Drawer + sheet geometry and zero overflow on desktop/tablet/phone.
        def drawer_sheet_check(p, label: str) -> None:
            _click_nav(p, "Invoices")
            _wait_body(p, "E2E-INV-1")
            p.locator(".sure-table__row", has_text="E2E-INV-1").first.click()
            p.locator("#sa-doc-drawer").wait_for(state="visible", timeout=8000)
            if not _no_horizontal_overflow(p):
                raise AssertionError(f"{label}: invoice detail drawer overflowed horizontally")
            drawer_rect = p.evaluate(
                "() => { const d = document.querySelector('#sa-doc-drawer'); const r = d.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, vw: window.innerWidth }; }"
            )
            if drawer_rect["left"] < -1 or drawer_rect["right"] > drawer_rect["vw"] + 1:
                raise AssertionError(f"{label}: drawer outside viewport: {drawer_rect}")
            _close_drawer(p)
            _open_form(p, "#sa-doc-new")
            p.locator("#sa-form-dialog .sure-sheet").wait_for(state="visible", timeout=8000)
            if not p.locator("#sa-form-dialog .sure-sheet .sure-sheet__grid").count():
                raise AssertionError(f"{label}: invoice composer missing .sure-sheet__grid")
            if not _no_horizontal_overflow(p):
                raise AssertionError(f"{label}: invoice sheet composer overflowed horizontally")
            _close_form_dialog(p)

        drawer_sheet_check(page, "desktop-1280")

        # Accounts drawer on desktop.
        _click_nav(page, "Accounts")
        _wait_body(page, "Chart of accounts")
        page.locator(".sure-tree-table__row").first.click()
        page.locator("#sa-account-drawer").wait_for(state="visible", timeout=8000)
        if not _no_horizontal_overflow(page):
            raise AssertionError("desktop accounts drawer overflowed horizontally")
        _close_drawer(page)

        for width, height, label in ((768, 1024, "tablet-768"), (390, 844, "phone-390")):
            ctx = new_context(viewport={"width": width, "height": height})
            p = ctx.new_page()
            track(p, f"qbo-ux-{label}")
            _login(p, OWNER_EMAIL, OWNER_PASSWORD)
            drawer_sheet_check(p, label)
            ctx.close()

        page.set_viewport_size({"width": 1280, "height": 900})
        return "demo strip/toolbar/sidebar geometry, theme/skin popover, inline query bars, register auto-load, money-bar filters, live sheet totals and zero-overflow drawer/sheet across desktop/tablet/phone"

    def mode_tile_pressed(tile, expected: str) -> bool:
        return tile.get_attribute("aria-pressed") == expected

    step("QBO UX geometry, query bars, sheets and drawers", qbo_ux_geometry_and_drawers)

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
