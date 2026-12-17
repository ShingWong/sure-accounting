// SPDX-License-Identifier: MIT
// Pure-string skin assembly. The skin overlay is consumer CSS and stays
// unlayered; the layered sure-ui base is composed separately by compose() and
// shipped as /themes/<name>.css so swapping a skin never touches it.

import { compose, COMPONENTS, MAIL_COMPONENTS } from "@shing.wong/sure-ui/compose";
import type { ComponentName } from "@shing.wong/sure-ui/compose";
import type { Skin } from "./types.ts";

/** All non-mail sure-ui component families (includes settings/tabs/num/tree-table/dialog/modal). */
export const UI_COMPONENTS: readonly ComponentName[] = (COMPONENTS as readonly string[]).filter(
  (name) => !(MAIL_COMPONENTS as readonly string[]).includes(name),
) as ComponentName[];

export interface ComposedSkin {
  /** Layered component CSS (shared by every skin over the same theme). */
  base: string;
  /** Unlayered layout + chrome + tokens/dark/mobile (the skin-specific bytes). */
  overlay: string;
}

/** Concatenate the unlayered skin overlay in cascade order. */
export function skinOverlay(skin: Skin): string {
  return [skin.layout, skin.componentOverrides, skin.tokens, skin.dark, skin.mobile]
    .filter((part) => part.trim().length > 0)
    .join("\n")
    .trimStart();
}

/** Compose the shared layered base plus the unlayered overlay for tests. */
export function composeSkin(skin: Skin): ComposedSkin {
  const base = compose({ theme: skin.theme, components: UI_COMPONENTS, mobile: true });
  return { base, overlay: skinOverlay(skin) };
}

/** Full stylesheet (used by unit fixtures; production ships base/overlay separately). */
export function renderSkin(skin: Skin): string {
  const { base, overlay } = composeSkin(skin);
  return `${base}\n${overlay}`;
}
