import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { checkYtdlp, discover, fileSrc, loadState, openExternal, resolveUrl, saveState, updateYtdlp } from "./lib/api";
import { Player } from "./Player";
import { classifyError, errorHint, healthWarning, hostOf } from "./lib/hints";
import { parseDrop, titleFromOrigin, type Dropped } from "./lib/ingest";
import { ITEM_DRAG_TYPE, isItemDrag, moveItem } from "./lib/reorder";
import { PINNED_LABEL, countByProvider, planSeeds } from "./lib/plan";
import { sha256 } from "./lib/smart";
import { BUILTIN_PROVIDERS, DEFAULT_SETTINGS, STATE_VERSION, isAdultItem, migrateProviders } from "./lib/providers";
import { decodeShare, encodeShare, isShareLink } from "./lib/share";
import type { AppState, Candidate, Item, Provider, SavedPlaylist, Settings } from "./lib/types";

const DEFAULT_STATE: AppState = {
  version: STATE_VERSION,
  items: [],
  providers: BUILTIN_PROVIDERS,
  settings: DEFAULT_SETTINGS,
};

/** Same video regardless of tracking tokens in the query string. */
const urlKey = (u: string) => u.split(/[?#]/)[0].replace(/^https?:\/\/(www\.)?/, "");

const toItems = (candidates: Candidate[], known: Set<string>, adultEnabled: boolean, auto: boolean, why?: string): Item[] =>
  candidates
    .filter((h) => !known.has(urlKey(h.url)) && (adultEnabled || !h.adult))
    .map((h) => ({
      id: crypto.randomUUID(),
      title: h.title,
      origin: h.url,
      kind: "page" as const,
      thumb: h.thumbnail,
      duration: h.duration,
      tags: h.tags,
      rating: h.adult ? ("adult" as const) : ("sfw" as const),
      status: "queued" as const,
      auto,
      why,
      provider: h.provider,
    }));

/** Why nothing can be searched, in words that say what to switch on. */
function noProviders(providers: Provider[], settings: Settings): string {
  const adultOn = providers.filter((p) => p.enabled && p.adult);
  if (!settings.adultEnabled && adultOn.length)
    return `Your sources (${adultOn.map((p) => p.name).join(", ")}) are adult sources. Turn on Adult content (18+) in settings to search them.`;
  return "No sources are switched on. Turn some on in settings.";
}

const fmtDur = (s?: number) =>
  s && Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "";

const STREAM_TTL_MS = 8 * 60_000;
const uid = () => crypto.randomUUID();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The single marker for adult content (design system: RestrictedBadge, Noir wording). */
const RestrictedTag = () => (
  <span className="restricted-tag" role="img" aria-label="Restricted, adult content">
    <svg viewBox="0 0 12 12" aria-hidden="true"><path fill="currentColor" d="M3 5V3.6a3 3 0 0 1 6 0V5h.5c.3 0 .5.2.5.5v5c0 .3-.2.5-.5.5h-7a.5.5 0 0 1-.5-.5v-5c0-.3.2-.5.5-.5H3Zm1.4 0h3.2V3.6a1.6 1.6 0 0 0-3.2 0V5Z" /></svg>
    Private
  </span>
);

export function App() {
  const [state, setState] = useState<AppState>(DEFAULT_STATE);
  const [loaded, setLoaded] = useState(false);
  const [src, setSrc] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const [dragId, setDragId] = useState<string>();
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean }>();
  const [full, setFull] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showPlaylists, setShowPlaylists] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState<{ id: string; title: string; step: "resolving" | "buffering" }>();
  const hoverTimer = useRef<number>();
  const pulling = useRef(false);
  const [pullBusy, setPullBusy] = useState(false);
  /** Per-source result of the last auto-pull, for the card under the list. */
  const [lastPull, setLastPull] = useState<{ name: string; n: number }[]>();
  const stateRef = useRef(state);
  stateRef.current = state;

  const patch = useCallback((id: string, p: Partial<Item>) => {
    setState((s) => ({ ...s, items: s.items.map((i) => (i.id === id ? { ...i, ...p } : i)) }));
  }, []);

  // Load / persist (blob items only live for the session).
  useEffect(() => {
    loadState()
      .then(
        (s) =>
          s &&
          setState({
            ...DEFAULT_STATE,
            ...s,
            items: s.items.filter((i) => i.kind !== "blob"),
            providers: migrateProviders(s.providers, s.version),
            version: STATE_VERSION,
            settings: { ...DEFAULT_SETTINGS, ...s.settings },
          }),
      )
      .catch((e) => setNotice(`Load failed: ${errText(e)}`))
      .finally(() => setLoaded(true));
  }, []);
  // The page sniffer installs a browser the first time it needs one; show that, and any failure, as it happens.
  useEffect(() => {
    const un = listen<{ state: string; message: string }>("browser-install", (e) => {
      if (e.payload.state === "ready") return;
      setNotice(e.payload.message);
    });
    return () => void un.then((f) => f()).catch(() => {});
  }, []);
  const [health, setHealth] = useState<string>();
  useEffect(() => {
    checkYtdlp()
      .then((h) => setHealth(healthWarning(h)))
      .catch((e) => setHealth(`yt-dlp check failed: ${errText(e)}`));
  }, []);
  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => {
      saveState({ ...state, items: state.items.filter((i) => i.kind !== "blob") }).catch((e) =>
        setNotice(`Save failed: ${errText(e)}`),
      );
    }, 400);
    return () => clearTimeout(t);
  }, [state, loaded]);

  const enrich = useCallback(
    async (item: Item) => {
      try {
        const r = await resolveUrl(item.origin, stateRef.current.settings.cookieBrowser);
        patch(item.id, {
          title: r.title,
          thumb: r.thumbnail,
          duration: r.duration,
          tags: r.tags,
          rating: (r.age_limit ?? 0) >= 18 ? "adult" : item.rating,
        });
      } catch (e) {
        patch(item.id, { status: "error", error: errText(e) });
      }
    },
    [patch],
  );

  const addDropped = useCallback(
    (dropped: Dropped[], blobs: File[]) => {
      const fresh: Item[] = dropped.map((d) => ({
        id: uid(),
        title: titleFromOrigin(d.value),
        origin: d.value,
        kind: d.kind,
        tags: [],
        rating: "sfw",
        status: "queued",
      }));
      for (const f of blobs) {
        fresh.push({
          id: uid(),
          title: titleFromOrigin(f.name),
          origin: f.name,
          kind: "blob",
          blobUrl: URL.createObjectURL(f),
          tags: [],
          rating: "sfw",
          status: "queued",
        });
      }
      if (fresh.length === 0) {
        setNotice("Nothing playable found in that drop.");
        return;
      }
      setState((s) => ({ ...s, items: [...s.items, ...fresh] }));
      fresh.filter((i) => i.kind === "page").forEach(enrich);
      setNotice(`Queued ${fresh.length} item${fresh.length > 1 ? "s" : ""}.`);
    },
    [enrich],
  );

  // Stream URLs are resolved by yt-dlp (~2.5 s). Cache them briefly and resolve ahead of time.
  const streamCache = useRef(new Map<string, { at: number; p: Promise<string> }>());
  const getStream = useCallback((item: Item): Promise<string> => {
    const hit = streamCache.current.get(item.origin);
    if (hit && Date.now() - hit.at < STREAM_TTL_MS) return hit.p;
    const p = resolveUrl(item.origin, stateRef.current.settings.cookieBrowser).then((r) => r.stream_url);
    streamCache.current.set(item.origin, { at: Date.now(), p });
    p.catch(() => streamCache.current.delete(item.origin)); // failures are not cached; play() surfaces them
    return p;
  }, []);
  const prefetch = useCallback(
    (item?: Item) => {
      if (item?.kind === "page") getStream(item).catch((e) => console.warn("prefetch failed:", item.origin, errText(e)));
    },
    [getStream],
  );
  const prefetchNext = () => {
    const { items, currentId } = stateRef.current;
    const at = items.findIndex((i) => i.id === currentId);
    prefetch(items.slice(at + 1).find((i) => i.status === "queued"));
  };

  const playToken = useRef(0);
  const play = useCallback(
    async (id: string) => {
      const item = stateRef.current.items.find((i) => i.id === id);
      if (!item) return;
      const token = ++playToken.current;
      setState((s) => ({
        ...s,
        currentId: id,
        items: s.items.map((i) =>
          i.id === id ? { ...i, status: "playing", error: undefined } : i.status === "playing" ? { ...i, status: "queued" } : i,
        ),
      }));
      setSrc(undefined); // stop the previous video at once so the click visibly registers
      setLoading({ id, title: item.title, step: item.kind === "page" ? "resolving" : "buffering" });
      try {
        let next: string | undefined;
        if (item.kind === "local") next = fileSrc(item.origin);
        else if (item.kind === "blob") next = item.blobUrl;
        else if (item.kind === "direct") next = item.origin;
        else next = await getStream(item);
        if (token !== playToken.current) return; // a newer click superseded this one
        setLoading({ id, title: item.title, step: "buffering" });
        setSrc(next);
      } catch (e) {
        if (token !== playToken.current) return;
        setLoading(undefined);
        patch(id, { status: "error", error: errText(e) });
        advance(id, "error");
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [patch, getStream],
  );

  const pull = useCallback(async () => {
    const { items, providers, settings } = stateRef.current;
    if (pulling.current) return 0;
    const { active, seeds } = planSeeds(items, providers, settings);
    if (active.length === 0) {
      setNotice(noProviders(providers, settings));
      return 0;
    }
    if (seeds.length === 0) {
      setNotice("Add a search term (or a video with a real title) for auto-pull to learn from.");
      return 0;
    }
    pulling.current = true;
    setPullBusy(true);
    setLastPull(undefined);
    const known = new Set(items.map((i) => urlKey(i.origin)));
    const name = (l: string) => (l === PINNED_LABEL ? "your terms" : `"${l}"`);
    try {
      const problems: string[] = [];
      for (const seed of seeds) {
        if (seed.pool.length === 0) {
          problems.push(`no enabled ${seed.adult ? "adult" : "non-adult"} sources for "${seed.label}"`);
          continue;
        }
        for (const query of seed.queries) {
          setNotice(`Searching "${query}" (from ${name(seed.label)})…`);
          const { candidates, warnings } = await discover(query, seed.pool, settings.pullBatch, settings.cookieBrowser);
          problems.push(...warnings);
          const why = seed.label === PINNED_LABEL ? `pinned: ${query}` : seed.label;
          const fresh = toItems(candidates, known, settings.adultEnabled, true, why);
          if (fresh.length) {
            setLastPull(countByProvider(fresh, seed.pool));
            setState((s) => ({ ...s, items: [...s.items, ...fresh] }));
            setNotice(
              `Auto-queued ${fresh.length} like ${name(seed.label)} (searched "${query}").${problems.length ? ` Skipped: ${[...new Set(problems)].join("; ")}` : ""}`,
            );
            return fresh.length;
          }
        }
      }
      setNotice(`No new results like ${name(seeds[0].label)}. ${[...new Set(problems)].join("; ")}`.trim());
      return 0;
    } catch (e) {
      setNotice(`Auto-pull failed: ${errText(e)}`);
      return 0;
    } finally {
      pulling.current = false;
      setPullBusy(false);
    }
  }, []);

  /** One-off search typed by the user: any enabled source, results are the user's own picks (not auto-programmed). */
  const searchNow = useCallback(async (raw: string) => {
    const query = raw.trim();
    const { items, providers, settings } = stateRef.current;
    if (!query || pulling.current) return;
    const pool = providers.filter((p) => p.enabled && (settings.adultEnabled || !p.adult));
    if (pool.length === 0) return setNotice(noProviders(providers, settings));
    pulling.current = true;
    setSearching(true);
    setNotice(`Searching "${query}"…`);
    try {
      const { candidates, warnings } = await discover(query, pool, settings.pullBatch, settings.cookieBrowser);
      const fresh = toItems(candidates, new Set(items.map((i) => urlKey(i.origin))), settings.adultEnabled, false);
      if (fresh.length) setState((s) => ({ ...s, items: [...s.items, ...fresh] }));
      setSearchText("");
      setNotice(
        fresh.length
          ? `Added ${fresh.length} for "${query}".${warnings.length ? ` Skipped: ${[...new Set(warnings)].join("; ")}` : ""}`
          : `No new results for "${query}". ${[...new Set(warnings)].join("; ")}`.trim(),
      );
    } catch (e) {
      setNotice(`Search failed: ${errText(e)}`);
    } finally {
      pulling.current = false;
      setSearching(false);
    }
  }, []);

  const addTerm = (raw: string) => {
    const t = raw.trim().toLowerCase();
    if (!t) return;
    setState((s) => ({ ...s, settings: { ...s.settings, pinnedTerms: [...new Set([...(s.settings.pinnedTerms ?? []), t])] } }));
    setNotice(`Auto-pull will search "${t}" first.`);
  };
  const removeTerm = (t: string) =>
    setState((s) => ({ ...s, settings: { ...s.settings, pinnedTerms: (s.settings.pinnedTerms ?? []).filter((x) => x !== t) } }));

  const advance = useCallback(
    async (fromId: string, outcome: "played" | "skipped" | "error") => {
      if (outcome !== "error") patch(fromId, { status: outcome });
      const list = stateRef.current.items;
      const start = list.findIndex((i) => i.id === fromId);
      let next = list.slice(start + 1).find((i) => i.status === "queued");
      if (!next && stateRef.current.settings.autoPull) {
        if ((await pull()) > 0) {
          next = stateRef.current.items.slice(start + 1).find((i) => i.status === "queued");
        }
      }
      if (next) play(next.id);
      else setSrc(undefined);
    },
    [patch, pull, play],
  );

  /** Playback always stays in the app: surface the failure on the item and move on. */
  const failPlayback = useCallback(
    (item: Item, why: string) => {
      setLoading(undefined);
      patch(item.id, { status: "error", error: why });
      advance(item.id, "error");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [patch],
  );

  // Resume where the last session left off.
  const resumed = useRef(false);
  useEffect(() => {
    if (!loaded || resumed.current) return;
    resumed.current = true;
    const id = stateRef.current.currentId;
    if (id && stateRef.current.items.some((i) => i.id === id)) play(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const retry = (id: string) => {
    const item = stateRef.current.items.find((i) => i.id === id);
    if (!item) return;
    patch(id, { status: "queued", error: undefined });
    if (id === stateRef.current.currentId) play(id);
    else enrich({ ...item, status: "queued", error: undefined });
  };

  const setCookieBrowser = (b: string) => {
    if (b && !window.confirm(`Let yt-dlp use your ${b} login session to play media from any site you are logged in to? It is only read locally, never uploaded.`)) return;
    setState((s) => ({ ...s, settings: { ...s.settings, cookieBrowser: b || undefined } }));
  };

  const current = state.items.find((i) => i.id === state.currentId);

  /** Fullscreen is the app window, not the <video> element: element fullscreen leaves this webview's video paused. */
  const setFullscreen = useCallback(async (on: boolean) => {
    try {
      await getCurrentWindow().setFullscreen(on);
      setFull(on);
    } catch (e) {
      setNotice(`Full screen failed: ${errText(e)}`);
    }
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && e.target.closest("input,textarea,select")) return;
      if (e.key === "f" || e.key === "F") void setFullscreen(!full);
      else if (e.key === "Escape" && full) void setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full, setFullscreen]);

  // Drag & drop: URLs, files, video elements, links.
  const copyText = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return setNotice(`${what} copied to the clipboard.`);
    } catch (e) {
      // Clipboard blocked: show the text so it can still be copied by hand.
      window.prompt(`Couldn't use the clipboard (${errText(e)}). Copy ${what} from here:`, text);
    }
  };

  const shareLink = async (items: Item[], name?: string) => {
    try {
      const { link, shared, skipped } = await encodeShare(items, stateRef.current.providers, name);
      if (shared === 0) return setNotice("Nothing to share: only web links can be shared, not local files.");
      await copyText(link, `Share link (${shared} video${shared > 1 ? "s" : ""}${skipped ? `, ${skipped} local file${skipped > 1 ? "s" : ""} left out` : ""})`);
    } catch (e) {
      setNotice(`Couldn't create link: ${errText(e)}`);
    }
  };

  const importLink = async (text: string) => {
    try {
      const { name, items, skipped } = await decodeShare(text);
      setState((s) => ({ ...s, items: [...s.items, ...items] }));
      const adult = items.filter((i) => i.rating === "adult").length;
      setNotice(
        `Imported ${items.length}${name ? ` from "${name}"` : ""}.` +
          (skipped ? ` ${skipped} invalid entr${skipped > 1 ? "ies" : "y"} ignored.` : "") +
          (adult && !stateRef.current.settings.adultEnabled ? ` ${adult} adult item${adult > 1 ? "s are" : " is"} hidden until adult mode is on.` : ""),
      );
    } catch (e) {
      setNotice(errText(e));
    }
  };

  const saveCurrent = () => {
    const items = stateRef.current.items.filter((i) => i.kind !== "blob");
    if (items.length === 0) return setNotice("The playlist is empty.");
    const name = window.prompt("Name this playlist");
    if (!name?.trim()) return;
    const snap: SavedPlaylist = {
      id: uid(),
      name: name.trim(),
      savedAt: Date.now(),
      items: items.map((i) => ({ ...i, status: "queued", error: undefined })),
    };
    setState((s) => ({ ...s, saved: [snap, ...(s.saved ?? [])] }));
    setNotice(`Saved "${snap.name}" (${items.length} items).`);
  };

  const loadSaved = (sp: SavedPlaylist, replace: boolean) => {
    const fresh = sp.items.map((i) => ({ ...i, id: uid(), status: "queued" as const, error: undefined }));
    if (replace) setSrc(undefined);
    setState((s) => ({
      ...s,
      items: replace ? fresh : [...s.items, ...fresh],
      currentId: replace ? undefined : s.currentId,
    }));
    setNotice(`${replace ? "Loaded" : "Added"} "${sp.name}" (${fresh.length} items).`);
  };

  const onDrop = (e: React.DragEvent) => {
    if (isItemDrag(e.dataTransfer)) return; // playlist reordering is handled by the rows
    e.preventDefault();
    setDragging(false);
    const text = e.dataTransfer.getData("text/plain");
    if (isShareLink(text)) return void importLink(text);
    const { items, blobs } = parseDrop(e.dataTransfer);
    addDropped(items, blobs);
  };

  const toggleAdult = async () => {
    const { adultEnabled, pinHash } = state.settings;
    if (adultEnabled) return setState((s) => ({ ...s, settings: { ...s.settings, adultEnabled: false } }));
    if (pinHash) {
      const pin = window.prompt("Enter PIN to enable adult content");
      if (pin === null) return;
      if ((await sha256(pin)) !== pinHash) return setNotice("Wrong PIN.");
    } else if (!window.confirm("Confirm you are 18+ and want adult-rated content enabled.")) return;
    setState((s) => ({ ...s, settings: { ...s.settings, adultEnabled: true } }));
  };

  const setPin = async () => {
    const pin = window.prompt("Set a PIN for adult mode (empty to remove)");
    if (pin === null) return;
    const pinHash = pin ? await sha256(pin) : undefined;
    setState((s) => ({ ...s, settings: { ...s.settings, pinHash } }));
  };

  const addProvider = () => {
    const name = window.prompt("Provider name");
    const template = name && window.prompt("URL template with {q}, e.g. https://site/search?q={q}");
    if (!name || !template) return;
    if (!template.includes("{q}")) return setNotice("Template must contain {q}.");
    const adult = window.confirm("Is this an adult provider? (OK = adult)");
    setState((s) => ({
      ...s,
      providers: [...s.providers, { id: uid(), name, kind: "template", template, adult, enabled: true }],
    }));
  };

  const visible = state.items.filter((i) => state.settings.adultEnabled || i.rating !== "adult");
  const hidden = state.items.length - visible.length;
  // Same rule pull() uses: the last good-titled video seeds the next search, within its own kind of source.
  const plan = planSeeds(state.items, state.providers, state.settings);
  const pinnedSeed = plan.seeds.find((s) => !s.item);
  const videoSeed = plan.seeds.find((s) => s.item);
  const seedItem = videoSeed?.item;
  const seedId = seedItem?.id;
  const seedPool = videoSeed?.pool ?? [];
  const sourceNames = (ps: Provider[]) =>
    ps.length ? ps.map((p, k) => <span key={p.id}>{k > 0 && " and "}<b>{p.name}</b></span>) : <b>no sources</b>;
  const providerName = (id?: string) => state.providers.find((p) => p.id === id)?.name;

  return (
    <div
      className={`app ${dragging ? "dragging" : ""} ${full ? "full" : ""}`}
      onDragOver={(e) => {
        if (isItemDrag(e.dataTransfer)) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
      onDrop={onDrop}
    >
      <main className="stage">
        <div className="viewport" onDoubleClick={(e) => { e.preventDefault(); void setFullscreen(!full); }}>
          {src ? (
            <Player
              key={src}
              src={src}
              onEnded={() => current && advance(current.id, "played")}
              onMeta={(d) => current && Number.isFinite(d) && patch(current.id, { duration: d })}
              onFail={(msg) => current && failPlayback(current, msg)}
              onReady={() => {
                setLoading(undefined);
                prefetchNext();
              }}
              onBuffering={() => current && setLoading((l) => l ?? { id: current.id, title: current.title, step: "buffering" })}
            />
          ) : (
            !loading && <div className="empty">Drop videos, links or files anywhere to start.</div>
          )}
          {loading && (
            <div className={`loading ${src ? "over" : ""}`} role="status" aria-live="polite">
              <span className="bars" aria-hidden="true"><i /><i /><i /><i /><i /><i /><i /></span>
              <div className="ltitle">{loading.title}</div>
              <div className="steps">
                <b className={loading.step === "resolving" ? "on" : "done"}>Finding the video</b>
                <b className={loading.step === "buffering" ? "on" : ""}>Buffering</b>
                <b>Starting</b>
              </div>
            </div>
          )}
        </div>
        <div className="bar">
          <strong>{current?.title ?? "Nothing playing"}</strong>
          {current && <button onClick={() => advance(current.id, "skipped")}>Skip</button>}
          <button onClick={() => void setFullscreen(!full)} title="Full screen (F)">{full ? "Exit full screen" : "Full screen"}</button>
        </div>
        {health && <div className="warn">{health}</div>}
        {notice && <div className="notice" onClick={() => setNotice(undefined)}>{notice}</div>}
      </main>

      <aside className="side">
        <header className="top">
          <h1 className="logo">
            <span className="bars" aria-hidden="true"><i /><i /><i /><i /><i /><i /><i /></span>
            AutoVideos
          </h1>
          <span className="spacer" />
          <button className="ghost" title="Save and share" aria-label="Save and share" onClick={() => setShowPlaylists((v) => !v)}>Save &amp; share</button>
          <button className="ghost" title="Settings" aria-label="Settings" onClick={() => setShowSettings((v) => !v)}>Settings</button>
        </header>
        <div className="toggles">
          <label className="switch restricted">
            <input type="checkbox" checked={state.settings.adultEnabled} onChange={toggleAdult} />
            <span>Adult content</span>
          </label>
          <label className="switch">
            <input type="checkbox" checked={state.settings.autoPull} onChange={(e) => setState((s) => ({ ...s, settings: { ...s.settings, autoPull: e.target.checked } }))} />
            <span>Auto-pull</span>
          </label>
          <span className="count" aria-live="polite">{visible.length} {visible.length === 1 ? "video" : "videos"}</span>
        </div>
        <form
          className="search"
          onSubmit={(e) => {
            e.preventDefault();
            void searchNow(searchText);
          }}
        >
          <input value={searchText} onChange={(e) => setSearchText(e.target.value)} placeholder="Search your sources…" aria-label="Search videos" />
          <button type="submit" disabled={!searchText.trim() || searching}>{searching ? "Searching…" : "Search"}</button>
          <button type="button" title="Use as an auto-pull term" disabled={!searchText.trim()} onClick={() => { addTerm(searchText); setSearchText(""); }}>Pin</button>
        </form>
        <section className="sources" aria-label="Sources">
          <div className="lbl">Sources</div>
          <div className="srow">
            {state.providers.map((p) => {
              const blocked = p.adult && !state.settings.adultEnabled;
              return (
                <label key={p.id} className={`src ${p.enabled && !blocked ? "on" : ""} ${blocked ? "locked" : ""}`} title={blocked ? "Turn on Adult content to use this source" : undefined}>
                  <input
                    type="checkbox"
                    checked={p.enabled}
                    disabled={blocked}
                    onChange={(e) => setState((s) => ({ ...s, providers: s.providers.map((x) => (x.id === p.id ? { ...x, enabled: e.target.checked } : x)) }))}
                  />
                  <span className="nm">{p.name}</span>
                  {p.adult && <RestrictedTag />}
                </label>
              );
            })}
            <button className="ghost" onClick={addProvider}>+ Add</button>
          </div>
          <div className="lbl">Pinned search terms, searched first</div>
          <div className="chips">
            {(state.settings.pinnedTerms ?? []).map((t) => (
              <span key={t} className="pin">{t}<button aria-label={`Remove ${t}`} onClick={() => removeTerm(t)}>✕</button></span>
            ))}
            <input className="termin" placeholder="Add a term, press Enter" aria-label="Add auto-pull term" onKeyDown={(e) => { if (e.key === "Enter") { addTerm(e.currentTarget.value); e.currentTarget.value = ""; } }} />
          </div>
        </section>
        {showPlaylists && (
          <section className="settings">
            <button onClick={saveCurrent}>Save current playlist…</button>
            <button onClick={() => shareLink(state.items)}>Copy share link</button>
            <button
              onClick={() => {
                const t = window.prompt("Paste an AutoVideos playlist link");
                if (t) void importLink(t);
              }}
            >
              Import from link…
            </button>
            <h2>Saved playlists</h2>
            {(state.saved ?? []).length === 0 && <small>None yet.</small>}
            {(state.saved ?? []).map((sp) => (
              <div key={sp.id} className="saved">
                <strong>{sp.name}</strong> <small>{sp.items.length} items</small>
                <div className="actions">
                  <button onClick={() => loadSaved(sp, true)}>Load</button>
                  <button onClick={() => loadSaved(sp, false)}>Add</button>
                  <button onClick={() => shareLink(sp.items, sp.name)}>Link</button>
                  <button
                    aria-label={`Delete ${sp.name}`}
                    onClick={() => window.confirm(`Delete "${sp.name}"?`) && setState((s) => ({ ...s, saved: (s.saved ?? []).filter((x) => x.id !== sp.id) }))}
                  >
                    ✕
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}
        {showSettings && (
          <section className="settings">
            <label>
              Browser login (any site)
              <select value={state.settings.cookieBrowser ?? ""} onChange={(e) => setCookieBrowser(e.target.value)}>
                <option value="">Off</option>
                {["chromium", "chrome", "firefox", "brave", "edge", "opera", "vivaldi"].map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
              </select>
            </label>
            <button
              onClick={() => {
                setNotice("Updating yt-dlp…");
                updateYtdlp().then(setNotice, (e) => setNotice(errText(e)));
              }}
            >
              Update yt-dlp
            </button>
            <button onClick={setPin}>{state.settings.pinHash ? "Change/remove PIN" : "Set PIN"}</button>
          </section>
        )}
        <ol aria-label="Videos in playlist">
          {visible.length === 0 && (
            <li className="emptyrow">
              <b>Your playlist is empty</b>
              Drop a link or file anywhere. Auto-pull starts from the last video you add.
            </li>
          )}
          {visible.map((i) => {
            const adult = i.rating === "adult";
            const isCurrent = i.id === state.currentId;
            const hint = i.error ? errorHint(i.error, { host: hostOf(i.origin), cookieBrowser: state.settings.cookieBrowser }) : undefined;
            return (
              <li
                key={i.id}
                draggable
                className={`${i.status} ${isCurrent ? "current" : ""} ${i.id === dragId ? "dragged" : ""} ${dropAt?.id === i.id ? (dropAt.after ? "drop-after" : "drop-before") : ""}`}
                onClick={() => play(i.id)}
                onMouseEnter={() => {
                  window.clearTimeout(hoverTimer.current);
                  hoverTimer.current = window.setTimeout(() => prefetch(i), 250);
                }}
                onMouseLeave={() => window.clearTimeout(hoverTimer.current)}
                onDragStart={(e) => {
                  e.dataTransfer.setData(ITEM_DRAG_TYPE, i.id);
                  e.dataTransfer.effectAllowed = "move";
                  setDragId(i.id);
                }}
                onDragOver={(e) => {
                  if (!isItemDrag(e.dataTransfer)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const r = e.currentTarget.getBoundingClientRect();
                  const after = e.clientY > r.top + r.height / 2;
                  setDropAt((d) => (d?.id === i.id && d.after === after ? d : { id: i.id, after }));
                }}
                onDrop={(e) => {
                  if (!isItemDrag(e.dataTransfer)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const id = e.dataTransfer.getData(ITEM_DRAG_TYPE);
                  const after = dropAt?.id === i.id ? dropAt.after : false;
                  setState((s) => ({ ...s, items: moveItem(s.items, id, i.id, after) }));
                  setDragId(undefined);
                  setDropAt(undefined);
                }}
                onDragEnd={() => {
                  setDragId(undefined);
                  setDropAt(undefined);
                }}
              >
                <span className="grip" aria-hidden="true">⋮⋮</span>
                <div className={`thumb ${adult ? "blur" : ""}`}>
                  {i.thumb && <img src={i.thumb} alt="" draggable={false} />}
                  {adult && <RestrictedTag />}
                  {isCurrent && src && !loading && <span className="eq" aria-hidden="true"><i /><i /><i /></span>}
                </div>
                <div className="info">
                  <div className="title">{i.title}</div>
                  <div className="why">
                    <span>{providerName(i.provider) ?? hostOf(i.origin)}</span>
                    {i.why && <><span aria-hidden="true">·</span><span>because of <b>{i.why}</b></span></>}
                    {i.id === seedId && <span className="seed">next seed</span>}
                    {loading?.id === i.id ? <span>loading…</span> : (i.status === "played" || i.status === "skipped") && <span>{i.status}</span>}
                  </div>
                  {i.error && <div className="err">{i.error}</div>}
                  {hint && <div className="hint">{hint}</div>}
                  {i.error && i.kind === "page" && (
                    <div className="actions" onClick={(e) => e.stopPropagation()}>
                      {["auth", "noformats"].includes(classifyError(i.error)) && (
                        <button onClick={() => openExternal(i.origin).catch((e) => setNotice(errText(e)))}>Log in…</button>
                      )}
                      <button onClick={() => retry(i.id)}>Retry</button>
                    </div>
                  )}
                </div>
                <span className="dur">{fmtDur(i.duration)}</span>
                <button className="ghost x" aria-label={`Remove ${i.title}`} onClick={(e) => { e.stopPropagation(); setState((s) => ({ ...s, items: s.items.filter((x) => x.id !== i.id) })); }}>✕</button>
              </li>
            );
          })}
        </ol>
        {hidden > 0 && <p className="hint">{hidden} adult item{hidden > 1 ? "s" : ""} hidden.</p>}
        <div className="pull">
          <div className="pulltop">
            <b>Auto-pull</b>
            <span className={`pill ${state.settings.autoPull ? "on" : ""}`}>{state.settings.autoPull ? "On" : "Off"}</span>
            <span className="spacer" />
            <button className="primary" disabled={pullBusy || searching} onClick={() => pull()}>{pullBusy ? "Searching…" : "Pull more now"}</button>
          </div>
          {pinnedSeed || seedItem ? (
            <p>
              When the list runs out, it searches
              {pinnedSeed && <> {sourceNames(pinnedSeed.pool)} for your pinned terms ({(state.settings.pinnedTerms ?? []).join(", ")})</>}
              {pinnedSeed && seedItem && ", then"}
              {seedItem && <> {sourceNames(seedPool)} for videos like <b>“{seedItem.title}”</b></>}.
            </p>
          ) : (
            <p className="dim">
              {!state.settings.adultEnabled && state.providers.some((p) => p.enabled && p.adult)
                ? "Adult content is off, so adult items are hidden and auto-pull has no seed. Turn it on above, or add a video from another source."
                : "Add a video with a real title, or pin a search term, and auto-pull will start from it."}
            </p>
          )}
          {(pinnedSeed ? pinnedSeed.pool.length === 0 : seedItem && seedPool.length === 0) && <div className="notice-warn" role="alert">{noProviders(state.providers, state.settings)}</div>}
          {lastPull && (
            <div className="res" aria-live="polite">
              {lastPull.map((r) => (
                <span key={r.name} className="pill"><span className={`dot ${r.n ? "" : "warn"}`} />{r.name}: {r.n ? `${r.n} found` : "nothing new"}</span>
              ))}
            </div>
          )}
        </div>
      </aside>
      {dragging && <div className="overlay">Drop to add to playlist</div>}
    </div>
  );
}
