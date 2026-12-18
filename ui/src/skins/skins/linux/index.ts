// SPDX-License-Identifier: MIT
// Linux — Adwaita: flat GTK headerbar, calm 1px borders, compact high-density
// accounting tables, crisp monospace tabular numbers and keyboard focus rings.
import type { SkinSpec } from "../../types.ts";

const layout = `
:root {
  --sa-header-h: 42px;
  --sa-content-max: 1440px;
  --sa-radius: 6px;
  --sa-sidebar-w: 0px;
}
.sa-shell { min-height: 100vh; }
.sa-main { width: 100%; max-width: 1440px; margin: 0 auto; padding: 0.9rem 1rem 2rem; gap: 0.9rem; }
.sa-screen { gap: 0.9rem; }
.sa-section { border-radius: 6px; padding: 0.8rem; gap: 0.55rem; box-shadow: none; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav { scrollbar-gutter: auto; }
`;

const componentOverrides = `
/* Linux Adwaita flat headerbar and dense tables. */
html[data-nav-mode="dropdown"] .sa-header {
  display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto; align-items: center; gap: 0.35rem;
  min-height: 42px; padding: 0 0.75rem; background: var(--surface);
  border-bottom: 1px solid var(--border); box-shadow: none;
}
html[data-nav-mode="dropdown"] .sa-brand { font-size: 0.86rem; font-weight: 700; }
html[data-nav-mode="dropdown"] .sa-nav { display: flex; align-items: center; gap: 0.1rem; }
html[data-nav-mode="dropdown"] .sa-menu { position: relative; }
html[data-nav-mode="dropdown"] .sa-menu__trigger,
html[data-nav-mode="dropdown"] .sa-nav__direct {
  display: inline-flex; align-items: center; gap: 0.25rem; height: 1.9rem; padding: 0 0.5rem;
  border: 1px solid transparent; border-radius: 6px; background: transparent;
  color: var(--text); font: inherit; font-size: 0.8rem; cursor: pointer; white-space: nowrap;
}
html[data-nav-mode="dropdown"] .sa-menu__trigger:hover,
html[data-nav-mode="dropdown"] .sa-nav__direct:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
html[data-nav-mode="dropdown"] .sa-menu[data-open="true"] > .sa-menu__trigger,
html[data-nav-mode="dropdown"] .sa-nav__direct[aria-current="page"] {
  background: color-mix(in srgb, var(--text) 10%, transparent);
  border-color: color-mix(in srgb, var(--border) 85%, transparent);
}
html[data-nav-mode="dropdown"] .sa-menu__icon { display: none; }
html[data-nav-mode="dropdown"] .sa-menu__caret { font-size: 0.6rem; color: var(--muted); }
html[data-nav-mode="dropdown"] .sa-menu__panel {
  display: none; position: absolute; top: calc(100% + 0.3rem); left: 0; min-width: 14rem; padding: 0.3rem;
  flex-direction: column; gap: 0.04rem; background: var(--surface); border: 1px solid var(--border);
  border-radius: 6px; box-shadow: 0 6px 18px color-mix(in srgb, var(--sa-scrim, var(--text)) 14%, transparent); z-index: 120;
}
html[data-nav-mode="dropdown"] .sa-menu[data-open="true"] > .sa-menu__panel { display: flex; }
html[data-nav-mode="dropdown"] .sa-menu__panel--toolbar { left: auto; right: 0; }
.sa-menu__item {
  display: flex; align-items: center; gap: 0.45rem; width: 100%; text-align: left;
  padding: 0.36rem 0.5rem; border: 0; border-radius: 4px; background: transparent;
  color: var(--text); font: inherit; font-size: 0.8rem; cursor: pointer;
}
.sa-menu__item:hover, .sa-menu__item:focus-visible { background: color-mix(in srgb, var(--text) 8%, transparent); }
.sa-menu__item[aria-current="page"], .sa-menu__item.is-active {
  background: color-mix(in srgb, var(--accent) 15%, transparent); font-weight: 600;
}
.sure-menu__divider { height: 1px; margin: 0.28rem 0.2rem; background: var(--border); border: 0; }
.sa-toolbar__divider { width: 1px; height: 16px; margin: 0 0.3rem; background: var(--border); opacity: 0.75; }
.sa-tool-btn {
  width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--text); cursor: pointer; position: relative;
}
.sa-tool-btn:hover, .sa-tool-btn:focus-visible, .sa-tool-btn[aria-expanded="true"] {
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
.sa-tool-btn svg { width: 17px; height: 17px; display: block; }
.sa-tool-btn .sure-menu__badge {
  position: absolute; top: 1px; right: 1px; min-width: 0.9rem; height: 0.9rem; padding: 0 0.2rem;
  display: inline-flex; align-items: center; justify-content: center; border-radius: 999px;
  background: var(--accent); color: var(--on-accent); font-size: 0.58rem; font-weight: 700; line-height: 1;
}
.sa-company-chip {
  display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.2rem 0.5rem;
  border: 1px solid var(--border); border-radius: 6px; background: var(--surface);
  color: var(--text); font: inherit; font-size: 0.78rem; cursor: pointer;
}
.sa-company-menu {
  position: absolute; top: calc(100% + 0.3rem); left: 50%; transform: translateX(-50%);
  min-width: 14.5rem; padding: 0.3rem; display: flex; flex-direction: column; gap: 0.04rem;
  background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
  box-shadow: 0 6px 18px color-mix(in srgb, var(--sa-scrim, var(--text)) 14%, transparent); z-index: 140;
}
.sa-company-switcher { position: relative; }
.sa-connection-status { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.7rem; color: var(--muted); }
.sa-connection-status::before { content: ""; width: 0.42rem; height: 0.42rem; border-radius: 50%; background: var(--muted); }
.sa-connection-status[data-status="connected"]::before { background: var(--success, var(--accent)); }
.sa-connection-status[data-status="connecting"]::before { background: var(--warning, var(--accent)); }
.sa-connection-status[data-status="disconnected"]::before { background: var(--error); }
/* High-density accounting tables, crisp tabular numerals and focus rings. */
.sure-table__cell, .sure-tree-table__cell { padding-top: 0.32rem; padding-bottom: 0.32rem; font-size: 0.82rem; }
.sure-table__header, .sure-tree-table__header { padding-top: 0.36rem; padding-bottom: 0.36rem; font-size: 0.72rem; }
.sure-num, .sa-money, .sure-table__cell[data-numeric="true"] {
  font-family: var(--font-mono, ui-monospace, "Cascadia Mono", "DejaVu Sans Mono", monospace);
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
}
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
html[data-nav-mode="sidebar"] .sa-shell {
  display: grid; grid-template-columns: var(--sa-sidebar-w, 220px) minmax(0, 1fr) auto;
  grid-template-rows: var(--sa-header-h, 48px) auto minmax(0, 1fr);
  grid-template-areas: "brand top actions" "banner banner banner" "nav main main"; min-height: 100vh;
}
html[data-nav-mode="sidebar"] .sa-header { display: contents; }
html[data-nav-mode="sidebar"] .sa-header__brand { grid-area: brand; display: flex; align-items: center; gap: 0.4rem; padding: 0 0.75rem; border-bottom: 1px solid var(--border); }
html[data-nav-mode="sidebar"] .sa-header__center { grid-area: top; justify-self: center; align-self: center; margin-left: 0; min-width: 0; max-width: 100%; display: flex; gap: 0.55rem; align-items: center; }
html[data-nav-mode="sidebar"] .sa-header__end { grid-area: actions; justify-self: end; align-self: center; display: flex; gap: 0.25rem; padding-right: 0.75rem; }
html[data-nav-mode="sidebar"] .sa-header::after { content: ""; grid-column: 2 / -1; grid-row: 1; align-self: stretch; z-index: -1; background: var(--surface); border-bottom: 1px solid var(--border); }
html[data-nav-mode="sidebar"] .sa-banner-stack { grid-area: banner; }
html[data-nav-mode="sidebar"] .sa-nav {
  grid-area: nav;
  position: sticky;
  top: var(--sa-header-h, 48px);
  align-self: start;
  height: calc(100vh - var(--sa-header-h, 48px));
  max-height: calc(100vh - var(--sa-header-h, 48px));
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 0.55rem 0.5rem 1.75rem;
  mask-image: linear-gradient(to bottom, var(--text) 0%, var(--text) calc(100% - 18px), transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, var(--text) 0%, var(--text) calc(100% - 18px), transparent 100%);
  display: flex; flex-direction: column; gap: 0.15rem;
  background: var(--surface);
  border-right: 1px solid var(--border);
  min-width: 0;
}
html[data-nav-mode="sidebar"] .sa-main { grid-area: main; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu { display: flex; flex-direction: column; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__trigger { display: flex; align-items: center; gap: 0.4rem; width: 100%; padding: 0.35rem 0.5rem; border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 0.7rem; font-weight: 600; text-transform: uppercase; cursor: pointer; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__panel { display: flex; flex-direction: column; gap: 0.04rem; padding: 0.04rem 0 0.3rem; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu[data-collapsed="true"] > .sa-menu__panel { display: none; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item, html[data-nav-mode="sidebar"] .sa-nav__direct { display: flex; align-items: center; gap: 0.45rem; width: 100%; padding: 0.34rem 0.5rem; border: 0; border-radius: 4px; background: transparent; color: var(--text); font: inherit; font-size: 0.8rem; cursor: pointer; text-align: left; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item:hover, html[data-nav-mode="sidebar"] .sa-nav__direct:hover { background: color-mix(in srgb, var(--text) 8%, transparent); }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item[aria-current="page"], html[data-nav-mode="sidebar"] .sa-nav__direct[aria-current="page"] { background: color-mix(in srgb, var(--accent) 15%, transparent); font-weight: 600; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__caret { display: none; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__icon { display: none; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__label,
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav-label { display: none; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__icon { display: inline-flex; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-sidebar-toggle { display: inline-flex; }

html[data-nav-mode="sidebar"] .sa-nav .sa-menu + .sa-menu { margin-top: 0.6rem; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__trigger {
  padding: 0.25rem 0.55rem 0.15rem;
  font-size: 0.66rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: color-mix(in srgb, var(--muted) 75%, transparent);
}
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item,
html[data-nav-mode="sidebar"] .sa-nav__direct {
  padding: 0.3rem 0.55rem;
  line-height: 1.3;
}
`;

const tokens = `
/* Linux Adwaita typography and compact session sizing. Accessibility themes
   (vision-atkinson / vision-system) keep their font stacks. */
:root:not([data-theme="vision-atkinson"]):not([data-theme="vision-system"]) {
  --font-body: Cantarell, "Noto Sans", "Liberation Sans", system-ui, sans-serif;
  --font-mono: "Cascadia Mono", "DejaVu Sans Mono", ui-monospace, monospace;
}
:root {
  --sa-radius: 6px;
}
`;

const dark = `
:root[data-theme="dark"] .sa-section,
:root[data-theme="dracula"] .sa-section { background: var(--surface); border-color: var(--border); }
`;

const mobile = `
@media (max-width: 639px) {
  html[data-layout="auto"] .sa-main { padding: 0.65rem 0.65rem 5.5rem; }
  .sure-table__cell, .sure-tree-table__cell { padding-top: 0.3rem; padding-bottom: 0.3rem; }
}
`;

export const linuxSkin: SkinSpec = {
  id: "linux",
  name: "Linux",
  layout,
  componentOverrides,
  tokens,
  dark,
  mobile,
};
