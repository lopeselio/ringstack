# Agent console

Watch an AI agent pay for an API call privately, and see what it gets back. It's a web page over the [agent wallet MCP server](../agent-mcp)'s real tools:

```
Ask        pick a paid endpoint and a city, then "Ask with paid_fetch"
What happened
  1 Asked the API            GET … → 402 Payment Required: price, payee, order id, expiry
  2 Checked the limits       per call, today's budget, allowed hosts (refused here = nothing paid)
  3 Paid privately           the transaction, on Explorer; amount and order id are encrypted
  4 Retried with the payment GET … + RingPay-Payment → 200, RingPay-Settled
The answer                   the forecast it paid for
What the AI receives         the exact paid_fetch tool result a model reads
Who sees what                the agent, the API, everyone else
```

The left rail shows the agent's private balance and today's spend, and lets you change its limits. Lower "Most per call" below the price and ask again: the call is refused before any money moves.

| Part | What it does |
|---|---|
| [`apps/agent-mcp`](../agent-mcp) `console` | JSON API on `127.0.0.1:4200`. It connects an MCP client to the agent wallet server in memory, so each question goes through the real `paid_fetch` tool, and records the HTTP exchanges it makes. It holds the agent's key, so it listens on localhost only. |
| `apps/agent-console` | This UI (Vite, no framework). Talks only to its own origin; `/api` is forwarded to the console API. |
| [`apps/paywall-demo`](../paywall-demo) | The paid forecast API it calls. The hosted one is the default. |

## Run it on devnet

You need an agent wallet with a private balance (see [`apps/agent-mcp`](../agent-mcp)) and `API_KEY` in the root `.env`. Then, each in its own terminal:

```bash
AGENT_KEYPAIR=.devnet/agent.json ZOLANA_NETWORK=devnet pnpm --filter @ringstack/agent-mcp console   # API on :4200
pnpm --filter @ringstack/agent-console dev                                                          # UI on http://localhost:5181
```

The console uses the same environment as the MCP server (limits, ledger file), plus `PAID_API_URL` to point at another paid API (default: the hosted paywall demo, whose first call after it has been idle is slow).

## Who sees the answer

Only the agent that made the call. The API sends it back over HTTPS in reply to the paid request, and it is never onchain. The chain sees one shielded transaction with no amount and no order id. The API sees its own payment and this request, but not the agent's balance or other payments. In Claude or another MCP client, the model reads the `paid_fetch` result (the "What the AI receives" panel) and answers you from it.
