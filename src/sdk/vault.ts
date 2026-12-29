import './protocol30-patch.js';
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import crypto from 'node:crypto';
import { decodeMuxedAddress } from './muxed.js';

export const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';
export const DEFAULT_HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';

export interface PolicyConfig {
  owner: string;
  agent: string;
  token: string;
  perTxCap: bigint;
  windowCap: bigint;
  windowSecs: number;
  allowlistEnabled: boolean;
  paused: boolean;
}

export interface SpendWindowState {
  windowStart: number;
  spentInWindow: bigint;
  totalSpent: bigint;
  txCount: number;
}

export interface VaultStatus {
  contractId: string;
  policy: PolicyConfig;
  spendState: SpendWindowState;
  remainingBudget: bigint;
  vaultBalance: bigint;
}

export interface VaultEventRecord {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  topic: string;
  data: Record<string, unknown>;
}

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
  baseMerchant: string;
  muxedId: bigint | null;
  amountStroops: bigint;
  isMerchantAllowed: boolean;
  remainingBudget: bigint;
  policy: PolicyConfig;
}

export function formatStroops(stroops: bigint, symbol = 'XLM'): string {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''} ${symbol}`;
}

export function parseToStroops(decimalAmount: string): bigint {
  const trimmed = decimalAmount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid decimal amount: ${decimalAmount}`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  const padded = (frac + '0000000').slice(0, 7);
  return BigInt(whole) * 10_000_000n + BigInt(padded);
}

function toBigInt(val: unknown): bigint {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return BigInt(val);
  if (typeof val === 'string') return BigInt(val);
  throw new Error(`Cannot convert ${String(val)} to bigint`);
}

function convertScValuesSafe(val: unknown): unknown {
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return Buffer.from(val).toString('hex');
  }
  if (Array.isArray(val)) return val.map(convertScValuesSafe);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = convertScValuesSafe(v);
    }
    return out;
  }
  return val;
}

export class AgentPolicyVaultClient {
  public readonly contractId: string;
  public readonly rpcUrl: string;
  public readonly networkPassphrase: string;
  public readonly server: rpc.Server;
  private readonly contract: Contract;

  constructor(options: {
    contractId: string;
    rpcUrl?: string;
    networkPassphrase?: string;
  }) {
    this.contractId = options.contractId;
    this.rpcUrl = options.rpcUrl ?? DEFAULT_TESTNET_RPC;
    this.networkPassphrase = options.networkPassphrase ?? Networks.TESTNET;
    this.server = new rpc.Server(this.rpcUrl);
    this.contract = new Contract(this.contractId);
  }

  private async simulateRead<T>(method: string, ...args: xdr.ScVal[]): Promise<T> {
    // Use all-zeros read-only source account for simulation
    const dummySource = {
      accountId: () => 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      sequenceNumber: () => '0',
      incrementSequenceNumber: () => {},
    };
    const tx = new TransactionBuilder(dummySource, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    for (let attempt = 0; attempt < 3; attempt++) {
      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        if (String(sim.error).includes('preflight queue full') && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          continue;
        }
        throw new Error(`Simulation failed for ${method}: ${sim.error}`);
      }
      if (!sim.result?.retval) {
        throw new Error(`Simulation returned no value for ${method}`);
      }
      return scValToNative(sim.result.retval) as T;
    }
    throw new Error(`Simulation failed for ${method}: retries exhausted`);
  }

  private async submitInvoke(
    signer: Keypair,
    method: string,
    ...args: xdr.ScVal[]
  ): Promise<{ hash: string; result: unknown }> {
    const account = await this.server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();

    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(signer);

    const sendRes = await this.server.sendTransaction(prepared);
    if (sendRes.status === 'ERROR') {
      throw new Error(
        `Transaction send failed (${method}): ${JSON.stringify(sendRes.errorResult ?? sendRes)}`,
      );
    }

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const txRes = await this.server.getTransaction(sendRes.hash);
      if (txRes.status === 'SUCCESS') {
        const retval = txRes.returnValue ? scValToNative(txRes.returnValue) : null;
        return { hash: sendRes.hash, result: retval };
      }
      if (txRes.status === 'FAILED') {
        throw new Error(`Transaction ${sendRes.hash} failed on-chain`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Timed out waiting for transaction ${sendRes.hash}`);
  }

  async getPolicy(): Promise<PolicyConfig> {
    const raw = await this.simulateRead<Record<string, unknown>>('get_policy');
    return {
      owner: String(raw.owner),
      agent: String(raw.agent),
      token: String(raw.token),
      perTxCap: toBigInt(raw.per_tx_cap),
      windowCap: toBigInt(raw.window_cap),
      windowSecs: Number(raw.window_secs),
      allowlistEnabled: Boolean(raw.allowlist_enabled),
      paused: Boolean(raw.paused),
    };
  }

  async getSpendState(): Promise<SpendWindowState> {
    const raw = await this.simulateRead<Record<string, unknown>>('get_spend_state');
    return {
      windowStart: Number(raw.window_start),
      spentInWindow: toBigInt(raw.spent_in_window),
      totalSpent: toBigInt(raw.total_spent),
      txCount: Number(raw.tx_count),
    };
  }

  async remainingBudget(): Promise<bigint> {
    const raw = await this.simulateRead<unknown>('remaining_budget');
    return toBigInt(raw);
  }

  async vaultBalance(): Promise<bigint> {
    const raw = await this.simulateRead<unknown>('vault_balance');
    return toBigInt(raw);
  }

  async isMerchantAllowed(merchantAddress: string): Promise<boolean> {
    const { baseAddress } = decodeMuxedAddress(merchantAddress);
    const raw = await this.simulateRead<boolean>(
      'is_merchant_allowed',
      Address.fromString(baseAddress).toScVal(),
    );
    return Boolean(raw);
  }

  async getStatus(): Promise<VaultStatus> {
    const [policy, spendState, remainingBudget, vaultBalance] = await Promise.all([
      this.getPolicy(),
      this.getSpendState(),
      this.remainingBudget(),
      this.vaultBalance(),
    ]);
    return {
      contractId: this.contractId,
      policy,
      spendState,
      remainingBudget,
      vaultBalance,
    };
  }

  /**
   * Pre-flight guardrail check against live on-chain Soroban policy state
   * before signing any MPP payment or channel commitment.
   */
  async validateSpend(merchantAddress: string, amountStroops: bigint): Promise<PolicyCheckResult> {
    const { baseAddress, muxedId } = decodeMuxedAddress(merchantAddress);
    const [policy, remainingBudget, merchantAllowed] = await Promise.all([
      this.getPolicy(),
      this.remainingBudget(),
      this.isMerchantAllowed(baseAddress),
    ]);

    if (policy.paused) {
      return {
        allowed: false,
        reason: 'Vault emergency kill switch is ACTIVE (paused=true)',
        baseMerchant: baseAddress,
        muxedId,
        amountStroops,
        isMerchantAllowed: merchantAllowed,
        remainingBudget,
        policy,
      };
    }

    if (amountStroops <= 0n) {
      return {
        allowed: false,
        reason: `Amount must be positive, got ${amountStroops}`,
        baseMerchant: baseAddress,
        muxedId,
        amountStroops,
        isMerchantAllowed: merchantAllowed,
        remainingBudget,
        policy,
      };
    }

    if (policy.allowlistEnabled && !merchantAllowed) {
      return {
        allowed: false,
        reason: `Merchant ${baseAddress} is NOT in the on-chain allowlist`,
        baseMerchant: baseAddress,
        muxedId,
        amountStroops,
        isMerchantAllowed: false,
        remainingBudget,
        policy,
      };
    }

    if (amountStroops > policy.perTxCap) {
      return {
        allowed: false,
        reason: `Requested ${formatStroops(amountStroops)} exceeds per-tx cap (${formatStroops(policy.perTxCap)})`,
        baseMerchant: baseAddress,
        muxedId,
        amountStroops,
        isMerchantAllowed: merchantAllowed,
        remainingBudget,
        policy,
      };
    }

    if (amountStroops > remainingBudget) {
      return {
        allowed: false,
        reason: `Requested ${formatStroops(amountStroops)} exceeds remaining window budget (${formatStroops(remainingBudget)})`,
        baseMerchant: baseAddress,
        muxedId,
        amountStroops,
        isMerchantAllowed: merchantAllowed,
        remainingBudget,
        policy,
      };
    }

    return {
      allowed: true,
      baseMerchant: baseAddress,
      muxedId,
      amountStroops,
      isMerchantAllowed: merchantAllowed,
      remainingBudget,
      policy,
    };
  }

  async initVault(params: {
    owner: Keypair;
    agentPublicKey: string;
    tokenContractId: string;
    perTxCapStroops: bigint;
    windowCapStroops: bigint;
    windowSecs: number;
    allowlistEnabled: boolean;
  }): Promise<string> {
    const res = await this.submitInvoke(
      params.owner,
      'init',
      Address.fromString(params.owner.publicKey()).toScVal(),
      Address.fromString(params.agentPublicKey).toScVal(),
      Address.fromString(params.tokenContractId).toScVal(),
      nativeToScVal(params.perTxCapStroops, { type: 'i128' }),
      nativeToScVal(params.windowCapStroops, { type: 'i128' }),
      nativeToScVal(params.windowSecs, { type: 'u64' }),
      nativeToScVal(params.allowlistEnabled, { type: 'bool' }),
    );
    return res.hash;
  }

  async setMerchantAllowed(
    owner: Keypair,
    merchant: string,
    allowed: boolean,
  ): Promise<string> {
    const { baseAddress } = decodeMuxedAddress(merchant);
    const res = await this.submitInvoke(
      owner,
      'set_merchant_allowed',
      Address.fromString(baseAddress).toScVal(),
      nativeToScVal(allowed, { type: 'bool' }),
    );
    return res.hash;
  }

  async setPaused(owner: Keypair, paused: boolean): Promise<string> {
    const res = await this.submitInvoke(
      owner,
      'set_paused',
      nativeToScVal(paused, { type: 'bool' }),
    );
    return res.hash;
  }

  async updatePolicy(
    owner: Keypair,
    params: {
      perTxCapStroops: bigint;
      windowCapStroops: bigint;
      windowSecs: number;
      allowlistEnabled: boolean;
    },
  ): Promise<string> {
    const res = await this.submitInvoke(
      owner,
      'update_policy',
      nativeToScVal(params.perTxCapStroops, { type: 'i128' }),
      nativeToScVal(params.windowCapStroops, { type: 'i128' }),
      nativeToScVal(params.windowSecs, { type: 'u64' }),
      nativeToScVal(params.allowlistEnabled, { type: 'bool' }),
    );
    return res.hash;
  }

  /**
   * Execute an on-chain policy-enforced payment from the vault to a plain (G.../C...)
   * or Protocol 30 Muxed (M.../W...) merchant address.
   */
  async payMerchant(params: {
    agent: Keypair;
    merchant: string;
    amountStroops: bigint;
    referenceText?: string;
  }): Promise<{ hash: string; explorerUrl: string; spendState: SpendWindowState }> {
    const refBytes = crypto
      .createHash('sha256')
      .update(params.referenceText ?? `orbit-mpp:${Date.now()}`)
      .digest();

    const res = await this.submitInvoke(
      params.agent,
      'pay_merchant',
      Address.fromString(params.merchant).toScVal(),
      nativeToScVal(params.amountStroops, { type: 'i128' }),
      nativeToScVal(refBytes, { type: 'bytes' }),
    );

    const raw = (res.result ?? {}) as Record<string, unknown>;
    return {
      hash: res.hash,
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${res.hash}`,
      spendState: {
        windowStart: Number(raw.window_start ?? 0),
        spentInWindow: toBigInt(raw.spent_in_window ?? 0),
        totalSpent: toBigInt(raw.total_spent ?? 0),
        txCount: Number(raw.tx_count ?? 0),
      },
    };
  }

  async queryVaultEvents(limit = 30): Promise<VaultEventRecord[]> {
    const latest = await this.server.getLatestLedger();
    // Stellar Testnet retains ~7 days (~120k ledgers); query recent 10,000 ledgers (~14h)
    const startLedger = Math.max(1, latest.sequence - 10_000);
    const resp = await this.server.getEvents({
      startLedger,
      filters: [{ type: 'contract', contractIds: [this.contractId] }],
      limit,
    });

    return (resp.events ?? []).map((ev) => {
      const topicNames = ev.topic.map((t) => {
        try {
          return String(scValToNative(t));
        } catch {
          return 'event';
        }
      });
      let decodedData: Record<string, unknown> = {};
      try {
        const nativeVal = scValToNative(ev.value);
        decodedData = (convertScValuesSafe(nativeVal) as Record<string, unknown>) ?? {};
      } catch {
        decodedData = { raw: 'unparsed' };
      }

      return {
        id: ev.id,
        ledger: ev.ledger,
        ledgerClosedAt: ev.ledgerClosedAt,
        txHash: ev.txHash,
        topic: topicNames.join(':'),
        data: decodedData,
      };
    });
  }
}
