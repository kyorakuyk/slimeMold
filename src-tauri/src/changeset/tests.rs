use super::*;

#[test]
fn capture_rejects_user_arguments_and_outsize_receipts() {
    for key in [
        "command",
        "path",
        "sourceCommit",
        "exitCode",
        "worktree",
        "snapshot",
    ] {
        let action =
            serde_json::json!({ "kind": "capture", "contractId": "id", (key): "not allowed" });
        assert!(serde_json::from_value::<Action>(action).is_err());
    }
    let payload = vec![b'x'; MAX_RECEIPT + 1];
    let error = persist(Path::new("not-a-project"), &payload).unwrap_err();
    assert!(error.contains("capacity"));
}

#[cfg(unix)]
#[test]
fn persist_refuses_redirected_metadata_and_receipt() {
    use std::os::unix::fs::symlink;
    let base = std::env::temp_dir().join(format!("sm-m3-{}", token()));
    let project = base.join("project");
    let outside = base.join("outside");
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let project = project.canonicalize().unwrap();
    let metadata = project.join(".slimemold");
    symlink(&outside, &metadata).unwrap();
    assert!(persist(&project, b"{}").is_err());
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    fs::remove_file(&metadata).unwrap();
    fs::create_dir(&metadata).unwrap();
    let file = outside.join("note");
    fs::write(&file, "keep").unwrap();
    let name = format!("changeset-{}.json", digest("{}"));
    symlink(&file, metadata.join(name)).unwrap();
    assert!(persist(&project, b"{}").is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), "keep");
    fs::remove_dir_all(base).unwrap();
}
