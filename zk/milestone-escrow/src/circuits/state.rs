use spr_program::{input, Field, UtxoOwner, UtxoState};

use crate::APPROVERS;

/// The terms an escrow UTXO commits to. Its data hash binds every field, so
/// a release or refund proof can only use the terms the funder created.
///
/// Approvers are three fields, not an array: 0.11's state hash and client
/// inputs take a `Field` only as a plain field.
#[input]
#[derive(PartialEq, UtxoState, spr_program::ClientInputs)]
#[utxo_state(custom_codec)]
pub struct EscrowTerms {
    /// Who created the escrow and gets the refund.
    pub funder: UtxoOwner,
    /// The escrow's own shielded address hash: its authority PDA with the
    /// funder's viewing key. A release must re-create the remainder at this
    /// address, so whoever builds a release cannot hide the escrow from the
    /// funder (and so block the refund) by encrypting it to another key.
    pub escrow_address: Field,
    /// The payee's shielded address hash: owner *and* viewing key, so a
    /// payout cannot be encrypted to anyone else.
    pub payee: Field,
    /// Approver identities (`solana_owner_identity` of each signer), zero for
    /// an unused slot.
    pub approver_a: Field,
    pub approver_b: Field,
    pub approver_c: Field,
    /// Approvals needed per release.
    pub threshold: u16,
    /// Paid to the payee per release.
    pub tranche: u64,
    /// Releases before it, refund after it (unix seconds).
    pub deadline: u64,
}

impl EscrowTerms {
    pub fn approvers(&self) -> [Field; APPROVERS] {
        [self.approver_a, self.approver_b, self.approver_c]
    }
}

impl Default for EscrowTerms {
    fn default() -> Self {
        Self {
            funder: UtxoOwner::default(),
            escrow_address: Field::zero(),
            payee: Field::zero(),
            approver_a: Field::zero(),
            approver_b: Field::zero(),
            approver_c: Field::zero(),
            threshold: 0,
            tranche: 0,
            deadline: 0,
        }
    }
}

/// Borsh of the terms with each `Field` as its 32 canonical bytes, the
/// encoding the default codec would give if `Field` were Borsh. Like the
/// protocol's own types, it runs natively only.
impl spr_program::EncryptionCodec for EscrowTerms {
    fn serialize_for_encryption(&self) -> borsh::io::Result<Vec<u8>> {
        #[cfg(not(xark))]
        {
            native::encode(self)
        }
        #[cfg(xark)]
        {
            panic!("state serialization requires native execution")
        }
    }

    fn deserialize_after_decryption(bytes: &[u8]) -> borsh::io::Result<Self> {
        #[cfg(not(xark))]
        {
            native::decode(bytes)
        }
        #[cfg(xark)]
        {
            let _ = bytes;
            panic!("state deserialization requires native execution")
        }
    }
}

#[cfg(not(xark))]
mod native {
    use borsh::{io, BorshDeserialize};
    use spr_program::{from_bytes, to_bytes, EncryptionCodec, Field, UtxoOwner};

    use super::EscrowTerms;

    type Wire = (UtxoOwner, [[u8; 32]; 5], u16, u64, u64);

    impl EscrowTerms {
        /// Decode terms from a UTXO's decrypted data.
        pub fn try_from_slice(bytes: &[u8]) -> io::Result<Self> {
            Self::deserialize_after_decryption(bytes)
        }
    }

    pub(super) fn encode(terms: &EscrowTerms) -> io::Result<Vec<u8>> {
        let fields = [
            terms.escrow_address,
            terms.payee,
            terms.approver_a,
            terms.approver_b,
            terms.approver_c,
        ]
        .map(|field| to_bytes(&field));
        borsh::to_vec(&(
            terms.funder,
            fields,
            terms.threshold,
            terms.tranche,
            terms.deadline,
        ))
    }

    pub(super) fn decode(bytes: &[u8]) -> io::Result<EscrowTerms> {
        let (funder, fields, threshold, tranche, deadline) = Wire::try_from_slice(bytes)?;
        let field = |bytes: &[u8; 32]| -> io::Result<Field> {
            from_bytes(bytes)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not a field element"))
        };
        Ok(EscrowTerms {
            funder,
            escrow_address: field(&fields[0])?,
            payee: field(&fields[1])?,
            approver_a: field(&fields[2])?,
            approver_b: field(&fields[3])?,
            approver_c: field(&fields[4])?,
            threshold,
            tranche,
            deadline,
        })
    }
}
