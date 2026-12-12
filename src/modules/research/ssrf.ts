import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

/** True for any address a server-side fetcher must never reach: private, loopback, link-local (cloud metadata), CGNAT, multicast, reserved. */
export function isBlockedAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isBlockedAddress(mapped[1]!);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1]!, 16), lo = parseInt(hexMapped[2]!, 16);
    return isBlockedAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const kind = isIP(address);
  if (kind === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (kind === 6) {
    const a = address.toLowerCase();
    return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith("ff") || a.startsWith("64:ff9b") || a.startsWith("2001:db8");
  }
  return true; // not an IP at all: refuse
}

export class FetchBlocked extends Error {}

type Resolve = (host: string) => Promise<string[]>;
const systemResolve: Resolve = (host) =>
  new Promise((resolve, reject) => dnsLookup(host, { all: true }, (e, addrs) => (e ? reject(e) : resolve(addrs.map((a) => a.address)))));

export type FetchLimits = { maxBytes: number; maxRedirects: number; timeoutMs: number; allowedTypes: RegExp };
export const DEFAULT_LIMITS: FetchLimits = { maxBytes: 2_000_000, maxRedirects: 4, timeoutMs: 10_000, allowedTypes: /^(text\/html|text\/plain|application\/xhtml\+xml)/i };

/** Validates a URL and every address its host resolves to. Throws FetchBlocked. */
export async function assertPublicUrl(raw: string, resolve: Resolve = systemResolve): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FetchBlocked("invalid URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchBlocked("scheme not allowed");
  if (url.username || url.password) throw new FetchBlocked("credentials in URL not allowed");
  if (url.port && !["80", "443"].includes(url.port)) throw new FetchBlocked("port not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => { throw new FetchBlocked("host did not resolve"); });
  if (!addresses.length) throw new FetchBlocked("host did not resolve");
  // Every address must be public: a mixed answer is a rebinding signal.
  if (addresses.some(isBlockedAddress)) throw new FetchBlocked("address not allowed");
  return { url, addresses };
}

/**
 * Fetches a public web page. Redirects are followed manually and re-validated at each hop, and the connection is made
 * to the address we validated (via the lookup hook), so DNS cannot change between the check and the connect.
 */
export async function safeFetch(
  raw: string,
  limits: FetchLimits = DEFAULT_LIMITS,
  resolve: Resolve = systemResolve,
  signal?: AbortSignal,
  permit?: (url: URL) => Promise<boolean>,
): Promise<{ finalUrl: string; contentType: string; text: string; truncated: boolean }> {
  let current = raw;
  for (let hop = 0; hop <= limits.maxRedirects; hop++) {
    const { url, addresses } = await assertPublicUrl(current, resolve);
    // Asked on every hop, so a redirect cannot lead onto a page the site has closed to us.
    if (permit && !(await permit(url))) throw new FetchBlocked("disallowed by robots.txt");
    const response = await new Promise<IncomingMessage>((ok, bad) => {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(url, {
        method: "GET",
        timeout: limits.timeoutMs,
        signal,
        headers: { "user-agent": "EloquenceResearchBot/1.0", accept: "text/html,text/plain;q=0.9", "accept-encoding": "identity" },
        lookup: ((_h: string, opts: any, cb: any) => (opts?.all ? cb(null, addresses.map((address) => ({ address, family: isIP(address) }))) : cb(null, addresses[0], isIP(addresses[0]!)))) as any,
      }, ok);
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", bad);
      req.end();
    });
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      current = new URL(response.headers.location, url).toString();
      continue;
    }
    const contentType = String(response.headers["content-type"] ?? "");
    if (status < 200 || status >= 300) { response.resume(); throw new FetchBlocked(`HTTP ${status}`); }
    if (!limits.allowedTypes.test(contentType)) { response.resume(); throw new FetchBlocked("content type not allowed"); }
    const chunks: Buffer[] = [];
    let size = 0, truncated = false;
    for await (const chunk of response) {
      size += (chunk as Buffer).length;
      if (size > limits.maxBytes) { truncated = true; response.destroy(); break; }
      chunks.push(chunk as Buffer);
    }
    return { finalUrl: url.toString(), contentType, text: Buffer.concat(chunks).toString("utf8"), truncated };
  }
  throw new FetchBlocked("too many redirects");
}
