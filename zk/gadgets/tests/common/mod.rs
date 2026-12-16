//! Which requirement refused an input.
//!
//! A gadget's requirements carry no names: a refusal is the source location of
//! the `require` that failed. Each requirement sits on the line after a comment
//! that states it, so a test names the rule by that comment and gets back the
//! line the refusal must point at. A negative case that fails at any other
//! requirement fails the test.

use spr_program::{CircuitError, CircuitErrorKind, checked};

/// The line of the requirement stated by `rule`, a comment in `source`.
pub fn line_of(source: &str, rule: &str) -> u32 {
    let comment = format!("// {rule}");
    let mut lines = source.lines().enumerate();
    let (at, _) = lines
        .find(|(_, line)| line.trim() == comment)
        .unwrap_or_else(|| panic!("no requirement is stated as `{rule}`"));
    u32::try_from(at + 2).expect("line number")
}

/// Runs `run` as circuit code and returns the location of the requirement that
/// refused it, or `None` when every requirement held.
pub fn refused_at<T>(run: impl FnOnce() -> Result<T, CircuitError>) -> Option<(&'static str, u32)> {
    match checked(run) {
        Ok(_) => None,
        Err(error) => match error.kind() {
            CircuitErrorKind::RequirementFailed { file, line, .. } => Some((file, *line)),
            other => panic!("refused by {other:?}, not a requirement"),
        },
    }
}

/// Asserts that `run` is refused by the requirement stated as `rule` in the
/// gadget file `file` (its path ends with it) with source `source`.
#[track_caller]
pub fn assert_refuses<T>(
    file: &str,
    source: &str,
    rule: &str,
    run: impl FnOnce() -> Result<T, CircuitError>,
) {
    let (at_file, at_line) = refused_at(run).unwrap_or_else(|| panic!("`{rule}` held"));
    assert!(at_file.ends_with(file), "refused in {at_file}, not {file}");
    assert_eq!(
        at_line,
        line_of(source, rule),
        "refused by another requirement than `{rule}`"
    );
}
