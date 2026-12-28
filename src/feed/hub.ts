// Client for the LORE stream hub (a local service on 127.0.0.1:8792; from another machine through
// `ssh -N -L 18792:127.0.0.1:8792 <server>`). JSON lines over TCP: we send {name, topics, boot, since} once,
// the hub answers {"t":"hello"} and then one line per event; after a reconnect it replays what we missed.
// The hub reads Yellowstone at CONFIRMED commitment, so its events trail processed by roughly a slot or two.
import net from "node:net";

/** A pump.fun curve trade as the hub publishes it (topic lp_trade, pad "pump"). Reserves are after the trade. */
export type HubTrade = {
  mint: string;
  isBuy: boolean;
  /** Lamports that entered or left the curve, fees excluded. */
  quoteAmt: number;
  tokAmt: number;
  user: string;
  vQuote: number;
  vTok: number;
  quote: string;
  slot: number;
  signature: string;
  txIndex: number;
  eventIndex: number;
  /** Block time in ms (second resolution). */
  at: number;
};
export type HubCreate = {
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  creator: string;
  vTok: number;
  vQuote: number;
  supply: number;
  quote: string;
  mayhem?: boolean;
  slot: number;
  signature: string;
  at: number;
};

export type HubHandlers = {
  trade?: (t: HubTrade, receivedAt: number) => void;
  create?: (c: HubCreate, receivedAt: number) => void;
  connected?: (boot: string) => void;
  disconnected?: (error: string) => void;
};

export type HubClient = { stop(): void; status: { connected: boolean; events: number; reconnects: number; lastError: string } };

export function connectHub(opts: { addr?: string; name?: string; handlers: HubHandlers; pads?: string[] }): HubClient {
  const addr = opts.addr ?? process.env.LAUNCHER_HUB ?? "127.0.0.1:8792";
  const i = addr.lastIndexOf(":");
  const host = addr.slice(0, i);
  const port = Number(addr.slice(i + 1));
  const pads = new Set(opts.pads ?? ["pump"]);
  const status = { connected: false, events: 0, reconnects: 0, lastError: "" };
  let boot: string | null = null;
  let lastSeq = 0;
  let sock: net.Socket | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let fails = 0;

  const open = () => {
    if (stopped) return;
    let buf = "";
    sock = net.connect({ host, port }, () => {
      sock!.write(JSON.stringify({ name: opts.name ?? "pump-launcher", topics: ["lp_create", "lp_trade"], boot, since: lastSeq }) + "\n");
    });
    sock.setNoDelay(true);
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      const receivedAt = Date.now();
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let e: any;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.t === "hello") {
          if (e.boot !== boot) {
            boot = e.boot;
            lastSeq = 0;
          }
          status.connected = true;
          status.lastError = "";
          fails = 0;
          opts.handlers.connected?.(e.boot);
          continue;
        }
        if (e.s) lastSeq = e.s;
        if (!pads.has(e.pad)) continue;
        status.events++;
        if (e.t === "lp_trade") opts.handlers.trade?.(e as HubTrade, receivedAt);
        else if (e.t === "lp_create") opts.handlers.create?.(e as HubCreate, receivedAt);
      }
    });
    const retry = (err: unknown) => {
      if (stopped || timer) return;
      status.connected = false;
      status.reconnects++;
      fails++;
      status.lastError = String((err as Error)?.message ?? err ?? "closed").slice(0, 160);
      opts.handlers.disconnected?.(status.lastError);
      timer = setTimeout(() => {
        timer = null;
        open();
      }, Math.min(10_000, 500 * 2 ** Math.min(4, fails - 1)));
    };
    sock.on("error", retry);
    sock.on("close", () => retry("closed"));
  };
  open();
  return {
    status,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      sock?.destroy();
    },
  };
}
