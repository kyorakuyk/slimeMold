# Local cancellation backport

Source: crates.io tauri-plugin-http 2.5.9 (MIT OR Apache-2.0), plugins/http at
https://github.com/tauri-apps/plugins-workspace/tree/5c7668b6bb7c9a509f394d584568b3a922161e50/plugins/http
Original .crate SHA256: b5bd512048e1985b7ec78f96d99083e2ddaf7e0d906b2b63c44ce5bb8b894067.

Only the Rust build inputs, notices and readme are retained. Generated permission
files come from build.rs. Only src/commands.rs differs in the Rust implementation:
the stock plugin holds an Arc across chunk().await so removing its table entry does
not wake a stalled read. Both request and response use per-operation cancellation;
typed cleanup is idempotent for late JS callbacks. Access scopes, URL checks, proxy,
headers, cookie jar and the renderer plugin API are unchanged.

When upgrading, retest both a silent response body and a request stalled before
headers. Drop the local patch once upstream handles both and late cancellation safely.
