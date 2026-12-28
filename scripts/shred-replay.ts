// Replays a shred capture through the assembler and reports what it decoded.
// Usage: node scripts/shred-replay.ts <capture.pcap>
import fs from "node:fs";
import bs58 from "bs58";
import { Assembler } from "../src/shred/assembler.ts";
import { readPcapUdp } from "../src/shred/pcap.ts";
import { PUMP_PROGRAM_ID } from "../src/pump/idl.ts";

const PUMP = PUMP_PROGRAM_ID.toBuffer();
let pumpTx = 0;
const sample: string[] = [];
const slots = new Set<number>();
const asm = new Assembler((tx, at) => {
  slots.add(at.slot);
  if (tx.accountKeys.some((k) => k.equals(PUMP))) {
    pumpTx++;
    if (sample.length < 5) sample.push(`${bs58.encode(tx.signatures[0])} (slot ${at.slot}, v${tx.version})`);
  }
});
let n = 0;
const t0 = performance.now();
for (const p of readPcapUdp(fs.readFileSync(process.argv[2]))) {
  asm.push(p.payload, p.at);
  n++;
}
const ms = performance.now() - t0;
console.log(JSON.stringify(asm.stats, null, 1));
console.log(`packets ${n}, ${ms.toFixed(0)} ms (${((ms * 1000) / n).toFixed(1)} µs/packet), slots with txs ${slots.size}, pump txs ${pumpTx}`);
console.log("sample pump signatures:\n  " + sample.join("\n  "));
