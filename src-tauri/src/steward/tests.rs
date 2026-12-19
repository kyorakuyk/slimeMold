use super::*;
use crate::{
    dev_clear_session, dev_exec, dev_init_session, dev_register_worktree, dev_restore_worktree,
    dev_sanitized_env, dev_write_file, lock_dev_state_tests, resolve_dev_program,
};
use std::process::Command;
struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn git(root: &Path, args: &[&str]) {
    let o = Command::new(resolve_dev_program("git"))
        .current_dir(root)
        .args(args)
        .env_clear()
        .envs(dev_sanitized_env())
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
}
fn person(id: &str, file: &str) -> Steward {
    let assignment = if id == "ui" {
        Assignment::Human {
            user_id: "me".into(),
        }
    } else {
        Assignment::Assisted {
            user_id: "me".into(),
            profile_id: "model".into(),
        }
    };
    Steward {
        id: id.into(),
        assignment,
        files: vec![file.into()],
        responsibility: format!("maintain {id}"),
    }
}
fn need() -> InterfaceNeed {
    InterfaceNeed {
        requester: "ui".into(),
        owner: "api".into(),
        file: "service.ts".into(),
        version: "1".into(),
        signature: "(x:number)=>number".into(),
        invariants: "Nonnegative, zero for negative values".into(),
        conformance_test: "shared.test.ts".into(),
        update_reason: "Add clamp".into(),
        compatibility: "additive".into(),
    }
}
fn tree(root: &Path, g: u64, name: &str) -> PathBuf {
    let dest = worker_root_path(root).join(name);
    let dest_str = dest.to_string_lossy().to_string();
    let added = dev_exec(
        [
            "git",
            "worktree",
            "add",
            "-q",
            &dest_str,
            "-b",
            &format!("worker/{name}"),
            "HEAD",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
        root.to_string_lossy().into(),
        g,
    )
    .unwrap();
    assert_eq!(added.code, 0, "{}", added.stderr);
    dev_register_worktree(dest_str, g).unwrap();
    dest
}

#[test]
fn rejects_unsafe_and_protected_ownership() {
    for f in [
        "../a",
        "x/../a",
        "/a",
        "x\\a",
        "C:/x",
        "a/.git/config",
        "a/.slimemold/f",
        "package.json",
        "src/engine/executor.ts",
        "a/*.ts",
        "a//b",
        "a.",
    ] {
        assert!(files::validate(f).is_err(), "accepted {f}");
    }
    let mut m = Manifest::new("x");
    m.stewards = vec![person("api", "api.ts"), person("ui", "API.ts")];
    assert!(m.validate("x").is_err());
    assert!(m.validate("y").is_err());
}

#[test]
fn only_exact_steward_branch_collision_probe_is_admitted() {
    use crate::execution::dev_exec::{dev_main_repo_git_allowed, dev_worktree_cmd_allowed};
    let probe = |args: &[&str]| args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
    let name = format!("sm-v3-{}-0", "ab".repeat(16));
    let good = format!("refs/heads/worker/{name}");
    let quiet = probe(&["git", "show-ref", "--verify", "--quiet", &good]);
    assert!(dev_main_repo_git_allowed(&probe(&[
        "git", "show-ref", "--verify", &good
    ])));
    assert!(dev_main_repo_git_allowed(&quiet));
    assert!(!dev_worktree_cmd_allowed(&quiet));
    for invalid in [
        "refs/heads/main".into(),
        format!("refs/tags/worker/{name}"),
        format!("refs/heads/worker/{name}/nested"),
        good.to_ascii_uppercase(),
        format!("refs/heads/worker/{}", name.to_ascii_uppercase()),
        format!("refs/heads/worker/sm-v3-{}-2", "ab".repeat(16)),
        format!("refs/heads/worker/sm-v3-{}-1", "ab".repeat(15)),
        format!("refs/heads/worker/sm-v3-{}-1", "ag".repeat(16)),
        format!("{good}^{{commit}}"),
    ] {
        assert!(
            !dev_main_repo_git_allowed(&probe(&["git", "show-ref", "--verify", &invalid])),
            "admitted {invalid}"
        );
    }
    assert!(!dev_main_repo_git_allowed(&probe(&[
        "git",
        "show-ref",
        "--verify",
        &good,
        "refs/heads/main"
    ])));
    assert!(!dev_main_repo_git_allowed(&probe(&[
        "git", "show-ref", &good
    ])));
}

#[test]
fn concurrent_contract_owners_use_clean_independent_git_trees_and_scoped_leases() {
    let _state = lock_dev_state_tests();
    let temp = Fixture(std::env::temp_dir().join(format!("sm-m2-{}", token())));
    let repo = temp.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let repo = repo.canonicalize().unwrap();
    fs::write(repo.join("consumer.ts"), "export const clamp = () => -1;").unwrap();
    fs::write(repo.join("service.ts"), "export const clamp = () => -1;").unwrap();
    fs::write(repo.join("contract.ts"), changeset::fixture::SIGNATURE).unwrap();
    fs::write(repo.join("shared.test.ts"), changeset::fixture::SUITE).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "."]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=m2@example.invalid",
            "commit",
            "-qm",
            "contract",
        ],
    );
    let g = dev_init_session(repo.to_string_lossy().into()).unwrap();
    let call = |revision, action| dispatch(g, "p", revision, action);
    call(
        0,
        Action::Register {
            steward: person("ui", "consumer.ts"),
        },
    )
    .unwrap();
    assert!(call(
        0,
        Action::Register {
            steward: person("api", "service.ts")
        }
    )
    .is_err());
    assert!(call(
        1,
        Action::Register {
            steward: person("api", "consumer.ts")
        }
    )
    .is_err());
    call(
        1,
        Action::Register {
            steward: person("api", "service.ts"),
        },
    )
    .unwrap();
    assert!(dispatch(g, "other", 2, Action::Load).is_err());
    let mut bad = need();
    bad.invariants.clear();
    assert!(call(2, Action::Request { need: bad }).is_err());
    bad = need();
    bad.file = "consumer.ts".into();
    assert!(call(2, Action::Request { need: bad }).is_err());
    let c = call(2, Action::Request { need: need() })
        .unwrap()
        .manifest
        .contracts[0]
        .clone();
    let one = format!("sm-v3-{}-0", c.id);
    let two = format!("sm-v3-{}-1", c.id);
    let ui = tree(&repo, g, &one);
    let api = tree(&repo, g, &two);
    assert!(call(
        3,
        Action::Bind {
            contract_id: c.id.clone(),
            trees: [one.clone(), one.clone()]
        }
    )
    .is_err());
    let bound = call(
        3,
        Action::Bind {
            contract_id: c.id.clone(),
            trees: [one, two],
        },
    )
    .unwrap()
    .manifest;
    let a = &bound.attempts[0];
    let b = &bound.attempts[1];
    assert_eq!(a.snapshot.source_commit, b.snapshot.source_commit);
    assert_ne!(a.snapshot.attempt_id, b.snapshot.attempt_id);
    let mut forged = bound.clone();
    forged.contracts[0].revision += 1;
    assert!(forged.fresh(&repo, a).is_err());
    forged = bound.clone();
    forged.contracts[0].need.invariants.push_str(" edited");
    assert!(forged.fresh(&repo, a).is_err());
    assert!(call(
        4,
        Action::Read {
            attempt_id: a.snapshot.attempt_id.clone(),
            file: "service.ts".into()
        }
    )
    .is_err());
    assert!(dev_write_file(
        ui.join("service.ts").to_string_lossy().into(),
        "forged".into(),
        g
    )
    .is_err());
    assert!(dev_exec(
        vec!["git".into(), "status".into()],
        ui.to_string_lossy().into(),
        g
    )
    .is_err());
    assert!(call(
        4,
        Action::Register {
            steward: person("ui", "service.ts")
        }
    )
    .is_err());
    let edit = |a: &Attempt, file: &str, next: &str| {
        let id = a.snapshot.attempt_id.clone();
        let src = call(
            4,
            Action::Read {
                attempt_id: id.clone(),
                file: file.into(),
            },
        )
        .unwrap()
        .source
        .unwrap();
        let save = || Action::Write {
            attempt_id: id.clone(),
            file: file.into(),
            content: next.into(),
            expected_digest: src.digest.clone(),
        };
        call(4, save()).unwrap();
        assert!(call(4, save()).is_err());
    };
    std::thread::scope(|s| {
        s.spawn(|| edit(a, "consumer.ts", changeset::fixture::FAKE));
        s.spawn(|| edit(b, "service.ts", changeset::fixture::REAL));
    });
    assert_eq!(
        fs::read_to_string(ui.join("service.ts")).unwrap(),
        "export const clamp = () => -1;"
    );
    assert_eq!(
        fs::read_to_string(api.join("consumer.ts")).unwrap(),
        "export const clamp = () => -1;"
    );
    assert_eq!(
        fs::read_to_string(repo.join("service.ts")).unwrap(),
        "export const clamp = () => -1;"
    );
    assert!(call(8, Action::Inspect).unwrap().issues.is_empty());
    fs::write(ui.join("service.ts"), "cross-boundary IDE edit").unwrap();
    assert!(bound.fresh(&repo, a).is_err());
    fs::write(ui.join("service.ts"), "export const clamp = () => -1;").unwrap();
    assert!(bound.fresh(&repo, a).is_ok());
    // M3: capture only the scoped diffs. This is NOT evidence of passing tests.
    let capture = || Action::Capture {
        contract_id: c.id.clone(),
    };
    let revision = call(0, Action::Load).unwrap().manifest.revision;
    assert!(call(revision - 1, capture()).is_err());
    let first = call(revision, capture()).unwrap().capture.unwrap();
    assert_eq!(first.observation.branches.len(), 2);
    let inspect_target = || Action::InspectIntegrationTarget {
        contract_id: c.id.clone(),
    };
    assert!(
        call(revision, inspect_target()).is_err(),
        "no target before allocation"
    );
    let name = format!("sm-v3-{}-i", c.id);
    let candidate = tree(&repo, g, &name);
    let identity = stable_directory_identity(&candidate).unwrap().token();
    let observed = call(revision, inspect_target()).unwrap();
    assert!(observed.capture.is_none());
    assert!(observed.source.is_none());
    assert_eq!(observed.manifest.revision, revision);
    let identity_only = serde_json::to_value(observed.integration_target.unwrap()).unwrap();
    assert_eq!(
        identity_only,
        serde_json::json!({
            "projectId": "p",
            "changeSetId": c.id,
            "changeSetRevision": c.revision,
            "sourceCommit": c.source_commit,
            "worktree": name,
            "targetIdentity": identity,
            "status": "identity-only"
        })
    );
    let confirm = |answer: fn(&str) -> bool| {
        changeset::native_inspection::confirm(g, "p", revision, &c.id, answer)
    };
    let extra = serde_json::json!({
        "kind": "confirmIntegrationTargetInspection", "contractId": c.id, "approved": true
    });
    assert!(
        serde_json::from_value::<Action>(extra).is_err(),
        "renderer cannot supply consent"
    );
    assert!(call(
        revision,
        Action::ConfirmIntegrationTargetInspection {
            contract_id: c.id.clone()
        }
    )
    .is_err());
    assert!(
        changeset::native_inspection::confirm(g, "foreign", revision, &c.id, |_| {
            panic!("wrong project must not prompt");
        })
        .is_err()
    );
    let meta = repo.join(".slimemold");
    let files_before = fs::read_dir(&meta).unwrap().count();
    let confirmed = changeset::native_inspection::confirm(g, "p", revision, &c.id, |message| {
        assert!(message.contains(&name));
        assert!(message.contains(&c.source_commit));
        assert!(confirm(|_| panic!("duplicate prompt opened"))
            .unwrap_err()
            .contains("already open"));
        true
    })
    .unwrap();
    assert!(confirmed.source.is_none() && confirmed.capture.is_none());
    assert_eq!(confirmed.manifest.revision, revision);
    let returned = confirmed.integration_target.unwrap();
    assert_eq!(returned.status, "identity-only");
    let native_only = returned.native_confirmation.unwrap();
    assert_eq!(native_only.purpose, "inspection-only");
    assert_eq!(native_only.scope_digest.len(), 64);
    assert!(confirm(|_| panic!("immediate repeat prompted"))
        .unwrap_err()
        .contains("wait"));
    assert!(call(revision, inspect_target())
        .unwrap()
        .integration_target
        .unwrap()
        .native_confirmation
        .is_none());
    std::thread::sleep(std::time::Duration::from_millis(2_050));
    assert!(
        changeset::native_inspection::confirm(g, "p", revision, &c.id, |_| {
            git(&candidate, &["switch", "--detach", "-q"]);
            true
        })
        .is_err()
    );
    git(&candidate, &["switch", "-q", &format!("worker/{name}")]);
    std::thread::sleep(std::time::Duration::from_millis(2_050));
    assert!(confirm(|_| false).unwrap_err().contains("declined"));
    assert_eq!(
        fs::read_dir(&meta).unwrap().count(),
        files_before,
        "inspection must not create durable state"
    );
    assert!(call(revision - 1, inspect_target()).is_err());
    assert!(dispatch(g + 100, "p", revision, inspect_target()).is_err());
    assert!(dispatch(g, "foreign", revision, inspect_target()).is_err());
    assert!(serde_json::from_value::<Action>(serde_json::json!({
        "kind": "inspectIntegrationTarget", "contractId": c.id, "path": ui
    }))
    .is_err());
    assert!(dev_exec(
        vec!["git".into(), "status".into()],
        candidate.to_string_lossy().into(),
        g
    )
    .is_err());
    assert!(dev_write_file(
        candidate.join("service.ts").to_string_lossy().into(),
        "forged".into(),
        g
    )
    .is_err());
    git(&candidate, &["switch", "--detach", "-q"]);
    assert!(call(revision, inspect_target()).is_err());
    git(&candidate, &["switch", "-q", &format!("worker/{name}")]);
    assert!(call(revision, inspect_target())
        .unwrap()
        .integration_target
        .is_some());
    if std::env::var_os("SLIMEMOLD_M2_VITEST").is_some() {
        use changeset::candidate::{transfer, Target, BASE};
        let proof = changeset::fixture::run(&repo, &ui, &api, &first, || {
            call(revision, capture()).unwrap().capture.unwrap()
        });
        let stage = |expected| {
            transfer(
                &repo,
                g,
                expected,
                &proof,
                Target {
                    name: &name,
                    identity: &identity,
                },
            )
        };
        assert!(stage("wrong capture").unwrap_err().contains("expectation"));
        assert!(transfer(
            &repo,
            g,
            &first.id,
            &proof,
            Target {
                name: &a.worktree,
                identity: &a.target_identity
            }
        )
        .unwrap_err()
        .contains("already belongs"));
        assert!(transfer(
            &repo,
            g,
            &first.id,
            &proof,
            Target {
                name: &name,
                identity: "wrong"
            }
        )
        .is_err());
        fs::write(candidate.join("consumer.ts"), "dirty").unwrap();
        assert!(stage(&first.id).is_err());
        assert_eq!(files::source(&candidate, "service.ts").unwrap(), BASE);
        fs::write(candidate.join("consumer.ts"), BASE).unwrap();
        fs::write(ui.join("consumer.ts"), "stale").unwrap();
        assert!(stage(&first.id).is_err());
        assert_eq!(files::source(&candidate, "consumer.ts").unwrap(), BASE);
        fs::write(ui.join("consumer.ts"), changeset::fixture::FAKE).unwrap();
        #[cfg(unix)]
        {
            let outside = temp.0.join("outside");
            fs::write(&outside, BASE).unwrap();
            fs::remove_file(candidate.join("consumer.ts")).unwrap();
            std::os::unix::fs::symlink(&outside, candidate.join("consumer.ts")).unwrap();
            assert!(stage(&first.id).is_err());
            assert_eq!(fs::read_to_string(&outside).unwrap(), BASE);
            fs::remove_file(candidate.join("consumer.ts")).unwrap();
            fs::write(candidate.join("consumer.ts"), BASE).unwrap();
        }
        let id = stage(&first.id).unwrap();
        assert_eq!(files::head(&candidate).unwrap(), c.source_commit);
        assert_eq!(files::head(&repo).unwrap(), c.source_commit);
        assert_eq!(files::source(&repo, "consumer.ts").unwrap(), BASE);
        assert_eq!(files::source(&repo, "service.ts").unwrap(), BASE);
        assert_eq!(
            files::source(&candidate, "consumer.ts").unwrap(),
            changeset::fixture::FAKE
        );
        assert_eq!(
            files::source(&candidate, "service.ts").unwrap(),
            changeset::fixture::REAL
        );
        let bytes =
            fs::read_to_string(repo.join(".slimemold").join(format!("changeset-{id}.json")))
                .unwrap();
        let receipt: serde_json::Value = serde_json::from_str(&bytes).unwrap();
        assert_eq!(digest(&bytes), id);
        assert_eq!(receipt["kind"], "fixture-candidate-input-copy-only");
        assert_eq!(receipt["captureId"], first.id);
        assert_eq!(receipt["mergeEligible"], false);
        assert_eq!(receipt["stubRemovalVerified"], false);
        assert_eq!(receipt["integrationVerified"], false);
        assert!(
            stage(&first.id).is_err(),
            "dirty candidate cannot be silently reused"
        );
        println!("Fixture-only candidate byte transfer: {id}");
    }
    for branch in &first.observation.branches {
        assert!(branch.diff_bytes > 0);
        assert_eq!(branch.diff_hash.len(), 64);
    }
    let receipt = repo
        .join(".slimemold")
        .join(format!("changeset-{}.json", first.id));
    let stored = fs::read_to_string(&receipt).unwrap();
    assert_eq!(digest(&stored), first.id);
    assert!(!stored.contains("Math.max"));
    assert_eq!(
        call(revision, capture()).unwrap().capture.unwrap().id,
        first.id
    );
    let before = fs::read(ui.join("consumer.ts")).unwrap();
    fs::write(ui.join("consumer.ts"), "untracked edit in a leased file").unwrap();
    assert!(call(revision, capture()).is_err());
    fs::write(ui.join("consumer.ts"), before).unwrap();
    git(&ui, &["switch", "--detach", "-q"]);
    assert!(call(revision, capture()).is_err());
    git(&ui, &["switch", "-q", &format!("worker/{}", a.worktree)]);
    assert!(call(
        revision,
        Action::Capture {
            contract_id: "../../other".into()
        }
    )
    .is_err());
    fs::write(&receipt, "altered").unwrap();
    assert!(call(revision, capture()).is_err());
    assert_eq!(fs::read_to_string(&receipt).unwrap(), "altered");
    fs::write(&receipt, stored).unwrap();
    dev_clear_session(g).unwrap();
    let g2 = dev_init_session(repo.to_string_lossy().into()).unwrap();
    assert!(call(8, Action::Load).is_err());
    for a in &bound.attempts {
        let qualified = format!("refs/heads/worker/{}", a.worktree);
        let probe = |generation| {
            dev_exec(
                vec![
                    "git".into(),
                    "show-ref".into(),
                    "--verify".into(),
                    qualified.clone(),
                ],
                repo.to_string_lossy().into(),
                generation,
            )
        };
        assert!(probe(g).is_err()); // previous generation invalidated
        let result = probe(g2).unwrap();
        assert_eq!(result.code, 0, "{}", result.stderr);
        assert_eq!(
            result.stdout.trim(),
            format!("{} {qualified}", a.snapshot.source_commit)
        );
        dev_restore_worktree(
            worker_root_path(&repo)
                .join(&a.worktree)
                .to_string_lossy()
                .into(),
            format!("worker/{}", a.worktree),
            g2,
            Some(a.target_identity.clone()),
        )
        .unwrap();
    }
    let renewed = dispatch(g2, "p", 8, Action::Inspect).unwrap();
    assert!(renewed.issues.is_empty(), "{:?}", renewed.issues);
    assert_eq!(
        dispatch(g2, "p", revision, capture())
            .unwrap()
            .capture
            .unwrap()
            .id,
        first.id
    );
    fs::write(repo.join("service.ts"), "external IDE edit").unwrap();
    let stale = dispatch(g2, "p", 8, Action::Inspect).unwrap();
    assert!(stale.manifest.attempts.iter().all(|a| a.status == "stale"));
    assert!(dispatch(
        g2,
        "p",
        9,
        Action::Read {
            attempt_id: a.snapshot.attempt_id.clone(),
            file: "consumer.ts".into()
        }
    )
    .is_err());
    dev_clear_session(g2).unwrap();
}

#[cfg(unix)]
#[test]
fn rejects_linked_files_and_metadata() {
    use std::os::unix::fs::symlink;
    let temp = Fixture(std::env::temp_dir().join(format!("sm-m2-{}", token())));
    let base = temp.0.join("repo");
    fs::create_dir_all(&base).unwrap();
    let outside = temp.0.join("original");
    fs::write(&outside, "original").unwrap();
    symlink(&outside, base.join("link.ts")).unwrap();
    fs::hard_link(&outside, base.join("hard.ts")).unwrap();
    symlink(&temp.0, base.join(".slimemold")).unwrap();
    for file in ["link.ts", "hard.ts"] {
        assert!(files::source(&base, file).is_err());
        assert!(files::write(&base, file, "replacement", &digest("original")).is_err());
    }
    assert!(files::save(&base, &Manifest::new("p")).is_err());
    assert_eq!(fs::read_to_string(outside).unwrap(), "original");
}

#[test]
fn allocates_only_metadata_in_a_separately_approved_disposable_slot() {
    use changeset::allocation_approval::allocate_fixture::FixtureAllocation;
    let _state = lock_dev_state_tests();
    let temp = Fixture(std::env::temp_dir().join(format!("sm-m3-layout-{}", token())));
    fs::create_dir_all(temp.0.join("repo with spaces")).unwrap();
    let scratch = temp.0.canonicalize().unwrap();
    let repo = scratch.join("repo with spaces");
    let hooks_disabled = scratch.join("empty-hooks");
    let traps = scratch.join("configured-hooks");
    fs::create_dir(&hooks_disabled).unwrap();
    fs::create_dir(&traps).unwrap();
    fs::write(repo.join("consumer.ts"), "export const consumer = 1;").unwrap();
    fs::write(repo.join("service.ts"), "export const service = 1;").unwrap();
    fs::write(repo.join("shared.test.ts"), changeset::fixture::SUITE).unwrap();
    fs::write(
        repo.join(".gitattributes"),
        "consumer.ts filter=fixture_marker\n",
    )
    .unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "."]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "synthetic base",
        ],
    );
    let g = dev_init_session(repo.to_string_lossy().into()).unwrap();
    let call = |revision, action| dispatch(g, "candidate-fixture", revision, action);
    for (rev, id, file) in [(0, "ui", "consumer.ts"), (1, "api", "service.ts")] {
        call(
            rev,
            Action::Register {
                steward: person(id, file),
            },
        )
        .unwrap();
    }
    let c = call(2, Action::Request { need: need() })
        .unwrap()
        .manifest
        .contracts[0]
        .clone();
    let trees = [format!("sm-v3-{}-0", c.id), format!("sm-v3-{}-1", c.id)];
    for name in &trees {
        tree(&repo, g, name);
    }
    let manifest = call(
        3,
        Action::Bind {
            contract_id: c.id.clone(),
            trees,
        },
    )
    .unwrap()
    .manifest;
    let fixture = FixtureAllocation {
        root: &repo,
        hooks_disabled: &hooks_disabled,
        generation: g,
        project: "candidate-fixture",
        manifest_revision: manifest.revision,
        contract_id: &c.id,
    };
    let name = format!("sm-v3-{}-i", c.id);
    let branch_ref = format!("refs/heads/worker/{name}");
    let target = worker_root_path(&repo).join(&name);
    assert!(fixture.approve_fixture_only(|| false).is_err());
    assert!(!target.exists());

    let mut obsolete = fixture.approve_fixture_only(|| true).unwrap();
    fs::create_dir(&target).unwrap();
    fs::write(target.join("keep"), "untouched").unwrap();
    assert!(fixture.reserve_metadata(&mut obsolete).is_err());
    assert_eq!(
        fs::read_to_string(target.join("keep")).unwrap(),
        "untouched"
    );
    fs::remove_file(target.join("keep")).unwrap();
    fs::remove_dir(&target).unwrap();
    assert!(fixture
        .reserve_metadata(&mut obsolete)
        .unwrap_err()
        .contains("Unknown"));
    git(&repo, &["update-ref", &branch_ref, &c.source_commit]);
    assert!(fixture
        .approve_fixture_only(|| panic!("occupied branch prompted"))
        .is_err());
    git(&repo, &["update-ref", "-d", &branch_ref, &c.source_commit]);

    let mut obsolete = fixture.approve_fixture_only(|| true).unwrap();
    let mut changed = manifest.clone();
    changed.revision += 1;
    files::save(&repo, &changed).unwrap();
    assert!(fixture.reserve_metadata(&mut obsolete).is_err());
    files::save(&repo, &manifest).unwrap();
    assert!(fixture
        .reserve_metadata(&mut obsolete)
        .unwrap_err()
        .contains("Unknown"));
    let mut obsolete = fixture.approve_fixture_only(|| true).unwrap();
    let headfile = repo.join(".git/HEAD");
    let expected = fs::read(&headfile).unwrap();
    fs::write(&headfile, "ref: refs/heads/not-current-fixture\n").unwrap();
    assert!(fixture.reserve_metadata(&mut obsolete).is_err());
    fs::write(&headfile, expected).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let protected = scratch.join("outside-target");
        fs::create_dir(&protected).unwrap();
        let mut obsolete = fixture.approve_fixture_only(|| true).unwrap();
        symlink(&protected, &target).unwrap();
        assert!(fixture.reserve_metadata(&mut obsolete).is_err());
        assert!(fs::read_dir(&protected).unwrap().next().is_none());
        fs::remove_file(&target).unwrap();
        for (name, marker) in [
            ("post-checkout", "checkout-hook-ran"),
            ("reference-transaction", "ref-hook-ran"),
            ("fixture-filter", "filter-ran"),
        ] {
            let path = traps.join(name);
            let script = format!(
                "#!/bin/sh\nprintf reached > {:?}\ncat\n",
                scratch.join(marker)
            );
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        git(
            &repo,
            &["config", "core.hooksPath", traps.to_str().unwrap()],
        );
        git(
            &repo,
            &[
                "config",
                "filter.fixture_marker.smudge",
                traps.join("fixture-filter").to_str().unwrap(),
            ],
        );
        git(&repo, &["config", "filter.fixture_marker.required", "true"]);
    }
    let mut approved = fixture.approve_fixture_only(|| true).unwrap();
    let (reserved, identity) = fixture.reserve_metadata(&mut approved).unwrap();
    assert_eq!(reserved, name);
    assert_eq!(files::head(&repo).unwrap(), c.source_commit);
    assert_eq!(files::head(&target).unwrap(), c.source_commit);
    assert_eq!(
        fs::read_to_string(repo.join("consumer.ts")).unwrap(),
        "export const consumer = 1;"
    );
    assert_eq!(
        fs::read_dir(&target).unwrap().count(),
        1,
        "tracked files not checked out"
    );
    for marker in ["checkout-hook-ran", "ref-hook-ran", "filter-ran"] {
        assert!(!scratch.join(marker).exists(), "{marker}");
    }
    assert!(fixture.reserve_metadata(&mut approved).is_err());
    let inspected = call(
        manifest.revision,
        Action::InspectIntegrationTarget { contract_id: c.id },
    )
    .unwrap();
    let observed = inspected.integration_target.unwrap();
    assert_eq!(observed.status, "identity-only");
    assert_eq!(observed.target_identity, identity);
    assert_eq!(
        dev_register_worktree(target.to_string_lossy().into(), g).unwrap(),
        identity,
        "legacy IPC wrapper still idempotently reads the same registered identity"
    );
    assert!(observed.native_confirmation.is_none());
    dev_clear_session(g).unwrap();
}
