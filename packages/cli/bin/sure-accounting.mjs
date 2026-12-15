#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// sure-accounting CLI entrypoint. Warnings are silenced so --agent output is
// strictly one JSON object on stdout and default boot stays quiet.

process.removeAllListeners("warning");

const { main } = await import("../dist/index.js");
process.exitCode = await main(process.argv.slice(2));
