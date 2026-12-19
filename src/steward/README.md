# M2 · Independent contract worktrees

The desktop Project desk mounts **Module collaboration** for a saved Git-root project.
Opening the panel reads the project host, not a demo or an external model.

1. Commit the baseline, including both existing implementation files and a shared
   `*.test.ts` conformance driver. Use a disposable repository for smoke tests.
2. Register two different stewards with non-overlapping, project-relative text
   files. Set assignment to human, agent or assisted. These are responsibility
   records, not permission to run a paid model. Do not assign the driver to either
   implementation owner.
3. Request an interface from the other owner. Enter the destination file, version,
   public signature, invariants, driver path, compatibility and reason. Host
   probes require a committed test and clean participating files. The manifest
   binds these declarations to the current Git commit; no commit is created for you.
4. Only explicit approval allocates both H4 worktrees, under the Git root's
   sibling `<repo>-workers/`. Workspaces use branches
   `worker/sm-v3-<contract id>-0` (caller) and `...-1` (provider). The host
   verifies the registered paths, identities and branch tips and admits both
   leases in one manifest update. If setup fails partway, inspect those trees;
   a lost reply must not trigger destructive cleanup.
5. Select an owned file on either card. Saving requires the content digest
   returned at open. It writes only the corresponding worktree, never the base.
   The host tracks reads and hashes of writes made through this path. Use
   **Check snapshots and scope** after IDE edits. A failed freshness probe
   invalidates the contract's current leases, not another project's.
6. Reload after restarting the app. First use rebinds each necessary worktree to
   its recorded native identity. Closing releases leases but retains files and
   branches for review. There is no auto-merge, auto-cleanup or push.

## Reproducible host integration

From the project root with development dependencies installed and a native
Tauri build environment available:

```sh
SLIMEMOLD_M2_TSC="$PWD/node_modules/.bin/tsc" \
SLIMEMOLD_M2_VITEST="$PWD/node_modules/.bin/vitest" \
cargo test --manifest-path src-tauri/Cargo.toml --lib steward::
node_modules/.bin/vitest run src/steward
```

The Rust suite creates an isolated throwaway Git repository, not a checkout of
the user's history. It creates and registers both real H4 worktrees, submits
concurrent owner edits, rejects cross-boundary operations, and rebinds after
a host session reset. Supplying both environment variables additionally runs
strict TypeScript and the same committed Vitest contract on the fake and real
implementation in parallel. The React suite checks the UI → IPC contract with
a simulated host; it is not a live desktop click-through.

The manifest at `.slimemold/ownership.manifest.json` records ownership, pending
requests, immutable inputs, active/closed/stale attempts and host observations.
It is project-local metadata, not a trusted signature against external disk
tampering. External IDE reads are not observed. Freshness is checked on scoped
access and inspection, not by a background daemon. The two-worktree smoke
does not replace M3 integration against real implementations or evidence
review, nor does it establish behavior for an untrusted external model.
