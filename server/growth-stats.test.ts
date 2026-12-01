import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  ACTIVE_USER_BASIS,
  CLEDWYN_BOT_USERNAME_PREFIX,
  GROWTH_STATS_MESSAGES,
  GROWTH_STATS_PATH,
  GROWTH_STATS_RATE_LIMIT,
  GROWTH_STATS_SQL,
  GROWTH_STATS_TIMEZONE,
  addIsoDays,
  authorizeGrowthStats,
  growthStatsTokenMatches,
  inclusiveDayCount,
  isIsoDate,
  parseGrowthStatsRange,
  registerGrowthStatsRoute,
  sastCalendarDay,
  sastDayExpr,
  type GrowthStatsDb,
} from "./growth-stats";

const root = dirname(fileURLToPath(import.meta.url));
const TOKEN = "test-growth-stats-token";
const FIXED_NOW = new Date("2026-06-15T22:30:00.000Z");

const PII = {
  phone: "+27821234567",
  email: "ada@example.com",
  first_name: "Ada",
  last_name: "Lovelace",
  username: "ada",
  name: "Ada Lovelace",
};

function appFor(options: {
  db?: GrowthStatsDb;
  token?: () => string | undefined;
  now?: () => Date;
  rateLimitMax?: number;
}) {
  const app = express();
  registerGrowthStatsRoute(app, {
    db: options.db ?? unusedDb(),
    token: options.token ?? (() => TOKEN),
    now: options.now ?? (() => FIXED_NOW),
    rateLimitMax: options.rateLimitMax,
  });
  return app;
}

function unusedDb(): GrowthStatsDb {
  return {
    async query() {
      throw new Error("database should not be queried");
    },
  };
}

function statsDb(rows?: {
  users?: number;
  daily?: Array<{ date: string; new_users: number }>;
  active?: { dau: number; wau: number; mau: number };
}): { db: GrowthStatsDb; calls: Array<{ text: string; values: unknown[] | undefined }> } {
  const calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  const db: GrowthStatsDb = {
    async query(text, values) {
      calls.push({ text, values });
      if (text === GROWTH_STATS_SQL.totals) {
        return { rows: [{ users: rows?.users ?? 10, ...PII }] };
      }
      if (text === GROWTH_STATS_SQL.daily) {
        return {
          rows: (rows?.daily ?? []).map((row) => ({ ...row, ...PII })),
        };
      }
      if (text === GROWTH_STATS_SQL.active) {
        return { rows: [{ ...(rows?.active ?? { dau: 1, wau: 2, mau: 3 }), ...PII }] };
      }
      throw new Error(`unexpected sql: ${text}`);
    },
  };
  return { db, calls };
}

async function withServer(app: express.Express, run: (base: string) => Promise<void>) {
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function get(base: string, path: string, headers?: Record<string, string>) {
  const response = await fetch(`${base}${path}`, { headers });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body, text };
}

function authHeader(token: string = TOKEN): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

test("503 when GROWTH_STATS_TOKEN is unset, blank, or whitespace, even with a bearer token", () => {
  for (const envToken of [undefined, "", "   ", "\n"]) {
    const missing = authorizeGrowthStats(undefined, envToken);
    const presented = authorizeGrowthStats(`Bearer ${TOKEN}`, envToken);
    assert.deepEqual(missing, { ok: false, status: 503, message: GROWTH_STATS_MESSAGES.unconfigured });
    assert.deepEqual(presented, { ok: false, status: 503, message: GROWTH_STATS_MESSAGES.unconfigured });
  }
});

test("401 for a missing, malformed, or wrong token, including a different length", () => {
  assert.equal(authorizeGrowthStats(undefined, TOKEN).ok, false);
  assert.equal(authorizeGrowthStats("Bearer", TOKEN).status, 401);
  assert.equal(authorizeGrowthStats(`Basic ${TOKEN}`, TOKEN).status, 401);
  assert.equal(authorizeGrowthStats("Bearer wrong-token", TOKEN).status, 401);
  assert.equal(authorizeGrowthStats(`Bearer ${TOKEN}-extra`, TOKEN).status, 401);
  assert.equal(authorizeGrowthStats(`Bearer ${TOKEN.slice(0, -1)}`, TOKEN).status, 401);
  assert.equal(authorizeGrowthStats(`Bearer ${"x".repeat(513)}`, TOKEN).status, 401);
  const userJwt = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiJ1MSJ9.sig";
  assert.equal(authorizeGrowthStats(userJwt, TOKEN).status, 401);
  assert.deepEqual(authorizeGrowthStats(`Bearer ${TOKEN}`, TOKEN), { ok: true });
  assert.equal(growthStatsTokenMatches(TOKEN, TOKEN), true);
  assert.equal(growthStatsTokenMatches("a", "ab"), false);
  assert.equal(growthStatsTokenMatches("short", `${TOKEN}plus`), false);
});

test("GET returns 503, 401, and 200", async () => {
  const { db } = statsDb({
    users: 4,
    daily: [{ date: "2026-06-16", new_users: 2 }],
    active: { dau: 1, wau: 2, mau: 3 },
  });

  await withServer(appFor({ token: () => undefined, db }), async (base) => {
    const res = await get(base, GROWTH_STATS_PATH, authHeader());
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { message: GROWTH_STATS_MESSAGES.unconfigured });
  });

  await withServer(appFor({ db }), async (base) => {
    const missing = await get(base, GROWTH_STATS_PATH);
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.body, { message: GROWTH_STATS_MESSAGES.unauthorized });

    const wrong = await get(base, GROWTH_STATS_PATH, authHeader("not-the-token"));
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, { message: GROWTH_STATS_MESSAGES.unauthorized });

    const ok = await get(base, `${GROWTH_STATS_PATH}?from=2026-06-15&to=2026-06-16`, authHeader());
    assert.equal(ok.status, 200);
    assert.equal((ok.body as { totals: { users: number } }).totals.users, 4);
  });
});

test("date validation rejects bad dates, inverted ranges, and spans over 366 days", async () => {
  const { db } = statsDb();
  await withServer(appFor({ db }), async (base) => {
    const cases = [
      `${GROWTH_STATS_PATH}?from=2026-02-31&to=2026-03-01`,
      `${GROWTH_STATS_PATH}?from=15-06-2026&to=2026-06-16`,
      `${GROWTH_STATS_PATH}?from=2026-6-1&to=2026-06-16`,
      `${GROWTH_STATS_PATH}?from=2026-06-01`,
      `${GROWTH_STATS_PATH}?to=2026-06-16`,
      `${GROWTH_STATS_PATH}?from=&to=2026-06-16`,
      `${GROWTH_STATS_PATH}?from=2026-06-16&to=2026-06-15`,
      `${GROWTH_STATS_PATH}?from=2024-01-01&to=2025-01-01`,
    ];
    for (const path of cases) {
      const res = await get(base, path, authHeader());
      assert.equal(res.status, 400, path);
      const message = (res.body as { message: string }).message;
      assert.match(message, /YYYY-MM-DD|on or before|366/);
    }

    const leap = await get(base, `${GROWTH_STATS_PATH}?from=2024-01-01&to=2024-12-31`, authHeader());
    assert.equal(leap.status, 200, "366-day leap year is allowed");

    const year = await get(base, `${GROWTH_STATS_PATH}?from=2026-01-01&to=2027-01-01`, authHeader());
    assert.equal(year.status, 200);
    assert.equal(inclusiveDayCount("2026-01-01", "2027-01-01"), 366);
    assert.equal(inclusiveDayCount("2024-01-01", "2025-01-01"), 367);
  });
});

test("omitted dates default to the last 30 SAST calendar days, including the Johannesburg date after 22:00 UTC", () => {
  const parsed = parseGrowthStatsRange({}, FIXED_NOW);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(sastCalendarDay(FIXED_NOW), "2026-06-16");
  assert.equal(sastCalendarDay(new Date("2026-06-15T21:59:59.000Z")), "2026-06-15");
  assert.equal(sastCalendarDay(new Date("2026-06-15T22:00:00.000Z")), "2026-06-16");
  assert.equal(parsed.to, "2026-06-16");
  assert.equal(parsed.from, "2026-05-18");
  assert.equal(inclusiveDayCount(parsed.from, parsed.to), 30);
  assert.equal(addIsoDays(parsed.to, -29), parsed.from);
});

test("SAST bucketing is done in the query and the response keeps the database calendar day", async () => {
  const dayExpr = sastDayExpr("created_at");
  assert.equal(
    dayExpr,
    "((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Johannesburg')",
  );
  for (const sql of Object.values(GROWTH_STATS_SQL)) {
    assert.match(sql, /AT TIME ZONE 'UTC'/);
    assert.match(sql, /AT TIME ZONE 'Africa\/Johannesburg'/);
    assert.doesNotMatch(sql, /\b(phone|email|first_name|last_name|password_hash)\b/i);
  }
  assert.match(GROWTH_STATS_SQL.daily, /GROUP BY 1/);
  assert.match(GROWTH_STATS_SQL.daily, /to_char\(/);

  const boundaryUtc = new Date("2026-06-15T22:00:00.000Z");
  assert.equal(sastCalendarDay(boundaryUtc), "2026-06-16");

  const { db, calls } = statsDb({
    users: 8,
    daily: [{ date: "2026-06-16", new_users: 2 }],
    active: { dau: 1, wau: 4, mau: 7 },
  });
  await withServer(appFor({ db, now: () => boundaryUtc }), async (base) => {
    const res = await get(base, `${GROWTH_STATS_PATH}?from=2026-06-15&to=2026-06-16`, authHeader());
    assert.equal(res.status, 200);
    const body = res.body as {
      timezone: string;
      daily: Array<{ date: string; newUsers: number }>;
      active: { basis: string };
    };
    assert.equal(body.timezone, GROWTH_STATS_TIMEZONE);
    assert.deepEqual(body.daily, [
      { date: "2026-06-15", newUsers: 0 },
      { date: "2026-06-16", newUsers: 2 },
    ]);
    assert.equal(body.active.basis, ACTIVE_USER_BASIS);
  });

  const dailyCall = calls.find((call) => call.text === GROWTH_STATS_SQL.daily);
  const activeCall = calls.find((call) => call.text === GROWTH_STATS_SQL.active);
  assert.deepEqual(dailyCall?.values, ["2026-06-15", "2026-06-16"]);
  assert.deepEqual(activeCall?.values, ["2026-06-16"]);
  assert.match(GROWTH_STATS_SQL.active, /\$1::date - 6/);
  assert.match(GROWTH_STATS_SQL.active, /\$1::date - 29/);
  assert.equal(isIsoDate("2026-06-16"), true);
});

test("bot prefix is a literal starts_with and auto-reply text is not activity", () => {
  for (const sql of Object.values(GROWTH_STATS_SQL)) {
    assert.match(sql, /starts_with\(username, 'cledwyn_ws_'\)|starts_with\(u\.username, 'cledwyn_ws_'\)/);
    assert.doesNotMatch(sql, /LIKE/i);
  }
  assert.match(GROWTH_STATS_SQL.active, /m\.content = u\.auto_reply_message/);
  assert.match(GROWTH_STATS_SQL.active, /btrim\(u\.auto_reply_message\) <> ''/);
  assert.match(GROWTH_STATS_SQL.active, /m\.type = 'text'/);
  assert.doesNotMatch(GROWTH_STATS_SQL.totals, /auto_reply_message/);
  assert.doesNotMatch(GROWTH_STATS_SQL.daily, /auto_reply_message/);
  assert.match(ACTIVE_USER_BASIS, /auto_reply_message/);
});

test("response has counts only and drops phones, emails, and names returned by the database", async () => {
  const { db } = statsDb({
    users: 8,
    daily: [{ date: "2026-06-16", new_users: 2 }],
    active: { dau: 1, wau: 4, mau: 7 },
  });
  await withServer(appFor({ db }), async (base) => {
    const res = await get(base, `${GROWTH_STATS_PATH}?from=2026-06-15&to=2026-06-16`, authHeader());
    assert.equal(res.status, 200);
    const allowed = [
      "generatedAt",
      "timezone",
      "range",
      "from",
      "to",
      "totals",
      "users",
      "daily",
      "date",
      "newUsers",
      "active",
      "dau",
      "wau",
      "mau",
      "basis",
    ];
    const keys: string[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) {
        value.forEach(walk);
        return;
      }
      if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          keys.push(key);
          walk(child);
        }
      }
    };
    walk(res.body);
    for (const key of keys) assert.ok(allowed.includes(key), key);
    for (const secret of Object.values(PII)) {
      assert.equal(res.text.includes(secret), false, secret);
    }
    assert.equal(res.text.includes(CLEDWYN_BOT_USERNAME_PREFIX), false);
    const body = res.body as {
      totals: { users: number };
      active: { dau: number; wau: number; mau: number; basis: string } | null;
    };
    assert.equal(body.totals.users, 8);
    assert.deepEqual(body.active, { dau: 1, wau: 4, mau: 7, basis: ACTIVE_USER_BASIS });
  });
});

test("the route is rate limited", async () => {
  const { db } = statsDb();
  await withServer(appFor({ db, rateLimitMax: 2 }), async (base) => {
    const first = await get(base, GROWTH_STATS_PATH, authHeader());
    const second = await get(base, GROWTH_STATS_PATH, authHeader());
    const third = await get(base, GROWTH_STATS_PATH, authHeader());
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.deepEqual(third.body, { message: GROWTH_STATS_MESSAGES.rateLimit });
  });
  assert.equal(GROWTH_STATS_RATE_LIMIT.max, 30);
  assert.equal(GROWTH_STATS_RATE_LIMIT.windowMs, 60_000);
});

test("route registration stays out of the OTP limiter files", () => {
  const routes = readFileSync(join(root, "routes.ts"), "utf8");
  assert.match(routes, /registerGrowthStatsRoute\(app\)/);
  const limiterSection = routes.slice(routes.indexOf("const loginLimiter"), routes.indexOf("export async function registerRoutes"));
  assert.equal(limiterSection.includes("growth-stats"), false);
  assert.equal(limiterSection.includes("GROWTH_STATS"), false);
  for (const name of ["otp-rate-limit.ts", "otp-rate-limit.test.ts"]) {
    assert.equal(readFileSync(join(root, name), "utf8").includes("growth-stats"), false);
  }

  const bot = readFileSync(join(root, "cledwyn-group.ts"), "utf8");
  assert.match(bot, new RegExp(`CLEDWYN_BOT_USERNAME_PREFIX = "${CLEDWYN_BOT_USERNAME_PREFIX}"`));

  const gitignore = readFileSync(join(root, "..", ".gitignore"), "utf8");
  assert.match(gitignore, /^node_modules\/$/m);
  assert.match(gitignore, /^dist\/$/m);
});
