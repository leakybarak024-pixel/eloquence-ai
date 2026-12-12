import { useEffect, useRef, useState } from "react";
import { type Me, stream } from "../api";
import { applyChoices, diffWords } from "../../shared/diff";
import type { Flag } from "../../shared/semantic";
import { Alert, Field, Markdown } from "./ui";

const EDIT: [string, string][] = [["rewrite", "Rewrite"], ["clarify", "Clarify"], ["proofread", "Proofread"], ["shorten", "Shorten"], ["expand", "Expand"], ["summarise", "Summarise"], ["restructure", "Restructure"], ["translate", "Translate"]];
const COMPOSE: [string, string][] = [["email", "Email"], ["reply", "Professional reply"], ["proposal", "Proposal"], ["apology", "Apology"], ["negotiation", "Negotiation"], ["feedback", "Feedback"], ["difficult", "Difficult conversation"], ["brainstorm", "Brainstorm"], ["outline", "Outline"], ["speech", "Speech"], ["headline", "Headlines"], ["define", "Define a word"]];
const TONES = ["", "Professional", "Warm", "Direct", "Formal", "Friendly", "Persuasive", "Diplomatic"];

type Result = { text: string; flags: Flag[]; done: boolean; truncated?: boolean; error?: string };

export type Target = { text: string; label: string; apply: (next: string) => boolean };

export function Assistant({ me, workspaceId, mode, getTarget, onUse }: {
  me: Me; workspaceId: string; mode: "edit" | "compose";
  getTarget?: () => Target; onUse?: (text: string) => void;
}) {
  const actions = mode === "edit" ? EDIT : COMPOSE;
  const [action, setAction] = useState(actions[0]![0]);
  const [results, setResults] = useState<Result[]>([]);
  const [target, setTarget] = useState<Target>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const abort = useRef<AbortController>(null);
  useEffect(() => () => abort.current?.abort(), []);

  if (!me.ai.configured) return <Alert tone="info">AI tools are off because this server has no AI provider key. Set AI_API_KEY and restart.</Alert>;
  if (!me.user.verified) return <Alert tone="info">Verify your email address to use AI tools.</Alert>;

  async function run(form: HTMLFormElement) {
    const values = Object.fromEntries(new FormData(form)) as Record<string, string>;
    const current = getTarget?.();
    setTarget(current); setError(""); setResults([]); setBusy(true);
    abort.current = new AbortController();
    const patch = (i: number, change: (r: Result) => Partial<Result>) =>
      setResults((all) => {
        const next = [...all];
        const item = next[i] ?? { text: "", flags: [], done: false };
        next[i] = { ...item, ...change(item) };
        return next;
      });
    try {
      await stream(
        `/workspaces/${workspaceId}/writing/generate`,
        { action, text: current ? current.text : values.text, instructions: values.instructions, tone: values.tone, audience: values.audience, language: values.language ?? "", variants: Number(values.variants) },
        abort.current.signal,
        (e) => {
          if (e.type === "delta") patch(e.variant, (r) => ({ text: r.text + e.text }));
          if (e.type === "done") patch(e.variant, () => ({ done: true, flags: e.flags, truncated: e.truncated }));
          if (e.type === "error") patch(e.variant, () => ({ error: e.message }));
        },
      );
    } catch (e) {
      if (!abort.current.signal.aborted) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="assistant">
      <form onSubmit={(e) => { e.preventDefault(); void run(e.currentTarget); }}>
        <Field label="Action">
          <select value={action} onChange={(e) => setAction(e.target.value)}>{actions.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </Field>
        {mode === "compose" && <>
          <Field label="Goal and context"><textarea name="instructions" rows={4} maxLength={2000} placeholder="What should this achieve? Who is it for, and how do you know them?" /></Field>
          <Field label="Source material (optional)"><textarea name="text" rows={5} maxLength={30000} placeholder="Paste a message you are replying to, notes or facts" /></Field>
        </>}
        <div className="row">
          <Field label="Tone"><select name="tone">{TONES.map((t) => <option key={t} value={t}>{t || "Default"}</option>)}</select></Field>
          <Field label="Alternatives"><select name="variants"><option>1</option><option>2</option><option>3</option></select></Field>
        </div>
        <Field label="Audience"><input name="audience" maxLength={200} placeholder={me.preferences.audience || "Optional"} /></Field>
        {action === "translate" && <Field label="Translate into"><input name="language" required maxLength={40} defaultValue="Kiswahili" /></Field>}
        {mode === "edit" && <Field label="Extra instructions"><textarea name="instructions" rows={2} maxLength={2000} /></Field>}
        <div className="row">
          <button className="btn primary" disabled={busy}>{busy ? "Writing…" : mode === "edit" ? "Run on selection or document" : "Draft"}</button>
          {busy && <button type="button" className="btn" onClick={() => abort.current?.abort()}>Stop</button>}
        </div>
      </form>
      <Alert>{error}</Alert>
      <div aria-live="polite" aria-busy={busy}>
        {results.map((r, i) => r && <ResultCard key={i} result={r} original={target} action={action} onUse={onUse} />)}
      </div>
    </div>
  );
}

function ResultCard({ result, original, action, onUse }: { result: Result; original?: Target; action: string; onUse?: (t: string) => void }) {
  const [review, setReview] = useState(false);
  const [accepted, setAccepted] = useState<boolean[]>([]);
  const [status, setStatus] = useState("");
  const chunks = review && original ? diffWords(original.text, result.text) : [];
  const apply = (text: string) => setStatus(original!.apply(text) ? "Applied. Use undo to revert." : "The document changed since this ran. Run it again.");
  const comparable = result.done && original && action !== "translate" && action !== "summarise";
  let change = 0;
  return (
    <article className="result">
      {original && <small className="muted">From {original.label}</small>}
      {review ? (
        <div className="diff">
          {chunks.map((c, i) => {
            if (c.type === "same") return <span key={i}>{c.text}</span>;
            const n = change++;
            return (
              <button type="button" key={i} className="hunk" aria-pressed={accepted[n] ?? false} title="Toggle this change"
                onClick={() => setAccepted((a) => { const next = [...a]; next[n] = !next[n]; return next; })}>
                {c.before && <del>{c.before}</del>}{c.after && <ins>{c.after}</ins>}
              </button>
            );
          })}
        </div>
      ) : <Markdown text={result.text} />}
      {result.flags.length > 0 && (
        <Alert tone="warn">
          <strong>Check the meaning</strong>
          <ul>{result.flags.map((f, i) => <li key={i}>{f.kind} {f.change}: “{f.value}”</li>)}</ul>
        </Alert>
      )}
      {result.truncated && <Alert tone="warn">This output hit the length limit and is incomplete.</Alert>}
      <Alert>{result.error}</Alert>
      {result.done && (
        <div className="row wrap">
          {original && !review && <button className="btn primary" onClick={() => apply(result.text)}>Replace</button>}
          {comparable && !review && <button className="btn" onClick={() => setReview(true)}>Review changes</button>}
          {review && <>
            <button className="btn" onClick={() => setAccepted(chunks.filter((c) => c.type === "change").map(() => true))}>Select all</button>
            <button className="btn primary" onClick={() => apply(applyChoices(chunks, accepted))}>Apply selected</button>
            <button className="btn" onClick={() => setReview(false)}>Back</button>
          </>}
          <button className="btn" onClick={() => navigator.clipboard.writeText(result.text).then(() => setStatus("Copied"))}>Copy</button>
          {onUse && <button className="btn" onClick={() => onUse(result.text)}>Open in editor</button>}
        </div>
      )}
      <small role="status">{status}</small>
    </article>
  );
}
