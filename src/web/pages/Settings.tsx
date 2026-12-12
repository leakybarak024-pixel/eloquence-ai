import { useState } from "react";
import { api, type Me, type Workspace } from "../api";
import { Alert, Field, Form, useLoad } from "../components/ui";
import { BillingPanel } from "./Billing";

export function Settings({ me, workspace, refresh }: { me: Me; workspace: Workspace; refresh: () => Promise<unknown> }) {
  const [tab, setTab] = useState("Writing");
  return (
    <main className="page">
      <h1>Settings</h1>
      <div className="row wrap" role="tablist">
        {["Writing", "Security", "Workspace", "Billing", "Data"].map((t) => <button key={t} role="tab" aria-selected={tab === t} className="btn" onClick={() => setTab(t)}>{t}</button>)}
      </div>
      {tab === "Writing" && <Writing me={me} refresh={refresh} />}
      {tab === "Security" && <Security me={me} refresh={refresh} />}
      {tab === "Workspace" && <Team me={me} workspace={workspace} refresh={refresh} />}
      {tab === "Billing" && <BillingPanel workspace={workspace} />}
      {tab === "Data" && <Data />}
    </main>
  );
}

function Writing({ me, refresh }: { me: Me; refresh: () => Promise<unknown> }) {
  const p = me.preferences;
  return (
    <section className="card narrow">
      <Form submit="Save" success="Saved" onSubmit={async ({ name, ...preferences }) => { await api("/me", "PATCH", { name, preferences }); await refresh(); }}>
        <Field label="Your name"><input name="name" defaultValue={me.user.name} required maxLength={80} /></Field>
        <Field label="Default tone"><input name="tone" defaultValue={p.tone} maxLength={40} /></Field>
        <Field label="Usual audience"><input name="audience" defaultValue={p.audience} maxLength={200} /></Field>
        <Field label="English variant"><select name="english" defaultValue={p.english ?? "British"}><option>British</option><option>American</option><option>Kenyan</option></select></Field>
        <Field label="Style notes"><textarea name="styleNotes" rows={5} defaultValue={p.styleNotes} maxLength={2000} placeholder="Phrases you like or avoid, sentence length, sign-off…" /></Field>
      </Form>
    </section>
  );
}

function Security({ me, refresh }: { me: Me; refresh: () => Promise<unknown> }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [codes, setCodes] = useState<string[]>();
  const sessions = useLoad<{ sessions: { id: string; userAgent: string; createdAt: string; current: boolean }[] }>(() => api("/sessions"), []);
  return <>
    <section className="card narrow">
      <h2>Two-factor authentication</h2>
      {codes && <Alert tone="warn"><strong>Save these recovery codes now. They are shown once.</strong><pre>{codes.join("\n")}</pre></Alert>}
      {me.user.mfa ? (
        <Form danger submit="Turn off" onSubmit={async (v) => { await api("/mfa/disable", "POST", v); setCodes(undefined); await refresh(); }}>
          <p>Two-factor is on.</p>
          <Field label="Password"><input name="password" type="password" required autoComplete="current-password" /></Field>
        </Form>
      ) : setup ? (
        <Form submit="Confirm code" onSubmit={async (v) => { setCodes((await api("/mfa/enable", "POST", v)).recoveryCodes); setSetup(undefined); await refresh(); }}>
          <p>Add this key to your authenticator app, then enter the 6-digit code.</p>
          <code className="secret">{setup.secret}</code>
          <p><a href={setup.uri}>Open in authenticator app</a></p>
          <Field label="Code"><input name="code" inputMode="numeric" required autoComplete="one-time-code" /></Field>
        </Form>
      ) : (
        <Form submit="Set up" onSubmit={async (v) => setSetup(await api("/mfa/setup", "POST", v))}>
          <Field label="Password"><input name="password" type="password" required autoComplete="current-password" /></Field>
        </Form>
      )}
    </section>
    <section className="card narrow">
      <h2>Signed-in sessions</h2>
      <Alert>{sessions.error}</Alert>
      {sessions.data?.sessions.map((s) => (
        <div className="row between" key={s.id}>
          <div><div className="clamp">{s.userAgent || "Unknown device"}</div><small className="muted">{new Date(s.createdAt).toLocaleString()}{s.current && " · this session"}</small></div>
          {!s.current && <button className="btn small" onClick={() => api(`/sessions/${s.id}`, "DELETE").then(sessions.reload)}>Revoke</button>}
        </div>
      ))}
    </section>
  </>;
}

function Team({ me, workspace, refresh }: { me: Me; workspace: Workspace; refresh: () => Promise<unknown> }) {
  const base = `/workspaces/${workspace.id}`;
  const manage = workspace.role === "owner" || workspace.role === "admin";
  const owner = workspace.role === "owner";
  const [error, setError] = useState("");
  const members = useLoad<{ members: { id: string; name: string; email: string; role: string }[] }>(() => api(base + "/members"), [workspace.id]);
  const usage = useLoad<{ plan: string; limit: number; used: number }>(() => api(base + "/usage"), [workspace.id]);
  const audit = useLoad<{ entries: { id: string; action: string; actor: string | null; createdAt: string }[] }>(() => (manage ? api(base + "/audit") : Promise.resolve({ entries: [] })), [workspace.id]);
  const act = (work: Promise<unknown>) => { setError(""); work.then(members.reload, (e) => setError(e.message)); };
  return <>
    <section className="card narrow">
      <h2>AI usage this month</h2>
      <Alert>{usage.error}</Alert>
      {usage.data && <>
        <progress max={usage.data.limit} value={usage.data.used} aria-label="Allowance used" />
        <p>{usage.data.used.toLocaleString()} of {usage.data.limit.toLocaleString()} tokens · {usage.data.plan} plan</p>
        <p className="muted">The allowance resets on the 1st (UTC). Usage stops at the limit; there are no overage charges.</p>
      </>}
    </section>
    <section className="card narrow">
      <h2>Members</h2>
      <Alert>{error || members.error}</Alert>
      {members.data?.members.map((m) => (
        <div className="row between wrap" key={m.id}>
          <div>{m.name}<br /><small className="muted">{m.email}</small></div>
          {owner && m.id !== me.user.id ? <div className="row">
            <select aria-label={`Role for ${m.name}`} value={m.role} onChange={(e) => act(api(`${base}/members/${m.id}`, "PATCH", { role: e.target.value }))}>
              <option>owner</option><option>admin</option><option>editor</option><option>viewer</option>
            </select>
            <button className="btn small" onClick={() => confirm(`Remove ${m.name}?`) && act(api(`${base}/members/${m.id}`, "DELETE"))}>Remove</button>
          </div> : <span className="muted">{m.role}</span>}
        </div>
      ))}
    </section>
    {manage && <section className="card narrow">
      <h2>Invite someone</h2>
      <Form submit="Send invitation" success="Invitation created" onSubmit={(v) => api(base + "/invitations", "POST", v)}>
        <Field label="Email"><input name="email" type="email" required /></Field>
        <Field label="Role"><select name="role" defaultValue="editor">{owner && <option>admin</option>}<option>editor</option><option>viewer</option></select></Field>
      </Form>
      <h2>Rename workspace</h2>
      <Form submit="Rename" success="Renamed" onSubmit={async (v) => { await api(base, "PATCH", v); await refresh(); }}>
        <Field label="Name"><input name="name" defaultValue={workspace.name} required maxLength={80} /></Field>
      </Form>
    </section>}
    <section className="card narrow">
      <h2>New workspace</h2>
      <Form submit="Create" success="Created. Switch to it from the sidebar." onSubmit={async (v) => { await api("/workspaces", "POST", v); await refresh(); }}>
        <Field label="Name"><input name="name" required maxLength={80} /></Field>
      </Form>
    </section>
    {manage && <section className="card narrow">
      <h2>Audit log</h2>
      <Alert>{audit.error}</Alert>
      {audit.data?.entries.map((e) => <div key={e.id} className="row between"><span>{e.actor ?? "Deleted user"} · {e.action}</span><small className="muted">{new Date(e.createdAt).toLocaleString()}</small></div>)}
    </section>}
  </>;
}

function Data() {
  return <>
    <section className="card narrow">
      <h2>Export your data</h2>
      <p>Your profile and the documents and versions you created, as JSON.</p>
      <a className="btn" href="/api/v1/account/export">Download</a>
    </section>
    <section className="card narrow">
      <h2>Delete account</h2>
      <p>Permanently deletes your account and any workspace only you belong to. Documents in shared workspaces stay with the workspace.</p>
      <Form danger submit="Delete my account" onSubmit={async (v) => {
        if (!confirm("This cannot be undone. Delete your account?")) return;
        await api("/account/delete", "POST", v);
        window.dispatchEvent(new Event("signed-out"));
      }}>
        <Field label="Password"><input name="password" type="password" required autoComplete="current-password" /></Field>
      </Form>
    </section>
  </>;
}
