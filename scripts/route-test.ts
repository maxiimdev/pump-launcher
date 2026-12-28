// Landing-speed test with real (tiny) money: buys a live pump coin for a few lamports and sells it straight back,
// separately through each route, and measures send -> seen in our shreds -> processed -> confirmed, plus the slot
// distance. Closes our token account at the end so its rent comes back.
//
// Run on the server:
//   LAUNCHER_KEYPAIR=keys/dev.json LAUNCHER_ENV_FILE=.openinfra.env \
//     node scripts/route-test.ts [--mint <mint>] [--amount 0.0001] [--rounds 2] [--routes jito,openinfra,helius] [--max-spend 0.01] [--yes]
// Without --yes nothing is sent: every transaction is only simulated.
// --simulate-as <funded address> simulates with that address as payer, no key needed (for checking the script).
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { connection, rpc } from "../src/config.ts";
import { loadKeypair } from "../src/wallet.ts";
import {
  TOKEN_2022_PROGRAM_ID, ata, buyExactSolInIx, closeTokenAccountIx, createAtaIdempotentIx, fetchBondingCurve, fetchFeeConfig, fetchGlobal,
  initUserVolumeAccumulatorIx, pickBuybackRecipient, sellIx, userVolumeAccumulator,
} from "../src/pump/pump.ts";
import { feeRates, quoteBuyExactSol, quoteSell, stateOf } from "../src/pump/curve.ts";
import { computeBudgetIxs, toTransaction } from "../src/launch.ts";
import { tipIx } from "../src/send/tips.ts";
import { BlockhashCache } from "../src/send/blockhash.ts";
import { Router, heliusSenderRoute, jitoBundleRoute, jitoBundleStatus, jitoTxRoute, openInfraRoute, type Route } from "../src/send/routes.ts";
import fs from "node:fs";
import { startShredReceiver, type ShredReceiver } from "../src/shred/receiver.ts";
import { connectHub } from "../src/feed/hub.ts";

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name: string, def?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const LIVE = argv.includes("--yes");
const simulateAs = arg("simulate-as");
const amount = BigInt(Math.round(Number(arg("amount", "0.0001")) * 1e9));
const rounds = Number(arg("rounds", "2"));
const routeNames = arg("routes", "jito,openinfra,helius")!.split(",");
const maxSpend = BigInt(Math.round(Number(arg("max-spend", "0.01")) * 1e9));
const jitoTip = BigInt(arg("jito-tip", "10000")!);
const heliusTip = BigInt(arg("helius-tip", "10000")!);
const cuPrice = Number(arg("cu-price", "100000"));
if (LIVE && simulateAs) throw new Error("--simulate-as is for dry runs only");
if (amount > 10_000_000n) throw new Error("--amount above 0.01 SOL: this is a speed test, keep it tiny");

const conn = connection("processed");
const signer = simulateAs ? Keypair.generate() : loadKeypair();
const payer = simulateAs ? new PublicKey(simulateAs) : signer.publicKey;
const fmt = (l: bigint | number) => (Number(l) / 1e9).toFixed(6);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ROUTES: Record<string, () => Route> = {
  jito: () => jitoBundleRoute("frankfurt"),
  jitotx: () => jitoTxRoute("frankfurt"),
  openinfra: () => openInfraRoute(),
  helius: () => heliusSenderRoute({ region: "fra" }),
};
for (const r of routeNames) if (!ROUTES[r]) throw new Error(`unknown route ${r} (jito, jitotx, openinfra, helius)`);

// ---------- setup ----------
const [global, feeConfig] = await Promise.all([fetchGlobal(conn), fetchFeeConfig(conn)]);
if (!global || !feeConfig) throw new Error("cannot read pump Global / FeeConfig");
const blockhash = new BlockhashCache({ intervalMs: 1000 });
await blockhash.start();

async function pickMint(): Promise<PublicKey> {
  const given = arg("mint");
  if (given) return new PublicKey(given);
  console.log("picking an active SOL-quoted coin from the hub (15 s)...");
  const counts = new Map<string, number>();
  const hub = connectHub({ addr: process.env.LAUNCHER_HUB ?? "127.0.0.1:8792", name: "pump-launcher-route-test", handlers: { trade: (t) => t.quote === "So11111111111111111111111111111111111111112" && counts.set(t.mint, (counts.get(t.mint) ?? 0) + 1) } });
  await sleep(15_000);
  hub.stop();
  for (const [m] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    const mint = new PublicKey(m);
    const [info, curve] = await Promise.all([conn.getAccountInfo(mint), fetchBondingCurve(conn, mint)]);
    if (info?.owner.equals(TOKEN_2022_PROGRAM_ID) && curve && !curve.complete && !curve.is_mayhem_mode) return mint;
  }
  throw new Error("no suitable active coin found; pass --mint");
}
const mint = await pickMint();
const userAta = ata(payer, mint, TOKEN_2022_PROGRAM_ID);
const needsAccumulator = !(await conn.getAccountInfo(userVolumeAccumulator(payer)));
const startBalance = BigInt(await conn.getBalance(payer, "processed"));
console.log(`wallet ${payer.toBase58()} balance ${fmt(startBalance)} SOL; coin ${mint.toBase58()}; amount ${fmt(amount)} SOL; ${LIVE ? "LIVE" : "SIMULATION ONLY (add --yes to send)"}`);
if (LIVE && startBalance < amount * 2n + 10_000_000n) throw new Error("balance too low for the test (need amount x2 + 0.01 SOL headroom)");

let shreds: ShredReceiver | null = null;
const seen = new Map<string, { slot: number; at: number }>();
if (LIVE) {
  shreds = await startShredReceiver({
    watch: [payer.toBuffer()],
    onTx: (tx, at) => {
      const sig = bs58.encode(tx.signatures[0]);
      if (!seen.has(sig)) seen.set(sig, { slot: at.slot, at: at.completedAt });
    },
  });
  await sleep(1500); // let the stream fill
}

// ---------- one transaction ----------
type Measure = { route: string; side: "buy" | "sell"; signature: string; ok: boolean; error?: string; sendId?: string; jitoStatus?: string; sendMs?: number; shredMs?: number; processedMs?: number; confirmedMs?: number; sendSlot?: number; shredSlot?: number; landedSlot?: number };
const results: Measure[] = [];

function sign(ixs: TransactionInstruction[]) {
  const tx = toTransaction(payer, ixs, blockhash.get().blockhash);
  if (!simulateAs) tx.sign([signer]);
  return { tx, b64: Buffer.from(tx.serialize()).toString("base64"), sig: bs58.encode(tx.signatures[0]) };
}

async function simulate(label: string, b64: string): Promise<boolean> {
  const r = await rpc("simulateTransaction", [b64, { encoding: "base64", sigVerify: !simulateAs, replaceRecentBlockhash: !!simulateAs, commitment: "processed" }]);
  if (r.value.err) {
    console.log(`  ${label}: simulation FAILED ${JSON.stringify(r.value.err)}\n    ${(r.value.logs ?? []).slice(-6).join("\n    ")}`);
    return false;
  }
  console.log(`  ${label}: simulation OK, ${r.value.unitsConsumed} CU`);
  return true;
}

async function sendAndMeasure(route: string, side: "buy" | "sell", ixs: TransactionInstruction[]): Promise<Measure> {
  const { b64, sig } = sign(ixs);
  const m: Measure = { route, side, signature: sig, ok: false };
  if (!LIVE) {
    m.ok = await simulate(`${route} ${side}`, b64);
    return m;
  }
  const spent = startBalance - BigInt(await conn.getBalance(payer, "processed"));
  if (spent > maxSpend) throw new Error(`spent ${fmt(spent)} SOL > --max-spend ${fmt(maxSpend)}; stopping`);
  m.sendSlot = shreds?.assembler.currentSlot;
  const t0 = performance.now();
  const sent = await new Router([ROUTES[route]()]).send(b64);
  m.sendMs = Math.round(performance.now() - t0);
  m.sendId = sent[0].id;
  if (!sent[0].ok) {
    m.error = `send: ${sent[0].error}`;
    return m;
  }
  const tSend = Date.now() - m.sendMs;
  for (let i = 0; i < 200; i++) {
    const s = seen.get(sig);
    if (s && m.shredMs === undefined) {
      m.shredMs = s.at - tSend;
      m.shredSlot = s.slot;
    }
    const st = (await rpc<{ value: ({ slot: number; err: unknown; confirmationStatus: string } | null)[] }>("getSignatureStatuses", [[sig]])).value[0];
    if (st) {
      if (m.processedMs === undefined) {
        m.processedMs = Date.now() - tSend;
        m.landedSlot = st.slot;
      }
      if (st.err) {
        m.error = `landed with error ${JSON.stringify(st.err)}`;
        return m;
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        m.confirmedMs = Date.now() - tSend;
        m.ok = true;
        const s2 = seen.get(sig);
        if (s2 && m.shredMs === undefined) {
          m.shredMs = s2.at - tSend;
          m.shredSlot = s2.slot;
        }
        return m;
      }
    }
    await sleep(100);
  }
  m.error = m.processedMs === undefined ? "not landed in 20 s" : "not confirmed in 20 s";
  if (route.startsWith("jito") && m.sendId) {
    m.jitoStatus = await jitoBundleStatus(m.sendId);
    m.error += ` (Jito: ${m.jitoStatus})`;
  }
  return m;
}

function tips(route: string): TransactionInstruction[] {
  if (route.startsWith("jito")) return [tipIx(payer, "jito", jitoTip)];
  if (route === "helius") return [tipIx(payer, "helius", heliusTip)];
  return [];
}

// ---------- run ----------
let accumulatorPending = needsAccumulator;
for (let round = 1; round <= rounds; round++) {
  for (const route of routeNames) {
    const curve = await fetchBondingCurve(conn, mint);
    if (!curve || curve.complete) throw new Error("the coin left the bonding curve; pick another --mint");
    const state = stateOf(curve);
    const fees = feeRates(feeConfig, state, curve.creator_fee_bps);
    const q = quoteBuyExactSol(state, amount, fees);
    const buy = await sendAndMeasure(route, "buy", [
      ...computeBudgetIxs({ unitLimit: 160_000, microLamportsPerUnit: cuPrice }),
      ...(accumulatorPending ? [initUserVolumeAccumulatorIx(payer)] : []),
      createAtaIdempotentIx(payer, payer, mint, TOKEN_2022_PROGRAM_ID),
      buyExactSolInIx({ mint, user: payer, buybackFeeRecipient: pickBuybackRecipient(global), spendLamports: amount, minTokensOut: (q.tokensOut * 80n) / 100n }),
      ...tips(route),
    ]);
    results.push(buy);
    console.log(`round ${round} ${route} buy: ${buy.ok ? "OK" : `FAIL ${buy.error ?? ""}`} ${buy.signature.slice(0, 16)}…`);
    if (!LIVE || !buy.ok) {
      if (!LIVE && round === 1) {
        // In a dry run there are no tokens to sell; simulate a buy followed by a sell in one transaction instead.
        const sq = quoteSell(state, (q.tokensOut * 80n) / 100n, fees);
        const both = await sendAndMeasure(route, "sell", [
          ...computeBudgetIxs({ unitLimit: 260_000, microLamportsPerUnit: cuPrice }),
          ...(accumulatorPending ? [initUserVolumeAccumulatorIx(payer)] : []),
          createAtaIdempotentIx(payer, payer, mint, TOKEN_2022_PROGRAM_ID),
          buyExactSolInIx({ mint, user: payer, buybackFeeRecipient: pickBuybackRecipient(global), spendLamports: amount, minTokensOut: (q.tokensOut * 80n) / 100n }),
          sellIx({ mint, user: payer, buybackFeeRecipient: pickBuybackRecipient(global), amount: (q.tokensOut * 80n) / 100n, minSolOut: sq.netSol / 2n }),
          ...tips(route),
        ]);
        results.push(both);
      }
      await sleep(1100);
      continue;
    }
    accumulatorPending = false;
    const bal = await rpc<{ value: { amount: string } }>("getTokenAccountBalance", [userAta.toBase58(), { commitment: "processed" }]);
    const tokens = BigInt(bal.value.amount);
    const c2 = await fetchBondingCurve(conn, mint);
    const sq = quoteSell(stateOf(c2!), tokens, feeRates(feeConfig, stateOf(c2!), c2!.creator_fee_bps));
    await sleep(1100); // keyless routes: 1 request per second
    const sell = await sendAndMeasure(route, "sell", [
      ...computeBudgetIxs({ unitLimit: 120_000, microLamportsPerUnit: cuPrice }),
      sellIx({ mint, user: payer, buybackFeeRecipient: pickBuybackRecipient(global), amount: tokens, minSolOut: sq.netSol / 2n }),
      ...tips(route),
    ]);
    results.push(sell);
    console.log(`round ${round} ${route} sell: ${sell.ok ? "OK" : `FAIL ${sell.error ?? ""}`} ${sell.signature.slice(0, 16)}…`);
    await sleep(1100);
  }
}

// ---------- clean up ----------
if (LIVE) {
  const bal = await rpc<{ value: { amount: string } } | null>("getTokenAccountBalance", [userAta.toBase58(), { commitment: "confirmed" }]).catch(() => null);
  if (bal && bal.value.amount === "0") {
    const close = await sendAndMeasure("openinfra", "sell", [...computeBudgetIxs({ unitLimit: 20_000, microLamportsPerUnit: cuPrice }), closeTokenAccountIx(userAta, payer)]);
    console.log(`token account closed (rent back): ${close.ok ? "OK" : close.error}`);
  } else if (bal) console.log(`token account still holds ${bal.value.amount} tokens; not closed`);
  shreds?.close();
}
blockhash.stop();

// ---------- report ----------
const row = (m: Measure) =>
  `${m.route.padEnd(9)} ${m.side.padEnd(4)} ${(m.ok ? "ok" : "FAIL").padEnd(4)} send ${String(m.sendMs ?? "-").padStart(4)}ms  shred ${String(m.shredMs ?? "-").padStart(5)}ms  processed ${String(m.processedMs ?? "-").padStart(5)}ms  confirmed ${String(m.confirmedMs ?? "-").padStart(5)}ms  slots +${m.landedSlot && m.sendSlot ? m.landedSlot - m.sendSlot : "-"}${m.error ? `  ${m.error}` : ""}`;
console.log("\n" + results.map(row).join("\n"));
if (LIVE) {
  const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : NaN);
  console.log("\nmedians per route (landed transactions):");
  for (const r of routeNames) {
    const ok = results.filter((m) => m.route === r && m.ok);
    console.log(`  ${r.padEnd(9)} landed ${ok.length}/${results.filter((m) => m.route === r).length}; shred ${med(ok.map((m) => m.shredMs!).filter((x) => x !== undefined))}ms, processed ${med(ok.map((m) => m.processedMs!))}ms, confirmed ${med(ok.map((m) => m.confirmedMs!))}ms, slots +${med(ok.map((m) => (m.landedSlot ?? 0) - (m.sendSlot ?? 0)))}`);
  }
  const end = BigInt(await conn.getBalance(payer, "confirmed"));
  console.log(`\nspent ${fmt(startBalance - end)} SOL in total (fees, tips, curve fees on the round trips)`);
  fs.mkdirSync("data", { recursive: true });
  const file = `data/route-test-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.writeFileSync(file, JSON.stringify({ wallet: payer.toBase58(), mint: mint.toBase58(), amount: String(amount), jitoTip: String(jitoTip), heliusTip: String(heliusTip), cuPrice, spent: String(startBalance - end), results }, null, 1));
  console.log(`report saved to ${file}`);
}
process.exit(0);
