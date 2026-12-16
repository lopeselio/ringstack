/**
 * The escrow desk: one funder, one payee and three approvers running the
 * milestone escrow on devnet, behind a small JSON API (server.ts).
 *
 * Every party's key sits in one directory, so a single page can play all of
 * them. That is the demo; in real use each party holds their own key and only
 * the escrow's viewing key is shared.
 *
 *   <dir>/funder.json, payee.json        Solana keypairs (their shielded keys derive from them)
 *   <dir>/approver-{a,b,c}.json          Solana keypairs
 *   <dir>/desk.json                      names, and the slot of the latest transaction
 *   <dir>/escrow.json                    the current escrow: its viewing key, terms, deadline
 *   <dir>/log.json                       what was tried, and how it ended
 *
 * Actions share the funder's wallet and the escrow, so they run one at a time.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ShieldedKeypair, createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { getSolInterfaceAddress } from "@heliuslabs/spr/addresses";
import { DepositAsset, depositInstruction } from "@heliuslabs/spr/interface";
import { CompressedShieldedAddress, ViewingKey, randomBlinding } from "@heliuslabs/spr/keypair";
import { ProgramOwner, ShieldedPda, bindProgramTransaction, type ProgramWalletUtxo } from "@heliuslabs/spr/program";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
import { clientConfigFromEnv, loadShieldedKeypair, parseSolanaKeypairJson, type Network } from "@ringstack/core";
import {
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  address,
  createKeyPairSignerFromBytes,
  isSolanaError,
  signature as toSignature,
  type Address,
  type KeyPairSigner,
  type TransactionSigner,
} from "@solana/kit";

import {
  EXPIRED,
  NOT_EXPIRED,
  PROOF_VERIFICATION_FAILED,
  approverSlots,
  createInstruction,
  escrowAuthority,
  fieldOf,
  identityOf,
  openEscrows,
  refundInstruction,
  releaseInstruction,
  sendAndConfirmFactory,
  spendableSol,
  taggedTransactions,
  total,
} from "../escrow.ts";
import { EscrowProvers, loadWasm, type DataUtxo, type EscrowTerms, type EscrowWasm, type Slots } from "../wasm.ts";

type Client = Awaited<ReturnType<typeof createSprClient>>;

const approverFields = ({ a, b, c }: Slots) => ({ approverA: a, approverB: b, approverC: c });
const signerFields = ({ a, b, c }: Slots) => ({ signerA: a, signerB: b, signerC: c });
export type ApproverId = "a" | "b" | "c";
export const APPROVER_IDS: readonly ApproverId[] = ["a", "b", "c"];
const CREATE_MAX_INPUTS = 5;
/** The program takes any tranche; the desk keeps escrows to a number of milestones a page can show. */
export const MAX_MILESTONES = 20;

export class DeskError extends Error {
  override name = "DeskError";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Names for the people in the demo, from desk.json. */
export interface DeskNames {
  readonly funder: string;
  readonly payee: string;
  readonly approvers: Readonly<Record<ApproverId, { name: string; role: string }>>;
}

interface DeskFile {
  readonly names: DeskNames;
  /** Slot of the latest transaction the desk knows about: reads wait for the indexer to reach it. */
  slot: string;
}

interface EscrowFile {
  readonly viewingKey: string;
  readonly amount: string;
  readonly tranche: string;
  readonly threshold: number;
  readonly deadline: string;
  readonly createdAt: string;
  readonly createSignature: string;
  closed: boolean;
  /** What the refund returned, once closed. */
  refunded?: string;
}

/** What the chain shows about one transaction. */
export interface PublicView {
  readonly signers: readonly { readonly address: string; readonly who: string }[];
  /** Change in the pool's SOL vault: deposits and withdrawals move it; private moves don't. */
  readonly vaultChange: string;
  readonly fee: string;
}

export interface LogEntry {
  readonly at: string;
  readonly action: "deposit" | "create" | "release" | "refund";
  readonly ok: boolean;
  /** The program's error code, when it refused. */
  readonly code?: number;
  readonly title: string;
  readonly detail: string;
  readonly signature?: string;
  readonly public?: PublicView;
}

export interface EscrowView {
  /** Not refunded yet, by the desk's own record. */
  readonly open: boolean;
  /** Whether the indexer shows the escrow UTXO; an open escrow can briefly be invisible while it catches up. */
  readonly visible: boolean;
  readonly amount: string;
  readonly left: string;
  readonly tranche: string;
  readonly paid: string;
  readonly threshold: number;
  readonly approvers: readonly ApproverId[];
  readonly deadline: string;
  readonly createdAt: string;
  /** True once the chain's clock is past the deadline: releases are over, the refund is open. */
  readonly expired: boolean;
  readonly payeeMatches: boolean;
}

export interface DeskInfo {
  readonly network: Network;
  readonly programId: string;
  readonly funder: { readonly name: string; readonly address: string };
  readonly payee: { readonly name: string; readonly address: string };
  readonly approvers: readonly { readonly id: ApproverId; readonly name: string; readonly role: string; readonly address: string }[];
}

export interface DeskStatus {
  readonly chainTime: string;
  readonly funder: { readonly privateBalance: string; readonly sol: string };
  readonly payee: { readonly privateBalance: string; readonly sol: string };
  readonly escrow: EscrowView | null;
  readonly busy: { readonly action: string; readonly step: string } | null;
  readonly log: readonly LogEntry[];
}

const REFUSALS: Record<number, string> = {
  [PROOF_VERIFICATION_FAILED]:
    "The proof doesn't match who signed. The program works out the approvers from the transaction's own signatures, so a proof claiming an approval nobody gave fails.",
  [NOT_EXPIRED]: "The deadline hasn't passed, so the funder can't take the money back yet.",
  [EXPIRED]: "The deadline has passed, so no more releases. Only the funder's refund is left.",
};

function customError(error: unknown): number | undefined {
  for (let e: unknown = error; e !== undefined && e !== null; e = (e as { cause?: unknown }).cause) {
    if (isSolanaError(e, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) return Number(e.context.code);
  }
  return undefined;
}

const sol = (lamports: bigint) => `${(Number(lamports) / 1e9).toLocaleString("en", { maximumFractionDigits: 9 })} SOL`;

export class EscrowDesk {
  #busy: { action: string; step: string } | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #cache: Omit<DeskStatus, "busy" | "log"> | null = null;
  /** Wall-clock ms when the cached chain time was read, so status can advance it between refreshes. */
  #cachedAt = 0;

  private constructor(
    readonly dir: string,
    readonly network: Network,
    readonly programId: Address,
    private readonly client: Client,
    private readonly wasm: EscrowWasm,
    private readonly provers: EscrowProvers,
    private readonly funder: ShieldedKeypair,
    private readonly payee: ShieldedKeypair,
    private readonly approvers: Readonly<Record<ApproverId, KeyPairSigner>>,
    private readonly authority: ProgramOwner,
    private readonly vault: Address,
    private readonly desk: DeskFile,
    private escrowFile: EscrowFile | null,
    private log: LogEntry[],
  ) {}

  static async open({ dir, network, programId }: { dir: string; network: Network; programId: Address }): Promise<EscrowDesk> {
    for (const f of ["desk.json", "funder.json", "payee.json", "approver-a.json", "approver-b.json", "approver-c.json"]) {
      if (!existsSync(join(dir, f))) throw new Error(`${join(dir, f)} is missing: run desk:setup first`);
    }
    await initializePoseidon();
    const client = await createSprClient(clientConfigFromEnv());
    const program = await client.solanaRpc.getAccountInfo(programId, { encoding: "base64" }).send();
    if (program.value?.executable !== true) throw new Error(`no escrow program deployed at ${programId} on ${network}`);
    const wasm = loadWasm();
    const provers = new EscrowProvers(wasm);
    const funder = await loadShieldedKeypair(join(dir, "funder.json"));
    const payee = await loadShieldedKeypair(join(dir, "payee.json"));
    const approver = async (id: ApproverId) => {
      const body = readFileSync(join(dir, `approver-${id}.json`), "utf8");
      parseSolanaKeypairJson(body).fill(0); // validates the shape
      return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(body) as number[]));
    };
    const approvers = { a: await approver("a"), b: await approver("b"), c: await approver("c") };
    const authority = await escrowAuthority(funder.toSolanaSigner().address, programId);
    const vault = address(String(await getSolInterfaceAddress()));
    const desk = JSON.parse(readFileSync(join(dir, "desk.json"), "utf8")) as DeskFile;
    const escrowPath = join(dir, "escrow.json");
    const escrowFile = existsSync(escrowPath) ? (JSON.parse(readFileSync(escrowPath, "utf8")) as EscrowFile) : null;
    const logPath = join(dir, "log.json");
    const log = existsSync(logPath) ? (JSON.parse(readFileSync(logPath, "utf8")) as LogEntry[]) : [];
    return new EscrowDesk(dir, network, programId, client, wasm, provers, funder, payee, approvers, authority, vault, desk, escrowFile, log);
  }

  // ---- reads ------------------------------------------------------------------------------------------

  info(): DeskInfo {
    const { names } = this.desk;
    return {
      network: this.network,
      programId: String(this.programId),
      funder: { name: names.funder, address: String(this.funder.toSolanaSigner().address) },
      payee: { name: names.payee, address: String(this.payee.toSolanaSigner().address) },
      approvers: APPROVER_IDS.map((id) => ({ id, ...names.approvers[id], address: String(this.approvers[id].address) })),
    };
  }

  async status(refresh = false): Promise<DeskStatus> {
    if (refresh || this.#cache === null) await this.#enqueue("refresh", () => this.#refresh());
    const cache = this.#cache!;
    // The cache is read after each action; the chain's clock keeps going in between.
    const chainTime = BigInt(cache.chainTime) + BigInt(Math.floor((Date.now() - this.#cachedAt) / 1000));
    const escrow = cache.escrow && { ...cache.escrow, expired: chainTime > BigInt(cache.escrow.deadline) };
    return { ...cache, chainTime: chainTime.toString(), escrow, busy: this.#busy, log: [...this.log].reverse() };
  }

  async #chainTime(): Promise<bigint> {
    const slot = await this.client.solanaRpc.getSlot({ commitment: "confirmed" }).send();
    return BigInt((await this.client.solanaRpc.getBlockTime(slot).send()) ?? 0n);
  }

  get #slot(): bigint {
    return BigInt(this.desk.slot);
  }

  #saw(slot: bigint) {
    if (slot > this.#slot) this.desk.slot = slot.toString();
    writeFileSync(join(this.dir, "desk.json"), JSON.stringify(this.desk, null, 2));
  }

  get #funderTags() {
    return [this.funder.shieldedAddress().confidentialViewTag(), this.authority.ownerTag()];
  }

  async #funderUtxos(assets: AssetRegistry): Promise<ProgramWalletUtxo[]> {
    return spendableSol(this.client, this.funder, await taggedTransactions(this.client, this.#funderTags, this.#slot), assets);
  }

  async #payeeBalance(assets: AssetRegistry): Promise<bigint> {
    const tags = [this.payee.shieldedAddress().confidentialViewTag()];
    return total(await spendableSol(this.client, this.payee, await taggedTransactions(this.client, tags, this.#slot), assets));
  }

  /** The open escrow under the current escrow key, if any. */
  async #openEscrow(assets: AssetRegistry): Promise<DataUtxo<EscrowTerms> | undefined> {
    if (this.escrowFile === null) return undefined;
    const key = this.#escrowKey();
    try {
      const txs = await taggedTransactions(this.client, this.#funderTags, this.#slot);
      const open = openEscrows(this.wasm, key, txs, this.authority, assets, this.client.treeId);
      return open[0];
    } finally {
      key.destroy();
    }
  }

  #escrowKey(): ViewingKey {
    if (this.escrowFile === null) throw new DeskError("no escrow yet");
    return ViewingKey.fromBytes(Uint8Array.from(Buffer.from(this.escrowFile.viewingKey, "hex")) as never);
  }

  async #refresh(): Promise<void> {
    const assets = new AssetRegistry();
    const [chainTime, funderUtxos, payeeBalance, escrow, funderSol, payeeSol] = await Promise.all([
      this.#chainTime(),
      this.#funderUtxos(assets),
      this.#payeeBalance(assets),
      this.#openEscrow(assets),
      this.client.solanaRpc.getBalance(this.funder.toSolanaSigner().address).send(),
      this.client.solanaRpc.getBalance(this.payee.toSolanaSigner().address).send(),
    ]);
    const f = this.escrowFile;
    let view: EscrowView | null = null;
    if (f !== null) {
      const amount = BigInt(f.amount);
      const previous = this.#cache?.escrow;
      // Open but not visible: keep the last amounts seen for this escrow until the indexer catches up.
      const left =
        escrow !== undefined ? escrow.utxo.utxo.amount : f.closed ? 0n : previous && previous.createdAt === f.createdAt ? BigInt(previous.left) : amount;
      view = {
        open: !f.closed,
        visible: escrow !== undefined,
        amount: f.amount,
        left: left.toString(),
        tranche: f.tranche,
        paid: (f.closed ? amount - BigInt(f.refunded ?? "0") : amount - left).toString(),
        threshold: f.threshold,
        approvers: APPROVER_IDS,
        deadline: f.deadline,
        createdAt: f.createdAt,
        expired: chainTime > BigInt(f.deadline),
        payeeMatches:
          escrow === undefined ||
          escrow.data.payee === fieldOf(CompressedShieldedAddress.fromAddress(this.payee.shieldedAddress()).hash()),
      };
    }
    this.#cachedAt = Date.now();
    this.#cache = {
      chainTime: chainTime.toString(),
      funder: { privateBalance: total(funderUtxos).toString(), sol: funderSol.value.toString() },
      payee: { privateBalance: payeeBalance.toString(), sol: payeeSol.value.toString() },
      escrow: view,
    };
  }

  // ---- actions ----------------------------------------------------------------------------------------

  #enqueue<T>(action: string, fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      this.#busy = { action, step: "Starting" };
      try {
        return await fn();
      } finally {
        this.#busy = null;
      }
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #step(step: string) {
    if (this.#busy) this.#busy = { ...this.#busy, step };
  }

  #record(entry: Omit<LogEntry, "at">): LogEntry {
    const full = { at: new Date().toISOString(), ...entry };
    this.log.push(full);
    writeFileSync(join(this.dir, "log.json"), JSON.stringify(this.log, null, 2));
    return full;
  }

  #names(): Map<string, string> {
    const i = this.info();
    return new Map<string, string>([
      [i.funder.address, `${i.funder.name} (funder)`],
      [i.payee.address, `${i.payee.name} (payee)`],
      ...i.approvers.map((a) => [a.address, `${a.name} (approver)`] as [string, string]),
    ]);
  }

  /** What anyone can read about a landed transaction. */
  async #publicView(sig: string): Promise<PublicView | undefined> {
    for (let i = 0; i < 5; i++) {
      const tx = await this.client.solanaRpc
        // The escrow sends version 1 transactions.
        .getTransaction(toSignature(sig), { encoding: "json", maxSupportedTransactionVersion: 1 as 0, commitment: "confirmed" })
        .send();
      if (tx === null) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      const keys = tx.transaction.message.accountKeys.map(String);
      const nSigners = tx.transaction.message.header.numRequiredSignatures;
      const names = this.#names();
      const vaultAt = keys.indexOf(this.vault);
      const meta = tx.meta;
      const vaultChange = meta && vaultAt >= 0 ? BigInt(meta.postBalances[vaultAt]!) - BigInt(meta.preBalances[vaultAt]!) : 0n;
      return {
        signers: keys.slice(0, nSigners).map((a) => ({ address: a, who: names.get(a) ?? "someone else" })),
        vaultChange: vaultChange.toString(),
        fee: String(meta?.fee ?? 0n),
      };
    }
    return undefined;
  }

  /** Runs one onchain attempt; a program refusal is logged as an outcome, not thrown. */
  async #attempt(
    action: LogEntry["action"],
    title: string,
    send: (onSent: (sig: string) => void) => Promise<bigint>,
    okDetail: () => string,
    /** Runs as soon as the transaction is confirmed, before anything that could fail. */
    onLanded?: () => void,
  ): Promise<LogEntry> {
    let sig: string | undefined;
    try {
      this.#step("Sending to the network");
      const slot = await send((s) => (sig = s));
      onLanded?.();
      this.#saw(slot);
      // Landed is landed: a failed read-back or refresh only loses the summary, never the record.
      this.#step("Reading back what the chain shows");
      const view = sig === undefined ? undefined : await this.#publicView(sig).catch(() => undefined);
      this.#step("Waiting for the indexer");
      await this.#refresh().catch((e: unknown) => console.error(JSON.stringify({ msg: "refresh failed", error: String(e) })));
      return this.#record({ action, ok: true, title, detail: okDetail(), ...(sig ? { signature: sig } : {}), ...(view ? { public: view } : {}) });
    } catch (e) {
      const code = customError(e);
      if (code !== undefined && REFUSALS[code] !== undefined) {
        await this.#refresh().catch(() => undefined);
        return this.#record({ action, ok: false, code, title: `${title}: refused`, detail: REFUSALS[code] });
      }
      throw e;
    }
  }

  #send(payer: TransactionSigner) {
    return (onSent: (sig: string) => void) => sendAndConfirmFactory(this.client, payer, onSent);
  }

  #txContext() {
    return { blindingSeed: randomBlinding(), outputTreeId: this.client.treeId };
  }

  #pdaSigner(key: ViewingKey) {
    return ShieldedPda.withViewingKey(this.authority.pda, ProgramOwner.nullifierKey(), ViewingKey.fromBytes(key.secretBytes()));
  }

  /** Moves public SOL from the funder's wallet into their private balance. This step is public. */
  deposit(lamports: bigint): Promise<LogEntry> {
    if (lamports <= 0n) throw new DeskError("deposit more than 0");
    return this.#enqueue("deposit", async () => {
      const funderSigner = this.funder.toSolanaSigner();
      const funderAddress = this.funder.shieldedAddress();
      const balance = (await this.client.solanaRpc.getBalance(funderSigner.address).send()).value;
      if (BigInt(balance) < lamports + 10_000_000n) throw new DeskError(`the funder's wallet has ${sol(BigInt(balance))}: not enough to deposit ${sol(lamports)} and pay fees`);
      this.#step("Building the deposit");
      const ix = await depositInstruction({
        tree: this.client.tree,
        depositor: funderSigner,
        deposits: [{ asset: DepositAsset.sol(), viewTag: funderAddress.confidentialViewTag(), recipientOwnerHash: funderAddress.ownerHash(), amount: lamports }],
      });
      return this.#attempt("deposit", "Deposit into the private balance", (onSent) => this.#send(funderSigner)(onSent)([ix]), () => `${sol(lamports)} moved from the public wallet of ${this.desk.names.funder} into the pool`);
    });
  }

  create(input: { amount: bigint; tranche: bigint; threshold: number; minutes: number }): Promise<LogEntry> {
    const { amount, tranche, threshold, minutes } = input;
    if (amount <= 0n || tranche <= 0n || tranche > amount) throw new DeskError("the tranche must be more than 0 and at most the amount");
    if ((amount + tranche - 1n) / tranche > BigInt(MAX_MILESTONES)) throw new DeskError(`at most ${MAX_MILESTONES} milestones: make each one at least ${sol((amount + BigInt(MAX_MILESTONES) - 1n) / BigInt(MAX_MILESTONES))}`);
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 3) throw new DeskError("approvals needed must be 1, 2 or 3");
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw new DeskError("the deadline must be 1 minute to 7 days away");
    return this.#enqueue("create", async () => {
      if (this.escrowFile !== null && !this.escrowFile.closed) throw new DeskError("an escrow is already open: refund it after its deadline first", 409);
      const assets = new AssetRegistry();
      this.#step("Finding the funder's private balance");
      const utxos = (await this.#funderUtxos(assets)).sort((x, y) => (y.utxo.amount > x.utxo.amount ? 1 : -1));
      const inputs: ProgramWalletUtxo[] = [];
      for (const u of utxos) {
        if (total(inputs) >= amount || inputs.length === CREATE_MAX_INPUTS) break;
        inputs.push(u);
      }
      if (total(inputs) < amount) {
        throw new DeskError(`the funder has ${sol(total(utxos))} private${utxos.length > CREATE_MAX_INPUTS ? ` in ${utxos.length} pieces (an escrow can take 5)` : ""}: not enough for ${sol(amount)}`);
      }
      const escrowKey = ViewingKey.generate();
      const funderSigner = this.funder.toSolanaSigner();
      const deadline = (await this.#chainTime()) + BigInt(Math.round(minutes * 60));
      const ids = APPROVER_IDS.map((id) => this.approvers[id].address);
      try {
        this.#step("Building the escrow");
        const tx = await bindProgramTransaction(this.wasm.createTransaction, { assets })(
          {
            private: {
              txContext: this.#txContext(),
              tokenUtxosAssetA: inputs,
              amount,
              payee: fieldOf(CompressedShieldedAddress.fromAddress(this.payee.shieldedAddress()).hash()),
              ...approverFields(approverSlots(ids)),
              threshold,
              tranche,
            },
            public: { escrowOwner: this.authority.address(escrowKey.publicKey()).toBytes(), funderIdentity: fieldOf(identityOf(funderSigner.address)), deadline },
          },
          this.funder.shieldedAddress().toBytes(),
          funderSigner.address,
        );
        this.#step("Proving the terms (Groth16)");
        const proof = this.provers.create.prove(tx);
        this.#step("Proving the pool transaction");
        const transact = await this.client.proveTransact(tx.transaction.encryptWithKeys(this.funder), [this.funder]);
        const entry = await this.#attempt(
          "create",
          "Escrow created",
          async (onSent) => {
            const slot = await this.#send(funderSigner)((s) => {
              onSent(s);
              const file: EscrowFile = {
                viewingKey: Buffer.from(escrowKey.secretBytes()).toString("hex"),
                amount: amount.toString(),
                tranche: tranche.toString(),
                threshold,
                deadline: deadline.toString(),
                createdAt: new Date().toISOString(),
                createSignature: s,
                closed: false,
              };
              // Saved before confirmation: if confirming fails after it landed, the key must survive.
              this.escrowFile = file;
              writeFileSync(join(this.dir, "escrow.json"), JSON.stringify(file, null, 2), { mode: 0o600 });
            })([
              await createInstruction({
                programId: this.programId,
                client: this.client,
                payer: funderSigner,
                funder: funderSigner,
                authority: this.authority,
                proof: proof.compressedProof,
                viewingPublicKey: escrowKey.publicKey(),
                deadline,
                transact,
              }),
            ]);
            return slot;
          },
          () => `${sol(amount)} locked, ${sol(tranche)} per milestone, ${threshold} of 3 approvals`,
        );
        return entry;
      } finally {
        escrowKey.destroy();
      }
    });
  }

  release(input: { approvers: readonly ApproverId[]; builder: "funder" | "payee" }): Promise<LogEntry> {
    const chosen = APPROVER_IDS.filter((id) => input.approvers.includes(id));
    if (chosen.length === 0) throw new DeskError("pick at least one approver");
    return this.#enqueue("release", async () => {
      const f = this.escrowFile;
      if (f === null || f.closed) throw new DeskError("no open escrow", 409);
      const assets = new AssetRegistry();
      this.#step("Finding the escrow");
      const escrow = await this.#openEscrow(assets);
      if (escrow === undefined) throw new DeskError("the escrow isn't visible yet: the indexer may be behind, try again", 409);
      if (escrow.utxo.utxo.amount === 0n) throw new DeskError("every tranche is paid: nothing left to release", 409);
      // Fewer approvals than needed: prove the missing ones anyway, the way a forger would, and let the program judge.
      const forged = chosen.length < f.threshold;
      const provedFor = forged ? [...chosen, ...APPROVER_IDS.filter((id) => !chosen.includes(id))].slice(0, f.threshold) : chosen;
      const signers = chosen.map((id) => this.approvers[id]);
      const builder = input.builder === "payee" ? this.payee : this.funder;
      const builderSigner = builder.toSolanaSigner();
      const key = this.#escrowKey();
      const deadline = BigInt(f.deadline);
      try {
        this.#step(`Building the release (${input.builder === "payee" ? "the payee" : "the funder"} pays the fee)`);
        const tx = await bindProgramTransaction(this.wasm.releaseTransaction, { assets })(
          {
            private: {
              txContext: this.#txContext(),
              escrow: escrow.utxo,
              terms: escrow.data,
              payee: this.payee.shieldedAddress().toBytes(),
              escrowOwner: this.authority.address(key.publicKey()).toBytes(),
            },
            public: {
              deadline,
              funderIdentity: fieldOf(identityOf(this.funder.toSolanaSigner().address)),
              ...signerFields(approverSlots(provedFor.map((id) => this.approvers[id].address))),
            },
          },
          builder.shieldedAddress().toBytes(),
          builderSigner.address,
        );
        this.#step(forged ? "Proving a release that claims a missing approval" : "Proving the release (Groth16)");
        const proof = this.provers.release.prove(tx);
        this.#step("Proving the pool transaction");
        const pda = this.#pdaSigner(key);
        const transact = await this.client.proveTransact(tx.transaction.encryptWithKeys(builder), [pda]).finally(() => pda.destroy());
        const names = chosen.map((id) => this.desk.names.approvers[id].name).join(" and ");
        const before = escrow.utxo.utxo.amount;
        const pays = before < BigInt(f.tranche) ? before : BigInt(f.tranche);
        return this.#attempt(
          "release",
          forged ? `Release signed only by ${names}` : `Release approved by ${names}`,
          async (onSent) =>
            this.#send(builderSigner)(onSent)([
              await releaseInstruction({
                programId: this.programId,
                client: this.client,
                payer: builderSigner,
                funder: this.funder.toSolanaSigner().address,
                approvers: signers,
                authority: this.authority,
                proof: proof.compressedProof,
                deadline,
                transact,
              }),
            ]),
          () => `${sol(pays)} paid to ${this.desk.names.payee}, ${sol(before - pays)} still locked`,
        );
      } finally {
        key.destroy();
      }
    });
  }

  refund(): Promise<LogEntry> {
    return this.#enqueue("refund", async () => {
      const f = this.escrowFile;
      if (f === null || f.closed) throw new DeskError("no open escrow", 409);
      const assets = new AssetRegistry();
      this.#step("Finding the escrow");
      const escrow = await this.#openEscrow(assets);
      if (escrow === undefined) throw new DeskError("the escrow isn't visible yet: the indexer may be behind, try again", 409);
      const key = this.#escrowKey();
      const funderSigner = this.funder.toSolanaSigner();
      const deadline = BigInt(f.deadline);
      try {
        this.#step("Building the refund");
        const tx = await bindProgramTransaction(this.wasm.refundTransaction, { assets })(
          {
            private: { txContext: this.#txContext(), escrow: escrow.utxo, terms: escrow.data },
            public: { deadline, funderIdentity: fieldOf(identityOf(funderSigner.address)) },
          },
          this.funder.shieldedAddress().toBytes(),
          funderSigner.address,
        );
        this.#step("Proving the refund (Groth16)");
        const proof = this.provers.refund.prove(tx);
        this.#step("Proving the pool transaction");
        const pda = this.#pdaSigner(key);
        const transact = await this.client.proveTransact(tx.transaction.encryptWithKeys(this.funder), [pda]).finally(() => pda.destroy());
        const left = escrow.utxo.utxo.amount;
        const entry = await this.#attempt(
          "refund",
          "Refund to the funder",
          async (onSent) =>
            this.#send(funderSigner)(onSent)([
              await refundInstruction({
                programId: this.programId,
                client: this.client,
                payer: funderSigner,
                funder: funderSigner,
                authority: this.authority,
                proof: proof.compressedProof,
                deadline,
                transact,
              }),
            ]),
          () => `${sol(left)} back to ${this.desk.names.funder}, privately; the escrow is closed`,
          () => {
            this.escrowFile = { ...f, closed: true, refunded: left.toString() };
            writeFileSync(join(this.dir, "escrow.json"), JSON.stringify(this.escrowFile, null, 2), { mode: 0o600 });
          },
        );
        if (entry.ok) await this.#refresh().catch(() => undefined);
        return entry;
      } finally {
        key.destroy();
      }
    });
  }
}
