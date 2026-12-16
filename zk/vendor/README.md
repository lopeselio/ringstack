# Vendored crates

## spr-hasher 0.8.0

An unmodified copy of [spr-hasher 0.8.0](https://crates.io/crates/spr-hasher/0.8.0) with one addition in `src/syscalls/definitions.rs`: the `sys_hash` and `murmur3_32` functions, copied from [solana-define-syscall 5.4.0](https://crates.io/crates/solana-define-syscall/5.4.0) (Apache-2.0).

spr-hasher's static-syscall path, used when building for SBPF v3, calls `sys_hash` but never defines it, so programs depending on it can't build for v3. Devnet no longer accepts SBPF v0 deployments, and its pool programs are v3, so the escrow is built for v3. The added code only compiles with the `static-syscalls` target feature; host, wasm and v0 builds are unchanged.

`zk/Cargo.toml` points at this copy through `[patch.crates-io]`. Drop it once spr-hasher publishes a fix.

Build the programs for v3 with platform tools that support it (v1.57 or later):

```bash
cargo-build-sbf --manifest-path zk/milestone-escrow/Cargo.toml --sbf-out-dir zk/target/deploy
```
