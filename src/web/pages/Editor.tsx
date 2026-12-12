import { useEffect, useRef, useState } from "react";
import { api, type Me, type Workspace } from "../api";
import { Assistant, type Target } from "../components/Assistant";
import { Alert, Markdown } from "../components/ui";

type Doc = { id: string; title: string; content: string; revision: number };
type Version = { id: string; title: string; content: string; reason: string; createdAt: string };
type Status = "saved" | "unsaved" | "saving" | "offline" | "conflict" | "error";
const LABEL: Record<Status, string> = { saved: "Saved", unsaved: "Unsaved changes", saving: "Saving…", offline: "Offline: kept on this device", conflict: "Conflict", error: "Not saved" };

const draftStore = {
  read(id: string): { title: string; content: string; revision: number } | null {
    try { return JSON.parse(localStorage.getItem("draft:" + id) ?? "null"); } catch { return null; }
  },
  write(id: string, value: object | null) {
    try { value ? localStorage.setItem("draft:" + id, JSON.stringify(value)) : localStorage.removeItem("draft:" + id); } catch { /* storage blocked */ }
  },
};

export function Editor({ me, workspace, id }: { me: Me; workspace: Workspace; id: string }) {
  const url = `/workspaces/${workspace.id}/documents/${id}`;
  const readOnly = workspace.role === "viewer";
  const [doc, setDoc] = useState<{ title: string; content: string }>();
  const [status, setStatus] = useState<Status>("saved");
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState<{ title: string; content: string } | null>(null);
  const [conflict, setConflict] = useState<Doc>();
  const [view, setView] = useState<"write" | "preview">("write");
  const [panel, setPanel] = useState<"assistant" | "history">("assistant");
  const [versions, setVersions] = useState<Version[]>();
  const area = useRef<HTMLTextAreaElement>(null);
  // Mutable save state, so timers never act on stale values.
  const s = useRef({ title: "", content: "", revision: 0, dirty: false, saving: null as Promise<void> | null, timer: 0, blocked: false });

  function load(d: Doc) {
    Object.assign(s.current, { title: d.title, content: d.content, revision: d.revision, dirty: false, blocked: false });
    setDoc({ title: d.title, content: d.content }); setStatus("saved"); setConflict(undefined);
  }

  useEffect(() => {
    api<Doc>(url).then((d) => {
      load(d);
      const draft = draftStore.read(id);
      if (draft && draft.revision === d.revision && (draft.content !== d.content || draft.title !== d.title)) setRecovery(draft);
    }, (e) => setError(e.message));
    const warn = (e: BeforeUnloadEvent) => { if (s.current.dirty) e.preventDefault(); };
    const online = () => void save();
    addEventListener("beforeunload", warn);
    addEventListener("online", online);
    return () => {
      removeEventListener("beforeunload", warn);
      removeEventListener("online", online);
      clearTimeout(s.current.timer);
      void save();
    };
  }, []);

  async function save(checkpoint?: string): Promise<void> {
    const state = s.current;
    while (state.saving) await state.saving;
    if (readOnly || state.blocked || (!state.dirty && !checkpoint)) return;
    clearTimeout(state.timer);
    const sent = { title: state.title.trim() || "Untitled", content: state.content };
    state.dirty = false;
    setStatus("saving");
    state.saving = api<Doc>(url, "PATCH", { ...sent, revision: state.revision, checkpoint }).then(
      (d) => {
        state.revision = d.revision;
        setError("");
        if (!state.dirty) { draftStore.write(id, null); setStatus("saved"); }
      },
      (e) => {
        state.dirty = true;
        if (e.code === "conflict") { state.blocked = true; setConflict(e.details); setStatus("conflict"); return; }
        setStatus(e.code === "offline" ? "offline" : "error");
        setError(e.message);
        if (e.code === "offline") state.timer = window.setTimeout(() => void save(), 5000);
      },
    ).finally(() => { state.saving = null; });
    await state.saving;
  }

  function change(next: Partial<{ title: string; content: string }>) {
    const state = s.current;
    Object.assign(state, next, { dirty: true });
    setDoc({ title: state.title, content: state.content });
    draftStore.write(id, { title: state.title, content: state.content, revision: state.revision });
    if (state.blocked) return;
    setStatus("unsaved");
    clearTimeout(state.timer);
    state.timer = window.setTimeout(() => void save(), 1000);
  }

  /** Edits through the browser so native undo/redo keeps working. */
  function replaceRange(start: number, end: number, text: string) {
    const el = area.current!;
    el.focus();
    el.setSelectionRange(start, end);
    const ok = text ? document.execCommand("insertText", false, text) : document.execCommand("delete");
    if (!ok) { el.setRangeText(text, start, end, "end"); change({ content: el.value }); }
  }

  function wrap(before: string, after = "") {
    const el = area.current!;
    const { selectionStart: a, selectionEnd: b } = el;
    replaceRange(a, b, before + el.value.slice(a, b) + after);
    el.setSelectionRange(a + before.length, b + before.length);
  }
  function prefix(mark: string) {
    const el = area.current!;
    const start = el.value.lastIndexOf("\n", el.selectionStart - 1) + 1;
    const end = el.selectionEnd;
    replaceRange(start, end, el.value.slice(start, end).split("\n").map((l) => mark + l).join("\n"));
  }

  function getTarget(): Target {
    const el = area.current;
    const all = s.current.content;
    const selected = el && el.selectionEnd > el.selectionStart;
    const start = selected ? el.selectionStart : 0;
    const end = selected ? el.selectionEnd : all.length;
    const text = all.slice(start, end);
    return {
      text,
      label: selected ? "your selection" : "the whole document",
      apply(next) {
        if (readOnly || s.current.content.slice(start, end) !== text) return false;
        setView("write");
        void save("Before AI edit").then(() => setTimeout(() => replaceRange(start, start + text.length, next)));
        return true;
      },
    };
  }

  async function showHistory() {
    setPanel("history"); setVersions(undefined);
    await save();
    api<{ versions: Version[] }>(url + "/versions").then((r) => setVersions(r.versions), (e) => setError(e.message));
  }

  async function restore(version: Version) {
    await save();
    if (s.current.dirty) return setError("Save your current changes before restoring");
    try {
      load(await api<Doc>(`${url}/versions/${version.id}/restore`, "POST"));
      await showHistory();
    } catch (e) { setError((e as Error).message); }
  }

  if (!doc) return <main className="page"><Alert>{error}</Alert>{!error && <p className="muted">Loading…</p>}</main>;
  const words = doc.content.trim() ? doc.content.trim().split(/\s+/).length : 0;
  const tools: [string, string, () => void][] = [
    ["H1", "Heading 1", () => prefix("# ")], ["H2", "Heading 2", () => prefix("## ")],
    ["B", "Bold", () => wrap("**", "**")], ["I", "Italic", () => wrap("_", "_")],
    ["• List", "Bulleted list", () => prefix("- ")], ["1. List", "Numbered list", () => prefix("1. ")],
    ["Quote", "Quotation", () => prefix("> ")], ["Link", "Link", () => wrap("[", "](https://)")],
    ["Table", "Table", () => wrap("\n| Column | Column |\n| --- | --- |\n|  |  |\n")],
    ["Cite", "Footnote-style citation", () => wrap("", " ([source](https://))")],
  ];

  return (
    <main className="editor">
      <section className="sheet">
        <div className="row between wrap no-print">
          <a href="#/documents">← Documents</a>
          <div className="row wrap">
            <span className={`save ${status}`} role="status">{readOnly ? "View only" : LABEL[status]}</span>
            <button className="btn" aria-pressed={view === "preview"} onClick={() => setView(view === "write" ? "preview" : "write")}>{view === "write" ? "Preview" : "Edit"}</button>
            {!readOnly && <button className="btn" onClick={() => void save("Saved version")}>Save version</button>}
            <a className="btn" href={`/api/v1${url}/export?format=docx`} onClick={() => void save()}>DOCX</a>
            <a className="btn" href={`/api/v1${url}/export?format=md`} onClick={() => void save()}>Markdown</a>
            <button className="btn" onClick={() => { setView("preview"); setTimeout(() => print(), 50); }}>Print / PDF</button>
          </div>
        </div>
        <Alert>{error}</Alert>
        {recovery && (
          <Alert tone="warn">
            There are unsaved edits from this device.{" "}
            <button className="btn" onClick={() => { change(recovery); setRecovery(null); }}>Restore them</button>{" "}
            <button className="btn" onClick={() => { draftStore.write(id, null); setRecovery(null); }}>Discard</button>
          </Alert>
        )}
        {conflict && (
          <Alert tone="warn">
            Someone saved a newer version of this document.{" "}
            <button className="btn" onClick={() => { s.current.blocked = false; s.current.revision = conflict.revision; setConflict(undefined); void save("Replaced after conflict"); }}>Keep mine (theirs goes to history)</button>{" "}
            <button className="btn" onClick={() => { draftStore.write(id, null); load(conflict); }}>Discard mine, load theirs</button>
          </Alert>
        )}
        <input className="title" aria-label="Title" maxLength={200} value={doc.title} readOnly={readOnly} onChange={(e) => change({ title: e.target.value })} onBlur={() => void save()} />
        {view === "write" ? <>
          {!readOnly && <div className="toolbar no-print" role="toolbar" aria-label="Formatting">
            {tools.map(([label, name, run]) => <button key={label} className="btn small" aria-label={name} title={name} onClick={run}>{label}</button>)}
          </div>}
          <textarea ref={area} className="body" aria-label="Document text (Markdown)" value={doc.content} readOnly={readOnly} maxLength={500000}
            placeholder="Start writing…" onChange={(e) => change({ content: e.target.value })}
            onKeyDown={(e) => {
              if (!(e.ctrlKey || e.metaKey)) return;
              const key = e.key.toLowerCase();
              if (key === "s") { e.preventDefault(); void save("Saved version"); }
              if (key === "b" && !readOnly) { e.preventDefault(); wrap("**", "**"); }
              if (key === "i" && !readOnly) { e.preventDefault(); wrap("_", "_"); }
            }} />
        </> : <Markdown text={doc.content || "_This document is empty._"} />}
        <small className="muted no-print">{words} words · Markdown</small>
      </section>

      <aside className="panel no-print">
        <div className="row">
          <button className="btn" aria-pressed={panel === "assistant"} onClick={() => setPanel("assistant")}>Assistant</button>
          <button className="btn" aria-pressed={panel === "history"} onClick={() => void showHistory()}>History</button>
        </div>
        <div hidden={panel !== "assistant"}>
          {readOnly ? <p className="muted">Viewers cannot run AI actions.</p> : <Assistant me={me} workspaceId={workspace.id} mode="edit" getTarget={getTarget} />}
        </div>
        {panel === "history" && (!versions ? <p className="muted">Loading…</p> : versions.length === 0 ? <p className="muted">No earlier versions yet.</p> :
          versions.map((v) => (
            <details key={v.id} className="card">
              <summary>{new Date(v.createdAt).toLocaleString()} · {v.reason}</summary>
              <strong>{v.title}</strong>
              <pre>{v.content}</pre>
              {!readOnly && <button className="btn" onClick={() => void restore(v)}>Restore this version</button>}
            </details>
          )))}
      </aside>
    </main>
  );
}
