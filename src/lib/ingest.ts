export type Dropped =
  | { kind: "local"; value: string }
  | { kind: "direct"; value: string }
  | { kind: "page"; value: string };

export const DIRECT_MEDIA = /\.(mp4|webm|mkv|mov|m4v|ogv|m3u8)(\?|#|$)/i;

interface DropSource {
  getData(type: string): string;
  files?: ArrayLike<File>;
}

function classify(raw: string): Dropped | null {
  const v = raw.trim();
  if (!v || v.startsWith("#")) return null;
  if (v.startsWith("file://")) {
    return { kind: "local", value: decodeURIComponent(new URL(v).pathname) };
  }
  if (/^https?:\/\//i.test(v)) {
    return { kind: DIRECT_MEDIA.test(v) ? "direct" : "page", value: v };
  }
  if (v.startsWith("/")) return { kind: "local", value: v };
  return null;
}

function fromHtml(html: string): Dropped[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out: Dropped[] = [];
  // A dragged <video> element: prefer its concrete sources.
  doc.querySelectorAll("video, video source").forEach((el) => {
    const src = el.getAttribute("src");
    const d = src && classify(src);
    if (d) out.push(d.kind === "page" ? { kind: "direct", value: d.value } : d);
  });
  // Dragged links / thumbnails fall back to their page URL.
  if (out.length === 0) {
    doc.querySelectorAll("a[href]").forEach((el) => {
      const d = classify(el.getAttribute("href") ?? "");
      if (d) out.push(d);
    });
  }
  return out;
}

/** Extract every playable reference from a drop. Files without a path are returned separately. */
export function parseDrop(dt: DropSource): { items: Dropped[]; blobs: File[] } {
  const found: Dropped[] = [];
  for (const line of dt.getData("text/uri-list").split(/\r?\n/)) {
    const d = classify(line);
    if (d) found.push(d);
  }
  const html = dt.getData("text/html");
  if (html) found.push(...fromHtml(html));
  if (found.length === 0) {
    for (const line of dt.getData("text/plain").split(/\r?\n/)) {
      const d = classify(line);
      if (d) found.push(d);
    }
  }
  const seen = new Set<string>();
  const items = found.filter((d) => !seen.has(d.value) && seen.add(d.value));
  // Files the OS handed over as File objects only (no uri-list entry) become blob URLs.
  const have = new Set(items.filter((i) => i.kind === "local").map((i) => i.value.split("/").pop()));
  const blobs = Array.from(dt.files ?? []).filter(
    (f) => f.type.startsWith("video/") && !have.has(f.name),
  );
  return { items, blobs };
}

export function titleFromOrigin(origin: string): string {
  const last = origin.split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? origin;
  return decodeURIComponent(last).replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[._-]+/g, " ");
}
