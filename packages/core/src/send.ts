import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signTransactionWithSigners,
  type Instruction,
  type Signature,
  type Transaction,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import type { createSprClient } from "@heliuslabs/spr";

export type SprClient = Awaited<ReturnType<typeof createSprClient>>;

export interface ConfirmedTransaction {
  readonly signature: Signature;
  /** Landed slot; gates indexer reads (`atSlot`). */
  readonly slot: bigint;
}

/** What is known once a transaction is signed, before it is sent. */
export interface SignedTransactionInfo {
  readonly signature: Signature;
  /** The transaction cannot land after this block height. */
  readonly lastValidBlockHeight: bigint;
  /** Serialized size; at most `MAX_TRANSACTION_BYTES`. */
  readonly bytes: number;
}

export interface SendHooks {
  /**
   * Runs after signing and before sending. Persist the signature here to make
   * a crash between send and confirm recoverable without double-spending.
   */
  readonly beforeSend?: (info: SignedTransactionInfo) => void | Promise<void>;
}

/** Largest serialized transaction the cluster accepts (the RPC rejects anything over this before it lands). */
export const MAX_TRANSACTION_BYTES = 4096;

/** The signed transaction is over `MAX_TRANSACTION_BYTES`. It was not sent, and sending it again can't help. */
export class TransactionTooLargeError extends Error {
  override name = "TransactionTooLargeError";
  constructor(readonly bytes: number) {
    super(`transaction is ${bytes} bytes, over the ${MAX_TRANSACTION_BYTES}-byte limit; it was not sent`);
  }
}

/** Serialized size of a signed transaction, in bytes. */
export function transactionBytes(signed: Transaction): number {
  // Base64 length → raw bytes, minus padding.
  const b64 = getBase64EncodedWireTransaction(signed);
  return (b64.length * 3) / 4 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
}

/** Throws `TransactionTooLargeError` for a signed transaction the cluster would reject for its size; returns its size. */
export function assertTransactionFits(signed: Transaction): number {
  const bytes = transactionBytes(signed);
  if (bytes > MAX_TRANSACTION_BYTES) throw new TransactionTooLargeError(bytes);
  return bytes;
}

export interface SendOptions {
  readonly computeUnitLimit?: number;
}

/**
 * Sign, send, and confirm instructions as a v1 transaction.
 * Adapted from helius-labs/zolana-examples (Apache-2.0).
 */
export function sendAndConfirmFactory(
  client: SprClient,
  feePayer: TransactionSigner,
  { computeUnitLimit = 450_000 }: SendOptions = {},
): (instructions: readonly Instruction[], hooks?: SendHooks) => Promise<ConfirmedTransaction> {
  const send = sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc });

  return async (instructions, hooks = {}) => {
    const { value: lifetime } = await client.solanaRpc.getLatestBlockhash().send();
    const signed = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) =>
          setTransactionMessageConfig(
            { computeUnitLimit, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 },
            m,
          ),
        (m) => appendTransactionMessageInstructions(instructions, m),
      ),
    );
    assertIsTransactionWithBlockhashLifetime(signed);
    const signature = getSignatureFromTransaction(signed);
    // Before beforeSend: a transaction that can never be accepted must not be recorded as sent.
    const bytes = assertTransactionFits(signed);
    await hooks.beforeSend?.({ signature, lastValidBlockHeight: lifetime.lastValidBlockHeight, bytes });
    await send(signed, { commitment: "confirmed" });
    const slot = await client.confirmTransaction(signature);
    return { signature, slot };
  };
}

/**
 * Sign, send, and confirm a transaction the SDK already compiled
 * (`build*Transaction`). Every required signer must be in `signers`.
 */
export async function submitTransaction(
  client: SprClient,
  signers: readonly TransactionPartialSigner[],
  transaction: Transaction,
): Promise<ConfirmedTransaction> {
  const signed = await signTransactionWithSigners(signers, transaction);
  assertTransactionFits(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })(signed, { commitment: "confirmed" });
  const signature = getSignatureFromTransaction(signed);
  const slot = await client.confirmTransaction(signature);
  return { signature, slot };
}
