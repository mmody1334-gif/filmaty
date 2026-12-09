import type { Env } from "../env.ts";
import { getAdminSettings } from "./admin.ts";

const MAX_ADDONS = 5;
const MAX_STREAMS_PER_ADDON = 6;
const STREMIO_TIMEOUT_MS = 5000;

export interface StremioAddonStreamQuality {
  quality: string;
  directVideoUrl: string;
  hls?: boolean;
}

export interface StremioAddonServerGroup {
  name: string;
  qualities: StremioAddonStreamQuality[];
}

export interface StremioAddonRawSub {
  lang?: string;
  id?: string;
  url?: string;
  sourceHost?: string;
}

export interface StremioAddonTestResult {
  base: string;
  ok: boolean;
  name?: string;
  version?: string;
  resources?: string[];
  error?: string;
}

/** Reject localhost, internal domains, IPv6 literals, and private/link-local IPv4 ranges (SSRF guard). */
export function isPrivateOrUnsafeHost(hostname: string): boolean {
  const h = (hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".arpa")
  ) {
    return true;
  }
  if (h.includes(":")) return true; // Reject IPv6 literals including ::1 / fc00:: / fe80::
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** Parse and validate up to 5 HTTPS Stremio addon base URLs (strips trailing /manifest.json and /). */
export function parseStremioAddonUrls(raw?: string): string[] {
  if (!raw || typeof raw !== "string") return [];
  const parts = raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of parts) {
    let u: URL;
    try {
      u = new URL(item);
    } catch {
      continue;
    }
    if (u.protocol !== "https:") continue;
    if (u.username || u.password) continue;
    if (isPrivateOrUnsafeHost(u.hostname)) continue;
    let pathname = u.pathname.replace(/\/manifest\.json$/i, "").replace(/\/+$/, "");
    if (pathname === "/") pathname = "";
    const base = `${u.origin}${pathname}`;
    if (!seen.has(base)) {
      seen.add(base);
      out.push(base);
      if (out.length >= MAX_ADDONS) break;
    }
  }
  return out;
}

/** Extract unique lowercase hostnames from configured Stremio addon URLs. */
export function getStremioAddonHosts(raw?: string): string[] {
  const hosts = new Set<string>();
  for (const base of parseStremioAddonUrls(raw)) {
    try {
      hosts.add(new URL(base).hostname.toLowerCase());
    } catch {
      /* ignore */
    }
  }
  return [...hosts];
}

function inferStreamQuality(text: string): string {
  const t = text || "";
  if (/\b(?:4k|2160p)\b/i.test(t)) return "4K";
  if (/\b1080p\b/i.test(t)) return "1080p";
  if (/\b720p\b/i.test(t)) return "720p";
  if (/\b480p\b/i.test(t)) return "480p";
  if (/\b360p\b/i.test(t)) return "360p";
  return "Auto";
}

function validateSafeHttpsUrl(rawUrl: unknown): URL | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (isPrivateOrUnsafeHost(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

/** Filter Stremio streams[] to browser-playable HTTPS streams (direct MP4/MKV/HLS), skipping infoHash-only P2P entries. */
export function extractPlayableStremioStreams(
  rawStreams: unknown[],
  addonLabel: string,
): StremioAddonStreamQuality[] {
  if (!Array.isArray(rawStreams)) return [];
  const out: StremioAddonStreamQuality[] = [];
  const seen = new Set<string>();

  for (const entry of rawStreams) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const safe = validateSafeHttpsUrl(rec.url);
    if (!safe) continue;
    const directVideoUrl = safe.toString();
    if (seen.has(directVideoUrl)) continue;
    seen.add(directVideoUrl);

    const metaText = [rec.name, rec.title, rec.description, addonLabel]
      .filter((v): v is string => typeof v === "string")
      .join(" ");
    const hls = /\.m3u8(\?|$)/i.test(directVideoUrl) || /\bhls\b/i.test(metaText);
    const qualityBase = inferStreamQuality(metaText);
    const idxSuffix = out.length > 0 && qualityBase === "Auto" ? ` (${out.length + 1})` : "";
    out.push({
      quality: `${qualityBase}${idxSuffix}`,
      directVideoUrl,
      ...(hls ? { hls: true } : {}),
    });
    if (out.length >= MAX_STREAMS_PER_ADDON) break;
  }

  return out;
}

function buildStremioResourcePath(
  resource: "stream" | "subtitles",
  type: "movie" | "tv",
  imdbId: string,
  season?: number,
  episode?: number,
): string {
  const stremioType = type === "tv" ? "series" : "movie";
  const s = type === "tv" && season && season > 0 ? season : 1;
  const e = type === "tv" && episode && episode > 0 ? episode : 1;
  const itemId = type === "tv" ? `${imdbId}:${s}:${e}` : imdbId;
  return `/${resource}/${stremioType}/${encodeURIComponent(itemId)}.json`;
}

/** Query admin-configured Stremio addons for direct HTTP/HLS streams. */
export async function fetchStremioStreams(
  env: Env,
  type: "movie" | "tv",
  imdbId: string,
  season?: number,
  episode?: number,
): Promise<StremioAddonServerGroup[]> {
  if (!/^tt\d{5,}$/.test(imdbId)) return [];
  const settings = await getAdminSettings(env);
  const bases = parseStremioAddonUrls(settings.stremioAddons);
  if (!bases.length) return [];

  const path = buildStremioResourcePath("stream", type, imdbId, season, episode);
  const settled = await Promise.allSettled(
    bases.map(async (base): Promise<StremioAddonServerGroup | null> => {
      const host = new URL(base).hostname;
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(STREMIO_TIMEOUT_MS) });
      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as { streams?: unknown[] } | null;
      if (!data || !Array.isArray(data.streams)) return null;
      const qualities = extractPlayableStremioStreams(data.streams, host);
      if (!qualities.length) return null;
      return {
        name: `Stremio: ${host}`,
        qualities,
      };
    }),
  );

  const groups: StremioAddonServerGroup[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled" && r.value) groups.push(r.value);
  }
  return groups;
}

/** Query admin-configured Stremio addons for subtitle tracks. */
export async function fetchStremioAddonSubtitles(
  env: Env,
  type: "movie" | "tv",
  imdbId: string,
  season?: number,
  episode?: number,
): Promise<StremioAddonRawSub[]> {
  if (!/^tt\d{5,}$/.test(imdbId)) return [];
  const settings = await getAdminSettings(env);
  const bases = parseStremioAddonUrls(settings.stremioAddons);
  if (!bases.length) return [];

  const path = buildStremioResourcePath("subtitles", type, imdbId, season, episode);
  const settled = await Promise.allSettled(
    bases.map(async (base) => {
      const sourceHost = new URL(base).hostname.toLowerCase();
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(STREMIO_TIMEOUT_MS) });
      if (!res.ok) return [] as StremioAddonRawSub[];
      const data = (await res.json().catch(() => null)) as { subtitles?: Array<Record<string, unknown>> } | null;
      if (!data || !Array.isArray(data.subtitles)) return [] as StremioAddonRawSub[];
      const out: StremioAddonRawSub[] = [];
      for (const item of data.subtitles) {
        if (!item || typeof item !== "object") continue;
        const safe = validateSafeHttpsUrl(item.url);
        if (!safe) continue;
        out.push({
          lang: typeof item.lang === "string" ? item.lang : "",
          id: typeof item.id === "string" || typeof item.id === "number" ? String(item.id) : undefined,
          url: safe.toString(),
          sourceHost,
        });
      }
      return out;
    }),
  );

  const merged: StremioAddonRawSub[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") merged.push(...r.value);
  }
  return merged;
}

/** Validate configured Stremio addon URLs by fetching /manifest.json. */
export async function testStremioAddons(raw?: string): Promise<StremioAddonTestResult[]> {
  const bases = parseStremioAddonUrls(raw);
  if (!bases.length) return [];

  const settled = await Promise.allSettled(
    bases.map(async (base): Promise<StremioAddonTestResult> => {
      try {
        const res = await fetch(`${base}/manifest.json`, {
          signal: AbortSignal.timeout(STREMIO_TIMEOUT_MS),
        });
        if (!res.ok) {
          return { base, ok: false, error: `HTTP ${res.status}` };
        }
        const manifest = (await res.json().catch(() => null)) as {
          name?: unknown;
          version?: unknown;
          resources?: unknown;
        } | null;
        if (!manifest || typeof manifest !== "object" || typeof manifest.name !== "string") {
          return { base, ok: false, error: "invalid_manifest" };
        }
        const resources = Array.isArray(manifest.resources)
          ? manifest.resources
              .map((r) => (typeof r === "string" ? r : r && typeof r === "object" && "name" in r ? String((r as { name: unknown }).name) : ""))
              .filter(Boolean)
          : [];
        return {
          base,
          ok: true,
          name: manifest.name,
          version: typeof manifest.version === "string" ? manifest.version : undefined,
          resources,
        };
      } catch {
        return { base, ok: false, error: "unreachable" };
      }
    }),
  );

  return settled.map((r, i) =>
    r.status === "fulfilled" ? r.value : { base: bases[i], ok: false, error: "unreachable" },
  );
}
