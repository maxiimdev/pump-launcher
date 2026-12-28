// Measures how much earlier pump trades show up in our shred decoder than in the stream hub (Yellowstone,
// CONFIRMED). Run on the server: node scripts/shred-lead.ts [seconds=180]
import { startShredReceiver } from "../src/shred/receiver.ts";
import { pumpIntents } from "../src/shred/pump-tx.ts";
import { connectHub } from "../src/feed/hub.ts";
import bs58 from "bs58";

const seconds = Number(process.argv[2] ?? 180);
const shredSeen = new Map<string, { at: number; intoSlotMs: number; slot: number }>();
// Every transaction's first signature with its outer programs, to classify hub trades made through routers.
const allSeen = new Map<string, { at: number; intoSlotMs: number; outer: string[] }>();
const viaRouter = new Map<string, number>();
const leadsRouter: number[] = [];
const leads: number[] = [];
const intoSlot: number[] = [];
let hubTrades = 0;
let hubMissingInShreds = 0;
let pumpShredTxs = 0;
let unresolved = 0;
const started = Date.now();
const cpu0 = process.cpuUsage();

const rx = await startShredReceiver({
  onTx: (tx, at) => {
    const sig = bs58.encode(tx.signatures[0]);
    allSeen.set(sig, { at: at.completedAt, intoSlotMs: at.completedAt - at.slotFirstSeen, outer: [...new Set(tx.instructions.map((ix) => bs58.encode(tx.accountKeys[ix.programIdIndex])))] });
    if (allSeen.size > 400_000) for (const k of [...allSeen.keys()].slice(0, 100_000)) allSeen.delete(k);
    const p = pumpIntents(tx);
    if (!p) return;
    pumpShredTxs++;
    unresolved += p.unresolved;
    if (!shredSeen.has(p.signature)) shredSeen.set(p.signature, { at: at.completedAt, intoSlotMs: at.completedAt - at.slotFirstSeen, slot: at.slot });
  },
});

const hub = connectHub({
  addr: process.env.LAUNCHER_HUB ?? "127.0.0.1:8792",
  name: "pump-launcher-lead",
  handlers: {
    trade: (t, receivedAt) => {
      if (receivedAt - started < 5000) return; // let both feeds warm up
      hubTrades++;
      const s = shredSeen.get(t.signature);
      if (!s) {
        const a = allSeen.get(t.signature);
        if (!a) {
          hubMissingInShreds++;
          return;
        }
        leadsRouter.push(receivedAt - a.at);
        for (const prog of a.outer) if (!prog.startsWith("ComputeBudget") && prog !== "11111111111111111111111111111111") viaRouter.set(prog, (viaRouter.get(prog) ?? 0) + 1);
        return;
      }
      leads.push(receivedAt - s.at);
      intoSlot.push(s.intoSlotMs);
    },
  },
});

const q = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

function report(final: boolean) {
  const st = rx.assembler.stats;
  const secs = (Date.now() - started) / 1000;
  const cpu = process.cpuUsage(cpu0);
  console.log(
    `${final ? "FINAL" : "progress"} after ${secs.toFixed(0)}s: packets ${rx.packets()} (${(rx.packets() / secs).toFixed(0)}/s), recovered ${st.recoveredShreds}, fec failures ${st.fecFailures}, batches ${st.batches}, batch errors ${st.batchErrors}, txs ${st.transactions} ${JSON.stringify(st.byVersion)}`,
  );
  console.log(`  hub trades ${hubTrades}: direct pump call ${leads.length}, through another program ${leadsRouter.length}, not in shreds at all ${hubMissingInShreds} (${((100 * hubMissingInShreds) / Math.max(1, hubTrades)).toFixed(1)}%); lookup-table accounts ${unresolved}`);
  console.log(`  shreds ahead of hub (direct), ms: p10 ${q(leads, 0.1)}, median ${q(leads, 0.5)}, p90 ${q(leads, 0.9)}, min ${q(leads, 0)}`);
  console.log(`  shreds ahead of hub (routed), ms: p10 ${q(leadsRouter, 0.1)}, median ${q(leadsRouter, 0.5)}, p90 ${q(leadsRouter, 0.9)}`);
  if (final) console.log("  top outer programs of routed trades: " + [...viaRouter.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k.slice(0, 8)}…=${v}`).join(", "));
  console.log(`  tx decoded this many ms after the slot's first shred: median ${q(intoSlot, 0.5)}, p90 ${q(intoSlot, 0.9)}`);
  console.log(`  cpu ${(((cpu.user + cpu.system) / 1e6 / secs) * 100).toFixed(1)}% of one core, rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
}
const timer = setInterval(() => report(false), 60_000);
setTimeout(() => {
  clearInterval(timer);
  report(true);
  hub.stop();
  rx.close();
  process.exit(0);
}, seconds * 1000);
