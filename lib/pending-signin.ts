import { normaliseMobile } from "../shared/mobile-utils";

/**
 * Pending WhatsApp sign-in, kept across remounts and Android process death.
 * The OTP itself is never written. Server codes expire 10 minutes after send
 * (`expiresAt` in the WhatsApp send-code route).
 */
export const PENDING_SIGNIN_STORAGE_KEY = "lekker_pending_signin";
export const PENDING_SIGNIN_TTL_MS = 10 * 60 * 1000;
export const RESEND_COOLDOWN_MS = 60 * 1000;

export type PendingSignInChannel = "whatsapp";
export type PendingSignInFlow = "login" | "add-profile";
export type SignInStep = "phone" | "code";

export interface PendingSignIn {
  phone: string;
  step: "code";
  sentAt: number;
  channel: PendingSignInChannel;
  flow: PendingSignInFlow;
  isExistingUser: boolean;
}

export interface PendingSignInStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

const STORED_FIELDS = ["phone", "step", "sentAt", "channel", "flow", "isExistingUser"] as const;

const CHANNELS = new Set<PendingSignInChannel>(["whatsapp"]);
const FLOWS = new Set<PendingSignInFlow>(["login", "add-profile"]);

export function normaliseSignInPhone(raw: string): string | null {
  return normaliseMobile(raw);
}

export function isPendingSignInFresh(sentAt: number, now: number): boolean {
  if (!Number.isFinite(sentAt) || !Number.isFinite(now)) return false;
  const age = now - sentAt;
  // A clock step of up to a minute still counts as the same send.
  if (age < -60_000) return false;
  return age <= PENDING_SIGNIN_TTL_MS;
}

export function resendCooldownRemainingMs(
  sentAt: number,
  now: number,
  cooldownMs: number = RESEND_COOLDOWN_MS,
): number {
  if (!Number.isFinite(sentAt) || !Number.isFinite(now) || cooldownMs <= 0) return 0;
  return Math.max(0, sentAt + cooldownMs - now);
}

export function resendLabel(cooldownMs: number): string {
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return "Resend code";
  return `Resend code in ${Math.ceil(cooldownMs / 1000)}s`;
}

export function createPendingSignIn(input: {
  phone: string;
  sentAt: number;
  channel: PendingSignInChannel;
  flow: PendingSignInFlow;
  isExistingUser?: boolean;
}): PendingSignIn | null {
  const phone = normaliseSignInPhone(input.phone);
  if (!phone) return null;
  if (!Number.isFinite(input.sentAt)) return null;
  if (!CHANNELS.has(input.channel) || !FLOWS.has(input.flow)) return null;
  return {
    phone,
    step: "code",
    sentAt: input.sentAt,
    channel: input.channel,
    flow: input.flow,
    isExistingUser: input.isExistingUser === true,
  };
}

export function serializePendingSignIn(record: PendingSignIn): string {
  const safe: Record<string, string | number | boolean> = {};
  const source = record as unknown as Record<string, unknown>;
  for (const key of STORED_FIELDS) {
    safe[key] = source[key] as string | number | boolean;
  }
  safe.step = "code";
  safe.isExistingUser = record.isExistingUser === true;
  return JSON.stringify(safe);
}

function isChannel(value: unknown): value is PendingSignInChannel {
  return typeof value === "string" && CHANNELS.has(value as PendingSignInChannel);
}

function isFlow(value: unknown): value is PendingSignInFlow {
  return typeof value === "string" && FLOWS.has(value as PendingSignInFlow);
}

/** Parse a stored record. Returns null when it is missing, expired, or holds an OTP. */
export function parsePendingSignIn(raw: string | null | undefined, now: number): PendingSignIn | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  // A code must not survive on disk. Drop the whole record so the next read deletes it.
  if ("code" in record || "otp" in record) return null;
  if (record.step !== "code") return null;
  if (typeof record.phone !== "string" || typeof record.sentAt !== "number") return null;
  if (!isChannel(record.channel) || !isFlow(record.flow)) return null;
  if (!isPendingSignInFresh(record.sentAt, now)) return null;
  const phone = normaliseSignInPhone(record.phone);
  if (!phone) return null;
  return {
    phone,
    step: "code",
    sentAt: record.sentAt,
    channel: record.channel,
    flow: record.flow,
    isExistingUser: record.isExistingUser === true,
  };
}

export function restoredSignInForFlow(
  pending: PendingSignIn | null,
  flow: PendingSignInFlow,
): PendingSignIn | null {
  if (!pending || pending.flow !== flow || pending.step !== "code") return null;
  return pending;
}

/**
 * Resume must not leave the code step while the send is still inside the
 * 10-minute window. Phone is returned only when that window has passed
 * (or the screen was already on the phone step).
 */
export function stepAfterResume(input: {
  current: SignInStep;
  pending: PendingSignIn | null;
  flow: PendingSignInFlow;
  inMemorySentAt?: number | null;
  now: number;
}): SignInStep {
  if (input.current !== "code") return input.current;
  const match = restoredSignInForFlow(input.pending, input.flow);
  if (match) return "code";
  if (input.inMemorySentAt != null && isPendingSignInFresh(input.inMemorySentAt, input.now)) {
    return "code";
  }
  return "phone";
}

/** Clipboard text is a code only when the whole value is 4–8 digits. */
export function codeFromClipboardText(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const compact = text.trim().replace(/[\s-]/g, "");
  if (!/^\d{4,8}$/.test(compact)) return null;
  return compact.slice(0, 6);
}

/**
 * Automatic clipboard reads show the iOS paste banner. Only Android can
 * check on resume without that prompt. A tap may read on every platform.
 */
export function shouldAutoReadClipboard(platform: string): boolean {
  return platform === "android";
}

export async function clipboardCodeForEntry(opts: {
  platform: string;
  reason: "tap" | "resume";
  read: () => Promise<string | null>;
}): Promise<string | null> {
  if (opts.reason === "resume" && !shouldAutoReadClipboard(opts.platform)) return null;
  try {
    return codeFromClipboardText(await opts.read());
  } catch {
    return null;
  }
}

export async function savePendingSignIn(store: PendingSignInStore, record: PendingSignIn): Promise<void> {
  await store.setItem(PENDING_SIGNIN_STORAGE_KEY, serializePendingSignIn(record));
}

export async function loadPendingSignIn(
  store: PendingSignInStore,
  now: number = Date.now(),
): Promise<PendingSignIn | null> {
  const raw = await store.getItem(PENDING_SIGNIN_STORAGE_KEY);
  const parsed = parsePendingSignIn(raw, now);
  if (raw && !parsed) await store.removeItem(PENDING_SIGNIN_STORAGE_KEY);
  return parsed;
}

export async function clearPendingSignIn(store: PendingSignInStore): Promise<void> {
  await store.removeItem(PENDING_SIGNIN_STORAGE_KEY);
}
