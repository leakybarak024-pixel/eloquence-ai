import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  APP_URL: z.string().url().default("http://localhost:3000"),
  APP_SECRET: z.string().min(32, "APP_SECRET must be at least 32 characters"),
  DATABASE_URL: z.string().min(1),
  TRUST_PROXY: z.enum(["true", "false"]).default("false"),
  CLERK_PUBLISHABLE_KEY: z.string().default(""),
  CLERK_SECRET_KEY: z.string().default(""),
  AI_PROVIDER: z.enum(["anthropic", "openai"]).default("anthropic"),
  AI_API_KEY: z.string().default(""),
  AI_MODEL: z.string().default("claude-sonnet-5-5"),
  AI_MODEL_FAST: z.string().default(""),
  AI_BASE_URL: z.string().default(""),
  PAYSTACK_SECRET_KEY: z.string().default(""),
  PAYSTACK_PLAN_PRO: z.string().default(""),
  PAYSTACK_PLAN_TEAM: z.string().default(""),
  BILLING_CURRENCY: z.string().default("KES"),
  PRICE_PRO_MINOR: z.coerce.number().int().default(0),
  PRICE_TEAM_MINOR: z.coerce.number().int().default(0),
  SEARCH_PROVIDER: z.enum(["none", "brave"]).default("none"),
  SEARCH_API_KEY: z.string().default(""),
  STORAGE_DIR: z.string().default("./storage"),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(100).default(20),
  CLAMD_HOST: z.string().default(""),
  CLAMD_PORT: z.coerce.number().int().default(3310),
  ALLOW_UNSCANNED_UPLOADS: z.enum(["true", "false"]).default("false"),
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  S3_ENDPOINT: z.string().default(""),
  S3_BUCKET: z.string().default(""),
  S3_REGION: z.string().default("auto"),
  S3_ACCESS_KEY_ID: z.string().default(""),
  S3_SECRET_ACCESS_KEY: z.string().default(""),
  S3_SSE: z.enum(["true", "false"]).default("false"),
  EMBEDDING_API_KEY: z.string().default(""),
  EMBEDDING_MODEL: z.string().default(""),
  EMBEDDING_BASE_URL: z.string().default("https://api.openai.com"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().min(0).default(0),
  EMBEDDING_MAX_DISTANCE: z.coerce.number().min(0).max(2).default(0.6),
  OCR_PROVIDER: z.enum(["none", "model"]).default("none"),
  OCR_MAX_PAGES: z.coerce.number().int().min(1).max(100).default(30),
  OUTBOX_WEBHOOK_URL: z.string().default(""),
  OUTBOX_WEBHOOK_SECRET: z.string().default(""),
  METRICS_TOKEN: z.string().default(""),
  EMAIL_PROVIDER: z.enum(["console", "resend", "smtp"]).default("console"),
  RESEND_API_KEY: z.string().default(""),
  EMAIL_FROM: z.string().default(""),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().default(465),
  SMTP_USER: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error("Invalid configuration: " + parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  const c = parsed.data;
  if (c.EMAIL_PROVIDER === "resend" && (!c.RESEND_API_KEY || !c.EMAIL_FROM)) {
    throw new Error("EMAIL_PROVIDER=resend requires RESEND_API_KEY and EMAIL_FROM");
  }
  if (c.EMAIL_PROVIDER === "smtp" && !(c.SMTP_HOST && c.SMTP_USER && c.SMTP_PASSWORD)) {
    throw new Error("EMAIL_PROVIDER=smtp requires SMTP_HOST, SMTP_USER and SMTP_PASSWORD");
  }
  if (c.STORAGE_DRIVER === "s3" && !(c.S3_ENDPOINT && c.S3_BUCKET && c.S3_ACCESS_KEY_ID && c.S3_SECRET_ACCESS_KEY)) {
    throw new Error("STORAGE_DRIVER=s3 requires S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
  }
  if (c.EMBEDDING_API_KEY && !c.EMBEDDING_MODEL) throw new Error("EMBEDDING_API_KEY requires EMBEDDING_MODEL");
  if (c.OUTBOX_WEBHOOK_URL && c.OUTBOX_WEBHOOK_SECRET.length < 16) throw new Error("OUTBOX_WEBHOOK_URL requires OUTBOX_WEBHOOK_SECRET (16+ characters)");
  if (c.NODE_ENV === "production") {
    if (c.STORAGE_DRIVER === "local") console.warn(JSON.stringify({ level: "warn", msg: "STORAGE_DRIVER=local: web and worker must share one volume; use s3 for production" }));
    if (c.EMAIL_PROVIDER === "console") throw new Error("Production requires a real email provider");
    if (!c.APP_URL.startsWith("https://")) throw new Error("Production APP_URL must use https");
  }
  // Last, so the other checks keep their order. Tests (NODE_ENV=test) run without Clerk keys.
  if (c.NODE_ENV !== "test" && !(c.CLERK_PUBLISHABLE_KEY.startsWith("pk_") && c.CLERK_SECRET_KEY.startsWith("sk_"))) {
    throw new Error("Set CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY (see .env.example)");
  }
  return c;
}