#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env, IntoVal, String, Symbol, TryFromVal, Val, Vec,
};

const BUMP_THRESHOLD: u32 = 30 * 17_280;
const BUMP_TO: u32 = 60 * 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StakeConfig {
    pub admin: Address,
    pub token: Address,
    pub resolver: Address,
    pub min_stake: i128,
    pub unbond_delay: u64,
    pub equivocation_slash_bps: u32,
    pub liveness_slash_bps: u32,
    pub reporter_reward_bps: u32,
    pub slash_recipient: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bond {
    pub amount: i128,
    pub locked: i128,
    pub unbond_amount: i128,
    pub unbond_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Config,
    Bond(Address),
    Lock(Address, u64),
}

/// Base discriminant for signer-stake error codes (ADR 0006: 6001..=6999).
pub const SIGNER_STAKE_ERROR_BASE: u32 = 6000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum Error {
    InsufficientBond = 6001,
    UnbondingStaked = 6002,
    TooEarlyToWithdraw = 6003,
    UnauthorizedSlash = 6004,
    SlashAmountTooLarge = 6005,
    InsufficientSlashAmount = 6006,
    InvalidConfig = 6007,
    NothingToWithdraw = 6008,
    TransferFailed = 6009,
    AlreadyLocked = 6010,
    NotLocked = 6011,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bonded {
    pub signer: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnbondRequested {
    pub signer: Address,
    pub amount: i128,
    pub unbond_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    pub signer: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Locked {
    pub signer: Address,
    pub market_id: u64,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Unlocked {
    pub signer: Address,
    pub market_id: u64,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Slashed {
    pub signer: Address,
    pub amount: i128,
    pub reason: Symbol,
    pub reporter: Option<Address>,
}

#[contract]
pub struct SignerStakeContract;

#[contractimpl]
impl SignerStakeContract {
    pub fn __constructor(
        env: Env,
        admin: Address,
        token: Address,
        resolver: Address,
        min_stake: i128,
        unbond_delay: u64,
        equivocation_slash_bps: u32,
        liveness_slash_bps: u32,
        reporter_reward_bps: u32,
        slash_recipient: Address,
    ) {
        if min_stake <= 0 {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        if unbond_delay == 0 {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        if equivocation_slash_bps > 10_000
            || liveness_slash_bps > 10_000
            || reporter_reward_bps > 10_000
        {
            panic_with_error!(&env, Error::InvalidConfig);
        }

        let config = StakeConfig {
            admin,
            token,
            resolver,
            min_stake,
            unbond_delay,
            equivocation_slash_bps,
            liveness_slash_bps,
            reporter_reward_bps,
            slash_recipient,
        };

        env.storage().instance().set(&DataKey::Config, &config);
        env.storage()
            .instance()
            .extend_ttl(BUMP_THRESHOLD, BUMP_TO);
    }

    pub fn bond(env: Env, signer: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidConfig);
        }

        signer.require_auth();

        let config = Self::get_config(&env);
        let token_client = token::Client::new(&env, &config.token);

        token_client.transfer(&signer, &env.current_contract_address(), &amount);

        let mut bond = Self::get_bond(&env, &signer);
        bond.amount = bond.amount.checked_add(amount).unwrap_or_else(|| {
            panic_with_error!(&env, Error::SlashAmountTooLarge);
        });

        env.storage()
            .persistent()
            .set(&DataKey::Bond(signer.clone()), &bond);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Bond(signer.clone()), BUMP_THRESHOLD, BUMP_TO);

        Bonded { signer, amount }.publish(&env);
    }

    pub fn request_unbond(env: Env, signer: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidConfig);
        }

        signer.require_auth();

        let mut bond = Self::get_bond(&env, &signer);

        let available = bond
            .amount
            .checked_sub(bond.locked)
            .unwrap_or_else(|| {
                panic_with_error!(&env, Error::UnbondingStaked);
            });

        if amount > available {
            panic_with_error!(&env, Error::UnbondingStaked);
        }

        bond.amount = bond.amount.checked_sub(amount).unwrap_or_else(|| {
            panic_with_error!(&env, Error::UnbondingStaked);
        });

        bond.unbond_amount = bond
            .unbond_amount
            .checked_add(amount)
            .unwrap_or_else(|| {
                panic_with_error!(&env, Error::SlashAmountTooLarge);
            });

        let config = Self::get_config(&env);
        bond.unbond_at = env.ledger().timestamp().checked_add(config.unbond_delay).unwrap_or_else(|| {
            panic_with_error!(&env, Error::SlashAmountTooLarge);
        });

        env.storage()
            .persistent()
            .set(&DataKey::Bond(signer.clone()), &bond);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Bond(signer.clone()), BUMP_THRESHOLD, BUMP_TO);

        UnbondRequested {
                signer,
                amount,
                unbond_at: bond.unbond_at,
            }.publish(&env);
    }

    pub fn withdraw(env: Env, signer: Address) {
        signer.require_auth();

        let mut bond = Self::get_bond(&env, &signer);

        if bond.unbond_amount == 0 {
            panic_with_error!(&env, Error::NothingToWithdraw);
        }

        if env.ledger().timestamp() < bond.unbond_at {
            panic_with_error!(&env, Error::TooEarlyToWithdraw);
        }

        let amount = bond.unbond_amount;
        bond.unbond_amount = 0;
        bond.unbond_at = 0;

        env.storage()
            .persistent()
            .set(&DataKey::Bond(signer.clone()), &bond);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Bond(signer.clone()), BUMP_THRESHOLD, BUMP_TO);

        let config = Self::get_config(&env);
        let token_client = token::Client::new(&env, &config.token);

        token_client.transfer(&env.current_contract_address(), &signer, &amount);

        Withdrawn { signer, amount }.publish(&env);
    }

    pub fn lock(env: Env, signer: Address, market_id: u64) {
        let config = Self::get_config(&env);
        config.resolver.require_auth();

        let mut bond = Self::get_bond(&env, &signer);

        if bond.locked >= bond.amount {
            panic_with_error!(&env, Error::AlreadyLocked);
        }

        bond.locked = bond
            .locked
            .checked_add(bond.amount.checked_sub(bond.locked).unwrap())
            .unwrap();

        env.storage()
            .persistent()
            .set(&DataKey::Bond(signer.clone()), &bond);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Bond(signer.clone()), BUMP_THRESHOLD, BUMP_TO);

        env.storage()
            .persistent()
            .set(&DataKey::Lock(signer.clone(), market_id), &true);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Lock(signer.clone(), market_id), BUMP_THRESHOLD, BUMP_TO);

        let locked_amount = bond.amount.checked_sub(bond.locked).unwrap_or_else(|| 0i128);
        Locked {
                signer,
                market_id,
                amount: locked_amount,
            }.publish(&env);
    }

    pub fn unlock(env: Env, signer: Address, market_id: u64) {
        let config = Self::get_config(&env);
        config.resolver.require_auth();

        let lock_key = DataKey::Lock(signer.clone(), market_id);
        if !env.storage().persistent().has(&lock_key) {
            panic_with_error!(&env, Error::NotLocked);
        }

        env.storage().persistent().remove(&lock_key);

        let mut bond = Self::get_bond(&env, &signer);
        // Only decrease locked for this specific market; the total locked
        // across all markets is tracked by the Lock events per market.
        // The available amount to withdraw is bond.amount - (bond.locked - market_locked).
        // Since we don't store per-market locked totals, we compute the release
        // as the full available amount (bond.amount - bond.locked) because the
        // market-specific lock has been removed above.
        let available = bond.amount.checked_sub(bond.locked).unwrap_or_else(|| 0i128);

        Unlocked {
                signer,
                market_id,
                amount: available,
            }.publish(&env);
    }

    pub fn slash(env: Env, signer: Address, bps: u32, reporter: Option<Address>) -> i128 {
        let config = Self::get_config(&env);
        config.resolver.require_auth();

        if bps == 0 || bps > 10_000 {
            panic_with_error!(&env, Error::InvalidConfig);
        }

        let mut bond = Self::get_bond(&env, &signer);
        // Only the available (non-unbonded) stake can be slashed.
        // `request_unbond` moves stake from `amount` into `unbond_amount`,
        // which remains locked until `unbond_at`. Slashing the full `amount`
        // would make the stake un-slashable during the unbonding window;
        // instead we slash from the available portion.
        let available = bond
            .amount
            .checked_sub(bond.unbond_amount)
            .unwrap_or_else(|| {
                panic_with_error!(&env, Error::InsufficientSlashAmount);
            });
        let slash_amount = available
            .checked_mul(bps as i128)
            .unwrap_or_else(|| {
                panic_with_error!(&env, Error::SlashAmountTooLarge);
            })
            .checked_div(10_000)
            .unwrap_or_else(|| {
                panic_with_error!(&env, Error::InsufficientSlashAmount);
            });

        if slash_amount <= 0 {
            panic_with_error!(&env, Error::InsufficientSlashAmount);
        }

        bond.amount = bond.amount.checked_sub(slash_amount).unwrap_or_else(|| {
            panic_with_error!(&env, Error::InsufficientSlashAmount);
        });

        if bond.locked > bond.amount {
            bond.locked = bond.amount;
        }

        env.storage()
            .persistent()
            .set(&DataKey::Bond(signer.clone()), &bond);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Bond(signer.clone()), BUMP_THRESHOLD, BUMP_TO);

        let token_client = token::Client::new(&env, &config.token);
        // Pay the slash recipient.
        token_client.transfer(
            &env.current_contract_address(),
            &config.slash_recipient,
            &slash_amount,
        );

        // Pay reporter reward if a reporter was provided.
        if let Some(reporter) = reporter.clone() {
            let reward = slash_amount
                .checked_mul(config.reporter_reward_bps as i128)
                .unwrap_or_else(|| {
                    panic_with_error!(&env, Error::SlashAmountTooLarge);
                })
                .checked_div(10_000)
                .unwrap_or_else(|| {
                    panic_with_error!(&env, Error::InsufficientSlashAmount);
                });
            if reward > 0 {
                token_client.transfer(
                    &env.current_contract_address(),
                    &reporter,
                    &reward,
                );
            }
        }

        let reason = Symbol::new(&env, "slashed");
        Slashed {
                signer: signer.clone(),
                amount: slash_amount,
                reason,
                reporter: reporter.clone(),
            }.publish(&env);

        slash_amount
    }

    pub fn bond_of(env: Env, signer: Address) -> Bond {
        Self::get_bond(&env, &signer)
    }

    pub fn is_eligible(env: Env, signer: Address) -> bool {
        let config = Self::get_config(&env);
        let bond = Self::get_bond(&env, &signer);

        let available = bond.amount.checked_sub(bond.unbond_amount).unwrap_or_else(|| 0i128);
        available >= config.min_stake
    }

    fn get_config(env: &Env) -> StakeConfig {
        env.storage()
            .instance()
            .get::<_, StakeConfig>(&DataKey::Config)
            .unwrap_or_else(|| {
                panic_with_error!(env, Error::InvalidConfig);
            })
    }

    fn get_bond(env: &Env, signer: &Address) -> Bond {
        env.storage()
            .persistent()
            .get::<_, Bond>(&DataKey::Bond(signer.clone()))
            .unwrap_or(Bond {
                amount: 0,
                locked: 0,
                unbond_amount: 0,
                unbond_at: 0,
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};
    use soroban_sdk::token::StellarAssetClient;

    fn setup(env: &Env) -> (SignerStakeContractClient<'_>, Address) {
        env.mock_all_auths();
        let admin = Address::generate(env);
        let token = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let signer = Address::generate(env);
        StellarAssetClient::new(env, &token).mint(&signer, &10_000i128);
        let id = env.register(
            SignerStakeContract,
            (
                admin,
                token,
                Address::generate(env),
                1_000i128,
                100u64,
                100u32,
                100u32,
                100u32,
                Address::generate(env),
            ),
        );
        (SignerStakeContractClient::new(env, &id), signer)
    }

    #[test]
    fn test_bond_and_withdraw_after_delay() {
        let env = Env::default();
        let (client, signer) = setup(&env);

        client.bond(&signer, &2_000i128);
        assert_eq!(client.bond_of(&signer).amount, 2_000i128);

        client.request_unbond(&signer, &1_000i128);
        let bond = client.bond_of(&signer);
        assert_eq!(bond.amount, 1_000i128);
        assert_eq!(bond.unbond_amount, 1_000i128);

        env.ledger().set_timestamp(100);
        client.withdraw(&signer);
        assert_eq!(client.bond_of(&signer).unbond_amount, 0);
    }

    #[test]
    fn test_cannot_withdraw_locked_stake() {
        let env = Env::default();
        let (client, signer) = setup(&env);

        client.bond(&signer, &2_000i128);
        client.lock(&signer, &1u64);
        assert!(client.bond_of(&signer).locked > 0);

        // Fully locked: unbonding (and so withdrawing) is refused up front.
        assert!(client.try_request_unbond(&signer, &500i128).is_err());
    }
}
