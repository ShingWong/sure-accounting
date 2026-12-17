// SPDX-License-Identifier: MIT
// Skin catalog registration order: Classic (default), macOS, Windows, Linux.
import type { SkinSpec } from "../types.ts";
import { classicSkin } from "./classic/index.ts";
import { macosSkin } from "./macos/index.ts";
import { windowsSkin } from "./windows/index.ts";
import { linuxSkin } from "./linux/index.ts";

export const SKIN_MODULES: readonly SkinSpec[] = [classicSkin, macosSkin, windowsSkin, linuxSkin];
