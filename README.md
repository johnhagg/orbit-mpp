# OrbitGuard MPP (`orbit-mpp`)

**Policy-Enforced AI Agent Treasury, Pay-Per-Token Streaming MPP Gateway, and CLI for Stellar Protocol 30 ("Bell").**

Built for **Stellar Hacks: Full Orbit**, `orbit-mpp` bridges **Machine Payments Protocol (`@stellar/mpp` + `mppx`)** with an original **Protocol 30 Soroban smart contract (`AgentPolicyVault`)** so autonomous AI agents can pay `HTTP 402` APIs safely—without ever holding raw treasury funds or falling victim to prompt-injected/malicious `402` drain attacks.

---

## Why OrbitGuard MPP?

Standard MPP gives AI agents the ability to pay `HTTP 402` invoices programmatically—but giving an autonomous agent an unrestricted keypair creates a critical treasury risk: a single compromised API or prompt-injected `402 Payment Required` challenge demanding `500 XLM` can drain the agent's wallet.

**OrbitGuard MPP** solves this across four integrated layers:

1. **Original Protocol 30 Soroban Contract (`contracts/agent_policy_vault`)** — Compiled against `soroban-sdk 30.1.0`:
   - **Per-tx cap**, **rolling time-window budget** (automatic ledger-timestamp rollover), **on-chain merchant allowlist**, and an **instant emergency kill switch** (`set_paused`).
   - **Native `MuxedAddress` support (`M...` CAP-67 & `W...` CAP-84)** for per-session / per-agent payment correlation on-chain.
   - Emits structured `#[contractevent]` audit trails (`VaultInitialized`, `AgentPaymentExecuted`, `PausedToggled`, `MerchantAllowlistChanged`, `PolicyUpdated`).
2. **Policy-Guarded `@stellar/mpp` TypeScript SDK (`src/sdk/`)**:
   - `createGuardedMppClient()` intercepts `402` challenges and validates against the live Soroban vault **before signing any credential**.
   - `payWithVaultCustody()` routes `X-Orbit-Vault-Challenge` payments directly through `AgentPolicyVault.pay_merchant` with Protocol 30 `M...`/`W...` muxed IDs.
   - `encodeMuxedAddress()` / `decodeMuxedAddress()` handles `G...` ↔ `M...` and `C...` ↔ `W...` strkeys.
   - Includes a clean Protocol 30 JSON-RPC `getLatestLedger` compatibility layer (`src/sdk/protocol30-patch.ts`) for `@stellar/stellar-sdk@15.1.0` (`StellarValueType = 3` in Protocol 30).
3. **Metered Express + MPP Gateway (`src/gateway/server.ts`) & Control Plane UI (`apps/web/`)**:
   - `/api/oracle-snapshot` — Standard `@stellar/mpp` **Charge** endpoint (`0.05 XLM`) returning live Protocol 30 network telemetry.
   - `/api/vault-oracle` — Non-custodial **Vault Custody Charge** (`0.05 XLM`) verified on-chain via SAC transfer events.
   - `/api/stream-tokens` — **Pay-Per-Token Streaming Session** (`0.02 XLM` / chunk) backed by `one-way-channel` off-chain Ed25519 vouchers + single L1 `close()`.
   - `/api/malicious-402` — Simulated `500 XLM` drain attack blocked pre-flight by OrbitGuard.
4. **CLI & Stellar CLI Plugin (`orbit-mpp` / `stellar-mpp`)**:
   - `orbit-mpp policy status|pause|unpause|allow|revoke`, `orbit-mpp inspect`, `orbit-mpp pay`, `orbit-mpp stream`, `orbit-mpp events`.

---

## Verified Live Stellar Testnet (Protocol 30) Deployments

All contracts and transactions below were deployed and executed live on **Stellar Testnet (Protocol 30)** (`deployments/testnet.json` & `deployments/demo-proof.json`):

| Component | Testnet Address / Tx Hash | Explorer Link |
|---|---|---|
| **`AgentPolicyVault` Contract** | `CD7TV6DMVJFK6PLCEJ2SKSGYX4OYSGKXMI5AHQAFZIGHJFNEU2YCIOV3` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CD7TV6DMVJFK6PLCEJ2SKSGYX4OYSGKXMI5AHQAFZIGHJFNEU2YCIOV3) |
| **`one-way-channel` Contract** | `CB32L3HNVTISWYKOMXVSELO6JDEDHA5VAPN7OFXQR6DS4PMUWAVSAHTO` | [Stellar Expert](https://stellar.expert/explorer/testnet/contract/CB32L3HNVTISWYKOMXVSELO6JDEDHA5VAPN7OFXQR6DS4PMUWAVSAHTO) |
| **Vault `init` Tx** | `2a4394b67389ec0621504c13a998a1916bcd6fc4069b555d3d1a6a9047bd50fd` | [View Tx](https://stellar.expert/explorer/testnet/tx/2a4394b67389ec0621504c13a998a1916bcd6fc4069b555d3d1a6a9047bd50fd) |
| **Vault Custody Payment (Muxed ID `101`)** | `11bc87018e8cc6b355e158975c6fed978cfbf19c2909a9c0ccc31388f764381c` | [View Tx](https://stellar.expert/explorer/testnet/tx/11bc87018e8cc6b355e158975c6fed978cfbf19c2909a9c0ccc31388f764381c) |
| **`@stellar/mpp` Charge Settlement** | `34cad449579e4eb6e287713596429fd8c1e81b71b968dddd0a1bf854e3e05f69` | [View Tx](https://stellar.expert/explorer/testnet/tx/34cad449579e4eb6e287713596429fd8c1e81b71b968dddd0a1bf854e3e05f69) |
| **MPP Channel `close()` Settlement** | `955f5bd728980c9f40ea68ab5ee6cb4e93bdd3682736682633dd73735f972d0f` | [View Tx](https://stellar.expert/explorer/testnet/tx/955f5bd728980c9f40ea68ab5ee6cb4e93bdd3682736682633dd73735f972d0f) |

---

## Quick Start (One-Command Testnet Demo)

### Prerequisites
- Node.js `>= 22.12.0`
- [Stellar CLI](https://developers.stellar.org/docs/tools/cli/install-cli) (`stellar >= 22` / `30.1.0`) — only required if running `npm run setup:testnet` to deploy fresh ephemeral contracts.

### 1. Install & Run Automated Tests
```bash
npm install
npm test
npm run build
npm run build:web
```

### 2. Run the Full End-to-End Testnet Demo
If `.env` does not exist yet, `npm run demo` automatically runs `npm run setup:testnet` (generates ephemeral Testnet accounts, funds them via Friendbot, deploys `AgentPolicyVault` + `one-way-channel`, initializes policy caps, funds the vault with 10 XLM, and executes all 6 verification stages):

```bash
npm run demo
```

### 3. Launch Gateway + Control Plane Dashboard
```bash
npm run gateway
# Open http://localhost:3042 (production build) or run `npm run web` for Vite HMR at http://localhost:5173
```

### 4. Soroban Contract Unit Tests & WASM Build
```bash
cargo test -- --nocapture
stellar contract build
```

---

## Repository Structure

```
orbit-mpp/
├── contracts/agent_policy_vault/   # Protocol 30 Soroban smart contract + Rust unit tests
├── artifacts/channel.wasm          # Pre-built stellar-experimental/one-way-channel WASM
├── src/
│   ├── sdk/                        # AgentPolicyVaultClient, Muxed (M.../W...), Guarded MPP client, P30 compat
│   ├── gateway/                    # Express + @stellar/mpp Charge & Channel gateway + Event Indexer
│   └── cli.ts                      # orbit-mpp / stellar-mpp CLI
├── apps/web/                       # React + Vite Control Plane Dashboard & 402 Playground
├── scripts/                        # setup-testnet.ts & demo.ts (live E2E proof generator)
├── deployments/                    # Verified Testnet contract IDs & tx proof logs
└── tests/                          # Vitest unit & integration tests
```

## License

MIT — see [`LICENSE`](./LICENSE) and [`THIRD_PARTY.md`](./THIRD_PARTY.md).
