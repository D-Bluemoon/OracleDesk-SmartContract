//! #509: admin and availability flags live under separate keys with separate
//! bounded rings, so availability toggles can never exhaust or overwrite the
//! admin moderation state.

use super::test_fixture::*;
use super::*;

fn fraud(env: &Env) -> Symbol {
    sym(env, "fraud")
}

fn unavail(env: &Env) -> Symbol {
    sym(env, AVAILABILITY_REASON)
}

fn verdict(fx: &Fx, id: u64) -> TraceVerdict {
    fx.client.trace_verdict(&id, &hash(&fx.env, 1))
}

fn admin_flag(fx: &Fx, id: u64) -> Option<TraceFlag> {
    fx.env.as_contract(&fx.client.address, || {
        fx.env.storage().persistent().get(&DataKey::Flag(id))
    })
}

/// One availability toggle (report or clear), respecting the rate limit.
fn toggle(fx: &Fx, id: u64, i: u32) {
    advance(&fx.env, AVAIL_MIN_TOGGLE_SECS);
    if i.is_multiple_of(2) {
        fx.client.report_unavailable(&fx.reporter, &id);
    } else {
        fx.client.clear_unavailable(&fx.reporter, &id);
    }
}

fn reason(env: &Env, i: u32) -> Symbol {
    Symbol::new(env, &std::format!("r{i}"))
}

/// `n` admin writes alternating flag/unflag, with reason `r{seq}`.
fn admin_writes(fx: &Fx, id: u64, n: u32) {
    for i in 0..n {
        if i.is_multiple_of(2) {
            fx.client.flag_trace(&id, &reason(&fx.env, i));
        } else {
            fx.client.unflag_trace(&id, &reason(&fx.env, i));
        }
    }
}

#[test]
fn flag_history_availability_toggles_never_block_admin() {
    let fx = setup();
    let id = publish(&fx, 1);
    for i in 0..16 {
        toggle(&fx, id, i);
    }
    // 16 toggles used to fill the shared history: the admin flag still works.
    fx.client.flag_trace(&id, &fraud(&fx.env));
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(fraud(&fx.env)));
    assert_eq!(
        fx.client.trace_flag_window(&id),
        FlagWindow {
            oldest_seq: 0,
            next_seq: 1
        }
    );
    for i in 16..40 {
        toggle(&fx, id, i);
    }
    fx.client.unflag_trace(&id, &fraud(&fx.env));
    assert_eq!(fx.client.trace_flag_window(&id).next_seq, 2);
}

#[test]
fn flag_history_admin_ring_pages_by_absolute_sequence() {
    let fx = setup();
    let id = publish(&fx, 1);
    admin_writes(&fx, id, 40);
    assert_eq!(
        fx.client.trace_flag_window(&id),
        FlagWindow {
            oldest_seq: 24,
            next_seq: 40,
        }
    );
    // `start` below the window is clamped up to `oldest_seq`.
    let page = fx.client.trace_flags(&id, &0, &16);
    assert_eq!(page.len(), 16);
    for (k, flag) in page.iter().enumerate() {
        let seq = 24 + k as u32;
        assert_eq!(flag.reason, reason(&fx.env, seq));
        assert_eq!(flag.active, seq.is_multiple_of(2));
    }
    let tail = fx.client.trace_flags(&id, &30, &100);
    assert_eq!(tail.len(), 10);
    assert_eq!(tail.get(0).unwrap().reason, reason(&fx.env, 30));
    assert!(fx.client.trace_flags(&id, &40, &5).is_empty());
    // u32 arithmetic in paging saturates instead of overflowing.
    assert_eq!(fx.client.trace_flags(&id, &35, &u32::MAX).len(), 5);
}

#[test]
fn flag_history_report_does_not_touch_admin_flag() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.flag_trace(&id, &fraud(&fx.env));
    let before = admin_flag(&fx, id);
    fx.client.report_unavailable(&fx.reporter, &id);
    assert_eq!(admin_flag(&fx, id), before);
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(fraud(&fx.env)));
    assert_eq!(fx.client.get_trace_flag(&id), before);
    assert!(fx.client.get_availability_flag(&id).unwrap().active);
}

#[test]
fn flag_history_admin_flag_survives_report_clear_cycle() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.flag_trace(&id, &fraud(&fx.env));
    let before = admin_flag(&fx, id);
    fx.client.report_unavailable(&fx.reporter, &id);
    advance(&fx.env, AVAIL_MIN_TOGGLE_SECS);
    fx.client.clear_unavailable(&fx.reporter, &id);
    assert_eq!(admin_flag(&fx, id), before);
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(fraud(&fx.env)));
    // Admin history holds only the admin write.
    assert_eq!(fx.client.trace_flag_window(&id).next_seq, 1);
}

#[test]
fn flag_history_admin_reflag_with_unavail_cannot_be_cleared_by_reporter() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.report_unavailable(&fx.reporter, &id);
    fx.client.flag_trace(&id, &unavail(&fx.env));
    advance(&fx.env, AVAIL_MIN_TOGGLE_SECS);
    assert_eq!(
        fx.client.try_clear_unavailable(&fx.reporter, &id),
        Err(Ok(Error::NotAvailabilityFlag))
    );
    assert!(admin_flag(&fx, id).unwrap().active);
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(unavail(&fx.env)));
}

#[test]
fn flag_history_availability_ring_keeps_last_eight() {
    let fx = setup();
    let id = publish(&fx, 1);
    for i in 0..12 {
        toggle(&fx, id, i);
    }
    let ring = fx.client.trace_availability_flags(&id);
    assert_eq!(ring.len(), AVAIL_HISTORY_SLOTS);
    // Toggles 4..12, oldest first: even = report (active), odd = clear.
    for (k, flag) in ring.iter().enumerate() {
        assert_eq!(flag.active, (4 + k) % 2 == 0);
    }
    let times: std::vec::Vec<u64> = ring.iter().map(|f| f.flagged_at).collect();
    assert!(
        times.windows(2).all(|w| w[0] < w[1]),
        "ring not oldest-first"
    );
    // No admin history was consumed.
    assert_eq!(fx.client.trace_flag_window(&id).next_seq, 0);
    assert!(fx.client.trace_flags(&id, &0, &16).is_empty());
}

#[test]
fn flag_history_availability_verdict_and_clear() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.report_unavailable(&fx.reporter, &id);
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(unavail(&fx.env)));
    assert!(fx.client.get_trace_flag(&id).unwrap().active);
    advance(&fx.env, AVAIL_MIN_TOGGLE_SECS);
    fx.client.clear_unavailable(&fx.reporter, &id);
    assert_eq!(verdict(&fx, id), TraceVerdict::Valid);
    assert!(!fx.client.get_trace_flag(&id).unwrap().active);
    assert_eq!(admin_flag(&fx, id), None);
}

#[test]
fn flag_history_legacy_full_history_keeps_working() {
    let fx = setup();
    let id = publish(&fx, 1);
    // Pre-upgrade state: 16 used slots (some availability toggles), count 16.
    fx.env.as_contract(&fx.client.address, || {
        let p = fx.env.storage().persistent();
        for i in 0..16u32 {
            let flag = TraceFlag {
                reason: if i % 3 == 0 {
                    unavail(&fx.env)
                } else {
                    reason(&fx.env, i)
                },
                flagged_at: i as u64,
                active: i % 2 == 0,
            };
            p.set(&DataKey::FlagHistory(id, i), &flag);
        }
        p.set(&DataKey::FlagHistoryCount(id), &16u32);
    });
    assert_eq!(fx.client.trace_flags(&id, &0, &16).len(), 16);

    fx.client.flag_trace(&id, &fraud(&fx.env));
    assert_eq!(
        fx.client.trace_flag_window(&id),
        FlagWindow {
            oldest_seq: 1,
            next_seq: 17,
        }
    );
    let page = fx.client.trace_flags(&id, &0, &16);
    assert_eq!(page.get(0).unwrap().reason, reason(&fx.env, 1));
    assert_eq!(page.get(15).unwrap().reason, fraud(&fx.env)); // slot 0 overwritten
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(fraud(&fx.env)));
}

/// Pre-upgrade reporter flag: stored in the shared `Flag` with an owner.
fn write_legacy_reporter_flag(fx: &Fx, id: u64) {
    fx.env.as_contract(&fx.client.address, || {
        let p = fx.env.storage().persistent();
        let flag = TraceFlag {
            reason: unavail(&fx.env),
            flagged_at: T0,
            active: true,
        };
        p.set(&DataKey::Flag(id), &flag);
        p.set(&DataKey::FlagHistory(id, 0), &flag);
        p.set(&DataKey::FlagHistoryCount(id), &1u32);
        p.set(&DataKey::AvailabilityFlag(id), &fx.reporter);
        p.set(&DataKey::AvailabilityToggle(id), &T0);
    });
}

#[test]
fn flag_history_legacy_reporter_flag_clearable_by_owner() {
    let fx = setup();
    let id = publish(&fx, 1);
    write_legacy_reporter_flag(&fx, id);
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(unavail(&fx.env)));
    // It still means "unavailable", so it does not block consumption.
    assert!(fx.client.try_consume_trace(&fx.consumer, &id).is_ok());

    advance(&fx.env, AVAIL_MIN_TOGGLE_SECS);
    fx.client.clear_unavailable(&fx.reporter, &id);
    assert_eq!(verdict(&fx, id), TraceVerdict::Valid);
    assert!(!admin_flag(&fx, id).unwrap().active);
    assert!(!fx.client.get_availability_flag(&id).unwrap().active);
}

#[test]
fn flag_history_legacy_reporter_flag_migrates_on_next_report() {
    let fx = setup();
    let id = publish(&fx, 1);
    write_legacy_reporter_flag(&fx, id);
    advance(&fx.env, AVAIL_MIN_TOGGLE_SECS);
    fx.client.report_unavailable(&fx.reporter, &id);
    // The legacy copy is retired; the availability state is the only source.
    assert!(!admin_flag(&fx, id).unwrap().active);
    assert!(fx.client.get_availability_flag(&id).unwrap().active);
    assert_eq!(verdict(&fx, id), TraceVerdict::Flagged(unavail(&fx.env)));
    // A later admin flag with reason `unavail` is a real admin flag.
    fx.client.flag_trace(&id, &unavail(&fx.env));
    assert_eq!(
        fx.client.try_consume_trace(&fx.consumer, &id),
        Err(Ok(Error::TraceFlagged))
    );
}

#[test]
fn flag_history_extender_is_bounded() {
    let fx = setup();
    let plain = publish(&fx, 1);
    let busy = publish(&fx, 2);
    admin_writes(&fx, busy, 40);
    let base = fx.client.extend_traces(&soroban_sdk::vec![&fx.env, plain]);
    let n = fx.client.extend_traces(&soroban_sdk::vec![&fx.env, busy]);
    // Flag + FlagHistoryCount + one entry per ring slot.
    assert_eq!(n - base, 2 + FLAG_HISTORY_SLOTS);

    for i in 0..12 {
        toggle(&fx, busy, i);
    }
    let n2 = fx.client.extend_traces(&soroban_sdk::vec![&fx.env, busy]);
    // + AvailState, AvailabilityToggle, AvailHistoryCount, 8 slots
    // (12 toggles end on a clear, so no owner marker).
    assert_eq!(n2 - n, 3 + AVAIL_HISTORY_SLOTS);
    assert!(n2 - base <= 2 + FLAG_HISTORY_SLOTS + 3 + AVAIL_HISTORY_SLOTS);
}
