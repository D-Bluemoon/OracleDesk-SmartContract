//! Plain-Rust reference model for the reasoning-registry (#313).
//!
//! Every state transition mirrors the contract's rules, but is implemented
//! without Soroban SDK types so the fuzzer can compare them cheaply.
//!
//! #505 / #506 add the commit-reveal path: commits share `next_id` with
//! traces, a missed deadline is counted at most once per commit (by
//! `mark_missed` or by a late reveal), the missed-reveal penalty blocks new
//! commits, and reveals of chained commits extend the agent's chain.

use std::collections::{HashMap, HashSet};

/// Contract default for `missed_reveal_limit` (#505).
pub const DEFAULT_MISSED_REVEAL_LIMIT: u64 = 3;
/// Contract default reveal window, used when a commit passes 0.
pub const DEFAULT_REVEAL_DEADLINE_SECS: u64 = 86_400;

#[derive(Clone, Debug, Default)]
pub struct RegistryModel {
    pub next_id: u64,
    pub next_batch_id: u64,
    /// Active agents (agent index 0..NUM_AGENTS).
    pub agents: HashSet<u64>,
    /// Agents ever registered: the contract never re-registers a retired one.
    pub registered: HashSet<u64>,
    pub traces: Vec<TraceEntry>,
    /// market_id → list of trace indices
    pub market_traces: HashMap<u64, Vec<u64>>,
    /// agent_idx → list of trace indices
    pub agent_traces: HashMap<u64, Vec<u64>>,
    /// batch_id → (agent_idx, leaf_count)
    pub batches: HashMap<u64, (u64, u32)>,
    /// agent_idx → batch count
    pub agent_batches: HashMap<u64, u64>,
    /// commit_id → commit (#505/#506).
    pub commits: HashMap<u64, CommitEntry>,
    /// agent_idx → missed-reveal count (#505).
    pub missed: HashMap<u64, u64>,
    /// agent_idx → chain head `seq` (#52/#506).
    pub heads: HashMap<u64, u64>,
}

#[derive(Clone, Debug)]
pub struct TraceEntry {
    pub id: u64,
    pub agent_idx: u64,
    pub market_id: u64,
    /// Written with a `TraceLink` (chained publish or chained reveal).
    pub chained: bool,
}

#[derive(Clone, Debug)]
pub struct CommitEntry {
    pub agent_idx: u64,
    pub deadline: u64,
    pub revealed: bool,
    /// The missed deadline has been counted (`CommitMissed`).
    pub missed: bool,
    /// Made through `commit_chained_trace` (`CommitChained`).
    pub chained: bool,
}

impl RegistryModel {
    pub fn register_agent(&mut self, agent_idx: u64) -> bool {
        if !self.registered.insert(agent_idx) {
            return false;
        }
        self.agents.insert(agent_idx);
        true
    }

    pub fn retire_agent(&mut self, agent_idx: u64) -> bool {
        self.agents.remove(&agent_idx)
    }

    pub fn head(&self, agent_idx: u64) -> u64 {
        self.heads.get(&agent_idx).copied().unwrap_or(0)
    }

    pub fn missed_count(&self, agent_idx: u64) -> u64 {
        self.missed.get(&agent_idx).copied().unwrap_or(0)
    }

    pub fn penalised(&self, agent_idx: u64) -> bool {
        self.missed_count(agent_idx) >= DEFAULT_MISSED_REVEAL_LIMIT
    }

    fn push_trace(&mut self, agent_idx: u64, market_id: u64, chained: bool) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.market_traces.entry(market_id).or_default().push(id);
        self.agent_traces.entry(agent_idx).or_default().push(id);
        self.traces.push(TraceEntry {
            id,
            agent_idx,
            market_id,
            chained,
        });
        if chained {
            *self.heads.entry(agent_idx).or_insert(0) += 1;
        }
        id
    }

    /// Unchained publish. Returns the new trace id on success.
    pub fn publish_trace(&mut self, agent_idx: u64, market_id: u64) -> Option<u64> {
        if !self.agents.contains(&agent_idx) || self.head(agent_idx) > 0 {
            return None;
        }
        Some(self.push_trace(agent_idx, market_id, false))
    }

    /// Chained publish at the current head.
    pub fn publish_chained(&mut self, agent_idx: u64, market_id: u64) -> Option<u64> {
        if !self.agents.contains(&agent_idx) {
            return None;
        }
        Some(self.push_trace(agent_idx, market_id, true))
    }

    /// Returns the new batch id on success.
    pub fn publish_batch(&mut self, agent_idx: u64, leaf_count: u32) -> Option<u64> {
        if !self.agents.contains(&agent_idx) || leaf_count == 0 || leaf_count > 4096 {
            return None;
        }
        let id = self.next_batch_id;
        self.next_batch_id += 1;
        self.batches.insert(id, (agent_idx, leaf_count));
        *self.agent_batches.entry(agent_idx).or_insert(0) += 1;
        Some(id)
    }

    /// `commit_trace` / `commit_chained_trace` with the default window.
    pub fn commit(&mut self, agent_idx: u64, chained: bool, now: u64) -> Option<u64> {
        if !self.agents.contains(&agent_idx) || self.penalised(agent_idx) {
            return None;
        }
        let id = self.next_id;
        self.next_id += 1;
        self.commits.insert(
            id,
            CommitEntry {
                agent_idx,
                deadline: now + DEFAULT_REVEAL_DEADLINE_SECS,
                revealed: false,
                missed: false,
                chained,
            },
        );
        Some(id)
    }

    fn count_missed(&mut self, commit_id: u64) {
        let commit = self.commits.get_mut(&commit_id).expect("known commit");
        assert!(!commit.missed, "commit {commit_id} counted twice");
        commit.missed = true;
        *self.missed.entry(commit.agent_idx).or_insert(0) += 1;
    }

    /// `reveal_trace` (`chained == false`) or `reveal_chained_trace` at the
    /// current head, by the commit's own agent. Returns the trace id.
    pub fn reveal(&mut self, commit_id: u64, chained: bool, now: u64) -> Option<u64> {
        let commit = self.commits.get(&commit_id)?.clone();
        if commit.revealed || !self.agents.contains(&commit.agent_idx) {
            return None;
        }
        if !chained && (commit.chained || self.head(commit.agent_idx) > 0) {
            return None;
        }
        if now > commit.deadline && !commit.missed {
            self.count_missed(commit_id);
        }
        let id = self.push_trace(commit.agent_idx, u64::MAX, chained);
        self.commits.get_mut(&commit_id).expect("known commit").revealed = true;
        Some(id)
    }

    /// `mark_reveal_missed`. Returns the agent's new total.
    pub fn mark_missed(&mut self, commit_id: u64, now: u64) -> Option<u64> {
        let commit = self.commits.get(&commit_id)?.clone();
        if commit.revealed || now <= commit.deadline || commit.missed {
            return None;
        }
        self.count_missed(commit_id);
        Some(self.missed_count(commit.agent_idx))
    }

    /// `forgive_missed_reveals`: may only lower the count.
    pub fn forgive(&mut self, agent_idx: u64, new_count: u64) -> bool {
        if new_count > self.missed_count(agent_idx) {
            return false;
        }
        self.missed.insert(agent_idx, new_count);
        true
    }

    pub fn trace_count(&self) -> u64 {
        self.next_id
    }

    pub fn market_trace_count(&self, market_id: u64) -> u64 {
        self.market_traces.get(&market_id).map_or(0, |v| v.len() as u64)
    }

    pub fn agent_trace_count(&self, agent_idx: u64) -> u64 {
        self.agent_traces.get(&agent_idx).map_or(0, |v| v.len() as u64)
    }

    pub fn batch_count(&self) -> u64 {
        self.next_batch_id
    }

    pub fn agent_batch_count(&self, agent_idx: u64) -> u64 {
        self.agent_batches.get(&agent_idx).copied().unwrap_or(0)
    }
}
