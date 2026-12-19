//! Test-only authority-to-transport integration. There is no socket, provider,
//! production adapter, renderer input, or IPC behind this fixture. Its counted
//! transport entry is an observation of a synthetic call, not billing or usage.
use super::*;
use std::{
    collections::VecDeque,
    sync::{Barrier, MutexGuard},
};

const FIXTURE_RETRY_AFTER: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MockOutcome {
    Completed,
    RateLimited,
    TransportFailed,
}

#[derive(Debug, Eq, PartialEq)]
enum DispatchError {
    Hold(HoldError),
    TransportNotBound,
}

impl From<HoldError> for DispatchError {
    fn from(error: HoldError) -> Self {
        Self::Hold(error)
    }
}

struct CountingTransport {
    // Fixed by the trusted fixture before reserving. Never fall back to a
    // different binding if the authority changes.
    route: RouteSlot,
    binding: Binding,
    scripted: VecDeque<MockOutcome>,
    calls: Vec<DispatchReceipt>,
}

impl CountingTransport {
    fn attempt(&mut self, receipt: DispatchReceipt) -> Result<MockOutcome, DispatchError> {
        if receipt.confirmation.route != self.route || receipt.binding != self.binding {
            return Err(DispatchError::TransportNotBound);
        }
        self.calls.push(receipt);
        Ok(self.scripted.pop_front().unwrap_or(MockOutcome::Completed))
    }
}

struct FixtureState {
    ledger: ReservationLedger,
    transport: CountingTransport,
}

struct FixtureHost(Mutex<FixtureState>);

impl FixtureHost {
    fn new(
        confirmation: &Confirmation,
        now: Instant,
        units: u64,
        scripted: impl IntoIterator<Item = MockOutcome>,
    ) -> Self {
        let binding = Binding {
            revision: confirmation.binding_revision,
            isolation_policy: confirmation.isolation_policy.clone(),
            billing: Billing::NoOverageSubscription {
                pool: "test-pool".into(),
            },
        };
        let ledger = ReservationLedger::default();
        ledger
            .publish_binding(
                confirmation.route.clone(),
                binding.revision,
                Some(binding.clone()),
            )
            .unwrap();
        ledger
            .publish_draft(confirmation.thread.clone(), confirmation.draft_revision)
            .unwrap();
        ledger
            .publish_pool_at(reading(now, 1, units), || now)
            .unwrap();
        Self(Mutex::new(FixtureState {
            ledger,
            transport: CountingTransport {
                route: confirmation.route.clone(),
                binding,
                scripted: scripted.into_iter().collect(),
                calls: Vec::new(),
            },
        }))
    }

    fn state(&self) -> Result<MutexGuard<'_, FixtureState>, HoldError> {
        self.0.lock().map_err(|_| HoldError::Poisoned)
    }

    fn reserve(
        &self,
        confirmation: Confirmation,
        now: Instant,
        expires: Instant,
    ) -> Result<Reservation, HoldError> {
        self.state()?
            .ledger
            .reserve_at(confirmation, now, expires, || now)
    }

    fn dispatch(
        &self,
        reserve: Option<&Reservation>,
        request: &Confirmation,
        clock: impl FnOnce() -> Instant,
    ) -> Result<MockOutcome, DispatchError> {
        let reserve = reserve.ok_or(HoldError::Unknown)?;
        // The fixture orders authority changes and an immediate in-memory
        // boundary under one mutex. Never hold one over real network I/O.
        let mut state = self.state()?;
        let mut dispatched_at = None;
        let receipt = state.ledger.consume_at(reserve, request, || {
            let now = clock();
            dispatched_at = Some(now);
            now
        })?;
        let outcome = state.transport.attempt(receipt)?;
        if outcome == MockOutcome::RateLimited {
            // Fixture-only trusted feedback: impose a local cooldown and
            // retire pending grants in that shared pool. Do not mint a
            // provider reading, replenish any units, or remove tombstones.
            let pool = match &state.transport.binding.billing {
                Billing::NoOverageSubscription { pool } => pool,
                _ => unreachable!("the fixture transport is subscription-only"),
            };
            let mut ledger = state.ledger.state()?;
            let p = ledger.pools.get_mut(pool).ok_or(HoldError::QuotaUnknown)?;
            let now = dispatched_at.expect("the ledger sampled a dispatch attempt");
            p.retry_after = p.retry_after.max(Some(now + FIXTURE_RETRY_AFTER));
            ledger.held.retain(|_, hold| !hold.matches_pool(pool));
        }
        Ok(outcome)
    }

    fn assert_no_send(&self) {
        assert!(self.state().unwrap().transport.calls.is_empty());
    }
}

fn request() -> Confirmation {
    Confirmation {
        id: "first-send".into(),
        route: RouteSlot {
            scope: "test-project".into(),
            model: "test-model".into(),
            channel: "in-memory-only".into(),
        },
        thread: ThreadSlot {
            scope: "test-project".into(),
            thread: "bound-thread".into(),
        },
        draft_revision: 1,
        binding_revision: 1,
        isolation_policy: "test-policy".into(),
        allowance_units: 1,
    }
}

fn reading(now: Instant, revision: u64, units: u64) -> PoolReading {
    PoolReading {
        id: "test-pool".into(),
        revision,
        observed_at: now,
        windows: vec![
            WindowReading {
                name: "rolling".into(),
                epoch: 1,
                remaining_units: units,
                resets_at: now + Duration::from_secs(45),
            },
            WindowReading {
                name: "monthly".into(),
                epoch: 1,
                remaining_units: units,
                resets_at: now + Duration::from_secs(200),
            },
        ],
        retry_after: None,
    }
}

fn expiry(now: Instant) -> Instant {
    now + Duration::from_secs(15)
}

fn grant(host: &FixtureHost, request: &Confirmation, now: Instant) -> Reservation {
    host.reserve(request.clone(), now, expiry(now)).unwrap()
}

#[test]
fn parallel_exact_dispatch_enters_bound_mock_transport_once() {
    let c = request();
    let now = Instant::now();
    let host = FixtureHost::new(&c, now, 1, []);
    let reserve = grant(&host, &c, now);
    let barrier = Barrier::new(16);
    let results = std::thread::scope(|scope| {
        (0..16)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    host.dispatch(Some(&reserve), &c, || now)
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|join| join.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(
        results
            .iter()
            .filter(|r| **r == Ok(MockOutcome::Completed))
            .count(),
        1,
    );
    assert_eq!(
        results
            .iter()
            .filter(|r| **r == Err(HoldError::Replay.into()))
            .count(),
        15,
    );
    let state = host.state().unwrap();
    assert_eq!(
        state.transport.calls,
        [DispatchReceipt {
            binding: state.transport.binding.clone(),
            confirmation: c,
        }],
    );
}

#[test]
fn wrong_thread_send_or_channel_and_missing_or_foreign_permit_never_send() {
    let c = request();
    let now = Instant::now();
    let host = FixtureHost::new(&c, now, 1, []);
    let foreign = FixtureHost::new(&c, now, 1, []);
    let reserve = grant(&host, &c, now);
    let foreign_reserve = grant(&foreign, &c, now);
    for candidate in [None, Some(&foreign_reserve)] {
        assert_eq!(
            host.dispatch(candidate, &c, || now),
            Err(HoldError::Unknown.into()),
        );
    }
    let mut wrong_thread = c.clone();
    wrong_thread.thread.thread = "other-thread".into();
    let mut wrong_channel = c.clone();
    wrong_channel.route.channel = "unbound-channel".into();
    let mut wrong_scope = c.clone();
    wrong_scope.route.scope = "other-project".into();
    wrong_scope.thread.scope = "other-project".into();
    let wrong_send = Confirmation {
        id: "other-send".into(),
        ..c.clone()
    };
    for wrong in [wrong_thread, wrong_channel, wrong_scope, wrong_send] {
        assert_eq!(
            host.dispatch(Some(&reserve), &wrong, || now),
            Err(HoldError::Drift.into()),
        );
    }
    host.assert_no_send();
    foreign.assert_no_send();
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Ok(MockOutcome::Completed),
    );
}

#[test]
fn changed_draft_binding_or_quota_revision_never_send() {
    let c = request();
    let now = Instant::now();
    for change in 0..3 {
        let host = FixtureHost::new(&c, now, 1, []);
        let reserve = grant(&host, &c, now);
        {
            let state = host.state().unwrap();
            match change {
                0 => state.ledger.publish_draft(c.thread.clone(), 2).unwrap(),
                1 => state
                    .ledger
                    .publish_binding(c.route.clone(), 2, None)
                    .unwrap(),
                2 => state
                    .ledger
                    .publish_pool_at(reading(now, 2, 1), || now)
                    .unwrap(),
                _ => unreachable!(),
            }
        }
        assert_eq!(
            host.dispatch(Some(&reserve), &c, || now),
            Err(HoldError::Drift.into()),
        );
        assert_eq!(
            host.dispatch(Some(&reserve), &c, || now),
            Err(HoldError::Replay.into()),
        );
        host.assert_no_send();
    }
}

#[test]
fn admitted_route_cannot_fall_back_to_an_old_transport_binding() {
    let mut c = request();
    let now = Instant::now();
    let host = FixtureHost::new(&c, now, 1, []);
    c.binding_revision = 2;
    {
        let state = host.state().unwrap();
        let new_binding = Binding {
            revision: 2,
            ..state.transport.binding.clone()
        };
        state
            .ledger
            .publish_binding(c.route.clone(), 2, Some(new_binding))
            .unwrap();
    }
    let reserve = grant(&host, &c, now);
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Err(DispatchError::TransportNotBound),
    );
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Err(HoldError::Replay.into()),
    );
    host.assert_no_send();
}

#[test]
fn unsupported_paid_or_missing_pool_authority_never_reaches_transport() {
    let c = request();
    let now = Instant::now();
    let missing = FixtureHost::new(&c, now, 1, []);
    // Simulate a host that has lost its trusted quota facts entirely.
    missing.state().unwrap().ledger.state().unwrap().pools.clear();
    assert!(matches!(
        missing.reserve(c.clone(), now, expiry(now)),
        Err(HoldError::QuotaUnknown),
    ));
    assert_eq!(
        missing.dispatch(None, &c, || now),
        Err(HoldError::Unknown.into()),
    );
    missing.assert_no_send();

    let paid = FixtureHost::new(&c, now, 1, []);
    let c = Confirmation {
        binding_revision: 2,
        ..c
    };
    paid.state()
        .unwrap()
        .ledger
        .publish_binding(
            c.route.clone(),
            c.binding_revision,
            Some(Binding {
                revision: c.binding_revision,
                isolation_policy: c.isolation_policy.clone(),
                billing: Billing::UnsupportedPaid,
            }),
        )
        .unwrap();
    assert!(matches!(
        paid.reserve(c.clone(), now, expiry(now)),
        Err(HoldError::UnsupportedPaid),
    ));
    assert_eq!(
        paid.dispatch(None, &c, || now),
        Err(HoldError::Unknown.into()),
    );
    paid.assert_no_send();
}

#[test]
fn expiry_and_known_cooldown_stop_before_entering_mock_transport() {
    let c = request();
    let now = Instant::now();
    let expired = FixtureHost::new(&c, now, 1, []);
    let original = grant(&expired, &c, now);
    assert_eq!(
        expired.dispatch(Some(&original), &c, || {
            assert!(matches!(
                expired.0.try_lock(),
                Err(std::sync::TryLockError::WouldBlock),
            ));
            expiry(now)
        }),
        Err(HoldError::Expired.into()),
    );
    assert_eq!(
        expired.dispatch(Some(&original), &c, || now),
        Err(HoldError::Replay.into()),
    );
    expired.assert_no_send();

    let limited = FixtureHost::new(&c, now, 1, []);
    let original = grant(&limited, &c, now);
    let mut fresh = reading(now, 2, 1);
    fresh.retry_after = Some(now + FIXTURE_RETRY_AFTER);
    limited
        .state()
        .unwrap()
        .ledger
        .publish_pool_at(fresh, || now)
        .unwrap();
    assert_eq!(
        limited.dispatch(Some(&original), &c, || now),
        Err(HoldError::QuotaBackoff.into()),
    );
    limited.assert_no_send();
}

#[test]
fn observed_429_never_retries_or_replenishes_and_retires_other_held_grants() {
    let c = request();
    let now = Instant::now();
    let host = FixtureHost::new(&c, now, 2, [MockOutcome::RateLimited]);
    let reserve = grant(&host, &c, now);
    let queued = Confirmation {
        id: "already-held".into(),
        thread: ThreadSlot {
            scope: c.thread.scope.clone(),
            thread: "another-bound-thread".into(),
        },
        ..c.clone()
    };
    host.state()
        .unwrap()
        .ledger
        .publish_draft(queued.thread.clone(), queued.draft_revision)
        .unwrap();
    let queued_reserve = grant(&host, &queued, now);
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Ok(MockOutcome::RateLimited),
    );
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Err(HoldError::Replay.into()),
    );
    assert_eq!(
        host.dispatch(Some(&queued_reserve), &queued, || now + FIXTURE_RETRY_AFTER),
        Err(HoldError::Replay.into()),
    );
    let fresh = Confirmation {
        id: "fresh-human-grant".into(),
        ..c
    };
    assert!(matches!(
        host.reserve(fresh.clone(), now, expiry(now)),
        Err(HoldError::QuotaBackoff),
    ));
    assert_eq!(host.state().unwrap().transport.calls.len(), 1);
    let after = now + FIXTURE_RETRY_AFTER;
    let permit = grant(&host, &fresh, after);
    assert_eq!(
        host.dispatch(Some(&permit), &fresh, || after),
        Ok(MockOutcome::Completed),
    );
    let beyond = Confirmation {
        id: "no-inferred-refund".into(),
        ..fresh
    };
    assert!(matches!(
        host.reserve(beyond, after, expiry(after)),
        Err(HoldError::QuotaExhausted),
    ));
    assert_eq!(host.state().unwrap().transport.calls.len(), 2);
}

#[test]
fn transport_failure_is_terminal_and_does_not_assume_refund() {
    let c = request();
    let now = Instant::now();
    let host = FixtureHost::new(&c, now, 1, [MockOutcome::TransportFailed]);
    let reserve = grant(&host, &c, now);
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Ok(MockOutcome::TransportFailed),
    );
    assert_eq!(
        host.dispatch(Some(&reserve), &c, || now),
        Err(HoldError::Replay.into()),
    );
    let fresh = Confirmation {
        id: "new-approval".into(),
        ..c
    };
    assert!(matches!(
        host.reserve(fresh, now, expiry(now)),
        Err(HoldError::QuotaExhausted),
    ));
    assert_eq!(host.state().unwrap().transport.calls.len(), 1);
}
