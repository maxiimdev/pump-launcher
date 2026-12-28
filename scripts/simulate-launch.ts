// Dry run on mainnet, no funds and no keys needed: simulates one transaction that creates a coin, buys it as the
// dev and sells everything back, then checks the program's TradeEvents against our quotes.
// Usage: node scripts/simulate-launch.ts [buySol=2] [payer=<funded address used only as fee payer in the simulation>]
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import fs from "node:fs";
import { rpc } from "../src/config.ts";
import { IDL, PUMP_PROGRAM_ID, decodeEvent } from "../src/pump/idl.ts";
import { fetchFeeConfig, fetchGlobal } from "../src/pump/pump.ts";
import { connection } from "../src/config.ts";
import { planLaunch, planSellAll, quoteSell, toTransaction } from "../src/launch.ts";

const buyLamports = BigInt(Math.round(Number(process.argv[2] ?? 2) * 1e9));
const conn = connection("processed");

async function fundedPayer(): Promise<PublicKey> {
  if (process.argv[3]) return new PublicKey(process.argv[3]);
  // Any system account with enough SOL works as the simulated fee payer; take traders from the fixtures.
  const lines = fs.readFileSync(new URL("../test/fixtures/trade-events.jsonl", import.meta.url), "utf8").trim().split("\n");
  for (const l of lines) {
    const user = new PublicKey(JSON.parse(l).event.user);
    const info = await conn.getAccountInfo(user);
    if (info && info.owner.equals(PublicKey.default) && BigInt(info.lamports) > buyLamports + 200_000_000n) return user;
  }
  throw new Error("no funded payer found; pass one as the 2nd argument");
}

const [global, feeConfig, payer] = await Promise.all([fetchGlobal(conn), fetchFeeConfig(conn), fundedPayer()]);
if (!global || !feeConfig) throw new Error("cannot read pump Global / FeeConfig");
const mint = Keypair.generate().publicKey;
const plan = planLaunch({ payer, mint, meta: { name: "Dry Run", symbol: "DRY", uri: "https://example.com/dry.json" }, buyLamports, global, feeConfig });
const sell = quoteSell(plan.curveAfter, plan.expectedTokens, plan.fees);
const sellIxs = planSellAll({ payer, mint, tokens: plan.expectedTokens, minSolOut: sell.netSol, global }).slice(1); // one compute budget is enough
const tx = toTransaction(payer, [...plan.instructions, ...sellIxs], PublicKey.default.toBase58());

const sim = await rpc("simulateTransaction", [
  Buffer.from(tx.serialize()).toString("base64"),
  { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed", innerInstructions: true },
]);
const v = sim.value;
console.log(`payer ${payer.toBase58()} (simulation only), mint ${mint.toBase58()}`);
console.log(`tx size ${tx.serialize().length} bytes, compute units ${v.unitsConsumed}`);
if (v.err) {
  console.log("SIMULATION FAILED:", JSON.stringify(v.err));
  console.log((v.logs ?? []).slice(-25).join("\n"));
  process.exit(1);
}

const TRADE = Buffer.from(IDL.events!.find((e) => e.name === "TradeEvent")!.discriminator).toString("hex");
const events = (v.innerInstructions ?? [])
  .flatMap((g: { instructions: { data?: string }[] }) => g.instructions)
  // The response is jsonParsed: known programs come back parsed, others (pump's event CPI) keep base58 data.
  .filter((ix: { data?: string }) => typeof ix.data === "string")
  .map((ix: { data: string }) => Buffer.from(bs58.decode(ix.data)))
  .filter((d: Buffer) => d.subarray(8, 16).toString("hex") === TRADE)
  .map((d: Buffer) => decodeEvent("TradeEvent", d));
const [buyEv, sellEv] = events as Record<string, any>[];
const fmt = (l: bigint) => (Number(l) / 1e9).toFixed(6);
const check = (label: string, ours: bigint, chain: bigint) => console.log(`${ours === chain ? "OK  " : "DIFF"} ${label}: ours ${ours}, program ${chain}`);
console.log(`\nbuy ${fmt(buyLamports)} SOL as dev:`);
check("tokens out", plan.expectedTokens, buyEv.token_amount);
check("SOL into curve + fees", plan.buyCost, buyEv.sol_amount + buyEv.fee + buyEv.creator_fee);
console.log(`  fees ${buyEv.fee_basis_points}+${buyEv.creator_fee_basis_points} bps, supply share ${(Number(plan.expectedTokens) / 1e13).toFixed(2)}%`);
console.log(`\nsell everything back in the same transaction:`);
check("SOL out of curve", sell.solOut, sellEv.sol_amount);
check("protocol fee", sell.protocolFee, sellEv.fee);
check("creator fee", sell.creatorFee, sellEv.creator_fee);
console.log(`  round trip: paid ${fmt(plan.buyCost)}, got back ${fmt(sell.netSol)}, loss ${fmt(plan.buyCost - sell.netSol)} SOL`);
console.log(`\nprogram ${PUMP_PROGRAM_ID.toBase58()} accepted create_v2 + buy_exact_quote_in_v3 + sell_v3`);
