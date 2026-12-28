// Live ShredStream receiver: binds the private delivery address and feeds the
// assembler. Bind the private address, never 0.0.0.0, so the port is not reachable on the public interface.
import dgram from "node:dgram";
import { Assembler, type TxAt } from "./assembler.ts";
import type { ParsedTx } from "./entries.ts";

export type ShredReceiver = { assembler: Assembler; close(): void; packets: () => number };

export function startShredReceiver(opts: {
  onTx: (tx: ParsedTx, at: TxAt) => void;
  address?: string;
  port?: number;
  recvBufferBytes?: number;
  /** Parse only batches that contain one of these keys (our mints, bonding curves, dev wallet). */
  watch?: Buffer[] | null;
}): Promise<ShredReceiver> {
  const address = opts.address ?? process.env.LAUNCHER_SHRED_BIND ?? "127.0.0.1";
  const port = opts.port ?? Number(process.env.LAUNCHER_SHRED_PORT ?? 20001);
  const assembler = new Assembler(opts.onTx, { watch: opts.watch ?? null });
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: false });
  let packets = 0;
  sock.on("message", (msg) => {
    packets++;
    assembler.push(msg, Date.now());
  });
  return new Promise((resolve, reject) => {
    sock.once("error", reject);
    sock.bind(port, address, () => {
      try {
        sock.setRecvBufferSize(opts.recvBufferBytes ?? 32 << 20);
      } catch {
        // kernel cap (net.core.rmem_max); the default buffer still works
      }
      resolve({ assembler, packets: () => packets, close: () => sock.close() });
    });
  });
}
