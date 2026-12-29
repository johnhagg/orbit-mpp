#!/usr/bin/env node
import { Keypair } from '@stellar/stellar-sdk';
import { loadEnvFile } from './gateway/env.js';
import {
  AgentPolicyVaultClient,
  DEFAULT_TESTNET_RPC,
  formatStroops,
} from './sdk/vault.js';
import {
  createGuardedMppClient,
  inspectMppEndpoint,
  payWithVaultCustody,
  PolicyViolationError,
} from './sdk/mpp-guard.js';

loadEnvFile();

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=').slice(1).join('=') : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      if (!a.includes('=') && i + 1 < args.length && !args[i + 1].startsWith('--')) {
        // skip value only for known value flags
        if (
          ['vault', 'channel', 'rpc', 'chunks', 'session-id', 'owner-secret', 'agent-secret', 'commitment-secret'].includes(
            a.slice(2),
          )
        ) {
          i++;
        }
      }
      continue;
    }
    out.push(a);
  }
  return out;
}

function usage() {
  console.log(`orbit-mpp — Policy-Guarded MPP Agent Wallet & CLI for Stellar Protocol 30

Usage:
  orbit-mpp inspect <url>
  orbit-mpp policy status [--vault <C...>]
  orbit-mpp policy pause [--vault <C...>] [--owner-secret <S...>]
  orbit-mpp policy unpause [--vault <C...>] [--owner-secret <S...>]
  orbit-mpp policy allow <merchant> [--vault <C...>] [--owner-secret <S...>]
  orbit-mpp policy revoke <merchant> [--vault <C...>] [--owner-secret <S...>]
  orbit-mpp pay <url> [--vault <C...>] [--vault-custody] [--session-id <u64>]
  orbit-mpp stream <url> [--chunks <n>] [--close] [--vault <C...>] [--channel <C...>]
  orbit-mpp events [--vault <C...>]

Can also be installed as a Stellar CLI plugin (stellar-mpp -> \`stellar mpp ...\`).`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || hasFlag(args, 'help') || hasFlag(args, 'h')) {
    usage();
    process.exit(0);
  }

  const rpcUrl = getFlag(args, 'rpc') || process.env.STELLAR_RPC_URL || DEFAULT_TESTNET_RPC;
  const vaultId = getFlag(args, 'vault') || process.env.VAULT_CONTRACT_ID || '';
  const channelId = getFlag(args, 'channel') || process.env.CHANNEL_CONTRACT_ID || '';
  const pos = positionalArgs(args);
  const cmd = pos[0];

  if (cmd === 'inspect') {
    const url = pos[1];
    if (!url) throw new Error('Usage: orbit-mpp inspect <url>');
    const res = await inspectMppEndpoint(url);
    console.log(JSON.stringify(res, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    return;
  }

  if (cmd === 'policy') {
    const sub = pos[1] || 'status';
    if (!vaultId) throw new Error('Set --vault <C...> or VAULT_CONTRACT_ID');
    const vault = new AgentPolicyVaultClient({ contractId: vaultId, rpcUrl });

    if (sub === 'status') {
      const st = await vault.getStatus();
      console.log(`Vault:            ${st.contractId}`);
      console.log(`Owner:            ${st.policy.owner}`);
      console.log(`Agent:            ${st.policy.agent}`);
      console.log(`Token (SAC):      ${st.policy.token}`);
      console.log(`Balance:          ${formatStroops(st.vaultBalance)}`);
      console.log(`Per-Tx Cap:       ${formatStroops(st.policy.perTxCap)}`);
      console.log(`Window Cap:       ${formatStroops(st.policy.windowCap)} / ${st.policy.windowSecs}s`);
      console.log(`Remaining Budget: ${formatStroops(st.remainingBudget)}`);
      console.log(`Allowlist Active: ${st.policy.allowlistEnabled}`);
      console.log(`Paused (Kill):    ${st.policy.paused}`);
      console.log(`Total Spent:      ${formatStroops(st.spendState.totalSpent)} (${st.spendState.txCount} txs)`);
      return;
    }

    const ownerSecret = getFlag(args, 'owner-secret') || process.env.OWNER_SECRET;
    if (!ownerSecret) throw new Error('Set --owner-secret or OWNER_SECRET');
    const owner = Keypair.fromSecret(ownerSecret);

    if (sub === 'pause' || sub === 'unpause') {
      const paused = sub === 'pause';
      const hash = await vault.setPaused(owner, paused);
      console.log(`Vault paused=${paused} | tx: https://stellar.expert/explorer/testnet/tx/${hash}`);
      return;
    }

    if (sub === 'allow' || sub === 'revoke') {
      const merchant = pos[2];
      if (!merchant) throw new Error(`Usage: orbit-mpp policy ${sub} <merchantAddress>`);
      const hash = await vault.setMerchantAllowed(owner, merchant, sub === 'allow');
      console.log(`Merchant ${merchant} allowed=${sub === 'allow'} | tx: https://stellar.expert/explorer/testnet/tx/${hash}`);
      return;
    }

    throw new Error(`Unknown policy subcommand: ${sub}`);
  }

  if (cmd === 'pay') {
    const url = pos[1];
    if (!url) throw new Error('Usage: orbit-mpp pay <url>');
    if (!vaultId) throw new Error('Set --vault <C...> or VAULT_CONTRACT_ID');
    const agentSecret = getFlag(args, 'agent-secret') || process.env.AGENT_SECRET;
    if (!agentSecret) throw new Error('Set --agent-secret or AGENT_SECRET');
    const agent = Keypair.fromSecret(agentSecret);
    const vault = new AgentPolicyVaultClient({ contractId: vaultId, rpcUrl });

    try {
      if (hasFlag(args, 'vault-custody')) {
        const sessionFlag = getFlag(args, 'session-id');
        const out = await payWithVaultCustody({
          url,
          vaultClient: vault,
          agentKeypair: agent,
          sessionId: sessionFlag ? BigInt(sessionFlag) : undefined,
        });
        console.log('Paid via AgentPolicyVault custody:', {
          status: out.status,
          txHash: out.txHash,
          explorerUrl: out.explorerUrl,
          muxedRecipient: out.muxedRecipient,
          data: out.data,
        });
        return;
      }

      const { guardedFetch } = createGuardedMppClient({
        vaultClient: vault,
        chargeKeypair: agent,
        rpcUrl,
        onPolicyChecked: (check, ch) => {
          console.log(
            `[OrbitGuard] ${ch.method}:${ch.intent} ${formatStroops(ch.amountBaseUnits)} -> ${ch.targetAddress} | allowed=${check.allowed}`,
          );
        },
      });
      const res = await guardedFetch(url);
      console.log(`Response (${res.response.status}):`, await res.response.text());
      if (res.receipt) {
        console.log('MPP Receipt:', res.receipt);
      }
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        console.error(`BLOCKED BY POLICY: ${err.message}`);
        process.exit(2);
      }
      throw err;
    }
    return;
  }

  if (cmd === 'stream') {
    const url = pos[1];
    if (!url) throw new Error('Usage: orbit-mpp stream <url>');
    if (!vaultId) throw new Error('Set --vault <C...> or VAULT_CONTRACT_ID');
    const commitSecret = getFlag(args, 'commitment-secret') || process.env.COMMITMENT_SECRET;
    if (!commitSecret) throw new Error('Set --commitment-secret or COMMITMENT_SECRET');

    const commitKp = /^[0-9a-fA-F]{64}$/.test(commitSecret)
      ? Keypair.fromRawEd25519Seed(Buffer.from(commitSecret, 'hex'))
      : Keypair.fromSecret(commitSecret);

    const vault = new AgentPolicyVaultClient({ contractId: vaultId, rpcUrl });
    const chunks = Number(getFlag(args, 'chunks') || 3);

    const { guardedFetch } = createGuardedMppClient({
      vaultClient: vault,
      commitmentKey: commitKp,
      allowedChannels: channelId ? [channelId] : undefined,
      rpcUrl,
      onProgress: (ev) => console.log('[MPP]', ev),
    });

    for (let i = 0; i < chunks; i++) {
      const { response, receipt } = await guardedFetch(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chunkIndex: i, prompt: 'OrbitGuard metered stream' }),
        },
        { action: 'voucher' },
      );
      console.log(`Chunk ${i + 1}:`, await response.json(), '| ref:', receipt?.reference);
    }

    if (hasFlag(args, 'close')) {
      const { response, receipt } = await guardedFetch(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chunkIndex: chunks, prompt: 'Final settlement chunk' }),
        },
        { action: 'close' },
      );
      console.log('Channel Closed On-Chain:', await response.json(), '| receipt:', receipt);
    }
    return;
  }

  if (cmd === 'events') {
    if (!vaultId) throw new Error('Set --vault <C...> or VAULT_CONTRACT_ID');
    const vault = new AgentPolicyVaultClient({ contractId: vaultId, rpcUrl });
    const events = await vault.queryVaultEvents(25);
    console.log(JSON.stringify(events, null, 2));
    return;
  }

  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
