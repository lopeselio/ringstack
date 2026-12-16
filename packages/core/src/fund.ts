/**
 * Funding test wallets with SOL. Localnet uses airdrops. On devnet the faucet
 * is rate-limited, so set ZOLANA_FUNDER_KEYPAIR to a funded Solana keypair
 * file and every `fund` becomes a transfer from it.
 *
 * Throwaway wallets end a run with SOL still in their public balance. Pass the
 * wallet's signer to `fund`, and `returnFunds` sends that balance back to the
 * funder at the end. SOL deposited into the pool stays there.
 */
import { isAbsolute, resolve } from "node:path";

import { getTransferSolInstruction } from "@solana-program/system";
import { lamports, type Address, type TransactionSigner } from "@solana/kit";

import { loadShieldedKeypair } from "./keys.ts";
import { sendAndConfirmFactory, type SprClient } from "./send.ts";

let funder: Promise<TransactionSigner | undefined> | undefined;
/** Wallets funded from the funder whose signer `fund` was given, by address. */
const funded = new Map<Address, TransactionSigner>();

/**
 * A relative ZOLANA_FUNDER_KEYPAIR is relative to where the command was typed.
 * `pnpm --filter <pkg> <script>` runs the script inside the package, so resolve
 * against INIT_CWD, which pnpm sets to the invoking directory.
 */
export function funderPath(env: NodeJS.ProcessEnv): string | undefined {
  const path = env["ZOLANA_FUNDER_KEYPAIR"]?.trim();
  if (!path) return undefined;
  return isAbsolute(path) ? path : resolve(env["INIT_CWD"] ?? process.cwd(), path);
}

function funderFromEnv(env: NodeJS.ProcessEnv): Promise<TransactionSigner | undefined> {
  const path = funderPath(env);
  funder ??= path ? loadShieldedKeypair(path).then((k) => k.toSolanaSigner()) : Promise.resolve(undefined);
  return funder;
}

/**
 * Send `amount` lamports to `to`: from ZOLANA_FUNDER_KEYPAIR when set, else by airdrop.
 * Given the wallet's signer rather than its address, `returnFunds` can send what's left back.
 */
export async function fund(
  client: SprClient,
  to: Address | TransactionSigner,
  amount: bigint,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const signer = typeof to === "string" ? undefined : to;
  const destination = signer?.address ?? (to as Address);
  const source = await funderFromEnv(env);
  if (source === undefined) {
    await client.confirmTransaction(await client.solanaRpc.requestAirdrop(destination, lamports(amount)).send());
    return;
  }
  await sendAndConfirmFactory(client, source, { computeUnitLimit: 10_000 })([
    getTransferSolInstruction({ source, destination, amount }),
  ]);
  if (signer !== undefined && signer.address !== source.address) funded.set(signer.address, signer);
}

/** Wallets per transaction: each signs, and every signature adds to the size. */
const RETURN_BATCH = 6;

/**
 * Send the whole public balance of every wallet `fund` was given a signer for
 * back to the funder, which pays the fees. Returns the lamports recovered. A
 * no-op without a funder. Call it at the end of a run, after the wallets are done.
 *
 * Cleanup never fails a run: a batch that doesn't land is logged and skipped,
 * and its wallets stay remembered, so calling this again retries them.
 */
export async function returnFunds(client: SprClient, env: NodeJS.ProcessEnv = process.env): Promise<bigint> {
  if (funded.size === 0) return 0n;
  let destination: TransactionSigner | undefined;
  try {
    destination = await funderFromEnv(env);
  } catch (error) {
    console.warn(`returnFunds: funder unavailable, ${funded.size} wallets kept their SOL: ${String(error)}`);
    return 0n;
  }
  if (destination === undefined) return 0n;
  const to = destination.address;
  const send = sendAndConfirmFactory(client, destination, { computeUnitLimit: 2_000 * RETURN_BATCH });
  return returnInBatches(
    funded,
    async (address) => (await client.solanaRpc.getBalance(address).send()).value,
    (owed) => send(owed.map(({ wallet, amount }) => getTransferSolInstruction({ source: wallet, destination: to, amount }))),
  );
}

/**
 * Empty `wallets` in batches of `RETURN_BATCH`: read each balance, send the non-zero ones in one
 * transaction, and forget a batch's wallets only once it lands. A failed batch is logged, kept, and skipped.
 */
export async function returnInBatches(
  wallets: Map<Address, TransactionSigner>,
  balanceOf: (address: Address) => Promise<bigint>,
  sendBatch: (owed: readonly { wallet: TransactionSigner; amount: bigint }[]) => Promise<unknown>,
): Promise<bigint> {
  const all = [...wallets.values()];
  let recovered = 0n;
  for (let i = 0; i < all.length; i += RETURN_BATCH) {
    const batch = all.slice(i, i + RETURN_BATCH);
    try {
      const balances = await Promise.all(batch.map((w) => balanceOf(w.address)));
      const owed = batch.map((wallet, j) => ({ wallet, amount: balances[j] ?? 0n })).filter((w) => w.amount > 0n);
      if (owed.length > 0) await sendBatch(owed);
      for (const w of batch) wallets.delete(w.address);
      recovered += owed.reduce((sum, w) => sum + w.amount, 0n);
    } catch (error) {
      console.warn(`returnFunds: ${batch.length} wallets kept their SOL: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return recovered;
}
