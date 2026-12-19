use super::*;
use crate::{
    execution::dev_exec::{dev_sanitized_env, resolve_dev_program, run_with_timeout},
    file_authority::{
        has_multiple_hardlinks, read_dev_file_bound, stable_file_identity, write_dev_file_bound,
    },
};
use std::{io::Write, process::Command, time::Duration};
const LIMIT: usize = 4 * 1024 * 1024;
const NAME: &str = "ownership.manifest.json";

pub(super) fn validate(file: &str) -> Result<()> {
    check(
        file.len() <= 1024
            && !protected_relative_path(file)
            && !file.contains(['\\', ':', '?', '*', '[', ']', '\u{fffd}'])
            && !file.chars().any(char::is_control)
            && file.split('/').all(|part| {
                !part.is_empty() && !part.ends_with([' ', '.']) && !part.starts_with('.')
            }),
        "unsafe or protected path",
    )
}
fn io(e: std::io::Error) -> String {
    format!("M2: {e}")
}
pub(super) fn checked(root: &Path, file: &str) -> Result<PathBuf> {
    let path = root.join(file);
    let meta = fs::symlink_metadata(&path).map_err(io)?;
    check(
        meta.is_file()
            && meta.len() <= LIMIT as u64
            && path.canonicalize().map_err(io)? == path
            && !has_multiple_hardlinks(&path)?,
        "not a bounded, regular, unlinked file",
    )?;
    Ok(path)
}
pub(super) fn source(root: &Path, file: &str) -> Result<String> {
    validate(file)?;
    let path = checked(root, file)?;
    read_dev_file_bound(
        &path,
        &stable_file_identity(&path)?,
        &stable_file_identity(path.parent().unwrap())?,
    )
}
pub(super) fn write(root: &Path, file: &str, content: &str, expected: &str) -> Result<()> {
    validate(file)?;
    check(
        content.len() <= LIMIT && !content.contains('\0'),
        "text file size or encoding invalid",
    )?;
    let path = checked(root, file)?;
    let id = stable_file_identity(&path)?;
    let parent = stable_file_identity(path.parent().unwrap())?;
    check(
        digest(read_dev_file_bound(&path, &id, &parent)?) == expected,
        "source changed concurrently",
    )?;
    write_dev_file_bound(&path, content, &id, &parent)
}
pub(super) fn dir(root: &Path) -> Result<PathBuf> {
    let p = root.join(".slimemold");
    check(
        fs::symlink_metadata(&p).map_err(io)?.is_dir() && p.canonicalize().map_err(io)? == p,
        "invalid metadata directory",
    )?;
    Ok(p)
}
pub(super) fn load(root: &Path, project: &str) -> Result<Manifest> {
    if !root.join(".slimemold").try_exists().map_err(io)? {
        return Ok(Manifest::new(project));
    }
    let folder = dir(root)?;
    match fs::symlink_metadata(folder.join(NAME)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Manifest::new(project)),
        Err(e) => Err(io(e)),
        Ok(_) => {
            let p = checked(&folder, NAME)?;
            let content = read_dev_file_bound(
                &p,
                &stable_file_identity(&p)?,
                &stable_file_identity(&folder)?,
            )?;
            serde_json::from_str(&content).map_err(|e| format!("M2: invalid manifest: {e}"))
        }
    }
}
pub(super) fn save(root: &Path, m: &Manifest) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(&m).map_err(|e| e.to_string())?;
    check(bytes.len() <= LIMIT, "manifest capacity exceeded")?;
    if !root.join(".slimemold").try_exists().map_err(io)? {
        fs::create_dir(root.join(".slimemold")).map_err(io)?;
    }
    let folder = dir(root)?;
    let expected = stable_directory_identity(&folder)?;
    let _guard = crate::worktree_authority::hold_worktree_add_root(&folder)?;
    let temp = folder.join(format!("ownership-{}.tmp", token()));
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(io)?;
    out.write_all(&bytes)
        .and_then(|_| out.sync_all())
        .map_err(io)?;
    drop(out);
    check(
        stable_directory_identity(&dir(root)?)? == expected,
        "metadata directory changed",
    )?;
    fs::rename(&temp, folder.join(NAME)).map_err(io)
}
pub(super) fn git(root: &Path, args: &[&str]) -> Result<String> {
    let mut c = Command::new(resolve_dev_program("git"));
    c.current_dir(root)
        .env_clear()
        .envs(dev_sanitized_env())
        .args([
            "--no-pager",
            "--literal-pathspecs",
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
        ])
        .args(args);
    let result = run_with_timeout(&mut c, Duration::from_secs(5))?;
    check(
        result.code == 0
            && result.stdout.len() < crate::dev_process::DEV_OUTPUT_CAP
            && !result.stdout.contains('\u{fffd}'),
        "Git baseline probe failed; check tracked files and repository state",
    )?;
    Ok(result.stdout)
}
pub(super) fn head(root: &Path) -> Result<String> {
    let h = git(root, &["rev-parse", "--verify", "HEAD^{commit}"])?
        .trim()
        .to_owned();
    check(
        crate::worktree_policy::is_full_object_id(&h),
        "invalid Git revision",
    )?;
    Ok(h)
}
pub(super) fn tracked(root: &Path, file: &str) -> Result<()> {
    validate(file)?;
    checked(root, file)?;
    check(
        git(root, &["ls-files", "--error-unmatch", "-z", "--", file])? == format!("{file}\0"),
        "file must be tracked by Git",
    )
}
pub(super) fn check_base(root: &Path, m: &Manifest, c: &Contract) -> Result<()> {
    check(head(root)? == c.source_commit, "contract commit changed")?;
    let mut args = vec![
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
    ];
    for id in [&c.need.requester, &c.need.owner] {
        for f in &m.owner(id)?.files {
            args.push(f);
        }
    }
    tracked(root, &c.need.conformance_test)?;
    args.push(&c.need.conformance_test);
    check(
        git(root, &args)?.is_empty(),
        "commit the contract test and participating files before allocating",
    )
}
pub(super) fn tree_path(root: &Path, name: &str) -> Result<PathBuf> {
    check(
        name.starts_with("sm-v3-") && crate::worktree_policy::worker_name_is_valid(name),
        "invalid M2 worktree name",
    )?;
    let path = worker_root_path(root).join(name);
    check(
        crate::worktree_authority::worker_target_is_safe_for_existing_operation(
            root,
            &path.to_string_lossy(),
        ),
        "invalid worker root",
    )?;
    let actual = path.canonicalize().map_err(io)?;
    check(
        path_compare_key(&actual.to_string_lossy()) == path_compare_key(&path.to_string_lossy()),
        "worktree identity changed",
    )?;
    Ok(actual)
}
pub(super) fn bound_tree(root: &Path, name: &str, identity: &str, commit: &str) -> Result<PathBuf> {
    let path = tree_path(root, name)?;
    let branch = format!("worker/{name}");
    let actual = stable_directory_identity(&path)?;
    check(actual.token() == identity, "worktree replaced")?;
    {
        let state = crate::DEV_STATE.lock().map_err(|e| e.to_string())?;
        check(
            state.registrations.iter().any(|r| {
                r.generation == state.generation && r.identity == actual && r.branch == branch
            }),
            "worktree registration missing; restore before using",
        )?;
    }
    check(
        git(&path, &["symbolic-ref", "--short", "HEAD"])?.trim() == branch
            && head(&path)? == commit,
        "worktree branch or HEAD changed",
    )?;
    Ok(path)
}
pub(super) fn check_changes(root: &Path, leases: &[String]) -> Result<()> {
    let lines = git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
        ],
    )?;
    for line in lines.split_terminator('\0') {
        let path = line.get(3..).ok_or("M2: invalid Git status")?;
        check(
            leases.iter().any(|f| f == path),
            &format!("worktree changed outside lease: {path}"),
        )?;
        checked(root, path)?;
    }
    Ok(())
}
