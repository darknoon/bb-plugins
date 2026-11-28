import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { ThreadTitle, definePluginApp, useBbNavigate, useComposer, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { State, Suggestion, contract } from "./server";
import type { ViewNode } from "./model";
import "./disk-usage.css";

type Client = ReturnType<typeof useRpc<typeof contract>>;
type Act = (f: () => Promise<unknown>) => Promise<void>;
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
  const total = Math.max(root.size, 1);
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
const S = 520,
  C = S / 2,
  R0 = 88,
  RW = (C - R0 - 4) / RINGS;
/** Where an arc sits in the chart: the point a zoom grows out of or into. */
function centroid(a: Arc) {
  const m = (a.a0 + a.a1) / 2,
    r = R0 + (a.depth - 0.5) * RW;
  return { x: C + r * Math.sin(m), y: C - r * Math.cos(m) };
}
/** A zoom between two levels: the outgoing view, and the point both views scale around. */
export interface Zoom {
  prev: ViewNode;
  origin: { x: number; y: number };
  dir: "in" | "out";
  key: number;
}
const ZOOM = 2.6;

function sector(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number) {
  if (a1 - a0 >= TAU - 1e-4) a1 = a0 + TAU - 1e-4;
  const p = (r: number, a: number) => `${(cx + r * Math.sin(a)).toFixed(2)},${(cy - r * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p(r1, a0)}A${r1},${r1} 0 ${large} 1 ${p(r1, a1)}L${p(r0, a1)}A${r0},${r0} 0 ${large} 0 ${p(r0, a0)}Z`;
}
function fill(a: Arc) {
  const k = a.node.kind;
  if (k === "rest" || k === "small") return `hsl(${a.hue} 8% ${60 + a.depth * 4}%)`;
  const light = 50 + (a.depth - 1) * 8;
  return k === "file" ? `hsl(${a.hue} 35% ${light + 6}%)` : `hsl(${a.hue} 68% ${light}%)`;
}

function Rings({ view, hot, marked, live }: { view: ViewNode; hot: string | null; marked: Set<string>; live: boolean }) {
  const arcs = useMemo(() => layout(view), [view]);
  return (
    <>
      {arcs.map((a) => {
        const geo = sector(C, C, R0 + (a.depth - 1) * RW + 1, R0 + a.depth * RW, a.a0, a.a1);
        return (
          <g key={a.node.path}>
            <path
              d={geo}
              fill={fill(a)}
              data-path={live ? a.node.path : undefined}
              className={`du-arc${live && hot === a.node.path ? " hot" : ""}${live && a.node.kind === "dir" && a.node.hasChildren ? " dive" : ""}`}
            />
            {marked.has(a.node.path) && <path d={geo} fill="url(#du-hatch)" pointerEvents="none" />}
          </g>
        );
      })}
    </>
  );
}

function Sunburst({
  view,
  zoom,
  hot,
  marked,
  onHot,
  onOpen,
  onUp,
  onZoomed,
}: {
  view: ViewNode;
  zoom: Zoom | null;
  hot: string | null;
  marked: Set<string>;
  onHot: (p: string | null) => void;
  onOpen: (a: Arc) => void;
  onUp: (() => void) | null;
  onZoomed: () => void;
}) {
  const arcs = useMemo(() => layout(view), [view]);
  const byPath = useMemo(() => new Map(arcs.map((a) => [a.node.path, a])), [arcs]);
  const c = C,
    r0 = R0;
  const wrap = useRef<HTMLDivElement>(null);
  const curRef = useRef<SVGGElement>(null);
  const prevRef = useRef<SVGGElement>(null);
  const [press, setPress] = useState<{ x: number; y: number; path: string | null; center: boolean } | null>(null);

  // The zoom: the outgoing level scales up (in) or down (out) around the
  // tapped segment and fades, while the new level grows from or settles to it.
  useLayoutEffect(() => {
    if (!zoom) return;
    const cur = curRef.current,
      prev = prevRef.current;
    if (!cur || !prev) return onZoomed();
    const o = `${zoom.origin.x}px ${zoom.origin.y}px`;
    cur.style.transformOrigin = prev.style.transformOrigin = o;
    const opts: KeyframeAnimationOptions = { duration: 480, easing: "cubic-bezier(.25,.8,.25,1)", fill: "both" };
    const big = `scale(${ZOOM})`,
      small = `scale(${1 / ZOOM})`;
    const [prevTo, curFrom] = zoom.dir === "in" ? [big, small] : [small, big];
    const a1 = prev.animate([{ transform: "scale(1)", opacity: 1 }, { transform: prevTo, opacity: 0 }], opts);
    const a2 = cur.animate([{ transform: curFrom, opacity: 0 }, { transform: "scale(1)", opacity: 1 }], opts);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      a2.cancel();
      onZoomed();
    };
    a2.finished.then(finish, finish);
    return () => {
      a1.cancel();
      a2.cancel();
    };
  }, [zoom?.key]);

  const hit = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y) as Element | null;
    return { path: el?.getAttribute("data-path") ?? null, center: !!el?.closest("[data-center]") };
  };
  const local = (e: RPointerEvent) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: RPointerEvent) => {
    if (e.button !== 0 || zoom) return;
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {}
    const h = hit(e.clientX, e.clientY);
    setPress({ ...local(e), ...h });
    onHot(h.path);
  };
  const move = (e: RPointerEvent) => {
    if (zoom) return;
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

  const hotArc = hot ? byPath.get(hot) : undefined;
  const label = hotArc?.node ?? view;
  const shown = press?.path ? byPath.get(press.path)?.node : null;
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
          <clipPath id="du-disc">
            <circle cx={C} cy={C} r={C - 1} />
          </clipPath>
        </defs>
        <g clipPath="url(#du-disc)">
        {zoom && (
          <g ref={prevRef} className="du-layer" pointerEvents="none">
            <Rings view={zoom.prev} hot={null} marked={marked} live={false} />
          </g>
        )}
        <g ref={curRef} className="du-layer" key={view.path}>
          <Rings view={view} hot={hot} marked={marked} live={!zoom} />
        </g>
        </g>
        <g className={`du-center${onUp ? " up" : ""}`} data-center>
          <circle cx={c} cy={c} r={r0 - 3} />
          <text x={c} y={c - 14} className="du-c-name">
            {label.name.length > 20 ? label.name.slice(0, 19) + "…" : label.name}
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
          <b>{shown.name}</b>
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
function Status({ s, rpc, act }: { s: State; rpc: Client; act: Act }) {
  const busy = s.phase === "scanning" || s.phase === "cancelling";
  const p = s.progress;
  const [editing, setEditing] = useState(false);
  const [root, setRoot] = useState(s.root ? tilde(s.root, s.home) : "~");
  if (editing && !busy)
    return (
      <form
        className="du-status du-scanform"
        onSubmit={(e) => {
          e.preventDefault();
          setEditing(false);
          act(() => rpc.call("scan", { root }));
        }}
      >
        <input autoFocus value={root} onChange={(e) => setRoot(e.target.value)} aria-label="Folder to scan" spellCheck={false} autoCapitalize="off" />
        <button type="submit" className="primary">
          Scan
        </button>
        <button type="button" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </form>
    );
  return (
    <div className={`du-status du-${s.phase}`} role="status" aria-live="polite">
      <div className="du-statusrow">
        <div className="du-statustext">
          {busy ? (
            <>
              <b>{s.phase === "cancelling" ? "Stopping…" : `Scanning ${tilde(s.scanning ?? "", s.home)}`}</b>
              <span className="du-muted">
                {p ? `${num(p.files)} files · ${fmt(p.bytes)} · ${dur(p.ms)}` : "starting…"}
              </span>
            </>
          ) : s.phase === "starting" ? (
            <span>Starting scanner…</span>
          ) : s.phase === "error" ? (
            <span className="du-err">{s.error}</span>
          ) : s.last ? (
            <>
              <button className="link du-rootbtn" onClick={() => setEditing(true)} title="Scan another folder">
                <span className={`du-dot ${s.last.cancelled ? "warn" : "ok"}`} />
                {tilde(s.last.root, s.home)} ▾
              </button>
              <span className="du-muted">
                {s.last.cancelled ? "stopped early" : ago(s.last.at)} · {fmt(s.last.bytes)}
                {s.last.skipped > 0 && ` · ${s.last.skipped} not read`}
              </span>
            </>
          ) : (
            <span>
              No scan yet.
              {s.macos && " Privacy-protected macOS folders (Photos, Messages, Mail, Desktop, Documents, Downloads) are skipped."}
            </span>
          )}
        </div>
        {busy ? (
          <button onClick={() => act(() => rpc.call("cancel", null))} disabled={s.phase === "cancelling"}>
            Stop
          </button>
        ) : (
          <button className={s.root ? "" : "primary"} disabled={s.phase === "starting" || s.phase === "error"} onClick={() => act(() => rpc.call("scan", { root: s.root ?? "~" }))}>
            {s.root ? "Rescan" : "Scan home"}
          </button>
        )}
      </div>
      {busy && (
        <>
          <div className="du-bar indeterminate" aria-hidden="true">
            <i />
          </div>
          {p?.current && <p className="du-current">{clip(tilde(p.current, s.home), 80)}</p>}
        </>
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
        {n.name}
        {canDive && <span className="du-chev">›</span>}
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
          <span className="du-size">
            {fmt(n.size)}
            <span className="du-meter">
              <i style={{ width: `${Math.max(2, (n.size / Math.max(max, 1)) * 100)}%` }} />
            </span>
          </span>
          {real ? (
            <button
              className={`du-mark${inSet ? " on" : ""}`}
              aria-pressed={!!inSet}
              aria-label={inSet ? `Remove ${n.name} from delete set` : `Add ${n.name} to delete set`}
              title={inSet ? "In delete set — tap to remove" : "Add to delete set"}
              disabled={inSet?.status === "removing" || inSet?.status === "queued"}
              onClick={() => act(() => (inSet ? rpc.call("dismiss", { id: inSet.id }) : rpc.call("add", { path: n.path })))}
            >
              {inSet ? "✓" : "+"}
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
                <button className="link du-muted" disabled={running} onClick={() => act(() => rpc.call("clear", null))}>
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
            <button className="link du-muted" onClick={() => act(() => rpc.call("clear", null))}>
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
function DiskUsage() {
  const rpc = useRpc<typeof contract>();
  const [s, setS] = useState<State | null>(null);
  const [view, setView] = useState<ViewNode | null>(null);
  const [zoom, setZoom] = useState<Zoom | null>(null);
  const [hot, setHot] = useState<string | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [msg, setMsg] = useState<{ text: string; err?: boolean } | null>(null);
  const [tab, setTab] = useState<"folder" | "set">("folder");
  const phase = useRef<string | null>(null);
  const anim = useRef(0);
  const crumbsRef = useRef<HTMLElement>(null);
  const composer = useComposer();
  /** Put a folder pill into the chat in view; its sizes travel with the message. */
  const discuss = (n: ViewNode) => {
    try {
      composer.insert([{ provider: "folder", id: n.path, label: `${n.name || n.path} · ${fmt(n.size)}` }, " "], { at: "end" });
      try {
        composer.focus();
      } catch {}
      setMsg({ text: `Added ${n.name} to your message` });
    } catch (e) {
      setMsg({ text: String((e as Error).message ?? e), err: true });
    }
  };

  const load = useCallback((p: string) => rpc.call("view", { path: p, depth: RINGS }), [rpc]);
  const refresh = useCallback(async () => {
    const st = await rpc.call("state", null);
    setS(st);
    const finished = phase.current !== null && phase.current !== st.phase && st.phase === "ready";
    phase.current = st.phase;
    setItems(await rpc.call("suggestions", null));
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
    refresh().then(({ st }) => reloadView(st.root, null));
  }, [refresh, reloadView]);
  useRealtime(
    "state",
    useCallback(() => {
      refresh().then(({ st, finished }) => {
        if (finished) reloadView(st.root, viewPath.current);
      });
    }, [refresh, reloadView]),
  );

  /** Move the chart to `target`, zooming when it is inside or above the current view. */
  const go = async (target: string) => {
    if (!view || target === view.path) return;
    setHot(null);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const v = await load(target);
    const id = ++anim.current;
    let origin: { x: number; y: number } | null = null;
    let dir: Zoom["dir"] = "in";
    if (within(target, view.path)) {
      // The tapped segment in the current chart (or its outermost visible ancestor).
      let p = target;
      let arc: Arc | undefined;
      const arcs = layout(view);
      while (!arc && p !== view.path) {
        arc = arcs.find((a) => a.node.path === p);
        p = parentOf(p);
      }
      if (arc) origin = centroid(arc);
    } else if (within(view.path, target)) {
      dir = "out";
      const arcs = layout(v);
      let p = view.path;
      let arc: Arc | undefined;
      while (!arc && p !== target) {
        arc = arcs.find((a) => a.node.path === p);
        p = parentOf(p);
      }
      if (arc) origin = centroid(arc);
    }
    setZoom(origin && !reduce ? { prev: view, origin, dir, key: id } : null);
    setView(v);
  };

  const act: Act = useCallback(
    async (f) => {
      setMsg(null);
      try {
        const r = (await f()) as { message?: string } | undefined;
        if (r?.message) setMsg({ text: r.message });
        const { st } = await refresh();
        if (st.root) reloadView(st.root, viewPath.current);
      } catch (e) {
        setMsg({ text: String((e as Error).message ?? e), err: true });
      }
    },
    [refresh, reloadView],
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
  const stale = s.phase === "scanning" && s.scanning === s.root;
  return (
    <div className="du">
      <Status s={s} rpc={rpc} act={act} />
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
                    {i === 0 ? tilde(c, s.home) : c.slice(c.lastIndexOf("/") + 1)}
                  </button>
                </span>
              ))}
            </nav>
            <button className="du-ask" onClick={() => discuss(hot ? (view.children?.find((c) => c.path === hot) ?? view) : view)} title="Attach this folder's sizes to your message">
              Ask agent
            </button>
            </div>
            <Sunburst
              view={view}
              zoom={zoom}
              hot={hot}
              marked={marked}
              onHot={setHot}
              onOpen={(a) => open(a.node)}
              onUp={onUp}
              onZoomed={() => setZoom(null)}
            />
          </div>
          <section className="du-side">
            <div className="du-tabs" role="tablist">
              <button role="tab" aria-selected={tab === "folder"} onClick={() => setTab("folder")}>
                {view.name || "Folder"} <span className="du-muted">{fmt(view.size)}</span>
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
