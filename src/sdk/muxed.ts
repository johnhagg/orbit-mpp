import { Account, Address, MuxedAccount, StrKey } from '@stellar/stellar-sdk';

export interface DecodedMuxed {
  baseAddress: string;
  muxedId: bigint | null;
  kind: 'account' | 'contract' | 'muxed-account' | 'muxed-contract';
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MUXED_CONTRACT_VERSION_BYTE = 22 << 3; // 'W' in Stellar StrKey (CAP-84)

function crc16XModem(data: Uint8Array): number {
  let crc = 0x0000;
  for (const b of data) {
    let code = (crc >>> 8) & 0xff;
    code ^= b & 0xff;
    code ^= code >>> 4;
    crc = (crc << 8) & 0xffff;
    crc ^= code;
    code = (code << 5) & 0xffff;
    crc ^= code;
    code = (code << 7) & 0xffff;
    crc ^= code;
  }
  return crc;
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(str: string): Uint8Array {
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of str) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(bytes);
}

function encodeMuxedContractW(contractId: string, muxedId: bigint): string {
  const contractBytes = StrKey.decodeContract(contractId);
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64BE(muxedId);
  const payload = Buffer.concat([contractBytes, idBuf]); // 40 bytes
  const versioned = Buffer.concat([Buffer.from([MUXED_CONTRACT_VERSION_BYTE]), payload]);
  const crc = crc16XModem(versioned);
  const checksum = Buffer.alloc(2);
  checksum.writeUInt16LE(crc, 0);
  return base32Encode(Buffer.concat([versioned, checksum]));
}

function decodeMuxedContractW(address: string): { contractId: string; muxedId: bigint } | null {
  if (!address.startsWith('W') || address.length !== 69) return null;
  try {
    const raw = Buffer.from(base32Decode(address));
    if (raw.length !== 43 || raw[0] !== MUXED_CONTRACT_VERSION_BYTE) return null;
    const body = raw.subarray(0, 41);
    const expectedCrc = crc16XModem(body);
    const actualCrc = raw.readUInt16LE(41);
    if (expectedCrc !== actualCrc) return null;
    const contractId = StrKey.encodeContract(raw.subarray(1, 33));
    const muxedId = raw.subarray(33, 41).readBigUInt64BE(0);
    return { contractId, muxedId };
  } catch {
    return null;
  }
}

/**
 * Encode a G... or C... address with a 64-bit multiplexing session/agent ID
 * into a Protocol 30 M... (CAP-67) or W... (CAP-84) strkey address.
 */
export function encodeMuxedAddress(baseAddress: string, muxedId: bigint | number): string {
  const id = typeof muxedId === 'bigint' ? muxedId : BigInt(muxedId);
  if (id < 0n || id > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`muxedId must fit in unsigned 64-bit integer, got ${id}`);
  }

  if (StrKey.isValidEd25519PublicKey(baseAddress)) {
    const muxed = new MuxedAccount(new Account(baseAddress, '0'), id.toString());
    return muxed.accountId();
  }

  if (StrKey.isValidContract(baseAddress)) {
    return encodeMuxedContractW(baseAddress, id);
  }

  throw new Error(`Expected G... or C... address for muxing, got: ${baseAddress}`);
}

/**
 * Decode any Stellar address (G..., C..., M..., W...) into its underlying base address
 * and optional 64-bit muxed ID.
 */
export function decodeMuxedAddress(address: string): DecodedMuxed {
  if (StrKey.isValidEd25519PublicKey(address)) {
    return { baseAddress: address, muxedId: null, kind: 'account' };
  }
  if (StrKey.isValidContract(address)) {
    return { baseAddress: address, muxedId: null, kind: 'contract' };
  }
  if (StrKey.isValidMed25519PublicKey(address)) {
    const muxed = MuxedAccount.fromAddress(address, '0');
    return {
      baseAddress: muxed.baseAccount().accountId(),
      muxedId: BigInt(muxed.id()),
      kind: 'muxed-account',
    };
  }
  const muxedContract = decodeMuxedContractW(address);
  if (muxedContract) {
    return {
      baseAddress: muxedContract.contractId,
      muxedId: muxedContract.muxedId,
      kind: 'muxed-contract',
    };
  }
  const parsed = Address.fromString(address).toString();
  return { baseAddress: parsed, muxedId: null, kind: parsed.startsWith('C') ? 'contract' : 'account' };
}
