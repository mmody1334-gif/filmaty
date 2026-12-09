// Browsing for /api/browse: TMDB discover behind the Worker (the old
// frontend called TMDB discover directly from the browser, so the
// marvel/netflix tabs were just text searches). Responses are cached on
// the edge (Cache API) for 10 minutes, same pattern as /api/home.

import type { Env } from "../env.ts";
import { TMDB_BASE, tmdbApiKey } from "./search.ts";
import { attachEnTitles } from "./en-titles.ts";
import { edgeGet, edgePut } from "./edge-cache.ts";
import { fetchCatalogPage } from "./catalog-page.ts";

export const BROWSE_LANGS = ["ar", "en", "hi", "tr", "ko", "es", "fr", "ja"] as const;
export type BrowseLang = (typeof BROWSE_LANGS)[number];

export const BROWSE_COLLECTIONS = [
  "marvel",
  "netflix",
  "shahid",
  "watchit",
  "yango",
  "osn",
  "showtime",
  "starzplay",
  "tod",
  "disney",
  "prime",
  "apple",
  "hbo",
  "paramount",
  "hulu",
  "peacock",
  "crunchyroll",
  "dc",
] as const;
export type BrowseCollection = (typeof BROWSE_COLLECTIONS)[number];

const COLLECTION_WATCH_PROVIDERS: Record<string, { id: string; region: string }> = {
  netflix: { id: "8", region: "US" },
  shahid: { id: "1715", region: "EG" },
  osn: { id: "629", region: "EG" },
  starzplay: { id: "630", region: "EG" },
  tod: { id: "1750", region: "EG" },
  disney: { id: "337", region: "US" },
  prime: { id: "9", region: "US" },
  apple: { id: "350", region: "US" },
  hbo: { id: "1899", region: "US" },
  paramount: { id: "531|2303", region: "US" },
  hulu: { id: "15", region: "US" },
  peacock: { id: "386", region: "US" },
  crunchyroll: { id: "283", region: "US" },
};

export const BROWSE_GENRES = [
  "28", "12", "16", "35", "80", "99", "18", "10751", "14", "36",
  "27", "10402", "9648", "10749", "878", "53", "10752", "37",
  "10759", "10765",
] as const;
export type BrowseGenre = (typeof BROWSE_GENRES)[number];

export const BROWSE_SORTS = ["popular", "top_rated", "newest"] as const;
export type BrowseSort = (typeof BROWSE_SORTS)[number];

export interface BrowseParams {
  type: "movie" | "tv";
  // Optional: when omitted the discover is global (no language filter).
  // The tabs and top-rated browse globally; only the drawer language
  // items pass a lang.
  lang?: BrowseLang;
  // Optional 2-letter origin country code (e.g. "US" for American
  // English content) -> TMDB with_origin_country.
  origin?: string;
  sort: BrowseSort;
  page: number;
  collection?: BrowseCollection;
  // Optional TMDB genre id (from BROWSE_GENRES allowlist).
  genre?: BrowseGenre;
  // Optional release year filter (primary_release_year / first_air_date_year).
  year?: number;
  // Optional minimum TMDB vote average (e.g. 6.5, 7.5, 8.0) and maximum runtime (minutes).
  minRating?: number;
  maxRuntime?: number;
  // Optional TMDB company ids (comma-separated) for brand discovery
  // ("429" = DC Comics, "2" = Disney, "3" = Pixar). Used by the search
  // engine's brand layer; mutually exclusive with `collection`.
  companies?: string;
}

export interface BrowseOutcome {
  results: any[];
  total_pages: number;
  unavailable?: true;
}

const BROWSE_CACHE_TTL = 10 * 60; // 10 minutes

function browseCacheKey(p: BrowseParams): string {
  const scope = p.collection || p.companies || p.lang || "all";
  const origin = p.origin ? `:origin:${p.origin}` : "";
  const genre = p.genre ? `:g:${p.genre}` : "";
  const year = p.year ? `:y:${p.year}` : "";
  const minR = p.minRating ? `:r:${p.minRating}` : "";
  const maxRt = p.maxRuntime ? `:rt:${p.maxRuntime}` : "";
  return `browse4:${p.type}:${scope}:${p.sort}:${p.page}${origin}${genre}${year}${minR}${maxRt}`;
}

function browseUrl(env: Env, p: BrowseParams, language = "ar"): string {
  const u = new URL(`${TMDB_BASE}/discover/${p.type}`);
  u.searchParams.set("api_key", tmdbApiKey(env));
  u.searchParams.set("language", language);
  u.searchParams.set("include_adult", "false");
  u.searchParams.set("page", String(p.page));
  if (p.collection === "marvel") {
    u.searchParams.set("with_companies", "420");
  } else if (p.collection === "dc") {
    u.searchParams.set("with_companies", "429|9993|128064");
  } else if (p.collection === "watchit") {
    if (p.type === "tv") u.searchParams.set("with_networks", "4786");
    else u.searchParams.set("with_companies", "137350|136598|127387|258445");
  } else if (p.collection === "yango") {
    if (p.type === "tv") {
      u.searchParams.set("with_networks", "7736");
    } else {
      u.searchParams.set("with_original_language", "ar");
      u.searchParams.set("with_origin_country", "EG");
    }
  } else if (p.collection === "showtime") {
    if (p.type === "tv") u.searchParams.set("with_networks", "67");
    else u.searchParams.set("with_companies", "148935|4343");
  } else if (p.collection && COLLECTION_WATCH_PROVIDERS[p.collection]) {
    const wp = COLLECTION_WATCH_PROVIDERS[p.collection];
    u.searchParams.set("with_watch_providers", wp.id);
    u.searchParams.set("watch_region", wp.region);
  } else if (p.companies) {
    u.searchParams.set("with_companies", p.companies);
  } else if (p.lang) {
    u.searchParams.set("with_original_language", p.lang);
  }
  if (p.origin) {
    u.searchParams.set("with_origin_country", p.origin);
  }
  if (p.genre) {
    u.searchParams.set("with_genres", p.genre);
  }
  if (p.year) {
    u.searchParams.set(
      p.type === "tv" ? "first_air_date_year" : "primary_release_year",
      String(p.year),
    );
  }
  if (p.minRating && p.minRating > 0) {
    u.searchParams.set("vote_average.gte", String(p.minRating));
  }
  if (p.maxRuntime && p.maxRuntime > 0) {
    u.searchParams.set("with_runtime.lte", String(p.maxRuntime));
  }
  if (p.sort === "top_rated") {
    u.searchParams.set("sort_by", "vote_average.desc");
    u.searchParams.set("vote_count.gte", "300");
  } else if (p.sort === "newest") {
    const today = new Date().toISOString().slice(0, 10);
    if (p.type === "tv") {
      u.searchParams.set("sort_by", "first_air_date.desc");
      u.searchParams.set("first_air_date.lte", today);
    } else {
      u.searchParams.set("sort_by", "primary_release_date.desc");
      u.searchParams.set("primary_release_date.lte", today);
    }
    u.searchParams.set("vote_count.gte", "20");
  } else {
    u.searchParams.set("sort_by", "popularity.desc");
    if (p.minRating && p.minRating > 0) {
      u.searchParams.set("vote_count.gte", "50");
    }
  }
  return u.toString();
}

export async function browseTitles(env: Env, p: BrowseParams): Promise<BrowseOutcome> {
  const key = browseCacheKey(p);
  try {
    const cached = await edgeGet(key, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as BrowseOutcome;
      // Older versions cached [] even after transport failures. Never let
      // an unverified legacy empty block a retry after recovery.
      if (parsed && Array.isArray(parsed.results) && parsed.results.length > 0) return parsed;
    }
  } catch {
    /* fall through to a live fetch */
  }

  const [ar, en] = await Promise.all([
    fetchCatalogPage(browseUrl(env, p)),
    fetchCatalogPage(browseUrl(env, p, "en-US")),
  ]);
  // Both queries are the same page/scope in different display languages.
  // Prefer the Arabic representation but do not discard English-only IDs.
  const seen = new Set<number>();
  const rows = [...(ar?.results ?? []), ...(en?.results ?? [])]
    .filter((r) => {
      if (!Number.isSafeInteger(r?.id) || r.id <= 0 || seen.has(r.id)) return false;
      seen.add(r.id);
      return true;
    })
    .map((r) => ({ ...r, media_type: p.type }));
  if (!rows.length && (!ar || !en)) {
    return { results: [], total_pages: 0, unavailable: true };
  }
  const outcome: BrowseOutcome = {
    results: attachEnTitles(rows, en?.results ?? [], p.type),
    total_pages: Math.max(ar?.total_pages ?? 0, en?.total_pages ?? 0),
  };
  // An outage of either language may conceal content or translations.
  // Serve remaining records now, but let the next request recover.
  if (ar && en && outcome.results.length > 0) {
    try {
      await edgePut(key, JSON.stringify(outcome), BROWSE_CACHE_TTL, env.CACHE);
    } catch {
      /* ignore */
    }
  }
  return outcome;
}
