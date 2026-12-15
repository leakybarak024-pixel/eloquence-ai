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

/** "+254 712 345 678", "0712345678" (taken as Kenyan) or "254712345678" become the digits WhatsApp expects. */
export function whatsappNumber(input: string): string | null {
  let digits = input.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = `254${digits.slice(1)}`;
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

/** Share one document by email, by WhatsApp number, or with a link that can be sent anywhere. */
export function ShareDialog({ workspaceId, docId, title, sender, onClose }: {
  workspaceId: string; docId: string; title: string; sender: string; onClose: () => void;
}) {
  const base = `/workspaces/${workspaceId}/documents/${docId}`;
  const info = useLoad<Info>(() => api(`${base}/shares`), [docId]);
  const [role, setRole] = useState<Role>("viewer");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [fresh, setFresh] = useState<Fresh>();
  const [waUrl, setWaUrl] = useState("");
  const [note, setNote] = useState<{ tone: "ok" | "warn"; text: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setNote(undefined); setWaUrl("");
    try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  const messageFor = (link: Fresh) =>
    `${sender} shared "${title}" with you on Eloquence AI (${link.role === "editor" ? "you can edit it" : "view only"}). Open it here: ${link.url}`;

  /** The current link if it gives the chosen access, otherwise a new one (which turns the old one off). */
  async function linkForRole(): Promise<Fresh> {
    if (fresh && fresh.role === role) return fresh;
    const created = await api<Fresh>(`${base}/link`, "POST", { role });
    setFresh(created);
    info.reload();
    return created;
  }

  const invite = () => run(async () => {
    const to = email.trim();
    const result = await api<{ emailed: boolean }>(`${base}/shares`, "POST", { email: to, role });
    setEmail("");
    setNote(result.emailed
      ? { tone: "ok", text: `Shared with ${to}. We emailed them a link.` }
      : { tone: "warn", text: `${to} now has access, but no email went out (email is not set up on this server, or sending failed). Send them the link with WhatsApp or the buttons below.` });
    info.reload();
  });

  // Opens a WhatsApp chat with that number and the message ready: you only press Send in WhatsApp.
  async function whatsapp() {
    const number = whatsappNumber(phone);
    if (!number) { setError("Enter the full number with country code, for example +254 712 345 678. A number starting with 0 is taken as Kenyan."); return; }
    const tab = window.open("", "_blank"); // opened now, while the click still counts, so the browser does not block it
    await run(async () => {
      try {
        const link = await linkForRole();
        const target = `https://wa.me/${number}?text=${encodeURIComponent(messageFor(link))}`;
        if (tab) { tab.opener = null; tab.location.href = target; }
        else setWaUrl(target);
        setNote({ tone: "ok", text: "WhatsApp is open with the message ready. Press Send there. Whoever opens the link and signs in gets access." });
        setPhone("");
      } catch (e) {
        tab?.close();
        throw e;
      }
    });
  }

  const changeRole = (share: Share, next: Role) => run(async () => {
    await api(`${base}/shares/${share.id}`, "PATCH", { role: next });
    info.reload();
  });

  const remove = (share: Share) => run(async () => {
    await api(`${base}/shares/${share.id}`, "DELETE");
    info.reload();
  });

  const makeLink = () => run(async () => {
    setFresh(await api<Fresh>(`${base}/link`, "POST", { role }));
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

  const message = fresh ? messageFor(fresh) : "";
  const whatsappPick = `https://wa.me/?text=${encodeURIComponent(message)}`;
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
        {waUrl && <p><a className="btn primary" href={waUrl} target="_blank" rel="noopener noreferrer">Open WhatsApp</a></p>}

        {!info.data ? <p className="muted">Loading…</p> : !info.data.canManage ? (
          <p className="muted">Only the person who created this document, or a workspace admin, can change who it is shared with.</p>
        ) : (
          <>
            <label className="field">
              <span>Access for the people you add</span>
              <Level value={role} onChange={setRole} label="Access for the people you add" />
            </label>

            <form onSubmit={(event) => { event.preventDefault(); void invite(); }}>
              <label className="field">
                <span>Send by email</span>
                <input type="email" required autoFocus placeholder="name@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
              </label>
              <button className="btn primary" disabled={busy || !email.trim()}>Share and email</button>
              <small className="muted" style={{ display: "block" }}>They need an Eloquence account with this address; they can sign up for free.</small>
            </form>

            <form className="share-section" onSubmit={(event) => { event.preventDefault(); void whatsapp(); }}>
              <label className="field">
                <span>Send on WhatsApp</span>
                <input type="tel" inputMode="tel" placeholder="+254 712 345 678" value={phone} onChange={(event) => setPhone(event.target.value)} />
              </label>
              <button className="btn primary" disabled={busy || !phone.trim()}>Open WhatsApp chat</button>
              <small className="muted" style={{ display: "block" }}>Opens a chat with this number and the message ready; you press Send. Anyone who opens the link and signs in gets the access chosen above.</small>
            </form>

            <div className="share-section">
              <h3>People with access</h3>
              {info.data.shares.length === 0 ? <p className="muted">Not shared by email with anyone yet.</p> : info.data.shares.map((share) => (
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
              <h3>Or send a link yourself</h3>
              <p className="muted">Creating a new link turns the old one off.</p>
              <div className="row">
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
                    <a className="btn" href={whatsappPick} target="_blank" rel="noopener noreferrer">WhatsApp (pick a contact)</a>
                    <a className="btn" href={mailto}>Email app</a>
                  </div>
                  <small className="muted">Gives “{fresh.role === "editor" ? "can edit" : "can view"}” access until {new Date(fresh.expiresAt).toLocaleDateString()}.</small>
                </>
              ) : info.data.link ? (
                <small className="muted">A link giving “{info.data.link.role === "editor" ? "can edit" : "can view"}” access is active until {new Date(info.data.link.expiresAt).toLocaleDateString()}. For safety it cannot be shown again: create a new one to send it.</small>
              ) : null}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
