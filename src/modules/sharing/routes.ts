import { z } from "zod";
import { AppError, body, type Router, uuid } from "../../server/http";
import { audit, type Deps, inWorkspace, rateLimit, requireUser } from "../../server/context";
import type { Queryable } from "../../server/db";
import { newToken, sha256 } from "../identity/crypto";
import { toDocx } from "../writing/export";

const role = z.enum(["viewer", "editor"]);
const email = z.string().trim().toLowerCase().email().max(254);
const LINK_DAYS = 30;
const wording = (r: string) => (r === "editor" ? "edit" : "view");

export function sharingRoutes(router: Router, deps: Deps) {
  const docs = "/api/v1/workspaces/:ws/documents/:id";
  const shared = "/api/v1/shared";

  /** Only the document's creator, or a workspace admin or owner, may change who can open it. */
  async function managed(q: Queryable, id: string, userId: string, workspaceRole: string) {
    const { rows } = await q.query<{ title: string; created_by: string | null }>("SELECT title, created_by FROM documents WHERE id = $1", [id]);
    if (!rows[0]) throw new AppError(404, "not_found", "Document not found");
    const allowed = rows[0].created_by === userId || workspaceRole === "admin" || workspaceRole === "owner";
    return { title: rows[0].title, allowed };
  }
  const deny = () => new AppError(403, "forbidden", "Only the document's creator or a workspace admin can change sharing");

  // ---- Managing shares, from inside the workspace ------------------------------------------------------------

  router.get(`${docs}/shares`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, role: wsRole }) => {
      const id = uuid(ctx.params.id);
      const doc = await managed(q, id, user.id, wsRole);
      if (!doc.allowed) return { canManage: false, shares: [], link: null };
      const shares = await q.query(
        `SELECT s.id, s.email, s.role, s.created_at AS "createdAt", u.name FROM document_shares s
           LEFT JOIN users u ON lower(u.email) = s.email WHERE s.document_id = $1 ORDER BY s.created_at`,
        [id],
      );
      const link = await q.query(`SELECT role, expires_at AS "expiresAt" FROM document_links WHERE document_id = $1 AND expires_at > now()`, [id]);
      return { canManage: true, shares: shares.rows, link: link.rows[0] ?? null };
    }),
  );

  router.post(`${docs}/shares`, async (ctx) => {
    const input = await body(ctx, z.object({ email, role }));
    const result = await inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId, role: wsRole }) => {
      const id = uuid(ctx.params.id);
      const doc = await managed(q, id, user.id, wsRole);
      if (!doc.allowed) throw deny();
      if (input.email === user.email.toLowerCase()) throw new AppError(422, "validation_failed", "That is your own email address");
      await rateLimit(deps.db, `share:${workspaceId}`, 50, 86400);
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO document_shares (workspace_id, document_id, email, role, created_by) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (document_id, email) DO UPDATE SET role = $4 RETURNING id`,
        [workspaceId, id, input.email, input.role, user.id],
      );
      await audit(q, user.id, "document.shared", workspaceId, `${id}:${input.role}`);
      return { shareId: rows[0]!.id, title: doc.title, documentId: id, sender: user.name };
    });

    // The share exists even if the email fails, so say so and let the sender use a link instead.
    // Console mode (development) prints the email instead of sending it, so it must not claim it was delivered.
    let emailed = deps.config.EMAIL_PROVIDER !== "console" || deps.config.NODE_ENV === "test";
    try {
      await deps.mail({
        to: input.email,
        subject: `${result.sender} shared "${result.title}" with you`,
        text: `${result.sender} shared the document "${result.title}" with you on Eloquence AI. You can ${wording(input.role)} it.\n\n` +
          `Sign in (or sign up) with this email address, then open:\n${deps.config.APP_URL}/#/shared/${result.documentId}`,
      });
    } catch (error) {
      emailed = false;
      console.error(JSON.stringify({ level: "error", msg: "share_email_failed", error: (error as Error).message }));
    }
    return { ok: true, id: result.shareId, emailed };
  });

  router.patch(`${docs}/shares/:share`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId, role: wsRole }) => {
      const input = await body(ctx, z.object({ role }));
      const id = uuid(ctx.params.id);
      if (!(await managed(q, id, user.id, wsRole)).allowed) throw deny();
      const result = await q.query("UPDATE document_shares SET role = $3 WHERE id = $1 AND document_id = $2", [uuid(ctx.params.share), id, input.role]);
      if (!result.rowCount) throw new AppError(404, "not_found", "Not found");
      await audit(q, user.id, "document.share_changed", workspaceId, `${id}:${input.role}`);
      return { ok: true };
    }),
  );

  router.delete(`${docs}/shares/:share`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId, role: wsRole }) => {
      const id = uuid(ctx.params.id);
      if (!(await managed(q, id, user.id, wsRole)).allowed) throw deny();
      const result = await q.query("DELETE FROM document_shares WHERE id = $1 AND document_id = $2", [uuid(ctx.params.share), id]);
      if (!result.rowCount) throw new AppError(404, "not_found", "Not found");
      await audit(q, user.id, "document.share_removed", workspaceId, id);
      return { ok: true };
    }),
  );

  // Creating a link replaces the previous one, which stops working at once.
  router.post(`${docs}/link`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId, role: wsRole }) => {
      const input = await body(ctx, z.object({ role }));
      const id = uuid(ctx.params.id);
      if (!(await managed(q, id, user.id, wsRole)).allowed) throw deny();
      await rateLimit(deps.db, `share:${workspaceId}`, 50, 86400);
      const token = newToken();
      const { rows } = await q.query<{ expiresAt: string }>(
        `INSERT INTO document_links (document_id, workspace_id, role, token_hash, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => ${LINK_DAYS}))
         ON CONFLICT (document_id) DO UPDATE SET role = $3, token_hash = $4, created_by = $5, created_at = now(), expires_at = now() + make_interval(days => ${LINK_DAYS})
         RETURNING expires_at AS "expiresAt"`,
        [id, workspaceId, input.role, sha256(token), user.id],
      );
      await audit(q, user.id, "document.link_created", workspaceId, `${id}:${input.role}`);
      return { url: `${deps.config.APP_URL}/#/shared/join/${token}`, role: input.role, expiresAt: rows[0]!.expiresAt };
    }),
  );

  router.delete(`${docs}/link`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId, role: wsRole }) => {
      const id = uuid(ctx.params.id);
      if (!(await managed(q, id, user.id, wsRole)).allowed) throw deny();
      await q.query("DELETE FROM document_links WHERE document_id = $1", [id]);
      await audit(q, user.id, "document.link_removed", workspaceId, id);
      return { ok: true };
    }),
  );

  // ---- What a shared person can do (no workspace membership needed) -------------------------------------------

  router.get(shared, async (ctx) => {
    const user = await requireUser(deps, ctx);
    return deps.db.tx({ userId: user.id }, async (q) => ({
      documents: (
        await q.query(
          `SELECT d.id, d.title, left(d.content, 160) AS preview, d.updated_at AS "updatedAt", s.role, o.name AS owner
             FROM document_shares s
             JOIN documents d ON d.id = s.document_id
             LEFT JOIN users o ON o.id = d.created_by
            WHERE s.email = my_email() ORDER BY d.updated_at DESC, d.id LIMIT 100`,
        )
      ).rows,
    }));
  });

  router.post(`${shared}/join`, async (ctx) => {
    const user = await requireUser(deps, ctx);
    const { token } = await body(ctx, z.object({ token: z.string().max(100) }));
    await rateLimit(deps.db, `join:${user.id}`, 30, 3600);
    return deps.db.tx({ userId: user.id }, async (q) => {
      const id = (await q.query<{ id: string | null }>("SELECT accept_document_link($1) AS id", [sha256(token)])).rows[0]!.id;
      if (!id) throw new AppError(400, "invalid_link", "This link is invalid, expired or has been turned off");
      return { documentId: id };
    });
  });

  const COLUMNS = `d.id, d.title, d.content, d.revision, shared_role(d.id) AS role, o.name AS owner`;
  const open = async (q: Queryable, id: string, lock = false) => {
    const { rows } = await q.query(
      `SELECT ${COLUMNS} FROM documents d LEFT JOIN users o ON o.id = d.created_by WHERE d.id = $1${lock ? " FOR UPDATE OF d" : ""}`,
      [id],
    );
    if (!rows[0]) throw new AppError(404, "not_found", "Document not found");
    return rows[0];
  };

  router.get(`${shared}/:id`, async (ctx) => {
    const user = await requireUser(deps, ctx);
    return deps.db.tx({ userId: user.id }, (q) => open(q, uuid(ctx.params.id)));
  });

  router.patch(`${shared}/:id`, async (ctx) => {
    const user = await requireUser(deps, ctx);
    const input = await body(ctx, z.object({
      title: z.string().trim().min(1).max(200), content: z.string().max(500_000),
      revision: z.number().int().positive(), checkpoint: z.string().max(60).optional(),
    }));
    const id = uuid(ctx.params.id);
    return deps.db.tx({ userId: user.id }, async (q) => {
      // Check the role without locking first: a row lock needs edit rights, so for a viewer it would look like "not found".
      if ((await open(q, id)).role !== "editor") throw new AppError(403, "forbidden", "You can view this document but not edit it");
      const current = await open(q, id, true);
      if (current.revision !== input.revision) throw new AppError(409, "conflict", "This document was changed elsewhere", current);
      const recent = await q.query("SELECT 1 FROM document_versions WHERE document_id = $1 AND created_at > now() - interval '10 minutes' LIMIT 1", [id]);
      if (input.checkpoint || (!recent.rowCount && current.content && current.content !== input.content)) {
        await q.query(
          `INSERT INTO document_versions (workspace_id, document_id, title, content, reason, created_by)
           SELECT workspace_id, id, title, content, $2, $3 FROM documents WHERE id = $1`,
          [id, input.checkpoint || "Autosave checkpoint", user.id],
        );
      }
      await q.query("UPDATE documents SET title = $2, content = $3, revision = revision + 1, updated_at = now() WHERE id = $1", [id, input.title, input.content]);
      return open(q, id);
    });
  });

  router.get(`${shared}/:id/versions`, async (ctx) => {
    const user = await requireUser(deps, ctx);
    return deps.db.tx({ userId: user.id }, async (q) => ({
      versions: (
        await q.query(
          `SELECT id, title, content, reason, created_at AS "createdAt" FROM document_versions
            WHERE document_id = $1 ORDER BY created_at DESC LIMIT 50`,
          [uuid(ctx.params.id)],
        )
      ).rows,
    }));
  });

  router.get(`${shared}/:id/export`, async (ctx) => {
    const format = ctx.url.searchParams.get("format");
    if (format !== "md" && format !== "docx") throw new AppError(422, "validation_failed", "format must be md or docx");
    const user = await requireUser(deps, ctx);
    const doc = await deps.db.tx({ userId: user.id }, (q) => open(q, uuid(ctx.params.id)));
    const name = encodeURIComponent(`${doc.title.replace(/[^\p{L}\p{N} _.-]/gu, "").trim() || "document"}.${format}`);
    const data = format === "md" ? Buffer.from(doc.content) : await toDocx(doc.title, doc.content);
    ctx.res.writeHead(200, {
      "content-type": format === "md" ? "text/markdown; charset=utf-8" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename*=UTF-8''${name}`,
    });
    ctx.res.end(data);
  });

  // "Remove from my list": a shared person drops their own access.
  router.delete(`${shared}/:id`, async (ctx) => {
    const user = await requireUser(deps, ctx);
    return deps.db.tx({ userId: user.id }, async (q) => {
      const result = await q.query("DELETE FROM document_shares WHERE document_id = $1 AND email = my_email()", [uuid(ctx.params.id)]);
      if (!result.rowCount) throw new AppError(404, "not_found", "Not found");
      return { ok: true };
    });
  });
}
