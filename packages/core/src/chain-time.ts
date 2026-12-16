/**
 * The cluster's clock, as programs see it: the block time of the latest
 * confirmed slot.
 *
 * The RPC can name a confirmed slot before it serves that block's time, and a
 * skipped slot has none, so `getBlockTime` fails now and then with "block not
 * available". Step back a slot and try again: an earlier block's time is at
 * most a second or two behind, which only makes waits for a deadline a little
 * longer.
 */
import type { SprClient } from "./send.ts";

/**
 * JSON-RPC errors for a block that is missing, skipped or not yet stored:
 * BLOCK_NOT_AVAILABLE, SLOT_SKIPPED, LONG_TERM_STORAGE_SLOT_SKIPPED and
 * BLOCK_STATUS_NOT_AVAILABLE_YET.
 */
const MISSING_BLOCK = new Set([-32004, -32007, -32009, -32014]);
const MAX_STEPS_BACK = 8;

function rpcCode(error: unknown): number | undefined {
  const code = (error as { context?: { __code?: unknown } } | undefined)?.context?.__code;
  return typeof code === "number" ? code : undefined;
}

type BlockTimeRpc = Pick<SprClient["solanaRpc"], "getSlot" | "getBlockTime">;

export async function chainTime(rpc: BlockTimeRpc): Promise<bigint> {
  const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
  for (let back = 0n; ; back++) {
    try {
      return BigInt((await rpc.getBlockTime(slot - back).send()) ?? 0n);
    } catch (error) {
      const code = rpcCode(error);
      if (back >= MAX_STEPS_BACK || code === undefined || !MISSING_BLOCK.has(code)) throw error;
    }
  }
}
