# One explicitly confirmed send: preparation boundary

The current desktop Foyer has no production source for `HostPreflight` facts. Agent configuration identifies a protocol and a mutable endpoint, not an execution boundary, binding revision, shared-pool reservation, or enforced cash cap. The present frontend model transport has no host-held budget reservation or atomic consumption. In particular, **Ollama and loopback URLs do not establish billing or isolation**; they can proxy another service.

`prepareThreadSend.ts` is an offline contract tested with synthetic host snapshots. It is not connected to production send and contains no transport, state changes, retries or key reads. An opted-in preparation fails closed instead of retrying or falling back to either the old direct path or another pair. Paid/overage offers are held even if they have a declared cap and explicit spend approval: the actual transport must independently be able to enforce it. Do not pass a renderer-fabricated snapshot into eventual host transport.

## Before enabling production

1. Host exposes trusted project/thread/draft-revision, exact Model×Channel and current config binding facts (including endpoint/credential revision and isolation policy, not secret values), and shared slot/quota/cash leases. Facts generated only for the current trusted scope. New config, edits, policy change, 429, reset or expired reservation invalidate the preview.
2. User deliberately chooses per-send opt-in and confirms the shown pair and budget. Default direct sends remain exactly as today. Opt-in applies to a single send only; batch, retry, restore, or resumed calls must not reuse its grant. The UI never picks a different pair on hold.
3. Immediately before opening the approved channel in the host, reread authoritative configuration and rate/availability state. Atomically compare, reserve/consume one grant and reject duplicate, replay, change or expiry. Use the same abort signal and thread isolation already in the conversation; never bind another thread's model by current UI dropdown state. Do not call a frontend transport from a host receipt without this binding.
4. Persist only non-secret proof: scoped confirmation/policy/budget IDs, effective bound pair, scope, and hold/dispatch/result. Keep any usage observations separate from provider billing/host acceptance. Sandbox tests should verify preflight no I/O, halted drift no I/O, exact fresh authorized route one request, different simultaneous threads, replay, quota conflict, seed unknown fields, and existing direct-send behavior.


## Offline host evidence

The test-only Rust fixture in `src-tauri/src/model_routing/dispatch_fixture.rs` counts entries
to a fixed, in-memory mock after exact ledger consumption. It covers duplicate and drift
rejection and terminal transport failures, including synthetic 429 cooldown. It does not
supply renderer `HostPreflight` facts, an IPC send entry, provider usage, or a production
binding; the Foyer behavior is unchanged.
