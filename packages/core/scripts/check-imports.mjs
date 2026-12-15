// SPDX-License-Identifier: MIT
// WebAssembly binary import-section scanner. The accounting core must import
// NO host functions (resolved via WebAssembly.Module.imports as a cross-check).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function fail(message) {
  throw new Error(`E_IMPORT_FORBIDDEN: ${message}`);
}

function readU32(bytes, state, label) {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (state.pos >= bytes.length) fail(`truncated ${label}`);
    const byte = bytes[state.pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift >= 35) fail(`overlong ${label}`);
  }
  return result >>> 0;
}

function readName(bytes, state) {
  const length = readU32(bytes, state, "name length");
  if (state.pos + length > bytes.length) fail("truncated string");
  const value = new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(state.pos, state.pos + length),
  );
  state.pos += length;
  return value;
}

function skipImportDesc(bytes, state, kind) {
  switch (kind) {
    case 0:
      readU32(bytes, state, "type index");
      break;
    case 1:
      state.pos += 1;
      readU32(bytes, state, "limits flags");
      readU32(bytes, state, "limits min");
      break;
    case 2:
      readU32(bytes, state, "limits flags");
      readU32(bytes, state, "limits min");
      break;
    case 3:
      state.pos += 2;
      break;
    case 4:
      state.pos += 1;
      readU32(bytes, state, "tag type index");
      break;
    default:
      fail(`unknown import kind ${kind}`);
  }
}

export function scanImports(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (
    bytes.length < 8 ||
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d
  ) {
    fail("not a WebAssembly module");
  }
  const state = { pos: 8 };
  const imports = [];
  while (state.pos < bytes.length) {
    const id = bytes[state.pos++];
    const size = readU32(bytes, state, "section size");
    const end = state.pos + size;
    if (end > bytes.length) fail("truncated section");
    if (id === 2) {
      const count = readU32(bytes, state, "import count");
      for (let index = 0; index < count; index += 1) {
        const module = readName(bytes, state);
        const field = readName(bytes, state);
        const kind = bytes[state.pos++];
        skipImportDesc(bytes, state, kind);
        imports.push({ module, field, kind });
      }
      if (state.pos !== end) fail("import section length mismatch");
    }
    state.pos = end;
  }
  return imports;
}

export function assertZeroImports(imports) {
  if (imports.length !== 0) {
    const names = imports.map((entry) => `${entry.module}.${entry.field}`).join(", ");
    fail(`core.wasm must import zero host functions; found: ${names}`);
  }
  return imports;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const file = resolve(process.argv[2] ?? "dist/core.wasm");
  try {
    const bytes = readFileSync(file);
    const imports = assertZeroImports(scanImports(bytes));
    const module = new WebAssembly.Module(bytes);
    const runtimeImports = WebAssembly.Module.imports(module);
    if (runtimeImports.length !== 0) {
      throw new Error(`runtime reports imports: ${JSON.stringify(runtimeImports)}`);
    }
    console.log(`imports: none (${imports.length} imports; ${file})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
