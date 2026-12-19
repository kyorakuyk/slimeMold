//! M2 project host. Never accept a free-form path, shell command or snapshot
//! from an executor. Worktree admission remains the existing H4 authority.
use crate::{
    assert_base_identity_current, assert_session_generation,
    dev_state::lock_dev_operation,
    fs_guard::{path_compare_key, protected_relative_path},
    stable_directory_identity,
    worktree_authority::worker_root_path,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};
#[path = "../changeset/mod.rs"]
mod changeset;
mod files;
#[cfg(test)]
mod tests;
type Result<T> = std::result::Result<T, String>;
const POLICY: &str = "steward-file-lease/v1";
fn token() -> String {
    format!("{:032x}", rand::random::<u128>())
}
fn is_token(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
fn check(ok: bool, why: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(format!("M2: {why}"))
    }
}
fn valid(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 4096 && !s.contains('\0')
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Assignment {
    Human { user_id: String },
    Agent { profile_id: String },
    Assisted { user_id: String, profile_id: String },
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Steward {
    id: String,
    responsibility: String,
    assignment: Assignment,
    files: Vec<String>,
}
impl Steward {
    fn validate(&self) -> Result<()> {
        check(
            valid(&self.id)
                && self.id.len() <= 96
                && self.id.trim() == self.id
                && valid(&self.responsibility),
            "invalid steward identity",
        )?;
        let assigned = match &self.assignment {
            Assignment::Human { user_id } => valid(user_id),
            Assignment::Agent { profile_id } => valid(profile_id),
            Assignment::Assisted {
                user_id,
                profile_id,
            } => valid(user_id) && valid(profile_id),
        };
        check(
            assigned && !self.files.is_empty() && self.files.len() <= 128,
            "assignment and files required",
        )?;
        for f in &self.files {
            files::validate(f)?;
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InterfaceNeed {
    requester: String,
    owner: String,
    file: String,
    version: String,
    signature: String,
    invariants: String,
    conformance_test: String,
    compatibility: String,
    update_reason: String,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Contract {
    id: String,
    revision: u64,
    source_commit: String,
    need: InterfaceNeed,
    status: String,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ExecutionSnapshot {
    project_id: String,
    change_set_id: String,
    change_set_revision: u64,
    steward_id: String,
    ownership_version: u64,
    contract_versions: BTreeMap<String, String>,
    source_commit: String,
    context_digest: String,
    policy_version: String,
    task_execution_id: String,
    attempt_id: String,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    snapshot: ExecutionSnapshot,
    worktree: String,
    target_identity: String,
    leases: Vec<String>,
    status: String,
    read_files: BTreeSet<String>,
    written_files: BTreeMap<String, String>,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema: u32,
    project_id: String,
    revision: u64,
    ownership_version: u64,
    stewards: Vec<Steward>,
    contracts: Vec<Contract>,
    attempts: Vec<Attempt>,
}
impl Manifest {
    fn new(project: &str) -> Self {
        Self {
            schema: 1,
            project_id: project.into(),
            revision: 0,
            ownership_version: 0,
            stewards: vec![],
            contracts: vec![],
            attempts: vec![],
        }
    }
    fn owner(&self, id: &str) -> Result<&Steward> {
        self.stewards
            .iter()
            .find(|s| s.id == id)
            .ok_or_else(|| "M2: steward not found".into())
    }
    fn validate(&self, project: &str) -> Result<()> {
        check(
            self.schema == 1 && self.project_id == project,
            "wrong project or manifest schema",
        )?;
        let mut seen = BTreeSet::new();
        let mut ids = BTreeSet::new();
        for s in &self.stewards {
            s.validate()?;
            check(ids.insert(&s.id), "duplicate steward")?;
            for f in &s.files {
                check(seen.insert(f.to_lowercase()), "file already owned")?;
            }
        }
        let mut attempt_ids = BTreeSet::new();
        let mut tree_ids = BTreeSet::new();
        let mut active_files = BTreeSet::new();
        let mut contract_ids = BTreeSet::new();
        for c in &self.contracts {
            check(
                is_token(&c.id)
                    && contract_ids.insert(&c.id)
                    && crate::worktree_policy::is_full_object_id(&c.source_commit),
                "invalid or duplicated contract",
            )?;
        }
        for a in &self.attempts {
            let x = &a.snapshot;
            let c = self
                .contracts
                .iter()
                .find(|c| c.id == x.change_set_id)
                .ok_or("M2: missing parent contract")?;
            let side = if x.steward_id == c.need.requester {
                0
            } else {
                1
            };
            check(
                x.project_id == project
                    && is_token(&x.attempt_id)
                    && attempt_ids.insert(&x.attempt_id)
                    && a.worktree == format!("sm-v3-{}-{side}", c.id)
                    && tree_ids.insert(&a.worktree),
                "invalid or repeated attempt binding",
            )?;
            if a.status == "active" {
                for path in &a.leases {
                    check(
                        active_files.insert(path.to_lowercase()),
                        "conflicting active file lease",
                    )?;
                }
            }
        }
        Ok(())
    }
    fn validate_need(&self, n: &InterfaceNeed) -> Result<()> {
        let s = self.owner(&n.owner)?;
        self.owner(&n.requester)?;
        check(
            n.owner != n.requester && s.files.contains(&n.file),
            "request must target a different, legitimate owner",
        )?;
        check(
            [
                &n.version,
                &n.signature,
                &n.invariants,
                &n.compatibility,
                &n.update_reason,
            ]
            .into_iter()
            .all(|x| valid(x)),
            "contract fields required",
        )?;
        files::validate(&n.conformance_test)?;
        check(
            n.conformance_test.ends_with(".test.ts")
                && !self.stewards.iter().any(|s| {
                    s.files
                        .iter()
                        .any(|f| f.eq_ignore_ascii_case(&n.conformance_test))
                }),
            "conformance test must remain read-only",
        )
    }
    fn version(
        &self,
        c: &Contract,
        s: &Steward,
        attempt_id: String,
        task_execution_id: String,
    ) -> Result<ExecutionSnapshot> {
        Ok(ExecutionSnapshot {
            project_id: self.project_id.clone(),
            change_set_id: c.id.clone(),
            change_set_revision: c.revision,
            steward_id: s.id.clone(),
            ownership_version: self.ownership_version,
            contract_versions: BTreeMap::from([(c.need.file.clone(), c.need.version.clone())]),
            source_commit: c.source_commit.clone(),
            context_digest: digest(serde_json::to_vec(&(&c.need, s)).map_err(|e| e.to_string())?),
            policy_version: POLICY.into(),
            task_execution_id,
            attempt_id,
        })
    }
    fn fresh(&self, root: &Path, a: &Attempt) -> Result<PathBuf> {
        let x = &a.snapshot;
        check(a.status == "active", "lease no longer active")?;
        let c = self
            .contracts
            .iter()
            .find(|c| c.id == x.change_set_id && c.status == "active")
            .ok_or("M2: inactive contract")?;
        self.validate_need(&c.need)?;
        let s = self.owner(&x.steward_id)?;
        check(
            (s.id == c.need.owner || s.id == c.need.requester) && s.files == a.leases,
            "leases no longer valid",
        )?;
        let expected = self.version(c, s, x.attempt_id.clone(), x.task_execution_id.clone())?;
        check(
            serde_json::to_value(expected).ok() == serde_json::to_value(x).ok(),
            "stale execution snapshot",
        )?;
        files::check_base(root, self, c)?;
        let path = files::bound_tree(root, &a.worktree, &a.target_identity, &x.source_commit)?;
        files::check_changes(&path, &a.leases)?;
        Ok(path)
    }
    fn invalidate(&mut self, id: &str, reason: &str) {
        for a in self
            .attempts
            .iter_mut()
            .filter(|a| a.snapshot.change_set_id == id && a.status == "active")
        {
            a.status = reason.into();
        }
        for c in self.contracts.iter_mut().filter(|c| c.id == id) {
            c.status = reason.into();
        }
    }
}
#[derive(Deserialize, Debug)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Load,
    Register {
        steward: Steward,
    },
    Request {
        need: InterfaceNeed,
    },
    Bind {
        contract_id: String,
        trees: [String; 2],
    },
    Close {
        contract_id: String,
    },
    Read {
        attempt_id: String,
        file: String,
    },
    Write {
        attempt_id: String,
        file: String,
        expected_digest: String,
        content: String,
    },
    Capture {
        contract_id: String,
    },
    InspectIntegrationTarget {
        contract_id: String,
    },
    ConfirmIntegrationTargetInspection {
        contract_id: String,
    },
    Inspect,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Source {
    file: String,
    content: String,
    digest: String,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reply {
    manifest: Manifest,
    source: Option<Source>,
    head: String,
    issues: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture: Option<changeset::Capture>,
    #[serde(skip_serializing_if = "Option::is_none")]
    integration_target: Option<changeset::target::Observation>,
}

#[tauri::command]
pub(crate) async fn dev_steward(
    app: tauri::AppHandle,
    generation: u64,
    project_id: String,
    revision: u64,
    action: serde_json::Value,
) -> std::result::Result<Reply, String> {
    let cmd = serde_json::from_value(action).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Action::ConfirmIntegrationTargetInspection { contract_id } = cmd {
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
            return changeset::native_inspection::confirm(generation, &project_id, revision, &contract_id, |prompt| {
                app.dialog()
                    .message(prompt)
                    .title("确认集成工作区身份检查")
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::YesNo)
                    .blocking_show()
            });
        }
        dispatch(generation, &project_id, revision, cmd)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn dispatch(generation: u64, project: &str, revision: u64, action: Action) -> Result<Reply> {
    let _guard = lock_dev_operation();
    assert_session_generation(generation, "dev_steward")?;
    let root = assert_base_identity_current("dev_steward")?;
    check(valid(project), "missing project")?;
    let head = files::head(&root)?;
    let mut m = files::load(&root, project)?;
    m.validate(project)?;
    let mut source = None;
    let mut issues = vec![];
    let capture = None;
    if matches!(action, Action::Load) {
        return Ok(Reply {
            manifest: m,
            head,
            source,
            issues,
            capture,
            integration_target: None,
        });
    }
    // File commands are fenced by immutable attempt IDs + per-file CAS, not unrelated edits in another worktree.
    if !matches!(action, Action::Read { .. } | Action::Write { .. }) {
        check(
            m.revision == revision,
            "manifest changed; refresh before retrying",
        )?;
    }
    match action {
        Action::Load => unreachable!(),
        Action::Register { steward } => {
            steward.validate()?;
            check(
                !m.attempts.iter().any(|a| a.status == "active"),
                "close active leases before ownership edits",
            )?;
            for path in &steward.files {
                files::tracked(&root, path)?;
            }
            m.stewards.retain(|s| s.id != steward.id);
            m.stewards.push(steward);
            m.ownership_version = m
                .ownership_version
                .checked_add(1)
                .ok_or("M2: ownership version exhausted")?;
            for c in &mut m.contracts {
                if c.status == "requested" {
                    c.status = "stale".into();
                }
            }
        }
        Action::Request { need } => {
            m.validate_need(&need)?;
            check(
                !m.contracts
                    .iter()
                    .any(|c| c.need.file == need.file && c.need.version == need.version),
                "contract version already exists",
            )?;
            let c = Contract {
                id: token(),
                revision: 1,
                source_commit: head.clone(),
                need,
                status: "requested".into(),
            };
            files::check_base(&root, &m, &c)?;
            m.contracts.push(c);
        }
        Action::Bind { contract_id, trees } => {
            let c = m
                .contracts
                .iter()
                .find(|c| c.id == contract_id && c.status == "requested")
                .ok_or("M2: request not pending")?
                .clone();
            m.validate_need(&c.need)?;
            files::check_base(&root, &m, &c)?;
            for (i, id) in [&c.need.requester, &c.need.owner].into_iter().enumerate() {
                let s = m.owner(id)?;
                check(
                    trees[i] == format!("sm-v3-{}-{i}", c.id),
                    "worktree does not match contract and role",
                )?;
                check(
                    !m.attempts.iter().any(|a| {
                        a.worktree == trees[i]
                            || (a.status == "active"
                                && a.leases.iter().any(|f| s.files.contains(f)))
                    }),
                    "worktree or file lease already in use",
                )?;
                let tree = files::tree_path(&root, &trees[i])?;
                let identity = stable_directory_identity(&tree)?.token();
                let tree = files::bound_tree(&root, &trees[i], &identity, &head)?;
                files::check_changes(&tree, &[])?;
                let snapshot = m.version(&c, s, token(), token())?;
                m.attempts.push(Attempt {
                    snapshot,
                    worktree: trees[i].clone(),
                    target_identity: identity,
                    leases: s.files.clone(),
                    status: "active".into(),
                    read_files: BTreeSet::new(),
                    written_files: BTreeMap::new(),
                });
            }
            m.contracts
                .iter_mut()
                .find(|k| k.id == c.id)
                .unwrap()
                .status = "active".into();
        }
        Action::Close { contract_id } => {
            check(
                m.contracts.iter().any(|c| {
                    c.id == contract_id && matches!(c.status.as_str(), "active" | "requested")
                }),
                "contract not open",
            )?;
            m.invalidate(&contract_id, "closed");
        }
        Action::Capture { contract_id } => {
            let capture = Some(changeset::capture(&root, &m, &contract_id)?);
            return Ok(Reply {
                manifest: m,
                head,
                source,
                issues,
                capture,
                integration_target: None,
            });
        }
        Action::ConfirmIntegrationTargetInspection { .. } => {
            return Err("M3: native confirmation required".into());
        }
        Action::InspectIntegrationTarget { contract_id } => {
            let target = changeset::target::inspect(&root, generation, &m, &contract_id)?;
            return Ok(Reply {
                manifest: m, head, source, issues, capture,
                integration_target: Some(target),
            });
        }
        Action::Inspect => {
            for a in m.attempts.clone().iter().filter(|a| a.status == "active") {
                if m.contracts
                    .iter()
                    .any(|c| c.id == a.snapshot.change_set_id && c.status == "stale")
                {
                    continue;
                }
                if let Err(e) = m.fresh(&root, a) {
                    issues.push(format!("{}: {e}", a.snapshot.steward_id));
                    m.invalidate(&a.snapshot.change_set_id, "stale");
                }
            }
            if issues.is_empty() {
                return Ok(Reply {
                    manifest: m,
                    head,
                    source,
                    issues,
                    capture,
                    integration_target: None,
                });
            }
        }
        Action::Read {
            ref attempt_id,
            ref file,
        }
        | Action::Write {
            ref attempt_id,
            ref file,
            ..
        } => {
            let i = m
                .attempts
                .iter()
                .position(|a| a.snapshot.attempt_id == *attempt_id)
                .ok_or("M2: unknown attempt")?;
            let a = &m.attempts[i];
            check(a.leases.contains(file), "outside steward file lease")?;
            let path = match m.fresh(&root, a) {
                Ok(path) => path,
                Err(e) if a.status == "active" => {
                    let id = a.snapshot.change_set_id.clone();
                    m.invalidate(&id, "stale");
                    m.revision = m.revision.checked_add(1).ok_or("M2: revision exhausted")?;
                    files::save(&root, &m)?;
                    return Err(format!("{e}; stale: reload ownership"));
                }
                Err(e) => return Err(e),
            };
            let mut content = files::source(&path, file)?;
            let a = &mut m.attempts[i];
            if let Action::Write {
                expected_digest,
                content: ref next,
                ..
            } = &action
            {
                check(
                    &digest(&content) == expected_digest,
                    "file changed externally; reload before writing",
                )?;
                files::write(&path, file, next, expected_digest)?;
                content = next.clone();
                a.written_files.insert(file.clone(), digest(&content));
            }
            a.read_files.insert(file.clone());
            source = Some(Source {
                file: file.clone(),
                digest: digest(&content),
                content,
            });
        }
    }
    m.validate(project)?;
    m.revision = m.revision.checked_add(1).ok_or("M2: revision exhausted")?;
    files::save(&root, &m)?;
    Ok(Reply {
        manifest: m,
        head,
        source,
        issues,
        capture,
        integration_target: None,
    })
}

pub(crate) fn worktree_name_is_valid(name: &str) -> bool {
    name.strip_prefix("sm-v3-")
        .and_then(|s| s.rsplit_once('-'))
        .is_some_and(|(id, side)| is_token(id) && matches!(side, "0" | "1"))
}

pub(crate) fn reserved(root: &Path) -> bool {
    root.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| {
            let n = n.to_ascii_lowercase();
            worktree_name_is_valid(&n) || changeset::target::name_is_valid(&n)
        })
}
