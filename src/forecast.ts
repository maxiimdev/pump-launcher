// Predicted curve state for one coin: the last authoritative state (our launch plan, a confirmed hub trade, an RPC
// account read) plus the trades seen in shreds that it does not include yet, applied in chain order with the exact
// curve math. A trade whose own limits would make it fail (slippage) is left out. The engine acts on the prediction;
// our sell's min_sol_output keeps a wrong prediction from selling below target.
import { applyBuy, applySell, quoteBuyExactSol, quoteBuyTokens, quoteSell, type CurveState, type FeeRates } from "./pump/curve.ts";
import type { PumpIntent } from "./shred/pump-tx.ts";
import type { CurveUpdate } from "./engine.ts";

type Pending = { signature: string; slot: number; ord: number; intent: Exclude<PumpIntent, { kind: "create" }>; receivedAt: number };

export type ForecastResult = { state: CurveState; applied: number; skippedAsFailing: number };

export function applyIntents(base: CurveState, intents: Pending["intent"][], fees: FeeRates): ForecastResult {
  let state = base;
  let applied = 0;
  let skippedAsFailing = 0;
  for (const it of intents) {
    if (it.kind === "buy_exact_sol") {
      const q = quoteBuyExactSol(state, it.spend, fees);
      if (q.tokensOut === 0n || q.tokensOut < it.minTokensOut) {
        skippedAsFailing++;
        continue;
      }
      state = applyBuy(state, q.solIn, q.tokensOut);
    } else if (it.kind === "buy_tokens") {
      const q = quoteBuyTokens(state, it.tokens, fees);
      if (q.totalCost > it.maxSolCost) {
        skippedAsFailing++;
        continue;
      }
      state = applyBuy(state, q.solIn, q.tokensOut);
    } else {
      const q = quoteSell(state, it.tokens, fees);
      if (q.netSol < it.minSolOut) {
        skippedAsFailing++;
        continue;
      }
      state = applySell(state, q.solOut, it.tokens);
    }
    applied++;
  }
  return { state, applied, skippedAsFailing };
}

export class CurveForecast {
  readonly mint: string;
  fees: FeeRates;
  private base: { state: CurveState; slot: number } | null = null;
  private pending: Pending[] = [];
  private seq = 0;
  private readonly ignore = new Set<string>();
  private readonly emit: (u: CurveUpdate) => void;
  last?: ForecastResult;

  constructor(mint: string, fees: FeeRates, emit: (u: CurveUpdate) => void) {
    this.mint = mint;
    this.fees = fees;
    this.emit = emit;
  }

  /** Signatures already part of the base (our own launch transaction). */
  ignoreSignature(sig: string): void {
    this.ignore.add(sig);
    this.pending = this.pending.filter((p) => p.signature !== sig);
  }

  /** A state that includes everything up to `signature` (a trade event) or the whole of `slot` (an account read). */
  setAuthoritative(state: CurveState, slot: number, source: CurveUpdate["source"], opts: { signature?: string; wholeSlot?: boolean } = {}): void {
    this.base = { state, slot };
    // Trade events of a slot arrive in block order, so pending trades of earlier slots, and the one this event
    // reports, are covered; an account read covers its whole slot.
    this.pending = this.pending.filter((p) => p.signature !== opts.signature && (opts.wholeSlot ? p.slot > slot : p.slot >= slot));
    this.recompute(source, slot);
  }

  /** A trade seen in shreds. `ord` orders trades inside a slot (batch start, entry, transaction). */
  addShredTrade(intent: PumpIntent, at: { signature: string; slot: number; ord: number; receivedAt: number }): void {
    if (intent.kind === "create" || intent.mint !== this.mint || this.ignore.has(at.signature)) return;
    if (this.base && at.slot < this.base.slot) return; // already covered
    if (this.pending.some((p) => p.signature === at.signature && p.ord === at.ord)) return;
    this.pending.push({ signature: at.signature, slot: at.slot, ord: at.ord, intent, receivedAt: at.receivedAt });
    this.pending.sort((a, b) => a.slot - b.slot || a.ord - b.ord);
    this.recompute("shred", at.slot);
  }

  /** A trade touched the coin but its amounts are unknown (routed through another program). */
  onUnknownTouch?: (at: { signature: string; slot: number }) => void;
  addUnknownTouch(at: { signature: string; slot: number }): void {
    if (this.ignore.has(at.signature)) return;
    this.onUnknownTouch?.(at);
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  private recompute(source: CurveUpdate["source"], slot: number): void {
    if (!this.base) return;
    const r = applyIntents(this.base.state, this.pending.map((p) => p.intent), this.fees);
    this.last = r;
    // A fresh sequence number on every recompute: the newest prediction always supersedes the previous one.
    this.emit({ mint: this.mint, state: r.state, slot: 0, txIndex: ++this.seq, source, receivedAt: Date.now() });
    void slot;
  }
}
