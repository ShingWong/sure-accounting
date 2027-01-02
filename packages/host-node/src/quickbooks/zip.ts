// SPDX-License-Identifier: MIT
// Clean-room bounded ZIP reader/writer for QuickBooks Accountant Bundles.
// The reader enforces streaming decompression budgets, strict GPBF/method
// rules, local/central header consistency and path/file-type safety.

import { createInflateRaw, deflateRawSync } from "node:zlib";
import { importError } from "./util.js";

export const MAX_ZIP_BYTES = 16 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 64;
export const MAX_ZIP_RATIO = 50;
const ALLOWED_FLAGS = new Set([0x0000, 0x0800]);
const SPECIAL_FILE_TYPES = new Set([0o120000, 0o020000, 0o060000, 0o010000, 0o140000]);

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, true);
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

export interface ZipWriteEntry {
  name: string;
  data: Uint8Array | string;
  method?: 0 | 8;
  flags?: number;
  externalAttr?: number;
  compressedData?: Uint8Array;
  uncompressedSize?: number;
  crc?: number;
  localName?: string;
  localFlags?: number;
  localMethod?: number;
  localCrc?: number;
  localCompressedSize?: number;
  localUncompressedSize?: number;
  centralName?: string;
  centralFlags?: number;
  centralMethod?: number;
  centralCrc?: number;
  centralCompressedSize?: number;
  centralUncompressedSize?: number;
}

export interface ZipWriteOptions {
  comment?: string;
  diskNumber?: number;
  centralDirDisk?: number;
}

export function createZipArchive(
  entries: readonly ZipWriteEntry[],
  options: ZipWriteOptions = {},
): Uint8Array {
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data);
    const nameBytes = Buffer.from(entry.name, "utf8");
    const centralNameBytes = entry.centralName !== undefined ? Buffer.from(entry.centralName, "utf8") : nameBytes;
    const localNameBytes = entry.localName !== undefined ? Buffer.from(entry.localName, "utf8") : nameBytes;
    const method = entry.method ?? 0;
    const compressed =
      entry.compressedData !== undefined
        ? Buffer.from(entry.compressedData)
        : method === 8
          ? deflateRawSync(raw)
          : raw;
    const crcValue = entry.crc !== undefined ? entry.crc >>> 0 : crc32(raw);
    const uncompressedSize = entry.uncompressedSize !== undefined ? entry.uncompressedSize : raw.length;
    const flags = entry.flags ?? 0;
    const externalAttr = entry.externalAttr ?? 0;

    const localFlags = entry.localFlags ?? flags;
    const localMethod = entry.localMethod ?? method;
    const localCrc = entry.localCrc ?? crcValue;
    const localComp = entry.localCompressedSize ?? compressed.length;
    const localUncomp = entry.localUncompressedSize ?? uncompressedSize;

    const localHeader = Buffer.alloc(30);
    const lv = new DataView(localHeader.buffer, localHeader.byteOffset, localHeader.byteLength);
    writeU32(lv, 0, LOCAL_SIG);
    writeU16(lv, 4, 20);
    writeU16(lv, 6, localFlags);
    writeU16(lv, 8, localMethod);
    writeU16(lv, 10, 0);
    writeU16(lv, 12, 0);
    writeU32(lv, 14, localCrc >>> 0);
    writeU32(lv, 18, localComp >>> 0);
    writeU32(lv, 22, localUncomp >>> 0);
    writeU16(lv, 26, localNameBytes.length);
    writeU16(lv, 28, 0);
    localParts.push(localHeader, localNameBytes, compressed);
    offset += localHeader.length + localNameBytes.length + compressed.length;

    const centralFlags = entry.centralFlags ?? flags;
    const centralMethod = entry.centralMethod ?? method;
    const centralCrc = entry.centralCrc ?? crcValue;
    const centralComp =
      entry.centralCompressedSize !== undefined ? entry.centralCompressedSize : compressed.length;
    const centralUncomp =
      entry.centralUncompressedSize !== undefined ? entry.centralUncompressedSize : uncompressedSize;
    const centralHeader = Buffer.alloc(46);
    const cv = new DataView(centralHeader.buffer, centralHeader.byteOffset, centralHeader.byteLength);
    writeU32(cv, 0, CENTRAL_SIG);
    writeU16(cv, 4, 20);
    writeU16(cv, 6, 20);
    writeU16(cv, 8, centralFlags);
    writeU16(cv, 10, centralMethod);
    writeU16(cv, 12, 0);
    writeU16(cv, 14, 0);
    writeU32(cv, 16, centralCrc >>> 0);
    writeU32(cv, 20, centralComp >>> 0);
    writeU32(cv, 24, centralUncomp >>> 0);
    writeU16(cv, 28, centralNameBytes.length);
    writeU16(cv, 30, 0);
    writeU16(cv, 32, 0);
    writeU16(cv, 34, 0);
    writeU16(cv, 36, 0);
    writeU32(cv, 38, externalAttr >>> 0);
    writeU32(cv, 42, offset - (localHeader.length + localNameBytes.length + compressed.length));
    centralParts.push(centralHeader, centralNameBytes);
  }
  const localData = Buffer.concat(localParts);
  const centralData = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  const ev = new DataView(eocd.buffer, eocd.byteOffset, eocd.byteLength);
  writeU32(ev, 0, EOCD_SIG);
  writeU16(ev, 4, options.diskNumber ?? 0);
  writeU16(ev, 6, options.centralDirDisk ?? 0);
  writeU16(ev, 8, entries.length);
  writeU16(ev, 10, entries.length);
  writeU32(ev, 12, centralData.length);
  writeU32(ev, 16, localData.length);
  writeU16(ev, 20, comment.length);
  const all = Buffer.concat([localData, centralData, eocd, comment]);
  if (all.length > MAX_ZIP_BYTES) throw importError("ZIP archive exceeds 16 MiB budget");
  return new Uint8Array(all.buffer, all.byteOffset, all.byteLength);
}

function validateEntryName(rawName: string): string {
  if (!rawName || rawName.length > 512) throw importError("ZIP entry name is empty or too long");
  if (rawName.includes("\u0000")) throw importError("ZIP entry name contains NUL");
  if (rawName.includes("\\")) throw importError(`ZIP entry name contains backslash: ${rawName}`);
  if (rawName.startsWith("/")) throw importError(`ZIP entry path is absolute: ${rawName}`);
  if (/^[A-Za-z]:/.test(rawName)) throw importError(`ZIP entry name has a drive letter: ${rawName}`);
  const isDir = rawName.endsWith("/");
  const parts = (isDir ? rawName.slice(0, -1) : rawName).split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw importError(`ZIP entry path traversal or empty segment: ${rawName}`);
    }
  }
  return rawName;
}

function inflateBounded(
  compressed: Uint8Array,
  declaredSize: number,
  label: string,
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    if (compressed.length === 0) {
      reject(importError(`${label} has empty DEFLATE data`));
      return;
    }
    if (declaredSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
      reject(importError(`${label} exceeds uncompressed size budget`));
      return;
    }
    const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
    const chunks: Buffer[] = [];
    let outputLength = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      try {
        inflate.destroy();
      } catch {
        // ignore
      }
      reject(error);
    };
    inflate.on("data", (chunk: Buffer) => {
      if (settled) return;
      outputLength += chunk.length;
      if (outputLength > MAX_ZIP_UNCOMPRESSED_BYTES) {
        fail(importError(`${label} exceeds 32 MiB streaming decompression budget`));
        return;
      }
      if (outputLength > compressed.length * MAX_ZIP_RATIO) {
        fail(importError(`${label} exceeds 50:1 streaming decompression ratio`));
        return;
      }
      chunks.push(chunk);
    });
    inflate.on("end", () => {
      if (settled) return;
      settled = true;
      const output = Buffer.concat(chunks, outputLength);
      if (output.length !== declaredSize) {
        reject(importError(`${label} uncompressed size mismatch`));
        return;
      }
      resolve(new Uint8Array(output.buffer, output.byteOffset, output.byteLength));
    });
    inflate.on("error", (error: Error) => {
      fail(importError(`${label} DEFLATE stream failed: ${error.message}`, undefined, error));
    });
    inflate.end(Buffer.from(compressed));
  }).catch((error): Uint8Array => {
    if (error && typeof error === "object" && (error as { code?: string }).code === "E_IMPORT_INVALID") throw error;
    throw importError(`${label} decompression failed`, undefined, error);
  });
}

export async function readZipArchive(
  input: Uint8Array,
  options: { maxEntries?: number; maxUncompressedBytes?: number } = {},
): Promise<Map<string, Uint8Array>> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input as ArrayBufferLike);
  if (bytes.byteLength === 0) throw importError("ZIP archive is empty");
  if (bytes.byteLength > MAX_ZIP_BYTES) throw importError("ZIP archive exceeds 16 MiB budget");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const maxEntries = options.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxUncompressed = options.maxUncompressedBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES;

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (u32(view, offset) === EOCD_SIG) {
      const commentLength = u16(view, offset + 20);
      if (offset + 22 + commentLength === bytes.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw importError("ZIP End-of-Central-Directory record not found or trailing bytes present");
  const diskNumber = u16(view, eocdOffset + 4);
  const centralDirDisk = u16(view, eocdOffset + 6);
  const entriesThisDisk = u16(view, eocdOffset + 8);
  const totalEntries = u16(view, eocdOffset + 10);
  const centralSize = u32(view, eocdOffset + 12);
  const centralOffset = u32(view, eocdOffset + 16);
  if (diskNumber !== 0 || centralDirDisk !== 0 || entriesThisDisk !== totalEntries) {
    throw importError("multi-disk ZIP archives are not supported");
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw importError("ZIP64 archives are not supported");
  }
  if (totalEntries > maxEntries) throw importError(`ZIP archive exceeds ${maxEntries} entries`);
  if (centralOffset + centralSize > eocdOffset) throw importError("ZIP central directory exceeds archive bounds");
  if (centralOffset + centralSize !== eocdOffset) throw importError("ZIP central directory offset mismatch");

  interface CentralEntry {
    name: string;
    normalized: string;
    flags: number;
    method: number;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    localOffset: number;
    externalAttr: number;
  }
  const entries: CentralEntry[] = [];
  const seenNames = new Set<string>();
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralOffset + centralSize) throw importError("truncated ZIP central directory");
    if (u32(view, cursor) !== CENTRAL_SIG) throw importError("invalid ZIP central directory signature");
    const flags = u16(view, cursor + 8);
    const method = u16(view, cursor + 10);
    const crc = u32(view, cursor + 16);
    const compressedSize = u32(view, cursor + 20);
    const uncompressedSize = u32(view, cursor + 24);
    const nameLength = u16(view, cursor + 28);
    const extraLength = u16(view, cursor + 30);
    const commentLength = u16(view, cursor + 32);
    const diskStart = u16(view, cursor + 34);
    const externalAttr = u32(view, cursor + 38);
    const localOffset = u32(view, cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralOffset + centralSize) throw importError("truncated ZIP central directory entry");
    if (diskStart !== 0) throw importError("multi-disk ZIP entries are not supported");
    if (!ALLOWED_FLAGS.has(flags)) {
      throw importError(`unsupported ZIP general purpose bit flags 0x${flags.toString(16)}`);
    }
    if (method !== 0 && method !== 8) throw importError(`unsupported ZIP compression method ${method}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw importError("ZIP64 entries are not supported");
    }
    if (uncompressedSize > maxUncompressed) throw importError("ZIP entry exceeds uncompressed size budget");
    if (nameLength === 0) throw importError("ZIP entry name is empty");
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    } catch {
      throw importError("ZIP entry name is not valid UTF-8");
    }
    validateEntryName(name);
    const normalized = name.toLowerCase();
    if (seenNames.has(normalized)) throw importError(`duplicate normalized ZIP entry filename: ${name}`);
    seenNames.add(normalized);
    const fileType = (externalAttr >>> 16) & 0o170000;
    if (SPECIAL_FILE_TYPES.has(fileType)) throw importError(`ZIP entry is a symlink or special file: ${name}`);
    const isPureDirectory =
      uncompressedSize === 0 && (name.endsWith("/") || fileType === 0o040000);
    if (!isPureDirectory && fileType !== 0 && fileType !== 0o100000) {
      throw importError(`ZIP entry has unsupported Unix file type: ${name}`);
    }
    entries.push({
      name,
      normalized,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset,
      externalAttr,
    });
    cursor = next;
  }
  if (cursor !== centralOffset + centralSize) throw importError("ZIP central directory has trailing data");

  const output = new Map<string, Uint8Array>();
  let totalUncompressed = 0;
  for (const entry of entries) {
    const isPureDirectory =
      entry.uncompressedSize === 0 && (entry.name.endsWith("/") || ((entry.externalAttr >>> 16) & 0o170000) === 0o040000);
    if (isPureDirectory) continue;
    if (entry.localOffset + 30 > centralOffset) throw importError(`ZIP local header out of bounds: ${entry.name}`);
    if (u32(view, entry.localOffset) !== LOCAL_SIG) throw importError(`invalid ZIP local header: ${entry.name}`);
    const localFlags = u16(view, entry.localOffset + 6);
    const localMethod = u16(view, entry.localOffset + 8);
    const localCrc = u32(view, entry.localOffset + 14);
    const localCompressed = u32(view, entry.localOffset + 18);
    const localUncompressed = u32(view, entry.localOffset + 22);
    const localNameLength = u16(view, entry.localOffset + 26);
    const localExtraLength = u16(view, entry.localOffset + 28);
    const localNameStart = entry.localOffset + 30;
    const localNameEnd = localNameStart + localNameLength;
    const dataStart = localNameEnd + localExtraLength;
    if (dataStart > centralOffset) throw importError(`ZIP local header exceeds archive bounds: ${entry.name}`);
    const localNameBytes = bytes.subarray(localNameStart, localNameEnd);
    const nameBytes = Buffer.from(entry.name, "utf8");
    if (localNameLength !== nameBytes.length || !Buffer.from(localNameBytes).equals(nameBytes)) {
      throw importError(`ZIP local/central filename mismatch: ${entry.name}`);
    }
    if (
      localFlags !== entry.flags ||
      localMethod !== entry.method ||
      localCrc !== entry.crc ||
      localCompressed !== entry.compressedSize ||
      localUncompressed !== entry.uncompressedSize
    ) {
      throw importError(`ZIP local/central directory metadata mismatch: ${entry.name}`);
    }
    const compressedEnd = dataStart + entry.compressedSize;
    if (compressedEnd > centralOffset) throw importError(`ZIP entry data exceeds archive bounds: ${entry.name}`);
    const compressed = bytes.subarray(dataStart, compressedEnd);
    let data: Uint8Array;
    if (entry.method === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        throw importError(`STORED ZIP entry size mismatch: ${entry.name}`);
      }
      data = new Uint8Array(compressed);
    } else {
      data = await inflateBounded(compressed, entry.uncompressedSize, `ZIP entry ${entry.name}`);
    }
    if (data.length > maxUncompressed - totalUncompressed) {
      throw importError("ZIP archive exceeds total uncompressed size budget");
    }
    totalUncompressed += data.length;
    if ((crc32(data) >>> 0) !== (entry.crc >>> 0)) {
      throw importError(`ZIP CRC-32 mismatch: ${entry.name}`);
    }
    output.set(entry.name, data);
  }
  return output;
}
