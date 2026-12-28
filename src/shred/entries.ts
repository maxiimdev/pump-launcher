// Entry batches (bincode Vec<Entry>) and the transactions inside them, in all three wire versions:
//   legacy / v0: compact-u16 signature count, signatures, message (v0 starts with 0x80, then the legacy layout plus
//                address table lookups);
//   v1 (SIMD-0385): 0x81, header(3), config mask u32, blockhash, NumInstructions u8, NumAddresses u8, addresses,
//                popcount(mask) x 4-byte config values, instruction headers (u8 program, u8 n_accounts, u16 data_len),
//                payloads (accounts then data per instruction), then the signatures with no length prefix.
// A v1 transaction starts with 0x81, which can never be a legacy/v0 signature count (counts stay below 128).

export type ParsedIx = { programIdIndex: number; accounts: number[]; data: Buffer };
export type ParsedTx = {
  version: "legacy" | 0 | 1;
  signatures: Buffer[];
  numRequiredSignatures: number;
  /** Static account keys (lookup-table keys of v0 transactions are not resolved here). */
  accountKeys: Buffer[];
  lookups: { table: Buffer; writable: number[]; readonly: number[] }[];
  recentBlockhash: Buffer;
  instructions: ParsedIx[];
  /** v1 only: requested compute unit price etc. are fields, not instructions. */
  config?: { priorityFeeLamports?: bigint; computeUnitLimit?: number; loadedDataLimit?: number; heapSize?: number };
};
export type Entry = { numHashes: bigint; hash: Buffer; transactions: ParsedTx[] };

class Cursor {
  buf: Buffer;
  pos: number;
  constructor(buf: Buffer, pos = 0) {
    this.buf = buf;
    this.pos = pos;
  }
  need(n: number) {
    if (this.pos + n > this.buf.length) throw new RangeError(`need ${n} bytes at ${this.pos}, have ${this.buf.length - this.pos}`);
  }
  u8() {
    this.need(1);
    return this.buf[this.pos++];
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64() {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }
  bytes(n: number) {
    this.need(n);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  shortVec() {
    let len = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      const b = this.u8();
      len |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return len;
    }
    throw new Error("bad compact-u16");
  }
}

function parseLegacyOrV0(c: Cursor): ParsedTx {
  const nSig = c.shortVec();
  const signatures = Array.from({ length: nSig }, () => c.bytes(64));
  let version: "legacy" | 0 = "legacy";
  if (c.buf[c.pos] & 0x80) {
    const v = c.u8() & 0x7f;
    if (v !== 0) throw new Error(`unsupported message version ${v}`);
    version = 0;
  }
  const numRequiredSignatures = c.u8();
  c.u8();
  c.u8();
  const accountKeys = Array.from({ length: c.shortVec() }, () => c.bytes(32));
  const recentBlockhash = c.bytes(32);
  const instructions = Array.from({ length: c.shortVec() }, () => {
    const programIdIndex = c.u8();
    const accounts = [...c.bytes(c.shortVec())];
    const data = c.bytes(c.shortVec());
    return { programIdIndex, accounts, data };
  });
  const lookups =
    version === 0
      ? Array.from({ length: c.shortVec() }, () => ({ table: c.bytes(32), writable: [...c.bytes(c.shortVec())], readonly: [...c.bytes(c.shortVec())] }))
      : [];
  return { version, signatures, numRequiredSignatures, accountKeys, lookups, recentBlockhash, instructions };
}

function parseV1(c: Cursor): ParsedTx {
  c.u8(); // 0x81
  const numRequiredSignatures = c.u8();
  c.u8();
  c.u8();
  const mask = c.u32();
  const recentBlockhash = c.bytes(32);
  const nIx = c.u8();
  const nAddr = c.u8();
  const accountKeys = Array.from({ length: nAddr }, () => c.bytes(32));
  const config: NonNullable<ParsedTx["config"]> = {};
  // Config values come in ascending bit order; bits 0 and 1 together hold the u64 priority fee.
  if ((mask & 3) === 3) config.priorityFeeLamports = c.u64();
  else if (mask & 3) throw new Error("v1 config mask sets only half of the priority fee");
  if (mask & 4) config.computeUnitLimit = c.u32();
  if (mask & 8) config.loadedDataLimit = c.u32();
  if (mask & 16) config.heapSize = c.u32();
  if (mask >>> 5) throw new Error(`v1 config mask has unknown bits 0x${mask.toString(16)}`);
  const headers = Array.from({ length: nIx }, () => ({ programIdIndex: c.u8(), nAccounts: c.u8(), dataLen: c.u16() }));
  const instructions = headers.map((h) => ({ programIdIndex: h.programIdIndex, accounts: [...c.bytes(h.nAccounts)], data: c.bytes(h.dataLen) }));
  const signatures = Array.from({ length: numRequiredSignatures }, () => c.bytes(64));
  return { version: 1, signatures, numRequiredSignatures, accountKeys, lookups: [], recentBlockhash, instructions, config };
}

export function parseTransaction(buf: Buffer, pos = 0): { tx: ParsedTx; end: number } {
  const c = new Cursor(buf, pos);
  const tx = buf[pos] === 0x81 ? parseV1(c) : parseLegacyOrV0(c);
  return { tx, end: c.pos };
}

/** Parses one entry batch (empty for block markers). Agave may pad a batch with zeros after the entries; any other trailing byte is an error. */
export function parseEntryBatch(buf: Buffer): Entry[] {
  const c = new Cursor(buf);
  const n = c.u64();
  // A zero entry count introduces a block marker (Agave 4.x block components: header with the parent slot, footer,
  // ...). They carry no transactions.
  if (n === 0n) return [];
  if (n > 100_000n) throw new Error(`implausible entry count ${n}`);
  const entries: Entry[] = [];
  for (let i = 0n; i < n; i++) {
    const numHashes = c.u64();
    const hash = c.bytes(32);
    const nTx = c.u64();
    if (nTx > 10_000n) throw new Error(`implausible transaction count ${nTx}`);
    const transactions: ParsedTx[] = [];
    for (let j = 0n; j < nTx; j++) {
      const { tx, end } = parseTransaction(buf, c.pos);
      c.pos = end;
      transactions.push(tx);
    }
    entries.push({ numHashes, hash, transactions });
  }
  for (let i = c.pos; i < buf.length; i++) if (buf[i] !== 0) throw new Error(`non-zero byte after entries at ${i}`);
  return entries;
}
