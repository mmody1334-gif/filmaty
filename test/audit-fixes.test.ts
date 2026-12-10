import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker from "../src/index.ts";
import { signToken, verifyToken } from "../src/engine/token.ts";
import { handleStreamProxy, rewriteHlsPlaylist, rewritePublicIpv4ToNipIo } from "../src/engine/proxy.ts";
import { handleTelegramUpdate } from "../src/telegram/handlers.ts";
import { renderPlayerHtml } from "../src/player/html.ts";
import { isAllowedSubtitleUrl, srtToVtt } from "../src/engine/subtitles.ts";
import { extractPlayableStremioStreams, parseStremioAddonUrls } from "../src/engine/stremio.ts";
import { matchXtreamMovies, pickXtreamSeriesEpisode, stripXtreamPrefix } from "../src/engine/xtream-vod.ts";

const SECRET = "test-secret-key-at-least-32-characters-long";
const BASE = "https://filmaty.hudhaifa-bio.workers.dev";

test("HLS playlist rewriting produces HMAC tokens verified by verifyToken and preserves Referer", async () => {
  const m3u8 = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin"',
    "#EXTINF:6.0,",
    "seg-001.ts",
    "",
  ].join("\n");

  const rewritten = await rewriteHlsPlaylist(
    m3u8,
    "https://cdn.example.com/hls/master.m3u8",
    BASE,
    SECRET,
    "https://ref.example.com/watch",
    "Test Movie",
  );

  const tokens = [...rewritten.matchAll(/\/stream\?t=([^"\s]+)/g)].map((m) =>
    decodeURIComponent(m[1]),
  );
  assert.equal(tokens.length, 2, "expected key URI and segment URI to be tokenized");
  assert.ok(!tokens[0].endsWith(".hls") && !tokens[1].endsWith(".hls"));

  const keyPayload = await verifyToken(tokens[0], SECRET);
  assert.equal(keyPayload?.u, "https://cdn.example.com/key.bin");
  assert.equal(keyPayload?.r, "https://ref.example.com/watch");

  const segPayload = await verifyToken(tokens[1], SECRET);
  assert.equal(segPayload?.u, "https://cdn.example.com/hls/seg-001.ts");
  assert.equal(segPayload?.r, "https://ref.example.com/watch");
});

test("stream proxy rejects non-GET/HEAD methods and non-HTTP(S) schemes", async () => {
  const tok = await signToken(
    { u: "file:///etc/passwd", n: "bad", k: "mp4", e: Math.floor(Date.now() / 1000) + 3600 },
    SECRET,
  );
  const badMethod = await handleStreamProxy(
    new Request(`${BASE}/stream?t=${encodeURIComponent(tok)}`, { method: "POST" }),
    SECRET,
  );
  assert.equal(badMethod.status, 405);

  const badScheme = await handleStreamProxy(
    new Request(`${BASE}/stream?t=${encodeURIComponent(tok)}`, { method: "GET" }),
    SECRET,
  );
  assert.equal(badScheme.status, 400);
});

test("handleCallbackQuery enforces OWNER_IDS", async () => {
  const calls: Array<{ method: string; body: any }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: any, init?: any) => {
    const url = String(input);
    const method = url.split("/").pop() || "";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  };
  try {
    const env = {
      BOT_TOKEN: "123:ABC",
      SIGNING_SECRET: SECRET,
      OWNER_IDS: "111222333",
    } as any;

    await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb1",
          from: { id: 999888777 },
          data: "cmd:archive",
          message: { chat: { id: 999888777 }, message_id: 10 },
        },
      },
      env,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "answerCallbackQuery");
    assert.equal(calls[0].body.show_alert, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("renderPlayerHtml rejects javascript: embed URLs and places src on <video>", () => {
  const embedHtml = renderPlayerHtml({
    title: "XSS Test",
    streamUrl: "javascript:alert(1)",
    kind: "embed",
  });
  assert.ok(!embedHtml.includes("javascript:alert(1)"), "must strip javascript: scheme");

  const mp4Html = renderPlayerHtml({
    title: "Direct Fallback",
    streamUrl: "https://worker.test/stream?t=abc",
    directUrl: "https://cdn.example.com/video.mp4",
    kind: "mp4",
  });
  assert.ok(mp4Html.includes('<video id="videoPlayer" src="https://cdn.example.com/video.mp4"'));
  assert.ok(!mp4Html.includes("<source src="), "must set src directly on <video> so error events fire");
});

test("Tv/index.html checks data.locked and Tv/remote/index.html passes type on top tab", () => {
  const tvHtml = readFileSync(join(process.cwd(), "Tv", "index.html"), "utf-8");
  assert.ok(tvHtml.includes("if (data.locked)"), "Tv/index.html must check data.locked before overwriting stores");

  const remoteHtml = readFileSync(join(process.cwd(), "Tv", "remote", "index.html"), "utf-8");
  assert.ok(
    remoteHtml.includes("tab === 'top') loadBrowse({ type: 'movie', sort: 'top_rated'"),
    "Tv/remote top tab must pass type param",
  );
});

test("GET /api/profile accepts X-Filmaty-Pin header and isolates PIN lockouts per IP", async () => {
  const kv = new Map<string, string>();
  const env = {
    SIGNING_SECRET: SECRET,
    BOT_TOKEN: "t",
    TMDB_KEY: "k",
    PUBLIC_BASE: BASE,
    CACHE: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
    },
  } as any;

  await worker.fetch(
    new Request(`${BASE}/api/profile`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "cf-connecting-ip": "1.1.1.1" },
      body: JSON.stringify({ username: "ali", setPin: "4321" }),
    }),
    env,
    {} as any,
  );

  // Attacker IP hits lockout limit
  for (let i = 0; i < 8; i++) {
    await worker.fetch(
      new Request(`${BASE}/api/profile?u=ali`, {
        headers: { "cf-connecting-ip": "9.9.9.9", "X-Filmaty-Pin": `100${i}` },
      }),
      env,
      {} as any,
    );
  }

  // Legitimate IP with X-Filmaty-Pin still succeeds
  const okRes = await worker.fetch(
    new Request(`${BASE}/api/profile?u=ali`, {
      headers: { "cf-connecting-ip": "1.1.1.1", "X-Filmaty-Pin": "4321" },
    }),
    env,
    {} as any,
  );
  const okBody = (await okRes.json()) as any;
  assert.equal(okBody.locked, undefined);
  assert.equal(okBody.hasPin, true);
});

test("GET /api/matches normalizes ESPN scoreboard and GET /api/live-channels parses LIVE_CHANNELS_JSON", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = String(input);
    if (url.includes("site.api.espn.com")) {
      return new Response(
        JSON.stringify({
          events: [
            {
              id: "m1",
              date: "2026-12-09T19:00Z",
              season: { slug: "uefa.champions" },
              status: { displayClock: "65'", type: { state: "in", shortDetail: "65'" } },
              competitions: [
                {
                  competitors: [
                    { homeAway: "home", score: "2", team: { displayName: "Real Madrid", shortDisplayName: "RMA", logo: "https://a.espncdn.com/rma.png" } },
                    { homeAway: "away", score: "1", team: { displayName: "Bayern", shortDisplayName: "BAY", logo: "https://a.espncdn.com/bay.png" } },
                  ],
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const env = {
      SIGNING_SECRET: SECRET,
      BOT_TOKEN: "t",
      TMDB_KEY: "k",
      PUBLIC_BASE: BASE,
      LIVE_CHANNELS_JSON: JSON.stringify([
        { id: "c1", name: "Sports 1", url: "https://example.com/live.m3u8", kind: "hls" },
        { id: "bad", name: "Bad", url: "javascript:alert(1)" },
      ]),
    } as any;

    const mRes = await worker.fetch(new Request(`${BASE}/api/matches?date=20261209`), env, {} as any);
    assert.equal(mRes.status, 200);
    const mBody = (await mRes.json()) as any;
    assert.equal(mBody.ok, true);
    assert.equal(mBody.matches.length, 1);
    assert.equal(mBody.matches[0].league, "دوري أبطال أوروبا");
    assert.equal(mBody.matches[0].state, "in");
    assert.equal(mBody.matches[0].home.score, "2");

    const cRes = await worker.fetch(new Request(`${BASE}/api/live-channels`), env, {} as any);
    assert.equal(cRes.status, 200);
    const cBody = (await cRes.json()) as any;
    assert.equal(cBody.channels.length, 1);
    assert.equal(cBody.channels[0].name, "Sports 1");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("GET /api/live-channels hides credentials and GET /api/live-play returns signed stream URL", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = String(input);
    if (url.includes("action=get_live_streams")) {
      return new Response(
        JSON.stringify([{ stream_id: 101, name: "Sport HD", category_id: "5", stream_icon: "https://img.test/s.png" }]),
        { status: 200 },
      );
    }
    if (url.includes("action=get_live_categories")) {
      return new Response(JSON.stringify([{ category_id: "5", category_name: "Sports" }]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const env = {
      SIGNING_SECRET: SECRET,
      BOT_TOKEN: "t",
      TMDB_KEY: "k",
      PUBLIC_BASE: BASE,
      XTREAM_HOST: "http://xt.example.com",
      XTREAM_USER: "u1",
      XTREAM_PASS: "p1",
    } as any;
    const res = await worker.fetch(new Request(`${BASE}/api/live-channels`), env, {} as any);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.channels.length, 1);
    assert.equal(body.channels[0].id, "xt-101");
    assert.equal(body.channels[0].name, "Sport HD");
    assert.equal(body.channels[0].group, "Sports");
    assert.equal(body.channels[0].url, undefined, "credentials must never be exposed in /api/live-channels");

    const playRes = await worker.fetch(new Request(`${BASE}/api/live-play?id=xt-101&name=Sport`), env, {} as any);
    assert.equal(playRes.status, 200);
    const playBody = (await playRes.json()) as any;
    assert.ok(playBody.stream.startsWith(`${BASE}/stream?t=`));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("handleStreamProxy resolves redirects for M3U8 and streams binary .ts segments untouched", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = String(input);
    if (url === "http://lb.example.com/live/u/p/10.m3u8") {
      const r = new Response("#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n", {
        status: 200,
        headers: { "content-type": "application/x-mpegurl" },
      });
      Object.defineProperty(r, "url", { value: "http://edge2.example.com/hls/10.m3u8" });
      return r;
    }
    if (url === "http://edge2.example.com/hls/seg0.ts") {
      const tsBytes = new Uint8Array([0x47, 0x40, 0x00, 0x10]);
      return new Response(tsBytes, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("unexpected: " + url, { status: 404 });
  };
  try {
    const tok = await signToken(
      { u: "http://lb.example.com/live/u/p/10.m3u8", n: "Live", k: "hls", e: Math.floor(Date.now() / 1000) + 3600 },
      SECRET,
    );
    const m3u8Res = await handleStreamProxy(new Request(`${BASE}/stream?t=${encodeURIComponent(tok)}`), SECRET);
    assert.equal(m3u8Res.status, 200);
    const playlist = await m3u8Res.text();
    const segLine = playlist.split("\n").find((l) => l.startsWith(`${BASE}/stream?t=`));
    assert.ok(segLine, "expected rewritten segment proxy URL");

    const segTok = decodeURIComponent(new URL(segLine).searchParams.get("t") || "");
    const segPayload = await verifyToken(segTok, SECRET);
    assert.equal(segPayload?.u, "http://edge2.example.com/hls/seg0.ts", "must resolve relative segment against redirected edge host");
    assert.equal(segPayload?.k, "mp4");

    const segRes = await handleStreamProxy(new Request(segLine), SECRET);
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers.get("content-type"), "video/mp2t");
    const segBuf = new Uint8Array(await segRes.arrayBuffer());
    assert.deepEqual([...segBuf], [0x47, 0x40, 0x00, 0x10]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Admin login, KV settings persistence, secret masking, and public settings", async () => {
  const kv = new Map<string, string>();
  const env = {
    SIGNING_SECRET: SECRET,
    BOT_TOKEN: "t",
    TMDB_KEY: "k",
    PUBLIC_BASE: BASE,
    ADMIN_USER: "Megoooo",
    ADMIN_PASS: "195800",
    CACHE: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
    },
  } as any;

  const badLogin = await worker.fetch(
    new Request(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "Megoooo", password: "wrong" }),
    }),
    env,
    {} as any,
  );
  assert.equal(badLogin.status, 401);

  const okLogin = await worker.fetch(
    new Request(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "megoooo", password: "195800" }),
    }),
    env,
    {} as any,
  );
  assert.equal(okLogin.status, 200);
  const { token } = (await okLogin.json()) as any;
  assert.ok(token);

  const unauth = await worker.fetch(new Request(`${BASE}/api/admin/settings`), env, {} as any);
  assert.equal(unauth.status, 401);

  const saveRes = await worker.fetch(
    new Request(`${BASE}/api/admin/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        xtreamHost: "https://xt.example.com",
        xtreamUser: "u9",
        xtreamPass: "secret9",
        siteTitle: "فيلماتي برو",
        minNativeVersionCode: 14,
        forceUpdateMessage: "تحديث ضروري لتشغيل البث",
        latestChangelog: "- إصلاح البث\n- دعم Stremio",
      }),
    }),
    env,
    {} as any,
  );
  assert.equal(saveRes.status, 200);
  const savedBody = (await saveRes.json()) as any;
  assert.equal(savedBody.settings.xtreamPass, "••••");
  assert.equal(savedBody.settings.hasXtreamPass, true);

  const pubRes = await worker.fetch(new Request(`${BASE}/api/public-settings`), env, {} as any);
  assert.equal(pubRes.status, 200);
  const pubBody = (await pubRes.json()) as any;
  assert.equal(pubBody.settings.siteTitle, "فيلماتي برو");
  assert.equal(pubBody.settings.minNativeVersionCode, 14);
  assert.equal(pubBody.settings.forceUpdateMessage, "تحديث ضروري لتشغيل البث");
  assert.ok(pubBody.settings.latestChangelog.includes("دعم Stremio"));
  assert.equal(pubBody.settings.xtreamPass, undefined);
  assert.equal(pubBody.settings.xtreamUser, undefined);
});

test("srtToVtt normalizes 1-digit hours/ms and strips ASS/font/bidi controls", () => {
  const rawSrt =
    "\uFEFF1\r\n0:01:02,5 --> 0:01:05,75\r\n\u202B{\\an8}<font color=\"#fff\">مرحباً بكم</font>\u202C\r\n";
  const vtt = srtToVtt(rawSrt);
  assert.ok(vtt.includes("00:01:02.500 --> 00:01:05.750"));
  assert.ok(vtt.includes("مرحباً بكم"));
  assert.equal(vtt.includes("{\\an8}"), false);
  assert.equal(vtt.includes("<font"), false);
  assert.equal(vtt.includes("\u202B"), false);
});

test("isAllowedSubtitleUrl supports extraHosts while blocking private IPs and insecure schemes", () => {
  assert.equal(isAllowedSubtitleUrl("https://custom-subs.example.com/a.srt"), null);
  assert.ok(
    isAllowedSubtitleUrl("https://custom-subs.example.com/a.srt", ["custom-subs.example.com"]),
  );
  assert.equal(isAllowedSubtitleUrl("http://custom-subs.example.com/a.srt", ["custom-subs.example.com"]), null);
  assert.equal(isAllowedSubtitleUrl("https://127.0.0.1/a.srt", ["127.0.0.1"]), null);
  assert.equal(isAllowedSubtitleUrl("https://192.168.1.5/a.srt", ["192.168.1.5"]), null);
});

test("Stremio addon URL parser and playable stream filter enforce HTTPS/SSRF and skip P2P infoHash", () => {
  const parsed = parseStremioAddonUrls(
    [
      "https://addon-one.example.com/manifest.json",
      "https://addon-one.example.com/",
      "http://insecure.example.com/manifest.json",
      "https://localhost/manifest.json",
      "https://10.0.0.5/manifest.json",
      "https://user:pass@evil.example.com/manifest.json",
      "https://addon-two.example.com/sub/manifest.json",
    ].join("\n"),
  );
  assert.deepEqual(parsed, [
    "https://addon-one.example.com",
    "https://addon-two.example.com/sub",
  ]);

  const streams = extractPlayableStremioStreams(
    [
      { name: "Torrent 1080p", infoHash: "abcdef123456" },
      { name: "Direct HD", title: "Movie 1080p", url: "https://cdn.example.com/video.mp4" },
      { name: "HLS Live", title: "HLS 720p", url: "https://cdn.example.com/master.m3u8" },
      { name: "Bad Local", url: "https://127.0.0.1/video.mp4" },
      { name: "Bad HTTP", url: "http://cdn.example.com/video.mp4" },
    ],
    "addon-one.example.com",
  );
  assert.equal(streams.length, 2);
  assert.deepEqual(streams[0], { quality: "1080p", directVideoUrl: "https://cdn.example.com/video.mp4" });
  assert.deepEqual(streams[1], { quality: "720p", directVideoUrl: "https://cdn.example.com/master.m3u8", hls: true });
});

test("Frontend HTML includes subtitle lifecycle fixes and Stremio addon settings", () => {
  const html = readFileSync(join(process.cwd(), "index.html"), "utf8");
  assert.ok(html.includes("embedSubStop(true)"));
  assert.ok(html.includes("esOffset"));
  assert.ok(html.includes("bottom-16 sm:bottom-20"));
  assert.ok(html.includes("admStremioAddons"));
  assert.ok(html.includes("btnTestStremio"));
  assert.ok(html.includes("admMinNativeVer"));
  assert.ok(html.includes("admChangelog"));
  const getAppMatch = html.match(/<a\s+id="getAppBtn"[\s\S]*?<\/a>/);
  assert.ok(getAppMatch, "expected #getAppBtn in header");
  assert.ok(getAppMatch[0].includes("releases/download/native-latest/filmaty-native.apk"));
  assert.ok(getAppMatch[0].includes("تحميل التطبيق"));
  assert.ok(!/\bhidden\b/.test(getAppMatch[0]), "#getAppBtn should be visible by default");
});

test("rewritePublicIpv4ToNipIo and handleStreamProxy convert Xtream raw-IP 302 redirects to .nip.io", async () => {
  assert.equal(
    rewritePublicIpv4ToNipIo("http://103.205.17.233:7355/live/u/p/28242.m3u8?token=abc"),
    "http://103.205.17.233.nip.io:7355/live/u/p/28242.m3u8?token=abc",
  );
  assert.equal(rewritePublicIpv4ToNipIo("http://pro.example.com:7355/live/u/p/28242.m3u8"), "http://pro.example.com:7355/live/u/p/28242.m3u8");
  assert.equal(rewritePublicIpv4ToNipIo("http://127.0.0.1:8080/a.m3u8"), "http://127.0.0.1:8080/a.m3u8");

  const origFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = async (input: any) => {
    const url = String(input);
    fetched.push(url);
    if (url === "http://pro.example.com:7355/live/u/p/28242.m3u8") {
      return new Response("", {
        status: 302,
        headers: { location: "http://103.205.17.233:7355/live/u/p/28242.m3u8?token=tok1" },
      });
    }
    if (url === "http://103.205.17.233.nip.io:7355/live/u/p/28242.m3u8?token=tok1") {
      return new Response("#EXTM3U\n#EXTINF:10.0,\n/hls/hash/28242_1.ts\n", {
        status: 200,
        headers: { "content-type": "application/x-mpegurl" },
      });
    }
    if (url === "http://103.205.17.233.nip.io:7355/hls/hash/28242_1.ts") {
      return new Response(new Uint8Array([0x47, 0x40]), {
        status: 200,
        headers: { "content-type": "video/mp2t" },
      });
    }
    return new Response("unexpected: " + url, { status: 404 });
  };

  try {
    const tok = await signToken(
      { u: "http://pro.example.com:7355/live/u/p/28242.m3u8", n: "Live", k: "hls", e: Math.floor(Date.now() / 1000) + 3600 },
      SECRET,
    );
    const res = await handleStreamProxy(new Request(`${BASE}/stream?t=${encodeURIComponent(tok)}`), SECRET);
    assert.equal(res.status, 200);
    const playlist = await res.text();
    const segUrl = playlist.split("\n").find((l) => l.startsWith(`${BASE}/stream?t=`));
    assert.ok(segUrl, "expected tokenized segment URL");

    const segTok = decodeURIComponent(new URL(segUrl).searchParams.get("t") || "");
    const segPayload = await verifyToken(segTok, SECRET);
    assert.equal(segPayload?.u, "http://103.205.17.233.nip.io:7355/hls/hash/28242_1.ts");

    const segRes = await handleStreamProxy(new Request(segUrl), SECRET);
    assert.equal(segRes.status, 200);
    assert.deepEqual(fetched, [
      "http://pro.example.com:7355/live/u/p/28242.m3u8",
      "http://103.205.17.233.nip.io:7355/live/u/p/28242.m3u8?token=tok1",
      "http://103.205.17.233.nip.io:7355/hls/hash/28242_1.ts",
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Xtream VOD prefix stripping, movie matching priority, and series episode lookup", () => {
  assert.deepEqual(stripXtreamPrefix("FR| Interstellar (2014)"), { clean: "Interstellar (2014)", langScore: 0 });
  assert.deepEqual(stripXtreamPrefix("EN| Interstellar (2014)"), { clean: "Interstellar (2014)", langScore: 10 });

  const idx = [
    { id: 101, name: "FR| Interstellar (2014)", norm: "interstellar", ls: 0, yr: "2014", ext: "mp4" },
    { id: 102, name: "EN| 4K| Interstellar (2014)", norm: "interstellar", ls: 10, yr: "2014", ext: "mp4", tmdb: "157336" },
    { id: 103, name: "Interstellar (1999)", norm: "interstellar", ls: 10, yr: "1999", ext: "mp4" },
  ];
  const matched = matchXtreamMovies(idx, 157336, ["Interstellar"], "2014", {
    host: "http://xt.example.com:7355",
    user: "u1",
    pass: "p1",
  });
  assert.ok(matched.length >= 1);
  assert.equal(matched[0].quality, "4K UHD");
  assert.ok(matched[0].directVideoUrl.endsWith("/movie/u1/p1/102.mp4"));

  const ep = pickXtreamSeriesEpisode(
    {
      episodes: {
        "1": [
          { id: "501", episode_num: 1, container_extension: "mp4" },
          { id: "502", episode_num: 2, container_extension: "mkv" },
        ],
      },
    },
    1,
    2,
  );
  assert.deepEqual(ep, { id: "502", ext: "mkv" });
});

test("handleStreamProxy bypasses subrequest cache, forwards Range across 302 .nip.io redirect, and infers MKV type", async () => {
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; cache?: string; range?: string; enc?: string }> = [];
  globalThis.fetch = async (input: any, init?: RequestInit) => {
    const url = String(input);
    const hdrs = (init?.headers || {}) as Record<string, string>;
    calls.push({
      url,
      cache: (init as { cache?: string } | undefined)?.cache,
      range: hdrs["Range"] || hdrs["range"],
      enc: hdrs["Accept-Encoding"] || hdrs["accept-encoding"],
    });
    if (url === "http://pro.example.com:7355/series/u/p/274793.mkv") {
      return new Response("", {
        status: 302,
        headers: { location: "http://95.217.115.245:7355/series/u/p/274793.mkv" },
      });
    }
    if (url === "http://95.217.115.245.nip.io:7355/series/u/p/274793.mkv") {
      return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-3/803605897",
          "content-length": "4",
          "accept-ranges": "bytes",
          "cache-control": "public, max-age=3600",
        },
      });
    }
    return new Response("unexpected", { status: 404 });
  };

  try {
    const tok = await signToken(
      { u: "http://pro.example.com:7355/series/u/p/274793.mkv", n: "Dexter", k: "mp4", e: Math.floor(Date.now() / 1000) + 3600 },
      SECRET,
    );
    const res = await handleStreamProxy(
      new Request(`${BASE}/stream?t=${encodeURIComponent(tok)}`, {
        headers: { Range: "bytes=0-3" },
      }),
      SECRET,
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), "bytes 0-3/803605897");
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("content-type"), "video/x-matroska");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cache, "no-store");
    assert.equal(calls[0].range, "bytes=0-3");
    assert.equal(calls[0].enc, "identity");
    assert.equal(calls[1].url, "http://95.217.115.245.nip.io:7355/series/u/p/274793.mkv");
    assert.equal(calls[1].cache, "no-store");
    assert.equal(calls[1].range, "bytes=0-3");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("handleStreamProxy sets accept-ranges: none when upstream ignores Range with 200", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response("full", {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "4", "accept-ranges": "bytes" },
    });
  try {
    const tok = await signToken(
      { u: "https://cdn.example.com/movie.mp4", n: "Movie", k: "mp4", e: Math.floor(Date.now() / 1000) + 3600 },
      SECRET,
    );
    const res = await handleStreamProxy(
      new Request(`${BASE}/stream?t=${encodeURIComponent(tok)}`, { headers: { Range: "bytes=10-20" } }),
      SECRET,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("accept-ranges"), "none");
    assert.equal(res.headers.get("cache-control"), "no-store");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("HEAD /api/subtitles returns status and headers with empty body instead of 404", async () => {
  const res = await worker.fetch(
    new Request(`${BASE}/api/subtitles?type=movie&id=278`, { method: "HEAD" }),
    { SIGNING_SECRET: SECRET, TMDB_KEY: "dummy" } as any,
    { waitUntil() {}, passThroughOnException() {} } as any,
  );
  assert.notEqual(res.status, 404);
  const body = await res.text();
  assert.equal(body, "");
});
