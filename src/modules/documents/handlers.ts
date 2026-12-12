import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { Handler } from "../../workers/main";
import { PermanentError } from "../../workers/jobs";
import { chunk } from "../research/extract";
import { docxText } from "./files";
import { makeStorage } from "./storage";
import { scanWithClamd } from "./scan";
import { ocrPdf, TooLong } from "./ocr";
import { createEmbedder, vectorLiteral } from "../ai/embeddings";
import { reserve, settle } from "../usage/ledger";
import { emit } from "../../server/outbox";
import { randomUUID } from "node:crypto";

const PARSER_VERSION = "ingest-2";
const MAX_CHUNKS = 5000;

/** pdftotext (poppler-utils) reads the PDF on stdin; a hard timeout and output cap bound a hostile file. Pages are form-feed separated. */
function pdfPages(data: Buffer): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("pdftotext", ["-layout", "-enc", "UTF-8", "-", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (d: Buffer) => { size += d.length; if (size > 30_000_000) child.kill("SIGKILL"); else out.push(d); });
    child.on("error", () => { clearTimeout(timer); reject(new PermanentError("pdftotext is not installed on the worker")); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new PermanentError("the PDF could not be read (damaged, encrypted or too complex)"));
      resolve(Buffer.concat(out).toString("utf8").split("\f"));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(data);
  });
}

export const documentHandlers: Record<string, Handler> = {
  async "document.ingest"(job, { db, config }) {
    const fileId = String(job.payload.fileId);
    const ws = job.workspaceId;
    if (!ws) throw new PermanentError("job has no workspace");
    // Every query below is scoped by the workspace stored on the job: this role bypasses RLS.
    const file = (await db.query("SELECT id, name, kind, sha256, storage_key AS key FROM document_files WHERE id = $1 AND workspace_id = $2", [fileId, ws])).rows[0];
    if (!file) throw new PermanentError("file no longer exists");
    const setStatus = (status: string, detail = "", extra: { pages?: number } = {}) =>
      db.query("UPDATE document_files SET status = $3, status_detail = $4, page_count = coalesce($5, page_count), parser_version = $6 WHERE id = $1 AND workspace_id = $2",
        [fileId, ws, status, detail.slice(0, 300), extra.pages ?? null, PARSER_VERSION]);
    const storage = makeStorage(config);
    try {
      await setStatus("processing");
      const data = await storage.get(file.key);
      if (createHash("sha256").update(data).digest("hex") !== file.sha256) throw new PermanentError("stored file does not match its checksum");

      if (config.CLAMD_HOST) {
        const scan = await scanWithClamd(data, config.CLAMD_HOST, config.CLAMD_PORT);
        if (scan.status === "infected") { await storage.remove(file.key); await setStatus("infected", "malware detected"); return; }
        if (scan.status === "unavailable") throw new Error(`malware scan unavailable: ${scan.detail}`); // retry with backoff
      } else if (config.ALLOW_UNSCANNED_UPLOADS !== "true") {
        throw new PermanentError("malware scanning is not configured on this server, so the file was not processed");
      }

      let pages: string[];
      if (file.kind === "pdf") pages = await pdfPages(data);
      else if (file.kind === "docx") { try { pages = [docxText(data)]; } catch (e) { throw new PermanentError(`the DOCX could not be read: ${(e as Error).message}`); } }
      else pages = [data.toString("utf8")];

      let note = "";
      if (pages.join("").replace(/\s/g, "").length < 20) {
        if (file.kind !== "pdf") throw new PermanentError("the file contains no text");
        if (config.OCR_PROVIDER !== "model") throw new PermanentError("no extractable text; this looks like a scanned PDF and OCR is not enabled on this server");
        const actor = job.actorId;
        if (!actor) throw new PermanentError("OCR needs a user to bill the usage to");
        // OCR is metered like any other model call: reserve an upper bound, call, settle to actual tokens.
        const runId = randomUUID();
        const reserved = (Math.min(config.OCR_MAX_PAGES, 100) * 3000) + 16000;
        await db.tx({ userId: actor, workspaceId: ws }, (q) => reserve(q, ws, actor, runId, reserved));
        let used = 0;
        try {
          const ocr = await ocrPdf(data, config);
          used = ocr.tokens; pages = ocr.pages;
          note = ocr.truncated ? "Text read by OCR and cut short; check the original." : "Text read by OCR; check it against the original.";
        } catch (e) {
          if (e instanceof TooLong) throw new PermanentError(e.message);
          throw e;
        } finally {
          await db.tx({ userId: actor, workspaceId: ws }, (q) => settle(q, ws, actor, runId, reserved, used)).catch((e: Error) => console.error("settle_failed", e.message));
        }
        if (pages.join("").replace(/\s/g, "").length < 20) throw new PermanentError("OCR could not find readable text in this PDF");
      }
      const rows: { page: number | null; text: string }[] = [];
      pages.forEach((text, i) => { for (const c of chunk(text.trim())) rows.push({ page: file.kind === "pdf" ? i + 1 : null, text: c.text }); });
      if (rows.length > MAX_CHUNKS) throw new PermanentError("the file is too large to index");

      await db.tx({}, async (q) => {
        await q.query("DELETE FROM file_chunks WHERE file_id = $1 AND workspace_id = $2", [fileId, ws]);
        for (let i = 0; i < rows.length; i += 200) {
          const batch = rows.slice(i, i + 200);
          await q.query(
            `INSERT INTO file_chunks (workspace_id, file_id, idx, page, text)
             SELECT $1, $2, x.idx, x.page, x.text FROM unnest($3::int[], $4::int[], $5::text[]) AS x(idx, page, text)`,
            [ws, fileId, batch.map((_, j) => i + j), batch.map((r) => r.page), batch.map((r) => r.text.replaceAll("\0", ""))],
          );
        }
      });
      const embedder = createEmbedder(config);
      if (embedder) {
        try {
          const chunks = (await db.query("SELECT id, text FROM file_chunks WHERE file_id = $1 AND workspace_id = $2 ORDER BY idx", [fileId, ws])).rows;
          const vectors = await embedder.embed(chunks.map((c: any) => c.text));
          await db.tx({}, async (q) => {
            await q.query("DELETE FROM chunk_embeddings WHERE workspace_id = $1 AND chunk_id IN (SELECT id FROM file_chunks WHERE file_id = $2 AND workspace_id = $1)", [ws, fileId]);
            for (let i = 0; i < chunks.length; i += 100) {
              const part = chunks.slice(i, i + 100);
              await q.query(
                `INSERT INTO chunk_embeddings (chunk_id, workspace_id, model, dims, embedding)
                 SELECT x.id, $1, $2, x.dims, x.v::vector FROM unnest($3::bigint[], $4::int[], $5::text[]) AS x(id, dims, v)`,
                [ws, embedder.model, part.map((c: any) => c.id), part.map((_: any, j: number) => vectors[i + j]!.length), part.map((_: any, j: number) => vectorLiteral(vectors[i + j]!))],
              );
            }
          });
        } catch (e) {
          // The file is still usable by keyword; say so rather than pretending semantic search works.
          note = (note + " Keyword search only: semantic indexing failed.").trim();
          console.error(JSON.stringify({ level: "error", msg: "embedding_failed", fileId, error: (e as Error).message }));
        }
      }
      await setStatus("ready", note || (rows.length ? "" : "no passages"), { pages: file.kind === "pdf" ? pages.length : undefined });
      await db.tx({}, (q) => emit(q, "file.ready", ws, { fileId }));
    } catch (error) {
      if (error instanceof PermanentError) { await setStatus("failed", error.message); await db.tx({}, (q) => emit(q, "file.failed", ws, { fileId })).catch(() => {}); }
      else if (job.attempts >= job.maxAttempts) await setStatus("failed", "processing kept failing; try uploading again");
      throw error;
    }
  },
};
