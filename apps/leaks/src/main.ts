import "@fontsource-variable/archivo/wdth.css";
import "./style.css";

import { addressHistory, adviseFromFacts, httpRpc, type AddressHistory, type Advice, type Bucket, type LeakStats, type PoolEvent } from "@ringstack/leakscan";

const app = document.querySelector<HTMLElement>("#app")!;

type Reason = "amount" | "roundtrip" | "reuse" | "none";
const REASONS: { key: Reason; stat: keyof LeakStats["byMainReason"]; label: string; explain: string }[] = [
  {
    key: "amount",
    stat: "uniqueAmount",
    label: "Unique amount",
    explain: "Exactly one recent deposit had this amount, so the amount alone points to it.",
  },
  {
    key: "roundtrip",
    stat: "roundTrip",
    label: "Round trip",
    explain: "The money went back to an address that had deposited into the pool.",
  },
  {
    key: "reuse",
    stat: "recipientReuse",
    label: "Reused recipient",
    explain: "The address had already received a withdrawal, which ties the two together.",
  },
  {
    key: "none",
    stat: "notLinked",
    label: "Not linked",
    explain: "None of these signals applies.",
  },
];

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const pct = (n: number, d: number) => (d === 0 ? "0%" : `${Math.round((100 * n) / d)}%`);
const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" }) : "–";
const sol = (n: number) => n.toLocaleString("en", { maximumFractionDigits: 9 });
const days = (s: LeakStats) =>
  s.from && s.to ? Math.max(1, Math.round((Date.parse(s.to) - Date.parse(s.from)) / 86_400_000)) : 0;

function bars(buckets: readonly Bucket[], unit: string): string {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return `<div class="bars">${buckets
    .map(
      (b) => `<div class="row" data-tip="${esc(`${b.label}: ${b.count} ${unit}`)}">
        <span>${esc(b.label)}</span>
        <span class="track"><span class="fill" style="width:${(100 * b.count) / max}%"></span></span>
        <span class="n">${b.count}</span>
      </div>`,
    )
    .join("")}</div>`;
}

function render(s: LeakStats) {
  const total = s.totals.withdrawals;
  const linked = s.withdrawals.linkable;
  const span = days(s);

  // One dot per withdrawal, grouped by its strongest link.
  let i = 0;
  const dots = REASONS.flatMap(({ key, stat }) =>
    Array.from({ length: s.byMainReason[stat] }, () => `<span class="dot" data-r="${key}" style="--i:${i++}"></span>`),
  ).join("");

  const legend = REASONS.map(
    ({ key, stat, label }) => `<li><button type="button" data-r="${key}" aria-pressed="false">
      <span class="swatch" style="background:var(--r-${key})"></span>
      ${label} <b>${s.byMainReason[stat]}</b></button></li>`,
  ).join("");

  const reasonCards = REASONS.slice(0, 3)
    .map(({ key, label, explain }) => {
      const n =
        key === "amount" ? s.withdrawals.uniqueAmountMatch : key === "roundtrip" ? s.withdrawals.roundTrip : s.withdrawals.recipientReuse;
      return `<div class="reason">
        <dt><span class="swatch" style="background:var(--r-${key})"></span>${label}<span class="share">${pct(n, total)}</span></dt>
        <div class="meter" aria-hidden="true"><span style="width:${pct(n, total)};background:var(--r-${key})"></span></div>
        <dd>${explain} ${n} of ${total} withdrawals.</dd>
      </div>`;
    })
    .join("");

  const dayMax = Math.max(1, ...s.daily.map((d) => d.deposits + d.withdrawals));
  const daily = s.daily
    .map(
      (d) => `<div class="day" data-tip="${esc(`${fmtDate(d.day)}: ${d.deposits} deposits, ${d.withdrawals} withdrawals`)}">
        <span class="seg w" style="height:${(100 * d.withdrawals) / dayMax}%"></span>
        <span class="seg d" style="height:${(100 * d.deposits) / dayMax}%"></span>
      </div>`,
    )
    .join("");

  const amounts = s.commonDepositAmounts
    .map((a) => `<tr><td>${sol(a.sol)} SOL</td><td class="num">${a.count}</td></tr>`)
    .join("");

  const dailyTable = s.daily
    .map(
      (d) =>
        `<tr><td>${fmtDate(d.day)}</td><td class="num">${d.deposits}</td><td class="num">${d.withdrawals}</td><td class="num">${pct(Math.round(d.uniqueMatchShare * d.withdrawals), d.withdrawals)}</td></tr>`,
    )
    .join("");

  app.innerHTML = `
  <header class="hero">
    <p class="scope">Helius shielded pool on ${esc(s.network)}, ${fmtDate(s.from)} to ${fmtDate(s.to)} (${span} ${span === 1 ? "day" : "days"})</p>
    <h1>${linked} of ${total} withdrawals could be traced from public data.</h1>
    <p class="lede">Deposits into the pool and withdrawals out of it are public: anyone can see the address and the amount. Payments inside the pool are not. Each dot below is one withdrawal, coloured by the strongest public link it has to a deposit or to another withdrawal.</p>
    <div class="field" role="img" aria-label="${esc(
      REASONS.map(({ stat, label }) => `${label}: ${s.byMainReason[stat]}`).join(", "),
    )}">${dots}</div>
    <ul class="legend" aria-label="Highlight withdrawals by reason">${legend}</ul>
  </header>

  <section>
    <h2>What gives withdrawals away</h2>
    <p>A withdrawal can show more than one of these, so the shares can add up to more than the total linked.</p>
    <dl class="reasons">${reasonCards}</dl>
  </section>

  <section>
    <h2>How big is the crowd</h2>
    <p>Before amounts or addresses are considered, a withdrawal could have come from any earlier deposit: a median of <strong>${s.medianNaiveSet}</strong> deposits. Matching the exact amount within ${s.windowHours / 24} days shrinks that crowd, sometimes to one.</p>
    <div class="charts">
      <figure>
        <figcaption>Earlier deposits with the same amount</figcaption>
        <p>Withdrawals by how many deposits of the exact same amount came before them. Zero is safest; one is a direct match.</p>
        ${bars(s.exactSetSizes, "withdrawals")}
      </figure>
      <figure>
        <figcaption>Time since the matching deposit</figcaption>
        <p>For withdrawals that match a deposit's amount: how long the money stayed in the pool.</p>
        ${bars(s.matchDelayHours, "withdrawals")}
      </figure>
    </div>
  </section>

  <section>
    <h2>Activity</h2>
    <p>Deposits and withdrawals per day. More activity means a bigger crowd to blend into.</p>
    <div class="charts">
      <figure>
        <figcaption>Per day</figcaption>
        <ul class="legend" aria-hidden="true" style="margin-bottom:12px">
          <li><span style="display:inline-flex;gap:8px;align-items:center;font-size:15px;color:var(--text-2)"><span class="swatch" style="background:var(--bar)"></span>Deposits</span></li>
          <li><span style="display:inline-flex;gap:8px;align-items:center;font-size:15px;color:var(--text-2)"><span class="swatch" style="background:var(--act-w)"></span>Withdrawals</span></li>
        </ul>
        <div class="daily" role="img" aria-label="Deposits and withdrawals per day; see the table below">${daily}</div>
        <div class="axis"><span>${fmtDate(s.daily[0]?.day ?? null)}</span><span>${fmtDate(s.daily.at(-1)?.day ?? null)}</span></div>
        <details><summary>Show as a table</summary>
          <table><thead><tr><th>Day</th><th class="num">Deposits</th><th class="num">Withdrawals</th><th class="num">Unique amount</th></tr></thead><tbody>${dailyTable}</tbody></table>
        </details>
      </figure>
      <figure>
        <figcaption>Common deposit amounts</figcaption>
        <p>Withdrawing one of these amounts blends in with many deposits.</p>
        <table><thead><tr><th>Amount</th><th class="num">Deposits</th></tr></thead><tbody>${amounts}</tbody></table>
      </figure>
    </div>
  </section>

  <section>
    <h2>Before you withdraw</h2>
    <ul class="advice">
      <li><strong>Use a fresh address</strong>Never withdraw to an address that deposited, or that already received a withdrawal.</li>
      <li><strong>Avoid your deposit amount</strong>Withdraw a different amount, or split it into amounts many others use.</li>
      <li><strong>Give it time</strong>Every deposit that lands before you withdraw grows the crowd you hide in.</li>
      <li><strong>Or stay inside</strong>Paying privately inside the pool reveals no amount and no address at all.</li>
    </ul>
  </section>

  ${s.recentDepositAmounts && s.vault ? checkerHtml(s) : ""}

  <footer>
    <p>This page publishes totals only: no addresses and no transactions. It counts deposits and withdrawals of SOL, read from successful pool transactions over public RPC. "Linked" means a public signal ties a withdrawal to a deposit or another withdrawal. It is not proof of who sent it, and a careful observer may find links that this misses.</p>
    <p>Devnet activity is mostly tests, including this project's own, so treat the numbers as a demonstration of the method. Updated ${esc(new Date(s.generatedAt).toUTCString())}. <a href="../">ringstack docs</a> · <a href="./stats.json">stats.json</a></p>
  </footer>`;

  wire();
  if (s.recentDepositAmounts && s.vault) wireChecker(s);
}

// ---- Check a withdrawal before making it ----------------------------------------------------------------

const RPC: Record<string, string> = { devnet: "https://api.devnet.solana.com", mainnet: "https://api.mainnet-beta.solana.com" };
const LAMPORTS = 1_000_000_000n;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** SOL text → lamports, or undefined. */
function lamports(text: string): bigint | undefined {
  const m = /^(\d{1,9})(?:\.(\d{1,9}))?$/.exec(text.trim());
  if (!m) return undefined;
  const v = BigInt(m[1]!) * LAMPORTS + BigInt((m[2] ?? "").padEnd(9, "0"));
  return v > 0n ? v : undefined;
}
const solOf = (l: bigint | string) => sol(Number(l) / 1e9);
const ago = (secs: number) => (secs < 3600 ? `${Math.max(1, Math.round(secs / 60))} min ago` : secs < 86400 ? `${Math.round(secs / 3600)} h ago` : `${Math.round(secs / 86400)} days ago`);

function checkerHtml(s: LeakStats): string {
  return `<section class="checker" id="check">
    <h2>Check a withdrawal before you make it</h2>
    <p>Enter what you plan to withdraw and where to. The check uses this report's deposit amounts, and looks up the history of only the addresses you enter.</p>
    <form novalidate>
      <label>Amount<span class="unit"><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.5" required /><span>SOL</span></span></label>
      <label>Withdraw to<input name="recipient" autocomplete="off" spellcheck="false" placeholder="Solana address" required /></label>
      <label class="wide">Addresses you deposited from <span class="opt">(optional, one per line)</span><textarea name="mine" rows="2" spellcheck="false" placeholder="Leave empty to check only the amount and the recipient"></textarea></label>
      <label class="wide">Looked up through<input name="rpc" value="${esc(RPC[s.network] ?? RPC["devnet"]!)}" spellcheck="false" /></label>
      <p class="wide privacy"><strong>This RPC sees every address you check, together.</strong> Asking about your deposit address and your withdrawal address in one go tells its operator they're linked, before you've withdrawn. Use an RPC you run or trust, or check offline with <code>leakscan advise</code>.</p>
      <div class="wide actions"><button type="submit">Check this withdrawal</button><span class="status" role="status"></span></div>
    </form>
    <div class="verdict" aria-live="polite"></div>
  </section>`;
}

function wireChecker(s: LeakStats) {
  const form = app.querySelector<HTMLFormElement>(".checker form")!;
  const out = app.querySelector<HTMLElement>(".checker .verdict")!;
  const status = form.querySelector<HTMLElement>(".status")!;
  const button = form.querySelector<HTMLButtonElement>("button")!;
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const amount = lamports(field("amount").value);
    const recipient = field("recipient").value.trim();
    const mine = [...new Set(field("mine").value.split(/[\s,]+/).map((a) => a.trim()).filter(Boolean))];
    const problems = [
      amount === undefined && "Enter an amount in SOL, like 0.5.",
      !BASE58.test(recipient) && "Enter the Solana address you'll withdraw to.",
      mine.some((a) => !BASE58.test(a)) && "One of your deposit addresses isn't a Solana address.",
      mine.length > 5 && "Enter at most 5 deposit addresses.",
    ].filter((x): x is string => typeof x === "string");
    if (problems.length > 0 || amount === undefined) {
      out.innerHTML = `<p class="problem">${problems.map(esc).join("<br>")}</p>`;
      return;
    }

    button.disabled = true;
    out.innerHTML = "";
    try {
      const rpc = httpRpc(field("rpc").value.trim());
      const lookups = [recipient, ...mine.filter((a) => a !== recipient)];
      const generated = Date.parse(s.generatedAt) / 1000;
      const windowStart = generated - s.windowHours * 3600;
      const found = new Map<string, AddressHistory>();
      for (const [i, a] of lookups.entries()) {
        status.textContent = `Looking up ${a.slice(0, 4)}…${a.slice(-4)} (${i + 1} of ${lookups.length})`;
        found.set(
          a,
          await addressHistory(rpc, a, {
            vault: s.vault!,
            maxTransactions: 150,
            concurrency: 2,
            // Your deposits matter only inside the report's window. A recipient links at any age, through an
            // earlier withdrawal to it or a deposit from it; one of each is all the check needs.
            ...(a !== recipient
              ? { sinceTime: windowStart }
              : mine.includes(a)
                ? {}
                : { stopWhen: (es: readonly PoolEvent[]) => es.some((x) => x.kind === "withdrawal") && es.some((x) => x.kind === "deposit") }),
          }),
        );
      }
      const now = Date.now() / 1000;
      const eventsOf = (a: string) => found.get(a)?.events ?? [];
      const myDeposits = mine.flatMap(eventsOf).filter((x) => x.kind === "deposit");
      const recipientEvents = eventsOf(recipient);
      const recipientWithdrawals = recipientEvents.filter((x) => x.kind === "withdrawal").length;
      // A recipient that deposited into the pool is a round trip, whether or not you listed it as yours.
      const recipientDeposited = recipientEvents.some((x) => x.kind === "deposit");
      const partial = lookups.filter((a) => {
        const h = found.get(a)!;
        return h.examined < h.transactions;
      });
      // The report counts deposits up to when it was generated; add any of yours of this amount made since.
      const sameAmount =
        (s.recentDepositAmounts[amount.toString()] ?? 0) +
        myDeposits.filter((x) => x.amount === amount.toString() && x.time > generated).length;
      const advice = adviseFromFacts({
        amount,
        recipient,
        sameAmountDeposits: sameAmount,
        myDeposits: myDeposits.map((x) => ({ amount: x.amount, ageSecs: now - x.time })),
        myDepositAddresses: recipientDeposited && !mine.includes(recipient) ? [...mine, recipient] : mine,
        recipientWithdrawals,
        windowSecs: s.windowHours * 3600,
      });
      out.innerHTML = verdictHtml(s, advice, {
        amount,
        sameAmount,
        myDeposits,
        recipientWithdrawals,
        recipientDeposited,
        partial: partial.map((a) => ({ address: a, ...found.get(a)! })),
        now,
        checkedMine: mine.length,
      });
    } catch (err) {
      out.innerHTML = `<p class="problem">The lookup failed: ${esc((err as Error).message)}. Try again, or use another RPC.</p>`;
    } finally {
      status.textContent = "";
      button.disabled = false;
    }
  });
}

const HEADLINE = {
  high: "High risk: this withdrawal points back to you.",
  medium: "Some risk: this withdrawal can be linked.",
  low: "Low risk: nothing public links this withdrawal.",
};

function verdictHtml(
  s: LeakStats,
  advice: Advice,
  f: {
    amount: bigint;
    sameAmount: number;
    myDeposits: PoolEvent[];
    recipientWithdrawals: number;
    recipientDeposited: boolean;
    partial: { address: string; examined: number; transactions: number }[];
    now: number;
    checkedMine: number;
  },
): string {
  const deps = f.myDeposits.slice(0, 6).map((d) => `${solOf(d.amount)} SOL, ${ago(f.now - d.time)}`);
  return `<div class="risk ${advice.risk}">
      <h3>${HEADLINE[advice.risk]}</h3>
      ${advice.warnings.length ? `<ul>${advice.warnings.map((w) => `<li>${esc(w.message)}</li>`).join("")}</ul>` : ""}
    </div>
    ${f.partial
      .map(
        (p) =>
          `<p class="problem">Only the latest ${p.examined} of ${p.transactions} transactions of ${esc(p.address.slice(0, 4))}…${esc(p.address.slice(-4))} were checked, so a deposit or withdrawal further back may be missing. Treat a low risk with care, or run <code>leakscan advise</code> with a full local scan.</p>`,
      )
      .join("")}
    ${advice.suggestions.length ? `<div class="instead"><h3>Instead</h3><ul>${advice.suggestions.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
    <dl class="checked">
      <dt>Deposits of exactly ${solOf(f.amount)} SOL</dt><dd>${f.sameAmount} in the ${s.windowHours / 24} days to ${fmtDate(s.generatedAt)}${f.sameAmount === 0 ? " (none: the amount can't point to a deposit)" : ""}</dd>
      <dt>Your deposits found</dt><dd>${f.checkedMine === 0 ? "not checked: no deposit addresses entered" : deps.length ? esc(deps.join(" · ")) : "none in recent history"}</dd>
      <dt>Has the recipient received a withdrawal?</dt><dd>${f.recipientWithdrawals > 0 ? "Yes" : "No"}</dd>
      <dt>Has the recipient deposited into the pool?</dt><dd>${f.recipientDeposited ? "Yes: withdrawing to it is a round trip" : "No"}</dd>
    </dl>`;
}

function wire() {
  const field = app.querySelector<HTMLElement>(".field")!;
  const buttons = [...app.querySelectorAll<HTMLButtonElement>(".hero .legend button")];
  for (const b of buttons) {
    b.addEventListener("click", () => {
      const on = b.getAttribute("aria-pressed") !== "true";
      for (const o of buttons) o.setAttribute("aria-pressed", "false");
      b.setAttribute("aria-pressed", String(on));
      if (on) field.dataset["focus"] = b.dataset["r"]!;
      else delete field.dataset["focus"];
      for (const d of field.querySelectorAll<HTMLElement>(".dot")) d.classList.toggle("on", on && d.dataset["r"] === b.dataset["r"]);
    });
  }

  const tip = document.createElement("div");
  tip.className = "tip";
  tip.hidden = true;
  document.body.append(tip);
  app.addEventListener("pointermove", (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>("[data-tip]");
    if (!t) return void (tip.hidden = true);
    tip.textContent = t.dataset["tip"]!;
    tip.hidden = false;
    const x = Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8);
    tip.style.left = `${x}px`;
    tip.style.top = `${e.clientY + 14}px`;
  });
  app.addEventListener("pointerleave", () => (tip.hidden = true));
}

try {
  const res = await fetch("./stats.json", { cache: "no-cache" });
  if (!res.ok) throw new Error(String(res.status));
  render((await res.json()) as LeakStats);
} catch {
  app.innerHTML = `<p class="empty">No scan has been published yet. Run <code>leakscan scan</code> and <code>leakscan stats</code>, then put stats.json next to this page.</p>`;
}
