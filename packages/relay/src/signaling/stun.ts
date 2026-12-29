import { createSocket } from "node:dgram";

const cookie = 0x2112a442;

/** IPv4 binding discovery only. Ignore requests to send to any other destination. */
export function bindingResponse(packet: Buffer, address: string, port: number) {
  if (port < 1024 || packet.length < 20 || packet.length > 512 || packet.length % 4 ||
      packet.readUInt16BE() !== 1 || packet.readUInt16BE(2) !== packet.length - 20 ||
      packet.readUInt32BE(4) !== cookie) return;
  const reply = Buffer.alloc(32);
  reply.writeUInt16BE(0x0101);
  reply.writeUInt16BE(12, 2);
  packet.copy(reply, 4, 4, 20);
  reply.writeUInt16BE(0x20, 20);
  reply.writeUInt16BE(8, 22);
  reply[25] = 1;
  reply.writeUInt16BE(port ^ (cookie >>> 16), 26);
  const ip = Buffer.from(address.split(".").map(Number));
  reply.writeUInt32BE((ip.readUInt32BE() ^ cookie) >>> 0, 28);
  return reply;
}

export function responder() {
  const recent: { address: string; time: number }[] = [];
  return (packet: Buffer, address: string, port: number, time: number) => {
    while (recent.length && time - recent[0]!.time >= 1000) recent.shift();
    if (recent.length >= 32 || recent.filter(r => r.address === address).length >= 12) return;
    const reply = bindingResponse(packet, address, port);
    if (reply) recent.push({ address, time });
    return reply;
  };
}

export function startDiscovery(port: number) {
  const socket = createSocket("udp4");
  const answer = responder();
  socket.on("message", (packet, peer) => {
    const reply = answer(packet, peer.address, peer.port, performance.now());
    if (reply) socket.send(reply, peer.port, peer.address, () => {});
  });
  socket.bind(port, "0.0.0.0");
  return socket;
}
