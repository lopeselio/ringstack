import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/instrument-sans/600.css";
import "@fontsource/martian-mono/400.css";
import "@fontsource/martian-mono/500.css";
import "@fontsource/martian-mono/600.css";
import "./style.css";

// ---- API types (mirroring apps/payroll/src/desk) ------------------------------------------------------------

interface Member { name: string; role?: string; address: string; canSignIn: boolean }
interface Info { network: string; verifierUrl: string; treasury: string; team: Member[]; csv: string }
interface Treasury { address: string; balance: string; utxos: string[]; publicLamports?: string; stale: boolean }
interface Payment { line: number; recipient: string; amount: string; amountUi: string; memo?: string }
interface Batch { id: string; total: string; payments: Payment[] }
interface Plan {
  planId: string; cluster: string; createdAt: string; decimals: number; batches: Batch[];
  skipped: { line: number; recipient: string; amountUi: string; reason: string }[];
  totals: { payees: number; amount: string; batches: number }; notes: string[];
}
interface BatchState { status: "pending" | "submitted" | "confirmed"; signature?: string; slot?: string; attempts: number; lastError?: string }
interface Job { running: boolean; log: { at: string; msg: string; batch?: string; signature?: string; error?: string }[]; error?: string; crashed?: boolean }
interface Manifest { planId: string; payees: number; total: string; batches: number; createdAt: string; files: Record<string, string> }
interface PlanStatus { plan: Plan; state: { batches: Record<string, BatchState> }; job: Job; audit?: { manifest: Manifest; files: string[] } }
interface PlanSummary { planId: string; createdAt: string; totals: Plan["totals"]; confirmed: number; running: boolean }
interface Payslip { signature: string; slot: string; amount: string; memo?: string }
interface Proof { link: string; verifyUrl: string; amount: string; owner: string; memo?: string; registered: boolean }

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

// ---- DOM helpers ------------------------------------------------------------------------------------------

type Child = Node | string | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c !== undefined && c !== false) el.append(c);
  return el;
}
function button(label: string, onClick: (b: HTMLButtonElement) => void | Promise<void>, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", ...(cls ? { class: cls } : {}) }, label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    // Any failure shows next to the button's row; handlers that render their own errors catch first.
    const anchor = b.closest(".row") ?? b;
    if (anchor.nextElementSibling?.classList.contains("action-error")) anchor.nextElementSibling.remove();
    try {
      await onClick(b);
    } catch (e) {
      const line = errorLine((e as Error).message);
      line.classList.add("action-error");
      anchor.after(line);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}
const sol = (lamports: string | number | bigint) => {
  const s = BigInt(lamports).toString().padStart(10, "0");
  const frac = s.slice(-9).replace(/0+$/, "");
  return `${s.slice(0, -9)}${frac ? `.${frac}` : ""}`;
};
const short = (s: string, n = 4) => (s.length <= 2 * n + 1 ? s : `${s.slice(0, n)}…${s.slice(-n)}`);
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${info?.network === "devnet" ? "devnet" : "custom"}`;
const txLink = (sig: string) => h("a", { href: explorer(sig), target: "_blank", rel: "noopener", class: "mono" }, short(sig, 6));
const errorLine = (message: string) => h("p", { class: "error", role: "alert" }, message);

const main = document.getElementById("main")!;
let info: Info | undefined;
const nameOf = (address: string) => info?.team.find((m) => m.address === address)?.name;
const LAST_PLAN = "payroll-desk.plan";
const lastPlan = () => localStorage.getItem(LAST_PLAN) ?? undefined;
/** The plan to show: the one asked for, else the last one opened, else the newest, but only if the desk still has it. */
async function choosePlan(id: string | undefined): Promise<{ id?: string; plans: PlanSummary[] }> {
  const plans = await api<PlanSummary[]>("/plans");
  const known = (x: string | undefined) => (x !== undefined && plans.some((p) => p.planId === x) ? x : undefined);
  const chosen = known(id) ?? known(lastPlan()) ?? plans[0]?.planId;
  if (chosen === undefined) localStorage.removeItem(LAST_PLAN);
  else localStorage.setItem(LAST_PLAN, chosen);
  return chosen === undefined ? { plans } : { id: chosen, plans };
}
let poll: ReturnType<typeof setTimeout> | undefined;

function page(title: string, lede: string, ...children: Child[]) {
  main.replaceChildren(h("header", { class: "head" }, h("div", {}, h("h1", {}, title), h("p", {}, lede))), ...children.filter((c): c is Node | string => c !== undefined && c !== false));
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function markSteps(step: string, done: Partial<Record<string, boolean>> = {}) {
  for (const a of document.querySelectorAll<HTMLAnchorElement>("#steps a")) {
    const s = a.dataset["step"]!;
    if (s === step) a.setAttribute("aria-current", "step");
    else a.removeAttribute("aria-current");
    a.classList.toggle("done", done[s] === true);
    if (s === "run" || s === "audit") a.href = lastPlan() ? `#${s}/${lastPlan()}` : `#${s}`;
  }
}

// ---- 1. Treasury ------------------------------------------------------------------------------------------

async function treasuryView() {
  markSteps("treasury");
  const box = h("div", {}, h("p", { class: "empty" }, "Syncing the treasury…"));
  page("Treasury", "The private balance payroll is paid from. Only this desk holds its key.", box);
  const draw = async () => {
    const t = await api<Treasury>("/treasury");
    const parts = h("select", { "aria-label": "Number of parts" }, ...[2, 3, 4].map((n) => h("option", { value: String(n) }, `${n} parts`)));
    const amount = h("input", { type: "number", min: "0.001", step: "0.001", value: "0.05", "aria-label": "Deposit in SOL" });
    const out = h("div");
    const act = (label: string, fn: () => Promise<{ signature: string }>) =>
      button(label, async () => {
        out.replaceChildren(h("p", { class: "empty" }, "Sending…"));
        try {
          const r = await fn();
          out.replaceChildren(h("p", { class: "result ok" }, "Done. ", txLink(r.signature)));
          await draw();
        } catch (e) {
          out.replaceChildren(errorLine((e as Error).message));
        }
      }, "secondary");
    box.replaceChildren(
      h("section", { class: "split" },
        h("div", { class: "panel" },
          h("p", { class: "label" }, "Private balance"),
          h("p", { class: "figure" }, sol(t.balance), h("small", {}, "SOL")),
          h("div", { class: "utxos", "aria-label": "Spendable notes" }, ...t.utxos.map((u) => h("span", { class: "utxo" }, `${sol(u)} SOL`))),
          h("p", { class: "muted", style: "margin-top:12px;font-size:.875rem" },
            `${t.utxos.length} spendable note${t.utxos.length === 1 ? "" : "s"}. Each batch needs its own, so split before running batches side by side.`),
        ),
        h("div", { class: "panel" },
          h("p", { class: "label" }, "Treasury address"),
          h("p", { class: "addr" }, t.address),
          t.publicLamports !== undefined && h("p", { class: "muted", style: "margin-top:10px;font-size:.875rem" }, `Public SOL for fees: ${sol(t.publicLamports)}`),
          t.stale && h("p", { class: "muted", style: "margin-top:10px;font-size:.875rem" }, "A run is in progress; showing the last synced balance."),
        ),
      ),
      h("section", { class: "panel" },
        h("h2", {}, "Prepare"),
        h("div", { class: "row" }, parts, act("Split the balance", () => api("/treasury/split", { parts: Number(parts.value) }))),
        h("div", { class: "row", style: "margin-top:12px" }, amount, h("span", { class: "muted" }, "SOL"),
          act("Deposit privately", () => api("/treasury/deposit", { lamports: String(Math.round(Number(amount.value) * 1e9)) }))),
        out,
      ),
      h("div", { class: "row" }, h("a", { class: "button", href: "#payroll" }, "Next: payroll")),
    );
  };
  await draw().catch((e) => box.replaceChildren(errorLine((e as Error).message)));
}

// ---- 2. Payroll: CSV → plan -------------------------------------------------------------------------------

function parsePreview(csv: string): { address: string; amount: string; memo: string }[] {
  return csv.split(/\r?\n/).slice(1).filter((l) => l.trim() && !l.startsWith("#")).map((l) => {
    const [address = "", amount = "", ...memo] = l.split(",");
    return { address: address.trim(), amount: amount.trim(), memo: memo.join(",").trim() };
  });
}

function payrollView() {
  markSteps("payroll");
  const csv = h("textarea", { rows: "18", wrap: "off", spellcheck: "false", "aria-label": "Payroll CSV" });
  csv.value = info?.csv ?? "address,amount,memo\n";
  const preview = h("tbody");
  const total = h("span", { class: "mono" });
  const drawPreview = () => {
    const rows = parsePreview(csv.value);
    preview.replaceChildren(...rows.map((r) =>
      h("tr", {}, h("td", {}, nameOf(r.address) ?? h("span", { class: "muted" }, "unknown")), h("td", { class: "addr" }, short(r.address, 6)),
        h("td", { class: "num" }, r.amount), h("td", {}, r.memo))));
    total.textContent = `${rows.length} rows · ${rows.reduce((s, r) => s + (Number(r.amount) || 0), 0).toFixed(4)} SOL`;
  };
  csv.addEventListener("input", drawPreview);
  drawPreview();
  const out = h("div");
  page("Payroll", "Paste or edit the pay run. Planning checks every payee and batches up to 15 per transaction; nothing is paid yet.",
    h("section", { class: "split" },
      h("div", { class: "panel" }, h("h2", {}, "payroll.csv"), csv),
      h("div", { class: "panel" }, h("h2", {}, "Preview ", total),
        h("table", { class: "preview" }, h("thead", {}, h("tr", {}, h("th", {}, "Payee"), h("th", {}, "Address"), h("th", { class: "num" }, "SOL"), h("th", {}, "Memo"))), preview)),
    ),
    h("div", { class: "row" }, button("Plan payroll", async () => {
      out.replaceChildren(h("p", { class: "empty" }, "Checking every payee in the registry…"));
      try {
        const r = await api<{ plan: Plan; shortfall: boolean }>("/plans", { csv: csv.value });
        localStorage.setItem(LAST_PLAN, r.plan.planId);
        out.replaceChildren(planSummary(r.plan, r.shortfall));
      } catch (e) {
        out.replaceChildren(errorLine((e as Error).message));
      }
    })),
    out,
  );
}

function planSummary(plan: Plan, shortfall: boolean): HTMLElement {
  return h("section", { class: "panel", style: "margin-top:18px" },
    h("h2", {}, `Plan ${plan.planId}`),
    h("p", {}, `${plan.totals.payees} payments, ${sol(plan.totals.amount)} SOL, in ${plan.totals.batches} private transaction${plan.totals.batches === 1 ? "" : "s"}.`),
    h("div", { class: "batches", style: "margin-top:14px" }, ...plan.batches.map((b) => batchStrip(b))),
    plan.skipped.length > 0 && h("table", { style: "margin-top:14px" }, h("tbody", {}, ...plan.skipped.map((s) =>
      h("tr", { class: "skipped" }, h("td", {}, `line ${s.line}`), h("td", { class: "addr" }, short(s.recipient, 6)), h("td", { class: "num" }, s.amountUi),
        h("td", {}, "skipped: not registered for private payments (paying it would be a public withdrawal)"))))),
    plan.notes.length > 0 && h("ul", { class: "notes" }, ...plan.notes.map((n) => h("li", {}, n))),
    h("div", { class: "row", style: "margin-top:16px" },
      shortfall ? h("a", { class: "button secondary", href: "#treasury" }, "Deposit first") : h("a", { class: "button", href: `#run/${plan.planId}` }, "Next: run it")),
  );
}

function batchStrip(b: Batch, s?: BatchState): HTMLElement {
  const status = s?.status ?? "pending";
  return h("div", { class: `batch ${status}` },
    h("b", {}, b.id),
    h("div", {}, h("div", { class: "ticks", "aria-hidden": "true" }, ...b.payments.map(() => h("i"))),
      h("p", { class: "meta" }, `${b.payments.length} payees · ${sol(b.total)} SOL`, s?.signature ? " · " : "", s?.signature ? txLink(s.signature) : "")),
    h("span", { class: `pill ${status}` }, status === "confirmed" ? "Confirmed" : status === "submitted" ? "Sent, confirming" : "Pending"),
  );
}

// ---- 3. Run -----------------------------------------------------------------------------------------------

async function runView(id?: string) {
  const { id: chosen, plans } = await choosePlan(id);
  id = chosen;
  if (!id) {
    markSteps("run");
    page("Run", "Plan a payroll first.", h("a", { class: "button", href: "#payroll" }, "Go to payroll"));
    return;
  }
  const pick = h("select", { "aria-label": "Plan" }, ...plans.map((p) =>
    h("option", { value: p.planId, ...(p.planId === id ? { selected: "" } : {}) }, `Plan ${p.planId} · ${p.totals.payees} payees · ${sol(p.totals.amount)} SOL`)));
  pick.addEventListener("change", () => (location.hash = `#run/${pick.value}`));
  const body = h("div", {}, h("p", { class: "empty" }, "Loading…"));
  page("Run", "Each batch is one private transaction. If the desk stops midway, run again: sent batches are checked onchain, never paid twice.",
    h("div", { class: "row", style: "margin-bottom:16px" }, pick), body);

  const crash = h("input", { type: "checkbox" });
  const concurrency = h("select", { "aria-label": "Batches at once" }, ...[1, 2, 3].map((n) => h("option", { value: String(n), ...(n === 2 ? { selected: "" } : {}) }, `${n} at a time`)));
  const draw = async () => {
    const st = await api<PlanStatus>(`/plans/${id}`);
    const all = st.plan.batches.every((b) => st.state.batches[b.id]?.status === "confirmed");
    const started = Object.values(st.state.batches).some((b) => b.status !== "pending");
    markSteps("run", { treasury: true, payroll: true, run: all });
    const controls = st.job.running
      ? h("p", { class: "empty" }, "Running… batches are sent side by side, one note each.")
      : all
        ? h("div", { class: "row" }, h("span", { class: "pill confirmed" }, "Every batch confirmed"), h("a", { class: "button", href: `#audit/${id}` }, "Next: audit"))
        : h("div", { class: "row" },
            concurrency,
            button(started ? "Resume payroll" : "Run payroll", async () => {
              await api(`/plans/${id}/run`, { concurrency: Number(concurrency.value), ...(crash.checked ? { crashAfter: st.plan.batches[0]!.id } : {}) });
              crash.checked = false;
              await draw();
            }),
            h("label", { class: "check" }, crash, `Simulate a crash after ${st.plan.batches[0]!.id} lands`),
          );
    body.replaceChildren(
      ...[h("section", { class: "panel" }, h("h2", {}, `${st.plan.totals.payees} payments · ${sol(st.plan.totals.amount)} SOL`),
        h("div", { class: "batches" }, ...st.plan.batches.map((b) => batchStrip(b, st.state.batches[b.id]))),
        h("div", { style: "margin-top:16px" }, controls),
        st.job.crashed && !st.job.running && h("p", { class: "result bad" }, "The desk crashed after sending a batch, before recording it.",
          h("span", { class: "detail" }, "Press Resume: the saved signature is checked onchain first, so that batch is reconciled, not paid again.")),
        st.job.error && !st.job.crashed && !st.job.running && errorLine(st.job.error),
      ),
      st.job.log.length > 0 && h("section", { class: "panel" }, h("h2", {}, "Run log"),
        h("div", { class: "log", role: "log" }, ...st.job.log.map((l) =>
          h("div", {}, h("span", { class: "t" }, l.at.slice(11, 19)), h("span", { class: l.error ? "e" : /confirmed/.test(l.msg) ? "c" : "" },
            `${l.msg}${l.batch ? ` ${l.batch}` : ""}${l.error ? ` — ${l.error}` : ""}`))))),
      ].filter((c): c is HTMLElement => c !== false),
    );
    const log = body.querySelector(".log");
    if (log) log.scrollTop = log.scrollHeight;
    if (st.job.running) poll = setTimeout(() => void draw().catch(() => {}), 1500);
  };
  await draw().catch((e) => body.replaceChildren(errorLine((e as Error).message)));
}

// ---- 4. Audit ---------------------------------------------------------------------------------------------

async function auditView(id?: string) {
  id = (await choosePlan(id)).id;
  markSteps("audit", { treasury: true, payroll: true, run: true });
  if (!id) return page("Audit", "Run a payroll first.", h("a", { class: "button", href: "#payroll" }, "Go to payroll"));
  const st = await api<PlanStatus>(`/plans/${id}`);
  const ready = st.plan.batches.every((b) => st.state.batches[b.id]?.status === "confirmed");
  const bundle = h("div");
  const checks = h("div");
  const drawBundle = (a: NonNullable<PlanStatus["audit"]>) => {
    bundle.replaceChildren(
      h("p", {}, `${a.manifest.payees} payments, ${sol(a.manifest.total)} SOL, ${a.manifest.batches} transactions. Built ${a.manifest.createdAt.slice(0, 16).replace("T", " ")}.`),
      h("div", { class: "row", style: "margin-top:12px" }, ...a.files.map((f) =>
        h("a", { class: "button secondary", href: `/api/plans/${id}/audit/files/${f}`, download: f }, f))),
    );
    checks.replaceChildren(
      h("div", { class: "row" },
        button("Verify as the accountant", async () => {
          const r = await api<{ ok: boolean; payments?: number; total?: string; error?: string }>(`/plans/${id}/audit/verify`, {});
          checks.append(r.ok
            ? h("p", { class: "result ok" }, `Verified with no keys: ${r.payments} payments, ${sol(r.total!)} SOL.`,
                h("span", { class: "detail" }, "File hashes match, each receipt decrypts its transaction, and every row matches a verified onchain output."))
            : h("p", { class: "result bad" }, `Did not verify: ${r.error}`));
        }),
        button("Try a forged amount", async () => {
          const r = await api<{ ok: boolean; error?: string; change?: string }>(`/plans/${id}/audit/verify`, { forged: true });
          checks.append(r.ok
            ? h("p", { class: "result bad" }, "The forged copy verified. This should not happen.")
            : h("p", { class: "result ok" }, "Forgery caught against the chain.", h("span", { class: "detail" }, `${r.change}. ${r.error}`)));
        }, "danger"),
      ),
    );
  };
  page("Audit", "One bundle for your accountant: it opens this pay run and nothing else, and verifies with no wallet keys.",
    h("section", { class: "panel" }, h("h2", {}, `Pay run ${id}`),
      ready ? bundle : h("p", { class: "empty" }, "Every batch must be confirmed first."),
      ready && !st.audit && h("div", { class: "row", style: "margin-top:4px" }, button("Build audit bundle", async (b) => {
        bundle.replaceChildren(h("p", { class: "empty" }, "Matching every payment to the chain…"));
        try {
          drawBundle(await api<NonNullable<PlanStatus["audit"]>>(`/plans/${id}/audit`, {}));
          b.parentElement?.remove();
        } catch (e) {
          bundle.replaceChildren(errorLine((e as Error).message));
        }
      }))),
    h("section", { class: "panel" }, h("h2", {}, "Check it"), checks),
    h("div", { class: "row" }, h("a", { class: "button", href: "#payslips" }, "Next: payslips")),
  );
  if (st.audit) drawBundle(st.audit);
  else checks.replaceChildren(h("p", { class: "empty" }, "Build the bundle first."));
}

// ---- 5. Payslips (the employee's side) --------------------------------------------------------------------

async function payslipsView(name?: string) {
  markSteps("payslips", { treasury: true, payroll: true, run: true, audit: true });
  const people = (info?.team ?? []).filter((m) => m.canSignIn);
  const list = h("div");
  page("Payslips", "The employee's side, from their own wallet. A proof shows one payment to a landlord or bank, and nothing about co-workers.",
    h("section", { class: "panel" }, h("h2", {}, "Sign in as"),
      people.length ? h("div", { class: "people" }, ...people.map((m) =>
        h("a", { class: "button person", href: `#payslips/${encodeURIComponent(m.name)}`, "aria-pressed": String(m.name === name) }, m.name)))
        : h("p", { class: "empty" }, "This desk holds no payee keys. Payees run: payroll payslips --keypair <their key>")),
    list);
  if (!name) return;
  list.replaceChildren(h("p", { class: "empty" }, `Syncing ${name}'s wallet…`));
  try {
    const slips = await api<Payslip[]>(`/payees/${encodeURIComponent(name)}/payslips`);
    const proof = h("div");
    list.replaceChildren(h("section", { class: "panel" }, h("h2", {}, `${name}'s incoming payments`),
      slips.length === 0 ? h("p", { class: "empty" }, "Nothing yet.") :
        h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Memo"), h("th", { class: "num" }, "SOL"), h("th", {}, "Transaction"), h("th", {}))),
          h("tbody", {}, ...slips.map((p) => h("tr", {}, h("td", {}, p.memo ?? ""), h("td", { class: "num" }, sol(p.amount)), h("td", {}, txLink(p.signature)),
            h("td", {}, button("Prove this payment", async () => {
              proof.replaceChildren(h("p", { class: "empty" }, "Creating the proof…"));
              try {
                const r = await api<Proof>(`/payees/${encodeURIComponent(name)}/prove`, { signature: p.signature });
                proof.replaceChildren(h("section", { class: "panel" }, h("h2", {}, "Payment proof"),
                  h("p", {}, `${sol(r.amount)} SOL to ${name}${r.memo ? `, "${r.memo}"` : ""}. It opens this one output only.`),
                  h("p", { class: "prooflink" }, r.link),
                  h("div", { class: "row" },
                    h("a", { class: "button", href: r.verifyUrl, target: "_blank", rel: "noopener" }, "Open in the verifier"),
                    button("Copy link", async (b) => { await navigator.clipboard.writeText(r.link); b.textContent = "Copied"; }, "secondary"))));
              } catch (e) {
                proof.replaceChildren(errorLine((e as Error).message));
              }
            }, "secondary")))))),
      ), proof);
  } catch (e) {
    list.replaceChildren(errorLine((e as Error).message));
  }
}

// ---- Router -----------------------------------------------------------------------------------------------

async function route() {
  clearTimeout(poll);
  const [step = "treasury", arg] = location.hash.slice(1).split("/");
  try {
    if (step === "payroll") payrollView();
    else if (step === "run") await runView(arg);
    else if (step === "audit") await auditView(arg);
    else if (step === "payslips") await payslipsView(arg ? decodeURIComponent(arg) : undefined);
    else await treasuryView();
  } catch (e) {
    main.replaceChildren(errorLine((e as Error).message));
  }
}

try {
  info = await api<Info>("/info");
  document.getElementById("net")!.textContent = `${info.network} · treasury ${short(info.treasury)}`;
} catch (e) {
  document.getElementById("net")!.textContent = "desk API offline";
  main.replaceChildren(errorLine(`Can't reach the desk API: ${(e as Error).message}. Start it with: pnpm --filter @ringstack/payroll desk`));
}
window.addEventListener("hashchange", () => void route());
if (info) await route();
