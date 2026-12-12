import { z } from "zod";
import { AppError, body, type Router, uuid } from "../../server/http";
import { audit, type Deps, inWorkspace } from "../../server/context";
import type { Queryable } from "../../server/db";
import { toDocx } from "./export";

const title = z.string().trim().min(1).max(200);
const content = z.string().max(500_000);
const COLUMNS = `id, title, content, revision, updated_at AS "updatedAt"`;

async function find(q: Queryable, id: string, lock = false) {
  const { rows } = await q.query(`SELECT ${COLUMNS} FROM documents WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  if (!rows[0]) throw new AppError(404, "not_found", "Document not found");
  return rows[0];
}

const snapshot = (q: Queryable, workspaceId: string, id: string, userId: string, reason: string) =>
  q.query(
    `INSERT INTO document_versions (workspace_id, document_id, title, content, reason, created_by)
     SELECT workspace_id, id, title, content, $3, $4 FROM documents WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id, reason, userId],
  );

export function writingRoutes(router: Router, deps: Deps) {
  const base = "/api/v1/workspaces/:ws/documents";

  router.get(base, (ctx) =>
    inWorkspace(deps, ctx, "viewer", async (q) => {
      const search = (ctx.url.searchParams.get("q") ?? "").slice(0, 100).replace(/[\\%_]/g, "\\$&");
      const offset = Math.max(0, Math.trunc(Number(ctx.url.searchParams.get("offset")) || 0));
      const { rows } = await q.query(
        `SELECT id, title, left(content, 160) AS preview, updated_at AS "updatedAt" FROM documents
          WHERE title ILIKE $1 OR content ILIKE $1 ORDER BY updated_at DESC, id LIMIT 51 OFFSET $2`,
        [`%${search}%`, offset],
      );
      return { documents: rows.slice(0, 50), hasMore: rows.length > 50 };
    }),
  );

  router.post(base, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId }) => {
      const input = await body(ctx, z.object({ title: title.default("Untitled"), content: content.default("") }));
      const { rows } = await q.query(
        `INSERT INTO documents (workspace_id, created_by, title, content) VALUES ($1,$2,$3,$4) RETURNING ${COLUMNS}`,
        [workspaceId, user.id, input.title, input.content],
      );
      return rows[0];
    }),
  );

  router.get(`${base}/:id`, (ctx) => inWorkspace(deps, ctx, "viewer", (q) => find(q, uuid(ctx.params.id))));

  router.patch(`${base}/:id`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId }) => {
      const input = await body(ctx, z.object({ title, content, revision: z.number().int().positive(), checkpoint: z.string().max(60).optional() }));
      const id = uuid(ctx.params.id);
      const current = await find(q, id, true);
      if (current.revision !== input.revision) {
        throw new AppError(409, "conflict", "This document was changed elsewhere", current);
      }
      // Keep the pre-change text when asked, or at most every ten minutes of editing.
      const recent = await q.query("SELECT 1 FROM document_versions WHERE document_id = $1 AND created_at > now() - interval '10 minutes' LIMIT 1", [id]);
      if (input.checkpoint || (!recent.rowCount && current.content && current.content !== input.content)) {
        await snapshot(q, workspaceId, id, user.id, input.checkpoint || "Autosave checkpoint");
      }
      const { rows } = await q.query(
        `UPDATE documents SET title = $2, content = $3, revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, input.title, input.content],
      );
      return rows[0];
    }),
  );

  router.delete(`${base}/:id`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId }) => {
      const id = uuid(ctx.params.id);
      const result = await q.query("DELETE FROM documents WHERE id = $1", [id]);
      if (!result.rowCount) throw new AppError(404, "not_found", "Document not found");
      await audit(q, user.id, "document.deleted", workspaceId, id);
      return { ok: true };
    }),
  );

  router.get(`${base}/:id/versions`, (ctx) =>
    inWorkspace(deps, ctx, "viewer", async (q) => ({
      versions: (
        await q.query(
          `SELECT id, title, content, reason, created_at AS "createdAt" FROM document_versions
            WHERE document_id = $1 ORDER BY created_at DESC LIMIT 50`,
          [uuid(ctx.params.id)],
        )
      ).rows,
    })),
  );

  router.post(`${base}/:id/versions/:version/restore`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId }) => {
      const id = uuid(ctx.params.id);
      await find(q, id, true);
      const { rows } = await q.query("SELECT title, content FROM document_versions WHERE id = $1 AND document_id = $2", [uuid(ctx.params.version), id]);
      if (!rows[0]) throw new AppError(404, "not_found", "Version not found");
      await snapshot(q, workspaceId, id, user.id, "Before restore");
      const updated = await q.query(
        `UPDATE documents SET title = $2, content = $3, revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, rows[0].title, rows[0].content],
      );
      return updated.rows[0];
    }),
  );

  router.get(`${base}/:id/export`, async (ctx) => {
    const format = ctx.url.searchParams.get("format");
    if (format !== "md" && format !== "docx") throw new AppError(422, "validation_failed", "format must be md or docx");
    const doc = await inWorkspace(deps, ctx, "viewer", async (q, { user, workspaceId }) => {
      const found = await find(q, uuid(ctx.params.id));
      await audit(q, user.id, "document.exported", workspaceId, found.id);
      return found;
    });
    const name = encodeURIComponent(`${doc.title.replace(/[^\p{L}\p{N} _.-]/gu, "").trim() || "document"}.${format}`);
    const data = format === "md" ? Buffer.from(doc.content) : await toDocx(doc.title, doc.content);
    ctx.res.writeHead(200, {
      "content-type": format === "md" ? "text/markdown; charset=utf-8" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename*=UTF-8''${name}`,
    });
    ctx.res.end(data);
  });

  const templates = "/api/v1/workspaces/:ws/templates";
  router.get(templates, (ctx) =>
    inWorkspace(deps, ctx, "viewer", async (q) => ({ templates: (await q.query("SELECT id, name, body FROM templates ORDER BY name")).rows })),
  );
  router.post(templates, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { workspaceId }) => {
      const input = await body(ctx, z.object({ name: z.string().trim().min(1).max(100), body: z.string().min(1).max(20_000) }));
      const { rows } = await q.query("INSERT INTO templates (workspace_id, name, body) VALUES ($1,$2,$3) RETURNING id", [workspaceId, input.name, input.body]);
      return rows[0];
    }),
  );
  router.delete(`${templates}/:id`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q) => {
      await q.query("DELETE FROM templates WHERE id = $1", [uuid(ctx.params.id)]);
      return { ok: true };
    }),
  );
}
