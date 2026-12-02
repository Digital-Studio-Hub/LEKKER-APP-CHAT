import test from "node:test";
import assert from "node:assert/strict";
import {
  PENDING_SIGNIN_STORAGE_KEY,
  PENDING_SIGNIN_TTL_MS,
  RESEND_COOLDOWN_MS,
  clearPendingSignIn,
  clipboardCodeForEntry,
  codeFromClipboardText,
  createPendingSignIn,
  isPendingSignInFresh,
  loadPendingSignIn,
  normaliseSignInPhone,
  parsePendingSignIn,
  resendCooldownRemainingMs,
  resendLabel,
  restoredSignInForFlow,
  savePendingSignIn,
  serializePendingSignIn,
  shouldAutoReadClipboard,
  stepAfterResume,
  type PendingSignIn,
  type PendingSignInStore,
} from "./pending-signin";

const NOW = 1_700_000_000_000;

function memoryStore(initial?: string) {
  const map = new Map<string, string>();
  if (initial != null) map.set(PENDING_SIGNIN_STORAGE_KEY, initial);
  const store: PendingSignInStore = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
  return { map, store };
}

function sample(overrides: Partial<Parameters<typeof createPendingSignIn>[0]> = {}): PendingSignIn {
  const record = createPendingSignIn({
    phone: "082 123 4567",
    sentAt: NOW,
    channel: "whatsapp",
    flow: "login",
    isExistingUser: true,
    ...overrides,
  });
  assert.ok(record);
  return record;
}

test("normalises South African mobiles the same way the server does", () => {
  assert.equal(normaliseSignInPhone("082 123 4567"), "+27821234567");
  assert.equal(normaliseSignInPhone("+27821234567"), "+27821234567");
  assert.equal(normaliseSignInPhone("27821234567"), "+27821234567");
  assert.equal(normaliseSignInPhone("123"), null);
});

test("stored sign-in is phone, step, sentAt, and channel — never the OTP", () => {
  const record = sample();
  assert.equal(record.phone, "+27821234567");
  assert.equal(record.step, "code");
  assert.equal(record.channel, "whatsapp");
  assert.equal(record.flow, "login");
  const raw = serializePendingSignIn({ ...record, code: "999999" } as PendingSignIn);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), [
    "channel",
    "flow",
    "isExistingUser",
    "phone",
    "sentAt",
    "step",
  ]);
  assert.equal(parsed.code, undefined);
  assert.equal(raw.includes("999999"), false);
});

test("save and load round-trip a fresh code step", async () => {
  const { map, store } = memoryStore();
  await savePendingSignIn(store, sample());
  const loaded = await loadPendingSignIn(store, NOW + 1000);
  assert.equal(loaded?.phone, "+27821234567");
  assert.equal(loaded?.step, "code");
  assert.equal(loaded?.sentAt, NOW);
  assert.equal(loaded?.channel, "whatsapp");
  assert.equal(loaded?.isExistingUser, true);
  assert.equal(map.has(PENDING_SIGNIN_STORAGE_KEY), true);
});

test("login restore ignores an add-profile record and the reverse", () => {
  const login = sample({ flow: "login" });
  const extra = sample({ flow: "add-profile", phone: "+27710000000", isExistingUser: false });
  assert.equal(restoredSignInForFlow(login, "login")?.flow, "login");
  assert.equal(restoredSignInForFlow(login, "add-profile"), null);
  assert.equal(restoredSignInForFlow(extra, "add-profile")?.phone, "+27710000000");
  assert.equal(restoredSignInForFlow(null, "login"), null);
});

test("an expired record is dropped and removed from storage", async () => {
  const { map, store } = memoryStore();
  await savePendingSignIn(store, sample());
  const atExpiry = await loadPendingSignIn(store, NOW + PENDING_SIGNIN_TTL_MS);
  assert.equal(atExpiry?.step, "code");
  assert.equal(map.has(PENDING_SIGNIN_STORAGE_KEY), true);

  const after = await loadPendingSignIn(store, NOW + PENDING_SIGNIN_TTL_MS + 1);
  assert.equal(after, null);
  assert.equal(map.has(PENDING_SIGNIN_STORAGE_KEY), false);
  assert.equal(isPendingSignInFresh(NOW, NOW + PENDING_SIGNIN_TTL_MS), true);
  assert.equal(isPendingSignInFresh(NOW, NOW + PENDING_SIGNIN_TTL_MS + 1), false);
});

test("a record that contains an OTP is rejected and deleted", async () => {
  const leaked = JSON.stringify({ ...sample(), code: "654321" });
  assert.equal(parsePendingSignIn(leaked, NOW), null);
  const { map, store } = memoryStore(leaked);
  assert.equal(await loadPendingSignIn(store, NOW), null);
  assert.equal(map.has(PENDING_SIGNIN_STORAGE_KEY), false);
});

test("malformed storage is cleared", async () => {
  const { map, store } = memoryStore("{not json");
  assert.equal(await loadPendingSignIn(store, NOW), null);
  assert.equal(map.has(PENDING_SIGNIN_STORAGE_KEY), false);
  const phoneStep = memoryStore(JSON.stringify({ ...sample(), step: "phone" }));
  assert.equal(await loadPendingSignIn(phoneStep.store, NOW), null);
  assert.equal(phoneStep.map.has(PENDING_SIGNIN_STORAGE_KEY), false);
});

test("change number and successful verify clear the pending sign-in", async () => {
  const { map, store } = memoryStore();
  await savePendingSignIn(store, sample());
  await clearPendingSignIn(store);
  assert.equal(map.has(PENDING_SIGNIN_STORAGE_KEY), false);
  assert.equal(await loadPendingSignIn(store, NOW), null);
});

test("resend cooldown is derived from sentAt and survives a restore", async () => {
  const sentAt = NOW - 15_000;
  const { store } = memoryStore();
  await savePendingSignIn(store, sample({ sentAt }));
  const restored = await loadPendingSignIn(store, NOW);
  assert.ok(restored);
  assert.equal(resendCooldownRemainingMs(restored.sentAt, NOW), RESEND_COOLDOWN_MS - 15_000);
  assert.equal(resendCooldownRemainingMs(sentAt, sentAt + RESEND_COOLDOWN_MS), 0);
  assert.equal(resendCooldownRemainingMs(sentAt, sentAt + RESEND_COOLDOWN_MS + 1), 0);
  assert.equal(resendLabel(45_000), "Resend code in 45s");
  assert.equal(resendLabel(0), "Resend code");
});

test("resume keeps the code step until the 10-minute window ends", () => {
  const pending = sample();
  assert.equal(
    stepAfterResume({ current: "code", pending, flow: "login", inMemorySentAt: NOW, now: NOW + 1000 }),
    "code",
  );
  assert.equal(
    stepAfterResume({
      current: "code",
      pending: null,
      flow: "login",
      inMemorySentAt: NOW,
      now: NOW + 1000,
    }),
    "code",
  );
  assert.equal(
    stepAfterResume({
      current: "code",
      pending: null,
      flow: "login",
      inMemorySentAt: NOW,
      now: NOW + PENDING_SIGNIN_TTL_MS + 1,
    }),
    "phone",
  );
  assert.equal(
    stepAfterResume({ current: "phone", pending, flow: "login", inMemorySentAt: null, now: NOW }),
    "phone",
  );
  const other = sample({ flow: "add-profile" });
  assert.equal(
    stepAfterResume({
      current: "code",
      pending: other,
      flow: "login",
      inMemorySentAt: NOW,
      now: NOW,
    }),
    "code",
  );
  assert.equal(
    stepAfterResume({
      current: "code",
      pending: other,
      flow: "login",
      inMemorySentAt: NOW,
      now: NOW + PENDING_SIGNIN_TTL_MS + 1,
    }),
    "phone",
  );
});

test("clipboard fill accepts 4–8 digits and skips the iOS resume read", async () => {
  assert.equal(codeFromClipboardText("123456"), "123456");
  assert.equal(codeFromClipboardText("  12 34 56 "), "123456");
  assert.equal(codeFromClipboardText("1234"), "1234");
  assert.equal(codeFromClipboardText("12345678"), "123456");
  assert.equal(codeFromClipboardText("123"), null);
  assert.equal(codeFromClipboardText("123456789"), null);
  assert.equal(codeFromClipboardText("Your code is 123456"), null);
  assert.equal(codeFromClipboardText(null), null);

  assert.equal(shouldAutoReadClipboard("android"), true);
  assert.equal(shouldAutoReadClipboard("ios"), false);
  assert.equal(shouldAutoReadClipboard("web"), false);

  let reads = 0;
  const read = async () => {
    reads += 1;
    return "123456";
  };
  assert.equal(await clipboardCodeForEntry({ platform: "ios", reason: "resume", read }), null);
  assert.equal(reads, 0);
  assert.equal(await clipboardCodeForEntry({ platform: "ios", reason: "tap", read }), "123456");
  assert.equal(await clipboardCodeForEntry({ platform: "android", reason: "resume", read }), "123456");
  assert.equal(reads, 2);

  const empty = await clipboardCodeForEntry({
    platform: "android",
    reason: "tap",
    read: async () => {
      throw new Error("clipboard unavailable");
    },
  });
  assert.equal(empty, null);
});
