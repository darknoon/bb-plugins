import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { ThreadTitle, definePluginApp, useBbNavigate, useComposer, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { State, Suggestion, contract } from "./server";
import type { ViewNode } from "./model";
import "./disk-usage.css";

type Client = ReturnType<typeof useRpc<typeof contract>>;
type Act = (f: () => Promise<unknown>) => Promise<void>;
const RINGS = 4;
const TAU = Math.PI * 2;
const ANIM_MS = 420;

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
/** Display name: a host-supplied title (e.g. a bb thread title) beats the folder name. */
const nm = (n: ViewNode) => n.title || n.name;
const baseName = (p: string) => (p === "/" ? "/" : p.slice(p.lastIndexOf("/") + 1));
const within = (c: string, p: string) => c === p || c.startsWith(p === "/" ? "/" : p + "/");
const ACTIVE = new Set(["open", "queued", "removing"]);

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
  // A disk root also carries a "Free space" child, so its children can add up to more than its size.
  const total = Math.max(root.size, (root.children ?? []).reduce((t, c) => t + c.size, 0), 1);
  function walk(n: ViewNode, depth: number, a0: number, hue: number | null) {
    let a = a0;
    (n.children ?? []).forEach((c, i) => {
      const span = (c.size / total) * TAU;
      const h = hue ?? (205 + i * 137.508) % 360;
      if (span > 0.003 && c.kind !== "skipped" && c.kind !== "error") {
        out.push({ node: c, depth, a0: a, a1: a + span, hue: h });
        if (depth < RINGS) walk(c, depth + 1, a, h);
      }
      a += span;
    });
  }
  walk(root, 1, 0, null);
  return out;
}
/** The "camera": which angular window and ring offset fills the chart. */
interface Cam {
  a0: number;
  a1: number;
  d: number;
}
const IDENTITY: Cam = { a0: 0, a1: TAU, d: 0 };
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * Ring segment whose straight edges are moved `pad` units inward (outward when
 * negative), parallel to the original edge, so every gap has the same width at
 * any radius.
 */
function sector(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number, pad = 0) {
  if (a1 - a0 >= TAU - 1e-4) {
    a1 = a0 + TAU - 1e-4;
    pad = 0;
  }
  const p = (r: number, a: number) => `${(cx + r * Math.sin(a)).toFixed(2)},${(cy - r * Math.cos(a)).toFixed(2)}`;
  const edge = (r: number) => {
    const d = Math.asin(Math.max(-1, Math.min(1, pad / Math.max(r, 1e-3))));
    const m = (a0 + a1) / 2;
    return a1 - a0 - 2 * d > 0 ? [a0 + d, a1 - d] : [m, m];
  };
  const [o0, o1] = edge(r1);
  const [i0, i1] = edge(r0);
  const lo = o1 - o0 > Math.PI ? 1 : 0;
  const li = i1 - i0 > Math.PI ? 1 : 0;
  return `M${p(r1, o0)}A${r1},${r1} 0 ${lo} 1 ${p(r1, o1)}L${p(r0, i1)}A${r0},${r0} 0 ${li} 0 ${p(r0, i0)}Z`;
}
/** Gap between segments, in chart units (the chart is 520 wide). */
const GAP = 2;
// Outline stroke is 2 wide; centring it 0.75 out overlaps the fill by 0.25 so no seam shows.
const HOT = 0.75;
function fill(a: Arc) {
  const k = a.node.kind;
  if (k === "free") return "hsl(220 10% 90%)";
  if (k === "rest" || k === "small") return `hsl(${a.hue} 8% ${60 + a.depth * 4}%)`;
  const light = 50 + (a.depth - 1) * 8;
  return k === "file" ? `hsl(${a.hue} 35% ${light + 6}%)` : `hsl(${a.hue} 68% ${light}%)`;
}

function Sunburst({
  view,
  cam,
  hot,
  marked,
  onHot,
  onOpen,
  onUp,
}: {
  view: ViewNode;
  cam: Cam;
  hot: string | null;
  marked: Set<string>;
  onHot: (p: string | null) => void;
  onOpen: (a: Arc) => void;
  onUp: (() => void) | null;
}) {
  const arcs = useMemo(() => layout(view), [view]);
  const byPath = useMemo(() => new Map(arcs.map((a) => [a.node.path, a])), [arcs]);
  const S = 520,
    c = S / 2,
    r0 = 88,
    w = (c - r0 - 4) / RINGS;
  const wrap = useRef<HTMLDivElement>(null);
  const [press, setPress] = useState<{ x: number; y: number; path: string | null; center: boolean } | null>(null);

  const hit = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y) as Element | null;
    return { path: el?.getAttribute("data-path") ?? null, center: !!el?.closest("[data-center]") };
  };
  const local = (e: RPointerEvent) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {}
    const h = hit(e.clientX, e.clientY);
    setPress({ ...local(e), ...h });
    onHot(h.path);
  };
  const move = (e: RPointerEvent) => {
    const h = hit(e.clientX, e.clientY);
    if (press) setPress({ ...local(e), ...h });
    if (press || e.pointerType === "mouse") onHot(h.path);
  };
  const upEv = (e: RPointerEvent) => {
    if (!press) return;
    const h = hit(e.clientX, e.clientY);
    setPress(null);
    if (e.pointerType !== "mouse") onHot(null);
    if (h.center) onUp?.();
    else if (h.path) {
      const a = byPath.get(h.path);
      if (a) onOpen(a);
    }
  };

  const span = cam.a1 - cam.a0;
  const hotArc = hot ? byPath.get(hot) : undefined;
  const label = hotArc?.node ?? view;
  const shown = press?.path ? byPath.get(press.path)?.node : null;
  let hotGeo: string | null = null;
  return (
    <div className="du-sunwrap" ref={wrap}>
      <svg
        className="du-sun"
        viewBox={`0 0 ${S} ${S}`}
        role="img"
        aria-label={`Disk usage of ${view.path}`}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={upEv}
        onPointerCancel={() => (setPress(null), onHot(null))}
        onPointerLeave={(e) => e.pointerType === "mouse" && !press && onHot(null)}
      >
        <defs>
          <pattern id="du-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="3" height="7" fill="rgba(0,0,0,.35)" />
          </pattern>
        </defs>
        {arcs.map((a) => {
          const d = a.depth - cam.d;
          const t0 = ((a.a0 - cam.a0) / span) * TAU,
            t1 = ((a.a1 - cam.a0) / span) * TAU;
          const b0 = Math.max(0, t0),
            b1 = Math.min(TAU, t1);
          if (d <= 0.02 || d > RINGS + 0.98 || b1 - b0 < 0.002) return null;
          const inner = Math.max(r0, r0 + (d - 1) * w) + GAP / 2;
          const outer = Math.min(c - 4, r0 + d * w - GAP / 2);
          if (outer - inner < 0.5) return null;
          const geo = sector(c, c, inner, outer, b0, b1, GAP / 2);
          if (hot === a.node.path) hotGeo = sector(c, c, inner - HOT, outer + HOT, b0, b1, GAP / 2 - HOT);
          const opacity = Math.min(1, d, RINGS + 1 - d);
          return (
            <g key={a.node.path} style={{ opacity }} className="du-arcg">
              <path
                d={geo}
                fill={fill(a)}
                data-path={a.node.path}
                className={`du-arc${a.node.kind === "free" ? " free" : ""}${hot === a.node.path ? " hot" : ""}${a.node.kind === "dir" && a.node.hasChildren ? " dive" : ""}`}
              />
              {marked.has(a.node.path) && <path d={geo} fill="url(#du-hatch)" pointerEvents="none" />}
            </g>
          );
        })}
        {hotGeo && <path d={hotGeo} className="du-hotline" pointerEvents="none" />}
        <g className={`du-center${onUp ? " up" : ""}`} data-center>
          <circle cx={c} cy={c} r={r0 - 3} />
          <text x={c} y={c - 14} className="du-c-name">
            {nm(label).length > 20 ? nm(label).slice(0, 19) + "…" : nm(label)}
          </text>
          <text x={c} y={c + 14} className="du-c-size">
            {fmt(label.size)}
          </text>
          {!hotArc && onUp && (
            <text x={c} y={c + 40} className="du-c-hint">
              ↑ back
            </text>
          )}
        </g>
      </svg>
      {shown && press && (
        <div className="du-tip" style={{ left: press.x, top: press.y }}>
          <b>{nm(shown)}</b>
          {shown.title && <span>{shown.name}</span>}
          <span>
            {fmt(shown.size)}
            {shown.kind === "dir" && shown.hasChildren ? " · lift to open" : ""}
          </span>
        </div>
      )}
    </div>
  );
}

// ---- two-step confirm button ---------------------------------------------
function Confirm({ label, confirm, onConfirm, danger, disabled, title, className = "" }: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  const [armed, arm] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => arm(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      className={`${className}${armed ? (danger ? " danger armed" : " armed") : ""}`}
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

// ---- status ----------------------------------------------------------------
/** Fraction done and time left, from the last scan of this folder or the disk's used space. */
function estimate(s: State): { frac: number; left: number | null } | null {
  const p = s.progress,
    e = s.expect;
  if (!p || !e) return null;
  // With a previous scan: files done vs. last time, and that scan's duration
  // (bytes run ahead early because big files come first). Otherwise
  // extrapolate from bytes against the disk's used space.
  if (e.files && e.ms) {
    const frac = Math.min(0.99, p.files / e.files);
    return { frac, left: Math.max(1000, (1 - frac) * e.ms) };
  }
  const frac = Math.min(0.99, Math.max(0, p.bytes / e.bytes));
  const left = frac > 0.03 && p.ms > 1500 ? Math.max(1000, (p.ms * (1 - frac)) / frac) : null;
  return { frac, left };
}

function Status({ s, rpc, act, here, pickHost }: { s: State; rpc: Client; act: Act; here: string | null; pickHost: (id: string) => void }) {
  const busy = s.phase === "scanning" || s.phase === "cancelling";
  const p = s.progress;
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => menuRef.current?.contains(e.target as Node) || setOpen(false);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  const est = estimate(s);
  const current = s.root;
  const disks = s.disks.length ? s.disks : [{ path: "/", name: s.macos ? "Whole Mac" : "Whole disk", saved: true, size: 0, free: 0 }];
  const off = busy || s.phase === "starting" || s.phase === "error";
  const where = (r: string) => disks.find((d) => d.path === r)?.name.replace(/^Whole/, "whole") ?? tilde(r, s.home);
  const title = (r: string) => (r === s.home ? "Home" : (s.disks.find((d) => d.path === r)?.name ?? baseName(r)));
  const pick = (root: string) => (setOpen(false), act(() => rpc.call("open", { root })));
  const folders = (s.folders ?? []).filter((f) => f !== current);
  if (current && current !== s.home && !disks.some((d) => d.path === current) && !folders.includes(current)) folders.unshift(current);
  // Drilled into a folder: offer it as its own scope, so nobody has to type a path.
  const just = here && current && here !== current && within(here, current) ? here : null;
  // Other machines share this menu; the one shown is checked.
  const machines = s.machines.length > 1 ? s.machines : [];
  const machine = s.machines.find((m) => m.id === s.host);
  const remote = machine && !machine.local ? machine.name : null;
  const item = (root: string, label: string, sub?: string) => (
    <button key={root} role="menuitemradio" aria-checked={current === root} disabled={off} onClick={() => pick(root)} title={root}>
      <span className="du-mi-name">{label}</span>
      {sub && <span className="du-mi-sub">{sub}</span>}
    </button>
  );
  return (
    <div className={`du-status du-${s.phase}`} role="status" aria-live="polite">
      <div className="du-toprow">
        <div className="du-scopemenu" ref={menuRef}>
          <button className="du-scopebtn" aria-haspopup="menu" aria-expanded={open} disabled={off && !machines.length} onClick={() => setOpen(!open)}>
            <span>
              {remote && <span className="du-muted">{remote} · </span>}
              {current ? title(current) : "Choose…"}
            </span>
            <span aria-hidden="true" className="du-caret">▾</span>
          </button>
          {open && (
            <div className="du-menu" role="menu">
              {machines.length > 0 && (
                <>
                  <div className="du-mi-head">Machine</div>
                  {machines.map((m) => (
                    <button
                      key={`host:${m.id}`}
                      role="menuitemradio"
                      aria-checked={m.id === s.host}
                      disabled={!m.connected}
                      onClick={() => (setOpen(false), m.id !== s.host && pickHost(m.id))}
                    >
                      <span className="du-mi-name">{m.name}</span>
                      {!m.connected && <span className="du-mi-sub">offline</span>}
                    </button>
                  ))}
                  <div className="du-mi-head">{machine?.name ?? "This machine"}</div>
                </>
              )}
              {item(s.home, "Home")}
              {disks.map((d) =>
                d.saved || d.path === "/" || current === d.path ? (
                  item(d.path, d.name, d.size ? `${fmt(d.free)} free` : undefined)
                ) : (
                  // Never scanned: another disk can trigger a macOS "access removable volume" prompt on the Mac.
                  <Confirm
                    key={d.path}
                    className="du-mi-confirm"
                    label={`${d.name} · not scanned`}
                    confirm={`Scan ${d.name}? May show a prompt on the Mac`}
                    title={`${d.path} has not been scanned. Scanning another disk can show a macOS permission prompt on the Mac's screen.`}
                    onConfirm={() => pick(d.path)}
                  />
                ),
              )}
              {folders.length > 0 && <div className="du-mi-head">Saved folders</div>}
              {folders.map((f) => item(f, baseName(f), tilde(parentOf(f), s.home)))}
              {just && (
                <>
                  <div className="du-mi-head">Here</div>
                  {item(just, `Just ${baseName(just)}`, "new scan")}
                </>
              )}
            </div>
          )}
        </div>
        {busy ? (
          <button className="du-iconbtn" onClick={() => act(() => rpc.call("cancel", {}))} disabled={s.phase === "cancelling"} title="Stop scan">
            Stop
          </button>
        ) : (
          current && (
            <button className="du-iconbtn" aria-label="Rescan" title={`Rescan ${where(current)}${s.last && s.last.root === current ? ` · ${s.last.cancelled ? "stopped early" : `scanned ${ago(s.last.at)}`}${s.last.skipped > 0 ? ` · ${s.last.skipped} folders not read` : ""}` : ""}`} disabled={off} onClick={() => act(() => rpc.call("scan", { root: current }))}>
              ↻
            </button>
          )
        )}
      </div>
      {(busy || s.phase === "starting" || s.phase === "error" || !current) && (
      <p className="du-line du-muted">
        {busy ? (
          s.phase === "cancelling" ? (
            "Stopping…"
          ) : (
            <>
              Scanning {where(s.scanning ?? "")}
              {p && ` · ${fmt(p.bytes)}${s.expect ? ` of ${s.expect.source === "disk" ? "≈" : "~"}${fmt(s.expect.bytes)}` : ""}`}
              {est?.left != null ? ` · about ${dur(est.left)} left` : p ? ` · ${dur(p.ms)}` : ""}
            </>
          )
        ) : s.phase === "starting" ? (
          "Starting scanner…"
        ) : s.phase === "error" ? (
          <span className="du-err">{s.error}</span>
        ) : !current ? (
          `Nothing scanned yet.${s.macos ? " Privacy-protected folders (Photos, Messages, Mail, Desktop, Documents, Downloads) are skipped." : ""}`
        ) : null}
      </p>
      )}
      {busy && (
        <div className={`du-bar${est ? "" : " indeterminate"}`} aria-hidden="true" title={p?.current}>
          <i style={est ? { width: `${est.frac * 100}%` } : undefined} />
        </div>
      )}
    </div>
  );
}

// ---- list of the focused folder ------------------------------------------
function Row({ n, s, max, hot, setHot, open, act, rpc, inSet }: {
  n: ViewNode;
  s: State;
  max: number;
  hot: boolean;
  setHot: (p: string | null) => void;
  open: (n: ViewNode) => void;
  act: Act;
  rpc: Client;
  inSet: Suggestion | undefined;
}) {
  const real = n.kind === "dir" || n.kind === "file";
  const canDive = n.kind === "dir" && n.hasChildren;
  return (
    <li
      className={`du-row du-k-${n.kind}${hot ? " hot" : ""}${inSet ? " inset" : ""}`}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHot(n.path)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setHot(null)}
    >
      <button className="link du-name" disabled={!canDive} onClick={() => open(n)} title={real ? n.path : n.name}>
        <span className="du-nametext">{nm(n)}</span>
      </button>
      {n.kind === "skipped" || n.kind === "error" ? (
        <span className="du-skip">
          <span className="du-reason">{n.reason}</span>
          {n.kind === "skipped" && n.reason !== "Another volume" && n.reason !== "Virtual filesystem" && (
            <Confirm
              label="Scan anyway"
              confirm="May prompt on the Mac — scan?"
              disabled={s.phase === "scanning"}
              title="Reading this folder can show a macOS permission dialog on the Mac's screen."
              onConfirm={() => act(() => rpc.call("allow", { path: n.path }))}
            />
          )}
        </span>
      ) : (
        <>
          {real ? (
            <button
              className={`du-mark${inSet ? " on" : ""}`}
              aria-pressed={!!inSet}
              aria-label={inSet ? `Remove ${n.name} from delete set` : `Add ${n.name} to delete set`}
              title={inSet ? "In delete set — tap to remove" : "Add to delete set"}
              disabled={inSet?.status === "removing" || inSet?.status === "queued"}
              onClick={() => act(() => (inSet ? rpc.call("dismiss", { id: inSet.id }) : rpc.call("add", { path: n.path })))}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 8.5h6.6l.7-8.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          ) : (
            <span />
          )}
          <span className="du-size">
            {fmt(n.size)}
            <span className="du-meter">
              <i style={{ width: `${Math.max(2, (n.size / Math.max(max, 1)) * 100)}%` }} />
            </span>
          </span>
          {canDive ? (
            <button className="du-chev" aria-label={`Open ${nm(n)}`} onClick={() => open(n)}>
              ›
            </button>
          ) : (
            <span />
          )}
        </>
      )}
    </li>
  );
}

// ---- delete set -------------------------------------------------------------
function DeleteSet({ items, s, rpc, act, show }: { items: Suggestion[]; s: State; rpc: Client; act: Act; show: (p: string) => void }) {
  const nav = useBbNavigate();
  const set = items.filter((i) => ACTIVE.has(i.status) || i.status === "failed");
  const history = items.filter((i) => !ACTIVE.has(i.status) && i.status !== "failed");
  const pending = set.filter((i) => i.status === "open");
  const total = pending.reduce((t, i) => t + i.size, 0);
  const job = s.job;
  const running = !!job?.running;
  const [showHistory, setShowHistory] = useState(false);
  return (
    <div className="du-set">
      {job && (
        <div className={`du-job${running ? "" : " done"}`} role="status" aria-live="polite">
          <div className="du-jobline">
            <b>
              {running
                ? `${job.mode === "trash" ? "Moving to Trash" : "Deleting"} ${Math.min(job.done + 1, job.total)} of ${job.total}`
                : `${job.mode === "trash" ? "Moved to Trash" : "Deleted"} ${job.done - job.failed} of ${job.total}`}
            </b>
            <span className="du-muted">
              {fmt(job.freed)} {job.mode === "trash" ? "moved" : "freed"}
              {job.failed > 0 && ` · ${job.failed} failed`}
            </span>
            {running && (
              <button onClick={() => act(() => rpc.call("stopRun", null))} className="du-small">
                Stop
              </button>
            )}
          </div>
          <div className="du-bar" aria-hidden="true">
            <i style={{ width: `${(job.total ? job.done / job.total : 1) * 100}%` }} />
          </div>
          {running && job.current && <p className="du-current">{clip(tilde(job.current, s.home), 80)}</p>}
          {!running && job.mode === "trash" && <p className="du-muted du-note">Trash still uses the space until it is emptied.</p>}
        </div>
      )}
      {set.length === 0 && !job ? (
        <p className="du-empty">
          Nothing to delete yet. Tap <span className="du-mark-demo">+</span> on a folder or file to add it here, or ask an agent to find what can go.
        </p>
      ) : (
        <>
          {pending.length > 0 && (
            <div className="du-setsum">
              <div>
                <b>{fmt(total)}</b> <span className="du-muted">in {pending.length} item{pending.length === 1 ? "" : "s"}</span>
              </div>
              <div className="du-setacts">
                <button className="link du-muted" disabled={running} onClick={() => act(() => rpc.call("clear", {}))}>
                  Clear list
                </button>
                <Confirm label="Move all to Trash" confirm={`Trash ${pending.length}?`} disabled={running} onConfirm={() => act(() => rpc.call("run", { mode: "trash" }))} />
                <Confirm
                  label="Delete all"
                  confirm={`Delete ${fmt(total)} forever?`}
                  danger
                  className="primary"
                  disabled={running}
                  onConfirm={() => act(() => rpc.call("run", { mode: "delete" }))}
                />
              </div>
            </div>
          )}
          <ul className="du-sugs">
            {set.map((i) => (
              <li key={i.id} className={`du-sug st-${i.status}`}>
                <div className="du-sug-head">
                  <button className="link du-itemname" onClick={() => show(i.path)} title={i.path}>
                    <b>{i.path.slice(i.path.lastIndexOf("/") + 1)}</b>
                    <span className="du-muted du-path">{tilde(parentOf(i.path), s.home)}</span>
                  </button>
                  <span className="du-size">{fmt(i.size)}</span>
                  {i.status === "open" || i.status === "failed" ? (
                    <button className="du-x" aria-label="Remove from delete set" disabled={running} onClick={() => act(() => rpc.call("dismiss", { id: i.id }))}>
                      ×
                    </button>
                  ) : (
                    <span className="du-st">{i.status === "removing" ? <i className="du-spin" /> : "queued"}</span>
                  )}
                </div>
                {i.status === "failed" && <p className="du-err du-why">Failed: {i.error}</p>}
                <p className="du-why">
                  {i.reason}
                  {i.threadId ? (
                    <button className="link du-from" onClick={() => nav.toThread(i.threadId, { split: true })}>
                      {" "}
                      — <ThreadTitle threadId={i.threadId} />
                    </button>
                  ) : null}
                </p>
              </li>
            ))}
          </ul>
          {!running && job && (
            <button className="link du-muted" onClick={() => act(() => rpc.call("clear", {}))}>
              Dismiss
            </button>
          )}
        </>
      )}
      {history.length > 0 && (
        <>
          <button className="link du-muted du-histbtn" onClick={() => setShowHistory(!showHistory)}>
            {showHistory ? "Hide" : "Show"} history ({history.length})
          </button>
          {showHistory && (
            <ul className="du-done">
              {history.map((i) => (
                <li key={i.id}>
                  <span className="du-path">{tilde(i.path, s.home)}</span>
                  <span className="du-muted">
                    {i.status} · {fmt(i.size)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

// ---- page -----------------------------------------------------------------
const HOST_KEY = "disk-usage:host";
function DiskUsage() {
  const raw = useRpc<typeof contract>();
  /** The machine on screen ("" = the bb server's own); remembered per browser. */
  const [host, setHostRaw] = useState<string>(() => {
    try {
      return localStorage.getItem(HOST_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const setHost = (id: string) => {
    try {
      localStorage.setItem(HOST_KEY, id);
    } catch {}
    setHostRaw(id);
  };
  // Every call names the machine on screen (dismiss and stopRun act on ids).
  const rpc = useMemo(
    () => ({ ...raw, call: ((m: string, input: any) => raw.call(m as any, m === "dismiss" || m === "stopRun" ? input : { ...input, host })) as Client["call"] }) as Client,
    [raw, host],
  );
  const [s, setS] = useState<State | null>(null);
  const [view, setView] = useState<ViewNode | null>(null);
  const [cam, setCam] = useState<Cam>(IDENTITY);
  const [hot, setHot] = useState<string | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [msg, setMsg] = useState<{ text: string; err?: boolean } | null>(null);
  const [tab, setTab] = useState<"folder" | "set">("folder");
  const phase = useRef<string | null>(null);
  const anim = useRef(0);
  const crumbsRef = useRef<HTMLElement>(null);
  const composer = useComposer();
  /** Put a folder pill into the chat in view; its sizes travel with the message. */
  const pageNav = useBbNavigate();
  const chatThread = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  /**
   * Beside a thread: add a folder pill to that thread's message box.
   * Full screen (phone): start a new chat with the pill already in it.
   */
  const discuss = (n: ViewNode) => {
    try {
      const on = s && s.machines.find((m) => m.id === s.host && !m.local);
      // Another machine's folder: the id carries the host, the label its name.
      const pill = { provider: "folder", id: on ? `${on.id}:${n.path}` : n.path, label: `${nm(n) || n.path}${on ? ` on ${on.name}` : ""} · ${fmt(n.size)}` };
      if (chatThread) {
        composer.insert([pill, " "], { at: "end" });
        try {
          composer.focus();
        } catch {}
        setMsg({ text: `Added ${nm(n)} to the message box of the chat next to this panel` });
      } else {
        composer.insert([pill, " What can I safely delete here?"], { at: "end" });
        pageNav.toCompose({ focusPrompt: true });
      }
    } catch (e) {
      setMsg({ text: String((e as Error).message ?? e), err: true });
    }
  };

  /** Titles of folders seen so far, for the breadcrumbs. */
  const seen = useRef(new Map<string, string>());
  const disks = useRef<State["disks"]>([]);
  disks.current = s?.disks ?? [];
  /** Fetch a view; at a disk's top level, add the disk's free space as one more wedge. */
  const load = useCallback(
    async (p: string) => {
      const v = await rpc.call("view", { path: p, depth: RINGS });
      for (const n of [v, ...(v.children ?? [])]) if (n.title) seen.current.set(n.path, n.title);
      const d = disks.current.find((x) => x.path === v.path);
      if (!d || d.free <= 0) return v;
      return { ...v, children: [...(v.children ?? []), { name: "Free space", path: ":free", kind: "free" as const, size: d.free, files: 0 }] };
    },
    [rpc],
  );
  const refresh = useCallback(async () => {
    const st = await rpc.call("state", {});
    setS(st);
    const finished = phase.current !== null && phase.current !== st.phase && st.phase === "ready";
    phase.current = st.phase;
    setItems(await rpc.call("suggestions", {}));
    return { st, finished };
  }, [rpc]);

  // First load, and reload the chart in place whenever a scan finishes or the
  // tree changes (removals).
  const reloadView = useCallback(
    async (root: string | null, keep: string | null) => {
      if (!root) return;
      try {
        setView(await load(keep ?? root));
      } catch {
        setView(await load(root));
      }
    },
    [load],
  );
  const viewPath = useRef<string | null>(null);
  viewPath.current = view?.path ?? null;
  useEffect(() => {
    let live = true;
    refresh()
      .then(({ st }) => {
        if (live) reloadView(st.root, null);
      })
      .catch((e) => {
        if (!live) return;
        // A machine that can't be reached: back to the bb server's machine, saying why.
        setMsg({ text: `Couldn't open that machine: ${String((e as Error).message ?? e)}`, err: true });
        if (host) setHost("");
      });
    return () => {
      live = false;
    };
  }, [refresh, reloadView]);
  /** Switch machines: clear the chart while the other machine's state loads. */
  const pickHost = (id: string) => {
    setView(null);
    setS(null);
    seen.current.clear();
    phase.current = null;
    setTab("folder");
    setHost(id);
  };
  useRealtime(
    "state",
    useCallback(() => {
      refresh().then(({ st, finished }) => {
        if (finished) reloadView(st.root, viewPath.current);
      });
    }, [refresh, reloadView]),
  );

  const animate = (from: Cam, to: Cam) =>
    new Promise<void>((done) => {
      const id = ++anim.current;
      const t0 = performance.now();
      const step = (now: number) => {
        if (id !== anim.current) return done();
        const t = ease(Math.min(1, (now - t0) / ANIM_MS));
        setCam({ a0: lerp(from.a0, to.a0, t), a1: lerp(from.a1, to.a1, t), d: lerp(from.d, to.d, t) });
        if (t < 1) requestAnimationFrame(step);
        else done();
      };
      requestAnimationFrame(step);
    });

  /** Move the chart to `target`, animating when it is inside or above the current view. */
  const go = async (target: string) => {
    if (!view || target === view.path) return;
    setHot(null);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (within(target, view.path)) {
      // Dive: zoom the current rings onto the target, then swap in fresh data.
      const arc = layout(view).find((a) => a.node.path === target);
      const next = load(target);
      if (arc && !reduce) await animate(IDENTITY, { a0: arc.a0, a1: arc.a1, d: arc.depth });
      const v = await next;
      anim.current++;
      setView(v);
      setCam(IDENTITY);
    } else {
      const v = await load(target);
      const arc = within(view.path, target) ? layout(v).find((a) => a.node.path === view.path) : undefined;
      anim.current++;
      setView(v);
      if (arc && !reduce) {
        const from = { a0: arc.a0, a1: arc.a1, d: arc.depth };
        setCam(from);
        await animate(from, IDENTITY);
      } else setCam(IDENTITY);
    }
  };

  const act: Act = useCallback(
    async (f) => {
      setMsg(null);
      try {
        const r = (await f()) as { message?: string } | undefined;
        if (r?.message) setMsg({ text: r.message });
        const { st } = await refresh();
        // Keep the current folder unless the scan on screen changed (scope switch).
        const keep = viewPath.current && st.root && within(viewPath.current, st.root) && view?.scanRoot === st.root ? viewPath.current : null;
        if (st.root) reloadView(st.root, keep);
      } catch (e) {
        setMsg({ text: String((e as Error).message ?? e), err: true });
      }
    },
    [refresh, reloadView, view?.scanRoot],
  );
  useEffect(() => {
    if (!msg || msg.err) return;
    const t = setTimeout(() => setMsg(null), 3000);
    return () => clearTimeout(t);
  }, [msg]);

  const scanRoot = view?.scanRoot ?? s?.root ?? null;
  const onUp = view && scanRoot && view.path !== scanRoot ? () => go(parentOf(view.path)) : null;
  const open = (n: ViewNode) => {
    if (n.kind === "dir" && n.hasChildren) go(n.path);
  };
  const show = (p: string) => {
    setTab("folder");
    go(parentOf(p)).then(() => setHot(p));
  };
  const crumbs = useMemo(() => {
    if (!view || !scanRoot) return [];
    const out = [scanRoot];
    let cur = scanRoot;
    for (const seg of view.path.slice(scanRoot.length).split("/").filter(Boolean)) out.push((cur = cur === "/" ? "/" + seg : cur + "/" + seg));
    return out;
  }, [view, scanRoot]);
  useLayoutEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [crumbs]);

  if (!s) return <div className="du">Loading…</div>;
  const active = items.filter((x) => ACTIVE.has(x.status));
  const setByPath = new Map(active.map((x) => [x.path, x]));
  const marked = new Set(setByPath.keys());
  const setBytes = active.filter((x) => x.status === "open").reduce((t, x) => t + x.size, 0);
  const kids = view?.children ?? [];
  const max = kids.reduce((m, k) => Math.max(m, k.size), 0);
  const stale = s.phase === "scanning" && (s.scanning === s.root || !within(s.scanning ?? "", s.root ?? "\0"));
  return (
    <div className="du">
      <Status s={s} rpc={rpc} act={act} here={view?.path ?? null} pickHost={pickHost} />
      {msg && (
        <p className={`du-msg${msg.err ? " du-err" : ""}`} role="alert">
          {msg.text}
        </p>
      )}
      {view && s.root && (
        <div className={`du-main${stale ? " stale" : ""}`}>

          <div className="du-chart">
            <div className="du-chartbar">
            <nav className="du-crumbs" aria-label="Folder path" ref={crumbsRef}>
              {crumbs.map((c, i) => (
                <span key={c} className="du-crumb">
                  {i > 0 && <span className="du-sep">›</span>}
                  <button className="link" disabled={c === view.path} onClick={() => go(c)}>
                    {i === 0 ? tilde(c, s.home) : (seen.current.get(c) ?? c.slice(c.lastIndexOf("/") + 1))}
                  </button>
                </span>
              ))}
            </nav>
            {view.threadId && (
              <button className="du-ask" onClick={() => pageNav.toThread(view.threadId!, { split: true })} title="Open the bb thread that owns this folder">
                Open thread
              </button>
            )}
            <button className="du-ask" onClick={() => discuss(hot ? (view.children?.find((c) => c.path === hot) ?? view) : view)} title={chatThread ? "Add this folder (with its sizes) to the message box of the chat beside this panel" : "Start a new chat with this folder attached"}>
              {chatThread ? (
                <>
                  Add to <span className="du-askto"><ThreadTitle threadId={chatThread} /></span>
                </>
              ) : (
                "Ask in new chat"
              )}
            </button>
            </div>
            <Sunburst view={view} cam={cam} hot={hot} marked={marked} onHot={setHot} onOpen={(a) => open(a.node)} onUp={onUp} />
          </div>
          <section className="du-side">
            <div className="du-tabs" role="tablist">
              <button role="tab" aria-selected={tab === "folder"} onClick={() => setTab("folder")}>
                {nm(view) || "Folder"} <span className="du-muted">{fmt(view.size)}</span>
              </button>
              <button role="tab" aria-selected={tab === "set"} onClick={() => setTab("set")}>
                Delete set
                {(active.length > 0 || s.job?.running) && <span className="du-count">{s.job?.running ? "…" : active.length}</span>}
              </button>
            </div>
            {tab === "folder" ? (
              <>
                <ul className="du-list">
                  {kids.map((n) => (
                    <Row key={n.path} n={n} s={s} max={max} hot={hot === n.path} setHot={setHot} open={open} act={act} rpc={rpc} inSet={setByPath.get(n.path)} />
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
              <DeleteSet items={items} s={s} rpc={rpc} act={act} show={show} />
            )}
          </section>
        </div>
      )}
      {(active.length > 0 || s.job?.running) && tab === "folder" && (
        <button className="du-setbar" onClick={() => setTab("set")}>
          {s.job?.running ? (
            <span>
              {s.job.mode === "trash" ? "Moving to Trash" : "Deleting"} {Math.min(s.job.done + 1, s.job.total)}/{s.job.total} · {fmt(s.job.freed)}
            </span>
          ) : (
            <span>
              Delete set · {active.length} item{active.length === 1 ? "" : "s"} · <b>{fmt(setBytes)}</b>
            </span>
          )}
          <span>Review ›</span>
        </button>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "disk-usage",
    title: "Disk Usage",
    icon: "disk-usage-pie",
    path: "disk-usage",
    component: () => <DiskUsage />,
  });
});
