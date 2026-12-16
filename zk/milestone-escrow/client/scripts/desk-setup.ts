/**
 * Sets up the escrow desk's people in .desk/: a funder, a payee and three
 * approvers, each with a fresh key. Funds the funder and the payee from
 * ZOLANA_FUNDER_KEYPAIR and deposits into the funder's private balance.
 *
 *   ZOLANA_NETWORK=devnet ZOLANA_FUNDER_KEYPAIR=.devnet/funder.json \
 *     pnpm --filter @ringstack/milestone-escrow-client desk:setup [--force]
 *
 * About 0.21 SOL: 0.12 deposited, the rest for a deposit from the page and fees.
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { DepositAsset, depositInstruction } from "@heliuslabs/spr/interface";
import { networkFromEnv } from "@ringstack/core";

import { clientConfigFromEnv, fund, loadShieldedKeypair } from "../src/env.ts";

import { sendAndConfirmFactory } from "../src/escrow.ts";

const dir = resolve(process.env["DESK_DIR"] ?? resolve(import.meta.dirname, "../.desk"));
if (existsSync(dir) && !process.argv.includes("--force")) {
  console.error(`${dir} already exists; rerun with --force to start over (forgets its escrow and keys)`);
  process.exit(1);
}
if (networkFromEnv() !== "devnet") console.error("note: the desk is meant for devnet");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true, mode: 0o700 });

function writeSolanaKeypair(name: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  writeFileSync(join(dir, name), JSON.stringify([...seed, ...pub]), { mode: 0o600 });
}
for (const name of ["funder.json", "payee.json", "approver-a.json", "approver-b.json", "approver-c.json"]) writeSolanaKeypair(name);

await initializePoseidon();
const client = await createSprClient(clientConfigFromEnv());
const funder = await loadShieldedKeypair(join(dir, "funder.json"));
const payee = await loadShieldedKeypair(join(dir, "payee.json"));
const funderSigner = funder.toSolanaSigner();

// 0.12 deposited, and enough left in the public wallet for a 0.05 deposit from the page plus fees.
await fund(client, funderSigner.address, 200_000_000n);
await fund(client, payee.toSolanaSigner().address, 10_000_000n); // fees for releases the payee sends
const address = funder.shieldedAddress();
const slot = await sendAndConfirmFactory(client, funderSigner)([
  await depositInstruction({
    tree: client.tree,
    depositor: funderSigner,
    deposits: [{ asset: DepositAsset.sol(), viewTag: address.confidentialViewTag(), recipientOwnerHash: address.ownerHash(), amount: 120_000_000n }],
  }),
]);

writeFileSync(
  join(dir, "desk.json"),
  JSON.stringify(
    {
      names: {
        funder: "Northwind Grants",
        payee: "Kestrel Studio",
        approvers: {
          a: { name: "Maya", role: "Program lead" },
          b: { name: "Theo", role: "Technical reviewer" },
          c: { name: "Iris", role: "Community steward" },
        },
      },
      slot: slot.toString(),
    },
    null,
    2,
  ),
);
console.log(JSON.stringify({ msg: "escrow desk ready", dir, funder: funderSigner.address, deposited: "0.12 SOL" }));
funder.destroy();
payee.destroy();
