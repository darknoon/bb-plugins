//! In-memory scan tree: an arena of nodes with parent links, so removals and
//! re-scans of one folder can adjust every ancestor's total.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Dir,
    File,
    /// Files below the size threshold, folded together per folder.
    Small,
    /// Not listed on purpose (privacy-guarded or another volume).
    Skipped,
    /// Could not be listed.
    Error,
}

/// A freshly scanned subtree, before it is flattened into the arena.
pub struct Raw {
    pub name: String,
    pub kind: Kind,
    pub size: u64,
    pub files: u64,
    pub reason: Option<String>,
    pub children: Vec<Raw>,
}

impl Raw {
    pub fn new(name: String, kind: Kind, size: u64) -> Raw {
        let files = (kind == Kind::File) as u64;
        Raw { name, kind, size, files, reason: None, children: vec![] }
    }
    pub fn reason(mut self, r: &str) -> Raw {
        self.reason = Some(r.into());
        self
    }
    pub fn dir(name: String, children: Vec<Raw>) -> Raw {
        let size = children.iter().map(|c| c.size).sum();
        let files = children.iter().map(|c| c.files).sum();
        Raw { name, kind: Kind::Dir, size, files, reason: None, children }
    }
}

#[derive(Serialize, Deserialize)]
struct Node {
    name: String,
    kind: Kind,
    size: u64,
    files: u64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    reason: Option<String>,
    parent: u32,
    children: Vec<u32>,
}

const NONE: u32 = u32::MAX;

#[derive(Serialize, Deserialize)]
pub struct Tree {
    root: String,
    scanned_at: u64,
    nodes: Vec<Node>,
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Tree {
    pub fn build(root: String, raw: Raw) -> Tree {
        let mut t = Tree { root, scanned_at: now(), nodes: vec![] };
        t.push(raw, NONE);
        t
    }

    fn push(&mut self, raw: Raw, parent: u32) -> u32 {
        let id = self.nodes.len() as u32;
        self.nodes.push(Node {
            name: raw.name,
            kind: raw.kind,
            size: raw.size,
            files: raw.files,
            reason: raw.reason,
            parent,
            children: Vec::with_capacity(raw.children.len()),
        });
        for c in raw.children {
            let cid = self.push(c, id);
            self.nodes[id as usize].children.push(cid);
        }
        id
    }

    pub fn root(&self) -> &str {
        &self.root
    }
    pub fn scanned_at(&self) -> u64 {
        self.scanned_at
    }

    pub fn summary(&self) -> Value {
        let r = &self.nodes[0];
        json!({ "root": self.root, "size": r.size, "files": r.files, "nodes": self.nodes.len(), "scannedAt": self.scanned_at })
    }

    pub fn find(&self, path: &str) -> Option<u32> {
        if path == self.root {
            return Some(0);
        }
        let rest = if self.root == "/" { path.strip_prefix('/')? } else { path.strip_prefix(&self.root)?.strip_prefix('/')? };
        let mut cur = 0u32;
        for seg in rest.split('/') {
            cur = *self.nodes[cur as usize]
                .children
                .iter()
                .find(|&&c| self.nodes[c as usize].name == seg && self.nodes[c as usize].kind != Kind::Small)?;
        }
        Some(cur)
    }

    pub fn path_of(&self, mut n: u32) -> String {
        let mut segs = vec![];
        while n != 0 {
            segs.push(self.nodes[n as usize].name.as_str());
            n = self.nodes[n as usize].parent;
        }
        segs.reverse();
        if segs.is_empty() {
            self.root.clone()
        } else if self.root == "/" {
            format!("/{}", segs.join("/"))
        } else {
            format!("{}/{}", self.root, segs.join("/"))
        }
    }

    /// A JSON view rooted at `n`, `depth` levels deep. Children smaller than
    /// `min_frac` of the view's size are merged into one "rest" entry.
    pub fn view(&self, n: u32, depth: u32, min_frac: f64) -> Value {
        let path = self.path_of(n);
        let cut = (self.nodes[n as usize].size as f64 * min_frac) as u64;
        let mut v = self.view_at(n, &path, depth, cut);
        v["scannedAt"] = json!(self.scanned_at);
        v["scanRoot"] = json!(self.root);
        v
    }

    fn view_at(&self, n: u32, path: &str, depth: u32, cut: u64) -> Value {
        let node = &self.nodes[n as usize];
        let mut v = json!({ "name": node.name, "path": path, "size": node.size, "files": node.files, "kind": node.kind });
        if let Some(r) = &node.reason {
            v["reason"] = json!(r);
        }
        if node.kind != Kind::Dir {
            return v;
        }
        v["hasChildren"] = json!(!node.children.is_empty());
        if depth == 0 {
            return v;
        }
        let mut kids: Vec<u32> = node.children.clone();
        kids.sort_by(|a, b| self.nodes[*b as usize].size.cmp(&self.nodes[*a as usize].size));
        let mut out = vec![];
        let (mut rest_size, mut rest_files, mut rest_count) = (0u64, 0u64, 0u64);
        for (i, c) in kids.into_iter().enumerate() {
            let cn = &self.nodes[c as usize];
            let notable = matches!(cn.kind, Kind::Skipped | Kind::Error);
            if notable || (cn.size >= cut.max(1) && i < 120) {
                let cp = if cn.kind == Kind::Small {
                    format!("{path}\u{0}small")
                } else if path == "/" {
                    format!("/{}", cn.name)
                } else {
                    format!("{path}/{}", cn.name)
                };
                out.push(self.view_at(c, &cp, depth - 1, cut));
            } else {
                rest_size += cn.size;
                rest_files += cn.files;
                rest_count += 1;
            }
        }
        if rest_count > 0 {
            out.push(json!({
                "name": format!("{rest_count} smaller items"), "path": format!("{path}\u{0}rest"),
                "size": rest_size, "files": rest_files, "kind": "rest", "count": rest_count,
            }));
        }
        v["children"] = Value::Array(out);
        v
    }

    /// Largest individual files under `n` (small files are not tracked).
    pub fn top(&self, n: u32, limit: usize) -> Value {
        let mut files: Vec<u32> = vec![];
        let mut skipped: Vec<u32> = vec![];
        let mut stack = vec![n];
        while let Some(c) = stack.pop() {
            let node = &self.nodes[c as usize];
            match node.kind {
                Kind::File => files.push(c),
                Kind::Skipped | Kind::Error => skipped.push(c),
                Kind::Dir => stack.extend(&node.children),
                Kind::Small => {}
            }
        }
        files.sort_by(|a, b| self.nodes[*b as usize].size.cmp(&self.nodes[*a as usize].size));
        files.truncate(limit);
        let f: Vec<Value> = files.iter().map(|&c| json!({ "path": self.path_of(c), "size": self.nodes[c as usize].size })).collect();
        let s: Vec<Value> = skipped
            .iter()
            .take(200)
            .map(|&c| json!({ "path": self.path_of(c), "reason": self.nodes[c as usize].reason }))
            .collect();
        json!({ "path": self.path_of(n), "size": self.nodes[n as usize].size, "files": f, "skipped": s })
    }

    fn adjust(&mut self, mut n: u32, size: i128, files: i128) {
        while n != NONE {
            let node = &mut self.nodes[n as usize];
            node.size = (node.size as i128 + size).max(0) as u64;
            node.files = (node.files as i128 + files).max(0) as u64;
            n = node.parent;
        }
    }

    /// Drop a node after it was trashed or deleted; returns its size.
    pub fn remove(&mut self, path: &str) -> Option<u64> {
        let n = self.find(path)?;
        if n == 0 {
            return None;
        }
        let (size, files, parent) = {
            let node = &self.nodes[n as usize];
            (node.size, node.files, node.parent)
        };
        self.nodes[parent as usize].children.retain(|&c| c != n);
        self.adjust(parent, -(size as i128), -(files as i128));
        Some(size)
    }

    /// Replace the node at `path` (e.g. a skipped folder) with a new scan.
    /// Returns false when neither `path` nor its parent is in the tree.
    pub fn graft(&mut self, path: &str, mut raw: Raw) -> bool {
        let Some(n) = self.find(path) else {
            // A folder created since the scan: add it under its parent.
            let (parent_path, name) = match path.rsplit_once('/') {
                Some(("", n)) => ("/", n),
                Some((p, n)) => (p, n),
                None => return false,
            };
            let Some(parent) = self.find(parent_path) else { return false };
            if self.nodes[parent as usize].kind != Kind::Dir {
                return false;
            }
            raw.name = name.to_string();
            let (ns, nf) = (raw.size, raw.files);
            let id = self.push(raw, parent);
            self.nodes[parent as usize].children.push(id);
            self.adjust(parent, ns as i128, nf as i128);
            return true;
        };
        if n == 0 {
            *self = Tree::build(self.root.clone(), raw);
            return true;
        }
        let (old_size, old_files, parent) = {
            let node = &self.nodes[n as usize];
            (node.size, node.files, node.parent)
        };
        raw.name = self.nodes[n as usize].name.clone();
        let (ns, nf) = (raw.size, raw.files);
        let id = self.push(raw, parent);
        for c in self.nodes[parent as usize].children.iter_mut() {
            if *c == n {
                *c = id;
            }
        }
        self.adjust(parent, ns as i128 - old_size as i128, nf as i128 - old_files as i128);
        true
    }

    pub fn save(&self, file: &Path) -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = file.with_extension("tmp");
        let w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        serde_json::to_writer(w, self)?;
        std::fs::rename(tmp, file)
    }

    pub fn load(file: &Path) -> std::io::Result<Tree> {
        let r = std::io::BufReader::new(std::fs::File::open(file)?);
        Ok(serde_json::from_reader(r)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Tree {
        let a = Raw::dir("a".into(), vec![Raw::new("big".into(), Kind::File, 1000), Raw::new("mid".into(), Kind::File, 100)]);
        let s = Raw::new("Messages".into(), Kind::Skipped, 0).reason("Privacy-protected app data");
        let quote = Raw::new("we\"ird\nname".into(), Kind::File, 5);
        Tree::build("/r".into(), Raw::dir("r".into(), vec![a, s, quote]))
    }
    #[test]
    fn find_and_view() {
        let t = sample();
        assert_eq!(t.find("/r/a/big").map(|n| t.path_of(n)), Some("/r/a/big".into()));
        let v = t.view(0, 2, 0.05);
        assert_eq!(v["size"], 1105);
        let kids = v["children"].as_array().unwrap();
        assert_eq!(kids[0]["name"], "a");
        assert!(kids.iter().any(|k| k["kind"] == "skipped"));
        assert!(kids.iter().any(|k| k["kind"] == "rest"), "5-byte file merged");
        // serde escapes awkward names.
        assert!(serde_json::to_string(&t.view(0, 1, 0.0)).unwrap().contains("we\\\"ird\\nname"));
    }
    #[test]
    fn remove_and_graft() {
        let mut t = sample();
        assert_eq!(t.remove("/r/a/big"), Some(1000));
        assert_eq!(t.nodes[0].size, 105);
        assert_eq!(t.find("/r/a/big"), None);
        t.graft("/r/Messages", Raw::dir("x".into(), vec![Raw::new("chat.db".into(), Kind::File, 50)]));
        assert_eq!(t.nodes[0].size, 155);
        assert_eq!(t.find("/r/Messages/chat.db").map(|n| t.nodes[n as usize].size), Some(50));
        assert!(t.graft("/r/a/new", Raw::dir("x".into(), vec![Raw::new("f".into(), Kind::File, 7)])));
        assert_eq!(t.nodes[0].size, 162);
        assert!(!t.graft("/r/nope/deeper", Raw::dir("x".into(), vec![])));
    }
}
