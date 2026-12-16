use ringstack_zk_gadgets::threshold::assert_threshold;
use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, Field, ShieldedAddress, ZkProgram};

use super::EscrowTerms;
use crate::APPROVERS;

#[input]
#[derive(ZkProgram)]
pub struct Release {
    pub private: ReleasePrivateInputs,
    pub public: ReleasePublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct ReleasePrivateInputs {
    pub tx_context: TxContext,
    pub escrow: Utxo,
    pub terms: EscrowTerms,
    /// Entering as an address registers its viewing key, so the payout is
    /// encrypted to the payee; the circuit checks it is the committed one.
    pub payee: ShieldedAddress,
    /// The escrow's address, so the remainder is encrypted to the funder's
    /// viewing key; checked against the committed `escrow_address`.
    pub escrow_owner: ShieldedAddress,
}

#[input]
#[derive(PublicInputs)]
pub struct ReleasePublicInputs {
    /// Checked against the clock by the program: releases close at it.
    pub deadline: u64,
    /// Whose escrow authority PDA signs the transact.
    pub funder_identity: Field,
    /// Identities of the approvers who signed, zero for an empty slot; the
    /// program computes them from the transaction's signers.
    pub signer_a: Field,
    pub signer_b: Field,
    pub signer_c: Field,
}

impl Release {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let p = &self.private;
        // Not closed: the remainder stays escrowed under the same terms.
        let mut escrow = DataUtxo::new_mut(&p.escrow, &p.terms)?;
        // The escrow is this funder's.
        require_eq(escrow.funder.key().identity()?, self.public.funder_identity);
        // The deadline the program checks is the escrow's.
        require_eq(self.public.deadline, escrow.deadline);
        // The payout goes to the escrow's payee.
        require_eq(p.payee.hash()?, escrow.payee);
        // The remainder is re-created at the escrow's address.
        require_eq(p.escrow_owner.hash()?, escrow.escrow_address);
        // The approver set and threshold come from the committed terms, as
        // the gadget's contract requires.
        let signers = [
            self.public.signer_a,
            self.public.signer_b,
            self.public.signer_c,
        ];
        let approvers: [Field; APPROVERS] = escrow.approvers();
        assert_threshold(&approvers, escrow.threshold, &signers);

        // One tranche, or what is left when that is less, so no remainder is
        // ever stranded until the refund.
        let remaining = escrow.amount()?;
        // The escrow has something left to release.
        require(remaining != 0);
        let pay = if escrow.tranche < remaining {
            escrow.tranche
        } else {
            remaining
        };
        let mut payout = TokenUtxos::new_init(&p.payee, &escrow.asset());
        escrow.transfer(&mut payout, &pay)?;

        ConfidentialTransaction::new(&p.tx_context, &self.public)
            .with(escrow)
            .with(payout)
            .check()
    }
}
