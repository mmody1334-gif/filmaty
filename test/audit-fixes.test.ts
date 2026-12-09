import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker from "../src/index.ts";
import { signToken, verifyToken } from "../src/engine/token.ts";
import { handleStreamProxy, rewriteHlsPlaylist } from "../src/engine/proxy.ts";
import { handleTelegramUpdate } from "../src/telegram/handlers.ts";
import { renderPlayerHtml } from "../src/player/html.ts";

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
  assert.equal(pubBody.settings.xtreamPass, undefined);
  assert.equal(pubBody.settings.xtreamUser, undefined);
});
