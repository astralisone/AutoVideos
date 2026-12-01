import { describe, expect, it } from "vitest";
import { parseDrop } from "./ingest";
import { classifyError, errorHint, healthWarning, hostOf } from "./hints";
import { BUILTIN_PROVIDERS, DEFAULT_SETTINGS, isAdultItem, mergeProviders, migrateProviders, STATE_VERSION } from "./providers";
import { decodeShare, encodeShare, isShareLink, SHARE_PREFIX } from "./share";
import { isItemDrag, ITEM_DRAG_TYPE, moveItem } from "./reorder";
import { countByProvider, planSeeds, PINNED_LABEL } from "./plan";
import { seedQueries, termQueries } from "./smart";
import type { Item } from "./types";

const dt = (m: Record<string, string>) => ({ getData: (t: string) => m[t] ?? "", files: [] as File[] });
const item = (p: Partial<Item>): Item => ({
  id: "x", title: "", origin: "", kind: "page", tags: [], rating: "sfw", status: "queued", ...p,
});

describe("parseDrop", () => {
  it("reads file:// uri-list and decodes", () => {
    const r = parseDrop(dt({ "text/uri-list": "file:///home/a/My%20Vid.mp4\r\n# c" }));
    expect(r.items).toEqual([{ kind: "local", value: "/home/a/My Vid.mp4" }]);
  });
  it("classifies direct media vs page URLs", () => {
    const r = parseDrop(dt({ "text/uri-list": "https://x.com/a.webm?t=1\nhttps://y.com/watch?v=1" }));
    expect(r.items.map((i) => i.kind)).toEqual(["direct", "page"]);
  });
  it("extracts a dragged <video> element source", () => {
    const r = parseDrop(dt({ "text/html": '<video src="https://cdn.x/v.mp4"></video>' }));
    expect(r.items).toEqual([{ kind: "direct", value: "https://cdn.x/v.mp4" }]);
  });
  it("falls back to links in html and dedupes", () => {
    const r = parseDrop(dt({ "text/uri-list": "https://y.com/w", "text/html": '<a href="https://y.com/w">t</a>' }));
    expect(r.items).toHaveLength(1);
  });
});

describe("login hints", () => {
  it("classifies auth failures on any site", () => {
    expect(classifyError("ERROR: This video is private. Sign in to view")).toBe("auth");
    expect(classifyError("ERROR: Please confirm your age")).toBe("auth");
    expect(classifyError("ERROR: [x] No video formats found!")).toBe("noformats");
    expect(classifyError("Could not find chromium cookies database")).toBe("cookies");
  });
  it("tells the user which account is needed, with and without browser login", () => {
    expect(errorHint("Login required", { host: "foo.tv" })).toMatch(/foo\.tv.*authenticated account.*Settings/);
    expect(errorHint("Login required", { host: "foo.tv", cookieBrowser: "firefox" })).toMatch(/Using your firefox login/);
  });
  it("extracts host", () => expect(hostOf("https://www.foo.tv/v/1")).toBe("foo.tv"));
});

describe("hints", () => {
  it("explains the impersonation failure", () => {
    expect(errorHint("ERROR: [Site] 1: No video formats found!", { host: "a.com" })).toMatch(/a\.com.*Settings/);
    expect(errorHint("something else")).toBeUndefined();
  });
  it("warns on old yt-dlp or missing impersonation", () => {
    expect(healthWarning({ version: "2026.08.19", age_days: 100, impersonation: false })).toMatch(/100 days.*curl_cffi/);
    expect(healthWarning({ version: "x", age_days: 3, impersonation: true })).toBeUndefined();
  });
});

describe("seedQueries", () => {
  it("seeds from the last item with a good title, skipping id-only titles", () => {
    const seeds = seedQueries([
      item({ title: "Jazz piano live", status: "played" }),
      item({ title: "Muscled trannies ass licking - Tranny.one", status: "played" }),
      item({ title: "2 3088258", status: "played" }),
    ]);
    expect(seeds[0].item.title).toMatch(/Muscled/);
    expect(seeds[0].queries[0]).toBe("muscled trannies ass licking");
    expect(seeds[0].queries.at(-1)).toBe("muscled");
    expect(seeds[0].queries.join(" ")).not.toMatch(/\bone\b|3088258/);
  });
  it("never seeds from skipped or failed items", () => {
    const seeds = seedQueries([
      item({ title: "Jazz piano live", status: "played" }),
      item({ title: "Metal riffs loud", status: "skipped" }),
      item({ title: "Broken stream url", status: "error" }),
    ]);
    expect(seeds.map((s) => s.item.title)).toEqual(["Jazz piano live"]);
  });
  it("returns nothing when no title is usable", () => {
    expect(seedQueries([item({ title: "2 3088258" })])).toEqual([]);
  });
});

describe("isAdultItem", () => {
  it("detects adult by rating, provider, or host of an adult provider", () => {
    expect(isAdultItem(item({ rating: "adult" }), BUILTIN_PROVIDERS)).toBe(true);
    expect(isAdultItem(item({ provider: "xnxx" }), BUILTIN_PROVIDERS)).toBe(true);
    expect(isAdultItem(item({ origin: "https://stream.tranny.one/key=x/1.mp4" }), BUILTIN_PROVIDERS)).toBe(true);
    expect(isAdultItem(item({ origin: "https://www.youtube.com/watch?v=1", provider: "youtube" }), BUILTIN_PROVIDERS)).toBe(false);
  });
});

describe("providers", () => {
  it("merges built-ins into saved providers without duplicating", () => {
    const merged = mergeProviders([{ id: "youtube", name: "YT", kind: "ytsearch", adult: false, enabled: false }]);
    expect(merged.filter((p) => p.id === "youtube")).toHaveLength(1);
    expect(merged.find((p) => p.id === "youtube")?.enabled).toBe(false);
    expect(merged.map((p) => p.id)).toEqual(expect.arrayContaining(["xnxx", "tranny-one"]));
  });
  it("has auto-pull on by default", () => expect(DEFAULT_SETTINGS.autoPull).toBe(true));
});

describe("moveItem", () => {
  const list = ["a", "b", "c", "d"].map((id) => item({ id }));
  const ids = (l: Item[]) => l.map((i) => i.id).join("");
  it("moves before and after a target, in both directions", () => {
    expect(ids(moveItem(list, "a", "c", false))).toBe("bacd");
    expect(ids(moveItem(list, "a", "c", true))).toBe("bcad");
    expect(ids(moveItem(list, "d", "a", false))).toBe("dabc");
    expect(ids(moveItem(list, "d", "b", true))).toBe("abdc");
  });
  it("leaves the list unchanged for self-drops and unknown ids", () => {
    expect(moveItem(list, "b", "b", true)).toBe(list);
    expect(moveItem(list, "x", "b", true)).toBe(list);
    expect(moveItem(list, "a", "x", true)).toBe(list);
  });
  it("recognises playlist drags apart from external drops", () => {
    expect(isItemDrag({ types: ["text/uri-list", ITEM_DRAG_TYPE] })).toBe(true);
    expect(isItemDrag({ types: ["text/uri-list"] })).toBe(false);
  });
});

describe("share links", () => {
  const items = [
    item({ id: "1", title: "Page video", origin: "https://www.xnxx.com/video-1/x", kind: "page" }),
    item({ id: "2", title: "Direct", origin: "https://cdn.example.com/a.mp4", kind: "direct" }),
    item({ id: "3", title: "Local", origin: "/home/me/a.mp4", kind: "local" }),
  ];
  it("round-trips page and direct items, leaves out local files, keeps adult flag", async () => {
    const { link, shared, skipped } = await encodeShare(items, BUILTIN_PROVIDERS, "Mine");
    expect(link.startsWith(SHARE_PREFIX)).toBe(true);
    expect(isShareLink(` ${link} `)).toBe(true);
    expect([shared, skipped]).toEqual([2, 1]);
    const out = await decodeShare(link);
    expect(out.name).toBe("Mine");
    expect(out.items.map((i) => [i.title, i.origin, i.kind, i.rating])).toEqual([
      ["Page video", "https://www.xnxx.com/video-1/x", "page", "adult"],
      ["Direct", "https://cdn.example.com/a.mp4", "direct", "sfw"],
    ]);
    expect(out.items.every((i) => i.status === "queued")).toBe(true);
  });
  it("rejects garbage and non-http entries from untrusted links", async () => {
    await expect(decodeShare("https://evil.example")).rejects.toThrow(/Not an AutoVideos/);
    await expect(decodeShare(SHARE_PREFIX + "0!!!")).rejects.toThrow(/damaged/);
    const bad = JSON.stringify({ v: 1, i: [["x", "javascript:alert(1)", 0], ["y", "file:///etc/passwd", 0], ["z", "https://ok.example/v", 0]] });
    const link = SHARE_PREFIX + "0" + btoa(bad).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const out = await decodeShare(link);
    expect(out.items.map((i) => i.origin)).toEqual(["https://ok.example/v"]);
    expect(out.skipped).toBe(2);
  });
});

describe("default sources", () => {
  it("ships tranny.one and XNXX on and YouTube off", () => {
    expect(BUILTIN_PROVIDERS.filter((p) => p.enabled).map((p) => p.id)).toEqual(["tranny-one", "xnxx"]);
    expect(BUILTIN_PROVIDERS.find((p) => p.id === "youtube")?.enabled).toBe(false);
  });
  it("migrates old saved state once: YouTube off, defaults on, builtin order", () => {
    const old = [
      { id: "youtube", name: "YouTube", kind: "ytsearch" as const, adult: false, enabled: true },
      { id: "xnxx", name: "XNXX", kind: "scrape" as const, adult: true, enabled: false },
    ];
    const m = migrateProviders(old, undefined);
    expect(m.map((p) => p.id)).toEqual(["tranny-one", "xnxx", "youtube"]);
    expect(Object.fromEntries(m.map((p) => [p.id, p.enabled]))).toEqual({ "tranny-one": true, xnxx: true, youtube: false });
    const again = migrateProviders(m.map((p) => (p.id === "youtube" ? { ...p, enabled: true } : p)), STATE_VERSION);
    expect(again.find((p) => p.id === "youtube")?.enabled).toBe(true);
  });
});

describe("termQueries", () => {
  it("tries all pinned terms together, then each alone", () => {
    expect(termQueries(["Street Food", " osaka ", "osaka"])).toEqual(["street food osaka", "street food", "osaka"]);
    expect(termQueries(["", "  "])).toEqual([]);
  });
});

describe("planSeeds", () => {
  const on = { ...DEFAULT_SETTINGS, adultEnabled: true };
  const adultItem = item({ id: "a", title: "Warehouse sessions part three", provider: "xnxx" });
  it("puts pinned terms first, across every active source", () => {
    const { seeds, active } = planSeeds([adultItem], BUILTIN_PROVIDERS, { ...on, pinnedTerms: ["warehouse"] });
    expect(seeds[0].label).toBe(PINNED_LABEL);
    expect(seeds[0].pool).toEqual(active);
    expect(seeds[1].item?.id).toBe("a");
  });
  it("keeps an adult seed to adult sources only", () => {
    const { seeds } = planSeeds([adultItem], BUILTIN_PROVIDERS.map((p) => ({ ...p, enabled: true })), on);
    expect(seeds[0].pool.every((p) => p.adult)).toBe(true);
  });
  it("drops an adult-provider item rated sfw when adult mode is off", () => {
    const { seeds } = planSeeds([adultItem], BUILTIN_PROVIDERS, { ...DEFAULT_SETTINGS, adultEnabled: false });
    expect(seeds.find((s) => s.item)).toBeUndefined();
  });
});

describe("countByProvider", () => {
  it("matches items to providers by id and reports the display name", () => {
    const pool = BUILTIN_PROVIDERS.filter((p) => p.id === "tranny-one" || p.id === "xnxx");
    const fresh = [item({ provider: "xnxx" }), item({ provider: "xnxx" }), item({ provider: "tranny-one" })];
    expect(countByProvider(fresh, pool)).toEqual([{ name: "tranny.one", n: 1 }, { name: "XNXX", n: 2 }]);
  });
});
