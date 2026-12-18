# SPDX-License-Identifier: MIT
"""Reusable browser layout contract for standalone sure-document pages.

The accounting E2E suite renders report and invoice/bill documents as
self-contained HTML.  This module loads that HTML in Playwright and measures
the real layout in both screen and print media, returning a per-document
failure summary that can be asserted or saved as a JSON artifact.

Contract checked per sheet (screen + print media):
  * header/footer furniture never overlaps non-furniture content, and header
    never overlaps footer;
  * footer furniture is anchored in the sheet's bottom margin region;
  * unrelated content elements do not overlap;
  * content does not cross the sheet content box (screen) or declared paper
    page box (print);
  * table rows are not clipped by the sheet/body bounds;
  * non-table content is not vertically clipped by an overflow:hidden box.

Documented tolerances (CSS pixels, measured via getBoundingClientRect):
  * OVERLAP_EPSILON_PX = 1.5
      Overlap must exceed this in BOTH axes.  Adjacent lines/rows/columns
      whose boxes touch (or overlap by sub-pixel border rounding) are not
      overlaps.
  * BOUNDS_EPSILON_PX = 4.0
      The renderer's absolute pt geometry assumes the outer paper box, while
      CSS borders/padding can shift the measured content box by ~2px.  A
      real crossing is much larger than rounding.
  * ROW_EPSILON_PX = 3.0 and CLIP_EPSILON_PX = 2.0
      Sub-pixel line-height/border-collapse slack before a row is considered
      clipped.
  * ANCHOR_EPSILON_PX = 2.0
      Footer bottom must sit in the accepted bottom band:
        screen: [contentBox.bottom - 2px, innerBox.bottom + 2px]
        print:  [sheetTop + paperH - 2*margin - 2px, sheetTop + paperH + 2px]
      Print media is emulated at a desktop viewport, so paper height/margin
      are read from the renderer's --sure-sheet-h/--sure-sheet-margin vars
      (the @page rule uses the same values); horizontal print bounds use the
      same declared paper width.

False-positive guards:
  * watermark subtrees and header/footer subtrees are not content elements;
  * descendants of an inline SVG / .sure-document__graphic are one visual
    element, never separate overlapping content;
  * ancestor/descendant pairs are ignored;
  * cells in the same table row are ignored (border-collapse/same-row);
  * sibling inline spans in the same block are ignored;
  * horizontal table-cell text ellipsis (scrollWidth > clientWidth with
    overflow:hidden/nowrap) is reported as a WARNING, not a layout failure;
    only vertical clipping and row geometry crossing bounds fail.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.parse
from pathlib import Path
from typing import Any

from playwright.sync_api import sync_playwright

# Tolerances are embedded into the JS evaluator below as well; keep in sync.
OVERLAP_EPSILON_PX = 1.5
BOUNDS_EPSILON_PX = 4.0
ROW_EPSILON_PX = 3.0
CLIP_EPSILON_PX = 2.0
ANCHOR_EPSILON_PX = 2.0

FAILURE_CATEGORIES = (
    "furniture_header_overlap",
    "furniture_footer_overlap",
    "furniture_mutual_overlap",
    "footer_unanchored",
    "content_overlap",
    "bounds_crossing",
    "clipped_rows",
    "clipped_content",
)

# These are contract failures collected by Python around the HTML (shell/HTTP).
DOCUMENT_CATEGORIES = (
    "http_status",
    "http_headers",
    "shell_syntax",
    "shell_missing_expected_text",
    "shell_raw_css",
)

_INSPECT_JS = r"""
({ overlapEps, boundsEps, rowEps, clipEps, anchorEps }) => {
  const media = window.matchMedia("print").matches ? "print" : "screen";
  const round = (v) => Math.round(v * 10) / 10;
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  };
  const normRect = (r) => r && ({
    x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h),
    left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom),
  });
  const textOf = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
  const label = (el) => ({
    tag: el.tagName.toLowerCase(),
    cls: typeof el.className === "string" ? el.className : "",
    text: textOf(el).slice(0, 80),
  });
  const visible = (el, cs) => {
    if (!cs || cs.display === "none" || cs.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1;
  };
  const lengthToPx = (value, fallback) => {
    const raw = String(value || "").trim();
    const match = raw.match(/^(-?[0-9.]+)\s*(pt|px|in|mm|cm)?$/i);
    if (!match) return fallback;
    const n = Number(match[1]);
    const unit = (match[2] || "px").toLowerCase();
    if (!Number.isFinite(n)) return fallback;
    if (unit === "pt") return n * (96 / 72);
    if (unit === "in") return n * 96;
    if (unit === "mm") return n * (96 / 25.4);
    if (unit === "cm") return n * (96 / 2.54);
    return n;
  };
  const overlap = (a, b) => {
    const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return { x, y };
  };
  const sheets = [...document.querySelectorAll(".sure-document__sheet")];
  const out = {
    media,
    doc: {
      innerW: innerWidth,
      innerH: innerHeight,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      bodyTextHead: (document.body.innerText || "").slice(0, 300),
    },
    sheets: [],
  };

  for (const [si, sheet] of sheets.entries()) {
    const sr = rectOf(sheet);
    const cs = getComputedStyle(sheet);
    const bL = parseFloat(cs.borderLeftWidth) || 0;
    const bR = parseFloat(cs.borderRightWidth) || 0;
    const bT = parseFloat(cs.borderTopWidth) || 0;
    const bB = parseFloat(cs.borderBottomWidth) || 0;
    const pL = parseFloat(cs.paddingLeft) || 0;
    const pR = parseFloat(cs.paddingRight) || 0;
    const pT = parseFloat(cs.paddingTop) || 0;
    const pB = parseFloat(cs.paddingBottom) || 0;
    const innerBox = {
      left: sr.left + bL, top: sr.top + bT,
      right: sr.right - bR, bottom: sr.bottom - bB,
      width: sr.w - bL - bR, height: sr.h - bT - bB,
    };
    const contentBox = {
      left: innerBox.left + pL, top: innerBox.top + pT,
      right: innerBox.right - pR, bottom: innerBox.bottom - pB,
      width: innerBox.width - pL - pR, height: innerBox.height - pT - pB,
    };
    // Declared paper geometry from the renderer's inline CSS variables.
    const sheetWpx = lengthToPx(cs.getPropertyValue("--sure-sheet-w"), sr.w);
    const sheetHpx = lengthToPx(cs.getPropertyValue("--sure-sheet-h"), sr.h);
    const marginPx = lengthToPx(cs.getPropertyValue("--sure-sheet-margin"), 0);
    const pageBox = {
      left: sr.left, top: sr.top,
      right: sr.left + sheetWpx, bottom: sr.top + sheetHpx,
      width: sheetWpx, height: sheetHpx,
    };
    const bounds = media === "print" ? pageBox : contentBox;

    const issues = {};
    const addIssue = (category, sample) => {
      if (!issues[category]) issues[category] = { count: 0, samples: [] };
      issues[category].count += 1;
      if (issues[category].samples.length < 6) issues[category].samples.push(sample);
    };
    const warnings = {};
    const addWarning = (category, sample) => {
      if (!warnings[category]) warnings[category] = { count: 0, samples: [] };
      warnings[category].count += 1;
      if (warnings[category].samples.length < 4) warnings[category].samples.push(sample);
    };

    const header = sheet.querySelector(":scope > .sure-document__header");
    const footer = sheet.querySelector(":scope > .sure-document__footer");
    const furniture = [];
    for (const [kind, el] of [["header", header], ["footer", footer]]) {
      if (!el) continue;
      const elCs = getComputedStyle(el);
      if (!visible(el, elCs)) continue;
      const r = rectOf(el);
      furniture.push({ kind, el, r, text: textOf(el).slice(0, 100) });
    }
    const headerRect = furniture.find((f) => f.kind === "header")?.r || null;
    const footerRect = furniture.find((f) => f.kind === "footer")?.r || null;

    // Content elements: atomic visual content (own text, table cells,
    // graphics/images, svg roots) excluding furniture/watermark subtrees.
    const records = [];
    for (const el of sheet.querySelectorAll("*")) {
      if (el.closest(".sure-document__watermark")) continue;
      if (header && header.contains(el)) continue;
      if (footer && footer.contains(el)) continue;
      const elCs = getComputedStyle(el);
      if (!visible(el, elCs)) continue;
      const tag = el.tagName.toLowerCase();
      const graphic = el.classList.contains("sure-document__graphic");
      if (!graphic && el.closest(".sure-document__graphic")) continue;
      if (tag === "svg" && el.closest(".sure-document__graphic")) continue;
      const cell = el.closest("td,th");
      if (cell && cell !== el) continue;
      const isCell = el.matches("td,th");
      const isGraphic = graphic;
      const isSvgRoot = tag === "svg";
      const isImage = tag === "img";
      const hasOwnText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
      if (!(hasOwnText || isCell || isGraphic || isSvgRoot || isImage)) continue;
      const r = rectOf(el);
      const clippedX = elCs.overflowX === "hidden" && el.scrollWidth > el.clientWidth + 1;
      const clippedY = (elCs.overflowY === "hidden" || elCs.overflowY === "clip")
        && el.scrollHeight > el.clientHeight + clipEps;
      const tr = el.closest("tr");
      const table = el.closest("table");
      const blockParent = el.parentElement;
      const inlineLike = elCs.display === "inline" || tag === "span";
      records.push({
        el, r, tag, cell, tr, table, isCell, isGraphic, isSvgRoot, isImage,
        hasOwnText, clippedX, clippedY, blockParent, inlineLike,
        label: label(el),
      });
    }

    // Content/content overlaps.
    const isRelated = (a, b) => a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el);
    for (let i = 0; i < records.length; i += 1) {
      for (let j = i + 1; j < records.length; j += 1) {
        const a = records[i];
        const b = records[j];
        if (isRelated(a, b)) continue;
        if (a.isCell && b.isCell && a.tr && a.tr === b.tr) continue;
        if (a.inlineLike && b.inlineLike && a.blockParent && a.blockParent === b.blockParent) continue;
        const ov = overlap(a.r, b.r);
        if (ov.x > overlapEps && ov.y > overlapEps) {
          addIssue("content_overlap", {
            sheet: si,
            a: a.label,
            b: b.label,
            overlapX: round(ov.x),
            overlapY: round(ov.y),
          });
        }
      }
    }

    // Furniture/content overlaps.
    for (const item of furniture) {
      for (const rec of records) {
        if (isRelated({ el: item.el }, rec)) continue;
        const ov = overlap(item.r, rec.r);
        if (ov.x > overlapEps && ov.y > overlapEps) {
          addIssue(
            item.kind === "header" ? "furniture_header_overlap" : "furniture_footer_overlap",
            {
              sheet: si,
              furniture: item.kind,
              furnitureText: item.text.slice(0, 60),
              content: rec.label,
              overlapX: round(ov.x),
              overlapY: round(ov.y),
            },
          );
        }
      }
    }

    // Furniture/furniture overlap.
    if (headerRect && footerRect) {
      const ov = overlap(headerRect, footerRect);
      if (ov.x > overlapEps && ov.y > overlapEps) {
        addIssue("furniture_mutual_overlap", {
          sheet: si,
          overlapX: round(ov.x),
          overlapY: round(ov.y),
        });
      }
    }

    // Content bounds crossing.
    for (const rec of records) {
      if (
        rec.r.left < bounds.left - boundsEps
        || rec.r.right > bounds.right + boundsEps
        || rec.r.top < bounds.top - boundsEps
        || rec.r.bottom > bounds.bottom + boundsEps
      ) {
        addIssue("bounds_crossing", {
          sheet: si,
          element: rec.label,
          rect: {
            left: round(rec.r.left), right: round(rec.r.right),
            top: round(rec.r.top), bottom: round(rec.r.bottom),
          },
          bounds: {
            left: round(bounds.left), right: round(bounds.right),
            top: round(bounds.top), bottom: round(bounds.bottom),
          },
        });
      }
    }
    // Furniture bounds: screen uses the full inner (padding) box; print
    // horizontal width is viewport-driven under media emulation, so only its
    // vertical paper bounds are meaningful.
    for (const item of furniture) {
      const b = media === "print" ? pageBox : innerBox;
      const verticalOut = item.r.top < b.top - boundsEps || item.r.bottom > b.bottom + boundsEps;
      const horizontalOut = media !== "print"
        && (item.r.left < b.left - boundsEps || item.r.right > b.right + boundsEps);
      if (verticalOut || horizontalOut) {
        addIssue("bounds_crossing", {
          sheet: si,
          element: { tag: "div", cls: `sure-document__${item.kind}`, text: item.text.slice(0, 60) },
          rect: normRect(item.r),
          bounds: {
            left: round(b.left), right: round(b.right),
            top: round(b.top), bottom: round(b.bottom),
          },
        });
      }
    }

    // Footer anchoring.
    let footerInfo = null;
    if (footerRect) {
      let acceptedMin;
      let acceptedMax;
      if (media === "print") {
        acceptedMin = sr.top + sheetHpx - 2 * marginPx - anchorEps;
        acceptedMax = sr.top + sheetHpx + anchorEps;
      } else {
        acceptedMin = contentBox.bottom - anchorEps;
        acceptedMax = innerBox.bottom + anchorEps;
      }
      footerInfo = {
        top: round(footerRect.top),
        bottom: round(footerRect.bottom),
        sheetTop: round(sr.top),
        sheetBottom: round(sr.bottom),
        acceptedMin: round(acceptedMin),
        acceptedMax: round(acceptedMax),
        anchored: footerRect.bottom >= acceptedMin && footerRect.bottom <= acceptedMax
          && footerRect.top >= sr.top + sr.h * 0.4,
      };
      if (!footerInfo.anchored) {
        addIssue("footer_unanchored", {
          sheet: si,
          media,
          footerTop: footerInfo.top,
          footerBottom: footerInfo.bottom,
          acceptedMin: footerInfo.acceptedMin,
          acceptedMax: footerInfo.acceptedMax,
          sheetBottom: footerInfo.sheetBottom,
        });
      }
    }

    // Rows: geometry bounds + vertical clipping.
    const tbodyRows = [...sheet.querySelectorAll("tbody tr")];
    for (const [ri, tr] of tbodyRows.entries()) {
      const trRect = rectOf(tr);
      if (trRect.width < 1 || trRect.height < 1) continue;
      if (
        trRect.bottom > bounds.bottom + rowEps
        || trRect.top < bounds.top - rowEps
        || trRect.right > bounds.right + rowEps
        || trRect.left < bounds.left - rowEps
      ) {
        addIssue("clipped_rows", {
          sheet: si,
          row: ri,
          reason: "row_outside_bounds",
          rowRect: normRect(trRect),
          bounds: {
            left: round(bounds.left), right: round(bounds.right),
            top: round(bounds.top), bottom: round(bounds.bottom),
          },
          text: textOf(tr).slice(0, 80),
        });
      }
      for (const td of tr.querySelectorAll("td,th")) {
        const tdCs = getComputedStyle(td);
        if ((tdCs.overflowY === "hidden" || tdCs.overflowY === "clip")
          && td.scrollHeight > td.clientHeight + clipEps) {
          addIssue("clipped_rows", {
            sheet: si,
            row: ri,
            reason: "cell_vertical_overflow",
            cell: label(td),
            scrollHeight: td.scrollHeight,
            clientHeight: td.clientHeight,
          });
        }
      }
    }

    // Generic vertical clipping (non-table content).
    for (const rec of records) {
      if (rec.isCell || rec.clippedY === false) continue;
      if (rec.clippedY) {
        addIssue("clipped_content", {
          sheet: si,
          element: rec.label,
          scrollHeight: rec.el.scrollHeight,
          clientHeight: rec.el.clientHeight,
        });
      }
    }

    // Horizontal table-cell ellipsis: intentional compact table treatment,
    // tracked as a warning rather than a failure.  It must not be confused
    // with element-overlap or row clipping.
    const cellOverflow = [];
    for (const td of sheet.querySelectorAll("td,th")) {
      const tdCs = getComputedStyle(td);
      if (!visible(td, tdCs)) continue;
      if (td.scrollWidth > td.clientWidth + 1) {
        cellOverflow.push(label(td));
        addWarning("cell_text_overflow", {
          sheet: si,
          cell: label(td),
          scrollWidth: td.scrollWidth,
          clientWidth: td.clientWidth,
        });
      }
    }

    out.sheets.push({
      index: si,
      rect: normRect(sr),
      innerBox: {
        left: round(innerBox.left), top: round(innerBox.top),
        right: round(innerBox.right), bottom: round(innerBox.bottom),
        width: round(innerBox.width), height: round(innerBox.height),
      },
      contentBox: {
        left: round(contentBox.left), top: round(contentBox.top),
        right: round(contentBox.right), bottom: round(contentBox.bottom),
        width: round(contentBox.width), height: round(contentBox.height),
      },
      pageBox: {
        left: round(pageBox.left), top: round(pageBox.top),
        right: round(pageBox.right), bottom: round(pageBox.bottom),
        width: round(pageBox.width), height: round(pageBox.height),
      },
      header: headerRect ? normRect(headerRect) : null,
      footer: footerRect ? normRect(footerRect) : null,
      footerInfo,
      elementCount: records.length,
      rowCount: tbodyRows.length,
      cellTextOverflowCount: cellOverflow.length,
      issues,
      warnings,
    });
  }
  return out;
}
"""


def _parse_failure_summary(label: str, kind: str, screen: dict, print_result: dict) -> dict[str, Any]:
    """Merge screen/print measurements into one per-document failure summary."""
    counts: dict[str, int] = {}
    samples: dict[str, list[dict[str, Any]]] = {}
    warnings: dict[str, int] = {}
    warning_samples: dict[str, list[dict[str, Any]]] = {}
    media_summaries: dict[str, Any] = {}

    for media_name, measured in (("screen", screen), ("print", print_result)):
        per_media_counts: dict[str, int] = {}
        per_media_sheets = len(measured.get("sheets", []))
        for sheet in measured.get("sheets", []):
            for category, info in (sheet.get("issues") or {}).items():
                key = f"{media_name}:{category}"
                count = int(info.get("count", 0))
                if count:
                    counts[key] = counts.get(key, 0) + count
                    per_media_counts[category] = per_media_counts.get(category, 0) + count
                    bucket = samples.setdefault(key, [])
                    for sample in info.get("samples", []):
                        if len(bucket) < 6:
                            bucket.append(sample)
            for category, info in (sheet.get("warnings") or {}).items():
                key = f"{media_name}:{category}"
                count = int(info.get("count", 0))
                if count:
                    warnings[key] = warnings.get(key, 0) + count
                    bucket = warning_samples.setdefault(key, [])
                    for sample in info.get("samples", []):
                        if len(bucket) < 4:
                            bucket.append(sample)
        media_summaries[media_name] = {
            "sheets": per_media_sheets,
            "categories": per_media_counts,
            "sheetDetails": measured.get("sheets", []),
        }

    return {
        "name": label,
        "kind": kind,
        "status": "PASS" if not counts else "FAIL",
        "sheetCount": len(screen.get("sheets", [])),
        "counts": counts,
        "samples": samples,
        "warnings": warnings,
        "warningSamples": warning_samples,
        "media": media_summaries,
    }


def _add_python_issue(result: dict[str, Any], category: str, sample: dict[str, Any] | None = None) -> None:
    key = f"document:{category}"
    result["counts"][key] = result["counts"].get(key, 0) + 1
    bucket = result["samples"].setdefault(key, [])
    if sample is not None and len(bucket) < 6:
        bucket.append(sample)
    result["status"] = "FAIL"


def _check_shell(html: str, result: dict[str, Any], expected_texts: list[str] | None) -> None:
    low = html.lower()
    if not low.lstrip().startswith("<!doctype html>"):
        _add_python_issue(result, "shell_syntax", {"reason": "missing_doctype"})
    if "sure-document__sheet" not in html:
        _add_python_issue(result, "shell_syntax", {"reason": "missing_sheet_markup"})
    if "@page" not in html:
        _add_python_issue(result, "shell_syntax", {"reason": "missing_page_rule"})
    if '<meta charset="utf-8"' not in low:
        _add_python_issue(result, "shell_syntax", {"reason": "missing_charset_meta"})
    for forbidden in ("<script", "<link", "<img", "<iframe", "<object", "<embed", "<base"):
        if forbidden in low:
            _add_python_issue(result, "shell_syntax", {"reason": "forbidden_tag", "tag": forbidden})
    for text in expected_texts or []:
        if text not in html:
            _add_python_issue(result, "shell_missing_expected_text", {"missing": text})


def _check_raw_css_text(screen: dict[str, Any], result: dict[str, Any]) -> None:
    head = str((screen.get("doc") or {}).get("bodyTextHead") or "")
    if "@layer" in head or "--sure-" in head:
        _add_python_issue(result, "shell_raw_css", {"bodyHead": head[:160]})


def _check_http(
    result: dict[str, Any],
    status: int,
    headers: dict[str, str],
    *,
    expected_report_type: str | None = None,
) -> None:
    lower = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
    if status != 200:
        _add_python_issue(result, "http_status", {"status": status})
        return
    violations: list[str] = []
    content_type = lower.get("content-type", "").lower()
    if not content_type.startswith("text/html") or "charset=utf-8" not in content_type:
        violations.append(f"content-type={content_type!r}")
    if "no-store" not in lower.get("cache-control", "").lower():
        violations.append(f"cache-control={lower.get('cache-control')!r}")
    if lower.get("x-content-type-options") != "nosniff":
        violations.append(f"x-content-type-options={lower.get('x-content-type-options')!r}")
    if lower.get("x-frame-options") != "DENY":
        violations.append(f"x-frame-options={lower.get('x-frame-options')!r}")
    if lower.get("referrer-policy") != "no-referrer":
        violations.append(f"referrer-policy={lower.get('referrer-policy')!r}")
    if lower.get("cross-origin-opener-policy") != "same-origin":
        violations.append(f"cross-origin-opener-policy={lower.get('cross-origin-opener-policy')!r}")
    csp = lower.get("content-security-policy", "")
    if "default-src 'none'" not in csp or "frame-ancestors 'none'" not in csp:
        violations.append(f"content-security-policy={csp!r}")
    if "content-disposition" not in lower:
        violations.append("content-disposition missing")
    if expected_report_type is not None and lower.get("x-sure-report-type") != expected_report_type:
        violations.append(
            f"x-sure-report-type={lower.get('x-sure-report-type')!r} expected {expected_report_type!r}"
        )
    sheets = lower.get("x-sure-report-sheets", "")
    if not sheets.isdigit() or int(sheets) < 1:
        violations.append(f"x-sure-report-sheets={sheets!r}")
    guards = lower.get("x-sure-report-guards", "")
    if not guards.isdigit() or int(guards) < 1:
        violations.append(f"x-sure-report-guards={guards!r}")
    sha = lower.get("x-sure-report-sha256", "")
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        violations.append(f"x-sure-report-sha256={sha!r}")
    if violations:
        _add_python_issue(result, "http_headers", {"violations": violations})


def evaluate_media(page, media: str) -> dict[str, Any]:
    page.emulate_media(media=media)
    return page.evaluate(
        _INSPECT_JS,
        {
            "overlapEps": OVERLAP_EPSILON_PX,
            "boundsEps": BOUNDS_EPSILON_PX,
            "rowEps": ROW_EPSILON_PX,
            "clipEps": CLIP_EPSILON_PX,
            "anchorEps": ANCHOR_EPSILON_PX,
        },
    )


def audit_html(
    page,
    html: str,
    name: str,
    *,
    kind: str = "document",
    expected_texts: list[str] | None = None,
) -> dict[str, Any]:
    """Render standalone HTML on a Playwright page and return its failure summary."""
    page.set_content(html, wait_until="load")
    screen = evaluate_media(page, "screen")
    print_result = evaluate_media(page, "print")
    page.emulate_media(media="screen")
    result = _parse_failure_summary(name, kind, screen, print_result)
    _check_shell(html, result, expected_texts)
    _check_raw_css_text(screen, result)
    return result


def fetch_html(
    request_context,
    url: str,
    *,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], str]:
    response = request_context.get(url, headers=headers or {})
    body = response.text()
    return response.status, dict(response.headers), body


def audit_url(
    page,
    url: str,
    name: str,
    *,
    kind: str = "report",
    headers: dict[str, str] | None = None,
    expected_report_type: str | None = None,
    expected_texts: list[str] | None = None,
    expected_scope: tuple[str, str] | None = None,
) -> dict[str, Any]:
    """Fetch a standalone document URL and run the complete layout + header audit."""
    if expected_scope is not None:
        query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        company_ok = query.get("companyId") == [expected_scope[0]]
        book_ok = query.get("bookId") == [expected_scope[1]]
        if not (company_ok and book_ok):
            return {
                "name": name,
                "kind": kind,
                "status": "FAIL",
                "sheetCount": 0,
                "counts": {"document:scope_query": 1},
                "samples": {"document:scope_query": [{"url": url, "expected": list(expected_scope)}]},
                "warnings": {},
                "warningSamples": {},
                "media": {},
            }
    status, response_headers, html = fetch_html(page.context.request, url, headers=headers)
    if status != 200:
        result = {
            "name": name,
            "kind": kind,
            "status": "FAIL",
            "sheetCount": 0,
            "counts": {},
            "samples": {},
            "warnings": {},
            "warningSamples": {},
            "media": {},
        }
        _check_http(result, status, response_headers, expected_report_type=expected_report_type)
        _add_python_issue(result, "http_status", {"status": status, "url": url})
        return result
    result = audit_html(page, html, name, kind=kind, expected_texts=expected_texts)
    _check_http(result, status, response_headers, expected_report_type=expected_report_type)
    return result


def aggregate_summary(results: list[dict[str, Any]]) -> dict[str, Any]:
    totals: dict[str, int] = {}
    documents: dict[str, dict[str, Any]] = {}
    for item in results:
        counts = item.get("counts", {})
        for key, count in counts.items():
            totals[key] = totals.get(key, 0) + int(count)
        documents[item["name"]] = {
            "kind": item.get("kind"),
            "status": item.get("status"),
            "sheetCount": item.get("sheetCount", 0),
            "counts": counts,
            "warnings": item.get("warnings", {}),
            "samples": {
                key: value[:2] for key, value in (item.get("samples") or {}).items()
            },
        }
    return {"totals": totals, "documents": documents}


# ---------------------------------------------------------------------------
# Standalone read-only baseline runner
# ---------------------------------------------------------------------------


def _fetch_json(request_context, url: str, headers: dict[str, str]) -> Any:
    response = request_context.get(url, headers=headers)
    if response.status != 200:
        raise RuntimeError(f"GET {url} -> {response.status}: {response.text()[:200]}")
    return response.json()


def report_specs(budget_id: str | None = None) -> list[tuple[str, str, str]]:
    """Deterministic standalone report matrix: (label, reportType, extra query)."""
    specs: list[tuple[str, str, str]] = [
        ("trial-balance", "trial-balance", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31&asOf=2026-12-31&basis=adjusted"),
        ("trial-balance-comparative", "trial-balance", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31&asOf=2026-12-31&comparative=true"),
        ("balance-sheet", "balance-sheet", "currency=USD&asOf=2026-12-31"),
        ("balance-sheet-comparative", "balance-sheet", "currency=USD&asOf=2026-12-31&comparative=true"),
        ("income-statement", "income-statement", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31"),
        ("income-statement-comparative", "income-statement", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31&comparative=true"),
        ("cash-flow", "cash-flow", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31&asOf=2026-12-31"),
        ("journal-register", "journal-register", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31&asOf=2026-12-31"),
        ("gl-detail", "gl-detail", "currency=USD&fromDate=2026-01-01&toDate=2026-12-31&asOf=2026-12-31"),
        ("ar-aging", "ar-aging", "currency=USD&asOf=2026-12-31"),
        ("ap-aging", "ap-aging", "currency=USD&asOf=2026-12-31"),
        ("vendor-tax", "vendor-tax", "currency=USD&year=2026"),
    ]
    if budget_id:
        specs.append(
            (
                "budget-variance",
                "budget-variance",
                f"currency=USD&fromDate=2026-01-01&toDate=2026-12-31&budgetId={urllib.parse.quote(str(budget_id))}",
            )
        )
    return specs


def run_standalone(
    base_url: str,
    company_id: str,
    book_id: str,
    *,
    out_path: str | None = None,
    include_void: bool = False,
    only: str | None = None,
) -> dict[str, Any]:
    """Read-only baseline audit of all Example Company reports and documents.

    ``include_void`` only affects an auth-enabled throwaway e2e server; the
    live baseline runner leaves it false and remains strictly read-only.
    """
    root = base_url.rstrip("/")
    headers = {"x-company-id": company_id, "x-book-id": book_id}
    scope = f"companyId={urllib.parse.quote(company_id)}&bookId={urllib.parse.quote(book_id)}"
    generated_at = "2026-12-17"

    results: list[dict[str, Any]] = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        try:
            # Report variants: allow only reports that render successfully.
            available_reports = {
                row.get("type")
                for row in _fetch_json(context.request, f"{root}/api/reports?{scope}", headers)["data"]["reports"]
            }
            budgets_payload = _fetch_json(context.request, f"{root}/api/budgets?{scope}", headers)["data"]["budgets"]
            budget_id = budgets_payload[0]["id"] if budgets_payload else None

            for label, report_type, extra in report_specs(budget_id):
                if only and only not in label:
                    continue
                if report_type not in available_reports:
                    continue
                url = (
                    f"{root}/api/reports/{report_type}?{scope}&format=html"
                    f"&generatedAt={generated_at}&{extra}"
                )
                results.append(
                    audit_url(
                        page,
                        url,
                        f"report:{label}",
                        kind="report",
                        headers=headers,
                        expected_report_type=report_type,
                        expected_texts=["Example Company"],
                        expected_scope=(company_id, book_id),
                    )
                )

            inv_headers = headers
            invoice_rows = _fetch_json(
                context.request,
                f"{root}/api/invoices?docType=invoice&{scope}",
                inv_headers,
            )["data"]["invoices"]
            credit_rows = _fetch_json(
                context.request,
                f"{root}/api/invoices?docType=credit_note&{scope}",
                inv_headers,
            )["data"]["invoices"]
            bill_rows = _fetch_json(
                context.request,
                f"{root}/api/bills?docType=bill&{scope}",
                inv_headers,
            )["data"]["invoices"]
            bill_credit_rows = _fetch_json(
                context.request,
                f"{root}/api/bills?docType=bill_credit&{scope}",
                inv_headers,
            )["data"]["invoices"]

            doc_targets: list[tuple[str, str, str]] = []
            for row in invoice_rows + credit_rows:
                doc_targets.append(("invoice", "/api/invoices", row))
            for row in bill_rows + bill_credit_rows:
                doc_targets.append(("bill", "/api/bills", row))
            for kind, endpoint, row in doc_targets:
                label = f"{kind}:{row.get('number') or row.get('id')}"
                if only and only not in label:
                    continue
                url = (
                    f"{root}{endpoint}/{urllib.parse.quote(str(row['id']))}/document"
                    f"?format=html&{scope}&generatedAt={generated_at}"
                )
                expected = [str(row.get("number") or "")]
                results.append(
                    audit_url(
                        page,
                        url,
                        label,
                        kind=kind,
                        headers=headers,
                        expected_report_type="invoice",
                        expected_texts=expected,
                        expected_scope=None if only else (company_id, book_id),
                    )
                )
        finally:
            context.close()
            browser.close()

    summary = aggregate_summary(results)
    summary["results"] = results
    if out_path:
        Path(out_path).write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


def print_report(summary: dict[str, Any]) -> None:
    print("layout contract baseline")
    print(f"  documents audited: {len(summary['documents'])}")
    failed = [name for name, doc in summary["documents"].items() if doc.get("status") == "FAIL"]
    print(f"  documents failed:  {len(failed)}/{len(summary['documents'])}")
    print("  totals by category:")
    for key, count in sorted(summary["totals"].items()):
        print(f"    {key}: {count}")
    reports = {k: v for k, v in summary["documents"].items() if v.get("kind") == "report"}
    docs = {k: v for k, v in summary["documents"].items() if v.get("kind") != "report"}
    for heading, group in (("reports", reports), ("documents", docs)):
        print(f"\n  {heading}:")
        for name, info in group.items():
            counts = ", ".join(f"{k}={v}" for k, v in sorted(info["counts"].items()))
            warn = ", ".join(f"{k}={v}" for k, v in sorted((info.get("warnings") or {}).items()))
            line = f"    {info['status']:4} {name} ({info['sheetCount']} sheets)"
            if counts:
                line += f" [{counts}]"
            if warn:
                line += f" warnings: {warn}"
            print(line)
        print(f"\n  {heading} representative samples:")
        shown = 0
        for name, info in group.items():
            for category, samples in (info.get("samples") or {}).items():
                if samples and shown < 12:
                    print(f"    {name} {category}: {json.dumps(samples[0])[:360]}")
                    shown += 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Audit standalone sure-document HTML layout contract")
    parser.add_argument("--base", default="http://127.0.0.1:8790")
    parser.add_argument("--company", default="example-company")
    parser.add_argument("--book", default="demo-book-example-company")
    parser.add_argument("--out", default="/tmp/opencode/layout-audit.json")
    parser.add_argument("--only", default=None, help="Substring filter for document label (debug)")
    args = parser.parse_args(argv)
    summary = run_standalone(
        args.base,
        args.company,
        args.book,
        out_path=args.out,
        only=args.only,
    )
    print_report(summary)
    failed = any(doc.get("status") != "PASS" for doc in summary["documents"].values())
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
