//! Membership in a set committed as a Poseidon Merkle root.
//!
//! The set is a binary tree of `DEPTH` levels with `2^DEPTH` leaves. A member's
//! leaf is `poseidon([identity])` and an inner node is `poseidon([left,
//! right])`; the two arities use different Poseidon parameters, so a leaf can
//! never pass for an inner node. Unused leaves are zero, which no identity
//! hashes to.
//!
//! The root is what a program or a UTXO term commits to. The prover supplies
//! the member's index and the sibling hashes along its path; the circuit
//! recomputes the root. The index is required to fit in `DEPTH` bits, so a
//! path cannot be longer than the tree.
//!
//! [`Allowlist`] builds the same tree natively with the same functions, so the
//! client's roots and paths match the circuit's by construction.

#[cfg(not(xark))]
use spr_program::from_bytes;
use spr_program::{CircuitError, Field, poseidon, require, require_eq};

/// The leaf a member's identity occupies.
pub fn leaf(identity: Field) -> Result<Field, CircuitError> {
    poseidon(&[identity])
}

/// The root of the tree a `leaf` at `index` belongs to, given its siblings
/// from the bottom up. Requires `index` to fit in `DEPTH` bits.
pub fn root<const DEPTH: usize>(
    leaf: Field,
    index: u64,
    siblings: &[Field; DEPTH],
) -> Result<Field, CircuitError> {
    const { assert!(DEPTH >= 1 && DEPTH <= 32, "an allowlist has 1 to 32 levels") };
    // The index is inside the tree.
    require(index >> DEPTH == 0);
    let mut node = leaf;
    for (level, sibling) in siblings.iter().enumerate() {
        let is_right = (index >> level) & 1 == 1;
        let (left, right) = if is_right {
            (*sibling, node)
        } else {
            (node, *sibling)
        };
        node = poseidon(&[left, right])?;
    }
    Ok(node)
}

/// Requires `identity` to be the member at `index` of the tree with
/// `expected_root`.
pub fn assert_allowed<const DEPTH: usize>(
    identity: Field,
    index: u64,
    siblings: &[Field; DEPTH],
    expected_root: Field,
) -> Result<(), CircuitError> {
    let root = root(leaf(identity)?, index, siblings)?;
    // The address is on the allowlist.
    require_eq(root, expected_root);
    Ok(())
}

// Native only: the client builds the tree; circuits use `root`.
#[cfg(not(xark))]
/// The tree, built natively for the client.
#[derive(Clone, Debug)]
pub struct Allowlist<const DEPTH: usize> {
    /// `levels[0]` holds the leaves, `levels[DEPTH]` the root.
    levels: Vec<Vec<Field>>,
}

#[cfg(not(xark))]
/// What the prover passes for one member.
#[derive(Clone, Debug, PartialEq)]
pub struct MemberPath<const DEPTH: usize> {
    pub index: u64,
    pub siblings: [Field; DEPTH],
}

#[cfg(not(xark))]
impl<const DEPTH: usize> Allowlist<DEPTH> {
    /// Builds the tree over 32-byte identities, in order. Refuses more members
    /// than leaves, and an identity that is not a field element.
    pub fn new(identities: &[[u8; 32]]) -> Result<Self, AllowlistError> {
        const { assert!(DEPTH >= 1 && DEPTH <= 32, "an allowlist has 1 to 32 levels") };
        if identities.len() > 1usize << DEPTH {
            return Err(AllowlistError::TooManyMembers);
        }
        let mut leaves = vec![Field::zero(); 1 << DEPTH];
        for (slot, identity) in leaves.iter_mut().zip(identities) {
            let identity = from_bytes(identity).map_err(|_| AllowlistError::NotAFieldElement)?;
            *slot = leaf(identity)?;
        }
        let mut levels = vec![leaves];
        for _ in 0..DEPTH {
            let below = levels.last().expect("a level");
            let level = below
                .chunks(2)
                .map(poseidon)
                .collect::<Result<Vec<_>, _>>()?;
            levels.push(level);
        }
        Ok(Self { levels })
    }

    pub fn root(&self) -> Field {
        self.levels[DEPTH][0]
    }

    /// The path for the member at `index`.
    pub fn path(&self, index: u64) -> Option<MemberPath<DEPTH>> {
        let mut position = usize::try_from(index).ok()?;
        if position >= self.levels[0].len() {
            return None;
        }
        let siblings = core::array::from_fn(|level| {
            let sibling = self.levels[level][position ^ 1];
            position >>= 1;
            sibling
        });
        Some(MemberPath { index, siblings })
    }
}

#[cfg(not(xark))]
#[derive(Debug, PartialEq, Eq)]
pub enum AllowlistError {
    TooManyMembers,
    NotAFieldElement,
    Hash(CircuitError),
}

#[cfg(not(xark))]
impl From<CircuitError> for AllowlistError {
    fn from(error: CircuitError) -> Self {
        Self::Hash(error)
    }
}
