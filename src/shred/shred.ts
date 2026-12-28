// Shred parsing (Agave merkle shreds, as delivered by OpenInfra ShredStream: data shreds 1203 bytes, coding
// shreds 1228 bytes). Layout:
//   common header (83): signature[64] | variant u8 | slot u64 | index u32 | version u16 | fec_set_index u32
//   data header (5):    parent_offset u16 | flags u8 | size u16      -> data = payload[88 .. size]
//   coding header (6):  num_data u16 | num_coding u16 | position u16
// Variant byte: low nibble = merkle proof size; high nibble 0b1000 data (0b1001 chained, 0b1011 chained+resigned),
// 0b0100 code (0b0110 chained, 0b0111 chained+resigned). Mainnet sends data 0x96/0xB6 and code 0x66/0x76.
// The erasure shard is payload[64 .. proof] for data and payload[89 .. proof] for code (both include the chained
// merkle root), so data and code shards of a set have the same length.

export const DATA_SHRED_SIZE = 1203;
export const CODE_SHRED_SIZE = 1228;
const SIG = 64;
const DATA_HEADERS = 88;
const CODE_HEADERS = 89;
const PROOF_ENTRY = 20;

export const FLAG_DATA_COMPLETE = 0x40;
export const FLAG_LAST_IN_SLOT = 0xc0;

export type ShredCommon = { slot: number; index: number; version: number; fecSetIndex: number; proofSize: number; resigned: boolean; chained: boolean };
export type DataShred = ShredCommon & { kind: "data"; parentOffset: number; flags: number; size: number; payload: Buffer };
export type CodeShred = ShredCommon & { kind: "code"; numData: number; numCoding: number; position: number; payload: Buffer };
export type Shred = DataShred | CodeShred;

export function parseShred(p: Buffer): Shred | null {
  if (p.length < CODE_HEADERS) return null;
  const variant = p[64];
  const hi = variant & 0xf0;
  const proofSize = variant & 0x0f;
  const common = {
    slot: Number(p.readBigUInt64LE(65)),
    index: p.readUInt32LE(73),
    version: p.readUInt16LE(77),
    fecSetIndex: p.readUInt32LE(79),
    proofSize,
  };
  if (hi >= 0x80 && hi <= 0xb0) {
    if (p.length < DATA_SHRED_SIZE) return null;
    const size = p.readUInt16LE(86);
    if (size < DATA_HEADERS || size > DATA_SHRED_SIZE) return null;
    return { kind: "data", ...common, chained: (hi & 0x10) !== 0, resigned: (hi & 0x20) !== 0, parentOffset: p.readUInt16LE(83), flags: p[85], size, payload: p };
  }
  if (hi >= 0x40 && hi <= 0x70) {
    if (p.length < CODE_SHRED_SIZE) return null;
    return {
      kind: "code",
      ...common,
      chained: (hi & 0x20) !== 0,
      resigned: (hi & 0x30) === 0x30,
      numData: p.readUInt16LE(83),
      numCoding: p.readUInt16LE(85),
      position: p.readUInt16LE(87),
      payload: p,
    };
  }
  return null; // legacy shreds are no longer produced on mainnet
}

/** Length of the erasure shard for a FEC set with these merkle parameters. */
export function shardLength(proofSize: number, resigned: boolean): number {
  return DATA_SHRED_SIZE - SIG - proofSize * PROOF_ENTRY - (resigned ? SIG : 0);
}

export function erasureShard(s: Shred): Buffer {
  const len = shardLength(s.proofSize, s.resigned);
  const start = s.kind === "data" ? SIG : CODE_HEADERS;
  return s.payload.subarray(start, start + len);
}

/** Rebuilds a data shred's leading bytes (signature + erasure shard) from a recovered shard; enough to read headers
 *  and data. All shreds of a merkle FEC set carry the same signature (it signs the set's merkle root). */
export function dataShredFromShard(shard: Uint8Array, signature: Buffer): DataShred | null {
  const buf = Buffer.alloc(DATA_SHRED_SIZE);
  signature.copy(buf, 0, 0, SIG);
  Buffer.from(shard.buffer, shard.byteOffset, shard.byteLength).copy(buf, SIG);
  const s = parseShred(buf);
  return s && s.kind === "data" ? s : null;
}

export const shredData = (s: DataShred): Buffer => s.payload.subarray(DATA_HEADERS, s.size);
