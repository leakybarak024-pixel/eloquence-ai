import { createConnection } from "node:net";

export type ScanResult = { status: "clean" | "infected" | "unavailable"; detail: string };

/** Streams the file to a ClamAV daemon (clamd INSTREAM). Returns "unavailable" when no scanner is reachable. */
export function scanWithClamd(data: Buffer, host: string, port = 3310, timeoutMs = 30_000): Promise<ScanResult> {
  return new Promise((done) => {
    const socket = createConnection({ host, port });
    let reply = "";
    const finish = (r: ScanResult) => { socket.destroy(); done(r); };
    socket.setTimeout(timeoutMs, () => finish({ status: "unavailable", detail: "scanner timed out" }));
    socket.on("error", () => finish({ status: "unavailable", detail: "scanner unreachable" }));
    socket.on("data", (d) => (reply += d.toString()));
    socket.on("end", () => {
      if (/OK\s*$/.test(reply.trim()) || reply.includes(": OK")) return finish({ status: "clean", detail: "" });
      const m = /stream: (.+) FOUND/.exec(reply);
      finish(m ? { status: "infected", detail: m[1]! } : { status: "unavailable", detail: "unexpected scanner reply" });
    });
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      for (let i = 0; i < data.length; i += 65_536) {
        const part = data.subarray(i, i + 65_536);
        const len = Buffer.alloc(4); len.writeUInt32BE(part.length);
        socket.write(len); socket.write(part);
      }
      socket.write(Buffer.alloc(4));
    });
  });
}
