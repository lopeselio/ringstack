use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, ArrayVec, Field, ShieldedAddress, ZkProgram};

use super::EscrowTerms;
use crate::APPROVERS;

pub const CREATE_TOKEN_INPUTS: usize = 5;

#[input]
#[derive(ZkProgram)]
pub struct Create {
    pub private: CreatePrivateInputs,
    pub public: CreatePublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct CreatePrivateInputs {
    pub tx_context: TxContext,
    pub token_utxos_asset_a: ArrayVec<Utxo, CREATE_TOKEN_INPUTS>,
    pub amount: u64,
    pub payee: Field,
    pub approver_a: Field,
    pub approver_b: Field,
    pub approver_c: Field,
    pub threshold: u16,
    pub tranche: u64,
}

#[input]
#[derive(PublicInputs)]
pub struct CreatePublicInputs {
    pub escrow_owner: ShieldedAddress,
    pub funder_identity: Field,
    /// Public so the program can refuse an escrow that is already expired.
    pub deadline: u64,
}

impl Create {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let p = &self.private;
        let approvers = [p.approver_a, p.approver_b, p.approver_c];
        // The escrow holds something.
        require(p.amount != 0);
        // The tranche is not zero.
        require(p.tranche != 0);
        // The tranche does not exceed the escrow.
        require(p.tranche <= p.amount);
        // The threshold is not zero.
        require(p.threshold != 0);

        // Terms no approval could ever meet would lock the funds until the
        // deadline: listed approvers must be distinct and at least M.
        let listed = approvers.map(|approver| approver != Field::zero());
        for i in 0..APPROVERS {
            for j in i + 1..APPROVERS {
                // No approver is listed twice; two empty slots are equal and fine.
                require(!((approvers[i] == approvers[j]) & listed[i]));
            }
        }
        let listed = u16::from(listed[0]) + u16::from(listed[1]) + u16::from(listed[2]);
        // The threshold does not exceed the approvers listed.
        require(p.threshold <= listed);

        let mut tokens = TokenUtxos::new_mut(&p.token_utxos_asset_a)?;
        // The signer owns the escrowed tokens.
        require_eq(
            tokens.owner().key().identity()?,
            self.public.funder_identity,
        );
        let mut escrow = DataUtxo::<EscrowTerms>::new_init(&self.public.escrow_owner)
            .with_asset(&tokens.asset())?;
        tokens.transfer(&mut escrow, &p.amount)?;
        escrow.funder = tokens.owner();
        // Set from where the escrow is created, so it is right by construction.
        escrow.escrow_address = self.public.escrow_owner.hash()?;
        escrow.payee = p.payee;
        escrow.approver_a = p.approver_a;
        escrow.approver_b = p.approver_b;
        escrow.approver_c = p.approver_c;
        escrow.threshold = p.threshold;
        escrow.tranche = p.tranche;
        escrow.deadline = self.public.deadline;

        ConfidentialTransaction::new(&p.tx_context, &self.public)
            .with(tokens)
            .with(escrow)
            .check()
    }
}
