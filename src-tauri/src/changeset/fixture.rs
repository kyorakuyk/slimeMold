//! Developer-only proof recipe, compiled exclusively into the Rust test target.
//! Inputs are fixed constants, the two trees belong to the disposable test,
//! and the application exposes no command for running project-supplied code.
use super::*;
use crate::execution::dev_exec::{dev_sanitized_env, run_with_timeout};
use serde_json::{json, Value};
use std::{process::Command, time::Duration};

pub(crate) const SUITE: &str = "import { test, expect } from 'vitest';\nimport { clamp } from './subject';\ntest('contract',()=>{ expect(clamp(-1)).toBe(0); expect(clamp(7)).toBe(7); });";
pub(crate) const SIGNATURE: &str = "export type Clamp = (x: number) => number;";
pub(crate) const FAKE: &str = "import type { Clamp } from './contract'; export const clamp = ((x:number) => x < 0 ? 0 : x) satisfies Clamp;";
pub(crate) const REAL: &str = "import type { Clamp } from './contract'; export const clamp = ((x:number) => Math.max(0,x)) satisfies Clamp;";

const VITEST: &str = "vitest/vitest.mjs";
const TSC: &str = "typescript/bin/tsc";
const SUITE_FILE: &str = "shared.test.ts";

fn tools() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("node_modules")
}
fn file_hash(path: &Path) -> String {
    let mut file = fs::File::open(path).unwrap();
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).unwrap();
    format!("{:x}", hash.finalize())
}

fn node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .filter(|p| p.is_absolute())
        .map(|p| p.join(name))
        .find(|p| p.is_file())
        .unwrap()
        .canonicalize()
        .unwrap()
}

fn tool_provenance() -> Value {
    let dir = tools();
    for (key, entry) in [("SLIMEMOLD_M2_VITEST", VITEST), ("SLIMEMOLD_M2_TSC", TSC)] {
        let expected = dir.join(entry).canonicalize().unwrap();
        assert!(expected.starts_with(dir.canonicalize().unwrap()));
        // Environment variables are an opt-in, not arbitrary program paths.
        if let Some(path) = std::env::var_os(key) {
            assert_eq!(Path::new(&path).canonicalize().unwrap(), expected);
        }
    }
    json!({
        "node": file_hash(&node()),
        "packageLock": file_hash(&dir.parent().unwrap().join("package-lock.json")),
        "vitestEntry": file_hash(&dir.join(VITEST)),
        "vitestCli": file_hash(&dir.join("vitest/dist/cli.js")),
        "typescriptEntry": file_hash(&dir.join(TSC)),
        "typescriptCompiler": file_hash(&dir.join("typescript/lib/_tsc.js")),
    })
}

// The JSON report must describe the one committed suite and assertion, not a
// skipped suite, a no-op CLI, or another file that happens to exit successfully.
fn valid_report(report: &Value, tree: &Path) -> bool {
    let suite = &report["testResults"][0];
    let assertion = &suite["assertionResults"][0];
    report["success"] == true
        && report["numTotalTests"] == 1
        && report["numPassedTests"] == 1
        && report["numFailedTests"] == 0
        && report["numFailedTestSuites"] == 0
        && report["testResults"]
            .as_array()
            .is_some_and(|a| a.len() == 1)
        && suite["status"] == "passed"
        && suite["name"]
            .as_str()
            .is_some_and(|name| Path::new(name) == tree.join(SUITE_FILE))
        && suite["assertionResults"]
            .as_array()
            .is_some_and(|a| a.len() == 1)
        && assertion["title"] == "contract"
        && assertion["status"] == "passed"
}

fn run_side(tree: &Path, side: &ObservationBranch, role: &str) -> Value {
    let (subject, content) = match role {
        "fake" => ("consumer.ts", FAKE),
        "real" => ("service.ts", REAL),
        _ => unreachable!(),
    };
    assert_eq!(side.observed_files.get(subject), Some(&digest(content)));
    assert_eq!(files::source(tree, subject).unwrap(), content);
    assert_eq!(files::source(tree, SUITE_FILE).unwrap(), SUITE);
    assert_eq!(files::source(tree, "contract.ts").unwrap(), SIGNATURE);
    let recipe = format!("export default {{resolve:{{alias:{{'./subject':new URL('./{subject}',import.meta.url).pathname}}}}}}");
    let config = tree.join("vitest.config.mjs");
    assert!(!config.exists() && !tree.join("node_modules").exists());
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&config)
        .unwrap();
    file.write_all(recipe.as_bytes()).unwrap();
    drop(file);
    let run = |entry: &str, args: &[&str]| {
        let mut cmd = Command::new(node());
        cmd.current_dir(tree)
            .env_clear()
            .envs(dev_sanitized_env())
            .arg(tools().join(entry))
            .args(args);
        let output = run_with_timeout(&mut cmd, Duration::from_secs(40)).unwrap();
        assert_eq!(output.code, 0, "{} {}", output.stdout, output.stderr);
        assert!(
            output.stdout.len() < crate::dev_process::DEV_OUTPUT_CAP
                && output.stderr.len() < crate::dev_process::DEV_OUTPUT_CAP
        );
        if entry == VITEST {
            let report = serde_json::from_str(&output.stdout).unwrap();
            assert!(valid_report(&report, tree), "{report}");
        }
        json!({ "entry":entry, "args":args, "exitCode":output.code,
            "stdoutHash":digest(output.stdout), "stderrHash":digest(output.stderr) })
    };
    let tsc = run(TSC, &["--strict", "--noEmit", "--skipLibCheck", subject]);
    let vitest = run(
        VITEST,
        &[
            "run",
            SUITE_FILE,
            "--config",
            "vitest.config.mjs",
            "--reporter=json",
            "--maxWorkers=1",
            "--minWorkers=1",
            "--no-cache",
        ],
    );
    assert_eq!(fs::read_to_string(&config).unwrap(), recipe);
    assert_eq!(files::source(tree, "contract.ts").unwrap(), SIGNATURE);
    fs::remove_file(config).unwrap();
    if tree.join("node_modules").exists() {
        fs::remove_dir_all(tree.join("node_modules")).unwrap();
    }
    json!({ "role":role, "snapshot":side.snapshot, "subjectHash":digest(content),
        "driverHash":digest(recipe), "tsc":tsc, "vitest":vitest })
}

pub(crate) struct Conformance {
    pub(super) project_id: String,
    pub(super) change_set_id: String,
    pub(super) capture_id: String,
    pub(super) receipt_id: String,
}

pub(crate) fn run(
    root: &Path,
    ui: &Path,
    api: &Path,
    before: &Capture,
    recapture: impl FnOnce() -> Capture,
) -> Conformance {
    let observation = &before.observation;
    assert_eq!(observation.suite_hash, digest(SUITE));
    let provenance = tool_provenance();
    let (fake, real) = std::thread::scope(|s| {
        let a = s.spawn(|| run_side(ui, &observation.branches[0], "fake"));
        let b = s.spawn(|| run_side(api, &observation.branches[1], "real"));
        (a.join().unwrap(), b.join().unwrap())
    });
    let after = recapture();
    assert_eq!(before.id, after.id);
    assert_eq!(provenance, tool_provenance());
    let proof = json!({
        "schema":1, "kind":"fixture-clamp-conformance-only", "capturedBy":"host",
        "captureId":before.id, "suiteHash":observation.suite_hash, "signatureHash":digest(SIGNATURE),
        "tools":provenance, "branches":[fake,real], "mergeEligible":false,
    });
    let record = bytes(&proof).unwrap();
    let id = persist(root, &record).unwrap();
    assert_eq!(id, persist(root, &record).unwrap());
    println!("Fixture-only conformance passed: {id} (two branches; no merge eligibility)");
    Conformance {
        project_id: observation.project_id.clone(),
        change_set_id: observation.change_set_id.clone(),
        capture_id: before.id.clone(),
        receipt_id: id,
    }
}

#[test]
fn empty_skipped_and_foreign_reports_do_not_count() {
    let tree = Path::new("menu");
    let file = tree.join(SUITE_FILE);
    let mut report = json!({"success":true,"numTotalTests":1,"numPassedTests":1,"numFailedTests":0,
        "numFailedTestSuites":0, "testResults":[{"name":file,"status":"passed",
        "assertionResults":[{"status":"passed","title":"contract"}]}]});
    assert!(valid_report(&report, tree));
    assert!(!valid_report(&json!({"success":true}), tree));
    assert!(!valid_report(&report, Path::new("other")));
    report["testResults"][0]["assertionResults"][0]["status"] = json!("skipped");
    assert!(!valid_report(&report, tree));
}
