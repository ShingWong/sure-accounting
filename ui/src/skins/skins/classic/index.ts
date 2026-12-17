// SPDX-License-Identifier: MIT
// Classic (default) — Sure Console: slim 44px top bar, top-left accounting
// dropdown menus, centered company chip, top-right monochrome toolbar and a
// clean full-width workspace capped at 1400px.
import type { SkinSpec } from "../../types.ts";

const layout = `
/* Classic console geometry: flat top bar, centered sheet, full-width tables. */
:root {
  --sa-header-h: 44px;
  --sa-content-max: 1400px;
  --sa-radius: 8px;
  --sa-sidebar-w: 0px;
}
.sa-shell { min-height: 100vh; }
.sa-main { width: 100%; max-width: 1400px; margin: 0 auto; }
`;

const componentOverrides = `
/* Classic top bar + dropdown accounting menus. */
html[data-nav-mode="dropdown"] .sa-header {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.35rem;
  min-height: 44px;
  padding: 0 0.85rem;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
html[data-nav-mode="dropdown"] .sa-brand { font-size: 0.92rem; letter-spacing: -0.01em; }
html[data-nav-mode="dropdown"] .sa-nav { display: flex; align-items: center; gap: 0.1rem; }
html[data-nav-mode="dropdown"] .sa-menu { position: relative; }
html[data-nav-mode="dropdown"] .sa-menu__trigger,
html[data-nav-mode="dropdown"] .sa-nav__direct {
  display: inline-flex; align-items: center; gap: 0.3rem;
  height: 2rem; padding: 0 0.55rem;
  border: 0; border-radius: 6px; background: transparent;
  color: var(--text); font: inherit; font-size: 0.82rem; cursor: pointer;
  white-space: nowrap;
}
html[data-nav-mode="dropdown"] .sa-menu__trigger:hover,
html[data-nav-mode="dropdown"] .sa-nav__direct:hover,
html[data-nav-mode="dropdown"] .sa-menu[data-open="true"] > .sa-menu__trigger,
html[data-nav-mode="dropdown"] .sa-nav__direct[aria-current="page"] {
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
html[data-nav-mode="dropdown"] .sa-menu__icon { display: none; }
html[data-nav-mode="dropdown"] .sa-menu__caret { font-size: 0.65rem; color: var(--muted); }
html[data-nav-mode="dropdown"] .sa-menu__panel {
  display: none;
  position: absolute; top: calc(100% + 0.35rem); left: 0;
  min-width: 14.5rem; padding: 0.35rem;
  flex-direction: column; gap: 0.05rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--sa-radius, 8px);
  box-shadow: 0 10px 28px color-mix(in srgb, var(--text) 16%, transparent);
  z-index: 120;
}
html[data-nav-mode="dropdown"] .sa-menu[data-open="true"] > .sa-menu__panel { display: flex; }
html[data-nav-mode="dropdown"] .sa-menu__panel--toolbar { left: auto; right: 0; }
html[data-nav-mode="dropdown"] .sa-menu__panel--wide { min-width: 16.5rem; }
.sa-menu__item {
  display: flex; align-items: center; gap: 0.5rem;
  width: 100%; text-align: left;
  padding: 0.42rem 0.55rem;
  border: 0; border-radius: 5px; background: transparent;
  color: var(--text); font: inherit; font-size: 0.82rem; cursor: pointer;
}
.sa-menu__item:hover, .sa-menu__item:focus-visible { background: color-mix(in srgb, var(--text) 8%, transparent); }
.sa-menu__item[aria-current="page"], .sa-menu__item.is-active { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--text); font-weight: 600; }
.sa-menu__divider, .sure-menu__divider {
  height: 1px; margin: 0.3rem 0.25rem; background: var(--border); border: 0;
}
.sa-toolbar__divider { width: 1px; height: 1.4rem; margin: 0 0.15rem; background: var(--border); }
.sa-tool-btn {
  width: 2rem; height: 2rem; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 6px; background: transparent; color: var(--text); cursor: pointer; position: relative;
}
.sa-tool-btn:hover, .sa-tool-btn:focus-visible, .sa-tool-btn[aria-expanded="true"] {
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
.sa-tool-btn svg { width: 18px; height: 18px; display: block; }
.sa-tool-btn .sure-menu__badge {
  position: absolute; top: -0.15rem; right: -0.15rem;
  min-width: 1rem; height: 1rem; padding: 0 0.22rem;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 999px; background: var(--accent); color: var(--on-accent);
  font-size: 0.62rem; font-weight: 700; line-height: 1;
}
.sa-company-chip {
  display: inline-flex; align-items: center; gap: 0.35rem;
  padding: 0.25rem 0.55rem; border: 1px solid var(--border); border-radius: 999px;
  background: var(--surface); color: var(--text); font: inherit; font-size: 0.8rem; cursor: pointer;
}
.sa-company-chip:hover { border-color: var(--accent); }
.sa-company-chip__caret { font-size: 0.62rem; color: var(--muted); }
.sa-company-menu {
  position: absolute; top: calc(100% + 0.35rem); left: 50%; transform: translateX(-50%);
  min-width: 15rem; padding: 0.35rem; display: flex; flex-direction: column; gap: 0.05rem;
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  box-shadow: 0 10px 28px color-mix(in srgb, var(--text) 16%, transparent); z-index: 140;
}
.sa-company-switcher { position: relative; }
.sa-connection-status {
  display: inline-flex; align-items: center; gap: 0.3rem;
  font-size: 0.72rem; color: var(--muted);
}
.sa-connection-status::before {
  content: ""; width: 0.45rem; height: 0.45rem; border-radius: 50%;
  background: var(--muted);
}
.sa-connection-status[data-status="connected"]::before { background: var(--success, var(--accent)); }
.sa-connection-status[data-status="connecting"]::before { background: var(--warning, var(--accent)); }
.sa-connection-status[data-status="disconnected"]::before { background: var(--error); }
.sa-section { border-radius: var(--sa-radius, 8px); }
.sa-main { padding: 1.15rem 1.25rem 2rem; }
`;

const tokens = `
/* Classic is token-neutral: it rides the active sure-ui theme palette. */
:root {
  --sa-radius: 8px;
}
`;

const dark = `
/* Classic dark keeps the flat 44px bar with a subtle top highlight. */
:root[data-theme="dark"] .sa-header {
  background: var(--surface);
  border-bottom-color: var(--border);
}
`;

const mobile = `
/* Classic phone/tablet fallbacks live in app.css; classic keeps compact bar. */
@media (max-width: 639px) {
  html[data-layout="auto"] .sa-main { padding: 0.75rem 0.75rem 5.5rem; }
}
`;

export const classicSkin: SkinSpec = {
  id: "classic",
  name: "Classic (Sure Console)",
  layout,
  componentOverrides,
  tokens,
  dark,
  mobile,
};
