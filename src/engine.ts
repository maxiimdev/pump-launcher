// The auto-sell engine: holds the tracked positions, applies curve updates from any source (hub, RPC poll,
// shreds) in chain order, and hands a sell-all to the executor the first time a target is met. It never sells
// twice: a position goes watching -> selling -> sold (or back to watching if the sell failed).
import { decide, targetProceeds, type Decision, type Position, type Targets } from "./strategy.ts";
import { applyBuy, quoteBuyExactSol, quoteSell, type CurveState, type FeeRates } from "./pump/curve.ts";

/** Least SOL (within `max`) that other buyers must add before selling `position` returns `goal`; null if more. */
export function solToReachTarget(position: Position, state: CurveState, fees: FeeRates, goal: bigint, max: bigint): bigint | null {
  const proceeds = (inflow: bigint) => {
    if (inflow === 0n) return quoteSell(state, position.tokens, fees).netSol;
    const q = quoteBuyExactSol(state, inflow, fees);
    return quoteSell(applyBuy(state, q.solIn, q.tokensOut), position.tokens, fees).netSol;
  };
  if (proceeds(0n) >= goal) return 0n;
  if (proceeds(max) < goal) return null;
  let lo = 0n;
  let hi = max;
  while (hi - lo > 1_000_000n) {
    const mid = (lo + hi) / 2n;
    if (proceeds(mid) >= goal) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Virtual minus real token reserves on a standard curve (1073M - 793.1M tokens, 6 decimals). */
export const VIRTUAL_TOKEN_OFFSET = 279_900_000_000_000n;

export type CurveUpdate = {
  mint: string;
  state: CurveState;
  /** Chain position, used to drop updates older than one already applied. */
  slot: number;
  txIndex?: number;
  eventIndex?: number;
  source: "hub" | "rpc" | "shred" | "test";
  receivedAt: number;
};

export type Status = "watching" | "selling" | "sold" | "stopped";
export type SellSource = CurveUpdate["source"] | "manual";

export type Tracked = {
  id: string;
  mint: string;
  position: Position;
  targets: Targets;
  fees: FeeRates;
  status: Status;
  state?: CurveState;
  last?: { slot: number; txIndex: number; eventIndex: number };
  decision?: Decision;
  /** Fire a sell at the target price whenever a trade of unknown size touches the coin (see probe()). Only worth it
   *  with an executor whose failed sells cost nothing (Jito bundles do not land when the sell reverts). */
  speculative?: boolean;
  probes?: number;
  /** Probe only while the SOL that buyers would still have to add to reach the target is at most this (default:
   *  no limit). An unknown trade is rarely bigger than a few SOL, so a far-off target is not worth a probe. */
  probeMaxGapLamports?: bigint;
  /** Stop probing after this many speculative sells (each failed one costs its fees). */
  maxProbes?: number;
  /** Least time between two probes (default 1500 ms): a busy coin would otherwise trigger one per trade. */
  probeCooldownMs?: number;
  lastProbeAt?: number;
  sell?: { at: number; decision: Decision; result?: SellResult; source: SellSource };
};

export type SellResult = { ok: boolean; signature?: string; proceeds?: bigint; error?: string };
export interface Executor {
  sellAll(t: Tracked, d: Decision): Promise<SellResult>;
}

export type EngineEvent =
  | { type: "update"; tracked: Tracked; update: CurveUpdate }
  | { type: "sell"; tracked: Tracked; decision: Decision; source: SellSource }
  | { type: "sold"; tracked: Tracked; result: SellResult }
  | { type: "sell_failed"; tracked: Tracked; result: SellResult };

const newer = (a: { slot: number; txIndex: number; eventIndex: number }, u: CurveUpdate) =>
  u.slot !== a.slot ? u.slot > a.slot : (u.txIndex ?? 0) !== a.txIndex ? (u.txIndex ?? 0) > a.txIndex : (u.eventIndex ?? 0) > a.eventIndex;

export class Engine {
  readonly tracked = new Map<string, Tracked>();
  private readonly byMint = new Map<string, Set<string>>();
  private readonly listeners: ((e: EngineEvent) => void)[] = [];
  private readonly executor: Executor;

  constructor(executor: Executor) {
    this.executor = executor;
  }

  on(fn: (e: EngineEvent) => void): void {
    this.listeners.push(fn);
  }
  private emit(e: EngineEvent): void {
    for (const fn of this.listeners) fn(e);
  }

  track(t: Omit<Tracked, "status"> & { status?: Status }): Tracked {
    const tracked: Tracked = { status: "watching", ...t };
    this.tracked.set(tracked.id, tracked);
    if (!this.byMint.has(t.mint)) this.byMint.set(t.mint, new Set());
    this.byMint.get(t.mint)!.add(tracked.id);
    return tracked;
  }

  untrack(id: string): void {
    const t = this.tracked.get(id);
    if (!t) return;
    this.tracked.delete(id);
    this.byMint.get(t.mint)?.delete(id);
  }

  isTracked(mint: string): boolean {
    return (this.byMint.get(mint)?.size ?? 0) > 0;
  }

  setTargets(id: string, targets: Targets): void {
    const t = this.tracked.get(id);
    if (!t) throw new Error(`unknown position ${id}`);
    t.targets = targets;
    if (t.state) this.evaluate(t, "manual");
  }

  /** Applies a curve update to every position on its mint. Returns the positions that started selling. */
  update(u: CurveUpdate): Tracked[] {
    const ids = this.byMint.get(u.mint);
    if (!ids) return [];
    const started: Tracked[] = [];
    for (const id of ids) {
      const t = this.tracked.get(id)!;
      if (t.last && !newer(t.last, u)) continue;
      t.last = { slot: u.slot, txIndex: u.txIndex ?? 0, eventIndex: u.eventIndex ?? 0 };
      t.state = u.state;
      this.emit({ type: "update", tracked: t, update: u });
      if (this.evaluate(t, u.source)) started.push(t);
    }
    return started;
  }

  /**
   * A transaction of unknown size touched the coin (seen in shreds, e.g. a sniper buying through a router). Its effect
   * cannot be computed, so positions marked speculative send a sell whose min_sol_output is the target: it lands if
   * that trade lifted the price far enough and reverts otherwise.
   */
  probe(mint: string, source: SellSource = "shred"): Tracked[] {
    const fired: Tracked[] = [];
    for (const id of this.byMint.get(mint) ?? []) {
      const t = this.tracked.get(id)!;
      if (!t.speculative || t.status !== "watching" || !t.state) continue;
      const goal = targetProceeds(t.position, t.targets);
      if (goal === null) continue;
      if (t.maxProbes !== undefined && (t.probes ?? 0) >= t.maxProbes) continue;
      if (t.lastProbeAt !== undefined && Date.now() - t.lastProbeAt < (t.probeCooldownMs ?? 1500)) continue;
      if (t.probeMaxGapLamports !== undefined && solToReachTarget(t.position, t.state, t.fees, goal, t.probeMaxGapLamports) === null) continue;
      const d = decide(t.position, t.state, t.fees, t.targets);
      t.probes = (t.probes ?? 0) + 1;
      t.lastProbeAt = Date.now();
      this.startSell(t, { ...d, sell: true, minSolOut: goal }, source);
      fired.push(t);
    }
    return fired;
  }

  /** A sell sent earlier landed after the executor had given up on it (see LiveExecutor.onLateLand). */
  markSold(id: string, signature: string): void {
    const t = this.tracked.get(id);
    if (!t || t.status === "sold") return;
    t.status = "sold";
    const result = { ok: true, signature };
    if (t.sell) t.sell.result = result;
    this.emit({ type: "sold", tracked: t, result });
  }

  /** Sells now whatever the targets say (the panel's button). */
  manualSell(id: string): void {
    const t = this.tracked.get(id);
    if (!t || !t.state) throw new Error(`no curve state yet for ${id}`);
    if (t.status !== "watching") throw new Error(`position ${id} is ${t.status}`);
    const d = decide(t.position, t.state, t.fees, t.targets);
    // The button sells at any price: accept anything above zero.
    this.startSell(t, { ...d, sell: true, minSolOut: 0n }, "manual");
  }

  private evaluate(t: Tracked, source: SellSource): boolean {
    if (!t.state) return false;
    const d = decide(t.position, t.state, t.fees, t.targets);
    t.decision = d;
    if (t.status !== "watching" || !d.sell) return false;
    this.startSell(t, d, source);
    return true;
  }

  private startSell(t: Tracked, d: Decision, source: SellSource): void {
    t.status = "selling";
    t.sell = { at: Date.now(), decision: d, source };
    this.emit({ type: "sell", tracked: t, decision: d, source });
    this.executor.sellAll(t, d).then(
      (result) => this.finish(t, result),
      (err) => this.finish(t, { ok: false, error: String(err?.message ?? err) }),
    );
  }

  private finish(t: Tracked, result: SellResult): void {
    if (t.sell) t.sell.result = result;
    if (result.ok) {
      t.status = "sold";
      this.emit({ type: "sold", tracked: t, result });
    } else {
      // Back to watching: the next update that still meets the target sends a fresh sell.
      t.status = "watching";
      this.emit({ type: "sell_failed", tracked: t, result });
    }
  }
}

/** Records what it would have sold and returns at once. */
export class DryRunExecutor implements Executor {
  readonly sells: { id: string; decision: Decision; at: number }[] = [];
  async sellAll(t: Tracked, d: Decision): Promise<SellResult> {
    this.sells.push({ id: t.id, decision: d, at: Date.now() });
    return { ok: true, proceeds: d.netSol, signature: "dry-run" };
  }
}

/** Curve state from a hub trade (reserves after the trade). */
export function stateFromHub(t: { vQuote: number; vTok: number }, supply = 1_000_000_000_000_000n): CurveState {
  const virtualToken = BigInt(t.vTok);
  return { virtualSol: BigInt(t.vQuote), virtualToken, realToken: virtualToken - VIRTUAL_TOKEN_OFFSET, totalSupply: supply };
}
