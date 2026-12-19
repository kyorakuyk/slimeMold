//! Native confirmation of one metadata-only inspection. The result is not a
//! ProjectControl decision, durable grant, or authority to allocate or merge.
use super::*;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

const PROMPT_LIMIT: Duration = Duration::from_secs(120);
const REOPEN_DELAY: Duration = Duration::from_secs(2);
static PROMPT_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static LAST_PROMPT: Mutex<Option<Instant>> = Mutex::new(None);

struct Prompt;
impl Prompt {
    fn acquire() -> Result<Self> {
        PROMPT_IN_FLIGHT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "M3: an integration inspection confirmation is already open".to_string())
    }
}
impl Drop for Prompt {
    fn drop(&mut self) {
        PROMPT_IN_FLIGHT.store(false, Ordering::Release);
    }
}

struct View {
    manifest: Manifest,
    target: target::Observation,
    stamp: String,
    summary: String,
}

fn capture(generation: u64, project: &str, revision: u64, id: &str) -> Result<View> {
    assert_session_generation(generation, "confirm integration target inspection")?;
    let root = assert_base_identity_current("confirm integration target inspection")?;
    let root_identity = stable_directory_identity(&root)?;
    check(valid(project), "M3: missing project")?;
    let m = files::load(&root, project)?;
    m.validate(project)?;
    check(
        m.revision == revision,
        "M3: manifest changed before inspection",
    )?;
    let c = m
        .contracts
        .iter()
        .find(|c| c.id == id && c.status == "active")
        .ok_or("M3: active contract required for confirmation")?;
    let target = target::inspect(&root, generation, &m, id)?;
    check(
        stable_directory_identity(&root)? == root_identity
            && digest(bytes(&files::load(&root, project)?)?) == digest(bytes(&m)?),
        "M3: project state changed during target observation",
    )?;
    let stamp = digest(bytes(&(
        generation,
        root.to_string_lossy(),
        root_identity.token(),
        digest(bytes(&m)?),
        digest(bytes(c)?),
        &target,
    ))?);
    let summary = format!(
        "只确认本次检查：验证一个已登记的集成工作区身份。不会创建工作区、读取源码、运行测试或合并。\n\n项目：{project:?}\n仓库：{:?}\n变更单：{} / r{}\n接口：{:?} @ {:?}\n工作区：{}\n基线提交：{}",
        root.to_string_lossy(), c.id, c.revision, c.need.file, c.need.version,
        target.worktree, target.source_commit
    );
    Ok(View {
        manifest: m,
        target,
        stamp,
        summary,
    })
}

// Only called from the production native dialog adapter, or with an injected
// answer by the Rust disposable fixture. No IPC field supplies the answer.
// Neither lock nor filesystem authority is held while a person decides.
pub(in crate::steward) fn confirm(
    generation: u64,
    project: &str,
    revision: u64,
    id: &str,
    native_answer: impl FnOnce(&str) -> bool,
) -> Result<Reply> {
    let _prompt = Prompt::acquire()?;
    let before = {
        let _lock = lock_dev_operation();
        capture(generation, project, revision, id)?
    };
    let started = Instant::now();
    {
        let mut last = LAST_PROMPT.lock().map_err(|e| e.to_string())?;
        check(
            last.is_none_or(|prev| started.saturating_duration_since(prev) >= REOPEN_DELAY),
            "M3: wait before repeating a native inspection prompt",
        )?;
        *last = Some(started);
    }
    if !native_answer(&before.summary) {
        return Err("M3: native inspection confirmation was declined or closed".into());
    }
    check(
        started.elapsed() < PROMPT_LIMIT,
        "M3: native inspection confirmation expired",
    )?;
    let _lock = lock_dev_operation();
    let mut after = capture(generation, project, revision, id)?;
    check(
        before.stamp == after.stamp,
        "M3: integration inspection scope changed after confirmation",
    )?;
    check(
        started.elapsed() < PROMPT_LIMIT,
        "M3: native inspection confirmation expired",
    )?;
    // Single consumption in the same call. The stamp is diagnostic only and
    // not stored or accepted as a token by any command.
    after.target.native_confirmation = Some(target::NativeInspectionConfirmation {
        purpose: "inspection-only",
        scope_digest: after.stamp,
    });
    Ok(Reply {
        manifest: after.manifest,
        head: after.target.source_commit.clone(),
        source: None,
        issues: vec![],
        capture: None,
        integration_target: Some(after.target),
    })
}
