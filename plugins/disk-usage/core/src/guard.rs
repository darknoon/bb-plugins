//! Which folders a scan must not list without explicit permission.
use serde_json::{json, Value};
use std::path::Path;

/// Home-relative folders macOS guards with a privacy (TCC) prompt.
/// `*` matches within one path segment.
pub const HOME_PATTERNS: &[&str] = &[
    "Desktop",
    "Documents",
    "Downloads",
    ".Trash",
    "Pictures/*.photoslibrary",
    "Pictures/Photo Booth Library",
    "Movies/*.fcpbundle",
    "Movies/TV",
    "Music/Music",
    "Music/iTunes",
    "Library/Mail",
    "Library/Messages",
    "Library/Safari",
    "Library/SafariSafeBrowsing",
    "Library/Calendars",
    "Library/Reminders",
    "Library/Cookies",
    "Library/HomeKit",
    "Library/IdentityServices",
    "Library/Suggestions",
    "Library/Biome",
    "Library/Sharing",
    "Library/Accounts",
    "Library/Assistant",
    "Library/PersonalizationPortrait",
    "Library/Shortcuts",
    "Library/Trial",
    "Library/DoNotDisturb",
    "Library/Passes",
    "Library/Finance",
    "Library/StatusKit",
    "Library/Autosave Information",
    "Library/Containers",
    "Library/Group Containers",
    "Library/Daemon Containers",
    "Library/Application Scripts",
    "Library/Mobile Documents",
    "Library/CloudStorage",
    "Library/Metadata/CoreSpotlight",
    "Library/Application Support/AddressBook",
    "Library/Application Support/CallHistoryDB",
    "Library/Application Support/CallHistoryTransactions",
    "Library/Application Support/com.apple.TCC",
    "Library/Application Support/com.apple.sharedfilelist",
    "Library/Application Support/FaceTime",
    "Library/Application Support/Knowledge",
    "Library/Application Support/MobileSync",
    "Library/Application Support/FileProvider",
];

/// Absolute locations that are guarded, virtual, or would double count (macOS).
pub const MAC_ABSOLUTE: &[&str] = &[
    "/Volumes",
    "/System/Volumes",
    "/dev",
    "/private/var/db",
    "/private/var/folders",
    "/private/var/vm",
    "/Library/Application Support/com.apple.TCC",
];

/// Virtual filesystems on other Unix hosts.
pub const UNIX_ABSOLUTE: &[&str] = &["/proc", "/sys", "/dev", "/run"];

/// The privacy (TCC) rules only exist on macOS; elsewhere only virtual
/// filesystems are skipped.
pub const MACOS: bool = cfg!(target_os = "macos");
fn home_patterns() -> &'static [&'static str] {
    if MACOS { HOME_PATTERNS } else { &[] }
}
fn absolute() -> &'static [&'static str] {
    if MACOS { MAC_ABSOLUTE } else { UNIX_ABSOLUTE }
}

fn reason_for(rel: &str) -> &'static str {
    match rel {
        "Desktop" | "Documents" | "Downloads" => "Files & Folders permission",
        ".Trash" => "Full Disk Access",
        _ if rel.ends_with(".photoslibrary") || rel.contains("Photo Booth") => "Photos permission",
        _ if rel.ends_with("Containers") => "App Data permission",
        _ if rel.contains("Mobile Documents") || rel.contains("CloudStorage") => "iCloud / cloud storage",
        _ if rel.starts_with("Movies") || rel.starts_with("Music") => "Media library permission",
        "/proc" | "/sys" | "/dev" | "/run" => "Virtual filesystem",
        _ if rel.starts_with('/') => "System location",
        _ => "Privacy-protected app data",
    }
}

fn seg_match(pat: &str, seg: &str) -> bool {
    match pat.split_once('*') {
        None => pat == seg,
        Some((a, b)) => seg.len() >= a.len() + b.len() && seg.starts_with(a) && seg.ends_with(b),
    }
}

/// Collapse `//`, `/./`, trailing slashes. Does not resolve symlinks or `..`.
pub fn normalize(p: &str) -> String {
    let abs = p.starts_with('/');
    let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    let j = parts.join("/");
    if abs { format!("/{j}") } else if j.is_empty() { ".".into() } else { j }
}

pub struct Guard {
    home: String,
    allow: Vec<String>,
}

impl Guard {
    pub fn new(home: String, allow: Vec<String>) -> Self {
        Guard { home: normalize(&home), allow: allow.iter().map(|a| normalize(a)).collect() }
    }

    /// Why `p` must be skipped, or None when it may be listed.
    pub fn reason(&self, p: &Path) -> Option<&'static str> {
        let s = p.to_str()?; // non-UTF-8 paths never match a pattern
        if self.allow.iter().any(|a| a == s) {
            return None;
        }
        if absolute().contains(&s) {
            return Some(reason_for(s));
        }
        let rel = s.strip_prefix(&self.home)?.strip_prefix('/')?;
        let segs: Vec<&str> = rel.split('/').collect();
        home_patterns().iter().find_map(|pat| {
            let ps: Vec<&str> = pat.split('/').collect();
            (ps.len() == segs.len() && ps.iter().zip(&segs).all(|(p, s)| seg_match(p, s))).then(|| reason_for(pat))
        })
    }
}

pub fn describe(home: &str) -> Value {
    json!({
        "home": home,
        "macos": MACOS,
        "homePatterns": home_patterns(),
        "absolute": absolute(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(target_os = "macos")]
    fn guards() {
        let g = Guard::new("/Users/a".into(), vec!["/Users/a/Downloads".into()]);
        let r = |p: &str| g.reason(Path::new(p));
        assert_eq!(r("/Users/a/Documents"), Some("Files & Folders permission"));
        assert_eq!(r("/Users/a/Downloads"), None, "allowed explicitly");
        assert_eq!(r("/Users/a/Pictures/Photos Library.photoslibrary"), Some("Photos permission"));
        assert_eq!(r("/Users/a/Library/Messages"), Some("Privacy-protected app data"));
        assert_eq!(r("/Users/a/Developer/Messages"), None, "same name elsewhere is fine");
        assert_eq!(r("/Users/a/Library"), None);
        assert_eq!(r("/Users/ab/Documents"), None);
        assert_eq!(r("/Volumes"), Some("System location"));
    }
    #[test]
    fn norm() {
        assert_eq!(normalize("/a//b/./c/"), "/a/b/c");
        assert_eq!(normalize("/"), "/");
    }
}
