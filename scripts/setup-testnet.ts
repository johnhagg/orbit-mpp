import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
} from '@stellar/stellar-sdk';
import { XLM_SAC_TESTNET } from '@stellar/mpp';
import { AgentPolicyVaultClient, DEFAULT_TESTNET_RPC } from '../src/sdk/vault.js';

const ROOT = process.cwd();
const VAULT_WASM = path.join(ROOT, 'target/wasm32v1-none/release/agent_policy_vault.wasm');
const CHANNEL_WASM = path.join(ROOT, 'artifacts/channel.wasm');

async function fundViaFriendbot(publicKey: string) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${txt}`);
  }
}

function runStellar(args: string[]): string {
  const stellarExe = process.env.STELLAR_BIN || 'stellar';
  return execFileSync(stellarExe, args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET,
    },
  }).trim();
}

async function transferNative(from: Keypair, to: string, amountXlm: string) {
  const server = new rpc.Server(DEFAULT_TESTNET_RPC);
  const acc = await server.getAccount(from.publicKey());
  const tx = new TransactionBuilder(acc, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: to,
        asset: (await import('@stellar/stellar-sdk')).Asset.native(),
        amount: amountXlm,
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(from);
  const res = await fetch('https://horizon-testnet.stellar.org/transactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tx: tx.toXDR() }),
  });
  if (!res.ok) {
    throw new Error(`Horizon transfer failed: ${res.status} ${await res.text()}`);
  }
  const j = (await res.json()) as { hash: string };
  return j.hash;
}

async function main() {
  if (!fs.existsSync(VAULT_WASM)) {
    throw new Error(`Missing ${VAULT_WASM}. Run \`stellar contract build\` first.`);
  }
  if (!fs.existsSync(CHANNEL_WASM)) {
    throw new Error(`Missing ${CHANNEL_WASM}.`);
  }

  console.log('1. Generating ephemeral Stellar Testnet accounts...');
  const owner = Keypair.random();
  const agent = Keypair.random();
  const merchant = Keypair.random();
  const commitSeed = crypto.randomBytes(32);
  const commitKp = Keypair.fromRawEd25519Seed(commitSeed);
  const commitHexPriv = commitSeed.toString('hex');
  const commitHexPub = Buffer.from(commitKp.rawPublicKey()).toString('hex');

  console.log('   Owner:   ', owner.publicKey());
  console.log('   Agent:   ', agent.publicKey());
  console.log('   Merchant:', merchant.publicKey());

  console.log('2. Funding accounts via Stellar Friendbot...');
  await Promise.all([
    fundViaFriendbot(owner.publicKey()),
    fundViaFriendbot(agent.publicKey()),
    fundViaFriendbot(merchant.publicKey()),
  ]);

  console.log('3. Deploying AgentPolicyVault contract to Stellar Testnet...');
  const vaultContractId = runStellar([
    'contract',
    'deploy',
    '--wasm',
    VAULT_WASM,
    '--source-account',
    owner.secret(),
    '--network',
    'testnet',
  ]);
  console.log('   Vault Contract ID:', vaultContractId);

  console.log('4. Initializing Vault policy (per_tx=0.5 XLM, daily_window=2.0 XLM, allowlist=true)...');
  const vault = new AgentPolicyVaultClient({ contractId: vaultContractId });
  const initTx = await vault.initVault({
    owner,
    agentPublicKey: agent.publicKey(),
    tokenContractId: XLM_SAC_TESTNET,
    perTxCapStroops: 5_000_000n,  // 0.5 XLM
    windowCapStroops: 20_000_000n, // 2.0 XLM
    windowSecs: 86_400,
    allowlistEnabled: true,
  });
  console.log('   init tx:', initTx);

  const allowMerchantTx = await vault.setMerchantAllowed(owner, merchant.publicKey(), true);
  console.log('   allow merchant tx:', allowMerchantTx);

  console.log('5. Funding Vault treasury with 10 XLM...');
  // Transfer 10 XLM via SAC / Horizon? Wait: C... addresses need SAC transfer, not classic payment!
  // Let's invoke XLM_SAC_TESTNET.transfer(owner, vaultContractId, 100_000_000) via stellar CLI!
  const fundVaultTx = runStellar([
    'contract',
    'invoke',
    '--id',
    XLM_SAC_TESTNET,
    '--source-account',
    owner.secret(),
    '--network',
    'testnet',
    '--',
    'transfer',
    '--from',
    owner.publicKey(),
    '--to',
    vaultContractId,
    '--amount',
    '100000000',
  ]);
  console.log('   Vault funded 10 XLM:', fundVaultTx || 'ok');

  console.log('6. Deploying one-way-channel contract to Stellar Testnet (deposit: 1.0 XLM)...');
  const channelContractId = runStellar([
    'contract',
    'deploy',
    '--wasm',
    CHANNEL_WASM,
    '--source-account',
    agent.secret(),
    '--network',
    'testnet',
    '--',
    '--token',
    'native',
    '--from',
    agent.publicKey(),
    '--commitment_key',
    commitHexPub,
    '--to',
    merchant.publicKey(),
    '--amount',
    '10000000',
    '--refund_waiting_period',
    '100',
  ]);
  console.log('   Channel Contract ID:', channelContractId);

  const allowChannelTx = await vault.setMerchantAllowed(owner, channelContractId, true);
  console.log('   allow channel tx:', allowChannelTx);

  const envContent = [
    'STELLAR_NETWORK=testnet',
    `STELLAR_NETWORK_PASSPHRASE=${Networks.TESTNET}`,
    `STELLAR_RPC_URL=${DEFAULT_TESTNET_RPC}`,
    'STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org',
    `VAULT_CONTRACT_ID=${vaultContractId}`,
    `CHANNEL_CONTRACT_ID=${channelContractId}`,
    `OWNER_SECRET=${owner.secret()}`,
    `AGENT_SECRET=${agent.secret()}`,
    `MERCHANT_SECRET=${merchant.secret()}`,
    `MERCHANT_PUBLIC=${merchant.publicKey()}`,
    `COMMITMENT_SECRET=${commitHexPriv}`,
    `COMMITMENT_PUBKEY=${commitHexPub}`,
    'PORT=3042',
    `MPP_SECRET_KEY=${crypto.randomBytes(24).toString('hex')}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ROOT, '.env'), envContent, 'utf8');

  fs.mkdirSync(path.join(ROOT, 'deployments'), { recursive: true });
  const publicManifest = {
    network: 'stellar:testnet',
    deployedAt: new Date().toISOString(),
    vaultContractId,
    channelContractId,
    xlmSacAddress: XLM_SAC_TESTNET,
    ownerPublic: owner.publicKey(),
    agentPublic: agent.publicKey(),
    merchantPublic: merchant.publicKey(),
    commitmentPubkeyHex: commitHexPub,
    initTx,
    allowMerchantTx,
    allowChannelTx,
  };
  fs.writeFileSync(
    path.join(ROOT, 'deployments/testnet.json'),
    JSON.stringify(publicManifest, null, 2) + '\n',
    'utf8',
  );

  // Silence unused helper
  void transferNative;

  console.log('\nTestnet setup complete!');
  console.log(`  Vault:   https://stellar.expert/explorer/testnet/contract/${vaultContractId}`);
  console.log(`  Channel: https://stellar.expert/explorer/testnet/contract/${channelContractId}`);
}

main().catch((err) => {
  console.error('Setup failed:', err);
  process.exit(1);
});
