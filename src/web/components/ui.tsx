import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export const Alert = ({ children, tone = "error" }: { children: ReactNode; tone?: "error" | "info" | "ok" | "warn" }) =>
  children ? <div className={`alert ${tone}`} role={tone === "error" ? "alert" : "status"}>{children}</div> : null;

/** A form that disables itself while submitting and announces the outcome. */
export function Form({ onSubmit, submit, success, children, danger }: {
  onSubmit: (values: Record<string, string>) => Promise<unknown>; submit: string; success?: string; children: ReactNode; danger?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  async function handle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true); setError(""); setDone(false);
    try {
      await onSubmit(Object.fromEntries(new FormData(form)) as Record<string, string>);
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={handle}>
      {children}
      <Alert>{error}</Alert>
      {done && success && <Alert tone="ok">{success}</Alert>}
      <button className={danger ? "btn danger" : "btn primary"} disabled={busy}>{busy ? "Working…" : submit}</button>
    </form>
  );
}

export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    load().then((d) => live && setData(d), (e) => live && setError(e.message));
    return () => { live = false; };
  }, [...deps, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  return { data, error, reload };
}

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") { node.setAttribute("target", "_blank"); node.setAttribute("rel", "noopener noreferrer"); }
});

export function Markdown({ text }: { text: string }) {
  const html = DOMPurify.sanitize(marked.parse(text, { async: false }), { FORBID_TAGS: ["style", "form", "input", "button", "img"], FORBID_ATTR: ["style"] });
  return <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />;
}

export const Pill = ({ tone, children }: { tone: "ok" | "warn" | "error" | "info" | "muted"; children: ReactNode }) => <span className={`pill ${tone}`}>{children}</span>;

export function Meter({ used, limit, label }: { used: number; limit: number; label: string }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div>
      <div className="row between"><span>{label}</span><span className="muted">{pct}%</span></div>
      <div className="meter" role="progressbar" aria-label={label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><i className={pct >= 90 ? "hot" : ""} style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

/** Re-runs `fn` every `ms` while `active` is true (job progress). */
export function usePolling(active: boolean, fn: () => void, ms = 3000) {
  useEffect(() => {
    if (!active) return;
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  }, [active, ms]);
}
