// Keeps a recent blockhash in memory so building a transaction never waits on RPC.
import { rpc } from "../config.ts";

export type Blockhash = { blockhash: string; lastValidBlockHeight: number; fetchedAt: number };

export class BlockhashCache {
  current: Blockhash | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly intervalMs: number;
  private readonly fetcher: () => Promise<Blockhash>;
  lastError = "";

  constructor(opts: { intervalMs?: number; fetcher?: () => Promise<Blockhash> } = {}) {
    this.intervalMs = opts.intervalMs ?? 1500;
    this.fetcher =
      opts.fetcher ??
      (async () => {
        const r = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
        return { ...r.value, fetchedAt: Date.now() };
      });
  }

  async start(): Promise<void> {
    await this.refresh();
    const loop = async () => {
      await this.refresh();
      this.timer = setTimeout(loop, this.intervalMs);
    };
    this.timer = setTimeout(loop, this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  async refresh(): Promise<void> {
    try {
      this.current = await this.fetcher();
      this.lastError = "";
    } catch (e) {
      this.lastError = String((e as Error).message ?? e);
    }
  }

  /** A blockhash younger than `maxAgeMs`; throws rather than sign with a stale one. */
  get(maxAgeMs = 30_000): Blockhash {
    if (!this.current || Date.now() - this.current.fetchedAt > maxAgeMs) throw new Error(`no fresh blockhash (${this.lastError || "not fetched"})`);
    return this.current;
  }
}
