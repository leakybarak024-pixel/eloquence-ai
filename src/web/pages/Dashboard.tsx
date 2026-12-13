
import { useMemo, useState } from "react";
import { api, ago, type Me, type Workspace } from "../api";
import { Alert, useLoad } from "../components/ui";
import { createDocument } from "./Documents";

type DashboardPreferences = {
  theme?: "light" | "dark" | "system";
  preset?: "sunset" | "arctic" | "midnight" | "minimal" | "aurora";
  accent?: "coral" | "magenta" | "violet" | "blue" | "teal";
  background?: string;
  density?: "compact" | "comfortable" | "spacious";
  layout?: "focus" | "balanced" | "creative" | "research";
  glass?: number;
  blur?: number;
  radius?: number;
  sidebarCollapsed?: boolean;
  widgets?: {
    overview?: boolean;
    recent?: boolean;
    activity?: boolean;
    usage?: boolean;
    team?: boolean;
    quickActions?: boolean;
  };
};

type DocumentItem = {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
};

type Usage = { plan: string; limit: number; used: number };
type Member = { id: string; name: string; email: string; role: string };

const defaults: Required<DashboardPreferences> = {
  theme: "light",
  preset: "sunset",
  accent: "coral",
  background: "#F4EEF0",
  density: "comfortable",
  layout: "balanced",
  glass: 72,
  blur: 18,
  radius: 22,
  sidebarCollapsed: false,
  widgets: {
    overview: true,
    recent: true,
    activity: true,
    usage: true,
    team: true,
    quickActions: true,
  },
};

const backgrounds = [
  { name: "Pearl", value: "#F4EEF0" },
  { name: "Rose", value: "#FBE3EC" },
  { name: "Lavender", value: "#F0ECFA" },
  { name: "Cream", value: "#F6F0E8" },
  { name: "Arctic", value: "#F2F7FC" },
  { name: "Midnight", value: "#22141C" },
];

const accents = [
  { name: "Coral", value: "coral", color: "#E8318F" },
  { name: "Magenta", value: "magenta", color: "#D12A7D" },
  { name: "Violet", value: "violet", color: "#8E5CF0" },
  { name: "Blue", value: "blue", color: "#567DFF" },
  { name: "Teal", value: "teal", color: "#159D91" },
] as const;

const widgetNames = [
  ["overview", "Overview statistics"],
  ["quickActions", "Quick actions"],
  ["recent", "Recent documents"],
  ["activity", "Writing activity"],
  ["usage", "AI usage"],
  ["team", "Workspace team"],
] as const;

/** Colours for the whole app, taken from the saved appearance settings. */
export function appearance(saved: DashboardPreferences = {}) {
  const theme = saved.theme ?? defaults.theme;
  const background = saved.background || defaults.background;
  const dark = theme === "dark" || background === "#22141C" ||
    (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const accent = accents.find((item) => item.value === saved.accent)?.color ?? "#E8318F";
  return { dark, accent, background: dark ? "#22141C" : background };
}

function Icon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3zM19 16l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1 1-2.5z",
    file: "M6 3h8l5 5v13H6zM14 3v6h5",
    search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5",
    chart: "M4 19V5M4 19h17M8 15l4-5 4 3 5-7",
    settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3",
    users: "M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM20 8v6M23 11h-6",
    arrow: "M5 12h14M13 6l6 6-6 6",
    clock: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2",
    plus: "M12 5v14M5 12h14",
    close: "M18 6L6 18M6 6l12 12",
    sliders: "M4 7h16M4 17h16M9 4v6M15 14v6",
  };

  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.sparkle} />
    </svg>
  );
}

function Donut({ value, label }: { value: number; label: string }) {
  const circumference = 2 * Math.PI * 43;
  const offset = circumference * (1 - Math.min(100, value) / 100);

  return (
    <div className="dash-donut-wrap">
      <svg viewBox="0 0 110 110" role="img" aria-label={`${value}% ${label}`}>
        <circle
          cx="55"
          cy="55"
          r="43"
          fill="none"
          stroke="rgba(142,92,120,.12)"
          strokeWidth="10"
        />
        <circle
          cx="55"
          cy="55"
          r="43"
          fill="none"
          stroke="url(#dash-donut-gradient)"
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 55 55)"
        />
        <defs>
          <linearGradient id="dash-donut-gradient" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#E8318F" />
            <stop offset="100%" stopColor="#5A3040" />
          </linearGradient>
        </defs>
        <text x="55" y="53" textAnchor="middle" className="dash-chart-number">
          {value}%
        </text>
        <text x="55" y="68" textAnchor="middle" className="dash-chart-label">
          {label}
        </text>
      </svg>
    </div>
  );
}

function ActivityChart({ documents }: { documents: DocumentItem[] }) {
  const days = useMemo(() => {
    const today = new Date();

    return Array.from({ length: 7 }, (_, index) => {
      const day = new Date(today);
      day.setDate(today.getDate() - (6 - index));

      const key = day.toLocaleDateString();

      return {
        label: day.toLocaleDateString(undefined, { weekday: "short" }),
        count: documents.filter(
          (doc) => new Date(doc.updatedAt).toLocaleDateString() === key,
        ).length,
      };
    });
  }, [documents]);

  const max = Math.max(1, ...days.map((day) => day.count));

  return (
    <div
      className="dash-bars"
      aria-label="Documents updated in the last seven days"
    >
      {days.map((day, index) => (
        <div className="dash-bar-column" key={day.label}>
          <span className="dash-bar-value">{day.count || ""}</span>
          <div className="dash-bar-track">
            <div
              className={`dash-bar ${index === 6 ? "highlight" : ""}`}
              style={{
                height: `${Math.max(5, (day.count / max) * 100)}%`,
              }}
            />
          </div>
          <span className="dash-bar-label">{day.label}</span>
        </div>
      ))}
    </div>
  );
}

function Gauge({ value }: { value: number }) {
  return (
    <div className="dash-gauge">
      <svg
        viewBox="0 0 220 125"
        role="img"
        aria-label={`${value}% workspace allowance used`}
      >
        <path
          d="M25 105 A85 85 0 0 1 195 105"
          fill="none"
          stroke="rgba(142,92,120,.13)"
          strokeWidth="15"
          strokeLinecap="round"
        />
        <path
          d="M25 105 A85 85 0 0 1 195 105"
          fill="none"
          stroke="#8E5CF0"
          strokeWidth="15"
          strokeLinecap="round"
          pathLength="100"
          strokeDasharray={`${Math.min(100, value)} 100`}
        />
        <text x="110" y="91" textAnchor="middle" className="dash-gauge-number">
          {value}%
        </text>
        <text x="110" y="111" textAnchor="middle" className="dash-chart-label">
          of allowance used
        </text>
      </svg>
    </div>
  );
}

export function Dashboard({
  me,
  workspace,
  refresh,
}: {
  me: Me;
  workspace: Workspace;
  refresh: () => Promise<unknown>;
}) {
  const saved = (me.preferences.dashboard ?? {}) as DashboardPreferences;

  const [prefs, setPrefs] = useState<Required<DashboardPreferences>>(() => ({
    ...defaults,
    ...saved,
    widgets: { ...defaults.widgets, ...saved.widgets },
  }));

  const [studioOpen, setStudioOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [tab, setTab] = useState<"overview" | "workspace">("overview");
  const [search, setSearch] = useState("");

  const base = `/workspaces/${workspace.id}`;

  const documents = useLoad<{ documents: DocumentItem[]; hasMore: boolean }>(
    () => api(`${base}/documents?offset=0`),
    [workspace.id],
  );

  // Search results are loaded separately so typing doesn't change the statistics and chart.
  const results = useLoad<{ documents: DocumentItem[] }>(
    () => api(`${base}/documents?q=${encodeURIComponent(search)}&offset=0`),
    [workspace.id, search],
  );
  const [createError, setCreateError] = useState("");

  const usage = useLoad<Usage>(() => api(`${base}/usage`), [workspace.id]);

  const members = useLoad<{ members: Member[] }>(
    () => api(`${base}/members`),
    [workspace.id],
  );

  const docs = documents.data?.documents ?? [];
  const totalDocs = docs.length;
  const matches = results.data?.documents ?? [];

  const usagePercent = usage.data?.limit
    ? Math.min(
        100,
        Math.round((usage.data.used / usage.data.limit) * 100),
      )
    : 0;

  const update = <
    K extends keyof Required<DashboardPreferences>,
  >(
    key: K,
    value: Required<DashboardPreferences>[K],
  ) => {
    setPrefs((old) => ({ ...old, [key]: value }));
    setSaveMessage("Unsaved changes");
  };

  const updateWidget = (
    key: keyof Required<DashboardPreferences>["widgets"],
    value: boolean,
  ) => {
    setPrefs((old) => ({
      ...old,
      widgets: { ...old.widgets, [key]: value },
    }));

    setSaveMessage("Unsaved changes");
  };

  async function saveAppearance() {
    setSaving(true);
    setSaveMessage("");

    try {
      await api("/me", "PATCH", {
        preferences: { dashboard: prefs },
      });

      await refresh();
      setSaveMessage("Your appearance settings have been saved.");
    } catch (error) {
      setSaveMessage((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function resetAppearance() {
    setPrefs(defaults);
    setSaveMessage(
      "Default settings restored. Save to apply them to your account.",
    );
  }

  const isDark = appearance(prefs).dark;

  const accent =
    accents.find((item) => item.value === prefs.accent)?.color ?? "#E8318F";

  const background = prefs.background || "#F4EEF0";

  const style = {
    "--dash-accent": accent,
    "--dash-bg": background,
    "--dash-glass": prefs.glass / 100,
    "--dash-blur": `${prefs.blur}px`,
    "--dash-radius": `${prefs.radius}px`,
  } as React.CSSProperties;

  return (
    <main
      className={`page dash-page ${isDark ? "dash-dark" : ""} dash-density-${prefs.density} dash-layout-${prefs.layout} dash-preset-${prefs.preset}`}
      style={style}
    >
      <div className="dash-glow dash-glow-one" />
      <div className="dash-glow dash-glow-two" />

      <header className="dash-heading">
        <div>
          <div className="dash-eyebrow">
            ELOQUENCE AI · YOUR CREATIVE SPACE
          </div>
          <h1>
            Hello, {me.user.name.split(" ")[0] || "Creative"} <span>✦</span>
          </h1>
          <p className="dash-subtitle">
            A little space to think, write and make progress.
          </p>
        </div>

        <div className="dash-header-actions">
          <button
            className="dash-icon-button"
            title="Search documents"
            onClick={() => {
              document.querySelector<HTMLInputElement>(".dash-search")?.focus();
            }}
          >
            <Icon name="search" />
          </button>

          <button
            className="dash-customize-button"
            onClick={() => setStudioOpen(true)}
          >
            <Icon name="sliders" /> Customize
          </button>

          {workspace.role !== "viewer" && (
            <button
              className="dash-primary-button"
              onClick={() => {
                setCreateError("");
                createDocument(workspace.id).catch((e) => setCreateError(e.message));
              }}
            >
              <Icon name="plus" /> New document
            </button>
          )}
        </div>
      </header>

      <Alert>{createError}</Alert>

      <div className="dash-toolbar">
        <div className="dash-tabs" role="tablist" aria-label="Dashboard view">
          <button
            role="tab"
            aria-selected={tab === "overview"}
            onClick={() => setTab("overview")}
          >
            Overview
          </button>

          <button
            role="tab"
            aria-selected={tab === "workspace"}
            onClick={() => setTab("workspace")}
          >
            Workspace
          </button>
        </div>

        <div className="dash-workspace-label">
          <span className="dash-status-dot" />
          {workspace.name}
          <span className="dash-role">{workspace.role}</span>
        </div>
      </div>

      {tab === "overview" ? (
        <div className="dash-overview">
          {prefs.widgets.overview && (
            <section
              className="dash-stats-grid"
              aria-label="Workspace overview"
            >
              <article className="dash-glass-card dash-stat-card">
                <span className="dash-stat-icon">
                  <Icon name="file" />
                </span>
                <span className="dash-stat-label">Documents loaded</span>
                <strong>{documents.data ? totalDocs : "—"}</strong>
                <small>
                  {documents.data?.hasMore
                    ? "Showing latest 50"
                    : "In this workspace"}
                </small>
              </article>

              <article className="dash-glass-card dash-stat-card">
                <span className="dash-stat-icon violet">
                  <Icon name="sparkle" />
                </span>
                <span className="dash-stat-label">AI assistant</span>
                <strong>
                  {me.ai.configured ? "Ready" : "Not configured"}
                </strong>
                <small>
                  {me.ai.configured
                    ? "Available in your workspace"
                    : "AI service not configured"}
                </small>
              </article>

              <article className="dash-glass-card dash-stat-card">
                <span className="dash-stat-icon peach">
                  <Icon name="users" />
                </span>
                <span className="dash-stat-label">Workspace members</span>
                <strong>{members.data?.members.length ?? "—"}</strong>
                <small>{workspace.role} access</small>
              </article>

              <article className="dash-glass-card dash-stat-card">
                <span className="dash-stat-icon lavender">
                  <Icon name="chart" />
                </span>
                <span className="dash-stat-label">Current plan</span>
                <strong className="dash-plan-name">
                  {usage.data?.plan ?? workspace.plan}
                </strong>
                <small>Workspace subscription</small>
              </article>
            </section>
          )}

          {prefs.widgets.quickActions && (
            <section className="dash-section dash-tools">
              <div className="dash-section-heading">
                <div>
                  <span className="dash-eyebrow">GET STARTED</span>
                  <h2>Your creative tools</h2>
                </div>
              </div>

              <div className="dash-quick-grid">
                <a href="#/compose" className="dash-quick-card">
                  <span className="dash-quick-icon">
                    <Icon name="sparkle" />
                  </span>
                  <strong>Writing Studio</strong>
                  <small>Draft, refine and improve your writing</small>
                  <span className="dash-quick-arrow">
                    <Icon name="arrow" />
                  </span>
                </a>

                <a href="#/research" className="dash-quick-card dash-quick-research">
                  <span className="dash-quick-icon violet">
                    <Icon name="search" />
                  </span>
                  <strong>Research</strong>
                  <small>Explore ideas and gather useful sources</small>
                  <span className="dash-quick-arrow">
                    <Icon name="arrow" />
                  </span>
                </a>

                <a href="#/knowledge" className="dash-quick-card">
                  <span className="dash-quick-icon peach">
                    <Icon name="file" />
                  </span>
                  <strong>Knowledge</strong>
                  <small>Work with your uploaded reference material</small>
                  <span className="dash-quick-arrow">
                    <Icon name="arrow" />
                  </span>
                </a>
              </div>
            </section>
          )}

          <section className="dash-bento-grid">
            {prefs.widgets.activity && (
              <article className="dash-glass-card dash-chart-card dash-span-7 dash-w-activity">
                <div className="dash-card-heading">
                  <div>
                    <span className="dash-eyebrow">YOUR WORKFLOW</span>
                    <h2>Writing activity</h2>
                  </div>
                  <span className="dash-card-tag">Last 7 days</span>
                </div>

                <ActivityChart documents={docs} />

                <p className="dash-footnote">
                  Based on the update dates of documents currently loaded from
                  your workspace.
                </p>
              </article>
            )}

            {prefs.widgets.usage && (
              <article className="dash-glass-card dash-span-5 dash-w-usage">
                <div className="dash-card-heading">
                  <div>
                    <span className="dash-eyebrow">AI WORKSPACE</span>
                    <h2>Usage overview</h2>
                  </div>
                  <span className="dash-card-tag">This month</span>
                </div>

                {usage.data ? (
                  <>
                    <div className="dash-usage-content">
                      <Donut value={usagePercent} label="used" />

                      <div className="dash-usage-copy">
                        <strong>
                          {usage.data.used.toLocaleString()}
                        </strong>
                        <span>tokens used</span>
                        <small>
                          of {usage.data.limit.toLocaleString()} available
                        </small>
                      </div>
                    </div>

                    <div className="dash-progress-track">
                      <span style={{ width: `${usagePercent}%` }} />
                    </div>

                    <p className="dash-footnote">
                      {usage.data.plan} plan · Allowance resets on the 1st
                      (UTC).
                    </p>
                  </>
                ) : (
                  <p className="dash-muted">
                    {usage.error || "Loading usage information…"}
                  </p>
                )}
              </article>
            )}

            {prefs.widgets.recent && (
              <article className="dash-glass-card dash-span-7 dash-w-recent">
                <div className="dash-card-heading">
                  <div>
                    <span className="dash-eyebrow">YOUR WRITING</span>
                    <h2>Recent documents</h2>
                  </div>

                  <a href="#/documents" className="dash-text-link">
                    View all <Icon name="arrow" />
                  </a>
                </div>

                <input
                  className="dash-search"
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search your documents…"
                  aria-label="Search documents"
                />

                <Alert>{results.error}</Alert>

                {results.data && matches.length === 0 ? (
                  <div className="dash-empty">
                    <span>✧</span>
                    <strong>
                      {search
                        ? "No matching documents"
                        : "Your next idea starts here."}
                    </strong>
                    <small>
                      {search
                        ? "Try another search."
                        : "Create your first document to see it here."}
                    </small>
                  </div>
                ) : (
                  <div className="dash-document-list">
                    {matches.slice(0, 5).map((doc) => (
                      <a
                        className="dash-document-row"
                        key={doc.id}
                        href={`#/documents/${doc.id}`}
                      >
                        <span className="dash-document-icon">
                          <Icon name="file" />
                        </span>

                        <span className="dash-document-copy">
                          <strong>{doc.title}</strong>
                          <small>
                            {doc.preview || "No preview available"}
                          </small>
                        </span>

                        <time>{ago(doc.updatedAt)}</time>
                        <Icon name="arrow" />
                      </a>
                    ))}
                  </div>
                )}
              </article>
            )}

            {prefs.widgets.team && (
              <article className="dash-glass-card dash-span-5 dash-w-team">
                <div className="dash-card-heading">
                  <div>
                    <span className="dash-eyebrow">COLLABORATION</span>
                    <h2>Workspace team</h2>
                  </div>

                  <a href="#/settings" className="dash-text-link">
                    Manage <Icon name="arrow" />
                  </a>
                </div>

                {members.data?.members.slice(0, 5).map((member) => (
                  <div className="dash-member-row" key={member.id}>
                    <span className="dash-avatar">
                      {member.name.slice(0, 1).toUpperCase()}
                    </span>

                    <span className="dash-member-copy">
                      <strong>{member.name}</strong>
                      <small>{member.email}</small>
                    </span>

                    <span className="dash-role">{member.role}</span>
                  </div>
                ))}

                {!members.data && (
                  <p className="dash-muted">
                    {members.error || "Loading team…"}
                  </p>
                )}
              </article>
            )}
          </section>
        </div>
      ) : (
        <section className="dash-workspace-view">
          <article className="dash-glass-card">
            <span className="dash-eyebrow">CURRENT WORKSPACE</span>
            <h2>{workspace.name}</h2>
            <p className="dash-muted">
              Your shared space for documents, ideas and research.
            </p>

            <div className="dash-workspace-facts">
              <div>
                <small>Your role</small>
                <strong>{workspace.role}</strong>
              </div>

              <div>
                <small>Plan</small>
                <strong>{usage.data?.plan ?? workspace.plan}</strong>
              </div>

              <div>
                <small>Team members</small>
                <strong>{members.data?.members.length ?? "—"}</strong>
              </div>
            </div>

            <a href="#/settings" className="dash-primary-button">
              Workspace settings <Icon name="arrow" />
            </a>
          </article>

          <article className="dash-glass-card">
            <div className="dash-card-heading">
              <h2>Workspace allowance</h2>
            </div>

            {usage.data ? (
              <>
                <Gauge value={usagePercent} />
                <p className="dash-muted">
                  {usage.data.used.toLocaleString()} of{" "}
                  {usage.data.limit.toLocaleString()} tokens used.
                </p>
              </>
            ) : (
              <p className="dash-muted">
                {usage.error || "Loading…"}
              </p>
            )}
          </article>

          <article className="dash-glass-card">
            <h2>Team members</h2>

            {members.data?.members.map((member) => (
              <div className="dash-member-row" key={member.id}>
                <span className="dash-avatar">
                  {member.name.slice(0, 1).toUpperCase()}
                </span>

                <span className="dash-member-copy">
                  <strong>{member.name}</strong>
                  <small>{member.email}</small>
                </span>

                <span className="dash-role">{member.role}</span>
              </div>
            ))}
          </article>
        </section>
      )}

      <footer className="dash-footer">
        <span>Made for your next great idea.</span>
        <span>✦ Eloquence AI</span>
      </footer>

      {studioOpen && (
        <div
          className="dash-studio-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setStudioOpen(false);
            }
          }}
        >
          <section
            className="dash-studio"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dash-studio-title"
          >
            <header className="dash-studio-header">
              <div>
                <span className="dash-eyebrow">MAKE IT YOURS</span>
                <h2 id="dash-studio-title">Appearance Studio</h2>
                <p>Shape your creative workspace.</p>
              </div>

              <button
                className="dash-icon-button"
                onClick={() => setStudioOpen(false)}
                aria-label="Close appearance studio"
              >
                <Icon name="close" />
              </button>
            </header>

            <div className="dash-studio-content">
              <section className="dash-setting-group">
                <h3>Interface theme</h3>

                <div className="dash-choice-row">
                  {(["light", "dark", "system"] as const).map((value) => (
                    <button
                      key={value}
                      className={prefs.theme === value ? "selected" : ""}
                      onClick={() => update("theme", value)}
                    >
                      {value === "light"
                        ? "☼ Light"
                        : value === "dark"
                          ? "☾ Dark"
                          : "◐ System"}
                    </button>
                  ))}
                </div>
              </section>

              <section className="dash-setting-group">
                <h3>Surface presets</h3>

                <div className="dash-preset-grid">
                  {(
                    [
                      [
                        "sunset",
                        "Sunset Coral",
                        "linear-gradient(135deg,#F4EEF0,#FBE3EC)",
                      ],
                      [
                        "arctic",
                        "Arctic Glass",
                        "linear-gradient(135deg,#F2F7FC,#DCEAF7)",
                      ],
                      [
                        "midnight",
                        "Midnight",
                        "linear-gradient(135deg,#22141C,#5A3040)",
                      ],
                      [
                        "minimal",
                        "Pearl Minimal",
                        "linear-gradient(135deg,#F7F5F4,#E9E5E5)",
                      ],
                      [
                        "aurora",
                        "Soft Aurora",
                        "linear-gradient(135deg,#EDE8F9,#E2F3F2)",
                      ],
                    ] as const
                  ).map(([value, name, color]) => (
                    <button
                      key={value}
                      className={`dash-preset ${
                        prefs.preset === value ? "selected" : ""
                      }`}
                      onClick={() => {
                        update("preset", value);

                        update(
                          "background",
                          value === "arctic"
                            ? "#F2F7FC"
                            : value === "midnight"
                              ? "#22141C"
                              : value === "minimal"
                                ? "#F7F5F4"
                                : value === "aurora"
                                  ? "#EDE8F9"
                                  : "#F4EEF0",
                        );
                      }}
                    >
                      <span style={{ background: color }} />
                      <strong>{name}</strong>
                    </button>
                  ))}
                </div>
              </section>

              <section className="dash-setting-group">
                <h3>Background color</h3>

                <div className="dash-background-grid">
                  {backgrounds.map((item) => (
                    <button
                      key={item.value}
                      className={
                        prefs.background === item.value ? "selected" : ""
                      }
                      onClick={() => update("background", item.value)}
                    >
                      <span style={{ background: item.value }} />
                      {item.name}
                    </button>
                  ))}
                </div>

                <label className="dash-color-picker">
                  Custom background
                  <input
                    type="color"
                    value={prefs.background}
                    onChange={(event) =>
                      update("background", event.target.value)
                    }
                  />
                </label>
              </section>

              <section className="dash-setting-group">
                <h3>Accent color</h3>

                <div className="dash-accent-grid">
                  {accents.map((item) => (
                    <button
                      key={item.value}
                      title={item.name}
                      aria-label={`${item.name} accent`}
                      aria-pressed={prefs.accent === item.value}
                      className={
                        prefs.accent === item.value ? "selected" : ""
                      }
                      onClick={() => update("accent", item.value)}
                    >
                      <span style={{ background: item.color }} />
                      {item.name}
                    </button>
                  ))}
                </div>
              </section>

              <section className="dash-setting-group">
                <h3>Glass appearance</h3>

                <label>
                  Card transparency <strong>{prefs.glass}%</strong>
                  <input
                    type="range"
                    min="35"
                    max="95"
                    value={prefs.glass}
                    onChange={(event) =>
                      update("glass", Number(event.target.value))
                    }
                  />
                </label>

                <label>
                  Background blur <strong>{prefs.blur}px</strong>
                  <input
                    type="range"
                    min="0"
                    max="30"
                    value={prefs.blur}
                    onChange={(event) =>
                      update("blur", Number(event.target.value))
                    }
                  />
                </label>

                <label>
                  Card corner radius <strong>{prefs.radius}px</strong>
                  <input
                    type="range"
                    min="12"
                    max="30"
                    value={prefs.radius}
                    onChange={(event) =>
                      update("radius", Number(event.target.value))
                    }
                  />
                </label>
              </section>

              <section className="dash-setting-group">
                <h3>Layout preference</h3>

                <div className="dash-choice-row dash-choice-wrap">
                  {(
                    ["focus", "balanced", "creative", "research"] as const
                  ).map((value) => (
                    <button
                      key={value}
                      className={prefs.layout === value ? "selected" : ""}
                      onClick={() => update("layout", value)}
                    >
                      {value.charAt(0).toUpperCase() + value.slice(1)}
                    </button>
                  ))}
                </div>
              </section>

              <section className="dash-setting-group">
                <h3>Display density</h3>

                <div className="dash-choice-row">
                  {(
                    ["compact", "comfortable", "spacious"] as const
                  ).map((value) => (
                    <button
                      key={value}
                      className={prefs.density === value ? "selected" : ""}
                      onClick={() => update("density", value)}
                    >
                      {value.charAt(0).toUpperCase() + value.slice(1)}
                    </button>
                  ))}
                </div>
              </section>

              <section className="dash-setting-group">
                <h3>Dashboard widgets</h3>

                <div className="dash-widget-options">
                  {widgetNames.map(([key, label]) => (
                    <label key={key}>
                      <input
                        type="checkbox"
                        checked={prefs.widgets[key]}
                        onChange={(event) =>
                          updateWidget(key, event.target.checked)
                        }
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </section>

              <section className="dash-setting-group">
                <h3>Navigation</h3>

                <label className="dash-widget-option">
                  <input
                    type="checkbox"
                    checked={prefs.sidebarCollapsed}
                    onChange={(event) =>
                      update("sidebarCollapsed", event.target.checked)
                    }
                  />
                  Prefer a compact sidebar
                </label>

                <p className="dash-footnote">
                  Shows icons only on wide screens. Save to apply it.
                </p>
              </section>
            </div>

            <footer className="dash-studio-footer">
              <button
                className="dash-secondary-button"
                onClick={resetAppearance}
              >
                Reset defaults
              </button>

              <div>
                <span className="dash-save-message" role="status">
                  {saveMessage}
                </span>

                <button
                  className="dash-primary-button"
                  disabled={saving}
                  onClick={() => void saveAppearance()}
                >
                  {saving ? "Saving…" : "Save appearance"}
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}
    </main>
  );
}
