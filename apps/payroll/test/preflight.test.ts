import { describe, expect, it } from "vitest";

import { PLANNED_INPUTS, SIZE_MARGIN, batchPayments, estimateBatchBytes, maxInputsFor, formatUnits, preflight, type Plan, type PlanPayment } from "../src/plan.ts";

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

describe("batch size", () => {
  const pay = (i: number, memo?: string): PlanPayment => ({
    line: i + 2, recipient: `R${i}`, amount: "1", amountUi: "0.000000001", ...(memo === undefined ? {} : { memo }),
  });
  // Signed sizes measured on devnet (scripts/measure-batch-size.ts): [payees, memos, inputs, bytes].
  const measured: [number, number, number, number][] = [
    [1, 0, 1, 899], [7, 7, 1, 2310], [8, 0, 1, 2880], [15, 0, 1, 3097], [15, 15, 1, 4102], [13, 13, 1, 3906],
    [13, 13, 2, 3972], [13, 13, 3, 4104], [13, 13, 4, 4104], [12, 12, 4, 4006], [15, 5, 2, 3498],
    [1, 0, 5, 1163], [1, 0, 8, 1361], [15, 0, 8, 3559], [10, 10, 8, 4074], [11, 11, 8, 4172],
  ];
  it("estimates within a few bytes of devnet", () => {
    for (const [p, m, k, bytes] of measured) expect(Math.abs(estimateBatchBytes(p, m, k) - bytes)).toBeLessThanOrEqual(8);
  });
  it("keeps all-memo batches at 12 payees, so 4 inputs still fit", () => {
    const batches = batchPayments(Array.from({ length: 17 }, (_, i) => pay(i, "Payroll 2026-12")));
    expect(batches.map((b) => b.payments.length)).toEqual([12, 5]);
    for (const b of batches) expect(maxInputsFor(b)).toBeGreaterThanOrEqual(PLANNED_INPUTS);
  });
  it("still fills 15 when few payees have memos", () => {
    const batches = batchPayments(Array.from({ length: 18 }, (_, i) => pay(i, i % 3 === 0 ? "m" : undefined)));
    expect(batches.map((b) => b.payments.length)).toEqual([15, 3]);
  });
  it("keeps a margin below the limit for every batch it allows", () => {
    for (let p = 1; p <= 15; p++)
      for (let m = 0; m <= p; m++) {
        const k = maxInputsFor({ payments: Array.from({ length: p }, (_, i) => (i < m ? { memo: "m" } : {})) });
        if (k > 0) expect(estimateBatchBytes(p, m, k)).toBeLessThanOrEqual(4096 - SIZE_MARGIN);
      }
  });
  it("lets small batches spend up to 8 notes", () => {
    expect(maxInputsFor({ payments: [{}, {}] })).toBe(8);
    expect(maxInputsFor({ payments: Array.from({ length: 12 }, () => ({ memo: "m" })) })).toBe(5);
  });
});
