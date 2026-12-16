mod common;

use common::{assert_refuses, refused_at};
use ringstack_zk_gadgets::threshold::assert_threshold;
use spr_program::{CircuitError, Field, checked, from_bytes, poseidon, require_eq};

const FILE: &str = "threshold.rs";
const SOURCE: &str = include_str!("../src/threshold.rs");

const N: usize = 5;
const K: usize = 3;

fn id(n: u8) -> Field {
    let mut bytes = [0u8; 32];
    bytes[0] = 0x0f; // a high byte, so identities are not small numbers
    bytes[31] = n;
    from_bytes(&bytes).expect("a field element")
}
fn none() -> Field {
    Field::zero()
}
fn a() -> Field {
    id(1)
}
fn b() -> Field {
    id(2)
}
fn c() -> Field {
    id(3)
}
fn outsider() -> Field {
    id(9)
}
/// Three approvers and two unused slots.
fn approvers() -> [Field; N] {
    [a(), b(), c(), none(), none()]
}

fn check(threshold: u16, signers: [Field; K]) -> Result<u16, CircuitError> {
    checked(|| Ok(assert_threshold(&approvers(), threshold, &signers)))
}

fn refuses(rule: &str, threshold: u16, signers: [Field; K]) {
    assert_refuses(FILE, SOURCE, rule, || {
        Ok(assert_threshold(&approvers(), threshold, &signers))
    });
}

#[test]
fn enough_distinct_approvers_pass_in_any_order() {
    for (threshold, signers, count) in [
        (2, [a(), b(), none()], 2),
        (2, [none(), c(), a()], 2),
        (3, [c(), a(), b()], 3),
        (1, [none(), none(), b()], 1),
        (1, [a(), b(), c()], 3),
    ] {
        assert_eq!(check(threshold, signers), Ok(count), "{signers:?}");
    }
}

#[test]
fn a_zero_threshold_is_refused() {
    refuses("The threshold is not zero.", 0, [a(), none(), none()]);
}

#[test]
fn a_signer_outside_the_set_is_refused() {
    refuses(
        "Every signer is one of the approvers.",
        2,
        [a(), outsider(), none()],
    );
}

#[test]
fn an_approver_counted_twice_is_refused() {
    let rule = "No signer is counted twice; two empty slots are equal and fine.";
    refuses(rule, 2, [a(), a(), none()]);
    refuses(rule, 2, [b(), none(), b()]);
}

#[test]
fn too_few_approvers_are_refused() {
    let rule = "At least the threshold signed.";
    refuses(rule, 2, [a(), none(), none()]);
    refuses(rule, 3, [a(), b(), none()]);
    // Empty slots count for nothing, even though the set has empty slots too.
    refuses(rule, 1, [none(), none(), none()]);
}

#[test]
fn a_prover_cannot_swap_in_another_approver_set_once_it_is_bound() {
    // How a program binds the set: the approvers and threshold hash to the
    // committed terms. A prover who rewrites an unused slot to admit an
    // outsider breaks that binding.
    let commitment = |set: &[Field; N], threshold: u16| {
        let mut terms = set.to_vec();
        terms.push(Field::from(u64::from(threshold)));
        poseidon(&terms).expect("commitment")
    };
    let committed = commitment(&approvers(), 2);
    let mut swapped = approvers();
    swapped[4] = outsider();
    let refused = refused_at(|| {
        require_eq(commitment(&swapped, 2), committed);
        Ok(assert_threshold(&swapped, 2, &[a(), outsider(), none()]))
    });
    let (file, _) = refused.expect("the swapped set is refused");
    assert!(
        file.ends_with("threshold.rs"),
        "refused by the binding, in {file}"
    );
}
