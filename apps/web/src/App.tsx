import React, { useCallback, useEffect, useState } from 'react';

interface GatewayConfig {
  network: string;
  rpcUrl: string;
  vaultContractId: string | null;
  channelContractId: string | null;
  merchantAddress: string | null;
  commitmentPubkey: string | null;
  currency: string;
}

interface VaultStatusResponse {
  contractId: string;
  vaultBalanceStroops: string;
  remainingBudgetStroops: string;
  policy: {
    owner: string;
    agent: string;
    token: string;
    perTxCapStroops: string;
    windowCapStroops: string;
    windowSecs: number;
    allowlistEnabled: boolean;
    paused: boolean;
  };
  spendState: {
    windowStart: number;
    spentInWindowStroops: string;
    totalSpentStroops: string;
    txCount: number;
  };
}

interface ChannelStateResponse {
  channel: string;
  balanceStroops: string;
  refundWaitingPeriod: number;
  token: string;
  from: string;
  to: string;
  closeEffectiveAtLedger: number | null;
  currentLedger: number;
}

interface VaultEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  topic: string;
  data: Record<string, unknown>;
}

function formatXlm(stroopsStr?: string): string {
  if (!stroopsStr) return '0 XLM';
  const v = BigInt(stroopsStr);
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''} XLM`;
}

export function App() {
  const [config, setConfig] = useState<GatewayConfig | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatusResponse | null>(null);
  const [channelState, setChannelState] = useState<ChannelStateResponse | null>(null);
  const [events, setEvents] = useState<VaultEvent[]>([]);
  const [output, setOutput] = useState<string>('Click a probe or demo action below to test live HTTP 402 & Soroban guardrails.');
  const [sessionId, setSessionId] = useState<string>('101');
  const [loading, setLoading] = useState<boolean>(false);

  const refreshAll = useCallback(async () => {
    try {
      const cfgRes = await fetch('/api/config');
      const cfg = (await cfgRes.json()) as GatewayConfig;
      setConfig(cfg);

      if (cfg.vaultContractId) {
        const [stRes, evRes] = await Promise.all([
          fetch(`/api/vault/${cfg.vaultContractId}/status`),
          fetch(`/api/vault/${cfg.vaultContractId}/events?limit=12`),
        ]);
        if (stRes.ok) setVaultStatus((await stRes.json()) as VaultStatusResponse);
        if (evRes.ok) {
          const evJson = (await evRes.json()) as { events: VaultEvent[] };
          setEvents(evJson.events ?? []);
        }
      }

      if (cfg.channelContractId) {
        const chRes = await fetch(`/api/channel/${cfg.channelContractId}/state`);
        if (chRes.ok) setChannelState((await chRes.json()) as ChannelStateResponse);
      }
    } catch (err) {
      setOutput(`Failed to reach gateway: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  async function probeEndpoint(path: string, method = 'GET') {
    setLoading(true);
    try {
      const res = await fetch(path, {
        method,
        ...(method === 'POST'
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chunkIndex: 0, prompt: 'Dashboard probe' }),
            }
          : {}),
      });
      const wwwAuth = res.headers.get('www-authenticate');
      const vaultHeader = res.headers.get('x-orbit-vault-challenge');
      const body = await res.text();
      setOutput(
        JSON.stringify(
          {
            endpoint: `${method} ${path}`,
            httpStatus: res.status,
            'WWW-Authenticate': wwwAuth,
            'X-Orbit-Vault-Challenge': vaultHeader,
            body: (() => {
              try {
                return JSON.parse(body);
              } catch {
                return body;
              }
            })(),
          },
          null,
          2,
        ),
      );
    } finally {
      setLoading(false);
    }
  }

  async function runAttackSimulation() {
    setLoading(true);
    try {
      const res = await fetch('/api/demo/simulate-attack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vaultContractId: config?.vaultContractId }),
      });
      const data = await res.json();
      setOutput(JSON.stringify({ action: 'OrbitGuard Pre-Flight Attack Defense', ...data }, null, 2));
    } finally {
      setLoading(false);
    }
  }

  async function runLiveVaultCharge() {
    setLoading(true);
    try {
      const res = await fetch('/api/demo/run-vault-charge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      const data = await res.json();
      setOutput(JSON.stringify({ action: 'Live Soroban Vault Payment (Protocol 30 Muxed)', ...data }, null, 2));
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  const windowCap = vaultStatus ? Number(vaultStatus.policy.windowCapStroops) : 1;
  const spent = vaultStatus ? Number(vaultStatus.spendState.spentInWindowStroops) : 0;
  const pctUsed = Math.min(100, Math.round((spent / Math.max(1, windowCap)) * 100));

  return (
    <div className="container">
      <header className="header">
        <div>
          <h1 style={{ margin: 0, fontSize: 24 }}>OrbitGuard MPP Control Plane</h1>
          <div style={{ color: 'var(--muted)', fontSize: 13 }}>
            Non-Custodial Soroban Policy Vault + Machine Payments Protocol (MPP) on Stellar Protocol 30
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <span className="badge">{config?.network ?? 'stellar:testnet'}</span>
          {vaultStatus?.policy.paused && <span className="badge badge-danger">KILL SWITCH ACTIVE</span>}
          <button onClick={() => void refreshAll()} disabled={loading}>
            Refresh On-Chain
          </button>
        </div>
      </header>

      <div className="grid">
        <section className="card">
          <h2>
            <span>AgentPolicyVault (Soroban)</span>
            {config?.vaultContractId && (
              <a
                href={`https://stellar.expert/explorer/testnet/contract/${config.vaultContractId}`}
                target="_blank"
                rel="noreferrer"
                style={{ fontSize: 12 }}
              >
                Stellar Expert ↗
              </a>
            )}
          </h2>
          {vaultStatus ? (
            <>
              <div className="kv">
                <span>Contract ID</span>
                <span className="mono">{vaultStatus.contractId}</span>
              </div>
              <div className="kv">
                <span>Vault Balance</span>
                <strong>{formatXlm(vaultStatus.vaultBalanceStroops)}</strong>
              </div>
              <div className="kv">
                <span>Per-Tx Cap</span>
                <span>{formatXlm(vaultStatus.policy.perTxCapStroops)}</span>
              </div>
              <div className="kv">
                <span>Rolling Window Cap</span>
                <span>
                  {formatXlm(vaultStatus.policy.windowCapStroops)} / {vaultStatus.policy.windowSecs}s
                </span>
              </div>
              <div className="kv">
                <span>Remaining Budget</span>
                <strong style={{ color: 'var(--ok)' }}>
                  {formatXlm(vaultStatus.remainingBudgetStroops)}
                </strong>
              </div>
              <div className="kv">
                <span>Allowlist / Kill Switch</span>
                <span>
                  {vaultStatus.policy.allowlistEnabled ? 'Allowlist ON' : 'Open'} ·{' '}
                  {vaultStatus.policy.paused ? 'PAUSED' : 'ACTIVE'}
                </span>
              </div>
              <div className="kv">
                <span>Total Settled</span>
                <span>
                  {formatXlm(vaultStatus.spendState.totalSpentStroops)} ({vaultStatus.spendState.txCount} txs)
                </span>
              </div>
              <div className="progress-bar">
                <div className="progress-fill" style={{ width: `${pctUsed}%` }} />
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                Window Utilization: {pctUsed}% ({formatXlm(vaultStatus.spendState.spentInWindowStroops)} spent)
              </div>
            </>
          ) : (
            <div style={{ color: 'var(--muted)', fontSize: 13 }}>
              No deployed vault detected in gateway config. Run <code>npm run setup:testnet</code>.
            </div>
          )}
        </section>

        <section className="card">
          <h2>
            <span>One-Way Payment Channel</span>
            {config?.channelContractId && (
              <a
                href={`https://stellar.expert/explorer/testnet/contract/${config.channelContractId}`}
                target="_blank"
                rel="noreferrer"
                style={{ fontSize: 12 }}
              >
                Stellar Expert ↗
              </a>
            )}
          </h2>
          {channelState ? (
            <>
              <div className="kv">
                <span>Channel ID</span>
                <span className="mono">{channelState.channel}</span>
              </div>
              <div className="kv">
                <span>Escrowed Deposit</span>
                <strong>{formatXlm(channelState.balanceStroops)}</strong>
              </div>
              <div className="kv">
                <span>Funder (Agent)</span>
                <span className="mono">{channelState.from}</span>
              </div>
              <div className="kv">
                <span>Recipient (Merchant)</span>
                <span className="mono">{channelState.to}</span>
              </div>
              <div className="kv">
                <span>Current Ledger</span>
                <span>#{channelState.currentLedger}</span>
              </div>
              <div className="kv">
                <span>Dispute / Close Ledger</span>
                <span>{channelState.closeEffectiveAtLedger ?? 'Open (Streaming Ready)'}</span>
              </div>
            </>
          ) : (
            <div style={{ color: 'var(--muted)', fontSize: 13 }}>
              Channel state unavailable or not deployed yet.
            </div>
          )}
        </section>
      </div>

      <section className="card" style={{ marginBottom: 20 }}>
        <h2>HTTP 402 & Policy Guardrail Playground</h2>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
          <label style={{ fontSize: 13, color: 'var(--muted)' }}>
            Protocol 30 Muxed Session ID (M... / W...):
          </label>
          <input
            style={{ width: 140 }}
            value={sessionId}
            onChange={(e) => setSessionId(e.target.value.replace(/\D/g, '') || '1')}
          />
        </div>
        <div className="btn-row">
          <button onClick={() => void probeEndpoint('/api/oracle-snapshot')} disabled={loading}>
            Probe 402: MPP Charge
          </button>
          <button onClick={() => void probeEndpoint('/api/vault-oracle')} disabled={loading}>
            Probe 402: Vault Charge
          </button>
          <button onClick={() => void probeEndpoint('/api/stream-tokens', 'POST')} disabled={loading}>
            Probe 402: Stream Session
          </button>
          <button className="danger" onClick={() => void runAttackSimulation()} disabled={loading}>
            Test Malicious 500 XLM Attack Defense
          </button>
          <button className="primary" onClick={() => void runLiveVaultCharge()} disabled={loading}>
            Execute Live Vault Muxed Payment (0.05 XLM)
          </button>
        </div>
        <pre className="pre-box">{output}</pre>
      </section>

      <section className="card">
        <h2>Live On-Chain Soroban Event Feed ({events.length})</h2>
        {events.length === 0 ? (
          <div style={{ color: 'var(--muted)', fontSize: 13 }}>No recent contract events indexed yet.</div>
        ) : (
          events.map((ev) => (
            <div key={ev.id} className="kv" style={{ alignItems: 'flex-start' }}>
              <div>
                <span className="badge" style={{ marginRight: 8 }}>
                  {ev.topic}
                </span>
                <span className="mono" style={{ color: 'var(--muted)' }}>
                  ledger #{ev.ledger}
                </span>
                <div className="mono" style={{ marginTop: 4 }}>
                  {JSON.stringify(ev.data)}
                </div>
              </div>
              <a
                className="mono"
                href={`https://stellar.expert/explorer/testnet/tx/${ev.txHash}`}
                target="_blank"
                rel="noreferrer"
              >
                {ev.txHash.slice(0, 10)}… ↗
              </a>
            </div>
          ))
        )}
      </section>
    </div>
  );
}
