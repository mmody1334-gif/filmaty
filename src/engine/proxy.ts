import { signToken, verifyToken, type MediaPayload } from "./token.ts";
import { isPrivateOrUnsafeHost } from "./stremio.ts";

/**
 * Cloudflare Workers rejects outbound fetch() to bare public IPv4 literals
 * with HTTP 403 ("Error 1003: Direct IP access not allowed"). Xtream edge
 * load-balancers frequently 302-redirect streams to bare edge IPs such as
 * http://103.205.17.233:7355/... — mapping public IPv4 -> <ip>.nip.io keeps
 * the exact edge IP while sending a valid hostname over DNS.
 */
export function rewritePublicIpv4ToNipIo(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (
      /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname) &&
      !isPrivateOrUnsafeHost(u.hostname)
    ) {
      u.hostname = `${u.hostname}.nip.io`;
      return u.href;
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export async function handleStreamProxy(request: Request, secret: string): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
      },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const token = url.searchParams.get("t");
  if (!token) {
    return new Response("Missing token", { status: 400 });
  }

  const payload: MediaPayload | null = await verifyToken(token, secret);
  if (!payload) {
    return new Response("Invalid or expired stream token", { status: 403 });
  }

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(payload.u);
  } catch {
    return new Response("Invalid target URL", { status: 400 });
  }
  if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
    return new Response("Unsupported target URL scheme", { status: 400 });
  }
  if (isPrivateOrUnsafeHost(parsedTarget.hostname)) {
    return new Response("Forbidden target host", { status: 403 });
  }

  let currentUrl = rewritePublicIpv4ToNipIo(parsedTarget.href);
  const upstreamHeaders: Record<string, string> = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Accept-Encoding": "identity",
  };

  if (payload.r) {
    upstreamHeaders["Referer"] = payload.r;
    try {
      upstreamHeaders["Origin"] = new URL(payload.r).origin;
    } catch {}
  }

  // Forward Range header for video seeking
  const range = request.headers.get("range");
  if (range) {
    upstreamHeaders["Range"] = range;
  }

  try {
    let upstream: Response | null = null;
    for (let hop = 0; hop <= 5; hop++) {
      currentUrl = rewritePublicIpv4ToNipIo(currentUrl);
      const res = await fetch(currentUrl, {
        method: request.method,
        headers: upstreamHeaders,
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(25000),
      } as RequestInit);
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (loc && hop < 5) {
          await res.body?.cancel().catch(() => {});
          let nextUrl: URL;
          try {
            nextUrl = new URL(loc, currentUrl);
          } catch {
            return new Response("Invalid redirect URL", { status: 502 });
          }
          if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
            return new Response("Unsupported redirect scheme", { status: 403 });
          }
          if (isPrivateOrUnsafeHost(nextUrl.hostname)) {
            return new Response("Forbidden redirect host", { status: 403 });
          }
          currentUrl = rewritePublicIpv4ToNipIo(nextUrl.href);
          continue;
        }
      }
      upstream = res;
      break;
    }
    if (!upstream) {
      return new Response("Too many upstream redirects", { status: 502 });
    }

    const finalUrl = rewritePublicIpv4ToNipIo(upstream.url || currentUrl);
    const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
    const looksLikeSegment =
      /\.(ts|m4s|mp4|aac|key)(\?|$)/i.test(finalUrl) ||
      contentType.includes("mp2t") ||
      contentType.includes("video/");
    const isM3u8 =
      !looksLikeSegment &&
      (contentType.includes("mpegurl") || /\.m3u8(\?|$)/i.test(finalUrl) || payload.k === "hls");

    if (isM3u8 && upstream.ok && request.method === "GET") {
      const playlistText = await upstream.text();
      const rewritten = await rewriteHlsPlaylist(
        playlistText,
        finalUrl,
        url.origin,
        secret,
        payload.r,
        payload.n,
      );
      return new Response(rewritten, {
        status: 200,
        headers: {
          "content-type": "application/vnd.apple.mpegurl",
          "access-control-allow-origin": "*",
          "cache-control": "no-cache",
        },
      });
    }

    // Never serve an upstream error as a download: a failed upstream
    // (e.g. HTTP 526 from a dead CDN host) used to be streamed back with
    // content-disposition: attachment, so the browser saved a tiny error
    // body as "Dexter.mp4" and Chrome reported the download as failed.
    // Error responses are plain text, carry no content-disposition, and
    // keep the upstream status (or 502 when it is not a valid HTTP error).
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      let upstreamHost = "";
      try {
        upstreamHost = new URL(finalUrl).hostname;
      } catch {}
      return new Response(`Upstream error: HTTP ${upstream.status}`, {
        status: upstream.status,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          ...(upstreamHost ? { "x-upstream-host": upstreamHost } : {}),
        },
      });
    }

    const responseHeaders = new Headers();
    responseHeaders.set("access-control-allow-origin", "*");
    responseHeaders.set("access-control-allow-headers", "*");
    responseHeaders.set("access-control-allow-methods", "GET, HEAD, OPTIONS");
    responseHeaders.set("cache-control", "no-store");

    const upstreamAcceptRanges = (upstream.headers.get("accept-ranges") || "").toLowerCase();
    if (range && upstream.status === 200) {
      responseHeaders.set("accept-ranges", "none");
    } else if (upstream.status === 206 || upstreamAcceptRanges !== "none") {
      responseHeaders.set("accept-ranges", "bytes");
    }

    for (const [key, val] of upstream.headers.entries()) {
      const lower = key.toLowerCase();
      if (
        lower === "content-type" ||
        lower === "content-length" ||
        lower === "content-range" ||
        lower === "last-modified" ||
        lower === "etag"
      ) {
        responseHeaders.set(key, val);
      }
    }

    // Default video content type if missing or generic octet-stream
    if (!responseHeaders.has("content-type") || responseHeaders.get("content-type")?.includes("octet-stream")) {
      const inferredType = /\.mkv(\?|$)/i.test(finalUrl)
        ? "video/x-matroska"
        : /\.webm(\?|$)/i.test(finalUrl)
          ? "video/webm"
          : /\.ts(\?|$)/i.test(finalUrl)
            ? "video/mp2t"
            : "video/mp4";
      responseHeaders.set("content-type", inferredType);
    }

    // Force a file download when requested (?dl=1). Range support above is
    // untouched, so interrupted downloads can still resume.
    if (url.searchParams.get("dl") === "1") {
      const safe = (payload.n || "filmaty")
        .replace(/[\x00-\x1F\x7F]+/g, " ")
        .replace(/[\\/:*?"<>|]+/g, " ")
        .trim()
        .slice(0, 120) || "filmaty";
      // The ASCII fallback used to be the constant "filmaty.mp4" for
      // every file; now it carries the real name when it is ASCII-safe
      // (Latin titles), while filename* carries the full Unicode name.
      const ascii = safe.replace(/[^\x20-\x7E]/g, "").trim() || "filmaty";
      responseHeaders.set(
        "content-disposition",
        `attachment; filename="${ascii}.mp4"; filename*=UTF-8''${encodeURIComponent(safe)}.mp4`,
      );
    }

    const nullBodyStatus = request.method === "HEAD" || upstream.status === 204 || upstream.status === 304;
    if (nullBodyStatus) {
      await upstream.body?.cancel().catch(() => {});
    }
    return new Response(nullBodyStatus ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (err: any) {
    return new Response(`Stream proxy error: ${err.message}`, { status: 502 });
  }
}

export async function rewriteHlsPlaylist(
  playlist: string,
  originalUrl: string,
  proxyOrigin: string,
  secret: string,
  referer?: string,
  title = "filmaty",
): Promise<string> {
  const base = new URL(originalUrl);
  const exp = Math.floor(Date.now() / 1000) + 14400;
  const lines = playlist.split("\n");
  const out = await Promise.all(
    lines.map(async (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        // Rewrite URI in tags like #EXT-X-KEY:METHOD=AES-128,URI="..."
        if (trimmed.startsWith("#EXT-X-KEY") && trimmed.includes('URI="')) {
          const m = trimmed.match(/URI="([^"]+)"/);
          if (m) {
            const abs = rewritePublicIpv4ToNipIo(new URL(m[1], base).href);
            const tok = await signToken({ u: abs, r: referer, n: title, k: "mp4", e: exp }, secret);
            return trimmed.replace(/URI="([^"]+)"/, `URI="${proxyOrigin}/stream?t=${encodeURIComponent(tok)}"`);
          }
        }
        return line;
      }
      const absUrl = rewritePublicIpv4ToNipIo(new URL(trimmed, base).href);
      const segKind: "hls" | "mp4" = /\.m3u8(\?|$)/i.test(absUrl) ? "hls" : "mp4";
      const tok = await signToken({ u: absUrl, r: referer, n: title, k: segKind, e: exp }, secret);
      return `${proxyOrigin}/stream?t=${encodeURIComponent(tok)}`;
    }),
  );
  return out.join("\n");
}
