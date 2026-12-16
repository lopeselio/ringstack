# Escrow desk

The [milestone escrow](../../zk/milestone-escrow) as a web app: lock funds for a payee, have approvers sign milestones off, and watch the program refuse what it should. Every action is a real devnet transaction with zero-knowledge proofs.

One page plays every party: a funder (Northwind Grants), a payee (Kestrel Studio) and three approvers (Maya, Theo and Iris). Their keys sit in one local folder for the demo; in real use each holds their own, and only the escrow's viewing key is shared.

> **Not working on devnet since 2026-12-16.** Devnet's pool now requires the prover's attestation on every proof, and this program can't pass one through until upstream publishes an `spr-program` release that carries it. See [the SDK 0.10 cutover](../../docs/devnet.md#sdk-010-cutover-2026-12-16).

## What you can do

- **Lock funds in escrow**: an amount, a size per milestone, how many of the 3 approvers must sign (M of 3), and a deadline in minutes. The terms are committed inside one private UTXO.
- **Approve a milestone**: pick who signs and release. With enough signatures the payee is paid one milestone, and the bar fills in.
- **Try a forged approval**: pick fewer approvers than needed. The desk proves the missing approval anyway, the way a forger would. The program reads who actually signed from the transaction and refuses it (error 9000).
- **Let the payee send it**: anyone with the escrow's viewing key can build a release, so a funder who stops cooperating can't block payment.
- **Refund early**: refused (9005) until the deadline. After it, releases are refused (9006) and the refund returns what's left.
- **Deposit**: move SOL from the funder's public wallet into their private balance. This is the one step that shows an amount publicly.

Each entry in the activity log shows what the chain shows: who signed, and whether any SOL went in or out of the pool. For releases and refunds, none does, because the amounts never leave the pool.

## Run it

Needs the escrow program on devnet (see [deploy](../../zk/milestone-escrow#build-deploy-run-on-devnet)) and its wasm module built.

```bash
# Once: five fresh keys in zk/milestone-escrow/client/.desk/, funded from your devnet funder (about 0.21 SOL)
ZOLANA_NETWORK=devnet ZOLANA_FUNDER_KEYPAIR=$PWD/.devnet/funder.json \
  pnpm --filter @ringstack/milestone-escrow-client desk:setup

# The API (127.0.0.1:4300; it holds the keys, so it answers only on localhost)
ZOLANA_NETWORK=devnet pnpm --filter @ringstack/milestone-escrow-client desk

# The page (http://localhost:5183)
pnpm --filter @ringstack/escrow-desk dev
```

Each action takes 10 to 30 seconds: building the transaction, two proofs, sending, and waiting for the indexer. The page shows each step as it happens.

## API

| Method | Path | Body |
|---|---|---|
| GET | `/api/info` | |
| GET | `/api/status[?refresh=1]` | |
| POST | `/api/deposit` | `{lamports}` |
| POST | `/api/escrow` | `{amount, tranche, threshold, minutes}` (amounts in lamports) |
| POST | `/api/release` | `{approvers: ["a","c"], builder: "funder" \| "payee"}` |
| POST | `/api/refund` | |

A program refusal comes back as a log entry with `ok: false` and the error code, not as an HTTP error.
