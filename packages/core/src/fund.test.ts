import type { TransactionSigner } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";

import { funderPath, returnFunds, returnInBatches } from "./fund.ts";
import type { SprClient } from "./send.ts";

describe("funderPath", () => {
  it("resolves a relative path against the directory pnpm was run from", () => {
    expect(funderPath({ ZOLANA_FUNDER_KEYPAIR: ".devnet/funder.json", INIT_CWD: "/repo" })).toBe("/repo/.devnet/funder.json");
  });
  it("keeps an absolute path and treats unset or blank as no funder", () => {
    expect(funderPath({ ZOLANA_FUNDER_KEYPAIR: "/keys/funder.json", INIT_CWD: "/repo" })).toBe("/keys/funder.json");
    expect(funderPath({})).toBeUndefined();
    expect(funderPath({ ZOLANA_FUNDER_KEYPAIR: "  " })).toBeUndefined();
  });
  it("falls back to the process directory outside pnpm", () => {
    expect(funderPath({ ZOLANA_FUNDER_KEYPAIR: "funder.json" })).toBe(`${process.cwd()}/funder.json`);
  });
});

describe("returnFunds", () => {
  it("does nothing without a funder", async () => {
    const client = new Proxy({}, { get: () => { throw new Error("no RPC call expected"); } }) as unknown as SprClient;
    await expect(returnFunds(client, {})).resolves.toBe(0n);
  });
});

describe("returnInBatches", () => {
  const wallet = (n: number) => ({ address: `w${n}` }) as unknown as TransactionSigner;
  const walletsOf = (n: number) => new Map(Array.from({ length: n }, (_, i) => [wallet(i).address, wallet(i)] as const));

  it("returns every non-zero balance, six wallets a transaction", async () => {
    const wallets = walletsOf(14);
    const sent: number[] = [];
    const total = await returnInBatches(wallets, async (a) => (a === "w3" ? 0n : 10n), async (owed) => void sent.push(owed.length));
    expect(sent).toEqual([5, 6, 2]);
    expect(total).toBe(130n);
    expect(wallets.size).toBe(0);
  });

  it("keeps going past a failed batch and keeps its wallets for a retry", async () => {
    const wallets = walletsOf(14);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let call = 0;
    const total = await returnInBatches(wallets, async () => 10n, async () => {
      if (call++ === 0) throw new Error("blockhash expired");
    });
    expect(total).toBe(80n);
    expect([...wallets.keys()]).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
