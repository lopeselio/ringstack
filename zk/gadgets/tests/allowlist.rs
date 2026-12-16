mod common;

use common::assert_refuses;
use ringstack_zk_gadgets::allowlist::{Allowlist, AllowlistError, MemberPath, assert_allowed};
use spr_program::{Field, checked, from_bytes};

const FILE: &str = "allowlist.rs";
const SOURCE: &str = include_str!("../src/allowlist.rs");
const NOT_ALLOWED: &str = "The address is on the allowlist.";
const IN_TREE: &str = "The index is inside the tree.";

const DEPTH: usize = 4;

const fn id_bytes(n: u8) -> [u8; 32] {
    let mut bytes = [0u8; 32];
    bytes[0] = 0x0f;
    bytes[31] = n;
    bytes
}
const MEMBERS: [[u8; 32]; 5] = [
    id_bytes(1),
    id_bytes(2),
    id_bytes(3),
    id_bytes(4),
    id_bytes(5),
];

fn id(bytes: [u8; 32]) -> Field {
    from_bytes(&bytes).expect("a field element")
}

fn tree() -> Allowlist<DEPTH> {
    Allowlist::new(&MEMBERS).expect("tree")
}

struct Member {
    identity: Field,
    index: u64,
    siblings: [Field; DEPTH],
    root: Field,
}

fn member(list: &Allowlist<DEPTH>, identity: [u8; 32], index: u64) -> Member {
    let MemberPath { index, siblings } = list.path(index).expect("path");
    Member {
        identity: id(identity),
        index,
        siblings,
        root: list.root(),
    }
}

fn run(inputs: &Member) -> Result<(), spr_program::CircuitError> {
    assert_allowed(inputs.identity, inputs.index, &inputs.siblings, inputs.root)
}

fn refuses(rule: &str, inputs: &Member) {
    assert_refuses(FILE, SOURCE, rule, || run(inputs));
}

#[test]
fn every_member_proves_membership() {
    let list = tree();
    for (index, identity) in MEMBERS.into_iter().enumerate() {
        checked(|| run(&member(&list, identity, index as u64))).expect("a member");
    }
}

#[test]
fn an_outsider_is_refused_at_every_index() {
    let list = tree();
    for index in 0..(1u64 << DEPTH) {
        refuses(NOT_ALLOWED, &member(&list, id_bytes(99), index));
    }
}

#[test]
fn a_member_at_another_index_is_refused() {
    let list = tree();
    refuses(NOT_ALLOWED, &member(&list, MEMBERS[0], 1));
    // An unused leaf is zero, which no identity hashes to.
    refuses(NOT_ALLOWED, &member(&list, MEMBERS[0], 7));
}

#[test]
fn a_tampered_path_or_root_is_refused() {
    let list = tree();
    for level in 0..DEPTH {
        let mut inputs = member(&list, MEMBERS[2], 2);
        inputs.siblings[level] = Field::from(12345u64);
        refuses(NOT_ALLOWED, &inputs);
    }
    let other = Allowlist::<DEPTH>::new(&MEMBERS[1..]).expect("other tree");
    let mut inputs = member(&list, MEMBERS[2], 2);
    inputs.root = other.root();
    refuses(NOT_ALLOWED, &inputs);
}

#[test]
fn an_index_beyond_the_tree_is_refused() {
    // Index 16 + 3 has the same low bits as 3: without the range check it would
    // reuse member 3's path.
    let list = tree();
    let mut inputs = member(&list, MEMBERS[3], 3);
    inputs.index += 1 << DEPTH;
    refuses(IN_TREE, &inputs);
}

#[test]
fn the_native_tree_refuses_bad_input() {
    let list = tree();
    assert_ne!(
        list.root(),
        Allowlist::<DEPTH>::new(&MEMBERS[..4]).unwrap().root()
    );
    assert_eq!(
        list.root(),
        Allowlist::<DEPTH>::new(&MEMBERS).unwrap().root()
    );
    assert!(list.path(1 << DEPTH).is_none());
    assert_eq!(
        Allowlist::<DEPTH>::new(&[id_bytes(1); 17]).unwrap_err(),
        AllowlistError::TooManyMembers
    );
    assert_eq!(
        Allowlist::<DEPTH>::new(&[[0xff; 32]]).unwrap_err(),
        AllowlistError::NotAFieldElement
    );
}
