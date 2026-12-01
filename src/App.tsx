import { useCallback, useEffect, useRef, useState } from "react";
import { checkYtdlp, discover, fileSrc, loadState, openExternal, resolveUrl, saveState } from "./lib/api";
import { Player } from "./Player";
import { classifyError, errorHint, healthWarning, hostOf } from "./lib/hints";
import { parseDrop, titleFromOrigin, type Dropped } from "./lib/ingest";
import { ITEM_DRAG_TYPE, isItemDrag, moveItem } from "./lib/reorder";
import { seedQueries, sha256 } from "./lib/smart";
import { BUILTIN_PROVIDERS, DEFAULT_SETTINGS, isAdultItem, mergeProviders } from "./lib/providers";
import { decodeShare, encodeShare, isShareLink } from "./lib/share";
import type { AppState, Item, SavedPlaylist } from "./lib/types";

const DEFAULT_STATE: AppState = {
  items: [],
  providers: BUILTIN_PROVIDERS,
  settings: DEFAULT_SETTINGS,
};

/** Same video regardless of tracking tokens in the query string. */
const urlKey = (u: string) => u.split(/[?#]/)[0].replace(/^https?:\/\/(www\.)?/, "");

const STREAM_TTL_MS = 8 * 60_000;
const uid = () => crypto.randomUUID();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App() {
  const [state, setState] = useState<AppState>(DEFAULT_STATE);
  const [loaded, setLoaded] = useState(false);
  const [src, setSrc] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const [dragId, setDragId] = useState<string>();
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean }>();
  const [showSettings, setShowSettings] = useState(false);
  const [showPlaylists, setShowPlaylists] = useState(false);
  const [loading, setLoading] = useState<{ id: string; title: string; step: "resolving" | "buffering" }>();
  const hoverTimer = useRef<number>();
  const pulling = useRef(false);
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
            providers: mergeProviders(s.providers),
            settings: { ...DEFAULT_SETTINGS, ...s.settings },
          }),
      )
      .catch((e) => setNotice(`Load failed: ${errText(e)}`))
      .finally(() => setLoaded(true));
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
    const active = providers.filter((p) => p.enabled && (settings.adultEnabled || !p.adult));
    if (active.length === 0) {
      setNotice("Auto-pull: no enabled providers.");
      return 0;
    }
    // Seed from the last video in the list with a good title; fall back to earlier ones if nothing new turns up.
    const seeds = seedQueries(items.filter((i) => settings.adultEnabled || !isAdultItem(i, providers)));
    if (seeds.length === 0) {
      setNotice("Auto-pull needs a video with a real title in the list to learn from.");
      return 0;
    }
    pulling.current = true;
    const known = new Set(items.map((i) => urlKey(i.origin)));
    try {
      const problems: string[] = [];
      for (const seed of seeds) {
        // Never cross the streams: adult seeds search adult providers only, everything else the rest.
        const seedAdult = isAdultItem(seed.item, providers);
        const pool = active.filter((p) => p.adult === seedAdult);
        if (pool.length === 0) {
          problems.push(`no enabled ${seedAdult ? "adult" : "non-adult"} providers for "${seed.item.title}"`);
          continue;
        }
        for (const query of seed.queries) {
          setNotice(`Searching "${query}" (from "${seed.item.title}")…`);
          const { candidates, warnings } = await discover(query, pool, settings.pullBatch, settings.cookieBrowser);
          problems.push(...warnings);
          const fresh: Item[] = candidates
            .filter((h) => !known.has(urlKey(h.url)) && (settings.adultEnabled || !h.adult))
            .map((h) => ({
              id: uid(),
              title: h.title,
              origin: h.url,
              kind: "page" as const,
              thumb: h.thumbnail,
              duration: h.duration,
              tags: h.tags,
              rating: h.adult ? ("adult" as const) : ("sfw" as const),
              status: "queued" as const,
              auto: true,
              provider: h.provider,
            }));
          if (fresh.length) {
            setState((s) => ({ ...s, items: [...s.items, ...fresh] }));
            setNotice(
              `Auto-queued ${fresh.length} like "${seed.item.title}" (searched "${query}").${problems.length ? ` Skipped: ${[...new Set(problems)].join("; ")}` : ""}`,
            );
            return fresh.length;
          }
        }
      }
      setNotice(`No new results like "${seeds[0].item.title}". ${[...new Set(problems)].join("; ")}`.trim());
      return 0;
    } catch (e) {
      setNotice(`Auto-pull failed: ${errText(e)}`);
      return 0;
    } finally {
      pulling.current = false;
    }
  }, []);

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

  return (
    <div
      className={`app ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        if (isItemDrag(e.dataTransfer)) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
      onDrop={onDrop}
    >
      <main className="stage">
        <div className="viewport">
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
              <div className="spinner" />
              <div className="ltitle">{loading.title}</div>
              <small>{loading.step === "resolving" ? "Finding the video…" : "Buffering…"}</small>
            </div>
          )}
        </div>
        <div className="bar">
          <strong>{current?.title ?? "Nothing playing"}</strong>
          {current && <button onClick={() => advance(current.id, "skipped")}>Skip ⏭</button>}
          <button onClick={() => pull()}>Pull more</button>
        </div>
        {health && <div className="warn">{health}</div>}
        {notice && <div className="notice" onClick={() => setNotice(undefined)}>{notice}</div>}
      </main>

      <aside className="side">
        <header>
          <h1>Playlist</h1>
          <span>
            <button title="Save & share" onClick={() => setShowPlaylists((v) => !v)}>💾</button>{" "}
            <button title="Settings" onClick={() => setShowSettings((v) => !v)}>⚙</button>
          </span>
        </header>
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
            <label><input type="checkbox" checked={state.settings.autoPull} onChange={(e) => setState((s) => ({ ...s, settings: { ...s.settings, autoPull: e.target.checked } }))} /> Auto-pull when playlist ends</label>
            <label><input type="checkbox" checked={state.settings.adultEnabled} onChange={toggleAdult} /> Adult content (18+)</label>
            <label>
              Browser login (any site)
              <select value={state.settings.cookieBrowser ?? ""} onChange={(e) => setCookieBrowser(e.target.value)}>
                <option value="">Off</option>
                {["chromium", "chrome", "firefox", "brave", "edge", "opera", "vivaldi"].map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
              </select>
            </label>
            <button onClick={setPin}>{state.settings.pinHash ? "Change/remove PIN" : "Set PIN"}</button>
            <h2>Providers</h2>
            {state.providers.map((p) => (
              <label key={p.id}>
                <input type="checkbox" checked={p.enabled} onChange={(e) => setState((s) => ({ ...s, providers: s.providers.map((x) => (x.id === p.id ? { ...x, enabled: e.target.checked } : x)) }))} />
                {p.name} {p.adult && <em>adult</em>}
              </label>
            ))}
            <button onClick={addProvider}>+ Add provider</button>
          </section>
        )}
        <ol>
          {visible.map((i) => (
            <li
              key={i.id}
              draggable
              className={`${i.status} ${i.id === state.currentId ? "current" : ""} ${i.id === dragId ? "dragged" : ""} ${dropAt?.id === i.id ? (dropAt.after ? "drop-after" : "drop-before") : ""}`}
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
              {i.thumb ? <img src={i.thumb} alt="" draggable={false} /> : <div className="thumb" />}
              <div>
                <div className="title">{i.title}</div>
                <small>
                  {loading?.id === i.id ? "loading…" : i.status}{i.auto ? " · auto" : ""}{i.rating === "adult" ? " · 18+" : ""}
                </small>
                {i.error && <div className="err">{i.error}</div>}
                {i.error && errorHint(i.error, { host: hostOf(i.origin), cookieBrowser: state.settings.cookieBrowser }) && (
                  <div className="hint">{errorHint(i.error, { host: hostOf(i.origin), cookieBrowser: state.settings.cookieBrowser })}</div>
                )}
                {i.error && i.kind === "page" && (
                  <div className="actions" onClick={(e) => e.stopPropagation()}>
                    {["auth", "noformats"].includes(classifyError(i.error)) && (
                      <button onClick={() => openExternal(i.origin).catch((e) => setNotice(errText(e)))}>Log in…</button>
                    )}
                    <button onClick={() => retry(i.id)}>Retry</button>
                  </div>
                )}
              </div>
              <button onClick={(e) => { e.stopPropagation(); setState((s) => ({ ...s, items: s.items.filter((x) => x.id !== i.id) })); }}>✕</button>
            </li>
          ))}
        </ol>
        {hidden > 0 && <p className="hint">{hidden} adult item{hidden > 1 ? "s" : ""} hidden.</p>}
      </aside>
      {dragging && <div className="overlay">Drop to add to playlist</div>}
    </div>
  );
}
