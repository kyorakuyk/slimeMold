//! Metadata-only observation of one contract's reserved integration target.
//! No allocation, approval, source read, CAS token, or transfer is performed.
use super::*;

pub(in crate::steward) fn name_is_valid(name: &str) -> bool {
    name.strip_prefix("sm-v3-")
        .and_then(|rest| rest.strip_suffix("-i"))
        .is_some_and(is_token)
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(in crate::steward) struct Observation {
    pub(in crate::steward) project_id: String,
    pub(in crate::steward) change_set_id: String,
    pub(in crate::steward) change_set_revision: u64,
    pub(in crate::steward) source_commit: String,
    pub(in crate::steward) worktree: String,
    pub(in crate::steward) target_identity: String,
    pub(in crate::steward) status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(in crate::steward) native_confirmation: Option<NativeInspectionConfirmation>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(in crate::steward) struct NativeInspectionConfirmation {
    pub(in crate::steward) purpose: &'static str,
    pub(in crate::steward) scope_digest: String,
}

pub(in crate::steward) fn inspect(
    root: &Path,
    generation: u64,
    m: &Manifest,
    id: &str,
) -> Result<Observation> {
    let c = m
        .contracts
        .iter()
        .find(|c| c.id == id && is_token(id) && c.status == "active")
        .ok_or("M3: active contract required for integration target inspection")?;
    check(
        files::head(root)? == c.source_commit,
        "M3: integration target base changed",
    )?;
    let worktree = format!("sm-v3-{id}-i");
    let branch = format!("worker/{worktree}");
    let path = files::tree_path(root, &worktree)?;
    let path_key = path_compare_key(&path.to_string_lossy());
    let target_identity = {
        let s = crate::DEV_STATE.lock().map_err(|e| e.to_string())?;
        let mut registrations = s.registrations.iter().filter(|r| {
            r.generation == generation
                && r.branch == branch
                && path_compare_key(&r.path) == path_key
        });
        let r = registrations
            .next()
            .ok_or("M3: integration target not registered in this host session")?;
        check(
            registrations.next().is_none(),
            "M3: ambiguous integration target",
        )?;
        r.identity.token()
    };
    check(
        m.attempts
            .iter()
            .all(|a| a.worktree != worktree && a.target_identity != target_identity),
        "M3: integration target is already a Steward worktree",
    )?;
    check(
        files::bound_tree(root, &worktree, &target_identity, &c.source_commit)? == path,
        "M3: integration target changed",
    )?;
    crate::worktree_authority::verify_exact_worktree_head(root, &path, &branch, &c.source_commit)?;
    check(
        stable_directory_identity(&path)?.token() == target_identity,
        "M3: integration target moved during readback",
    )?;
    assert_session_generation(generation, "inspect integration target")?;
    check(
        files::head(root)? == c.source_commit,
        "M3: integration target base changed",
    )?;
    Ok(Observation {
        project_id: m.project_id.clone(),
        change_set_id: c.id.clone(),
        change_set_revision: c.revision,
        source_commit: c.source_commit.clone(),
        worktree,
        target_identity,
        status: "identity-only",
        native_confirmation: None,
    })
}
