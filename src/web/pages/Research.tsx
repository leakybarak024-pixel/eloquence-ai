import { useState } from "react";
import { api, ago, type Me, type Workspace } from "../api";
import { Alert, Field, Form, Markdown, Pill, usePolling, useLoad } from "../components/ui";

type Job = { id: string; question: string; status: string; stage: string; limitations: string[]; error: string | null; createdAt: string; finishedAt: string | null };
type Detail = Job & { report: string | null; sources: { n: number; url: string; title: string; publisher: string; publishedAt: string | null; retrievedAt: string; status: string; statusDetail: string }[]; claims: { text: string; verdict: string; reason: string }[] };

const STAGES: Record<string, string> = { planning: "Planning searches", searching: "Searching the web", reading: "Reading sources", writing: "Writing the report", verifying: "Checking citations" };
const tone = (s: string) => (s === "succeeded" ? "ok" : s === "failed" ? "error" : s === "cancelled" ? "muted" : "info");

export function Research({ me, workspace }: { me: Me; workspace: Workspace }) {
  const base = `/workspaces/${workspace.id}/research`;
  const [open, setOpen] = useState<string>();
  const list = useLoad<{ research: Job[] }>(() => api(base), [workspace.id]);
  const jobs = list.data?.research ?? [];
  usePolling(jobs.some((j) => j.status === "queued" || j.status === "running"), list.reload);
  const canRun = workspace.role !== "viewer";

  if (!me.features.research) return (
    <main className="page"><h1>Research</h1>
      <div className="empty"><h2>Research is not switched on</h2><p className="muted">The server needs an AI key and a search provider (<code>SEARCH_PROVIDER</code>, <code>SEARCH_API_KEY</code>). Until then this feature stays off rather than showing made-up results.</p></div>
    </main>
  );
  if (open) return <Report base={base} id={open} back={() => { setOpen(undefined); list.reload(); }} />;

  return (
    <main className="page">
      <h1>Deep research</h1>
      <p className="muted">Ask a question. Eloquence searches the web, reads real pages, and writes a report where every claim points to a source you can open. Unsupported statements are flagged, not hidden.</p>
      {canRun && (
        <section className="card hero">
          <Form submit="Start research" success="Started. It runs in the background; you can leave this page." onSubmit={async ({ question, domains }) => {
            await api(base, "POST", { question, domains: (domains ?? "").split(/[\s,]+/).filter(Boolean) });
            list.reload();
          }}>
            <Field label="Research question"><textarea name="question" rows={3} required minLength={5} maxLength={2000} placeholder="e.g. What does current evidence say about four-day work weeks and productivity?" /></Field>
            <Field label="Only use these sites (optional, comma separated)"><input name="domains" placeholder="who.int, nature.com" /></Field>
          </Form>
        </section>
      )}
      <Alert>{list.error}</Alert>
      <h2>Your research</h2>
      {!list.data ? <p className="muted">Loading…</p> : jobs.length === 0 ? (
        <div className="empty"><h2>Nothing yet</h2><p className="muted">Your finished reports appear here, saved with their sources.</p></div>
      ) : (
        <ul className="stack">{jobs.map((j) => (
          <li key={j.id} className="card row between wrap">
            <div className="grow">
              <button className="linklike" onClick={() => setOpen(j.id)}><strong className="clamp">{j.question}</strong></button>
              <small className="muted">{ago(j.createdAt)}{j.status === "running" && j.stage ? ` · ${STAGES[j.stage] ?? j.stage}…` : ""}{j.error ? ` · ${j.error}` : ""}</small>
            </div>
            <Pill tone={tone(j.status)}>{j.status}</Pill>
            {(j.status === "queued" || j.status === "running") && canRun && <button className="btn small" onClick={() => api(`${base}/${j.id}/cancel`, "POST").then(list.reload)}>Cancel</button>}
          </li>))}
        </ul>
      )}
    </main>
  );
}

function Report({ base, id, back }: { base: string; id: string; back: () => void }) {
  const d = useLoad<Detail>(() => api(`${base}/${id}`), [id]);
  const j = d.data;
  usePolling(j?.status === "queued" || j?.status === "running", d.reload);
  const download = () => {
    const url = URL.createObjectURL(new Blob([`# ${j!.question}\n\n${j!.report}`], { type: "text/markdown" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: "research-report.md" });
    a.click(); URL.revokeObjectURL(url);
  };
  return (
    <main className="page two">
      <section>
        <button className="btn small" onClick={back}>← All research</button>
        <h1>{j?.question ?? "Loading…"}</h1>
        <Alert>{d.error}</Alert>
        {j && (j.status === "queued" || j.status === "running") && <div className="card"><div className="spinner" aria-hidden /> <strong>{STAGES[j.stage] ?? "Waiting to start"}…</strong><p className="muted">This takes a few minutes. You can leave and come back.</p></div>}
        {j?.status === "failed" && <Alert>{j.error ?? "Research failed"}</Alert>}
        {j?.report && <article className="card"><Markdown text={j.report} /><div className="row"><button className="btn" onClick={download}>Download Markdown</button><button className="btn" onClick={() => window.print()}>Print / save PDF</button></div></article>}
      </section>
      <aside>
        {j && j.limitations.length > 0 && <Alert tone="warn"><strong>Limits of this report</strong><ul>{j.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul></Alert>}
        {j && j.sources.length > 0 && <div className="card"><h2>Sources</h2><ol className="plain">{j.sources.map((s) => (
          <li key={s.n}><a href={s.url} target="_blank" rel="noopener noreferrer">{s.title || s.url}</a><br />
            <small className="muted">{s.publisher} · retrieved {new Date(s.retrievedAt).toLocaleDateString()}{s.publishedAt ? ` · published ${new Date(s.publishedAt).toLocaleDateString()}` : " · publication date not found"}</small>
            {s.status !== "retrieved" && <><br /><Pill tone="warn">{s.status}</Pill> <small className="muted">{s.statusDetail}</small></>}</li>))}</ol></div>}
        {j && j.claims.length > 0 && <div className="card"><h2>Claim check</h2><p className="muted"><small>An automatic word-match screen, not proof. Read the sources for anything that matters.</small></p>
          {j.claims.map((c, i) => <div key={i} className="claim"><Pill tone={c.verdict === "supported" ? "ok" : "warn"}>{c.verdict === "supported" ? "matched" : "unverified"}</Pill> <small>{c.text}</small></div>)}</div>}
      </aside>
    </main>
  );
}
