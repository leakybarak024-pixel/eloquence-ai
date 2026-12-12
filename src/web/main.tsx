import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Me } from "./api";
import { Alert, Form } from "./components/ui";
import { Auth } from "./pages/Auth";
import { Compose } from "./pages/Compose";
import { createDocument, Documents } from "./pages/Documents";
import { Editor } from "./pages/Editor";
import { Settings } from "./pages/Settings";
import { Research } from "./pages/Research";
import { Knowledge } from "./pages/Knowledge";
import { Admin } from "./pages/Admin";

const parse = () => location.hash.replace(/^#\/?/, "").split("/");
const stored = () => { try { return localStorage.getItem("workspace") ?? ""; } catch { return ""; } };

function App() {
  const [[route = "", param], setRoute] = useState(parse);
  const [me, setMe] = useState<Me | null>();
  const [error, setError] = useState("");
  const [workspaceId, setWorkspaceId] = useState(stored);
  const wasSignedIn = useRef(false);
  if (me) wasSignedIn.current = true;

  const refresh = useCallback(() => api<Me>("/me").then(setMe, (e) => (e.status === 401 ? setMe(null) : setError(e.message))), []);

  useEffect(() => {
    const onHash = () => setRoute(parse());
    // A visitor's first /me call also returns 401: only redirect people who were signed in, so emailed links survive.
    const onSignOut = () => {
      setMe(null);
      if (wasSignedIn.current) location.hash = "#/login";
      wasSignedIn.current = false;
    };
    addEventListener("hashchange", onHash);
    addEventListener("signed-out", onSignOut);
    void refresh();
    return () => { removeEventListener("hashchange", onHash); removeEventListener("signed-out", onSignOut); };
  }, []);

  const workspace = me?.workspaces.find((w) => w.id === workspaceId) ?? me?.workspaces[0];
  const pick = (id: string) => {
    setWorkspaceId(id);
    try { localStorage.setItem("workspace", id); } catch { /* storage blocked */ }
    location.hash = "#/documents";
  };

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && me) {
        e.preventDefault();
        location.hash = "#/documents";
        setTimeout(() => document.querySelector<HTMLInputElement>("input[type=search]")?.focus(), 50);
      }
    };
    addEventListener("keydown", shortcut);
    return () => removeEventListener("keydown", shortcut);
  }, [me]);

  if (error) return <main className="auth"><Alert>{error}</Alert></main>;
  if (me === undefined) return <main className="auth"><p className="muted">Loading…</p></main>;

  // Emailed links work whether or not you are signed in.
  if (route === "verify" && param) {
    return (
      <main className="auth"><div className="card">
        <h1>Verify your email</h1>
        <Form submit="Verify my email" success="Verified. Continue below." onSubmit={async () => { await api("/auth/verify", "POST", { token: param }); await refresh(); }}>{null}</Form>
        <p><a href="#/documents">Continue</a></p>
      </div></main>
    );
  }
  if (!me || !workspace || route === "reset") {
    return <Auth route={["signup", "forgot", "reset"].includes(route) ? route : "login"} token={param}
      signedIn={async () => { await refresh(); if (route !== "invite") location.hash = "#/documents"; }} />;
  }

  const icons: Record<string, string> = {
    documents: "M6 3h9l5 5v13H6zM14 3v6h6", compose: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4", research: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5",
    knowledge: "M4 5h7a3 3 0 0 1 3 3v12a2 2 0 0 0-2-2H4zM20 5h-7", settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3", admin: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
  };
  const nav = (to: string, label: string) => (
    <a href={`#/${to}`} aria-current={(route || "documents") === to ? "page" : undefined}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[to]} /></svg>{label}
    </a>
  );
  return (
    <div className="shell">
      <a className="skip" href="#content" onClick={(e) => { e.preventDefault(); document.getElementById("content")?.focus(); }}>Skip to content</a>
      <nav className="side no-print" aria-label="Main">
        <p className="brand">Eloquence<span>AI</span></p>
        <select aria-label="Workspace" value={workspace.id} onChange={(e) => pick(e.target.value)}>
          {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        {workspace.role !== "viewer" && <button className="btn primary" onClick={() => createDocument(workspace.id).catch((e) => setError(e.message))}>+ New document</button>}
        {nav("documents", "Documents")}
        {nav("compose", "Compose")}
        {nav("research", "Research")}
        {nav("knowledge", "Knowledge")}
        {nav("settings", "Settings")}
        {me.admin && nav("admin", "Operator")}
        <div className="spacer" />
        <small className="muted clamp">{me.user.email}</small>
        <button className="btn" onClick={() => api("/auth/logout", "POST").then(() => window.dispatchEvent(new Event("signed-out")))}>Sign out</button>
      </nav>
      <div id="content" tabIndex={-1} className="content">
        {!me.user.verified && (
          <Alert tone="warn">Verify your email to use AI tools. <button className="btn small" onClick={() => api("/auth/resend-verification", "POST").catch((e) => setError(e.message))}>Resend link</button></Alert>
        )}
        {route === "invite" && param ? (
          <main className="page"><h1>Workspace invitation</h1>
            <Form submit="Accept invitation" onSubmit={async () => { const r = await api("/invitations/accept", "POST", { token: param }); await refresh(); pick(r.workspaceId); }}>{null}</Form>
          </main>
        ) : route === "documents" && param ? <Editor key={workspace.id + param} me={me} workspace={workspace} id={param} />
          : route === "compose" ? <Compose key={workspace.id} me={me} workspace={workspace} />
          : route === "research" ? <Research key={workspace.id} me={me} workspace={workspace} />
          : route === "knowledge" ? <Knowledge key={workspace.id} me={me} workspace={workspace} />
          : route === "admin" && me.admin ? <Admin />
          : route === "settings" ? <Settings me={me} workspace={workspace} refresh={refresh} />
          : <Documents key={workspace.id} workspace={workspace} />}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
