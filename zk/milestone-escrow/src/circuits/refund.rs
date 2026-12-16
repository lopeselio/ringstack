use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, Field, ZkProgram};

use super::EscrowTerms;

#[input]
#[derive(ZkProgram)]
pub struct Refund {
    pub private: RefundPrivateInputs,
    pub public: RefundPublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct RefundPrivateInputs {
    pub tx_context: TxContext,
    pub escrow: Utxo,
    pub terms: EscrowTerms,
}

#[input]
#[derive(PublicInputs)]
pub struct RefundPublicInputs {
    /// Checked against the clock by the program: refunds open after it.
    pub deadline: u64,
    pub funder_identity: Field,
}

impl Refund {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let p = &self.private;
        let mut escrow = DataUtxo::new_mut(&p.escrow, &p.terms)?.close();
        // The signer is the escrow's funder.
        require_eq(escrow.funder.key().identity()?, self.public.funder_identity);
        // The deadline the program checks is the escrow's.
        require_eq(self.public.deadline, escrow.deadline);
        let mut payout = TokenUtxos::new_init(&escrow.funder, &escrow.asset());
        escrow.transfer_all(&mut payout)?;

        ConfidentialTransaction::new(&p.tx_context, &self.public)
            .with(escrow)
            .with(payout)
            .check()
    }
}
