//! The escrow's circuits, compiled by `zolana build-zk-program` and proved
//! with the keys it generated, checked by the generated verifier modules
//! exactly as the program calls them.
//!
//! Each broken rule is checked twice: natively, where the refusal must come
//! from the `require` under the comment stating that rule (requirements carry
//! no names in Xark), and by the compiled circuit, which must refuse the same
//! inputs with a diagnostic naming the call chain or the input to blame.
//!
//! Reads each circuit's committed artifacts from `milestone-escrow/keys/<circuit>`
//! (or `ZOLANA_ZK_ARTIFACTS_DIR/<circuit>`). See the README.

use std::path::{Path, PathBuf};

use milestone_escrow::{
    circuits::{
        escrow_authority, Create, CreatePrivateInputs, CreatePublicInputs, EscrowTerms, Refund,
        RefundPrivateInputs, RefundPublicInputs, Release, ReleasePrivateInputs,
        ReleasePublicInputs,
    },
    instructions::{create::slot as create_slot, release::slot as release_slot},
    verifier::{create, refund, release},
    APPROVERS,
};
use solana_address::Address;
use spr_hasher::primitives::solana_owner_identity;
use spr_keypair::{random_blinding, ShieldedKeypair};
use spr_program::{
    checked, circuit::CheckedTransaction, from_bytes, to_bytes, verifier::VerifyError,
    CircuitError, CircuitErrorKind, CompressedProof, Field, InputRecords, ProgramProofInputs,
    ProgramTransaction,
};

#[allow(dead_code)]
mod shared;
use shared::{keypair, token_input, TREE_ID};

const DEADLINE: u64 = 1_800_000_000;
const AMOUNT: u64 = 900;
const TRANCHE: u64 = 300;

const CREATE_SRC: (&str, &str) = (
    "milestone-escrow/src/circuits/create.rs",
    include_str!("../src/circuits/create.rs"),
);
const RELEASE_SRC: (&str, &str) = (
    "milestone-escrow/src/circuits/release.rs",
    include_str!("../src/circuits/release.rs"),
);
const REFUND_SRC: (&str, &str) = (
    "milestone-escrow/src/circuits/refund.rs",
    include_str!("../src/circuits/refund.rs"),
);
const THRESHOLD_SRC: (&str, &str) = (
    "gadgets/src/threshold.rs",
    include_str!("../../gadgets/src/threshold.rs"),
);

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

struct World {
    funder: Party,
    payee: Party,
    approvers: [Party; APPROVERS],
}

fn world() -> World {
    World {
        funder: party(5),
        payee: party(6),
        approvers: [party(7), party(8), party(9)],
    }
}

/// A transaction's escrow output, as the next instruction spends it.
struct Escrow {
    input: spr_program::circuit::Utxo,
    terms: EscrowTerms,
    /// Holds the sender, payee and escrow addresses a release registers.
    records: InputRecords,
    payee: spr_program::ShieldedAddress,
    escrow_owner: spr_program::ShieldedAddress,
}

impl World {
    fn approver_ids(&self) -> [Field; APPROVERS] {
        core::array::from_fn(|i| field(&self.approvers[i].identity))
    }

    /// Slots 0 and 2 sign; slot 1 doesn't.
    fn two_signers(&self) -> [Field; APPROVERS] {
        let ids = self.approver_ids();
        [ids[0], ids[2], Field::zero()]
    }

    fn escrow_owner(&self) -> spr_keypair::ShieldedAddress {
        escrow_authority(&self.funder.payer)
            .address(self.funder.keypair.viewing_pubkey())
            .expect("escrow address")
    }

    fn create(
        &self,
        amount: u64,
        tranche: u64,
        threshold: u16,
        approvers: [Field; APPROVERS],
    ) -> (Create, InputRecords) {
        let mut records = InputRecords::new();
        let wallets = [
            token_input(&self.funder.keypair, 600, 0),
            token_input(&self.funder.keypair, 600, 1),
        ];
        let payee = records
            .address(&self.payee.keypair.shielded_address().expect("payee"))
            .expect("payee record");
        let create = Create {
            private: CreatePrivateInputs {
                tx_context: InputRecords::context(&random_blinding(), None).expect("context"),
                token_utxos_asset_a: records.utxos(&wallets).expect("inputs"),
                amount,
                payee: payee.hash().expect("payee hash"),
                approver_a: approvers[0],
                approver_b: approvers[1],
                approver_c: approvers[2],
                threshold,
                tranche,
            },
            public: CreatePublicInputs {
                escrow_owner: records
                    .address(&self.escrow_owner())
                    .expect("escrow owner record"),
                funder_identity: field(&self.funder.identity),
                deadline: DEADLINE,
            },
        };
        (create, records)
    }

    fn valid_create(&self) -> (Create, InputRecords) {
        self.create(AMOUNT, TRANCHE, 2, self.approver_ids())
    }

    fn transaction(
        &self,
        records: &InputRecords,
        program: &impl spr_program::xark::Input,
        checked: CheckedTransaction,
    ) -> ProgramTransaction {
        records
            .create_program_transaction(
                program,
                checked,
                &self.funder.keypair.shielded_address().expect("sender"),
                self.funder.payer,
            )
            .expect("program transaction")
    }

    /// The escrow `tx` left in `slot`, with the records a spend of it needs.
    fn escrow_from(&self, tx: &ProgramTransaction, slot: usize) -> Escrow {
        let outputs = tx.finalized.output_utxos();
        let output = outputs.get(slot).expect("escrow output");
        let terms = EscrowTerms::try_from_slice(output.data.utxo_data().expect("escrow data"))
            .expect("escrow terms");
        let mut wallet = escrow_authority(&self.funder.payer)
            .input(output, tx.finalized.output_tree_id(), 2)
            .expect("escrow input");
        wallet.latest_tree_id = Some(TREE_ID);
        let mut records = InputRecords::new();
        records
            .address(&self.funder.keypair.shielded_address().expect("sender"))
            .expect("sender record");
        let input = records.utxo(&wallet).expect("escrow record");
        let payee = records
            .address(&self.payee.keypair.shielded_address().expect("payee"))
            .expect("payee record");
        let escrow_owner = records
            .address(&self.escrow_owner())
            .expect("escrow owner record");
        Escrow {
            input,
            terms,
            records,
            payee,
            escrow_owner,
        }
    }

    fn created(&self, amount: u64, threshold: u16) -> Escrow {
        let (create, records) = self.create(amount, TRANCHE, threshold, self.approver_ids());
        let checked = create.execute().expect("a valid create");
        let tx = self.transaction(&records, &create, checked);
        self.escrow_from(&tx, create_slot::ESCROW)
    }

    fn release(&self, escrow: &Escrow, signers: [Field; APPROVERS]) -> Release {
        Release {
            private: ReleasePrivateInputs {
                tx_context: InputRecords::context(&random_blinding(), None).expect("context"),
                escrow: escrow.input,
                terms: escrow.terms,
                payee: escrow.payee,
                escrow_owner: escrow.escrow_owner,
            },
            public: ReleasePublicInputs {
                deadline: DEADLINE,
                funder_identity: field(&self.funder.identity),
                signer_a: signers[0],
                signer_b: signers[1],
                signer_c: signers[2],
            },
        }
    }

    fn refund(&self, escrow: &Escrow) -> Refund {
        Refund {
            private: RefundPrivateInputs {
                tx_context: InputRecords::context(&random_blinding(), None).expect("context"),
                escrow: escrow.input,
                terms: escrow.terms,
            },
            public: RefundPublicInputs {
                deadline: DEADLINE,
                funder_identity: field(&self.funder.identity),
            },
        }
    }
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

fn private_tx_hash(tx: &ProgramTransaction) -> [u8; 32] {
    tx.finalized
        .padding_independent_private_tx_hash()
        .expect("private tx hash")
}

/// The line of the requirement stated by `rule`, a comment in `source`.
fn line_of(source: &str, rule: &str) -> u32 {
    let comment = format!("// {rule}");
    let (at, _) = source
        .lines()
        .enumerate()
        .find(|(_, line)| line.trim() == comment)
        .unwrap_or_else(|| panic!("no requirement is stated as `{rule}`"));
    u32::try_from(at + 2).expect("line number")
}

/// Asserts that `rule`, stated in `src`, refuses `program`: natively at that
/// rule's `require`, and in the compiled circuit `name` with a diagnostic
/// containing `compiled` (the call chain or the input it blames).
/// `public_hash` is the honest run's, so the compiled check refuses the
/// inputs and not a stale public hash.
#[track_caller]
fn assert_refuses<P: spr_program::xark::Input>(
    name: &str,
    (file, source): (&str, &str),
    rule: &str,
    program: &P,
    run: impl FnOnce(&P) -> Result<CheckedTransaction, CircuitError>,
    public_hash: Field,
    compiled: &str,
) {
    let line = line_of(source, rule);
    match checked(|| run(program)) {
        Ok(_) => panic!("`{rule}` held natively"),
        Err(error) => match error.kind() {
            CircuitErrorKind::RequirementFailed {
                file: at_file,
                line: at_line,
                ..
            } => {
                assert!(at_file.ends_with(file), "refused in {at_file}, not {file}");
                assert_eq!(
                    *at_line, line,
                    "refused natively by another rule than `{rule}`"
                );
            }
            other => panic!("refused by {other:?}, not a requirement"),
        },
    }
    let refusal = circuit(name)
        .check(ProgramProofInputs::new(program, public_hash))
        .expect_err("the compiled circuit must refuse these inputs")
        .to_string();
    // The compiled circuit names the entry point, not the circuit file, so
    // its refusal is matched by the call chain and the input it blames.
    assert!(
        refusal.contains(compiled) && !refusal.contains("public_hash"),
        "the compiled circuit refused `{rule}` without `{compiled}`: {refusal}"
    );
}

#[test]
fn create_release_and_refund_verify_with_the_programs_verifiers() {
    let w = world();
    let (create, records) = w.valid_create();
    let checked = create.execute().expect("a valid create");
    let create_tx = w.transaction(&records, &create, checked);
    let hash = private_tx_hash(&create_tx);
    let proof = prove("create", create_tx.proof_inputs.clone());
    let mut verifier = create::Verifier {
        proof: &proof,
        public_inputs: create::PublicInputs {
            escrow_owner: to_bytes(&create.public.escrow_owner.hash().expect("address hash")),
            funder_identity: w.funder.identity,
            deadline: DEADLINE,
        },
        private_tx_hash: &hash,
        transfers: &[],
    };
    verifier.verify().expect("the create proof verifies");
    // An escrow the program would accept as not yet expired must be this one.
    verifier.public_inputs.deadline = DEADLINE + 1;
    assert_eq!(verifier.verify(), Err(VerifyError::Proof));

    let escrow = w.escrow_from(&create_tx, create_slot::ESCROW);
    assert_eq!(escrow.terms.approvers(), w.approver_ids());
    assert_eq!(
        (
            escrow.terms.threshold,
            escrow.terms.tranche,
            escrow.terms.deadline
        ),
        (2, TRANCHE, DEADLINE)
    );
    let release = w.release(&escrow, w.two_signers());
    let checked = release.execute().expect("a valid release");
    let release_tx = w.transaction(&escrow.records, &release, checked);
    let outputs = release_tx.finalized.output_utxos();
    assert_eq!(
        outputs.get(release_slot::PAYOUT).expect("payout").amount,
        TRANCHE
    );
    assert_eq!(
        outputs.get(release_slot::ESCROW).expect("remainder").amount,
        AMOUNT - TRANCHE
    );
    let hash = private_tx_hash(&release_tx);
    let proof = prove("release", release_tx.proof_inputs.clone());
    let signers = w.two_signers().map(|signer| to_bytes(&signer));
    let mut verifier = release::Verifier {
        proof: &proof,
        public_inputs: release::PublicInputs {
            deadline: DEADLINE,
            funder_identity: w.funder.identity,
            signer_a: signers[0],
            signer_b: signers[1],
            signer_c: signers[2],
        },
        private_tx_hash: &hash,
        transfers: &[],
    };
    verifier.verify().expect("the release proof verifies");
    // What the program saw sign must be what the proof claims, slot by slot.
    let other = to_bytes(&w.approver_ids()[1]);
    for (a, b, c) in [
        (signers[0], [0; 32], [0; 32]),
        (signers[1], signers[0], [0; 32]),
        (signers[0], signers[1], other),
    ] {
        verifier.public_inputs.signer_a = a;
        verifier.public_inputs.signer_b = b;
        verifier.public_inputs.signer_c = c;
        assert_eq!(verifier.verify(), Err(VerifyError::Proof));
    }

    // The remainder stays escrowed under the same terms.
    let rest = w.escrow_from(&release_tx, release_slot::ESCROW);
    assert!(rest.terms == escrow.terms, "the terms changed");
    let refund = w.refund(&rest);
    let checked = refund.execute().expect("a valid refund");
    let refund_tx = w.transaction(&rest.records, &refund, checked);
    assert_eq!(
        refund_tx
            .finalized
            .output_utxos()
            .first()
            .expect("payout")
            .amount,
        AMOUNT - TRANCHE
    );
    let hash = private_tx_hash(&refund_tx);
    let proof = prove("refund", refund_tx.proof_inputs.clone());
    let mut verifier = refund::Verifier {
        proof: &proof,
        public_inputs: refund::PublicInputs {
            deadline: DEADLINE,
            funder_identity: w.funder.identity,
        },
        private_tx_hash: &hash,
        transfers: &[],
    };
    verifier.verify().expect("the refund proof verifies");
    // An earlier deadline is what a funder refunding early would pass.
    verifier.public_inputs.deadline = DEADLINE - 1;
    assert_eq!(verifier.verify(), Err(VerifyError::Proof));
}

#[test]
fn the_compiled_create_refuses_each_broken_rule() {
    let w = world();
    let (honest, _) = w.valid_create();
    let public_hash = *honest.execute().expect("a valid create").public_hash();
    circuit("create")
        .check(ProgramProofInputs::new(&honest, public_hash))
        .expect("the honest create");
    let ids = w.approver_ids();
    let none = Field::zero();
    let refuses = |rule: &str, compiled: &str, (create, _): (Create, InputRecords)| {
        assert_refuses(
            "create",
            CREATE_SRC,
            rule,
            &create,
            Create::execute,
            public_hash,
            compiled,
        );
    };

    refuses(
        "The escrow holds something.",
        "check program.private.amount",
        w.create(0, TRANCHE, 2, ids),
    );
    refuses("The tranche is not zero.", "", w.create(AMOUNT, 0, 2, ids));
    refuses(
        "The tranche does not exceed the escrow.",
        "in execute → require\n",
        w.create(AMOUNT, AMOUNT + 1, 2, ids),
    );
    refuses(
        "The threshold is not zero.",
        "check program.private.{threshold,tranche}",
        w.create(AMOUNT, TRANCHE, 0, ids),
    );
    refuses(
        "No approver is listed twice; two empty slots are equal and fine.",
        "in execute → require\n",
        w.create(AMOUNT, TRANCHE, 2, [ids[0], ids[1], ids[0]]),
    );
    refuses(
        "The threshold does not exceed the approvers listed.",
        "in execute → require\n",
        w.create(AMOUNT, TRANCHE, 3, [ids[0], none, ids[2]]),
    );
    let (mut stranger, records) = w.valid_create();
    stranger.public.funder_identity = field(&w.payee.identity);
    refuses(
        "The signer owns the escrowed tokens.",
        "check program.public.funder_identity",
        (stranger, records),
    );

    // Unused slots may repeat, and fewer approvers are fine within M.
    let (spare, _) = w.create(AMOUNT, TRANCHE, 1, [ids[1], none, none]);
    checked(|| spare.execute()).expect("one approver of one");
}

#[test]
fn the_compiled_release_refuses_each_broken_rule() {
    let w = world();
    let mut escrow = w.created(AMOUNT, 2);
    let honest = w.release(&escrow, w.two_signers());
    let public_hash = *honest.execute().expect("a valid release").public_hash();
    circuit("release")
        .check(ProgramProofInputs::new(&honest, public_hash))
        .expect("the honest release");
    let ids = w.approver_ids();
    let none = Field::zero();
    let refuses = |src, rule: &str, compiled: &str, release: Release| {
        assert_refuses(
            "release",
            src,
            rule,
            &release,
            Release::execute,
            public_hash,
            compiled,
        );
    };

    let mut late = w.release(&escrow, w.two_signers());
    late.public.deadline = DEADLINE + 1;
    refuses(
        RELEASE_SRC,
        "The deadline the program checks is the escrow's.",
        "check program.public.deadline",
        late,
    );

    let mut other_funder = w.release(&escrow, w.two_signers());
    other_funder.public.funder_identity = field(&w.payee.identity);
    refuses(
        RELEASE_SRC,
        "The escrow is this funder's.",
        "check program.public.funder_identity",
        other_funder,
    );

    // Paying anyone but the committed payee, even an approver.
    let mut redirected = w.release(&escrow, w.two_signers());
    redirected.private.payee = escrow
        .records
        .address(&w.approvers[0].keypair.shielded_address().expect("approver"))
        .expect("approver record");
    refuses(
        RELEASE_SRC,
        "The payout goes to the escrow's payee.",
        "check program.private.terms.payee",
        redirected,
    );

    // Re-creating the remainder under another viewing key would hide it from
    // the funder, who then could not build the refund.
    let mut hidden = w.release(&escrow, w.two_signers());
    hidden.private.escrow_owner = escrow
        .records
        .address(
            &escrow_authority(&w.funder.payer)
                .address(w.payee.keypair.viewing_pubkey())
                .expect("other address"),
        )
        .expect("other address record");
    refuses(
        RELEASE_SRC,
        "The remainder is re-created at the escrow's address.",
        "check program.private.terms.escrow_address",
        hidden,
    );

    refuses(
        THRESHOLD_SRC,
        "At least the threshold signed.",
        "in execute → assert_threshold → require",
        w.release(&escrow, [ids[0], none, none]),
    );
    refuses(
        THRESHOLD_SRC,
        "No signer is counted twice; two empty slots are equal and fine.",
        "in execute → assert_threshold → require",
        w.release(&escrow, [ids[1], ids[1], none]),
    );
    refuses(
        THRESHOLD_SRC,
        "Every signer is one of the approvers.",
        "in execute → assert_threshold → require",
        w.release(&escrow, [ids[0], field(&w.payee.identity), none]),
    );
}

#[test]
fn the_last_release_pays_what_is_left_and_an_empty_escrow_is_refused() {
    let w = world();
    // 700 at 300 a tranche: 300, 300, then the last 100.
    let mut escrow = w.created(700, 2);
    for (paid, left) in [(300, 400), (300, 100), (100, 0)] {
        let release = w.release(&escrow, w.two_signers());
        let checked = release.execute().expect("a valid release");
        let tx = w.transaction(&escrow.records, &release, checked);
        let outputs = tx.finalized.output_utxos();
        assert_eq!(
            outputs.get(release_slot::PAYOUT).expect("payout").amount,
            paid
        );
        assert_eq!(
            outputs.get(release_slot::ESCROW).expect("rest").amount,
            left
        );
        if left == 100 {
            // The partial last tranche leaves no witness free either.
            prove("release", tx.proof_inputs.clone());
        }
        escrow = w.escrow_from(&tx, release_slot::ESCROW);
    }
    let empty = w.release(&escrow, w.two_signers());
    // An empty escrow has no honest public hash; any will do, since the
    // compiled circuit must refuse before it gets there.
    assert_refuses(
        "release",
        RELEASE_SRC,
        "The escrow has something left to release.",
        &empty,
        Release::execute,
        Field::zero(),
        "check program.private.escrow.amount",
    );
}

#[test]
fn the_compiled_refund_refuses_each_broken_rule() {
    let w = world();
    let escrow = w.created(AMOUNT, 2);
    let honest = w.refund(&escrow);
    let public_hash = *honest.execute().expect("a valid refund").public_hash();

    let mut stranger = w.refund(&escrow);
    stranger.public.funder_identity = field(&w.payee.identity);
    assert_refuses(
        "refund",
        REFUND_SRC,
        "The signer is the escrow's funder.",
        &stranger,
        Refund::execute,
        public_hash,
        "check program.public.funder_identity",
    );
    let mut early = w.refund(&escrow);
    early.public.deadline = DEADLINE - 1;
    assert_refuses(
        "refund",
        REFUND_SRC,
        "The deadline the program checks is the escrow's.",
        &early,
        Refund::execute,
        public_hash,
        "check program.public.deadline",
    );
}

/// Who fills a signer slot in a random release: nobody, one of the three
/// approvers, or the payee, who is not an approver.
fn slot_identity(w: &World, who: u8) -> Field {
    match who {
        0 => Field::zero(),
        1..=3 => w.approver_ids()[usize::from(who) - 1],
        _ => field(&w.payee.identity),
    }
}

/// Release accepts exactly when a plain-Rust model says M distinct approvers
/// signed and nobody else did, natively and in the compiled circuit. The
/// world and one escrow per threshold are built once; the runner draws the
/// cases.
#[test]
fn release_accepts_exactly_what_the_approval_model_accepts() {
    use proptest::{
        prelude::*,
        test_runner::{Config, TestRunner},
    };

    let w = world();
    let escrows: Vec<Escrow> = (1u16..=3)
        .map(|threshold| w.created(AMOUNT, threshold))
        .collect();
    let compiled = circuit("release");
    // A public hash for refused cases, which have none of their own.
    let honest = w.release(&escrows[0], w.two_signers());
    let fallback = *honest.execute().expect("a valid release").public_hash();

    let mut runner = TestRunner::new(Config::with_cases(32));
    runner
        .run(
            &(1u16..=3, proptest::array::uniform3(0u8..5)),
            |(threshold, slots)| {
                let present: Vec<u8> = slots.iter().copied().filter(|&s| s != 0).collect();
                let distinct: std::collections::HashSet<u8> = present.iter().copied().collect();
                let ok = present.iter().all(|&s| s <= 3)
                    && distinct.len() == present.len()
                    && present.len() >= usize::from(threshold);
                let escrow = &escrows[usize::from(threshold) - 1];
                let release = w.release(escrow, slots.map(|s| slot_identity(&w, s)));
                let native = checked(|| release.execute());
                prop_assert_eq!(
                    native.is_ok(),
                    ok,
                    "natively; threshold {}, slots {:?}",
                    threshold,
                    slots
                );
                let public_hash = native.map(|tx| *tx.public_hash()).unwrap_or(fallback);
                let compiled_run = compiled.check(ProgramProofInputs::new(&release, public_hash));
                // A refused case runs with another release's public hash, so it
                // must be refused before that check: by the rule it broke.
                if let Err(refusal) = &compiled_run {
                    let refusal = refusal.to_string();
                    prop_assert!(
                        !refusal.contains("public_hash"),
                        "compiled refused only at the public hash; threshold {}, slots {:?}: {}",
                        threshold,
                        slots,
                        refusal
                    );
                }
                let accepted = compiled_run.is_ok();
                prop_assert_eq!(
                    accepted,
                    ok,
                    "compiled; threshold {}, slots {:?}",
                    threshold,
                    slots
                );
                Ok(())
            },
        )
        .expect("release agrees with the approval model");
}
