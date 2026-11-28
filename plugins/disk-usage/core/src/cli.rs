//! The cached command line: scans are saved per root folder, so repeated
//! `show` calls answer instantly until someone runs `refresh` or `clear`.
//! The bb Disk Usage plugin reads and writes the same cache.
use crate::guard;
use crate::tree::Tree;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const HELP: &str = "diskscan — disk usage with a persistent scan cache

  diskscan show [PATH] [--depth N] [--top N] [--json]
      Largest folders under PATH (default: home) from the cached scan that
      covers it. Scans PATH first only when nothing cached covers it.
      --top N also lists the N largest files (files under 256 KB are grouped).
  diskscan refresh [PATH] [--allow DIR]...
      Rescan PATH. Inside a cached scan, only that folder is replaced.
  diskscan clear [PATH | --all]
      Delete cached scans whose root is PATH or inside it.
  diskscan list
      Cached scans with their age and size.

On macOS, privacy-protected folders (Photos, Messages, Mail, Desktop,
Documents, Downloads, app containers, …) are never read, because reading
them can raise a permission dialog. They show as [skipped]. Pass --allow DIR
only when the human explicitly asked to scan that folder.
Cache: $DISKSCAN_CACHE, else ~/Library/Caches/diskscan (macOS) or ~/.cache/diskscan.";

pub fn cache_dir() -> PathBuf {
    if let Ok(d) = std::env::var("DISKSCAN_CACHE") {
        return PathBuf::from(d);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    if guard::MACOS {
        PathBuf::from(home).join("Library/Caches/diskscan")
    } else {
        std::env::var("XDG_CACHE_HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(home).join(".cache")).join("diskscan")
    }
}

/// Cache file for a root: the path with `%` and `/` escaped, so it is readable.
pub fn cache_file(root: &str) -> PathBuf {
    let name = root.replace('%', "%25").replace('/', "%2F");
    cache_dir().join(format!("{name}.json"))
}
fn root_of(file: &Path) -> Option<String> {
    let stem = file.file_name()?.to_str()?.strip_suffix(".json")?;
    Some(stem.replace("%2F", "/").replace("%25", "%"))
}
pub fn cached_roots() -> Vec<(String, PathBuf, SystemTime)> {
    let Ok(rd) = std::fs::read_dir(cache_dir()) else { return vec![] };
    let mut v: Vec<_> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let root = root_of(&p)?;
            let m = e.metadata().ok()?.modified().ok()?;
            Some((root, p, m))
        })
        .collect();
    v.sort();
    v
}
fn within(child: &str, parent: &str) -> bool {
    child == parent || parent == "/" || child.starts_with(&format!("{parent}/"))
}

pub fn fmt_bytes(n: u64) -> String {
    if n < 1000 {
        return format!("{n} B");
    }
    let mut v = n as f64;
    let mut i = 0;
    let u = ["KB", "MB", "GB", "TB", "PB"];
    loop {
        v /= 1000.0;
        if v < 1000.0 || i == u.len() - 1 {
            break;
        }
        i += 1;
    }
    if v >= 100.0 { format!("{v:.0} {}", u[i]) } else { format!("{v:.1} {}", u[i]) }
}
fn age(ms: u64) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let m = now.saturating_sub(ms) / 60000;
    match m {
        0 => "just now".into(),
        1..=59 => format!("{m} min ago"),
        60..=2879 => format!("{} h ago", m / 60),
        _ => format!("{} days ago", m / 1440),
    }
}

fn outline(v: &Value, indent: &str, out: &mut String) {
    let kind = v["kind"].as_str().unwrap_or("");
    let size = if kind == "skipped" { "?".to_string() } else { fmt_bytes(v["size"].as_u64().unwrap_or(0)) };
    let label = if matches!(kind, "rest" | "small") { v["name"].as_str() } else { v["path"].as_str() }.unwrap_or("");
    let tag = match (kind, v["reason"].as_str()) {
        ("dir", _) => String::new(),
        (k, Some(r)) => format!("  [{k}: {r}]"),
        (k, None) => format!("  [{k}]"),
    };
    out.push_str(&format!("{indent}{size:>9}  {label}{tag}\n"));
    if let Some(kids) = v["children"].as_array() {
        for k in kids {
            outline(k, &format!("{indent}  "), out);
        }
    }
}

struct Opts {
    path: Option<String>,
    depth: u32,
    top: usize,
    json: bool,
    all: bool,
    allow: Vec<String>,
}
fn parse(args: &[String]) -> Result<Opts, String> {
    let mut o = Opts { path: None, depth: 2, top: 0, json: false, all: false, allow: vec![] };
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = |name: &str| it.next().cloned().ok_or(format!("{name} needs a value"));
        match a.as_str() {
            "--depth" => o.depth = val("--depth")?.parse().map_err(|_| "--depth needs a number")?,
            "--top" => o.top = val("--top")?.parse().map_err(|_| "--top needs a number")?,
            "--allow" => o.allow.push(absolute(&val("--allow")?)),
            "--json" => o.json = true,
            "--all" => o.all = true,
            s if s.starts_with("--") => return Err(format!("unknown option {s}")),
            s => o.path = Some(s.to_string()),
        }
    }
    Ok(o)
}
fn absolute(p: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let p = if p == "~" { home.clone() } else if let Some(r) = p.strip_prefix("~/") { format!("{home}/{r}") } else { p.to_string() };
    let abs = if p.starts_with('/') { p } else { format!("{}/{p}", std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()) };
    let n = guard::normalize(&abs);
    std::fs::canonicalize(&n).map(|c| c.to_string_lossy().into_owned()).unwrap_or(n)
}

fn scan(root: &str, allow: Vec<String>) -> Result<crate::tree::Raw, String> {
    eprintln!("Scanning {root} …");
    crate::scan_blocking(root, allow, &|p, el| {
        use std::sync::atomic::Ordering::Relaxed;
        eprintln!(
            "  {:>4}s  {} files  {}",
            el.as_secs(),
            p.files.load(Relaxed),
            fmt_bytes(p.bytes.load(Relaxed))
        );
    })
    .map_err(|e| format!("{root}: {e}"))
}

fn save(t: &Tree) -> Result<(), String> {
    std::fs::create_dir_all(cache_dir()).map_err(|e| e.to_string())?;
    t.save(&cache_file(t.root())).map_err(|e| e.to_string())
}

/// The cached tree whose root is the deepest one containing `path`.
fn covering(path: &str) -> Option<(String, PathBuf)> {
    cached_roots().into_iter().filter(|(r, _, _)| within(path, r)).max_by_key(|(r, _, _)| r.len()).map(|(r, f, _)| (r, f))
}

pub fn run(args: &[String]) -> i32 {
    let (cmd, rest) = match args.split_first() {
        Some((c, r)) => (c.as_str(), r),
        None => ("help", &[][..]),
    };
    let o = match parse(rest) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("diskscan: {e}\n\n{HELP}");
            return 2;
        }
    };
    let path = absolute(o.path.as_deref().unwrap_or("~"));
    let r = match cmd {
        "show" => show(&path, &o),
        "refresh" => refresh(&path, o.allow.clone()).map(|t| eprintln!("Cached {} ({})", t.root(), fmt_bytes(t.summary()["size"].as_u64().unwrap_or(0)))),
        "clear" => clear(if o.all { None } else { Some(&path) }),
        "list" => {
            for (root, file, _) in cached_roots() {
                match Tree::load(&file) {
                    Ok(t) => println!("{:>9}  {root}  (scanned {})", fmt_bytes(t.summary()["size"].as_u64().unwrap_or(0)), age(t.scanned_at())),
                    Err(_) => println!("        ?  {root}  (unreadable cache)"),
                }
            }
            Ok(())
        }
        "help" | "--help" | "-h" => {
            println!("{HELP}");
            Ok(())
        }
        other => Err(format!("unknown command {other}\n\n{HELP}")),
    };
    match r {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("diskscan: {e}");
            1
        }
    }
}

fn show(path: &str, o: &Opts) -> Result<(), String> {
    let t = match covering(path) {
        Some((_, file)) => Tree::load(&file).map_err(|e| format!("cache unreadable ({e}); run `diskscan clear`"))?,
        None => refresh(path, o.allow.clone())?,
    };
    let n = t.find(path).ok_or_else(|| format!("{path} is not in the cached scan of {} (it may be skipped or removed); try `diskscan refresh {path}`", t.root()))?;
    let mut v = t.view(n, o.depth.min(8), 0.01);
    if o.top > 0 {
        v["largestFiles"] = t.top(n, o.top)["files"].clone();
    }
    if o.json {
        println!("{v}");
        return Ok(());
    }
    let mut out = format!(
        "Cached scan of {}, {}. Run `diskscan refresh {}` to update.\n",
        t.root(),
        age(t.scanned_at()),
        path
    );
    outline(&v, "", &mut out);
    if let Some(files) = v["largestFiles"].as_array() {
        out.push_str("\nLargest files:\n");
        for f in files {
            out.push_str(&format!("{:>9}  {}\n", fmt_bytes(f["size"].as_u64().unwrap_or(0)), f["path"].as_str().unwrap_or("")));
        }
    }
    print!("{out}");
    Ok(())
}

pub fn refresh(path: &str, allow: Vec<String>) -> Result<Tree, String> {
    // Inside an existing cached scan: rescan just this folder and graft it.
    if let Some((root, file)) = covering(path) {
        if root != path {
            if let Ok(mut t) = Tree::load(&file) {
                let parent = path.rsplit_once('/').map(|(p, _)| if p.is_empty() { "/" } else { p }).unwrap_or("/");
                if t.find(path).is_some() || t.find(parent).is_some() {
                    let raw = scan(path, allow.clone())?;
                    if t.graft(path, raw) {
                        save(&t)?;
                        return Ok(t);
                    }
                }
            }
        }
    }
    let raw = scan(path, allow)?;
    let t = Tree::build(path.to_string(), raw);
    // A scan of a parent supersedes cached scans nested inside it.
    for (root, file, _) in cached_roots() {
        if root != path && within(&root, path) {
            let _ = std::fs::remove_file(file);
        }
    }
    save(&t)?;
    Ok(t)
}

fn clear(path: Option<&str>) -> Result<(), String> {
    let mut n = 0;
    for (root, file, _) in cached_roots() {
        if path.is_none_or(|p| within(&root, p)) {
            std::fs::remove_file(&file).map_err(|e| e.to_string())?;
            println!("Removed cached scan of {root}");
            n += 1;
        }
    }
    if n == 0 {
        println!("No cached scans{}", path.map(|p| format!(" under {p}")).unwrap_or_default());
    }
    Ok(())
}
