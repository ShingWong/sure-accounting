<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-cli

**Status:** Phase 1 skeleton (implementation starts in Phase 3).

Dual-mode command-line interface matching the Sure stack `--agent` contract
(identical envelope semantics to `sure-agent-term`):
- Human mode: `sure-accounting <domain> <verb> [args] [--flags]`
- Agent mode: `sure-accounting --agent '{"command":"doctor"}'` or
  `sure-accounting --agent -` / `--agent-stdin`
- One JSON object to stdout in `--agent` mode; zero interactive prompts;
  secrets rejected in `argv` (`E_CLI_AGENT`, exit 2).
