"""Executable verification of the theorems in docs/fpmm-economics.md.

Standard library only; imports the exact-integer mirror of math.rs:

    python3 model/fpmm_bounds.py --quick       # CI: exhaustive small + 20k random
    python3 model/fpmm_bounds.py --full        # local: deeper search + 200k random
    python3 model/fpmm_bounds.py --self-test   # prove the search detects bad rounding
    python3 model/fpmm_bounds.py --table       # regenerate the recommendations + breaker drain tables
    python3 model/fpmm_bounds.py --write-regressions  # refresh model/regressions/fpmm_bounds.json

`--quick` and `--full` also compare the key numbers (s_min, drain costs,
worst void dust per H, LP fee income) against model/regressions/fpmm_bounds.json:
integers must match exactly, ratios within 1e-9 relative.

Notation (see the doc): a pool holds reserves (y, n); `M` is the number of
complete sets minted; the seed `S` is the initial `M`. Shares are conserved:
`y + (user yes) + cy == M` and `n + (user no) + cn == M`, where (cy, cn) are the
creator's seed shares. A single trader is modelled; several traders are
equivalent to one that holds all their shares, so it covers the reachable
pool states too.

Every theorem is checked two ways: exhaustively over small reserves
(coverage is printed) and randomly at magnitudes up to MAX_SETS.
"""

import argparse
import json
import os
import random
import sys
import time
from fractions import Fraction
from math import isqrt

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fpmm_model as fm  # noqa: E402

BPS = fm.BPS
FEES = (0, 1, 100, 1000)  # bps; 1000 is MAX_FEE_BPS in market-core
USDC = 10_000_000


class Violation(AssertionError):
    pass


def ensure(cond, msg):
    if not cond:
        raise Violation(msg)


# ---------------------------------------------------------------------------
# Single-trader transition system. State of the pool+trader:
#   (y, n, hy, hn) with `profit` (= collateral out - collateral in) carried
# alongside as a value so dominated paths can be pruned.
# ---------------------------------------------------------------------------


def apply_buy(st, yes, amt, fee):
    y, n, hy, hn, profit = st
    rb, ro = (y, n) if yes else (n, y)
    try:
        q = fm.calc_buy(rb, ro, amt, fee)
    except fm.MathError:
        return None
    if yes:
        return (q.new_reserve_bought, q.new_reserve_other, hy + q.shares_out, hn, profit - amt)
    return (q.new_reserve_other, q.new_reserve_bought, hy, hn + q.shares_out, profit - amt)


def apply_sell(st, yes, out, fee):
    y, n, hy, hn, profit = st
    rs, ro = (y, n) if yes else (n, y)
    try:
        q = fm.calc_sell(rs, ro, out, fee)
    except fm.MathError:
        return None
    if q.shares_in > (hy if yes else hn):
        return None
    if yes:
        return (q.new_reserve_sold, q.new_reserve_other, hy - q.shares_in, hn, profit + out)
    return (q.new_reserve_other, q.new_reserve_sold, hy, hn - q.shares_in, profit + out)


def check_no_risk_free_profit(y0, n0, st, where):
    """Theorem 2 (strong form). With A = max(y - y0, n - n0):
        guaranteed payoff  min(P_yes, P_no) = profit + min(hy, hn) <= -A <= 0
    where profit = collateral out - collateral in. It also pins the share
    bookkeeping: hy = dM - (y - y0), hn = dM - (n - n0) with dM = M - S."""
    y, n, hy, hn, profit = st
    a = max(y - y0, n - n0)
    ensure(a >= 0, f"{where}: both reserves below seed (k fell) {st}")
    ensure(profit + min(hy, hn) <= -a, f"{where}: risk-free profit {st} y0={y0} n0={n0}")
    ensure((hy + (y - y0)) == (hn + (n - n0)), f"{where}: share conservation {st}")
    # Void pays floor((hy+hn)/2) >= min(hy, hn), so it cannot rescue the claim.
    ensure(profit + (hy + hn) // 2 >= profit + min(hy, hn), where)


# ---------------------------------------------------------------------------
# 1. Exhaustive no-arbitrage / round trips
# ---------------------------------------------------------------------------


def exhaustive_round_trips(starts, fees=FEES, amounts=range(1, 11), max_ops=3):
    """BFS over every buy/sell sequence (<= max_ops operations, collateral
    amounts drawn from `amounts`) from each starting pool. Per
    (y, n, hy, hn) only the maximum profit is kept: continuations depend on
    nothing else, and a state first reached at an earlier depth with at least
    the same profit dominates a later arrival, so pruning loses no sequence."""
    visited = 0
    flat_states = 0
    for (y0, n0) in starts:
        for fee in fees:
            best = {(y0, n0, 0, 0): 0}
            frontier = dict(best)
            for _ in range(max_ops):
                nxt = {}
                for (y, n, hy, hn), profit in frontier.items():
                    st = (y, n, hy, hn, profit)
                    for yes in (True, False):
                        for a in amounts:
                            for ns in (apply_buy(st, yes, a, fee), apply_sell(st, yes, a, fee)):
                                if ns is None:
                                    continue
                                key, p = ns[:4], ns[4]
                                if p > nxt.get(key, -(10**30)):
                                    nxt[key] = p
                frontier = {}
                for key, p in nxt.items():
                    if p > best.get(key, -(10**30)):
                        best[key] = p
                        frontier[key] = p
                        visited += 1
                        check_no_risk_free_profit(y0, n0, key + (p,), f"start=({y0},{n0}) fee={fee}")
                        if key[2] == 0 and key[3] == 0:
                            flat_states += 1
                            ensure(p <= 0, f"flat round trip profits: {key} {p}")
                if not frontier:
                    break
    return visited, flat_states


def default_starts(max_reserve):
    starts = set()
    for s in (12, 30, max_reserve):
        for p in (100, 1000, 5000, 9000, 9900):
            try:
                r = fm.seed_reserves(s, p)
            except fm.MathError:
                continue
            starts.add((r.reserve_yes, r.reserve_no))
    for y, n in ((1, 1), (2, 7), (7, 2), (max_reserve, 1), (1, max_reserve), (max_reserve, max_reserve)):
        starts.add((y, n))
    return sorted(starts)


# ---------------------------------------------------------------------------
# 2. LP worst case (exhaustive)
# ---------------------------------------------------------------------------


def lp_payouts(seed, yes_bps, y, n):
    s = fm.seed_reserves(seed, yes_bps)
    pay_yes = s.creator_yes + y
    pay_no = s.creator_no + n
    # Two separate floors: the pool's claim and the creator's own redeem().
    pay_void = fm.settle_value("void", y, n) + fm.settle_value("void", s.creator_yes, s.creator_no)
    return pay_yes, pay_no, pay_void


def check_lp_state(seed, yes_bps, s0, y, n):
    k0 = s0.reserve_yes * s0.reserve_no
    ensure(y >= 1 and n >= 1, f"reserve hit zero ({y},{n})")
    ensure(y * n >= k0, f"k fell ({y},{n}) < {k0}")
    pay_yes, pay_no, pay_void = lp_payouts(seed, yes_bps, y, n)
    # Exact identities: the LP's loss under an outcome is the fall of that
    # outcome's pool reserve (the creator's seed shares make up the rest).
    ensure(seed - pay_yes == s0.reserve_yes - y, "loss_yes identity")
    ensure(seed - pay_no == s0.reserve_no - n, "loss_no identity")
    # Reserve floor from k: the winner's reserve cannot fall below ceil(k0/other).
    ensure(y >= -(-k0 // n) and n >= -(-k0 // y), "k floor")
    # Void: AM-GM gives y + n >= ceil(2 sqrt(k0)); two floors cost <= 1 unit.
    amgm = isqrt(4 * k0 - 1) + 1 if k0 > 0 else 0  # smallest s with s*s >= 4*k0
    cvoid = s0.creator_yes + s0.creator_no
    ensure(pay_void >= amgm // 2 + cvoid // 2, "void AM-GM bound")
    ensure(2 * (pay_void + 1) >= seed, f"void payout below S/2 - 1: {pay_void} seed={seed}")
    return pay_yes, pay_no, pay_void


def lp_worst_case_exhaustive(seeds=(150, 400), yes_bps_list=(100, 1000, 5000, 9000, 9900), fees=FEES,
                             amounts=(1, 2, 3, 5, 8, 13, 21, 34, 55), depth=3):
    """Enumerate every reachable pool state up to `depth` trades and compare
    the minimum LP payout per outcome against the closed forms."""
    states = 0
    worst = {}
    for seed in seeds:
        for p in yes_bps_list:
            s0 = fm.seed_reserves(seed, p)
            for fee in fees:
                seen = {(s0.reserve_yes, s0.reserve_no, 0, 0)}
                frontier = set(seen)
                lo = [10**30] * 3
                for _ in range(depth + 1):
                    nxt = set()
                    for (y, n, hy, hn) in frontier:
                        pays = check_lp_state(seed, p, s0, y, n)
                        lo = [min(a, b) for a, b in zip(lo, pays)]
                        for yes in (True, False):
                            for a in amounts:
                                st = (y, n, hy, hn, 0)
                                for ns in (apply_buy(st, yes, a, fee), apply_sell(st, yes, a, fee)):
                                    if ns is not None and ns[:4] not in seen:
                                        seen.add(ns[:4])
                                        nxt.add(ns[:4])
                    frontier = nxt
                states += len(seen)
                worst[(seed, p, fee)] = tuple(lo)
    return states, worst


# ---------------------------------------------------------------------------
# 3. Rounding is conservative (one-step dominance vs the exact-real model)
# ---------------------------------------------------------------------------


def check_one_step_dominance(rb, ro, amt, fee):
    f = Fraction(fee, BPS)
    try:
        q = fm.calc_buy(rb, ro, amt, fee)
    except fm.MathError:
        return False
    net_real = Fraction(amt) * (1 - f)  # real fee; integer fee is ceil'd, so net <= net_real
    ensure(q.net <= net_real, "ceil(fee) must not under-charge")
    cont_bought = Fraction(rb * ro, ro + q.net)  # continuous pool at the SAME integer net
    ensure(q.new_reserve_bought >= cont_bought, "buy: pool keeps less than continuous")
    ensure(q.shares_out <= rb + q.net - cont_bought, "buy: trader gets more than continuous")
    ensure(q.new_reserve_bought * q.new_reserve_other >= rb * ro, "buy: k fell")
    return True


def check_one_step_dominance_sell(rs, ro, out, fee):
    try:
        q = fm.calc_sell(rs, ro, out, fee)
    except fm.MathError:
        return False
    g_real = Fraction(out * BPS, BPS - fee)
    ensure(q.gross >= g_real, "ceil(gross) must not under-burn")
    # Continuous shares_in is increasing in gross, so the integer (larger
    # gross, then ceil'd new_sold) can only cost the seller more.
    cont_in = Fraction(rs * ro, ro - q.gross) + q.gross - rs
    ensure(q.shares_in >= cont_in, "sell: seller pays less than continuous")
    ensure(q.new_reserve_sold * q.new_reserve_other >= rs * ro, "sell: k fell")
    return True


# ---------------------------------------------------------------------------
# 4. Path splitting
# ---------------------------------------------------------------------------


def check_path_splitting(rb, ro, parts, fee):
    """Splitting `sum(parts)` of collateral into sequential buys of the same
    outcome never yields more shares than one buy of the total."""
    total = sum(parts)
    try:
        single = fm.calc_buy(rb, ro, total, fee).shares_out
    except fm.MathError:
        return False
    got, b, o = 0, rb, ro
    for c in parts:
        try:
            q = fm.calc_buy(b, o, c, fee)
        except fm.MathError:
            return True  # a part too small to buy anything: trader gets 0 for it
        got += q.shares_out
        b, o = q.new_reserve_bought, q.new_reserve_other
    ensure(got <= single, f"split buys beat single: {got} > {single} ({rb},{ro},{parts},{fee})")
    return True


def exhaustive_path_splitting(max_total=40):
    n = 0
    for fee in FEES:
        for rb in (3, 10, 50):
            for ro in (3, 10, 50):
                for total in range(2, max_total):
                    for first in range(1, total):
                        if check_path_splitting(rb, ro, [first, total - first], fee):
                            n += 1
    return n


# ---------------------------------------------------------------------------
# 5. Randomized checks at production magnitudes
# ---------------------------------------------------------------------------


def randomized_large(n=200_000, seed=2026):
    rng = random.Random(seed)
    runs = ops = 0
    while ops < n:
        s = rng.randint(100 * USDC, fm.MAX_SETS // 4)
        p = rng.choice((100, 500, 2500, 5000, 7500, 9500, 9900, rng.randint(100, 9900)))
        fee = rng.choice((0, 1, 30, 100, 300, 1000, rng.randint(0, 1000)))
        s0 = fm.seed_reserves(s, p)
        st = (s0.reserve_yes, s0.reserve_no, 0, 0, 0)
        runs += 1
        for _ in range(rng.randint(3, 30)):
            yes = rng.random() < 0.5
            ry, rn = st[0], st[1]
            rb, ro = (ry, rn) if yes else (rn, ry)
            ops += 1
            if rng.random() < 0.6:
                amt = rng.randint(1, max(1, min(fm.MAX_SETS // 8, 10 ** rng.randint(2, 15))))
                check_one_step_dominance(rb, ro, amt, fee)
                ns = apply_buy(st, yes, amt, fee)
                if ns and ns[0] + ns[1] + ns[2] + ns[3] < fm.MAX_SETS * 4:
                    st = ns
            else:
                out = rng.randint(1, max(1, ro // rng.choice((2, 10, 1000))))
                check_one_step_dominance_sell(rb, ro, out, fee)
                ns = apply_sell(st, yes, out, fee)
                if ns:
                    st = ns
            check_no_risk_free_profit(s0.reserve_yes, s0.reserve_no, st, f"random run {runs}")
            check_lp_state(s, p, s0, st[0], st[1])
        parts = [rng.randint(1, 10 ** rng.randint(3, 13)) for _ in range(rng.randint(2, 6))]
        check_path_splitting(s0.reserve_yes, s0.reserve_no, parts, fee)
    return runs, ops


# ---------------------------------------------------------------------------
# 6. Void dust
# ---------------------------------------------------------------------------


def void_dust_bound(trials=20_000, seed=5):
    """Dust left in the contract after every holder redeems a void market.
    Shares of each outcome sum to M, payouts are floor((a_i+b_i)/2) per
    recipient (holders, the creator, and the pool), so
        dust = M - sum floor((a_i+b_i)/2) = (#recipients with odd a_i+b_i)/2
    <= floor(H/2) for H recipients. Returns the worst dust observed per H."""
    rng = random.Random(seed)
    worst = {}
    for _ in range(trials):
        h = rng.randint(1, 40)
        m = rng.randint(h, 10_000)
        # random allocations of the M yes shares and M no shares over h recipients
        def split(total):
            cuts = sorted(rng.randint(0, total) for _ in range(h - 1))
            return [b - a for a, b in zip([0] + cuts, cuts + [total])]

        ys, ns = split(m), split(m)
        paid = sum((a + b) // 2 for a, b in zip(ys, ns))
        dust = m - paid
        odd = sum((a + b) % 2 for a, b in zip(ys, ns))
        ensure(dust * 2 == odd, "dust identity")
        ensure(dust <= h // 2, f"dust {dust} > H/2 for H={h}")
        worst[h] = max(worst.get(h, 0), dust)
    return worst


# ---------------------------------------------------------------------------
# Self-test: break the rounding rule and make sure the search notices
# ---------------------------------------------------------------------------


def self_test():
    real = fm.calc_buy

    def floor_buy(r_bought, r_other, collateral_in, fee_bps):
        # Deliberately wrong: new_bought rounds DOWN, so the trader gets one
        # extra share per trade and k can fall.
        if collateral_in <= 0 or r_bought <= 0 or r_other <= 0:
            raise fm.MathError("invalid input")
        fee = fm.mul_div_ceil(collateral_in, fee_bps, BPS)
        net = collateral_in - fee
        if net <= 0:
            raise fm.MathError("invalid input")
        new_other = r_other + net
        new_bought = fm.mul_div_floor(r_bought, r_other, new_other)
        shares_out = r_bought + net - new_bought
        if shares_out <= 0 or new_bought <= 0:
            raise fm.MathError("invalid input")
        return fm.BuyQuote(shares_out, fee, net, new_bought, new_other)

    fm.calc_buy = floor_buy
    try:
        try:
            exhaustive_round_trips(default_starts(30), fees=(0,), amounts=range(1, 8), max_ops=3)
        except Violation as e:
            return str(e)
        raise SystemExit("SELF-TEST FAILED: floor-rounded calc_buy was not detected")
    finally:
        fm.calc_buy = real


def self_test_split_fee():
    """Round the protocol share DOWN (the LP gets the sub-unit instead):
    F1's cumulative LP rounding bound must flag it."""
    real = fm.split_fee

    def floor_split(fee, share):
        protocol = fm.mul_div_floor(fee, share, BPS)
        return protocol, fee - protocol

    fm.split_fee = floor_split
    try:
        try:
            fee_search(default_starts(30), fees=(100,), shares=(5000,), amounts=range(1, 6), max_ops=2)
        except Violation as e:
            return str(e)
        raise SystemExit("SELF-TEST FAILED: floor-rounded split_fee was not detected")
    finally:
        fm.split_fee = real


def self_test_breaker():
    """Off-by-one breaker comparison (`> limit + 1` instead of `> limit`):
    B1's band containment must flag a trade landing at exactly band + 1."""
    real = fm.breaker_allows

    def loose(pre, post, ref, impact, band):
        if impact > 0 and abs(post - pre) > impact + 1:
            return False
        if band > 0 and abs(post - ref) > band + 1:
            return False
        return True

    fm.breaker_allows = loose
    try:
        try:
            # Deep pools: a 1-stroop trade moves the price only a few bps,
            # so some trade lands at exactly band + 1.
            breaker_round_trips([(1000, 1000), (1500, 700), (2000, 3000)], configs=((1, 2), (2, 3), (3, 5)),
                                fees=(0,), amounts=range(1, 9), max_ops=3, ledgers=1)
        except Violation as e:
            return str(e)
        raise SystemExit("SELF-TEST FAILED: off-by-one breaker comparison was not detected")
    finally:
        fm.breaker_allows = real


def self_tests():
    return {"calc_buy": self_test(), "split_fee": self_test_split_fee(), "breaker": self_test_breaker()}


# ---------------------------------------------------------------------------
# 7. Fee accounting: F1 conservation, F2 LP-with-fees, F3 creator self-trading
#    (docs/fpmm-economics.md §3.5, §4.1)
# ---------------------------------------------------------------------------

SHARES = (0, 1, 5000, 9999, 10000)  # protocol_share_bps search domain


def step(key, yes, buy, amt, fee, brk=None):
    """One trade from pool+trader state `key = (y, n, hy, hn)`. Returns
    `(new_key, d_profit, trade_fee)` or None when the contract would revert.
    `brk = (max_impact_bps, band_bps, ref_bps)` applies the breaker mirror."""
    st = key[:4] + (0,)
    ns = apply_buy(st, yes, amt, fee) if buy else apply_sell(st, yes, amt, fee)
    if ns is None:
        return None
    if brk is not None:
        impact, band, ref = brk
        pre = fm.price_yes_bps(key[0], key[1])
        post = fm.price_yes_bps(ns[0], ns[1])
        if not fm.breaker_allows(pre, post, ref, impact, band):
            return None
    y, n = key[0], key[1]
    rb, ro = (y, n) if yes else (n, y)
    trade_fee = fm.calc_buy(rb, ro, amt, fee).fee if buy else fm.calc_sell(rb, ro, amt, fee).fee
    return ns[:4], ns[4], trade_fee


def check_split(fee, share):
    """F1, one trade: exact split and LP rounding loss in [0, 1)."""
    p, lp = fm.split_fee(fee, share)
    ensure(p + lp == fee and 0 <= lp <= fee, f"split_fee not exact: {fee} {share} -> {p},{lp}")
    loss_scaled = fee * (BPS - share) - BPS * lp  # = BPS * (real LP share - lp)
    ensure(0 <= loss_scaled < BPS, f"LP rounding loss outside [0,1): fee={fee} s={share}")
    return p, lp


def fee_search(starts, fees=FEES, shares=SHARES, amounts=range(1, 9), max_ops=3):
    """Exhaustive search with fee balances. The objective kept per key is
    `profit + fee_lp` (the creator-as-trader's net, F3); it is additive per
    transition, so keeping the maximum per (y, n, hy, hn) is sound. Every
    transition is F1-checked; every kept state is checked for F1 totals,
    the fee/profit identity of Theorem 2's proof, F2 and the F3 bound.
    Returns coverage and, per (fee, share), the max flat `profit + fee_lp`."""
    states = transitions = 0
    flat_best = {}
    for (y0, n0) in starts:
        k0 = y0 * n0
        for fee in fees:
            for share in shares:
                # value: (objective, profit, fee_p, fee_lp, trades)
                best = {(y0, n0, 0, 0): (0, 0, 0, 0, 0)}
                frontier = dict(best)
                for _ in range(max_ops):
                    nxt = {}
                    for key, (_, profit, fp, fl, tr) in frontier.items():
                        for yes in (True, False):
                            for buy in (True, False):
                                for a in amounts:
                                    r = step(key, yes, buy, a, fee)
                                    if r is None:
                                        continue
                                    transitions += 1
                                    nk, dp, tf = r
                                    p_, l_ = check_split(tf, share)
                                    v = (profit + dp + fl + l_, profit + dp, fp + p_, fl + l_, tr + 1)
                                    if v[0] > nxt.get(nk, (-(10**30),))[0]:
                                        nxt[nk] = v
                    frontier = {}
                    for nk, v in nxt.items():
                        if v[0] > best.get(nk, (-(10**30),))[0]:
                            best[nk] = v
                            frontier[nk] = v
                            states += 1
                            check_fee_state(y0, n0, k0, share, nk, v)
                            if nk[2] == 0 and nk[3] == 0:
                                kk = (fee, share)
                                flat_best[kk] = max(flat_best.get(kk, -(10**30)), v[0])
                    if not frontier:
                        break
    return states, transitions, flat_best


def check_fee_state(y0, n0, k0, share, key, v):
    y, n, hy, hn = key
    obj, profit, fp, fl, tr = v
    total = fp + fl
    # F1 totals: conservation and cumulative LP rounding loss < #trades.
    loss_scaled = total * (BPS - share) - BPS * fl
    ensure(fp >= 0 and fl >= 0, "negative fee balance")
    ensure(0 <= loss_scaled and (loss_scaled < BPS * tr or (tr == 0 and loss_scaled == 0)),
           f"F1 cumulative LP rounding: {key} {v}")
    # Theorem 2's proof: -profit = dM + sum(fee), dM = hy + (y - y0).
    dm = hy + (y - y0)
    ensure(-profit == dm + total, f"fee/profit identity: {key} {v} y0={y0}")
    # F2: the LP's winner reserve keeps the k floor; fee income only adds.
    ensure(y + fl >= -(-k0 // n) and n + fl >= -(-k0 // y), "F2 LP-with-fees bound")
    # F3 (strong): creator-as-trader guaranteed payoff incl. LP fees
    #   profit + fee_lp + min(hy, hn) = -fee_p - max(y-y0, n-n0) <= 0.
    a = max(y - y0, n - n0)
    ensure(profit + fl + min(hy, hn) == -fp - a, f"F3 identity: {key} {v}")
    if hy == 0 and hn == 0:
        ensure(obj <= 0, f"F3: creator self-trading round trip profits: {key} {v}")


def s_min_table(flat_best, fees=FEES, shares=SHARES):
    """s_min(f): smallest protocol share in the domain at which no flat round
    trip nets the creator-as-trader a positive amount (`profit + fee_lp <= 0`),
    and s_strict(f): smallest share at which every round trip strictly costs."""
    out = {}
    for fee in fees:
        ok = [s for s in shares if flat_best.get((fee, s), 0) <= 0]
        strict = [s for s in shares if flat_best.get((fee, s), 0) < 0]
        out[str(fee)] = {"s_min": min(ok) if ok else None, "s_strict": min(strict) if strict else None,
                         "max_flat_net_at_s0": flat_best.get((fee, 0), 0)}
    return out


def lp_fee_income(p0, p1, fee, share, seed=100 * USDC):
    """Exact integer LP fee income when one buyer moves the YES price from
    p0 to p1 (bps) in a single buy, next to the closed form
        net = sqrt(k)(sqrt(r1) - sqrt(r0)),  lp = net * f/(BPS-f) * (BPS-s)/BPS
    with r = p/(1-p). Returns (lp_int, lp_real, collateral)."""
    s0 = fm.seed_reserves(seed, p0)
    rb, ro = s0.reserve_yes, s0.reserve_no
    lo, hi = 1, fm.MAX_SETS
    while lo < hi:
        mid = (lo + hi) // 2
        q = fm.calc_buy(rb, ro, mid, fee)
        if fm.price_yes_bps(q.new_reserve_bought, q.new_reserve_other) >= p1:
            hi = mid
        else:
            lo = mid + 1
    q = fm.calc_buy(rb, ro, lo, fee)
    _, lp = fm.split_fee(q.fee, share)
    real = Fraction(lo * fee, BPS) * Fraction(BPS - share, BPS)
    ensure(abs(lp - real) < 2, f"LP fee income off closed form: {lp} vs {float(real)}")
    return lp, real, lo


def fee_income_table():
    rows = {}
    for p0, p1 in ((5000, 6000), (5000, 9000), (1000, 5000), (100, 9900)):
        for fee in (0, 100, 1000):
            for share in (0, 5000, 10000):
                lp, real, vol = lp_fee_income(p0, p1, fee, share)
                rows[f"{p0}-{p1}/f{fee}/s{share}"] = {
                    "lp_fee": lp, "volume": vol,
                    "lp_fee_per_bps_move": lp / (p1 - p0),
                }
    return rows


# ---------------------------------------------------------------------------
# 8. Breakers: B1 band containment, B2 theorems under breakers, B3 drains
#    (docs/fpmm-economics.md §4.1)
# ---------------------------------------------------------------------------

BREAKERS = ((0, 0), (200, 500), (500, 1000), (1000, 2000))


def breaker_round_trips(starts, configs=((1, 2), (5, 10), (200, 500), (500, 1000)), fees=(0, 100),
                        amounts=range(1, 9), max_ops=3, ledgers=2):
    """Theorem 2 and B1 with breakers. State `(y, n, hy, hn, ref)`; a
    `next ledger` move resets `ref` to the current price (the band
    reference of market-core's `band_ref`: the ledger's first *successful*
    trade's pre-price, which equals the ledger-open price because failed
    trades revert). Up to `ledgers` ledgers, `max_ops` trades in total."""
    states = 0
    for (y0, n0) in starts:
        p_start = fm.price_yes_bps(y0, n0)
        for fee in fees:
            for impact, band in configs:
                best = {(y0, n0, 0, 0, p_start, 1): 0}
                frontier = dict(best)
                for _ in range(max_ops + ledgers - 1):
                    nxt = {}
                    for (y, n, hy, hn, ref, led), profit in frontier.items():
                        succ = []
                        if led < ledgers:
                            succ.append(((y, n, hy, hn, fm.price_yes_bps(y, n), led + 1), profit))
                        for yes in (True, False):
                            for buy in (True, False):
                                for a in amounts:
                                    r = step((y, n, hy, hn), yes, buy, a, fee, (impact, band, ref))
                                    if r is not None:
                                        succ.append((r[0] + (ref, led), profit + r[1]))
                        for nk, p in succ:
                            if p > nxt.get(nk, -(10**30)):
                                nxt[nk] = p
                    frontier = {}
                    for nk, p in nxt.items():
                        if p > best.get(nk, -(10**30)):
                            best[nk] = p
                            frontier[nk] = p
                            states += 1
                            y, n, hy, hn, ref, _ = nk
                            check_no_risk_free_profit(y0, n0, (y, n, hy, hn, p), f"breaker {impact}/{band}")
                            if hy == 0 and hn == 0:
                                ensure(p <= 0, "B2: flat round trip profits under breakers")
                            if band > 0:
                                ensure(abs(fm.price_yes_bps(y, n) - ref) <= band,
                                       f"B1: price left the band: {nk} band={band}")
                    if not frontier:
                        break
    return states


def breaker_path_splitting(max_total=25):
    """B2 / Theorem 3: split buys that pass the breaker never beat the
    unconstrained single buy of the total."""
    n = 0
    for fee in (0, 100, 1000):
        for impact, band in ((1, 2), (50, 100), (200, 500)):
            for rb in (3, 10, 50):
                for ro in (3, 10, 50):
                    ref = fm.price_yes_bps(rb, ro)
                    for total in range(2, max_total):
                        for first in range(1, total):
                            try:
                                single = fm.calc_buy(rb, ro, total, fee).shares_out
                            except fm.MathError:
                                continue
                            got, b, o = 0, rb, ro
                            for c in (first, total - first):
                                r = step((b, o, 0, 0), True, True, c, fee, (impact, band, ref))
                                if r is None:
                                    continue
                                got += r[0][2]
                                b, o = r[0][0], r[0][1]
                            ensure(got <= single, "B2: split under breaker beats single buy")
                            n += 1
    return n


def _max_allowed_buy(rb, ro, fee, impact, band, ref, target):
    """Largest YES buy the breaker admits from (rb, ro), or the smallest one
    that reaches `target` if that is admitted. 0 if none is admitted."""
    pre = fm.price_yes_bps(rb, ro)

    def post(c):
        try:
            q = fm.calc_buy(rb, ro, c, fee)
        except fm.MathError:
            return None
        return fm.price_yes_bps(q.new_reserve_bought, q.new_reserve_other)

    def ok(c):
        p = post(c)
        return p is not None and fm.breaker_allows(pre, p, ref, impact, band)

    # smallest c reaching target
    lo, hi = 1, fm.MAX_SETS
    while lo < hi:
        mid = (lo + hi) // 2
        p = post(mid)
        if p is not None and p >= target:
            hi = mid
        else:
            lo = mid + 1
    if post(lo) is not None and post(lo) >= target and ok(lo):
        return lo, True
    # smallest c the contract accepts at all (with a fee, tiny buys revert
    # because ceil(fee) consumes the whole input)
    c_min = 1
    while post(c_min) is None and c_min < 64:
        c_min += 1
    # largest admitted c (post price is non-decreasing in c)
    if post(c_min) is None or not ok(c_min):
        return 0, False
    lo, hi = c_min, lo
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if ok(mid):
            lo = mid
        else:
            hi = mid - 1
    return lo, False


def greedy_drain(y0, n0, fee, impact, band, target, max_ledgers=100_000):
    """Buy-only drain of the YES side from a flat start: every trade takes
    the largest step the breaker admits (or the smallest that reaches the
    target). Returns (ledgers, trades, collateral, (y, n)) or None if the
    breaker freezes the pool short of the target."""
    y, n = y0, n0
    ledgers = trades = spent = 0
    if fm.price_yes_bps(y, n) >= target:
        return 0, 0, 0, (y, n)
    while ledgers < max_ledgers:
        ledgers += 1
        ref = fm.price_yes_bps(y, n)
        moved = False
        while True:
            c, done = _max_allowed_buy(y, n, fee, impact, band, ref, target)
            if c == 0:
                break
            q = fm.calc_buy(y, n, c, fee)
            y, n = q.new_reserve_bought, q.new_reserve_other
            trades += 1
            spent += c
            moved = True
            if done:
                return ledgers, trades, spent, (y, n)
        if not moved:
            return None
    return None


def min_ledgers_to_target(y0, n0, fee, impact, band, target, amounts=range(1, 161), max_ledgers=12):
    """Exact BFS for small pools over (y, n, ledger_ref) with per-ledger
    trade sequences of YES buys (collateral in `amounts`): the minimum number
    of ledgers to reach `target`, and the minimum collateral among sequences
    using that many ledgers. A state at or past the target is terminal, and
    a partial sequence already costing more than the best hit is pruned (it
    cannot become cheaper). None if unreachable."""
    if fm.price_yes_bps(y0, n0) >= target:
        return 0, 0
    layer = {(y0, n0): 0}
    for led in range(1, max_ledgers + 1):
        reached = {}
        best_hit = None
        for (y, n), cost in layer.items():
            ref = fm.price_yes_bps(y, n)
            inside = {(y, n): cost}
            todo = [(y, n)]
            while todo:
                b, o = todo.pop()
                c0 = inside[(b, o)]
                for a in amounts:
                    c1 = c0 + a
                    if best_hit is not None and c1 >= best_hit:
                        break
                    r = step((b, o, 0, 0), True, True, a, fee, (impact, band, ref))
                    if r is None:
                        continue
                    nk = (r[0][0], r[0][1])
                    if fm.price_yes_bps(*nk) >= target:
                        best_hit = c1 if best_hit is None else min(best_hit, c1)
                        continue
                    if c1 < inside.get(nk, 10**30):
                        inside[nk] = c1
                        todo.append(nk)
            for k, c in inside.items():
                if c < reached.get(k, 10**30):
                    reached[k] = c
        if best_hit is not None:
            return led, best_hit
        if reached == layer:
            return None
        layer = reached
    return None


def check_greedy_vs_bfs(quick=True):
    """The production table uses the greedy drain; on small pools it must
    use exactly as many ledgers as the exact BFS minimum, never be cheaper
    than the BFS minimum cost (that would mean the BFS is wrong), and agree
    on reachability."""
    n = 0
    pools = ((40, 40), (90, 10)) if quick else ((40, 40), (60, 20), (90, 10), (25, 75))
    for (y0, n0) in pools:
        for fee in ((100,) if quick else (0, 100)):
            for impact, band in ((0, 0), (500, 1000), (1000, 2000), (2000, 3000)):
                for target in ((6000,) if quick else (6000, 7500)):
                    exact = min_ledgers_to_target(y0, n0, fee, impact, band, target)
                    g = greedy_drain(y0, n0, fee, impact, band, target, max_ledgers=50)
                    if exact is None or g is None:
                        ensure((exact is None) == (g is None) or exact is None,
                               f"reachability differs: {(y0, n0, fee, impact, band, target)} {exact} {g}")
                        n += 1
                        continue
                    ensure(g[0] == exact[0], f"greedy ledgers {g[0]} != BFS {exact[0]} "
                                             f"for {(y0, n0, fee, impact, band, target)}")
                    ensure(g[2] >= exact[1], "greedy cheaper than the exact BFS minimum")
                    n += 1
    return n


def drain_table(seed=100 * USDC, fee=100):
    """B3: minimum ledgers / trades / collateral to push the YES price from
    p0 to a target under each breaker config, and the LP loss if YES then
    wins. One Stellar ledger closes about every 5 s."""
    rows = {}
    for impact, band in BREAKERS:
        for p0 in (100, 1000, 5000):
            s0 = fm.seed_reserves(seed, p0)
            for target in (9000, 9900):
                g = greedy_drain(s0.reserve_yes, s0.reserve_no, fee, impact, band, target)
                key = f"{impact}/{band}/p0={p0}/to={target}"
                if g is None:
                    rows[key] = None
                    continue
                led, tr, spent, (y, n) = g
                rows[key] = {"ledgers": led, "trades": tr, "collateral": spent,
                             "lp_loss_if_yes": s0.reserve_yes - y}
    return rows


# ---------------------------------------------------------------------------
# 9. Void settlement transfers per party (docs/fpmm-economics.md §5.1)
# ---------------------------------------------------------------------------


def _compositions(total, parts):
    if parts == 1:
        yield (total,)
        return
    for first in range(total + 1):
        for rest in _compositions(total - first, parts - 1):
            yield (first,) + rest


def _finalize(m, claims, claimed, fee_p, fee_lp):
    """Mirror of math.rs finalize_residual + finalize_sweep for a Void
    market. claims[-2] is the pool, claims[-1] the creator's seed shares;
    `claimed[i]` says whether recipient i redeemed before finalize. The
    pool claim pays `fee_lp` with it (apply_pool_claim)."""
    paid = sum(fm.settle_value("void", a, b) for (a, b), c in zip(claims[:-2], claimed[:-2]) if c)
    oy = sum(a for (a, _), c in zip(claims[:-2], claimed[:-2]) if not c)
    on = sum(b for (_, b), c in zip(claims[:-2], claimed[:-2]) if not c)
    sa, sb = claims[-1]
    if claimed[-1]:
        paid += fm.settle_value("void", sa, sb)
    else:
        oy, on = oy + sa, on + sb
    py, pn = claims[-2]
    lp_claimed = claimed[-2]
    if lp_claimed:
        paid += fm.settle_value("void", py, pn)
    unclaimed_user = fm.settle_upper("void", oy, on)
    lp_claim = 0 if lp_claimed else fm.settle_value("void", py, pn)
    dust = m - paid - unclaimed_user - lp_claim
    ensure(dust >= 0, "finalize residual negative")
    lp_fees_left = 0 if lp_claimed else fee_lp
    sweep = dust + unclaimed_user + lp_claim + fee_p + lp_fees_left
    return dust, sweep, unclaimed_user, lp_claim, lp_fees_left


def void_transfers(max_h=4, full_alloc_limit=40_000, max_m=60):
    """Per-party gain/loss of Void settlement against the exact (yes+no)/2.
    (1) Every allocation of M YES and M NO shares over H holders + pool +
    creator seed (seed one-sided, as `seed_reserves` makes it) is enumerated
    while the count stays under `full_alloc_limit`; (2) for every M <= max_m
    every parity pattern is enumerated with a constructed witness. Checks:
    each party loses in [0, 1/2] (never gains), the LP's two floors lose <= 1
    stroop in total, dust == #odd/2, and dust == finalize sweep - fees -
    unclaimed - lp claim for every subset of claimants. Returns the worst
    dust per H and the number of allocations checked."""
    worst = {}
    checked = 0
    fee_p, fee_lp = 7, 3  # arbitrary fee balances: they must pass through untouched
    for h in range(1, max_h + 1):
        r = h + 2
        # (1) full enumeration
        m = 1
        while True:
            comps = list(_compositions(m, r))
            if len(comps) ** 2 > full_alloc_limit or m > max_m:
                break
            for ys in comps:
                for ns in comps:
                    if ys[-1] and ns[-1]:
                        continue  # seed shares are one-sided
                    claims = list(zip(ys, ns))
                    _check_alloc(m, claims, fee_p, fee_lp, worst, h)
                    checked += 1
            m += 1
        # (2) parity patterns with a witness, every M <= max_m
        for m in range(1, max_m + 1):
            for mask in range(1 << r):
                odd = [(mask >> i) & 1 for i in range(r)]
                if sum(odd) % 2 or sum(odd) > 2 * m:
                    continue
                claims = _witness(m, odd)
                if claims is None:
                    continue
                _check_alloc(m, claims, fee_p, fee_lp, worst, h)
                checked += 1
        ensure(worst[h] <= r // 2, f"dust {worst[h]} > floor(R/2) for H={h}")
    return worst, checked


def _witness(m, odd):
    """An allocation of M yes / M no over len(odd) recipients whose a_i+b_i
    parities are `odd` (the last recipient, the seed, one-sided). The k odd
    recipients split into k/2 holding one YES and k/2 holding one NO; the
    remaining M - k/2 of each go to recipient 0 (a holder), adding an even
    count. Needs k/2 <= M; None otherwise."""
    r = len(odd)
    idx = sorted((i for i in range(r) if odd[i]), key=lambda i: -i)  # seed first
    k = len(idx)
    if k % 2 or k // 2 > m:
        return None
    ys, ns = [0] * r, [0] * r
    for t, i in enumerate(idx):
        if t < k // 2:
            ys[i] += 1
        else:
            ns[i] += 1
    ys[0] += m - k // 2
    ns[0] += m - k // 2
    return list(zip(ys, ns))


def _check_alloc(m, claims, fee_p, fee_lp, worst, h):
    ensure(sum(a for a, _ in claims) == m and sum(b for _, b in claims) == m, "allocation sums")
    halves = []  # per-party loss in half-stroops vs exact (a+b)/2
    for a, b in claims:
        loss2 = (a + b) - 2 * fm.settle_value("void", a, b)
        ensure(loss2 in (0, 1), f"party loss {loss2}/2 outside [0, 1/2]")
        halves.append(loss2)
    ensure(halves[-2] + halves[-1] <= 2, "LP's two floors lose more than 1 stroop")
    odd = sum(halves)
    dust_all = m - sum(fm.settle_value("void", a, b) for a, b in claims)
    ensure(2 * dust_all == odd, "dust != #odd/2")
    worst[h] = max(worst.get(h, 0), dust_all)
    r = len(claims)
    for mask in (0, (1 << r) - 1, 1, 1 << (r - 2), (1 << r) - 2):
        claimed = [(mask >> i) & 1 == 1 for i in range(r)]
        dust, sweep, unclaimed, lp_claim, lp_left = _finalize(m, claims, claimed, fee_p, fee_lp)
        ensure(dust == sweep - fee_p - lp_left - unclaimed - lp_claim, "dust != sweep - fees - unclaimed")
        ensure(0 <= dust <= dust_all, "finalize dust above the all-claimed dust")
        if all(claimed):
            ensure(dust == dust_all, "all-claimed finalize dust != #odd/2")


# ---------------------------------------------------------------------------
# 10. Regression thresholds (model/regressions/fpmm_bounds.json)
# ---------------------------------------------------------------------------

REGRESSIONS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "regressions", "fpmm_bounds.json")


def regression_numbers(s_min, worst_dust):
    return {
        "schema_version": 1,
        "s_min": s_min,
        "void_worst_dust_per_h": {str(k): v for k, v in sorted(worst_dust.items())},
        "drain": drain_table(),
        "lp_fee_income": fee_income_table(),
    }


def compare_regressions(got, want, path="$"):
    """Integers (and None/str/bool) must match exactly; floats within 1e-9
    relative. Returns a list of drift messages."""
    out = []
    if isinstance(want, dict) and isinstance(got, dict):
        for k in sorted(set(want) | set(got)):
            if k not in got or k not in want:
                out.append(f"{path}.{k}: key {'missing' if k not in got else 'unexpected'}")
                continue
            out += compare_regressions(got[k], want[k], f"{path}.{k}")
        return out
    if isinstance(want, float) or isinstance(got, float):
        if not isinstance(got, (int, float)) or not isinstance(want, (int, float)):
            return [f"{path}: {got!r} != {want!r}"]
        if abs(got - want) > 1e-9 * max(abs(want), 1e-300):
            out.append(f"{path}: {got!r} drifted from {want!r}")
        return out
    if got != want:
        out.append(f"{path}: {got!r} != {want!r}")
    return out


# ---------------------------------------------------------------------------
# Recommendations table (exact integer simulation)
# ---------------------------------------------------------------------------


def adverse_scenario(seed, p0, fee, target_bps):
    """A whale buys outcome `o` until its price reaches `target_bps`, then `o`
    wins. Returns, for the worse of o in {yes, no}: (LP loss, whale volume,
    LP fee income if the LP kept 100% of fees). LP loss excludes fee income."""
    s0 = fm.seed_reserves(seed, p0)
    best = (0, 0, 0)
    for yes in (True, False):
        rb, ro = (s0.reserve_yes, s0.reserve_no) if yes else (s0.reserve_no, s0.reserve_yes)

        def price(c):
            q = fm.calc_buy(rb, ro, c, fee)
            return fm.mul_div_floor(q.new_reserve_other, BPS, q.new_reserve_bought + q.new_reserve_other), q

        if fm.mul_div_floor(ro, BPS, rb + ro) >= target_bps:
            continue
        lo, hi = 1, fm.MAX_SETS
        while lo < hi:
            mid = (lo + hi) // 2
            try:
                ok = price(mid)[0] >= target_bps
            except fm.MathError:
                ok = False
            if ok:
                hi = mid
            else:
                lo = mid + 1
        try:
            _, q = price(lo)
        except fm.MathError:
            continue
        loss = rb - q.new_reserve_bought
        if loss > best[0]:
            best = (loss, lo, q.fee)
    return best


def recommendation_table():
    rows = []
    print("| S (USDC) | p0 | fee bps | whale volume to reach 99% | LP loss if that side wins | loss / S | LP fees @100% share | net loss / S |")
    print("|---|---|---|---|---|---|---|---|")
    for s_usdc in (100, 200, 500):
        for p0 in (100, 1000, 5000, 9000, 9900):
            for fee in (0, 50, 100, 300):
                loss, vol, fees = adverse_scenario(s_usdc * USDC, p0, fee, 9900)
                if vol == 0:
                    continue
                rows.append((s_usdc, p0, fee, vol, loss, fees))
                S = s_usdc * USDC
                print(f"| {s_usdc} | {p0/BPS:.2f} | {fee} | {vol / USDC:,.1f} | {loss / USDC:,.2f} | "
                      f"{loss / S:.1%} | {fees / USDC:,.2f} | {(loss - fees) / S:.1%} |")
    return rows


# ---------------------------------------------------------------------------


def run(mode):
    quick = mode == "quick"
    t0 = time.time()

    def stage(name, fn):
        t = time.time()
        res = fn()
        print(f"  ok  {name}: {res}  ({time.time() - t:.1f}s)")

    print(f"fpmm_bounds [{mode}]")
    starts = default_starts(60)
    ops = 3 if quick else 4
    amts = range(1, 11) if quick else range(1, 15)

    def a():
        v, f = exhaustive_round_trips(starts, amounts=amts, max_ops=ops)
        return f"{len(starts)} pools x {len(FEES)} fees, <= {ops} ops: {v:,} states ({f:,} flat), no risk-free profit"

    stage("T2 no risk-free profit / flat round trips (exhaustive)", a)

    def b():
        st, w = lp_worst_case_exhaustive(depth=3 if quick else 4)
        mins = min(v[0] for v in w.values()), min(v[1] for v in w.values())
        return f"{st:,} reachable pool states over {len(w)} (S,p0,fee) configs; identities + bounds hold"

    stage("T1/T3/T4 LP identities, floors and Void bound (exhaustive)", b)
    stage("T5 path splitting (exhaustive, two-way splits)", lambda: f"{exhaustive_path_splitting(25 if quick else 40):,} cases")

    def c():
        runs, nops = randomized_large(50_000 if quick else 200_000)
        return f"{runs:,} runs / {nops:,} ops up to MAX_SETS: dominance, k, T2, LP, T5 hold"

    stage("randomized, production magnitudes", c)
    stage("void dust <= floor(H/2)", lambda: f"{len(void_dust_bound())} holder counts, bound tight")
    stage("self-test (floor-rounded calc_buy must be caught)", lambda: "caught: " + self_test()[:70])

    fee_starts = default_starts(30 if quick else 60)
    fee_res = {}

    def f():
        st, tr, flat = fee_search(fee_starts, amounts=range(1, 9 if quick else 13), max_ops=3)
        fee_res["flat"] = flat
        return (f"{len(fee_starts)} pools x {len(FEES)} fees x {len(SHARES)} shares, <= 3 ops: "
                f"{st:,} states, {tr:,} transitions split-checked")

    stage("F1/F2/F3 fee conservation, LP-with-fees, creator self-trading (exhaustive)", f)
    s_min = s_min_table(fee_res["flat"])
    stage("F3 s_min(f): creator self-trading never nets > 0",
          lambda: ", ".join(f"f={k}: s_min={v['s_min']}" for k, v in s_min.items()))
    stage("B1/B2 breakers: band containment + T2 over 2 ledgers (exhaustive)",
          lambda: f"{breaker_round_trips(default_starts(30) + [(1000, 1000), (1500, 700)], max_ops=3 if quick else 4):,} states")
    stage("B2 path splitting under breakers (exhaustive)", lambda: f"{breaker_path_splitting():,} cases")
    stage("B3 greedy drain == exact BFS minimum ledgers (small pools)",
          lambda: f"{check_greedy_vs_bfs(quick):,} configs agree")
    worst = {}

    def v():
        w, n = void_transfers(max_m=60)
        worst.update(w)
        return f"{n:,} allocations, H<=4, M<=60; worst dust per H {w}"

    stage("5.1 void per-party transfers + finalize residual (exhaustive)", v)
    stage("self-test (floor-rounded split_fee must be caught)", lambda: "caught: " + self_test_split_fee()[:70])
    stage("self-test (off-by-one breaker must be caught)", lambda: "caught: " + self_test_breaker()[:70])
    got = regression_numbers(s_min, worst)

    def r():
        if not os.path.exists(REGRESSIONS):
            raise Violation(f"missing {REGRESSIONS}; run --write-regressions")
        with open(REGRESSIONS) as fh:
            want = json.load(fh)
        drift = compare_regressions(got, want)
        if drift:
            raise Violation("regression drift:\n  " + "\n  ".join(drift[:20]))
        return f"{REGRESSIONS.split(os.sep)[-1]} matches (ints exact, ratios 1e-9 rel)"

    stage("regression thresholds", r)
    print(f"all fpmm_bounds checks passed in {time.time() - t0:.1f}s")


def write_regressions():
    flat = fee_search(default_starts(30))[2]
    worst, _ = void_transfers(max_m=60)
    data = regression_numbers(s_min_table(flat), worst)
    os.makedirs(os.path.dirname(REGRESSIONS), exist_ok=True)
    with open(REGRESSIONS, "w") as fh:
        json.dump(data, fh, indent=2, sort_keys=True)
        fh.write("\n")
    print(f"wrote {REGRESSIONS}")


def breaker_table():
    print("| max_impact / band (bps) | p0 | target | ledgers | trades | collateral (USDC) | LP loss if YES wins (USDC) |")
    print("|---|---|---|---|---|---|---|")
    for key, row in drain_table().items():
        cfg, p0, to = key.split("/")[0:2], key.split("/")[2][3:], key.split("/")[3][3:]
        if row is None:
            print(f"| {cfg[0]} / {cfg[1]} | {int(p0)/100:g} % | {int(to)/100:g} % | frozen | - | - | - |")
            continue
        print(f"| {cfg[0]} / {cfg[1]} | {int(p0)/100:g} % | {int(to)/100:g} % | {row['ledgers']} | {row['trades']} | "
              f"{row['collateral'] / USDC:,.2f} | {row['lp_loss_if_yes'] / USDC:,.2f} |")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--quick", action="store_true", help="CI mode (default), < 60s")
    g.add_argument("--full", action="store_true", help="deeper local run")
    g.add_argument("--self-test", action="store_true", help="show the search catches broken rounding")
    g.add_argument("--table", action="store_true", help="print the recommendations and breaker drain tables")
    g.add_argument("--write-regressions", action="store_true", help="regenerate model/regressions/fpmm_bounds.json")
    args = ap.parse_args()
    if args.self_test:
        for name, msg in self_tests().items():
            print(f"detected ({name}):", msg)
    elif args.table:
        recommendation_table()
        print()
        breaker_table()
    elif args.write_regressions:
        write_regressions()
    else:
        run("full" if args.full else "quick")


if __name__ == "__main__":
    main()
