// SPDX-License-Identifier: MIT
// Public skin module surface: registry, pure assembly helpers and the
// client-side zero-reload presentation controller.
export { SKINS, SKIN_IDS, getSkin } from "./registry.ts";
export { SKIN_MODULES } from "./skins/index.ts";
export { UI_COMPONENTS, composeSkin, renderSkin, skinOverlay, type ComposedSkin } from "./engine.ts";
export { LAYOUT_MODES } from "./types.ts";
export { THEMES, SKIN_OPTIONS, DEFAULT_LAYOUT, DEFAULT_THEME, DEFAULT_SKIN_ID } from "./presentation.ts";
export type { Skin, SkinSpec, LayoutMode, DeviceMode, ThemeName } from "./types.ts";
export {
  STORAGE_KEYS,
  resolvePreferences,
  resolveDevice,
  applyPreferences,
  setPreference,
  initPresentation,
  getPresentation,
  toggleSidebar,
} from "./presentation.ts";
export type { Presentation } from "./presentation.ts";
