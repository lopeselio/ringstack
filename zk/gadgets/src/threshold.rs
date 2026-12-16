//! M-of-N approvals.
//!
//! The approver set and the threshold M are terms committed in a UTXO's data,
//! so they stay private. The identities of the accounts that signed the
//! transaction are public: the program computes them from the transaction's
//! signers (`spr_hasher::primitives::solana_owner_identity`), zero for an
//! empty slot, and passes them as public inputs. The circuit proves that every
//! signer is an approver, that no signer is counted twice, and that at least M
//! signed.
//!
//! Two things the caller must do, or the proof means nothing:
//!
//! - **Bind `approvers` and `threshold` to the committed terms**, for example by
//!   reading them from the `DataUtxo` being spent, whose hash the pool checks.
//!   The gadget alone does not pin them: once a signer matches one approver,
//!   the other slots stop affecting any requirement.
//! - **Fill the signer slots only from accounts that actually signed.** That
//!   check is the program's: the circuit trusts its public inputs.

use spr_program::{Field, require};

/// Checks that at least `threshold` distinct `approvers` are among `signers`
/// and returns how many signed.
///
/// - `approvers`: committed identities, zero for an unused slot.
/// - `threshold`: committed M; zero is refused, since it would need nobody.
/// - `signers`: public identities of the accounts that signed, zero for an
///   empty slot. Order does not matter.
///
/// Costs grow with `N * K` for membership and `K²` for distinctness, so keep
/// both small. Each requirement is unconditional: none sits inside a branch
/// on a witness, where it would bind only when that branch is taken.
pub fn assert_threshold<const N: usize, const K: usize>(
    approvers: &[Field; N],
    threshold: u16,
    signers: &[Field; K],
) -> u16 {
    const {
        assert!(
            K < u16::MAX as usize,
            "too many signer slots to count in a u16"
        )
    };
    // The threshold is not zero.
    require(threshold != 0);

    let mut count: u16 = 0;
    for i in 0..K {
        let empty = signers[i] == Field::zero();
        let mut approver = false;
        for candidate in approvers {
            approver |= signers[i] == *candidate;
        }
        // Every signer is one of the approvers.
        require(approver | empty);
        for j in i + 1..K {
            // No signer is counted twice; two empty slots are equal and fine.
            require(!((signers[i] == signers[j]) & !empty));
        }
        // Not `+=`: Xark can't unroll a loop holding an overflow panic, and
        // with fewer than 2^16 slots the count can't wrap.
        count = count.wrapping_add(u16::from(!empty));
    }
    // At least the threshold signed.
    require(threshold <= count);
    count
}
