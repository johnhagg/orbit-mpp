# Third-Party Notices & Attributions

`orbit-mpp` builds on the following open-source Stellar & Machine Payments Protocol components:

1. **@stellar/mpp** (`^0.7.1`, MIT) — Stellar payment method (`stellar:charge` and `stellar:channel`) for `mppx` (`https://github.com/stellar/stellar-mpp-sdk`).
2. **mppx** (`^0.6.31`, MIT/Apache-2.0) — TypeScript SDK for HTTP `402 Payment Required` / Machine Payments Protocol (`WWW-Authenticate: Payment` and `Payment-Receipt`).
3. **stellar-experimental/one-way-channel** (`Apache-2.0`) — Soroban one-way payment channel smart contract (`artifacts/channel.wasm` compiled from upstream `contracts/channel`, deployed on Stellar Testnet at `CB32L3HNVTISWYKOMXVSELO6JDEDHA5VAPN7OFXQR6DS4PMUWAVSAHTO`).
4. **soroban-sdk** (`30.1.0`, Apache-2.0) — Stellar Protocol 30 ("Bell") Rust smart contract SDK used for the original `AgentPolicyVault` contract (`contracts/agent_policy_vault`).
