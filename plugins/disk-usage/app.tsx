import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ThreadTitle, definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { State, Suggestion, contract } from "./server";
import type { ViewNode } from "./model";
import "./disk-usage.css";

type Client = ReturnType<typeof useRpc<typeof contract>>;
const RINGS = 4;
const TAU = Math.PI * 2;

function fmt(n: number) {
  if (n < 1000) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB", "PB"];
  let v = n,
    i = -1;
  do {
    v /= 1000;
    i++;
  } while (v >= 1000 && i < u.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
const num = (n: number) => n.toLocaleString();
function dur(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
const clip = (t: string, n: number) => (t.length > n ? "…" + t.slice(t.length - n + 1) : t);
const parentOf = (p: string) => (p.lastIndexOf("/") <= 0 ? "/" : p.slice(0, p.lastIndexOf("/")));
const tilde = (p: string, home: string) => (p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);

// ---- sunburst geometry ----------------------------------------------------
interface Arc {
  node: ViewNode;
  depth: number;
  a0: number;
  a1: number;
  hue: number;
}
function layout(root: ViewNode): Arc[] {
  const out: Arc[] = [];
  const total = Math.max(root.size, 1);
  function walk(n: ViewNode, depth: number, a0: number, hue: number | null) {
    let a = a0;
    (n.children ?? []).forEach((c, i) => {
      const span = (c.size / total) * TAU;
      const h = hue ?? (205 + i * 137.508) % 360;
      if (span > 0.004 && c.kind !== "skipped" && c.kind !== "error") {
        out.push({ node: c, depth, a0: a, a1: a + span, hue: h });
        if (depth < RINGS) walk(c, depth + 1, a, h);
      }
      a += span;
    });
  }
  walk(root, 1, 0, null);
  return out;
}
function sector(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number) {
  const full = a1 - a0 >= TAU - 1e-4;
  if (full) a1 = a0 + TAU - 1e-4;
  const p = (r: number, a: number) => `${(cx + r * Math.sin(a)).toFixed(2)},${(cy - r * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p(r1, a0)}A${r1},${r1} 0 ${large} 1 ${p(r1, a1)}L${p(r0, a1)}A${r0},${r0} 0 ${large} 0 ${p(r0, a0)}Z`;
}
function fill(a: Arc) {
  const k = a.node.kind;
  if (k === "rest" || k === "small") return `hsl(${a.hue} 8% ${58 + a.depth * 4}%)`;
  const light = 50 + (a.depth - 1) * 8;
  return k === "file" ? `hsl(${a.hue} 35% ${light + 6}%)` : `hsl(${a.hue} 68% ${light}%)`;
}

function Sunburst({
  view,
  hover,
  setHover,
  open,
  up,
  home,
}: {
  view: ViewNode;
  hover: string | null;
  setHover: (p: string | null) => void;
  open: (n: ViewNode) => void;
  up: (() => void) | null;
  home: string;
}) {
  const arcs = useMemo(() => layout(view), [view]);
  const S = 520,
    c = S / 2,
    r0 = 92,
    w = (c - r0 - 6) / RINGS;
  const hovered = hover ? arcs.find((a) => a.node.path === hover)?.node : null;
  const label = hovered ?? view;
  return (
    <svg className="du-sun" viewBox={`0 0 ${S} ${S}`} role="img" aria-label={`Disk usage of ${view.path}`} onMouseLeave={() => setHover(null)}>
      {arcs.map((a) => (
        <path
          key={a.node.path}
          d={sector(c, c, r0 + (a.depth - 1) * w + 1, r0 + a.depth * w, a.a0, a.a1)}
          fill={fill(a)}
          className={`du-arc${hover === a.node.path ? " hot" : ""}${a.node.kind === "dir" && a.node.hasChildren ? " dive" : ""}`}
          onMouseEnter={() => setHover(a.node.path)}
          onClick={() => open(a.node)}
        >
          <title>{`${a.node.name} — ${fmt(a.node.size)}`}</title>
        </path>
      ))}
      <g className={`du-center${up ? " up" : ""}`} onClick={() => up?.()}>
        <circle cx={c} cy={c} r={r0 - 3} />
        <text x={c} y={c - 14} className="du-c-name">
          {(label.name.length > 22 ? label.name.slice(0, 21) + "…" : label.name) || tilde(view.path, home)}
        </text>
        <text x={c} y={c + 14} className="du-c-size">
          {fmt(label.size)}
        </text>
        {!hovered && up && (
          <text x={c} y={c + 38} className="du-c-hint">
            ↑ back
          </text>
        )}
      </g>
    </svg>
  );
}

// ---- two-step confirm button ---------------------------------------------
function Confirm({ label, confirm, onConfirm, danger, disabled, title }: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}) {
  const [armed, arm] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => arm(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      className={armed ? (danger ? "danger armed" : "armed") : ""}
      disabled={disabled}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        if (armed) {
          arm(false);
          onConfirm();
        } else arm(true);
      }}
    >
      {armed ? confirm : label}
    </button>
  );
}

// ---- status bar -----------------------------------------------------------
function Status({ s, rpc, root, setRoot, act }: { s: State; rpc: Client; root: string; setRoot: (r: string) => void; act: (f: () => Promise<unknown>) => void }) {
  const busy = s.phase === "scanning" || s.phase === "cancelling";
  const p = s.progress;
  return (
    <div className={`du-status du-${s.phase}`} role="status" aria-live="polite">
      <form
        className="du-scanform"
        onSubmit={(e) => {
          e.preventDefault();
          act(() => rpc.call("scan", { root }));
        }}
      >
        <input value={root} onChange={(e) => setRoot(e.target.value)} aria-label="Folder to scan" spellCheck={false} disabled={busy} />
        {busy ? (
          <button type="button" onClick={() => act(() => rpc.call("cancel", null))} disabled={s.phase === "cancelling"}>
            {s.phase === "cancelling" ? "Stopping…" : "Stop"}
          </button>
        ) : (
          <button type="submit" className="primary" disabled={s.phase === "starting" || s.phase === "error"}>
            {s.root ? "Rescan" : "Scan"}
          </button>
        )}
      </form>
      {busy ? (
        <>
          <div className="du-bar" aria-hidden="true">
            <i />
          </div>
          <p className="du-line">
            <b>{s.phase === "cancelling" ? "Stopping scan of" : "Scanning"} {tilde(s.scanning ?? "", s.home)}</b>
            {p ? (
              <>
                {" "}
                · {num(p.files)} files · {num(p.dirs)} folders · {fmt(p.bytes)} · {dur(p.ms)}
                {p.skipped > 0 && <> · {num(p.skipped)} skipped</>}
              </>
            ) : (
              " · starting…"
            )}
          </p>
          {p?.current && <p className="du-current" title={p.current}>{clip(tilde(p.current, s.home), 110)}</p>}
        </>
      ) : s.phase === "starting" ? (
        <p className="du-line">Starting scanner…</p>
      ) : s.phase === "error" ? (
        <p className="du-line du-err">{s.error}</p>
      ) : s.last ? (
        <p className="du-line">
          <span className={`du-dot ${s.last.cancelled ? "warn" : "ok"}`} />
          {s.last.cancelled ? "Last scan stopped early" : "Scanned"} {tilde(s.last.root, s.home)} {ago(s.last.at)} · {num(s.last.files)} files ·{" "}
          {fmt(s.last.bytes)} in {dur(s.last.ms)}
          {s.last.skipped > 0 && <> · {num(s.last.skipped)} folders not read</>}
        </p>
      ) : (
        <p className="du-line">
          No scan yet.
          {s.macos &&
            " Privacy-protected macOS folders (Photos, Messages, Mail, Desktop, Documents, Downloads, app containers) are skipped; you can scan each one individually afterwards."}
        </p>
      )}
    </div>
  );
}

// ---- list of the focused folder ------------------------------------------
function Row({ n, s, max, hover, setHover, open, rpc, act, suggested }: {
  n: ViewNode;
  s: State;
  max: number;
  hover: string | null;
  setHover: (p: string | null) => void;
  open: (n: ViewNode) => void;
  rpc: Client;
  act: (f: () => Promise<unknown>) => void;
  suggested: boolean;
}) {
  const real = n.kind === "dir" || n.kind === "file";
  const busy = s.phase === "scanning";
  return (
    <li
      className={`du-row du-k-${n.kind}${hover === n.path ? " hot" : ""}`}
      onMouseEnter={() => setHover(n.path)}
      onMouseLeave={() => setHover(null)}
      onClick={() => open(n)}
    >
      <span className="du-name" title={real ? n.path : n.name}>
        {n.kind === "dir" ? "▸ " : ""}
        {n.name}
        {suggested && <em className="du-tag">suggested</em>}
      </span>
      {n.kind === "skipped" || n.kind === "error" ? (
        <span className="du-skip">
          <span className="du-reason">{n.reason}</span>
          {n.kind === "skipped" && n.reason !== "Another volume" && (
            <Confirm
              label="Scan anyway"
              confirm="macOS may prompt on the Mac — scan?"
              disabled={busy}
              title="Reading this folder can show a macOS permission dialog on the Mac's screen."
              onConfirm={() => act(() => rpc.call("allow", { path: n.path }))}
            />
          )}
        </span>
      ) : (
        <>
          <span className="du-size">{fmt(n.size)}</span>
          <span className="du-meter">
            <i style={{ width: `${Math.max(1, (n.size / Math.max(max, 1)) * 100)}%` }} />
          </span>
          <span className="du-acts">
            {real && (
              <>
                <Confirm label="Trash" confirm="Move to Trash?" disabled={busy} onConfirm={() => act(() => rpc.call("remove", { path: n.path, mode: "trash" }))} />
                <Confirm label="Delete" confirm="Delete forever?" danger disabled={busy} onConfirm={() => act(() => rpc.call("remove", { path: n.path, mode: "delete" }))} />
              </>
            )}
          </span>
        </>
      )}
    </li>
  );
}

// ---- suggestions ----------------------------------------------------------
function Suggestions({ items, s, rpc, act, show }: { items: Suggestion[]; s: State; rpc: Client; act: (f: () => Promise<unknown>) => void; show: (p: string) => void }) {
  const nav = useBbNavigate();
  const open = items.filter((i) => i.status === "open");
  const done = items.filter((i) => i.status !== "open");
  const [showDone, setShowDone] = useState(false);
  if (!items.length)
    return <p className="du-muted">No suggestions yet. Ask an agent to look at the scan: “find what I can delete in Disk Usage”.</p>;
  const total = open.reduce((t, i) => t + i.size, 0);
  return (
    <>
      {open.length > 0 && (
        <p className="du-muted">
          {open.length} suggestion{open.length === 1 ? "" : "s"} · {fmt(total)} · nothing is removed until you confirm.
        </p>
      )}
      <ul className="du-sugs">
        {open.map((i) => (
          <li key={i.id} className="du-sug">
            <div className="du-sug-head">
              <button className="link du-path" onClick={() => show(i.path)} title="Show in chart">
                {tilde(i.path, s.home)}
              </button>
              <span className="du-size">{fmt(i.size)}</span>
            </div>
            <p className="du-why">{i.reason}</p>
            <div className="du-sug-foot">
              <button className="link du-from" onClick={() => nav.toThread(i.threadId, { split: true })}>
                from <ThreadTitle threadId={i.threadId} />
              </button>
              <span>
                <button onClick={() => act(() => rpc.call("dismiss", { id: i.id }))}>Dismiss</button>
                <Confirm label="Trash" confirm="Move to Trash?" onConfirm={() => act(() => rpc.call("remove", { path: i.path, mode: "trash" }))} />
                <Confirm label="Delete" confirm="Delete forever?" danger onConfirm={() => act(() => rpc.call("remove", { path: i.path, mode: "delete" }))} />
              </span>
            </div>
          </li>
        ))}
      </ul>
      {done.length > 0 && (
        <button className="link du-muted" onClick={() => setShowDone(!showDone)}>
          {showDone ? "Hide" : "Show"} {done.length} handled
        </button>
      )}
      {showDone && (
        <ul className="du-done">
          {done.map((i) => (
            <li key={i.id}>
              <span className="du-path">{tilde(i.path, s.home)}</span> <span className="du-muted">{i.status} · {fmt(i.size)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ---- page -----------------------------------------------------------------
function DiskUsage() {
  const rpc = useRpc<typeof contract>();
  const [s, setS] = useState<State | null>(null);
  const [view, setView] = useState<ViewNode | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  const [root, setRoot] = useState("~");
  const [msg, setMsg] = useState<{ text: string; err?: boolean } | null>(null);
  const [tab, setTab] = useState<"folder" | "suggestions">("folder");
  const phase = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const st = await rpc.call("state", null);
    setS(st);
    if (phase.current === null && st.root) setRoot(tilde(st.root, st.home));
    // Reload the chart when a scan finishes.
    if (phase.current !== st.phase && st.phase === "ready") setView(null);
    phase.current = st.phase;
    setSugs(await rpc.call("suggestions", null));
  }, [rpc]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  useRealtime("state", refresh);

  const target = focus ?? s?.root ?? null;
  useEffect(() => {
    if (!target || !s?.root || view?.path === target) return;
    let live = true;
    rpc.call("view", { path: target, depth: RINGS }).then(
      (v) => live && setView(v),
      () => live && focus && setFocus(null),
    );
    return () => {
      live = false;
    };
  }, [rpc, target, s?.root, view, focus]);

  const act = useCallback(
    async (f: () => Promise<unknown>) => {
      setMsg(null);
      try {
        const r = (await f()) as { message?: string } | undefined;
        if (r?.message) setMsg({ text: r.message });
        setView(null);
        await refresh();
      } catch (e) {
        setMsg({ text: String((e as Error).message ?? e), err: true });
      }
    },
    [refresh],
  );

  const open = (n: ViewNode) => {
    if (n.kind === "dir" && n.hasChildren) {
      setFocus(n.path);
      setView(null);
      setHover(null);
    } else setSelected(n.path);
  };
  const scanRoot = view?.scanRoot ?? s?.root ?? null;
  const up = view && scanRoot && view.path !== scanRoot ? () => (setFocus(parentOf(view.path)), setView(null), setHover(null)) : null;
  const show = (p: string) => {
    setTab("folder");
    setSelected(p);
    setFocus(parentOf(p));
    setView(null);
  };
  const crumbs = useMemo(() => {
    if (!view || !scanRoot) return [];
    const out = [scanRoot];
    let rest = view.path.slice(scanRoot.length).split("/").filter(Boolean);
    let cur = scanRoot;
    for (const seg of rest) out.push((cur = cur === "/" ? "/" + seg : cur + "/" + seg));
    return out;
  }, [view, scanRoot]);

  if (!s) return <div className="du">Loading…</div>;
  const openSugs = sugs.filter((x) => x.status === "open");
  const suggestedPaths = new Set(openSugs.map((x) => x.path));
  const kids = view?.children ?? [];
  const max = kids.reduce((m, k) => Math.max(m, k.size), 0);
  return (
    <div className="du">
      <header className="du-head">
        <h1>Disk Usage</h1>
      </header>
      <Status s={s} rpc={rpc} root={root} setRoot={setRoot} act={act} />
      {msg && (
        <p className={`du-msg${msg.err ? " du-err" : ""}`} role="alert">
          {msg.text}
        </p>
      )}
      {view && s.root ? (
        <div className={`du-main${s.phase === "scanning" && s.scanning === s.root ? " stale" : ""}`}>
          <div className="du-chart">
            <nav className="du-crumbs" aria-label="Folder path">
              {crumbs.map((c, i) => (
                <span key={c}>
                  {i > 0 && <span className="du-sep">/</span>}
                  <button className="link" disabled={c === view.path} onClick={() => (setFocus(c), setView(null))}>
                    {i === 0 ? tilde(c, s.home) : c.slice(c.lastIndexOf("/") + 1)}
                  </button>
                </span>
              ))}
            </nav>
            <Sunburst view={view} hover={hover ?? selected} setHover={setHover} open={open} up={up} home={s.home} />
          </div>
          <section className="du-side">
            <div className="du-tabs" role="tablist">
              <button role="tab" aria-selected={tab === "folder"} onClick={() => setTab("folder")}>
                This folder
              </button>
              <button role="tab" aria-selected={tab === "suggestions"} onClick={() => setTab("suggestions")}>
                Suggestions{openSugs.length > 0 && <span className="du-count">{openSugs.length}</span>}
              </button>
            </div>
            {tab === "folder" ? (
              <>
                <p className="du-muted">
                  {fmt(view.size)} · {num(view.files)} files
                </p>
                <ul className="du-list">
                  {kids.map((n) => (
                    <Row
                      key={n.path}
                      n={n}
                      s={s}
                      max={max}
                      hover={hover ?? selected}
                      setHover={setHover}
                      open={open}
                      rpc={rpc}
                      act={act}
                      suggested={suggestedPaths.has(n.path)}
                    />
                  ))}
                </ul>
                {s.allowed.length > 0 && (
                  <p className="du-muted du-allowed">
                    Also scanning: {s.allowed.map((a) => tilde(a, s.home)).join(", ")}{" "}
                    <button className="link" onClick={() => act(async () => Promise.all(s.allowed.map((p) => rpc.call("forget", { path: p }))))}>
                      stop including
                    </button>
                  </p>
                )}
              </>
            ) : (
              <Suggestions items={sugs} s={s} rpc={rpc} act={act} show={show} />
            )}
          </section>
        </div>
      ) : s.root && s.phase !== "scanning" ? (
        <p className="du-muted">Loading chart…</p>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "disk-usage",
    title: "Disk Usage",
    icon: "PieChart01",
    path: "disk-usage",
    component: () => <DiskUsage />,
  });
});
