import { isAdultItem } from "./providers";
import { seedQueries, termQueries } from "./smart";
import type { Item, Provider, Settings } from "./types";

/** Label of the seed made from the user's pinned terms. */
export const PINNED_LABEL = "your search terms";

export interface PullSeed {
  label: string;
  /** The seed video; absent for the pinned-terms seed. */
  item?: Item;
  queries: string[];
  pool: Provider[];
  adult?: boolean;
}

/**
 * What auto-pull will search, in order: pinned terms first (any active source), then the last
 * good-titled videos. An adult seed searches adult providers only, everything else the rest.
 * pull() and the sidebar both read this so the UI describes exactly what will run.
 */
export function planSeeds(items: Item[], providers: Provider[], settings: Settings): { active: Provider[]; seeds: PullSeed[] } {
  const active = providers.filter((p) => p.enabled && (settings.adultEnabled || !p.adult));
  const seeds: PullSeed[] = [];
  const pinned = settings.pinnedTerms ?? [];
  if (pinned.length) seeds.push({ label: PINNED_LABEL, queries: termQueries(pinned), pool: active });
  for (const sd of seedQueries(items.filter((i) => settings.adultEnabled || !isAdultItem(i, providers)))) {
    const adult = isAdultItem(sd.item, providers);
    seeds.push({ label: sd.item.title, item: sd.item, queries: sd.queries, pool: active.filter((p) => p.adult === adult), adult });
  }
  return { active, seeds };
}

/** Per-source count of new items. Items carry the provider id, so match on id and report the name. */
export function countByProvider(fresh: Item[], pool: Provider[]): { name: string; n: number }[] {
  return pool.map((p) => ({ name: p.name, n: fresh.filter((f) => f.provider === p.id).length }));
}
