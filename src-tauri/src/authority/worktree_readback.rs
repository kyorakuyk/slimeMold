//! Exact Git metadata readback for the M3 identity inspector. Keep the
//! established H4 listing/cleanup grammar unchanged.
use std::path::{Component, Path};

use crate::{dev_process::DEV_OUTPUT_CAP, worktree_policy::is_full_object_id};

fn absolute_without_dotdot(path: &str) -> bool {
    let p = Path::new(path);
    p.is_absolute()
        && !p
            .components()
            .any(|part| matches!(part, Component::ParentDir))
}

fn same_path(listed: &str, expected: &str) -> bool {
    #[cfg(windows)]
    {
        crate::fs_guard::path_compare_key(listed) == crate::fs_guard::path_compare_key(expected)
    }
    #[cfg(not(windows))]
    {
        // On Unix a backslash is a literal filename character, not a separator.
        listed == expected
    }
}

pub(super) fn exact_head(
    output: &str,
    target: &Path,
    expected_branch: &str,
    expected_head: &str,
) -> Result<(), String> {
    let malformed = || "M3: invalid bounded Git worktree metadata".to_string();
    let mismatch = || "M3: target, branch or HEAD does not match Git metadata".to_string();
    let expected_path = target.to_str().ok_or_else(malformed)?;
    let expected_ref = format!("refs/heads/{expected_branch}");
    if !absolute_without_dotdot(expected_path)
        || !is_full_object_id(expected_head)
        || output.is_empty()
        || output.len() >= DEV_OUTPUT_CAP
        || output.contains('\u{fffd}')
    {
        return Err(malformed());
    }
    let body = output.strip_suffix("\0\0").ok_or_else(malformed)?;
    let mut observed = false;
    for record in body.split("\0\0") {
        let mut fields = record.split('\0');
        let path = fields
            .next()
            .and_then(|s| s.strip_prefix("worktree "))
            .filter(|p| absolute_without_dotdot(p))
            .ok_or_else(malformed)?;
        let mut head = None;
        let mut branch = None;
        let mut bare = false;
        let mut detached = false;
        let mut locked = false;
        let mut prunable = false;
        for field in fields {
            if let Some(oid) = field.strip_prefix("HEAD ") {
                if !is_full_object_id(oid) || head.replace(oid).is_some() {
                    return Err(malformed());
                }
            } else if let Some(reference) = field.strip_prefix("branch ") {
                if !reference.starts_with("refs/heads/")
                    || reference.len() == "refs/heads/".len()
                    || branch.replace(reference).is_some()
                {
                    return Err(malformed());
                }
            } else if field == "bare" && !bare {
                bare = true;
            } else if field == "detached" && !detached {
                detached = true;
            } else if (field == "locked" || field.starts_with("locked ")) && !locked {
                locked = true;
            } else if (field == "prunable" || field.starts_with("prunable ")) && !prunable {
                prunable = true;
            } else {
                return Err(malformed());
            }
        }
        if (bare && (head.is_some() || branch.is_some() || detached))
            || (!bare && (head.is_none() || detached == branch.is_some()))
        {
            return Err(malformed());
        }
        let matching_path = same_path(path, expected_path);
        let matching_branch = branch == Some(expected_ref.as_str());
        if matching_path || matching_branch {
            if observed
                || !matching_path
                || !matching_branch
                || prunable
                || head != Some(expected_head)
            {
                return Err(mismatch());
            }
            observed = true;
        }
    }
    if observed {
        Ok(())
    } else {
        Err(mismatch())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m3_readback_preserves_spaces_and_rejects_malformed_duplicate_or_foreign_records() {
        let root = if cfg!(windows) {
            "C:/project space"
        } else {
            "/tmp/project space"
        };
        let path = format!("{root}-workers/sm-v3-fixture-i");
        let branch = "worker/sm-v3-fixture-i";
        let oid = "a".repeat(40);
        let rec = |path: &str, branch: &str, oid: &str| {
            format!("worktree {path}\0HEAD {oid}\0branch refs/heads/{branch}\0\0")
        };
        let main = rec(root, "main", &oid);
        let selected = rec(&path, branch, &oid);
        let check = |payload: &str| exact_head(payload, Path::new(&path), branch, &oid);
        assert!(check(&format!("{main}{selected}")).is_ok());
        for bad in [
            selected.trim_end_matches('\0').to_string(),
            format!("{main}{selected}{selected}"),
            format!("{main}{}", rec(&format!("{path} "), branch, &oid)),
            format!("{main}{}", rec(&path, branch, &"b".repeat(40))),
            format!("{main}{}", rec(&path, "foreign", &oid)),
            format!("{main}{}", rec(&path, branch, "short")),
            format!(
                "{main}{}prunable invalid\0\0",
                selected.trim_end_matches('\0').to_string() + "\0"
            ),
            format!("{main}{}", rec(&format!("{path}\u{fffd}"), branch, &oid)),
            format!("{main}{}", rec(&format!("{root}/../foreign"), branch, &oid)),
        ] {
            assert!(check(&bad).is_err());
        }
        #[cfg(unix)]
        assert!(check(&rec(&path.replace('/', "\\"), branch, &oid)).is_err());
    }
}
