//! The template's circuits, compiled by `zolana build-zk-program` and proved
//! with the keys it generated, checked by the generated verifier modules
//! exactly as the program calls them.
//!
//! Reads each circuit's committed artifacts from `template/keys/<circuit>`
//! (or `ZOLANA_ZK_ARTIFACTS_DIR/<circuit>`): the compiled circuit and the
//! keys the verifier modules were generated with. See the README.

use std::path::{Path, PathBuf};

use borsh::BorshDeserialize;
use solana_address::Address;
use spr_hasher::primitives::solana_owner_identity;
use spr_keypair::{random_blinding, ShieldedKeypair};
use spr_program::{
    from_bytes, to_bytes, verifier::VerifyError, CompressedProof, Field, InputRecords,
    ProgramProofInputs, ProgramTransaction,
};
use zk_template::{
    circuits::{
        vault_authority, Lock, LockPrivateInputs, LockPublicInputs, Release, ReleasePrivateInputs,
        ReleasePublicInputs, VaultTerms,
    },
    instructions::lock::slot,
    verifier::{lock, release},
};

#[allow(dead_code)]
mod shared;
use shared::{keypair, token_input, TREE_ID};

const UNLOCK: u64 = 1_700_000_000;

fn artifacts(circuit: &str) -> PathBuf {
    std::env::var_os("ZOLANA_ZK_ARTIFACTS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("keys"))
        .join(circuit)
}

fn circuit(name: &str) -> xark::prover::Circuit {
    xark::prover::circuit_at(artifacts(name))
}

struct Party {
    keypair: ShieldedKeypair,
    payer: Address,
    identity: [u8; 32],
}

fn party(seed: u8) -> Party {
    let keypair = keypair(seed);
    let payer = keypair
        .shielded_address()
        .and_then(|address| address.solana_address())
        .expect("payer");
    let identity = solana_owner_identity(payer.as_array()).expect("identity");
    Party {
        keypair,
        payer,
        identity,
    }
}

fn field(bytes: &[u8; 32]) -> Field {
    from_bytes(bytes).expect("a field element")
}

/// A lock of `amount` from two deposits of 600 and 400.
fn lock_inputs(party: &Party, amount: u64) -> (Lock, InputRecords) {
    let mut records = InputRecords::new();
    let wallets = [
        token_input(&party.keypair, 600, 0),
        token_input(&party.keypair, 400, 1),
    ];
    let authority = vault_authority(&party.payer);
    let lock = Lock {
        private: LockPrivateInputs {
            tx_context: InputRecords::context(&random_blinding(), None).expect("context"),
            token_utxos_asset_a: records.utxos(&wallets).expect("inputs"),
            unlock: UNLOCK,
            amount,
        },
        public: LockPublicInputs {
            vault_owner: records
                .address(
                    &authority
                        .address(party.keypair.viewing_pubkey())
                        .expect("vault owner"),
                )
                .expect("vault owner record"),
            creator_identity: field(&party.identity),
        },
    };
    (lock, records)
}

fn transaction(
    records: &InputRecords,
    program: &impl spr_program::xark::Input,
    checked: spr_program::circuit::CheckedTransaction,
    party: &Party,
) -> ProgramTransaction {
    records
        .create_program_transaction(
            program,
            checked,
            &party.keypair.shielded_address().expect("sender"),
            party.payer,
        )
        .expect("program transaction")
}

fn prove(name: &str, inputs: ProgramProofInputs) -> CompressedProof {
    let circuit = circuit(name);
    // Every witness value is pinned by the constraints: none is free for a
    // dishonest prover to choose.
    circuit
        .check_constrained(inputs.clone())
        .expect("fully constrained");
    let result = circuit.prove(inputs).expect("proof");
    spr_program::proof::compressed_proof(&result.proof).expect("compressed proof")
}

/// The vault a lock created, as the release spends it.
fn release_inputs(party: &Party, lock_tx: &ProgramTransaction) -> (Release, InputRecords) {
    let outputs = lock_tx.finalized.output_utxos();
    let output = outputs.get(slot::VAULT).expect("vault output");
    let terms = VaultTerms::try_from_slice(output.data.utxo_data().expect("vault data"))
        .expect("vault terms");
    assert_eq!(terms.unlock, UNLOCK);
    let mut vault = vault_authority(&party.payer)
        .input(output, lock_tx.finalized.output_tree_id(), 2)
        .expect("vault input");
    vault.latest_tree_id = Some(TREE_ID);
    let mut records = InputRecords::new();
    records
        .address(&party.keypair.shielded_address().expect("sender"))
        .expect("sender record");
    let release = Release {
        private: ReleasePrivateInputs {
            tx_context: InputRecords::context(&random_blinding(), None).expect("context"),
            vault: records.utxo(&vault).expect("vault record"),
            terms,
        },
        public: ReleasePublicInputs {
            unlock: terms.unlock,
            creator_identity: field(&party.identity),
        },
    };
    (release, records)
}

fn lock_transaction(party: &Party, amount: u64) -> (Lock, ProgramTransaction) {
    let (lock, records) = lock_inputs(party, amount);
    let checked = lock.execute().expect("a valid lock");
    let tx = transaction(&records, &lock, checked, party);
    (lock, tx)
}

#[test]
fn lock_then_release_verify_with_the_programs_verifiers() {
    let party = party(5);
    let (lock, lock_tx) = lock_transaction(&party, 250);
    assert_eq!(
        lock_tx
            .finalized
            .output_utxos()
            .iter()
            .map(|output| output.amount)
            .collect::<Vec<_>>(),
        vec![750, 250]
    );
    let private_tx_hash = lock_tx
        .finalized
        .padding_independent_private_tx_hash()
        .expect("private tx hash");
    let proof = prove("lock", lock_tx.proof_inputs.clone());
    let mut verifier = lock::Verifier {
        proof: &proof,
        public_inputs: lock::PublicInputs {
            vault_owner: to_bytes(&lock.public.vault_owner.hash().expect("address hash")),
            creator_identity: party.identity,
        },
        private_tx_hash: &private_tx_hash,
        transfers: &[],
    };
    verifier
        .verify()
        .expect("the program's verifier accepts the lock proof");

    // The proof is bound to this transaction and these public inputs.
    let mut other = private_tx_hash;
    other[0] ^= 1;
    verifier.private_tx_hash = &other;
    assert_eq!(verifier.verify(), Err(VerifyError::Proof));
    verifier.private_tx_hash = &private_tx_hash;
    verifier.public_inputs.creator_identity = party_identity(9);
    assert_eq!(verifier.verify(), Err(VerifyError::Proof));

    let (release, records) = release_inputs(&party, &lock_tx);
    let checked = release.execute().expect("a valid release");
    let release_tx = transaction(&records, &release, checked, &party);
    assert_eq!(
        release_tx
            .finalized
            .output_utxos()
            .first()
            .expect("payout")
            .amount,
        250
    );
    let hash = release_tx
        .finalized
        .padding_independent_private_tx_hash()
        .expect("private tx hash");
    let proof = prove("release", release_tx.proof_inputs);
    let mut verifier = release::Verifier {
        proof: &proof,
        public_inputs: release::PublicInputs {
            unlock: UNLOCK,
            creator_identity: party.identity,
        },
        private_tx_hash: &hash,
        transfers: &[],
    };
    verifier
        .verify()
        .expect("the program's verifier accepts the release proof");
    // An earlier unlock time is what a dishonest caller would pass the program.
    verifier.public_inputs.unlock = UNLOCK - 1;
    assert_eq!(verifier.verify(), Err(VerifyError::Proof));
}

fn party_identity(seed: u8) -> [u8; 32] {
    party(seed).identity
}

/// The compiled circuit's refusal, which names the failing source site.
fn refusal(name: &str, inputs: ProgramProofInputs) -> String {
    circuit(name)
        .check(inputs)
        .expect_err("the compiled circuit must refuse these inputs")
        .to_string()
}

fn assert_refused_at(error: &str, site: &str) {
    assert!(error.contains(site), "expected `{site}`: {error}");
}

#[test]
fn the_compiled_lock_refuses_each_broken_rule() {
    let party = party(5);
    let (mut lock, _) = lock_inputs(&party, 250);
    let public_hash = *lock.execute().expect("a valid lock").public_hash();
    circuit("lock")
        .check(ProgramProofInputs::new(&lock, public_hash))
        .expect("the honest lock");

    let changed_hash = refusal(
        "lock",
        ProgramProofInputs::new(&lock, public_hash + Field::from(1u64)),
    );
    assert_refused_at(
        &changed_hash,
        "require_eq(*checked.public_hash(), public_hash)",
    );

    // `amount != 0` compiles to an inverse, so its refusal names no input:
    // check that it is refused, and not for the public hash or the signer.
    lock.private.amount = 0;
    let nothing = refusal("lock", ProgramProofInputs::new(&lock, public_hash));
    assert_refused_at(&nothing, "program.execute()");
    assert!(
        !nothing.contains("public_hash") && !nothing.contains("creator_identity"),
        "{nothing}"
    );
    lock.private.amount = 250;

    lock.public.creator_identity += Field::from(1u64);
    let stranger = refusal("lock", ProgramProofInputs::new(&lock, public_hash));
    assert_refused_at(&stranger, "check program.public.creator_identity");
    lock.public.creator_identity -= Field::from(1u64);

    lock.private.amount = 1001;
    let excess = refusal("lock", ProgramProofInputs::new(&lock, public_hash));
    assert_refused_at(&excess, "in execute → transfer → debit → require_eq");
}

#[test]
fn the_compiled_release_refuses_each_broken_rule() {
    let party = party(5);
    let (_, lock_tx) = lock_transaction(&party, 250);
    let (mut release, _) = release_inputs(&party, &lock_tx);
    let public_hash = *release.execute().expect("a valid release").public_hash();
    circuit("release")
        .check(ProgramProofInputs::new(&release, public_hash))
        .expect("the honest release");

    release.public.unlock = UNLOCK - 1;
    let early = refusal("release", ProgramProofInputs::new(&release, public_hash));
    assert_refused_at(&early, "check program.public.unlock");
    release.public.unlock = UNLOCK;

    release.public.creator_identity += Field::from(1u64);
    let stranger = refusal("release", ProgramProofInputs::new(&release, public_hash));
    assert_refused_at(&stranger, "check program.public.creator_identity");
}
