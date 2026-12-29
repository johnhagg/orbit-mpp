import { rpc } from '@stellar/stellar-sdk';

let patched = false;

/**
 * Stellar Protocol 30 ("Bell") introduces StellarValueType = 3 in LedgerHeader XDR.
 * `@stellar/mpp@0.7.1` pins `@stellar/stellar-sdk@^15.1.0`, whose `parseRawLatestLedger`
 * throws `XdrReaderError` on `headerXdr` when talking to Protocol 30 Soroban RPC.
 *
 * This compatibility shim preserves `rpc.Server.prototype.getLatestLedger()` by falling
 * back to the JSON-RPC `getLatestLedger` metadata (`id`, `sequence`, `protocolVersion`,
 * `closeTime`) whenever v15 XDR decoding rejects the Protocol 30 header.
 */
export function applyProtocol30RpcCompat(): void {
  if (patched) return;
  patched = true;

  const proto = rpc.Server.prototype as unknown as {
    getLatestLedger: () => Promise<Record<string, unknown>>;
    serverURL: { toString(): string };
  };
  const original = proto.getLatestLedger;

  proto.getLatestLedger = async function patchedGetLatestLedger() {
    try {
      return await original.call(this);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('StellarValueType') && !msg.includes('XDR Read Error')) {
        throw err;
      }
      const rpcUrl = this.serverURL.toString();
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getLatestLedger',
        }),
      });
      if (!res.ok) {
        throw new Error(`Protocol 30 getLatestLedger fallback failed: HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        result?: {
          id: string;
          sequence: number;
          protocolVersion: number;
          closeTime?: number;
        };
        error?: { message?: string };
      };
      if (!json.result) {
        throw new Error(`Protocol 30 getLatestLedger RPC error: ${json.error?.message ?? 'unknown'}`);
      }
      return {
        id: json.result.id,
        sequence: json.result.sequence,
        protocolVersion: json.result.protocolVersion,
        closeTime: json.result.closeTime,
      };
    }
  };
}

applyProtocol30RpcCompat();
