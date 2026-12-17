// SPDX-License-Identifier: MIT
// Client presentation controller for the three orthogonal axes:
//   Skin  (`data-skin`, /skins/<id>.css)
//   Layout (`data-layout` preference + resolved `data-device` + `data-nav-mode`)
//   Theme (`data-theme`, /themes/<name>.css)
// Preferences come from URL params first, then localStorage, then defaults,
// and every change is applied live with zero reload and persisted.

import { LAYOUT_MODES, THEME_NAMES, type DeviceMode, type LayoutMode, type ThemeName } from "./types.ts";

export const THEMES: readonly string[] = THEME_NAMES;
export const LAYOUT_MODES_ALL: readonly LayoutMode[] = LAYOUT_MODES;
export const SKIN_IDS: readonly string[] = ["classic", "macos", "windows", "linux"];
/** Lightweight labels for selectors; avoids importing skin CSS/compose modules. */
export const SKIN_OPTIONS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "classic", name: "Classic (Sure Console)" },
  { id: "macos", name: "macOS" },
  { id: "windows", name: "Windows" },
  { id: "linux", name: "Linux" },
];
export const DEFAULT_SKIN_ID = "classic";
export const DEFAULT_LAYOUT: LayoutMode = "auto";
export const DEFAULT_THEME: ThemeName = "nord";

export const STORAGE_KEYS = {
  skin: "sure-accounting-skin",
  layout: "sure-accounting-layout",
  theme: "sure-accounting-theme",
  sidebar: "sure-accounting-sidebar",
} as const;

export interface Presentation {
  skin: string;
  layout: LayoutMode;
  theme: ThemeName;
}

function validSkin(value: string | null | undefined): string | null {
  return value && SKIN_IDS.includes(value) ? value : null;
}

function validLayout(value: string | null | undefined): LayoutMode | null {
  return value && (LAYOUT_MODES as readonly string[]).includes(value) ? (value as LayoutMode) : null;
}

function validTheme(value: string | null | undefined): ThemeName | null {
  return value && (THEME_NAMES as readonly string[]).includes(value) ? (value as ThemeName) : null;
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Resolve preferences from `search` (URL params) and localStorage. */
export function resolvePreferences(
  search: string = typeof location !== "undefined" ? location.search : "",
  storage: Storage | null = safeStorage(),
): Presentation {
  const params = new URLSearchParams(search);
  const stored = (key: string): string | null => {
    try {
      return storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const skin = validSkin(params.get("skin")) ?? validSkin(stored(STORAGE_KEYS.skin)) ?? DEFAULT_SKIN_ID;
  const layout =
    validLayout(params.get("layout")) ?? validLayout(stored(STORAGE_KEYS.layout)) ?? DEFAULT_LAYOUT;
  const theme =
    validTheme(params.get("theme")) ?? validTheme(stored(STORAGE_KEYS.theme)) ?? DEFAULT_THEME;
  return { skin, layout, theme };
}

/** Resolve `auto` against the viewport width; explicit layouts pin the device. */
export function resolveDevice(layout: LayoutMode, width: number): DeviceMode {
  if (layout !== "auto") return layout;
  if (width < 640) return "phone";
  if (width < 1024) return "tablet";
  return "desktop";
}

function resolveNavMode(device: DeviceMode, skin: string): "dropdown" | "sidebar" | "drawer" {
  if (device !== "desktop") return "drawer";
  return skin === "macos" || skin === "windows" ? "sidebar" : "dropdown";
}

function applyToDom(prefs: Presentation): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.skin = prefs.skin;
  root.dataset.layout = prefs.layout;
  root.dataset.theme = prefs.theme;

  const themeLink = document.getElementById("sure-theme-link") as HTMLLinkElement | null;
  if (themeLink) themeLink.setAttribute("href", `/themes/${prefs.theme}.css`);
  const skinLink = document.getElementById("sure-skin-link") as HTMLLinkElement | null;
  if (skinLink) skinLink.setAttribute("href", `/skins/${prefs.skin}.css`);

  updateDevice();
}

function updateDevice(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const layout = (validLayout(root.dataset.layout) ?? DEFAULT_LAYOUT) as LayoutMode;
  const skin = validSkin(root.dataset.skin) ?? DEFAULT_SKIN_ID;
  const width = typeof window !== "undefined" ? window.innerWidth : 1280;
  const device = resolveDevice(layout, width);
  root.dataset.device = device;
  root.dataset.navMode = resolveNavMode(device, skin);
  try {
    root.dataset.sidebar = localStorage.getItem(STORAGE_KEYS.sidebar) === "collapsed" ? "collapsed" : "expanded";
  } catch {
    root.dataset.sidebar = root.dataset.sidebar || "expanded";
  }
}

function persist(prefs: Presentation): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEYS.skin, prefs.skin);
    storage.setItem(STORAGE_KEYS.layout, prefs.layout);
    storage.setItem(STORAGE_KEYS.theme, prefs.theme);
  } catch {
    // storage unavailable
  }
}

function syncUrl(prefs: Presentation): void {
  if (typeof location === "undefined" || typeof history === "undefined" || !history.replaceState) return;
  try {
    const url = new URL(location.href);
    url.searchParams.set("skin", prefs.skin);
    url.searchParams.set("layout", prefs.layout);
    url.searchParams.set("theme", prefs.theme);
    history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // history unavailable
  }
}

let current: Presentation = { skin: DEFAULT_SKIN_ID, layout: DEFAULT_LAYOUT, theme: DEFAULT_THEME };
let resizeInstalled = false;

/** Apply preferences live (attributes, CSS links) and persist them. */
export function applyPreferences(
  partial: Partial<Presentation>,
  options: { persist?: boolean; syncUrl?: boolean } = {},
): Presentation {
  current = {
    skin: validSkin(partial.skin) ?? current.skin,
    layout: validLayout(partial.layout) ?? current.layout,
    theme: validTheme(partial.theme) ?? current.theme,
  };
  applyToDom(current);
  if (options.persist !== false) persist(current);
  if (options.syncUrl !== false) syncUrl(current);
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent("sa:presentation", { detail: { ...current } }));
    } catch {
      // CustomEvent unavailable
    }
  }
  return { ...current };
}

/** Change one axis (skin | layout | theme), apply with zero reload and persist. */
export function setPreference(key: keyof Presentation, value: string): Presentation {
  if (key === "skin") return applyPreferences({ skin: value ?? undefined });
  if (key === "layout") return applyPreferences({ layout: (value as LayoutMode) ?? undefined });
  return applyPreferences({ theme: (value as ThemeName) ?? undefined });
}

/** Toggle the optional macOS/Windows sidebar collapse state. */
export function toggleSidebar(force?: boolean): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  const collapsed = typeof force === "boolean" ? force : root.dataset.sidebar !== "collapsed";
  root.dataset.sidebar = collapsed ? "collapsed" : "expanded";
  try {
    localStorage.setItem(STORAGE_KEYS.sidebar, collapsed ? "collapsed" : "expanded");
  } catch {
    // storage unavailable
  }
  return collapsed;
}

/** Bootstrap presentation from URL/localStorage and install the resize hook once. */
export function initPresentation(): Presentation {
  const prefs = resolvePreferences();
  current = { ...prefs };
  applyToDom(current);
  persist(current);
  if (typeof window !== "undefined" && !resizeInstalled) {
    resizeInstalled = true;
    window.addEventListener("resize", () => {
      updateDevice();
      window.dispatchEvent(new CustomEvent("sa:presentation", { detail: { ...current } }));
    });
  }
  return { ...current };
}

export function getPresentation(): Presentation {
  return { ...current };
}
