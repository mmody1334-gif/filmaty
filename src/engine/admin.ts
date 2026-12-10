import type { Env } from "../env.ts";

export const ADMIN_SETTINGS_KEY = "admin:settings:v1";

export interface AdminSettings {
  xtreamHost?: string;
  xtreamUser?: string;
  xtreamPass?: string;
  siteTitle?: string;
  announcementBanner?: string;
  maintenanceMode?: boolean;
  maintenanceMessage?: string;
  enableMatches?: boolean;
  enableLiveChannels?: boolean;
  disabledProviders?: string;
  stremioAddons?: string;
  minNativeVersionCode?: number;
  forceUpdateMessage?: string;
  latestChangelog?: string;
  updatedAt?: number;
}

export interface PublicSettings {
  siteTitle: string;
  announcementBanner: string;
  maintenanceMode: boolean;
  maintenanceMessage: string;
  enableMatches: boolean;
  enableLiveChannels: boolean;
  minNativeVersionCode: number;
  forceUpdateMessage: string;
  latestChangelog: string;
}

function b64uEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDecode(str: string): Uint8Array {
  let b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string, usages: ("sign" | "verify")[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );
}

export async function signAdminToken(username: string, secret: string): Promise<string> {
  if (!secret) throw new Error("Missing signing secret");
  const payload = b64uEncode(
    new TextEncoder().encode(
      JSON.stringify({ u: username, role: "admin", e: Math.floor(Date.now() / 1000) + 86400 }),
    ),
  );
  const key = await hmacKey(secret, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${b64uEncode(new Uint8Array(sig))}`;
}

export async function verifyAdminToken(token: string, secret: string): Promise<string | null> {
  try {
    if (!secret || !token) return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [payload, sigB64] = parts;
    const key = await hmacKey(secret, ["verify"]);
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      b64uDecode(sigB64),
      new TextEncoder().encode(payload),
    );
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(b64uDecode(payload))) as {
      u?: string;
      role?: string;
      e?: number;
    };
    if (data.role !== "admin" || !data.u) return null;
    if (data.e && data.e < Math.floor(Date.now() / 1000)) return null;
    return data.u;
  } catch {
    return null;
  }
}

export async function verifyAdminCredentials(
  env: Env,
  username: string,
  password: string,
): Promise<boolean> {
  const expectedUser = (env.ADMIN_USER || "Megoooo").trim().toLowerCase();
  const expectedPass = env.ADMIN_PASS || "";
  if (!expectedPass) return false;
  if (username.trim().toLowerCase() !== expectedUser) return false;

  const secret = env.SIGNING_SECRET || "admin-cmp-fallback";
  const key = await hmacKey(secret, ["sign", "verify"]);
  const enc = new TextEncoder();
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(expectedPass));
  return crypto.subtle.verify("HMAC", key, mac, enc.encode(password));
}

export async function getAdminSettings(env: Env): Promise<AdminSettings> {
  try {
    const raw = await env.CACHE?.get(ADMIN_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as AdminSettings;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveAdminSettings(env: Env, patch: Partial<AdminSettings>): Promise<AdminSettings> {
  const cur = await getAdminSettings(env);
  const next: AdminSettings = {
    ...cur,
    ...(typeof patch.xtreamHost === "string" ? { xtreamHost: patch.xtreamHost.trim().slice(0, 300) } : {}),
    ...(typeof patch.xtreamUser === "string" ? { xtreamUser: patch.xtreamUser.trim().slice(0, 120) } : {}),
    ...(typeof patch.xtreamPass === "string" && patch.xtreamPass.trim() !== ""
      ? { xtreamPass: patch.xtreamPass.trim().slice(0, 120) }
      : {}),
    ...(typeof patch.siteTitle === "string" ? { siteTitle: patch.siteTitle.trim().slice(0, 60) } : {}),
    ...(typeof patch.announcementBanner === "string"
      ? { announcementBanner: patch.announcementBanner.trim().slice(0, 240) }
      : {}),
    ...(typeof patch.maintenanceMode === "boolean" ? { maintenanceMode: patch.maintenanceMode } : {}),
    ...(typeof patch.maintenanceMessage === "string"
      ? { maintenanceMessage: patch.maintenanceMessage.trim().slice(0, 240) }
      : {}),
    ...(typeof patch.enableMatches === "boolean" ? { enableMatches: patch.enableMatches } : {}),
    ...(typeof patch.enableLiveChannels === "boolean"
      ? { enableLiveChannels: patch.enableLiveChannels }
      : {}),
    ...(typeof patch.disabledProviders === "string"
      ? { disabledProviders: patch.disabledProviders.trim().slice(0, 200) }
      : {}),
    ...(typeof patch.stremioAddons === "string"
      ? { stremioAddons: patch.stremioAddons.trim().slice(0, 1500) }
      : {}),
    ...(typeof patch.minNativeVersionCode === "number" && Number.isFinite(patch.minNativeVersionCode)
      ? { minNativeVersionCode: Math.max(0, Math.min(9999, Math.floor(patch.minNativeVersionCode))) }
      : {}),
    ...(typeof patch.forceUpdateMessage === "string"
      ? { forceUpdateMessage: patch.forceUpdateMessage.trim().slice(0, 240) }
      : {}),
    ...(typeof patch.latestChangelog === "string"
      ? { latestChangelog: patch.latestChangelog.trim().slice(0, 1500) }
      : {}),
    updatedAt: Date.now(),
  };
  await env.CACHE?.put(ADMIN_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function toPublicSettings(s: AdminSettings): PublicSettings {
  return {
    siteTitle: s.siteTitle || "فيلماتي",
    announcementBanner: s.announcementBanner || "",
    maintenanceMode: Boolean(s.maintenanceMode),
    maintenanceMessage: s.maintenanceMessage || "",
    enableMatches: s.enableMatches !== false,
    enableLiveChannels: s.enableLiveChannels !== false,
    minNativeVersionCode:
      typeof s.minNativeVersionCode === "number" && Number.isFinite(s.minNativeVersionCode)
        ? Math.max(0, Math.min(9999, Math.floor(s.minNativeVersionCode)))
        : 0,
    forceUpdateMessage: s.forceUpdateMessage || "",
    latestChangelog: s.latestChangelog || "",
  };
}
