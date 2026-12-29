import { Keypair } from '@stellar/stellar-sdk';
import { Challenge, Receipt } from 'mppx';
import { Mppx } from 'mppx/client';
import { stellar as stellarChargeClient } from '@stellar/mpp/charge/client';
import { stellar as stellarChannelClient } from '@stellar/mpp/channel/client';
import {
  AgentPolicyVaultClient,
  type PolicyCheckResult,
  type SpendWindowState,
} from './vault.js';
import { encodeMuxedAddress } from './muxed.js';

export interface MppChallengeSummary {
  id: string;
  realm: string;
  method: string;
  intent: string;
  description?: string;
  amountBaseUnits: bigint;
  currency?: string;
  targetAddress: string;
  network?: string;
  feePayer?: boolean;
  expires?: string;
  rawRequest: Record<string, unknown>;
}

export class PolicyViolationError extends Error {
  public readonly check: PolicyCheckResult;
  public readonly challenge: MppChallengeSummary;

  constructor(check: PolicyCheckResult, challenge: MppChallengeSummary) {
    super(`OrbitGuard Policy Blocked Payment: ${check.reason ?? 'Policy violation'}`);
    this.name = 'PolicyViolationError';
    this.check = check;
    this.challenge = challenge;
  }
}

export function summarizeChallenge(challenge: Challenge.Challenge): MppChallengeSummary {
  const req = challenge.request as Record<string, unknown>;
  const methodDetails = (req.methodDetails ?? {}) as Record<string, unknown>;
  const target =
    typeof req.recipient === 'string'
      ? req.recipient
      : typeof req.channel === 'string'
        ? req.channel
        : '';

  const rawAmount = typeof req.amount === 'string' || typeof req.amount === 'number'
    ? BigInt(req.amount)
    : 0n;

  return {
    id: challenge.id,
    realm: challenge.realm,
    method: challenge.method,
    intent: challenge.intent,
    description: challenge.description,
    amountBaseUnits: rawAmount,
    currency: typeof req.currency === 'string' ? req.currency : undefined,
    targetAddress: target,
    network: typeof methodDetails.network === 'string' ? methodDetails.network : undefined,
    feePayer: typeof methodDetails.feePayer === 'boolean' ? methodDetails.feePayer : undefined,
    expires: challenge.expires,
    rawRequest: req,
  };
}

export async function inspectMppEndpoint(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; challenge: MppChallengeSummary | null; bodyText?: string }> {
  const res = await fetch(url, init);
  if (res.status !== 402) {
    return { status: res.status, challenge: null, bodyText: await res.text() };
  }

  const vaultHeader = res.headers.get('x-orbit-vault-challenge');
  if (vaultHeader) {
    const parsed = JSON.parse(Buffer.from(vaultHeader, 'base64url').toString('utf8')) as {
      id: string;
      realm: string;
      method: string;
      intent: string;
      description?: string;
      amount: string;
      currency: string;
      recipient: string;
      network: string;
    };
    return {
      status: 402,
      challenge: {
        id: parsed.id,
        realm: parsed.realm,
        method: parsed.method,
        intent: parsed.intent,
        description: parsed.description,
        amountBaseUnits: BigInt(parsed.amount),
        currency: parsed.currency,
        targetAddress: parsed.recipient,
        network: parsed.network,
        rawRequest: parsed as unknown as Record<string, unknown>,
      },
    };
  }

  const challenge = Challenge.fromResponse(res);
  return {
    status: 402,
    challenge: summarizeChallenge(challenge),
  };
}

export interface GuardedClientOptions {
  vaultClient: AgentPolicyVaultClient;
  chargeKeypair?: Keypair;
  chargeMode?: 'pull' | 'push';
  commitmentKey?: Keypair;
  allowedChannels?: string[];
  rpcUrl?: string;
  onPolicyChecked?: (check: PolicyCheckResult, challenge: MppChallengeSummary) => void;
  onProgress?: (event: unknown) => void;
}

export interface GuardedClientResult {
  mppx: unknown;
  guardedFetch: (
    input: RequestInfo | URL,
    init?: RequestInit,
    context?: unknown,
  ) => Promise<{
    response: Response;
    receipt: Receipt.Receipt | null;
    policyCheck: PolicyCheckResult | null;
  }>;
}

/**
 * Creates a policy-guarded fetch that intercepts HTTP 402 challenges via mppx.prepareRequest,
 * validates against the on-chain AgentPolicyVault BEFORE signing any credential,
 * and blocks over-cap, unallowlisted, or paused requests.
 */
export function createGuardedMppClient(options: GuardedClientOptions): GuardedClientResult {
  const methods = [];

  if (options.chargeKeypair) {
    methods.push(
      stellarChargeClient({
        keypair: options.chargeKeypair,
        mode: options.chargeMode ?? 'pull',
        rpcUrl: options.rpcUrl,
        onProgress: (ev) => options.onProgress?.({ layer: 'charge', ...ev }),
      }),
    );
  }

  if (options.commitmentKey) {
    methods.push(
      stellarChannelClient({
        commitmentKey: options.commitmentKey,
        allowedChannels: options.allowedChannels,
        allowUnpinnedChannel: !options.allowedChannels || options.allowedChannels.length === 0,
        rpcUrl: options.rpcUrl,
        onProgress: (ev) => options.onProgress?.({ layer: 'channel', ...ev }),
      }),
    );
  }

  if (methods.length === 0) {
    throw new Error('Provide at least chargeKeypair or commitmentKey');
  }

  const mppx = Mppx.create({
    polyfill: false,
    methods,
  });

  async function guardedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
    context?: unknown,
  ): Promise<{ response: Response; receipt: Receipt.Receipt | null; policyCheck: PolicyCheckResult | null }> {
    const initialResponse = await mppx.rawFetch(input, init);
    if (initialResponse.status !== 402) {
      return { response: initialResponse, receipt: null, policyCheck: null };
    }

    const challenge = Challenge.fromResponse(initialResponse);
    const summary = summarizeChallenge(challenge);
    const check = await options.vaultClient.validateSpend(
      summary.targetAddress,
      summary.amountBaseUnits,
    );
    options.onPolicyChecked?.(check, summary);

    if (!check.allowed) {
      throw new PolicyViolationError(check, summary);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const credential = await mppx.createCredential(initialResponse, context as any);
    const retryHeaders = new Headers(init?.headers);
    retryHeaders.set('Authorization', credential);
    const paidResponse = await mppx.rawFetch(input, {
      ...init,
      headers: retryHeaders,
    });

    let receipt: Receipt.Receipt | null = null;
    try {
      receipt = Receipt.fromResponse(paidResponse);
    } catch {
      receipt = null;
    }
    return { response: paidResponse, receipt, policyCheck: check };
  }

  return { mppx, guardedFetch };
}

/**
 * Pays an X-Orbit-Vault-Challenge 402 endpoint directly from the on-chain AgentPolicyVault
 * using `pay_merchant` (optionally with a Protocol 30 M.../W... muxed session ID).
 */
export async function payWithVaultCustody(params: {
  url: string;
  init?: RequestInit;
  vaultClient: AgentPolicyVaultClient;
  agentKeypair: Keypair;
  sessionId?: bigint | number;
}): Promise<{
  status: number;
  data: unknown;
  txHash: string;
  explorerUrl: string;
  spendState: SpendWindowState;
  muxedRecipient: string;
  policyCheck: PolicyCheckResult;
}> {
  const probe = await inspectMppEndpoint(params.url, params.init);
  if (probe.status !== 402 || !probe.challenge) {
    throw new Error(`Expected 402 Payment Required from ${params.url}, got ${probe.status}`);
  }

  const ch = probe.challenge;
  const muxedRecipient =
    params.sessionId !== undefined
      ? encodeMuxedAddress(ch.targetAddress, params.sessionId)
      : ch.targetAddress;

  const check = await params.vaultClient.validateSpend(muxedRecipient, ch.amountBaseUnits);
  if (!check.allowed) {
    throw new PolicyViolationError(check, ch);
  }

  const payment = await params.vaultClient.payMerchant({
    agent: params.agentKeypair,
    merchant: muxedRecipient,
    amountStroops: ch.amountBaseUnits,
    referenceText: ch.id,
  });

  const retryHeaders = new Headers(params.init?.headers);
  retryHeaders.set('x-orbit-vault-tx', payment.hash);
  retryHeaders.set('x-orbit-vault-challenge-id', ch.id);
  retryHeaders.set('x-orbit-vault-contract', params.vaultClient.contractId);

  const paidRes = await fetch(params.url, {
    ...params.init,
    headers: retryHeaders,
  });
  const text = await paidRes.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text fallback
  }

  return {
    status: paidRes.status,
    data,
    txHash: payment.hash,
    explorerUrl: payment.explorerUrl,
    spendState: payment.spendState,
    muxedRecipient,
    policyCheck: check,
  };
}
