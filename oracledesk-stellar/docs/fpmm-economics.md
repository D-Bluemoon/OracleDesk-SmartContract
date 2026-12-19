# FPMM economics: LP worst case and no-arbitrage

This document derives, for the **exact integer arithmetic** in
`contracts/market-core/src/math.rs`, (1) how much the single LP (the market
creator, usually the treasury) can lose, and (2) that no sequence of buys and
sells earns a risk-free profit. Every claim is checked by
[`model/fpmm_bounds.py`](../model/fpmm_bounds.py) (standard library only,
exact integers, importing the `fpmm_model.py` mirror of `math.rs`):

```bash
python3 model/fpmm_bounds.py --quick       # CI, ~10 s
python3 model/fpmm_bounds.py --full        # local, deeper
python3 model/fpmm_bounds.py --self-test   # shows the search has teeth
python3 model/fpmm_bounds.py --table       # regenerates the tables below
python3 model/fpmm_bounds.py --write-regressions  # refreshes model/regressions/fpmm_bounds.json
```

CI (`Python FPMM model` job) runs `--quick` and `--self-test`; `--quick`
also compares the key numbers below (s_min, drain costs, worst void dust,
LP fee income) against `model/regressions/fpmm_bounds.json` and fails on any
drift (integers exactly, ratios within 1e-9 relative).

Nothing here changes contract math or parameters; the recommendations in the
last section are proposals for separate PRs.

## 1. Setup

| Symbol | Meaning |
|---|---|
| `(y, n)` | pool reserves of YES / NO shares; `k = y·n` |
| `M` | complete sets minted; starts at the seed `S` |
| `(y0, n0)` | reserves right after `create_market` (`seed_reserves(S, p0)`) |
| `(cy, cn)` | creator's seed shares, `cy = S − y0`, `cn = S − n0`; at most one is non-zero |
| `f` | trading fee in bps (`0 ≤ f ≤ 1000`) |
| `(hy, hn)` | shares held by traders |

Share conservation holds after every operation: `y + hy + cy = M` and
`n + hn + cn = M`. The solvency invariant in
[architecture.md](architecture.md) is the collateral side of the same fact.

Fees never enter the reserves; they accrue separately
(`Market.fees_accrued` for the protocol, `LpFees` for the creator, split by
`split_fee`). The **default `protocol_share_bps` is 10 000, so by default the
LP earns no fees**. The LP only earns fees if the market's snapshotted
`FeeTerms.protocol_share_bps < 10 000`. Both cases are shown below.

**Fee flow.** Every buy and sell charges `fee = ⌈amount·f/10⁴⌉` (buy:
`amount = collateral_in`; sell: `fee = gross − collateral_out`).
`accrue_fees` splits it with `split_fee(fee, s)` using the market's
snapshotted `FeeTerms.protocol_share_bps = s`: the protocol part
`⌈fee·s/10⁴⌉` (rounded **up**) goes to `Market.fees_accrued` and is paid by
`sweep_fees` to the `FeeTerms` recipient; the rest, `fee − ⌈fee·s/10⁴⌉`, goes
to `DataKey::LpFees(id)` and is paid to the creator with the pool remainder
(`claim_lp_fees` / `apply_pool_claim`). Whatever is still in the contract
when `finalize_market` runs (Void dust, unclaimed holder and pool claims,
unclaimed `LpFees`, unswept `fees_accrued`) is swept to `DataKey::Treasury`
(`finalize_sweep`), not to the LP (§5.1).

The LP's final position is the pool (claimed via `claim_pool_remainder`) plus
its seed shares (claimed via `redeem`):

| Outcome | LP payout |
|---|---|
| YES | `cy + y` |
| NO | `cn + n` |
| Void | `⌊(y+n)/2⌋ + ⌊(cy+cn)/2⌋` (two separate floors) |

A single trader is modelled throughout. Several traders are equivalent to one
who holds all their shares (a sell is only constrained by the shares held), so
the reachable pool states are the same.

## 2. Lemmas

**L1 (k never falls).** After any `calc_buy` or `calc_sell`, `y'·n' ≥ y·n`.

*Proof.* Buy: `r_other' = r_other + net` and
`r_bought' = ⌈r_bought·r_other / r_other'⌉ ≥ r_bought·r_other / r_other'`,
so `r_bought'·r_other' ≥ r_bought·r_other`. Sell: `r_other' = r_other − gross`
and `r_sold' = ⌈r_sold·r_other / r_other'⌉`, same inequality. ∎

**Canonical sell-by-shares.** `math.rs::calc_sell_shares` is the single
definition of "sell exactly N shares": it solves the constant-product quadratic
and then applies a pool-favouring correction until `r_sold'·r_other' ≥ k` holds
with integer arithmetic. `gross_for_shares` and `collateral_out_for_shares`,
in the Python model and the TypeScript agent, are **off-chain-only** estimates
kept for backward compatibility; they may differ from the on-chain quote by a
unit and are never used to price a contract call. All three implementations
plus the committed golden vectors are kept in sync by `scripts/fpmm-diff`.

By induction, every reachable state has **`y·n ≥ k0 = y0·n0`**, and `y, n ≥ 1`
(a buy keeps `r_bought' ≥ 1` because the ceiling of a positive number is at
least 1; a sell requires `gross < r_other`). So all bounds below are *infima*:
a reserve approaches but never reaches 0.

**L2 (integer rounding is conservative).** For the same pool and the same
integer input, the pool never ends with less, and the trader never gets more,
than the exact-real constant-product model would give.

*Proof by induction on the operation count.* Let `P(t)`: "after `t`
operations `y·n ≥ k0` and every operation so far was no better for the trader
than its real-valued counterpart". `P(0)` is equality. For the step:

- *Buy.* The fee is `⌈in·f/10⁴⌉` so `net ≤ in·(1−f/10⁴)` (the trader never
  gets more minted sets than the real model). With `net` fixed,
  `r_bought'` is a ceiling of the real value `r_bought·r_other/(r_other+net)`,
  hence `r_bought' ≥` real, hence `shares_out = r_bought + net − r_bought' ≤`
  real shares out.
- *Sell.* `gross = ⌈out·10⁴/(10⁴−f)⌉ ≥` the real gross. The real shares-in
  as a function of `g`, `g(ys, yo) = ys·yo/(yo − g) + g − ys`, is strictly
  increasing in `g`, and the integer `shares_in` ceilings the first term, so
  `shares_in ≥ g(gross) ≥ g(real gross)`.
- `y·n ≥ k0` is preserved by L1.

The reserve of the bought/sold outcome in the integer model therefore
dominates the real one; the other reserve changes by the same `net` (buy) or by
`gross ≥` real gross (sell), always in the direction that costs the trader. ∎

The check is `check_one_step_dominance*` in the script, using `Fraction` as
the real-valued reference, over exhaustive small cases and random cases up to
`MAX_SETS`.

## 3. LP worst-case loss

Define the LP's loss as `S − payout` (excluding fee income, added in §3.4).

### 3.1 Exact identities

Because the creator's seed shares are part of its position, `payout_YES =
cy + y = (S − y0) + y`, so

```
loss_YES = y0 − y          loss_NO = n0 − n
```

**The LP's loss under an outcome is exactly the fall of that outcome's pool
reserve.** (Forgetting `cy`/`cn` overstates the loss by up to `S`.) If traders
net-sell the winning outcome the reserve rises and the LP gains. The script
asserts both identities on every reachable state.

### 3.2 Bound (a): strictly less than the seed

From L1 and `y, n ≥ 1`:

```
loss_YES = y0 − y ≤ y0 − max(1, ⌈k0 / n⌉)  <  y0
loss_NO  = n0 − n ≤ n0 − max(1, ⌈k0 / y⌉)  <  n0
```

With `M ≤ MAX_SETS` we also have `y ≤ MAX_SETS`, so a tighter, parameter-only
bound is `loss_NO ≤ n0 − max(1, ⌈k0 / MAX_SETS⌉)`. Since `max(y0, n0) = S` (the
likelier outcome's reserve equals the seed), the **worst case over outcomes is
`S − 1` stroops (infimum)**: the LP can lose essentially its entire seed if
the *unlikely* outcome (at seeding) wins after enough one-sided buying. The
likelier outcome's reserve `y0` (for `p0 ≥ 50 %`) is small, so that side's loss
is correspondingly small.

### 3.3 Bound (b): Void

`⌊x/2⌋ ≥ (x−1)/2`, so two floors cost at most 1 unit. By AM–GM and L1,
`y + n ≥ 2√k0`. Hence

```
payout_Void ≥ √(y0·n0) + (cy+cn)/2 − 1.
```

Write `t = y0/n0 ≤ 1` (for `p0 ≥ 50 %`; symmetric otherwise). Then
`√(y0 n0) + (S − y0)/2 = S·(√t + (1−t)/2)` and `√t ≥ t` on `[0,1]` gives
`≥ S·(1+t)/2 ≥ S/2`. So

```
payout_Void ≥ S/2 − 1,   i.e. LP Void loss ≤ S/2 + 1.
```

It is much better at moderate `p0`: at 50 % the Void loss is at most 1 unit, at
99 % at most `0.4045·S`. The script checks the integer form
`payout_Void ≥ ⌊⌈2√k0⌉/2⌋ + ⌊(cy+cn)/2⌋` and `2·(payout+1) ≥ S` on every
state.

### 3.4 Bound (c): loss versus price move

Let `ρ = n/y` be the YES odds (`P_yes = n/(y+n) = ρ/(1+ρ)`), `ρ0 = n0/y0`.
`k = y²ρ`, and L1 gives `k ≥ k0`, so `y ≥ y0·√(ρ0/ρ)` and `n ≥ n0·√(ρ/ρ0)`:

```
loss_YES ≤ y0 · (1 − √(ρ0/ρ_final))
loss_NO  ≤ n0 · (1 − √(ρ_final/ρ0))
```

This is the classical impermanent-loss curve for a constant-product pool,
and the integer model satisfies it exactly (it is `y·n ≥ k0` rewritten; no
slack for rounding). Moving the price all the way to the edge of the allowed
range costs the LP almost everything:

| `p0` (YES) | trader volume to push the unlikely side to 99 % (×S) | LP loss if it wins (×S) |
|---|---|---|
| 1 % / 99 % | 1.00 | 0.990 |
| 5 % / 95 % | 2.25 | 0.977 |
| 10 % / 90 % | 3.24 | 0.966 |
| 25 % / 75 % | 5.47 | 0.942 |
| 50 % | 9.04 | 0.899 |

(`fee = 100 bps`; loss and volume both scale linearly with `S`.) Pushing to
99.9 % gives losses of 0.997, 0.990, 0.968 × S at `p0` = 1 %, 10 %, 50 %.

**Fee income** (only when `protocol_share_bps < 10 000`; by default it is
zero). With an LP fee share of 100%, fee income is `volume · f`, so the
break-even fee against the 99%-drain scenario is `f* = loss / volume`:
about 9 900 bps at `p0` = 1%, 2 980 bps at 10%, and 995 bps at 50%. Only the
50% case falls inside the 1 000 bps `MAX_FEE_BPS`, so **fees cover a one-sided
informed drain only at `p0` ≈ 50% with the maximum fee and a 100% LP share**.
At a realistic 100 bps they recover about 10% of the loss at 50% (0.090·S
against 0.90·S) and about 1% at the 1%/99% edge. Fees compensate noise
traders, not informed flow.

The full S × p0 × fee grid for `S ∈ {100, 200, 500}` USDC is printed by
`python3 model/fpmm_bounds.py --table`.

### 3.5 Fees: conservation and the LP-with-fees bound

The searches in §6 carry the fee balances `(fee_p, fee_lp)` next to
`(y, n, hy, hn, profit)` for every `protocol_share_bps`
`s ∈ {0, 1, 5000, 9999, 10000}` and every contract fee
`f ∈ {0, 1, 100, 1000}` (only `0 ≤ f ≤ MAX_FEE_BPS = 1000` is searched;
`calc_sell` alone would accept any `f < 10⁴`, but market-core never passes
one).

**F1 (conservation).** After any sequence of `t` trades with fees `φ₁…φ_t`,

```
fee_p + fee_lp = Σφᵢ,   fee_lp = Σ(φᵢ − ⌈φᵢ·s/10⁴⌉),
0 ≤ Σφᵢ·(10⁴−s)/10⁴ − fee_lp < t      (strictly, for t ≥ 1)
```

*Proof.* Per trade, `split_fee` returns `p = ⌈φs/10⁴⌉`, `lp = φ − p`, so
`φ(10⁴−s)/10⁴ − lp = p − φs/10⁴ ∈ [0, 1)`; sum over trades. ∎ The LP loses
less than one stroop per trade to rounding, in the protocol's favour. Note
the sign: `split_fee` rounds **toward the protocol**, while `calc_buy` /
`calc_sell` round **toward the pool**; one "rounding favours the pool"
assumption does not cover both. F1 is checked on every transition of the
exhaustive search and on the cumulative totals of every kept state, and
`proof_split_fee_exact` (Kani, `math_proofs.rs`) proves the one-trade form
for all `fee ≤ MAX_SETS`, `s ≤ 10⁴`.

The search also checks the identity behind Theorem 2's proof,
`−profit = ΔM + (fee_p + fee_lp)`, on every state, so the fee tracking and
the share bookkeeping cannot drift apart.

**F2 (LP bound with fees).** `LP_final + fee_lp ≥ LP_bound`: fee income is
non-negative and never enters the reserves, so every bound of §3.2–3.4
holds unchanged and the LP's position with fees is at least as good. The
exact fee income for a price move replaces the old estimate: for a single
buy moving the YES price from `p0` to `p1`, with `r = p/(1−p)`,

```
net    = √k·(√r1 − √r0)
fee_lp = net · f/(10⁴−f) · (10⁴−s)/10⁴        (± 1 stroop per trade)
```

`lp_fee_income` checks the integer result against this closed form; at
`S = 100` USDC (`fee_lp` per bps of price moved, from `--table` /
regressions):

| move | f = 100, s = 0 | f = 100, s = 5000 | f = 1000, s = 0 |
|---|---|---|---|
| 50 % → 60 % | 0.000227 USDC | 0.000114 USDC | 0.002497 USDC |
| 50 % → 90 % | 0.000505 USDC | 0.000253 USDC | 0.005556 USDC |
| 10 % → 50 % | 0.000056 USDC | 0.000028 USDC | 0.000617 USDC |
| 1 % → 99 % | 0.000102 USDC | 0.000051 USDC | 0.001122 USDC |

At the default `s = 10 000` the LP earns nothing (§1).

## 4. No-arbitrage

**Theorem 2 (no risk-free profit).** For one trader starting with no shares
and *any* finite sequence of buys and sells (any fee `0 ≤ f ≤ 1000`, including
0), let `profit = collateral_out − collateral_in`. Then

```
min(payoff_YES, payoff_NO) = profit + min(hy, hn)  ≤  −max(y − y0, n − n0)  ≤  0.
```

Since Void pays `⌊(hy+hn)/2⌋ ≥ min(hy, hn)`, no outcome set gives a strictly
positive guaranteed payoff. In particular, **a sequence that ends flat
(`hy = hn = 0`) has `collateral_out ≤ collateral_in`**.

*Proof.* Let `ΔM = M − S`. From share conservation,
`hy = ΔM − (y − y0)` and `hn = ΔM − (n − n0)`, so
`min(hy, hn) = ΔM − max(y − y0, n − n0)`. Collateral accounting: the
trader's net payment is the net sets minted plus fees,
`−profit = ΔM + Σfees`. Therefore
`profit + min(hy, hn) = −Σfees − max(y−y0, n−n0)`. Finally,
`max(y−y0, n−n0) ≥ 0`: otherwise both reserves are below their seed values
(and positive), giving `y·n < y0·n0`, contradicting L1. ∎

The script checks the strong form on **every** reachable state of the
exhaustive search (not just flat ones) and flags any state where it fails.

**Theorem 3 (path splitting never helps).** Splitting a total `Σ cᵢ` into
sequential buys of the same outcome never yields more shares than one buy of
the total.

*Proof.* (Fee 0.) After the first part the pool keeps
`y₁ = ⌈a·b/(b+c₁)⌉ ≥ a·b/(b+c₁)`. After the second,
`y₂ = ⌈y₁(b+c₁)/(b+c₁+c₂)⌉ ≥ a·b/(b+c₁+c₂)`, and since `y₂` is an integer,
`y₂ ≥ ⌈a·b/(b+c₁+c₂)⌉` = the pool's reserve after the single buy. Shares out
is `a + Σnet − y_final`, so the split gets no more. Extend to `m` parts by
induction. With fees, `Σ⌈cᵢf⌉ ≥ ⌈(Σcᵢ)f⌉`, so the split mints no more `net`,
and shares out is strictly increasing in `net`
(`shares(net+1) − shares(net) = 1 + (⌈x_net⌉ − ⌈x_{net+1}⌉) ≥ 1`). ∎

Checked exhaustively for all two-way splits over small reserves/fees and
randomly for 2–6-way splits at magnitudes up to `MAX_SETS`.

### 4.1 Fees and breakers

**F3 (creator self-trading).** Let the trader also be the market creator,
so it receives `fee_lp`. With `A = max(y−y0, n−n0) ≥ 0`:

```
profit + fee_lp + min(hy, hn) = −fee_p − A ≤ 0
```

*Proof.* Theorem 2's proof gives `profit + min(hy, hn) = −Σφ − A`, and
`Σφ = fee_p + fee_lp`. ∎ So a creator wash-trading its own market never nets
a positive amount, for **every** share `s` and fee `f`: `s_min(f) = 0` for
all `f ∈ {0, 1, 100, 1000}`. The search maximises `profit + fee_lp`
directly (additive per transition, so per-state pruning stays sound) and
records the best flat round trip per `(f, s)`: it is `≤ −1` stroop in every
cell, because `k` also grows by rounding. For `s ≥ 1` and `f ≥ 1` each trade
costs the creator at least `fee_p ≥ 1` stroop, so wash volume is never free
for a creator who is also the fee recipient's counterparty.

**Breakers.** `breaker_allows(pre, post, ref, max_impact, band)` in
`fpmm_model.py` (and `math.rs`, `fpmm.ts`) mirrors `check_breakers` under the
`LedgerOpen` anchor: reject when `|post − pre| > max_impact` or
`|post − ref| > band`, strict `>`, a zero limit disables its check. `ref` is
the ledger's band reference: the pre-price of the ledger's first
*successful* trade. A rejected first attempt reverts the transaction, so it
cannot set `ref`; in effect `ref` is the ledger-open price.

- **B1 (band containment).** Within one ledger no sequence of trades
  reaches a price outside `[ref − band, ref + band]`. Checked on every state
  of the exhaustive search with breakers (both small pools, where one
  stroop moves the price by hundreds of bps, and pools of ~1 000 stroops,
  where it moves it by a few bps).
- **B2 (theorems survive).** Breakers only remove transitions, but this is
  checked rather than assumed: Theorem 2 (strong form) and the flat
  round-trip bound are re-run over two ledgers with a `next ledger` move that
  resets `ref`, and Theorem 3 is re-run with each split part filtered by the
  breaker, for `(max_impact, band) ∈ {(1,2), (5,10), (200,500), (500,1000)}`.
- **B3 (drain cost).** `greedy_drain` takes, each trade, the largest buy the
  breaker admits (or the smallest that reaches the target). On small pools
  it uses exactly the minimum number of ledgers found by the exact BFS
  `min_ledgers_to_target` over `(y, n, ledger_ref)`, and is never cheaper
  than the BFS minimum (`check_greedy_vs_bfs`). At `S = 100` USDC,
  `f = 100` bps, buy-only from a flat start:

| max_impact / band (bps) | p0 | target | ledgers | trades | collateral (USDC) | LP loss if YES wins (USDC) |
|---|---|---|---|---|---|---|
| 0 / 0 | 1 % | 99 % | 1 | 1 | 99.99 | 98.99 |
| 0 / 0 | 10 % | 90 % | 1 | 1 | 89.79 | 88.89 |
| 0 / 0 | 50 % | 99 % | 1 | 1 | 904.03 | 89.95 |
| 200 / 500 | 1 % | 99 % | 20 | 67 | 99.99 | 98.99 |
| 200 / 500 | 10 % | 90 % | 17 | 57 | 89.79 | 88.89 |
| 200 / 500 | 50 % | 99 % | 10 | 38 | 904.03 | 89.95 |
| 500 / 1000 | 1 % | 99 % | 10 | 24 | 99.99 | 98.99 |
| 500 / 1000 | 10 % | 90 % | 9 | 19 | 89.79 | 88.89 |
| 500 / 1000 | 50 % | 99 % | 5 | 10 | 904.03 | 89.95 |
| 1000 / 2000 | 1 % | 99 % | 5 | 11 | 99.99 | 98.99 |
| 1000 / 2000 | 10 % | 90 % | 5 | 12 | 89.79 | 88.89 |
| 1000 / 2000 | 50 % | 99 % | 3 | 5 | 904.03 | 89.95 |

(The full grid, including 90 % targets from every `p0`, is printed by
`--table`.) **Breakers do not make a drain more expensive**: the collateral
and the LP loss match the unbroken drain to the cent (the split costs at most
one extra stroop of fee ceiling per trade; Theorem 3 says it can never cost
less). What they buy
is time: at ~5 s per ledger, a 1 %→99 % drain under `200 / 500` takes ≥ 20
ledgers (~100 s) and 67 transactions instead of one, which is the window a
guardian or keeper has to react. On tiny pools a breaker can freeze trading
entirely (a 1-stroop trade jumps more than `max_impact`); the drain then
reports `frozen`.

## 5. Void dust

Shares of each outcome sum to `M`, each recipient (holder, the creator for its
seed shares, the pool) is paid `⌊(aᵢ+bᵢ)/2⌋`. Therefore

```
dust = M − Σ⌊(aᵢ+bᵢ)/2⌋ = (#recipients with aᵢ+bᵢ odd) / 2  ≤  ⌊H/2⌋
```

for `H` payout recipients. Example: 1 000 holders leaves at most 500 stroops
(0.00005 USDC) locked forever, a solvency *surplus*. The script verifies the
identity and the bound over random allocations.

### 5.1 Who gains and loses from Void floors

Against the exact `(a+b)/2`, every recipient loses `((a+b) mod 2)/2`, i.e.
`0` or `½` stroop, and **nobody gains**. The LP is paid by two separate
floors (pool `⌊(y+n)/2⌋` and seed shares `⌊(cy+cn)/2⌋`), so it loses at most
1 stroop in total. The dust is not paid to the LP: `finalize_market`
(`finalize_residual` + `finalize_sweep`) sweeps

```
sweep = dust + unclaimed_user + lp_claim + fees_accrued + unclaimed LpFees
```

to `DataKey::Treasury`, so `dust = sweep − fees − unclaimed amounts`.

`void_transfers` checks this exhaustively for `H ≤ 4` holders plus the pool
and the (one-sided) seed shares: (1) every allocation of `M` YES and `M` NO
shares while the count stays small, and (2) for every `M ≤ 60` every parity
pattern of the recipients, with a constructed witness allocation; for each it
checks the per-party loss, the LP's ≤ 1 stroop, `dust = #odd/2`, and the
finalize identity for several claimant subsets (with unclaimed holders the
aggregate floor `settle_upper` is reserved, so finalize dust is ≤ the
all-claimed dust). Worst dust per `H`: 1, 2, 2, 3 stroops for `H` = 1…4
(`⌊(H+2)/2⌋`).

## 6. How the claims are verified

| Claim | Check | Coverage in `--quick` |
|---|---|---|
| L1, L2 | `check_one_step_dominance`, `_sell` | exhaustive via the searches + 50 k random ops |
| Identities, floors, bounds (a), (b), (c) | `lp_worst_case_exhaustive` | 1.3 M reachable pool states, 40 (S, p0, fee) configs, depth 3 |
| Theorem 2 | `exhaustive_round_trips` | 14 start pools × 4 fees × ≤ 3 ops, 73 k states |
| Theorem 3 | `exhaustive_path_splitting` + random | ~10 k small cases + random up to `MAX_SETS` |
| Void dust | `void_dust_bound` | 20 k random allocations |
| F1, F2, F3 (fees, creator self-trading) | `fee_search` | 11 pools × 4 fees × 5 shares × ≤ 3 ops: 165 k states, 589 k transitions split-checked |
| `s_min(f)` | `s_min_table` | exact over the same search; in regressions |
| B1, B2 (breakers) | `breaker_round_trips`, `breaker_path_splitting` | 65 k states over 2 ledgers, 4 breaker configs; 22 k splits |
| B3 drain | `greedy_drain` vs `min_ledgers_to_target` | 8 small-pool configs exact (64 with `--full`); production table in regressions |
| §5.1 Void transfers | `void_transfers` | 99 k allocations, `H ≤ 4`, `M ≤ 60` |
| `split_fee` exactness | `proof_split_fee_exact` (Kani) | all `fee ≤ MAX_SETS`, `s ≤ 10⁴` (weekly `kani.yml`) |
| Cross-language | `scripts/fpmm-diff` vectors | `split_fee` + `breaker_allows` in Rust, Python, TS |
| The search can fail | `--self-test` | floor-rounded `calc_buy`, floor-rounded `split_fee` and an off-by-one breaker comparison are each flagged |

`exhaustive_round_trips` keeps, per `(y, n, hy, hn)`, only the *maximum*
profit (continuations depend on nothing else) and drops a state re-reached at
a later depth with no better profit, so pruning loses no sequence.
Start pools include the extreme-probability regime (`p0 = 1 %`/`99 %` with small
seeds) where integer effects dominate. `--full` (run locally, 186 s including the new fee, breaker and Void stages; 111 s for the original stages) extends depth and sample counts: 473 k trader
states at ≤ 4 operations (187 flat round trips), 6.2 M reachable LP pool
states, ~27 k path-splitting cases and 200 k random operations up to
`MAX_SETS`, plus 532 k fee-tracking states (2.5 M split-checked transitions),
287 k breaker states and 64 greedy-vs-BFS drain configs; every check passed.

`--self-test` replaces `calc_buy`'s `new_bought` ceiling by a floor and
confirms the search reports that `k` fell and a trader can profit, so a green
`--quick` run is not vacuous.

## 7. Recommendations (proposals; no parameter changes here)

These follow from the numbers above; they are judgment calls on top of the
derivations, flagged as such.

| Parameter | Today | Recommendation | Reason |
|---|---|---|---|
| Treasury risk model | undocumented | **Treat the seed as 100 % at risk.** | §3.2: worst-case loss is `S − 1`; no parameter changes that, only whether to seed. |
| `MIN_SEED` (100 USDC) | 100 USDC | Keep. | It does not bound loss (loss ∝ `S`). It only keeps rounding error (a few stroops per trade) negligible vs. `S`, which 10⁹ stroops already does. |
| `MIN_PROB_BPS` / `MAX_PROB_BPS` | 100 / 9 900 | Consider **500 / 9 500**. | Pushing the unlikely side to 99 % costs traders only 1.0·S at the 1 %/99 % edge vs. 2.25·S at 5 %/95 % and 9·S at 50 %; the pool's likelier-side reserve is `S/99` (≈ 1 USDC per 100). The LP's expected PnL is unchanged (it is a bet at `p0`), but the cheapest drain is 2.25× dearer. |
| `fee_bps = 0` | allowed (`set_default_fee_bps`) | Disallow below ~10 bps **as hygiene, not LP protection.** | Theorem 2 holds at `f = 0`, so 0 is not an arbitrage hole. But §3.4 shows fees can only cover a one-sided drain at `p0` ≈ 50 % with the 1000 bps maximum and a 100 % LP share, so no realistic floor protects the LP (break-even is ≈ 995 bps at 50 % and far above `MAX_FEE_BPS` at the edges, §3.4); a floor only buys a non-zero per-trade cost (note `fee = ⌈in·f/10⁴⌉ ≥ 1` stroop whenever `f ≥ 1`) and revenue for the protocol. |
| `protocol_share_bps` | default 10 000 | If the LP is not the treasury, set `< 10 000`. | At 10 000 the LP earns nothing for bearing the §3.2 risk. |
| `max_seed` vs `max_market` | deploy default `MAX_SEED = MAX_MARKET` (500) | `max_seed ≤ max_market / 2`. | The LP loss is bounded by `S`; the treasury can also trade the same market. Seeds count toward the per-market cap, so a seed at the cap leaves no room to hedge or follow-up trade. |
| `max_trade` / `max_market` | 200 / 500 USDC | Keep `max_market ≥ 2·max_trade`; document that `max_market` also bounds the LP loss. | Worst-case treasury loss in one market is `S` (LP) plus its directional trades, both within `max_market`. |
| Daily cap | `max_daily = 1 000` | Size so `max_markets_per_window · max_seed ≤ max_daily`. | The daily window counts seeds; this makes the creation-rate policy and the daily cap agree. |

## 8. Pitfalls checked

- **Seed shares are part of the LP position** (§3.1).
- **Fees are not LP income by default** (§1); both cases are presented.
- **`p0 = 99 %`**: `y0 = ⌊S·100/9900⌋` is tiny, so the exhaustive search runs
  seeds as small as 150 at `p0 = 1 %`.
- **`calc_sell` needs `gross < r_other`** so reserves never reach 0; bounds
  are infima.
- **Void dust** is quantified in §5, and who bears it in §5.1.
- **Breaker boundary is strict `>`**: a trade moving exactly `max_impact`
  (or landing exactly `band` from the reference) passes. The self-test makes
  the comparison off by one and B1 catches it.
- **The band reference is per ledger** and set only by a *successful* first
  trade (a rejected one reverts), so it is the ledger-open price; a new
  ledger resets it, which is why breakers bound drain *time*, not cost
  (§4.1). Markets using the `Twap` anchor (issue #373) are not modelled here.
- **Integer `price_yes_bps` is coarse on tiny pools**: one stroop can move it
  by hundreds of bps, so the exhaustive domain includes such pools and a
  breaker can freeze them.
- **Rounding directions differ**: `split_fee` rounds toward the protocol,
  trades round toward the pool (§3.5).
## Inventory management

The maker inventory model combines creator seed shares with the unclaimed LP
reserves. `payoutYes` and `payoutNo` are the two settlement vectors and their
difference is the hedge delta; `floor` is the conservative complete-set value
used by treasury `market_valuation`. The runtime inventory task uses
`MAKER_INVENTORY_MAX_DELTA_BPS`, `MAKER_INVENTORY_REBALANCE_BPS`,
`MAKER_HEDGE_MAX_STROOPS`, `MAKER_HEDGE_DAILY_STROOPS`, and
`MAKER_HEDGE_MIN_SECS_TO_CLOSE`. It prefers selling the long seed side and
falls back to a bounded buy of the short side. The committed
`agents/sim/configs/maker-inventory.json` reproduces the experiment; reports
include LP loss, hedge cost, and maximum drawdown.
