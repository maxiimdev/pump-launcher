// Turns a raw shred stream into transactions as early as possible: shreds go into per-slot FEC sets, missing data
// shreds are rebuilt with Reed-Solomon once enough shards of a set arrived, and every entry batch is decoded the
// moment all of its data shreds are present (batches end at a DATA_COMPLETE flag), in whatever order they came.
import { reconstructData } from "./rs.ts";
import { FLAG_DATA_COMPLETE, dataShredFromShard, erasureShard, parseShred, shredData, type CodeShred, type DataShred, type Shred } from "./shred.ts";
import { parseEntryBatch, type ParsedTx } from "./entries.ts";

export type TxAt = {
  slot: number;
  /** Index of the first data shred of the batch; (slot, batchStart, entry, tx) is chain order. */
  batchStart: number;
  entry: number;
  tx: number;
  /** ms timestamp of the shred that completed the batch. */
  completedAt: number;
  /** ms timestamp of the first shred seen for the slot. */
  slotFirstSeen: number;
};

type FecSet = {
  numData?: number;
  numCoding?: number;
  signature?: Buffer;
  proofSize: number;
  resigned: boolean;
  dataShards: Map<number, Buffer>;
  codeShards: Map<number, Buffer>;
  recovered: boolean;
};

type SlotState = {
  firstSeen: number;
  data: Map<number, DataShred>;
  fec: Map<number, FecSet>;
  emitted: Set<number>;
  lastIndex?: number;
};

export type AssemblerStats = {
  shreds: number;
  dataShreds: number;
  codeShreds: number;
  duplicates: number;
  invalid: number;
  recoveredShreds: number;
  fecFailures: number;
  batches: number;
  markers: number;
  batchErrors: number;
  skippedBatches: number;
  transactions: number;
  byVersion: Record<string, number>;
  lastBatchError: string;
};

export class Assembler {
  readonly stats: AssemblerStats = {
    shreds: 0, dataShreds: 0, codeShreds: 0, duplicates: 0, invalid: 0, recoveredShreds: 0, fecFailures: 0,
    batches: 0, markers: 0, batchErrors: 0, skippedBatches: 0, transactions: 0, byVersion: {}, lastBatchError: "",
  };
  private readonly slots = new Map<number, SlotState>();
  private maxSlot = 0;
  private readonly onTx: (tx: ParsedTx, at: TxAt) => void;
  private readonly keepSlots: number;

  /** When set, only batches containing one of these 32-byte keys are parsed (cheap Buffer.indexOf pre-check). */
  watch: Buffer[] | null;

  constructor(onTx: (tx: ParsedTx, at: TxAt) => void, opts: { keepSlots?: number; watch?: Buffer[] | null } = {}) {
    this.onTx = onTx;
    this.keepSlots = opts.keepSlots ?? 16;
    this.watch = opts.watch ?? null;
  }

  /** Highest slot seen in the shred stream (the slot the cluster is producing now, give or take). */
  get currentSlot(): number {
    return this.maxSlot;
  }

  push(packet: Buffer, now = Date.now()): void {
    this.stats.shreds++;
    const s = parseShred(packet);
    if (!s) {
      this.stats.invalid++;
      return;
    }
    if (s.slot + this.keepSlots < this.maxSlot) return; // too old to matter
    if (s.slot > this.maxSlot) {
      this.maxSlot = s.slot;
      for (const slot of this.slots.keys()) if (slot + this.keepSlots < this.maxSlot) this.slots.delete(slot);
    }
    let st = this.slots.get(s.slot);
    if (!st) {
      st = { firstSeen: now, data: new Map(), fec: new Map(), emitted: new Set() };
      this.slots.set(s.slot, st);
    }
    const set = this.fecSet(st, s);
    if (s.kind === "data") {
      this.stats.dataShreds++;
      if (st.data.has(s.index)) {
        this.stats.duplicates++;
        return;
      }
      this.addData(st, s, set, now);
    } else {
      this.stats.codeShreds++;
      if (set.codeShards.has(s.position)) {
        this.stats.duplicates++;
        return;
      }
      this.addCode(st, s, set, now);
    }
  }

  private fecSet(st: SlotState, s: Shred): FecSet {
    let set = st.fec.get(s.fecSetIndex);
    if (!set) {
      set = { proofSize: s.proofSize, resigned: s.resigned, dataShards: new Map(), codeShards: new Map(), recovered: false };
      st.fec.set(s.fecSetIndex, set);
    }
    if (!set.signature) set.signature = Buffer.from(s.payload.subarray(0, 64));
    return set;
  }

  private addData(st: SlotState, s: DataShred, set: FecSet, now: number): void {
    st.data.set(s.index, s);
    if ((s.flags & 0xc0) === 0xc0) st.lastIndex = s.index;
    set.dataShards.set(s.index - s.fecSetIndex, erasureShard(s));
    this.tryEmitAround(st, s.slot, s.index, now);
    this.tryRecover(st, s.slot, s.fecSetIndex, set, now);
  }

  private addCode(st: SlotState, s: CodeShred, set: FecSet, now: number): void {
    set.numData = s.numData;
    set.numCoding = s.numCoding;
    set.codeShards.set(s.position, erasureShard(s));
    this.tryRecover(st, s.slot, s.fecSetIndex, set, now);
  }

  private tryRecover(st: SlotState, slot: number, fecSetIndex: number, set: FecSet, now: number): void {
    if (set.recovered || set.numData === undefined || set.numCoding === undefined) return;
    if (set.dataShards.size >= set.numData) {
      set.recovered = true; // nothing missing
      return;
    }
    if (set.dataShards.size + set.codeShards.size < set.numData) return;
    const shards: (Uint8Array | null)[] = [];
    for (let i = 0; i < set.numData; i++) shards.push(set.dataShards.get(i) ?? null);
    for (let i = 0; i < set.numCoding; i++) shards.push(set.codeShards.get(i) ?? null);
    set.recovered = true;
    let data: Uint8Array[] | null;
    try {
      data = reconstructData(shards, set.numData);
    } catch {
      data = null;
    }
    if (!data) {
      this.stats.fecFailures++;
      return;
    }
    for (let i = 0; i < set.numData; i++) {
      if (set.dataShards.has(i)) continue;
      const shred = dataShredFromShard(data[i], set.signature!);
      if (!shred || shred.slot !== slot || shred.index !== fecSetIndex + i) {
        this.stats.fecFailures++;
        continue;
      }
      this.stats.recoveredShreds++;
      set.dataShards.set(i, Buffer.from(data[i]));
      st.data.set(shred.index, shred);
      if ((shred.flags & 0xc0) === 0xc0) st.lastIndex = shred.index;
    }
    for (let i = 0; i < set.numData; i++) this.tryEmitAround(st, slot, fecSetIndex + i, now);
  }

  /** Emits the batch containing data shred `index` if all of its shreds are present. */
  private tryEmitAround(st: SlotState, slot: number, index: number, now: number): void {
    let end = index;
    for (;;) {
      const s = st.data.get(end);
      if (!s) return;
      if (s.flags & FLAG_DATA_COMPLETE) break;
      end++;
    }
    if (st.emitted.has(end)) return;
    let start = index;
    while (start > 0) {
      const prev = st.data.get(start - 1);
      if (!prev) return; // the batch boundary before us is unknown yet
      if (prev.flags & FLAG_DATA_COMPLETE) break;
      start--;
    }
    st.emitted.add(end);
    const parts: Buffer[] = [];
    for (let i = start; i <= end; i++) parts.push(shredData(st.data.get(i)!));
    this.stats.batches++;
    const batch = Buffer.concat(parts);
    if (this.watch && !this.watch.some((k) => batch.indexOf(k) >= 0)) {
      this.stats.skippedBatches++;
      return;
    }
    let entries;
    try {
      entries = parseEntryBatch(batch);
    } catch (e) {
      this.stats.batchErrors++;
      this.stats.lastBatchError = `slot ${slot} [${start}..${end}]: ${(e as Error).message}`;
      return;
    }
    if (!entries.length) this.stats.markers++;
    entries.forEach((entry, ei) =>
      entry.transactions.forEach((tx, ti) => {
        this.stats.transactions++;
        const v = String(tx.version);
        this.stats.byVersion[v] = (this.stats.byVersion[v] ?? 0) + 1;
        this.onTx(tx, { slot, batchStart: start, entry: ei, tx: ti, completedAt: now, slotFirstSeen: st.firstSeen });
      }),
    );
  }
}
