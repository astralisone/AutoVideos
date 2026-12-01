export type Rating = "sfw" | "adult";
export type Status = "queued" | "playing" | "played" | "skipped" | "error";

export interface Item {
  id: string;
  title: string;
  /** Original path (local), page URL, or direct media URL. */
  origin: string;
  kind: "local" | "direct" | "page" | "blob";
  /** Blob URL for files dropped without a filesystem path (session only). */
  blobUrl?: string;
  thumb?: string;
  duration?: number;
  tags: string[];
  rating: Rating;
  status: Status;
  error?: string;
  /** True when added by the auto-pull engine rather than the user. */
  auto?: boolean;
  provider?: string;
}

export interface Provider {
  id: string;
  name: string;
  /** "ytsearch": yt-dlp's built-in search. "template": {q} URL that yt-dlp can list.
   *  "scrape": {q} search page whose video links match `pattern` (works for sites yt-dlp can't search). */
  kind: "ytsearch" | "template" | "scrape";
  template?: string;
  /** Regex matching video-page hrefs on the listing page (scrape providers). */
  pattern?: string;
  adult: boolean;
  enabled: boolean;
}

export interface Settings {
  adultEnabled: boolean;
  /** SHA-256 hex of the optional PIN guarding adult mode. */
  pinHash?: string;
  autoPull: boolean;
  pullBatch: number;
  /** Browser whose logged-in session yt-dlp may use (any site). Off when unset. */
  cookieBrowser?: string;
}

/** A named snapshot of the playlist (local files included; they stay on this machine). */
export interface SavedPlaylist {
  id: string;
  name: string;
  savedAt: number;
  items: Item[];
}

export interface AppState {
  items: Item[];
  saved?: SavedPlaylist[];
  currentId?: string;
  providers: Provider[];
  settings: Settings;
}

/** Result of yt-dlp resolution (Rust `Resolved`). */
export interface Resolved {
  title: string;
  stream_url: string;
  thumbnail?: string;
  duration?: number;
  tags: string[];
  age_limit?: number;
  webpage_url: string;
}

export interface YtdlpHealth {
  version: string;
  age_days: number | null;
  impersonation: boolean;
}

/** Search hit from a provider (Rust `Candidate`). */
export interface Candidate {
  url: string;
  title: string;
  thumbnail?: string;
  duration?: number;
  tags: string[];
  provider: string;
  adult: boolean;
}

export interface Discovered {
  candidates: Candidate[];
  warnings: string[];
}
