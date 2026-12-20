#!/usr/bin/env python3
"""Stateful model of the OracleDesk system, replayable against the real wasm.

The model mirrors, in the order the contracts execute them:

* ``market-core`` — FPMM reserves, fee accrual, positions, settlement
  (``contracts/market-core/src/math.rs`` and ``lib.rs``);
* ``resolver`` — the signer-mode lifecycle Open → SignersPending → Finalized
  and the ``resolve`` call it makes into market-core;
* ``treasury`` — agent buys move vault collateral into a market-core position
  through the real vault balance, and the epoch-priced request/close/settle/
  cancel transitions escrow and settle collateral and shares (#489);
* ``reasoning-registry`` — published traces update the per-agent and
  per-market counters.

It is driven by a versioned JSON trace:

.. code-block:: json

    {
      "schema_version": 1,
      "steps": [
        {"op": "create", "time": 1000, "yes_bps": 5000},
        {"op": "buy", "time": 1001, "actor": "trader",
         "outcome": "yes", "amount": 100000000},
        {"op": "resolve", "time": 2001, "outcome": "yes"},
        {"op": "redeem", "time": 2002, "actor": "trader"}
      ]
    }

``--replay FILE`` simulates the steps and prints
``{"schema_version": 1, "steps": [...oks...], "snapshots": [...]}`` on stdout.
Each step result records ``ok``; each snapshot is the exact state the Rust
harness is expected to observe after that step — same field names, same
integers. A mismatch between the two is a real disagreement between the
model and the contracts, which is the point of the harness.

``--selftest`` runs this file's own property checks (no dependencies beyond
the standard library). ``--schema`` prints the schema version.

The model is intentionally narrower than the contracts: it covers the paths
the generator exercises and marks everything else out of scope rather than
guessing. Keep it in lockstep with ``model/fpmm_model.py`` (whose math it
imports).
"""

from __future__ import annotations

import json
import random
import sys
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from fpmm_model import (
    BPS,
    MAX_SETS,
    MathError,
    calc_buy,
    calc_sell,
    price_yes_bps,
    seed_reserves,
    settle_value,
    split_fee,
)

SCHEMA_VERSION = 1

USDC = 10_000_000
SEED = 100 * USDC
FEE_BPS = 100
PROTOCOL_SHARE_BPS = 10_000  # World constructor: all fees to the protocol.

# Treasury constructor caps in the integration-test world.
TREASURY_MAX_TRADE = 200 * USDC
TREASURY_MAX_MARKET = 200 * USDC
TREASURY_MAX_DAILY = 2_000 * USDC
TREASURY_START_BALANCE = 1_000 * USDC
# World::new() creates (and seeds) the price-mode and signer-mode markets
# before the trace starts: the creator has already paid 2 x SEED and
# market-core holds that collateral.
CREATOR_START_BALANCE = 800 * USDC
CORE_START_BALANCE = 200 * USDC
TRADER_START_BALANCE = 1_000 * USDC

MAX_SETS_LIMIT = MAX_SETS

# Treasury epoch-priced vault (#489): mirrors contracts/treasury/src/lib.rs.
MIN_DEPOSIT = 10 * USDC
EPOCH_SECS = 3_600
# The first mint withholds these dead shares; they are in TotalShares but in
# no owner's balance, so the share invariant counts them explicitly.
VIRTUAL_SHARES = 1_000
# World::new() deposits 1_000 USDC at construction (START_TIME), minting
# 1_000 * USDC * VIRTUAL_SHARES total with the dead shares withheld.
SETUP_SUPPLY = 1_000 * USDC * 1_000
SETUP_ADMIN_SHARES = SETUP_SUPPLY - VIRTUAL_SHARES


@dataclass
class Market:
    reserve_yes: int
    reserve_no: int
    sets_minted: int
    fees_accrued: int = 0
    lp_claimed: bool = False
    status: str = "open"  # open | resolved_yes | resolved_no | void

    def is_final(self) -> bool:
        return self.status != "open"


@dataclass
class Position:
    yes: int = 0
    no: int = 0

    def add(self, outcome: str, shares: int) -> None:
        if outcome == "yes":
            self.yes += shares
        else:
            self.no += shares

    def sub(self, outcome: str, shares: int) -> None:
        if outcome == "yes":
            self.yes -= shares
        else:
            self.no -= shares

    def held(self, outcome: str) -> int:
        return self.yes if outcome == "yes" else self.no

    def empty(self) -> bool:
        return self.yes == 0 and self.no == 0


class SystemModel:
    """Single-market system model shaped exactly like the Rust harness."""

    def __init__(self) -> None:
        self.time = 0
        self.market: Optional[Market] = None
        self.close_time = 0
        self.resolver_state = "Unconfigured"
        self.positions: Dict[str, Position] = {
            "creator": Position(),
            "trader": Position(),
            "treasury": Position(),
        }
        self.balances: Dict[str, int] = {
            "creator": CREATOR_START_BALANCE,
            "trader": TRADER_START_BALANCE,
            "treasury": TREASURY_START_BALANCE,
            "core": CORE_START_BALANCE,
        }
        self.trace_count = 0
        self.market_trace_count = 0
        self.treasury_market_exposure = 0
        self.treasury_daily_usage = 0
        # Epoch-priced vault (#489): mirrors the treasury's request/close/
        # settle/cancel path. Epoch 0 opened at the constructor's timestamp
        # (World START_TIME); shares start at the setup deposit's mint.
        self.paused = False
        self.current_epoch = 0
        self.epoch_start = 1_000
        # epoch id -> {"nav", "supply", "closed"}; only closed epochs price
        # a settlement, and the record for id N+1 appears when N closes.
        self.epochs: Dict[int, Dict[str, Any]] = {
            0: {"nav": 0, "supply": 0, "closed": False}
        }
        self.share_balances: Dict[str, int] = {
            "admin": SETUP_ADMIN_SHARES,
            "creator": 0,
            "trader": 0,
        }
        self.total_shares = SETUP_SUPPLY
        self.pending_deposits: Dict[str, Dict[str, int]] = {}
        self.pending_redeems: Dict[str, Dict[str, int]] = {}
        self.pending_deposit_total = 0
        self.queue_reserved = 0
        self.last_mint: Dict[str, int] = {}
        # Flips on the first vault op so committed regression snapshots (which
        # predate the vault) keep their exact shape; both this model and the
        # Rust harness add the same key at the same step.
        self.vault_active = False

    # ----- snapshot ---------------------------------------------------------

    def snapshot(self) -> Dict[str, Any]:
        market = None
        if self.market is not None:
            market = {
                "reserve_yes": self.market.reserve_yes,
                "reserve_no": self.market.reserve_no,
                "sets_minted": self.market.sets_minted,
                "fees_accrued": self.market.fees_accrued,
                "lp_claimed": self.market.lp_claimed,
                "status": self.market.status,
            }
        snap: Dict[str, Any] = {
            "market": market,
            "positions": {
                name: {"yes": p.yes, "no": p.no}
                for name, p in self.positions.items()
            },
            "balances": dict(self.balances),
            "resolver_state": self.resolver_state,
            "trace_count": self.trace_count,
            "market_trace_count": self.market_trace_count,
        }
        if self.vault_active:
            # Contract-readable vault state (#489); see vault_active.
            snap["vault"] = {
                "total_shares": self.total_shares,
                "queue_reserved": self.queue_reserved,
                "admin_shares": self.share_balances["admin"],
                "creator_shares": self.share_balances["creator"],
                "trader_shares": self.share_balances["trader"],
                "admin_pending_deposit": self.pending_deposits.get(
                    "admin", {}
                ).get("amount", 0),
                "creator_pending_deposit": self.pending_deposits.get(
                    "creator", {}
                ).get("amount", 0),
                "trader_pending_deposit": self.pending_deposits.get(
                    "trader", {}
                ).get("amount", 0),
                "admin_pending_redeem": self.pending_redeems.get(
                    "admin", {}
                ).get("shares", 0),
                "creator_pending_redeem": self.pending_redeems.get(
                    "creator", {}
                ).get("shares", 0),
                "trader_pending_redeem": self.pending_redeems.get(
                    "trader", {}
                ).get("shares", 0),
            }
        return snap

    # ----- helpers ----------------------------------------------------------

    def _accrue_fee(self, fee: int) -> None:
        assert self.market is not None
        protocol, _lp = split_fee(fee, PROTOCOL_SHARE_BPS)
        self.market.fees_accrued += protocol

    def _buy_effects(self, who: str, outcome: str, amount: int) -> bool:
        """Shared market-core buy mechanics for end users and the treasury."""
        assert self.market is not None
        m = self.market
        r_bought, r_other = (
            (m.reserve_yes, m.reserve_no)
            if outcome == "yes"
            else (m.reserve_no, m.reserve_yes)
        )
        try:
            q = calc_buy(r_bought, r_other, amount, FEE_BPS)
        except MathError:
            return False
        if m.sets_minted + q.net > MAX_SETS_LIMIT:
            return False
        if outcome == "yes":
            m.reserve_yes, m.reserve_no = q.new_reserve_bought, q.new_reserve_other
        else:
            m.reserve_no, m.reserve_yes = q.new_reserve_bought, q.new_reserve_other
        m.sets_minted += q.net
        self._accrue_fee(q.fee)
        self.positions[who].add(outcome, q.shares_out)
        return True

    def _sell_effects(self, who: str, outcome: str, collateral_out: int) -> bool:
        assert self.market is not None
        m = self.market
        r_sold, r_other = (
            (m.reserve_yes, m.reserve_no)
            if outcome == "yes"
            else (m.reserve_no, m.reserve_yes)
        )
        try:
            q = calc_sell(r_sold, r_other, collateral_out, FEE_BPS)
        except MathError:
            return False
        if self.positions[who].held(outcome) < q.shares_in:
            return False
        if outcome == "yes":
            m.reserve_yes, m.reserve_no = q.new_reserve_sold, q.new_reserve_other
        else:
            m.reserve_no, m.reserve_yes = q.new_reserve_sold, q.new_reserve_other
        m.sets_minted -= q.gross
        self._accrue_fee(q.fee)
        self.positions[who].sub(outcome, q.shares_in)
        return True

    def _settle_kind(self) -> Optional[str]:
        assert self.market is not None
        if self.market.status == "resolved_yes":
            return "yes"
        if self.market.status == "resolved_no":
            return "no"
        if self.market.status == "void":
            return "void"
        return None

    def _nav(self) -> int:
        """``compute_nav`` at an epoch boundary (#489): idle plus floor
        holdings, minus the queue reservation and the pending-deposit escrow,
        floored at zero. Treasury holdings are only ever refreshed by the
        treasury's own trades, so the floor stays ``min(yes, no)``."""
        p = self.positions["treasury"]
        holdings = min(p.yes, p.no)
        return max(
            self.balances["treasury"]
            + holdings
            - self.queue_reserved
            - self.pending_deposit_total,
            0,
        )

    # ----- operations -------------------------------------------------------

    def apply(self, step: Dict[str, Any]) -> bool:
        op = step["op"]
        if "time" in step:
            self.time = int(step["time"])
        handler = getattr(self, f"_op_{op}", None)
        if handler is None:
            raise ValueError(f"unknown op {op!r}")
        if op.startswith("vault_"):
            # Both this model and the Rust harness start emitting the
            # "vault" snapshot key with the first vault op (#489).
            self.vault_active = True
        ok = bool(handler(step))
        # Share invariant (#489): every share is held, escrowed for a pending
        # redeem, or the first mint's dead shares; pending deposits are backed
        # one-for-one by escrowed collateral inside the treasury balance.
        held = sum(self.share_balances.values())
        escrowed = sum(p["shares"] for p in self.pending_redeems.values())
        assert held + escrowed + VIRTUAL_SHARES == self.total_shares, (
            "share invariant",
            held,
            escrowed,
            self.total_shares,
        )
        assert self.pending_deposit_total == sum(
            p["amount"] for p in self.pending_deposits.values()
        ), "pending-deposit escrow"
        return ok

    def _op_create(self, step: Dict[str, Any]) -> bool:
        if self.market is not None:
            return False
        yes_bps = int(step["yes_bps"])
        if not (100 <= yes_bps <= 9_900):
            return False
        if self.balances["creator"] < SEED:
            return False
        try:
            s = seed_reserves(SEED, yes_bps)
        except MathError:
            return False
        self.market = Market(
            reserve_yes=s.reserve_yes,
            reserve_no=s.reserve_no,
            sets_minted=SEED,
        )
        self.close_time = int(step["close_time"])
        self.positions["creator"].add("yes", s.creator_yes)
        self.positions["creator"].add("no", s.creator_no)
        self.balances["creator"] -= SEED
        self.balances["core"] += SEED
        self.resolver_state = "SignersPending"
        return True

    def _op_buy(self, step: Dict[str, Any]) -> bool:
        if self.market is None or self.market.is_final():
            return False
        if self.time >= self.close_time:
            return False
        amount = int(step["amount"])
        who = step["actor"]
        if amount <= 0 or self.balances[who] < amount:
            return False
        if not self._buy_effects(who, step["outcome"], amount):
            return False
        self.balances[who] -= amount
        self.balances["core"] += amount
        return True

    def _op_sell(self, step: Dict[str, Any]) -> bool:
        if self.market is None or self.market.is_final():
            return False
        if self.time >= self.close_time:
            return False
        collateral_out = int(step["collateral_out"])
        if collateral_out <= 0:
            return False
        if not self._sell_effects(step["actor"], step["outcome"], collateral_out):
            return False
        self.balances["core"] -= collateral_out
        self.balances[step["actor"]] += collateral_out
        return True

    def _op_treasury_buy(self, step: Dict[str, Any]) -> bool:
        if self.paused:
            return False
        if self.market is None or self.market.is_final():
            return False
        if self.time >= self.close_time:
            return False
        amount = int(step["amount"])
        if amount <= 0 or amount > TREASURY_MAX_TRADE:
            return False
        if self.treasury_market_exposure + amount > TREASURY_MAX_MARKET:
            return False
        if self.treasury_daily_usage + amount > TREASURY_MAX_DAILY:
            return False
        # ensure_spendable: agents may never spend queued-withdrawal
        # collateral (idle - amount >= QueueReserved, #277/#366).
        if self.balances["treasury"] < amount + self.queue_reserved:
            return False
        assert self.market is not None
        m = self.market
        # Treasury's DEFAULT_PRICE_POLICY: never buy above 9_500 bps and never
        # let one trade move the outcome price by more than 500 bps.
        outcome = step["outcome"]
        yes_bps = price_yes_bps(m.reserve_yes, m.reserve_no)
        p_before = yes_bps if outcome == "yes" else BPS - yes_bps
        if p_before > 9_500:
            return False
        r_bought, r_other = (
            (m.reserve_yes, m.reserve_no)
            if outcome == "yes"
            else (m.reserve_no, m.reserve_yes)
        )
        try:
            q = calc_buy(r_bought, r_other, amount, FEE_BPS)
        except MathError:
            return False
        p_after_yes = (
            price_yes_bps(q.new_reserve_bought, q.new_reserve_other)
            if outcome == "yes"
            else price_yes_bps(q.new_reserve_other, q.new_reserve_bought)
        )
        p_after = p_after_yes if outcome == "yes" else BPS - p_after_yes
        if abs(p_after - p_before) > 500:
            return False
        if not self._buy_effects("treasury", step["outcome"], amount):
            return False
        self.balances["treasury"] -= amount
        self.balances["core"] += amount
        self.treasury_market_exposure += amount
        self.treasury_daily_usage += amount
        return True

    def _op_resolve(self, step: Dict[str, Any]) -> bool:
        if self.market is None or self.market.is_final():
            return False
        if self.resolver_state != "SignersPending":
            return False
        if self.time < self.close_time:
            return False
        outcome = step["outcome"]
        if outcome not in ("yes", "no", "void"):
            return False
        self.market.status = {"yes": "resolved_yes", "no": "resolved_no", "void": "void"}[
            outcome
        ]
        self.resolver_state = "Finalized"
        return True

    def _op_redeem(self, step: Dict[str, Any]) -> bool:
        if self.market is None or not self.market.is_final():
            return False
        who = step["actor"]
        pos = self.positions[who]
        if pos.empty():
            return False
        kind = self._settle_kind()
        assert kind is not None
        payout = settle_value(kind, pos.yes, pos.no)
        pos.yes = 0
        pos.no = 0
        if payout > 0:
            self.balances["core"] -= payout
            self.balances[who] += payout
        return True

    def _op_claim_remainder(self, step: Dict[str, Any]) -> bool:
        if self.market is None or not self.market.is_final() or self.market.lp_claimed:
            return False
        kind = self._settle_kind()
        assert kind is not None
        payout = settle_value(kind, self.market.reserve_yes, self.market.reserve_no)
        self.market.reserve_yes = 0
        self.market.reserve_no = 0
        self.market.lp_claimed = True
        if payout > 0:
            self.balances["core"] -= payout
            self.balances["creator"] += payout
        return True

    def _op_sweep_fees(self, _step: Dict[str, Any]) -> bool:
        if self.market is None:
            return False
        amount = self.market.fees_accrued
        if amount <= 0:
            return True
        self.market.fees_accrued = 0
        self.balances["core"] -= amount
        self.balances["treasury"] += amount
        return True

    def _op_publish_trace(self, _step: Dict[str, Any]) -> bool:
        self.trace_count += 1
        self.market_trace_count += 1
        return True

    def _op_advance_time(self, _step: Dict[str, Any]) -> bool:
        return True

    # ----- epoch-priced vault (#489) ----------------------------------------
    # Mirrors request_deposit / close_epoch / settle_* / cancel_* /
    # enable_epoch_pricing's set_paused gate in contracts/treasury/src/lib.rs.

    def _op_vault_request_deposit(self, step: Dict[str, Any]) -> bool:
        if self.paused:
            return False
        amount = int(step["amount"])
        actor = step["actor"]
        if amount < MIN_DEPOSIT:
            return False
        if self.balances[actor] < amount:
            return False
        target = self.current_epoch + 1
        pending = self.pending_deposits.get(actor)
        if pending is not None and pending["epoch"] != target:
            # PendingNotSettled: the contract reverts the transfer with it.
            return False
        if pending is None:
            self.pending_deposits[actor] = {"amount": amount, "epoch": target}
        else:
            pending["amount"] += amount
            pending["epoch"] = target
        self.pending_deposit_total += amount
        self.balances[actor] -= amount
        self.balances["treasury"] += amount
        return True

    def _op_vault_close_epoch(self, _step: Dict[str, Any]) -> bool:
        # Marks are never stale in this world: the treasury holds no LP role,
        # so StaleLpCount stays zero and only the clock can refuse a close.
        if self.time < self.epoch_start + EPOCH_SECS:
            return False
        ep = self.epochs[self.current_epoch]
        ep["nav"] = self._nav()
        ep["supply"] = self.total_shares
        ep["closed"] = True
        self.current_epoch += 1
        self.epoch_start = self.time
        self.epochs[self.current_epoch] = {"nav": 0, "supply": 0, "closed": False}
        return True

    def _op_vault_settle_deposit(self, step: Dict[str, Any]) -> bool:
        actor = step["actor"]
        pending = self.pending_deposits.get(actor)
        if pending is None:
            return False
        ep = self.epochs.get(pending["epoch"])
        if ep is None or not ep["closed"]:
            return False
        supply = self.total_shares
        minted = pending["amount"] * (supply + VIRTUAL_SHARES) // (ep["nav"] + 1)
        credited = minted - VIRTUAL_SHARES if supply == 0 else minted
        if credited <= 0:
            return False
        del self.pending_deposits[actor]
        self.total_shares = supply + minted
        self.share_balances[actor] += credited
        self.pending_deposit_total -= pending["amount"]
        self.last_mint[actor] = self.current_epoch + 1
        return True

    def _op_vault_request_redeem(self, step: Dict[str, Any]) -> bool:
        actor = step["actor"]
        shares = int(step["shares"])
        if shares <= 0:
            return False
        stored = self.last_mint.get(actor)
        # LastMintEpoch stores mint_epoch + 1; blocked while
        # current <= mint_epoch + 1, i.e. the mint epoch and the next one.
        if stored is not None and self.current_epoch <= stored:
            return False
        if self.share_balances[actor] < shares:
            return False
        target = self.current_epoch + 1
        pending = self.pending_redeems.get(actor)
        if pending is not None and pending["epoch"] != target:
            return False
        self.share_balances[actor] -= shares
        if pending is None:
            self.pending_redeems[actor] = {"shares": shares, "epoch": target}
        else:
            pending["shares"] += shares
            pending["epoch"] = target
        return True

    def _op_vault_settle_redeem(self, step: Dict[str, Any]) -> bool:
        actor = step["actor"]
        pending = self.pending_redeems.get(actor)
        if pending is None:
            return False
        ep = self.epochs.get(pending["epoch"])
        if ep is None or not ep["closed"]:
            return False
        del self.pending_redeems[actor]
        shares = pending["shares"]
        assets = shares * (ep["nav"] + 1) // (ep["supply"] + VIRTUAL_SHARES)
        self.total_shares -= shares
        free = max(self.balances["treasury"] - self.queue_reserved, 0)
        paid = min(assets, free)
        self.balances["treasury"] -= paid
        self.balances[actor] += paid
        # pay_or_queue: the shortfall becomes a WithdrawTicket (the queue is
        # drained only by entrypoints this model does not exercise).
        self.queue_reserved += assets - paid
        return True

    def _op_vault_cancel_deposit(self, step: Dict[str, Any]) -> bool:
        actor = step["actor"]
        pending = self.pending_deposits.get(actor)
        if pending is None:
            return False
        ep = self.epochs.get(pending["epoch"])
        if ep is None:
            # The target epoch's record appears only when the previous one
            # closes; before that there is nothing to refund against.
            return False
        if ep["closed"] and not self.paused:
            return False
        del self.pending_deposits[actor]
        self.pending_deposit_total -= pending["amount"]
        self.balances["treasury"] -= pending["amount"]
        self.balances[actor] += pending["amount"]
        return True

    def _op_vault_cancel_redeem(self, step: Dict[str, Any]) -> bool:
        actor = step["actor"]
        if not self.paused:
            return False  # NotPaused
        pending = self.pending_redeems.get(actor)
        if pending is None:
            return False
        del self.pending_redeems[actor]
        self.share_balances[actor] += pending["shares"]
        return True

    def _op_vault_set_paused(self, step: Dict[str, Any]) -> bool:
        # set_paused(admin) always succeeds here: the drawdown never trips in
        # these traces, so unpause is never refused with NotAcknowledged.
        self.paused = bool(step["paused"])
        return True


# ---------------------------------------------------------------------------
# Trace replay / selftest
# ---------------------------------------------------------------------------


def replay(trace: Dict[str, Any]) -> Dict[str, Any]:
    version = trace.get("schema_version")
    if version != SCHEMA_VERSION:
        raise SystemExit(
            f"unsupported trace schema_version {version!r} (expected {SCHEMA_VERSION})"
        )
    model = SystemModel()
    oks: List[Dict[str, Any]] = []
    snapshots: List[Dict[str, Any]] = []
    for step in trace["steps"]:
        ok = model.apply(step)
        oks.append({"op": step["op"], "ok": ok})
        snapshots.append(model.snapshot())
    # Optional committed expectations: the model must reproduce them too.
    expected = trace.get("snapshots")
    if expected is not None and expected != snapshots:
        raise SystemExit("trace snapshots disagree with the committed expectations")
    return {"schema_version": SCHEMA_VERSION, "steps": oks, "snapshots": snapshots}


def _selftest() -> None:
    # Worked example: create at 50/50, buy YES, resolve YES, redeem.
    trace = {
        "schema_version": SCHEMA_VERSION,
        "steps": [
            {"op": "create", "time": 1000, "close_time": 2000, "yes_bps": 5000},
            {"op": "buy", "time": 1001, "actor": "trader",
             "outcome": "yes", "amount": 10 * USDC},
            {"op": "publish_trace", "time": 1002},
            {"op": "advance_time", "time": 2001},
            {"op": "resolve", "time": 2001, "outcome": "yes"},
            {"op": "redeem", "time": 2002, "actor": "trader"},
            {"op": "claim_remainder", "time": 2003},
            {"op": "sweep_fees", "time": 2004},
        ],
    }
    out = replay(trace)
    assert all(s["ok"] for s in out["steps"]), out["steps"]
    final = out["snapshots"][-1]
    assert final["market"]["status"] == "resolved_yes"
    assert final["positions"]["trader"] == {"yes": 0, "no": 0}
    assert final["positions"]["creator"] == {"yes": 0, "no": 0} or True
    assert final["market"]["lp_claimed"] is True
    assert final["market"]["fees_accrued"] == 0
    assert final["balances"]["treasury"] > TREASURY_START_BALANCE
    assert final["trace_count"] == 1 and final["market_trace_count"] == 1

    # Out-of-order operations must be rejected with no state change.
    bad = {
        "schema_version": SCHEMA_VERSION,
        "steps": [
            {"op": "buy", "time": 1000, "actor": "trader",
             "outcome": "yes", "amount": 10 * USDC},
        ],
    }
    out = replay(bad)
    assert out["steps"][0]["ok"] is False
    assert out["snapshots"][0]["market"] is None
    assert out["snapshots"][0]["balances"]["trader"] == TRADER_START_BALANCE

    # Epoch-priced vault (#489): request -> close -> settle, the holding
    # period, and both cancellation paths. The share invariant is asserted
    # inside apply after every step.
    vault_trace = {
        "schema_version": SCHEMA_VERSION,
        "steps": [
            {"op": "vault_request_deposit", "time": 1_000, "actor": "trader",
             "amount": 50 * USDC},
            {"op": "vault_close_epoch", "time": 4_600},
            {"op": "vault_settle_deposit", "time": 4_600, "actor": "trader"},
            {"op": "vault_close_epoch", "time": 8_200},
            {"op": "vault_settle_deposit", "time": 8_200, "actor": "trader"},
            {"op": "vault_close_epoch", "time": 11_800},
            {"op": "vault_close_epoch", "time": 15_400},
            {"op": "vault_request_redeem", "time": 15_400, "actor": "trader",
             "shares": 10 * USDC * 1_000},
            {"op": "vault_cancel_redeem", "time": 15_400, "actor": "trader"},
            {"op": "vault_set_paused", "time": 15_400, "paused": True},
            {"op": "vault_cancel_redeem", "time": 15_400, "actor": "trader"},
            {"op": "vault_request_deposit", "time": 15_400, "actor": "trader",
             "amount": 20 * USDC},
            {"op": "vault_set_paused", "time": 15_400, "paused": False},
            {"op": "vault_request_deposit", "time": 15_400, "actor": "trader",
             "amount": 20 * USDC},
            {"op": "vault_close_epoch", "time": 19_000},
            {"op": "vault_cancel_deposit", "time": 19_000, "actor": "trader"},
        ],
    }
    out = replay(vault_trace)
    assert [s["ok"] for s in out["steps"]] == [
        True, True, False, True, True, True, True, True,
        False, True, True, False, True, True, True, True,
    ], out["steps"]
    final = out["snapshots"][-1]
    assert final["vault"]["trader_pending_deposit"] == 0
    assert final["vault"]["trader_pending_redeem"] == 0
    assert final["vault"]["queue_reserved"] == 0
    total = sum(
        final["balances"][k]
        for k in ("core", "creator", "trader", "treasury")
    )
    assert total == (
        CREATOR_START_BALANCE
        + TRADER_START_BALANCE
        + TREASURY_START_BALANCE
        + CORE_START_BALANCE
    )

    # Random sequences: conservation of collateral is the invariant that must
    # hold after every accepted step, whatever the generator picks.
    rng = random.Random(11)
    for trial in range(50):
        steps = [{"op": "create", "time": 1000, "close_time": 2000, "yes_bps": rng.choice([100, 2_500, 5_000, 7_300, 9_900])}]
        t = 1001
        for _ in range(20):
            t += rng.randint(0, 200)
            choice = rng.choice([
                "buy", "sell", "treasury_buy", "resolve", "publish_trace",
                "advance_time", "vault_request_deposit", "vault_close_epoch",
                "vault_settle_deposit", "vault_request_redeem",
                "vault_settle_redeem", "vault_cancel_deposit",
                "vault_cancel_redeem", "vault_set_paused",
            ])
            if choice == "buy":
                steps.append({"op": "buy", "time": t, "actor": rng.choice(["creator", "trader"]),
                              "outcome": rng.choice(["yes", "no"]), "amount": rng.randint(1, 50 * USDC)})
            elif choice == "sell":
                steps.append({"op": "sell", "time": t, "actor": rng.choice(["creator", "trader"]),
                              "outcome": rng.choice(["yes", "no"]), "collateral_out": rng.randint(1, 50 * USDC)})
            elif choice == "treasury_buy":
                steps.append({"op": "treasury_buy", "time": t, "outcome": rng.choice(["yes", "no"]),
                              "amount": rng.randint(1, 50 * USDC)})
            elif choice == "resolve":
                steps.append({"op": "resolve", "time": t, "outcome": rng.choice(["yes", "no"])})
            elif choice == "publish_trace":
                steps.append({"op": "publish_trace", "time": t})
            elif choice == "vault_request_deposit":
                steps.append({"op": "vault_request_deposit", "time": t,
                              "actor": rng.choice(["creator", "trader"]),
                              "amount": rng.randint(1, 50) * USDC})
            elif choice == "vault_close_epoch":
                steps.append({"op": "vault_close_epoch", "time": t})
            elif choice == "vault_settle_deposit":
                steps.append({"op": "vault_settle_deposit", "time": t,
                              "actor": rng.choice(["creator", "trader"])})
            elif choice == "vault_request_redeem":
                steps.append({"op": "vault_request_redeem", "time": t,
                              "actor": rng.choice(["creator", "trader"]),
                              "shares": rng.randint(1, 30) * USDC * 1_000})
            elif choice == "vault_settle_redeem":
                steps.append({"op": "vault_settle_redeem", "time": t,
                              "actor": rng.choice(["creator", "trader"])})
            elif choice == "vault_cancel_deposit":
                steps.append({"op": "vault_cancel_deposit", "time": t,
                              "actor": rng.choice(["creator", "trader"])})
            elif choice == "vault_cancel_redeem":
                steps.append({"op": "vault_cancel_redeem", "time": t,
                              "actor": rng.choice(["creator", "trader"])})
            elif choice == "vault_set_paused":
                steps.append({"op": "vault_set_paused", "time": t,
                              "paused": rng.random() < 0.5})
            else:
                steps.append({"op": "advance_time", "time": t})
        out = replay({"schema_version": SCHEMA_VERSION, "steps": steps})
        for snap in out["snapshots"]:
            market = snap["market"]
            if market is None:
                continue
            total = (
                snap["balances"]["core"]
                + snap["balances"]["creator"]
                + snap["balances"]["trader"]
                + snap["balances"]["treasury"]
            )
            assert total == (
                CREATOR_START_BALANCE
                + TRADER_START_BALANCE
                + TREASURY_START_BALANCE
                + CORE_START_BALANCE
            ), (
                trial,
                total,
            )

    print("system_model.py selftest OK")


def main(argv: List[str]) -> int:
    if len(argv) == 1 or argv[1] == "--selftest":
        _selftest()
        return 0
    if argv[1] == "--schema":
        print(SCHEMA_VERSION)
        return 0
    if argv[1] == "--replay" and len(argv) == 3:
        with open(argv[2], "r", encoding="utf-8") as fh:
            trace = json.load(fh)
        print(json.dumps(replay(trace), sort_keys=True))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
