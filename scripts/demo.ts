import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { loadEnvFile } from '../src/gateway/env.js';
import {
  AgentPolicyVaultClient,
  DEFAULT_TESTNET_RPC,
  formatStroops,
} from '../src/sdk/vault.js';
import {
  createGuardedMppClient,
  payWithVaultCustody,
  PolicyViolationError,
} from '../src/sdk/mpp-guard.js';

loadEnvFile();

const ROOT = process.cwd();

async function ensureSetup() {
  if (!process.env.VAULT_CONTRACT_ID || !process.env.CHANNEL_CONTRACT_ID || !process.env.AGENT_SECRET) {
    console.log('No .env Testnet deployment detected — running setup-testnet first...');
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/setup-testnet.ts'], {
      stdio: 'inherit',
      env: { ...process.env },
    });
    loadEnvFile();
  }
}

async function main() {
  await ensureSetup();

  const { createGatewayApp } = await import('../src/gateway/server.js');
  const app = createGatewayApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3042;
  const baseUrl = `http://127.0.0.1:${port}`;

  const vaultId = process.env.VAULT_CONTRACT_ID!;
  const channelId = process.env.CHANNEL_CONTRACT_ID!;
  const agent = Keypair.fromSecret(process.env.AGENT_SECRET!);
  const commitHex = process.env.COMMITMENT_SECRET!;
  const commitKp = Keypair.fromRawEd25519Seed(Buffer.from(commitHex, 'hex'));

  const vault = new AgentPolicyVaultClient({
    contractId: vaultId,
    rpcUrl: process.env.STELLAR_RPC_URL || DEFAULT_TESTNET_RPC,
  });

  const proofLog: Record<string, unknown> = {
    network: 'stellar:testnet',
    timestamp: new Date().toISOString(),
    vaultContractId: vaultId,
    channelContractId: channelId,
    transactions: {},
  };

  try {
    console.log('\n=== 1. Reading Live On-Chain AgentPolicyVault State ===');
    const st = await vault.getStatus();
    console.log(`Vault ${vaultId}: balance=${formatStroops(st.vaultBalance)}, perTxCap=${formatStroops(st.policy.perTxCap)}, remaining=${formatStroops(st.remainingBudget)}`);

    const { guardedFetch } = createGuardedMppClient({
      vaultClient: vault,
      chargeKeypair: agent,
      commitmentKey: commitKp,
      allowedChannels: [channelId],
      onPolicyChecked: (check, ch) => {
        console.log(`   [Policy Check] ${ch.method}:${ch.intent} ${formatStroops(ch.amountBaseUnits)} -> ${ch.targetAddress} | allowed=${check.allowed}`);
      },
    });

    console.log('\n=== 2. Attack Simulation: Malicious 500 XLM 402 Challenge ===');
    try {
      await guardedFetch(`${baseUrl}/api/malicious-402`);
      throw new Error('Expected malicious 402 to be blocked!');
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        console.log(`   ✔ Blocked before signing: ${err.message}`);
        proofLog.attackBlocked = err.message;
      } else {
        throw err;
      }
    }

    console.log('\n=== 3. Non-Custodial Vault Custody Payment (Protocol 30 Muxed ID=101) ===');
    const vaultPay = await payWithVaultCustody({
      url: `${baseUrl}/api/vault-oracle`,
      vaultClient: vault,
      agentKeypair: agent,
      sessionId: 101n,
    });
    console.log(`   ✔ Vault payment confirmed! tx=${vaultPay.txHash}`);
    console.log(`   ✔ Muxed recipient: ${vaultPay.muxedRecipient}`);
    console.log(`   ✔ Explorer: ${vaultPay.explorerUrl}`);
    (proofLog.transactions as Record<string, unknown>).vaultCustodyCharge = vaultPay.txHash;

    console.log('\n=== 4. Policy-Guarded @stellar/mpp Charge Flow ===');
    const chargeRes = await guardedFetch(`${baseUrl}/api/oracle-snapshot`);
    const chargeJson = await chargeRes.response.json();
    console.log(`   ✔ Charge status=${chargeRes.response.status}, receipt ref=${chargeRes.receipt?.reference}`);
    console.log(`   ✔ Telemetry:`, chargeJson.telemetry);
    (proofLog.transactions as Record<string, unknown>).mppCharge = chargeRes.receipt?.reference;

    console.log('\n=== 5. Pay-Per-Token Streaming via MPP Channel (2 off-chain chunks + 1 close tx) ===');
    const { getChannelState } = await import('@stellar/mpp/channel/server');
    const chState = await getChannelState({
      channel: channelId,
      network: 'stellar:testnet',
      rpcUrl: process.env.STELLAR_RPC_URL || DEFAULT_TESTNET_RPC,
    });

    if (chState.closeEffectiveAtLedger !== null) {
      console.log(
        `   ℹ Channel ${channelId} already settled on-chain at ledger #${chState.closeEffectiveAtLedger}. Run \`npm run setup:testnet\` to open a fresh channel.`,
      );
    } else {
      for (let i = 0; i < 2; i++) {
        const chunkRes = await guardedFetch(
          `${baseUrl}/api/stream-tokens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chunkIndex: i, prompt: 'Full Orbit demo' }),
          },
          { action: 'voucher' },
        );
        const chunkData = await chunkRes.response.json();
        console.log(`   ✔ Off-chain chunk ${i + 1}:`, chunkData.tokenText);
      }

      const closeRes = await guardedFetch(
        `${baseUrl}/api/stream-tokens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chunkIndex: 2, prompt: 'Final close settlement' }),
        },
        { action: 'close' },
      );
      const closeData = await closeRes.response.json();
      console.log(`   ✔ Channel settled on-chain! receipt ref=${closeRes.receipt?.reference}`, closeData.tokenText);
      (proofLog.transactions as Record<string, unknown>).channelClose = closeRes.receipt?.reference;
    }

    console.log('\n=== 6. Soroban Event Indexer Audit ===');
    const events = await vault.queryVaultEvents(10);
    console.log(`   ✔ Indexed ${events.length} on-chain events from ${vaultId}`);
    for (const ev of events.slice(0, 5)) {
      console.log(`     - [ledger ${ev.ledger}] ${ev.topic} tx=${ev.txHash}`);
    }

    fs.mkdirSync(path.join(ROOT, 'deployments'), { recursive: true });
    fs.writeFileSync(
      path.join(ROOT, 'deployments/demo-proof.json'),
      JSON.stringify(proofLog, null, 2) + '\n',
      'utf8',
    );
    console.log('\nSaved verified proof artifact to deployments/demo-proof.json');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
