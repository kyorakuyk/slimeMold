use super::*;

fn local(scope: &str, thread: &str, id: &str) -> Confirmation {
    Confirmation {
        id: id.into(),
        route: RouteSlot { scope: scope.into(), model: "example".into(), channel: "safe".into() },
        thread: ThreadSlot { scope: scope.into(), thread: thread.into() },
        draft_revision: 1,
        binding_revision: 1,
        isolation_policy: "host-files".into(),
        allowance_units: 0,
    }
}

fn setup(ledger: &ReservationLedger, c: &Confirmation, billing: Billing) {
    ledger
        .publish_binding(c.route.clone(), c.binding_revision, Some(Binding {
            revision: c.binding_revision, isolation_policy: c.isolation_policy.clone(), billing,
        }))
        .unwrap();
    ledger.publish_draft(c.thread.clone(), c.draft_revision).unwrap();
}

fn plus(t: Instant, secs: u64) -> Instant {
    t + Duration::from_secs(secs)
}

fn subscribe(c: &mut Confirmation, units: u64) -> Billing {
    c.allowance_units = units;
    Billing::NoOverageSubscription { pool: "team-shared".into() }
}

fn meter(t: Instant, revision: u64, epoch: u64, month_units: u64, roll_units: u64) -> PoolReading {
    PoolReading {
        id: "team-shared".into(),
        revision,
        observed_at: t,
        windows: vec![
            WindowReading { name: "rolling".into(), epoch, remaining_units: roll_units, resets_at: plus(t, 45) },
            WindowReading { name: "monthly".into(), epoch: 1, remaining_units: month_units, resets_at: plus(t, 200) },
        ],
        retry_after: None,
    }
}

#[test]
fn real_clock_wrappers_can_consume_only_one_identical_confirmation() {
    let ledger = ReservationLedger::default();
    let c = local("project-a", "thread", "confirmation");
    setup(&ledger, &c, Billing::VerifiedZeroCash);
    let now = Instant::now();
    let r = ledger.reserve(c.clone(), now, plus(now, 15)).unwrap();
    let receipt = ledger.consume(&r, &c).unwrap();
    assert_eq!(receipt.binding.billing, Billing::VerifiedZeroCash);
    assert_eq!(receipt.confirmation, c);
    assert_eq!(ledger.consume(&r, &c), Err(HoldError::Replay));
    assert!(matches!(ledger.reserve(c, now, plus(now, 15)), Err(HoldError::Replay)));
}

#[test]
fn parallel_consume_produces_exactly_one_receipt() {
    let ledger = ReservationLedger::default();
    let c = local("project-a", "thread", "confirmation");
    setup(&ledger, &c, Billing::VerifiedZeroCash);
    let now = Instant::now();
    let r = ledger.reserve_at(c.clone(), now, plus(now, 60), || now).unwrap();
    let barrier = std::sync::Barrier::new(16);
    let outcomes = std::thread::scope(|scope| {
        (0..16)
            .map(|_| scope.spawn(|| {
                barrier.wait();
                ledger.consume_at(&r, &c, || now)
            }))
            .collect::<Vec<_>>().into_iter().map(|h| h.join().unwrap()).collect::<Vec<_>>()
    });
    assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(outcomes.iter().filter(|r| **r == Err(HoldError::Replay)).count(), 15);
}

#[test]
fn shared_pool_correctly_blocks_cross_project_overcommit_with_parallel_reserves() {
    let ledger = ReservationLedger::default();
    let mut a = local("project-a", "thread-a", "confirmation-a");
    let bill = subscribe(&mut a, 1);
    let mut b = local("project-b", "thread-b", "confirmation-b");
    subscribe(&mut b, 1);
    setup(&ledger, &a, bill.clone());
    setup(&ledger, &b, bill);
    let now = Instant::now();
    ledger.publish_pool(meter(now, 1, 1, 1, 5)).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            barrier.wait();
            ledger.reserve_at(a.clone(), now, plus(now, 20), || now)
        });
        let second = scope.spawn(|| {
            barrier.wait();
            ledger.reserve_at(b.clone(), now, plus(now, 20), || now)
        });
        [first.join().unwrap(), second.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(results.iter().filter(|r| matches!(r, Err(HoldError::QuotaExhausted))).count(), 1);
    let [ra, rb] = results;
    let (ok, denied) = match (ra, rb) { (Ok(x), Err(_)) => ((x, a), b), (Err(_), Ok(x)) => ((x, b), a), _ => unreachable!() };
    assert!(ledger.consume_at(&ok.0, &ok.1, || now).is_ok());
    assert!(matches!(ledger.reserve_at(denied, now, plus(now, 20), || now), Err(HoldError::QuotaExhausted)));
}

#[test]
fn expiration_is_terminal_and_does_not_keep_a_shared_hold() {
    let ledger = ReservationLedger::default();
    let mut a = local("p", "thread", "a");
    let bill = subscribe(&mut a, 1);
    setup(&ledger, &a, bill);
    let now = Instant::now();
    ledger.publish_pool_at(meter(now, 1, 1, 1, 1), || now).unwrap();
    let r = ledger.reserve_at(a.clone(), now, plus(now, 10), || now).unwrap();
    assert_eq!(ledger.consume_at(&r, &a, || plus(now, 10)), Err(HoldError::Expired));
    assert_eq!(ledger.consume_at(&r, &a, || now), Err(HoldError::Replay));
    let other = Confirmation { id: "b".into(), ..a };
    assert!(ledger.reserve_at(other, plus(now, 10), plus(now, 20), || plus(now, 10)).is_ok());
}

#[test]
fn wrong_scope_and_restarted_instance_do_not_consume_valid_grant() {
    let ledger = ReservationLedger::default();
    let other = ReservationLedger::default();
    let c = local("p", "t", "confirmation");
    setup(&ledger, &c, Billing::VerifiedZeroCash);
    setup(&other, &c, Billing::VerifiedZeroCash);
    let now = Instant::now();
    let r = ledger.reserve_at(c.clone(), now, plus(now, 15), || now).unwrap();
    let r_other = other.reserve_at(c.clone(), now, plus(now, 15), || now).unwrap();
    assert_eq!(other.consume_at(&r, &c, || now), Err(HoldError::Unknown));
    assert_eq!(ledger.consume_at(&r_other, &c, || now), Err(HoldError::Unknown));
    let wrong = local("wrong", "t", "confirmation");
    assert_eq!(ledger.consume_at(&r, &wrong, || now), Err(HoldError::Drift));
    assert!(ledger.consume_at(&r, &c, || now).is_ok());
}

#[test]
fn draft_and_route_changes_revoke_use_without_rebinding_to_another_model() {
    let ledger = ReservationLedger::default();
    let c = local("p", "t", "first");
    setup(&ledger, &c, Billing::VerifiedZeroCash);
    let now = Instant::now();
    let r = ledger.reserve_at(c.clone(), now, plus(now, 15), || now).unwrap();
    ledger.publish_draft(c.thread.clone(), 2).unwrap();
    assert_eq!(ledger.consume_at(&r, &c, || now), Err(HoldError::Drift));
    let updated = Confirmation { id: "second".into(), draft_revision: 2, ..c };
    let r = ledger.reserve_at(updated.clone(), now, plus(now, 15), || now).unwrap();
    ledger.publish_binding(updated.route.clone(), 2, None).unwrap();
    assert_eq!(ledger.consume_at(&r, &updated, || now), Err(HoldError::Drift));
    assert_eq!(ledger.publish_binding(updated.route, 1, None), Err(HoldError::Drift));
}

#[test]
fn quota_revision_or_backoff_drift_fails_closed_before_debit() {
    let ledger = ReservationLedger::default();
    let mut c = local("p", "t", "first");
    let bill = subscribe(&mut c, 1);
    setup(&ledger, &c, bill);
    let now = Instant::now();
    assert!(matches!(ledger.reserve_at(c.clone(), now, plus(now, 10), || now), Err(HoldError::QuotaUnknown)));
    ledger.publish_pool_at(meter(now, 1, 1, 1, 1), || now).unwrap();
    let r = ledger.reserve_at(c.clone(), now, plus(now, 10), || now).unwrap();
    let mut newer = meter(now, 2, 1, 1, 1);
    newer.retry_after = Some(plus(now, 5));
    ledger.publish_pool_at(newer, || now).unwrap();
    assert_eq!(ledger.consume_at(&r, &c, || now), Err(HoldError::QuotaBackoff));
    let c = Confirmation { id: "second".into(), ..c };
    assert!(matches!(ledger.reserve_at(c.clone(), now, plus(now, 10), || now), Err(HoldError::QuotaBackoff)));
    let r = ledger.reserve_at(c.clone(), now, plus(now, 10), || plus(now, 5)).unwrap();
    ledger.publish_pool_at(meter(now, 3, 1, 1, 1), || plus(now, 5)).unwrap();
    assert_eq!(ledger.consume_at(&r, &c, || plus(now, 5)), Err(HoldError::Drift));
}

#[test]
fn refreshed_same_epoch_cannot_refill_spent_budget_or_synthesize_reset() {
    let ledger = ReservationLedger::default();
    let mut c = local("p", "t", "first");
    let bill = subscribe(&mut c, 1);
    setup(&ledger, &c, bill);
    let now = Instant::now();
    ledger.publish_pool_at(meter(now, 1, 1, 1, 1), || now).unwrap();
    let r = ledger.reserve_at(c.clone(), now, plus(now, 10), || now).unwrap();
    ledger.consume_at(&r, &c, || now).unwrap();
    ledger.publish_pool_at(meter(now, 2, 1, 8, 8), || now).unwrap();
    let early_reset = meter(now, 3, 2, 8, 8);
    assert_eq!(ledger.publish_pool_at(early_reset, || now), Err(HoldError::Drift));
    let next = Confirmation { id: "second".into(), ..c };
    assert!(matches!(ledger.reserve_at(next.clone(), now, plus(now, 10), || now), Err(HoldError::QuotaExhausted)));
    let mut reading = meter(now, 3, 2, 88, 88);
    reading.windows[0].resets_at = plus(now, 90);
    let after = plus(now, 45);
    ledger.publish_pool_at(reading, || after).unwrap();
    assert!(matches!(ledger.reserve_at(next, after, plus(after, 5), || after), Err(HoldError::QuotaExhausted)));
}

#[test]
fn no_paid_permit_and_no_credit_like_units_for_zero_cash() {
    let ledger = ReservationLedger::default();
    let c = local("p", "t", "first");
    setup(&ledger, &c, Billing::UnsupportedPaid);
    let now = Instant::now();
    assert!(matches!(ledger.reserve_at(c.clone(), now, plus(now, 10), || now), Err(HoldError::UnsupportedPaid)));
    ledger.publish_binding(c.route.clone(), 2, Some(Binding {
        revision: 2, isolation_policy: "host-files".into(), billing: Billing::VerifiedZeroCash,
    })).unwrap();
    let wrong_units = Confirmation { binding_revision: 2, allowance_units: 1, ..c };
    assert!(matches!(ledger.reserve_at(wrong_units, now, plus(now, 10), || now), Err(HoldError::Invalid)));
}

#[test]
fn expiry_clock_is_sampled_under_the_authority_lock() {
    let ledger = ReservationLedger::default();
    let c = local("p", "t", "approval");
    setup(&ledger, &c, Billing::VerifiedZeroCash);
    let now = Instant::now();
    let r = ledger
        .reserve_at(c.clone(), now, plus(now, 1), || now)
        .unwrap();
    assert_eq!(
        ledger.consume_at(&r, &c, || {
            assert!(matches!(ledger.state.try_lock(), Err(std::sync::TryLockError::WouldBlock)));
            plus(now, 1)
        }),
        Err(HoldError::Expired)
    );
}
