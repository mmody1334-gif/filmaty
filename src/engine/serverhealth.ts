import type { Env } from "../env.ts";
import { edgeGet, edgePut } from "./edge-cache.ts";

// Viewer-reported dead servers. A report counts once per viewer (IP) per
// server per day, so one person cannot push a server down alone. The player
// moves servers with PENALTY_THRESHOLD or more recent reports behind the
// working ones. Reports expire after WINDOW_DAYS.
export const PENALTY_THRESHOLD = 3;
const WINDOW_DAYS = 3;
const DAY_MS = 86_400_000;
const PENALTY_CACHE_KEY = "srvpen:v1";
const PENALTY_CACHE_TTL = 300;

const tableReady = new WeakSet<object>();

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = raw.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
  return n.length >= 2 ? n : null;
}

async function ensureTable(env: Env): Promise<D1Database | null> {
  const db = (env as { DB?: D1Database }).DB;
  if (!db || typeof db.prepare !== "function") return null;
  if (tableReady.has(db)) return db;
  try {
    await db
      .prepare(
        "CREATE TABLE IF NOT EXISTS server_reports (name TEXT NOT NULL, day INTEGER NOT NULL, reports INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))",
      )
      .run();
    tableReady.add(db);
    return db;
  } catch {
    return null;
  }
}

/** Record one "this server does not work" report. Returns false if ignored. */
export async function recordServerReport(
  env: Env,
  rawName: unknown,
  ip: string,
  now = Date.now(),
): Promise<{ ok: boolean; counted: boolean; error?: string }> {
  const name = cleanName(rawName);
  if (!name) return { ok: false, counted: false, error: "invalid_name" };
  const db = await ensureTable(env);
  if (!db) return { ok: false, counted: false, error: "no_db" };
  const day = Math.floor(now / DAY_MS);
  const dedupeKey = `srvrep:${day}:${ip}:${name}`;
  if (await edgeGet(dedupeKey, env.CACHE)) return { ok: true, counted: false };
  try {
    await db
      .prepare(
        "INSERT INTO server_reports (name, day, reports) VALUES (?1, ?2, 1) ON CONFLICT(name, day) DO UPDATE SET reports = reports + 1",
      )
      .bind(name, day)
      .run();
  } catch {
    return { ok: false, counted: false, error: "db_error" };
  }
  await edgePut(dedupeKey, "1", DAY_MS / 1000, env.CACHE);
  await edgePut(PENALTY_CACHE_KEY, "", 60, env.CACHE); // refresh soon (empty = miss below)
  return { ok: true, counted: true };
}

/** Recent report counts per server name, only names at or above 1 report. */
export async function getServerPenalties(env: Env, now = Date.now()): Promise<Record<string, number>> {
  try {
    const cached = await edgeGet(PENALTY_CACHE_KEY, env.CACHE);
    if (cached) return JSON.parse(cached) as Record<string, number>;
  } catch {
    /* recompute */
  }
  const db = await ensureTable(env);
  const out: Record<string, number> = {};
  if (!db) return out;
  const since = Math.floor(now / DAY_MS) - (WINDOW_DAYS - 1);
  try {
    const stmt = db
      .prepare("SELECT name, SUM(reports) AS n FROM server_reports WHERE day >= ?1 GROUP BY name ORDER BY n DESC LIMIT 100")
      .bind(since);
    const res = typeof stmt.all === "function" ? await stmt.all() : null;
    const rows = Array.isArray(res?.results) ? (res!.results as Array<Record<string, unknown>>) : [];
    for (const r of rows) {
      const n = Number(r.n);
      if (typeof r.name === "string" && Number.isFinite(n) && n > 0) out[r.name] = n;
    }
    await edgePut(PENALTY_CACHE_KEY, JSON.stringify(out), PENALTY_CACHE_TTL, env.CACHE);
  } catch {
    /* empty result on failure */
  }
  return out;
}
