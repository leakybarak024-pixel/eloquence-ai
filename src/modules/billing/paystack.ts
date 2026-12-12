import { createHmac, timingSafeEqual } from "node:crypto";

/** Paystack signs the exact raw body with HMAC-SHA512 using the secret key (x-paystack-signature). */
export function verifyPaystackSignature(raw: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = createHmac("sha512", secret).update(raw).digest();
  let given: Buffer;
  try { given = Buffer.from(signature, "hex"); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type VerifiedTransaction = { reference: string; status: string; amountMinor: number; currency: string; customerCode?: string; email?: string };

export type BillingProvider = {
  name: string;
  initialize(input: { email: string; amountMinor: number; currency: string; reference: string; callbackUrl: string; planCode?: string }): Promise<{ url: string }>;
  verify(reference: string): Promise<VerifiedTransaction>;
};

export function createPaystack(secret: string, base = "https://api.paystack.co"): BillingProvider {
  async function call(path: string, init?: RequestInit) {
    const response = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, signal: AbortSignal.timeout(15_000) });
    const json: any = await response.json().catch(() => ({}));
    if (!response.ok || json.status === false) throw new Error(`paystack ${path} failed (${response.status})`);
    return json.data;
  }
  return {
    name: "paystack",
    async initialize(i) {
      const data = await call("/transaction/initialize", {
        method: "POST",
        body: JSON.stringify({ email: i.email, amount: i.amountMinor, currency: i.currency, reference: i.reference, callback_url: i.callbackUrl, ...(i.planCode ? { plan: i.planCode } : {}) }),
      });
      return { url: data.authorization_url as string };
    },
    async verify(reference) {
      const d = await call(`/transaction/verify/${encodeURIComponent(reference)}`);
      return { reference: d.reference, status: d.status, amountMinor: d.amount, currency: d.currency, customerCode: d.customer?.customer_code, email: d.customer?.email };
    },
  };
}
