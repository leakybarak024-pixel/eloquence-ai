
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) {
    super(message);
  }
}

let tokenGetter: () => Promise<string | null> = async () => null;
export const setTokenGetter = (fn: () => Promise<string | null>) => { tokenGetter = fn; };

const makeHeaders = async (json = true): Promise<Record<string, string>> => {
  const token = await tokenGetter();
  return {
    "content-type": json ? "application/json" : "application/octet-stream",
    "x-requested-with": "eloquence",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
};

export async function api<T = any>(path: string, method = "GET", data?: unknown): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method,
    headers: await makeHeaders(),
    body: method === "GET" ? undefined : JSON.stringify(data ?? {}),
  }).catch(() => {
    throw new ApiError(0, "offline", "You appear to be offline");
  });

  const json: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (json.error?.code === "unauthenticated") window.dispatchEvent(new Event("signed-out"));
    throw new ApiError(response.status, json.error?.code ?? "error", json.error?.message ?? "Request failed", json.error?.details);
  }
  return json as T;
}

/** Reads the newline-delimited JSON stream from the generation endpoint. */
export async function stream(path: string, data: unknown, signal: AbortSignal, onEvent: (event: any) => void) {
  const response = await fetch("/api/v1" + path, {
    method: "POST",
    headers: await makeHeaders(),
    body: JSON.stringify(data),
    signal,
  });

  if (!response.ok || !response.body) {
    const json: any = await response.json().catch(() => ({}));
    throw new ApiError(response.status, json.error?.code ?? "error", json.error?.message ?? "Request failed");
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line) onEvent(JSON.parse(line));
  }
}

export type Workspace = {
  id: string;
  name: string;
  plan: string;
  role: "owner" | "admin" | "editor" | "viewer";
};

export type DashboardPreferences = {
  theme?: "light" | "dark" | "system";
  preset?: "sunset" | "arctic" | "midnight" | "minimal" | "aurora";
  accent?: "coral" | "magenta" | "violet" | "blue" | "teal";
  background?: string;
  density?: "compact" | "comfortable" | "spacious";
  layout?: "focus" | "balanced" | "creative" | "research";
  glass?: number;
  blur?: number;
  radius?: number;
  sidebarCollapsed?: boolean;
  widgets?: {
    overview?: boolean;
    recent?: boolean;
    activity?: boolean;
    usage?: boolean;
    team?: boolean;
    quickActions?: boolean;
  };
};

export type Me = {
  user: { id: string; email: string; name: string; verified: boolean };
  preferences: {
    tone?: string;
    audience?: string;
    english?: string;
    styleNotes?: string;
    dashboard?: DashboardPreferences;
  };
  workspaces: Workspace[];
  ai: { configured: boolean };
  admin: boolean;
  features: {
    research: boolean;
    uploads: boolean;
    semanticSearch: boolean;
    ocr: boolean;
    billing: boolean;
  };
};

/** Sends a file body as-is (the files endpoint takes raw bytes, not JSON). */
export async function upload<T = any>(path: string, file: File): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method: "POST",
    headers: await makeHeaders(false),
    body: file,
  }).catch(() => {
    throw new ApiError(0, "offline", "You appear to be offline");
  });

  const json: any = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, json.error?.code ?? "error", json.error?.message ?? "Upload failed");
  return json as T;
}

export const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
};
