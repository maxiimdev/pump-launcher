// Checks the IDL resolver, the encoder and the high-level builders against real mainnet transactions
// (test/fixtures/pump-txs.jsonl, collected from the pump program with getTransaction).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { IDL, PUMP_PROGRAM_ID, decodeInstructionData, encodeInstructionData, instruction, resolveAccounts } from "../src/pump/idl.ts";
import { createV2Ix, buyExactSolInIx, sellIx, pda } from "../src/pump/pump.ts";

type FixtureIx = { program: string; name: string | null; data: string; accounts: { pubkey: string; signer: boolean; writable: boolean }[] };
type Fixture = { target: string; signature: string; instructions: FixtureIx[] };
const fixtures: Fixture[] = fs
  .readFileSync(new URL("./fixtures/pump-txs.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));
const pumpIxs = fixtures.flatMap((f) =>
  f.instructions.filter((i) => i.program === PUMP_PROGRAM_ID.toBase58() && i.name).map((i) => ({ sig: f.signature, ix: i })),
);

test("fixtures cover the instructions the launcher uses", () => {
  const names = new Set(pumpIxs.map((p) => p.ix.name));
  for (const n of ["create_v2", "sell_v3", "buy_v3"]) assert.ok(names.has(n), `no fixture for ${n}`);
});

for (const { sig, ix } of pumpIxs) {
  const name = ix.name!;
  test(`resolver derives every PDA of ${name} (${sig.slice(0, 8)})`, () => {
    const def = instruction(name);
    // Give the resolver only what a caller must know (accounts without a fixed address or PDA, and PDAs whose
    // seeds read account data); everything else must come out of the seeds.
    const known: Record<string, PublicKey> = {};
    def.accounts.forEach((a, i) => {
      const needsData = a.pda?.seeds.some((s) => s.kind === "account" && s.path.includes("."));
      if ((!a.pda && !a.address) || needsData) known[a.name] = new PublicKey(ix.accounts[i].pubkey);
    });
    const metas = resolveAccounts(name, { accounts: known, args: decodeInstructionData(name, Buffer.from(ix.data, "hex")) });
    metas.forEach((m, i) => {
      assert.equal(m.pubkey.toBase58(), ix.accounts[i].pubkey, `${name} account ${def.accounts[i].name}`);
      if (m.isWritable) assert.ok(ix.accounts[i].writable, `${def.accounts[i].name} should be writable on chain`);
      if (m.isSigner) assert.ok(ix.accounts[i].signer, `${def.accounts[i].name} should sign`);
    });
  });

  test(`args of ${name} round-trip byte for byte (${sig.slice(0, 8)})`, () => {
    const data = Buffer.from(ix.data, "hex");
    assert.equal(encodeInstructionData(name, decodeInstructionData(name, data)).toString("hex"), data.toString("hex"));
  });
}

const WSOL = "So11111111111111111111111111111111111111112";
/** A fixture instruction by name; v3 trades are taken from SOL-quoted coins (account 2 is the quote mint). */
const byName = (n: string) => {
  const p = pumpIxs.find((x) => x.ix.name === n && (!n.endsWith("_v3") || x.ix.accounts[2].pubkey === WSOL));
  assert.ok(p, `no fixture for ${n}`);
  return p.ix;
};
const keysOf = (ix: { keys: { pubkey: PublicKey }[] }) => ix.keys.map((k) => k.pubkey.toBase58());
const fixtureKeys = (ix: FixtureIx, n = ix.accounts.length) => ix.accounts.slice(0, n).map((a) => a.pubkey);

test("createV2Ix rebuilds a real create_v2 exactly", () => {
  const real = byName("create_v2");
  const args = decodeInstructionData("create_v2", Buffer.from(real.data, "hex")) as Record<string, any>;
  const built = createV2Ix({
    mint: new PublicKey(real.accounts[0].pubkey),
    user: new PublicKey(real.accounts[5].pubkey),
    creator: args.creator,
    name: args.name,
    symbol: args.symbol,
    uri: args.uri,
    mayhem: args.is_mayhem_mode,
    cashback: args.is_cashback_enabled["0"],
    creatorFeeBps: args.creator_fee_bps["0"],
    holderReward: args.is_holder_reward["0"],
  });
  assert.deepEqual(keysOf(built), fixtureKeys(real, built.keys.length));
  assert.equal(built.data.toString("hex"), real.data);
});

test("sellIx rebuilds a real sell_v3 exactly", () => {
  const real = byName("sell_v3");
  const args = decodeInstructionData("sell_v3", Buffer.from(real.data, "hex")) as Record<string, any>;
  const built = sellIx({
    mint: new PublicKey(real.accounts[1].pubkey),
    user: new PublicKey(real.accounts[8].pubkey),
    buybackFeeRecipient: new PublicKey(real.accounts[13].pubkey),
    amount: args.amount,
    minSolOut: args.min_sol_output,
  });
  assert.deepEqual(keysOf(built), fixtureKeys(real, built.keys.length));
  assert.equal(built.data.toString("hex"), real.data);
});

test("buyExactSolInIx rebuilds a real buy_exact_quote_in_v3 exactly", () => {
  const real = byName("buy_exact_quote_in_v3");
  const args = decodeInstructionData("buy_exact_quote_in_v3", Buffer.from(real.data, "hex")) as Record<string, any>;
  const built = buyExactSolInIx({
    mint: new PublicKey(real.accounts[1].pubkey),
    user: new PublicKey(real.accounts[8].pubkey),
    buybackFeeRecipient: new PublicKey(real.accounts[13].pubkey),
    spendLamports: args.spendable_quote_in,
    minTokensOut: args.min_tokens_out,
  });
  assert.deepEqual(keysOf(built), fixtureKeys(real, built.keys.length));
  // The site may leave partial_fill off; compare the shared prefix of the data.
  assert.equal(built.data.toString("hex").slice(0, real.data.length), real.data.slice(0, built.data.length * 2));
});

test("buyExactSolInIx uses the same accounts as a real buy_v3", () => {
  const real = byName("buy_v3");
  assert.deepEqual(
    instruction("buy_exact_quote_in_v3").accounts.map((a) => a.name),
    instruction("buy_v3").accounts.map((a) => a.name),
  );
  const built = buyExactSolInIx({
    mint: new PublicKey(real.accounts[1].pubkey),
    user: new PublicKey(real.accounts[8].pubkey),
    buybackFeeRecipient: new PublicKey(real.accounts[13].pubkey),
    spendLamports: 1_000_000n,
    minTokensOut: 1n,
  });
  assert.deepEqual(keysOf(built), fixtureKeys(real, built.keys.length));
});

test("helper PDAs match the resolver", () => {
  const sell = byName("sell_v3");
  assert.equal(pda.global().toBase58(), sell.accounts[0].pubkey);
  assert.equal(pda.bondingCurve(new PublicKey(sell.accounts[1].pubkey)).toBase58(), sell.accounts[5].pubkey);
  assert.equal(pda.feeConfig().toBase58(), sell.accounts[12].pubkey);
  assert.equal(IDL.address, PUMP_PROGRAM_ID.toBase58());
});

test("collectCreatorFeeIx pays the creator from its vault PDA", async () => {
  const { collectCreatorFeeIx, creatorVault } = await import("../src/pump/pump.ts");
  const creator = new PublicKey("GzrZuKAUTA3By7UZCYzRaqgmGwx3N1wGHN9nKwNeDPGu");
  const ix = collectCreatorFeeIx(creator);
  assert.equal(ix.data.toString("hex"), "1416567bc61cdb84");
  assert.deepEqual(ix.keys.map((k) => k.pubkey.toBase58()).slice(0, 2), [creator.toBase58(), creatorVault(creator).toBase58()]);
  assert.equal(creatorVault(creator).toBase58(), "BYaoK4MMBHfD9TzEHXYL9HAZktVBxPjwrZ5f7A1L8Yg5", "vault seen on chain for this creator");
  assert.ok(ix.keys[0].isWritable && ix.keys[1].isWritable);
});
