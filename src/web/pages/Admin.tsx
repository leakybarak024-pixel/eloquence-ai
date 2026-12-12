import { useState } from "react";
import { api, ago } from "../api";
import { Alert, Pill, useLoad } from "../components/ui";

const TABS = ["Overview", "Jobs", "Workspaces", "Webhooks", "Audit"] as const;
type Row = Record<string, unknown>;
const cell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? ago(v) : typeof v === "object" ? JSON.stringify(v) : String(v));

function Table({ rows, action }: { rows: Row[]; action?: (r: Row) => React.ReactNode }) {
  if (!rows.length) return <p className="muted">Nothing to show.</p>;
  const cols = Object.keys(rows[0]!);
  return <div className="scroll"><table><thead><tr>{cols.map((c) => <th key={c}>{c.replace(/_/g, " ")}</th>)}{action && <th />}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}>{cols.map((c) => <td key={c} className="clamp1">{cell(r[c])}</td>)}{action && <td>{action(r)}</td>}</tr>)}</tbody></table></div>;
}

export function Admin() {
  const [tab, setTab] = useState<(typeof TABS)[number]>("Overview");
  const [status, setStatus] = useState("dead");
  const [error, setError] = useState("");
  const path = tab === "Overview" ? "/admin/summary" : tab === "Jobs" ? `/admin/jobs?status=${status}` : `/admin/${tab.toLowerCase()}`;
  const data = useLoad<any>(() => api(path), [path]);
  const rows: Row[] = tab === "Overview" ? [] : data.data?.[tab === "Jobs" ? "jobs" : tab.toLowerCase()] ?? [];
  return (
    <main className="page">
      <h1>Operator console</h1>
      <p className="muted">Counts, job health and audit trail. No customer documents or prompts are shown here, and every view is logged.</p>
      <div className="row wrap" role="tablist">{TABS.map((t) => <button key={t} role="tab" aria-selected={tab === t} className="btn" onClick={() => setTab(t)}>{t}</button>)}
        <button className="btn small" onClick={data.reload}>Refresh</button></div>
      <Alert>{error || data.error}</Alert>
      {!data.data ? <p className="muted">Loading…</p> : tab === "Overview" ? (
        <div className="stats">{Object.entries(data.data as Row).map(([k, v]) => <div key={k} className="card stat"><small className="muted">{k.replace(/_/g, " ")}</small><strong>{cell(v) || "0"}</strong></div>)}</div>
      ) : <>
        {tab === "Jobs" && <div className="row">{["dead", "failed", "queued", "running", "succeeded", "cancelled"].map((s) => <button key={s} className="btn small" aria-pressed={status === s} onClick={() => setStatus(s)}>{s}</button>)}</div>}
        <Table rows={rows} action={tab === "Jobs" && status === "dead" ? (r) => <button className="btn small" onClick={() => api(`/admin/jobs/${r.id}/replay`, "POST").then(data.reload, (e) => setError(e.message))}>Replay</button> : undefined} />
        {tab === "Webhooks" && <p className="muted"><Pill tone="info">tip</Pill> <small>Failed webhooks are re-verified with the provider by the hourly reconcile job.</small></p>}
      </>}
    </main>
  );
}
