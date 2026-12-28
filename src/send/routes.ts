// Ways to get a signed transaction to the leader. The same signed bytes may go to several routes at once: one
// signature lands at most once.
//   jito-bundle: Jito block engine sendBundle. Revert-protected: a bundle whose transaction fails never lands.
//   openinfra:   our RPC sendTransaction (skipPreflight, no RPC retries).
//   helius:      Helius Sender, SWQOS-only path (needs a Helius tip in the transaction, >= 5000 lamports).
// Keyless Jito and Helius allow 1 request per second per IP and region, so each route has its own limiter and a
// route that is still cooling down is skipped rather than queued (a late send is worthless).
import { config } from "../config.ts";

export type RouteName = string;
export type SendResult = { route: RouteName; ok: boolean; id?: string; error?: string; ms: number };
export type Route = {
  name: RouteName;
  revertProtected: boolean;
  minIntervalMs: number;
  send(txBase64: string): Promise<{ id?: string }>;
  /** A cheap request that keeps the HTTP connection open, so a send never pays a fresh TLS handshake. */
  warm?(): Promise<void>;
};

async function jsonRpc(url: string, method: string, params: unknown[], headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(4000),
  });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  if (body.error) throw new Error(`${body.error.code ?? ""} ${body.error.message ?? JSON.stringify(body.error)}`.trim());
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return body.result;
}

export function jitoBundleRoute(region = "frankfurt", opts: { authUuid?: string; baseUrl?: string } = {}): Route {
  if (opts.authUuid === undefined && !opts.baseUrl) opts = { ...opts, authUuid: config.jitoAuth };
  const url = opts.baseUrl ?? `https://${region}.mainnet.block-engine.jito.wtf/api/v1/bundles`;
  const headers: Record<string, string> = opts.authUuid ? { "x-jito-auth": opts.authUuid } : {};
  return {
    name: `jito-${region}`,
    revertProtected: true,
    minIntervalMs: opts.authUuid ? 0 : 1050,
    async send(tx) {
      return { id: await jsonRpc(url, "sendBundle", [[tx], { encoding: "base64" }], headers) };
    },
  };
}

/** Jito sendTransaction with bundleOnly=true: a revert-protected single-transaction bundle; the bundle id comes
 *  back in the x-bundle-id header. */
export function jitoTxRoute(region = "frankfurt", opts: { authUuid?: string; baseUrl?: string } = {}): Route {
  const url = `${opts.baseUrl ?? `https://${region}.mainnet.block-engine.jito.wtf/api/v1/transactions`}?bundleOnly=true`;
  const headers: Record<string, string> = opts.authUuid ? { "x-jito-auth": opts.authUuid } : {};
  return {
    name: `jitotx-${region}`,
    revertProtected: true,
    minIntervalMs: opts.authUuid ? 0 : 1050,
    async send(tx) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [tx, { encoding: "base64" }] }),
        signal: AbortSignal.timeout(4000),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string }; result?: string };
      if (body.error || !res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      return { id: res.headers.get("x-bundle-id") ?? body.result };
    },
  };
}

/** Jito's view of a bundle: Invalid / Pending / Failed / Landed (last 5 minutes), for diagnosing drops. */
export async function jitoBundleStatus(bundleId: string, region = "frankfurt"): Promise<string> {
  try {
    const res = await fetch(`https://${region}.mainnet.block-engine.jito.wtf/api/v1/getInflightBundleStatuses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getInflightBundleStatuses", params: [[bundleId]] }),
      signal: AbortSignal.timeout(4000),
    });
    const body = (await res.json()) as any;
    const v = body?.result?.value?.[0];
    return v ? `${v.status}${v.landed_slot ? ` @${v.landed_slot}` : ""}` : body?.error?.message ?? "unknown";
  } catch (e) {
    return `status query failed: ${(e as Error).message}`;
  }
}

export function openInfraRoute(opts: { url?: string; apiKey?: string } = {}): Route {
  const url = opts.url ?? config.rpcUrl;
  const key = opts.apiKey ?? config.apiKey;
  return {
    name: "openinfra",
    revertProtected: false,
    minIntervalMs: 0,
    async send(tx) {
      return { id: await jsonRpc(url, "sendTransaction", [tx, { encoding: "base64", skipPreflight: true, maxRetries: 0 }], key ? { "x-api-key": key } : {}) };
    },
    async warm() {
      await jsonRpc(url, "getHealth", [], key ? { "x-api-key": key } : {});
    },
  };
}

export function heliusSenderRoute(opts: { region?: string; apiKey?: string; baseUrl?: string } = {}): Route {
  if (opts.apiKey === undefined && !opts.baseUrl) opts = { ...opts, apiKey: config.heliusApiKey };
  const base = opts.baseUrl ?? `http://${opts.region ?? "fra"}-sender.helius-rpc.com/fast`;
  const url = `${base}?swqos_only=true${opts.apiKey ? `&api-key=${encodeURIComponent(opts.apiKey)}` : ""}`;
  return {
    name: `helius-${opts.region ?? "fra"}`,
    revertProtected: false,
    minIntervalMs: opts.apiKey ? 20 : 1050,
    async send(tx) {
      return { id: await jsonRpc(url, "sendTransaction", [tx, { encoding: "base64", skipPreflight: true, maxRetries: 0 }]) };
    },
    async warm() {
      // Helius documents /ping as the connection-warming call; it does not count toward the rate limit.
      const res = await fetch(base.replace(/\/fast$/, "/ping"), { signal: AbortSignal.timeout(3000) });
      await res.arrayBuffer();
    },
  };
}

export class Router {
  private readonly last = new Map<RouteName, number>();
  readonly routes: Route[];

  private warmTimer: NodeJS.Timeout | null = null;

  constructor(routes: Route[]) {
    this.routes = routes;
  }

  /** Pings every route that supports it now and then every `intervalMs` (idle keep-alive sockets close after ~4 s). */
  startWarm(intervalMs = 1500): void {
    const ping = () => {
      for (const r of this.routes) r.warm?.().catch(() => {});
    };
    ping();
    this.warmTimer = setInterval(ping, intervalMs);
    this.warmTimer.unref();
  }

  stopWarm(): void {
    if (this.warmTimer) clearInterval(this.warmTimer);
    this.warmTimer = null;
  }

  /** Sends to every allowed route in parallel. `revertProtectedOnly` limits a speculative send to routes where a
   *  failing transaction costs nothing. Routes still cooling down are skipped and reported as such. */
  async send(txBase64: string, opts: { revertProtectedOnly?: boolean } = {}): Promise<SendResult[]> {
    const now = Date.now();
    const jobs = this.routes.map(async (r): Promise<SendResult> => {
      if (opts.revertProtectedOnly && !r.revertProtected) return { route: r.name, ok: false, error: "skipped: not revert-protected", ms: 0 };
      const prev = this.last.get(r.name) ?? 0;
      if (now - prev < r.minIntervalMs) return { route: r.name, ok: false, error: "skipped: rate limit", ms: 0 };
      this.last.set(r.name, now);
      const t0 = performance.now();
      try {
        const { id } = await r.send(txBase64);
        return { route: r.name, ok: true, id, ms: Math.round(performance.now() - t0) };
      } catch (e) {
        return { route: r.name, ok: false, error: String((e as Error).message ?? e).slice(0, 200), ms: Math.round(performance.now() - t0) };
      }
    });
    return Promise.all(jobs);
  }
}
