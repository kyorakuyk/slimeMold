//! Test-only metadata allocation for a wholly owned disposable fixture.
//! No checkout/materialization, shell, cleanup of partial worktrees, or
//! production approval endpoint. The parent cannot be swapped in this fixture;
//! current Unix H4 path checking does not provide that production guarantee.
use super::*;
use crate::{
    execution::dev_exec::{dev_sanitized_env, run_with_timeout},
    worktree_authority::{
        record_pending_worktree_add, register_worktree_locked, worktree_add_target_is_safe,
    },
};
use std::{ffi::OsString, process::Command};

pub(in crate::steward) struct FixtureAllocation<'a> {
    pub root: &'a Path,
    pub hooks_disabled: &'a Path,
    pub generation: u64,
    pub project: &'a str,
    pub manifest_revision: u64,
    pub contract_id: &'a str,
}

pub(in crate::steward) struct Grant {
    ledger: Ledger,
    id: String,
}

fn absent(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

impl FixtureAllocation<'_> {
    fn git(&self, args: &[&str]) -> Result<(i32, String)> {
        #[cfg(windows)]
        let program = crate::execution::dev_exec::resolve_dev_program("git");
        #[cfg(not(windows))]
        let program = ["/usr/local/bin/git", "/usr/bin/git"]
            .into_iter()
            .map(PathBuf::from)
            .find(|path| path.is_file())
            .ok_or("fixture requires a system Git executable")?;
        let exe = program.canonicalize().map_err(|e| e.to_string())?;
        check(exe.is_file(), "fixture Git executable missing")?;
        #[cfg(windows)]
        check(
            exe.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("exe")),
            "fixture requires native Git, not a shell wrapper",
        )?;
        check(
            self.hooks_disabled
                .canonicalize()
                .map_err(|e| e.to_string())?
                == self.hooks_disabled
                && self.hooks_disabled.parent() == self.root.parent()
                && fs::read_dir(self.hooks_disabled)
                    .map_err(|e| e.to_string())?
                    .next()
                    .is_none(),
            "private empty fixture hook directory required",
        )?;
        let mut hook = OsString::from("core.hooksPath=");
        hook.push(self.hooks_disabled.as_os_str());
        let mut cmd = Command::new(exe);
        cmd.current_dir(self.root)
            .env_clear()
            .envs(dev_sanitized_env())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args(["--no-pager", "-c"])
            .arg(hook)
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "submodule.recurse=false",
                "-c",
                "maintenance.auto=false",
                "-c",
                "gc.auto=0",
                "-c",
                "protocol.allow=never",
            ])
            .args(args);
        let result = run_with_timeout(&mut cmd, Duration::from_secs(5))?;
        check(
            result.stdout.len() < crate::dev_process::DEV_OUTPUT_CAP,
            "fixture Git output limit",
        )?;
        Ok((result.code, result.stdout))
    }

    // Caller holds the dev operation lock. Only fixed local Git metadata
    // commands run; no Git status, test dispatch, or source-file reads.
    fn observe(&self) -> Result<Binding> {
        assert_session_generation(self.generation, "fixture candidate allocation")?;
        check(
            assert_base_identity_current("fixture candidate allocation")? == self.root,
            "fixture root changed",
        )?;
        let m = files::load(self.root, self.project)?;
        m.validate(self.project)?;
        check(
            m.revision == self.manifest_revision,
            "fixture manifest changed",
        )?;
        let c = m
            .contracts
            .iter()
            .find(|c| c.id == self.contract_id && c.status == "active")
            .ok_or("fixture active contract missing")?;
        let target_name = format!("sm-v3-{}-i", c.id);
        let root = worker_root_path(self.root);
        check(
            root.canonicalize().map_err(|e| e.to_string())? == root,
            "fixture worker root changed",
        )?;
        let target_branch = format!("worker/{target_name}");
        let (head_status, head) = self.git(&["rev-parse", "--verify", "HEAD^{commit}"])?;
        let (ref_status, _) = self.git(&[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{target_branch}"),
        ])?;
        check(
            head_status == 0 && head.trim() == c.source_commit,
            "fixture baseline changed",
        )?;
        check(
            ref_status == 1 && absent(&root.join(&target_name)),
            "fixture target or branch not proven absent",
        )?;
        Ok(Binding {
            project_id: m.project_id.clone(),
            canonical_root: self.root.to_string_lossy().into(),
            root_identity: stable_directory_identity(self.root)?.token(),
            generation: self.generation,
            ownership_version: m.ownership_version,
            manifest_revision: m.revision,
            change_set_id: c.id.clone(),
            contract_revision: c.revision,
            contract_digest: digest(bytes(c)?),
            source_commit: c.source_commit.clone(),
            scope_decision_id: "fixture-allocation-only".into(),
            scope_decision_digest: digest(bytes(&m)?),
            worker_root: WorkerRoot::Present(stable_directory_identity(&root)?.token()),
            target_name,
            target_branch,
            target_absent: true,
            branch_absent: true,
        })
    }

    pub fn approve_fixture_only(
        &self,
        simulated_creation_answer: impl FnOnce() -> bool,
    ) -> Result<Grant> {
        let observed = || {
            let _lock = lock_dev_operation();
            self.observe()
        };
        let mut ledger = Ledger::default();
        let prompt = ledger
            .begin_prompt(observed()?, Instant::now())
            .map_err(|e| format!("{e:?}"))?;
        let answer = if simulated_creation_answer() {
            NativeAnswer::Approved
        } else {
            NativeAnswer::Denied
        };
        let id = ledger
            .answer_prompt(&prompt, answer, &observed()?, Instant::now())
            .map_err(|e| format!("{e:?}"))?;
        Ok(Grant { ledger, id })
    }

    pub fn reserve_metadata(&self, grant: &mut Grant) -> Result<(String, String)> {
        let lock = lock_dev_operation();
        let (binding, identity) = {
            let binding = self.observe().map_err(|e| {
                grant.ledger.issued.remove(&grant.id);
                e
            })?;
            grant
                .ledger
                .consume(&grant.id, &binding, Instant::now())
                .map_err(|e| format!("{e:?}"))?;
            let root = worker_root_path(self.root);
            let target = root.join(&binding.target_name);
            let path = target
                .to_str()
                .ok_or("fixture path cannot be represented")?
                .to_string();
            let _root_guard =
                worktree_add_target_is_safe(self.root, &path, &binding.target_branch)?;
            check(
                binding.worker_root
                    == WorkerRoot::Present(stable_directory_identity(&root)?.token())
                    && absent(&target)
                    && self.observe()? == binding,
                "fixture allocation scope changed before spawn",
            )?;
            // An explicit commit, never a moving ref or path from IPC, and
            // no-checkout: no content hydration, hooks, filters, or index use.
            let (code, _) = self.git(&[
                "worktree",
                "add",
                "--no-checkout",
                "-q",
                "-b",
                &binding.target_branch,
                &path,
                &binding.source_commit,
            ])?;
            check(
                code == 0,
                "fixture allocation failed; do not reuse a partial target",
            )?;
            check(
                root.canonicalize().map_err(|e| e.to_string())? == root
                    && binding.worker_root
                        == WorkerRoot::Present(stable_directory_identity(&root)?.token())
                    && target.canonicalize().map_err(|e| e.to_string())? == target,
                "fixture parent or target changed; keep for inspection",
            )?;
            let entries = fs::read_dir(&target)
                .map_err(|e| e.to_string())?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            check(
                entries.len() == 1 && entries[0].file_name() == ".git",
                "fixture worktree hydrated unexpectedly",
            )?;
            record_pending_worktree_add(self.root, &path, &binding.target_branch);
            let identity = register_worktree_locked(&lock, path, self.generation)?;
            (binding, identity)
        };
        {
            assert_session_generation(self.generation, "register fixture allocation")?;
            check(
                assert_base_identity_current("register fixture allocation")? == self.root
                    && stable_directory_identity(self.root)?.token() == binding.root_identity,
                "fixture base changed during registration",
            )?;
            let m = files::load(self.root, self.project)?;
            check(
                digest(bytes(&m)?) == binding.scope_decision_digest,
                "fixture manifest drifted",
            )?;
            let observed = target::inspect(self.root, self.generation, &m, self.contract_id)?;
            check(
                observed.target_identity == identity
                    && observed.source_commit == binding.source_commit,
                "fixture registration readback mismatch",
            )?;
        }
        Ok((binding.target_name, identity))
    }
}
