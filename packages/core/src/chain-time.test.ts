import { describe, expect, it } from "vitest";

import { chainTime } from "./chain-time.ts";

const missing = (code: number) => Object.assign(new Error("block not available"), { context: { __code: code } });

function rpc(times: ReadonlyMap<bigint, bigint | Error>) {
  const asked: bigint[] = [];
  return {
    asked,
    getSlot: () => ({ send: async () => 100n }),
    getBlockTime: (slot: bigint) => ({
      send: async () => {
        asked.push(slot);
        const time = times.get(slot);
        if (time instanceof Error) throw time;
        return time ?? null;
      },
    }),
  };
}

describe("chainTime", () => {
  it("reads the latest confirmed block's time", async () => {
    const r = rpc(new Map([[100n, 1_700n]]));
    expect(await chainTime(r as never)).toBe(1_700n);
    expect(r.asked).toEqual([100n]);
  });

  it("steps back past blocks the RPC doesn't have yet or that were skipped", async () => {
    const r = rpc(
      new Map<bigint, bigint | Error>([
        [100n, missing(-32004)],
        [99n, missing(-32007)],
        [98n, missing(-32014)],
        [97n, 1_697n],
      ]),
    );
    expect(await chainTime(r as never)).toBe(1_697n);
    expect(r.asked).toEqual([100n, 99n, 98n, 97n]);
  });

  it("rethrows other errors and gives up after a few slots", async () => {
    await expect(chainTime(rpc(new Map([[100n, new Error("rate limited")]])) as never)).rejects.toThrow("rate limited");
    const allMissing = new Map<bigint, Error>(Array.from({ length: 20 }, (_, i) => [BigInt(100 - i), missing(-32004)]));
    await expect(chainTime(rpc(allMissing) as never)).rejects.toThrow("block not available");
  });
});
