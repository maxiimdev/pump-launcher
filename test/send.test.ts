import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import { Router, heliusSenderRoute, jitoBundleRoute, openInfraRoute } from "../src/send/routes.ts";
import { LiveExecutor, type SigStatus } from "../src/send/executor.ts";
import { BlockhashCache } from "../src/send/blockhash.ts";
import { HELIUS_TIP_ACCOUNTS, JITO_TIP_ACCOUNTS, tipIx } from "../src/send/tips.ts";
import { staticAddresses } from "../src/launch.ts";
import type { Global } from "../src/pump/pump.ts";
import type { Tracked } from "../src/engine.ts";
import type { Decision } from "../src/strategy.ts";

type Hit = { url: string; headers: http.IncomingHttpHeaders; body: any };

async function mockServer(respond: (h: Hit) => unknown = () => ({ jsonrpc: "2.0", id: 1, result: "ok-id" })) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const hit = { url: req.url!, headers: req.headers, body: JSON.parse(data) };
      hits.push(hit);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(respond(hit)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { hits, base: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

const global = {
  buyback_fee_recipients: Array.from({ length: 8 }, () => Keypair.generate().publicKey),
} as unknown as Global;

async function makeExecutor(base: string, statuses: (s: string[]) => Promise<SigStatus[]>, extra: Partial<ConstructorParameters<typeof LiveExecutor>[0]> = {}) {
  const payer = Keypair.generate();
  const blockhash = new BlockhashCache({ fetcher: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1, fetchedAt: Date.now() }) });
  const router = new Router([
    jitoBundleRoute("test", { baseUrl: `${base}/jito` }),
    openInfraRoute({ url: `${base}/rpc`, apiKey: "k" }),
    heliusSenderRoute({ baseUrl: `${base}/helius`, apiKey: "h" }),
  ]);
  await blockhash.refresh();
  const ex = new LiveExecutor({ payer, global, router, blockhash, jitoTipLamports: 100_000n, heliusTipLamports: 10_000n, decideWindowMs: 200, pollMs: 20, trackForMs: 1000, statuses, ...extra });
  return { ex, payer, blockhash };
}

const tracked = (mint = Keypair.generate().publicKey.toBase58()): Tracked =>
  ({ id: "dev", mint, position: { tokens: 1_000_000n, buyCost: 1n, overhead: 0n }, targets: {}, fees: { protocolBps: 95n, creatorBps: 30n }, status: "selling" }) as Tracked;
const decision = (netSol: bigint, minSolOut: bigint): Decision => ({ sell: true, netSol, cost: 1n, profit: 0n, profitPct: 0, minSolOut });

function decodeTx(b64: string) {
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
  const keys = tx.message.staticAccountKeys;
  const ixs = tx.message.compiledInstructions.map((ix) => ({ program: keys[ix.programIdIndex], accounts: ix.accountKeyIndexes.map((i) => keys[i]) }));
  return { tx, keys, ixs };
}

test("routes send the documented request formats", async () => {
  const m = await mockServer();
  const router = new Router([
    jitoBundleRoute("x", { baseUrl: `${m.base}/jito` }),
    openInfraRoute({ url: `${m.base}/rpc`, apiKey: "secret" }),
    heliusSenderRoute({ baseUrl: `${m.base}/helius` }),
  ]);
  const res = await router.send("AAAA");
  m.close();
  assert.ok(res.every((r) => r.ok), JSON.stringify(res));
  const jito = m.hits.find((h) => h.url.startsWith("/jito"))!;
  assert.equal(jito.body.method, "sendBundle");
  assert.deepEqual(jito.body.params, [["AAAA"], { encoding: "base64" }]);
  const rpcHit = m.hits.find((h) => h.url.startsWith("/rpc"))!;
  assert.equal(rpcHit.body.method, "sendTransaction");
  assert.deepEqual(rpcHit.body.params, ["AAAA", { encoding: "base64", skipPreflight: true, maxRetries: 0 }]);
  assert.equal(rpcHit.headers["x-api-key"], "secret");
  const helius = m.hits.find((h) => h.url.startsWith("/helius"))!;
  assert.equal(helius.url, "/helius?swqos_only=true");
});

test("revert-protected sends skip the other routes, and keyless routes respect 1 request per second", async () => {
  const m = await mockServer();
  const router = new Router([jitoBundleRoute("x", { baseUrl: `${m.base}/jito` }), openInfraRoute({ url: `${m.base}/rpc`, apiKey: "k" })]);
  const first = await router.send("AAAA", { revertProtectedOnly: true });
  const second = await router.send("BBBB", { revertProtectedOnly: true });
  m.close();
  assert.deepEqual(first.map((r) => [r.route, r.ok]), [["jito-x", true], ["openinfra", false]]);
  assert.match(second[0].error!, /rate limit/);
  assert.equal(m.hits.length, 1);
});

test("in revert-protected mode a speculative sell goes to Jito only, with the Jito tip last and no Helius tip", async () => {
  const m = await mockServer();
  const { ex, payer } = await makeExecutor(m.base, async () => [{ err: null }], { speculativeMode: "revert-protected" });
  const r = await ex.sellAll(tracked(), decision(900n, 1_000n));
  m.close();
  assert.equal(r.ok, true);
  assert.deepEqual(m.hits.map((h) => h.url.split("?")[0]), ["/jito"]);
  const { tx, ixs } = decodeTx(m.hits[0].body.params[0][0]);
  const last = ixs[ixs.length - 1];
  assert.ok(last.program.equals(SystemProgram.programId));
  assert.ok(JITO_TIP_ACCOUNTS.some((k) => k.equals(last.accounts[1])));
  assert.ok(!ixs.some((ix) => ix.accounts.some((a) => HELIUS_TIP_ACCOUNTS.some((h) => h.equals(a)))));
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), payer.publicKey.toBuffer()]);
  const key = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  assert.ok(crypto.verify(null, Buffer.from(tx.message.serialize()), key, Buffer.from(tx.signatures[0])), "signed by the dev key");
});

test("a confirmed sell goes everywhere with both tips", async () => {
  const m = await mockServer();
  const { ex } = await makeExecutor(m.base, async () => [{ err: null }]);
  await ex.sellAll(tracked(), decision(1_200n, 1_000n));
  m.close();
  assert.deepEqual(m.hits.map((h) => h.url.split("?")[0]).sort(), ["/helius", "/jito", "/rpc"]);
  const { ixs } = decodeTx(m.hits.find((h) => h.url.startsWith("/rpc"))!.body.params[0]);
  assert.ok(ixs.some((ix) => ix.accounts.some((a) => HELIUS_TIP_ACCOUNTS.some((h) => h.equals(a)))));
  // the same signed bytes on every route
  const sent = new Set(m.hits.map((h) => (h.url.startsWith("/jito") ? h.body.params[0][0] : h.body.params[0])));
  assert.equal(sent.size, 1);
});

test("a sell that lands with an error is reported as failed", async () => {
  const m = await mockServer();
  const { ex } = await makeExecutor(m.base, async () => [{ err: { InstructionError: [2, { Custom: 6003 }] } }]);
  const r = await ex.sellAll(tracked(), decision(1_200n, 1_000n));
  m.close();
  assert.equal(r.ok, false);
  assert.match(r.error!, /6003/);
});

test("a sell that lands after the decision window is reported through onLateLand", async () => {
  const m = await mockServer();
  let calls = 0;
  let late: string | null = null;
  const { ex } = await makeExecutor(m.base, async () => (++calls > 15 ? [{ err: null }] : [null]), { onLateLand: (_id, sig) => (late = sig) });
  const r = await ex.sellAll(tracked(), decision(900n, 1_000n));
  assert.equal(r.ok, false);
  assert.match(r.error!, /not landed/);
  await new Promise((res) => setTimeout(res, 600));
  m.close();
  assert.equal(late, r.signature);
});

test("tip accounts never go into our lookup table", () => {
  const addrs = staticAddresses(global).map((k) => k.toBase58());
  for (const k of [...JITO_TIP_ACCOUNTS, ...HELIUS_TIP_ACCOUNTS]) assert.ok(!addrs.includes(k.toBase58()));
});

test("tips below the service minimum are refused", () => {
  const p = Keypair.generate().publicKey;
  assert.throws(() => tipIx(p, "jito", 999n));
  assert.throws(() => tipIx(p, "helius", 4_999n));
  assert.ok(tipIx(p, "jito", 1_000n));
  void PublicKey;
});

test("the launch transaction is signed by the dev wallet and the mint key, with both tips", async () => {
  const { buildLaunch } = await import("../src/send/launch-send.ts");
  const payer = Keypair.generate();
  const mint = Keypair.generate();
  const blockhash = new BlockhashCache({ fetcher: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1, fetchedAt: Date.now() }) });
  await blockhash.refresh();
  const g = {
    ...global,
    initial_virtual_sol_reserves: 30_000_000_000n,
    initial_virtual_token_reserves: 1_073_000_000_000_000n,
    initial_real_token_reserves: 793_100_000_000_000n,
    token_total_supply: 1_000_000_000_000_000n,
  } as unknown as Global;
  const fees = { protocol_fee_bps: 95n, creator_fee_bps: 30n, lp_fee_bps: 0n };
  const built = buildLaunch({
    payer, mint, meta: { name: "Test", symbol: "TST", uri: "https://example.com/t.json" }, buyLamports: 2_000_000_000n, global: g,
    feeConfig: { flat_fees: fees, fee_tiers: [], stable_fee_tiers: [] }, blockhash, jitoTipLamports: 100_000n, heliusTipLamports: 10_000n,
    lookupTables: [new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: staticAddresses(g) } })],
  });
  const { tx, keys, ixs } = decodeTx(built.base64);
  assert.equal(tx.message.header.numRequiredSignatures, 2);
  assert.ok(keys[0].equals(payer.publicKey) && keys[1].equals(mint.publicKey));
  assert.ok(JITO_TIP_ACCOUNTS.some((k) => k.equals(ixs[ixs.length - 1].accounts[1])), "Jito tip last");
  assert.ok(HELIUS_TIP_ACCOUNTS.some((k) => k.equals(ixs[ixs.length - 2].accounts[1])), "Helius tip before it");
  assert.equal(built.plan.expectedTokens, 66_285_714_223_523n, "same as the mainnet simulation");
  assert.ok(built.size <= 1232);
  assert.ok(tx.message.addressTableLookups.length === 1, "uses the table");
});

test("by default a speculative sell uses every route (a revert costs only fees)", async () => {
  const m = await mockServer();
  const { ex } = await makeExecutor(m.base, async () => [{ err: null }]);
  await ex.sellAll(tracked(), decision(900n, 1_000n));
  m.close();
  assert.deepEqual(m.hits.map((h) => h.url.split("?")[0]).sort(), ["/helius", "/jito", "/rpc"]);
});

test("prepared sells go out pre-signed, once each, and every build has its own signature", async () => {
  const m = await mockServer();
  const logs: Record<string, unknown>[] = [];
  const { ex } = await makeExecutor(m.base, async () => [{ err: { InstructionError: [1, { Custom: 6003 }] } }], { log: (e) => logs.push(e) });
  const t = tracked();
  ex.prepare(t, [0n, 1_000n]);
  const a = ex.buildSell(t, { minSolOut: 1_000n }, false);
  const b = ex.buildSell(t, { minSolOut: 1_000n }, false);
  assert.notEqual(a.signature, b.signature, "same inputs, different signatures (CU price nonce)");
  await ex.sellAll(t, decision(1_200n, 1_000n));
  await ex.sellAll(t, decision(1_200n, 1_000n));
  m.close();
  const sending = logs.filter((l) => l.event === "sell_sending");
  assert.equal(sending[0].prebuilt, true, "first sell used the prepared transaction");
  assert.ok((sending[0].readyMs as number) < 5, `ready in ${sending[0].readyMs} ms`);
  assert.equal(sending[1].prebuilt, false, "the prepared one is used once; the retry is built fresh");
  assert.notEqual(sending[0].signature, sending[1].signature);
});

test("routes keep their connections warm", async () => {
  const m = await mockServer();
  const router = new Router([openInfraRoute({ url: `${m.base}/rpc`, apiKey: "k" })]);
  router.startWarm(50);
  await new Promise((r) => setTimeout(r, 130));
  router.stopWarm();
  m.close();
  const pings = m.hits.filter((h) => h.body.method === "getHealth");
  assert.ok(pings.length >= 2, `${pings.length} warm pings`);
});
