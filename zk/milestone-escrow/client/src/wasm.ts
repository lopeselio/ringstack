/**
 * The escrow's circuits: the wasm module `zolana build-zk-program -p
 * milestone-escrow --single-threaded --wasm-target nodejs` builds into
 * zk/target/zk/milestone-escrow/wasm, which builds and proves program
 * transactions, and each circuit's committed artifacts in
 * zk/milestone-escrow/keys. The wasm build is not committed, so the shapes
 * used here are declared by hand to match the generated `milestone_escrow.d.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import type { ProgramProofInputs, ProgramWalletUtxo } from "@heliuslabs/spr/program";

/** The escrow's three circuits. */
export type EscrowCircuit = "create" | "release" | "refund";

export interface TxContext {
  blindingSeed: Uint8Array;
  outputTreeId?: number;
}

export interface UtxoOwner {
  key: { tag: number; bytes: Uint8Array };
  /** A field element, as a decimal string. */
  nullifierPk: string;
}

/** Field elements cross into the circuit as decimal strings. */
export interface EscrowTerms {
  funder: UtxoOwner;
  escrowAddress: string;
  payee: string;
  approverA: string;
  approverB: string;
  approverC: string;
  threshold: number;
  tranche: bigint;
  deadline: bigint;
}

/** A decrypted UTXO in the shape the wasm module takes and returns. */
export type WasmWalletUtxo = Record<string, unknown> & {
  utxoHash: Uint8Array;
  nullifier: Uint8Array;
  utxo: { amount: bigint };
};

export interface DataUtxo<T> {
  utxo: WasmWalletUtxo;
  data: T;
}

/** Three slots, zero (`"0"`) for an empty one. */
export interface Slots {
  a: string;
  b: string;
  c: string;
}

export interface CreateInputs {
  private: {
    txContext: TxContext;
    tokenUtxosAssetA: ProgramWalletUtxo[];
    amount: bigint;
    payee: string;
    approverA: string;
    approverB: string;
    approverC: string;
    threshold: number;
    tranche: bigint;
  };
  public: { escrowOwner: Uint8Array; funderIdentity: string; deadline: bigint };
}

export interface ReleaseInputs {
  private: {
    txContext: TxContext;
    escrow: WasmWalletUtxo;
    terms: EscrowTerms;
    payee: Uint8Array;
    escrowOwner: Uint8Array;
  };
  public: {
    deadline: bigint;
    funderIdentity: string;
    signerA: string;
    signerB: string;
    signerC: string;
  };
}

export interface RefundInputs {
  private: { txContext: TxContext; escrow: WasmWalletUtxo; terms: EscrowTerms };
  public: { deadline: bigint; funderIdentity: string };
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

export interface EscrowWasm {
  createTransaction(inputs: CreateInputs, sender: Uint8Array, payer: string): unknown;
  releaseTransaction(inputs: ReleaseInputs, sender: Uint8Array, payer: string): unknown;
  refundTransaction(inputs: RefundInputs, sender: Uint8Array, payer: string): unknown;
  escrowTermsDataUtxo(utxo: Record<string, unknown>): DataUtxo<EscrowTerms>;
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

const ENTRY = new URL("../../../target/zk/milestone-escrow/wasm/milestone_escrow.js", import.meta.url);
const KEYS = new URL("../../keys/", import.meta.url);
const BUILD_COMMAND =
  "`cd zk && zolana build-zk-program -p milestone-escrow --single-threaded --wasm-target nodejs`";

/** A committed artifact of `circuit`, such as `pk.bin` or `vk.bin`. */
export function circuitFile(circuit: EscrowCircuit, file: string): URL {
  return new URL(`${circuit}/${file}`, KEYS);
}

function read(url: URL): Buffer {
  if (!existsSync(fileURLToPath(url))) throw new Error(`${fileURLToPath(url)} is missing: build it with ${BUILD_COMMAND}`);
  return readFileSync(url);
}

export function loadWasm(): EscrowWasm {
  read(ENTRY);
  // The nodejs target is a CommonJS module.
  return createRequire(import.meta.url)(fileURLToPath(ENTRY)) as EscrowWasm;
}

/** A proof its verifying key rejects: it must never reach a transaction. */
export class ProofVerificationError extends Error {
  readonly code = "PROOF_VERIFICATION_FAILED";

  constructor(readonly circuit: EscrowCircuit) {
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
  readonly #wasm: EscrowWasm;
  readonly #session: InstanceType<EscrowWasm["ProvingSession"]>;
  readonly #verifier: InstanceType<EscrowWasm["VerifyingKey"]>;
  #disposed = false;

  constructor(
    wasm: EscrowWasm,
    readonly circuit: EscrowCircuit,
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

/** The three provers, created once and disposed together. */
export class EscrowProvers implements Disposable {
  readonly create: ProgramProver;
  readonly release: ProgramProver;
  readonly refund: ProgramProver;

  constructor(wasm: EscrowWasm) {
    this.create = new ProgramProver(wasm, "create");
    try {
      this.release = new ProgramProver(wasm, "release");
      try {
        this.refund = new ProgramProver(wasm, "refund");
      } catch (error) {
        this.release[Symbol.dispose]();
        throw error;
      }
    } catch (error) {
      this.create[Symbol.dispose]();
      throw error;
    }
  }

  [Symbol.dispose](): void {
    this.create[Symbol.dispose]();
    this.release[Symbol.dispose]();
    this.refund[Symbol.dispose]();
  }
}
