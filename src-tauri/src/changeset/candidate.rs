//! Disposable Clamp integration input, compiled only for tests. There is no
//! arbitrary path/command, UI action, commit, merge, or production runner.
use super::{fixture, *};
use serde_json::json;

pub(crate) const BASE: &str = "export const clamp = () => -1;";
const FILES: [(&str, &str); 2] = [
    ("consumer.ts", fixture::FAKE),
    ("service.ts", fixture::REAL),
];

pub(crate) struct Target<'a> {
    pub(crate) name: &'a str,
    pub(crate) identity: &'a str,
}

pub(crate) fn transfer(
    root: &Path,
    generation: u64,
    expected: &str,
    proof: &fixture::Conformance,
    target: Target<'_>,
) -> Result<String> {
    let _guard = lock_dev_operation();
    assert_session_generation(generation, "fixture transfer")?;
    check(
        assert_base_identity_current("fixture transfer")? == root,
        "fixture base moved",
    )?;
    check(
        proof.capture_id == expected,
        "fixture capture expectation changed",
    )?;
    let m = files::load(root, &proof.project_id)?;
    m.validate(&proof.project_id)?;
    let capture = || super::capture(root, &m, &proof.change_set_id);
    let current = capture()?;
    let o = &current.observation;
    check(
        current.id == expected && o.branches.len() == FILES.len(),
        "fixture sources changed",
    )?;
    check(
        o.suite_hash == digest(fixture::SUITE),
        "not the fixed fixture suite",
    )?;
    check(
        m.attempts
            .iter()
            .all(|a| a.worktree != target.name && a.target_identity != target.identity),
        "fixture target already belongs to an attempt",
    )?;

    let target_path = || files::bound_tree(root, target.name, target.identity, &o.source_commit);
    let path = target_path()?;
    files::check_changes(&path, &[])?;
    for (name, bytes) in [
        ("shared.test.ts", fixture::SUITE),
        ("contract.ts", fixture::SIGNATURE),
    ] {
        check(
            files::source(&path, name)? == bytes,
            "fixture target contract changed",
        )?;
    }
    let mut inputs = Vec::new();
    for (side, (file, recipe)) in o.branches.iter().zip(FILES) {
        check(
            side.diff_bytes > 0
                && side.observed_files.len() == 1
                && side.observed_files.get(file) == Some(&digest(recipe)),
            "fixture input not in the captured lease",
        )?;
        let source = files::bound_tree(
            root,
            &side.worktree,
            &side.target_identity,
            &o.source_commit,
        )?;
        let bytes = files::source(&source, file)?;
        check(bytes == recipe, "verified fixture source bytes changed")?;
        check(
            files::source(root, file)? == BASE && files::source(&path, file)? == BASE,
            "fixture preimage changed",
        )?;
        inputs.push((file, bytes));
    }
    check(
        capture()?.id == expected,
        "fixture sources changed before transfer",
    )?;
    for (file, bytes) in &inputs {
        check(target_path()? == path, "fixture target moved")?;
        files::write(&path, file, bytes, &digest(BASE))?;
    }
    // A failure leaves an incomplete, disposable fixture with no success
    // receipt. Never try to reset, roll back or reuse someone else's tree.
    check(
        target_path()? == path && capture()?.id == expected,
        "fixture source/target changed",
    )?;
    files::check_changes(&path, &FILES.map(|(file, _)| file.into()))?;
    for (name, bytes) in [
        ("shared.test.ts", fixture::SUITE),
        ("contract.ts", fixture::SIGNATURE),
    ] {
        check(
            files::source(&path, name)? == bytes,
            "fixture target contract changed",
        )?;
    }
    let mut copied = BTreeMap::new();
    for (file, bytes) in &inputs {
        check(
            files::source(&path, file)? == *bytes,
            "fixture postimage changed",
        )?;
        copied.insert(file, digest(bytes));
    }
    let record = json!({
        "schema": 1, "kind": "fixture-candidate-input-copy-only", "capturedBy": "host",
        "projectId": o.project_id, "changeSetId": o.change_set_id,
        "sourceCommit": o.source_commit, "baseHash": digest(BASE), "captureId": current.id,
        "conformanceReceiptId": proof.receipt_id, "target": target.name,
        "targetIdentity": target.identity, "files": copied, "stubRemovalVerified": false,
        "integrationVerified": false, "mergeEligible": false
    });
    persist(root, &super::bytes(&record)?)
}
