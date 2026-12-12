import type { Config } from "../../server/config";

/**
 * OCR for scanned PDFs using the configured Anthropic model's native PDF input. Page markers let us keep page references.
 * Accuracy depends on the scan; callers must tell the user the text came from OCR. Returns pages and token usage for metering.
 */
export async function ocrPdf(data: Buffer, c: Pick<Config, "AI_PROVIDER" | "AI_API_KEY" | "AI_MODEL" | "AI_BASE_URL" | "OCR_MAX_PAGES">, signal = AbortSignal.timeout(300_000)) {
  if (c.AI_PROVIDER !== "anthropic" || !c.AI_API_KEY) throw new Error("model OCR needs AI_PROVIDER=anthropic and an API key");
  const pages = (data.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  if (pages > c.OCR_MAX_PAGES) throw new TooLong(`this scanned PDF has about ${pages} pages; OCR is limited to ${c.OCR_MAX_PAGES}`);
  const base = (c.AI_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": c.AI_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: c.AI_MODEL, max_tokens: 16000,
      messages: [{ role: "user", content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") } },
        { type: "text", text: "Transcribe all text in this document exactly as written. Do not summarise, translate or comment. Begin each page with a line `=== PAGE n ===`. Mark illegible text as [illegible]. Output only the transcription." },
      ] }],
    }),
    signal,
  });
  if (!res.ok) throw new Error(`OCR provider returned ${res.status}`);
  const json = (await res.json()) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string };
  const text = (json.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
  return { pages: splitPages(text), truncated: json.stop_reason === "max_tokens", tokens: (json.usage?.input_tokens ?? 0) + (json.usage?.output_tokens ?? 0), estimatedPages: pages };
}

export class TooLong extends Error {}

export function splitPages(text: string): string[] {
  const parts = text.split(/^=== PAGE \d+ ===\s*$/m).map((p) => p.trim());
  if (parts.length > 1) return parts.slice(parts[0] === "" ? 1 : 0);
  return [text.trim()];
}
