import { createClerkClient, type ClerkClient } from "@clerk/backend";
import type { Config } from "../../server/config";
import type { Deps, User } from "../../server/context";
import { AppError, type Ctx } from "../../server/http";

let client: ClerkClient | undefined;
export const clerk = (config: Config) =>
  (client ??= createClerkClient({ secretKey: config.CLERK_SECRET_KEY, publishableKey: config.CLERK_PUBLISHABLE_KEY }));

/** The publishable key encodes the Clerk frontend host, which the CSP must allow. */
export function clerkHost(publishableKey: string) {
  const host = Buffer.from(publishableKey.split("_")[2] ?? "", "base64").toString("utf8").replace(/\$$/, "");
  return host || "localhost";
}

/** Verifies the Clerk session token sent as "Authorization: Bearer ...". Returns null when not signed in. */
export async function clerkSession(config: Config, ctx: Ctx) {
  const origin = new URL(config.APP_URL).origin;
  const headers = new Headers();
  for (const [key, value] of Object.entries(ctx.req.headers)) if (typeof value === "string") headers.set(key, value);
  const request = new Request(origin + (ctx.req.url ?? "/"), { method: "GET", headers });
  const state = await clerk(config).authenticateRequest(request, { authorizedParties: [origin] });
  if (state.status !== "signed-in") return null;
  const auth = state.toAuth();
  return { userId: auth.userId as string, sessionId: String(auth.sessionId ?? "") };
}

const COLUMNS = `id, email, name, email_verified_at IS NOT NULL AS verified, clerk_user_id AS "clerkUserId"`;

/** Finds the local user for a Clerk user, linking or creating it on first sign-in. */
export async function localUser({ db, config }: Deps, clerkUserId: string, sessionId: string): Promise<User> {
  const known = await db.query<User>(`SELECT ${COLUMNS} FROM users WHERE clerk_user_id = $1`, [clerkUserId]);
  if (known.rows[0]) return { ...known.rows[0], sessionId };

  const cu = await clerk(config).users.getUser(clerkUserId);
  const address = cu.emailAddresses.find((e) => e.id === cu.primaryEmailAddressId) ?? cu.emailAddresses[0];
  if (!address || address.verification?.status !== "verified") {
    throw new AppError(403, "email_unverified", "Verify your email address to continue");
  }
  const email = address.emailAddress.trim().toLowerCase();
  const name = ([cu.firstName, cu.lastName].filter(Boolean).join(" ") || email.split("@")[0]!).slice(0, 80);

  // An existing account is claimed only through an email address Clerk has verified.
  const linked = await db.query<User>(
    `UPDATE users SET clerk_user_id = $1, email_verified_at = coalesce(email_verified_at, now())
      WHERE lower(email) = $2 AND clerk_user_id IS NULL RETURNING ${COLUMNS}`,
    [clerkUserId, email],
  );
  if (linked.rows[0]) return { ...linked.rows[0], sessionId };

  const created = await db.query<User>(
    `INSERT INTO users (email, name, clerk_user_id, email_verified_at) VALUES ($1,$2,$3, now())
     ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
    [email, name, clerkUserId],
  );
  const user = created.rows[0];
  if (!user) {
    // A parallel first request created it.
    const again = await db.query<User>(`SELECT ${COLUMNS} FROM users WHERE clerk_user_id = $1`, [clerkUserId]);
    if (!again.rows[0]) throw new AppError(409, "account_conflict", "Could not set up your account. Try again.");
    return { ...again.rows[0], sessionId };
  }
  await db.tx({ userId: user.id }, async (q) => {
    const ws = await q.query<{ id: string }>("SELECT create_workspace($1) AS id", [`${name}'s workspace`.slice(0, 80)]);
    await q.query("INSERT INTO audit_logs (actor_id, action, workspace_id, target) VALUES ($1,$2,$3,'')", [user.id, "account.created", ws.rows[0]!.id]);
  });
  return { ...user, sessionId };
}