# AGENTS.md — AI Agent Integration Guide for `orbit-mpp`

`orbit-mpp` gives autonomous AI agents a **non-custodial, policy-enforced treasury** on **Stellar Protocol 30 ("Bell")** when paying HTTP `402 Payment Required` APIs over the **Machine Payments Protocol (MPP)**.

## Guarded Payment Flow for Agents

1. **Pre-Flight On-Chain Policy Check (`AgentPolicyVaultClient.validateSpend`)**:
   - Before signing any MPP `Charge` XDR or `Channel` Ed25519 voucher, `createGuardedMppClient` queries the Soroban `AgentPolicyVault` contract (`get_policy`, `remaining_budget`, `is_merchant_allowed`).
   - Any challenge violating the pause kill switch, merchant allowlist, per-transaction cap, or rolling window cap throws `PolicyViolationError` **before** any cryptographic signature is created.
2. **Non-Custodial Vault Custody (`payWithVaultCustody`)**:
   - Agents never hold large treasury balances directly. The owner funds the `AgentPolicyVault` contract; the agent calls `pay_merchant(to: MuxedAddress, amount, reference)` which settles from vault funds and supports **Protocol 30 `M...` (CAP-67) & `W...` (CAP-84)** muxed correlation IDs.
3. **Zero-Gas Streaming Sessions (`stellar:channel`)**:
   - Agents stream metered responses (`{ action: 'voucher' }`) with zero L1 fees per token/chunk and settle in a single on-chain `close` transaction (`{ action: 'close' }`).

## CLI Quick Reference

```bash
orbit-mpp policy status --vault CD7TV6DMVJFK6PLCEJ2SKSGYX4OYSGKXMI5AHQAFZIGHJFNEU2YCIOV3
orbit-mpp inspect http://localhost:3042/api/oracle-snapshot
orbit-mpp pay http://localhost:3042/api/vault-oracle --vault-custody --session-id 101
orbit-mpp stream http://localhost:3042/api/stream-tokens --chunks 3 --close
orbit-mpp policy pause --vault CD7TV6DMVJFK6PLCEJ2SKSGYX4OYSGKXMI5AHQAFZIGHJFNEU2YCIOV3
```
