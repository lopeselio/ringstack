/**
 * The program's circuits: the wasm module `zolana build-zk-program
 * --single-threaded --wasm-target nodejs` builds into
 * zk/target/zk/zk-template/wasm, which builds and proves program
 * transactions, and each circuit's committed artifacts in zk/template/keys.
 * The wasm build is not committed, so the shapes used here are declared by
 * hand to match the generated `zk_template.d.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import type { ProgramProofInputs, ProgramWalletUtxo } from "@heliuslabs/spr/program";

/** The template's two circuits. */
export type TemplateCircuit = "lock" | "release";

export interface TxContext {
  blindingSeed: Uint8Array;
  outputTreeId?: number;
}

export interface UtxoOwner {
  key: { tag: number; bytes: Uint8Array };
  /** A field element, as a decimal string. */
  nullifierPk: string;
}

export interface VaultTerms {
  creator: UtxoOwner;
  unlock: bigint;
}

/** A decrypted UTXO in the shape the wasm module takes and returns. */
export type WasmWalletUtxo = Record<string, unknown> & { utxoHash: Uint8Array; nullifier: Uint8Array };

export interface DataUtxo<T> {
  utxo: WasmWalletUtxo;
  data: T;
}

/** Field elements cross into the circuit as decimal strings. */
export interface LockInputs {
  private: {
    txContext: TxContext;
    tokenUtxosAssetA: ProgramWalletUtxo[];
    unlock: bigint;
    amount: bigint;
  };
  public: { vaultOwner: Uint8Array; creatorIdentity: string };
}

export interface ReleaseInputs {
  private: { txContext: TxContext; vault: WasmWalletUtxo; terms: VaultTerms };
  public: { unlock: bigint; creatorIdentity: string };
}

export interface CompressedGroth16Proof {
  a: Uint8Array;
  b: Uint8Array;
  c: Uint8Array;
}

export interface Proof {
  compressedProof: CompressedGroth16Proof;
  publicInputs: [Uint8Array];
}

interface ProofBundle {
  readonly proof: Uint8Array;
  readonly publicInputs: Uint8Array;
  free(): void;
}

export interface TemplateWasm {
  lockTransaction(inputs: LockInputs, sender: Uint8Array, payer: string): unknown;
  releaseTransaction(inputs: ReleaseInputs, sender: Uint8Array, payer: string): unknown;
  vaultTermsDataUtxo(utxo: Record<string, unknown>): DataUtxo<VaultTerms>;
  /** Checks the proof's public input against the transaction's public hash. */
  programProof(proof: Uint8Array, publicInputs: Uint8Array, expectedHash: Uint8Array): Proof;
  ProvingSession: new (circuitXbc: Uint8Array, provingKey: Uint8Array, sources?: string) => {
    prove(inputs: ProgramProofInputs, options: object): ProofBundle;
    free(): void;
  };
  VerifyingKey: new (verifyingKey: Uint8Array) => {
    verify(proof: Uint8Array, publicInputs: Uint8Array): boolean;
    free(): void;
  };
}

const ENTRY = new URL("../../../target/zk/zk-template/wasm/zk_template.js", import.meta.url);
const KEYS = new URL("../../keys/", import.meta.url);
const BUILD_COMMAND = "`cd zk && zolana build-zk-program -p zk-template --single-threaded --wasm-target nodejs`";

/** A committed artifact of `circuit`, such as `pk.bin` or `vk.bin`. */
export function circuitFile(circuit: TemplateCircuit, file: string): URL {
  return new URL(`${circuit}/${file}`, KEYS);
}

function read(url: URL): Buffer {
  if (!existsSync(fileURLToPath(url))) throw new Error(`${fileURLToPath(url)} is missing: build it with ${BUILD_COMMAND}`);
  return readFileSync(url);
}

export function loadWasm(): TemplateWasm {
  read(ENTRY);
  // The nodejs target is a CommonJS module.
  return createRequire(import.meta.url)(fileURLToPath(ENTRY)) as TemplateWasm;
}

/** A proof its verifying key rejects: it must never reach a transaction. */
export class ProofVerificationError extends Error {
  readonly code = "PROOF_VERIFICATION_FAILED";

  constructor(readonly circuit: TemplateCircuit) {
    super(`the ${circuit} proof fails verification against its verifying key`);
    this.name = "ProofVerificationError";
  }
}

/**
 * Proves one circuit's program transactions. Holds the decoded circuit and
 * proving key for repeated proofs, and checks each proof against the
 * verifying key before handing it out.
 */
export class ProgramProver implements Disposable {
  readonly #wasm: TemplateWasm;
  readonly #session: InstanceType<TemplateWasm["ProvingSession"]>;
  readonly #verifier: InstanceType<TemplateWasm["VerifyingKey"]>;
  #disposed = false;

  constructor(
    wasm: TemplateWasm,
    readonly circuit: TemplateCircuit,
  ) {
    this.#wasm = wasm;
    this.#verifier = new wasm.VerifyingKey(read(circuitFile(circuit, "vk.bin")));
    try {
      this.#session = new wasm.ProvingSession(
        read(circuitFile(circuit, "circuit.xbc")),
        read(circuitFile(circuit, "pk.bin")),
        read(circuitFile(circuit, "sources.json")).toString("utf8"),
      );
    } catch (error) {
      this.#verifier.free();
      throw error;
    }
  }

  prove(transaction: Readonly<{ proofInputs: ProgramProofInputs; publicHash: Uint8Array }>): Proof {
    if (this.#disposed) throw new Error(`the ${this.circuit} prover is disposed`);
    const bundle = this.#session.prove(transaction.proofInputs, {});
    try {
      if (!this.#verifier.verify(bundle.proof, bundle.publicInputs)) throw new ProofVerificationError(this.circuit);
      return this.#wasm.programProof(bundle.proof, bundle.publicInputs, transaction.publicHash);
    } finally {
      bundle.free();
    }
  }

  [Symbol.dispose](): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#session.free();
    this.#verifier.free();
  }
}
