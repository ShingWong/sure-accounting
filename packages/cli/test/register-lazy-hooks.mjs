// SPDX-License-Identifier: MIT
// Preload: register the opt-in module blocker before the CLI entry runs.
import { register } from "node:module";

register("./forbid-optin-hooks.mjs", import.meta.url);
