import { useState } from "react";
import { api, type Me, type Workspace } from "../api";
import { Assistant } from "../components/Assistant";
import { Alert, Field, Form, useLoad } from "../components/ui";
import { createDocument } from "./Documents";

export function Compose({ me, workspace }: { me: Me; workspace: Workspace }) {
  const [error, setError] = useState("");
  const base = `/workspaces/${workspace.id}/templates`;
  const templates = useLoad<{ templates: { id: string; name: string; body: string }[] }>(() => api(base), []);
  const canEdit = workspace.role !== "viewer";
  const open = (title: string, text: string) => createDocument(workspace.id, title, text).catch((e) => setError(e.message));
  return (
    <main className="page two">
      <section>
        <h1>Compose</h1>
        <p className="muted">Drafts are never sent anywhere. Copy them or open them in the editor.</p>
        <Alert>{error}</Alert>
        {canEdit ? <Assistant me={me} workspaceId={workspace.id} mode="compose" onUse={(t) => void open("New draft", t)} /> : <p className="muted">Viewers cannot draft.</p>}
      </section>
      <section>
        <h2>Templates</h2>
        <Alert>{templates.error}</Alert>
        {templates.data?.templates.length === 0 && <p className="muted">No saved templates yet.</p>}
        {templates.data?.templates.map((t) => (
          <details className="card" key={t.id}>
            <summary>{t.name}</summary>
            <pre>{t.body}</pre>
            {canEdit && <div className="row">
              <button className="btn" onClick={() => void open(t.name, t.body)}>Use</button>
              <button className="btn" onClick={() => { if (confirm("Delete this template?")) api(`${base}/${t.id}`, "DELETE").then(templates.reload, (e) => setError(e.message)); }}>Delete</button>
            </div>}
          </details>
        ))}
        {canEdit && <details className="card">
          <summary>New template</summary>
          <Form submit="Save template" success="Saved" onSubmit={async (v) => { await api(base, "POST", v); templates.reload(); }}>
            <Field label="Name"><input name="name" required maxLength={100} /></Field>
            <Field label="Text"><textarea name="body" required rows={6} maxLength={20000} /></Field>
          </Form>
        </details>}
      </section>
    </main>
  );
}
