import type { Env } from "../env.ts";
import { getAdminSettings } from "./admin.ts";
import { edgeGet, edgePut } from "./edge-cache.ts";
import { normalizeTitleForMatch } from "./resolve.ts";
import { tmdbApiKey } from "./search.ts";

const TMDB_BASE = "https://api.themoviedb.org/3";
const INDEX_CACHE_TTL = 3600;
const SERIES_INFO_CACHE_TTL = 3600;
const TMDB_META_CACHE_TTL = 7 * 24 * 3600;

export interface CompactXtreamMovie {
  id: number;
  name: string;
  norm: string;
  ls: number;
  yr?: string;
  ext: string;
  tmdb?: string;
}

export interface CompactXtreamSeries {
  id: number;
  name: string;
  norm: string;
  ls: number;
  yr?: string;
  tmdb?: string;
}

export interface XtreamVodQuality {
  quality: string;
  directVideoUrl: string;
}

export interface XtreamVodServerGroup {
  name: string;
  qualities: XtreamVodQuality[];
}

export interface TmdbBasicMeta {
  titles: string[];
  year?: string;
}

const NON_PREF_PREFIX_RE = /^(?:FR|DE|ES|IT|NL|PL|PT|RU|TR|RO|HU|GR|SE|NO|DK|FI|MULTI|VF|VOSTFR)$/i;
const PREF_PREFIX_RE = /^(?:AR|ARB|EN|ENG|US|UK|ARABIC|ENGLISH|4K|FHD|HD|UHD|SD|TOP)$/i;

/** Strip common IPTV channel prefixes (e.g. "AR|", "FR|", "[EN]") and score language preference. */
export function stripXtreamPrefix(raw: string): { clean: string; langScore: number } {
  let s = String(raw || "").trim();
  let langScore = 10;

  for (let i = 0; i < 3; i++) {
    const bracket = s.match(/^\[([A-Za-z0-9\s\-+]{1,14})\]\s*(.+)$/);
    if (bracket) {
      const tag = bracket[1].trim();
      if (NON_PREF_PREFIX_RE.test(tag)) langScore = 0;
      else if (PREF_PREFIX_RE.test(tag)) langScore = Math.max(langScore, 10);
      s = bracket[2].trim();
      continue;
    }
    const pipe = s.match(/^([A-Za-z0-9\s\-+]{1,14})\s*\|\s*(.+)$/);
    if (pipe) {
      const tag = pipe[1].trim();
      if (NON_PREF_PREFIX_RE.test(tag)) langScore = 0;
      else if (PREF_PREFIX_RE.test(tag)) langScore = Math.max(langScore, 10);
      s = pipe[2].trim();
      continue;
    }
    const dash = s.match(/^(AR|EN|FR|DE|ES|IT|NL|PL|PT|RU|TR)\s*[-:]\s*(.+)$/i);
    if (dash) {
      const tag = dash[1].trim();
      if (NON_PREF_PREFIX_RE.test(tag)) langScore = 0;
      s = dash[2].trim();
      continue;
    }
    break;
  }

  return { clean: s, langScore };
}

function extractYear(raw: string): string | undefined {
  const m = String(raw || "").match(/\b(19\d{2}|20\d{2})\b/);
  return m ? m[1] : undefined;
}

function normalizedTitleSet(titles: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of titles) {
    const n = normalizeTitleForMatch(t);
    if (n && n.length >= 2) out.add(n);
  }
  return out;
}

/** Match movies in compact Xtream index by tmdb_id first, then normalized title + year, preferring AR/EN/MP4. */
export function matchXtreamMovies(
  index: CompactXtreamMovie[],
  tmdbId: number,
  titles: string[],
  year?: string,
  creds?: { host: string; user: string; pass: string },
): XtreamVodQuality[] {
  const normSet = normalizedTitleSet(titles);
  const tmdbStr = String(tmdbId);

  interface Ranked {
    item: CompactXtreamMovie;
    score: number;
  }
  const hits: Ranked[] = [];

  for (const item of index) {
    const tmdbMatch = item.tmdb === tmdbStr;
    const titleMatch = item.norm.length >= 2 && normSet.has(item.norm);
    if (!tmdbMatch && !titleMatch) continue;
    if (!tmdbMatch && year && item.yr && item.yr !== year) continue;

    let score = (tmdbMatch ? 1000 : 500) + item.ls * 20;
    if (year && item.yr === year) score += 50;
    if (item.ext === "mp4") score += 10;
    if (/\b(?:4k|2160p|uhd)\b/i.test(item.name)) score += 6;
    else if (/\b(?:1080p|fhd)\b/i.test(item.name)) score += 4;
    else if (/\b(?:720p|hd)\b/i.test(item.name)) score += 2;

    hits.push({ item, score });
  }

  hits.sort((a, b) => b.score - a.score);

  const out: XtreamVodQuality[] = [];
  const seenIds = new Set<number>();
  const h = creds?.host || "http://xtream";
  const u = creds?.user || "u";
  const p = creds?.pass || "p";

  for (const { item } of hits) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    const label =
      /\b(?:4k|2160p|uhd)\b/i.test(item.name)
        ? "4K UHD"
        : /\b(?:1080p|fhd)\b/i.test(item.name)
          ? "1080p FHD"
          : item.ls === 0
            ? "HD (مدبلج)"
            : "HD";
    out.push({
      quality: out.length > 0 && label === "HD" ? `HD (${out.length + 1})` : label,
      directVideoUrl: `${h}/movie/${encodeURIComponent(u)}/${encodeURIComponent(p)}/${item.id}.${item.ext}`,
    });
    if (out.length >= 3) break;
  }

  return out;
}

/** Extract exact episode `{ id, ext }` from Xtream `get_series_info` response. */
export function pickXtreamSeriesEpisode(
  seriesInfo: unknown,
  season: number,
  episode: number,
): { id: string; ext: string } | null {
  if (!seriesInfo || typeof seriesInfo !== "object") return null;
  const epsObj = (seriesInfo as { episodes?: Record<string, unknown[]> }).episodes;
  if (!epsObj || typeof epsObj !== "object") return null;
  const list = epsObj[String(season)] || epsObj[Number(season).toString()];
  if (!Array.isArray(list)) return null;

  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const ep = raw as Record<string, unknown>;
    if (Number(ep.episode_num) === episode) {
      const id = String(ep.id || "").trim();
      if (!id) continue;
      const extRaw = String(ep.container_extension || "mp4").trim().toLowerCase();
      const ext = /^[a-z0-9]{2,5}$/.test(extRaw) ? extRaw : "mp4";
      return { id, ext };
    }
  }
  return null;
}

export async function fetchTmdbBasicMeta(
  env: Env,
  type: "movie" | "tv",
  id: number,
): Promise<TmdbBasicMeta> {
  const cacheKey = `tmdbmeta:v1:${type}:${id}`;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as TmdbBasicMeta;
      if (parsed && Array.isArray(parsed.titles)) return parsed;
    }
  } catch {}

  const key = tmdbApiKey(env);
  if (!key) return { titles: [] };
  const titles = new Set<string>();
  let year: string | undefined;

  try {
    const [enRes, arRes] = await Promise.all([
      fetch(`${TMDB_BASE}/${type}/${id}?api_key=${encodeURIComponent(key)}&language=en-US`, {
        signal: AbortSignal.timeout(5000),
      }),
      fetch(`${TMDB_BASE}/${type}/${id}?api_key=${encodeURIComponent(key)}&language=ar`, {
        signal: AbortSignal.timeout(5000),
      }).catch(() => null),
    ]);

    if (enRes.ok) {
      const d = (await enRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (d) {
        if (typeof d.title === "string" && d.title) titles.add(d.title);
        if (typeof d.original_title === "string" && d.original_title) titles.add(d.original_title);
        if (typeof d.name === "string" && d.name) titles.add(d.name);
        if (typeof d.original_name === "string" && d.original_name) titles.add(d.original_name);
        const dt = String(d.release_date || d.first_air_date || "");
        if (/^\d{4}/.test(dt)) year = dt.slice(0, 4);
      }
    }
    if (arRes && arRes.ok) {
      const d = (await arRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (d) {
        if (typeof d.title === "string" && d.title) titles.add(d.title);
        if (typeof d.name === "string" && d.name) titles.add(d.name);
      }
    }
  } catch {}

  const meta: TmdbBasicMeta = { titles: [...titles], ...(year ? { year } : {}) };
  if (meta.titles.length > 0) {
    await edgePut(cacheKey, JSON.stringify(meta), TMDB_META_CACHE_TTL, env.CACHE).catch(() => {});
  }
  return meta;
}

async function getXtreamCreds(env: Env): Promise<{ host: string; user: string; pass: string } | null> {
  const adminCfg = await getAdminSettings(env);
  const host = (adminCfg.xtreamHost || env.XTREAM_HOST || "").trim().replace(/\/+$/, "");
  const user = (adminCfg.xtreamUser || env.XTREAM_USER || "").trim();
  const pass = (adminCfg.xtreamPass || env.XTREAM_PASS || "").trim();
  if (!host || !user || !pass || !/^https?:\/\//i.test(host)) return null;
  return { host, user, pass };
}

async function getMovieIndex(env: Env, creds: { host: string; user: string; pass: string }): Promise<CompactXtreamMovie[]> {
  const cacheKey = `xtream:vodidx:v1:${creds.host}`;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as CompactXtreamMovie[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}

  const apiUrl = `${creds.host}/player_api.php?username=${encodeURIComponent(creds.user)}&password=${encodeURIComponent(creds.pass)}&action=get_vod_streams`;
  const res = await fetch(apiUrl, { signal: AbortSignal.timeout(9000) });
  if (!res.ok) return [];
  const raw = (await res.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(raw)) return [];

  const compact: CompactXtreamMovie[] = [];
  for (const it of raw) {
    if (!it || typeof it !== "object") continue;
    const id = Number(it.stream_id);
    const name = String(it.name || "").trim();
    if (!Number.isInteger(id) || id <= 0 || !name) continue;
    const { clean, langScore } = stripXtreamPrefix(name);
    const norm = normalizeTitleForMatch(clean);
    if (!norm) continue;
    const extRaw = String(it.container_extension || "mp4").trim().toLowerCase();
    const ext = /^[a-z0-9]{2,5}$/.test(extRaw) ? extRaw : "mp4";
    const tmdb = String(it.tmdb_id || "").trim();
    const yr = extractYear(clean);
    compact.push({
      id,
      name: name.slice(0, 80),
      norm,
      ls: langScore,
      ...(yr ? { yr } : {}),
      ext,
      ...(/^\d+$/.test(tmdb) ? { tmdb } : {}),
    });
  }

  await edgePut(cacheKey, JSON.stringify(compact), INDEX_CACHE_TTL, env.CACHE).catch(() => {});
  return compact;
}

async function getSeriesIndex(env: Env, creds: { host: string; user: string; pass: string }): Promise<CompactXtreamSeries[]> {
  const cacheKey = `xtream:seridx:v1:${creds.host}`;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as CompactXtreamSeries[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}

  const apiUrl = `${creds.host}/player_api.php?username=${encodeURIComponent(creds.user)}&password=${encodeURIComponent(creds.pass)}&action=get_series`;
  const res = await fetch(apiUrl, { signal: AbortSignal.timeout(9000) });
  if (!res.ok) return [];
  const raw = (await res.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(raw)) return [];

  const compact: CompactXtreamSeries[] = [];
  for (const it of raw) {
    if (!it || typeof it !== "object") continue;
    const id = Number(it.series_id);
    const name = String(it.name || "").trim();
    if (!Number.isInteger(id) || id <= 0 || !name) continue;
    const { clean, langScore } = stripXtreamPrefix(name);
    const norm = normalizeTitleForMatch(clean);
    if (!norm) continue;
    const tmdb = String(it.tmdb_id || "").trim();
    const dt = String(it.releaseDate || "");
    const yr = /^\d{4}/.test(dt) ? dt.slice(0, 4) : extractYear(clean);
    compact.push({
      id,
      name: name.slice(0, 80),
      norm,
      ls: langScore,
      ...(yr ? { yr } : {}),
      ...(/^\d+$/.test(tmdb) ? { tmdb } : {}),
    });
  }

  await edgePut(cacheKey, JSON.stringify(compact), INDEX_CACHE_TTL, env.CACHE).catch(() => {});
  return compact;
}

/** Resolve direct MP4/MKV streams for a movie or episode from the admin-configured Xtream server. */
export async function resolveXtreamVodStreams(
  env: Env,
  type: "movie" | "tv",
  tmdbId: number,
  titles: string[],
  year?: string,
  season = 1,
  episode = 1,
): Promise<XtreamVodServerGroup[]> {
  try {
    const creds = await getXtreamCreds(env);
    if (!creds) return [];

    if (type === "movie") {
      const index = await getMovieIndex(env, creds);
      if (!index.length) return [];
      const qualities = matchXtreamMovies(index, tmdbId, titles, year, creds);
      if (!qualities.length) return [];
      return [{ name: "سيرفر خاص (Xtream)", qualities }];
    }

    const sIndex = await getSeriesIndex(env, creds);
    if (!sIndex.length) return [];
    const normSet = normalizedTitleSet(titles);
    const tmdbStr = String(tmdbId);

    const candidates = sIndex
      .filter((s) => s.tmdb === tmdbStr || (s.norm.length >= 2 && normSet.has(s.norm)))
      .sort((a, b) => {
        const aScore = (a.tmdb === tmdbStr ? 1000 : 500) + a.ls * 20 + (year && a.yr === year ? 50 : 0);
        const bScore = (b.tmdb === tmdbStr ? 1000 : 500) + b.ls * 20 + (year && b.yr === year ? 50 : 0);
        return bScore - aScore;
      })
      .slice(0, 3);

    const collected: Array<{ directVideoUrl: string; ext: string; ls: number }> = [];
    for (const cand of candidates) {
      const infoKey = `xtream:serinfo:v1:${creds.host}:${cand.id}`;
      let infoObj: unknown = null;
      try {
        const cached = await edgeGet(infoKey, env.CACHE);
        if (cached) infoObj = JSON.parse(cached);
      } catch {}

      if (!infoObj) {
        const infoUrl = `${creds.host}/player_api.php?username=${encodeURIComponent(creds.user)}&password=${encodeURIComponent(creds.pass)}&action=get_series_info&series_id=${cand.id}`;
        const res = await fetch(infoUrl, { signal: AbortSignal.timeout(7000) });
        if (res.ok) {
          infoObj = await res.json().catch(() => null);
          if (infoObj) {
            await edgePut(infoKey, JSON.stringify(infoObj), SERIES_INFO_CACHE_TTL, env.CACHE).catch(() => {});
          }
        }
      }

      const ep = pickXtreamSeriesEpisode(infoObj, season, episode);
      if (ep) {
        collected.push({
          directVideoUrl: `${creds.host}/series/${encodeURIComponent(creds.user)}/${encodeURIComponent(creds.pass)}/${ep.id}.${ep.ext}`,
          ext: ep.ext,
          ls: cand.ls,
        });
      }
    }

    if (!collected.length) return [];
    collected.sort((a, b) => (b.ls - a.ls) || ((b.ext === "mp4" ? 1 : 0) - (a.ext === "mp4" ? 1 : 0)));
    const qualities: XtreamVodQuality[] = collected.map((q, idx) => ({
      quality: q.ls === 0 ? "HD (مدبلج)" : idx > 0 ? `HD (${idx + 1})` : "HD",
      directVideoUrl: q.directVideoUrl,
    }));
    return [{ name: "سيرفر خاص (Xtream)", qualities }];
  } catch {
    return [];
  }
}
