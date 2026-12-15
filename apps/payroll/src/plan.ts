/**
 * Payroll plans: validated, registry-checked, batched, and hashed so a run
 * can tell exactly which plan its state belongs to.
 */
import { createHash } from "node:crypto";

import { MAX_BATCH_PAYMENTS, MAX_MEMO_TRANSFER_INPUTS, MAX_TRANSACTION_BYTES, encodeMemo, toBaseUnits } from "@ringstack/core";
import type { Cluster } from "@ringstack/core/receipt";
import { isAddress } from "@solana/kit";

import type { CsvRow } from "./csv.ts";

export const PLAN_VERSION = 1;

export interface PlanPayment {
  /** CSV line, for cross-referencing. */
  readonly line: number;
  readonly recipient: string;
  /** Base units, decimal string. */
  readonly amount: string;
  /** As written in the CSV. */
  readonly amountUi: string;
  readonly memo?: string;
}

export interface PlanBatch {
  readonly id: string;
  /** Base units, decimal string. */
  readonly total: string;
  readonly payments: readonly PlanPayment[];
}

export type SkipReason = "not_registered";

export interface SkippedPayment {
  readonly line: number;
  readonly recipient: string;
  readonly amountUi: string;
  readonly reason: SkipReason;
}

export interface Plan {
  readonly version: number;
  /** Hash of everything below except `createdAt` and `notes`. */
  readonly planId: string;
  readonly cluster: Cluster;
  readonly treasury: string;
  readonly mint: string;
  readonly decimals: number;
  readonly csvSha256: string;
  readonly createdAt: string;
  readonly batches: readonly PlanBatch[];
  readonly skipped: readonly SkippedPayment[];
  readonly totals: { readonly payees: number; readonly amount: string; readonly batches: number };
  /** Human-readable pre-flight findings. */
  readonly notes: readonly string[];
}

export class PlanError extends Error {
  override name = "PlanError";
}

/** Validate rows into payments. Collects every problem before throwing. */
export function validateRows(rows: readonly CsvRow[], decimals: number): PlanPayment[] {
  const errors: string[] = [];
  const out: PlanPayment[] = [];
  for (const r of rows) {
    if (!isAddress(r.address)) {
      errors.push(`line ${r.line}: ${JSON.stringify(r.address)} is not a Solana address`);
      continue;
    }
    let amount: bigint;
    try {
      amount = toBaseUnits(r.amount, decimals);
    } catch (e) {
      errors.push(`line ${r.line}: ${(e as Error).message}`);
      continue;
    }
    if (r.memo !== undefined) {
      try {
        encodeMemo(r.memo);
      } catch (e) {
        errors.push(`line ${r.line}: memo ${(e as Error).message}`);
        continue;
      }
    }
    out.push({
      line: r.line,
      recipient: r.address,
      amount: amount.toString(),
      amountUi: r.amount,
      ...(r.memo === undefined ? {} : { memo: r.memo }),
    });
  }
  if (errors.length > 0) throw new PlanError(`invalid CSV:\n  ${errors.join("\n  ")}`);
  return out;
}

/**
 * Signed size of a batch transaction, from devnet measurements (scripts/measure-batch-size.ts, within a
 * few bytes): outputs are padded to 8 or 16 slots, each memo adds an encrypted message, and inputs pad
 * to 1, 2, 4, 5…8 slots. Recipients' addresses and amounts don't change it.
 */
export function estimateBatchBytes(payees: number, memos: number, inputs: number): number {
  const inputSlots = inputs === 3 ? 4 : inputs;
  const base = payees + 1 <= 8 ? 742 + 157 * payees : 2632 + 31 * payees;
  return base + 67 * memos + 66 * (inputSlots - 1);
}

/** The estimate is within a few bytes of devnet; batches keep this much spare so a near miss still sends. */
export const SIZE_MARGIN = 16;
const BATCH_BYTES = MAX_TRANSACTION_BYTES - SIZE_MARGIN;

/** Inputs every planned batch must have room for; the run may spend more where a batch is small enough. */
export const PLANNED_INPUTS = 4;

/** Most inputs `batch` can spend and still fit in one transaction (at least PLANNED_INPUTS for planned batches). */
export function maxInputsFor(batch: { payments: readonly { memo?: string }[] }): number {
  const memos = batch.payments.filter((p) => p.memo !== undefined).length;
  let k = 0;
  while (k < MAX_MEMO_TRANSFER_INPUTS && estimateBatchBytes(batch.payments.length, memos, k + 1) <= BATCH_BYTES) k++;
  return k;
}

const fits = (g: readonly PlanPayment[]) =>
  estimateBatchBytes(g.length, g.filter((p) => p.memo !== undefined).length, PLANNED_INPUTS) <= BATCH_BYTES;

/**
 * First-fit batching in CSV order: each payment goes into the first batch
 * with room (payee count, and transaction size with PLANNED_INPUTS inputs) that does not already pay the same
 * recipient. Deterministic.
 */
export function batchPayments(payments: readonly PlanPayment[], maxPerBatch = MAX_BATCH_PAYMENTS): PlanBatch[] {
  if (maxPerBatch < 1 || maxPerBatch > MAX_BATCH_PAYMENTS) {
    throw new PlanError(`max per batch must be 1–${MAX_BATCH_PAYMENTS}`);
  }
  const groups: PlanPayment[][] = [];
  for (const p of payments) {
    let group = groups.find(
      (g) =>
        g.length < maxPerBatch &&
        fits([...g, p]) &&
        !g.some((q) => q.recipient === p.recipient),
    );
    if (group === undefined) {
      group = [];
      groups.push(group);
    }
    group.push(p);
  }
  return groups.map((g, i) => ({
    id: `b${String(i + 1).padStart(3, "0")}`,
    total: g.reduce((s, p) => s + BigInt(p.amount), 0n).toString(),
    payments: g,
  }));
}

type PlanBody = Omit<Plan, "planId" | "createdAt" | "notes">;

export function planId(body: PlanBody): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
}

export interface BuildPlanInput {
  readonly rows: readonly CsvRow[];
  readonly csvText: string;
  readonly cluster: Cluster;
  readonly treasury: string;
  readonly mint: string;
  readonly decimals: number;
  readonly maxPerBatch?: number;
  readonly isRegistered: (address: string) => Promise<boolean>;
  readonly now?: Date;
}

export async function buildPlan(input: BuildPlanInput): Promise<Omit<Plan, "notes">> {
  const payments = validateRows(input.rows, input.decimals);
  const registered = new Map<string, boolean>();
  for (const address of new Set(payments.map((p) => p.recipient))) {
    registered.set(address, await input.isRegistered(address));
  }
  const payable = payments.filter((p) => registered.get(p.recipient));
  const skipped: SkippedPayment[] = payments
    .filter((p) => !registered.get(p.recipient))
    .map((p) => ({ line: p.line, recipient: p.recipient, amountUi: p.amountUi, reason: "not_registered" }));
  const batches = batchPayments(payable, input.maxPerBatch);
  const body: PlanBody = {
    version: PLAN_VERSION,
    cluster: input.cluster,
    treasury: input.treasury,
    mint: input.mint,
    decimals: input.decimals,
    csvSha256: createHash("sha256").update(input.csvText).digest("hex"),
    batches,
    skipped,
    totals: {
      payees: payable.length,
      amount: payable.reduce((s, p) => s + BigInt(p.amount), 0n).toString(),
      batches: batches.length,
    },
  };
  return { ...body, planId: planId(body), createdAt: (input.now ?? new Date()).toISOString() };
}

/** Parse plan.json and check its hash, so an edited plan is never run. */
export function loadPlan(text: string): Plan {
  const plan = JSON.parse(text) as Plan;
  if (plan.version !== PLAN_VERSION) throw new PlanError(`unsupported plan version ${plan.version}`);
  const { planId: id, createdAt: _c, notes: _n, ...body } = plan;
  if (planId(body) !== id) throw new PlanError("plan.json was modified after planning (planId mismatch); re-run plan");
  return plan;
}

/** `base` base units as a UI amount with `decimals` places, trailing zeros dropped. */
export function formatUnits(base: string | bigint, decimals: number): string {
  const s = BigInt(base).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export interface Preflight {
  readonly notes: string[];
  /** The treasury can't cover the plan; running would fail partway. */
  readonly shortfall: boolean;
}

/** Pre-flight findings for a plan against the treasury's spendable UTXOs (amounts in base units). */
export function preflight(plan: Omit<Plan, "notes">, utxoAmounts: readonly bigint[]): Preflight {
  const ui = (v: bigint) => formatUnits(v, plan.decimals);
  const notes: string[] = [];
  const balance = utxoAmounts.reduce((s, a) => s + a, 0n);
  const total = BigInt(plan.totals.amount);
  if (balance < total) {
    notes.push(`Treasury holds ${ui(balance)}, the plan pays ${ui(total)}: deposit ${ui(total - balance)} more before running.`);
  }
  if (plan.batches.length > 1 && utxoAmounts.length < plan.batches.length) {
    notes.push(
      `Treasury has ${utxoAmounts.length} spendable UTXO(s) for ${plan.batches.length} batches, so batches will run one after another. ` +
        `To run them concurrently: payroll split --keypair <treasury> --parts ${plan.batches.length}`,
    );
  }
  if (plan.skipped.length > 0) {
    notes.push(`${plan.skipped.length} payee(s) are not registered for private payments and were skipped.`);
  }
  return { notes, shortfall: balance < total };
}
