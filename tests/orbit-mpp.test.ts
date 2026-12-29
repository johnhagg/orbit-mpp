import { describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { decodeMuxedAddress, encodeMuxedAddress } from '../src/sdk/muxed.js';
import {
  AgentPolicyVaultClient,
  formatStroops,
  parseToStroops,
  type PolicyConfig,
} from '../src/sdk/vault.js';
import { createGuardedMppClient, PolicyViolationError } from '../src/sdk/mpp-guard.js';
import { createGatewayApp } from '../src/gateway/server.js';

describe('Protocol 30 MuxedAddress (M... & W...) helpers', () => {
  it('encodes and decodes G... -> M... (CAP-67) with 64-bit session ID', () => {
    const g = Keypair.random().publicKey();
    const m = encodeMuxedAddress(g, 1042n);
    expect(m.startsWith('M')).toBe(true);
    const decoded = decodeMuxedAddress(m);
    expect(decoded.baseAddress).toBe(g);
    expect(decoded.muxedId).toBe(1042n);
    expect(decoded.kind).toBe('muxed-account');
  });

  it('encodes and decodes C... -> W... (CAP-84) with 64-bit session ID', () => {
    const c = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
    const w = encodeMuxedAddress(c, 777);
    expect(w.startsWith('W')).toBe(true);
    const decoded = decodeMuxedAddress(w);
    expect(decoded.baseAddress).toBe(c);
    expect(decoded.muxedId).toBe(777n);
    expect(decoded.kind).toBe('muxed-contract');
  });

  it('rejects negative muxed IDs', () => {
    const g = Keypair.random().publicKey();
    expect(() => encodeMuxedAddress(g, -1n)).toThrow();
  });
});

describe('Stroops formatting & parsing', () => {
  it('round-trips decimal XLM to stroops', () => {
    expect(parseToStroops('0.05')).toBe(500_000n);
    expect(parseToStroops('12.3456789')).toBe(123_456_789n);
    expect(formatStroops(500_000n)).toBe('0.05 XLM');
    expect(formatStroops(20_000_000n)).toBe('2 XLM');
  });
});

describe('AgentPolicyVaultClient.validateSpend pre-flight guardrails', () => {
  const merchantG = Keypair.random().publicKey();
  const basePolicy: PolicyConfig = {
    owner: Keypair.random().publicKey(),
    agent: Keypair.random().publicKey(),
    token: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    perTxCap: 5_000_000n, // 0.5 XLM
    windowCap: 20_000_000n, // 2.0 XLM
    windowSecs: 86_400,
    allowlistEnabled: true,
    paused: false,
  };

  function makeMockVault(overrides: Partial<PolicyConfig> = {}, remaining = 15_000_000n, allowed = true) {
    const client = new AgentPolicyVaultClient({
      contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    });
    vi.spyOn(client, 'getPolicy').mockResolvedValue({ ...basePolicy, ...overrides });
    vi.spyOn(client, 'remainingBudget').mockResolvedValue(remaining);
    vi.spyOn(client, 'isMerchantAllowed').mockResolvedValue(allowed);
    return client;
  }

  it('allows valid allowlisted muxed M... payment within caps', async () => {
    const client = makeMockVault();
    const muxed = encodeMuxedAddress(merchantG, 99n);
    const res = await client.validateSpend(muxed, 500_000n);
    expect(res.allowed).toBe(true);
    expect(res.baseMerchant).toBe(merchantG);
    expect(res.muxedId).toBe(99n);
  });

  it('blocks when kill switch is active', async () => {
    const client = makeMockVault({ paused: true });
    const res = await client.validateSpend(merchantG, 500_000n);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('kill switch');
  });

  it('blocks unallowlisted merchant', async () => {
    const client = makeMockVault({}, 15_000_000n, false);
    const res = await client.validateSpend(merchantG, 500_000n);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('NOT in the on-chain allowlist');
  });

  it('blocks amount above per-tx cap', async () => {
    const client = makeMockVault();
    const res = await client.validateSpend(merchantG, 8_000_000n);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('per-tx cap');
  });

  it('blocks amount above remaining rolling window budget', async () => {
    const client = makeMockVault({}, 300_000n, true);
    const res = await client.validateSpend(merchantG, 500_000n);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('remaining window budget');
  });
});

describe('Gateway malicious-402 pre-flight interception', () => {
  it('blocks 500 XLM malicious 402 challenge BEFORE signing any payment', async () => {
    const app = createGatewayApp();
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 3042;
      const agent = Keypair.random();
      const mockVault = new AgentPolicyVaultClient({
        contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      });
      vi.spyOn(mockVault, 'getPolicy').mockResolvedValue({
        owner: Keypair.random().publicKey(),
        agent: agent.publicKey(),
        token: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
        perTxCap: 5_000_000n,
        windowCap: 20_000_000n,
        windowSecs: 86_400,
        allowlistEnabled: true,
        paused: false,
      });
      vi.spyOn(mockVault, 'remainingBudget').mockResolvedValue(20_000_000n);
      vi.spyOn(mockVault, 'isMerchantAllowed').mockResolvedValue(false);

      const { guardedFetch } = createGuardedMppClient({
        vaultClient: mockVault,
        chargeKeypair: agent,
      });

      await expect(guardedFetch(`http://127.0.0.1:${port}/api/malicious-402`)).rejects.toThrow(
        PolicyViolationError,
      );
    } finally {
      server.close();
    }
  });
});
