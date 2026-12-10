import type { Env } from "./env.ts";
import { handleStreamProxy } from "./engine/proxy.ts";
import {
  buildEmbedServers,
  embedwaveUrl,
  isUnreliableTmdbEmbed,
  qualityMatches,
  resolveServersByTmdb,
} from "./engine/resolve.ts";
import {
  BOT_CODE_TTL_SECONDS,
  botCodeKey,
  generateBotCode,
  type BotCodePayload,
} from "./engine/botcode.ts";
import { getHome, recordView } from "./engine/home.ts";
import {
  checkProfilePin,
  emptyProfile,
  getProfile,
  isValidPin,
  normalizeUsername,
  profileHasPin,
  saveProfile,
  setProfilePin,
} from "./engine/profile.ts";
import { searchTitles, TMDB_BASE, tmdbApiKey } from "./engine/search.ts";
import {
  BROWSE_COLLECTIONS,
  BROWSE_GENRES,
  BROWSE_LANGS,
  BROWSE_SORTS,
  browseTitles,
} from "./engine/browse.ts";
import { getEgyptTop10 } from "./engine/top10.ts";
import { getServerPenalties, recordServerReport } from "./engine/serverhealth.ts";
import { archiveResolvedStreamD1 } from "./engine/db.ts";
import { fetchImdbId, handleApiSubtitles } from "./engine/subtitles.ts";
import { fetchStremioStreams, parseStremioAddonUrls, testStremioAddons } from "./engine/stremio.ts";
import { fetchTmdbBasicMeta, resolveXtreamVodStreams } from "./engine/xtream-vod.ts";
import { handleApiTmdbProxy } from "./engine/tmdb-proxy.ts";
import {
  getConfiguredLiveChannels,
  getMatches,
  getXtreamLiveChannels,
  isValidMatchDate,
  resolveXtreamLivePlayUrl,
} from "./engine/matches.ts";
import {
  getAdminSettings,
  saveAdminSettings,
  signAdminToken,
  toPublicSettings,
  verifyAdminCredentials,
  verifyAdminToken,
} from "./engine/admin.ts";
import { signToken, verifyToken } from "./engine/token.ts";
import { edgeGet, edgePut } from "./engine/edge-cache.ts";
import { downloadDisplayName } from "./engine/filenames.ts";
import { renderPlayerHtml } from "./player/html.ts";
import {
  FILMATY_ICON_192_B64,
  FILMATY_ICON_512_B64,
  FILMATY_MANIFEST_JSON,
  FILMATY_SW_JS,
  FILMATY_TV_HTML,
  FILMATY_TV_REMOTE_HTML,
  FILMATY_WEBAPP_HTML,
} from "./player/webapp-html.ts";
import { handleTelegramUpdate } from "./telegram/handlers.ts";
import { labHtml } from "./lab/embed-lab.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Serve Filmaty WebApp directly at root (inject OpenGraph meta when deep-linked)
    if (url.pathname === "/" || url.pathname === "" || url.pathname === "/app" || url.pathname === "/web") {
      return await handleWebappHtml(request, env, url);
    }

    if (url.pathname === "/tv" || url.pathname === "/tv/" || url.pathname === "/Tv") {
      return Response.redirect(`${url.origin}/Tv/${url.search}`, 302);
    }

    if ((url.pathname === "/Tv/" || url.pathname === "/Tv/index.html") && request.method === "GET") {
      return new Response(FILMATY_TV_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    if (url.pathname === "/Tv/remote") {
      return Response.redirect(`${url.origin}/Tv/remote/${url.search}`, 302);
    }

    if ((url.pathname === "/Tv/remote/" || url.pathname === "/Tv/remote/index.html") && request.method === "GET") {
      return new Response(FILMATY_TV_REMOTE_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    if (url.pathname === "/icons/icon-192.png" && request.method === "GET") {
      return pngFromBase64(FILMATY_ICON_192_B64);
    }

    if (url.pathname === "/icons/icon-512.png" && request.method === "GET") {
      return pngFromBase64(FILMATY_ICON_512_B64);
    }

    // Health check endpoint
    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          service: "filmaty",
          version: "2.0.0",
          time: new Date().toISOString(),
        }),
        {
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
    }

    // CORS preflight for API routes (index.html is served from GitHub Pages,
    // a different origin than this Worker).
    if (url.pathname.startsWith("/api/") && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    // Resolve a TMDB title to a direct mp4 stream (ad-free native player
    // + direct download). GET /api/resolve?type=movie|tv&id=123&s=1&e=2
    if (url.pathname === "/api/resolve" && request.method === "GET") {
      return await handleApiResolve(request, env, url, ctx);
    }

    if (url.pathname === "/api/bot-code" && request.method === "POST") {
      return handleApiBotCode(request, env);
    }

    if (url.pathname === "/api/search" && request.method === "GET") {
      return handleApiSearch(request, env, url);
    }


    if (url.pathname === "/sw.js" && request.method === "GET") {
      return new Response(FILMATY_SW_JS, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "service-worker-allowed": "/",
        },
      });
    }

    if (url.pathname === "/manifest.json" && request.method === "GET") {
      return new Response(FILMATY_MANIFEST_JSON, {
        headers: {
          "content-type": "application/manifest+json; charset=utf-8",
          "cache-control": "public, max-age=3600",
          ...corsHeaders(),
        },
      });
    }

    if (url.pathname === "/api/browse" && request.method === "GET") {
      return handleApiBrowse(request, env, url);
    }

    if (url.pathname === "/api/tmdb" && request.method === "GET") {
      return handleApiTmdb(request, env, url);
    }

    if (url.pathname === "/api/top10-egypt" && request.method === "GET") {
      return handleApiTop10Egypt(request, env);
    }

    if (url.pathname === "/api/subtitles" && (request.method === "GET" || request.method === "HEAD")) {
      const res = await handleApiSubtitles(env, url);
      if (request.method === "HEAD") {
        await res.body?.cancel().catch(() => {});
        return new Response(null, { status: res.status, headers: res.headers });
      }
      return res;
    }

    if (url.pathname === "/api/view" && request.method === "POST") {
      return handleApiView(request, env);
    }

    if (url.pathname === "/api/home" && request.method === "GET") {
      return handleApiHome(request, env);
    }

    if (url.pathname === "/api/matches" && request.method === "GET") {
      const dateStr = isValidMatchDate(url.searchParams.get("date"));
      const data = await getMatches(env, dateStr);
      return jsonResponse(data, data.ok ? 200 : 502);
    }

    if (url.pathname === "/api/live-channels" && request.method === "GET") {
      const [configured, xtream] = await Promise.all([
        Promise.resolve(getConfiguredLiveChannels(env)),
        getXtreamLiveChannels(env),
      ]);
      return jsonResponse({ ok: true, channels: [...configured, ...xtream] }, 200);
    }

    if (url.pathname === "/api/live-play" && request.method === "GET") {
      const id = (url.searchParams.get("id") || "").trim();
      const m = /^xt-(\d+)$/.exec(id);
      if (!m) return jsonResponse({ ok: false, error: "invalid_channel_id" }, 400);
      const title = (url.searchParams.get("name") || "Live TV").slice(0, 80);
      const stream = await resolveXtreamLivePlayUrl(env, m[1], env.PUBLIC_BASE || url.origin, title);
      if (!stream) return jsonResponse({ ok: false, error: "channel_unavailable" }, 404);
      return jsonResponse({ ok: true, stream }, 200);
    }

    if (url.pathname === "/api/public-settings" && request.method === "GET") {
      const settings = await getAdminSettings(env);
      return jsonResponse({ ok: true, settings: toPublicSettings(settings) }, 200);
    }

    if (url.pathname === "/api/admin/login" && request.method === "POST") {
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      if (!(await checkResolveRateLimit(env, ip, "admin-login", 10))) {
        return jsonResponse({ ok: false, error: "rate_limited" }, 429);
      }
      if (!env.ADMIN_PASS) {
        return jsonResponse({ ok: false, error: "admin_not_configured" }, 503);
      }
      let body: any;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }
      const ok = await verifyAdminCredentials(env, String(body?.username || ""), String(body?.password || ""));
      if (!ok) {
        return jsonResponse({ ok: false, error: "invalid_credentials" }, 401);
      }
      const token = await signAdminToken(String(body.username).trim(), env.SIGNING_SECRET);
      return jsonResponse({ ok: true, token, username: String(body.username).trim() }, 200);
    }

    if (url.pathname === "/api/admin/settings" && (request.method === "GET" || request.method === "POST")) {
      const auth = request.headers.get("authorization") || "";
      const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const adminUser = await verifyAdminToken(tok, env.SIGNING_SECRET);
      if (!adminUser) {
        return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      }
      if (request.method === "GET") {
        const s = await getAdminSettings(env);
        return jsonResponse(
          {
            ok: true,
            adminUser,
            settings: {
              ...s,
              xtreamPass: s.xtreamPass ? "••••" : "",
              hasXtreamPass: Boolean(s.xtreamPass),
            },
          },
          200,
        );
      }
      let body: any;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }
      const saved = await saveAdminSettings(env, body || {});
      return jsonResponse(
        {
          ok: true,
          settings: {
            ...saved,
            xtreamPass: saved.xtreamPass ? "••••" : "",
            hasXtreamPass: Boolean(saved.xtreamPass),
          },
        },
        200,
      );
    }

    if (url.pathname === "/api/admin/test-stremio" && request.method === "POST") {
      const auth = request.headers.get("authorization") || "";
      const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const adminUser = await verifyAdminToken(tok, env.SIGNING_SECRET);
      if (!adminUser) {
        return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      }
      let body: any;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }
      const results = await testStremioAddons(
        typeof body?.stremioAddons === "string" ? body.stremioAddons : "",
      );
      return jsonResponse({ ok: true, results }, 200);
    }

    if (url.pathname === "/api/tv-command" && request.method === "POST") {
      return handleApiTvCommandPost(request, env);
    }

    if (url.pathname === "/api/tv-command" && request.method === "GET") {
      return handleApiTvCommandGet(request, env, url);
    }

    if (url.pathname === "/api/server-report" && request.method === "POST") {
      return handleApiServerReport(request, env);
    }

    if (url.pathname === "/api/server-penalties" && request.method === "GET") {
      const penalties = await getServerPenalties(env);
      return new Response(JSON.stringify({ ok: true, threshold: 3, penalties }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=60",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    if (url.pathname === "/api/profile" && request.method === "GET") {
      return handleApiProfileGet(request, env, url);
    }

    if (url.pathname === "/api/profile" && request.method === "POST") {
      return handleApiProfilePost(request, env, url);
    }

    // Telegram webhook handler. The bot is switched off unless
    // BOT_ENABLED is "1" (set from the GitHub repo variable of the same
    // name at deploy time). While off, answer 200 and drop the update so
    // Telegram stops retrying; the website does not depend on the bot.
    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      if (env.BOT_ENABLED !== "1" || !env.BOT_TOKEN) {
        return new Response("bot disabled", { status: 200 });
      }
      // Validate webhook secret token if configured
      if (env.WEBHOOK_SECRET) {
        const secretHeader = request.headers.get("x-telegram-bot-api-secret-token");
        if (secretHeader !== env.WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 403 });
        }
      }

      try {
        const update = await request.json();
        // Handle update
        return await handleTelegramUpdate(update, env);
      } catch (err: any) {
        console.error("Webhook processing error:", err);
        return new Response("Bad Request", { status: 400 });
      }
    }

    // WebApp Video Player
    // TMDB image proxy: /img/<size>/<file>. Cached at Cloudflare's edge
    // for 30 days, so posters load from a nearby PoP instead of
    // image.tmdb.org (which drops out on some mobile networks).
    if (url.pathname.startsWith("/img/") && request.method === "GET") {
      return handleImageProxy(url);
    }

    if (url.pathname === "/lab") {
      return labHtml(url);
    }

    if (url.pathname === "/watch") {
      const token = url.searchParams.get("t");
      if (!token) {
        return new Response("Missing video token", { status: 400 });
      }

      const payload = await verifyToken(token, env.SIGNING_SECRET);
      if (!payload) {
        return new Response("Invalid or expired video session", { status: 403 });
      }

      const publicBase = env.PUBLIC_BASE || url.origin;
      const streamUrl =
        payload.k === "embed"
          ? payload.u
          : `${publicBase}/stream?t=${encodeURIComponent(token)}`;

      const html = renderPlayerHtml({
        title: payload.n || "مشاهدة الفيديو",
        streamUrl,
        downloadUrl: payload.k === "mp4" ? `${streamUrl}&dl=1` : undefined,
        directUrl: payload.k === "mp4" && isCorsDirectCdn(payload.u) ? payload.u : undefined,
        kind: payload.k,
      });

      return new Response(html, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    // Byte-range video streaming proxy
    if (url.pathname === "/stream") {
      return handleStreamProxy(request, env.SIGNING_SECRET);
    }

    return new Response("Filmaty Bot API - Not Found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Scheduled background maintenance: warm daily Egypt Top 10 and keep Worker cache hot.
    console.log("Filmaty cron running:", new Date().toISOString());
    ctx.waitUntil(getEgyptTop10(env).catch(() => {}));
  },
};

function pngFromBase64(b64: string): Response {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, {
    headers: {
      "content-type": "image/png",
      "cache-control": "public, max-age=86400",
      ...corsHeaders(),
    },
  });
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, X-Filmaty-Pin, Authorization",
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}

// POST /api/view { type, id } -> { ok, count }. Counts one view of a
// title (no per-user tracking, no auth); maintains the cached top list.
async function handleApiView(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const type = body?.type;
  const id = Number(body?.id);
  if (type !== "movie" && type !== "tv") {
    return jsonResponse({ ok: false, error: "invalid type" }, 400);
  }
  if (!Number.isInteger(id) || id <= 0) {
    return jsonResponse({ ok: false, error: "invalid id" }, 400);
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "view"))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  const { count } = await recordView(env, type, id);
  return jsonResponse({ ok: true, count }, 200);
}

// POST /api/server-report { name } -> { ok, counted }. A viewer says the
// selected server does not work; enough reports lower its rank in the player.
async function handleApiServerReport(request: Request, env: Env): Promise<Response> {
  let body: { name?: unknown } | null = null;
  try {
    body = (await request.json()) as { name?: unknown };
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "server-report", 30))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  const r = await recordServerReport(env, body?.name, ip);
  return jsonResponse(r, r.ok ? 200 : 400);
}

// GET /api/home -> { ok, mostWatched, topRated } (KV-cached 10 min).
async function handleApiHome(request: Request, env: Env): Promise<Response> {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "home"))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  const { mostWatched, topRated } = await getHome(env);
  return jsonResponse({ ok: true, mostWatched, topRated }, 200);
}

// GET /api/browse?type=movie|tv&lang=ar|en|hi|tr|ko|es|fr|ja&origin=US&sort=popular|top_rated|newest&page=1..500&collection=marvel|netflix&genre=28&year=2025
// lang, origin, genre, and year are optional.
// TMDB discover behind the Worker (cached 10 min). { ok, results, total_pages }.
async function handleApiBrowse(request: Request, env: Env, url: URL): Promise<Response> {
  const type = url.searchParams.get("type");
  if (type !== "movie" && type !== "tv") {
    return jsonResponse({ ok: false, error: "invalid type" }, 400);
  }
  const langRaw = url.searchParams.get("lang");
  let lang: (typeof BROWSE_LANGS)[number] | undefined;
  if (langRaw !== null) {
    if (!(BROWSE_LANGS as readonly string[]).includes(langRaw)) {
      return jsonResponse({ ok: false, error: "invalid lang" }, 400);
    }
    lang = langRaw as (typeof BROWSE_LANGS)[number];
  }
  const originRaw = url.searchParams.get("origin");
  let origin: string | undefined;
  if (originRaw !== null) {
    if (!/^[A-Za-z]{2}$/.test(originRaw)) {
      return jsonResponse({ ok: false, error: "invalid origin" }, 400);
    }
    origin = originRaw.toUpperCase();
  }
  const sortRaw = url.searchParams.get("sort") || "popular";
  if (!(BROWSE_SORTS as readonly string[]).includes(sortRaw)) {
    return jsonResponse({ ok: false, error: "invalid sort" }, 400);
  }
  const sort = sortRaw as (typeof BROWSE_SORTS)[number];
  const pageRaw = url.searchParams.get("page") || "1";
  const page = Number(pageRaw);
  if (!Number.isInteger(page) || page < 1 || page > 500) {
    return jsonResponse({ ok: false, error: "invalid page" }, 400);
  }
  const collection = url.searchParams.get("collection");
  if (collection !== null && !(BROWSE_COLLECTIONS as readonly string[]).includes(collection)) {
    return jsonResponse({ ok: false, error: "invalid collection" }, 400);
  }
  const genreRaw = url.searchParams.get("genre");
  let genre: (typeof BROWSE_GENRES)[number] | undefined;
  if (genreRaw !== null) {
    if (!(BROWSE_GENRES as readonly string[]).includes(genreRaw)) {
      return jsonResponse({ ok: false, error: "invalid genre" }, 400);
    }
    genre = genreRaw as (typeof BROWSE_GENRES)[number];
  }
  const yearRaw = url.searchParams.get("year");
  let year: number | undefined;
  if (yearRaw !== null) {
    const parsedYear = Number(yearRaw);
    if (!Number.isInteger(parsedYear) || parsedYear < 1950 || parsedYear > 2030) {
      return jsonResponse({ ok: false, error: "invalid year" }, 400);
    }
    year = parsedYear;
  }
  const minRatingRaw = url.searchParams.get("min_rating");
  let minRating: number | undefined;
  if (minRatingRaw !== null && minRatingRaw !== "") {
    const parsedRating = Number(minRatingRaw);
    if (!Number.isFinite(parsedRating) || parsedRating <= 0 || parsedRating > 10) {
      return jsonResponse({ ok: false, error: "invalid min_rating" }, 400);
    }
    minRating = parsedRating;
  }
  const maxRuntimeRaw = url.searchParams.get("max_runtime");
  let maxRuntime: number | undefined;
  if (maxRuntimeRaw !== null && maxRuntimeRaw !== "") {
    const parsedRt = Number(maxRuntimeRaw);
    if (!Number.isInteger(parsedRt) || parsedRt < 15 || parsedRt > 400) {
      return jsonResponse({ ok: false, error: "invalid max_runtime" }, 400);
    }
    maxRuntime = parsedRt;
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "browse", 300))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  const { results, total_pages } = await browseTitles(env, {
    type,
    lang,
    origin,
    sort,
    page,
    collection: (collection as (typeof BROWSE_COLLECTIONS)[number]) || undefined,
    genre,
    year,
    minRating,
    maxRuntime,
  });
  return new Response(JSON.stringify({ ok: true, results, total_pages }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
      ...corsHeaders(),
    },
  });
}

// GET /api/tmdb?path=/movie/upcoming&lang=ar&append=translations
// Allowlisted TMDB proxy with KV caching so WebApp/TV never hit TMDB blocks.
async function handleApiTmdb(request: Request, env: Env, url: URL): Promise<Response> {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "tmdb", 300))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  return handleApiTmdbProxy(request, env, url);
}

// GET /api/top10-egypt -> Daily cached Top 10 in Egypt for Netflix, Shahid, Yango Play, WATCH IT.
async function handleApiTop10Egypt(request: Request, env: Env): Promise<Response> {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "top10", 300))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  const payload = await getEgyptTop10(env);
  return new Response(JSON.stringify({ ok: true, ...payload }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=1800",
      ...corsHeaders(),
    },
  });
}

// GET /api/search?q= — TMDB in ar + en-US merged/deduped, provider
// fallback when TMDB returns nothing. { ok, results, source }.
async function handleApiSearch(request: Request, env: Env, url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) {
    return jsonResponse({ ok: false, error: "missing q" }, 400);
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "search"))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  const { results, source } = await searchTitles(env, q);
  return jsonResponse({ ok: true, results, source }, 200);
}

// POST /api/bot-code { type, id, s?, e?, quality? } -> { ok, code }.
// Only issues a code for a title/episode/quality that actually resolves
// (same resolver as /api/resolve). Code is valid for 1 hour.
async function handleApiBotCode(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }

  const type = body?.type;
  const id = Number(body?.id);
  if (type !== "movie" && type !== "tv") {
    return jsonResponse({ ok: false, error: "invalid type" }, 400);
  }
  if (!Number.isInteger(id) || id <= 0) {
    return jsonResponse({ ok: false, error: "invalid id" }, 400);
  }
  const s = Number(body?.s);
  const e = Number(body?.e);
  const seasonNum = Number.isInteger(s) && s > 0 ? s : undefined;
  const episodeNum = Number.isInteger(e) && e > 0 ? e : undefined;

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "bot-code"))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }

  const resolved = await resolveServersByTmdb(env, type, id, seasonNum, episodeNum);
  if (!resolved || resolved.servers.length === 0) {
    return jsonResponse({ ok: false, error: "not_found" }, 404);
  }
  const qualities = resolved.servers[0].qualities;
  const requestedQuality = typeof body?.quality === "string" ? body.quality : undefined;
  const quality = requestedQuality
    ? qualities.find((q) => qualityMatches(q.quality, requestedQuality))
    : qualities[0];
  if (!quality) {
    return jsonResponse({ ok: false, error: "quality_not_found" }, 404);
  }

  // Generate a unique code (collision-checked in KV, up to 5 attempts).
  let code = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateBotCode();
    try {
      const existing = await env.CACHE?.get(botCodeKey(candidate));
      if (!existing) {
        code = candidate;
        break;
      }
    } catch {
      code = candidate;
      break;
    }
  }
  if (!code) {
    return jsonResponse({ ok: false, error: "try_again" }, 503);
  }

  const payload: BotCodePayload = {
    type,
    tmdbId: id,
    season: seasonNum,
    episode: episodeNum,
    quality: quality.quality,
  };
  if (!env.CACHE) {
    return jsonResponse({ ok: false, error: "cache_unavailable" }, 503);
  }
  try {
    await env.CACHE.put(botCodeKey(code), JSON.stringify(payload), {
      expirationTtl: BOT_CODE_TTL_SECONDS,
    });
  } catch {
    return jsonResponse({ ok: false, error: "try_again" }, 503);
  }
  return jsonResponse({ ok: true, code }, 200);
}

// TV remote: the phone controls the TV through KV.
// The TV shows a QR with a random 6-char session code; the phone scans it,
// opens the remote page, and every pick is POSTed here. The TV polls the
// GET endpoint every few seconds and plays the newest command it hasn't
// applied yet. Commands live 15 minutes in KV. Session codes are random;
// the worst a stranger who guessed one could do is make your TV play a
// film, and the stored value is only a play command (a TMDB id), nothing
// private.
const TV_COMMAND_TTL_SECONDS = 900;

function tvCommandKey(session: string): string {
  return `tv:${session}`;
}

function isValidTvSession(session: unknown): session is string {
  return typeof session === "string" && /^[A-Za-z0-9]{6}$/.test(session);
}

type TvCommand = {
  id: string; // unique per command, generated by the phone
  action: "play" | "toggle" | "close" | "seek" | "mute" | "next";
  type?: "movie" | "tv";
  tmdbId?: number;
  season?: number;
  episode?: number;
  delta?: number;
  ts: number;
};

// POST /api/tv-command { session, action, type?, id?, s?, e?, delta?, cmdId? }
// -> { ok: true, id }. The phone sends one POST per pick, so it shares
// the usual 30-requests-per-10-minutes bucket; the TV's poll (GET) is
// exempt — it fires every 10s and that bucket would cut it off within a
// minute.
async function handleApiTvCommandPost(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const session = body?.session;
  if (!isValidTvSession(session)) {
    return jsonResponse({ ok: false, error: "invalid session" }, 400);
  }
  const action = body?.action;
  if (
    action !== "play" &&
    action !== "toggle" &&
    action !== "close" &&
    action !== "seek" &&
    action !== "mute" &&
    action !== "next"
  ) {
    return jsonResponse({ ok: false, error: "invalid action" }, 400);
  }
  const cmd: TvCommand = {
    id:
      typeof body?.cmdId === "string" && body.cmdId
        ? body.cmdId.slice(0, 64)
        : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    action,
    ts: Date.now(),
  };
  if (action === "play") {
    const type = body?.type;
    const tmdbId = Number(body?.id);
    if (type !== "movie" && type !== "tv") {
      return jsonResponse({ ok: false, error: "invalid type" }, 400);
    }
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
      return jsonResponse({ ok: false, error: "invalid id" }, 400);
    }
    cmd.type = type;
    cmd.tmdbId = tmdbId;
    const s = Number(body?.s);
    const e = Number(body?.e);
    if (Number.isInteger(s) && s > 0) cmd.season = s;
    if (Number.isInteger(e) && e > 0) cmd.episode = e;
  } else if (action === "seek") {
    const delta = Number(body?.delta);
    if (!Number.isFinite(delta) || delta === 0 || delta < -600 || delta > 600) {
      return jsonResponse({ ok: false, error: "invalid delta" }, 400);
    }
    cmd.delta = delta;
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip, "tv-command"))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  if (!env.CACHE) {
    return jsonResponse({ ok: false, error: "cache_unavailable" }, 503);
  }
  try {
    await env.CACHE.put(tvCommandKey(session), JSON.stringify(cmd), {
      expirationTtl: TV_COMMAND_TTL_SECONDS,
    });
  } catch {
    return jsonResponse({ ok: false, error: "try_again" }, 503);
  }
  return jsonResponse({ ok: true, id: cmd.id }, 200);
}

// GET /api/tv-command?session=XXXXXX -> { ok: true, command } or
// { ok: false, error: "no_command" }. No rate limit (see above); the TV
// dedupes by command id, so a stored command is only applied once.
async function handleApiTvCommandGet(request: Request, env: Env, url: URL): Promise<Response> {
  const session = url.searchParams.get("session") || "";
  if (!isValidTvSession(session)) {
    return jsonResponse({ ok: false, error: "invalid session" }, 400);
  }
  try {
    const raw = await env.CACHE?.get(tvCommandKey(session));
    if (!raw) return jsonResponse({ ok: false, error: "no_command" }, 200);
    return jsonResponse({ ok: true, command: JSON.parse(raw) }, 200);
  } catch {
    return jsonResponse({ ok: false, error: "no_command" }, 200);
  }
}

// Simple per-isolate rate limit: max requests per IP per 10 min per bucket.
// Kept in isolate memory (not KV) so each request does not burn a KV write,
// which is capped at 1000/day on the free plan. Fails open on any error.
const RATE_LIMIT_WINDOW_MS = 600_000;
const rateLimitHits = new Map<string, { count: number; expiresAt: number }>();

async function checkResolveRateLimit(
  env: Env,
  ip: string,
  bucket = "resolve",
  limit = 30,
): Promise<boolean> {
  try {
    const now = Date.now();
    if (rateLimitHits.size > 2000) {
      for (const [k, v] of rateLimitHits) {
        if (v.expiresAt <= now) rateLimitHits.delete(k);
      }
      while (rateLimitHits.size > 4000) {
        const oldestKey = rateLimitHits.keys().next().value;
        if (oldestKey === undefined) break;
        rateLimitHits.delete(oldestKey);
      }
    }
    const key = `rl:${bucket}:${ip}`;
    const entry = rateLimitHits.get(key);
    if (!entry || entry.expiresAt <= now) {
      rateLimitHits.set(key, { count: 1, expiresAt: now + RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  } catch {
    return true;
  }
}

async function handleApiResolve(
  request: Request,
  env: Env,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response> {
  const type = url.searchParams.get("type");
  const idRaw = url.searchParams.get("id");
  const id = idRaw ? Number(idRaw) : Number.NaN;

  if (type !== "movie" && type !== "tv") {
    return jsonResponse({ ok: false, error: "invalid type" }, 400);
  }
  if (!idRaw || !Number.isInteger(id) || id <= 0) {
    return jsonResponse({ ok: false, error: "invalid id" }, 400);
  }

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkResolveRateLimit(env, ip))) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }

  const sRaw = url.searchParams.get("s");
  const eRaw = url.searchParams.get("e");
  const season = sRaw ? Number(sRaw) : undefined;
  const episode = eRaw ? Number(eRaw) : undefined;
  const seasonNum =
    season !== undefined && Number.isInteger(season) && season > 0 ? season : undefined;
  const episodeNum =
    episode !== undefined && Number.isInteger(episode) && episode > 0 ? episode : undefined;

  const publicBase = env.PUBLIC_BASE || url.origin;
  // Ad-free embed fallback (VidZee): plays inside a sandboxed iframe
  // (popups/redirects blocked). The unsandboxed "(ads)" servers are added
  // by the frontend.
  const embedServers = buildEmbedServers(type, id, seasonNum, episodeNum);

  const adminSettings = await getAdminSettings(env);
  const hasStremioAddons = parseStremioAddonUrls(adminSettings.stremioAddons).length > 0;
  const hasXtreamVod = Boolean(
    (adminSettings.xtreamHost || env.XTREAM_HOST || "").trim() &&
      (adminSettings.xtreamUser || env.XTREAM_USER || "").trim() &&
      (adminSettings.xtreamPass || env.XTREAM_PASS || "").trim(),
  );

  let tmdbMetaPromise: Promise<{ titles: string[]; year?: string }> | null = null;
  if (hasXtreamVod) {
    tmdbMetaPromise = fetchTmdbBasicMeta(env, type, id);
  }

  const [resolved, stremioServers, xtreamServers, tmdbMeta] = await Promise.all([
    resolveServersByTmdb(env, type, id, seasonNum, episodeNum),
    hasStremioAddons
      ? (async () => {
          const imdbId = await fetchImdbId(env, type, id);
          if (!imdbId) return [];
          return fetchStremioStreams(env, type, imdbId, seasonNum, episodeNum);
        })()
      : Promise.resolve([]),
    hasXtreamVod && tmdbMetaPromise
      ? (async () => {
          const meta = await tmdbMetaPromise;
          if (!meta.titles.length) return [];
          return resolveXtreamVodStreams(
            env,
            type,
            id,
            meta.titles,
            meta.year,
            seasonNum || 1,
            episodeNum || 1,
          );
        })()
      : Promise.resolve([]),
    tmdbMetaPromise || Promise.resolve({ titles: [] }),
  ]);

  if (!resolved && stremioServers.length === 0 && xtreamServers.length === 0) {
    // No validated native stream: top-level ok stays false so the frontend
    // falls back to the sandboxed embed servers unless imdb_id is missing.
    const hideEmbed = await isUnreliableTmdbEmbed(env, type, id);
    return jsonResponse({ ok: false, servers: hideEmbed ? [] : embedServers }, 404);
  }

  const displayTitle = resolved?.title || tmdbMeta.titles[0] || `TMDB ${id}`;

  // Sign one stream/download token per quality (tokens live 3h).
  // Expose raw `direct` URL on CORS-open CDN hosts (downet.net) so browsers can
  // stream ranges directly without burning Worker subrequest quota, while keeping
  // signed /stream?t=... as automatic fallback and dl=1 download filename carrier.
  const servers: Array<{
    name: string;
    qualities: Array<{
      quality: string;
      stream: string;
      direct?: string;
      download?: string;
      size?: string;
      hls?: boolean;
    }>;
  }> = [];

  for (const server of resolved?.servers || []) {
    const qualities: Array<{
      quality: string;
      stream: string;
      direct?: string;
      download?: string;
      size?: string;
      hls?: boolean;
    }> = [];
    for (const q of server.qualities) {
      const token = await signToken(
        {
          u: q.directVideoUrl,
          // The download file name: "Title" for movies, "Title S01E01"
          // for episodes — the /stream proxy turns this into the
          // Content-Disposition filename, which is what the browser
          // actually saves (the anchor's `download` attribute is ignored
          // cross-origin, so a bare title here made every episode of a
          // season download as the same "VisionQuest.mp4").
          n: downloadDisplayName(displayTitle, seasonNum, episodeNum),
          k: "mp4",
          e: Math.floor(Date.now() / 1000) + 3 * 3600,
        },
        env.SIGNING_SECRET,
      );
      const stream = `${publicBase}/stream?t=${encodeURIComponent(token)}`;
      qualities.push({
        quality: q.quality,
        stream,
        ...(isCorsDirectCdn(q.directVideoUrl) ? { direct: q.directVideoUrl } : {}),
        download: `${stream}&dl=1`,
        ...(q.size ? { size: q.size } : {}),
      });
    }
    servers.push({ name: server.name, qualities });
  }

  for (const xSrv of xtreamServers) {
    const qualities: Array<{
      quality: string;
      stream: string;
      direct?: string;
      download?: string;
      size?: string;
      hls?: boolean;
    }> = [];
    for (const q of xSrv.qualities) {
      const token = await signToken(
        {
          u: q.directVideoUrl,
          n: downloadDisplayName(displayTitle, seasonNum, episodeNum),
          k: "mp4",
          e: Math.floor(Date.now() / 1000) + 3 * 3600,
        },
        env.SIGNING_SECRET,
      );
      const stream = `${publicBase}/stream?t=${encodeURIComponent(token)}`;
      // Never expose raw `direct` for Xtream VOD: keep credentials hidden and
      // route through Worker /stream (.nip.io) so UAE viewers play without ISP blocks.
      qualities.push({
        quality: q.quality,
        stream,
        download: `${stream}&dl=1`,
      });
    }
    if (qualities.length) {
      servers.push({ name: xSrv.name, qualities });
    }
  }

  for (const sSrv of stremioServers) {
    const qualities: Array<{
      quality: string;
      stream: string;
      direct?: string;
      download?: string;
      size?: string;
      hls?: boolean;
    }> = [];
    for (const q of sSrv.qualities) {
      const token = await signToken(
        {
          u: q.directVideoUrl,
          n: downloadDisplayName(displayTitle, seasonNum, episodeNum),
          k: q.hls ? "hls" : "mp4",
          e: Math.floor(Date.now() / 1000) + 3 * 3600,
        },
        env.SIGNING_SECRET,
      );
      const stream = `${publicBase}/stream?t=${encodeURIComponent(token)}`;
      qualities.push({
        quality: q.quality,
        stream,
        ...(!q.hls ? { download: `${stream}&dl=1` } : {}),
        ...(q.hls ? { hls: true } : {}),
      });
    }
    if (qualities.length) {
      servers.push({ name: sSrv.name, qualities });
    }
  }

  if (!resolved?.unreliableEmbed) {
    servers.push(...embedServers);
  }

  // Top-level fields stay the default: best quality of the first server.
  const best = servers[0].qualities[0];
  if (resolved) {
    ctx?.waitUntil?.(
      archiveResolvedStreamD1(env, {
        type,
        id,
        s: seasonNum,
        e: episodeNum,
        title: resolved.title,
        servers: resolved.servers,
      }).catch(() => false),
    );
  }
  return jsonResponse(
    {
      ok: true,
      title: displayTitle,
      quality: best.quality,
      stream: best.stream,
      ...(best.direct ? { direct: best.direct } : {}),
      ...(best.download ? { download: best.download } : {}),
      ...(best.hls ? { hls: true } : {}),
      servers,
    },
    200,
  );
}

function isCorsDirectCdn(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    if (h === "downet.net" || h.endsWith(".downet.net")) return true;
    if ((h === "okprimeone.site" || h.endsWith(".okprimeone.site")) && (u.searchParams.get("i") === "0.0" || !u.searchParams.has("i"))) {
      return true;
    }
  } catch {}
  return false;
}

function escapeHtmlAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function extractShareTarget(
  url: URL,
): { type: "movie" | "tv"; id: number; s?: number; e?: number } | null {
  const movie = Number(url.searchParams.get("movie"));
  const tv = Number(url.searchParams.get("tv"));
  const typeParam = url.searchParams.get("type");
  const idParam = Number(url.searchParams.get("id"));
  const s = Number(url.searchParams.get("s"));
  const e = Number(url.searchParams.get("e"));
  const sValid = Number.isInteger(s) && s > 0 ? s : undefined;
  const eValid = Number.isInteger(e) && e > 0 ? e : undefined;

  if (Number.isInteger(movie) && movie > 0) return { type: "movie", id: movie };
  if (Number.isInteger(tv) && tv > 0) return { type: "tv", id: tv, s: sValid, e: eValid };
  if ((typeParam === "movie" || typeParam === "tv") && Number.isInteger(idParam) && idParam > 0) {
    return typeParam === "tv"
      ? { type: "tv", id: idParam, s: sValid, e: eValid }
      : { type: "movie", id: idParam };
  }
  return null;
}

interface OgMeta {
  title: string;
  overview: string;
  image: string;
}

async function fetchOgMeta(env: Env, type: "movie" | "tv", id: number): Promise<OgMeta | null> {
  const cacheKey = `og:v1:${type}:${id}`;
  try {
    const cached = await edgeGet(cacheKey, env.CACHE);
    if (cached) {
      const parsed = JSON.parse(cached) as OgMeta;
      if (parsed && parsed.title) return parsed;
    }
  } catch {
    /* ignore corrupt cache */
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const apiKey = encodeURIComponent(tmdbApiKey(env));
    const res = await fetch(`${TMDB_BASE}/${type}/${id}?api_key=${apiKey}&language=ar`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const title = String(data?.title || data?.name || "").trim();
    if (!title) return null;
    const overview = String(data?.overview || "").trim().slice(0, 220);
    const image = data?.backdrop_path
      ? `https://image.tmdb.org/t/p/w1280${data.backdrop_path}`
      : data?.poster_path
        ? `https://image.tmdb.org/t/p/w500${data.poster_path}`
        : "";
    const meta: OgMeta = { title, overview, image };
    try {
      await edgePut(cacheKey, JSON.stringify(meta), 86400, env.CACHE);
    } catch {
      /* ignore KV error */
    }
    return meta;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleWebappHtml(_request: Request, env: Env, url: URL): Promise<Response> {
  const target = extractShareTarget(url);
  if (!target) {
    return new Response(FILMATY_WEBAPP_HTML, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  }

  const meta = await fetchOgMeta(env, target.type, target.id);
  if (!meta) {
    return new Response(FILMATY_WEBAPP_HTML, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  }

  const epSuffix =
    target.type === "tv" && target.s && target.e
      ? ` - الموسم ${target.s} الحلقة ${target.e}`
      : "";
  const fullTitle = `${meta.title}${epSuffix} | فيلماتي`;
  const desc = meta.overview || `شاهد ${meta.title}${epSuffix} على فيلماتي`;
  const ogTags = [
    `<meta property="og:type" content="${target.type === "tv" ? "video.episode" : "video.movie"}">`,
    `<meta property="og:title" content="${escapeHtmlAttr(fullTitle)}">`,
    `<meta property="og:description" content="${escapeHtmlAttr(desc)}">`,
    ...(meta.image ? [`<meta property="og:image" content="${escapeHtmlAttr(meta.image)}">`] : []),
    `<meta property="og:url" content="${escapeHtmlAttr(url.toString())}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
  ].join("\n  ");

  const html = FILMATY_WEBAPP_HTML.replace("</head>", `  ${ogTags}\n</head>`);
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

async function handleApiProfileGet(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const username = normalizeUsername(
    url.searchParams.get("u") || url.searchParams.get("username"),
  );
  if (!username) {
    return jsonResponse({ ok: false, error: "invalid_username" }, 400);
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const pin = request.headers.get("x-filmaty-pin") || url.searchParams.get("p");
  const pinState = await checkProfilePin(env, username, pin, ip);
  if (pinState === "bad" || pinState === "too_many") {
    // Protected profile: never return data without the right PIN.
    return new Response(
      JSON.stringify({
        ok: true,
        exists: true,
        hasPin: true,
        locked: true,
        error: pinState === "too_many" ? "too_many" : "bad_pin",
        profile: emptyProfile(username),
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...corsHeaders(),
        },
      },
    );
  }
  const { exists, profile } = await getProfile(env, username);
  return new Response(JSON.stringify({ ok: true, exists, hasPin: pinState === "ok", profile }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(),
    },
  });
}

async function handleApiProfilePost(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const contentLen = Number(request.headers.get("content-length") || 0);
  if (contentLen > 262144) {
    return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
  }
  let body: any;
  try {
    const rawText = await request.text();
    if (rawText.length > 262144) {
      return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
    }
    body = JSON.parse(rawText);
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const username = normalizeUsername(body?.username ?? url.searchParams.get("u"));
  if (!username) {
    return jsonResponse({ ok: false, error: "invalid_username" }, 400);
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const pinState = await checkProfilePin(env, username, body?.pin, ip);
  if (pinState === "bad" || pinState === "too_many") {
    return jsonResponse(
      { ok: false, error: pinState === "too_many" ? "too_many" : "bad_pin", locked: true },
      403,
    );
  }
  // Set (first time) or change (already authenticated) the 4-digit PIN.
  const wantedPin = pinState === "ok" ? body?.newPin : body?.setPin;
  if (wantedPin !== undefined && wantedPin !== null && wantedPin !== "") {
    if (!isValidPin(wantedPin)) {
      return jsonResponse({ ok: false, error: "invalid_pin" }, 400);
    }
    await setProfilePin(env, username, wantedPin, ip);
  }
  const hasPin = pinState === "ok" || (await profileHasPin(env, username));
  const profile = await saveProfile(env, username, body || {});
  return new Response(JSON.stringify({ ok: true, hasPin, profile }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(),
    },
  });
}

const IMG_SIZES = new Set(["w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "original"]);

async function handleImageProxy(url: URL): Promise<Response> {
  const m = url.pathname.match(/^\/img\/(w\d+|original)\/([A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp))$/);
  if (!m || !IMG_SIZES.has(m[1])) return new Response("Bad image path", { status: 400 });
  const upstream = `https://image.tmdb.org/t/p/${m[1]}/${m[2]}`;
  try {
    const res = await fetch(upstream, {
      cf: { cacheEverything: true, cacheTtl: 30 * 86400 },
      signal: AbortSignal.timeout(15000),
    } as RequestInit);
    if (!res.ok) return new Response("Image not found", { status: res.status === 404 ? 404 : 502 });
    return new Response(res.body, {
      headers: {
        "content-type": res.headers.get("content-type") || "image/jpeg",
        "cache-control": "public, max-age=2592000, immutable",
        "access-control-allow-origin": "*",
      },
    });
  } catch {
    return new Response("Image upstream error", { status: 502 });
  }
                                }
