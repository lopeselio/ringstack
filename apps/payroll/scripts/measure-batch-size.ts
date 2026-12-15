/**
 * Measure signed batch sizes against the 4096-byte limit without sending anything: each candidate is
 * built, proved and signed, then aborted in beforeSend (or refused as too large before it).
 *
 *   ZOLANA_NETWORK=devnet tsx --env-file-if-exists=../../.env scripts/measure-batch-size.ts <treasury.json> <team.json>
 *
 * Prints bytes for payees × memos × inputs; needs as many spendable notes as the largest input count.
 */
import { readFileSync } from "node:fs";
import { address } from "@solana/kit";
import { SOL_MINT, createSprClient, initializePoseidon } from "@heliuslabs/spr";
import {
  RingSession,
  TransactionTooLargeError,
  clientConfigFromEnv,
  encodeMemo,
  loadShieldedKeypair,
  spendableUtxos,
} from "@ringstack/core";

const [treasuryPath, teamPath] = process.argv.slice(2);
if (!treasuryPath || !teamPath) throw new Error("usage: measure-batch-size.ts <treasury.json> <team.json>");
const team: { address: string }[] = JSON.parse(readFileSync(teamPath, "utf8")).team;

await initializePoseidon();
const client = await createSprClient(clientConfigFromEnv());
const session = await RingSession.open(client, await loadShieldedKeypair(treasuryPath));
await session.sync();
const notes = spendableUtxos(session.wallet, SOL_MINT);
console.log(`notes: ${notes.map((n) => n.utxo.amount).join(", ")}`);

class Abort extends Error {}
async function size(payees: number, memos: number, inputs: number): Promise<number> {
  const payments = team.slice(0, payees).map((m, i) => ({
    recipient: address(m.address),
    amount: 1000n,
    ...(i < memos ? { memo: encodeMemo("Payroll 2026-12") } : {}),
  }));
  let bytes = 0;
  try {
    await session.transferMany(payments, {
      inputs: notes.slice(0, inputs),
      beforeSend: (info) => {
        bytes = info.bytes;
        throw new Abort();
      },
    });
  } catch (e) {
    if (e instanceof TransactionTooLargeError) return e.bytes;
    if (!(e instanceof Abort)) throw e;
  }
  return bytes;
}

const grid = (process.env["GRID"] ?? "1:0:1,15:0:1,15:15:1,13:13:1,13:13:2,13:13:3,13:13:4,1:1:1,1:1:2,1:1:4,15:5:1,15:5:2")
  .split(",")
  .map((s) => s.split(":").map(Number) as [number, number, number]);
for (const [p, m, k] of grid) {
  if (k > notes.length) continue;
  const b = await size(p, m, k);
  console.log(`payees ${String(p).padStart(2)}  memos ${String(m).padStart(2)}  inputs ${k}  ${b} bytes${b > 4096 ? "  OVER" : ""}`);
}
process.exit(0);
