//! A Chromium-family browser for the page sniffer. Uses one the user already has; when there is none,
//! downloads Chrome for Testing (the build Playwright drives) into the app data folder. Every failure
//! is returned with its cause so the UI can show it.
use serde_json::Value;
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const VERSIONS_URL: &str = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

/// Chrome for Testing platform key for this machine.
pub fn platform_key() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Ok("linux64"),
        ("macos", "aarch64") => Ok("mac-arm64"),
        ("macos", "x86_64") => Ok("mac-x64"),
        ("windows", "x86_64") => Ok("win64"),
        (os, arch) => Err(format!("no downloadable browser for {os}/{arch}; install Chrome, Chromium or Edge instead")),
    }
}

/// Path of the browser executable inside the Chrome for Testing archive.
fn binary_rel(platform: &str) -> &'static str {
    match platform {
        "linux64" => "chrome-linux64/chrome",
        "mac-arm64" => "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "mac-x64" => "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        _ => "chrome-win64/chrome.exe",
    }
}

/// (version, archive url) of the stable Chrome build for `platform`, from the versions manifest.
pub fn pick_download(manifest: &Value, platform: &str) -> Result<(String, String), String> {
    let stable = manifest.pointer("/channels/Stable").ok_or("browser manifest has no Stable channel")?;
    let version = stable.get("version").and_then(Value::as_str).ok_or("browser manifest has no version")?;
    let url = stable
        .pointer("/downloads/chrome")
        .and_then(Value::as_array)
        .and_then(|d| d.iter().find(|e| e.get("platform").and_then(Value::as_str) == Some(platform)))
        .and_then(|e| e.get("url").and_then(Value::as_str))
        .ok_or_else(|| format!("browser manifest has no download for {platform}"))?;
    Ok((version.to_string(), url.to_string()))
}

fn system_candidates() -> Vec<PathBuf> {
    let list: &[&str] = match std::env::consts::OS {
        "linux" => &["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge-stable"],
        "macos" => &[
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ],
        _ => &[
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ],
    };
    list.iter().map(PathBuf::from).collect()
}

/// A browser already on the machine, or one this app installed earlier.
pub fn find(data_dir: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("AV_BROWSER").map(PathBuf::from).filter(|p| p.is_file()) {
        return Some(p);
    }
    if let Some(p) = system_candidates().into_iter().find(|p| p.is_file()) {
        return Some(p);
    }
    let platform = platform_key().ok()?;
    let root = data_dir.join("browser");
    let mut versions: Vec<_> = fs::read_dir(root).ok()?.filter_map(Result::ok).map(|e| e.path()).collect();
    versions.sort();
    versions.into_iter().rev().map(|v| v.join(binary_rel(platform))).find(|p| p.is_file())
}

/// Download and unpack Chrome for Testing. `progress` receives short status lines for the UI.
pub fn install(data_dir: &Path, progress: &dyn Fn(&str)) -> Result<PathBuf, String> {
    let platform = platform_key()?;
    progress("Looking up the current browser build…");
    let manifest: Value = ureq::get(VERSIONS_URL)
        .call()
        .map_err(|e| format!("could not reach the browser download service: {e}"))?
        .into_json()
        .map_err(|e| format!("browser download service returned invalid JSON: {e}"))?;
    let (version, url) = pick_download(&manifest, platform)?;
    let root = data_dir.join("browser");
    let dest = root.join(&version);
    fs::create_dir_all(&root).map_err(|e| format!("could not create {}: {e}", root.display()))?;

    let resp = ureq::get(&url).call().map_err(|e| format!("browser download failed: {e}"))?;
    let total: u64 = resp.header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    let zip_path = root.join(format!("chrome-{version}.zip.part"));
    let cleanup = |p: &Path| {
        let _ = fs::remove_file(p);
    };
    let mut reader = resp.into_reader();
    let mut file = fs::File::create(&zip_path).map_err(|e| format!("could not write {}: {e}", zip_path.display()))?;
    let (mut done, mut next_report) = (0u64, 0u64);
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|e| {
            cleanup(&zip_path);
            format!("browser download interrupted after {} MB: {e}", done / 1_000_000)
        })?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).map_err(|e| {
            cleanup(&zip_path);
            format!("could not save the browser download (disk full?): {e}")
        })?;
        done += n as u64;
        if done >= next_report {
            progress(&if total > 0 {
                format!("Downloading browser… {} of {} MB", done / 1_000_000, total / 1_000_000)
            } else {
                format!("Downloading browser… {} MB", done / 1_000_000)
            });
            next_report = done + 10_000_000;
        }
    }
    drop(file);
    if total > 0 && done != total {
        cleanup(&zip_path);
        return Err(format!("browser download was incomplete ({done} of {total} bytes)"));
    }

    progress("Unpacking browser…");
    let staging = root.join(format!("{version}.partial"));
    let _ = fs::remove_dir_all(&staging);
    let unpacked = unzip(&zip_path, &staging);
    cleanup(&zip_path);
    unpacked.map_err(|e| {
        let _ = fs::remove_dir_all(&staging);
        e
    })?;
    let _ = fs::remove_dir_all(&dest);
    fs::rename(&staging, &dest).map_err(|e| format!("could not finish installing the browser: {e}"))?;
    let exe = dest.join(binary_rel(platform));
    if !exe.is_file() {
        return Err(format!("browser archive did not contain {}", binary_rel(platform)));
    }
    Ok(exe)
}

fn unzip(archive: &Path, into: &Path) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(fs::File::open(archive).map_err(|e| e.to_string())?).map_err(|e| format!("browser archive is corrupt: {e}"))?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| format!("browser archive is corrupt: {e}"))?;
        // enclosed_name rejects absolute paths and ".." so an archive cannot write outside `into`.
        let Some(rel) = entry.enclosed_name() else {
            return Err(format!("browser archive has an unsafe path: {}", entry.name()));
        };
        let out = into.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut f = fs::File::create(&out).map_err(|e| format!("could not write {}: {e}", out.display()))?;
        io::copy(&mut entry, &mut f).map_err(|e| format!("could not unpack {}: {e}", out.display()))?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&out, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_platform_download() {
        let m = serde_json::json!({"channels":{"Stable":{"version":"150.0.1.2","downloads":{"chrome":[
            {"platform":"linux64","url":"https://x/linux.zip"},{"platform":"win64","url":"https://x/win.zip"}]}}}});
        assert_eq!(pick_download(&m, "win64").unwrap(), ("150.0.1.2".into(), "https://x/win.zip".into()));
        assert!(pick_download(&m, "mac-arm64").unwrap_err().contains("mac-arm64"));
        assert!(pick_download(&serde_json::json!({}), "linux64").is_err());
    }

    #[test]
    fn unzip_refuses_path_traversal() {
        let dir = std::env::temp_dir().join(format!("av-zip-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let zp = dir.join("evil.zip");
        let mut w = zip::ZipWriter::new(fs::File::create(&zp).unwrap());
        w.start_file("../escaped.txt", zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(b"x").unwrap();
        w.finish().unwrap();
        assert!(unzip(&zp, &dir.join("out")).unwrap_err().contains("unsafe path"));
        assert!(!dir.join("escaped.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Downloads about 150 MB. Run with: cargo test -- --ignored installs_a_real_browser --nocapture
    #[test]
    #[ignore]
    fn installs_a_real_browser() {
        let dir = std::env::temp_dir().join(format!("av-browser-{}", std::process::id()));
        let exe = install(&dir, &|m| println!("{m}")).unwrap();
        let out = std::process::Command::new(&exe).arg("--version").output().unwrap();
        println!("{}", String::from_utf8_lossy(&out.stdout));
        assert!(out.status.success());
        assert_eq!(find(&dir).is_some(), true);
        let _ = fs::remove_dir_all(&dir);
    }
}
