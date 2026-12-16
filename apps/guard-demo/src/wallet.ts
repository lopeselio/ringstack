/**
 * A test wallet that lives in this page: a fresh Ed25519 key (no funds, gone on reload) announced over
 * Wallet Standard like a browser wallet extension. It signs whatever it is asked, the way a careless
 * click on "Approve" would, so the only thing standing between a site and the signature is the guard.
 */
import { getAddressDecoder } from "@solana/kit";
import type { SolanaSignMessageFeature, SolanaSignMessageInput, SolanaSignMessageOutput } from "@solana/wallet-standard-features";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { registerWallet } from "@wallet-standard/wallet";

export const WALLET_NAME = "Test Wallet";

const ICON =
  "data:image/svg+xml;base64," +
  btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1e2b35"/><circle cx="16" cy="16" r="7" fill="none" stroke="#7fd1a4" stroke-width="3"/></svg>`);

export interface TestWallet {
  readonly wallet: Wallet;
  readonly address: string;
  readonly publicKey: Uint8Array;
  /** Messages it was asked to sign, newest last. */
  readonly signed: Uint8Array[];
}

export async function createTestWallet(): Promise<TestWallet> {
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const address = getAddressDecoder().decode(publicKey);
  const signed: Uint8Array[] = [];
  const chains = ["solana:devnet"] as const;
  const account: WalletAccount = Object.freeze({ address, publicKey, chains, features: ["solana:signMessage"] as const });

  const signMessage: SolanaSignMessageFeature["solana:signMessage"]["signMessage"] = async (
    ...inputs: readonly SolanaSignMessageInput[]
  ): Promise<readonly SolanaSignMessageOutput[]> =>
    Promise.all(
      inputs.map(async ({ message }) => {
        signed.push(message);
        const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, message as BufferSource));
        return { signedMessage: message, signature, signatureType: "ed25519" as const };
      }),
    );

  const wallet: Wallet = {
    version: "1.0.0",
    name: WALLET_NAME,
    icon: ICON as Wallet["icon"],
    chains,
    accounts: [account],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:events": { version: "1.0.0", on: () => () => {} },
      "solana:signMessage": { version: "1.1.0", signMessage },
    },
  };
  registerWallet(wallet);
  return { wallet, address, publicKey, signed };
}
