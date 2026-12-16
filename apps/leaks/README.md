# Pool leak report

A static page that shows, in aggregate, how many withdrawals from the shielded pool could be traced from public data, why, and how to avoid it. Live at **https://lopeselio.github.io/ringstack/leaks/**.

The page reads one file, `stats.json`, produced by [`leakscan stats`](../../packages/leakscan). It shows totals only: no addresses and no transactions.

## Check a withdrawal before you make it

Below the report, a form checks one planned withdrawal: the amount, the address you'll withdraw to, and optionally the addresses you deposited from. It answers with a risk (low, some, high), what gives it away, and what to do instead.

- How many recent deposits had exactly that amount comes from `stats.json` (`recentDepositAmounts`), so the amount is never sent anywhere.
- The deposits and withdrawals of the addresses you enter are looked up from your browser, over a public RPC by default. Only those addresses are looked up, and the RPC provider sees them, so the form lets you use your own RPC. To keep everything on your machine, run [`leakscan advise`](../../packages/leakscan) instead.
- Your own deposits made after the report's last scan are counted in too, so a deposit from an hour ago still counts as a match.

The form only appears when `stats.json` has the `recentDepositAmounts` and `vault` fields (leakscan's stats from this version on).

## How it's published

The [docs workflow](../../.github/workflows/docs.yml) runs daily. It restores yesterday's event cache, scans devnet for new deposits and withdrawals, writes `stats.json`, and deploys the page to `/leaks/`. The event cache contains addresses, so it lives only in the private Actions cache and is never published.

## Run locally

```bash
ZOLANA_NETWORK=devnet pnpm --filter @ringstack/leakscan leakscan scan --days 3
pnpm --filter @ringstack/leakscan leakscan stats --out "$PWD/apps/leaks/public/stats.json"
pnpm --filter @ringstack/leaks dev
```
