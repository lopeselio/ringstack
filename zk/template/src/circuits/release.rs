use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, Field, ZkProgram};

use super::VaultTerms;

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
    pub vault: Utxo,
    pub terms: VaultTerms,
}

#[input]
#[derive(PublicInputs)]
pub struct ReleasePublicInputs {
    pub unlock: u64,
    pub creator_identity: Field,
}

impl Release {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let mut vault = DataUtxo::new_mut(&private.vault, &private.terms)?.close();
        // The vault UTXO holds something.
        require(vault.amount()? != 0);
        // The signer is the vault's creator.
        require_eq(
            vault.creator.key().identity()?,
            self.public.creator_identity,
        );
        // The unlock time the program checks is the vault's.
        require_eq(self.public.unlock, vault.unlock);
        let mut payout = TokenUtxos::new_init(&vault.creator, &vault.asset());
        vault.transfer_all(&mut payout)?;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(vault)
            .with(payout)
            .check()
    }
}
