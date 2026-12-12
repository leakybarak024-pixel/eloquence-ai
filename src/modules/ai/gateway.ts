import type { Config } from "../../server/config";

export type GenerateRequest = { system: string; prompt: string; maxTokens: number; tier: "fast" | "standard"; signal: AbortSignal };
export type GenerateResult = { inputTokens: number; outputTokens: number; truncated: boolean };
export type Gateway = {
  provider: string;
  modelFor(tier: GenerateRequest["tier"]): string;
  stream(request: GenerateRequest, onText: (text: string) => void): Promise<GenerateResult>;
};

export class ProviderError extends Error {
  constructor(public code: "provider_unavailable" | "provider_rejected" | "provider_incomplete", message: string) {
    super(message);
  }
}

async function* sseData(response: Response) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:")) yield line.slice(5).trim();
  }
}

async function post(url: string, headers: Record<string, string>, payload: unknown, signal: AbortSignal) {
  // One retry, only before any output has been received, and only for transient failures.
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload), signal });
    } catch (error) {
      if (signal.aborted) throw error;
    }
    if (response?.ok && response.body) return response;
    const transient = !response || response.status === 429 || response.status >= 500;
    if (!transient) throw new ProviderError("provider_rejected", `The AI provider rejected the request (${response!.status})`);
    if (attempt >= 1) throw new ProviderError("provider_unavailable", "The AI provider is unavailable. Try again shortly.");
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 500));
  }
}

export function createGateway(config: Config): Gateway {
  const modelFor = (tier: GenerateRequest["tier"]) => (tier === "fast" && config.AI_MODEL_FAST) || config.AI_MODEL;
  const anthropic = config.AI_PROVIDER === "anthropic";
  const base = config.AI_BASE_URL || (anthropic ? "https://api.anthropic.com" : "https://api.openai.com");

  return {
    provider: config.AI_PROVIDER,
    modelFor,
    async stream({ system, prompt, maxTokens, tier, signal }, onText) {
      const model = modelFor(tier);
      const result: GenerateResult = { inputTokens: 0, outputTokens: 0, truncated: false };
      let finished = false;
      const response = anthropic
        ? await post(
            `${base}/v1/messages`,
            { "x-api-key": config.AI_API_KEY, "anthropic-version": "2023-06-01" },
            { model, max_tokens: maxTokens, system, messages: [{ role: "user", content: prompt }], stream: true },
            signal,
          )
        : await post(
            `${base}/v1/chat/completions`,
            { authorization: `Bearer ${config.AI_API_KEY}` },
            {
              model,
              max_completion_tokens: maxTokens,
              messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
              stream: true,
              stream_options: { include_usage: true },
            },
            signal,
          );

      for await (const data of sseData(response)) {
        if (data === "[DONE]") break;
        let event: any;
        try {
          event = JSON.parse(data);
        } catch {
          throw new ProviderError("provider_incomplete", "The AI provider sent an unreadable response");
        }
        if (event.type === "error" || event.error) throw new ProviderError("provider_unavailable", "The AI provider reported an error");
        if (anthropic) {
          if (event.type === "message_start") {
            const u = event.message.usage;
            result.inputTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") onText(event.delta.text);
          else if (event.type === "message_delta") {
            result.outputTokens = event.usage.output_tokens;
            if (event.delta.stop_reason === "refusal") throw new ProviderError("provider_rejected", "The AI model declined this request");
            result.truncated = event.delta.stop_reason === "max_tokens";
          } else if (event.type === "message_stop") finished = true;
        } else {
          const choice = event.choices?.[0];
          if (choice?.delta?.content) onText(choice.delta.content);
          if (choice?.finish_reason) {
            finished = true;
            result.truncated = choice.finish_reason === "length";
          }
          if (event.usage) {
            result.inputTokens = event.usage.prompt_tokens;
            result.outputTokens = event.usage.completion_tokens;
          }
        }
      }
      if (!finished) throw new ProviderError("provider_incomplete", "The AI response was cut off");
      return result;
    },
  };
}
