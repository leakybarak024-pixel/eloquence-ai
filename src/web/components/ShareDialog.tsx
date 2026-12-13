import { useState } from "react";
import { api } from "../api";
import { Alert, useLoad } from "./ui";

type Role = "viewer" | "editor";
type Share = { id: string; email: string; role: Role; name: string | null };
type Info = { canManage: boolean; shares: Share[]; link: { role: Role; expiresAt: string } | null };
type Fresh = { url: string; role: Role; expiresAt: string };

const LEVELS: [Role, string][] = [["viewer", "Can view"], ["editor", "Can edit"]];

function Level({ value, onChange, label }: { value: Role; onChange: (role: Role) => void; label: string }) {
  return (
    <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value as Role)}>
      {LEVELS.map(([role, text]) => <option key={role} value={role}>{text}</option>)}
    </select>
  );
}

/** Share one document by email, or with a link that can be sent through WhatsApp, email or anything else. */
export function ShareDialog({ workspaceId, docId, title, sender, onClose }: {
  workspaceId: string; docId: string; title: string; sender: string; onClose: () => void;
}) {
  const base = `/workspaces/${workspaceId}/documents/${docId}`;
  const info = useLoad<Info>(() => api(`${base}/shares`), [docId]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [linkRole, setLinkRole] = useState<Role>("viewer");
  const [fresh, setFresh] = useState<Fresh>();
  const [note, setNote] = useState<{ tone: "ok" | "warn"; text: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setNote(undefined);
    try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  const invite = () => run(async () => {
    const to = email.trim();
    const result = await api<{ emailed: boolean }>(`${base}/shares`, "POST", { email: to, role });
    setEmail("");
    setNote(result.emailed
      ? { tone: "ok", text: `Shared with ${to}. We emailed them a link.` }
      : { tone: "warn", text: `Shared with ${to}, but the email could not be sent. Create a link below and send it yourself.` });
    info.reload();
  });

  const changeRole = (share: Share, next: Role) => run(async () => {
    await api(`${base}/shares/${share.id}`, "PATCH", { role: next });
    info.reload();
  });

  const remove = (share: Share) => run(async () => {
    await api(`${base}/shares/${share.id}`, "DELETE");
    info.reload();
  });

  const makeLink = () => run(async () => {
    setFresh(await api<Fresh>(`${base}/link`, "POST", { role: linkRole }));
    info.reload();
  });

  const turnOffLink = () => run(async () => {
    await api(`${base}/link`, "DELETE");
    setFresh(undefined);
    info.reload();
  });

  async function copy() {
    try {
      await navigator.clipboard.writeText(fresh!.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copying was blocked. Select the link and copy it yourself.");
    }
  }

  const message = fresh
    ? `${sender} shared "${title}" with you on Eloquence AI (${fresh.role === "editor" ? "you can edit it" : "view only"}). Open it here: ${fresh.url}`
    : "";
  const whatsapp = `https://wa.me/?text=${encodeURIComponent(message)}`;
  const mailto = `mailto:?subject=${encodeURIComponent(`${sender} shared "${title}" with you`)}&body=${encodeURIComponent(`${message}\n\nSign in or sign up to open it.`)}`;

  return (
    <div className="share-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="share-dialog card" role="dialog" aria-modal="true" aria-labelledby="share-title"
        onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
        <div className="row between">
          <h2 id="share-title">Share “{title}”</h2>
          <button className="btn small" onClick={onClose} aria-label="Close sharing">Close</button>
        </div>

        <Alert>{error || info.error}</Alert>
        {note && <Alert tone={note.tone}>{note.text}</Alert>}

        {!info.data ? <p className="muted">Loading…</p> : !info.data.canManage ? (
          <p className="muted">Only the person who created this document, or a workspace admin, can change who it is shared with.</p>
        ) : (
          <>
            <form onSubmit={(event) => { event.preventDefault(); void invite(); }}>
              <label className="field">
                <span>Share with a person by email</span>
                <input type="email" required autoFocus placeholder="name@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
              </label>
              <div className="row">
                <Level value={role} onChange={setRole} label="Access for this person" />
                <button className="btn primary" disabled={busy || !email.trim()}>Share and email</button>
              </div>
              <small className="muted">They get an email with a link. They need an Eloquence account with that address; they can sign up for free.</small>
            </form>

            <div className="share-section">
              <h3>People with access</h3>
              {info.data.shares.length === 0 ? <p className="muted">Not shared with anyone yet.</p> : info.data.shares.map((share) => (
                <div className="share-row" key={share.id}>
                  <span className="grow">
                    <strong>{share.name ?? share.email}</strong>
                    {share.name && <small className="muted clamp1" style={{ display: "block" }}>{share.email}</small>}
                  </span>
                  <Level value={share.role} onChange={(next) => void changeRole(share, next)} label={`Access for ${share.email}`} />
                  <button className="btn small" disabled={busy} onClick={() => void remove(share)} aria-label={`Remove ${share.email}`}>Remove</button>
                </div>
              ))}
            </div>

            <div className="share-section">
              <h3>Send a link (WhatsApp, email or anywhere)</h3>
              <p className="muted">Anyone who opens the link and signs in gets the access you choose. Creating a new link turns the old one off.</p>
              <div className="row">
                <Level value={linkRole} onChange={setLinkRole} label="Access given by the link" />
                <button className="btn" disabled={busy} onClick={() => void makeLink()}>{fresh || info.data.link ? "Create a new link" : "Create link"}</button>
                {info.data.link && <button className="btn" disabled={busy} onClick={() => void turnOffLink()}>Turn link off</button>}
              </div>
              {fresh ? (
                <>
                  <div className="share-link">
                    <input readOnly aria-label="Share link" value={fresh.url} onFocus={(event) => event.currentTarget.select()} />
                  </div>
                  <div className="share-actions">
                    <button className="btn" onClick={() => void copy()}>{copied ? "Copied" : "Copy link"}</button>
                    <a className="btn" href={whatsapp} target="_blank" rel="noopener noreferrer">WhatsApp</a>
                    <a className="btn" href={mailto}>Email</a>
                  </div>
                  <small className="muted">Works until {new Date(fresh.expiresAt).toLocaleDateString()}. Choose who to send it to in WhatsApp or your email app.</small>
                </>
              ) : info.data.link ? (
                <small className="muted">A link that gives “{info.data.link.role === "editor" ? "can edit" : "can view"}” access is active until {new Date(info.data.link.expiresAt).toLocaleDateString()}. For safety it cannot be shown again: create a new one to send it.</small>
              ) : null}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
