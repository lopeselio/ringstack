//! Each gadget against a plain-Rust model of what it should accept, on random
//! inputs, run natively as circuit code. The compiled circuits of the
//! programs built on these gadgets are checked in those programs' tests.

use std::collections::HashSet;

use proptest::prelude::*;
use ringstack_zk_gadgets::{
    allowlist::{Allowlist, assert_allowed},
    threshold::assert_threshold,
    timelock::{is_before, is_unlocked},
};
use spr_program::{Field, checked, from_bytes};

const N: usize = 5;
const K: usize = 3;
const DEPTH: usize = 4;

/// Identities small enough to be field elements: a high byte under the
/// modulus's, then the pool index. 0 is the empty slot.
fn id(n: u8) -> Field {
    let mut bytes = [0u8; 32];
    if n != 0 {
        bytes[0] = 0x0f;
        bytes[31] = n;
    }
    from_bytes(&bytes).expect("a field element")
}

fn id_bytes(n: u8) -> [u8; 32] {
    let mut bytes = [0u8; 32];
    bytes[0] = 0x0f;
    bytes[31] = n;
    bytes
}

/// The model: M is not zero, every signer is an approver or empty, no signer
/// counts twice, and at least M signed. Returns how many signed.
fn threshold_model(approvers: &[u8], threshold: u16, signers: &[u8]) -> (bool, u16) {
    let set: HashSet<u8> = approvers.iter().copied().filter(|&a| a != 0).collect();
    let present: Vec<u8> = signers.iter().copied().filter(|&s| s != 0).collect();
    let distinct: HashSet<u8> = present.iter().copied().collect();
    let count = present.len() as u16;
    let ok = threshold != 0
        && present.iter().all(|s| set.contains(s))
        && distinct.len() == present.len()
        && count >= threshold;
    (ok, count)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(160))]

    /// Identities come from a pool of 8 (0 is the empty slot), so random sets
    /// and signer lists hit members, outsiders, empties and repeats often.
    #[test]
    fn threshold_accepts_exactly_what_the_model_accepts(
        approvers in prop::array::uniform5(0u8..8),
        threshold in 0u16..5,
        signers in prop::array::uniform3(0u8..8),
    ) {
        let (ok, count) = threshold_model(&approvers, threshold, &signers);
        let result = checked(|| {
            Ok(assert_threshold::<N, K>(&approvers.map(id), threshold, &signers.map(id)))
        });
        prop_assert_eq!(result.is_ok(), ok);
        if ok {
            prop_assert_eq!(result.unwrap(), count);
        }
    }

    /// Up to 16 members of a 16-leaf tree; the prover claims some identity at
    /// some index, sometimes past the tree.
    #[test]
    fn allowlist_accepts_exactly_the_member_at_its_index(
        members in prop::collection::vec(1u8..40, 1..=16),
        claimed in 1u8..40,
        index in 0u64..24,
        pick_member in any::<bool>(),
    ) {
        let identities: Vec<[u8; 32]> = members.iter().map(|&m| id_bytes(m)).collect();
        let list = Allowlist::<DEPTH>::new(&identities).expect("tree");
        // Half the cases claim whoever is really at a valid index.
        let (identity, index) = if pick_member {
            let i = index % members.len() as u64;
            (members[i as usize], i)
        } else {
            (claimed, index)
        };
        let ok = (index as usize) < members.len() && members[index as usize] == identity;
        // A path for an index past the tree does not exist; reuse its low bits.
        let path = list.path(index % (1 << DEPTH)).expect("path");
        let result = checked(|| assert_allowed(id(identity), index, &path.siblings, list.root()));
        prop_assert_eq!(result.is_ok(), ok);
    }

    /// Clocks within a few seconds of the deadline, where an off-by-one lives,
    /// checked against wide-integer arithmetic rather than the code's own form.
    /// The timelock has no circuit: this tests the program-side functions.
    #[test]
    fn timelock_splits_every_clock_at_the_deadline(
        deadline in prop_oneof![0u64..10, 1_700_000_000u64..1_800_000_000, (i64::MAX as u64 - 10)..u64::MAX],
        delta in -3i64..=3,
    ) {
        let now = i64::try_from(i128::from(deadline) + i128::from(delta)).unwrap_or(if delta < 0 { i64::MIN } else { i64::MAX });
        let after = i128::from(now) > i128::from(deadline);
        prop_assert_eq!(is_unlocked(now, deadline), after);
        if deadline < u64::MAX {
            prop_assert_ne!(is_unlocked(now, deadline), is_before(now, deadline + 1));
        }
    }
}
