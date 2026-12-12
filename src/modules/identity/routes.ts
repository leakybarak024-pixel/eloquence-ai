import { z } from "zod";
import { AppError, body, type Ctx, type Router, uuid } from "../../server/http";
import { audit, COOKIE, type Deps, rateLimit, readCookie, requireUser } from "../../server/context";
import { decrypt, encrypt, hashPassword, matchTotp, newToken, newTotpSecret, sha256, verifyPassword } from "./crypto";

const email = z.string().trim().toLowerCase().email().max(200);
const password = z.string().min(10, "Use at least 10 characters").max(200);
const SESSION_DAYS = 14;

const DUMMY_HASH = hashPassword("timing-equaliser");

export function identityRoutes(router: Router, deps: Deps) {
  const { db, config, mail } = deps;

  const setCookie = (ctx: Ctx, value: string, maxAge: number) =>
    ctx.res.setHeader(
      "set-cookie",
      `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.APP_URL.startsWith("https") ? "; Secure" : ""}`,
    );

  async function startSession(ctx: Ctx, userId: string) {
    const token = newToken();
    await db.query(
      `INSERT INTO sessions (user_id, token_hash, user_agent, expires_at) VALUES ($1,$2,$3, now() + make_interval(days => $4))`,
      [userId, sha256(token), String(ctx.req.headers["user-agent"] ?? "").slice(0, 200), SESSION_DAYS],
    );
    setCookie(ctx, token, SESSION_DAYS * 86400);
  }

  async function sendLink(userId: string, to: string, purpose: "verify_email" | "reset_password") {
    const token = newToken();
    await db.query("DELETE FROM auth_tokens WHERE user_id = $1 AND purpose = $2", [userId, purpose]);
    await db.query(`INSERT INTO auth_tokens VALUES ($1,$2,$3, now() + interval '1 hour')`, [sha256(token), userId, purpose]);
    const page = purpose === "verify_email" ? "verify" : "reset";
    // The token travels in the fragment so it never reaches server or proxy logs.
    const text = `Open this link within one hour:\n${config.APP_URL}/#/${page}/${token}\n\nIf you did not ask for this, ignore this email.`;
    await mail({ to, subject: purpose === "verify_email" ? "Verify your Eloquence email" : "Reset your Eloquence password", text });
  }

  const consume = async (token: string, purpose: string) => {
    const { rows } = await db.query<{ user_id: string }>(
      "DELETE FROM auth_tokens WHERE token_hash = $1 AND purpose = $2 AND expires_at > now() RETURNING user_id",
      [sha256(token), purpose],
    );
    if (!rows[0]) throw new AppError(400, "invalid_token", "That link is invalid or has expired");
    return rows[0].user_id;
  };

  router.post("/api/v1/auth/signup", async (ctx) => {
    const input = await body(ctx, z.object({ name: z.string().trim().min(1).max(80), email, password }));
    await rateLimit(db, `signup:${ctx.ip}`, 10, 3600);
    const hash = await hashPassword(input.password);
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (lower(email)) DO NOTHING RETURNING id",
      [input.email, input.name, hash],
    );
    // Same response either way, so signup does not reveal which emails have accounts.
    if (rows[0]) {
      const userId = rows[0].id;
      await db.tx({ userId }, async (q) => {
        const ws = await q.query<{ id: string }>("SELECT create_workspace($1) AS id", [`${input.name}'s workspace`.slice(0, 80)]);
        await audit(q, userId, "account.created", ws.rows[0]!.id);
      });
      await sendLink(userId, input.email, "verify_email").catch((e) => console.error("email_failed", e.message));
    } else {
      await mail({ to: input.email, subject: "You already have an Eloquence account", text: `Sign in or reset your password at ${config.APP_URL}/#/login` }).catch(
        (e) => console.error("email_failed", e.message),
      );
    }
    return { ok: true };
  });

  router.post("/api/v1/auth/login", async (ctx) => {
    const input = await body(ctx, z.object({ email, password: z.string().max(200), code: z.string().trim().max(40).optional() }));
    await rateLimit(db, `login-ip:${ctx.ip}`, 30, 900);
    await rateLimit(db, `login:${input.email}:${ctx.ip}`, 8, 900);
    const { rows } = await db.query("SELECT * FROM users WHERE lower(email) = $1", [input.email]);
    const user = rows[0];
    const ok = await verifyPassword(input.password, user?.password_hash ?? (await DUMMY_HASH));
    if (!user || !ok) throw new AppError(401, "invalid_credentials", "Email or password is incorrect");
    if (user.totp_enabled_at) {
      if (!input.code) throw new AppError(401, "mfa_required", "Enter the code from your authenticator app");
      await rateLimit(db, `mfa:${user.id}`, 10, 900);
      const step = matchTotp(decrypt(user.totp_secret_enc, config.APP_SECRET), input.code);
      // Both updates are conditional, so a code or recovery code can only be spent once.
      const spent =
        step !== null
          ? await db.query("UPDATE users SET totp_last_step = $2 WHERE id = $1 AND coalesce(totp_last_step, 0) < $2", [user.id, step])
          : await db.query(
              "UPDATE users SET recovery_code_hashes = array_remove(recovery_code_hashes, $2) WHERE id = $1 AND $2 = ANY(recovery_code_hashes)",
              [user.id, sha256(input.code)],
            );
      if (!spent.rowCount) throw new AppError(401, "invalid_code", "That code is not valid");
    }
    await startSession(ctx, user.id);
    return { ok: true };
  });

  router.post("/api/v1/auth/logout", async (ctx) => {
    const token = readCookie(ctx, COOKIE);
    if (token) await db.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(token)]);
    setCookie(ctx, "", 0);
    return { ok: true };
  });

  router.post("/api/v1/auth/verify", async (ctx) => {
    const { token } = await body(ctx, z.object({ token: z.string().max(100) }));
    const userId = await consume(token, "verify_email");
    await db.query("UPDATE users SET email_verified_at = now() WHERE id = $1", [userId]);
    return { ok: true };
  });

  router.post("/api/v1/auth/resend-verification", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await rateLimit(db, `verify:${user.id}`, 3, 3600);
    if (!user.verified) await sendLink(user.id, user.email, "verify_email");
    return { ok: true };
  });

  router.post("/api/v1/auth/forgot", async (ctx) => {
    const input = await body(ctx, z.object({ email }));
    await rateLimit(db, `forgot:${ctx.ip}`, 5, 3600);
    await rateLimit(db, `forgot-email:${input.email}`, 3, 3600);
    const { rows } = await db.query<{ id: string }>("SELECT id FROM users WHERE lower(email) = $1", [input.email]);
    // Not awaited: response time must not reveal whether the account exists.
    if (rows[0]) void sendLink(rows[0].id, input.email, "reset_password").catch((e) => console.error("email_failed", e.message));
    return { ok: true };
  });

  router.post("/api/v1/auth/reset", async (ctx) => {
    const input = await body(ctx, z.object({ token: z.string().max(100), password }));
    await rateLimit(db, `reset:${ctx.ip}`, 10, 3600);
    const userId = await consume(input.token, "reset_password");
    await db.query("UPDATE users SET password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1", [
      userId,
      await hashPassword(input.password),
    ]);
    await db.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
    await db.tx({ userId }, (q) => audit(q, userId, "password.reset"));
    return { ok: true };
  });

  router.get("/api/v1/me", async (ctx) => {
    const user = await requireUser(deps, ctx);
    const profile = await db.query("SELECT preferences, totp_enabled_at IS NOT NULL AS mfa FROM users WHERE id = $1", [user.id]);
    const workspaces = await db.tx({ userId: user.id }, (q) =>
      q.query(
        `SELECT w.id, w.name, w.plan_id AS plan, m.role FROM workspaces w
           JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = $1 ORDER BY w.created_at`,
        [user.id],
      ),
    );
    return {
      user: { id: user.id, email: user.email, name: user.name, verified: user.verified, mfa: profile.rows[0]!.mfa },
      preferences: profile.rows[0]!.preferences,
      workspaces: workspaces.rows,
      ai: { configured: Boolean(config.AI_API_KEY) },
      admin: Boolean((await db.query("SELECT 1 FROM platform_admins WHERE user_id = $1", [user.id])).rows[0]),
      features: {
        research: Boolean(config.AI_API_KEY) && config.SEARCH_PROVIDER !== "none",
        uploads: Boolean(config.CLAMD_HOST) || config.ALLOW_UNSCANNED_UPLOADS === "true",
        semanticSearch: Boolean(config.EMBEDDING_API_KEY),
        ocr: config.OCR_PROVIDER === "model" && Boolean(config.AI_API_KEY),
        billing: Boolean(deps.billing),
      },
    };
  });

  router.patch("/api/v1/me", async (ctx) => {
    const user = await requireUser(deps, ctx);
    const input = await body(
      ctx,
      z.object({
        name: z.string().trim().min(1).max(80),
        preferences: z.object({
          tone: z.string().max(40).optional(),
          audience: z.string().max(200).optional(),
          english: z.enum(["British", "American", "Kenyan"]).optional(),
          styleNotes: z.string().max(2000).optional(),
        }),
      }),
    );
    await db.query("UPDATE users SET name = $2, preferences = $3 WHERE id = $1", [user.id, input.name, JSON.stringify(input.preferences)]);
    return { ok: true };
  });

  router.get("/api/v1/sessions", async (ctx) => {
    const user = await requireUser(deps, ctx);
    const { rows } = await db.query(
      `SELECT id, user_agent AS "userAgent", created_at AS "createdAt", id = $2 AS current
         FROM sessions WHERE user_id = $1 AND expires_at > now() ORDER BY created_at DESC`,
      [user.id, user.sessionId],
    );
    return { sessions: rows };
  });

  router.delete("/api/v1/sessions/:id", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await db.query("DELETE FROM sessions WHERE id = $1 AND user_id = $2", [uuid(ctx.params.id), user.id]);
    return { ok: true };
  });

  async function confirmPassword(userId: string, given: string) {
    await rateLimit(db, `confirm:${userId}`, 10, 900);
    const { rows } = await db.query("SELECT password_hash FROM users WHERE id = $1", [userId]);
    if (!(await verifyPassword(given, rows[0]!.password_hash))) throw new AppError(403, "wrong_password", "That password is incorrect");
  }
  const confirmation = z.object({ password: z.string().max(200) });

  router.post("/api/v1/mfa/setup", async (ctx) => {
    const user = await requireUser(deps, ctx);
    if (!user.verified) throw new AppError(403, "email_unverified", "Verify your email address first");
    await confirmPassword(user.id, (await body(ctx, confirmation)).password);
    const secret = newTotpSecret();
    const updated = await db.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1 AND totp_enabled_at IS NULL", [
      user.id,
      encrypt(secret, config.APP_SECRET),
    ]);
    if (!updated.rowCount) throw new AppError(409, "mfa_enabled", "Two-factor is already on");
    return { secret, uri: `otpauth://totp/Eloquence:${encodeURIComponent(user.email)}?secret=${secret}&issuer=Eloquence` };
  });

  router.post("/api/v1/mfa/enable", async (ctx) => {
    const user = await requireUser(deps, ctx);
    const { code } = await body(ctx, z.object({ code: z.string().trim().max(10) }));
    await rateLimit(db, `mfa:${user.id}`, 10, 900);
    const { rows } = await db.query("SELECT totp_secret_enc FROM users WHERE id = $1 AND totp_enabled_at IS NULL", [user.id]);
    if (!rows[0]?.totp_secret_enc || matchTotp(decrypt(rows[0].totp_secret_enc, config.APP_SECRET), code) === null) {
      throw new AppError(400, "invalid_code", "That code is not valid");
    }
    const recoveryCodes = Array.from({ length: 8 }, () => newToken().slice(0, 12));
    await db.query("UPDATE users SET totp_enabled_at = now(), recovery_code_hashes = $2 WHERE id = $1", [user.id, recoveryCodes.map(sha256)]);
    await db.query("DELETE FROM sessions WHERE user_id = $1 AND id <> $2", [user.id, user.sessionId]);
    return { recoveryCodes };
  });

  router.post("/api/v1/mfa/disable", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await confirmPassword(user.id, (await body(ctx, confirmation)).password);
    await db.query(
      "UPDATE users SET totp_enabled_at = NULL, totp_secret_enc = NULL, totp_last_step = NULL, recovery_code_hashes = '{}' WHERE id = $1",
      [user.id],
    );
    return { ok: true };
  });

  router.get("/api/v1/account/export", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await rateLimit(db, `export:${user.id}`, 5, 3600);
    const profile = (await db.query("SELECT email, name, preferences, created_at FROM users WHERE id = $1", [user.id])).rows[0];
    const owned = await db.tx({ userId: user.id }, (q) =>
      q.query<{ id: string; name: string }>(
        "SELECT w.id, w.name FROM workspaces w JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = $1",
        [user.id],
      ),
    );
    const workspaces = [];
    for (const ws of owned.rows) {
      workspaces.push(
        await db.tx({ userId: user.id, workspaceId: ws.id }, async (q) => {
          const mine = "WHERE created_by = $1";
          const documents = (await q.query(`SELECT id, title, content, created_at, updated_at FROM documents ${mine}`, [user.id])).rows;
          const versions = (await q.query(`SELECT document_id, title, content, reason, created_at FROM document_versions ${mine}`, [user.id])).rows;
          return { name: ws.name, documents, versions };
        }),
      );
    }
    await db.tx({ userId: user.id }, (q) => audit(q, user.id, "account.exported"));
    ctx.res.setHeader("content-disposition", 'attachment; filename="eloquence-export.json"');
    return { exportedAt: new Date().toISOString(), profile, workspaces };
  });

  router.post("/api/v1/account/delete", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await confirmPassword(user.id, (await body(ctx, confirmation)).password);
    const deleted = await db.tx({ userId: user.id }, (q) => q.query<{ ok: boolean }>("SELECT delete_account() AS ok"));
    if (!deleted.rows[0]!.ok) {
      throw new AppError(409, "sole_owner", "Make another member an owner of your shared workspace first");
    }
    setCookie(ctx, "", 0);
    return { ok: true };
  });
}
