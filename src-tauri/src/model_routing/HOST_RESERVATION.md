# Host-only one-use reservation ledger

This Rust module is standalone and is **not registered as a Tauri command, provider transport, or source of host facts**. It has no serde boundary or app-state side effects. The frontend `prepareThreadSend` result is advisory and cannot mint ledger authority, bindings, budget, or a reservation. Only a future trusted host-side adapter should create a confirmation from a single current user gesture and publish facts after verification. The module refuses paid cash channels and unknown/exhausted pools. Do not classify a route as verified zero cash just because it uses localhost or a particular protocol.

The ledger checks authoritative thread draft revision, exact Model×Channel slot and isolation-policy binding, confirmation age/expiry and shared allowance under one mutex. Every subscription call must fit **all** windows in the same verified common unit; a percent-only meter cannot be used directly. It atomically consumes a reservation exactly once; wrong targets cannot consume it, and an exact but stale attempt is terminal. Same-epoch refreshes cannot replenish units (provider reporting can lag); only a verified new window epoch after a real reset may refresh that window. Although conservative, that may lower availability until reset. Unknown, expired, revision-changed and rate-limited facts fail closed. There is no automatic fallback, retry, or reimbursement inference.

Measured time is sampled while holding the lock, not before queueing for it. The ledger is process-local: no promise of multi-instance provider synchronization, cash control, crash recovery or durable receipt replayability. Authority handles are tied to one ledger instance and do not deserialize. On restart, discard old approvals/readings and request new trusted facts. A future multi-process host must serialize authority across actual processes before calling providers. Confirmation tombstones are bounded; reaching capacity holds rather than forgetting replay history.

For eventual production, use a trusted single host ledger, atomically consume a host-issued **one-use** exact reservation immediately before dispatch to an immutable host-held transport binding, and never resolve it through mutable UI preferences after release. Recheck scope/draft and cancellation where applicable. A drift after consumption but before external send needs an enforced host dispatch boundary, not a renderer callback. This ledger does not itself open sockets or ensure cash/provider quota enforcement. Receipts are evidence of admitted local budget only, not provider completion, final acceptance or billing. Keep user stop data isolated per stream.

The regular desktop Rust test suite discovers this module only under `#[cfg(test)]`:
`cargo test --lib model_routing` from `src-tauri`. There is no production link.

`dispatch_fixture.rs` composes the ledger with a fixed, in-memory counted transport. It pins one
Model×Channel binding and uses synthetic host facts only. Its outer fixture mutex orders trusted
authority updates with consumption and the immediate mock attempt; this is not a prescription
to hold a lock over real network I/O. The tests observe one transport entry from parallel uses
of one grant, none for wrong thread/send/channel, foreign or missing authority, revision drift,
expiry or known cooldown. A synthetic 429 adds a local shared-pool cooldown and retires
outstanding grants in that pool without refilling any units. Transport failure also leaves
the used grant spent; neither result retries or falls back.

A real channel still needs authentic billing and quota facts, an explicit per-send gesture,
immutable dispatch enforcement and a separate measured outcome. The fixture does not
expose IPC or send actual traffic, and proves neither provider billing nor formal Scenario C.

Standalone synthetic tests (existing Rust toolchain required):
```sh
rustc --edition=2021 --test src-tauri/src/model_routing/mod.rs -o /tmp/slime-reservation-tests
/tmp/slime-reservation-tests
```

