use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, ArrayVec, Field, ShieldedAddress, ZkProgram};

use super::VaultTerms;

pub const LOCK_TOKEN_INPUTS: usize = 5;

#[input]
#[derive(ZkProgram)]
pub struct Lock {
    pub private: LockPrivateInputs,
    pub public: LockPublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct LockPrivateInputs {
    pub tx_context: TxContext,
    pub token_utxos_asset_a: ArrayVec<Utxo, LOCK_TOKEN_INPUTS>,
    pub unlock: u64,
    pub amount: u64,
}

#[input]
#[derive(PublicInputs)]
pub struct LockPublicInputs {
    pub vault_owner: ShieldedAddress,
    pub creator_identity: Field,
}

impl Lock {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        // The vault locks something.
        require(private.amount != 0);
        let mut tokens = TokenUtxos::new_mut(&private.token_utxos_asset_a)?;
        // The signer owns the vaulted tokens.
        require_eq(
            tokens.owner().key().identity()?,
            self.public.creator_identity,
        );
        let mut vault = DataUtxo::<VaultTerms>::new_init(&self.public.vault_owner)
            .with_asset(&tokens.asset())?;
        tokens.transfer(&mut vault, &private.amount)?;
        vault.creator = tokens.owner();
        vault.unlock = private.unlock;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(tokens)
            .with(vault)
            .check()
    }
}
