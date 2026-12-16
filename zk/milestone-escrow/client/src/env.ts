/**
 * The few `@ringstack/core` helpers this client needs, typed against the SDK it pins.
 *
 * This client stays on `@heliuslabs/spr` 0.9.0-alpha while the rest of the repo is on 0.10: its wasm
 * module comes from the 0.8 Rust crates, which hand the SDK a raw witness, and 0.10 expects named
 * proof inputs. Since core is on 0.10, its client-typed helpers can't be shared until the Rust side
 * moves. Devnet's pool also needs an attestation on every proof now, which these programs can't
 * carry until an `spr-program` release includes it, so this client doesn't work on devnet yet.
 */
import { readFile } from "node:fs/promises";

import { ShieldedKeypair, SigningKey, type Bytes32, type SprClientConfig } from "@heliuslabs/spr";
import { SignedTeePolicy, type SprClient } from "@heliuslabs/spr/client";
import { DEVNET, expandHome, funderPath, networkFromEnv } from "@ringstack/core";
import { getTransferSolInstruction } from "@solana-program/system";
import { lamports, type Address, type TransactionSigner } from "@solana/kit";

import { sendAndConfirmFactory } from "./escrow.ts";

/** The SDK client config from ZOLANA_* and API_KEY, as core's `clientConfigFromEnv` builds it. */
export function clientConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SprClientConfig {
  if (networkFromEnv(env) !== "devnet") throw new Error("this client runs on devnet only");
  const apiKey = env["API_KEY"]?.trim();
  const rpcUrl = env["ZOLANA_RPC_URL"]?.trim() || DEVNET.rpcUrl;
  if (!apiKey && rpcUrl === DEVNET.rpcUrl) throw new Error("devnet requires API_KEY (or a ZOLANA_RPC_URL that embeds one)");
  return Object.freeze({
    solanaRpcUrl: apiKey ? `${rpcUrl}/?api-key=${apiKey}` : rpcUrl,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork("devnet"),
  });
}

/** Parse a Solana CLI keypair file body (JSON array of 64 bytes: seed || pubkey) into its seed. */
export function parseSolanaKeypairJson(body: string): Bytes32 {
  const secret: unknown = JSON.parse(body);
  if (!Array.isArray(secret) || secret.length !== 64 || secret.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
    throw new Error("expected a Solana CLI keypair: JSON array of 64 bytes");
  }
  return Uint8Array.from(secret.slice(0, 32)) as Bytes32;
}

/** A shielded keypair whose signing key is the given Solana keypair file. */
export async function loadShieldedKeypair(path: string): Promise<ShieldedKeypair> {
  const seed = parseSolanaKeypairJson(await readFile(expandHome(path), "utf8"));
  try {
    return ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(seed));
  } finally {
    seed.fill(0);
  }
}

/** Send `amount` lamports to `to` from ZOLANA_FUNDER_KEYPAIR (devnet's faucet is rate-limited). */
export async function fund(client: SprClient, to: Address, amount: bigint, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = funderPath(env);
  if (path === undefined) throw new Error("set ZOLANA_FUNDER_KEYPAIR to a funded devnet keypair");
  const source: TransactionSigner = (await loadShieldedKeypair(path)).toSolanaSigner();
  await sendAndConfirmFactory(client, source)([getTransferSolInstruction({ source, destination: to, amount: lamports(amount) })]);
}
