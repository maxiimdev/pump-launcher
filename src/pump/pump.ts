// High-level pump.fun builders: create_v2 (Token-2022 mint), buy_exact_quote_in_v3 (spend an exact SOL amount)
// and sell_v3, plus the program accounts they read. Accounts come from the IDL resolver in idl.ts.
import { PublicKey, SystemProgram, TransactionInstruction, type Connection } from "@solana/web3.js";
import { buildInstruction, decodeAccount, PUMP_PROGRAM_ID } from "./idl.ts";

export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");

export function ata(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

/** Associated token program "create idempotent": a no-op when the account already exists. */
export function createAtaIdempotentIx(payer: PublicKey, owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint, tokenProgram), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export const pda = {
  global: () => PublicKey.findProgramAddressSync([Buffer.from("global")], PUMP_PROGRAM_ID)[0],
  bondingCurve: (mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM_ID)[0],
  feeConfig: () =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("fee_config"), PUMP_PROGRAM_ID.toBuffer()],
      new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ"),
    )[0],
};

// ---------- program accounts ----------

export type Global = {
  fee_basis_points: bigint;
  creator_fee_basis_points: bigint;
  buyback_basis_points: bigint;
  buyback_fee_recipients: PublicKey[];
  initial_virtual_token_reserves: bigint;
  initial_virtual_sol_reserves: bigint;
  initial_real_token_reserves: bigint;
  token_total_supply: bigint;
  create_v2_enabled: boolean;
};
export type BondingCurve = {
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  token_total_supply: bigint;
  complete: boolean;
  creator: PublicKey;
  is_mayhem_mode: boolean;
  is_cashback_coin: boolean;
  quote_mint: PublicKey;
  creator_fee_bps: bigint;
};
export type Fees = { lp_fee_bps: bigint; protocol_fee_bps: bigint; creator_fee_bps: bigint };
export type FeeConfig = {
  flat_fees: Fees;
  fee_tiers: { market_cap_lamports_threshold: bigint; fees: Fees }[];
  stable_fee_tiers: { market_cap_lamports_threshold: bigint; fees: Fees }[];
};

async function fetchDecoded<T>(conn: Connection, name: string, address: PublicKey): Promise<T | null> {
  const info = await conn.getAccountInfo(address, "processed");
  return info ? decodeAccount<T>(name, info.data) : null;
}
export const fetchGlobal = (conn: Connection) => fetchDecoded<Global>(conn, "Global", pda.global());
export const fetchFeeConfig = (conn: Connection) => fetchDecoded<FeeConfig>(conn, "FeeConfig", pda.feeConfig());
export const fetchBondingCurve = (conn: Connection, mint: PublicKey) => fetchDecoded<BondingCurve>(conn, "BondingCurve", pda.bondingCurve(mint));

/** Any configured buyback fee recipient (the program accepts each of them). */
export function pickBuybackRecipient(global: Global): PublicKey {
  const live = global.buyback_fee_recipients.filter((k) => !k.equals(PublicKey.default));
  if (!live.length) throw new Error("Global has no buyback fee recipients");
  return live[Math.floor(Math.random() * live.length)];
}

// ---------- instruction builders ----------

export type CreateParams = {
  mint: PublicKey;
  user: PublicKey;
  creator?: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  mayhem?: boolean;
  cashback?: boolean;
  /** 0 keeps the program default creator fee (what the pump.fun site sends). */
  creatorFeeBps?: bigint;
  holderReward?: boolean;
};

export function createV2Ix(p: CreateParams): TransactionInstruction {
  const mayhemSolVault = PublicKey.findProgramAddressSync(
    [Buffer.from("sol-vault")],
    new PublicKey("MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e"),
  )[0];
  return buildInstruction(
    "create_v2",
    {
      accounts: {
        mint: p.mint,
        user: p.user,
        mayhem_token_vault: ata(mayhemSolVault, p.mint, TOKEN_2022_PROGRAM_ID),
      },
    },
    {
      name: p.name,
      symbol: p.symbol,
      uri: p.uri,
      creator: p.creator ?? p.user,
      is_mayhem_mode: p.mayhem ?? false,
      is_cashback_enabled: p.cashback ?? false,
      creator_fee_bps: p.creatorFeeBps ?? 0n,
      is_holder_reward: p.holderReward ?? false,
    },
  );
}

type TradeAccounts = { mint: PublicKey; user: PublicKey; buybackFeeRecipient: PublicKey };

function v3Accounts(t: TradeAccounts): Record<string, PublicKey> {
  return {
    base_mint: t.mint,
    quote_mint: WSOL_MINT,
    base_token_program: TOKEN_2022_PROGRAM_ID,
    quote_token_program: TOKEN_PROGRAM_ID,
    user: t.user,
    associated_base_user: ata(t.user, t.mint, TOKEN_2022_PROGRAM_ID),
    associated_quote_user: ata(t.user, WSOL_MINT, TOKEN_PROGRAM_ID),
    buyback_fee_recipient: t.buybackFeeRecipient,
  };
}

/** Buy with exactly `spendLamports` of SOL; fails if fewer than `minTokensOut` tokens come back. */
export function buyExactSolInIx(t: TradeAccounts & { spendLamports: bigint; minTokensOut: bigint }): TransactionInstruction {
  return buildInstruction(
    "buy_exact_quote_in_v3",
    { accounts: v3Accounts(t) },
    { spendable_quote_in: t.spendLamports, min_tokens_out: t.minTokensOut, partial_fill: false },
  );
}

/** Sell `amount` raw tokens; fails if less than `minSolOut` lamports come back. */
export function sellIx(t: TradeAccounts & { amount: bigint; minSolOut: bigint }): TransactionInstruction {
  return buildInstruction("sell_v3", { accounts: v3Accounts(t) }, { amount: t.amount, min_sol_output: t.minSolOut });
}

// ---------- account housekeeping ----------

export const userVolumeAccumulator = (user: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("user_volume_accumulator"), user.toBuffer()], PUMP_PROGRAM_ID)[0];

/** Creates the per-wallet volume accumulator that v3 trades write to (once per wallet). */
export function initUserVolumeAccumulatorIx(payer: PublicKey, user: PublicKey = payer): TransactionInstruction {
  return buildInstruction("init_user_volume_accumulator", { accounts: { payer, user } }, {});
}

/** SPL / Token-2022 CloseAccount: an empty token account returns its rent to `destination`. */
export function closeTokenAccountIx(account: PublicKey, owner: PublicKey, destination: PublicKey = owner, tokenProgram = TOKEN_2022_PROGRAM_ID): TransactionInstruction {
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([9]),
  });
}

// ---------- creator fees ----------
// Every trade's creator fee (0.30% by default) accrues on the bonding curve; pump.fun's own crank sweeps it into the
// creator's vault (PDA "creator-vault" + creator) every few minutes, and create_v2 also leaves ~0.0009 SOL there.
// collect_creator_fee moves the vault balance above its rent minimum to the creator.

export const creatorVault = (creator: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("creator-vault"), creator.toBuffer()], PUMP_PROGRAM_ID)[0];

export function collectCreatorFeeIx(creator: PublicKey): TransactionInstruction {
  return buildInstruction("collect_creator_fee", { accounts: { creator } }, {});
}

/** Lamports collect_creator_fee would pay out now (vault balance above the rent-exempt minimum it keeps). */
export async function claimableCreatorFees(conn: Connection, creator: PublicKey): Promise<bigint> {
  const info = await conn.getAccountInfo(creatorVault(creator), "confirmed");
  if (!info) return 0n;
  const keep = BigInt(await conn.getMinimumBalanceForRentExemption(info.data.length));
  return BigInt(info.lamports) > keep ? BigInt(info.lamports) - keep : 0n;
}
