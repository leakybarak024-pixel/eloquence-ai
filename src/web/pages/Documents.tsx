import { useState } from "react";
import { api, type Workspace } from "../api";
import { Alert, useLoad, usePolling } from "../components/ui";

export async function createDocument(workspaceId: string, title = "Untitled", content = "") {
  const doc = await api<{ id: string }>(`/workspaces/${workspaceId}/documents`, "POST", { title, content });
  location.hash = `#/documents/${doc.id}`;
}

type SharedDoc = { id: string; title: string; preview: string; updatedAt: string; role: "viewer" | "editor"; owner: string | null };

export function Documents({ workspace }: { workspace: Workspace }) {
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState("");
  const base = `/workspaces/${workspace.id}/documents`;
  const list = useLoad<{ documents: { id: string; title: string; preview: string; updatedAt: string }[]; hasMore: boolean }>(
    () => api(`${base}?q=${encodeURIComponent(search)}&offset=${offset}`), [search, offset]);
  const shared = useLoad<{ documents: SharedDoc[] }>(() => api("/shared"), []);
  usePolling(true, shared.reload, 15_000); // new shares and access changes appear without a page reload
  const needle = search.trim().toLowerCase();
  const sharedDocs = (shared.data?.documents ?? []).filter((d) => !needle || d.title.toLowerCase().includes(needle) || d.preview.toLowerCase().includes(needle));
  const canEdit = workspace.role !== "viewer";
  const attempt = (work: Promise<unknown>) => work.catch((e) => setError(e.message));

  return (
    <main className="page">
      <header className="row between wrap">
        <h1>Documents</h1>
        {canEdit && <div className="row">
          <label className="btn">Import .md or .txt
            <input type="file" accept=".md,.txt,text/plain,text/markdown" className="sr" onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              if (file.size > 500_000) return setError("That file is larger than 500 KB");
              void attempt(createDocument(workspace.id, file.name.replace(/\.(md|txt)$/i, "").slice(0, 200) || "Imported", await file.text()));
            }} />
          </label>
          <button className="btn primary" onClick={() => void attempt(createDocument(workspace.id))}>New document</button>
        </div>}
      </header>
      <input type="search" aria-label="Search documents" placeholder="Search titles and text" value={search} onChange={(e) => { setSearch(e.target.value); setOffset(0); }} />
      <Alert>{error || list.error}</Alert>
      {sharedDocs.length > 0 && <h2>My documents</h2>}
      {!list.data ? <p className="muted">Loading…</p> : list.data.documents.length === 0 ? (
        <div className="empty">
          <h2>{search ? "No matches" : "A blank page, ready when you are"}</h2>
          <p className="muted">{search ? "Try different words." : canEdit ? "Create a document or import a text file." : "Nothing has been shared here yet."}</p>
        </div>
      ) : (
        <ul className="grid">
          {list.data.documents.map((d) => (
            <li key={d.id} className="card">
              <a href={`#/documents/${d.id}`}><strong>{d.title}</strong></a>
              <p className="muted clamp">{d.preview || "Empty"}</p>
              <div className="row between">
                <small className="muted">{new Date(d.updatedAt).toLocaleDateString()}</small>
                {canEdit && <button className="btn small" aria-label={`Delete ${d.title}`} onClick={() => {
                  if (confirm(`Permanently delete "${d.title}" and its history?`)) void attempt(api(`${base}/${d.id}`, "DELETE").then(list.reload));
                }}>Delete</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {sharedDocs.length > 0 && (
        <>
          <h2>Shared with me</h2>
          <ul className="grid">
            {sharedDocs.map((d) => (
              <li key={d.id} className="card">
                <a href={`#/shared/${d.id}`}><strong>{d.title}</strong></a>
                <p className="muted clamp">{d.preview || "Empty"}</p>
                <div className="row between">
                  <span className="share-badge">{d.role === "editor" ? "Can edit" : "Can view"}</span>
                  <small className="muted clamp1">{d.owner ? `from ${d.owner}` : ""}</small>
                </div>
                <div className="row between">
                  <small className="muted">{new Date(d.updatedAt).toLocaleDateString()}</small>
                  <button className="btn small" aria-label={`Remove ${d.title} from my list`} onClick={() => {
                    if (confirm(`Remove "${d.title}" from your shared documents? You will lose access.`)) void attempt(api(`/shared/${d.id}`, "DELETE").then(shared.reload));
                  }}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="row">
        {offset > 0 && <button className="btn" onClick={() => setOffset(offset - 50)}>Previous</button>}
        {list.data?.hasMore && <button className="btn" onClick={() => setOffset(offset + 50)}>Next</button>}
      </div>
    </main>
  );
}
