// Fallback extractor: load a page in the system Chromium and capture the media
// request the page's own player makes. Prints one JSON object to stdout.
// Usage: node sniff.mjs <url> [timeoutMs]
import { chromium } from "playwright-core";

const [url, timeoutArg] = process.argv.slice(2);
if (!url) {
  console.error("usage: sniff.mjs <url> [timeoutMs]");
  process.exit(2);
}
const timeout = Number(timeoutArg ?? 25000);
const MEDIA_URL = /\.(m3u8|mpd|mp4|webm)(\?|$)/i;
const MEDIA_TYPE = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml))/i;
const BAD = /(preview|thumb|sprite|trailer|\/ads?\/|doubleclick|storyboard)/i;


const fs = await import("node:fs");
const executablePath = ["/usr/bin/chromium", "/usr/bin/google-chrome-stable"].find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error("no Chromium/Chrome found at /usr/bin/chromium or /usr/bin/google-chrome-stable");
  process.exit(3);
}

const browser = await chromium.launch({ executablePath, headless: true });
const found = [];
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on("response", async (r) => {
    const u = r.url();
    const ct = r.headers()["content-type"] ?? "";
    if ((MEDIA_URL.test(u) || MEDIA_TYPE.test(ct)) && !BAD.test(u) && r.status() < 400) {
      found.push({ url: u, type: ct, status: r.status() });
    }
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  const title = await page.title();
  // Nudge lazy players: start any <video>, muted so autoplay policy allows it.
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline && found.length === 0) {
    await page.evaluate(() => document.querySelectorAll("video").forEach((v) => { v.muted = true; v.play().catch(() => {}); }));
    await page.waitForTimeout(1000);
  }
  const ua = await page.evaluate(() => navigator.userAgent);
  // Prefer media served from the page's own site (its CDN subdomains), not third-party ad hosts.
  const root = (h) => h.split(".").slice(-2).join(".");
  const pageRoot = root(new URL(url).hostname);
  const own = (m) => (root(new URL(m.url).hostname) === pageRoot ? 0 : 1);
  const rank = (m) => (/m3u8|mpegurl/i.test(m.url + m.type) ? 0 : /mpd|dash/i.test(m.url + m.type) ? 1 : 2);
  found.sort((a, b) => own(a) - own(b) || rank(a) - rank(b));
  console.log(JSON.stringify({ title, page_url: url, user_agent: ua, referer: url, candidates: found.slice(0, 6) }));
  process.exitCode = found.length ? 0 : 4;
} finally {
  await browser.close();
}
