// SPDX-License-Identifier: MIT
// Phase 6A report projection gate: deterministic sure-document render of a
// 100-row Trial Balance and 100-row GL Detail, 5-run median < 10 ms.
// Each run measures 25 individual renders after warmup; the reported value is
// the median across the 5 runs (and the median render inside each run).

import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { renderReportPayload } from "../packages/reports/dist/index.js";

const BUDGET_MS = Number(process.env.SURE_ACCOUNTING_REPORT_BUDGET_MS ?? "10");
const RUNS = Number(process.env.SURE_ACCOUNTING_REPORT_BENCH_RUNS ?? "5");
const ITERATIONS = Number(process.env.SURE_ACCOUNTING_REPORT_BENCH_ITERATIONS ?? "25");
const WARMUP = 5;

const scope = { companyId: "default", bookId: "bench-book", bookName: "Benchmark Book" };
const currency = { id: "currency-usd", mnemonic: "USD", fraction: "100", decimals: 2 };
const wire = (num, denom = 1) => ({ num: String(num), denom: String(denom) });

function trialBalancePayload() {
  const accounts = [];
  for (let index = 0; index < 50; index += 1) {
    accounts.push({
      accountId: `debit-${index}`,
      code: `1${String(index).padStart(3, "0")}`,
      name: `Debit Account ${index + 1}`,
      accountType: "ASSET",
      normalBalance: "DEBIT",
      balance: wire(100),
      debit: wire(100),
      credit: wire(0),
    });
  }
  for (let index = 0; index < 50; index += 1) {
    accounts.push({
      accountId: `credit-${index}`,
      code: `2${String(index).padStart(3, "0")}`,
      name: `Credit Account ${index + 1}`,
      accountType: "LIABILITY",
      normalBalance: "CREDIT",
      balance: wire(-100),
      debit: wire(0),
      credit: wire(100),
    });
  }
  return {
    reportType: "trial-balance",
    title: "Trial Balance",
    generatedAt: "2026-12-31",
    scope,
    currency,
    basis: "adjusted",
    asOf: "2026-12-31",
    comparative: false,
    comparativeAsOf: null,
    statuses: ["posted"],
    accounts,
    totals: {
      balance: wire(0),
      debit: wire(5000),
      credit: wire(5000),
      priorBalance: wire(0),
      priorDebit: wire(0),
      priorCredit: wire(0),
    },
  };
}

function glDetailPayload() {
  const entries = [];
  let running = 0n;
  let debitTotal = 0n;
  let creditTotal = 0n;
  for (let index = 0; index < 100; index += 1) {
    const isDebit = index % 2 === 0;
    const amount = isDebit ? 10n : -4n;
    running += amount;
    if (amount > 0n) debitTotal += amount;
    else creditTotal += -amount;
    entries.push({
      splitId: `split-${index}`,
      txId: `tx-${String(index).padStart(4, "0")}`,
      postDate: `2026-01-${String((index % 28) + 1).padStart(2, "0")}`,
      num: `JE-${index + 1}`,
      description: `Benchmark detail line ${index + 1}`,
      memo: "",
      reconcileState: "n",
      txStatus: "posted",
      debit: wire(amount > 0n ? amount : 0n),
      credit: wire(amount < 0n ? -amount : 0n),
      amount: wire(amount),
      runningBalance: wire(running),
    });
  }
  return {
    reportType: "gl-detail",
    title: "General Ledger Detail",
    generatedAt: "2026-01-31",
    scope,
    currency,
    fromDate: "2026-01-01",
    toDate: "2026-01-31",
    statuses: ["posted"],
    accounts: [
      {
        accountId: "bench-account",
        code: "1010",
        name: "Benchmark Account",
        accountType: "BANK",
        normalBalance: "DEBIT",
        openingBalance: wire(0),
        closingBalance: wire(running),
        debitTotal: wire(debitTotal),
        creditTotal: wire(creditTotal),
        entries,
      },
    ],
    totals: {
      openingBalance: wire(0),
      closingBalance: wire(running),
      debitTotal: wire(debitTotal),
      creditTotal: wire(creditTotal),
    },
  };
}

const cases = [
  { name: "100-row Trial Balance", payload: trialBalancePayload() },
  { name: "100-row GL Detail", payload: glDetailPayload() },
];

for (const item of cases) {
  // Tear down anything the renderer initializes before warming.
  for (let index = 0; index < WARMUP; index += 1) renderReportPayload(item.payload, { format: "html" });
}

let failed = false;
for (const item of cases) {
  const runMedians = [];
  for (let run = 0; run < RUNS; run += 1) {
    const times = [];
    for (let index = 0; index < ITERATIONS; index += 1) {
      const started = performance.now();
      const artifact = renderReportPayload(item.payload, { format: "html" });
      times.push(performance.now() - started);
      if (run === 0 && index === 0) {
        if (!artifact.html.includes("@page")) throw new Error(`${item.name}: missing @page`);
        if (artifact.sheets.length !== artifact.sheetCount) throw new Error(`${item.name}: sheet count mismatch`);
        if (artifact.sheets.length < 1) throw new Error(`${item.name}: no sheets`);
        const digest = createHash("sha256").update(artifact.html, "utf8").digest("hex");
        const second = renderReportPayload(item.payload, { format: "html" });
        if (second.html !== artifact.html) throw new Error(`${item.name}: non-deterministic render`);
        if (digest !== createHash("sha256").update(second.html, "utf8").digest("hex")) {
          throw new Error(`${item.name}: digest mismatch`);
        }
      }
    }
    times.sort((left, right) => left - right);
    runMedians.push(times[Math.floor(times.length / 2)]);
  }
  const sorted = [...runMedians].sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)];
  const pass = median < BUDGET_MS;
  console.log(`${item.name} · sure-document deterministic projection`);
  console.log("  run | median ms");
  console.log("  ----+----------");
  runMedians.forEach((value, index) => console.log(`  ${String(index + 1).padStart(3)} | ${value.toFixed(3)}`));
  console.log(`  median ${median.toFixed(3)} ms · budget < ${BUDGET_MS} ms · ${pass ? "PASS" : "FAIL"}`);
  if (!pass) {
    failed = true;
    console.error(`E_REPORT_BENCH_BUDGET: ${item.name} median ${median.toFixed(3)} ms exceeds ${BUDGET_MS} ms`);
  }
}
if (failed) process.exit(1);
