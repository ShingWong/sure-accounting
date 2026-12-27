// SPDX-License-Identifier: MIT
// Shared internal helper for root build/test scripts: regenerate the
// generated registries and return the resolved build flags.

import { resolveBuildFlags, writeGeneratedArtifacts } from "./build-flags.mjs";

export function readBuildFlagsSafe() {
  const flags = resolveBuildFlags();
  writeGeneratedArtifacts(flags);
  return flags;
}
