# Reasoning registry error migration

ADR 0006 reserves contract error codes `3001..=3999` for the reasoning
registry. The registry now uses explicit discriminants in that range.

| Old code | New code | Variant |
|---|---:|---|
| 10 | 3010 | `TraceAlreadyConsumed` |
| 11 | 3011 | `NoPendingAdmin` |
| 12 | 3012 | `PendingAdminExpired` |

Codes `3013..=3048` replace the registry's former private implementation
codes (`100..=134` and `129` duplicate). Consumers should key on the registry
contract identity plus the contract error code and migrate all comparisons to
the explicit `3001..=3999` range.


## Resolver, router, timelock, signer-stake, outcome tokens and test-oracle (#480)

ADR 0006 gives every contract a disjoint error range so `Error(Contract, #N)`
identifies the emitter. Issue #480 moved the resolver's own variants into
`1001..=1056`, its mapped market-core/registry variants into `1101..=1113`,
and renumbered router (`4001..`), timelock (`5001..`), signer-stake
(`6001..`), outcome-token (`7001..`), outcome-token-factory (`8001..`) and
test-oracle (`9001..`) by adding their `*_ERROR_BASE` offset to every
variant. Variant names are unchanged; only the numeric discriminants moved.

`scripts/interface-manifest/error-ranges.toml` (checked by `make
error-ranges` in CI) enforces the ranges against the built wasm. Contracts
deployed before this change keep emitting the old codes until they are
redeployed; the tables below are the old → new mapping consumers need during
rollout.

## resolver
| Old code | New code | Variant |
|---|---:|---|
| 1 | 1001 | `NotInitialized` |
| 2 | 1002 | `Unauthorized` |
| 3 | 1003 | `InvalidConfig` |
| 4 | 1004 | `MarketAlreadyConfigured` |
| 5 | 1005 | `MarketNotConfigured` |
| 6 | 1006 | `WrongMode` |
| 7 | 1007 | `MarketNotClosed` |
| 8 | 1008 | `PriceUnavailable` |
| 9 | 1009 | `StalePrice` |
| 10 | 1010 | `InvalidPrice` |
| 11 | 1011 | `NotSigner` |
| 12 | 1012 | `AlreadyAttested` |
| 13 | 1013 | `ThresholdNotReached` |
| 14 | 1014 | `DisputeActive` |
| 15 | 1015 | `DisputeWindowOpen` |
| 16 | 1016 | `NoProposal` |
| 17 | 1017 | `AlreadyFinalized` |
| 18 | 1018 | `SpecHashMismatch` |
| 19 | 1019 | `DeadlineNotReached` |
| 20 | 1020 | `ResolutionAvailable` |
| 21 | 1021 | `DomainMismatch` |
| 22 | 1022 | `StaleRound` |
| 23 | 1023 | `TooManySignatures` |
| 24 | 1024 | `DisputeWindowClosed` |
| 25 | 1025 | `NoDispute` |
| 26 | 1026 | `CommitteeNotFound` |
| 27 | 1027 | `RotationPending` |
| 28 | 1028 | `RotationNotReady` |
| 29 | 1029 | `RotationBoundExceeded` |
| 30 | 1030 | `DuplicateMember` |
| 31 | 1031 | `CommitteeTooLarge` |
| 32 | 1032 | `EvidenceDisabled` |
| 33 | 1033 | `EvidenceRequired` |
| 34 | 1034 | `EvidenceNotFound` |
| 35 | 1035 | `EvidenceAuthorMismatch` |
| 36 | 1036 | `EvidenceMarketMismatch` |
| 37 | 1037 | `EvidenceTooEarly` |
| 38 | 1038 | `EvidenceAlreadyUsed` |
| 39 | 1039 | `GuardianNotAllowed` |
| 40 | 1040 | `TooManyCancels` |
| 41 | 1041 | `SnapshotExists` |
| 42 | 1042 | `NoPendingAdmin` |
| 43 | 1043 | `PendingAdminExpired` |
| 44 | 1044 | `BountyTokenNotSet` |
| 45 | 1045 | `InvalidBounty` |
| 46 | 1046 | `BountyFundingClosed` |
| 47 | 1047 | `BountyFunderMismatch` |
| 48 | 1048 | `NoBounty` |
| 49 | 1049 | `BountyNotFinal` |
| 50 | 1050 | `GuardianActPending` |
| 51 | 1051 | `NoPendingGuardianAct` |
| 52 | 1052 | `GuardianActNotReady` |
| 53 | 1053 | `NoPendingGuardian` |
| 54 | 1054 | `PendingGuardianExpired` |
| 55 | 1055 | `NotVetoMember` |
| 56 | 1056 | `AlreadyVetoed` |
| 1044 | 1101 | `MarketCoreMarketNotFound` |
| 1045 | 1102 | `MarketCoreNotFinal` |
| 1046 | 1103 | `MarketCoreMarketNotOpen` |
| 1047 | 1104 | `MarketCoreMarketClosed` |
| 1048 | 1105 | `MarketCoreInsufficientLiquidity` |
| 1049 | 1106 | `MarketCoreInsufficientShares` |
| 1050 | 1107 | `MarketCoreAlreadyClaimed` |
| 1051 | 1108 | `MarketCoreNothingToRedeem` |
| 1052 | 1109 | `MarketCoreInvalidAmount` |
| 1053 | 1110 | `MarketCoreOverflow` |
| 1054 | 1111 | `MarketCoreSlippageExceeded` |
| 1055 | 1112 | `MarketCoreCallFailed` |
| 1056 | 1113 | `RegistryCallFailed` |

## router
| Old code | New code | Variant |
|---|---:|---|
| 1 | 4001 | `NotInitialized` |
| 2 | 4002 | `InvalidConfig` |
| 3 | 4003 | `DomainMismatch` |
| 4 | 4004 | `InvalidTrace` |
| 5 | 4005 | `UnsupportedRule` |
| 6 | 4006 | `ActionMismatch` |
| 7 | 4007 | `InvalidTradeResult` |
| 8 | 4008 | `TreasuryMismatch` |
| 9 | 4009 | `WiringMismatch` |
| 10 | 4010 | `RuleMismatch` |

## timelock
| Old code | New code | Variant |
|---|---:|---|
| 1 | 5001 | `NotInitialized` |
| 2 | 5002 | `Unauthorized` |
| 3 | 5003 | `InvalidConfig` |
| 4 | 5004 | `OperationNotFound` |
| 5 | 5005 | `OperationNotReady` |
| 6 | 5006 | `OperationExpired` |
| 7 | 5007 | `OperationNotPending` |
| 8 | 5008 | `EmergencyNotAllowed` |
| 9 | 5009 | `DelayOutOfRange` |
| 10 | 5010 | `FloorRaiseRequiresTimelock` |
| 11 | 5011 | `NoPendingAdmin` |
| 12 | 5012 | `AdminTransferExpired` |
| 13 | 5013 | `SelfCallUnsupported` |
| 14 | 5014 | `EmergencyRuleExpired` |
| 15 | 5015 | `EmergencyArgsRejected` |
| 16 | 5016 | `EmergencyRateLimited` |
| 17 | 5017 | `InvalidEmergencyRule` |
| 18 | 5018 | `TooManyEmergencyRules` |
| 19 | 5019 | `RequiresSchedule` |
| 20 | 5020 | `NoAdmin` |
| 21 | 5021 | `InvalidRoles` |
| 22 | 5022 | `NoPendingRecovery` |
| 23 | 5023 | `RecoveryNotReady` |

## signer-stake
| Old code | New code | Variant |
|---|---:|---|
| 1 | 6001 | `InsufficientBond` |
| 2 | 6002 | `UnbondingStaked` |
| 3 | 6003 | `TooEarlyToWithdraw` |
| 4 | 6004 | `UnauthorizedSlash` |
| 5 | 6005 | `SlashAmountTooLarge` |
| 6 | 6006 | `InsufficientSlashAmount` |
| 7 | 6007 | `InvalidConfig` |
| 8 | 6008 | `NothingToWithdraw` |
| 9 | 6009 | `TransferFailed` |
| 10 | 6010 | `AlreadyLocked` |
| 11 | 6011 | `NotLocked` |

## outcome-token
| Old code | New code | Variant |
|---|---:|---|
| 1 | 7001 | `InvalidAmount` |
| 2 | 7002 | `InsufficientBalance` |
| 3 | 7003 | `InsufficientAllowance` |
| 4 | 7004 | `InvalidExpiration` |
| 5 | 7005 | `Redeemed` |
| 6 | 7006 | `Overflow` |

## outcome-token-factory
| Old code | New code | Variant |
|---|---:|---|
| 1 | 8001 | `InvalidAmount` |
| 2 | 8002 | `TokenNotDeployed` |

## test-oracle
| Old code | New code | Variant |
|---|---:|---|
| 1 | 9001 | `NotInitialized` |
| 2 | 9002 | `Unauthorized` |
| 3 | 9003 | `UnknownAsset` |
| 4 | 9004 | `MisalignedTimestamp` |
| 5 | 9005 | `FutureTimestamp` |
| 6 | 9006 | `TooManyRecords` |
| 7 | 9007 | `InvalidConfig` |
| 8 | 9008 | `TooManyAssets` |

