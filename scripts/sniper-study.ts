// How fast do snipers hit a fresh coin, and can we see them? Shreds only. For every pump create (with or without a
// dev buy) it watches transactions that touch the new mint during its first slots.
// Run on the server: node scripts/sniper-study.ts [seconds=120]
import bs58 from "bs58";
import { startShredReceiver } from "../src/shred/receiver.ts";
import { pumpIntents } from "../src/shred/pump-tx.ts";

const seconds = Number(process.argv[2] ?? 120);
type Coin = { mint: string; slot: number; at: number; creator: string; devBuy: boolean; touches: { dSlot: number; dMs: number; direct: boolean; buy?: bigint; outer: string }[] };
const coins = new Map<string, Coin>(); // key: mint hex
const started = Date.now();

const rx = await startShredReceiver({
  onTx: (tx, at) => {
    const p = pumpIntents(tx);
    if (p) {
      for (const it of p.intents) {
        if (it.kind !== "create") continue;
        const hex = Buffer.from(bs58.decode(it.mint)).toString("hex");
        const devBuy = p.intents.some((x) => x.kind !== "create" && x.mint === it.mint);
        coins.set(hex, { mint: it.mint, slot: at.slot, at: at.completedAt, creator: it.user, devBuy, touches: [] });
      }
    }
    for (const k of tx.accountKeys) {
      const c = coins.get(k.toString("hex"));
      if (!c) continue;
      const sig = bs58.encode(tx.signatures[0]);
      const isCreateTx = p?.intents.some((x) => x.kind === "create" && x.mint === c.mint);
      if (isCreateTx || at.slot - c.slot > 10) break;
      const direct = p?.intents.find((x) => x.mint === c.mint && x.kind !== "create");
      const outer = [...new Set(tx.instructions.map((ix) => bs58.encode(tx.accountKeys[ix.programIdIndex]).slice(0, 8)))].filter((x) => !x.startsWith("ComputeB") && x !== "11111111").join("+");
      c.touches.push({ dSlot: at.slot - c.slot, dMs: at.completedAt - c.at, direct: !!direct, buy: direct && direct.kind === "buy_exact_sol" ? direct.spend : undefined, outer });
      void sig;
      break;
    }
  },
});

setTimeout(() => {
  rx.close();
  const all = [...coins.values()].filter((c) => c.at < Date.now() - 10_000); // full 10-slot window
  const withDev = all.filter((c) => c.devBuy);
  const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "-");
  const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : NaN);
  const line = (title: string, cs: Coin[]) => {
    const s0 = cs.filter((c) => c.touches.some((t) => t.dSlot === 0));
    const s1 = cs.filter((c) => c.touches.some((t) => t.dSlot <= 1));
    const s3 = cs.filter((c) => c.touches.some((t) => t.dSlot <= 3));
    const first = cs.filter((c) => c.touches.length).map((c) => c.touches[0].dMs);
    console.log(`${title}: ${cs.length} coins; touched in the create slot ${pct(s0.length, cs.length)}, by slot+1 ${pct(s1.length, cs.length)}, by slot+3 ${pct(s3.length, cs.length)}; first touch seen median ${med(first)} ms after the create`);
  };
  console.log(`after ${seconds}s, packets ${rx.packets()}, batch errors ${rx.assembler.stats.batchErrors}`);
  line("all creates", all);
  line("creates with a dev buy", withDev);
  const early = all.flatMap((c) => c.touches.filter((t) => t.dSlot <= 1));
  console.log(`touches in create slot / slot+1: ${early.length}, direct pump calls ${pct(early.filter((t) => t.direct).length, early.length)} (decodable amounts), routed ${pct(early.filter((t) => !t.direct).length, early.length)}`);
  const progs = new Map<string, number>();
  for (const t of early) if (!t.direct) progs.set(t.outer, (progs.get(t.outer) ?? 0) + 1);
  console.log("routed early touches by outer programs: " + [...progs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k || "?"}=${v}`).join(", "));
  const buys = early.filter((t) => t.buy !== undefined).map((t) => Number(t.buy) / 1e9);
  console.log(`decoded early direct buys: ${buys.length}, median ${med(buys).toFixed(3)} SOL, max ${buys.length ? Math.max(...buys).toFixed(2) : "-"} SOL`);
  console.log(`cpu ${((process.cpuUsage().user + process.cpuUsage().system) / 1e6 / ((Date.now() - started) / 1000) * 100).toFixed(0)}% of a core, rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
  process.exit(0);
}, seconds * 1000);
