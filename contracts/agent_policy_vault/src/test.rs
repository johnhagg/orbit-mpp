#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    Address, BytesN, Env, MuxedAddress,
};

fn setup<'a>(
    env: &'a Env,
) -> (
    AgentPolicyVaultClient<'a>,
    Address,
    Address,
    Address,
    Address,
    TokenClient<'a>,
) {
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_767_000_000);

    let owner = Address::generate(env);
    let agent = Address::generate(env);
    let issuer = Address::generate(env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token_id = sac.address();

    let sac_admin = StellarAssetClient::new(env, &token_id);
    let token_client = TokenClient::new(env, &token_id);

    let vault_id = env.register(AgentPolicyVault, ());
    let client = AgentPolicyVaultClient::new(env, &vault_id);

    client.init(
        &owner,
        &agent,
        &token_id,
        &5_000_000,   // per_tx_cap: 0.5 XLM / 0.5 USDC
        &12_000_000,  // window_cap: 1.2 XLM / 1.2 USDC
        &86_400,      // window_secs: 24h
        &true,        // allowlist_enabled
    );

    // Fund vault with 50 tokens (500_000_000 base units)
    sac_admin.mint(&vault_id, &500_000_000);

    (client, owner, agent, token_id, vault_id, token_client)
}

#[test]
fn test_allowlist_and_muxed_payment_and_window_rollover() {
    let env = Env::default();
    let (client, _owner, _agent, _token_id, vault_id, token) = setup(&env);
    let merchant = Address::generate(&env);
    let reference = BytesN::from_array(&env, &[7u8; 32]);

    assert_eq!(client.vault_balance(), 500_000_000);
    assert_eq!(client.remaining_budget(), 12_000_000);

    // Unlisted merchant must fail
    let res = client.try_pay_merchant(
        &MuxedAddress::from(merchant.clone()),
        &2_000_000,
        &reference,
    );
    assert_eq!(res, Err(Ok(VaultError::MerchantNotAllowed)));

    // Allowlist merchant and pay using a muxed sub-address (session_id = 42)
    client.set_merchant_allowed(&merchant, &true);
    assert!(client.is_merchant_allowed(&merchant));

    let muxed_target = MuxedAddress::new(merchant.clone(), 42);
    let state = client.pay_merchant(&muxed_target, &4_000_000, &reference);
    assert_eq!(state.spent_in_window, 4_000_000);
    assert_eq!(state.tx_count, 1);
    assert_eq!(token.balance(&merchant), 4_000_000);
    assert_eq!(token.balance(&vault_id), 496_000_000);
    assert_eq!(client.remaining_budget(), 8_000_000);

    // Second and third payments within daily cap
    client.pay_merchant(&MuxedAddress::from(merchant.clone()), &5_000_000, &reference);
    assert_eq!(client.remaining_budget(), 3_000_000);

    // Fourth payment exceeds window cap (9M + 4M > 12M)
    let over_window = client.try_pay_merchant(
        &MuxedAddress::from(merchant.clone()),
        &4_000_000,
        &reference,
    );
    assert_eq!(over_window, Err(Ok(VaultError::WindowCapExceeded)));

    // Advance ledger past 24h window -> budget resets cleanly
    env.ledger().with_mut(|l| l.timestamp += 86_401);
    assert_eq!(client.remaining_budget(), 12_000_000);

    let after_reset =
        client.pay_merchant(&MuxedAddress::from(merchant.clone()), &3_000_000, &reference);
    assert_eq!(after_reset.spent_in_window, 3_000_000);
    assert_eq!(after_reset.total_spent, 12_000_000);
    assert_eq!(after_reset.tx_count, 3);
}

#[test]
fn test_per_tx_cap_and_kill_switch_and_withdraw() {
    let env = Env::default();
    let (client, owner, _agent, _token_id, _vault_id, token) = setup(&env);
    let merchant = Address::generate(&env);
    let reference = BytesN::from_array(&env, &[9u8; 32]);
    client.set_merchant_allowed(&merchant, &true);

    // Exceeds per_tx_cap (5_000_000)
    let over_tx = client.try_pay_merchant(
        &MuxedAddress::from(merchant.clone()),
        &6_000_000,
        &reference,
    );
    assert_eq!(over_tx, Err(Ok(VaultError::PerTxCapExceeded)));

    // Pause vault -> rejects valid payment and reports 0 remaining budget
    client.set_paused(&true);
    assert_eq!(client.remaining_budget(), 0);
    let paused_res = client.try_pay_merchant(
        &MuxedAddress::from(merchant.clone()),
        &1_000_000,
        &reference,
    );
    assert_eq!(paused_res, Err(Ok(VaultError::VaultPaused)));

    // Unpause -> succeeds again
    client.set_paused(&false);
    assert_eq!(client.remaining_budget(), 12_000_000);
    client.pay_merchant(&MuxedAddress::from(merchant.clone()), &1_000_000, &reference);
    assert_eq!(token.balance(&merchant), 1_000_000);

    // Owner withdraw works even for larger amount
    client.withdraw(&owner, &100_000_000);
    assert_eq!(token.balance(&owner), 100_000_000);
}

#[test]
fn test_invalid_configs_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let token = Address::generate(&env);
    let vault_id = env.register(AgentPolicyVault, ());
    let client = AgentPolicyVaultClient::new(&env, &vault_id);

    // per_tx_cap > window_cap must fail
    let bad = client.try_init(&owner, &agent, &token, &100, &50, &3600, &false);
    assert_eq!(bad, Err(Ok(VaultError::InvalidConfig)));

    // zero window_secs must fail
    let bad2 = client.try_init(&owner, &agent, &token, &50, &100, &0, &false);
    assert_eq!(bad2, Err(Ok(VaultError::InvalidConfig)));
}
