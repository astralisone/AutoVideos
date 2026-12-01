import type { Item, Provider, Settings } from "./types";

/** Providers shipped with the app. Merged into saved state by id so new ones appear after updates. */
export const BUILTIN_PROVIDERS: Provider[] = [
  { id: "youtube", name: "YouTube", kind: "ytsearch", adult: false, enabled: true },
  {
    id: "xnxx",
    name: "XNXX",
    kind: "scrape",
    template: "https://www.xnxx.com/search/{q}",
    pattern: "/video-[a-z0-9]+/",
    adult: true,
    enabled: true,
  },
  {
    id: "tranny-one",
    name: "tranny.one",
    kind: "scrape",
    template: "https://www.tranny.one/search/{q}/",
    pattern: "/view/\\d+/",
    adult: true,
    enabled: true,
  },
];

export const DEFAULT_SETTINGS: Settings = { adultEnabled: false, autoPull: true, pullBatch: 5 };

export function mergeProviders(saved: Provider[] | undefined): Provider[] {
  const have = new Set((saved ?? []).map((p) => p.id));
  return [...(saved ?? []), ...BUILTIN_PROVIDERS.filter((p) => !have.has(p.id))];
}

const rootHost = (u: string): string | undefined => {
  try {
    return new URL(u.replace("{q}", "x")).hostname.split(".").slice(-2).join(".");
  } catch {
    return undefined;
  }
};

/** Adult if rated so, pulled from an adult provider, or hosted on a site an adult provider searches. */
export function isAdultItem(item: Item, providers: Provider[]): boolean {
  if (item.rating === "adult") return true;
  const adult = providers.filter((p) => p.adult);
  if (item.provider && adult.some((p) => p.id === item.provider)) return true;
  const host = rootHost(item.origin);
  return !!host && adult.some((p) => p.template && rootHost(p.template) === host);
}
