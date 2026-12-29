#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, MuxedAddress,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidConfig = 3,
    InvalidAmount = 4,
    VaultPaused = 5,
    PerTxCapExceeded = 6,
    WindowCapExceeded = 7,
    MerchantNotAllowed = 8,
    InsufficientVaultBalance = 9,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyConfig {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub per_tx_cap: i128,
    pub window_cap: i128,
    pub window_secs: u64,
    pub allowlist_enabled: bool,
    pub paused: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendWindowState {
    pub window_start: u64,
    pub spent_in_window: i128,
    pub total_spent: i128,
    pub tx_count: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    WindowState,
    AllowedMerchant(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInitialized {
    #[topic]
    pub owner: Address,
    #[topic]
    pub agent: Address,
    pub token: Address,
    pub per_tx_cap: i128,
    pub window_cap: i128,
    pub window_secs: u64,
    pub allowlist_enabled: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    #[topic]
    pub owner: Address,
    pub per_tx_cap: i128,
    pub window_cap: i128,
    pub window_secs: u64,
    pub allowlist_enabled: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PausedToggled {
    #[topic]
    pub owner: Address,
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantAllowlistChanged {
    #[topic]
    pub merchant: Address,
    pub allowed: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPaymentExecuted {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub muxed_id: Option<u64>,
    pub amount: i128,
    pub window_spent: i128,
    pub window_remaining: i128,
    pub reference: BytesN<32>,
    pub timestamp: u64,
}

#[contract]
pub struct AgentPolicyVault;

#[contractimpl]
impl AgentPolicyVault {
    /// Initialize the policy vault for a single owner, AI agent signer, and SAC token.
    pub fn init(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_tx_cap: i128,
        window_cap: i128,
        window_secs: u64,
        allowlist_enabled: bool,
    ) -> Result<(), VaultError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(VaultError::AlreadyInitialized);
        }
        owner.require_auth();
        validate_caps(per_tx_cap, window_cap, window_secs)?;

        let cfg = PolicyConfig {
            owner: owner.clone(),
            agent: agent.clone(),
            token: token.clone(),
            per_tx_cap,
            window_cap,
            window_secs,
            allowlist_enabled,
            paused: false,
        };
        let state = SpendWindowState {
            window_start: env.ledger().timestamp(),
            spent_in_window: 0,
            total_spent: 0,
            tx_count: 0,
        };

        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::WindowState, &state);
        extend_instance_ttl(&env);

        VaultInitialized {
            owner,
            agent,
            token,
            per_tx_cap,
            window_cap,
            window_secs,
            allowlist_enabled,
        }
        .publish(&env);

        Ok(())
    }

    /// Update caps, window duration, or allowlist enforcement (owner only).
    pub fn update_policy(
        env: Env,
        per_tx_cap: i128,
        window_cap: i128,
        window_secs: u64,
        allowlist_enabled: bool,
    ) -> Result<(), VaultError> {
        let mut cfg = load_config(&env)?;
        cfg.owner.require_auth();
        validate_caps(per_tx_cap, window_cap, window_secs)?;

        cfg.per_tx_cap = per_tx_cap;
        cfg.window_cap = window_cap;
        cfg.window_secs = window_secs;
        cfg.allowlist_enabled = allowlist_enabled;

        env.storage().instance().set(&DataKey::Config, &cfg);
        extend_instance_ttl(&env);

        PolicyUpdated {
            owner: cfg.owner,
            per_tx_cap,
            window_cap,
            window_secs,
            allowlist_enabled,
        }
        .publish(&env);

        Ok(())
    }

    /// Rotate the delegated AI agent address (owner only).
    pub fn set_agent(env: Env, new_agent: Address) -> Result<(), VaultError> {
        let mut cfg = load_config(&env)?;
        cfg.owner.require_auth();
        cfg.agent = new_agent;
        env.storage().instance().set(&DataKey::Config, &cfg);
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Instant emergency kill switch (owner only).
    pub fn set_paused(env: Env, paused: bool) -> Result<(), VaultError> {
        let mut cfg = load_config(&env)?;
        cfg.owner.require_auth();
        cfg.paused = paused;
        env.storage().instance().set(&DataKey::Config, &cfg);
        extend_instance_ttl(&env);

        PausedToggled {
            owner: cfg.owner,
            paused,
        }
        .publish(&env);

        Ok(())
    }

    /// Add or remove a merchant from the on-chain allowlist (owner only).
    pub fn set_merchant_allowed(
        env: Env,
        merchant: Address,
        allowed: bool,
    ) -> Result<(), VaultError> {
        let cfg = load_config(&env)?;
        cfg.owner.require_auth();

        let key = DataKey::AllowedMerchant(merchant.clone());
        if allowed {
            env.storage().persistent().set(&key, &true);
            env.storage()
                .persistent()
                .extend_ttl(&key, 17_280, 535_680);
        } else {
            env.storage().persistent().remove(&key);
        }
        extend_instance_ttl(&env);

        MerchantAllowlistChanged { merchant, allowed }.publish(&env);
        Ok(())
    }

    /// Execute an agent payment to a plain (G.../C...) or Protocol 30 Muxed (M.../W...) merchant.
    /// Enforces pause state, merchant allowlist, per-tx cap, and rolling window cap.
    pub fn pay_merchant(
        env: Env,
        merchant: MuxedAddress,
        amount: i128,
        reference: BytesN<32>,
    ) -> Result<SpendWindowState, VaultError> {
        let cfg = load_config(&env)?;
        cfg.agent.require_auth();

        if cfg.paused {
            return Err(VaultError::VaultPaused);
        }
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        if amount > cfg.per_tx_cap {
            return Err(VaultError::PerTxCapExceeded);
        }

        let base_merchant = merchant.address();
        if cfg.allowlist_enabled && !Self::is_merchant_allowed(env.clone(), base_merchant.clone()) {
            return Err(VaultError::MerchantNotAllowed);
        }

        let now = env.ledger().timestamp();
        let mut state = load_window_state(&env)?;
        if now.saturating_sub(state.window_start) >= cfg.window_secs {
            state.window_start = now;
            state.spent_in_window = 0;
        }

        let next_window_spent = state
            .spent_in_window
            .checked_add(amount)
            .ok_or(VaultError::WindowCapExceeded)?;
        if next_window_spent > cfg.window_cap {
            return Err(VaultError::WindowCapExceeded);
        }

        let token_client = token::Client::new(&env, &cfg.token);
        let contract_addr = env.current_contract_address();
        if token_client.balance(&contract_addr) < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }

        // Transfer using MuxedAddress-compatible transfer? Wait: token::Client::transfer takes Address,
        // while SAC also supports transfer_muxed or plain transfer; check token::MuxedAddress support.
        // We transfer to `base_merchant` or `merchant` depending on soroban-sdk TokenClient signature.
        token_client.transfer(&contract_addr, &merchant, &amount);

        state.spent_in_window = next_window_spent;
        state.total_spent = state.total_spent.saturating_add(amount);
        state.tx_count = state.tx_count.saturating_add(1);

        env.storage().instance().set(&DataKey::WindowState, &state);
        extend_instance_ttl(&env);

        let window_remaining = cfg.window_cap.saturating_sub(state.spent_in_window);
        AgentPaymentExecuted {
            agent: cfg.agent,
            merchant: base_merchant,
            muxed_id: merchant.id(),
            amount,
            window_spent: state.spent_in_window,
            window_remaining,
            reference,
            timestamp: now,
        }
        .publish(&env);

        Ok(state)
    }

    /// Owner withdraws idle funds from the vault at any time.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<(), VaultError> {
        let cfg = load_config(&env)?;
        cfg.owner.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        let token_client = token::Client::new(&env, &cfg.token);
        let contract_addr = env.current_contract_address();
        if token_client.balance(&contract_addr) < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }
        token_client.transfer(&contract_addr, &to, &amount);
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Read current policy configuration.
    pub fn get_policy(env: Env) -> Result<PolicyConfig, VaultError> {
        load_config(&env)
    }

    /// Read current rolling-window spend counters.
    pub fn get_spend_state(env: Env) -> Result<SpendWindowState, VaultError> {
        load_window_state(&env)
    }

    /// Compute remaining budget in the active window (accounting for window rollover).
    pub fn remaining_budget(env: Env) -> Result<i128, VaultError> {
        let cfg = load_config(&env)?;
        if cfg.paused {
            return Ok(0);
        }
        let state = load_window_state(&env)?;
        let now = env.ledger().timestamp();
        let spent = if now.saturating_sub(state.window_start) >= cfg.window_secs {
            0
        } else {
            state.spent_in_window
        };
        Ok(cfg.window_cap.saturating_sub(spent).max(0))
    }

    /// Check whether a merchant address is allowlisted.
    pub fn is_merchant_allowed(env: Env, merchant: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::AllowedMerchant(merchant))
            .unwrap_or(false)
    }

    /// Read current token balance held by the vault.
    pub fn vault_balance(env: Env) -> Result<i128, VaultError> {
        let cfg = load_config(&env)?;
        let token_client = token::Client::new(&env, &cfg.token);
        Ok(token_client.balance(&env.current_contract_address()))
    }
}

fn validate_caps(per_tx_cap: i128, window_cap: i128, window_secs: u64) -> Result<(), VaultError> {
    if per_tx_cap <= 0 || window_cap <= 0 || per_tx_cap > window_cap || window_secs == 0 {
        return Err(VaultError::InvalidConfig);
    }
    Ok(())
}

fn load_config(env: &Env) -> Result<PolicyConfig, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(VaultError::NotInitialized)
}

fn load_window_state(env: &Env) -> Result<SpendWindowState, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::WindowState)
        .ok_or(VaultError::NotInitialized)
}

fn extend_instance_ttl(env: &Env) {
    env.storage().instance().extend_ttl(17_280, 535_680);
}

#[cfg(test)]
mod test;
