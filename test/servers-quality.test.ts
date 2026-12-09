import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { resolveServersByTmdb } from "../src/engine/resolve.ts";
import { AkwamProvider } from "../src/providers/akwam.ts";
import { verifyToken } from "../src/engine/token.ts";

const SECRET = "test-secret-key-at-least-32-characters-long";
const BASE = "https://filmaty.hudhaifa-bio.workers.dev";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockEnv() {
  const map = new Map<string, string>();
  return {
    map,
    env: {
      BOT_TOKEN: "test-bot-token",
      SIGNING_SECRET: SECRET,
      TMDB_KEY: "test-tmdb-key",
      PUBLIC_BASE: BASE,
      CACHE: {
        get: async (k: string) => map.get(k) ?? null,
        put: async (k: string, v: string) => {
          map.set(k, v);
        },
        delete: async (k: string) => {
          map.delete(k);
        },
      },
    } as any,
  };
}

// Mocked network for the multi-quality Interstellar scenario: TMDB knows
// Interstellar; the embed provider's vidsrc page lists 480p/720p/1080p
// files; validation probes answer 206 video/mp4 except for URLs on
// dead.downet.net (526). Every other provider returns an empty page.
function installQualityMock(opts: { dead1080?: boolean; allDead?: boolean } = {}) {
  const originalFetch = globalThis.fetch;
  const host = (q: string) =>
    opts.allDead || (opts.dead1080 && q === "1080p") ? "dead" : "s204d1";
  const vidsrcHtml = `
    <html><body>
      <video>
        <source src="https://${host("480p")}.downet.net/download/123/Interstellar.480p.mp4">
        <source src="https://${host("720p")}.downet.net/download/123/Interstellar.720p.mp4">
        <source src="https://${host("1080p")}.downet.net/download/123/Interstellar.1080p.mp4">
      </video>
    </body></html>
  `;
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes("api.themoviedb.org/3/movie/157336")) {
      return jsonResponse({
        id: 157336,
        title: "Interstellar",
        original_title: "Interstellar",
        release_date: "2014-11-05",
      });
    }
    if (url.includes("api.themoviedb.org/3/movie/")) {
      return new Response(JSON.stringify({ status_message: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.themoviedb.org")) {
      return jsonResponse({ results: [] });
    }
    // Resolution must follow a real, matched provider entry. A generated
    // title-only embed is not evidence of inventory or identity.
    if (url.includes("akwam.ss/search")) {
      return new Response('<div class="entry-box"><h3 class="entry-title"><a href="https://akwam.ss/movie/777/interstellar">Interstellar (2014)</a></h3></div>');
    }
    if (url.includes("akwam.ss/movie/777")) {
      return new Response('<h1 class="entry-title">Interstellar</h1><a href="https://akwam.ss/watch/555/777/interstellar">1080p</a>');
    }
    if (url.includes("akwam.ss/watch/555") || url.includes("vidsrc.to") || url.includes("vidsrc.me") || url.includes("streamwish.to")) {
      return new Response(vidsrcHtml, { status: 200, headers: { "Content-Type": "text/html" } });
    }
    if (url.includes("dead.downet.net")) {
      return new Response("Cloudflare 526 error page", {
        status: 526,
        headers: { "Content-Type": "text/html" },
      });
    }
    if (url.includes("downet.net")) {
      return new Response("x", {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": "bytes 0-0/441957985",
          "Content-Length": "1",
        },
      });
    }
    return new Response("", { status: 200, headers: { "Content-Type": "text/html" } });
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test("Akwam resolveStreams returns all qualities best-first", async () => {
  const restore = installQualityMock();
  try {
    const streams = await new AkwamProvider().resolveStreams("https://vidsrc.to/embed/movie?title=Interstellar");
    assert.equal(streams.length, 3);
    assert.deepEqual(
      streams.map((s) => s.quality),
      ["1080p FHD", "720p HD", "480p SD"],
    );
    assert.ok(streams[0].directVideoUrl.includes("1080p"));
    assert.ok(streams[2].directVideoUrl.includes("480p"));
  } finally {
    restore();
  }
});

test("resolveServersByTmdb lists all validated qualities on the native server", async () => {
  const restore = installQualityMock();
  const { env } = mockEnv();
  try {
    const result = await resolveServersByTmdb(env, "movie", 157336);
    assert.ok(result, "expected a resolved result");
    assert.equal(result!.title, "Interstellar");
    assert.equal(result!.servers.length, 1);
    assert.deepEqual(
      result!.servers[0].qualities.map((q) => q.quality),
      ["1080p FHD", "720p HD", "480p SD"],
    );
    assert.ok(result!.servers[0].qualities[0].directVideoUrl.includes("1080p"));
  } finally {
    restore();
  }
});

test("a dead quality is excluded and the next best becomes default", async () => {
  const restore = installQualityMock({ dead1080: true });
  const { env } = mockEnv();
  try {
    const result = await resolveServersByTmdb(env, "movie", 157336);
    assert.ok(result, "expected a resolved result");
    assert.deepEqual(
      result!.servers[0].qualities.map((q) => q.quality),
      ["720p HD", "480p SD"],
    );
  } finally {
    restore();
  }
});

test("GET /api/resolve returns servers (native multi-quality + embedwave) and best as default", async () => {
  const restore = installQualityMock();
  const { env } = mockEnv();
  try {
    const res = await worker.fetch(
      new Request(`${BASE}/api/resolve?type=movie&id=157336`),
      env,
      {} as any,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.ok, true);
    assert.equal(body.title, "Interstellar");
    // Top-level fields stay the default = best quality of the first server.
    assert.equal(body.quality, "1080p FHD");
    const token = new URL(body.stream).searchParams.get("t")!;
    const payload = await verifyToken(token, SECRET);
    assert.ok(payload);
    assert.ok(payload!.u.includes("1080p"));

    assert.equal(body.servers.length, 1);
    assert.equal(body.servers[0].qualities.length, 3);
    for (const q of body.servers[0].qualities) {
      assert.ok(q.stream.startsWith(`${BASE}/stream?t=`));
      assert.ok(q.download.startsWith(`${BASE}/stream?t=`));
      assert.ok(q.download.endsWith("&dl=1"));
    }
    assert.ok(body.servers.every((s: any) => !s.embed));
  } finally {
    restore();
  }
});

test("no validated native stream: upstream error signals retry and never invents embeds", async () => {
  const restore = installQualityMock({ allDead: true });
  const { env } = mockEnv();
  try {
    const res = await worker.fetch(
      new Request(`${BASE}/api/resolve?type=movie&id=157336`),
      env,
      {} as any,
    );
    assert.equal(res.status, 503);
    const body = (await res.json()) as any;
    assert.equal(body.ok, false);
    assert.equal(body.error, "upstream_unavailable");
    assert.deepEqual(body.servers, []);
  } finally {
    restore();
  }
});
