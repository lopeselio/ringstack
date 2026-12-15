import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/instrument-sans/600.css";
import "@fontsource/martian-mono/400.css";
import "@fontsource/martian-mono/500.css";
import "@fontsource/martian-mono/600.css";
import "./style.css";

// ---- API types (mirroring apps/agent-mcp/src/console) --------------------------------------------------------

interface Policy { maxPerCall: string; dailyBudget: string; allowHosts: string[] | null }
interface Info { address: string; cluster: string; apiUrl: string; policy: Policy }
interface ToolCall { tool: string; arguments: Record<string, unknown>; text: string; isError: boolean }
interface Wallet { address: string; privateBalanceSol: string; spentTodaySol: string; dailyBudgetSol: string; maxPerCallSol: string; allowHosts: string[] | "any" }
interface Exchange {
  method: string; url: string; payment?: string; status: number; statusText: string;
  request?: string; settled?: string; contentType?: string; body: string; ms: number;
}
type FetchResult =
  | { status: number; paid: { amountSol: string; signature: string } | null; body: string }
  | { refused: string; reason: string; paid: null }
  | { error: string; paid?: { amountSol: string; signature: string } };
interface Ask { call: ToolCall; data: FetchResult | null; exchanges: Exchange[]; ms: number }
interface Spending { today: { spentSol: string; budgetSol: string }; payments: { at: string; host: string; url: string; amountSol: string; signature: string; order: string }[] }
interface Challenge { ringpay?: string; nonce?: string; price?: string; expiresAt?: string; reason?: string }

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

// ---- DOM helpers ------------------------------------------------------------------------------------------

type Child = Node | string | undefined | false | null;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c !== undefined && c !== false && c !== null) el.append(c);
  return el;
}
const short = (s: string, n = 4) => (s.length <= 2 * n + 1 ? s : `${s.slice(0, n)}…${s.slice(-n)}`);
const errorLine = (message: string) => h("p", { class: "error", role: "alert" }, message);
const parse = <T>(s: string): T | undefined => {
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
};

const rail = document.getElementById("rail")!;
const main = document.getElementById("main")!;
let info: Info;
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}${info.cluster === "devnet" ? "?cluster=devnet" : ""}`;
const txLink = (sig: string) => h("a", { href: explorer(sig), target: "_blank", rel: "noopener", class: "mono" }, short(sig, 8));

// ---- Rail: wallet and policy ------------------------------------------------------------------------------

const walletBox = h("div", {}, h("p", { class: "small" }, "Syncing the wallet…"));

let wallet: Wallet | undefined;
async function drawWallet() {
  const { data } = await api<{ data: Wallet }>("/wallet");
  wallet = data;
  const spent = Number(data.spentTodaySol);
  const budget = Number(data.dailyBudgetSol);
  const pct = budget > 0 ? Math.min(100, (spent / budget) * 100) : 100;
  walletBox.replaceChildren(
    h("h2", {}, "Private balance"),
    h("p", { class: "figure" }, data.privateBalanceSol, h("small", {}, "SOL")),
    h("p", { class: "addr", style: "margin-top:6px" }, data.address),
    h("h2", {}, "Spent today"),
    h("div", { class: `meter${pct >= 100 ? " full" : ""}`, role: "meter", "aria-valuemin": "0", "aria-valuemax": String(budget), "aria-valuenow": String(spent), "aria-label": "Spent today" },
      h("i", { style: `width:${pct}%` })),
    h("p", { class: "small" }, `${data.spentTodaySol} of ${data.dailyBudgetSol} SOL`),
  );
}

function drawPolicy(p: Policy) {
  const max = h("input", { type: "text", inputmode: "decimal", value: p.maxPerCall, "aria-describedby": "max-help" });
  const daily = h("input", { type: "text", inputmode: "decimal", value: p.dailyBudget });
  const hosts = h("input", { type: "text", value: p.allowHosts?.join(", ") ?? "", placeholder: "any host" });
  const status = h("div", { "aria-live": "polite" });
  const save = h("button", { type: "submit" }, "Save limits");
  const form = h("form", {},
    h("h2", {}, "Spending limits"),
    h("label", {}, "Most per call (SOL)", max),
    h("label", {}, "Daily budget (SOL)", daily),
    h("label", {}, "Hosts it may pay (comma-separated)", hosts),
    save, status,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const list = hosts.value.split(",").map((s) => s.trim()).filter(Boolean);
      const next = await api<Policy>("/policy", { maxPerCall: max.value, dailyBudget: daily.value, allowHosts: list.length ? list : null });
      info.policy = next;
      status.replaceChildren(h("p", { class: "saved" }, "Saved. The next call is checked against these limits."));
      await drawWallet();
    } catch (err) {
      status.replaceChildren(errorLine((err as Error).message));
    } finally {
      save.disabled = false;
    }
  });
  return form;
}

// ---- Main: ask, trace, answer -----------------------------------------------------------------------------

const ROUTES = [
  { path: "/v1/forecast", label: "3-day forecast (paid)" },
  { path: "/v1/alerts", label: "Weather alerts (paid)" },
  { path: "/", label: "What the API sells (free)" },
];

function drawMain() {
  const route = h("select", { "aria-label": "Endpoint" }, ...ROUTES.map((r) => h("option", { value: r.path }, r.label)));
  const city = h("input", { type: "text", value: "Lisbon", "aria-label": "City", size: "14" });
  const urlLine = h("p", { class: "url" });
  const target = () => {
    const u = new URL(route.value, info.apiUrl);
    if (route.value !== "/") u.searchParams.set("city", city.value.trim() || "Lisbon");
    return u.toString();
  };
  const sync = () => {
    city.disabled = route.value === "/";
    urlLine.textContent = `paid_fetch → GET ${target()}`;
  };
  route.addEventListener("change", sync);
  city.addEventListener("input", sync);
  sync();

  const out = h("div");
  const go = h("button", { type: "submit" }, "Ask with paid_fetch");
  const form = h("form", { class: "row" }, route, city, go);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    go.disabled = true;
    out.replaceChildren(h("section", { class: "panel" }, h("p", { class: "empty" }, "The agent is calling the API. If it asks for payment, the agent pays privately and retries…")));
    try {
      const r = await api<Ask>("/ask", { url: target() });
      await drawWallet().catch(() => {});
      drawAsk(out, r);
      void drawLedger();
    } catch (err) {
      out.replaceChildren(h("section", { class: "panel" }, errorLine((err as Error).message)));
    } finally {
      go.disabled = false;
    }
  });

  main.replaceChildren(
    h("header", { class: "head" },
      h("h1", {}, "Ask a paid API"),
      h("p", {}, "This agent has a private wallet and the ringstack MCP tools. When an API answers 402 Payment Required, the agent pays privately within its limits, retries, and gets the answer."),
    ),
    h("section", { class: "panel" }, form, urlLine),
    out,
    ledgerBox,
  );
}

const step = (cls: string, title: string, ...body: Child[]) => h("li", cls ? { class: cls } : {}, h("div", {}, h("h3", {}, title), ...body));
const statusTag = (s: number) => h("span", { class: `status ${s === 402 ? "s402" : s < 300 ? "s200" : "sbad"}` }, `${s}`);
const kv = (...rows: [string, Child][]) => h("dl", { class: "kv" }, ...rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));

function drawAsk(out: HTMLElement, r: Ask) {
  const first = r.exchanges[0];
  const retry = r.exchanges.filter((x) => x.payment !== undefined).at(-1);
  const data = r.data;
  const paid = data && "paid" in data && data.paid ? data.paid : null;
  const refused = data && "refused" in data ? data : null;
  const failed = data && "error" in data ? data : null;
  const challenge = first?.status === 402 ? parse<Challenge>(first.body) : undefined;
  const payee = challenge?.ringpay?.match(/^ringpay:([1-9A-HJ-NP-Za-km-z]+)/)?.[1];

  const trace = h("ol", { class: "trace" });
  if (first) {
    trace.append(step(first.status === 402 ? "ok" : first.status < 300 ? "ok" : "bad", "Asked the API",
      h("p", { class: "http" }, `${first.method} ${new URL(first.url).pathname}${new URL(first.url).search}`, statusTag(first.status)),
      challenge && kv(["Price", `${challenge.price} SOL`], ["Pay to", payee ? short(payee, 6) : "?"], ["Order", challenge.nonce ?? "?"], ["Expires", (challenge.expiresAt ?? "").slice(11, 19) + " UTC"]),
      first.status !== 402 && h("p", {}, "No payment asked: the API answered directly."),
    ));
  }
  if (!first && failed) trace.append(step("bad", "Asked the API", h("p", {}, failed.error), h("p", {}, "Nothing was paid.")));
  if (first?.status === 402) {
    if (refused) {
      trace.append(step("bad", "Checked the spending limits", h("p", {}, `Refused: ${refused.reason}.`), h("p", {}, "Nothing was paid. The limits are checked before any money moves.")));
    } else if (paid) {
      const hosts = info.policy.allowHosts;
      trace.append(step("ok", "Checked the spending limits", kv(
        ["Per call", `${paid.amountSol} ≤ ${info.policy.maxPerCall} SOL`],
        ["Today", wallet ? `${wallet.spentTodaySol} of ${wallet.dailyBudgetSol} SOL, including this call` : `within ${info.policy.dailyBudget} SOL`],
        ["Host", hosts ? `${new URL(first.url).host} is allowed` : "any host allowed"],
      )));
      trace.append(step("ok", "Paid privately", kv(["Amount", `${paid.amountSol} SOL`], ["Transaction", txLink(paid.signature)]),
        h("p", {}, "Onchain, the amount and the order id are encrypted. Only the API can read its own payment.")));
    } else if (failed) {
      // Only paid_fetch knows whether money moved before the error; without `paid`, nothing was paid.
      trace.append(step("bad", "Tried to pay", h("p", {}, `The call failed before paying: ${failed.error}`), h("p", {}, "Nothing was paid.")));
    }
    if (failed && paid) {
      trace.append(step("bad", "Retried with the payment", h("p", {}, failed.error),
        h("p", {}, "The payment went through; the agent can retry the request with the same signature instead of paying again.")));
    }
    if (retry && !(failed && paid)) {
      const ok = retry.status < 300;
      const why = ok ? undefined : parse<Challenge>(retry.body)?.reason;
      trace.append(step(ok ? "ok" : "bad", "Retried with the payment",
        h("p", { class: "http" }, `${retry.method} ${new URL(retry.url).pathname}  + RingPay-Payment`, statusTag(retry.status)),
        ok ? kv(["Settled", retry.settled ? short(retry.settled, 8) : "—"]) : h("p", {}, `The API refused the payment${why ? `: ${why}` : ""}.`),
      ));
    } else if (!retry && (refused || (failed && !paid))) {
      trace.append(step("skip", "Retried with the payment", h("p", {}, "Not sent.")));
    }
  }

  const final = r.exchanges.at(-1);
  const answered = final && final.status < 300 && data && "body" in data;
  const body = answered ? parse<unknown>(data.body) : undefined;

  const sections: Child[] = [
    h("section", { class: "panel" }, h("h2", {}, `What happened · ${(r.ms / 1000).toFixed(1)} s`), trace),
    answered && h("section", { class: "panel" }, h("h2", {}, "The answer"), renderAnswer(body, data.body),
      h("details", {}, h("summary", {}, "Raw response"), h("pre", { class: "code" }, body === undefined ? data.body : JSON.stringify(body, null, 2)))),
    h("section", { class: "panel" },
      h("h2", {}, "What the AI receives"),
      h("p", { class: "sub" }, "In Claude, or any MCP client, this is the paid_fetch result the model reads and answers you from. It goes only to the agent that made the call."),
      h("pre", { class: "code" }, `paid_fetch ${JSON.stringify(r.call.arguments)}\n\n${r.call.text}`),
    ),
    paid && h("section", { class: "panel" },
      h("h2", {}, "Who sees what"),
      h("div", { class: "seen" },
        h("div", {}, h("h3", {}, "This agent, and you"), h("ul", {}, h("li", {}, "The answer"), h("li", {}, `What it paid: ${paid.amountSol} SOL`), h("li", {}, "Its balance and limits"))),
        h("div", {}, h("h3", {}, "The API"), h("ul", {}, h("li", {}, "This request"), h("li", {}, "Its own payment and order id"), h("li", { class: "no" }, "Not the agent's balance"), h("li", { class: "no" }, "Not its other payments"))),
        h("div", {}, h("h3", {}, "Everyone else"), h("ul", {}, h("li", {}, "One shielded transaction: ", txLink(paid.signature)), h("li", { class: "no" }, "No amount"), h("li", { class: "no" }, "No order id, no question"))),
      ),
    ),
  ];
  out.replaceChildren(...sections.filter((c): c is Node => c instanceof Node));
}

function renderAnswer(body: unknown, raw: string): Node {
  const b = body as { city?: string; days?: { day: number; high: number; low: number; conditions: string }[]; alerts?: { level: string; text: string }[] } | undefined;
  if (b?.days) {
    const names = ["Today", "Tomorrow", "In 2 days"];
    return h("div", {}, h("p", { class: "muted", style: "margin-bottom:10px" }, `Forecast for ${b.city}`),
      h("div", { class: "days" }, ...b.days.map((d) => h("div", { class: "day" }, h("b", {}, names[d.day] ?? `Day ${d.day}`),
        h("p", { class: "t" }, `${d.high}°`, h("small", {}, ` / ${d.low}°`)), h("span", {}, d.conditions)))));
  }
  if (b?.alerts) {
    return b.alerts.length === 0
      ? h("p", {}, `No weather alerts for ${b.city}.`)
      : h("div", { class: "row" }, ...b.alerts.map((a) => h("p", { class: "alert" }, `${a.level}: ${a.text}`)));
  }
  return h("pre", { class: "code" }, body === undefined ? raw : JSON.stringify(body, null, 2));
}

// ---- Ledger -----------------------------------------------------------------------------------------------

const ledgerBox = h("section", { class: "panel" });
async function drawLedger() {
  const { data } = await api<{ data: Spending }>("/spending");
  const rows = [...data.payments].reverse().slice(0, 8);
  ledgerBox.replaceChildren(
    h("h2", {}, "Spending ledger"),
    rows.length === 0
      ? h("p", { class: "empty" }, "No payments yet.")
      : h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Call"), h("th", {}, "Transaction"), h("th", { class: "num" }, "SOL"))),
          h("tbody", {}, ...rows.map((p) => h("tr", {},
            h("td", { class: "mono" }, p.at.slice(5, 16).replace("T", " ")),
            h("td", {}, `${p.host} ${new URL(p.url).pathname}`),
            h("td", {}, txLink(p.signature)),
            h("td", { class: "num" }, p.amountSol))))),
  );
}

// ---- Start ------------------------------------------------------------------------------------------------

async function start() {
  try {
    info = await api<Info>("/info");
  } catch (e) {
    main.replaceChildren(h("header", { class: "head" }, h("h1", {}, "Agent console"),
      h("p", {}, "Can't reach the console API. Start it with: pnpm --filter @ringstack/agent-mcp console")), errorLine((e as Error).message));
    return;
  }
  document.getElementById("net")!.textContent = `${info.cluster} · agent ${short(info.address, 4)}`;
  rail.append(walletBox, drawPolicy(info.policy),
    h("p", { class: "small", style: "margin-top:auto; padding-top:18px" }, "The same tools work from Claude or any MCP client: run the ringstack agent MCP server with this wallet."));
  drawMain();
  await Promise.all([drawWallet(), drawLedger()]).catch((e) => walletBox.replaceChildren(errorLine((e as Error).message)));
}
void start();
