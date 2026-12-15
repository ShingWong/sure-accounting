// SPDX-License-Identifier: MIT
// Clean-room XML parser/serializer for standard GnuCash XML (.gnucash)
// interchange files. All parsing and emission code is authored here under MIT;
// no GnuCash source or .gnucash-xea template assets are used.

import { AccountingError } from "../errors.js";
import type {
  GncAccount,
  GncBookData,
  GncCommodity,
  GncPrice,
  GncSplit,
  GncTransaction,
} from "./types.js";
import {
  defaultNormalBalance,
  exportSafeId,
  formatGncRational,
  gncTimestampToIsoDate,
  gncTimestampToIsoTimestamp,
  isoDateToGncTimestamp,
  normalizeAccountType,
  parseGncRational,
  slotBool,
  toGncGuid,
} from "./util.js";

interface XmlNode {
  name: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

function isLegalXmlCodePoint(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code === 0x9 || code === 0xa || code === 0xd) return true;
  if (code >= 0x20 && code <= 0xd7ff) return true;
  if (code >= 0xe000 && code <= 0xfffd) return true;
  if (code >= 0x10000 && code <= 0x10ffff) return true;
  return false;
}

function assertLegalXmlSource(source: string): void {
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < source.length ? source.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new AccountingError("E_IMPORT_INVALID", "XML contains an unpaired UTF-16 surrogate");
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new AccountingError("E_IMPORT_INVALID", "XML contains an unpaired UTF-16 surrogate");
    }
    if (!isLegalXmlCodePoint(code)) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `XML contains illegal XML 1.0 character U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (_match, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (!isLegalXmlCodePoint(code)) {
        throw new AccountingError("E_IMPORT_INVALID", `invalid XML character entity &${entity};`);
      }
      return String.fromCodePoint(code);
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (!isLegalXmlCodePoint(code)) {
        throw new AccountingError("E_IMPORT_INVALID", `invalid XML character entity &${entity};`);
      }
      return String.fromCodePoint(code);
    }
    throw new AccountingError("E_IMPORT_INVALID", `unsupported XML entity &${entity};`);
  });
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function parseXmlDocument(source: string): XmlNode {
  if (source.length > 64 * 1024 * 1024) {
    throw new AccountingError("E_IMPORT_INVALID", "XML import exceeds 64 MiB safety limit");
  }
  assertLegalXmlSource(source);
  if (/<!ENTITY/i.test(source)) {
    throw new AccountingError("E_IMPORT_INVALID", "XML entity declarations are not allowed");
  }
  if (/<!DOCTYPE/i.test(source)) {
    throw new AccountingError("E_IMPORT_INVALID", "XML DOCTYPE declarations are not allowed");
  }
  const length = source.length;
  let index = 0;
  let root: XmlNode | null = null;
  const stack: XmlNode[] = [];
  const addText = (text: string): void => {
    if (stack.length === 0) {
      if (text.trim().length > 0) {
        throw new AccountingError("E_IMPORT_INVALID", "XML has text outside the root element");
      }
      return;
    }
    stack[stack.length - 1]!.text += text;
  };
  while (index < length) {
    const lt = source.indexOf("<", index);
    if (lt === -1) {
      addText(decodeEntities(source.slice(index)));
      break;
    }
    if (lt > index) addText(decodeEntities(source.slice(index, lt)));
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end === -1) throw new AccountingError("E_IMPORT_INVALID", "unterminated XML comment");
      index = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end === -1) throw new AccountingError("E_IMPORT_INVALID", "unterminated XML CDATA section");
      addText(source.slice(lt + 9, end));
      index = end + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end === -1) throw new AccountingError("E_IMPORT_INVALID", "unterminated XML processing instruction");
      index = end + 2;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      let cursor = lt + 2;
      let bracketDepth = 0;
      let foundClose = false;
      while (cursor < length) {
        const ch = source[cursor];
        if (ch === "[") bracketDepth += 1;
        else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ">" && bracketDepth === 0) {
          cursor += 1;
          foundClose = true;
          break;
        }
        cursor += 1;
      }
      if (!foundClose) throw new AccountingError("E_IMPORT_INVALID", "unterminated XML declaration");
      index = cursor;
      continue;
    }
    let gt = -1;
    let quote: string | null = null;
    for (let cursor = lt + 1; cursor < length; cursor += 1) {
      const ch = source[cursor];
      if (quote !== null) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "<") {
        throw new AccountingError("E_IMPORT_INVALID", "unexpected '<' inside XML tag");
      }
      if (ch === ">") {
        gt = cursor;
        break;
      }
    }
    if (gt === -1) throw new AccountingError("E_IMPORT_INVALID", "unterminated XML tag");
    let tag = source.slice(lt + 1, gt);
    if (tag.startsWith("/")) {
      const name = tag.slice(1).trim();
      const node = stack.pop();
      if (!node || node.name !== name) {
        throw new AccountingError("E_IMPORT_INVALID", `mismatched XML closing tag </${name}>`);
      }
      index = gt + 1;
      continue;
    }
    let selfClosing = false;
    if (/\/\s*$/.test(tag)) {
      selfClosing = true;
      tag = tag.replace(/\/\s*$/, "");
    }
    const nameMatch = /^\s*([^\s/>]+)/.exec(tag);
    if (!nameMatch) throw new AccountingError("E_IMPORT_INVALID", "invalid XML element name");
    const name = nameMatch[1]!;
    if (/["'<]/.test(name)) {
      throw new AccountingError("E_IMPORT_INVALID", `invalid XML element name <${name}>`);
    }
    const attrs: Record<string, string> = {};
    const rest = tag.slice(nameMatch[0].length);
    let position = 0;
    const isSpace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
    const skipSpace = (): void => {
      while (position < rest.length && isSpace(rest[position]!)) position += 1;
    };
    while (position < rest.length) {
      skipSpace();
      if (position >= rest.length) break;
      const attrStart = position;
      while (position < rest.length && !isSpace(rest[position]!) && rest[position] !== "=") {
        const ch = rest[position]!;
        if (ch === "/" || ch === ">" || ch === "<" || ch === '"' || ch === "'") {
          throw new AccountingError("E_IMPORT_INVALID", `malformed XML tag <${name}>`);
        }
        position += 1;
      }
      if (position === attrStart) {
        throw new AccountingError("E_IMPORT_INVALID", `malformed XML tag <${name}>`);
      }
      const attrName = rest.slice(attrStart, position);
      skipSpace();
      if (rest[position] !== "=") {
        throw new AccountingError("E_IMPORT_INVALID", `malformed XML tag <${name}>`);
      }
      position += 1;
      skipSpace();
      const quoteChar = rest[position];
      if (quoteChar !== '"' && quoteChar !== "'") {
        throw new AccountingError("E_IMPORT_INVALID", `malformed XML attribute "${attrName}"`);
      }
      position += 1;
      const valueStart = position;
      while (position < rest.length && rest[position] !== quoteChar) position += 1;
      if (position >= rest.length) {
        throw new AccountingError("E_IMPORT_INVALID", `unterminated XML attribute "${attrName}"`);
      }
      const rawValue = rest.slice(valueStart, position);
      position += 1;
      if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
        throw new AccountingError("E_IMPORT_INVALID", `duplicate XML attribute "${attrName}"`);
      }
      attrs[attrName] = decodeEntities(rawValue);
      skipSpace();
    }
    if (position < rest.length) {
      throw new AccountingError("E_IMPORT_INVALID", `malformed XML tag <${name}>`);
    }
    const node: XmlNode = {
      name,
      local: localName(name),
      attrs,
      children: [],
      text: "",
    };
    if (stack.length === 0) {
      if (root) throw new AccountingError("E_IMPORT_INVALID", "XML document has multiple root elements");
      root = node;
    } else {
      stack[stack.length - 1]!.children.push(node);
    }
    if (!selfClosing) {
      if (stack.length > 256) throw new AccountingError("E_IMPORT_INVALID", "XML nesting is too deep");
      stack.push(node);
    }
    index = gt + 1;
  }
  if (stack.length > 0) throw new AccountingError("E_IMPORT_INVALID", "XML document has unclosed elements");
  if (!root) throw new AccountingError("E_IMPORT_INVALID", "XML document is empty");
  return root;
}

function child(node: XmlNode, local: string): XmlNode | undefined {
  return node.children.find((item) => item.local === local);
}

function children(node: XmlNode, local: string): XmlNode[] {
  return node.children.filter((item) => item.local === local);
}

function childText(node: XmlNode, local: string): string | undefined {
  const found = child(node, local);
  return found ? found.text : undefined;
}

function trimmedChild(node: XmlNode, local: string): string | undefined {
  const value = childText(node, local);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseSlots(node: XmlNode): Record<string, string> {
  const container = child(node, "slots");
  if (!container) return {};
  const result: Record<string, string> = {};
  for (const slot of children(container, "slot")) {
    const key = trimmedChild(slot, "key");
    if (!key) continue;
    const valueNode = child(slot, "value");
    result[key] = valueNode ? valueNode.text : "";
  }
  return result;
}

function parseCommodityRef(node: XmlNode | undefined, label: string): {
  namespace: string;
  mnemonic: string;
} {
  if (!node) throw new AccountingError("E_IMPORT_INVALID", `${label} is missing a commodity reference`);
  const namespace = trimmedChild(node, "space") ?? "CURRENCY";
  const mnemonic = trimmedChild(node, "id");
  if (!mnemonic) throw new AccountingError("E_IMPORT_INVALID", `${label} commodity is missing cmdty:id`);
  return { namespace, mnemonic };
}

function booleanText(value: string | undefined): boolean {
  if (value === undefined) return false;
  return value.trim() === "1" || value.trim().toLowerCase() === "true";
}

function findBookElement(root: XmlNode): XmlNode {
  if (root.local === "book") return root;
  const book = root.children.find((item) => item.local === "book");
  if (!book) throw new AccountingError("E_IMPORT_INVALID", "GnuCash XML is missing gnc:book");
  return book;
}

export interface ParsedXmlDiagnostics {
  warnings: string[];
}

export function parseGnuCashXml(source: string): GncBookData {
  const root = parseXmlDocument(source);
  if (root.local !== "gnc-v2" && root.local !== "book") {
    throw new AccountingError("E_IMPORT_INVALID", `unexpected XML root element <${root.name}>`);
  }
  const bookNode = findBookElement(root);
  const bookSlots = parseSlots(bookNode);
  const bookGuid = trimmedChild(bookNode, "id") ?? "";
  const bookId = exportSafeId(bookSlots["sure-accounting-id"] ?? bookGuid) ?? bookGuid;

  const commodities: GncCommodity[] = [];
  for (const commodityNode of children(bookNode, "commodity")) {
    const namespace = trimmedChild(commodityNode, "space") ?? "CURRENCY";
    const mnemonic = trimmedChild(commodityNode, "id");
    if (!mnemonic) throw new AccountingError("E_IMPORT_INVALID", "commodity is missing cmdty:id");
    const slots = parseSlots(commodityNode);
    const fractionRaw = trimmedChild(commodityNode, "fraction");
    let fraction = 100n;
    if (fractionRaw !== undefined) {
      if (!/^\d+$/.test(fractionRaw) || BigInt(fractionRaw) <= 0n) {
        throw new AccountingError("E_IMPORT_INVALID", `commodity "${mnemonic}" has invalid fraction`);
      }
      fraction = BigInt(fractionRaw);
    }
    commodities.push({
      id: exportSafeId(slots["sure-accounting-id"]),
      namespace,
      mnemonic,
      fullname: trimmedChild(commodityNode, "name") ?? null,
      cusip: trimmedChild(commodityNode, "cusip") ?? null,
      fraction,
      quoteFlag: slotBool(slots["sure-quote-flag"]),
      quoteSource: trimmedChild(commodityNode, "quote_source") ?? null,
    });
  }

  const rawAccounts: Array<{
    guid: string;
    id: string;
    parentRaw: string | null;
    account: Omit<GncAccount, "parentId">;
  }> = [];
  const accountGuidToId = new Map<string, string>();
  for (const accountNode of children(bookNode, "account")) {
    const slots = parseSlots(accountNode);
    const guid = trimmedChild(accountNode, "id");
    if (!guid) throw new AccountingError("E_IMPORT_INVALID", "account is missing act:id");
    const id = exportSafeId(slots["sure-accounting-id"] ?? guid);
    if (!id) throw new AccountingError("E_IMPORT_INVALID", "account id is empty or too long");
    const name = trimmedChild(accountNode, "name");
    if (!name) throw new AccountingError("E_IMPORT_INVALID", `account "${id}" is missing act:name`);
    const typeRaw = trimmedChild(accountNode, "type") ?? "ASSET";
    const accountType = normalizeAccountType(typeRaw);
    const commodity = parseCommodityRef(child(accountNode, "commodity"), `account "${name}"`);
    const scuRaw = trimmedChild(accountNode, "commodity-scu");
    const commodityScu = scuRaw !== undefined && /^\d+$/.test(scuRaw) ? BigInt(scuRaw) : 100n;
    const placeholder =
      booleanText(trimmedChild(accountNode, "placeholder")) ||
      slotBool(slots["sure-placeholder"]);
    const hidden = slotBool(slots["sure-hidden"]);
    const archived = slotBool(slots["sure-archived"]);
    const nonStdScu = slotBool(slots["sure-non-std-scu"]);
    const normalRaw = slots["sure-normal-balance"];
    const normalBalance =
      normalRaw === "DEBIT" || normalRaw === "CREDIT"
        ? normalRaw
        : defaultNormalBalance(accountType);
    const parentRaw = trimmedChild(accountNode, "parent") ?? null;
    const account: Omit<GncAccount, "parentId"> = {
      id,
      code: trimmedChild(accountNode, "code") ?? null,
      name,
      accountType,
      commodityNamespace: commodity.namespace,
      commodityMnemonic: commodity.mnemonic,
      commodityScu,
      nonStdScu,
      description:
        childText(accountNode, "description") !== undefined
          ? childText(accountNode, "description")!.trim() || null
          : null,
      hidden,
      placeholder,
      normalBalance,
      archived,
    };
    const duplicate = rawAccounts.find((entry) => entry.id === id);
    if (duplicate) throw new AccountingError("E_IMPORT_INVALID", `duplicate account id "${id}"`);
    rawAccounts.push({ guid, id, parentRaw, account });
    accountGuidToId.set(guid.toLowerCase(), id);
  }
  const accounts: GncAccount[] = rawAccounts.map((entry) => ({
    ...entry.account,
    parentId:
      entry.parentRaw !== null
        ? accountGuidToId.get(entry.parentRaw.toLowerCase()) ?? null
        : null,
  }));
  // Break any parent cycles defensively.
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  for (const account of accounts) {
    let cursor = account.parentId;
    let guard = 0;
    const seen = new Set<string>([account.id]);
    while (cursor && guard < 1024) {
      if (seen.has(cursor)) {
        account.parentId = null;
        break;
      }
      seen.add(cursor);
      cursor = accountById.get(cursor)?.parentId ?? null;
      guard += 1;
    }
  }

  const transactions: GncTransaction[] = [];
  for (const txNode of children(bookNode, "transaction")) {
    const slots = parseSlots(txNode);
    const guid = trimmedChild(txNode, "id");
    if (!guid) throw new AccountingError("E_IMPORT_INVALID", "transaction is missing trn:id");
    const id = exportSafeId(slots["sure-accounting-id"] ?? guid);
    if (!id) throw new AccountingError("E_IMPORT_INVALID", "transaction id is empty or too long");
    const currency = parseCommodityRef(child(txNode, "currency"), `transaction "${id}"`);
    const postedNode = child(txNode, "date-posted");
    const postedText =
      postedNode ? trimmedChild(postedNode, "date") ?? undefined : undefined;
    if (!postedText) throw new AccountingError("E_IMPORT_INVALID", `transaction "${id}" is missing date-posted`);
    const postDate = gncTimestampToIsoDate(postedText, `transaction "${id}" date-posted`);
    const enteredNode = child(txNode, "date-entered");
    const enteredText =
      enteredNode ? trimmedChild(enteredNode, "date") ?? undefined : undefined;
    const enterDate = enteredText
      ? gncTimestampToIsoTimestamp(enteredText, `transaction "${id}" date-entered`)
      : `${postDate}T00:00:00.000Z`;
    const statusRaw = slots["sure-status"] ?? "posted";
    const status = ["draft", "pending_approval", "posting_pending_worm", "posted", "reversed", "voided"].includes(
      statusRaw,
    )
      ? statusRaw
      : "posted";
    const reversesTxId = exportSafeId(slots["sure-reverses-tx-id"]);
    const splits: GncSplit[] = [];
    const splitsContainer = child(txNode, "splits");
    if (!splitsContainer) throw new AccountingError("E_IMPORT_INVALID", `transaction "${id}" has no splits`);
    let splitIndex = 0;
    for (const splitNode of children(splitsContainer, "split")) {
      const splitSlots = parseSlots(splitNode);
      const splitGuid = trimmedChild(splitNode, "id");
      const splitId =
        exportSafeId(splitSlots["sure-accounting-id"] ?? splitGuid) ??
        `${id}-split-${splitIndex}`;
      const accountRefRaw = trimmedChild(splitNode, "account");
      if (!accountRefRaw) throw new AccountingError("E_IMPORT_INVALID", `split "${splitId}" is missing split:account`);
      const accountRef = accountRefRaw.toLowerCase();
      const accountId = accountGuidToId.get(accountRef) ?? exportSafeId(accountRefRaw);
      if (!accountId || !accountById.has(accountId)) {
        throw new AccountingError("E_IMPORT_INVALID", `split "${splitId}" references unknown account "${accountRefRaw}"`);
      }
      const valueRaw = trimmedChild(splitNode, "value");
      const quantityRaw = trimmedChild(splitNode, "quantity");
      if (!valueRaw || !quantityRaw) {
        throw new AccountingError("E_IMPORT_INVALID", `split "${splitId}" is missing split:value or split:quantity`);
      }
      const value = parseGncRational(valueRaw, `split "${splitId}" value`);
      const quantity = parseGncRational(quantityRaw, `split "${splitId}" quantity`);
      const reconcileRaw = trimmedChild(splitNode, "reconciled-state") ?? "n";
      const reconcileState = reconcileRaw === "c" || reconcileRaw === "y" ? reconcileRaw : "n";
      const reconcileDateNode = child(splitNode, "reconcile-date");
      const reconcileDateText = reconcileDateNode ? trimmedChild(reconcileDateNode, "date") : undefined;
      splits.push({
        id: splitId,
        accountId,
        memo: trimmedChild(splitNode, "memo") ?? null,
        action: trimmedChild(splitNode, "action") ?? null,
        reconcileState,
        reconcileDate: reconcileDateText
          ? gncTimestampToIsoDate(reconcileDateText, `split "${splitId}" reconcile-date`)
          : null,
        valueNum: value.num,
        valueDenom: value.denom,
        quantityNum: quantity.num,
        quantityDenom: quantity.denom,
      });
      splitIndex += 1;
    }
    transactions.push({
      id,
      currencyNamespace: currency.namespace,
      currencyMnemonic: currency.mnemonic,
      num: trimmedChild(txNode, "num") ?? null,
      postDate,
      enterDate,
      description:
        childText(txNode, "description") !== undefined
          ? childText(txNode, "description")!.trim() || null
          : null,
      status,
      reversesTxId,
      splits,
    });
  }

  const prices: GncPrice[] = [];
  const priceDb = child(bookNode, "pricedb");
  if (priceDb) {
    let priceIndex = 0;
    for (const priceNode of children(priceDb, "price")) {
      const commodity = parseCommodityRef(child(priceNode, "commodity"), "price commodity");
      const currency = parseCommodityRef(child(priceNode, "currency"), "price currency");
      const timeNode = child(priceNode, "time");
      const timeText = timeNode ? trimmedChild(timeNode, "date") : undefined;
      if (!timeText) throw new AccountingError("E_IMPORT_INVALID", "price is missing price:time");
      const valueRaw = trimmedChild(priceNode, "value");
      if (!valueRaw) throw new AccountingError("E_IMPORT_INVALID", "price is missing price:value");
      const value = parseGncRational(valueRaw, "price value");
      const typeRaw = trimmedChild(priceNode, "type") ?? "last";
      const allowedType = new Set(["bid", "ask", "last", "nav", "transaction"]);
      const id =
        exportSafeId(trimmedChild(priceNode, "id")) ??
        `price-${priceIndex}-${toGncGuid(`${commodity.namespace}:${commodity.mnemonic}:${currency.mnemonic}:${timeText}`).slice(0, 8)}`;
      prices.push({
        id,
        commodityNamespace: commodity.namespace,
        commodityMnemonic: commodity.mnemonic,
        currencyNamespace: currency.namespace,
        currencyMnemonic: currency.mnemonic,
        priceDate: gncTimestampToIsoDate(timeText, "price time"),
        source: trimmedChild(priceNode, "source") ?? null,
        type: allowedType.has(typeRaw) ? typeRaw : "last",
        valueNum: value.num,
        valueDenom: value.denom,
      });
      priceIndex += 1;
    }
  }

  const rootAccountId = exportSafeId(bookSlots["sure-root-account-id"]);
  const rootTemplateId = exportSafeId(bookSlots["sure-root-template-id"]);
  return {
    bookId,
    rootAccountId,
    rootTemplateId,
    commodities,
    accounts,
    transactions,
    prices,
  };
}

function renderSlots(containerPrefix: string, slots: Record<string, string | null | undefined>): string {
  const entries = Object.entries(slots).filter(([, value]) => value !== null && value !== undefined);
  if (entries.length === 0) return "";
  const lines = [`<${containerPrefix}:slots>`];
  for (const [key, value] of entries) {
    lines.push("  <slot>");
    lines.push(`    <slot:key>${escapeXml(key)}</slot:key>`);
    lines.push(`    <slot:value type="string">${escapeXml(String(value))}</slot:value>`);
    lines.push("  </slot>");
  }
  lines.push(`</${containerPrefix}:slots>`);
  return lines.join("\n");
}

function renderCommodityRef(tag: string, namespace: string, mnemonic: string): string {
  return [
    `<${tag}>`,
    `  <cmdty:space>${escapeXml(namespace)}</cmdty:space>`,
    `  <cmdty:id>${escapeXml(mnemonic)}</cmdty:id>`,
    `</${tag}>`,
  ].join("\n");
}

export function serializeGnuCashXml(data: GncBookData): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="utf-8"?>');
  lines.push(
    '<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cd="http://www.gnucash.org/XML/cd" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:price="http://www.gnucash.org/XML/price" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:split="http://www.gnucash.org/XML/split" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:ts="http://www.gnucash.org/XML/ts">',
  );
  lines.push(`  <gnc:count-data cd:type="book">1</gnc:count-data>`);
  lines.push(`  <gnc:count-data cd:type="commodity">${data.commodities.length}</gnc:count-data>`);
  lines.push(`  <gnc:count-data cd:type="account">${data.accounts.length}</gnc:count-data>`);
  lines.push(`  <gnc:count-data cd:type="transaction">${data.transactions.length}</gnc:count-data>`);
  lines.push('  <gnc:book version="2.0.0">');
  lines.push(`    <book:id type="guid">${escapeXml(toGncGuid(data.bookId))}</book:id>`);
  const bookSlots = renderSlots("book", {
    "sure-accounting-id": data.bookId,
    "sure-root-account-id": data.rootAccountId,
    "sure-root-template-id": data.rootTemplateId,
  });
  if (bookSlots) lines.push(bookSlots.replace(/^/gm, "    "));

  for (const commodity of data.commodities) {
    lines.push('    <gnc:commodity version="2.0.0">');
    lines.push(`      <cmdty:space>${escapeXml(commodity.namespace)}</cmdty:space>`);
    lines.push(`      <cmdty:id>${escapeXml(commodity.mnemonic)}</cmdty:id>`);
    if (commodity.fullname) lines.push(`      <cmdty:name>${escapeXml(commodity.fullname)}</cmdty:name>`);
    if (commodity.cusip) lines.push(`      <cmdty:cusip>${escapeXml(commodity.cusip)}</cmdty:cusip>`);
    lines.push(`      <cmdty:fraction>${commodity.fraction.toString()}</cmdty:fraction>`);
    if (commodity.quoteSource) {
      lines.push(`      <cmdty:quote_source>${escapeXml(commodity.quoteSource)}</cmdty:quote_source>`);
    }
    const slots = renderSlots("cmdty", {
      "sure-accounting-id": commodity.id,
      "sure-quote-flag": commodity.quoteFlag ? "true" : null,
    });
    if (slots) lines.push(slots.replace(/^/gm, "      "));
    lines.push("    </gnc:commodity>");
  }

  for (const account of data.accounts) {
    lines.push('    <gnc:account version="2.0.0">');
    lines.push(`      <act:name>${escapeXml(account.name)}</act:name>`);
    lines.push(`      <act:id type="guid">${escapeXml(toGncGuid(account.id))}</act:id>`);
    lines.push(`      <act:type>${escapeXml(account.accountType)}</act:type>`);
    const commodityRef = renderCommodityRef("act:commodity", account.commodityNamespace, account.commodityMnemonic);
    lines.push(commodityRef.replace(/^/gm, "      "));
    lines.push(`      <act:commodity-scu>${account.commodityScu.toString()}</act:commodity-scu>`);
    if (account.code) lines.push(`      <act:code>${escapeXml(account.code)}</act:code>`);
    if (account.description) lines.push(`      <act:description>${escapeXml(account.description)}</act:description>`);
    if (account.placeholder) lines.push("      <act:placeholder>true</act:placeholder>");
    const slots = renderSlots("act", {
      "sure-accounting-id": account.id,
      "sure-normal-balance": account.normalBalance,
      "sure-hidden": account.hidden ? "true" : null,
      "sure-placeholder": account.placeholder ? "true" : null,
      "sure-archived": account.archived ? "true" : null,
      "sure-non-std-scu": account.nonStdScu ? "true" : null,
    });
    if (slots) lines.push(slots.replace(/^/gm, "      "));
    if (account.parentId) {
      lines.push(`      <act:parent type="guid">${escapeXml(toGncGuid(account.parentId))}</act:parent>`);
    }
    lines.push("    </gnc:account>");
  }

  for (const tx of data.transactions) {
    lines.push('    <gnc:transaction version="2.0.0">');
    lines.push(`      <trn:id type="guid">${escapeXml(toGncGuid(tx.id))}</trn:id>`);
    const currencyRef = renderCommodityRef("trn:currency", tx.currencyNamespace, tx.currencyMnemonic);
    lines.push(currencyRef.replace(/^/gm, "      "));
    if (tx.num) lines.push(`      <trn:num>${escapeXml(tx.num)}</trn:num>`);
    lines.push("      <trn:date-posted>");
    lines.push(`        <ts:date>${escapeXml(isoDateToGncTimestamp(tx.postDate))}</ts:date>`);
    lines.push("      </trn:date-posted>");
    lines.push("      <trn:date-entered>");
    lines.push(`        <ts:date>${escapeXml(isoDateToGncTimestamp(tx.enterDate))}</ts:date>`);
    lines.push("      </trn:date-entered>");
    if (tx.description) lines.push(`      <trn:description>${escapeXml(tx.description)}</trn:description>`);
    const slots = renderSlots("trn", {
      "sure-accounting-id": tx.id,
      "sure-status": tx.status !== "posted" ? tx.status : null,
      "sure-reverses-tx-id": tx.reversesTxId,
    });
    if (slots) lines.push(slots.replace(/^/gm, "      "));
    lines.push("      <trn:splits>");
    for (const split of tx.splits) {
      lines.push("        <trn:split>");
      lines.push(`          <split:id type="guid">${escapeXml(toGncGuid(split.id))}</split:id>`);
      if (split.memo) lines.push(`          <split:memo>${escapeXml(split.memo)}</split:memo>`);
      if (split.action) lines.push(`          <split:action>${escapeXml(split.action)}</split:action>`);
      lines.push(`          <split:reconciled-state>${escapeXml(split.reconcileState)}</split:reconciled-state>`);
      if (split.reconcileDate) {
        lines.push("          <split:reconcile-date>");
        lines.push(`            <ts:date>${escapeXml(isoDateToGncTimestamp(split.reconcileDate))}</ts:date>`);
        lines.push("          </split:reconcile-date>");
      }
      lines.push(
        `          <split:value>${escapeXml(formatGncRational(split.valueNum, split.valueDenom))}</split:value>`,
      );
      lines.push(
        `          <split:quantity>${escapeXml(formatGncRational(split.quantityNum, split.quantityDenom))}</split:quantity>`,
      );
      lines.push(`          <split:account type="guid">${escapeXml(toGncGuid(split.accountId))}</split:account>`);
      const splitSlots = renderSlots("split", {
        "sure-accounting-id": split.id,
      });
      if (splitSlots) lines.push(splitSlots.replace(/^/gm, "          "));
      lines.push("        </trn:split>");
    }
    lines.push("      </trn:splits>");
    lines.push("    </gnc:transaction>");
  }

  if (data.prices.length > 0) {
    lines.push('    <gnc:pricedb version="1">');
    for (const price of data.prices) {
      lines.push("      <price>");
      lines.push(`        <price:id type="guid">${escapeXml(toGncGuid(price.id))}</price:id>`);
      const commodityRef = renderCommodityRef(
        "price:commodity",
        price.commodityNamespace,
        price.commodityMnemonic,
      );
      lines.push(commodityRef.replace(/^/gm, "        "));
      const currencyRef = renderCommodityRef(
        "price:currency",
        price.currencyNamespace,
        price.currencyMnemonic,
      );
      lines.push(currencyRef.replace(/^/gm, "        "));
      lines.push("        <price:time>");
      lines.push(`          <ts:date>${escapeXml(isoDateToGncTimestamp(price.priceDate))}</ts:date>`);
      lines.push("        </price:time>");
      if (price.source) lines.push(`        <price:source>${escapeXml(price.source)}</price:source>`);
      lines.push(`        <price:type>${escapeXml(price.type)}</price:type>`);
      lines.push(
        `        <price:value>${escapeXml(formatGncRational(price.valueNum, price.valueDenom))}</price:value>`,
      );
      lines.push("      </price>");
    }
    lines.push("    </gnc:pricedb>");
  }
  lines.push("  </gnc:book>");
  lines.push("</gnc-v2>");
  return `${lines.join("\n")}\n`;
}
