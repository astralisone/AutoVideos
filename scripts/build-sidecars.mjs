// Builds the helper programs AutoVideos ships for the OS it runs on, into sidecar/bin/:
//   yt-dlp  official standalone binary, checked against the release's SHA2-256SUMS
//   av-list search-page scraper (sidecar/list.py frozen with PyInstaller, curl_cffi included)
//   av-sniff page sniffer (sidecar/sniff.mjs compiled with bun)
// Usage: bun scripts/build-sidecars.mjs   (set YTDLP_TAG to pin a yt-dlp release, default: latest)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const bin = join(root, "sidecar", "bin");
const work = join(root, ".sidecar-build");
const win = process.platform === "win32";
const exe = (n) => (win ? `${n}.exe` : n);
mkdirSync(bin, { recursive: true });
mkdirSync(work, { recursive: true });

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: root, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.signal})`);
}

async function ytdlp() {
  const asset = win
    ? "yt-dlp.exe"
    : process.platform === "darwin"
      ? "yt-dlp_macos"
      : process.arch === "arm64"
        ? "yt-dlp_linux_aarch64"
        : "yt-dlp_linux";
  const base = process.env.YTDLP_TAG
    ? `https://github.com/yt-dlp/yt-dlp/releases/download/${process.env.YTDLP_TAG}`
    : "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
  const get = async (name) => {
    const r = await fetch(`${base}/${name}`);
    if (!r.ok) throw new Error(`download ${name}: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const [file, sums] = await Promise.all([get(asset), get("SHA2-256SUMS")]);
  const want = sums.toString().split("\n").map((l) => l.trim().split(/\s+/)).find((p) => p[1] === asset)?.[0];
  if (!want) throw new Error(`no checksum for ${asset} in SHA2-256SUMS`);
  const got = createHash("sha256").update(file).digest("hex");
  if (got !== want) throw new Error(`yt-dlp checksum mismatch: expected ${want}, got ${got}`);
  const out = join(bin, exe("yt-dlp"));
  writeFileSync(out, file);
  if (!win) chmodSync(out, 0o755);
  console.log(`yt-dlp ${asset} ok (sha256 ${got.slice(0, 12)}…)`);
}

function list() {
  const venv = join(work, "venv");
  const py = join(venv, win ? "Scripts" : "bin", win ? "python.exe" : "python");
  if (!existsSync(py)) run(win ? "python" : "python3", ["-m", "venv", venv]);
  run(py, ["-m", "pip", "install", "--quiet", "curl_cffi", "pyinstaller"]);
  run(py, ["-m", "PyInstaller", "--onefile", "--noconfirm", "--clean", "--name", "av-list", "--distpath", bin, "--workpath", join(work, "pyi"), "--specpath", work, join(root, "sidecar", "list.py")]);
  console.log("av-list ok");
}

function sniff() {
  run("bun", ["build", "--compile", join(root, "sidecar", "sniff.mjs"), "--outfile", join(bin, exe("av-sniff"))]);
  console.log("av-sniff ok");
}

await ytdlp();
list();
sniff();
rmSync(work, { recursive: true, force: true });
console.log(`sidecars ready in ${bin}`);
