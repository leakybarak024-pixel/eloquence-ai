import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";

/** Blob storage contract. The local-disk driver suits development and a single host with a shared volume;
 *  implement the same three methods over S3/R2 (random keys, private bucket, server-side encryption) for production. */
export type Storage = { put(data: Buffer): Promise<string>; get(key: string): Promise<Buffer>; remove(key: string): Promise<void> };

export function localStorage(dir: string): Storage {
  const root = resolve(dir);
  const pathFor = (key: string) => {
    if (!/^[0-9a-f]{2}\/[0-9a-f]{64}$/.test(key)) throw new Error("bad storage key"); // no traversal possible
    return join(root, key);
  };
  return {
    async put(data) {
      const raw = randomBytes(32).toString("hex"); // random, never derived from the file name
      const key = `${raw.slice(0, 2)}/${raw}`;
      await mkdir(dirname(pathFor(key)), { recursive: true });
      await writeFile(pathFor(key), data, { mode: 0o600 });
      return key;
    },
    get: (key) => readFile(pathFor(key)),
    remove: (key) => unlink(pathFor(key)).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; }),
  };
}

/* ---------- S3 / Cloudflare R2 driver (AWS Signature V4, no SDK) ---------- */
import { createHash, createHmac } from "node:crypto";
import type { Config } from "../../server/config";

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** Returns the headers (including Authorization) for one S3 request. `headers` are signed in addition to host and the x-amz ones. */
export function signV4(o: {
  method: string; url: URL; region: string; accessKeyId: string; secretAccessKey: string;
  payloadHash: string; headers?: Record<string, string>; now?: Date;
}): Record<string, string> {
  const stamp = (o.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const all: Record<string, string> = { ...(o.headers ?? {}), host: o.url.host, "x-amz-content-sha256": o.payloadHash, "x-amz-date": stamp };
  const names = Object.keys(all).map((k) => k.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")]));
  const canonicalPath = o.url.pathname.split("/").map((seg) => enc(decodeURIComponent(seg))).join("/");
  const query = [...o.url.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonical = [o.method, canonicalPath, query, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), o.payloadHash].join("\n");
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac("AWS4" + o.secretAccessKey, day), o.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** Path-style requests (`endpoint/bucket/key`) work on R2, MinIO and AWS. Objects use random keys in a private bucket. */
export function s3Storage(c: Pick<Config, "S3_ENDPOINT" | "S3_BUCKET" | "S3_REGION" | "S3_ACCESS_KEY_ID" | "S3_SECRET_ACCESS_KEY" | "S3_SSE">): Storage {
  const urlFor = (key: string) => {
    if (!/^[0-9a-f]{2}\/[0-9a-f]{64}$/.test(key)) throw new Error("bad storage key");
    return new URL(`${c.S3_ENDPOINT.replace(/\/$/, "")}/${c.S3_BUCKET}/${key}`);
  };
  async function call(method: string, key: string, body?: Buffer, extra: Record<string, string> = {}) {
    const url = urlFor(key);
    const headers = signV4({ method, url, region: c.S3_REGION, accessKeyId: c.S3_ACCESS_KEY_ID, secretAccessKey: c.S3_SECRET_ACCESS_KEY, payloadHash: hex(body ?? ""), headers: extra });
    delete headers.host; // set by fetch
    const res = await fetch(url, { method, headers, body: body ? new Uint8Array(body) : undefined, signal: AbortSignal.timeout(120_000) });
    return res;
  }
  return {
    async put(data) {
      const raw = randomBytes(32).toString("hex");
      const key = `${raw.slice(0, 2)}/${raw}`;
      const res = await call("PUT", key, data, c.S3_SSE === "true" ? { "x-amz-server-side-encryption": "AES256" } : {});
      if (!res.ok) throw new Error(`object storage PUT failed: ${res.status}`);
      return key;
    },
    async get(key) {
      const res = await call("GET", key);
      if (!res.ok) throw new Error(`object storage GET failed: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(key) {
      const res = await call("DELETE", key);
      if (!res.ok && res.status !== 404) throw new Error(`object storage DELETE failed: ${res.status}`);
    },
  };
}

export function makeStorage(config: Config): Storage {
  return config.STORAGE_DRIVER === "s3" ? s3Storage(config) : localStorage(config.STORAGE_DIR);
}
