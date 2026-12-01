import type { Request, RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { isAppleReviewPhone } from "./apple-review-auth";
import { normaliseMobile } from "../shared/mobile-utils";

/**
 * OTP sign-in limits. Buckets are per normalised identifier (E.164 phone or
 * lowercased email) plus a separate per-IP cap, so one phone cannot lock out
 * every other user.
 *
 * Send code (SMS, email, WhatsApp):
 *   - 3 per 15 minutes per identifier
 *   - 10 per hour per identifier
 *   - 20 per hour per IP
 * Verify code:
 *   - 10 per 15 minutes per identifier (wrong codes count)
 *   - 40 per 15 minutes per IP
 *
 * The JSON body stays `{ message: "Too many verification attempts. Please try again in an hour." }`
 * with HTTP 429 and Retry-After so app 1.2.9 can keep displaying it. Retry-After
 * is the window that actually tripped (15 minutes or 1 hour).
 *
 * Hit counts use the default in-memory store (one bucket per process). That matches
 * a single server instance. If Chat scales beyond one instance, move these stores
 * to a shared backend (for example Redis) before raising the instance count, or
 * the effective cap becomes limit × instance count.
 */
export const OTP_RATE_LIMIT_MESSAGE = {
  message: "Too many verification attempts. Please try again in an hour.",
} as const;

export const OTP_LIMITS = {
  sendPerIdentifierPer15Min: 3,
  sendPerIdentifierPerHour: 10,
  sendPerIpPerHour: 20,
  verifyPerIdentifierPer15Min: 10,
  verifyPerIpPer15Min: 40,
} as const;

const FIFTEEN_MIN = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Same rules as `normalizePhone` in routes.ts. SMS send/verify accept a few
 * numbers `normaliseMobile` rejects; those still need their own bucket.
 */
function smsNormalizePhone(raw: string): string {
  const digits = raw.replace(/[\s\-().]/g, "");
  if (digits.startsWith("+")) return digits;
  if (digits.startsWith("0")) return "+27" + digits.slice(1);
  if (digits.startsWith("27")) return "+" + digits;
  if (digits.length >= 7) return "+27" + digits;
  return digits;
}

function phoneIdentifier(raw: unknown, whatsapp: boolean): string | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (trimmed.length < 6) return null;
  const e164 = normaliseMobile(trimmed);
  if (e164) return `phone:${e164}`;
  if (whatsapp) return null;
  const fallback = smsNormalizePhone(trimmed);
  if (!fallback || fallback.trim().length < 6) return null;
  return `phone:${fallback}`;
}

function emailIdentifier(raw: unknown, trimBeforeValidate: boolean): string | null {
  if (typeof raw !== "string") return null;
  // verify-email-code looks the code up with email.trim().toLowerCase() and does
  // not reject surrounding whitespace first. Trim before the pattern check so
  // " user@example.com " shares the real address's bucket. send-email-code
  // rejects that input with 400 before trim, so those requests stay unkeyed.
  const value = trimBeforeValidate ? raw.trim() : raw;
  if (!EMAIL_RE.test(value)) return null;
  return `email:${value.trim().toLowerCase()}`;
}

/** E.164 phone or lowercased email for this OTP route. Null when the body cannot be keyed. */
export function otpIdentifierKey(req: Request): string | null {
  const path = req.path || "";
  if (path.includes("email")) return emailIdentifier(req.body?.email, path.includes("verify"));
  return phoneIdentifier(req.body?.phone, path.includes("whatsapp"));
}

/** Exact previous behaviour: a present Apple Review phone skips OTP limiting. */
function isAppleReviewOtpRequest(req: Request): boolean {
  const raw = req.body?.phone;
  return raw ? isAppleReviewPhone(String(raw)) : false;
}

function skipSendIdentifier(req: Request): boolean {
  if (isAppleReviewOtpRequest(req)) return true;
  // Missing/invalid phone or email never enters the per-identifier bucket.
  return otpIdentifierKey(req) === null;
}

function skipVerifyIdentifier(req: Request): boolean {
  if (isAppleReviewOtpRequest(req)) return true;
  if (otpIdentifierKey(req) === null) return true;
  // Missing code is a validation failure. A present code, including a wrong one, counts.
  const code = req.body?.code;
  if (code == null || String(code).trim() === "") return true;
  return false;
}

function otpIdentifierGenerator(req: Request): string {
  // skip() drops unkeyed bodies first. A unique fallback avoids one shared bucket
  // if that ever changes. Do not key this on the socket address.
  return otpIdentifierKey(req) ?? `otp:unkeyed:${Date.now()}:${Math.random()}`;
}

const shared = {
  standardHeaders: true as const,
  legacyHeaders: false,
  statusCode: 429,
  message: { message: OTP_RATE_LIMIT_MESSAGE.message },
};

export type OtpLimiterSet = {
  sendPerIdentifier15m: RequestHandler;
  sendPerIdentifier1h: RequestHandler;
  sendPerIp1h: RequestHandler;
  verifyPerIdentifier15m: RequestHandler;
  verifyPerIp15m: RequestHandler;
};

export function createOtpLimiters(): OtpLimiterSet {
  // skipFailedRequests is not used. It would also ignore wrong verify codes
  // (HTTP 400). Validation misses are skipped up front; everything else counts.
  // IP limiters keep the default key (req.ip via ipKeyGenerator) so trust proxy
  // and the library's proxy validations stay in effect.
  return {
    sendPerIdentifier15m: rateLimit({
      ...shared,
      windowMs: FIFTEEN_MIN,
      max: OTP_LIMITS.sendPerIdentifierPer15Min,
      skip: skipSendIdentifier,
      keyGenerator: otpIdentifierGenerator,
    }),
    sendPerIdentifier1h: rateLimit({
      ...shared,
      windowMs: ONE_HOUR,
      max: OTP_LIMITS.sendPerIdentifierPerHour,
      skip: skipSendIdentifier,
      keyGenerator: otpIdentifierGenerator,
    }),
    sendPerIp1h: rateLimit({
      ...shared,
      windowMs: ONE_HOUR,
      max: OTP_LIMITS.sendPerIpPerHour,
      skip: isAppleReviewOtpRequest,
    }),
    verifyPerIdentifier15m: rateLimit({
      ...shared,
      windowMs: FIFTEEN_MIN,
      max: OTP_LIMITS.verifyPerIdentifierPer15Min,
      skip: skipVerifyIdentifier,
      keyGenerator: otpIdentifierGenerator,
    }),
    verifyPerIp15m: rateLimit({
      ...shared,
      windowMs: FIFTEEN_MIN,
      max: OTP_LIMITS.verifyPerIpPer15Min,
      skip: isAppleReviewOtpRequest,
    }),
  };
}
