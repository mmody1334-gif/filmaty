import { test } from "node:test";
import assert from "node:assert/strict";
import { getServerPenalties, recordServerReport } from "../src/engine/serverhealth.ts";

function fakeEnv() {
  const rows = new Map<string, number>(); // "name|day" -> reports
  const kv = new Map<string, string>();
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return stmt; },
        async run() {
          if (/^INSERT INTO server_reports/.test(sql)) {
            const k = `${args[0]}|${args[1]}`;
            rows.set(k, (rows.get(k) || 0) + 1);
          }
          return { success: true };
        },
        async all() {
          const since = Number(args[0]);
          const sums = new Map<string, number>();
          for (const [k, v] of rows) {
            const [name, day] = k.split("|");
            if (Number(day) >= since) sums.set(name, (sums.get(name) || 0) + v);
          }
          return { results: [...sums].map(([name, n]) => ({ name, n })) };
        },
      };
      return stmt;
    },
  };
  const CACHE = {
    async get(k: string) { return kv.get(k) ?? null; },
    async put(k: string, v: string) { kv.set(k, v); },
  };
  return { DB: db, CACHE } as never;
}

test("reports count once per viewer per day and build penalties", async () => {
  const env = fakeEnv();
  const t = Date.UTC(2026, 11, 5, 12);
  assert.deepEqual(await recordServerReport(env, "Larosa", "1.1.1.1", t), { ok: true, counted: true });
  assert.deepEqual(await recordServerReport(env, "Larosa", "1.1.1.1", t), { ok: true, counted: false });
  await recordServerReport(env, "Larosa", "2.2.2.2", t);
  await recordServerReport(env, "Larosa", "3.3.3.3", t);
  await recordServerReport(env, "Akwam", "1.1.1.1", t);
  const pen = await getServerPenalties(env, t);
  assert.equal(pen["Larosa"], 3);
  assert.equal(pen["Akwam"], 1);
});

test("invalid names are rejected", async () => {
  const r = await recordServerReport(fakeEnv(), "", "1.1.1.1");
  assert.equal(r.ok, false);
});
