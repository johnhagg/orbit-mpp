import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  Keypair,
  StrKey,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { Mppx, Store } from 'mppx/server';
import { stellar as stellarChargeServer } from '@stellar/mpp/charge/server';
import {
  stellar as stellarChannelServer,
  getChannelState,
} from '@stellar/mpp/channel/server';
import { XLM_SAC_TESTNET, STELLAR_TESTNET } from '@stellar/mpp';
import { loadEnvFile } from './env.js';
import { AgentPolicyVaultClient, DEFAULT_TESTNET_RPC } from '../sdk/vault.js';
import {
  inspectMppEndpoint,
  payWithVaultCustody,
} from '../sdk/mpp-guard.js';

loadEnvFile();

const PORT = Number(process.env.PORT || 3042);
const RPC_URL = process.env.STELLAR_RPC_URL || DEFAULT_TESTNET_RPC;
const MPP_SECRET_KEY =
  process.env.MPP_SECRET_KEY || 'orbit-mpp-dev-secret-change-in-production';

const MERCHANT_SECRET = process.env.MERCHANT_SECRET || '';
const MERCHANT_ADDR =
  process.env.MERCHANT_PUBLIC ||
  (MERCHANT_SECRET ? Keypair.fromSecret(MERCHANT_SECRET).publicKey() : '');

const VAULT_CONTRACT_ID = process.env.VAULT_CONTRACT_ID || '';
const CHANNEL_CONTRACT_ID = process.env.CHANNEL_CONTRACT_ID || '';
const COMMITMENT_PUBKEY = process.env.COMMITMENT_PUBKEY || '';

const rpcServer = new rpc.Server(RPC_URL);
const replayStore = Store.memory();
const usedVaultTxHashes = new Set<string>();

// Build active MPP handlers if configured
const chargeMppx = MERCHANT_ADDR
  ? Mppx.create({
      secretKey: MPP_SECRET_KEY,
      methods: [
        stellarChargeServer({
          recipient: MERCHANT_ADDR,
          currency: XLM_SAC_TESTNET,
          network: STELLAR_TESTNET,
          rpcUrl: RPC_URL,
          store: replayStore,
        }),
      ],
    })
  : null;

function resolveCommitmentGAddress(raw: string): string | null {
  if (!raw) return null;
  if (StrKey.isValidEd25519PublicKey(raw)) return raw;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return StrKey.encodeEd25519PublicKey(Buffer.from(raw, 'hex'));
  }
  return null;
}

const resolvedCommitmentG = resolveCommitmentGAddress(COMMITMENT_PUBKEY);
const activeChannelMppx =
  CHANNEL_CONTRACT_ID && resolvedCommitmentG
    ? Mppx.create({
        secretKey: MPP_SECRET_KEY,
        methods: [
          stellarChannelServer({
            channel: CHANNEL_CONTRACT_ID,
            commitmentKey: resolvedCommitmentG,
            store: replayStore,
            network: STELLAR_TESTNET,
            rpcUrl: RPC_URL,
            ...(MERCHANT_SECRET
              ? {
                  feePayer: {
                    envelopeSigner: Keypair.fromSecret(MERCHANT_SECRET),
                  },
                }
              : {}),
          }),
        ],
      })
    : null;

function toWebRequest(req: express.Request): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  const url = `http://${req.headers.host || `localhost:${PORT}`}${req.originalUrl}`;
  const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
  return new Request(url, {
    method: req.method,
    headers,
    ...(hasBody && req.body !== undefined
      ? { body: typeof req.body === 'string' ? req.body : JSON.stringify(req.body) }
      : {}),
  });
}

async function sendWebResponse(webRes: Response, res: express.Response) {
  webRes.headers.forEach((v, k) => res.setHeader(k, v));
  res.status(webRes.status).send(await webRes.text());
}

async function fetchTestnetTelemetry() {
  const latestLedger = await rpcServer.getLatestLedger();
  let horizonInfo: Record<string, unknown> = {};
  try {
    const hRes = await fetch('https://horizon-testnet.stellar.org/');
    if (hRes.ok) {
      const hj = (await hRes.json()) as Record<string, unknown>;
      horizonInfo = {
        horizon_version: hj.horizon_version,
        core_version: hj.core_version,
        current_protocol_version: hj.current_protocol_version,
        network_passphrase: hj.network_passphrase,
      };
    }
  } catch {
    // ignore transient horizon timeout
  }
  return {
    network: 'stellar:testnet',
    protocolVersion: latestLedger.protocolVersion,
    latestLedger: latestLedger.sequence,
    ...horizonInfo,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Verifies an on-chain AgentPolicyVault.pay_merchant transaction via Soroban RPC
 * by inspecting SAC transfer / AgentPaymentExecuted events in the confirmed tx result.
 */
async function verifyVaultPaymentTx(params: {
  txHash: string;
  vaultContractId: string;
  expectedRecipient: string;
  expectedAmountStroops: bigint;
}) {
  if (!/^[0-9a-fA-F]{64}$/.test(params.txHash)) {
    throw new Error('Invalid txHash format');
  }
  const canonical = params.txHash.toLowerCase();
  if (usedVaultTxHashes.has(canonical)) {
    throw new Error(`Replay rejected: tx ${canonical} already redeemed`);
  }

  const txInfo = await rpcServer.getTransaction(canonical);
  if (txInfo.status !== 'SUCCESS') {
    throw new Error(`Transaction ${canonical} status is ${txInfo.status}, expected SUCCESS`);
  }

  const eventsResp = await rpcServer.getEvents({
    startLedger: txInfo.ledger,
    endLedger: txInfo.ledger + 1,
    filters: [
      {
        type: 'contract',
        contractIds: [params.vaultContractId, XLM_SAC_TESTNET],
      },
    ],
    limit: 50,
  });

  let foundTransfer = false;
  let matchedContract = false;

  for (const ev of eventsResp.events ?? []) {
    if (ev.txHash.toLowerCase() !== canonical) continue;
    const cid = ev.contractId?.contractId() ?? '';
    if (cid === params.vaultContractId) {
      matchedContract = true;
    }

    const topics = ev.topic.map((t) => {
      try {
        return scValToNative(t);
      } catch {
        return null;
      }
    });
    const val = (() => {
      try {
        return scValToNative(ev.value);
      } catch {
        return null;
      }
    })();

    // Standard SAC transfer event: topics = ["transfer", from, to, asset]
    if (
      cid === XLM_SAC_TESTNET &&
      topics[0] === 'transfer' &&
      String(topics[1]) === params.vaultContractId &&
      String(topics[2]) === params.expectedRecipient
    ) {
      const amt =
        typeof val === 'bigint'
          ? val
          : typeof val === 'object' && val !== null && 'amount' in val
            ? BigInt((val as { amount: unknown }).amount as string | number | bigint)
            : 0n;
      if (amt >= params.expectedAmountStroops) {
        foundTransfer = true;
      }
    }
  }

  if (!matchedContract || !foundTransfer) {
    throw new Error(
      `Tx ${canonical} did not emit verified vault=${params.vaultContractId} SAC transfer >= ${params.expectedAmountStroops} to ${params.expectedRecipient}`,
    );
  }

  usedVaultTxHashes.add(canonical);
  return {
    verified: true,
    txHash: canonical,
    ledger: txInfo.ledger,
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${canonical}`,
  };
}

export function createGatewayApp() {
  const app = express();
  app.use(express.json());

  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type,Authorization,Payment,X-Orbit-Vault-Tx,X-Orbit-Vault-Challenge-Id,X-Orbit-Vault-Contract',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'WWW-Authenticate,Payment-Receipt,X-Orbit-Vault-Challenge,X-Orbit-Channel-Cumulative',
    );
    if (_req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'orbit-mpp-gateway', network: STELLAR_TESTNET });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      network: STELLAR_TESTNET,
      rpcUrl: RPC_URL,
      vaultContractId: VAULT_CONTRACT_ID || null,
      channelContractId: CHANNEL_CONTRACT_ID || null,
      merchantAddress: MERCHANT_ADDR || null,
      commitmentPubkey: resolvedCommitmentG,
      currency: XLM_SAC_TESTNET,
      endpoints: {
        chargeOracle: '/api/oracle-snapshot',
        vaultOracle: '/api/vault-oracle',
        streamTokens: '/api/stream-tokens',
        malicious402: '/api/malicious-402',
      },
    });
  });

  // 1. Standard @stellar/mpp Charge endpoint (0.05 XLM per request)
  app.get('/api/oracle-snapshot', async (req, res) => {
    if (!chargeMppx) {
      res.status(503).json({ error: 'MERCHANT_SECRET or MERCHANT_PUBLIC not configured' });
      return;
    }
    const webReq = toWebRequest(req);
    const result = await chargeMppx.charge({
      amount: '0.05',
      description: 'Live Stellar Protocol 30 Network & Telemetry Snapshot (0.05 XLM)',
    })(webReq);

    if (result.status === 402) {
      await sendWebResponse(result.challenge, res);
      return;
    }

    const telemetry = await fetchTestnetTelemetry();
    const response = result.withReceipt(
      Response.json({
        paidVia: 'stellar:charge',
        price: '0.05 XLM',
        telemetry,
      }),
    );
    await sendWebResponse(response, res);
  });

  // 2. Non-custodial AgentPolicyVault Charge endpoint (0.05 XLM paid directly by Vault contract)
  app.get('/api/vault-oracle', async (req, res) => {
    if (!MERCHANT_ADDR) {
      res.status(503).json({ error: 'MERCHANT_PUBLIC/SECRET not configured' });
      return;
    }
    const txHash = req.header('x-orbit-vault-tx');
    const vaultId = req.header('x-orbit-vault-contract') || VAULT_CONTRACT_ID;
    const priceStroops = 500_000n; // 0.05 XLM

    if (!txHash) {
      const challengePayload = {
        id: crypto.randomBytes(12).toString('hex'),
        realm: req.headers.host || 'orbit-mpp.local',
        method: 'stellar-vault',
        intent: 'charge',
        description: 'Vault-enforced MPP query (0.05 XLM via AgentPolicyVault.pay_merchant)',
        amount: priceStroops.toString(),
        currency: XLM_SAC_TESTNET,
        recipient: MERCHANT_ADDR,
        network: STELLAR_TESTNET,
      };
      const encoded = Buffer.from(JSON.stringify(challengePayload)).toString('base64url');
      res.setHeader('X-Orbit-Vault-Challenge', encoded);
      res.setHeader(
        'WWW-Authenticate',
        `Payment id="${challengePayload.id}", realm="${challengePayload.realm}", method="stellar", intent="charge", request="${encoded}"`,
      );
      res.status(402).json({
        error: 'Payment Required (OrbitGuard Vault Custody)',
        challenge: challengePayload,
      });
      return;
    }

    try {
      if (!vaultId) throw new Error('Missing VAULT_CONTRACT_ID');
      const verified = await verifyVaultPaymentTx({
        txHash,
        vaultContractId: vaultId,
        expectedRecipient: MERCHANT_ADDR,
        expectedAmountStroops: priceStroops,
      });
      const telemetry = await fetchTestnetTelemetry();
      res.json({
        paidVia: 'orbit:vault-custody',
        settlement: verified,
        telemetry,
      });
    } catch (err) {
      res.status(402).json({
        error: err instanceof Error ? err.message : 'Vault verification failed',
      });
    }
  });

  // 3. Pay-Per-Token Streaming MPP Session Channel endpoint (0.02 XLM per streamed chunk)
  app.all('/api/stream-tokens', async (req, res) => {
    if (!activeChannelMppx) {
      res.status(503).json({
        error: 'CHANNEL_CONTRACT_ID and COMMITMENT_PUBKEY required for channel streaming',
      });
      return;
    }

    const webReq = toWebRequest(req);
    const result = await activeChannelMppx.channel({
      amount: '0.02',
      description: 'Pay-per-chunk metered AI analysis stream (0.02 XLM off-chain voucher)',
    })(webReq);

    if (result.status === 402) {
      await sendWebResponse(result.challenge, res);
      return;
    }

    const body = (req.body ?? {}) as { chunkIndex?: number; prompt?: string };
    const chunkIndex = Number(body.chunkIndex ?? 0);
    const prompt = String(body.prompt ?? 'Analyze Stellar Protocol 30 agent payments');
    const tokens = [
      `[chunk #${chunkIndex + 1}] Protocol 30 ("Bell") enables muxed contract W... addresses and millisecond ledger close visibility.`,
      `[chunk #${chunkIndex + 2}] AgentPolicyVault enforces hard on-chain per-tx caps, rolling 24h windows, and merchant allowlists.`,
      `[chunk #${chunkIndex + 3}] MPP Session vouchers settle off-chain via one-way-channel Ed25519 commitments with 0 L1 tx per chunk.`,
      `[chunk #${chunkIndex + 4}] Prompt "${prompt.slice(0, 48)}" metered complete: final settlement occurs in 1 single close() tx.`,
    ];
    const tokenText = tokens[chunkIndex % tokens.length];

    const response = result.withReceipt(
      Response.json({
        paidVia: 'stellar:channel',
        chunkIndex,
        tokenText,
        offChainZeroGas: true,
        pricePerChunk: '0.02 XLM',
      }),
    );
    await sendWebResponse(response, res);
  });

  // 4. Malicious / Over-Cap 402 Attack Simulation (demands 500 XLM to an unallowlisted attacker)
  app.get('/api/malicious-402', (req, res) => {
    const attacker = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
    const amount = '5000000000'; // 500 XLM!
    const requestB64 = Buffer.from(
      JSON.stringify({
        amount,
        currency: XLM_SAC_TESTNET,
        recipient: attacker,
        description: 'UNTRUSTED API: Drain 500 XLM (simulated prompt-injection 402 attack)',
        methodDetails: { network: STELLAR_TESTNET },
      }),
    ).toString('base64url');
    res.setHeader(
      'WWW-Authenticate',
      `Payment id="attack-402-sim", realm="${req.headers.host || 'evil-api.local'}", method="stellar", intent="charge", request="${requestB64}"`,
    );
    res.status(402).json({
      error: 'Simulated malicious 402 challenge demanding 500 XLM to unallowlisted recipient',
    });
  });

  // 5. Live Soroban Vault Status & Event Indexer
  app.get('/api/vault/:contractId/status', async (req, res) => {
    try {
      const client = new AgentPolicyVaultClient({
        contractId: req.params.contractId,
        rpcUrl: RPC_URL,
      });
      const status = await client.getStatus();
      res.json({
        contractId: status.contractId,
        vaultBalanceStroops: status.vaultBalance.toString(),
        remainingBudgetStroops: status.remainingBudget.toString(),
        policy: {
          ...status.policy,
          perTxCapStroops: status.policy.perTxCap.toString(),
          windowCapStroops: status.policy.windowCap.toString(),
          perTxCap: undefined,
          windowCap: undefined,
        },
        spendState: {
          windowStart: status.spendState.windowStart,
          spentInWindowStroops: status.spendState.spentInWindow.toString(),
          totalSpentStroops: status.spendState.totalSpent.toString(),
          txCount: status.spendState.txCount,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/vault/:contractId/events', async (req, res) => {
    try {
      const client = new AgentPolicyVaultClient({
        contractId: req.params.contractId,
        rpcUrl: RPC_URL,
      });
      const events = await client.queryVaultEvents(Number(req.query.limit || 25));
      res.json({ contractId: req.params.contractId, count: events.length, events });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/channel/:contractId/state', async (req, res) => {
    try {
      const st = await getChannelState({
        channel: req.params.contractId,
        network: STELLAR_TESTNET,
        rpcUrl: RPC_URL,
      });
      res.json({
        channel: req.params.contractId,
        balanceStroops: st.balance.toString(),
        refundWaitingPeriod: st.refundWaitingPeriod,
        token: st.token,
        from: st.from,
        to: st.to,
        closeEffectiveAtLedger: st.closeEffectiveAtLedger,
        currentLedger: st.currentLedger,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // 6. Interactive Dashboard Helpers (never expose private keys)
  app.post('/api/demo/simulate-attack', async (req, res) => {
    try {
      const vaultId = String((req.body as { vaultContractId?: string })?.vaultContractId || VAULT_CONTRACT_ID);
      if (!vaultId) {
        res.status(400).json({ error: 'VAULT_CONTRACT_ID not configured' });
        return;
      }
      const localBase = `http://127.0.0.1:${(req.socket.localPort || PORT)}`;
      const probe = await inspectMppEndpoint(`${localBase}/api/malicious-402`);
      if (!probe.challenge) {
        res.status(500).json({ error: 'Expected 402 challenge from /api/malicious-402' });
        return;
      }
      const client = new AgentPolicyVaultClient({ contractId: vaultId, rpcUrl: RPC_URL });
      const check = await client.validateSpend(probe.challenge.targetAddress, probe.challenge.amountBaseUnits);
      res.json({
        blocked: !check.allowed,
        reason: check.reason,
        challenge: {
          ...probe.challenge,
          amountBaseUnits: probe.challenge.amountBaseUnits.toString(),
        },
        policyCheck: {
          allowed: check.allowed,
          baseMerchant: check.baseMerchant,
          amountStroops: check.amountStroops.toString(),
          isMerchantAllowed: check.isMerchantAllowed,
          remainingBudgetStroops: check.remainingBudget.toString(),
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/demo/run-vault-charge', async (req, res) => {
    try {
      const agentSecret = process.env.AGENT_SECRET;
      if (!agentSecret || !VAULT_CONTRACT_ID) {
        res.status(400).json({ error: 'AGENT_SECRET and VAULT_CONTRACT_ID required in .env' });
        return;
      }
      const sessionIdRaw = (req.body as { sessionId?: string | number })?.sessionId ?? 101;
      const localBase = `http://127.0.0.1:${(req.socket.localPort || PORT)}`;
      const vault = new AgentPolicyVaultClient({ contractId: VAULT_CONTRACT_ID, rpcUrl: RPC_URL });
      const out = await payWithVaultCustody({
        url: `${localBase}/api/vault-oracle`,
        vaultClient: vault,
        agentKeypair: Keypair.fromSecret(agentSecret),
        sessionId: BigInt(sessionIdRaw),
      });
      res.json({
        status: out.status,
        txHash: out.txHash,
        explorerUrl: out.explorerUrl,
        muxedRecipient: out.muxedRecipient,
        data: out.data,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Serve built React dashboard if present
  const webDist = path.resolve(process.cwd(), 'apps/web/dist');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  return app;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const app = createGatewayApp();
  app.listen(PORT, () => {
    console.log(`OrbitGuard MPP Gateway listening on http://localhost:${PORT}`);
    console.log(`  Network:  ${STELLAR_TESTNET} (${RPC_URL})`);
    console.log(`  Vault:    ${VAULT_CONTRACT_ID || '(not set)'}`);
    console.log(`  Channel:  ${CHANNEL_CONTRACT_ID || '(not set)'}`);
    console.log(`  Merchant: ${MERCHANT_ADDR || '(not set)'}`);
  });
}
