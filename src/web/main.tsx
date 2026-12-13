
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ClerkProvider, useAuth, useClerk } from "@clerk/clerk-react";
import { api, setTokenGetter, type Me } from "./api";
import { Alert, Form } from "./components/ui";
import { Auth } from "./pages/Auth";
import { Compose } from "./pages/Compose";
import { createDocument, Documents } from "./pages/Documents";
import { appearance, Dashboard } from "./pages/Dashboard";
import { Editor } from "./pages/Editor";
import { Settings } from "./pages/Settings";
import { Research } from "./pages/Research";
import { Knowledge } from "./pages/Knowledge";
import { Admin } from "./pages/Admin";
import { SharedJoin } from "./pages/SharedJoin";

const parse = () => location.hash.replace(/^#\/?/, "").split("/");
const stored = () => {
  try { return localStorage.getItem("workspace") ?? ""; }
  catch { return ""; }
};

type AuthState = {
  isLoaded: boolean;
  isSignedIn: boolean;
  getToken: () => Promise<string | null>;
  signOut: () => Promise<unknown>;
};

function App({ auth }: { auth: AuthState }) {
  const [[route = "", param, extra], setRoute] = useState(parse);
  const [me, setMe] = useState<Me | null>();
  const [error, setError] = useState("");
  const [workspaceId, setWorkspaceId] = useState(stored);
  const { isLoaded, isSignedIn, getToken } = auth;
  const signOutRef = useRef(auth.signOut);
  signOutRef.current = auth.signOut;
  // Clerk hands us a new getToken on every update; keep the latest without reloading the app.
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  const refresh = useCallback(
    () => api<Me>("/me").then(setMe, (e) => (
      e.status === 401 ? setMe(null) : setError(e.message)
    )),
    [],
  );

  useEffect(() => {
    if (!isLoaded) return;
    setTokenGetter(() => getTokenRef.current());
    if (isSignedIn) {
      setMe(undefined);
      void refresh();
    } else {
      setMe(null);
    }
  }, [isLoaded, isSignedIn, refresh]);

  useEffect(() => {
    const onHash = () => setRoute(parse());
    const onSignOut = () => {
      void signOutRef.current();
      setMe(null);
    };

    addEventListener("hashchange", onHash);
    addEventListener("signed-out", onSignOut);
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener("signed-out", onSignOut);
    };
  }, []);

  useEffect(() => {
    if (me && (route === "login" || route === "signup" || route === "")) {
      location.hash = "#/dashboard";
    }
  }, [me, route]);

  const look = appearance(me?.preferences.dashboard);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = look.dark ? "dark" : "light";
    root.style.setProperty("--app-accent", look.accent);
    root.style.setProperty("--app-bg", look.background);
  }, [look.dark, look.accent, look.background]);

  const workspace = me?.workspaces.find((w) => w.id === workspaceId) ?? me?.workspaces[0];

  const pick = (id: string) => {
    setWorkspaceId(id);
    try { localStorage.setItem("workspace", id); }
    catch { /* storage blocked */ }
    location.hash = "#/dashboard";
  };

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && me) {
        event.preventDefault();
        location.hash = "#/documents";
        window.setTimeout(() => {
          document.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
        }, 50);
      }
    };

    addEventListener("keydown", shortcut);
    return () => removeEventListener("keydown", shortcut);
  }, [me]);

  if (error) return <main className="auth"><Alert>{error}</Alert></main>;
  if (!isLoaded || me === undefined) return <main className="auth"><p className="muted">Loading…</p></main>;

  if (!me || !workspace) {
    return <Auth route={route === "signup" ? "signup" : "login"} />;
  }

  const icons: Record<string, string> = {
    dashboard: "M3 3h8v8H3zM13 3h8v5h-8zM13 10h8v11h-8zM3 13h8v8H3z",
    documents: "M6 3h9l5 5v13H6zM14 3v6h6",
    compose: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
    research: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5",
    knowledge: "M4 5h7a3 3 0 0 1 3 3v12a2 2 0 0 0-2-2H4zM20 5h-7",
    settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3",
    admin: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
  };

  const nav = (to: string, label: string) => (
    <a href={`#/${to}`} title={label} aria-current={(route || "dashboard") === to ? "page" : undefined}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
        strokeLinejoin="round" aria-hidden="true">
        <path d={icons[to]} />
      </svg>
      <span>{label}</span>
    </a>
  );

  return (
    <div className={`shell dashboard-app-shell ${me.preferences.dashboard?.sidebarCollapsed ? "sidebar-compact" : ""}`}>
      <a className="skip" href="#content" onClick={(event) => {
        event.preventDefault();
        document.getElementById("content")?.focus();
      }}>Skip to content</a>

      <nav className="side no-print" aria-label="Main">
        <p className="brand">Eloquence<span>AI</span></p>

        <label className="workspace-picker-label">
          <span>WORKSPACE</span>
          <select aria-label="Workspace" value={workspace.id} onChange={(event) => pick(event.target.value)}>
            {me.workspaces.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
        </label>

        {workspace.role !== "viewer" && (
          <button className="btn primary" title="New document" onClick={() => createDocument(workspace.id).catch((e) => setError(e.message))}>
            + <span>New document</span>
          </button>
        )}

        <div className="side-nav-group">
          <small className="side-label">WORKSPACE</small>
          {nav("dashboard", "Dashboard")}
          {nav("documents", "Documents")}
          {nav("compose", "Compose")}
          {nav("research", "Research")}
          {nav("knowledge", "Knowledge")}
        </div>

        <div className="spacer" />

        <div className="side-bottom">
          {nav("settings", "Settings")}
          {me.admin && nav("admin", "Operator")}
          <small className="muted clamp">{me.user.email}</small>
          <button className="btn" onClick={() => void auth.signOut()}>Sign out</button>
        </div>
      </nav>

      <div id="content" tabIndex={-1} className="content">
        {route === "invite" && param ? (
          <main className="page">
            <h1>Workspace invitation</h1>
            <Form submit="Accept invitation" onSubmit={async () => {
              const result = await api("/invitations/accept", "POST", { token: param });
              await refresh();
              pick(result.workspaceId);
            }}>{null}</Form>
          </main>
        ) : route === "shared" && param === "join" && extra ? (
          <SharedJoin key={extra} token={extra} />
        ) : route === "shared" && param ? (
          <Editor key={"shared" + param} me={me} id={param} shared />
        ) : route === "documents" && param ? (
          <Editor key={workspace.id + param} me={me} workspace={workspace} id={param} />
        ) : route === "compose" ? (
          <Compose key={workspace.id} me={me} workspace={workspace} />
        ) : route === "research" ? (
          <Research key={workspace.id} me={me} workspace={workspace} />
        ) : route === "knowledge" ? (
          <Knowledge key={workspace.id} me={me} workspace={workspace} />
        ) : route === "admin" && me.admin ? (
          <Admin />
        ) : route === "settings" ? (
          <Settings me={me} workspace={workspace} refresh={refresh} />
        ) : route === "documents" ? (
          <Documents key={workspace.id} workspace={workspace} />
        ) : (
          <Dashboard key={workspace.id} me={me} workspace={workspace} refresh={refresh} />
        )}
      </div>
    </div>
  );
}

function ClerkApp() {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const clerk = useClerk();

  return (
    <App auth={{
      isLoaded,
      isSignedIn: Boolean(isSignedIn),
      getToken: () => getToken(),
      signOut: () => clerk.signOut(),
    }} />
  );
}

// Used only when the server reports no Clerk key, which a real server never does.
const testAuth: AuthState = {
  isLoaded: true,
  isSignedIn: true,
  getToken: async () => null,
  signOut: async () => {},
};

async function start() {
  const root = createRoot(document.getElementById("root")!);
  const { clerkPublishableKey } = await fetch("/api/v1/public-config").then((response) => response.json());

  root.render(
    clerkPublishableKey ? (
      <ClerkProvider publishableKey={clerkPublishableKey} afterSignOutUrl="/">
        <ClerkApp />
      </ClerkProvider>
    ) : (
      <App auth={testAuth} />
    ),
  );
}

void start();
