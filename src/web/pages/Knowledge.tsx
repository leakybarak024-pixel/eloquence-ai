import { useRef, useState } from "react";
import { api, ago, upload, type Me, type Workspace } from "../api";
import { Alert, Pill, usePolling, useLoad } from "../components/ui";

type FileRow = { id: string; name: string; kind: string; sizeBytes: number; status: string; statusDetail: string; pageCount: number | null; createdAt: string };
type Answer = { found: boolean; answer: string; references: { ref: string; fileName: string; page: number | null; excerpt: string }[] };
const tone = (s: string) => (s === "ready" ? "ok" : s === "failed" || s === "infected" ? "error" : "info");
const size = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

export function Knowledge({ me, workspace }: { me: Me; workspace: Workspace }) {
  const base = `/workspaces/${workspace.id}`;
  const files = useLoad<{ files: FileRow[] }>(() => api(`${base}/files`), [workspace.id]);
  const rows = files.data?.files ?? [];
  usePolling(rows.some((f) => ["quarantined", "processing"].includes(f.status)), files.reload, 2500);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [answer, setAnswer] = useState<Answer>();
  const [asking, setAsking] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const canEdit = workspace.role !== "viewer";
  const ready = rows.filter((f) => f.status === "ready");

  async function add(list: FileList | File[]) {
    setError(""); setBusy(true);
    try { for (const f of Array.from(list)) await upload(`${base}/files?name=${encodeURIComponent(f.name)}`, f); } catch (e) { setError((e as Error).message); }
    setBusy(false); files.reload();
  }
  async function ask(question: string, mode: "ask" | "search") {
    setError(""); setAsking(true); setAnswer(undefined);
    try {
      const body = { question, fileIds: selected.length ? selected : undefined };
      if (mode === "ask") setAnswer(await api(`${base}/knowledge/ask`, "POST", body));
      else {
        const r = await api<{ results: { fileName: string; page: number | null; text: string }[] }>(`${base}/knowledge/search`, "POST", body);
        setAnswer({ found: r.results.length > 0, answer: r.results.length ? "" : "No matching passages.", references: r.results.map((x, i) => ({ ref: `${i + 1}`, fileName: x.fileName, page: x.page, excerpt: x.text.slice(0, 400) })) });
      }
    } catch (e) { setError((e as Error).message); }
    setAsking(false);
  }

  if (!me.features.uploads) return (
    <main className="page"><h1>Knowledge</h1>
      <div className="empty"><h2>Uploads are not switched on</h2><p className="muted">Uploads need a malware scanner (<code>CLAMD_HOST</code>). They stay off rather than accepting files nobody checked.</p></div>
    </main>
  );

  return (
    <main className="page two">
      <section>
        <h1>Knowledge</h1>
        <p className="muted">Upload PDF, DOCX, TXT or Markdown. Ask questions and get answers that cite the file and page{me.features.semanticSearch ? ", matched by meaning as well as keywords" : " (keyword matching; semantic search is off)"}.</p>
        {canEdit && (
          <div className={`drop ${drag ? "over" : ""}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); void add(e.dataTransfer.files); }}>
            <p><strong>{busy ? "Uploading…" : "Drop files here"}</strong></p>
            <button className="btn" disabled={busy} onClick={() => input.current?.click()}>Choose files</button>
            <input ref={input} type="file" multiple className="sr" accept=".pdf,.docx,.txt,.md" onChange={(e) => e.target.files && void add(e.target.files)} />
            <small className="muted">Up to 20 MB each. Files are scanned before they are read.</small>
          </div>
        )}
        <Alert>{error || files.error}</Alert>
        {rows.length === 0 && files.data ? <div className="empty"><h2>No files yet</h2><p className="muted">Add a file and ask it something.</p></div> : (
          <ul className="stack">{rows.map((f) => (
            <li key={f.id} className="card row between wrap">
              <label className="row grow"><input type="checkbox" disabled={f.status !== "ready"} checked={selected.includes(f.id)} onChange={(e) => setSelected((s) => (e.target.checked ? [...s, f.id] : s.filter((x) => x !== f.id)))} aria-label={`Only search ${f.name}`} style={{ width: "auto" }} />
                <span><strong className="clamp">{f.name}</strong><small className="muted"> {f.kind.toUpperCase()} · {size(f.sizeBytes)}{f.pageCount ? ` · ${f.pageCount} pages` : ""} · {ago(f.createdAt)}</small>
                  {f.statusDetail && <><br /><small className={f.status === "failed" ? "danger-text" : "muted"}>{f.statusDetail}</small></>}</span></label>
              <Pill tone={tone(f.status)}>{f.status === "quarantined" ? "scanning" : f.status}</Pill>
              {canEdit && <button className="btn small danger" onClick={() => confirm(`Delete ${f.name} and everything indexed from it?`) && api(`${base}/files/${f.id}`, "DELETE").then(files.reload, (e) => setError(e.message))}>Delete</button>}
            </li>))}
          </ul>
        )}
      </section>
      <aside>
        <div className="card">
          <h2>Ask your files</h2>
          <form onSubmit={(e) => { e.preventDefault(); const q = String(new FormData(e.currentTarget).get("q") ?? ""); void ask(q, (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "search" ? "search" : "ask"); }}>
            <textarea name="q" rows={3} required minLength={3} maxLength={1000} placeholder={ready.length ? "What is the notice period?" : "Upload a file first"} disabled={!ready.length} aria-label="Question" />
            <div className="row"><button className="btn primary" name="mode" value="ask" disabled={!ready.length || asking || !me.ai.configured}>{asking ? "Thinking…" : "Ask"}</button>
              <button className="btn" name="mode" value="search" disabled={!ready.length || asking}>Find passages</button></div>
            {selected.length > 0 && <small className="muted">Searching {selected.length} selected file{selected.length > 1 ? "s" : ""}. <button type="button" className="linklike" onClick={() => setSelected([])}>Clear</button></small>}
            {!me.ai.configured && <small className="muted">Asking needs an AI key on the server; “Find passages” works without one.</small>}
          </form>
          {answer && (
            <div className="result">
              {!answer.found && <Alert tone="info">{answer.answer}</Alert>}
              {answer.found && answer.answer && <p className="diff">{answer.answer}</p>}
              {answer.references.map((r) => <blockquote key={r.ref}><strong>[{r.ref}] {r.fileName}{r.page ? `, page ${r.page}` : ""}</strong><br /><small className="muted">{r.excerpt}…</small></blockquote>)}
            </div>
          )}
        </div>
      </aside>
    </main>
  );
}
