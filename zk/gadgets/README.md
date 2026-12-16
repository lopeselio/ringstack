# zk-gadgets

Building blocks for SPP ZK programs on [`spr-program`](https://crates.io/crates/spr-program) 0.11, whose circuits are plain Rust compiled by [Xark](https://crates.io/crates/xark). The protocol layer already constrains UTXO hashing, ownership, conservation and range checks, so nothing here rebuilds those. This crate is the layer above. The [Z0 findings](../../docs/spikes/z0-zk-dsl.md) explain why the plan looks like this; they were written against the 0.8 DSL this crate started on.

## Gadgets

| Module | Feature | What it proves |
|---|---|---|
| `threshold` | `circuit` | At least M distinct approvers from a committed set signed: every signer is an approver, none counted twice, M is not zero |
| `allowlist` | `circuit` | An identity is a member of a set committed as a Poseidon Merkle root, at an index required to fit in the tree's depth |
| `timelock` | none | The program's half: `is_unlocked(now, unlock)` and `is_before(now, deadline)` on the clock's `i64` (onchain, no circuit) |

A gadget is an ordinary function called from a program's `execute`. The same code runs natively on the client, where a failed `require` becomes an error inside `spr_program::checked`, and compiles to constraints in the circuit build. Each requirement in a gadget is unconditional: none sits inside a branch on a witness value, where Xark would make it bind only when that branch is taken.

### The binding pattern

Most of what goes wrong in a ZK program is a term the circuit and the program disagree on. An unlock time, an approver set or an allowlist root lives in the UTXO's data, and the program enforces it through a public input. The circuit's whole job for that term is one line:

```rust
// The unlock time the program checks is the committed one.
require_eq(self.public.unlock, terms.unlock);
```

There is no gadget for that line, because `require_eq` already is one. What matters is that every enforced term has the line and a negative test against the compiled circuit. The template's [`tests/circuits.rs`](../template/tests/circuits.rs) shows both.

### Contracts

Each gadget states what its caller must do.

- **`threshold`**: bind the approver set and threshold to committed terms, for example by reading them from the `DataUtxo` being spent. The gadget alone leaves unused approver slots unconstrained: once a signer matches one approver, the other slots affect no requirement. The program must fill the public signer slots only from accounts that signed (`solana_owner_identity` of each), zero for an empty slot.
- **`allowlist`**: the root must be a committed term or a public input the program checks. `Allowlist` builds the tree natively with the same `poseidon`, so a client's roots and paths match the circuit's by construction.
- **`timelock`**: the time must be bound in the circuit (the pattern above) *and* checked by the program. `is_unlocked` is strict and treats a negative clock as locked, the same as upstream's escrow.

## Tests

The gadgets' own tests run natively, as circuit code inside `checked`:

- `tests/threshold.rs` and `tests/allowlist.rs`: a passing case and a negative case per requirement. Requirements carry no names in Xark, so each `require` sits under a comment stating it, and a negative case passes only if it is refused at that comment's line, not by some other requirement (`tests/common`).
- `tests/properties.rs`: each gadget on random inputs against a plain-Rust model of what it should accept: random approver sets, thresholds and signer slots for `threshold`, random member lists and claimed index/identity pairs (including indices past the tree) for `allowlist`, and clocks within a few seconds of the deadline for `timelock`. The counterexamples found so far are kept in `properties.proptest-regressions`, so they run first every time.

What a native run cannot show is that the compiled circuit enforces the same thing. That is checked where a gadget is compiled, in the programs built on it: their tests prove with the compiled circuit, require every witness value to be constrained (`check_constrained`, which replaces the 0.8 harness's free-variable check), and check that the compiled circuit refuses each broken rule. The [milestone escrow](../milestone-escrow#tests) compiles `threshold` into its release circuit and checks that the compiled circuit refuses each of its three rules, and that release accepts exactly what an approval model accepts. Its first compile found a loop Xark couldn't unroll, which native tests can't see. No program compiles `allowlist` yet, so it is tested natively only. The 0.8 harness and the Picus export worked on the 0.8 DSL's R1CS and were removed with it.

## Build and test

The workspace in [`zk/`](..) pins the same Rust toolchain as upstream (1.98.1); rustup installs it on first use. No Go and no local validator are needed.

```bash
cd zk
cargo test --release --features ringstack-zk-gadgets/circuit,zk-template/circuits
cargo clippy --release --all-targets --features ringstack-zk-gadgets/circuit,zk-template/circuits -- -D warnings
```
