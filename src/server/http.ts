import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  requestId: string;
  params: Record<string, string>;
  url: URL;
  ip: string;
};

type Handler = (ctx: Ctx) => Promise<unknown>;

export function createRouter() {
  const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
  const add = (method: string) => (path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
    routes.push({ method, pattern, keys, handler });
  };
  return {
    get: add("GET"),
    post: add("POST"),
    patch: add("PATCH"),
    delete: add("DELETE"),
    match(method: string, path: string) {
      for (const route of routes) {
        if (route.method !== method) continue;
        const found = route.pattern.exec(path);
        if (found) return { handler: route.handler, params: Object.fromEntries(route.keys.map((k, i) => [k, found[i + 1]!])) };
      }
      return null;
    },
  };
}
export type Router = ReturnType<typeof createRouter>;

const MAX_BODY = 1_200_000;

export async function body<S extends z.ZodTypeAny>(ctx: Ctx, schema: S): Promise<z.infer<S>> {
  if (!ctx.req.headers["content-type"]?.startsWith("application/json")) {
    throw new AppError(415, "unsupported_media_type", "Send JSON");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of ctx.req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new AppError(413, "payload_too_large", "That request is too large");
    chunks.push(chunk as Buffer);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError(400, "invalid_json", "The request body is not valid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new AppError(422, "validation_failed", `${issue.path.join(".") || "body"}: ${issue.message}`);
  }
  return parsed.data;
}

export const uuid = (value: string | undefined) => {
  if (!value || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new AppError(404, "not_found", "Not found");
  }
  return value;
};

/** Raw bytes of the request body, for signature checks that must run before any parsing. */
export async function rawBody(ctx: Ctx, max = 1_000_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of ctx.req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new AppError(413, "payload_too_large", "That request is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
