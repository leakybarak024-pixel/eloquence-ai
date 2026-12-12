import { useState } from "react";
import { api, type Workspace } from "../api";
import { Alert, Meter, Pill, useLoad } from "../components/ui";

type Billing = { plans: { id: string; name: string; monthlyTokens: number; maxMembers: number; priceMinor: number; currency: string }[]; current: string; checkoutEnabled: boolean; subscription: { status: string; planId: string; periodEnd: string | null } | null };
const money = (id: string, minor: number, cur: string) => (minor > 0 ? new Intl.NumberFormat(undefined, { style: "currency", currency: cur, maximumFractionDigits: 0 }).format(minor / 100) + " / month" : id === "free" ? "Free" : "Not available yet");

export function BillingPanel({ workspace }: { workspace: Workspace }) {
  const base = `/workspaces/${workspace.id}`;
  const billing = useLoad<Billing>(() => api(`${base}/billing`), [workspace.id]);
  const usage = useLoad<{ plan: string; limit: number; used: number }>(() => api(`${base}/usage`), [workspace.id]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const owner = workspace.role === "owner";
  const b = billing.data;

  async function choose(plan: string) {
    setError(""); setBusy(plan);
    try { location.href = (await api<{ url: string }>(`${base}/billing/checkout`, "POST", { plan })).url; }
    catch (e) { setError((e as Error).message); setBusy(""); }
  }
  return <>
    <section className="card narrow">
      <h2>This month</h2>
      {usage.data ? <Meter label={`AI allowance on the ${usage.data.plan} plan`} used={usage.data.used} limit={usage.data.limit} /> : <p className="muted">Loading…</p>}
      <p className="muted"><small>Counted in model tokens across writing, research, document Q&A and OCR. Resets on the 1st (UTC).</small></p>
      {b?.subscription && <p>Subscription: <Pill tone={b.subscription.status === "active" ? "ok" : "warn"}>{b.subscription.status}</Pill>{b.subscription.periodEnd && <small className="muted"> · paid until {new Date(b.subscription.periodEnd).toLocaleDateString()}</small>}</p>}
    </section>
    <Alert>{error || billing.error}</Alert>
    <div className="plans">{b?.plans.map((p) => (
      <section key={p.id} className={`card plan ${p.id === b.current ? "current" : ""}`}>
        <h2>{p.name}</h2>
        <p className="price">{money(p.id, p.priceMinor, p.currency)}</p>
        <ul className="plain"><li>{(p.monthlyTokens / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1 })}M AI tokens a month</li><li>Up to {p.maxMembers} member{p.maxMembers > 1 ? "s" : ""}</li></ul>
        {p.id === b.current ? <Pill tone="ok">Current plan</Pill>
          : p.priceMinor > 0 && b.checkoutEnabled && owner ? <button className="btn primary" disabled={!!busy} onClick={() => void choose(p.id)}>{busy === p.id ? "Opening checkout…" : `Choose ${p.name}`}</button>
          : p.priceMinor > 0 ? <small className="muted">{owner ? "Payments are not set up on this server." : "Only the workspace owner can change plans."}</small> : null}
      </section>))}
    </div>
    <p className="muted"><small>Your plan changes only after the payment provider confirms the payment, not when you return from checkout. That can take a minute.</small></p>
  </>;
}
