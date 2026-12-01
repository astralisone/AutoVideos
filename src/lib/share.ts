import { DIRECT_MEDIA } from "./ingest";
import { isAdultItem } from "./providers";
import type { Item, Provider } from "./types";

export const SHARE_PREFIX = "autovideos://p/";
const MAX_ITEMS = 500;
const MAX_URL = 2000;
const MAX_TITLE = 200;

/** One shared video: [title, url, adult 0|1]. Only what a recipient can use: no local paths, no thumbnails. */
type WireItem = [string, string, 0 | 1];
interface Wire {
  v: 1;
  n?: string;
  i: WireItem[];
}

export interface SharedPlaylist {
  name?: string;
  items: Item[];
  /** Local files / blobs that were left out because other people can't open them. */
  skipped: number;
}

const isHttp = (u: string): boolean => {
  try {
    const p = new URL(u).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
};

const toB64 = (b: Uint8Array): string => {
  let s = "";
  b.forEach((x) => (s += String.fromCharCode(x)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64 = (t: string): Uint8Array => {
  const s = atob(t.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

async function pipe(bytes: Uint8Array, stream: { writable: WritableStream; readable: ReadableStream }) {
  const w = stream.writable.getWriter();
  void w.write(bytes as unknown as BufferSource);
  void w.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

export const isShareLink = (text: string): boolean => text.trim().startsWith(SHARE_PREFIX);

/** Build a self-contained link: the playlist travels inside it, no server involved. */
export async function encodeShare(items: Item[], providers: Provider[], name?: string): Promise<{ link: string; shared: number; skipped: number }> {
  const usable = items.filter((i) => (i.kind === "page" || i.kind === "direct") && isHttp(i.origin));
  const wire: Wire = {
    v: 1,
    n: name?.slice(0, MAX_TITLE),
    i: usable.slice(0, MAX_ITEMS).map((i) => [i.title.slice(0, MAX_TITLE), i.origin, isAdultItem(i, providers) ? 1 : 0]),
  };
  const raw = new TextEncoder().encode(JSON.stringify(wire));
  const link =
    typeof CompressionStream !== "undefined"
      ? SHARE_PREFIX + "1" + toB64(await pipe(raw, new CompressionStream("deflate-raw")))
      : SHARE_PREFIX + "0" + toB64(raw);
  return { link, shared: wire.i.length, skipped: items.length - wire.i.length };
}

/** Parse a link. Its content is untrusted: every field is validated and http(s)-only. */
export async function decodeShare(link: string): Promise<SharedPlaylist> {
  const text = link.trim();
  if (!isShareLink(text)) throw new Error("Not an AutoVideos playlist link");
  const body = text.slice(SHARE_PREFIX.length);
  const ver = body[0];
  let raw: Uint8Array;
  try {
    const bytes = fromB64(body.slice(1));
    if (ver === "0") raw = bytes;
    else if (ver === "1") {
      if (typeof DecompressionStream === "undefined") throw new Error("this webview cannot decompress shared links");
      raw = await pipe(bytes, new DecompressionStream("deflate-raw"));
    } else throw new Error(`unknown link version "${ver}"`);
  } catch (e) {
    throw new Error(`Playlist link is damaged or incomplete: ${e instanceof Error ? e.message : String(e)}`);
  }
  let wire: Wire;
  try {
    wire = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new Error("Playlist link is damaged: content is not valid data");
  }
  if (wire?.v !== 1 || !Array.isArray(wire.i)) throw new Error("Playlist link has an unsupported format");
  const items: Item[] = [];
  let skipped = 0;
  for (const row of wire.i.slice(0, MAX_ITEMS)) {
    const [title, url, adult] = Array.isArray(row) ? row : [];
    if (typeof title !== "string" || typeof url !== "string" || url.length > MAX_URL || !isHttp(url)) {
      skipped++;
      continue;
    }
    items.push({
      id: crypto.randomUUID(),
      title: title.slice(0, MAX_TITLE) || url,
      origin: url,
      kind: DIRECT_MEDIA.test(url) ? "direct" : "page",
      tags: [],
      rating: adult === 1 ? "adult" : "sfw",
      status: "queued",
    });
  }
  if (items.length === 0) throw new Error("Playlist link contains no playable items");
  return { name: typeof wire.n === "string" ? wire.n.slice(0, MAX_TITLE) : undefined, items, skipped };
}
