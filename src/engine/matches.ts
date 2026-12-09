import type { Env } from "../env.ts";
import { edgeGet, edgePut } from "./edge-cache.ts";
import { getAdminSettings } from "./admin.ts";
import { signToken } from "./token.ts";

export interface MatchTeam {
  name: string;
  shortName: string;
  logo: string;
  score: string;
}

export interface MatchItem {
  id: string;
  league: string;
  leagueSlug: string;
  startTime: string;
  state: "pre" | "in" | "post";
  detail: string;
  clock: string;
  home: MatchTeam;
  away: MatchTeam;
}

export interface LiveChannel {
  id: string;
  name: string;
  group?: string;
  url?: string;
  kind: "hls" | "mp4" | "embed";
  logo?: string;
}

const LEAGUE_AR: Record<string, string> = {
  "uefa.champions": "دوري أبطال أوروبا",
  "uefa.europa": "الدوري الأوروبي",
  "eng.1": "الدوري الإنجليزي الممتاز",
  "esp.1": "الدوري الإسباني",
  "ita.1": "الدوري الإيطالي",
  "ger.1": "الدوري الألماني",
  "fra.1": "الدوري الفرنسي",
  "ksa.1": "دوري روشن السعودي",
  "caf.champions": "دوري أبطال أفريقيا",
  "afc.champions": "دوري أبطال آسيا",
  "fifa.world": "كأس العالم",
};

const PRIORITY_SLUGS = new Set(Object.keys(LEAGUE_AR));

export function isValidMatchDate(raw: string | null): string {
  if (raw && /^\d{8}$/.test(raw)) return raw;
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

export async function getMatches(env: Env, dateStr: string): Promise<{ ok: boolean; date: string; matches: MatchItem[] }> {
  const cacheKey = `matches:v1:${dateStr}`;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as { ok: boolean; date: string; matches: MatchItem[] };
      if (parsed && Array.isArray(parsed.matches)) return parsed;
    }
  } catch {}

  const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${dateStr}`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, date: dateStr, matches: [] };
    const data = (await res.json().catch(() => null)) as any;
    const events: any[] = Array.isArray(data?.events) ? data.events : [];

    const matches: MatchItem[] = [];
    for (const ev of events) {
      const comp = ev?.competitions?.[0];
      if (!comp) continue;
      const competitors: any[] = Array.isArray(comp.competitors) ? comp.competitors : [];
      const homeRaw = competitors.find((c) => c.homeAway === "home") || competitors[0];
      const awayRaw = competitors.find((c) => c.homeAway === "away") || competitors[1];
      if (!homeRaw || !awayRaw) continue;

      const leagueSlug = String(ev?.season?.slug || comp?.league?.slug || "");
      const leagueNameRaw = String(ev?.league?.name || comp?.league?.name || ev?.shortName || "كرة القدم");
      const league = LEAGUE_AR[leagueSlug] || leagueNameRaw;

      const stType = ev?.status?.type || {};
      const stateRaw = String(stType.state || "pre");
      const state: "pre" | "in" | "post" = stateRaw === "in" ? "in" : stateRaw === "post" ? "post" : "pre";

      matches.push({
        id: String(ev.id || ""),
        league,
        leagueSlug,
        startTime: String(ev.date || ""),
        state,
        detail: String(stType.shortDetail || stType.detail || ""),
        clock: String(ev?.status?.displayClock || ""),
        home: {
          name: String(homeRaw.team?.displayName || homeRaw.team?.name || ""),
          shortName: String(homeRaw.team?.shortDisplayName || homeRaw.team?.abbreviation || ""),
          logo: String(homeRaw.team?.logo || ""),
          score: String(homeRaw.score ?? "0"),
        },
        away: {
          name: String(awayRaw.team?.displayName || awayRaw.team?.name || ""),
          shortName: String(awayRaw.team?.shortDisplayName || awayRaw.team?.abbreviation || ""),
          logo: String(awayRaw.team?.logo || ""),
          score: String(awayRaw.score ?? "0"),
        },
      });
    }

    matches.sort((a, b) => {
      const aLive = a.state === "in" ? 0 : a.state === "pre" ? 1 : 2;
      const bLive = b.state === "in" ? 0 : b.state === "pre" ? 1 : 2;
      if (aLive !== bLive) return aLive - bLive;
      const aPri = PRIORITY_SLUGS.has(a.leagueSlug) ? 0 : 1;
      const bPri = PRIORITY_SLUGS.has(b.leagueSlug) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.startTime.localeCompare(b.startTime);
    });

    const out = { ok: true, date: dateStr, matches };
    const hasLive = matches.some((m) => m.state === "in");
    await edgePut(cacheKey, JSON.stringify(out), hasLive ? 60 : 300, env.CACHE).catch(() => {});
    return out;
  } catch {
    return { ok: false, date: dateStr, matches: [] };
  }
}

export async function getXtreamLiveChannels(env: Env): Promise<LiveChannel[]> {
  const adminCfg = await getAdminSettings(env);
  const host = (adminCfg.xtreamHost || env.XTREAM_HOST || "").trim().replace(/\/+$/, "");
  const user = (adminCfg.xtreamUser || env.XTREAM_USER || "").trim();
  const pass = (adminCfg.xtreamPass || env.XTREAM_PASS || "").trim();
  if (!host || !user || !pass || !/^https?:\/\//i.test(host)) return [];

  const cacheKey = "xtream:live:v3";
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as LiveChannel[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}

  try {
    const base = `${host}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;
    const [streamsRes, catsRes] = await Promise.all([
      fetch(`${base}&action=get_live_streams`, { signal: AbortSignal.timeout(10000) }),
      fetch(`${base}&action=get_live_categories`, { signal: AbortSignal.timeout(8000) }).catch(() => null),
    ]);
    if (!streamsRes.ok) return [];
    const streams = (await streamsRes.json().catch(() => null)) as any[];
    if (!Array.isArray(streams)) return [];

    const catMap = new Map<string, string>();
    if (catsRes && catsRes.ok) {
      const cats = (await catsRes.json().catch(() => null)) as any[];
      if (Array.isArray(cats)) {
        for (const c of cats) {
          if (c?.category_id && c?.category_name) {
            catMap.set(String(c.category_id), String(c.category_name).slice(0, 40));
          }
        }
      }
    }

    const out: LiveChannel[] = [];
    for (const s of streams) {
      const sid = s?.stream_id;
      if (!sid) continue;
      out.push({
        id: `xt-${sid}`,
        name: String(s.name || `قناة ${sid}`).slice(0, 80),
        group: catMap.get(String(s.category_id || "")) || undefined,
        kind: "hls",
        logo: typeof s.stream_icon === "string" && /^https?:\/\//i.test(s.stream_icon) ? s.stream_icon : undefined,
      });
    }
    await edgePut(cacheKey, JSON.stringify(out), 900, env.CACHE).catch(() => {});
    return out;
  } catch {
    return [];
  }
}

export async function resolveXtreamLivePlayUrl(
  env: Env,
  streamId: string,
  proxyBase: string,
  title = "Live TV",
): Promise<string | null> {
  if (!/^\d+$/.test(streamId)) return null;
  const adminCfg = await getAdminSettings(env);
  const host = (adminCfg.xtreamHost || env.XTREAM_HOST || "").trim().replace(/\/+$/, "");
  const user = (adminCfg.xtreamUser || env.XTREAM_USER || "").trim();
  const pass = (adminCfg.xtreamPass || env.XTREAM_PASS || "").trim();
  if (!host || !user || !pass || !/^https?:\/\//i.test(host) || !env.SIGNING_SECRET) return null;

  const rawUrl = `${host}/live/${encodeURIComponent(user)}/${encodeURIComponent(pass)}/${streamId}.m3u8`;
  const tok = await signToken(
    { u: rawUrl, n: title, k: "hls", e: Math.floor(Date.now() / 1000) + 14400 },
    env.SIGNING_SECRET,
  );
  return `${proxyBase.replace(/\/+$/, "")}/stream?t=${encodeURIComponent(tok)}`;
}

export function getConfiguredLiveChannels(env: Env): LiveChannel[] {
  const raw = (env as { LIVE_CHANNELS_JSON?: string }).LIVE_CHANNELS_JSON;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out: LiveChannel[] = [];
    for (const item of arr) {
      if (!item || typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) continue;
      out.push({
        id: String(item.id || out.length + 1),
        name: String(item.name || "قناة").slice(0, 80),
        group: item.group ? String(item.group).slice(0, 40) : undefined,
        url: item.url,
        kind: item.kind === "mp4" || item.kind === "embed" ? item.kind : "hls",
        logo: typeof item.logo === "string" && /^https?:\/\//i.test(item.logo) ? item.logo : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}
