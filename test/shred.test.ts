// Shred decoding against a real ShredStream capture (4 FEC sets of mainnet slot 467934820, from the server) and
// real version-1 transactions fetched from RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import bs58 from "bs58";
import { readPcapUdp } from "../src/shred/pcap.ts";
import { erasureShard, parseShred, type CodeShred, type DataShred } from "../src/shred/shred.ts";
import { encode, reconstructData } from "../src/shred/rs.ts";
import { Assembler } from "../src/shred/assembler.ts";
import { parseTransaction } from "../src/shred/entries.ts";

const packets = [...readPcapUdp(fs.readFileSync(new URL("./fixtures/shreds-slot-sample.pcap", import.meta.url)))];
const shreds = packets.map((p) => parseShred(p.payload)!);

function fecSets() {
  const sets = new Map<number, { data: DataShred[]; code: CodeShred[] }>();
  for (const s of shreds) {
    const set = sets.get(s.fecSetIndex) ?? { data: [], code: [] };
    if (s.kind === "data") {
      if (!set.data.some((x) => x.index === s.index)) set.data.push(s);
    } else if (!set.code.some((x) => x.position === s.position)) set.code.push(s);
    sets.set(s.fecSetIndex, set);
  }
  return sets;
}

test("every packet is a merkle shred of the sampled slot", () => {
  assert.ok(shreds.length > 300);
  assert.ok(shreds.every((s) => s && s.slot === 467934820));
});

test("our Reed-Solomon parity equals the real coding shreds", () => {
  let checked = 0;
  for (const [, set] of fecSets()) {
    const nd = set.code[0]?.numData;
    if (!nd || set.data.length < nd) continue;
    const data = [...set.data].sort((a, b) => a.index - b.index).map((s) => erasureShard(s));
    const parity = encode(data, set.code[0].numCoding);
    for (const c of set.code) assert.ok(Buffer.from(parity[c.position]).equals(erasureShard(c)), `parity shard ${c.position}`);
    checked++;
  }
  assert.ok(checked >= 1, "need at least one complete FEC set in the sample");
});

test("reconstruction rebuilds dropped data shards exactly", () => {
  for (const [, set] of fecSets()) {
    const nd = set.code[0]?.numData;
    if (!nd || set.data.length < nd || set.code.length < nd) continue;
    const sorted = [...set.data].sort((a, b) => a.index - b.index);
    const shards: (Uint8Array | null)[] = [...sorted.map((s) => erasureShard(s)), ...Array(set.code[0].numCoding).fill(null)];
    for (const c of set.code) shards[nd + c.position] = erasureShard(c);
    const holes = [0, 3, 7, nd - 1];
    const damaged = shards.map((s, i) => (holes.includes(i) ? null : s));
    const out = reconstructData(damaged, nd)!;
    for (const h of holes) assert.ok(Buffer.from(out[h]).equals(erasureShard(sorted[h])), `shard ${h}`);
    return;
  }
  assert.fail("no FEC set with all shreds in the sample");
});

function decodeAll(drop: (i: number) => boolean) {
  const sigs: string[] = [];
  const asm = new Assembler((tx) => sigs.push(bs58.encode(tx.signatures[0])));
  packets.forEach((p, i) => !drop(i) && asm.push(p.payload, p.at));
  return { sigs, stats: asm.stats };
}

test("the assembler decodes every batch of the sample", () => {
  const { sigs, stats } = decodeAll(() => false);
  assert.equal(stats.batchErrors, 0, stats.lastBatchError);
  assert.equal(stats.fecFailures, 0);
  assert.ok(sigs.length > 20, `decoded ${sigs.length} transactions`);
  assert.equal(new Set(sigs).size, sigs.length, "no transaction twice");
});

test("losing a quarter of the data shreds still yields the same transactions", () => {
  const full = decodeAll(() => false).sigs.sort();
  const dataIdx = packets.map((p, i) => (parseShred(p.payload)!.kind === "data" ? i : -1)).filter((i) => i >= 0);
  const dropped = new Set(dataIdx.filter((_, k) => k % 4 === 1));
  const lossy = decodeAll((i) => dropped.has(i));
  assert.ok(lossy.stats.recoveredShreds >= dropped.size / 2, `recovered ${lossy.stats.recoveredShreds}`);
  assert.deepEqual(lossy.sigs.sort(), full);
});

test("real v1 transactions parse to their last byte", () => {
  const lines = fs.readFileSync(new URL("./fixtures/v1-txs.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.length >= 2);
  for (const { signature, wire } of lines) {
    const buf = Buffer.from(wire, "base64");
    const { tx, end } = parseTransaction(buf);
    assert.equal(end, buf.length, "consumed exactly");
    assert.equal(tx.version, 1);
    assert.equal(bs58.encode(tx.signatures[0]), signature);
    assert.ok(tx.instructions.every((ix) => ix.programIdIndex < tx.accountKeys.length && ix.accounts.every((a) => a < tx.accountKeys.length)));
  }
});
