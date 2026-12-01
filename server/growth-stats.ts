import { createHash, timingSafeEqual } from "crypto";
import type { Express, Request, Response } from "express";
import rateLimit from "express-rate-limit";

/**
 * GET /api/internal/growth-stats
 *
 * Machine service token only. This module does not use authMiddleware,
 * sanitizeUser, or any helper that loads a user row. The SQL selects counts
 * and SAST calendar dates, never phone, email, or name columns.
 *
 * users.created_at and chat_messages.created_at are `timestamp without time zone`
 * (see shared/schema.ts). Cloud Run and Neon store those wall times in UTC.
 * Each query interprets the stored value as UTC, then buckets it as a calendar
 * day in Africa/Johannesburg (SAST, UTC+2, no daylight saving).
 *
 * users has no last_seen. users.updated_at moves on profile writes, so it is
 * not presence. A sent chat message is a per-user timestamp
 * (chat_messages.sender_id + chat_messages.created_at), so DAU/WAU/MAU are
 * derived from that event.
 *
 * Cledwyn workspace bots use the literal username prefix cledwyn_ws_
 * (server/cledwyn-group.ts). The prefix is matched with starts_with, because
 * LIKE treats "_" as a single-character wildcard.
 *
 * Auto-replies are ordinary chat_messages rows whose sender is the idle
 * recipient (server/routes.ts). There is no source column, and this endpoint
 * does not add one. A text row whose content equals that sender's current
 * users.auto_reply_message is left out of the active counts. A manual send of
 * that same text is left out too. An auto-reply sent under an older template
 * still counts, because the row does not record which template was used.
 */

export const GROWTH_STATS_PATH = "/api/internal/growth-stats";
export const GROWTH_STATS_TIMEZONE = "Africa/Johannesburg";
export const GROWTH_STATS_TOKEN_ENV = "GROWTH_STATS_TOKEN";
export const GROWTH_STATS_MAX_DAYS = 366;
export const GROWTH_STATS_DEFAULT_DAYS = 30;
/**
 * Distinct people who sent a chat message, other than the current auto-reply
 * template. Windows end on `range.to`.
 */
export const ACTIVE_USER_BASIS =
  "chat_messages.created_at by sender_id, excluding text equal to users.auto_reply_message";
/** Matches CLEDWYN_BOT_USERNAME_PREFIX in server/cledwyn-group.ts. */
export const CLEDWYN_BOT_USERNAME_PREFIX = "cledwyn_ws_";

/** Per client IP, per process. Modest cap for one internal caller. */
export const GROWTH_STATS_RATE_LIMIT = {
  windowMs: 60 * 1000,
  max: 30,
} as const;

export const GROWTH_STATS_MESSAGES = {
  unauthorized: "Unauthorized",
  unconfigured: "Growth stats is not configured",
  dates: "from and to must be real dates in YYYY-MM-DD, or both omitted",
  order: "from must be on or before to",
  span: "range cannot exceed 366 days",
  failed: "Failed to load growth stats",
  rateLimit: "Too many requests. Please try again in a minute.",
} as const;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_TOKEN_LENGTH = 512;

export type GrowthStatsDb = {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type GrowthStatsActive = {
  dau: number;
  wau: number;
  mau: number;
  basis: typeof ACTIVE_USER_BASIS;
};

export type GrowthStatsResponse = {
  generatedAt: string;
  timezone: typeof GROWTH_STATS_TIMEZONE;
  range: { from: string; to: string };
  totals: { users: number };
  daily: Array<{ date: string; newUsers: number }>;
  active: GrowthStatsActive;
};

/**
 * Stored UTC wall time → SAST calendar day, in the database.
 * `column` is a fixed identifier from this file, never request input.
 * 2026-06-15 22:00 UTC is 2026-06-16 00:00 in Johannesburg.
 */
export function sastDayExpr(column: string): string {
  if (!/^[a-z_]+\.[a-z_]+$|^[a-z_]+$/.test(column)) {
    throw new Error("growth stats column is not a fixed identifier");
  }
  return `((${column} AT TIME ZONE 'UTC') AT TIME ZONE '${GROWTH_STATS_TIMEZONE}')`;
}

const USER_DAY = sastDayExpr("created_at");
const MESSAGE_DAY = sastDayExpr("m.created_at");
/** Literal prefix. LIKE would treat each "_" in cledwyn_ws_ as one wildcard character. */
const NOT_BOT = `(username IS NULL OR NOT starts_with(username, '${CLEDWYN_BOT_USERNAME_PREFIX}'))`;
const NOT_BOT_OR_AUTO_REPLY = `
starts_with(u.username, '${CLEDWYN_BOT_USERNAME_PREFIX}')
      OR (
        u.auto_reply_message IS NOT NULL
        AND btrim(u.auto_reply_message) <> ''
        AND m.type = 'text'
        AND m.content = u.auto_reply_message
      )`.trim();

export const GROWTH_STATS_SQL = {
  totals: `
SELECT count(*)::int AS users
FROM users
WHERE ${USER_DAY}::date <= $1::date
  AND ${NOT_BOT}
`.trim(),
  daily: `
SELECT to_char(${USER_DAY}, 'YYYY-MM-DD') AS date,
       count(*)::int AS new_users
FROM users
WHERE ${USER_DAY}::date BETWEEN $1::date AND $2::date
  AND ${NOT_BOT}
GROUP BY 1
ORDER BY 1
`.trim(),
  active: `
SELECT
  (count(DISTINCT sender_id) FILTER (WHERE sast_day = $1::date))::int AS dau,
  (count(DISTINCT sender_id) FILTER (WHERE sast_day BETWEEN ($1::date - 6) AND $1::date))::int AS wau,
  (count(DISTINCT sender_id) FILTER (WHERE sast_day BETWEEN ($1::date - 29) AND $1::date))::int AS mau
FROM (
  SELECT m.sender_id,
         ${MESSAGE_DAY}::date AS sast_day
  FROM chat_messages m
  WHERE ${MESSAGE_DAY}::date BETWEEN ($1::date - 29) AND $1::date
    AND NOT EXISTS (
      SELECT 1 FROM users u
      WHERE u.id = m.sender_id
        AND (
          ${NOT_BOT_OR_AUTO_REPLY}
        )
    )
) activity
`.trim(),
} as const;

export function isIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

export function addIsoDays(isoDate: string, days: number): string {
  if (!isIsoDate(isoDate) || !Number.isInteger(days)) {
    throw new Error("invalid calendar day");
  }
  const [year, month, day] = isoDate.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  utc.setUTCDate(utc.getUTCDate() + days);
  return utc.toISOString().slice(0, 10);
}

export function inclusiveDayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  return Math.round((end - start) / 86_400_000) + 1;
}

/** Calendar day of an instant in Africa/Johannesburg. */
export function sastCalendarDay(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: GROWTH_STATS_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  const iso = `${year}-${month}-${day}`;
  if (!isIsoDate(iso)) throw new Error("could not format SAST date");
  return iso;
}

export function defaultGrowthStatsRange(now: Date): { from: string; to: string } {
  const to = sastCalendarDay(now);
  const from = addIsoDays(to, -(GROWTH_STATS_DEFAULT_DAYS - 1));
  return { from, to };
}

export function parseGrowthStatsRange(
  query: { from?: unknown; to?: unknown },
  now: Date,
): { ok: true; from: string; to: string } | { ok: false; message: string } {
  const from = queryDate(query.from);
  const to = queryDate(query.to);
  if (from === null || to === null) {
    return { ok: false, message: GROWTH_STATS_MESSAGES.dates };
  }
  if (from === undefined && to === undefined) {
    return { ok: true, ...defaultGrowthStatsRange(now) };
  }
  if (from === undefined || to === undefined || !isIsoDate(from) || !isIsoDate(to)) {
    return { ok: false, message: GROWTH_STATS_MESSAGES.dates };
  }
  if (from > to) {
    return { ok: false, message: GROWTH_STATS_MESSAGES.order };
  }
  if (inclusiveDayCount(from, to) > GROWTH_STATS_MAX_DAYS) {
    return { ok: false, message: GROWTH_STATS_MESSAGES.span };
  }
  return { ok: true, from, to };
}

function queryDate(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  return value;
}

/**
 * Blank or missing env means the route is not configured (503).
 * A present value is compared as stored, with no trim, so the secret bytes match Secret Manager.
 */
export function configuredGrowthStatsToken(raw: string | undefined): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  return raw;
}

export function bearerToken(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return null;
  if (match[1].length > MAX_TOKEN_LENGTH) return null;
  return match[1];
}

/** SHA-256 then timingSafeEqual, so unequal lengths do not throw or return early. */
export function growthStatsTokenMatches(provided: string, expected: string): boolean {
  const actual = createHash("sha256").update(provided, "utf8").digest();
  const want = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actual, want);
}

export function authorizeGrowthStats(
  authorizationHeader: string | undefined,
  envToken: string | undefined,
): { ok: true } | { ok: false; status: 401 | 503; message: string } {
  const expected = configuredGrowthStatsToken(envToken);
  if (!expected) {
    return { ok: false, status: 503, message: GROWTH_STATS_MESSAGES.unconfigured };
  }
  const provided = bearerToken(authorizationHeader);
  if (!provided || !growthStatsTokenMatches(provided, expected)) {
    return { ok: false, status: 401, message: GROWTH_STATS_MESSAGES.unauthorized };
  }
  return { ok: true };
}

const RESPONSE_KEYS = new Set([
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
]);

export function assertPublicGrowthStats(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertPublicGrowthStats(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (!RESPONSE_KEYS.has(key)) {
      throw new Error("growth stats response contained an unexpected field");
    }
    if (typeof child === "string" && /@/.test(child)) {
      throw new Error("growth stats response contained an email");
    }
    if (typeof child === "string" && /\+\d{8,}/.test(child)) {
      throw new Error("growth stats response contained a phone number");
    }
    assertPublicGrowthStats(child);
  }
}

function countOf(value: unknown): number {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value)
      ? Number(value)
      : Number.NaN;
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error("growth stats count was not a number");
  }
  return numeric;
}

function isoDateOf(value: unknown): string {
  if (typeof value !== "string" || !isIsoDate(value)) {
    throw new Error("growth stats date was not YYYY-MM-DD");
  }
  return value;
}

export function buildGrowthStatsResponse(input: {
  now: Date;
  from: string;
  to: string;
  totalUsers: number;
  newUsersByDate: ReadonlyMap<string, number>;
  active: { dau: number; wau: number; mau: number };
}): GrowthStatsResponse {
  const days = inclusiveDayCount(input.from, input.to);
  const daily: Array<{ date: string; newUsers: number }> = [];
  for (let offset = 0; offset < days; offset += 1) {
    const date = addIsoDays(input.from, offset);
    daily.push({ date, newUsers: input.newUsersByDate.get(date) ?? 0 });
  }
  const body: GrowthStatsResponse = {
    generatedAt: input.now.toISOString(),
    timezone: GROWTH_STATS_TIMEZONE,
    range: { from: input.from, to: input.to },
    totals: { users: input.totalUsers },
    daily,
    active: {
      dau: input.active.dau,
      wau: input.active.wau,
      mau: input.active.mau,
      basis: ACTIVE_USER_BASIS,
    },
  };
  assertPublicGrowthStats(body);
  return body;
}

export async function loadGrowthStats(
  db: GrowthStatsDb,
  range: { from: string; to: string },
  now: Date,
): Promise<GrowthStatsResponse> {
  const [totals, daily, active] = await Promise.all([
    db.query(GROWTH_STATS_SQL.totals, [range.to]),
    db.query(GROWTH_STATS_SQL.daily, [range.from, range.to]),
    db.query(GROWTH_STATS_SQL.active, [range.to]),
  ]);
  const totalRow = totals.rows[0];
  const activeRow = active.rows[0];
  if (!totalRow || !activeRow) {
    throw new Error("growth stats query returned no row");
  }
  const newUsersByDate = new Map<string, number>();
  for (const row of daily.rows) {
    const date = isoDateOf(row.date);
    if (date < range.from || date > range.to) continue;
    newUsersByDate.set(date, countOf(row.new_users));
  }
  return buildGrowthStatsResponse({
    now,
    from: range.from,
    to: range.to,
    totalUsers: countOf(totalRow.users),
    newUsersByDate,
    active: {
      dau: countOf(activeRow.dau),
      wau: countOf(activeRow.wau),
      mau: countOf(activeRow.mau),
    },
  });
}

async function defaultDb(): Promise<GrowthStatsDb> {
  const { pool } = await import("./db");
  return {
    query: (text, values) => pool.query(text, values),
  };
}

export type GrowthStatsRouteOptions = {
  db?: GrowthStatsDb;
  now?: () => Date;
  token?: () => string | undefined;
  rateLimitMax?: number;
};

export function registerGrowthStatsRoute(app: Express, options: GrowthStatsRouteOptions = {}): void {
  // Own in-memory bucket, separate from OTP and login limiters. trust proxy is
  // already 1 in server/index.ts, so req.ip is the caller. One process: if Chat
  // runs more than one instance the cap is this limit times the instance count.
  const limiter = rateLimit({
    windowMs: GROWTH_STATS_RATE_LIMIT.windowMs,
    max: options.rateLimitMax ?? GROWTH_STATS_RATE_LIMIT.max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: GROWTH_STATS_MESSAGES.rateLimit },
  });

  app.get(GROWTH_STATS_PATH, limiter, async (req: Request, res: Response) => {
    const now = options.now ? options.now() : new Date();
    const envToken = options.token ? options.token() : process.env[GROWTH_STATS_TOKEN_ENV];
    const auth = authorizeGrowthStats(req.header("authorization"), envToken);
    if (!auth.ok) {
      res.status(auth.status).json({ message: auth.message });
      return;
    }

    const range = parseGrowthStatsRange(
      { from: req.query.from, to: req.query.to },
      now,
    );
    if (!range.ok) {
      res.status(400).json({ message: range.message });
      return;
    }

    try {
      const db = options.db ?? await defaultDb();
      const body = await loadGrowthStats(db, range, now);
      res.json(body);
    } catch (error) {
      console.error(
        "[growth-stats] failed:",
        error instanceof Error ? error.message : "error",
      );
      if (!res.headersSent) {
        res.status(500).json({ message: GROWTH_STATS_MESSAGES.failed });
      }
    }
  });
}
