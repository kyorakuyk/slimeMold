//! Inert native approval state model. Compiled for tests only until the host
//! has a durable ProjectControl approval reader and a purpose-bound dialog.
//! No path is opened, no command is run, and no writable capability is issued.
use super::*;
use std::time::{Duration, Instant};
#[path = "allocate_fixture.rs"]
pub(in crate::steward) mod allocate_fixture;

const PROMPT_TTL: Duration = Duration::from_secs(120);
const GRANT_TTL: Duration = Duration::from_secs(15);
const CAPACITY: usize = 32;

#[derive(Clone, Debug, Eq, PartialEq)]
enum WorkerRoot {
    Absent,
    Present(String), // host-observed directory identity, not a path
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Binding {
    project_id: String,
    canonical_root: String,
    root_identity: String,
    generation: u64,
    ownership_version: u64,
    manifest_revision: u64,
    change_set_id: String,
    contract_revision: u64,
    contract_digest: String,
    source_commit: String,
    scope_decision_id: String,
    scope_decision_digest: String,
    worker_root: WorkerRoot,
    target_name: String,
    target_branch: String,
    target_absent: bool,
    branch_absent: bool,
}

impl Binding {
    fn valid(&self) -> bool {
        let derived = format!("sm-v3-{}-i", self.change_set_id);
        is_token(&self.change_set_id)
            && crate::worktree_policy::is_full_object_id(&self.source_commit)
            && [
                &self.project_id,
                &self.canonical_root,
                &self.root_identity,
                &self.scope_decision_id,
            ]
            .into_iter()
            .all(|s| valid(s))
            && [&self.contract_digest, &self.scope_decision_digest]
                .into_iter()
                .all(|d| {
                    d.len() == 64
                        && d.bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                })
            && match &self.worker_root {
                WorkerRoot::Absent => true,
                WorkerRoot::Present(identity) => valid(identity),
            }
            && self.generation > 0
            && self.ownership_version > 0
            && self.manifest_revision > 0
            && self.contract_revision > 0
            && self.target_name == derived
            && self.target_branch == format!("worker/{derived}")
            && self.target_absent
            && self.branch_absent
    }

    fn same_slot(&self, other: &Self) -> bool {
        self.canonical_root == other.canonical_root && self.target_name == other.target_name
    }
}

// Not serializable, restored, or accepted from the renderer. The live host
// will observe an answer directly from a native confirmation dialog.
enum NativeAnswer {
    Approved,
    Denied,
    Canceled,
}

#[derive(Debug, PartialEq, Eq)]
enum Failure {
    Invalid,
    Duplicate,
    Exhausted,
    Unknown,
    Expired,
    Drift,
    Denied,
    Canceled,
}

struct Timed {
    binding: Binding,
    started: Instant,
    ends: Instant,
}

impl Timed {
    fn new(binding: Binding, now: Instant, ttl: Duration) -> std::result::Result<Self, Failure> {
        let ends = now.checked_add(ttl).ok_or(Failure::Invalid)?;
        Ok(Self {
            binding,
            started: now,
            ends,
        })
    }

    fn active(&self, now: Instant) -> bool {
        self.started <= now && now < self.ends
    }
}

#[derive(Default)]
struct Ledger {
    pending: BTreeMap<String, Timed>,
    issued: BTreeMap<String, Timed>,
}

type Outcome<T> = std::result::Result<T, Failure>;

impl Ledger {
    fn fresh_id(&self) -> Outcome<String> {
        for _ in 0..4 {
            let id = token();
            if !self.pending.contains_key(&id) && !self.issued.contains_key(&id) {
                return Ok(id);
            }
        }
        Err(Failure::Exhausted)
    }

    fn begin_prompt(&mut self, binding: Binding, now: Instant) -> Outcome<String> {
        if !binding.valid() {
            return Err(Failure::Invalid);
        }
        self.pending.retain(|_, pending| pending.active(now));
        self.issued.retain(|_, grant| grant.active(now));
        if self
            .pending
            .values()
            .chain(self.issued.values())
            .any(|x| x.binding.same_slot(&binding))
        {
            return Err(Failure::Duplicate);
        }
        if self.pending.len() + self.issued.len() >= CAPACITY {
            return Err(Failure::Exhausted);
        }
        let id = self.fresh_id()?;
        self.pending
            .insert(id.clone(), Timed::new(binding, now, PROMPT_TTL)?);
        Ok(id)
    }

    fn answer_prompt(
        &mut self,
        id: &str,
        answer: NativeAnswer,
        observed: &Binding,
        now: Instant,
    ) -> Outcome<String> {
        let challenge = self.pending.remove(id).ok_or(Failure::Unknown)?;
        match answer {
            NativeAnswer::Denied => return Err(Failure::Denied),
            NativeAnswer::Canceled => return Err(Failure::Canceled),
            NativeAnswer::Approved => {}
        }
        if !challenge.active(now) {
            return Err(Failure::Expired);
        }
        if observed != &challenge.binding {
            return Err(Failure::Drift);
        }
        let grant = self.fresh_id()?;
        if grant == id {
            return Err(Failure::Exhausted);
        }
        self.issued.insert(
            grant.clone(),
            Timed::new(challenge.binding, now, GRANT_TTL)?,
        );
        Ok(grant)
    }

    // A live caller must hold the same operation lock across the last fresh
    // authoritative observation, consumption, and any eventual side effect.
    // The inert model returns no path, key or worktree mutation capability.
    fn consume(&mut self, id: &str, observed: &Binding, now: Instant) -> Outcome<()> {
        let grant = self.issued.remove(id).ok_or(Failure::Unknown)?;
        if !grant.active(now) {
            return Err(Failure::Expired);
        }
        if observed != &grant.binding {
            return Err(Failure::Drift);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> Binding {
        let change_set_id = "1".repeat(32);
        let target_name = format!("sm-v3-{change_set_id}-i");
        Binding {
            project_id: "synthetic-clamp".into(),
            canonical_root: "/disposable/clamp".into(),
            root_identity: "root-identity".into(),
            generation: 1,
            ownership_version: 2,
            manifest_revision: 3,
            change_set_id,
            contract_revision: 4,
            contract_digest: "2".repeat(64),
            source_commit: "3".repeat(40),
            scope_decision_id: "explicit-human-scope".into(),
            scope_decision_digest: "4".repeat(64),
            worker_root: WorkerRoot::Present("worker-root".into()),
            target_branch: format!("worker/{target_name}"),
            target_name,
            target_absent: true,
            branch_absent: true,
        }
    }

    fn approved(ledger: &mut Ledger, scope: &Binding, now: Instant) -> String {
        let prompt = ledger.begin_prompt(scope.clone(), now).unwrap();
        ledger
            .answer_prompt(&prompt, NativeAnswer::Approved, scope, now)
            .unwrap()
    }

    #[test]
    fn duplicates_and_replay_are_rejected() {
        let mut ledger = Ledger::default();
        let now = Instant::now();
        let s = scope();
        let prompt = ledger.begin_prompt(s.clone(), now).unwrap();
        assert_eq!(ledger.begin_prompt(s.clone(), now), Err(Failure::Duplicate));
        assert_eq!(ledger.consume(&prompt, &s, now), Err(Failure::Unknown));
        let grant = ledger
            .answer_prompt(&prompt, NativeAnswer::Approved, &s, now)
            .unwrap();
        assert_ne!(grant, prompt);
        assert_eq!(ledger.begin_prompt(s.clone(), now), Err(Failure::Duplicate));
        assert_eq!(
            ledger.answer_prompt(&prompt, NativeAnswer::Approved, &s, now),
            Err(Failure::Unknown)
        );
        assert_eq!(ledger.consume(&grant, &s, now), Ok(()));
        assert_eq!(ledger.consume(&grant, &s, now), Err(Failure::Unknown));
    }

    #[test]
    fn dismissed_modal_never_yields_a_grant() {
        let mut ledger = Ledger::default();
        let now = Instant::now();
        let s = scope();
        for (answer, reason) in [
            (NativeAnswer::Denied, Failure::Denied),
            (NativeAnswer::Canceled, Failure::Canceled),
        ] {
            let prompt = ledger.begin_prompt(s.clone(), now).unwrap();
            assert_eq!(ledger.answer_prompt(&prompt, answer, &s, now), Err(reason));
            assert_eq!(
                ledger.answer_prompt(&prompt, NativeAnswer::Approved, &s, now),
                Err(Failure::Unknown)
            );
            assert_eq!(ledger.consume(&prompt, &s, now), Err(Failure::Unknown));
            assert!(ledger.issued.is_empty());
        }
    }

    #[test]
    fn expires_at_boundary_without_extending_on_replay() {
        let mut ledger = Ledger::default();
        let now = Instant::now();
        let s = scope();
        let prompt = ledger.begin_prompt(s.clone(), now).unwrap();
        assert_eq!(
            ledger.answer_prompt(&prompt, NativeAnswer::Approved, &s, now + PROMPT_TTL),
            Err(Failure::Expired)
        );
        let grant = approved(&mut ledger, &s, now);
        assert_eq!(
            ledger.consume(&grant, &s, now + GRANT_TTL),
            Err(Failure::Expired)
        );
        assert_eq!(ledger.consume(&grant, &s, now), Err(Failure::Unknown));
    }

    #[test]
    fn every_authority_change_invalidates_prompt_and_consumes_grant() {
        type Change = fn(&mut Binding);
        let changes: &[(&str, Change)] = &[
            ("head", |s| s.source_commit = "a".repeat(40)),
            ("manifest", |s| s.manifest_revision += 1),
            ("ownership", |s| s.ownership_version += 1),
            ("contract version", |s| s.contract_revision += 1),
            ("contract checksum", |s| s.contract_digest = "b".repeat(64)),
            ("root path", |s| s.canonical_root.push('x')),
            ("root identity", |s| s.root_identity.push('x')),
            ("project", |s| s.project_id.push('x')),
            ("generation", |s| s.generation += 1),
            ("decision", |s| s.scope_decision_id.push('x')),
            ("decision digest", |s| {
                s.scope_decision_digest = "c".repeat(64)
            }),
            ("worker parent disappeared", |s| {
                s.worker_root = WorkerRoot::Absent
            }),
            ("worker parent changed", |s| {
                s.worker_root = WorkerRoot::Present("new-parent".into())
            }),
            ("target appeared", |s| s.target_absent = false),
            ("branch appeared", |s| s.branch_absent = false),
        ];
        for &(label, change) in changes {
            let mut ledger = Ledger::default();
            let now = Instant::now();
            let before = scope();
            let mut after = before.clone();
            change(&mut after);
            let prompt = ledger.begin_prompt(before.clone(), now).unwrap();
            assert_eq!(
                ledger.answer_prompt(&prompt, NativeAnswer::Approved, &after, now),
                Err(Failure::Drift),
                "{label}"
            );
            assert_eq!(
                ledger.answer_prompt(&prompt, NativeAnswer::Approved, &before, now),
                Err(Failure::Unknown),
                "{label}"
            );
            let grant = approved(&mut ledger, &before, now);
            assert_eq!(
                ledger.consume(&grant, &after, now),
                Err(Failure::Drift),
                "{label}"
            );
            assert_eq!(
                ledger.consume(&grant, &before, now),
                Err(Failure::Unknown),
                "{label}"
            );
        }
    }

    #[test]
    fn does_not_restore_prompts_or_grants_on_restart() {
        let mut ledger = Ledger::default();
        let now = Instant::now();
        let s = scope();
        let grant = approved(&mut ledger, &s, now);
        let mut other = s.clone();
        other.canonical_root = "/disposable/other".into();
        let prompt = ledger.begin_prompt(other.clone(), now).unwrap();
        drop(ledger);
        let mut restarted = Ledger::default();
        assert_eq!(restarted.consume(&grant, &s, now), Err(Failure::Unknown));
        assert_eq!(
            restarted.answer_prompt(&prompt, NativeAnswer::Approved, &other, now),
            Err(Failure::Unknown)
        );
        let new = approved(&mut restarted, &s, now);
        assert_ne!(new, grant);
        assert_eq!(restarted.consume(&new, &s, now), Ok(()));
    }

    #[test]
    fn rejects_free_form_targets_and_an_occupied_slot_before_prompt() {
        let mut ledger = Ledger::default();
        let now = Instant::now();
        let mut s = scope();
        s.target_name = "../another-project".into();
        assert_eq!(ledger.begin_prompt(s, now), Err(Failure::Invalid));
        let mut s = scope();
        s.target_branch = "main".into();
        assert_eq!(ledger.begin_prompt(s, now), Err(Failure::Invalid));
        let mut s = scope();
        s.branch_absent = false;
        assert_eq!(ledger.begin_prompt(s, now), Err(Failure::Invalid));
        assert!(ledger.pending.is_empty());
    }
}
