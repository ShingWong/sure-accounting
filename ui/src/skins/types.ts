// SPDX-License-Identifier: MIT
// Platform Skin contract for sure-accounting's three presentation axes
// (Skin × Layout × Theme). Skins own only consumer/unlayered CSS: layout
// geometry, shell chrome over sure-accounting's own .sa-* classes, token
// overrides and responsive rules. Component CSS lives in the layered
// sure-ui theme stylesheet and never varies by skin.

export interface SkinSpec {
  /** Stable id used in the picker and `?skin=` query param. */
  id: string;
  /** Human-readable name, e.g. "Classic (Sure Console)". */
  name: string;
  /** Unlayered app-grid/region CSS for this skin (consumer CSS wins). */
  layout: string;
  /**
   * Unlayered structural chrome over the shell's own `.sa-*` classes: top
   * bar, menus, sidebar rail, toolbar, sheets and dialogs. Colour flows from
   * sure-ui tokens (`var(--surface)`, `var(--text)`, …).
   */
  componentOverrides: string;
  /** Unlayered `:root` token overrides for geometry/typography (light). */
  tokens: string;
  /** Dark-mode token/chrome tweaks scoped to `:root[data-theme="dark"]`. */
  dark: string;
  /** Unlayered phone/tablet breakpoint CSS. */
  mobile: string;
}

/** A registry entry binding the skin spec to the shared sure-ui theme. */
export interface Skin extends SkinSpec {
  /** Default sure-ui theme used when composing in tests/build fixtures. */
  theme: string;
  /** sure-ui component families used for the base layered theme. */
  components: readonly string[];
}

/** Device layout modes (orthogonal to skins and themes). */
export const LAYOUT_MODES = ["auto", "desktop", "tablet", "phone"] as const;
export type LayoutMode = (typeof LAYOUT_MODES)[number];

/** Effective device after resolving `auto` against the viewport. */
export const DEVICE_MODES = ["desktop", "tablet", "phone"] as const;
export type DeviceMode = (typeof DEVICE_MODES)[number];

/** The seven sure-ui themes shipped with sure-accounting. */
export const THEME_NAMES = [
  "positronic",
  "nord",
  "forest",
  "dracula",
  "dark",
  "vision-system",
  "vision-atkinson",
] as const;
export type ThemeName = (typeof THEME_NAMES)[number];
