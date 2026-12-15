/**
 * Setup for the payroll desk on ZOLANA_NETWORK (devnet: API_KEY in the root
 * .env and ZOLANA_FUNDER_KEYPAIR set, since the devnet faucet is closed):
 *   - treasury: new keypair, registered, 0.12 SOL deposited privately
 *   - a team of 17 payees: new keypairs, each registered (they keep their own
 *     keys; the desk opens them only for the employee view)
 *   - one contractor who never registered, so the planner has someone to skip
 *   - payroll.csv for the team, and team.json (names for the UI)
 *
 *   pnpm --filter @ringstack/payroll desk:setup [--force]
 *
 * Writes apps/payroll/.demo/ (git-ignored). Test networks only.
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { ShieldedKeypair, createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { RingSession, clientConfigFromEnv, fund, loadShieldedKeypair, networkFromEnv } from "@ringstack/core";

const root = resolve(import.meta.dirname, "..");
const demo = join(root, ".demo");
const force = process.argv.includes("--force");

// networkFromEnv only knows test networks (localnet, devnet).
const network = networkFromEnv();
if (existsSync(demo) && !force) {
  console.error(".demo/ already exists; rerun with --force to start over (wipes the demo treasury and team)");
  process.exit(1);
}
rmSync(demo, { recursive: true, force: true });
mkdirSync(join(demo, "payees"), { recursive: true, mode: 0o700 });

function writeSolanaKeypair(path: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  writeFileSync(path, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
}

const TEAM: [name: string, role: string, amount: string][] = [
  ["Ada", "Engineering", "0.0042"], ["Grace", "Engineering", "0.0039"], ["Linus", "Engineering", "0.0037"],
  ["Margaret", "Engineering", "0.0041"], ["Ken", "Infrastructure", "0.0035"], ["Barbara", "Research", "0.0044"],
  ["Edsger", "Research", "0.0038"], ["Frances", "Product", "0.0033"], ["Alan", "Security", "0.0040"],
  ["Hedy", "Design", "0.0031"], ["Dennis", "Infrastructure", "0.0034"], ["Radia", "Network", "0.0036"],
  ["Katherine", "Finance", "0.0030"], ["Tim", "Product", "0.0032"], ["Shafi", "Cryptography", "0.0043"],
  ["Whitfield", "Cryptography", "0.0039"], ["Sophie", "Operations", "0.0029"],
];
const PERIOD = "Payroll 2026-12";

await initializePoseidon();
const client = await createSprClient(clientConfigFromEnv());

// Treasury.
const treasuryPath = join(demo, "treasury.json");
writeSolanaKeypair(treasuryPath);
const treasury = await RingSession.open(client, await loadShieldedKeypair(treasuryPath));
await fund(client, treasury.owner, 160_000_000n);
await treasury.register();
await treasury.deposit(120_000_000n);
console.log(`treasury  ${treasury.owner} (0.12 SOL private)`);

// Team.
const team: { name: string; role: string; address: string; keyFile: string }[] = [];
for (const [name, role] of TEAM) {
  const keyFile = join("payees", `${name.toLowerCase()}.json`);
  writeSolanaKeypair(join(demo, keyFile));
  const s = await RingSession.open(client, await loadShieldedKeypair(join(demo, keyFile)));
  await fund(client, s.owner, 10_000_000n);
  await s.register();
  team.push({ name, role, address: s.owner, keyFile });
  console.log(`payee     ${name.padEnd(10)} ${s.owner} (registered)`);
}
const contractor = ShieldedKeypair.generate().toSolanaSigner().address;
console.log(`contractor ${contractor} (not registered)`);

const rows = TEAM.map(([, , amount], i) => `${team[i]!.address},${amount},${PERIOD}`);
rows.splice(9, 0, `${contractor},0.0050,Contract work`);
writeFileSync(join(demo, "payroll.csv"), `address,amount,memo\n${rows.join("\n")}\n`);
writeFileSync(
  join(demo, "team.json"),
  `${JSON.stringify({ network, treasury: "treasury.json", team, contractor: { name: "Contractor", address: contractor } }, null, 2)}\n`,
);
console.log(`wrote .demo/payroll.csv (${rows.length} rows) and .demo/team.json; start the desk with: pnpm --filter @ringstack/payroll desk`);
