//! diskscan: the scanning core of the bb Disk Usage plugin.
//!
//! It runs as a long-lived child process and speaks newline-delimited JSON:
//! one command per stdin line, one response or event per stdout line. The
//! scanned tree stays in memory so views are instant, and is saved to disk so
//! it survives restarts.
//!
//! Privacy-guarded macOS folders (Photos, Messages, Mail, Desktop, …) are
//! never listed unless the command names them in `allow`: listing them is
//! what raises a permission dialog, so the walker only `lstat`s the folder
//! itself and records it as a skipped node.

mod cli;
mod guard;
mod tree;

use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tree::{Kind, Raw, Tree};

/// Files smaller than this are folded into one "small files" entry per folder
/// to keep memory bounded on trees with millions of files.
const DEFAULT_SMALL: u64 = 256 * 1024;

static OUT: Mutex<()> = Mutex::new(());
fn emit(v: Value) {
    let _g = OUT.lock().unwrap();
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

#[derive(Default)]
struct Progress {
    files: AtomicU64,
    dirs: AtomicU64,
    bytes: AtomicU64,
    skipped: AtomicU64,
    current: Mutex<String>,
}

struct Walk<'a> {
    guard: &'a guard::Guard,
    small: u64,
    cancel: &'a AtomicBool,
    progress: &'a Progress,
    links: Mutex<HashSet<(u64, u64)>>,
}

fn name_of(p: &Path) -> String {
    match p.file_name() {
        Some(n) => String::from_utf8_lossy(n.as_bytes()).into_owned(),
        None => p.to_string_lossy().into_owned(),
    }
}

impl Walk<'_> {
    fn dir(&self, path: &Path, dev: u64) -> Raw {
        let name = name_of(path);
        if self.cancel.load(Ordering::Relaxed) {
            return Raw::new(name, Kind::Error, 0).reason("Cancelled");
        }
        self.progress.dirs.fetch_add(1, Ordering::Relaxed);
        let rd = match std::fs::read_dir(path) {
            Ok(rd) => rd,
            Err(e) => {
                self.progress.skipped.fetch_add(1, Ordering::Relaxed);
                let why = if e.raw_os_error() == Some(libc::EPERM) || e.raw_os_error() == Some(libc::EACCES) {
                    "Not readable (permission)"
                } else {
                    "Not readable"
                };
                return Raw::new(name, Kind::Error, 0).reason(why);
            }
        };
        if let Ok(mut c) = self.progress.current.try_lock() {
            *c = path.to_string_lossy().into_owned();
        }
        let mut subdirs: Vec<(PathBuf, u64)> = Vec::new();
        let mut kids: Vec<Raw> = Vec::new();
        let (mut small_bytes, mut small_count) = (0u64, 0u64);
        for ent in rd.flatten() {
            let p = ent.path();
            let md = match std::fs::symlink_metadata(&p) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if md.is_dir() {
                if let Some(reason) = self.guard.reason(&p) {
                    self.progress.skipped.fetch_add(1, Ordering::Relaxed);
                    kids.push(Raw::new(name_of(&p), Kind::Skipped, 0).reason(reason));
                } else if md.dev() != dev && path != Path::new("/") {
                    // Another volume mounted inside the scan. "/" is exempt
                    // because the Data volume is firmlinked into it.
                    kids.push(Raw::new(name_of(&p), Kind::Skipped, 0).reason("Another volume"));
                } else {
                    subdirs.push((p, md.dev()));
                }
                continue;
            }
            let mut size = md.blocks() * 512;
            if md.nlink() > 1 && !md.is_dir() {
                // Count each hard-linked file once per scan.
                if !self.links.lock().unwrap().insert((md.dev(), md.ino())) {
                    size = 0;
                }
            }
            self.progress.files.fetch_add(1, Ordering::Relaxed);
            self.progress.bytes.fetch_add(size, Ordering::Relaxed);
            if size < self.small {
                small_bytes += size;
                small_count += 1;
            } else {
                kids.push(Raw::new(name_of(&p), Kind::File, size));
            }
        }
        let sub: Vec<Raw> = subdirs.par_iter().map(|(p, d)| self.dir(p, *d)).collect();
        kids.extend(sub);
        if small_count > 0 {
            let label = if small_count == 1 { "1 small file".to_string() } else { format!("{small_count} small files") };
            let mut r = Raw::new(label, Kind::Small, small_bytes);
            r.files = small_count;
            kids.push(r);
        }
        Raw::dir(name, kids)
    }
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
enum Cmd {
    Scan {
        id: Value,
        root: String,
        #[serde(default)]
        allow: Vec<String>,
        home: Option<String>,
        small: Option<u64>,
        /// Graft into the current tree at `root` instead of replacing it.
        #[serde(default)]
        graft: bool,
    },
    Cancel { id: Value },
    View {
        id: Value,
        path: String,
        #[serde(default = "d3")]
        depth: u32,
        #[serde(default = "dfrac")]
        min_frac: f64,
    },
    Top {
        id: Value,
        path: String,
        #[serde(default = "d50")]
        limit: usize,
    },
    Remove { id: Value, path: String },
    Save { id: Value, file: String },
    Load { id: Value, file: String },
    Status { id: Value },
    Guard { id: Value, home: Option<String> },
}
fn d3() -> u32 {
    3
}
fn dfrac() -> f64 {
    0.004
}
fn d50() -> usize {
    50
}

struct State {
    tree: Mutex<Option<Tree>>,
    cancel: Arc<AtomicBool>,
    scanning: AtomicBool,
}

fn home_dir(h: Option<String>) -> String {
    h.or_else(|| std::env::var("HOME").ok()).unwrap_or_else(|| "/".into())
}

fn ok(id: &Value, result: Value) {
    emit(json!({ "id": id, "ok": true, "result": result }));
}
fn fail(id: &Value, msg: impl std::fmt::Display) {
    emit(json!({ "id": id, "ok": false, "error": msg.to_string() }));
}

fn scan(state: Arc<State>, id: Value, root: String, allow: Vec<String>, home: String, small: u64, graft: bool) {
    let root_path = PathBuf::from(&root);
    let md = match std::fs::symlink_metadata(&root_path) {
        Ok(m) if m.is_dir() => m,
        Ok(_) => return fail(&id, "Not a folder"),
        Err(e) => return fail(&id, e),
    };
    if graft {
        let t = state.tree.lock().unwrap();
        let parent = root.rsplit_once('/').map(|(p, _)| if p.is_empty() { "/" } else { p }).unwrap_or("/");
        match t.as_ref().and_then(|t| t.find(&root).or_else(|| t.find(parent))) {
            Some(_) => {}
            None => return fail(&id, "That folder is not in the current scan"),
        }
    }
    if state.scanning.swap(true, Ordering::SeqCst) {
        return fail(&id, "A scan is already running");
    }
    state.cancel.store(false, Ordering::SeqCst);
    ok(&id, json!({ "started": true }));
    std::thread::spawn(move || {
        let g = guard::Guard::new(home, allow);
        let progress = Progress::default();
        let started = Instant::now();
        let done = AtomicBool::new(false);
        emit(json!({ "event": "scan_started", "id": id, "root": root, "graft": graft }));
        let raw = std::thread::scope(|s| {
            s.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(250));
                    if done.load(Ordering::Relaxed) {
                        break;
                    }
                    emit(json!({
                        "event": "progress", "id": id, "root": root,
                        "files": progress.files.load(Ordering::Relaxed),
                        "dirs": progress.dirs.load(Ordering::Relaxed),
                        "bytes": progress.bytes.load(Ordering::Relaxed),
                        "skipped": progress.skipped.load(Ordering::Relaxed),
                        "current": progress.current.lock().unwrap().clone(),
                        "ms": started.elapsed().as_millis() as u64,
                    }));
                }
            });
            let w = Walk {
                guard: &g,
                small,
                cancel: &state.cancel,
                progress: &progress,
                links: Mutex::new(HashSet::new()),
            };
            let pool = rayon::ThreadPoolBuilder::new().num_threads(8).build().unwrap();
            let r = pool.install(|| w.dir(&root_path, md.dev()));
            done.store(true, Ordering::Relaxed);
            r
        });
        let cancelled = state.cancel.load(Ordering::SeqCst);
        let summary = json!({
            "event": "scan_done", "id": id, "root": root, "graft": graft, "cancelled": cancelled,
            "files": progress.files.load(Ordering::Relaxed),
            "dirs": progress.dirs.load(Ordering::Relaxed),
            "bytes": progress.bytes.load(Ordering::Relaxed),
            "skipped": progress.skipped.load(Ordering::Relaxed),
            "ms": started.elapsed().as_millis() as u64,
        });
        if !cancelled {
            let mut t = state.tree.lock().unwrap();
            if graft {
                if let Some(t) = t.as_mut() {
                    t.graft(&root, raw);
                }
            } else {
                *t = Some(Tree::build(root.clone(), raw));
            }
        }
        state.scanning.store(false, Ordering::SeqCst);
        emit(summary);
    });
}

fn handle(state: &Arc<State>, cmd: Cmd) {
    match cmd {
        Cmd::Scan { id, root, allow, home, small, graft } => {
            let root = guard::normalize(&root);
            scan(state.clone(), id, root, allow, home_dir(home), small.unwrap_or(DEFAULT_SMALL), graft)
        }
        Cmd::Cancel { id } => {
            state.cancel.store(true, Ordering::SeqCst);
            ok(&id, json!({ "cancelling": state.scanning.load(Ordering::SeqCst) }))
        }
        Cmd::View { id, path, depth, min_frac } => {
            let t = state.tree.lock().unwrap();
            match t.as_ref() {
                None => fail(&id, "No scan yet"),
                Some(t) => match t.find(&guard::normalize(&path)) {
                    None => fail(&id, "Not in the current scan"),
                    Some(n) => ok(&id, t.view(n, depth.min(8), min_frac)),
                },
            }
        }
        Cmd::Top { id, path, limit } => {
            let t = state.tree.lock().unwrap();
            match t.as_ref().and_then(|t| t.find(&guard::normalize(&path)).map(|n| (t, n))) {
                None => fail(&id, "Not in the current scan"),
                Some((t, n)) => ok(&id, t.top(n, limit.min(500))),
            }
        }
        Cmd::Remove { id, path } => {
            let mut t = state.tree.lock().unwrap();
            match t.as_mut() {
                None => fail(&id, "No scan yet"),
                Some(t) => match t.remove(&guard::normalize(&path)) {
                    None => fail(&id, "Not in the current scan"),
                    Some(size) => ok(&id, json!({ "removed": size })),
                },
            }
        }
        Cmd::Save { id, file } => {
            let t = state.tree.lock().unwrap();
            match t.as_ref() {
                None => fail(&id, "No scan yet"),
                Some(t) => match t.save(Path::new(&file)) {
                    Ok(()) => ok(&id, json!({ "saved": file })),
                    Err(e) => fail(&id, e),
                },
            }
        }
        Cmd::Load { id, file } => match Tree::load(Path::new(&file)) {
            Ok(nt) => {
                let summary = nt.summary();
                *state.tree.lock().unwrap() = Some(nt);
                ok(&id, summary)
            }
            Err(e) => fail(&id, e),
        },
        Cmd::Status { id } => {
            let t = state.tree.lock().unwrap();
            ok(
                &id,
                json!({
                    "scanning": state.scanning.load(Ordering::SeqCst),
                    "tree": t.as_ref().map(|t| t.summary()),
                }),
            )
        }
        Cmd::Guard { id, home } => ok(&id, guard::describe(&home_dir(home))),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // `diskscan serve` is the JSON-lines mode the bb plugin uses; everything
    // else is the cached CLI for humans and agents.
    if args.get(1).map(String::as_str) != Some("serve") {
        std::process::exit(cli::run(&args[1..]));
    }
    let state = Arc::new(State {
        tree: Mutex::new(None),
        cancel: Arc::new(AtomicBool::new(false)),
        scanning: AtomicBool::new(false),
    });
    emit(json!({ "event": "ready", "version": env!("CARGO_PKG_VERSION") }));
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Cmd>(&line) {
            Ok(cmd) => handle(&state, cmd),
            Err(e) => {
                let id = serde_json::from_str::<Value>(&line).ok().and_then(|v| v.get("id").cloned()).unwrap_or(Value::Null);
                fail(&id, format!("Bad command: {e}"))
            }
        }
    }
}

/// Scan `root` synchronously, reporting progress through `tick` every ~second.
pub(crate) fn scan_blocking(root: &str, allow: Vec<String>, tick: &(dyn Fn(&Progress, Duration) + Sync)) -> std::io::Result<Raw> {
    let md = std::fs::symlink_metadata(root)?;
    if !md.is_dir() {
        return Err(std::io::Error::other("Not a folder"));
    }
    let g = guard::Guard::new(home_dir(None), allow);
    let cancel = AtomicBool::new(false);
    let progress = Progress::default();
    let done = AtomicBool::new(false);
    let started = Instant::now();
    Ok(std::thread::scope(|s| {
        s.spawn(|| {
            while !done.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(100));
                if started.elapsed().as_millis() % 2000 < 100 && !done.load(Ordering::Relaxed) {
                    tick(&progress, started.elapsed());
                }
            }
        });
        let w = Walk { guard: &g, small: DEFAULT_SMALL, cancel: &cancel, progress: &progress, links: Mutex::new(HashSet::new()) };
        let pool = rayon::ThreadPoolBuilder::new().num_threads(8).build().unwrap();
        let r = pool.install(|| w.dir(Path::new(root), md.dev()));
        done.store(true, Ordering::Relaxed);
        r
    }))
}
