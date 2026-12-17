// SPDX-License-Identifier: MIT
// Skin registry: binds the four platform skin folders to the shared sure-ui
// layered base (all non-mail component families, mobile layer included).

import type { ComponentName } from "@shing.wong/sure-ui/compose";
import { UI_COMPONENTS } from "./engine.ts";
import { SKIN_MODULES } from "./skins/index.ts";
import type { Skin } from "./types.ts";

export const SKINS: readonly Skin[] = SKIN_MODULES.map((spec) => ({
  ...spec,
  theme: "nord",
  components: UI_COMPONENTS as readonly ComponentName[],
}));

export const SKIN_IDS: readonly string[] = SKINS.map((skin) => skin.id);
export const DEFAULT_SKIN_ID = "classic";

export function getSkin(id: string): Skin {
  const skin = SKINS.find((entry) => entry.id === id);
  if (!skin) throw new Error(`unknown skin "${id}" — valid: ${SKIN_IDS.join(", ")}`);
  return skin;
}
