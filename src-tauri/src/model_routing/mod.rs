//! Future host-only routing authority. No serde, Tauri command, provider handles,
//! IPC deserialization or fallback. Callers must be trusted Rust host code; the
//! renderer must never construct authority facts from preferences or attestations.
//! This module deliberately isn't wired into the desktop transport.
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

const MAX_CONFIRMATIONS: usize = 8192;
const MAX_GRANT_LIFE: Duration = Duration::from_secs(60);
const MAX_QUOTA_AGE: Duration = Duration::from_secs(120);

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub(crate) struct RouteSlot {
    pub(crate) scope: String,
    pub(crate) model: String,
    pub(crate) channel: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub(crate) struct ThreadSlot {
    pub(crate) scope: String,
    pub(crate) thread: String,
}

/// Runtime enforcement identity, never a URL or API credential. Each change
/// (including endpoint/credential binding and boundary policy) must increment
/// the revision. No cash approval is accepted by this zero-spend ledger.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Binding {
    pub(crate) revision: u64,
    pub(crate) isolation_policy: String,
    pub(crate) billing: Billing,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Billing {
    VerifiedZeroCash,
    NoOverageSubscription { pool: String },
    UnsupportedPaid,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Confirmation {
    pub(crate) id: String,
    pub(crate) route: RouteSlot,
    pub(crate) thread: ThreadSlot,
    pub(crate) draft_revision: u64,
    pub(crate) binding_revision: u64,
    pub(crate) isolation_policy: String,
    pub(crate) allowance_units: u64,
}

/// Per-window measurements normalized by an independent host into the same
/// non-cash allowance unit. Percent-only/unknown values cannot create a pool.
#[derive(Clone, Debug)]
pub(crate) struct WindowReading {
    pub(crate) name: String,
    pub(crate) epoch: u64,
    pub(crate) remaining_units: u64,
    pub(crate) resets_at: Instant,
}

#[derive(Clone, Debug)]
pub(crate) struct PoolReading {
    pub(crate) id: String,
    pub(crate) revision: u64,
    pub(crate) observed_at: Instant,
    pub(crate) windows: Vec<WindowReading>,
    pub(crate) retry_after: Option<Instant>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum HoldError {
    Invalid,
    Poisoned,
    Replay,
    Unknown,
    Expired,
    Drift,
    UnsupportedPaid,
    QuotaUnknown,
    QuotaBackoff,
    QuotaExhausted,
    Capacity,
}

/// Internal-only authority reference; no deserializer. Borrowing it twice still
/// cannot dispatch twice because its entry is compared/consumed under the lock.
#[derive(Debug)]
pub(crate) struct Reservation {
    sequence: u64,
    owner: std::sync::Weak<()>,
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) struct DispatchReceipt {
    pub(crate) binding: Binding,
    pub(crate) confirmation: Confirmation,
}

struct Window {
    epoch: u64,
    units: u64,
    resets_at: Instant,
}

struct Pool {
    revision: u64,
    expires: Instant,
    retry_after: Option<Instant>,
    windows: BTreeMap<String, Window>,
}

struct HeldSend {
    confirmation: Confirmation,
    binding: Binding,
    expires: Instant,
    pool_revision: Option<u64>,
}

#[derive(Default)]
struct State {
    sequence: u64,
    bindings: BTreeMap<RouteSlot, Option<Binding>>,
    // Keep revision even for a disabled route so old facts can't re-enable it.
    revisions: BTreeMap<RouteSlot, u64>,
    drafts: BTreeMap<ThreadSlot, u64>,
    pools: BTreeMap<String, Pool>,
    held: BTreeMap<u64, HeldSend>,
    // Tombstones remain for the host instance lifetime. The future host must rotate
    // instance-scoped confirmations across restart, never recover them automatically.
    seen_confirmations: BTreeSet<String>,
}

#[derive(Default)]
pub(crate) struct ReservationLedger {
    owner: std::sync::Arc<()>,
    state: Mutex<State>,
}

impl ReservationLedger {
    fn state(&self) -> Result<MutexGuard<'_, State>, HoldError> {
        self.state.lock().map_err(|_| HoldError::Poisoned)
    }

    /// Host-only publish/revoke. Revocation also carries an increasing revision.
    pub(crate) fn publish_binding(
        &self,
        slot: RouteSlot,
        revision: u64,
        binding: Option<Binding>,
    ) -> Result<(), HoldError> {
        if !valid_id(&slot.scope)
            || !valid_id(&slot.model)
            || !valid_id(&slot.channel)
            || revision == 0
            || binding.as_ref().is_some_and(|b| {
                b.revision != revision
                    || !valid_id(&b.isolation_policy)
                    || matches!(&b.billing, Billing::NoOverageSubscription { pool } if !valid_id(pool))
            })
        {
            return Err(HoldError::Invalid);
        }
        let mut s = self.state()?;
        if s.revisions.get(&slot).is_some_and(|last| revision <= *last) {
            return Err(HoldError::Drift);
        }
        s.revisions.insert(slot.clone(), revision);
        s.bindings.insert(slot, binding);
        Ok(())
    }

    /// Saves a host-produced draft revision; the message is never stored here.
    pub(crate) fn publish_draft(&self, slot: ThreadSlot, revision: u64) -> Result<(), HoldError> {
        if !valid_id(&slot.scope) || !valid_id(&slot.thread) || revision == 0 {
            return Err(HoldError::Invalid);
        }
        let mut s = self.state()?;
        if s.drafts.get(&slot).is_some_and(|last| revision <= *last) {
            return Err(HoldError::Drift);
        }
        s.drafts.insert(slot, revision);
        Ok(())
    }

    pub(crate) fn publish_pool(&self, reading: PoolReading) -> Result<(), HoldError> {
        self.publish_pool_at(reading, Instant::now)
    }

    fn publish_pool_at(
        &self,
        reading: PoolReading,
        clock: impl FnOnce() -> Instant,
    ) -> Result<(), HoldError> {
        let mut s = self.state()?;
        let now = clock();
        if !valid_id(&reading.id)
            || reading.revision == 0
            || reading.observed_at > now
            || reading.windows.is_empty()
            || reading.windows.len() > 32
        {
            return Err(HoldError::Invalid);
        }
        let expires = reading
            .observed_at
            .checked_add(MAX_QUOTA_AGE)
            .ok_or(HoldError::Invalid)?;
        if expires <= now {
            return Err(HoldError::Expired);
        }
        let old = s.pools.get(&reading.id);
        if old.is_some_and(|p| reading.revision <= p.revision || expires < p.expires) {
            return Err(HoldError::Drift);
        }
        let mut windows = BTreeMap::new();
        for w in reading.windows {
            if !valid_id(&w.name) || w.epoch == 0 || w.resets_at <= now || windows.contains_key(&w.name) {
                return Err(HoldError::Invalid);
            }
            let units = match old.and_then(|o| o.windows.get(&w.name)) {
                Some(prev) if w.epoch < prev.epoch => return Err(HoldError::Drift),
                Some(prev) if w.epoch == prev.epoch => {
                    if w.resets_at != prev.resets_at {
                        return Err(HoldError::Drift);
                    }
                    // Provider reports can lag committed sends. Never replenish an
                    // unchanged epoch from a later optimistic/lagged measurement.
                    w.remaining_units.min(prev.units)
                }
                Some(prev) if now < prev.resets_at => return Err(HoldError::Drift),
                _ => w.remaining_units,
            };
            windows.insert(
                w.name,
                Window { epoch: w.epoch, units, resets_at: w.resets_at },
            );
        }
        if old.is_some_and(|p| p.windows.keys().ne(windows.keys())) {
            return Err(HoldError::Drift);
        }
        let retry_after = reading.retry_after.max(old.and_then(|p| p.retry_after));
        s.pools.insert(
            reading.id,
            Pool { revision: reading.revision, expires, retry_after, windows },
        );
        Ok(())
    }

    pub(crate) fn reserve(
        &self,
        confirmation: Confirmation,
        user_confirmed_at: Instant,
        expires_at: Instant,
    ) -> Result<Reservation, HoldError> {
        self.reserve_at(confirmation, user_confirmed_at, expires_at, Instant::now)
    }

    fn reserve_at(
        &self,
        confirmation: Confirmation,
        user_confirmed_at: Instant,
        expires_at: Instant,
        clock: impl FnOnce() -> Instant,
    ) -> Result<Reservation, HoldError> {
        let mut s = self.state()?;
        let now = clock();
        if !valid_id(&confirmation.id)
            || !valid_id(&confirmation.isolation_policy)
            || confirmation.route.scope != confirmation.thread.scope
            || confirmation.binding_revision == 0
            || confirmation.draft_revision == 0
            || user_confirmed_at > now
            || user_confirmed_at
                .checked_add(MAX_GRANT_LIFE)
                .is_none_or(|deadline| expires_at > deadline)
        {
            return Err(HoldError::Invalid);
        }
        if now >= expires_at {
            return Err(HoldError::Expired);
        }
        if s.seen_confirmations.contains(&confirmation.id) {
            return Err(HoldError::Replay);
        }
        if s.seen_confirmations.len() >= MAX_CONFIRMATIONS {
            return Err(HoldError::Capacity);
        }
        let binding = s.binding(&confirmation)?.clone();
        let mut held = HeldSend {
            confirmation,
            binding,
            expires: expires_at,
            pool_revision: None,
        };
        if let Billing::NoOverageSubscription { pool } = &held.binding.billing {
            let p = s.open_pool(pool, now)?;
            held.pool_revision = Some(p.revision);
            held.expires = p
                .windows
                .values()
                .fold(held.expires.min(p.expires), |expires, w| expires.min(w.resets_at));
            let units = s
                .held
                .values()
                .filter(|entry| {
                    entry.matches_pool(pool)
                        && entry.pool_revision == Some(p.revision)
                        && entry.expires > now
                        && s.binding(&entry.confirmation).is_ok()
                })
                .try_fold(held.confirmation.allowance_units, |total, entry| {
                    total.checked_add(entry.confirmation.allowance_units)
                })
                .ok_or(HoldError::QuotaExhausted)?;
            if p.windows.values().any(|w| units > w.units) {
                return Err(HoldError::QuotaExhausted);
            }
        }
        let sequence = s.sequence.checked_add(1).ok_or(HoldError::Capacity)?;
        s.sequence = sequence;
        s.seen_confirmations.insert(held.confirmation.id.clone());
        s.held.insert(sequence, held);
        Ok(Reservation { sequence, owner: std::sync::Arc::downgrade(&self.owner) })
    }

    /// Terminal consume. Authority lookups, expiry, scope/draft/policy check and the
    /// shared allowance debit occur under one lock; dispatch is outside this module.
    pub(crate) fn consume(
        &self,
        reserve: &Reservation,
        requested: &Confirmation,
    ) -> Result<DispatchReceipt, HoldError> {
        self.consume_at(reserve, requested, Instant::now)
    }

    fn consume_at(
        &self,
        reserve: &Reservation,
        requested: &Confirmation,
        clock: impl FnOnce() -> Instant,
    ) -> Result<DispatchReceipt, HoldError> {
        if !reserve.owner.ptr_eq(&std::sync::Arc::downgrade(&self.owner)) {
            return Err(HoldError::Unknown);
        }
        let mut s = self.state()?;
        let now = clock();
        let held = s.held.get(&reserve.sequence).ok_or(HoldError::Replay)?;
        if &held.confirmation != requested {
            return Err(HoldError::Drift);
        }
        // Only the exact request can retire the reservation. Failed exact consumes
        // are terminal and require new human approval; never silently retry.
        let held = s.held.remove(&reserve.sequence).ok_or(HoldError::Replay)?;
        if now >= held.expires {
            return Err(HoldError::Expired);
        }
        if s.binding(requested)? != &held.binding {
            return Err(HoldError::Drift);
        }
        if let Billing::NoOverageSubscription { pool } = &held.binding.billing {
            let p = s.open_pool(pool, now)?;
            let units = requested.allowance_units;
            if Some(p.revision) != held.pool_revision {
                return Err(HoldError::Drift);
            }
            if p.windows.values().any(|w| units > w.units) {
                return Err(HoldError::QuotaExhausted);
            }
            let p = s.pools.get_mut(pool).ok_or(HoldError::QuotaUnknown)?;
            for w in p.windows.values_mut() {
                w.units -= units;
            }
        }
        Ok(DispatchReceipt { binding: held.binding, confirmation: held.confirmation })
    }
}

impl HeldSend {
    fn matches_pool(&self, id: &str) -> bool {
        matches!(&self.binding.billing, Billing::NoOverageSubscription { pool } if pool == id)
    }
}

impl State {
    fn binding(&self, c: &Confirmation) -> Result<&Binding, HoldError> {
        let b = self.bindings.get(&c.route).and_then(Option::as_ref).ok_or(HoldError::Drift)?;
        if self.drafts.get(&c.thread) != Some(&c.draft_revision)
            || b.revision != c.binding_revision
            || b.isolation_policy != c.isolation_policy
        {
            return Err(HoldError::Drift);
        }
        match &b.billing {
            Billing::UnsupportedPaid => Err(HoldError::UnsupportedPaid),
            Billing::VerifiedZeroCash if c.allowance_units != 0 => Err(HoldError::Invalid),
            Billing::NoOverageSubscription { .. } if c.allowance_units == 0 => Err(HoldError::Invalid),
            _ => Ok(b),
        }
    }

    fn open_pool(&self, id: &str, now: Instant) -> Result<&Pool, HoldError> {
        let p = self.pools.get(id).ok_or(HoldError::QuotaUnknown)?;
        if now >= p.expires || p.windows.values().any(|w| now >= w.resets_at) {
            return Err(HoldError::QuotaUnknown);
        }
        if p.retry_after.is_some_and(|retry| retry > now) {
            return Err(HoldError::QuotaBackoff);
        }
        Ok(p)
    }
}

#[cfg(test)]
mod dispatch_fixture;
#[cfg(test)]
mod tests;
