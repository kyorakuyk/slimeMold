//! M3 branch-diff receipts. No shell, user-selected executable, revision,
//! filesystem root or success claim crosses the IPC. These are point-in-time
//! observations, not a merge grant, test result or authenticity signature.
use super::*;
use crate::file_authority::{read_dev_file_bound, stable_file_identity};
use std::io::Write;
pub(super) mod native_inspection;
pub(super) mod target;
#[cfg(test)]
pub(super) mod allocation_approval;

#[cfg(test)]
pub(super) mod fixture;
#[cfg(test)]
pub(super) mod candidate;
#[cfg(test)]
mod tests;

const MAX_RECEIPT: usize = 512 * 1024;
const MAX_DIFF: usize = 4 * 1024 * 1024;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct Capture {
    pub(super) id: String,
    pub(super) observation: Observation,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct Observation {
    schema: u32,
    project_id: String,
    change_set_id: String,
    change_set_revision: u64,
    source_commit: String,
    contract_digest: String,
    suite_hash: String,
    captured_by: &'static str,
    pub(super) branches: Vec<ObservationBranch>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct ObservationBranch {
    snapshot: ExecutionSnapshot,
    worktree: String,
    target_identity: String,
    observed_files: BTreeMap<String, String>,
    command: &'static str,
    exit_code: i32,
    pub(super) diff_hash: String,
    pub(super) diff_bytes: usize,
}

fn scoped_diff(path: &Path, a: &Attempt) -> Result<String> {
    let mut argv = vec![
        "diff",
        "--binary",
        "--full-index",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
        "--no-relative",
        "HEAD",
        "--",
    ];
    argv.extend(a.leases.iter().map(String::as_str));
    let patch = files::git(path, &argv)?;
    check(patch.len() <= MAX_DIFF, "branch diff exceeds capture limit")?;
    Ok(patch)
}

fn observe(root: &Path, m: &Manifest, c: &Contract) -> Result<Observation> {
    let suite = &c.need.conformance_test;
    let suite_hash = digest(files::source(root, suite)?);
    let mut branches = Vec::new();
    for owner in [&c.need.requester, &c.need.owner] {
        let a = m
            .attempts
            .iter()
            .find(|a| {
                a.status == "active"
                    && a.snapshot.change_set_id == c.id
                    && &a.snapshot.steward_id == owner
            })
            .ok_or("M3: missing active branch")?;
        let path = m.fresh(root, a)?;
        check(
            digest(files::source(&path, suite)?) == suite_hash,
            "contract suite drifted",
        )?;
        let mut observed_files = BTreeMap::new();
        for file in &a.leases {
            let hash = digest(files::source(&path, file)?);
            // Explicitly reject unrecorded IDE edits inside leased files too.
            let expected = match a.written_files.get(file) {
                Some(h) => h.clone(),
                None => digest(files::source(root, file)?),
            };
            check(
                hash == expected,
                "leased file changed outside recorded writes",
            )?;
            observed_files.insert(file.clone(), hash);
        }
        let patch = scoped_diff(&path, a)?;
        branches.push(ObservationBranch {
            snapshot: a.snapshot.clone(), worktree: a.worktree.clone(),
            target_identity: a.target_identity.clone(), observed_files,
            command: "git diff --binary --full-index --no-ext-diff --no-textconv --no-renames --no-color --no-relative HEAD --",
            exit_code: 0, diff_hash: digest(&patch), diff_bytes: patch.len(),
        });
    }
    Ok(Observation {
        schema: 1,
        project_id: m.project_id.clone(),
        change_set_id: c.id.clone(),
        change_set_revision: c.revision,
        source_commit: c.source_commit.clone(),
        contract_digest: digest(bytes(c)?),
        suite_hash,
        captured_by: "host",
        branches,
    })
}

fn bytes(value: &impl Serialize) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|e| e.to_string())
}

// Store only fingerprints and execution lineage outside both worktrees. A
// repeated capture is a read-back of the same bytes, never a blind overwrite.
fn persist(root: &Path, content: &[u8]) -> Result<String> {
    check(content.len() <= MAX_RECEIPT, "receipt capacity exceeded")?;
    let id = digest(content);
    let name = format!("changeset-{id}.json");
    let folder = files::dir(root)?;
    let identity = stable_directory_identity(&folder)?;
    let _guard = crate::worktree_authority::hold_worktree_add_root(&folder)?;
    check(
        stable_directory_identity(&files::dir(root)?)? == identity,
        "metadata moved",
    )?;
    let path = folder.join(&name);
    let parent_id = stable_file_identity(&folder)?;
    if !path.try_exists().map_err(|e| e.to_string())? {
        #[cfg(unix)]
        let mut file = crate::file_authority::open_unix_file_relative(
            &path,
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
            0o600,
            Some(&parent_id),
            None,
        )?;
        #[cfg(not(unix))]
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        file.write_all(content)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
    }
    let path = files::checked(&folder, &name)?;
    let stored = read_dev_file_bound(&path, &stable_file_identity(&path)?, &parent_id)?;
    check(
        stable_directory_identity(&files::dir(root)?)? == identity && stored.as_bytes() == content,
        "stored receipt mismatch",
    )?;
    Ok(id)
}

pub(super) fn capture(root: &Path, m: &Manifest, id: &str) -> Result<Capture> {
    let c = m
        .contracts
        .iter()
        .find(|c| c.id == id && c.status == "active")
        .ok_or("M3: active contract required")?;
    m.validate_need(&c.need)?;
    let observation = observe(root, m, c)?;
    let data = bytes(&observation)?;
    check(
        bytes(&observe(root, m, c)?)? == data,
        "worktrees changed during capture",
    )?;
    check(
        bytes(&files::load(root, &m.project_id)?)? == bytes(m)?
            && assert_base_identity_current("capture")? == root,
        "project changed during capture",
    )?;
    let id = persist(root, &data)?;
    Ok(Capture { id, observation })
}
