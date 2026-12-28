// Which slots does ShredStream deliver? Compares slots with pump trades in the hub against slots decoded from shreds.
// Run on the server: node scripts/shred-coverage.ts [seconds=60]
import { startShredReceiver } from "../src/shred/receiver.ts";
import { connectHub } from "../src/feed/hub.ts";
import { rpc } from "../src/config.ts";
const seconds = Number(process.argv[2] ?? 60);
const shredSlots = new Map<number, number>();
const hubSlots = new Map<number, number>();
const started = Date.now();
const rx = await startShredReceiver({ onTx: (_tx, at) => shredSlots.set(at.slot, (shredSlots.get(at.slot) ?? 0) + 1) });
const hub = connectHub({ addr: "127.0.0.1:8792", name: "pump-launcher-coverage", handlers: { trade: (t, r) => { if (r - started > 3000) hubSlots.set(t.slot, (hubSlots.get(t.slot) ?? 0) + 1); } } });
setTimeout(async () => {
  hub.stop(); rx.close();
  const hs = [...hubSlots.keys()].sort((a, b) => a - b);
  const lo = hs[0], hi = hs[hs.length - 1];
  const covered = hs.filter((s) => shredSlots.has(s));
  const inRange = [...shredSlots.keys()].filter((s) => s >= lo && s <= hi);
  console.log(`hub slots with pump trades ${hs.length}, of them with shred txs ${covered.length} (${(100 * covered.length / hs.length).toFixed(0)}%); shred slots in range ${inRange.length} of ${hi - lo + 1}`);
  // Leaders of covered vs missed slots
  const leaders: string[] = await rpc("getSlotLeaders", [lo, Math.min(5000, hi - lo + 1)]);
  const by = new Map<string, { hit: number; miss: number }>();
  hs.forEach((s) => { const l = leaders[s - lo]; const e = by.get(l) ?? { hit: 0, miss: 0 }; shredSlots.has(s) ? e.hit++ : e.miss++; by.set(l, e); });
  const rows = [...by.entries()].sort((a, b) => (b[1].hit + b[1].miss) - (a[1].hit + a[1].miss));
  const full = rows.filter(([, e]) => e.miss === 0).length, none = rows.filter(([, e]) => e.hit === 0).length;
  console.log(`leaders ${rows.length}: fully covered ${full}, never covered ${none}, mixed ${rows.length - full - none}`);
  // Consecutive-slot runs: leaders produce 4 slots in a row
  const runs: string[] = []; let cur = ""; for (let s = lo; s <= Math.min(hi, lo + 80); s++) cur += shredSlots.has(s) ? "#" : hubSlots.has(s) ? "." : " ";
  console.log("first 80 slots (# shreds, . hub only, blank neither):\n" + cur);
  process.exit(0);
}, seconds * 1000);
