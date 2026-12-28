// Launch a coin and sell it automatically: create_v2 with a ...pump vanity mint + the dev buy in one transaction,
// then watch the curve (our shreds for the earliest signal, RPC account reads as the authority) and sell everything
// the moment the target is met. Type "s" + Enter to sell now, "q" + Enter to leave without selling.
//
// Run on the server that receives the shreds (inside tmux, so a dropped ssh does not stop it):
//   LAUNCHER_KEYPAIR=keys/dev.json LAUNCHER_ENV_FILE=.openinfra.env \
//     node scripts/launch.ts --name "My Coin" --symbol MYC --uri https://... --buy 0.0001 --profit-pct 30
// Options:
//   --uri <metadata url>  | --image <file> [--description ..] [--twitter ..] [--telegram ..] [--website ..] (Pinata)
//   --buy <SOL>                 dev buy (required)
//   --profit-pct <n> / --profit-sol <n>   sell targets (either or both; the lower bar wins); none = manual only
//   --no-speculative            only sell on known curve math (default: also probe on trades of unknown size)
//   --probe-gap <SOL>           probe only while the target is at most this much buying away (default 5)
//   --max-probes <n>            (default 20)     --probe-cooldown <ms> between probes (default 1500)
//   --max-hold <seconds>        sell anyway after this long (default: hold)
//   --routes openinfra,helius   (default; add jito when it works)    --helius-tip / --jito-tip <lamports>
//   --cu-price / --sell-cu-price <microlamports per CU> (default 200000 / 1000000)
//   --creator-fee-bps <n>       raise the creator fee (up to Global.max_configurable_creator_fee_bps)
//   --no-claim                  do not collect creator fees at the end (default: collect)
//   --dry-run                   simulate the launch and stop      --yes   skip the confirmation prompt
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import bs58 from "bs58";
import { Keypair, PublicKey } from "@solana/web3.js";
import { connection, rpc } from "../src/config.ts";
import { loadKeypair } from "../src/wallet.ts";
import { TOKEN_2022_PROGRAM_ID, ata, claimableCreatorFees, closeTokenAccountIx, collectCreatorFeeIx, fetchFeeConfig, fetchGlobal, pda } from "../src/pump/pump.ts";
import { computeBudgetIxs, toTransaction } from "../src/launch.ts";
import { buildLaunch } from "../src/send/launch-send.ts";
import { BlockhashCache } from "../src/send/blockhash.ts";
import { Router, heliusSenderRoute, jitoBundleRoute, openInfraRoute, type Route } from "../src/send/routes.ts";
import { LiveExecutor } from "../src/send/executor.ts";
import { loadOurLookupTable } from "../src/send/alt.ts";
import { Engine, type Tracked } from "../src/engine.ts";
import { CurveForecast } from "../src/forecast.ts";
import { targetProceeds, type Targets } from "../src/strategy.ts";
import { startShredReceiver } from "../src/shred/receiver.ts";
import { pumpIntents, touchesAny } from "../src/shred/pump-tx.ts";
import { pollCurves } from "../src/feed/poll.ts";
import { uploadToPinata, validateMeta, type MetaInput } from "../src/meta.ts";

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const flag = (n: string) => argv.includes(`--${n}`);
const sol = (s: string) => BigInt(Math.round(Number(s) * 1e9));
const fmt = (l: bigint | number) => (Number(l) / 1e9).toFixed(6);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
if (!arg("buy")) throw new Error("--buy <SOL> is required");
const buyLamports = sol(arg("buy")!);
const meta: MetaInput = { name: arg("name", "")!, symbol: arg("symbol", "")!, description: arg("description"), twitter: arg("twitter"), telegram: arg("telegram"), website: arg("website") };
const uriArg = arg("uri");
const image = arg("image");
const targets: Targets = {
  ...(arg("profit-pct") ? { profitPct: Number(arg("profit-pct")) } : {}),
  ...(arg("profit-sol") ? { profitLamports: sol(arg("profit-sol")!) } : {}),
  includeOverhead: false,
};
const DRY = flag("dry-run");
const routeNames = arg("routes", "openinfra,helius")!.split(",");
const heliusTip = routeNames.includes("helius") ? BigInt(arg("helius-tip", "10000")!) : 0n;
const jitoTip = routeNames.includes("jito") ? BigInt(arg("jito-tip", "10000")!) : 0n;
const cuPrice = Number(arg("cu-price", "200000"));
const sellCuPrice = Number(arg("sell-cu-price", "1000000"));
const maxHold = Number(arg("max-hold", "0"));
validateMeta(meta, uriArg);
if (!uriArg && !image) throw new Error("pass --uri <metadata url> or --image <file> (uploaded to IPFS via Pinata)");

const ROUTES: Record<string, () => Route> = { openinfra: () => openInfraRoute(), helius: () => heliusSenderRoute({ region: "fra" }), jito: () => jitoBundleRoute("frankfurt") };
for (const r of routeNames) if (!ROUTES[r]) throw new Error(`unknown route ${r}`);
const router = new Router(routeNames.map((r) => ROUTES[r]()));

// ---------- setup ----------
const conn = connection("processed");
const payer = loadKeypair();
const [global, feeConfig, table, balance] = await Promise.all([fetchGlobal(conn), fetchFeeConfig(conn), loadOurLookupTable(), conn.getBalance(payer.publicKey, "processed")]);
if (!global || !feeConfig) throw new Error("cannot read pump Global / FeeConfig");
const blockhash = new BlockhashCache({ intervalMs: 1000 });
await blockhash.start();

function takeMintKey(): { kp: Keypair; file: string | null } {
  const given = arg("mint-key");
  const dir = "keys/mints";
  const file = given ?? (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith("pump.json") && !f.startsWith(".")).map((f) => path.join(dir, f))[0] : undefined);
  if (!file) throw new Error("no vanity mint key in keys/mints (grind some: node scripts/grind.ts 5)");
  return { kp: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))), file };
}
const mintKey = takeMintKey();
const mint = mintKey.kp.publicKey;
const curveAddr = pda.bondingCurve(mint);
// For sizing and the simulation a dry run uses a placeholder of typical IPFS length instead of uploading.
const placeholderUri = "https://ipfs.io/ipfs/bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
let uri = uriArg ?? placeholderUri;

// Without our lookup table a launch with a tip can exceed 1232 bytes; then it goes tipless through OpenInfra only.
let launchRouter = router;
let launchTips = { helius: heliusTip, jito: jitoTip };
const overPacketLimit = (error: unknown) => /bytes \(limit 1232\)/.test((error as Error).message);
const buildWith = (tips: { helius: bigint; jito: bigint }) =>
  buildLaunch({
    payer, mint: mintKey.kp, meta: { name: meta.name, symbol: meta.symbol, uri }, buyLamports, global, feeConfig, blockhash,
    lookupTables: table ? [table] : [], creatorFeeBps: arg("creator-fee-bps") ? BigInt(arg("creator-fee-bps")!) : undefined,
    jitoTipLamports: tips.jito, heliusTipLamports: tips.helius, computeUnitLimit: 300_000, microLamportsPerUnit: cuPrice,
  });
const build = () => {
  try {
    return buildWith(launchTips);
  } catch (e) {
    if (table || !overPacketLimit(e) || !routeNames.includes("openinfra") || (launchTips.helius === 0n && launchTips.jito === 0n)) throw e;
    launchTips = { helius: 0n, jito: 0n };
    launchRouter = new Router([ROUTES.openinfra()]);
    console.log("no lookup table and the launch is too big with a tip: sending the launch tipless via OpenInfra only (create the table to use all routes)");
    return buildWith(launchTips);
  }
};
let launch = build();
const goal = targetProceeds({ tokens: launch.plan.expectedTokens, buyCost: launch.plan.buyCost, overhead: 0n }, targets);
const rentEstimate = 6_400_000n; // mint, curve, curve token account, our token account (measured 2026-11-11)

console.log(`
wallet     ${payer.publicKey.toBase58()}  balance ${fmt(balance)} SOL
coin       ${meta.name} (${meta.symbol})  mint ${mint.toBase58()}
metadata   ${uriArg ?? (image ? `${image} -> Pinata (uploaded after confirmation)` : "")}
dev buy    ${fmt(buyLamports)} SOL -> ${launch.plan.expectedTokens} raw tokens (${(Number(launch.plan.expectedTokens) / 1e13).toFixed(3)}% of supply), cost ${fmt(launch.plan.buyCost)} with curve fees
targets    ${targets.profitPct !== undefined ? `+${targets.profitPct}% ` : ""}${targets.profitLamports !== undefined ? `+${fmt(targets.profitLamports)} SOL ` : ""}${goal === null ? "none: manual sell only" : `-> sell when proceeds >= ${fmt(goal)} SOL`}
speculative ${flag("no-speculative") ? "off" : `on (probe gap <= ${arg("probe-gap", "5")} SOL, max ${arg("max-probes", "20")} probes)`}
routes     launch: ${launchRouter.routes.map((r) => r.name).join(", ")}; sells: ${routeNames.join(", ")}  tips helius ${heliusTip} jito ${jitoTip} lamports; CU price launch ${cuPrice}, sell ${sellCuPrice}
tx size    ${launch.size} bytes${table ? " (with our lookup table)" : " (no lookup table)"}
cost       ~${fmt(buyLamports + rentEstimate + launchTips.helius + launchTips.jito + BigInt(Math.ceil((300_000 * cuPrice) / 1e6)) + 10_000n)} SOL now (rent ~${fmt(rentEstimate)}, of which ~0.0015 comes back when the token account is closed)`);

const sim = await rpc("simulateTransaction", [launch.base64, { encoding: "base64", sigVerify: true, commitment: "processed" }]);
if (sim.value.err) {
  console.log(`\nlaunch simulation FAILED: ${JSON.stringify(sim.value.err)}\n  ${(sim.value.logs ?? []).slice(-8).join("\n  ")}`);
  process.exit(1);
}
console.log(`simulation OK (${sim.value.unitsConsumed} CU)`);
if (DRY) {
  blockhash.stop();
  console.log("dry run: nothing sent");
  process.exit(0);
}
if (BigInt(balance) < buyLamports + rentEstimate + 20_000_000n) throw new Error(`balance ${fmt(balance)} SOL is too low (need buy + ~0.0064 rent + 0.02 headroom)`);

const rl = readline.createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
if (!flag("yes")) {
  process.stdout.write('\nType LAUNCH and Enter to send it for real: ');
  const answer = (await lines.next()).value?.trim();
  if (answer !== "LAUNCH") {
    console.log("cancelled");
    process.exit(0);
  }
}
if (!uriArg && image) {
  uri = await uploadToPinata(meta, image);
  console.log(`metadata uploaded: ${uri}`);
  launch = build();
}

// ---------- live pipeline ----------
const t0 = Date.now();
let sentAt = t0; // set again right before the launch goes out
const log: Record<string, unknown>[] = [];
const event = (e: Record<string, unknown>) => {
  const row = { t: Date.now() - t0, ...e };
  log.push(row);
  return row;
};
// Chain timeline (ms since the launch was sent, slots from our shreds).
const timeline: Record<string, { ms: number; slot?: number }> = {};
const mark = (k: string, slot?: number) => {
  if (!timeline[k]) timeline[k] = { ms: Date.now() - sentAt, ...(slot !== undefined ? { slot } : {}) };
};
const ourSigs = new Set<string>([launch.signature]);
const sellSigs = new Map<string, string>();
const executor = new LiveExecutor({
    payer, global, router, blockhash, lookupTables: table ? [table] : [], jitoTipLamports: jitoTip, heliusTipLamports: heliusTip,
    microLamportsPerUnit: sellCuPrice, computeUnitLimit: 120_000,
    log: (e) => {
      if (e.event === "sell_sending") {
        ourSigs.add(String(e.signature));
        sellSigs.set(String(e.signature), String(e.id));
        forecast.ignoreSignature(String(e.signature));
        mark(`${e.id}SellSent`);
        return;
      }
      console.log(`  [${((Date.now() - t0) / 1000).toFixed(2)}s] ${JSON.stringify(event(e), (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
    },
    onLateLand: (id, sig) => engine.markSold(id, sig),
  });
const engine = new Engine({ sellAll: (position, decision) => executor.sellAll(position, decision) });
const forecast = new CurveForecast(mint.toBase58(), launch.plan.fees, (u) => engine.update(u));
forecast.ignoreSignature(launch.signature);
const stats = { shredTrades: 0, unknownTouches: 0, firstTouchMs: 0 };

// The dev position is known exactly before the launch lands (create and buy are one atomic transaction), so it is
// tracked from the moment we send: an outside trade can show up in shreds before RPC confirms us.
const tracked: Tracked = engine.track({
  id: "dev", mint: mint.toBase58(), position: { tokens: launch.plan.expectedTokens, buyCost: launch.plan.buyCost, overhead: 0n }, targets, fees: launch.plan.fees,
  speculative: !flag("no-speculative") && targetProceeds({ tokens: launch.plan.expectedTokens, buyCost: launch.plan.buyCost, overhead: 0n }, targets) !== null,
  probeMaxGapLamports: sol(arg("probe-gap", "5")!), maxProbes: Number(arg("max-probes", "20")), probeCooldownMs: Number(arg("probe-cooldown", "1500")),
});
forecast.setAuthoritative(launch.plan.curveAfter, 0, "test");
// Keep sells signed and ready (manual sell = min out 0, and the target bar), and the route connections warm.
const readyMinOuts = [0n, ...(targetProceeds(tracked.position, targets) !== null ? [targetProceeds(tracked.position, targets)!] : [])];
const prepareSells = () => {
  if (tracked.status === "watching") executor.prepare(tracked, readyMinOuts);
};
prepareSells();
const prepTimer = setInterval(prepareSells, 1000);
router.startWarm(1500);

const sellNow = (why: string) => {
  for (const position of engine.tracked.values()) {
    if (position.status !== "watching") continue;
    console.log(`  -> ${why}: selling ${position.id}`);
    try {
      engine.manualSell(position.id);
    } catch (e) {
      console.log(`  cannot sell ${position.id} yet: ${(e as Error).message}`);
    }
  }
};

const shreds = await startShredReceiver({
  watch: [mint.toBuffer(), curveAddr.toBuffer()],
  onTx: (tx, at) => {
    const sig = bs58.encode(tx.signatures[0]);
    if (sig === launch.signature) {
      mark("createSeen", at.slot);
      return;
    }
    const seller = sellSigs.get(sig);
    if (seller) mark(`${seller}SellSeen`, at.slot);
    if (ourSigs.has(sig)) return;
    const ord = at.batchStart * 1_000_000 + at.entry * 1_000 + at.tx;
    const p = pumpIntents(tx);
    const mine = p?.intents.filter((i) => i.kind !== "create" && i.mint === mint.toBase58()) ?? [];
    const touches = mine.length > 0 || touchesAny(tx, [mint.toBuffer(), curveAddr.toBuffer()]);
    if (touches && !stats.firstTouchMs) {
      stats.firstTouchMs = at.completedAt - t0;
      mark("firstOutsideTrade", at.slot);
    }
    if (mine.length) {
      stats.shredTrades++;
      for (const it of mine) forecast.addShredTrade(it, { signature: sig, slot: at.slot, ord, receivedAt: at.completedAt });
    } else if (touches) {
      stats.unknownTouches++;
      forecast.addUnknownTouch({ signature: sig, slot: at.slot });
    }
  },
});
forecast.onUnknownTouch = () => engine.probe(mint.toBase58());
const poller = pollCurves({ mints: () => [mint.toBase58()], intervalMs: 400, onUpdate: (u) => forecast.setAuthoritative(u.state, u.slot, "rpc", { wholeSlot: true }) });

// ---------- send the launch ----------
sentAt = Date.now();
let landed: { slot: number; err: unknown } | null = null;
for (let attempt = 0; Date.now() - sentAt < 45_000 && !landed; attempt++) {
  if (attempt % 5 === 0) {
    // Same signed bytes every time: the launch can land at most once.
    const res = await launchRouter.send(launch.base64);
    console.log(`launch ${attempt === 0 ? "sent" : "re-sent"}: ${res.map((r) => `${r.route} ${r.ok ? "ok" : r.error}`).join(", ")}`);
    if (attempt === 0) {
      event({ event: "launch_sent", signature: launch.signature, routes: res });
      if (mintKey.file) {
        fs.mkdirSync("keys/mints-used", { recursive: true, mode: 0o700 });
        fs.renameSync(mintKey.file, path.join("keys/mints-used", path.basename(mintKey.file)));
      }
    }
  }
  await sleep(150);
  const st = (await rpc("getSignatureStatuses", [[launch.signature]])).value[0];
  if (st) landed = { slot: st.slot, err: st.err };
}
if (!landed) {
  console.log(`launch did not land in 45 s (blockhash expired). Nothing was bought. Signature ${launch.signature}`);
  shreds.close();
  poller.stop();
  process.exit(1);
}
if (landed.err) {
  console.log(`launch landed with an error ${JSON.stringify(landed.err)}: no coin was created. Signature ${launch.signature}`);
  process.exit(1);
}
mark("createProcessed", landed.slot);
event({ event: "launch_landed", slot: landed.slot, ms: Date.now() - sentAt });
console.log(`\nLAUNCHED in ${Date.now() - sentAt} ms, slot ${landed.slot}: https://pump.fun/coin/${mint.toBase58()}`);

const userAta = ata(payer.publicKey, mint, TOKEN_2022_PROGRAM_ID);
const bal = await rpc<{ value: { amount: string } }>("getTokenAccountBalance", [userAta.toBase58(), { commitment: "processed" }]);
const tokens = BigInt(bal.value.amount);
// A fast sell can finish before this check runs (balance 0 because we already sold): only adjust while watching.
if (tracked.status === "watching" && tokens !== tracked.position.tokens && tokens > 0n) {
  console.log(`token balance ${tokens} differs from the plan ${tracked.position.tokens}; using the balance`);
  tracked.position.tokens = tokens;
  prepareSells();
}

// ---------- watch ----------
let quit = false;
const soldAll = () => tracked.status === "sold";
engine.on((e) => {
  if (e.type === "sell") console.log(`  -> SELL ${e.tracked.id} (${e.source}) min_sol_out ${fmt(e.decision.minSolOut)}, predicted proceeds ${fmt(e.decision.netSol)}`);
  if (e.type === "sell_failed") console.log(`  -> ${e.tracked.id} sell did not go through: ${e.result.error}`);
  if (e.type === "sold") console.log(`  -> SOLD ${e.tracked.id} ${e.result.signature}`);
});
console.log('watching. Type "s" + Enter to sell now, "q" + Enter to leave the position open.\n');
void (async () => {
  for await (const line of { [Symbol.asyncIterator]: () => lines }) {
    const cmd = String(line).trim();
    if (cmd === "s") {
      sellNow("manual exit");
    } else if (cmd === "q") {
      console.log(`leaving the position open. Sell later with: node scripts/sell.ts --mint ${mint.toBase58()}`);
      quit = true;
    }
  }
})();

while (!quit && !soldAll()) {
  await sleep(1000);
  const d = tracked.decision;
  const secs = (Date.now() - sentAt) / 1000;
  if (d) {
    console.log(
      `t+${secs.toFixed(0)}s ${tracked.status.padEnd(8)} curve ${fmt(tracked.state!.virtualSol - 30_000_000_000n)} SOL in | sell now ${fmt(d.netSol)} SOL = ${d.profitPct >= 0 ? "+" : ""}${d.profitPct.toFixed(1)}% | shred trades ${stats.shredTrades}, routed ${stats.unknownTouches}, probes ${tracked.probes ?? 0}`,
    );
  }
  if (maxHold && secs > maxHold && tracked.status === "watching") {
    console.log(`max hold ${maxHold}s reached: selling`);
    engine.manualSell("dev");
  }
}

// ---------- wrap up ----------
clearInterval(prepTimer);
router.stopWarm();
poller.stop();
shreds.close();
async function closeSoldAccount(account: PublicKey, wallet: Keypair): Promise<void> {
  const left = await rpc<{ value: { amount: string } } | null>("getTokenAccountBalance", [account.toBase58(), { commitment: "confirmed" }]).catch(() => null);
  if (left && left.value.amount === "0") {
    const tx = toTransaction(wallet.publicKey, [...computeBudgetIxs({ unitLimit: 20_000, microLamportsPerUnit: 100_000 }), closeTokenAccountIx(account, wallet.publicKey)], blockhash.get().blockhash);
    tx.sign([wallet]);
    await router.send(Buffer.from(tx.serialize()).toString("base64"));
    console.log("token account close sent (rent comes back)");
  }
}
if (tracked.status === "sold") {
  await sleep(1500);
  await closeSoldAccount(userAta, payer);
}
// Creator fees: create_v2 leaves ~0.0009 SOL in our creator vault and every trade adds 0.30% (pump.fun sweeps the
// curve's share into the vault every few minutes). Collect what is there now unless --no-claim.
if (!flag("no-claim")) {
  const claimable = await claimableCreatorFees(conn, payer.publicKey).catch(() => 0n);
  if (claimable > 20_000n) {
    const tx = toTransaction(payer.publicKey, [...computeBudgetIxs({ unitLimit: 30_000, microLamportsPerUnit: 10_000 }), collectCreatorFeeIx(payer.publicKey)], blockhash.get().blockhash);
    tx.sign([payer]);
    const res = await new Router([ROUTES.openinfra()]).send(Buffer.from(tx.serialize()).toString("base64"));
    console.log(`creator fees: collecting ${fmt(claimable)} SOL (${res.map((r) => (r.ok ? "sent" : r.error)).join(", ")}); more arrives as pump.fun sweeps later trades, run scripts/claim-creator-fees.ts now and then`);
  }
}
blockhash.stop();
const end = await conn.getBalance(payer.publicKey, "confirmed");
const sell = tracked.sell;
console.log(`\nresult: ${tracked.status}; wallet ${fmt(balance)} -> ${fmt(end)} SOL (${end >= balance ? "+" : ""}${fmt(BigInt(end) - BigInt(balance))}), first outside trade seen ${stats.firstTouchMs ? `${stats.firstTouchMs - (sentAt - t0)} ms after send` : "never"}`);
const slotOf = (k: string) => timeline[k]?.slot;
console.log("\ntimeline (ms after the launch was sent; slot):");
for (const [k, v] of Object.entries(timeline).sort((a, b) => a[1].ms - b[1].ms)) {
  const base = slotOf("createSeen") ?? slotOf("createProcessed");
  console.log(`  ${k.padEnd(18)} ${String(v.ms).padStart(6)} ms  ${v.slot !== undefined ? `slot ${v.slot}${base !== undefined ? ` (create +${v.slot - base})` : ""}` : ""}`);
}
fs.mkdirSync("data", { recursive: true });
const file = `data/launch-${mint.toBase58()}.json`;
fs.writeFileSync(file, JSON.stringify({ mint: mint.toBase58(), meta, uri, buy: String(buyLamports), targets, launch: { signature: launch.signature, landed }, timeline, status: tracked.status, sell, stats, balanceBefore: balance, balanceAfter: end, log }, (_k, v) => (typeof v === "bigint" ? String(v) : v), 1));
console.log(`report: ${file}`);
process.exit(0);
