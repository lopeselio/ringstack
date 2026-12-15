import { describe, expect, it } from "vitest";

import { MAX_BATCH_WEIGHT, batchPayments, formatUnits, preflight, type Plan, type PlanPayment } from "../src/plan.ts";

const plan = (amount: string, batches: number, skipped = 0): Omit<Plan, "notes"> => ({
  version: 1,
  planId: "x",
  cluster: "devnet",
  treasury: "T",
  mint: "11111111111111111111111111111111",
  decimals: 9,
  csvSha256: "",
  createdAt: "",
  batches: Array.from({ length: batches }, (_, i) => ({ id: `b${i}`, total: "0", payments: [] })),
  skipped: Array.from({ length: skipped }, (_, i) => ({ line: i, recipient: "R", amountUi: "1", reason: "not_registered" as const })),
  totals: { payees: 0, amount, batches },
});

describe("formatUnits", () => {
  it("drops trailing zeros and pads small values", () => {
    expect(formatUnits(1_500_000_000n, 9)).toBe("1.5");
    expect(formatUnits("1000", 9)).toBe("0.000001");
    expect(formatUnits(0n, 9)).toBe("0");
  });
});

describe("preflight", () => {
  it("is quiet when the treasury covers a single batch", () => {
    expect(preflight(plan("100", 1), [200n])).toEqual({ notes: [], shortfall: false });
  });
  it("reports a shortfall with the missing amount", () => {
    const r = preflight(plan("3000000000", 1), [1_000_000_000n]);
    expect(r.shortfall).toBe(true);
    expect(r.notes[0]).toContain("deposit 2 more");
  });
  it("suggests a split when batches outnumber UTXOs, and counts skipped payees", () => {
    const r = preflight(plan("10", 3, 2), [100n]);
    expect(r.shortfall).toBe(false);
    expect(r.notes.join(" ")).toMatch(/--parts 3/);
    expect(r.notes.join(" ")).toMatch(/2 payee\(s\) are not registered/);
  });
});

describe("batch size budget", () => {
  const pay = (i: number, memo?: string): PlanPayment => ({
    line: i + 2, recipient: `R${i}`, amount: "1", amountUi: "0.000000001", ...(memo === undefined ? {} : { memo }),
  });
  it("keeps all-memo batches at 13 payees", () => {
    const batches = batchPayments(Array.from({ length: 17 }, (_, i) => pay(i, "Payroll 2026-12")));
    expect(batches.map((b) => b.payments.length)).toEqual([13, 4]);
    for (const b of batches) expect(b.payments.length + b.payments.filter((p) => p.memo).length).toBeLessThanOrEqual(MAX_BATCH_WEIGHT);
  });
  it("still fills 15 when few payees have memos", () => {
    const batches = batchPayments(Array.from({ length: 18 }, (_, i) => pay(i, i % 3 === 0 ? "m" : undefined)));
    expect(batches.map((b) => b.payments.length)).toEqual([15, 3]);
  });
});
