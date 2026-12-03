use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, path::PathBuf, process::Command, sync::OnceLock};
use tauri::{Emitter, Manager};

mod browser;

/// Where installed builds keep the helper scripts (the bundled resource dir), set once at startup.
static SIDECAR_DIR: OnceLock<PathBuf> = OnceLock::new();

/// A helper script: from the installed bundle when present, else from the source tree (dev runs).
fn sidecar(name: &str) -> PathBuf {
    SIDECAR_DIR
        .get()
        .map(|d| d.join(name))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../sidecar").join(name))
}

/// App data folder (state and the downloaded browser) and the app handle, set once at startup.
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

fn exe_name(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_string() }
}

/// A helper program: the copy shipped with the app (sidecar/bin) when present, else the one on PATH.
fn tool(name: &str) -> PathBuf {
    let bundled = sidecar(&format!("bin/{}", exe_name(name)));
    if bundled.is_file() { bundled } else { PathBuf::from(name) }
}

/// Command that never flashes a console window on Windows.
fn cmd(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    c
}

/// Tell the UI what the browser installer is doing (shown as a notice).
fn browser_event(state: &str, message: &str) {
    if let Some(app) = APP.get() {
        let _ = app.emit("browser-install", serde_json::json!({ "state": state, "message": message }));
    }
}

#[derive(Serialize)]
struct Resolved {
    title: String,
    stream_url: String,
    thumbnail: Option<String>,
    duration: Option<f64>,
    tags: Vec<String>,
    age_limit: Option<u32>,
    webpage_url: String,
}

#[derive(Serialize)]
struct Candidate {
    url: String,
    title: String,
    thumbnail: Option<String>,
    duration: Option<f64>,
    tags: Vec<String>,
    provider: String,
    adult: bool,
}

#[derive(Deserialize)]
struct Provider {
    id: String,
    name: String,
    kind: String,
    template: Option<String>,
    /// For "scrape" providers: regex matching the href of video pages on the listing page.
    pattern: Option<String>,
    adult: bool,
}

#[derive(Serialize)]
struct Discovered {
    candidates: Vec<Candidate>,
    /// Per-provider failures, shown to the user instead of being swallowed.
    warnings: Vec<String>,
}

/// List video links from a site's search page via sidecar/list.py (browser-impersonating fetch).
fn scrape_listing(page: &str, pattern: &str, limit: u32, provider: &Provider) -> Result<Vec<Candidate>, String> {
    require_http(page)?;
    let bundled = tool("av-list");
    let mut command = if bundled.is_file() {
        cmd(&bundled)
    } else {
        let script = sidecar("list.py");
        if !script.is_file() {
            return Err(format!("listing script missing: {}", script.display()));
        }
        let mut c = cmd("python3");
        c.arg("-I").arg(script);
        c
    };
    let out = command
        .args([page, pattern, &limit.to_string()])
        .output()
        .map_err(|e| format!("could not run the listing helper: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let rows: Vec<Value> = serde_json::from_slice(&out.stdout).map_err(|e| format!("listing returned invalid JSON: {e}"))?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let url = str_of(r, "url")?;
            Some(Candidate {
                title: str_of(r, "title").unwrap_or_else(|| url.clone()),
                thumbnail: str_of(r, "thumbnail"),
                duration: None,
                tags: vec![],
                provider: provider.id.clone(),
                adult: provider.adult,
                url,
            })
        })
        .collect())
}

/// Browsers yt-dlp can read a login session from. Allowlisted so the setting can never inject flags.
const COOKIE_BROWSERS: &[&str] = &["chrome", "chromium", "firefox", "brave", "edge", "opera", "vivaldi"];

fn cookie_args(browser: Option<&str>) -> Result<Vec<String>, String> {
    match browser {
        None | Some("") => Ok(vec![]),
        Some(b) if COOKIE_BROWSERS.contains(&b) => Ok(vec!["--cookies-from-browser".into(), b.into()]),
        Some(b) => Err(format!("unsupported browser for login: {b}")),
    }
}

/// Run yt-dlp and parse its JSON output; surfaces stderr verbatim on failure.
/// `target` goes after `--` so a hostile URL can't be parsed as an option.
fn ytdlp_json(opts: &[&str], target: &str, cookies_browser: Option<&str>) -> Result<Value, String> {
    let out = cmd(tool("yt-dlp"))
        .args(["-J", "--no-warnings"])
        .args(cookie_args(cookies_browser)?)
        .args(opts)
        .args(["--", target])
        .output()
        .map_err(|e| format!("could not run yt-dlp (is it installed?): {e}"))?;
    if !out.status.success() {
        return Err(format!("yt-dlp failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| format!("yt-dlp returned invalid JSON: {e}"))
}

fn str_of(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_owned)
}

fn tags_of(v: &Value) -> Vec<String> {
    ["tags", "categories"]
        .iter()
        .filter_map(|k| v.get(*k).and_then(Value::as_array))
        .flatten()
        .filter_map(|t| t.as_str().map(str::to_owned))
        .collect()
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn require_http(url: &str) -> Result<(), String> {
    if url.starts_with("http://") || url.starts_with("https://") {
        Ok(())
    } else {
        Err(format!("only http(s) URLs are supported: {url}"))
    }
}

/// Open a site in the user's own browser so they can log in / verify their age there.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    require_http(&url)?;
    let mut c = if cfg!(target_os = "macos") {
        cmd("open")
    } else if cfg!(windows) {
        let mut c = cmd("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        cmd("xdg-open")
    };
    c.arg(&url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not open your browser: {e}"))
}

/// Fallback for pages yt-dlp can't extract: load the page in a headless browser exactly as a visitor
/// would and take the media request its own player makes. It gets nothing the site withholds
/// (login/age-gated pages never request a stream), so those still fail with the site's own message.
fn sniff_stream(url: &str) -> Result<Resolved, String> {
    let data = DATA_DIR.get().ok_or("app data folder is not ready")?;
    let browser = match browser::find(data) {
        Some(b) => b,
        None => {
            browser_event("installing", "No Chrome, Chromium or Edge found. Installing a browser for the page sniffer…");
            browser::install(data, &|m| browser_event("installing", m)).map_err(|e| {
                let msg = format!("Could not install a browser for the page sniffer: {e}. Install Chrome, Chromium or Edge, then retry.");
                browser_event("error", &msg);
                msg
            })?
        }
    };
    browser_event("ready", "");
    let bundled = tool("av-sniff");
    let mut command = if bundled.is_file() {
        cmd(&bundled)
    } else {
        let script = sidecar("sniff.mjs");
        if !script.is_file() {
            return Err(format!("sniffer script missing: {}", script.display()));
        }
        let mut c = cmd("node");
        c.arg(script);
        c
    };
    let out = command
        .env("AV_BROWSER", &browser)
        .args([url, "25000"])
        .output()
        .map_err(|e| format!("could not run the page sniffer: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(match out.status.code() {
            Some(4) => "no media stream was requested by the page".to_string(),
            _ => format!("page sniffer failed: {}", err.trim()),
        });
    }
    let v: Value = serde_json::from_slice(&out.stdout).map_err(|e| format!("sniffer returned invalid JSON: {e}"))?;
    let stream = v
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| str_of(c, "url"))
        .ok_or("no media stream was requested by the page")?;
    Ok(Resolved {
        title: str_of(&v, "title").unwrap_or_else(|| url.to_string()),
        stream_url: stream,
        thumbnail: None,
        duration: None,
        tags: vec![],
        age_limit: None,
        webpage_url: url.to_string(),
    })
}

#[tauri::command]
async fn resolve_url(url: String, cookies_browser: Option<String>) -> Result<Resolved, String> {
    require_http(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let ytdlp = ytdlp_json(&["--no-playlist", "-f", "best[ext=mp4]/best"], &url, cookies_browser.as_deref())
            .and_then(|v| {
                let stream_url = str_of(&v, "url").ok_or("yt-dlp returned no playable stream URL")?;
                Ok(Resolved {
                    title: str_of(&v, "title").unwrap_or_else(|| url.clone()),
                    stream_url,
                    thumbnail: str_of(&v, "thumbnail"),
                    duration: v.get("duration").and_then(Value::as_f64),
                    tags: tags_of(&v),
                    age_limit: v.get("age_limit").and_then(Value::as_u64).map(|n| n as u32),
                    webpage_url: str_of(&v, "webpage_url").unwrap_or_else(|| url.clone()),
                })
            });
        match ytdlp {
            Ok(r) => Ok(r),
            // Keep yt-dlp's own message first so login/age hints still classify correctly.
            Err(e) => sniff_stream(&url).map_err(|s| format!("{e}; page sniffer: {s}")),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn discover(
    query: String,
    providers: Vec<Provider>,
    limit: u32,
    cookies_browser: Option<String>,
) -> Result<Discovered, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut all = Vec::new();
        let mut errors = Vec::new();
        for p in &providers {
            if p.kind == "scrape" {
                match (&p.template, &p.pattern) {
                    (Some(t), Some(pat)) => match scrape_listing(&t.replace("{q}", &urlencode(&query)), pat, limit, p) {
                        Ok(c) => all.extend(c),
                        Err(e) => errors.push(format!("{}: {e}", p.name)),
                    },
                    _ => errors.push(format!("{}: scrape provider needs a template and a link pattern", p.name)),
                }
                continue;
            }
            let target = match (p.kind.as_str(), &p.template) {
                ("ytsearch", _) => format!("ytsearch{limit}:{query}"),
                ("template", Some(t)) => t.replace("{q}", &urlencode(&query)),
                _ => {
                    errors.push(format!("{}: invalid provider config", p.name));
                    continue;
                }
            };
            let end = limit.to_string();
            if p.kind == "template" {
                if let Err(e) = require_http(&target) {
                    errors.push(format!("{}: {e}", p.name));
                    continue;
                }
            }
            match ytdlp_json(&["--flat-playlist", "--playlist-end", &end], &target, cookies_browser.as_deref()) {
                Ok(v) => {
                    let before = all.len();
                    let entries = v.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
                    for e in entries.iter().take(limit as usize) {
                        let Some(url) = str_of(e, "url").or_else(|| str_of(e, "webpage_url")) else { continue };
                        all.push(Candidate {
                            title: str_of(e, "title").unwrap_or_else(|| url.clone()),
                            thumbnail: str_of(e, "thumbnail").or_else(|| {
                                e.get("thumbnails")?.as_array()?.last()?.get("url")?.as_str().map(str::to_owned)
                            }),
                            duration: e.get("duration").and_then(Value::as_f64),
                            tags: tags_of(e),
                            provider: p.id.clone(),
                            adult: p.adult,
                            url,
                        });
                    }
                    if all.len() == before {
                        errors.push(format!("{}: no results for \"{query}\"", p.name));
                    }
                }
                Err(e) => errors.push(format!("{}: {e}", p.name)),
            }
        }
        if all.is_empty() && !errors.is_empty() {
            return Err(errors.join("; "));
        }
        Ok(Discovered { candidates: all, warnings: errors })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct YtdlpHealth {
    version: String,
    age_days: Option<i64>,
    impersonation: bool,
}

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
}

fn version_age_days(version: &str) -> Option<i64> {
    let mut p = version.trim().split('.').map(|s| s.parse::<i64>().ok());
    let (y, m, d) = (p.next()??, p.next()??, p.next()??);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_secs() as i64 / 86400;
    Some(now - days_from_civil(y, m, d))
}

/// Update the yt-dlp that ships with the app. A copy installed by a package manager updates through it.
#[tauri::command]
async fn update_ytdlp() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let out = cmd(tool("yt-dlp")).arg("-U").output().map_err(|e| format!("could not run yt-dlp: {e}"))?;
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        if out.status.success() { Ok(text.trim().to_string()) } else { Err(format!("yt-dlp update failed: {}", text.trim())) }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn check_ytdlp() -> Result<YtdlpHealth, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let run = |args: &[&str]| {
            cmd(tool("yt-dlp"))
                .args(args)
                .output()
                .map_err(|e| format!("could not run yt-dlp (is it installed?): {e}"))
        };
        let version = String::from_utf8_lossy(&run(&["--version"])?.stdout).trim().to_owned();
        let targets = run(&["--no-update", "--list-impersonate-targets"])?;
        let text = String::from_utf8_lossy(&targets.stdout);
        let impersonation = text.lines().any(|l| l.contains("curl_cffi") && !l.contains("unavailable"));
        Ok(YtdlpHealth { age_days: version_age_days(&version), version, impersonation })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
fn load_state(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    let p = state_path(&app)?;
    if !p.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&p).map_err(|e| format!("reading {}: {e}", p.display()))?;
    serde_json::from_str(&raw).map(Some).map_err(|e| format!("corrupt state file {}: {e}", p.display()))
}

#[tauri::command]
fn save_state(app: tauri::AppHandle, state: Value) -> Result<(), String> {
    let p = state_path(&app)?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().resource_dir()?.join("sidecar");
            let _ = SIDECAR_DIR.set(dir);
            let _ = DATA_DIR.set(app.path().app_data_dir()?);
            let _ = APP.set(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![resolve_url, discover, check_ytdlp, update_ytdlp, open_external, load_state, save_state])
        .run(tauri::generate_context!())
        .expect("error while running AutoVideos");
}

#[cfg(test)]
mod tests {
    use super::{cookie_args, days_from_civil, require_http, urlencode};

    #[test]
    fn cookie_browser_allowlist() {
        assert!(cookie_args(None).unwrap().is_empty());
        assert_eq!(cookie_args(Some("firefox")).unwrap(), ["--cookies-from-browser", "firefox"]);
        assert!(cookie_args(Some("firefox --exec evil")).is_err());
    }

    #[test]
    fn http_only() {
        assert!(require_http("https://a.b/c").is_ok());
        assert!(require_http("--exec=evil").is_err());
        assert!(require_http("file:///etc/passwd").is_err());
    }

    #[test]
    fn encodes_reserved() {
        assert_eq!(urlencode("a b&c"), "a%20b%26c");
    }

    #[test]
    fn civil_days() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2000, 3, 1), 11017);
    }
}
