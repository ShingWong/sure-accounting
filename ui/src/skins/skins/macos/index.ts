// SPDX-License-Identifier: MIT
// macOS — System/SF Pro styling, translucent vibrancy top toolbar and a
// collapsible left navigation sidebar (220px expanded / 52px icon rail),
// rounded sheet dialogs and comfortable row spacing.
import type { SkinSpec } from "../../types.ts";

const layout = `
:root {
  --sa-header-h: 48px;
  --sa-content-max: 1280px;
  --sa-radius: 12px;
  --sa-sidebar-w: 220px;
  --sa-font-system: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
}
html[data-sidebar="collapsed"] { --sa-sidebar-w: 52px; }
.sa-shell { min-height: 100vh; }
.sa-main { width: 100%; max-width: 1280px; margin: 0 auto; padding: 1.1rem 1.35rem 2.25rem; }
.sa-section { border-radius: 12px; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav { scrollbar-gutter: auto; }
`;

const componentOverrides = `
/* macOS vibrancy toolbar + collapsible left sidebar. */
html[data-nav-mode="sidebar"] .sa-shell {
  display: grid;
  grid-template-columns: var(--sa-sidebar-w, 220px) minmax(0, 1fr) auto;
  grid-template-rows: var(--sa-header-h, 48px) auto minmax(0, 1fr);
  grid-template-areas: "brand top actions" "banner banner banner" "nav main main";
  min-height: 100vh;
}
html[data-nav-mode="sidebar"] .sa-header { display: contents; }
html[data-nav-mode="sidebar"] .sa-header__brand {
  grid-area: brand;
  display: flex; align-items: center; gap: 0.4rem;
  padding: 0 0.75rem; min-width: 0;
  background: color-mix(in srgb, var(--surface) 78%, transparent);
  backdrop-filter: blur(18px) saturate(160%);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  border-bottom: 1px solid var(--border);
}
html[data-nav-mode="sidebar"] .sa-brand { font-size: 0.86rem; font-weight: 700; letter-spacing: -0.02em; }
html[data-nav-mode="sidebar"] .sa-header__center {
  grid-area: top; justify-self: center; align-self: center; margin-left: 0; min-width: 0; max-width: 100%;
  display: flex; align-items: center; gap: 0.55rem;
}
html[data-nav-mode="sidebar"] .sa-header__end {
  grid-area: actions; justify-self: end; align-self: center;
  display: flex; align-items: center; gap: 0.25rem; padding-right: 0.75rem;
}
html[data-nav-mode="sidebar"] .sa-header::after {
  content: ""; grid-column: 2 / -1; grid-row: 1; pointer-events: none;
  background: color-mix(in srgb, var(--surface) 80%, transparent);
  backdrop-filter: blur(18px) saturate(160%);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  border-bottom: 1px solid var(--border);
  grid-row: 1; align-self: stretch; z-index: -1;
}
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
  background: color-mix(in srgb, var(--surface) 86%, transparent);
  border-right: 1px solid var(--border);
  min-width: 0;
}
html[data-nav-mode="sidebar"] .sa-main { grid-area: main; }
html[data-nav-mode="sidebar"] .sa-sidebar-toggle { display: inline-flex; }
html[data-nav-mode="sidebar"] .sa-brand { display: none; }
html[data-sidebar="expanded"][data-nav-mode="sidebar"] .sa-brand { display: block; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu { display: flex; flex-direction: column; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__trigger {
  display: flex; align-items: center; gap: 0.5rem;
  width: 100%; padding: 0.4rem 0.5rem;
  border: 0; border-radius: 8px; background: transparent;
  color: var(--muted); font: inherit; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.02em;
  text-transform: uppercase; cursor: pointer; text-align: left;
}
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__trigger:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__caret { display: none; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__panel {
  display: flex; flex-direction: column; gap: 0.05rem; padding: 0.05rem 0 0.35rem;
}
html[data-nav-mode="sidebar"] .sa-nav .sa-menu[data-collapsed="true"] > .sa-menu__panel { display: none; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item,
html[data-nav-mode="sidebar"] .sa-nav__direct {
  display: flex; align-items: center; gap: 0.5rem;
  width: 100%; padding: 0.38rem 0.55rem;
  border: 0; border-radius: 7px; background: transparent;
  color: var(--text); font: inherit; font-size: 0.82rem; cursor: pointer; text-align: left;
}
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item:hover,
html[data-nav-mode="sidebar"] .sa-nav__direct:hover { background: color-mix(in srgb, var(--text) 8%, transparent); }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__item[aria-current="page"],
html[data-nav-mode="sidebar"] .sa-nav__direct[aria-current="page"] {
  background: color-mix(in srgb, var(--accent) 16%, transparent); font-weight: 600;
}
html[data-nav-mode="sidebar"] .sa-nav__direct { font-weight: 600; }
html[data-nav-mode="sidebar"] .sa-nav .sa-menu__icon { display: none; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__trigger,
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__item,
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav__direct {
  justify-content: center;
}
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__label,
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav__direct .sa-nav-label,
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__item .sa-nav-label { display: none; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu__icon { display: inline-flex; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav .sa-menu[data-collapsed="true"] > .sa-menu__panel { display: none; }
html[data-sidebar="collapsed"][data-nav-mode="sidebar"] .sa-nav { padding-inline: 0.35rem; }
html[data-nav-mode="sidebar"] .sa-company-chip {
  display: inline-flex; align-items: center; gap: 0.35rem;
  padding: 0.22rem 0.6rem; border: 1px solid var(--border); border-radius: 999px;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  color: var(--text); font: inherit; font-size: 0.8rem; cursor: pointer;
}
html[data-nav-mode="sidebar"] .sa-company-menu {
  position: absolute; top: calc(100% + 0.35rem); left: 50%; transform: translateX(-50%);
  min-width: 15rem; padding: 0.35rem; display: flex; flex-direction: column; gap: 0.05rem;
  background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
  box-shadow: 0 12px 32px color-mix(in srgb, var(--sa-scrim, var(--text)) 18%, transparent); z-index: 140;
}
.sa-company-switcher { position: relative; }
.sa-connection-status { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.72rem; color: var(--muted); }
.sa-connection-status::before { content: ""; width: 0.45rem; height: 0.45rem; border-radius: 50%; background: var(--muted); }
.sa-connection-status[data-status="connected"]::before { background: var(--success, var(--accent)); }
.sa-connection-status[data-status="connecting"]::before { background: var(--warning, var(--accent)); }
.sa-connection-status[data-status="disconnected"]::before { background: var(--error); }
.sa-toolbar__divider { width: 1px; height: 16px; margin: 0 0.3rem; background: var(--border); opacity: 0.75; }
.sa-tool-btn {
  width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 7px; background: transparent; color: var(--text); cursor: pointer; position: relative;
}
.sa-tool-btn:hover, .sa-tool-btn:focus-visible, .sa-tool-btn[aria-expanded="true"] { background: color-mix(in srgb, var(--text) 9%, transparent); }
.sa-tool-btn svg { width: 17px; height: 17px; display: block; }
.sa-tool-btn .sure-menu__badge {
  position: absolute; top: 1px; right: 1px; min-width: 0.9rem; height: 0.9rem; padding: 0 0.2rem;
  display: inline-flex; align-items: center; justify-content: center; border-radius: 999px;
  background: var(--accent); color: var(--on-accent); font-size: 0.58rem; font-weight: 700; line-height: 1;
}
.sa-menu__item { font-size: 0.82rem; }
.sure-menu__divider { height: 1px; margin: 0.3rem 0.25rem; background: var(--border); border: 0; }
html[data-nav-mode="dropdown"] .sa-menu__panel {
  display: none; position: absolute; top: calc(100% + 0.35rem); left: 0; min-width: 14.5rem; padding: 0.35rem;
  flex-direction: column; gap: 0.05rem; background: var(--surface); border: 1px solid var(--border);
  border-radius: 10px; box-shadow: 0 12px 32px color-mix(in srgb, var(--sa-scrim, var(--text)) 18%, transparent); z-index: 120;
}
html[data-nav-mode="dropdown"] .sa-menu[data-open="true"] > .sa-menu__panel { display: flex; }
html[data-nav-mode="dropdown"] .sa-menu__panel--toolbar { left: auto; right: 0; }
html[data-nav-mode="dropdown"] .sa-menu { position: relative; }
html[data-nav-mode="dropdown"] .sa-menu__trigger, html[data-nav-mode="dropdown"] .sa-nav__direct {
  display: inline-flex; align-items: center; gap: 0.3rem; height: 2rem; padding: 0 0.55rem;
  border: 0; border-radius: 7px; background: transparent; color: var(--text); font: inherit; font-size: 0.82rem; cursor: pointer;
}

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
/* macOS typography and soft rounded geometry; colours remain sure-ui tokens.
   Accessibility themes (vision-atkinson / vision-system) keep their font stack. */
:root:not([data-theme="vision-atkinson"]):not([data-theme="vision-system"]) {
  --font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
}
:root {
  --sa-radius: 12px;
  --sa-shadow: 0 10px 30px color-mix(in srgb, var(--sa-scrim, var(--text)) 14%, transparent);
}
`;

const dark = `
:root[data-theme="dark"] .sa-section,
:root[data-theme="dracula"] .sa-section {
  border-color: color-mix(in srgb, var(--border) 80%, transparent);
  box-shadow: 0 1px 0 color-mix(in srgb, var(--sa-scrim, var(--text)) 6%, transparent);
}
`;

const mobile = `
/* macOS tablet drawer and phone slide-up sheets. */
html[data-device="phone"] dialog.sure-dialog,
html[data-device="phone"] .sa-sheet { border-radius: 16px 16px 0 0; }
@media (max-width: 639px) {
  html[data-layout="auto"] .sa-section { border-radius: 12px; }
  html[data-layout="auto"] .sa-main { padding: 0.75rem 0.75rem 5.75rem; }
}
`;

export const macosSkin: SkinSpec = {
  id: "macos",
  name: "macOS",
  layout,
  componentOverrides,
  tokens,
  dark,
  mobile,
};
