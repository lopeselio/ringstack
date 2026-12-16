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
 */
export async function returnFunds(client: SprClient, env: NodeJS.ProcessEnv = process.env): Promise<bigint> {
  const destination = await funderFromEnv(env);
  if (destination === undefined || funded.size === 0) return 0n;
  const wallets = [...funded.values()];
  funded.clear();
  const balances = await Promise.all(wallets.map(async (w) => (await client.solanaRpc.getBalance(w.address).send()).value));
  const owed = wallets.map((wallet, i) => ({ wallet, amount: balances[i] ?? 0n })).filter((w) => w.amount > 0n);
  const send = sendAndConfirmFactory(client, destination, { computeUnitLimit: 2_000 * RETURN_BATCH });
  let recovered = 0n;
  for (let i = 0; i < owed.length; i += RETURN_BATCH) {
    const batch = owed.slice(i, i + RETURN_BATCH);
    await send(batch.map(({ wallet, amount }) => getTransferSolInstruction({ source: wallet, destination: destination.address, amount })));
    recovered += batch.reduce((sum, w) => sum + w.amount, 0n);
  }
  return recovered;
}
