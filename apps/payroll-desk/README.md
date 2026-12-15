# Payroll desk

A web front end for [private payroll](../payroll): the whole workflow in the browser, for the person who runs payroll.

```
1 Treasury   private balance and spendable notes; split, deposit
2 Payroll    edit the CSV, plan it: registry check, skipped payees, batches, pre-flight notes
3 Run        batches go out side by side, live; simulate a crash, then resume without paying twice
4 Audit      build the accountant's bundle, verify it with no keys, watch a forged amount get caught
5 Payslips   the employee's side: incoming payments, a proof of one, opened in the verifier
```

| Part | What it does |
|---|---|
| [`apps/payroll`](../payroll) `desk` | JSON API on `127.0.0.1:4100` over the payroll library. It holds the treasury key file, like the CLI, so it listens on localhost only. |
| `apps/payroll-desk` | This UI (Vite, no framework). Talks only to its own origin; `/api` is forwarded to the desk API. |
| [`apps/verifier`](../verifier) | Opens payee proofs (`ringproof1:`). The hosted one is the default. |

## Run it on devnet

With `API_KEY` in the root `.env` and a funded devnet keypair (see [docs/devnet.md](../../docs/devnet.md)):

```bash
ZOLANA_NETWORK=devnet ZOLANA_FUNDER_KEYPAIR=.devnet/funder.json \
  pnpm --filter @ringstack/payroll desk:setup        # treasury (0.12 SOL private) + a 17-person team + 1 unregistered contractor
```

Then, each in its own terminal:

```bash
ZOLANA_NETWORK=devnet pnpm --filter @ringstack/payroll desk     # API on :4100
pnpm --filter @ringstack/payroll-desk dev                       # UI on http://localhost:5180
```

Open the UI and go through the steps in order: **Split the balance** (so both batches run at once), **Plan payroll**, **Run payroll** (tick *Simulate a crash* to see recovery, then **Resume**), **Build audit bundle**, **Verify as the accountant**, **Try a forged amount**, then **Payslips**, pick a person and **Prove this payment**.

`desk:setup` writes `apps/payroll/.demo/` (keys, plans, run state, audit bundles; git-ignored). Rerun it with `--force` to start fresh. To use your own treasury instead, point `DESK_DIR` at a directory holding `treasury.json` (and optionally `payroll.csv` and a `team.json` with names).

## Notes

- The desk acts with the treasury key. Keep it on localhost; there is no login.
- The employee view opens payee wallets from key files in the demo directory. Real payees keep their keys and use `payroll payslips` / `payroll prove` themselves.
- Batches hold up to 15 payees, fewer when they carry memos: each memo adds an encrypted message to the transaction, and the planner keeps every batch under the 4096-byte limit.
