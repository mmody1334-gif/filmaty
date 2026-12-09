import type { Env } from "../env.ts";
import { tmdbApiKey } from "./search.ts";
import { edgeGet, edgePut } from "./edge-cache.ts";
import { getAdminSettings } from "./admin.ts";
import {
  fetchStremioAddonSubtitles,
  getStremioAddonHosts,
  isPrivateOrUnsafeHost,
} from "./stremio.ts";

const TMDB_BASE = "https://api.themoviedb.org/3";
const SUBTITLE_INDEX_TTL = 6 * 3600;
const MAX_SUB_BYTES = 2 * 1024 * 1024;
const ALLOWED_SUB_HOST =
  /^(?:opensubtitles-v3\.strem\.io|dl\.opensubtitles\.org|[a-z0-9-]+\.strem\.io|[a-z0-9-]+\.opensubtitles\.org)$/i;

export interface SubtitleTrackItem {
  id: string;
  lang: string;
  langCode: "ar" | "en";
  label: string;
  proxyUrl: string;
  /** true when the Arabic text is machine-translated from another language. */
  machine?: boolean;
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function jsonResp(body: unknown, status = 200, maxAge = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(maxAge > 0 ? { "cache-control": `public, max-age=${maxAge}` } : {}),
      ...corsHeaders(),
    },
  });
}

/** Validate remote subtitle URL against explicit HTTPS OpenSubtitles/Stremio host allowlist (+ optional admin Stremio addon hosts). */
export function isAllowedSubtitleUrl(rawUrl: string, extraHosts: string[] = []): URL | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (ALLOWED_SUB_HOST.test(host)) return u;
  if (extraHosts.length > 0 && !isPrivateOrUnsafeHost(host)) {
    const normalizedExtra = extraHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (normalizedExtra.includes(host)) return u;
  }
  return null;
}

function normalizeSrtTimestampLine(line: string): string {
  return line.replace(
    /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/g,
    (_, h: string, m: string, s: string, ms: string) =>
      `${h.padStart(2, "0")}:${m}:${s}.${ms.padEnd(3, "0")}`,
  );
}

function cleanCueDisplayText(line: string): string {
  return line
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<\/?font[^>]*>/gi, "")
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, "");
}

/** Convert SubRip (.srt) text into standard HTML5 WebVTT (.vtt). */
export function srtToVtt(raw: string): string {
  const cleaned = String(raw || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!cleaned) return "WEBVTT\n\n";
  if (/^WEBVTT\b/i.test(cleaned)) {
    return (
      cleaned
        .split("\n")
        .map((line) => (line.includes("-->") ? normalizeSrtTimestampLine(line) : cleanCueDisplayText(line)))
        .join("\n") + "\n"
    );
  }

  const lines = cleaned.split("\n");
  const out: string[] = ["WEBVTT", ""];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1] || "";
    // Skip bare cue sequence number immediately preceding a timestamp line.
    if (/^\d+$/.test(line.trim()) && /-->/.test(next)) {
      continue;
    }
    if (line.includes("-->")) {
      out.push(normalizeSrtTimestampLine(line));
    } else {
      out.push(cleanCueDisplayText(line));
    }
  }
  return out.join("\n") + "\n";
}

function decodeSubtitleBytes(buf: ArrayBuffer): string {
  const utf8 = new TextDecoder("utf-8").decode(buf);
  const badCount = (utf8.match(/\uFFFD/g) || []).length;
  if (badCount >= 3) {
    try {
      return new TextDecoder("windows-1256").decode(buf);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

export async function fetchImdbId(env: Env, type: "movie" | "tv", id: number): Promise<string | null> {
  const cacheKey = `imdb:v1:${type}:${id}`;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached && /^tt\d{5,}$/.test(cached)) return cached;
  } catch {
    /* ignore cache error */
  }
  try {
    const res = await fetch(
      `${TMDB_BASE}/${type}/${id}/external_ids?api_key=${encodeURIComponent(tmdbApiKey(env))}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { imdb_id?: string } | null;
    const imdb = String(data?.imdb_id || "").trim();
    if (!/^tt\d{5,}$/.test(imdb)) return null;
    try {
      await edgePut(cacheKey, imdb, 7 * 24 * 3600, env.CACHE);
    } catch {
      /* ignore cache error */
    }
    return imdb;
  } catch {
    return null;
  }
}

function mapLangCode(lang: string): "ar" | "en" | null {
  const norm = (lang || "").trim().toLowerCase();
  if (norm === "ara" || norm === "ar" || norm === "arb" || norm.startsWith("arabic")) return "ar";
  if (norm === "eng" || norm === "en" || norm.startsWith("english")) return "en";
  return null;
}

const LANG_NAMES_AR: Record<string, string> = {
  eng: "الإنجليزية", fra: "الفرنسية", spa: "الإسبانية", por: "البرتغالية", pob: "البرتغالية",
  ita: "الإيطالية", deu: "الألمانية", tur: "التركية", rus: "الروسية", nld: "الهولندية",
  pol: "البولندية", swe: "السويدية", dan: "الدنماركية", nor: "النرويجية", fin: "الفنلندية",
  ell: "اليونانية", heb: "العبرية", fas: "الفارسية", hun: "المجرية", ces: "التشيكية",
  ron: "الرومانية", bul: "البلغارية", hrv: "الكرواتية", srp: "الصربية", slv: "السلوفينية",
  ind: "الإندونيسية", zho: "الصينية", chi: "الصينية", jpn: "اليابانية", kor: "الكورية",
  hin: "الهندية", vie: "الفيتنامية", tha: "التايلاندية", ukr: "الأوكرانية", isl: "الأيسلندية",
};
/** Preferred source languages for machine translation to Arabic (best quality first). */
const MT_SOURCE_ORDER = [
  "eng", "fra", "spa", "por", "pob", "ita", "deu", "tur", "rus", "nld", "pol", "swe", "dan", "nor", "fin",
  "ell", "heb", "fas", "hun", "ces", "ron", "bul", "hrv", "srp", "slv", "ind", "ukr",
];
const MT_MAX_CUES_CHARS = 450_000;
const MT_BATCH_CHARS = 4500;
const MT_CONCURRENCY = 4;
const MT_CACHE_TTL = 7 * 24 * 3600;

interface RawSub { lang?: string; id?: string; url?: string; sourceHost?: string }

function pickMtSource(subs: RawSub[], extraHosts: string[] = []): { sub: RawSub; code: string } | null {
  const byLang = new Map<string, RawSub>();
  for (const it of subs) {
    const code = String(it?.lang || "").trim().toLowerCase();
    if (!code || !isAllowedSubtitleUrl(String(it?.url || ""), extraHosts)) continue;
    if (mapLangCode(code) === "ar") continue;
    if (!byLang.has(code)) byLang.set(code, it);
  }
  for (const code of MT_SOURCE_ORDER) {
    const sub = byLang.get(code);
    if (sub) return { sub, code };
  }
  const first = byLang.entries().next().value as [string, RawSub] | undefined;
  return first ? { sub: first[1], code: first[0] } : null;
}

interface Cue { head: string; lines: string[] }

/** Parse WebVTT into cues. Text lines keep their order; timing/header lines stay in `head`. */
export function parseVttCues(vtt: string): { header: string; cues: Cue[] } {
  const norm = vtt.replace(/\r\n?/g, "\n").trim();
  const blocks = norm.split(/\n{2,}/);
  const header = blocks[0] && /^WEBVTT/i.test(blocks[0]) ? blocks.shift()! : "WEBVTT";
  const cues: Cue[] = [];
  for (const b of blocks) {
    const ls = b.split("\n");
    const ti = ls.findIndex((l) => l.includes("-->"));
    if (ti < 0) continue; // NOTE / STYLE blocks are dropped
    cues.push({ head: ls.slice(0, ti + 1).join("\n"), lines: ls.slice(ti + 1) });
  }
  return { header, cues };
}

function cleanSubLine(line: string): string {
  return line
    .replace(/\{\\[^}]*\}/g, "") // ASS overrides
    .replace(/<[^>]+>/g, "") // html tags
    .replace(/&nbsp;/g, " ")
    .replace(/♪/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function gtxBatch(lines: string[]): Promise<string[] | null> {
  const body = new URLSearchParams({ q: lines.join("\n") });
  const res = await fetch(
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body,
      signal: AbortSignal.timeout(12000),
    },
  );
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as unknown[] | null;
  const segs = Array.isArray(data) ? (data[0] as unknown[]) : null;
  if (!Array.isArray(segs)) return null;
  const joined = segs.map((x) => (Array.isArray(x) ? String(x[0] ?? "") : "")).join("");
  const out = joined.replace(/\n$/, "").split("\n");
  return out.length === lines.length ? out : null;
}

/** Translate lines to Arabic; if Google merges/splits lines, retry that batch in halves (bounded budget). */
async function translateLines(lines: string[], depth = 0, budget = { left: 20 }): Promise<string[]> {
  if (!lines.length || budget.left <= 0) return lines;
  budget.left -= 1;
  let out: string[] | null = null;
  try {
    out = await gtxBatch(lines);
  } catch {
    out = null;
  }
  if (out) return out;
  if (lines.length === 1 || depth >= 3 || budget.left <= 0) {
    if (lines.length === 1 && budget.left > 0) {
      budget.left -= 1;
      try {
        const one = await gtxBatch([lines[0].replace(/\n/g, " ")]);
        if (one) return one;
      } catch {
        /* keep original */
      }
    }
    return lines;
  }
  const mid = Math.ceil(lines.length / 2);
  const a = await translateLines(lines.slice(0, mid), depth + 1, budget);
  const b = await translateLines(lines.slice(mid), depth + 1, budget);
  return [...a, ...b];
}

/** Machine-translate a WebVTT file to Arabic. Returns null if too large or translation failed badly. */
export async function translateVttToArabic(vtt: string): Promise<string | null> {
  const { header, cues } = parseVttCues(vtt);
  const flat: string[] = [];
  const index: Array<[number, number]> = [];
  let total = 0;
  cues.forEach((c, ci) =>
    c.lines.forEach((l, li) => {
      const t = cleanSubLine(l);
      if (!t) return;
      flat.push(t);
      index.push([ci, li]);
      total += t.length;
    }),
  );
  if (!flat.length || total > MT_MAX_CUES_CHARS) return null;

  const batches: string[][] = [];
  let cur: string[] = [];
  let curLen = 0;
  for (const t of flat) {
    if (curLen + t.length > MT_BATCH_CHARS && cur.length) {
      batches.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(t);
    curLen += t.length + 1;
  }
  if (cur.length) batches.push(cur);

  const budget = { left: 48 };
  const results: string[][] = new Array(batches.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(MT_CONCURRENCY, batches.length) }, async () => {
      while (next < batches.length) {
        const i = next++;
        results[i] = await translateLines(batches[i], 0, budget);
      }
    }),
  );
  const translated = results.flat();
  let ok = 0;
  const outLines = cues.map((c) => c.lines.map(() => ""));
  index.forEach(([ci, li], k) => {
    const tr = (translated[k] || "").trim();
    if (tr && tr !== flat[k]) ok++;
    outLines[ci][li] = tr || flat[k];
  });
  if (ok < flat.length * 0.5) return null; // translation mostly failed
  const parts = [header, ""];
  cues.forEach((c, ci) => {
    const text = outLines[ci].filter((l) => l !== "");
    if (!text.length) return;
    // U+202B/U+202C is not needed: WebVTT bidi handles Arabic; keep text clean.
    parts.push(c.head + "\n" + text.join("\n"), "");
  });
  return parts.join("\n");
}

async function fetchSafeSubtitleResponse(
  initialUrl: URL,
  extraHosts: string[] = [],
): Promise<Response | "forbidden" | null> {
  let current: URL = initialUrl;
  for (let hop = 0; hop <= 2; hop++) {
    const res = await fetch(current.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(9000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hop === 2) return null;
      let nextUrl: URL;
      try {
        nextUrl = new URL(loc, current);
      } catch {
        return "forbidden";
      }
      const checked = isAllowedSubtitleUrl(nextUrl.toString(), extraHosts);
      if (!checked) return "forbidden";
      current = checked;
      continue;
    }
    return res;
  }
  return null;
}

function hashHostsTag(hosts: string[]): string {
  if (!hosts.length) return "";
  let h = 2166136261;
  const s = hosts.join(",");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `:a${(h >>> 0).toString(36)}`;
}

/**
 * GET /api/subtitles:
 * 1) ?src=<allowed_url> -> fetches SRT/VTT from allowlisted host (+ configured Stremio addons), converts to WebVTT with CORS.
 * 2) ?type=movie|tv&id=<tmdb>[&s=1&e=1] -> lists Arabic & English subtitle tracks via OpenSubtitles v3 + Stremio addons.
 */
export async function handleApiSubtitles(env: Env, url: URL): Promise<Response> {
  const settings = await getAdminSettings(env);
  const extraHosts = getStremioAddonHosts(settings.stremioAddons);

  const srcRaw = (url.searchParams.get("src") || "").trim();
  if (srcRaw) {
    const safeUrl = isAllowedSubtitleUrl(srcRaw, extraHosts);
    if (!safeUrl) {
      return jsonResp({ ok: false, error: "forbidden_host" }, 403);
    }
    try {
      const upstream = await fetchSafeSubtitleResponse(safeUrl, extraHosts);
      if (upstream === "forbidden") {
        return jsonResp({ ok: false, error: "forbidden_host" }, 403);
      }
      if (!upstream || !upstream.ok) {
        return jsonResp({ ok: false, error: "subtitle_upstream_error" }, 502);
      }
      const len = Number(upstream.headers.get("content-length") || "0");
      if (len > MAX_SUB_BYTES) {
        return jsonResp({ ok: false, error: "subtitle_too_large" }, 413);
      }
      const buf = await upstream.arrayBuffer();
      if (buf.byteLength > MAX_SUB_BYTES) {
        return jsonResp({ ok: false, error: "subtitle_too_large" }, 413);
      }
      let vtt = srtToVtt(decodeSubtitleBytes(buf));
      if ((url.searchParams.get("tr") || "") === "ar") {
        const key = `subtr:v1:ar:${safeUrl.hostname}${safeUrl.pathname}${safeUrl.search}`;
        const cachedVtt = await edgeGet(key, env.CACHE);
        if (cachedVtt) {
          vtt = cachedVtt;
        } else {
          const tr = await translateVttToArabic(vtt);
          if (!tr) return jsonResp({ ok: false, error: "translation_failed" }, 502);
          vtt = tr;
          await edgePut(key, vtt, MT_CACHE_TTL, env.CACHE);
        }
      }
      return new Response(vtt, {
        status: 200,
        headers: {
          "content-type": "text/vtt; charset=utf-8",
          "cache-control": "public, max-age=86400",
          ...corsHeaders(),
        },
      });
    } catch {
      return jsonResp({ ok: false, error: "subtitle_fetch_failed" }, 502);
    }
  }

  const type = url.searchParams.get("type");
  const id = Number(url.searchParams.get("id") || "");
  if ((type !== "movie" && type !== "tv") || !Number.isInteger(id) || id <= 0) {
    return jsonResp({ ok: false, error: "invalid_params" }, 400);
  }
  const sNum = Number(url.searchParams.get("s") || "1");
  const eNum = Number(url.searchParams.get("e") || "1");
  const s = type === "tv" && Number.isInteger(sNum) && sNum > 0 ? sNum : 1;
  const e = type === "tv" && Number.isInteger(eNum) && eNum > 0 ? eNum : 1;

  const addonTag = hashHostsTag(extraHosts);
  const cacheKey =
    (type === "tv" ? `subidx:v2:tv:${id}:${s}:${e}` : `subidx:v2:movie:${id}`) + addonTag;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (parsed && Array.isArray(parsed.tracks)) {
        return jsonResp({ ok: true, ...parsed }, 200, 1800);
      }
    }
  } catch {
    /* ignore corrupt cache */
  }

  const imdbId = await fetchImdbId(env, type, id);
  if (!imdbId) {
    return jsonResp({ ok: true, imdbId: null, tracks: [] }, 200, 600);
  }

  const stremioUrl =
    type === "tv"
      ? `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${s}:${e}.json`
      : `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`;

  const publicBase = env.PUBLIC_BASE || url.origin;
  const tracks: SubtitleTrackItem[] = [];
  let upstreamOk = false;
  try {
    const [osSettled, addonSettled] = await Promise.allSettled([
      fetch(stremioUrl, { signal: AbortSignal.timeout(8000) }),
      extraHosts.length ? fetchStremioAddonSubtitles(env, type, imdbId, s, e) : Promise.resolve([]),
    ]);

    const rawSubs: RawSub[] = [];
    if (osSettled.status === "fulfilled" && osSettled.value.ok) {
      const data = (await osSettled.value.json().catch(() => null)) as { subtitles?: RawSub[] } | null;
      if (data && Array.isArray(data.subtitles)) {
        upstreamOk = true;
        rawSubs.push(...data.subtitles);
      }
    }
    if (addonSettled.status === "fulfilled" && addonSettled.value.length > 0) {
      upstreamOk = true;
      rawSubs.push(...addonSettled.value);
    }

    if (rawSubs.length > 0) {
      const ar: SubtitleTrackItem[] = [];
      const en: SubtitleTrackItem[] = [];
      const seenUrls = new Set<string>();
      for (const item of rawSubs) {
        const lc = mapLangCode(String(item?.lang || ""));
        const safeSub = isAllowedSubtitleUrl(String(item?.url || ""), extraHosts);
        if (!lc || !safeSub) continue;
        const normalizedUrl = safeSub.toString();
        if (seenUrls.has(normalizedUrl)) continue;
        seenUrls.add(normalizedUrl);
        const bucket = lc === "ar" ? ar : en;
        const cap = lc === "ar" ? 5 : 3;
        if (bucket.length >= cap) continue;
        const idx = bucket.length + 1;
        bucket.push({
          id: String(item.id || `${lc}-${idx}`),
          lang: lc,
          langCode: lc,
          label: lc === "ar" ? `العربية (${idx})` : `English (${idx})`,
          proxyUrl: `${publicBase}/api/subtitles?src=${encodeURIComponent(normalizedUrl)}`,
        });
      }
      // No Arabic file anywhere: offer an automatic Arabic translation of the
      // best available language (English first, then any other language).
      if (!ar.length) {
        const pick = pickMtSource(rawSubs, extraHosts);
        if (pick) {
          const safeSub = isAllowedSubtitleUrl(String(pick.sub.url), extraHosts)!;
          const name = LANG_NAMES_AR[pick.code] || pick.code.toUpperCase();
          ar.push({
            id: `mt-ar-${pick.code}-${pick.sub.id || "1"}`,
            lang: "ar",
            langCode: "ar",
            label: `العربية (ترجمة آلية من ${name})`,
            proxyUrl: `${publicBase}/api/subtitles?src=${encodeURIComponent(safeSub.toString())}&tr=ar`,
            machine: true,
          });
        }
      }
      tracks.push(...ar, ...en);
    }
  } catch {
    /* fall through with empty tracks */
  }

  const payload = { imdbId, tracks };
  // Never pin an upstream failure for hours; only a real answer gets the long TTL.
  try {
    await edgePut(cacheKey, JSON.stringify(payload), upstreamOk ? SUBTITLE_INDEX_TTL : 60, env.CACHE);
  } catch {
    /* ignore KV failure */
  }

  if (!upstreamOk) return jsonResp({ ok: true, ...payload }, 200, 0);
  return jsonResp({ ok: true, ...payload }, 200, 1800);
}
