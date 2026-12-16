import "@fontsource-variable/archivo/wdth.css";
import "@fontsource/martian-mono/400.css";
import "@fontsource/martian-mono/500.css";
import "./style.css";

// ---- API types (mirrors zk/milestone-escrow/client/src/desk/desk.ts) ------------------------------------

type ApproverId = "a" | "b" | "c";
interface Info {
  network: string;
  programId: string;
  funder: { name: string; address: string };
  payee: { name: string; address: string };
  approvers: { id: ApproverId; name: string; role: string; address: string }[];
}
interface PublicView {
  signers: { address: string; who: string }[];
  vaultChange: string;
  fee: string;
}
interface LogEntry {
  at: string;
  action: "deposit" | "create" | "release" | "refund";
  ok: boolean;
  code?: number;
  title: string;
  detail: string;
  signature?: string;
  public?: PublicView;
}
interface EscrowView {
  open: boolean;
  visible: boolean;
  amount: string;
  left: string;
  tranche: string;
  paid: string;
  threshold: number;
  deadline: string;
  createdAt: string;
  expired: boolean;
  payeeMatches: boolean;
}
interface Status {
  chainTime: string;
  funder: { privateBalance: string; sol: string };
  payee: { privateBalance: string; sol: string };
  escrow: EscrowView | null;
  busy: { action: string; step: string } | null;
  log: LogEntry[];
}

// ---- helpers ------------------------------------------------------------------------------------------------

const app = document.getElementById("app")!;
type Child = Node | string | undefined | false | null;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c !== undefined && c !== false && c !== null) el.append(c);
  return el;
}
const LAMPORTS = 1_000_000_000n;
const solText = (l: bigint | string) => (Number(l) / 1e9).toLocaleString("en", { maximumFractionDigits: 9 });
const sol = (l: bigint | string) => `${solText(l)} SOL`;
const short = (s: string, n = 4) => `${s.slice(0, n)}…${s.slice(-n)}`;
function lamports(text: string): bigint | undefined {
  const m = /^(\d{1,6})(?:\.(\d{1,9}))?$/.exec(text.trim());
  return m ? BigInt(m[1]!) * LAMPORTS + BigInt((m[2] ?? "").padEnd(9, "0")) : undefined;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
  return data;
}

// ---- state --------------------------------------------------------------------------------------------------

let info: Info;
let status: Status;
let statusAt = Date.now();
let lastJson = "";
let error = "";
const form = { amount: "0.09", tranche: "0.03", threshold: 2, minutes: "4" };
const approvals = new Set<ApproverId>();
let builder: "funder" | "payee" = "funder";

const name = (id: ApproverId) => info.approvers.find((a) => a.id === id)!.name;
const explorer = (kind: "tx" | "address", v: string) => `https://explorer.solana.com/${kind}/${v}${info.network === "devnet" ? "?cluster=devnet" : ""}`;
const link = (kind: "tx" | "address", v: string, text: string) => h("a", { href: explorer(kind, v), target: "_blank", rel: "noopener" }, text);

/** Seconds left before the deadline, by the chain's clock as of the last status plus time since. */
function secondsLeft(e: EscrowView): number {
  return Number(BigInt(e.deadline) - BigInt(status.chainTime)) - Math.floor((Date.now() - statusAt) / 1000);
}
const clock = (s: number) => (s <= 0 ? "passed" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`);

async function act(path: string, body: unknown = {}) {
  error = "";
  const run = api<LogEntry>(path, body);
  render();
  void poll(true);
  try {
    await run;
    if (path === "/api/release") approvals.clear();
  } catch (e) {
    error = (e as Error).message;
  }
  await load().catch(() => undefined);
  render();
}

// ---- views --------------------------------------------------------------------------------------------------

function header() {
  const e = status.escrow;
  const live = e?.open ?? false;
  return h("header", { class: "top" },
    h("div", {},
      h("h1", {}, "Milestone escrow"),
      h("p", { class: "lede" },
        `${info.funder.name} pays ${info.payee.name} in milestones. Each one needs ${live ? e!.threshold : "M"} of 3 approvals before a deadline; after it, whatever is left goes back to ${info.funder.name}. Amounts, the payee and the approvers stay private.`),
    ),
    h("p", { class: "net" }, `${info.network} · program `, link("address", info.programId, short(info.programId, 5))),
  );
}

function busyBar() {
  if (!status.busy) return null;
  const labels: Record<string, string> = { create: "Creating the escrow", release: "Releasing a milestone", refund: "Refunding", deposit: "Depositing", refresh: "Reading the chain" };
  return h("div", { class: "busy", role: "status" }, h("span", { class: "spin", "aria-hidden": "true" }), h("strong", {}, labels[status.busy.action] ?? status.busy.action), h("span", {}, status.busy.step));
}

function rail(e: EscrowView) {
  const amount = BigInt(e.amount);
  const tranche = BigInt(e.tranche);
  const paid = BigInt(e.paid);
  const n = Number((amount + tranche - 1n) / tranche);
  const segs = Array.from({ length: n }, (_, i) => {
    const start = tranche * BigInt(i);
    const size = start + tranche > amount ? amount - start : tranche;
    const state = paid >= start + size ? "paid" : e.open ? "locked" : "refunded";
    const label = { paid: `Paid to ${info.payee.name}`, locked: "Locked", refunded: `Back to ${info.funder.name}` }[state];
    return h("li", { class: `seg ${state}`, style: `flex:${Number(size)}` },
      h("span", { class: "bar", "aria-hidden": "true" }),
      h("span", { class: "k" }, `Milestone ${i + 1}`),
      h("span", { class: "v" }, sol(size)),
      h("span", { class: "s" }, label));
  });
  return h("ol", { class: "rail", "aria-label": "Milestones" }, ...segs);
}

function dealCard() {
  const e = status.escrow;
  if (!e || !e.open) return createCard(e);
  const left = secondsLeft(e);
  return h("section", { class: "card deal" },
    h("div", { class: "card-head" },
      h("h2", {}, `${sol(e.amount)} in escrow for ${info.payee.name}`),
      h("p", { class: `deadline ${left <= 0 ? "over" : ""}`, "data-deadline": "" }, left <= 0 ? "Deadline passed" : `Deadline in ${clock(left).replace(" left", "")}`),
    ),
    !e.visible && h("p", { class: "note wait" }, "The indexer hasn't shown the latest state of this escrow yet. It usually catches up within seconds."),
    rail(e),
    h("dl", { class: "facts" },
      h("div", {}, h("dt", {}, "Still locked"), h("dd", {}, sol(e.left))),
      h("div", {}, h("dt", {}, `Paid to ${info.payee.name}`), h("dd", {}, sol(e.paid))),
      h("div", {}, h("dt", {}, "Per milestone"), h("dd", {}, sol(e.tranche))),
      h("div", {}, h("dt", {}, "Approvals needed"), h("dd", {}, `${e.threshold} of 3`)),
    ),
  );
}

function createCard(prev: EscrowView | null) {
  const balance = BigInt(status.funder.privateBalance);
  const input = (key: "amount" | "tranche" | "minutes", label: string, unit: string) =>
    h("label", {}, label, h("span", { class: "unit" }, (() => {
      const i = h("input", { name: key, value: form[key], inputmode: "decimal", autocomplete: "off" });
      i.addEventListener("input", () => (form[key] = i.value));
      return i;
    })(), h("span", {}, unit)));
  const thresholds = h("div", { class: "seg-pick", role: "radiogroup", "aria-label": "Approvals needed" }, ...[1, 2, 3].map((n) => {
    const b = h("button", { type: "button", role: "radio", "aria-checked": String(form.threshold === n) }, `${n} of 3`);
    b.addEventListener("click", () => ((form.threshold = n), render()));
    return b;
  }));
  const submit = h("button", { type: "submit", class: "primary" }, "Lock funds in escrow");
  const f = h("form", { class: "create" },
    input("amount", "Amount", "SOL"),
    input("tranche", "Per milestone", "SOL"),
    h("div", { class: "field" }, h("span", { class: "label" }, "Approvals needed"), thresholds),
    input("minutes", "Deadline in", "minutes"),
    h("div", { class: "row" }, submit,
      h("span", { class: "hint" }, `${info.funder.name} has ${sol(balance)} private to lock.`)),
  );
  f.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const amount = lamports(form.amount);
    const tranche = lamports(form.tranche);
    const minutes = Number(form.minutes);
    if (!amount || !tranche || tranche > amount) return void ((error = "Enter an amount and a milestone size no bigger than it, in SOL."), render());
    if ((amount + tranche - 1n) / tranche > 20n) return void ((error = `At most 20 milestones: make each one at least ${sol((amount + 19n) / 20n)}.`), render());
    if (!(minutes >= 1)) return void ((error = "The deadline must be at least a minute away."), render());
    void act("/api/escrow", { amount: amount.toString(), tranche: tranche.toString(), threshold: form.threshold, minutes });
  });
  return h("section", { class: "card deal" },
    h("div", { class: "card-head" }, h("h2", {}, prev ? "Escrow closed. Start another?" : `Escrow funds for ${info.payee.name}`)),
    prev && rail(prev),
    h("p", { class: "note" }, `The amount, the payee, the three approvers and the rule are committed inside one private UTXO. ${info.payee.name} gets the escrow's viewing key, so they can check the terms before starting work.`),
    f,
  );
}

function approvalsCard() {
  const e = status.escrow;
  if (!e || !e.open) return null;
  const left = BigInt(e.left);
  const expired = secondsLeft(e) <= 0;
  const busy = status.busy !== null;
  const tiles = info.approvers.map((a) => {
    const on = approvals.has(a.id);
    const b = h("button", { type: "button", class: "person", "aria-pressed": String(on) },
      h("span", { class: "who" }, a.name), h("span", { class: "role" }, a.role), h("span", { class: "mono" }, short(a.address)),
      h("span", { class: "tick" }, on ? "Signs" : "Doesn't sign"));
    b.addEventListener("click", () => (on ? approvals.delete(a.id) : approvals.add(a.id), render()));
    return b;
  });
  const n = approvals.size;
  const forged = n > 0 && n < e.threshold;
  const pick = h("div", { class: "seg-pick small", role: "radiogroup", "aria-label": "Who sends it" }, ...(["funder", "payee"] as const).map((who) => {
    const b = h("button", { type: "button", role: "radio", "aria-checked": String(builder === who) }, who === "funder" ? info.funder.name : info.payee.name);
    b.addEventListener("click", () => ((builder = who), render()));
    return b;
  }));
  const release = h("button", { type: "button", class: forged ? "danger" : "primary" },
    n === 0 ? "Pick who signs" : forged ? `Release with ${n} of ${e.threshold} approvals` : `Release ${sol(left < BigInt(e.tranche) ? left : e.tranche)}`);
  release.toggleAttribute("disabled", busy || n === 0 || left === 0n || !e.visible);
  release.addEventListener("click", () => void act("/api/release", { approvers: [...approvals], builder }));
  return h("section", { class: "card" },
    h("div", { class: "card-head" }, h("h2", {}, "Approve a milestone"),
      h("p", { class: "sub" }, `${e.threshold} of these 3 must sign the transaction.`)),
    h("div", { class: "people" }, ...tiles),
    h("div", { class: "row" }, h("span", { class: "label" }, "Sent and paid for by"), pick),
    h("div", { class: "row" }, release,
      h("span", { class: "hint" },
        left === 0n ? "Every milestone is paid. The escrow stays open until the funder closes it after the deadline."
          : forged ? "Proves the missing approval anyway, the way a forger would. The program checks who actually signed."
            : expired ? "The deadline has passed; try it to see the program refuse."
              : builder === "payee" ? `${info.payee.name} only needs the escrow's viewing key to send a release.` : "")),
  );
}

function refundCard() {
  const e = status.escrow;
  if (!e || !e.open) return null;
  const expired = secondsLeft(e) <= 0;
  const b = h("button", { type: "button", class: expired ? "primary" : "ghost" }, `Refund ${sol(e.left)} to ${info.funder.name}`);
  b.toggleAttribute("disabled", status.busy !== null || !e.visible);
  b.addEventListener("click", () => void act("/api/refund"));
  return h("section", { class: "card slim" },
    h("div", { class: "row" }, b, h("span", { class: "hint" }, expired ? "The deadline has passed: the funder can close the escrow." : "Opens after the deadline. Try it now to see the program refuse.")));
}

function balances() {
  const deposit = h("button", { type: "button", class: "ghost small" }, "Deposit 0.05 SOL");
  deposit.toggleAttribute("disabled", status.busy !== null);
  deposit.addEventListener("click", () => void act("/api/deposit", { lamports: "50000000" }));
  return h("section", { class: "card balances" },
    h("div", {}, h("p", { class: "label" }, `${info.funder.name} · funder`), h("p", { class: "big" }, sol(status.funder.privateBalance)), h("p", { class: "sub" }, `private · ${sol(status.funder.sol)} in the public wallet`), deposit),
    h("div", {}, h("p", { class: "label" }, `${info.payee.name} · payee`), h("p", { class: "big pay" }, sol(status.payee.privateBalance)), h("p", { class: "sub" }, "private · received from the escrow")),
  );
}

function whoSees() {
  const row = (what: string, inside: string, outside: string) => h("tr", {}, h("th", { scope: "row" }, what), h("td", {}, inside), h("td", { class: outside === "Hidden" ? "hidden" : "" }, outside));
  return h("section", { class: "card side" },
    h("h2", {}, "Who sees what"),
    h("table", { class: "sees" },
      h("thead", {}, h("tr", {}, h("th", {}), h("th", { scope: "col" }, "With the escrow key"), h("th", { scope: "col" }, "Everyone else"))),
      h("tbody", {},
        row("Amount and milestones", "Yes", "Hidden"),
        row("Who gets paid", "Yes", "Hidden"),
        row("The approvers and the rule", "Yes", "Hidden"),
        row("That a release happened", "Yes", "Yes"),
        row("Who signed it", "Yes", "Yes"),
      )),
    h("p", { class: "note" }, "The funder and the payee hold the escrow's viewing key. Approvers sign Solana transactions, so their signatures are public; what they approved is not."),
  );
}

function logView() {
  const items = status.log.map((e) => {
    const t = new Date(e.at).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const pub = e.public;
    const moved = pub ? BigInt(pub.vaultChange) : 0n;
    return h("li", { class: `entry ${e.ok ? "ok" : "refused"}` },
      h("p", { class: "head" }, h("span", { class: "badge" }, e.ok ? "Done" : `Refused · ${e.code}`), h("strong", {}, e.title), h("time", {}, t)),
      h("p", { class: "detail" }, e.detail),
      pub && h("div", { class: "chain" },
        h("p", {}, h("span", { class: "label" }, "On the chain "), "signed by ", pub.signers.map((s) => s.who).join(", ")),
        h("p", {}, h("span", { class: "label" }, "SOL in or out of the pool "), moved === 0n ? "none: the amounts never left it" : `${moved > 0n ? "+" : ""}${sol(moved)} (a deposit is public)`),
        e.signature && h("p", {}, link("tx", e.signature, "View on Solana Explorer"))),
      !e.ok && h("p", { class: "chain" }, "The network refused it before it landed. Nothing moved."),
    );
  });
  return h("section", { class: "card side" }, h("h2", {}, "Activity"),
    items.length ? h("ol", { class: "log" }, ...items) : h("p", { class: "note" }, "Nothing yet. Lock funds in escrow to start."));
}

function render() {
  if (!info || !status) return;
  const scrollY = window.scrollY;
  // Rebuilding replaces the inputs; put focus and the caret back where they were.
  const active = document.activeElement as HTMLInputElement | null;
  const focusName = active?.tagName === "INPUT" ? active.name : null;
  const caret = focusName ? [active!.selectionStart, active!.selectionEnd] : null;
  app.replaceChildren(
    header(),
    busyBar() ?? "",
    error ? h("p", { class: "error", role: "alert" }, error) : "",
    h("div", { class: "grid" },
      h("div", { class: "main" }, dealCard(), approvalsCard() ?? "", refundCard() ?? "", balances()),
      h("aside", {}, whoSees(), logView()),
    ),
  );
  window.scrollTo(0, scrollY);
  if (focusName) {
    const el = app.querySelector<HTMLInputElement>(`input[name="${focusName}"]`);
    el?.focus();
    if (el && caret) el.setSelectionRange(caret[0] ?? null, caret[1] ?? null);
  }
}

// ---- data ---------------------------------------------------------------------------------------------------

async function load(refresh = false) {
  const s = await api<Status>(`/api/status${refresh ? "?refresh=1" : ""}`);
  // The chain clock moves on every poll; the countdown ticks on its own, so it alone doesn't re-render.
  const json = JSON.stringify({ ...s, chainTime: undefined, escrow: s.escrow && { ...s.escrow, expired: undefined } });
  statusAt = Date.now();
  status = s;
  if (json !== lastJson) {
    lastJson = json;
    render();
  }
}

let polling = false;
async function poll(fast = false) {
  if (polling) return;
  polling = true;
  try {
    await new Promise((r) => setTimeout(r, 400));
    while (status.busy || fast) {
      fast = false;
      await load().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 800));
    }
  } finally {
    polling = false;
  }
}

// The countdown ticks locally; the rest re-renders when the status changes.
setInterval(() => {
  const e = status?.escrow;
  const el = document.querySelector<HTMLElement>("[data-deadline]");
  if (!e || !el) return;
  const left = secondsLeft(e);
  el.textContent = left <= 0 ? "Deadline passed" : `Deadline in ${clock(left).replace(" left", "")}`;
  el.classList.toggle("over", left <= 0);
  if (left === 0 || left === -1) render();
}, 1000);
setInterval(() => void (status?.busy ? undefined : load().catch(() => undefined)), 15_000);

try {
  info = await api<Info>("/api/info");
  await load(true);
  render();
} catch (e) {
  app.replaceChildren(h("p", { class: "empty" }, `The escrow desk isn't answering: ${(e as Error).message}. Start it with `, h("code", {}, "pnpm --filter @ringstack/milestone-escrow-client desk"), "."));
}
