import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { ThreadTitle, definePluginApp, experimental_copyToClipboard as copyToClipboard, useBbNavigate, useComposer, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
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

// ---- icons: one 24-unit grid, one stroke, always 16px ----------------------
const ICONS = {
  refresh: "M21 12a9 9 0 1 1-9-9c2.5 0 4.9 1 6.7 2.7L21 8M21 3v5h-5",
  stop: "M6 6h12v12H6z",
  down: "m7 10 5 5 5-5",
  right: "m9 18 6-6-6-6",
  check: "M20 6 9 17l-5-5",
  close: "M18 6 6 18M6 6l12 12",
  copy: "M9 8h11v13H9zM15 8V3H4v13h5",
  trash: "M4 6.5h16M18 6.5 17 20H7L6 6.5M9 6.5V4h6v2.5",
  desktop: "M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM8 20h8M12 16v4",
  laptop: "M6 5h12a1 1 0 0 1 1 1v9H5V6a1 1 0 0 1 1-1zM2.5 19h19",
};
function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="du-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

async function copyText(text: string) {
  if (!(await copyToClipboard({ text }))) throw Error("The browser blocked copying");
}
/** Copies a full path; the icon turns into a check for a moment. */
function CopyPath({ path, className }: { path: string; className: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => setState("idle"), [path]);
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      className={className}
      aria-label={state === "done" ? "Path copied" : state === "failed" ? "Copy failed" : `Copy path ${path}`}
      title={state === "failed" ? "The browser blocked copying" : `Copy path\n${path}`}
      onClick={() =>
        copyText(path).then(
          () => setState("done"),
          () => setState("failed"),
        )
      }
    >
      <Icon name={state === "done" ? "check" : state === "failed" ? "close" : "copy"} />
    </button>
  );
}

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
  onMenu,
}: {
  view: ViewNode;
  cam: Cam;
  hot: string | null;
  marked: Set<string>;
  onHot: (p: string | null) => void;
  onOpen: (a: Arc) => void;
  onUp: (() => void) | null;
  onMenu: OpenMenu;
}) {
  const arcs = useMemo(() => layout(view), [view]);
  const byPath = useMemo(() => new Map(arcs.map((a) => [a.node.path, a])), [arcs]);
  const S = 520,
    c = S / 2,
    r0 = 88,
    w = (c - r0 - 4) / RINGS;
  const wrap = useRef<HTMLDivElement>(null);
  const touch = useRef(false);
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
    touch.current = e.pointerType !== "mouse";
    if (e.button !== 0 || e.ctrlKey) return; // right-click, or Control-click on a Mac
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
        onContextMenu={(e) => {
          const a = byPath.get(hit(e.clientX, e.clientY).path ?? "");
          // A long press on a touch screen already shows the slice's name.
          if (touch.current) e.preventDefault();
          else if (a) onMenu(e, a.node);
        }}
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
          <text x={c} y={c - 26} className="du-c-name">
            {nm(label).length > 16 ? nm(label).slice(0, 15) + "…" : nm(label)}
          </text>
          <text x={c} y={c + 6} className="du-c-size">
            {fmt(label.size)}
          </text>
          {!hotArc && onUp && (
            <text x={c} y={c + 40} className="du-c-hint">
              Back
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
  label: ReactNode;
  confirm: ReactNode;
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
  // Well past the expected total the guess was wrong: show plain progress instead.
  if (!p || !e || p.bytes > e.bytes * 1.1) return null;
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

/** What a place is called: Home, a disk's name, or the folder's name. */
const placeName = (s: State, r: string) => (r === s.home ? "Home" : (s.disks.find((d) => d.path === r)?.name ?? baseName(r)));
const isBusy = (s: State) => s.phase === "scanning" || s.phase === "cancelling";

/**
 * Title and switcher in one: machines are the top level, the places on a
 * machine sit under it. One machine is open at a time; only the place on
 * screen carries a check.
 */
function ScopeMenu({ s, rpc, here, pick }: { s: State; rpc: Client; here: string | null; pick: (host: string, root: string) => void }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(s.host);
  const [peek, setPeek] = useState<Record<string, State | string>>({});
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => wrap.current?.contains(e.target as Node) || setOpen(false);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  const machine = s.machines.find((m) => m.id === s.host);
  const many = s.machines.length > 1;
  const toggle = () => {
    setShown(s.host);
    setPeek({});
    setOpen(!open);
  };
  /** Open another machine's group; its places come from that machine. */
  const expand = (id: string) => {
    setShown(id);
    if (id === s.host || typeof peek[id] === "object") return;
    setPeek((p) => ({ ...p, [id]: "" }));
    rpc.call("state", { host: id }).then(
      (st) => setPeek((p) => ({ ...p, [id]: st })),
      (e) => setPeek((p) => ({ ...p, [id]: String((e as Error).message ?? e) })),
    );
  };
  const keys = (e: RKeyboardEvent) => {
    if (e.key === "Escape") {
      setOpen(false);
      btn.current?.focus();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = Array.from(wrap.current?.querySelectorAll<HTMLButtonElement>(".du-menu button:not(:disabled)") ?? []);
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(i + (e.key === "ArrowDown" ? 1 : i < 0 ? 0 : -1) + all.length) % all.length]?.focus();
  };
  const choose = (host: string, root: string) => (setOpen(false), pick(host, root));

  const places = (st: State) => {
    const off = isBusy(st) || st.phase === "starting" || st.phase === "error";
    const current = st.host === s.host ? st.root : null;
    const row = (label: string, meta: string | undefined, on: boolean) => (
      <>
        <span className="du-mi-name">{label}</span>
        <span className="du-mi-meta">{meta}</span>
        <span className="du-mi-end">{on && <Icon name="check" />}</span>
      </>
    );
    const item = (root: string, label: string, meta?: string) => (
      <button key={root} className="du-mi" role="menuitemradio" aria-checked={current === root} disabled={off} onClick={() => choose(st.host, root)} title={root}>
        {row(label, meta, current === root)}
      </button>
    );
    const folders = st.folders.filter((f) => f !== current);
    if (current && current !== st.home && !st.disks.some((d) => d.path === current)) folders.unshift(current);
    return (
      <>
        {item(st.home, "Home", st.homeSaved ? undefined : "Not scanned")}
        {st.disks.map((d) =>
          d.saved || d.path === "/" || current === d.path ? (
            item(d.path, d.name, d.saved ? `${fmt(d.free)} free` : "Not scanned")
          ) : (
            // Never scanned: another disk can trigger a macOS "access removable volume" prompt on the Mac.
            <Confirm
              key={d.path}
              className="du-mi"
              disabled={off}
              label={row(d.name, "Not scanned", false)}
              confirm={row(`Scan ${d.name}?`, "May ask on the Mac", false)}
              title={`${d.path} has not been scanned. Scanning another disk can show a macOS permission prompt on the Mac's screen.`}
              onConfirm={() => choose(st.host, d.path)}
            />
          ),
        )}
        {folders.map((f) => item(f, baseName(f), tilde(parentOf(f), st.home)))}
      </>
    );
  };
  const group = (id: string) => {
    const st = id === s.host ? s : peek[id];
    return typeof st === "object" ? places(st) : <p className={`du-mi-note${st ? " du-err" : ""}`}>{st ? `Can't reach it: ${st}` : "Connecting…"}</p>;
  };
  // Drilled into a folder: offer to scan only that, so nobody has to type a path.
  const just = here && s.root && here !== s.root && within(here, s.root) && !isBusy(s) ? here : null;
  return (
    <div className="du-scope" ref={wrap} onKeyDown={keys}>
      <button ref={btn} className="du-title" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
        <span className="du-titletext">
          {s.root ? placeName(s, s.root) : "Choose a place"}
          {machine && !machine.local && <span className="du-on"> on {machine.name}</span>}
        </span>
        <Icon name="down" />
      </button>
      {open && (
        <div className="du-menu" role="menu">
          {many
            ? s.machines.map((m) => (
                <div key={m.id} className="du-group" role="group" aria-label={m.name}>
                  <button className="du-mi du-machine" role="menuitem" aria-expanded={shown === m.id} disabled={!m.connected} onClick={() => expand(m.id)}>
                    <Icon name={m.laptop ? "laptop" : "desktop"} />
                    <span className="du-mi-name">{m.name}</span>
                    <span className="du-mi-meta">{m.connected ? "" : "Offline"}</span>
                    <span className="du-mi-end">{m.connected && shown !== m.id && <Icon name="right" />}</span>
                  </button>
                  {shown === m.id && group(m.id)}
                </div>
              ))
            : places(s)}
          {just && (
            <div className="du-group">
              <button className="du-mi" role="menuitem" onClick={() => choose(s.host, just)} title={just}>
                <span className="du-mi-name">Scan only “{baseName(just)}”</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** One line under the header while something is happening (or went wrong). */
function Status({ s, rpc, act }: { s: State; rpc: Client; act: Act }) {
  const p = s.progress;
  if (s.phase === "scanning" || s.phase === "cancelling") {
    const est = estimate(s);
    const root = s.scanning ?? "";
    const known = s.disks.some((d) => d.path === root) || root === s.home;
    return (
      <div className="du-status" role="status">
        <p>
          <b>{s.phase === "cancelling" ? "Stopping…" : `Scanning ${known ? placeName(s, root) : tilde(root, s.home)}`}</b>
          {p && s.phase === "scanning" && (
            <span className="du-muted">
              {fmt(p.bytes)}
              {est && s.expect && p.bytes < s.expect.bytes && ` of about ${fmt(s.expect.bytes)}`}
              {est?.left != null && ` · ${dur(est.left)} left`}
            </span>
          )}
        </p>
        <div className={`du-bar${est ? "" : " indeterminate"}`} aria-hidden="true" title={p?.current}>
          <i style={est ? { width: `${est.frac * 100}%` } : undefined} />
        </div>
      </div>
    );
  }
  if (s.phase === "starting") return <p className="du-status du-muted">Starting scanner…</p>;
  if (s.phase === "error") return <p className="du-status du-err">{s.error}</p>;
  if (s.root) return null;
  return (
    <div className="du-first">
      <b>Nothing scanned yet</b>
      <p>
        See what takes up space on this machine.
        {s.macos && " Photos, Messages, Mail, Desktop, Documents and Downloads are skipped unless you allow them."}
      </p>
      <button className="du-btn primary" onClick={() => act(() => rpc.call("open", { root: s.home }))}>
        Scan Home
      </button>
    </div>
  );
}

// ---- right-click menu for a slice or a row ---------------------------------
type OpenMenu = (e: RMouseEvent, n: ViewNode) => void;
type MenuAt = { n: ViewNode; x: number; y: number };
const isReal = (n: ViewNode) => n.kind === "dir" || n.kind === "file";
function ItemMenu({ at, inSet, close, copy, toggle }: { at: MenuAt; inSet: Suggestion | undefined; close: () => void; copy: () => void; toggle: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: at.x, top: at.y });
  useLayoutEffect(() => {
    const el = ref.current!;
    const box = el.parentElement!;
    // Stay inside the visible part of the panel.
    setPos({
      left: Math.max(8, Math.min(at.x, box.clientWidth - el.offsetWidth - 8)),
      top: Math.max(box.scrollTop + 8, Math.min(at.y, box.scrollTop + box.clientHeight - el.offsetHeight - 8)),
    });
    el.focus({ preventScroll: true }); // arrow keys work; no item looks picked yet
  }, [at]);
  useEffect(() => {
    const away = (e: Event) => ref.current?.contains(e.target as Node) || close();
    document.addEventListener("pointerdown", away);
    document.addEventListener("wheel", away, { passive: true });
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("wheel", away);
      window.removeEventListener("blur", close);
    };
  }, [close]);
  const keys = (e: RKeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") close();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = Array.from(ref.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(i + (e.key === "ArrowDown" ? 1 : i < 0 ? 0 : -1) + all.length) % all.length]?.focus();
  };
  const run = (f: () => void) => () => (close(), f());
  return (
    <div className="du-menu du-ctx" role="menu" tabIndex={-1} aria-label={nm(at.n)} ref={ref} style={pos} onKeyDown={keys} onContextMenu={(e) => e.preventDefault()}>
      <p className="du-ctx-head">
        <span>{nm(at.n)}</span>
        <span>{fmt(at.n.size)}</span>
      </p>
      <button className="du-mi" role="menuitem" onClick={run(copy)}>
        <Icon name="copy" />
        Copy path
      </button>
      <button className="du-mi" role="menuitem" disabled={inSet?.status === "removing" || inSet?.status === "queued"} onClick={run(toggle)}>
        <Icon name="trash" />
        {inSet ? "Remove from delete set" : "Add to delete set"}
      </button>
    </div>
  );
}

// ---- list of the focused folder ------------------------------------------
function Row({ n, s, max, hot, setHot, open, act, rpc, inSet, toggle, onMenu }: {
  n: ViewNode;
  s: State;
  max: number;
  hot: boolean;
  setHot: (p: string | null) => void;
  open: (n: ViewNode) => void;
  act: Act;
  rpc: Client;
  inSet: Suggestion | undefined;
  toggle: (n: ViewNode) => void;
  onMenu: OpenMenu;
}) {
  const touch = useRef(false);
  const real = isReal(n);
  const canDive = n.kind === "dir" && n.hasChildren;
  return (
    <li
      className={`du-row du-k-${n.kind}${hot ? " hot" : ""}${inSet ? " inset" : ""}`}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHot(n.path)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setHot(null)}
      onPointerDown={(e) => (touch.current = e.pointerType !== "mouse")}
      onContextMenu={(e) => real && !touch.current && onMenu(e, n)}
    >
      <button className="link du-name" disabled={!canDive} onClick={() => open(n)} title={real ? n.path : n.name}>
        <span className="du-nametext">{nm(n)}</span>
      </button>
      {n.kind === "skipped" || n.kind === "error" ? (
        <span className="du-skip">
          <span className="du-reason">{n.reason}</span>
          {n.kind === "skipped" && n.reason !== "Another volume" && n.reason !== "Virtual filesystem" && (
            <Confirm
              className="du-btn"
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
            <span className="du-acts">
            <CopyPath path={n.path} className="du-iconbtn du-act du-copy" />
            <button
              className={`du-iconbtn du-act du-mark${inSet ? " on" : ""}`}
              aria-pressed={!!inSet}
              aria-label={inSet ? `Remove ${n.name} from delete set` : `Add ${n.name} to delete set`}
              title={inSet ? "Remove from delete set" : "Add to delete set"}
              disabled={inSet?.status === "removing" || inSet?.status === "queued"}
              onClick={() => toggle(n)}
            >
              <Icon name="trash" />
            </button>
            </span>
          ) : (
            <span />
          )}
          <span className="du-size">
            {fmt(n.size)}
            {n.kind !== "free" && (
              <span className="du-meter">
                <i style={{ width: `${Math.max(2, (n.size / Math.max(max, 1)) * 100)}%` }} />
              </span>
            )}
          </span>
          {canDive ? (
            <button className="du-chev" aria-label={`Open ${nm(n)}`} onClick={() => open(n)}>
              <Icon name="right" />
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
              <button onClick={() => act(() => rpc.call("stopRun", null))} className="du-btn">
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
          Nothing to delete yet. Use <Icon name="trash" /> on a folder or file to add it here, or ask an agent what can go.
        </p>
      ) : (
        <>
          {pending.length > 0 && (
            <div className="du-setsum">
              <div>
                <b>{fmt(total)}</b>
                <span className="du-muted">
                  {pending.length} item{pending.length === 1 ? "" : "s"}
                </span>
              </div>
              <div className="du-setacts">
                <button className="du-btn ghost" disabled={running} onClick={() => act(() => rpc.call("clear", {}))}>
                  Clear
                </button>
                <Confirm className="du-btn" label="Move to Trash" confirm={`Trash ${pending.length}?`} disabled={running} onConfirm={() => act(() => rpc.call("run", { mode: "trash" }))} />
                <Confirm
                  label="Delete"
                  confirm={`Delete ${fmt(total)} forever?`}
                  danger
                  className="du-btn destructive"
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
                    <button className="du-iconbtn" aria-label="Remove from delete set" disabled={running} onClick={() => act(() => rpc.call("dismiss", { id: i.id }))}>
                      <Icon name="close" />
                    </button>
                  ) : (
                    <span className="du-st">{i.status === "removing" ? <i className="du-spin" /> : "queued"}</span>
                  )}
                </div>
                {i.status === "failed" && <p className="du-err du-why">Failed: {i.error}</p>}
                {(i.threadId || i.reason !== "Added by you") && <p className="du-why">
                  {i.reason}
                  {i.threadId ? (
                    <button className="link du-from" onClick={() => nav.toThread(i.threadId, { split: true })}>
                      {" · "}
                      <ThreadTitle threadId={i.threadId} />
                    </button>
                  ) : null}
                </p>}
              </li>
            ))}
          </ul>
          {!running && job && (
            <button className="du-btn ghost" onClick={() => act(() => rpc.call("clear", {}))}>
              Dismiss
            </button>
          )}
        </>
      )}
      {history.length > 0 && (
        <>
          <button className="du-btn ghost" onClick={() => setShowHistory(!showHistory)}>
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
    () => ({ ...raw, call: ((m: string, input: any) => raw.call(m as any, m === "dismiss" || m === "stopRun" ? input : { host, ...input })) as Client["call"] }) as Client,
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
  const hostNow = useRef(host);
  hostNow.current = host;
  const refresh = useCallback(async () => {
    const st = await rpc.call("state", {});
    if (hostNow.current !== host) return { st, finished: false }; // switched machines meanwhile
    setS(st);
    const finished = phase.current !== null && phase.current !== st.phase && st.phase === "ready";
    phase.current = st.phase;
    setItems(await rpc.call("suggestions", {}));
    return { st, finished };
  }, [rpc, host]);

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
        setMsg({ text: `${host ? "Couldn't open that machine: " : ""}${String((e as Error).message ?? e)}`, err: true });
        if (host) setHost("");
      });
    return () => {
      live = false;
    };
  }, [refresh, reloadView]);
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

  /** Show a place, on this machine or another one. */
  const [moving, setMoving] = useState(false);
  const page = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useEffect(closeMenu, [view, closeMenu]);
  const pick = async (id: string, root: string) => {
    if (id === host) return act(() => rpc.call("open", { root }));
    setMsg(null);
    setMoving(true);
    try {
      await rpc.call("open", { host: id, root });
      setView(null);
      setS(null);
      seen.current.clear();
      phase.current = null;
      setTab("folder");
      setHost(id);
    } catch (e) {
      setMsg({ text: String((e as Error).message ?? e), err: true });
    }
    setMoving(false);
  };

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

  if (!s)
    return (
      <div className="du">
        {msg?.err ? (
          <div className="du-first">
            <b>Disk Usage didn't load</b>
            <p>{msg.text}</p>
            <button
              className="du-btn"
              onClick={() => {
                setMsg(null);
                refresh().then(
                  ({ st }) => reloadView(st.root, null),
                  (e) => setMsg({ text: String((e as Error).message ?? e), err: true }),
                );
              }}
            >
              Try again
            </button>
          </div>
        ) : (
          <p className="du-muted">Loading…</p>
        )}
      </div>
    );
  const active = items.filter((x) => ACTIVE.has(x.status));
  const setByPath = new Map(active.map((x) => [x.path, x]));
  const marked = new Set(setByPath.keys());
  const setBytes = active.filter((x) => x.status === "open").reduce((t, x) => t + x.size, 0);
  const kids = view?.children ?? [];
  // Bars compare folders with each other; free space would flatten them all.
  const max = kids.reduce((m, k) => (k.kind === "free" ? m : Math.max(m, k.size)), 0);
  const stale = s.phase === "scanning" && (s.scanning === s.root || !within(s.scanning ?? "", s.root ?? "\0"));
  const busy = isBusy(s);
  const disk = s.disks.find((d) => d.path === s.root);
  const scanned =
    s.last && s.last.root === s.root
      ? `${s.last.cancelled ? "Stopped early" : `Scanned ${ago(s.last.at)}`}${s.last.skipped > 0 ? `, ${s.last.skipped} folders not read` : ""}`
      : "";
  const deleting = !!s.job?.running;
  const toggleSet = (n: ViewNode) => {
    const x = setByPath.get(n.path);
    act(() => (x ? rpc.call("dismiss", { id: x.id }) : rpc.call("add", { path: n.path })));
  };
  const openMenu: OpenMenu = (e, n) => {
    if (!isReal(n)) return;
    e.preventDefault();
    const box = page.current!;
    const r = box.getBoundingClientRect();
    setMenu({ n, x: e.clientX - r.left + box.scrollLeft, y: e.clientY - r.top + box.scrollTop });
  };
  // The slice and row the menu is about stay lit while it is open.
  const lit = menu?.n.path ?? hot;
  return (
    <div className="du" ref={page}>
      <header className="du-head">
        <ScopeMenu s={s} rpc={rpc} here={view?.path ?? null} pick={pick} />
        {view && s.root && (
          <button
            className="du-btn du-ask"
            onClick={() => discuss(hot ? (view.children?.find((c) => c.path === hot) ?? view) : view)}
            title={chatThread ? "Add this folder and its sizes to the message box of the chat beside this panel" : "Start a new chat with this folder attached"}
          >
            {chatThread ? (
              <>
                Add to <ThreadTitle threadId={chatThread} />
              </>
            ) : (
              "Ask in new chat"
            )}
          </button>
        )}
        {busy ? (
          <button className="du-iconbtn" aria-label="Stop scan" title="Stop scan" disabled={s.phase === "cancelling"} onClick={() => act(() => rpc.call("cancel", {}))}>
            <Icon name="stop" />
          </button>
        ) : (
          s.root && (
            <button
              className="du-iconbtn"
              aria-label="Rescan"
              title={`Rescan ${placeName(s, s.root)}${scanned ? `\n${scanned}` : ""}`}
              disabled={s.phase !== "ready"}
              onClick={() => act(() => rpc.call("scan", { root: s.root! }))}
            >
              <Icon name="refresh" />
            </button>
          )
        )}
      </header>
      {moving ? <p className="du-status du-muted">Opening…</p> : <Status s={s} rpc={rpc} act={act} />}
      {view && s.root && (
        <>
          <div className="du-sub">
            {crumbs.length > 1 ? (
              <nav className="du-crumbs" aria-label="Folder path" ref={crumbsRef}>
                {crumbs.map((c, i) => (
                  <span key={c} className="du-crumb">
                    {i > 0 && <Icon name="right" />}
                    <button className="link" disabled={c === view.path} aria-current={c === view.path || undefined} onClick={() => go(c)}>
                      {i === 0 ? placeName(s, c) : (seen.current.get(c) ?? baseName(c))}
                    </button>
                  </span>
                ))}
                <CopyPath path={view.path} className="du-iconbtn" />
              </nav>
            ) : (
              <p className="du-muted">
                {fmt(view.size)}
                {disk ? ` used · ${fmt(disk.free)} free` : ""}
                <CopyPath path={view.path} className="du-iconbtn" />
              </p>
            )}
            {view.threadId && (
              <button className="du-btn" onClick={() => pageNav.toThread(view.threadId!, { split: true })} title="Open the bb thread that owns this folder">
                Open thread
              </button>
            )}
          </div>
          <div className={`du-main${stale ? " stale" : ""}`}>
          <div className="du-chart">
            <Sunburst view={view} cam={cam} hot={lit} marked={marked} onHot={setHot} onOpen={(a) => open(a.node)} onUp={onUp} onMenu={openMenu} />
          </div>
          <section className="du-side">
            <div className="du-tabs" role="tablist">
              <button role="tab" aria-selected={tab === "folder"} onClick={() => setTab("folder")}>
                Contents
              </button>
              <button role="tab" aria-selected={tab === "set"} onClick={() => setTab("set")}>
                Delete set
                {active.length > 0 && <span className="du-count">{active.length}</span>}
              </button>
            </div>
            {tab === "folder" ? (
              <>
                <ul className="du-list">
                  {kids.map((n) => (
                    <Row key={n.path} n={n} s={s} max={max} hot={lit === n.path} setHot={setHot} open={open} act={act} rpc={rpc} inSet={setByPath.get(n.path)} toggle={toggleSet} onMenu={openMenu} />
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
        </>
      )}
      {menu && (
        <ItemMenu
          at={menu}
          inSet={setByPath.get(menu.n.path)}
          close={closeMenu}
          copy={() =>
            copyText(menu.n.path).then(
              () => setMsg({ text: "Path copied" }),
              (e) => setMsg({ text: String((e as Error).message ?? e), err: true }),
            )
          }
          toggle={() => toggleSet(menu.n)}
        />
      )}
      <div className="du-dock">
        {msg && (
          <p className={`du-toast${msg.err ? " err" : ""}`} role={msg.err ? "alert" : "status"}>
            <span>{msg.text}</span>
            {msg.err && (
              <button className="du-iconbtn" aria-label="Dismiss" onClick={() => setMsg(null)}>
                <Icon name="close" />
              </button>
            )}
          </p>
        )}
        {(active.length > 0 || deleting) && tab === "folder" && (
          <button className="du-setbar" onClick={() => setTab("set")}>
            <span>
              {deleting
                ? `${s.job!.mode === "trash" ? "Moving to Trash" : "Deleting"} ${Math.min(s.job!.done + 1, s.job!.total)} of ${s.job!.total}`
                : `Delete set · ${fmt(setBytes)}`}
            </span>
            <Icon name="right" />
          </button>
        )}
      </div>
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
