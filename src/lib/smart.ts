import type { Item } from "./types";

const STOP = new Set(
  "the a an and or of to in on at for with from by is are was be this that it its video videos full hd 4k 1080p 720p mp4 official new part ep episode vs porn xxx sex".split(" "),
);

/** Drop a trailing " - Site.tld" suffix; ids and bare numbers carry no signal. */
const cleanTitle = (t: string) => t.replace(/\s[-–|]\s*[\w-]+\.\w{2,4}\s*$/i, "");

/** Meaningful words of a title, in order, deduplicated. */
export function titleWords(title: string): string[] {
  const words = cleanTitle(title)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
  return [...new Set(words)];
}

/** A "good" title has at least two meaningful words (rules out ids like "2 3088258"). */
export const hasGoodTitle = (i: Item): boolean => titleWords(i.title).length >= 2;

/** Search queries for one seed item, most specific first, ending with a single term. */
export function queriesFor(i: Item): string[] {
  const terms = [...titleWords(i.title), ...i.tags.map((t) => t.toLowerCase())];
  const uniq = [...new Set(terms)];
  const tiers = [5, 3, 2, 1].map((n) => uniq.slice(0, n).join(" "));
  return [...new Set(tiers)].filter(Boolean);
}

/** Queries for user-pinned terms: all together first, then each on its own so one dud term can't block the rest. */
export function termQueries(terms: string[]): string[] {
  const uniq = [...new Set(terms.map((t) => t.trim().toLowerCase()).filter(Boolean))];
  return [...new Set([uniq.slice(0, 5).join(" "), ...uniq])].filter(Boolean);
}

export interface Seed {
  item: Item;
  queries: string[];
}

/**
 * Seeds for auto-pull: the last videos in the list that have a good title, newest first.
 * Skipped and failed items are not taste signals, so they are never seeds.
 */
export function seedQueries(items: Item[], maxSeeds = 3): Seed[] {
  const seeds: Seed[] = [];
  for (let k = items.length - 1; k >= 0 && seeds.length < maxSeeds; k--) {
    const item = items[k];
    if (item.status === "skipped" || item.status === "error" || !hasGoodTitle(item)) continue;
    seeds.push({ item, queries: queriesFor(item) });
  }
  return seeds;
}

export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
