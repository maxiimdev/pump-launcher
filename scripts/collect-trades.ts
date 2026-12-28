// Collects recent SOL-quoted pump v3 trades with their TradeEvent, for calibrating the curve and fee math.
// Usage: node scripts/collect-trades.ts [count=30] > test/fixtures/trade-events.jsonl
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { rpc } from "../src/config.ts";
import { PUMP_PROGRAM_ID, IDL, decodeEvent, decodeInstructionData } from "../src/pump/idl.ts";

const want = Number(process.argv[2] ?? 30);
const PUMP = PUMP_PROGRAM_ID.toBase58();
const WSOL = "So11111111111111111111111111111111111111112";
const NAMES = new Map(IDL.instructions.map((i) => [Buffer.from(i.discriminator).toString("hex"), i.name]));
const TRADE = Buffer.from(IDL.events!.find((e) => e.name === "TradeEvent")!.discriminator).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const counts: Record<string, number> = {};

let got = 0;
let before: string | undefined;
while (got < want) {
  const sigs = await rpc<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [PUMP, { limit: 500, before }]);
  before = sigs.at(-1)?.signature;
  for (const s of sigs) {
    if (got >= want) break;
    if (s.err) continue;
    await sleep(150);
    const tx = await rpc("getTransaction", [s.signature, { maxSupportedTransactionVersion: 1, encoding: "json" }]);
    if (!tx || tx.meta.err) continue;
    const m = tx.transaction.message;
    const keys: string[] = [...m.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
    for (const [i, ix] of m.instructions.entries()) {
      if (keys[ix.programIdIndex] !== PUMP) continue;
      const data = Buffer.from(bs58.decode(ix.data));
      const name = NAMES.get(data.subarray(0, 8).toString("hex"));
      if (!name || !["buy_exact_quote_in_v3", "buy_v3", "sell_v3"].includes(name)) continue;
      if (keys[ix.accounts[2]] !== WSOL) continue;
      if ((counts[name] ?? 0) >= Math.ceil(want / 3)) continue;
      const inner = tx.meta.innerInstructions?.find((x: { index: number }) => x.index === i)?.instructions ?? [];
      const ev = inner.map((x: { data: string }) => Buffer.from(bs58.decode(x.data))).find((d: Buffer) => d.subarray(8, 16).toString("hex") === TRADE);
      if (!ev) continue;
      const out = { signature: s.signature, slot: tx.slot, name, args: decodeInstructionData(name, data), event: decodeEvent("TradeEvent", ev) };
      console.log(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof PublicKey ? v.toBase58() : v)));
      counts[name] = (counts[name] ?? 0) + 1;
      got++;
    }
  }
}
console.error("collected", counts);
