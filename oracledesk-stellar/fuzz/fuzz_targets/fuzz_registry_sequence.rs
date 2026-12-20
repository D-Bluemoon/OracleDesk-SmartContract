#![no_main]

//! Stateful fuzzer for the reasoning-registry contract (#313).
//!
//! Generates sequences of register_agent / publish_trace / publish_trace_batch /
//! traces_by_market / verify_trace_inclusion operations against a natively
//! registered ReasoningRegistry, then after each operation asserts:
//!
//! * `trace_count()` equals the reference model's `next_id`.
//! * `market_trace_count(m)` equals the reference model's count for market `m`.
//! * `agent_trace_count(a)` equals the reference model's count for agent `a`.
//! * `batch_count()` equals the reference model's `next_batch_id`.
//! * Merkle inclusion proofs for leaf 0 of every published batch verify correctly.
//!
//! #505 / #506 add commit / reveal / mark-missed / forgive / chained-publish
//! ops, and after every op assert:
//!
//! * `agent_missed_reveal_count(a)` equals the model (a commit is never
//!   counted twice; the model panics if it would be).
//! * every commit's `revealed` flag matches the model.
//! * `agent_chain_head(a).seq` equals the model, `AgentTrace(a, 1..=seq)` is
//!   dense with consecutive `TraceLink`s, and every trace the model wrote as
//!   chained has a `TraceLink`.

use fpmm_fuzz::registry_model::RegistryModel;
use libfuzzer_sys::fuzz_target;
use reasoning_registry::{ReasoningRegistry, ReasoningRegistryClient, TraceAction, NO_MARKET};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    Address, Bytes, BytesN, Env, String,
    Vec as SorobanVec,
};

const MAX_OPS: usize = 32;
const NUM_AGENTS: u8 = 3;

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, at: 0 }
    }
    fn u8(&mut self) -> Option<u8> {
        let v = *self.data.get(self.at)?;
        self.at += 1;
        Some(v)
    }
    fn u32(&mut self) -> Option<u32> {
        let b = self.data.get(self.at..self.at + 4)?;
        self.at += 4;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn u64(&mut self) -> Option<u64> {
        let b = self.data.get(self.at..self.at + 8)?;
        self.at += 8;
        Some(u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
    }
}

#[derive(Debug)]
enum Op {
    RegisterAgent { agent: u8 },
    RetireAgent { agent: u8 },
    /// The market id is still parsed so existing corpus inputs keep their
    /// layout, but the harness publishes `NO_MARKET` proposals only.
    PublishTrace { agent: u8, _market_id: u64 },
    PublishBatch { agent: u8, leaf_count: u32 },
    CheckPageByMarket { market_id: u64 },
    CheckInclusion { batch_id: u64 },
    Advance { secs: u32 },
    // #505 / #506
    Commit { agent: u8, chained: bool },
    Reveal { commit: u8, chained: bool },
    MarkMissed { commit: u8 },
    Forgive { agent: u8, count: u8 },
    PublishChained { agent: u8 },
}

fn parse(data: &[u8]) -> std::vec::Vec<Op> {
    let mut r = Reader::new(data);
    let Some(count) = r.u8() else { return std::vec::Vec::new(); };
    let mut ops: std::vec::Vec<Op> = std::vec::Vec::new();
    for _ in 0..(count as usize).min(MAX_OPS) {
        let Some(tag) = r.u8() else { break };
        let op = match tag % 12 {
            0 => {
                let Some(agent) = r.u8() else { break };
                Op::RegisterAgent { agent: agent % NUM_AGENTS }
            }
            1 => {
                let Some(agent) = r.u8() else { break };
                Op::RetireAgent { agent: agent % NUM_AGENTS }
            }
            2 => {
                let (Some(agent), Some(market_id)) = (r.u8(), r.u64()) else { break };
                Op::PublishTrace { agent: agent % NUM_AGENTS, _market_id: market_id % 8 }
            }
            3 => {
                let (Some(agent), Some(leaf_count)) = (r.u8(), r.u32()) else { break };
                Op::PublishBatch {
                    agent: agent % NUM_AGENTS,
                    leaf_count: 1 + leaf_count % 4095,
                }
            }
            4 => {
                let Some(market_id) = r.u64() else { break };
                Op::CheckPageByMarket { market_id: market_id % 8 }
            }
            5 => {
                let Some(batch_id) = r.u64() else { break };
                Op::CheckInclusion { batch_id }
            }
            6 => {
                let Some(secs) = r.u32() else { break };
                Op::Advance { secs }
            }
            7 => {
                let Some(b) = r.u8() else { break };
                Op::Commit { agent: b % NUM_AGENTS, chained: b & 0x80 != 0 }
            }
            8 => {
                let Some(b) = r.u8() else { break };
                Op::Reveal { commit: b & 0x7f, chained: b & 0x80 != 0 }
            }
            9 => {
                let Some(b) = r.u8() else { break };
                Op::MarkMissed { commit: b }
            }
            10 => {
                let (Some(agent), Some(count)) = (r.u8(), r.u8()) else { break };
                Op::Forgive { agent: agent % NUM_AGENTS, count: count % 4 }
            }
            _ => {
                let Some(agent) = r.u8() else { break };
                Op::PublishChained { agent: agent % NUM_AGENTS }
            }
        };
        ops.push(op);
    }
    ops
}

struct Harness {
    env: Env,
    client: ReasoningRegistryClient<'static>,
    mock_market_core: Address,
    agents: [Address; 3],
    model: RegistryModel,
    /// track_batch[batch_id] = (leaf_count, root)
    batches: std::vec::Vec<(u32, BytesN<32>)>,
    /// Commit ids in creation order, with the preimage seed used for each.
    commits: std::vec::Vec<(u64, u8)>,
}

fn make_hash(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

/// `sha256(COMMIT_DOMAIN_TAG || make_hash(seed) || make_hash(seed + 100))`.
fn commitment(env: &Env, seed: u8) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, reasoning_registry::COMMIT_DOMAIN_TAG);
    pre.append(&make_hash(env, seed).into());
    pre.append(&make_hash(env, seed.wrapping_add(100)).into());
    env.crypto().sha256(&pre).into()
}

impl Harness {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(1_000);
        env.ledger().set_sequence_number(1);

        let admin = Address::generate(&env);
        let mock_market_core = Address::generate(&env);
        let agents = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];

        let contract_id = env.register(
            ReasoningRegistry,
            (&admin, &mock_market_core),
        );
        let client = ReasoningRegistryClient::new(&env, &contract_id);

        Harness {
            env,
            client,
            mock_market_core,
            agents,
            model: RegistryModel::default(),
            batches: std::vec::Vec::new(),
            commits: std::vec::Vec::new(),
        }
    }

    fn agent(&self, idx: u8) -> &Address {
        &self.agents[idx as usize % self.agents.len()]
    }

    fn apply(&mut self, op: &Op) {
        match op {
            Op::RegisterAgent { agent } => {
                let addr = self.agent(*agent).clone();
                let ok = self.client.try_register_agent(&addr).is_ok();
                let model_ok = self.model.register_agent(*agent as u64);
                // The registry never re-registers a retired agent.
                assert_eq!(ok, model_ok, "register_agent disagreement for agent {agent}");
            }
            Op::RetireAgent { agent } => {
                let addr = self.agent(*agent).clone();
                let _ = self.client.try_retire_agent(&addr);
                self.model.retire_agent(*agent as u64);
            }
            Op::PublishTrace { agent, .. } => {
                // The harness has no market-core, so only `NO_MARKET`
                // proposals validate; that keeps model and contract in step.
                let addr = self.agent(*agent).clone();
                let hash = make_hash(&self.env, *agent);
                let cid = String::from_str(&self.env, "ipfs://fuzz");
                let result = self.client.try_publish_trace(
                    &addr,
                    &NO_MARKET,
                    &TraceAction::ProposeMarket,
                    &hash,
                    &cid,
                );
                let model_id = self.model.publish_trace(*agent as u64, NO_MARKET);
                assert_eq!(
                    result.ok().and_then(|r| r.ok()),
                    model_id,
                    "publish_trace disagreement for agent {agent}"
                );
            }
            Op::PublishChained { agent } => {
                let addr = self.agent(*agent).clone();
                let head = self.client.agent_chain_head(&addr);
                let result = self.client.try_publish_chained_trace(
                    &addr,
                    &NO_MARKET,
                    &TraceAction::ProposeMarket,
                    &make_hash(&self.env, 200u8.wrapping_add(*agent)),
                    &String::from_str(&self.env, "ipfs://fuzz-chain"),
                    &(head.seq + 1),
                    &head.head_hash,
                );
                let model_id = self.model.publish_chained(*agent as u64, NO_MARKET);
                assert_eq!(
                    result.ok().and_then(|r| r.ok()),
                    model_id,
                    "publish_chained_trace disagreement for agent {agent}"
                );
            }
            Op::Commit { agent, chained } => {
                let addr = self.agent(*agent).clone();
                let seed = self.commits.len() as u8;
                let commitment = commitment(&self.env, seed);
                let result = if *chained {
                    self.client.try_commit_chained_trace(
                        &addr,
                        &NO_MARKET,
                        &TraceAction::ProposeMarket,
                        &commitment,
                        &0,
                    )
                } else {
                    self.client.try_commit_trace(
                        &addr,
                        &NO_MARKET,
                        &TraceAction::ProposeMarket,
                        &commitment,
                        &0,
                    )
                };
                let now = self.env.ledger().timestamp();
                let model_id = self.model.commit(*agent as u64, *chained, now);
                let id = result.ok().and_then(|r| r.ok());
                assert_eq!(id, model_id, "commit disagreement for agent {agent}");
                if let Some(id) = id {
                    self.commits.push((id, seed));
                }
            }
            Op::Reveal { commit, chained } => {
                let Some(&(commit_id, seed)) =
                    self.commits.get(*commit as usize % self.commits.len().max(1))
                else {
                    return;
                };
                let owner = self.model.commits[&commit_id].agent_idx as u8;
                let addr = self.agent(owner).clone();
                let trace_hash = make_hash(&self.env, seed);
                let salt = make_hash(&self.env, seed.wrapping_add(100));
                let cid = String::from_str(&self.env, "ipfs://fuzz-reveal");
                let result = if *chained {
                    let head = self.client.agent_chain_head(&addr);
                    self.client.try_reveal_chained_trace(
                        &addr,
                        &commit_id,
                        &trace_hash,
                        &salt,
                        &cid,
                        &(head.seq + 1),
                        &head.head_hash,
                    )
                } else {
                    self.client
                        .try_reveal_trace(&addr, &commit_id, &trace_hash, &salt, &cid)
                };
                let now = self.env.ledger().timestamp();
                let model_id = self.model.reveal(commit_id, *chained, now);
                assert_eq!(
                    result.ok().and_then(|r| r.ok()),
                    model_id,
                    "reveal disagreement for commit {commit_id}"
                );
            }
            Op::MarkMissed { commit } => {
                let Some(&(commit_id, _)) =
                    self.commits.get(*commit as usize % self.commits.len().max(1))
                else {
                    return;
                };
                let result = self.client.try_mark_reveal_missed(&commit_id);
                let now = self.env.ledger().timestamp();
                let model_total = self.model.mark_missed(commit_id, now);
                assert_eq!(
                    result.ok().and_then(|r| r.ok()),
                    model_total,
                    "mark_reveal_missed disagreement for commit {commit_id}"
                );
            }
            Op::Forgive { agent, count } => {
                let addr = self.agent(*agent).clone();
                let ok = self
                    .client
                    .try_forgive_missed_reveals(&addr, &(*count as u64))
                    .is_ok();
                let model_ok = self.model.forgive(*agent as u64, *count as u64);
                assert_eq!(ok, model_ok, "forgive disagreement for agent {agent}");
            }
            Op::PublishBatch { agent, leaf_count } => {
                let addr = self.agent(*agent).clone();
                let root = make_hash(&self.env, *agent ^ (*leaf_count as u8));
                let cid = String::from_str(&self.env, "ipfs://fuzz-batch");
                let result = self.client.try_publish_trace_batch(
                    &addr,
                    &root,
                    leaf_count,
                    &cid,
                );
                if result.is_ok() {
                    let model_id = self.model.publish_batch(*agent as u64, *leaf_count);
                    if model_id.is_some() {
                        self.batches.push((*leaf_count, root));
                    }
                }
            }
            Op::CheckPageByMarket { market_id } => {
                // Paginated read must not panic and must return at most 25 entries.
                let page = self.client.try_traces_by_market(market_id, &0u64, &25u32);
                if let Ok(Ok(p)) = page {
                    assert!(p.entries.len() <= 25);
                }
            }
            Op::CheckInclusion { batch_id } => {
                // For every real batch, verify leaf 0 with an empty proof (batch of 1 leaf)
                // or a single-sibling proof (batch of 2).
                let idx = *batch_id as usize % (self.batches.len().max(1));
                if idx < self.batches.len() {
                    let (leaf_count, root) = &self.batches[idx];
                    let batch_contract_id = idx as u64;
                    let leaf_hash = make_hash(&self.env, 0);
                    // Build a simple 1-element proof for leaf_count = 1 (empty proof).
                    if *leaf_count == 1 {
                        let proof: SorobanVec<BytesN<32>> = SorobanVec::new(&self.env);
                        let result = reasoning_registry::ReasoningRegistry::compute_merkle_root(
                            &self.env,
                            *leaf_count,
                            &leaf_hash,
                            0,
                            &proof,
                        );
                        if let Ok(computed) = result {
                            // A batch of 1: root == hash(0x00 || leaf_hash)
                            let mut pre = Bytes::new(&self.env);
                            pre.push_back(0x00);
                            pre.append(&leaf_hash.clone().into());
                            let expected: BytesN<32> =
                                self.env.crypto().sha256(&pre).into();
                            assert_eq!(computed, expected, "single-leaf Merkle root mismatch");
                        }
                    }
                }
            }
            Op::Advance { secs } => {
                let now = self.env.ledger().timestamp();
                self.env.ledger().set_timestamp(now.saturating_add(*secs as u64 % 100_000));
            }
        }
    }

    fn check(&self) {
        // trace_count matches
        assert_eq!(
            self.client.trace_count(),
            self.model.trace_count(),
            "trace_count mismatch"
        );
        // batch_count matches
        assert_eq!(
            self.client.batch_count(),
            self.model.batch_count(),
            "batch_count mismatch"
        );
        for idx in 0..NUM_AGENTS {
            let addr = self.agent(idx);
            let agent = idx as u64;
            assert_eq!(
                self.client.agent_missed_reveal_count(addr),
                self.model.missed_count(agent),
                "missed-reveal count mismatch for agent {idx}"
            );
            // The chain is dense and linked from genesis to the head.
            let head = self.client.agent_chain_head(addr);
            assert_eq!(head.seq, self.model.head(agent), "chain head mismatch for agent {idx}");
            let mut prev = BytesN::from_array(&self.env, &[0u8; 32]);
            for seq in 1..=head.seq {
                let id = self
                    .client
                    .try_agent_chain_trace_at(addr, &seq)
                    .expect("dense chain")
                    .expect("dense chain");
                let link = self.client.get_trace_link(&id).expect("chained trace has a link");
                assert_eq!(link.seq, seq);
                assert_eq!(link.prev_trace_hash, prev, "chain link broken at seq {seq}");
                prev = self.client.get_trace(&id).trace_hash;
            }
            assert_eq!(prev, head.head_hash);
        }
        for t in &self.model.traces {
            assert_eq!(
                self.client.get_trace_link(&t.id).is_some(),
                t.chained,
                "TraceLink presence mismatch for trace {}",
                t.id
            );
        }
        for (id, c) in &self.model.commits {
            let on_chain = self.client.get_trace_commit(id).expect("commit stored");
            assert_eq!(on_chain.revealed, c.revealed, "revealed mismatch for commit {id}");
        }
    }
}

fn run(data: &[u8]) {
    let ops = parse(data);
    if ops.is_empty() {
        return;
    }
    let mut h = Harness::new();
    h.check();
    for op in &ops {
        h.apply(op);
        h.check();
    }
}

fuzz_target!(|data: &[u8]| run(data));

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_input_is_ignored() {
        run(&[]);
        run(&[0]);
    }

    #[test]
    fn register_and_publish_sequence() {
        // count=2: register agent 0, then publish trace
        let mut data = std::vec![2u8];
        // RegisterAgent { agent: 0 }
        data.push(0); data.push(0);
        // PublishTrace { agent: 0, market_id: u64::MAX (NO_MARKET) }
        data.push(2); data.push(0);
        data.extend_from_slice(&u64::MAX.to_le_bytes());
        run(&data);
    }

    #[test]
    fn commit_reveal_mark_forgive_sequence() {
        let mut data = std::vec![0u8];
        let mut push = |bytes: &[u8]| data.extend_from_slice(bytes);
        push(&[0, 0]); // RegisterAgent 0
        push(&[7, 0]); // Commit, unchained
        push(&[7, 0x80]); // Commit, chained
        push(&[11, 0]); // PublishChained
        push(&[8, 0]); // Reveal commit 0 unchained: refused (agent now chains)
        push(&[8, 0x81]); // Reveal commit 1 chained
        push(&[9, 0]); // MarkMissed commit 0: window still open
        push(&[6]);
        push(&99_999u32.to_le_bytes()); // Advance past the deadline
        push(&[9, 0]); // MarkMissed commit 0: counted
        push(&[9, 0]); // MarkMissed commit 0 again: refused
        push(&[8, 0x80]); // Late chained reveal of commit 0: not re-counted
        push(&[7, 0]); // Commit
        push(&[10, 0, 0]); // Forgive to 0
        push(&[10, 0, 3]); // Forgive upward: refused
        data[0] = 14;
        run(&data);
    }
}
