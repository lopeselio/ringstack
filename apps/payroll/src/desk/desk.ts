/**
 * The payroll desk: the payroll workflow (plan → run → audit, and the payee's
 * payslips and proofs) for one treasury, behind a small JSON API (server.ts).
 *
 * It runs on the operator's machine with the treasury key file, like the CLI,
 * and keeps everything in one directory:
 *
 *   <dir>/treasury.json         treasury keypair
 *   <dir>/team.json             names for addresses (and, in the demo, payee key files)
 *   <dir>/payroll.csv           the CSV the editor starts from
 *   <dir>/plans/<id>.json       plans, with <id>.state.json run state next to them
 *   <dir>/audits/<id>/          audit bundles
 *
 * Treasury operations (sync, split, plan, run, audit) are serialized: they
 * share one wallet. A run goes on in the background and is polled.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { SOL_MINT, createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { isWalletRegistered } from "@heliuslabs/spr/wallet";
import { RingSession, clientConfigFromEnv, decodeMemo, loadShieldedKeypair, spendableUtxos, type Network } from "@ringstack/core";
import { address, type Signature } from "@solana/kit";

import { AuditError, buildAudit, verifyAuditBundle, writeAuditBundle, type AuditManifest } from "../audit.ts";
import { parsePayrollCsv } from "../csv.ts";
import { checkProof, listPayslips, provePayslip, type Payslip } from "../payslip.ts";
import { buildPlan, loadPlan, preflight, type Plan } from "../plan.ts";
import { CrashSimulated, runPlan } from "../run.ts";
import { loadRunState, type RunState } from "../state.ts";

type Client = Awaited<ReturnType<typeof createSprClient>>;

export interface TeamMember {
  readonly name: string;
  readonly role?: string;
  readonly address: string;
  /** Relative to the desk directory. Demo only: real payees keep their keys. */
  readonly keyFile?: string;
}

export interface DeskConfig {
  readonly dir: string;
  readonly network: Network;
  readonly verifierUrl: string;
}

export class DeskError extends Error {
  override name = "DeskError";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

interface RunJob {
  running: boolean;
  log: { at: string; msg: string; batch?: string; signature?: string; error?: string }[];
  error?: string;
  crashed?: boolean;
}

const PLAN_ID = /^[0-9a-f]{16}$/;

export class Desk {
  readonly #cfg: DeskConfig;
  readonly #client: Client;
  readonly #treasury: RingSession;
  readonly #team: TeamMember[];
  readonly #payees = new Map<string, Promise<RingSession>>();
  readonly #jobs = new Map<string, RunJob>();
  #queue: Promise<unknown> = Promise.resolve();
  #busy = false;

  private constructor(cfg: DeskConfig, client: Client, treasury: RingSession, team: TeamMember[]) {
    this.#cfg = cfg;
    this.#client = client;
    this.#treasury = treasury;
    this.#team = team;
  }

  static async open(cfg: DeskConfig): Promise<Desk> {
    const dir = resolve(cfg.dir);
    const keyPath = join(dir, "treasury.json");
    if (!existsSync(keyPath)) throw new Error(`no treasury key at ${keyPath} (run desk:setup, or put the treasury keypair there)`);
    await initializePoseidon();
    const client = await createSprClient(clientConfigFromEnv());
    const treasury = await RingSession.open(client, await loadShieldedKeypair(keyPath));
    const teamPath = join(dir, "team.json");
    const team = existsSync(teamPath) ? ((JSON.parse(readFileSync(teamPath, "utf8")) as { team?: TeamMember[] }).team ?? []) : [];
    mkdirSync(join(dir, "plans"), { recursive: true });
    mkdirSync(join(dir, "audits"), { recursive: true });
    return new Desk({ ...cfg, dir }, client, treasury, team);
  }

  /** Run `fn` after every earlier treasury operation, one at a time. */
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(async () => {
      this.#busy = true;
      try {
        return await fn();
      } finally {
        this.#busy = false;
      }
    });
    this.#queue = next.catch(() => {});
    return next;
  }

  #planPath(id: string): string {
    if (!PLAN_ID.test(id)) throw new DeskError("unknown plan", 404);
    const p = join(this.#cfg.dir, "plans", `${id}.json`);
    if (!existsSync(p)) throw new DeskError("unknown plan", 404);
    return p;
  }
  #statePath = (id: string) => join(this.#cfg.dir, "plans", `${id}.state.json`);
  #auditDir = (id: string, forged = false) => join(this.#cfg.dir, "audits", forged ? `${id}-forged` : id);
  #plan = (id: string): Plan => loadPlan(readFileSync(this.#planPath(id), "utf8"));
  #state = (plan: Plan): RunState => loadRunState(this.#statePath(plan.planId), plan.planId, plan.batches.map((b) => b.id));

  // ---- Overview -------------------------------------------------------------------------------------------

  info() {
    const csvPath = join(this.#cfg.dir, "payroll.csv");
    return {
      network: this.#cfg.network,
      verifierUrl: this.#cfg.verifierUrl,
      treasury: this.#treasury.owner,
      team: this.#team.map(({ name, role, address, keyFile }) => ({ name, role, address, canSignIn: keyFile !== undefined })),
      csv: existsSync(csvPath) ? readFileSync(csvPath, "utf8") : "address,amount,memo\n",
    };
  }

  /** Private balance and UTXOs. When the treasury is busy (a run), the last synced view, marked stale. */
  async treasury() {
    const view = () => {
      const utxos = spendableUtxos(this.#treasury.wallet, SOL_MINT).map((e) => e.utxo.amount.toString());
      return { address: this.#treasury.owner, balance: this.#treasury.balance().toString(), utxos };
    };
    if (this.#busy) return { ...view(), stale: true };
    return this.#exclusive(async () => {
      await this.#treasury.sync();
      const sol = await this.#client.solanaRpc.getBalance(this.#treasury.owner).send();
      return { ...view(), publicLamports: sol.value.toString(), stale: false };
    });
  }

  split(parts: number) {
    if (!Number.isInteger(parts) || parts < 2 || parts > 8) throw new DeskError("parts must be 2 to 8");
    return this.#exclusive(async () => {
      await this.#treasury.sync();
      const tx = await this.#treasury.split(parts);
      return { signature: tx.signature };
    });
  }

  deposit(lamports: bigint) {
    if (lamports <= 0n || lamports > 1_000_000_000n) throw new DeskError("deposit between 1 lamport and 1 SOL");
    return this.#exclusive(async () => {
      const tx = await this.#treasury.deposit(lamports);
      return { signature: tx.signature };
    });
  }

  // ---- Plans and runs -------------------------------------------------------------------------------------

  plan(csvText: string, maxPerBatch = 15) {
    if (csvText.length > 200_000) throw new DeskError("CSV is too large");
    let rows;
    try {
      rows = parsePayrollCsv(csvText);
    } catch (e) {
      throw new DeskError((e as Error).message);
    }
    return this.#exclusive(async () => {
      let built;
      try {
        built = await buildPlan({
          rows,
          csvText,
          cluster: this.#cfg.network,
          treasury: this.#treasury.owner,
          mint: SOL_MINT,
          decimals: 9,
          maxPerBatch,
          isRegistered: (owner) => isWalletRegistered({ rpc: this.#client, owner: address(owner) }),
        });
      } catch (e) {
        throw new DeskError((e as Error).message);
      }
      await this.#treasury.sync();
      const { notes, shortfall } = preflight(built, spendableUtxos(this.#treasury.wallet, SOL_MINT).map((e) => e.utxo.amount));
      const plan: Plan = { ...built, notes };
      writeFileSync(join(this.#cfg.dir, "plans", `${plan.planId}.json`), `${JSON.stringify(plan, null, 2)}\n`);
      writeFileSync(join(this.#cfg.dir, "payroll.csv"), csvText);
      return { plan, shortfall };
    });
  }

  plans() {
    return readdirSync(join(this.#cfg.dir, "plans"))
      .filter((f) => /^[0-9a-f]{16}\.json$/.test(f))
      .map((f) => {
        const plan = this.#plan(f.slice(0, 16));
        const state = this.#state(plan);
        const confirmed = Object.values(state.batches).filter((b) => b.status === "confirmed").length;
        return { planId: plan.planId, createdAt: plan.createdAt, totals: plan.totals, confirmed, running: this.#jobs.get(plan.planId)?.running ?? false };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  planStatus(id: string) {
    const plan = this.#plan(id);
    const job = this.#jobs.get(id);
    return {
      plan,
      state: this.#state(plan),
      job: job ?? { running: false, log: [] },
      audit: existsSync(join(this.#auditDir(id), "manifest.json")) ? this.#auditSummary(id) : undefined,
    };
  }

  /** Start (or resume) a run in the background. `crashAfter` simulates a crash right after that batch lands. */
  run(id: string, { concurrency = 2, crashAfter }: { concurrency?: number; crashAfter?: string } = {}) {
    const plan = this.#plan(id);
    if (plan.cluster !== this.#cfg.network) throw new DeskError(`plan is for ${plan.cluster}; the desk runs on ${this.#cfg.network}`);
    if (crashAfter !== undefined && !plan.batches.some((b) => b.id === crashAfter)) throw new DeskError("unknown batch");
    if (this.#jobs.get(id)?.running) throw new DeskError("this plan is already running", 409);
    const job: RunJob = { running: true, log: this.#jobs.get(id)?.log ?? [] };
    this.#jobs.set(id, job);
    const log = (msg: string, f?: Record<string, unknown>) =>
      job.log.push({
        at: new Date().toISOString(),
        msg,
        ...(f?.["batch"] ? { batch: String(f["batch"]) } : {}),
        ...(f?.["signature"] ? { signature: String(f["signature"]) } : {}),
        ...(f?.["error"] ? { error: String(f["error"]).split("\n")[0]! } : {}),
      });
    log(crashAfter ? `run started (will simulate a crash after ${crashAfter} lands)` : "run started");
    void this.#exclusive(() =>
      runPlan({
        session: this.#treasury,
        plan,
        statePath: this.#statePath(id),
        concurrency: Math.min(4, Math.max(1, concurrency)),
        log,
        ...(crashAfter ? { crashAfterSend: crashAfter } : {}),
      }),
    ).then(
      () => {
        log("run finished");
        delete job.error;
        delete job.crashed;
        job.running = false;
      },
      (e: Error) => {
        job.crashed = e instanceof CrashSimulated;
        job.error = e.message;
        log(job.crashed ? "simulated crash: the desk stopped before recording the batch" : "run stopped", { error: e.message });
        job.running = false;
      },
    );
    return { started: true };
  }

  // ---- Audit ----------------------------------------------------------------------------------------------

  #auditSummary(id: string) {
    const dir = this.#auditDir(id);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as AuditManifest;
    return { manifest, files: Object.keys(manifest.files).concat("manifest.json") };
  }

  audit(id: string) {
    const plan = this.#plan(id);
    return this.#exclusive(async () => {
      const state = this.#state(plan);
      try {
        const bundle = await buildAudit(this.#treasury, plan, state);
        writeAuditBundle(this.#auditDir(id), bundle);
      } catch (e) {
        throw new DeskError((e as Error).message);
      }
      return this.#auditSummary(id);
    });
  }

  auditFile(id: string, name: string): string {
    this.#planPath(id);
    if (!/^(manifest\.json|batches\.json|payments\.csv|README\.txt)$/.test(name)) throw new DeskError("unknown file", 404);
    const p = join(this.#auditDir(id), name);
    if (!existsSync(p)) throw new DeskError("no audit bundle yet", 404);
    return readFileSync(p, "utf8");
  }

  /** Check the bundle with no keys, as the accountant would. `forged` checks a copy with one amount changed. */
  async verifyAudit(id: string, { forged = false } = {}) {
    this.#planPath(id);
    let dir = this.#auditDir(id);
    if (!existsSync(join(dir, "manifest.json"))) throw new DeskError("build the audit bundle first");
    let change: string | undefined;
    if (forged) {
      const copy = this.#auditDir(id, true);
      rmSync(copy, { recursive: true, force: true });
      cpSync(dir, copy, { recursive: true });
      change = forgeFirstAmount(copy);
      dir = copy;
    }
    try {
      const check = await verifyAuditBundle(dir, this.#client);
      return { ok: true, payments: check.payments, total: check.total.toString(), ...(change ? { change } : {}) };
    } catch (e) {
      if (e instanceof AuditError) return { ok: false, error: e.message, ...(change ? { change } : {}) };
      throw e;
    }
  }

  // ---- Payees ---------------------------------------------------------------------------------------------

  #payee(name: string): Promise<RingSession> {
    const member = this.#team.find((m) => m.name.toLowerCase() === name.toLowerCase());
    if (!member?.keyFile) throw new DeskError("unknown payee, or the desk doesn't hold their key", 404);
    let s = this.#payees.get(member.name);
    if (!s) {
      s = loadShieldedKeypair(join(this.#cfg.dir, member.keyFile)).then((k) => RingSession.open(this.#client, k));
      s.catch(() => this.#payees.delete(member.name));
      this.#payees.set(member.name, s);
    }
    return s;
  }

  async payslips(name: string): Promise<Payslip[]> {
    const session = await this.#payee(name);
    await session.sync();
    return listPayslips(session);
  }

  async prove(name: string, signature: string) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new DeskError("not a transaction signature");
    const session = await this.#payee(name);
    let link: string;
    try {
      link = await provePayslip(session, signature as Signature, this.#cfg.network);
    } catch (e) {
      throw new DeskError((e as Error).message);
    }
    const c = await checkProof(this.#client, link);
    const memo = decodeMemo(c.memo);
    return {
      link,
      verifyUrl: `${this.#cfg.verifierUrl.replace(/#.*$/, "")}#${link}`,
      amount: c.amount.toString(),
      owner: c.owner,
      ...(memo === undefined ? {} : { memo }),
      registered: c.registered,
    };
  }
}

/** Change the first payment's amount in a bundle copy and update its manifest hash, so only the chain can catch it. */
export function forgeFirstAmount(dir: string): string {
  const csvPath = join(dir, "payments.csv");
  const lines = readFileSync(csvPath, "utf8").split("\n");
  const header = lines[0]!.split(",");
  const col = header.indexOf("amount");
  if (col < 0 || lines.length < 2) throw new Error("payments.csv has no amount column");
  // The amount column holds base units without commas, so a plain split is safe for it.
  const cells = lines[1]!.split(",");
  const before = cells[col]!;
  const after = (BigInt(before) * 10n).toString();
  cells[col] = after;
  lines[1] = cells.join(",");
  const forged = lines.join("\n");
  writeFileSync(csvPath, forged);
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as AuditManifest;
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: { ...manifest.files, "payments.csv": createHash("sha256").update(forged).digest("hex") } }));
  return `first payment changed from ${before} to ${after} lamports, manifest hash updated to match`;
}
