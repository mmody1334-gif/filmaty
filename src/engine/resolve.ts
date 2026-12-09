import type { Env } from "../env.ts";
import { parseList } from "../env.ts";
import { edgeGet, edgePut } from "./edge-cache.ts";
import { normalizeArabic, parseSeasonEpisode, parseYear } from "./normalize.ts";
import { AkwamProvider } from "../providers/akwam.ts";
import { findProvider, searchAllProviders } from "../providers/index.ts";
import type { Candidate, MediaKind, Provider, ResolvedStream } from "../providers/types.ts";

const TMDB_BASE = "https://api.themoviedb.org/3";

export function isDirectMediaUrl(url?: string): boolean {
  if (!url) return false;
  return (
    url.includes("downet.net") ||
    url.includes("okprimeone.site") ||
    /\.(mp4|mkv|webm|avi)(\?|$)/i.test(url)
  );
}

// A direct link is time-bound when its host puts an expiry in the URL:
// Laroza's okprimeone links are signed and expire after 2h (e=7200),
// and Akwam's downet links carry a fixed expiry timestamp in the path
// (/download/<expiry>/<hash>/<file>, ~24h from creation — verified live
// 2026-11-19: two resolves 8 min apart returned the same 1795176189
// timestamp). A cached resolve can therefore hold a link scraped near
// the end of its life, so time-bound links must cache short (see
// SIGNED_LINK_CACHE_TTL below).
export function isTimeBoundDirectUrl(url?: string): boolean {
  if (!url) return false;
  return url.includes("okprimeone.site") || url.includes("downet.net");
}

const RESOLVER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Per-request only: never persist a network failure as "no sources". */
export interface ResolveAttempt { transient: boolean }
const retryableStatus = (status: number) => status !== 404 && status !== 410;

function mediaSignature(b: Uint8Array): boolean {
  // ISO-BMFF (MP4), EBML (MKV/WebM), or RIFF AVI header.
  const at = (i: number, s: string) => s.split("").every((c, j) => b[i+j] === c.charCodeAt(0));
  return at(4, "ftyp") || (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    || (at(0, "RIFF") && at(8, "AVI "));
}

// Reject success-status ad/error/image pages. For ambiguous downloads inspect
// a bounded prefix; never buffer an entire video if the server ignores Range.
export async function validateDirectUrl(url: string, attempt?: ResolveAttempt): Promise<boolean> {
  const cancel = new AbortController(), timer = setTimeout(() => cancel.abort(), 4500);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await fetch(url, { method: "GET", headers: {Range:"bytes=0-31", "User-Agent":RESOLVER_UA}, redirect:"follow", signal:cancel.signal });
    reader = res.body?.getReader();
    if (res.status !== 200 && res.status !== 206) {
      if (attempt && retryableStatus(res.status)) attempt.transient = true;
      return false;
    }
    if (!reader || res.headers.get("content-length") === "0") return false;
    const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const video = mime.startsWith("video/");
    if (!video && mime !== "" && mime !== "application/octet-stream" && mime !== "application/mp4") return false;
    const prefix = new Uint8Array(32);
    let read = 0;
    while (read < prefix.length) {
      const {done, value} = await reader.read();
      if (done) break;
      const n = Math.min(value.length, prefix.length - read);
      prefix.set(value.subarray(0,n),read); read += n;
      if (read >= 12) break;
    }
    const bytes = prefix.subarray(0, read);
    if (mediaSignature(bytes)) return true;
    // Some CDNs mark their HTML error page or placeholder image as video.
    if (/^\s*(?:<|\{|\[)/.test(new TextDecoder().decode(bytes)) ||
        (bytes[0] === 0x89 && bytes[1] === 0x50) || (bytes[0] === 0xff && bytes[1] === 0xd8) ||
        String.fromCharCode(...bytes.subarray(0, 4)).startsWith("GIF8") ||
        String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return false;
    return video && bytes.length > 0;
  } catch {
    if (attempt) attempt.transient = true;
    return false;
  } finally {
    clearTimeout(timer);
    cancel.abort();
    if (reader) void reader.cancel().catch(() => {});
  }
}

// -----------------------------------------------------------------------------
// Strict title matching
// -----------------------------------------------------------------------------
// Provider search results are loose: Akwam returns "Dexter: Resurrection"
// for a "Dexter" query, and taking results[0] then resolved the WRONG show
// (dexter.resurrection.s02e01.mp4 for a Dexter S1E1 request). Normalise both
// sides (lowercase, remove release/episode metadata and punctuation) and
// only accept an exact match — or the requested title followed by nothing
// but season/episode metadata ("Dexter Season 2"). A subtitle after the
// title ("Resurrection", "New Blood") is a different show and is rejected.
//
// Season metadata must be stripped BEFORE comparing, in both forms
// providers actually use: digits ("الموسم 1", "Season 2") AND Arabic
// ordinal words ("الموسم الاول", "الموسم الثاني"). Akwam titles carry
// both at once — "Dexter الموسم الاول (الموسم 1)" — so the strip runs
// globally. Without the word form, the real Dexter S1 candidate was
// rejected and the resolver returned null live (2026-11-16).
const SEASON_WORD =
  "(?:الموسم|موسم|جزء|season|series|part)\\s+(?:\\d{1,2}|الحادي عشر|الثاني عشر|الاولي|الثانيه|الثالثه|الرابعه|الخامسه|السادسه|السابعه|الثامنه|التاسعه|العاشره|الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)";

export function normalizeTitleForMatch(raw: string, kind: MediaKind = "series"): string {
  // Only remove release/episode metadata, never discard a parenthesized
  // subtitle or movie installment ("Part 1" versus "Part 2").
  const text = normalizeArabic(raw);
  return (kind === "series" ? text.replace(new RegExp(SEASON_WORD, "g"), " ").replace(/(?:الحلقه|حلقه|episode)\s+\d+/g," ") : text)
    .replace(/[()[\]]/g, " ")
    .replace(/&/g, " and ")
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/\bs\d{1,2}\s*e\d{1,3}\b/gi, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^the\s+/, "");
}

const SEASON_ONLY_SUFFIX =
  /^(season|series|part|الموسم|موسم|جزء)\s*\d+$/i;

export function titlesMatch(candidateTitle: string, requestedTitle: string, kind: MediaKind = "series"): boolean {
  const cand = normalizeTitleForMatch(candidateTitle, kind);
  const req = normalizeTitleForMatch(requestedTitle, kind);
  if (!cand || !req) return false;
  if (cand === req) return true;
  if (cand.startsWith(req + " ")) {
    const rest = cand.slice(req.length).trim();
    // Only season/episode metadata may follow the title.
    return kind === "series" && SEASON_ONLY_SUFFIX.test(rest);
  }
  return false;
}

export async function resolveBestDirectStream(
  provider: Provider,
  targetUrl: string,
  title: string,
  kind: MediaKind,
  seasonNum?: number,
  episodeNum?: number,
): Promise<ResolvedStream> {
  const streams = await resolveAllDirectStreams(
    provider,
    targetUrl,
    title,
    kind,
    seasonNum,
    episodeNum,
  );
  if (streams.length > 0) return streams[0];
  throw new Error(
    "تعذر التحقق من رابط الفيديو المباشر — قد يكون المصدر غير متاح حالياً.",
  );
}

// Validate every stream in a list in parallel, keeping usable ones in order.
async function validateStreams(streams: ResolvedStream[], attempt?: ResolveAttempt): Promise<ResolvedStream[]> {
  const checks = await Promise.all(
    streams.map(async (s) =>
      s && isDirectMediaUrl(s.directVideoUrl) && (await validateDirectUrl(s.directVideoUrl, attempt))
        ? s
        : null,
    ),
  );
  return checks.filter((s): s is ResolvedStream => s !== null);
}

// All validated direct streams for one watch URL: every quality the
// provider offers (Akwam watch pages list 480p/720p/1080p), best first;
// a single stream otherwise. Empty when nothing is usable.
async function tryAllFromWatch(provider: Provider, targetUrl: string, attempt?: ResolveAttempt): Promise<ResolvedStream[]> {
  try {
    const streams = provider.resolveStreams
      ? await provider.resolveStreams(targetUrl)
      : provider.resolveStream
        ? [await provider.resolveStream(targetUrl)]
        : [];
    return await validateStreams(streams, attempt);
  } catch {
    if (attempt) attempt.transient = true;
    return [];
  }
}

// Same three steps as resolveBestDirectStream, but collecting every
// validated variant instead of stopping at the first one. The first
// stream returned is the same one resolveBestDirectStream returns.
export async function resolveAllDirectStreams(
  provider: Provider,
  targetUrl: string,
  title: string,
  kind: MediaKind,
  seasonNum?: number,
  episodeNum?: number,
  allowAkwamFallback = true,
): Promise<ResolvedStream[]> {
  // 1. Try provider's own resolver (only validated direct URLs count).
  const usable = (streams: ResolvedStream[]) => streams.filter(s =>
    !fileConflicts(s.directVideoUrl, kind, [title], undefined, seasonNum, episodeNum));
  const first = usable(await tryAllFromWatch(provider, targetUrl));
  if (first.length > 0) return first;

  // 2. Direct lookup on Akwam to obtain real direct .mp4 CDN URLs.
  // Only candidates whose title strictly matches the requested title are
  // considered, and for series the matched show must actually contain the
  // requested season/episode — no falling back to season/episode [0].
  if (allowAkwamFallback) {
    try {
      const akwam = new AkwamProvider();
      const cleanQ = title.trim();
      const results = await akwam.search(cleanQ, kind);
      const matched = results.filter((c) => c.kind === kind && titlesMatch(c.title, cleanQ, kind));
      for (const cand of matched) {
        const details = await akwam.getDetails(cand);
        if (details.kind !== kind || !titlesMatch(identityTitle(details.title), cleanQ, kind)) continue;
        try {
          if (kind === "movie" && details.sources.length > 0) {
            for (const src of details.sources.slice(0,4)) {
              const found = usable(await tryAllFromWatch(akwam, src.url));
              if (found.length > 0) return found;
            }
          }
          if (kind === "series" && details.seasons.length > 0) {
            const s = details.seasons.find((sg) => sg.season === (seasonNum || 1));
            if (!s) continue;
            const ep = s.episodes.find((e) => e.episode === (episodeNum || 1));
            if (!ep) continue;
            const epSources = await akwam.getEpisodeSources(ep);
            for (const src of epSources.slice(0,4)) {
              const found = usable(await tryAllFromWatch(akwam, src.url));
              if (found.length > 0) return found;
            }
          }
        } catch {
          /* this candidate failed: try the next matched one */
          continue;
        }
      }
    } catch {
      /* ignore and continue */
    }
  }

  return []; // Do not scrape an unrelated, unverified iframe as a final fallback.
}

// -----------------------------------------------------------------------------
// TMDB helpers
// -----------------------------------------------------------------------------

export interface TmdbTitle {
  /** Display title (title / name). */
  title: string;
  /** Original-language title, best for matching against providers. */
  originalTitle: string;
  year?: number;
  /** Series only: year of the last aired episode (same-title shows overlap otherwise, e.g. The Office UK vs US). */
  lastYear?: number;
}

export async function fetchTmdbDetails(
  env: Env,
  type: "movie" | "tv",
  tmdbId: number,
  language: string,
  appendToResponse?: string,
  attempt?: ResolveAttempt,
): Promise<any | null> {
  const key = env.TMDB_KEY;
  if (!key) { if (attempt) attempt.transient = true; return null; }
  const path = type === "tv" ? "tv" : "movie";
  try {
    const res = await fetch(
      `${TMDB_BASE}/${path}/${tmdbId}?api_key=${key}&language=${language}${appendToResponse ? `&append_to_response=${appendToResponse}` : ""}`,
      { signal: AbortSignal.timeout(10000) },
    );
    if (!res.ok) { if (attempt && retryableStatus(res.status)) attempt.transient = true; return null; }
    const data = await res.json() as any;
    if (!data || (data.id != null && Number(data.id) !== tmdbId) || !tmdbTitleOf(data, type)) {
      if (attempt) attempt.transient = true;
      return null;
    }
    return data;
  } catch {
    if (attempt) attempt.transient = true;
    return null;
  }
}

export function tmdbTitleOf(data: any, type: "movie" | "tv"): TmdbTitle | null {
  if (!data) return null;
  const title =
    type === "tv" ? data.name || data.original_name : data.title || data.original_title;
  const originalTitle =
    type === "tv" ? data.original_name || data.name : data.original_title || data.title;
  if (!title && !originalTitle) return null;
  const date = data.release_date || data.first_air_date || "";
  const year = date ? Number(String(date).slice(0, 4)) || undefined : undefined;
  const lastDate = type === "tv" ? data.last_air_date || "" : "";
  const lastYear = lastDate ? Number(String(lastDate).slice(0, 4)) || undefined : undefined;
  return { title: title || originalTitle, originalTitle: originalTitle || title, year, ...(lastYear ? { lastYear } : {}) };
}

// Same-title series ("The Office" UK 2001-2003 vs US 2005-2013): a provider
// entry whose year falls outside the show's TMDB run (1 year of slack) is a
// different show.
export function seriesYearConflicts(
  candYear: number | undefined,
  firstYear: number | undefined,
  lastYear: number | undefined,
): boolean {
  if (!candYear || !firstYear) return false;
  if (candYear < firstYear - 1) return true;
  if (lastYear && candYear > lastYear + 1) return true;
  return false;
}

// -----------------------------------------------------------------------------
// resolveByTmdb: TMDB id -> direct mp4 stream (shared by /api/resolve and bot)
// -----------------------------------------------------------------------------

export interface ResolvedDirect {
  directVideoUrl: string;
  title: string;
  quality?: string;
}

// The web, bot and downloads must use the same identity checks and cache.
export async function resolveByTmdb(
  env: Env, type: "movie" | "tv", tmdbId: number, season?: number, episode?: number,
): Promise<ResolvedDirect | null> {
  const result = await resolveServersByTmdb(env, type, tmdbId, season, episode);
  const best = result?.servers[0]?.qualities[0];
  return result && best ? { title: result.title, directVideoUrl: best.directVideoUrl, quality: best.quality } : null;
}

// Shared preamble for both resolve paths (single best stream for the
// bot, all servers/qualities for /api/resolve): TMDB title (English
// first) + provider search + strict title filter + Arabic fallback.
// Identical behaviour on both paths — do not diverge them.
// Strict title filter against every known name of the work (original,
// English display, Arabic display). A candidate matches when its title
// is one of the known names, or one known name followed only by
// season/episode metadata or by another known name (providers often
// list a show as "Arabic title + English title", e.g. "حب متنكر Love
// in Disguise"). Anything else — "Dexter: Resurrection" for "Dexter" —
// is still rejected: the remainder is neither metadata nor a known name.
/**
 * Reverse-prefix check: the provider lists the title WITHOUT the subtitle
 * TMDB carries ("ولاد رزق 3 2024" for TMDB's "ولاد رزق 3: القاضية").
 * True only when the candidate is a strict prefix of the known title AND
 * their part-number digits agree, so "ولاد رزق" (part 1) never matches a
 * part-3 request. Callers must add identity proof on top: movies gate on
 * the release year, series confirm the full title on the provider page —
 * "Dexter" for a "Dexter: Resurrection" request must stay rejected.
 */
export function prefixTitleDigitsOk(candidateTitle: string, knownTitle: string, kind: MediaKind = "movie"): boolean {
  const cand = normalizeTitleForMatch(candidateTitle,kind);
  const req = normalizeTitleForMatch(knownTitle,kind);
  if (!cand || !req || !req.startsWith(cand + " ")) return false;
  const digits = (s: string) => (s.match(/\d+/g) ?? []).join(",");
  const part = (s: string) => s.match(/(?:\b(?:part|chapter|episode)\s+|(?:ال)?جزء\s+)\S+/g)?.join(",") ?? "";
  return digits(cand) === digits(req) && (kind !== "movie" || part(cand) === part(req));
}

// Series prefix candidates carry no reliable year, so the full known title
// (subtitle included) must appear on the provider's own page.
async function providerPageContainsTitle(url: string, knownTitle: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": RESOLVER_UA },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return false;
    const html = await res.text();
    // Related-title cards and sidebar links are not identity evidence.
    const heading = (html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) ?? html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i))?.[1];
    if (!heading) return false;
    const label = heading.replace(/<[^>]+>/g, " ").split(/\s+\|\s+/)[0];
    return matchesKnownTitles(identityTitle(label), [knownTitle], "series");
  } catch {
    return false;
  }
}

// Same-title remakes ("Resident Evil" 2002 vs 2026): a provider entry or
// file that names a different release year is a different film. Returns
// true only when the text carries a year and none is within 1 of the
// requested year.
export function yearConflicts(text: string, year: number | undefined): boolean {
  if (!year) return false;
  const found = (text.match(/(?<![0-9])(19\d{2}|20\d{2})(?![0-9])/g) ?? []).map(Number);
  if (found.length === 0) return false;
  return !found.some((y) => Math.abs(y - year) <= 1);
}

export function matchesKnownTitles(candidateTitle: string, knownTitles: string[], kind: MediaKind = "series"): boolean {
  const cand = normalizeTitleForMatch(candidateTitle, kind);
  if (!cand) return false;
  const known = [...new Set(knownTitles.map(t => normalizeTitleForMatch(t,kind)).filter(Boolean))];
  if (known.includes(cand)) return true;
  for (const k of known) {
    if (!cand.startsWith(k + " ")) continue;
    const rest = cand.slice(k.length).trim();
    if (kind === "series" && SEASON_ONLY_SUFFIX.test(rest)) return true;
    if (known.includes(rest)) return true;
    for (const k2 of known) {
      if (kind === "series" && k2 !== k && rest.startsWith(k2 + " ") && SEASON_ONLY_SUFFIX.test(rest.slice(k2.length).trim())) {
        return true;
      }
    }
  }
  return false;
}

// Lazy candidate rounds: each nextRound() runs ONE query title's
// provider search and returns its strict-matched candidates (or null
// when the query titles are exhausted). Rounds are lazy because a
// matched candidate is not a resolvable one — e.g. for "حب متنكر" the
// English round matches Akwam's "Love in Disguise" copy (whose file
// may be dead) while the working Laroza copy only appears in the
// Arabic round. Stopping at the first round with any match would
// declare the title unresolvable without ever trying the later round.
// The resolver drives the rounds and stops as soon as one resolves.
async function fetchResolveCandidateRounds(
  env: Env,
  type: "movie" | "tv",
  tmdbId: number,
  attempt: ResolveAttempt,
): Promise<{
  enTitle: TmdbTitle;
  knownTitles: string[];
  kind: MediaKind;
  nextRound: () => Promise<Candidate[] | null>;
} | null> {
  const kind: MediaKind = type === "tv" ? "series" : "movie";
  const disabled = parseList(env.PROVIDERS_DISABLED);

  // English title first: providers match English titles more reliably.
  const enData = await fetchTmdbDetails(env, type, tmdbId, "en-US", undefined, attempt);
  const enTitle = tmdbTitleOf(enData, type);
  if (!enTitle) return null;
  // Arabic display title, fetched up front (one extra TMDB call): the
  // strict filter needs all known names before the first search round
  // runs — a candidate titled "حب متنكر Love in Disguise" starts with
  // the Arabic name, so the Arabic name must already be in the known
  // set when the English query round runs, or the filter drops it.
  const arData = await fetchTmdbDetails(env, type, tmdbId, "ar", undefined, attempt);
  const arTitle = tmdbTitleOf(arData, type);

  const knownTitles = [
    ...new Set(
      [enTitle.originalTitle, enTitle.title, arTitle?.title, arTitle?.originalTitle].filter(
        Boolean,
      ) as string[],
    ),
  ];
  // Query titles in order: original-language title, then the English
  // and Arabic display titles. For non-Latin originals (e.g. Korean
  // "나의 유죄인간" for "حب متنكر" / "Love in Disguise") providers list
  // the show by its Arabic/English name, so the original title alone
  // matches nothing.
  const queries = [
    ...new Set(
      [enTitle.originalTitle, enTitle.title, arTitle?.title, arTitle?.originalTitle].filter(
        Boolean,
      ) as string[],
    ),
  ];

  let i = 0;
  return {
    enTitle,
    knownTitles,
    kind,
    nextRound: async (): Promise<Candidate[] | null> => {
      while (i < queries.length) {
        const q = queries[i++];
        // Restrict to actual catalogue entries, not constructed search-by-title embeds.
        const found = await searchAllProviders(q, kind, disabled, true, ["akwam", "laroza"], { pages: 2, preserveCopies: true, onUnavailable: () => { attempt.transient = true; } });
        const matched: Candidate[] = [];
        for (const c of found) {
          if (c.kind !== kind) continue;
          if (kind === "movie" && yearConflicts(`${c.title} ${c.year ?? ""}`, enTitle.year)) continue;
          if (kind === "series" && seriesYearConflicts(c.year ?? parseYear(c.title), enTitle.year, enTitle.lastYear)) continue;
          if (matchesKnownTitles(c.title, knownTitles, kind)) {
            matched.push(c);
            continue;
          }
          // Provider dropped the TMDB subtitle ("ولاد رزق 3 2024" for
          // "ولاد رزق 3: القاضية"): accept the short name only with proof.
          const full = knownTitles.find((k) => prefixTitleDigitsOk(c.title, k, kind));
          if (!full) continue;
          if (kind === "movie") {
            const candYear = c.year ?? parseYear(c.title);
            const short = normalizeTitleForMatch(c.title, "movie");
            // Same year alone cannot distinguish two unrelated prefix titles.
            if (/\d|\b(?:part|chapter|episode)\s|(?:ال)?جزء\s/u.test(short) && candYear && candYear === enTitle.year) matched.push(c);
          } else if (await providerPageContainsTitle(c.url, full)) {
            matched.push(c);
          }
        }
        if (matched.length > 0) return matched;
      }
      return null;
    },
  };
}

// -----------------------------------------------------------------------------
// Multi-server / multi-quality resolve (for /api/resolve + bot codes)
// -----------------------------------------------------------------------------

export interface ResolvedQuality {
  quality: string;
  directVideoUrl: string;
  size?: string;
}

export interface ResolvedServer {
  name: string;
  qualities: ResolvedQuality[];
}

export interface ResolvedMulti {
  title: string;
  servers: ResolvedServer[];
}

// Do two quality labels name the same resolution? ("720p HD" vs "720p")
export function qualityMatches(a: string, b: string): boolean {
  const ra = a.match(/(\d{3,4})/)?.[1];
  const rb = b.match(/(\d{3,4})/)?.[1];
  if (ra && rb) return ra === rb;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

const SERVER_CACHE_SUCCESS_TTL = 6 * 3600; // 6 hours
const SERVER_CACHE_FAILURE_TTL = 60; // Short confirmed miss only; no outage caching.

// Provider direct links are time-bound, and a resolve cached longer
// than a link's remaining life keeps serving dead links: the player
// then spins on a URL that can never deliver data (verified live
// 2026-11-17: a 5.7h-old cached VisionQuest link 403s, a fresh link
// from the same page returns 206; 2026-11-19: Interstellar loaded
// ~15 min and never opened on a stale cached link). Laroza's
// okprimeone links are signed and expire after 2h (e=7200 in the
// URL); Akwam's downet links carry a fixed expiry timestamp in the
// path (~24h from creation). Cache resolves that carry such links for
// 1h only, so the link is always served fresh — 1h is also comfortably
// below the 3h life of the worker-signed /stream?t= token minted from
// the cached URL on every /api/resolve request, so a cached resolve
// can never hand the player a dead stream URL. Generic mp4 hosts with
// no expiry in the URL keep the 6h TTL.
const SIGNED_LINK_CACHE_TTL = 1 * 3600; // 1 hour

export function resolveCacheTtl(result: ResolvedMulti): number {
  const hasTimeBoundLinks = result.servers.some((s) =>
    s.qualities.some((q) => isTimeBoundDirectUrl(q.directVideoUrl)),
  );
  return hasTimeBoundLinks ? SIGNED_LINK_CACHE_TTL : SERVER_CACHE_SUCCESS_TTL;
}

// Like resolveByTmdb, but returns every validated quality of the first
// working source (native server) instead of only the best stream. The
// API only exposes validated native sources. Callers must honor an empty list.
export async function resolveServersByTmdb(
  env: Env, type: "movie" | "tv", tmdbId: number, season?: number, episode?: number,
  attempt: ResolveAttempt = { transient: false },
): Promise<ResolvedMulti | null> {
  // Previous entries may contain a wrong work or an outage stored as a miss.
  const cacheKey = `srv14:${type}:${tmdbId}:${season || 0}:${episode || 0}`;

  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as { ok: boolean } & ResolvedMulti;
      if (parsed && parsed.ok) {
        return {
          title: parsed.title,
          servers: parsed.servers,
        };
      }
      if (parsed && parsed.ok === false) return null;
    }
  } catch {
    /* cache read failure: fall through to live resolve */
  }

  const result = await resolveServersByTmdbUncached(env, type, tmdbId, season, episode, attempt);

  try {
    if (result) {
      await edgePut(
        cacheKey,
        JSON.stringify({ ok: true, ...result }),
        resolveCacheTtl(result),
        env.CACHE,
      );
    } else if (!attempt.transient) {
      await edgePut(cacheKey, JSON.stringify({ ok: false }), SERVER_CACHE_FAILURE_TTL, env.CACHE);
    }
  } catch {
    /* cache write failure: ignore */
  }

  return result;
}

const MAX_DIRECT_SERVERS = 2;

async function resolveServersByTmdbUncached(
  env: Env,
  type: "movie" | "tv",
  tmdbId: number,
  season: number | undefined,
  episode: number | undefined,
  attempt: ResolveAttempt,
): Promise<ResolvedMulti | null> {
  const found = await fetchResolveCandidateRounds(env, type, tmdbId, attempt);
  if (!found) return null;
  const { enTitle, knownTitles, kind, nextRound } = found;
  // The same copy can surface in two rounds (e.g. Laroza's in both the
  // English and the Arabic round) - try each URL once.
  const tried = new Set<string>();
  const servers: ResolvedServer[] = [];
  const usedSites = new Set<string>();
  const seenDirectUrls = new Set<string>();

  let round: Candidate[] | null;
  while ((round = await nextRound())) {
    while (servers.length < MAX_DIRECT_SERVERS) {
      const batch: Candidate[] = [];
      const batchSites = new Set<string>();
      for (const candidate of round) {
        if (tried.has(candidate.url) || usedSites.has(candidate.site) || batchSites.has(candidate.site)) {
          continue;
        }
        // Same declared season/episode guard: never resolve from a page that declares a different season or episode.
        if (type === "tv") {
          const declared = parseSeasonEpisode(candidate.title);
          if (season !== undefined && declared.season !== undefined && declared.season !== season) continue;
          if (episode !== undefined && declared.episode !== undefined && declared.episode !== episode) continue;
        }
        tried.add(candidate.url);
        batchSites.add(candidate.site);
        batch.push(candidate);
        if (batch.length >= MAX_DIRECT_SERVERS - servers.length) break;
      }
      if (batch.length === 0) break;

      const resolvedBatch = await Promise.all(
        batch.map(async (candidate) => {
          const provider = findProvider(candidate.site);
          if (!provider) return null;
          try {
            const details = await provider.getDetails(candidate, () => { attempt.transient = true; });
            if (details.kind !== kind || !details.title) return null;
            if (kind === "movie" && yearConflicts(`${details.title} ${details.year ?? ""}`, enTitle.year)) return null;
            if (kind === "series" && seriesYearConflicts(details.year, enTitle.year, enTitle.lastYear)) return null;
            if (!matchesKnownTitles(identityTitle(details.title), [...knownTitles, candidate.title], kind)) return null;
            const pageEp = parseSeasonEpisode(details.title);
            if (type === "tv" && ((pageEp.season != null && pageEp.season !== (season || 1)) || (pageEp.episode != null && pageEp.episode !== (episode || 1)))) return null;
            const targets = await sourceTargets(provider, details, type, season, episode, attempt);
            for (const target of targets) {
              const streams = (await tryAllFromWatch(provider, target, attempt)).filter(stream =>
                !fileConflicts(stream.directVideoUrl, kind, [...knownTitles,candidate.title], enTitle.year, season, episode));
              if (streams.length) return { candidate, provider, streams };
            }
            return null;
          } catch {
            attempt.transient = true;
            return null;
          }
        }),
      );

      for (const item of resolvedBatch) {
        if (!item || servers.length >= MAX_DIRECT_SERVERS) continue;
        const { candidate, provider, streams } = item;
        const uniqueStreams = streams.filter(
          (s) =>
            !seenDirectUrls.has(s.directVideoUrl),
        );
        if (uniqueStreams.length > 0) {
          usedSites.add(candidate.site);
          for (const s of uniqueStreams) seenDirectUrls.add(s.directVideoUrl);
          servers.push({
            name: provider.label || "مباشر",
            qualities: uniqueStreams.map((s) => ({
              quality: s.quality,
              directVideoUrl: s.directVideoUrl,
              size: s.size,
            })),
          });
        }
      }
    }
    if (servers.length > 0) {
      return {
        title: enTitle.title,
        servers,
      };
    }
  }

  return null;
}

// Remove presentation labels, not words that could identify a different work.
function identityTitle(title: string): string {
  return title.replace(/^\s*(?:فيلم|مسلسل|مشاهدة|مشاهده)\s+/gu, "").replace(/\s+(?:مترجم[هة]?|كامل[هة]?|اون لاين)\s*$/gu,"");
}

function fileConflicts(rawUrl: string, kind: MediaKind, titles: string[], year?: number, s?: number, e?: number): boolean {
  let file: string;
  try { file = decodeURIComponent(new URL(rawUrl).pathname.split("/").pop() || ""); } catch { return true; }
  const name = file.replace(/\.(mp4|mkv|avi|webm)$/i,"").replace(/[._-]/g," ");
  if (kind === "movie" && yearConflicts(name, year)) return true;
  const ep = parseSeasonEpisode(name);
  if (kind === "series" && ((ep.season != null && ep.season !== (s || 1)) || (ep.episode != null && ep.episode !== (e || 1)))) return true;
  // A conventional release filename declares its title before the year,
  // SxxExx or quality tag. Unlabelled/opaque files rely on the detail-page
  // identity; don't treat encoded storage IDs or a transliteration as proof.
  const match = name.match(/^(.+?)\s+(?:(?:19|20)\d{2}\b|s\d{1,2}e\d{1,3}\b|(?:360|480|720|1080|2160)p\b)/i);
  if (!match) return false;
  const label = match[1].trim();
  if (label.length < 3 || !/\p{L}/u.test(label) || /^(file|video|movie|stream|download|episode|ep|s\d+|[a-f0-9]{8,})$/i.test(label)) return false;
  const sameScript = titles.some(t => /[a-z]{2}/i.test(t) && /[a-z]{2}/i.test(label) || /\p{Script=Arabic}/u.test(t) && /\p{Script=Arabic}/u.test(label));
  return sameScript && !matchesKnownTitles(label,titles,kind);
}

async function sourceTargets(
  provider: Provider, details: import("../providers/types.ts").MediaDetails,
  type: "movie" | "tv", s: number | undefined, e: number | undefined, attempt: ResolveAttempt,
): Promise<string[]> {
  const bounded = (urls: string[]) => [...new Set(urls.filter(Boolean))].slice(0,4);
  if (type === "movie") return bounded(details.sources.map(src => src.url));
  const season = s || 1, episode = e || 1;
  const ep = details.seasons.find(x => x.season === season)?.episodes.find(x => x.episode === episode && x.season === season);
  if (!ep) return [];
  try {
    const urls = (await provider.getEpisodeSources(ep)).map(x => x.url);
    return bounded(urls.length ? urls : [ep.url]);
  } catch { attempt.transient = true; return []; }
}
