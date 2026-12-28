// Minimal pcap reader for shred captures (tcpdump -w on the ShredStream interface): yields UDP payloads with their
// capture time in ms. Supports Ethernet (linktype 1) and Linux cooked (113) captures.
export function* readPcapUdp(buf: Buffer): Generator<{ at: number; payload: Buffer }> {
  const magic = buf.readUInt32LE(0);
  const le = magic === 0xa1b2c3d4 || magic === 0xa1b23c4d;
  if (!le) throw new Error("unsupported pcap byte order");
  const nano = magic === 0xa1b23c4d;
  const linktype = buf.readUInt32LE(20);
  const l2 = linktype === 1 ? 14 : linktype === 113 ? 16 : -1;
  if (l2 < 0) throw new Error(`unsupported linktype ${linktype}`);
  let off = 24;
  while (off + 16 <= buf.length) {
    const sec = buf.readUInt32LE(off);
    const frac = buf.readUInt32LE(off + 4);
    const caplen = buf.readUInt32LE(off + 8);
    const pkt = buf.subarray(off + 16, off + 16 + caplen);
    off += 16 + caplen;
    const ihl = (pkt[l2] & 0x0f) * 4;
    if (pkt[l2 + 9] !== 17) continue; // not UDP
    yield { at: sec * 1000 + (nano ? frac / 1e6 : frac / 1e3), payload: pkt.subarray(l2 + ihl + 8) };
  }
}
