---------------------------- MODULE resolver ----------------------------
(***************************************************************************)
(* Resolution lifecycle of one market: the resolver contract's            *)
(* `ResolutionState`, its signer-mode attestations/proposal, price mode,  *)
(* the guardian, expiry, and market-core's `MarketStatus`.                *)
(*                                                                         *)
(* Source of truth: contracts/resolver/src/lib.rs (record_attestation,    *)
(* cancel_proposal, finalize_signers, guardian_void_market, resolve_price,*)
(* expire_market) and contracts/market-core/src/lib.rs (resolve,          *)
(* void_market). See docs/formal/README.md for the abstraction.           *)
(*                                                                         *)
(* Soroban reverts an invocation atomically on any error, so an error is  *)
(* modelled as the action not being enabled. The order of the guards      *)
(* therefore only matters for *which* error the contract reports.         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Signers,        \* the configured signer set (resolver SignerConfig.signers)
    T,              \* attestation threshold
    C,              \* market close_time
    W,              \* dispute_window
    RG, OG, SG,     \* REVEAL / ORACLE / SIGNER grace after close_time
    D,              \* resolution deadline (close_time + RESOLUTION_GRACE_SECS)
    MaxCancels,     \* MAX_CANCELS_PER_MARKET
    AllowPrice,     \* BOOLEAN: price mode (and a flapping oracle) is reachable
    AllowGuardian,  \* BOOLEAN: the guardian (#344: a role distinct from the
                    \* admin) may cancel a proposal / void
    Large,          \* BOOLEAN (#344): sets_minted >= VetoConfig.threshold_sets,
                    \* so guardian acts are scheduled, vetoable and delayed
    Delay,          \* VetoConfig.delay_secs, in ticks
    AllowExpire,    \* BOOLEAN: anyone may call expire_market
    AllowBypass,    \* BOOLEAN: the market-core admin swaps in another resolver
    Honest          \* signers that (under fairness) attest "Yes" when they can

ASSUME /\ T \in 1..Cardinality(Signers)
       /\ C \in Nat /\ W \in Nat /\ MaxCancels \in Nat
       /\ D >= C + RG /\ D >= C + OG /\ D >= C + SG
       /\ Honest \subseteq Signers

Outcomes == {"Yes", "No", "Invalid"}
Terminal == {"Finalized", "Expired"}   \* ResolutionState::is_terminal()
Min(a, b) == IF a < b THEN a ELSE b
Perm == Permutations(Signers)

(* `now` saturates at D: every guard compares it with a threshold <= D, so  *)
(* later time is indistinguishable. A proposal stores its `age` in ticks,  *)
(* saturating at W, instead of `proposed_at` (now < at + W  <=>  age < W). *)
VARIABLES
    now, status, mode, state, attested, proposal, cancels, oracleUp,
    \* history (auditing only, never read by an action's enabling condition)
    propSeq, cancelled, resolvedBy, resolvedAfterClose, finalSeq, exits,
    \* #344: the scheduled guardian act ("none" | "cancel" | "void") and its
    \* age in ticks, saturating at Delay.
    pendingAct, actAge

vars == << now, status, mode, state, attested, proposal, cancels, oracleUp,
           propSeq, cancelled, resolvedBy, resolvedAfterClose, finalSeq,
           exits, pendingAct, actAge >>
gvars == << pendingAct, actAge >>

NoProp == [outcome |-> "none", age |-> 0, seq |-> 0]
HasProp == proposal.outcome /= "none"
Count(o) == Cardinality(attested[o])
Quorum(o) == Count(o) >= T

Init ==
    /\ now = 0
    /\ status = "Open"
    /\ mode = "none"
    /\ state = "Unconfigured"
    /\ attested = [o \in Outcomes |-> {}]
    /\ proposal = NoProp
    /\ cancels = 0
    /\ oracleUp = TRUE
    /\ propSeq = 0
    /\ cancelled = {}
    /\ resolvedBy = "none"
    /\ resolvedAfterClose = FALSE
    /\ finalSeq = 0
    /\ exits = 0
    /\ pendingAct = "none"
    /\ actAge = 0

(* market-core status leaves Open exactly once. `resolve` needs now >= C;  *)
(* `void_market` has no time guard but is only ever called with one.       *)
Leave(newStatus, by) ==
    /\ status = "Open"
    /\ status' = newStatus
    /\ resolvedBy' = by
    /\ resolvedAfterClose' = (now >= C)
    /\ exits' = exits + 1

\* resolver.register_signer_spec: assert_unconfigured, then SignersPending.
RegisterSigners ==
    /\ state \notin Terminal
    /\ mode = "none"
    /\ mode' = "signers"
    /\ state' = "SignersPending"
    /\ UNCHANGED << now, status, attested, proposal, cancels, oracleUp,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits >>

\* resolver.register_price_spec: state stays Unconfigured in price mode.
RegisterPrice ==
    /\ AllowPrice
    /\ state \notin Terminal
    /\ mode = "none"
    /\ mode' = "price"
    /\ UNCHANGED << now, status, state, attested, proposal, cancels, oracleUp,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits >>

\* resolver.attest: dedup per (outcome, signer); first quorum proposes; an
\* Invalid quorum displaces a pending Yes/No proposal (and restarts its
\* window); a pending Invalid is never displaced.
Attest(s, o) ==
    /\ mode = "signers"
    /\ state \notin Terminal
    /\ now >= C
    /\ s \notin attested[o]
    /\ (s \in Honest => o = "Yes")      \* honest signers only ever vote Yes
    /\ attested' = [attested EXCEPT ![o] = @ \cup {s}]
    /\ LET quorum == Cardinality(attested[o]) + 1 >= T
           may    == ~HasProp
                     \/ (o = "Invalid" /\ proposal.outcome /= "Invalid")
       IN IF quorum /\ may
          THEN /\ proposal' = [outcome |-> o, age |-> 0, seq |-> propSeq + 1]
               /\ propSeq' = propSeq + 1
          ELSE UNCHANGED << proposal, propSeq >>
    /\ UNCHANGED << now, status, mode, state, cancels, oracleUp, cancelled,
                    resolvedBy, resolvedAfterClose, finalSeq, exits >>

\* resolver.cancel_proposal(DisputeUpheld): admin, inside the window, rate
\* limited. Removes only the proposal; attestations and counts stay. The
\* contract does not look at ResolutionState here, and neither does this.
Cancel ==
    /\ AllowGuardian
    /\ mode = "signers"
    /\ HasProp
    /\ proposal.age < W
    /\ cancels < MaxCancels
    /\ proposal' = NoProp
    /\ cancels' = cancels + 1
    /\ cancelled' = cancelled \cup {proposal.seq}
    /\ UNCHANGED << now, status, mode, state, attested, oracleUp, propSeq,
                    resolvedBy, resolvedAfterClose, finalSeq, exits >>

\* resolver.finalize_signers. It does not check ResolutionState itself; a
\* finalized or voided market fails inside market-core (MarketNotOpen).
Finalize ==
    /\ mode = "signers"
    /\ pendingAct = "none"      \* #344: a scheduled act freezes finalization
    /\ HasProp
    /\ proposal.age >= W
    /\ Quorum(proposal.outcome)
    /\ Leave(IF proposal.outcome = "Invalid" THEN "Void" ELSE proposal.outcome,
             "signers")
    /\ state' = "Finalized"
    /\ finalSeq' = proposal.seq
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp, propSeq,
                    cancelled >>

\* The GuardianReason predicates of guardian_void_market. `window`: FALSE
\* when executing an act scheduled inside the dispute window (#344).
VoidReason(window) ==
    /\ state \notin Terminal
    /\ \/ (mode = "signers" /\ HasProp /\ (proposal.age < W \/ ~window)) \* DisputeUpheld
       \/ (mode = "signers" /\ ~HasProp /\ now >= C + SG)         \* SignersStalled
       \/ (mode = "none" /\ now >= C + RG)                        \* UnrevealedSpec
       \/ (mode = "price" /\ now >= C + OG /\ ~oracleUp)          \* OracleUnavailable

\* resolver.guardian_void_market with each GuardianReason's on-chain check.
GuardianVoid ==
    /\ AllowGuardian
    /\ VoidReason(TRUE)
    /\ Leave("Void", "guardian")
    /\ state' = "Finalized"
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp, propSeq,
                    cancelled, finalSeq >>

\* resolver.resolve_price: oracle outcome is environment non-determinism.
ResolvePrice(o) ==
    /\ mode = "price"
    /\ now >= C
    /\ state \notin Terminal
    /\ oracleUp
    /\ Leave(o, "price")
    /\ state' = "Finalized"
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp, propSeq,
                    cancelled, finalSeq >>

\* The oracle feed becoming usable/unusable (staleness, history ageing out).
OracleFlip ==
    /\ AllowPrice
    /\ oracleUp' = ~oracleUp
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits >>

\* resolver.expire_market: after the deadline, settles from a usable price,
\* refuses while a quorum-backed proposal exists, otherwise voids.
Expire ==
    /\ AllowExpire
    /\ state \notin Terminal
    /\ now >= D
    /\ ~(mode = "signers" /\ HasProp /\ Quorum(proposal.outcome))
    /\ \/ /\ mode = "price" /\ oracleUp
          /\ \E o \in {"Yes", "No"} : Leave(o, "price")
          /\ state' = "Finalized"
       \/ /\ ~(mode = "price" /\ oracleUp)
          /\ Leave("Void", "expire")
          /\ state' = "Expired"
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp, propSeq,
                    cancelled, finalSeq >>

Tick ==
    /\ \/ now < D
       \/ (HasProp /\ proposal.age < W)
       \/ (pendingAct /= "none" /\ actAge < Delay)
    /\ now' = Min(now + 1, D)
    /\ proposal' = IF HasProp
                   THEN [proposal EXCEPT !.age = Min(@ + 1, W)]
                   ELSE proposal
    /\ actAge' = IF pendingAct /= "none" THEN Min(actAge + 1, Delay) ELSE actAge
    /\ UNCHANGED << status, mode, state, attested, cancels, oracleUp, propSeq,
                    cancelled, resolvedBy, resolvedAfterClose, finalSeq,
                    exits, pendingAct >>

(* #344: on a Large market the guardian's cancel / void is scheduled after  *)
(* its checks pass, then vetoed by the committee or executed after Delay,   *)
(* with the reason re-checked (an act whose reason lapsed is dropped).      *)
ScheduleAct ==
    /\ AllowGuardian /\ Large /\ pendingAct = "none"
    /\ \/ /\ mode = "signers" /\ HasProp /\ proposal.age < W /\ cancels < MaxCancels
          /\ pendingAct' = "cancel"
       \/ /\ VoidReason(TRUE)
          /\ pendingAct' = "void"
    /\ actAge' = 0
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    oracleUp, propSeq, cancelled, resolvedBy,
                    resolvedAfterClose, finalSeq, exits >>

VetoAct ==
    /\ pendingAct /= "none"
    /\ pendingAct' = "none" /\ actAge' = 0
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    oracleUp, propSeq, cancelled, resolvedBy,
                    resolvedAfterClose, finalSeq, exits >>

ExecuteAct ==
    /\ pendingAct /= "none" /\ actAge >= Delay
    /\ pendingAct' = "none" /\ actAge' = 0
    /\ IF pendingAct = "cancel" /\ HasProp /\ cancels < MaxCancels
       THEN /\ proposal' = NoProp
            /\ cancels' = cancels + 1
            /\ cancelled' = cancelled \cup {proposal.seq}
            /\ UNCHANGED << now, status, mode, state, attested, oracleUp,
                            propSeq, resolvedBy, resolvedAfterClose, finalSeq,
                            exits >>
       ELSE IF pendingAct = "void" /\ VoidReason(FALSE)
       THEN /\ Leave("Void", "guardian")
            /\ state' = "Finalized"
            /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp,
                            propSeq, cancelled, finalSeq >>
       ELSE UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                         oracleUp, propSeq, cancelled, resolvedBy,
                         resolvedAfterClose, finalSeq, exits >>

Next ==
    \/ RegisterSigners /\ UNCHANGED gvars
    \/ RegisterPrice /\ UNCHANGED gvars
    \/ (\E s \in Signers, o \in Outcomes : Attest(s, o)) /\ UNCHANGED gvars
    \/ Cancel /\ ~Large /\ UNCHANGED gvars
    \/ Finalize /\ UNCHANGED gvars
    \/ GuardianVoid /\ ~Large /\ UNCHANGED gvars
    \/ (\E o \in {"Yes", "No"} : ResolvePrice(o)) /\ UNCHANGED gvars
    \/ OracleFlip /\ UNCHANGED gvars
    \/ Expire /\ UNCHANGED gvars
    \/ Tick
    \/ ScheduleAct
    \/ VetoAct
    \/ ExecuteAct

Spec == Init /\ [][Next]_vars

(* Liveness assumptions: time passes, the market is configured, honest      *)
(* signers vote Yes when they can, and a ready proposal is finalized.       *)
LiveSpec ==
    /\ Spec
    /\ WF_vars(Tick)
    /\ WF_vars(RegisterSigners /\ UNCHANGED gvars)
    /\ WF_vars(Finalize /\ UNCHANGED gvars)
    /\ \A s \in Honest : WF_vars(Attest(s, "Yes") /\ UNCHANGED gvars)

(***************************************************************************)
(* Properties                                                              *)
(***************************************************************************)
TypeOK ==
    /\ now \in 0..D
    /\ status \in {"Open", "Yes", "No", "Void"}
    /\ mode \in {"none", "price", "signers"}
    /\ state \in {"Unconfigured", "SignersPending"} \cup Terminal
    /\ attested \in [Outcomes -> SUBSET Signers]
    /\ proposal.outcome \in Outcomes \cup {"none"}
    /\ cancels \in 0..MaxCancels
    /\ exits \in 0..1

\* AtMostOnceFinal: market-core leaves Open at most once ...
AtMostOnceFinal == exits <= 1
\* ... and never changes afterwards (also: a Void market is never Resolved).
StatusMonotone == [][status /= "Open" => status' = status]_vars
VoidMeansNoResolve == [][status = "Void" => status' = "Void"]_vars

\* The resolver reports a terminal state only for a non-Open market.
FinalImpliesClosed == state \in Terminal => status /= "Open"

\* Any Yes/No result of a signer-mode market had threshold support (counts
\* only ever grow). Fails only through the AdminBypass trust assumption.
ResolvedOutcomeHadThreshold ==
    (mode = "signers" /\ status \in {"Yes", "No"}) => Quorum(status)

\* A cancelled proposal is never the one finalized: finalization consumes a
\* proposal created after (and distinct from) every cancelled one.
NoFinalizeAfterCancelWithoutNewProposal ==
    resolvedBy = "signers" => finalSeq \notin cancelled

\* No resolution or void of any kind before close_time, except admin bypass.
NoResolveBeforeClose ==
    (status /= "Open" /\ resolvedBy /= "bypass") => resolvedAfterClose


\* Signer finalization only happens once the proposal's dispute window elapsed.
WindowRespected ==
    [][(status = "Open" /\ resolvedBy' = "signers") => proposal.age >= W]_vars

\* A pending proposal is never replaced by a later attestation, except by an
\* Invalid quorum (the claimed "re-proposal resets proposed_at" griefing).
ProposalTimestampStable ==
    [][(HasProp /\ proposal'.outcome \in Outcomes /\ proposal'.outcome /= "Invalid")
       => proposal'.seq = proposal.seq]_vars

\* Witness property (expected to be violated): an Invalid quorum displaces a
\* pending Yes/No proposal. Intended behaviour; see README.
NoInvalidDisplacement ==
    [][~(proposal.outcome \in {"Yes", "No"} /\ proposal'.outcome = "Invalid")]_vars

\* Witness property (expected to be violated by resolver_cancel.cfg): a
\* quorum exists for an outcome but no proposal does, so finalize_signers
\* fails with NoProposal although the signers "agreed".
NoStrandedQuorum ==
    ~(mode = "signers" /\ state = "SignersPending" /\ ~HasProp
      /\ \E o \in Outcomes : Quorum(o))

\* #344: on a Large market no guardian void or cancel happens without a
\* scheduled act that waited the full Delay.
NoLargeVoidWithoutDelay ==
    [][(Large /\ status = "Open" /\ resolvedBy' = "guardian")
       => (pendingAct = "void" /\ actAge >= Delay)]_vars
NoLargeCancelWithoutDelay ==
    [][(Large /\ cancels' > cancels) => (pendingAct = "cancel" /\ actAge >= Delay)]_vars

\* Liveness: honest signers attesting Yes lead to a Resolved market.
Liveness == <>(status \in {"Yes", "No"})

=========================================================================
