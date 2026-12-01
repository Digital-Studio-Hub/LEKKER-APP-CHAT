import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import test from "node:test";
import express, { type Express, type Request, type Response } from "express";
import { normaliseMobile } from "../shared/mobile-utils";
import {
  OTP_LIMITS,
  OTP_RATE_LIMIT_MESSAGE,
  createOtpLimiters,
  otpIdentifierKey,
  type OtpLimiterSet,
} from "./otp-rate-limit";

const MESSAGE = OTP_RATE_LIMIT_MESSAGE.message;

function fakeReq(path: string, body: Record<string, unknown>): Request {
  return { path, body } as Request;
}

test("chosen OTP limits and the app-facing 429 message stay fixed", () => {
  assert.deepEqual(OTP_LIMITS, {
    sendPerIdentifierPer15Min: 3,
    sendPerIdentifierPerHour: 10,
    sendPerIpPerHour: 20,
    verifyPerIdentifierPer15Min: 10,
    verifyPerIpPer15Min: 40,
  });
  assert.equal(MESSAGE, "Too many verification attempts. Please try again in an hour.");
});

test("identifier keys use E.164 phone or lowercased email for that route", () => {
  const sms = otpIdentifierKey(fakeReq("/api/auth/send-phone-code", { phone: "082 123 4567" }));
  const whatsapp = otpIdentifierKey(fakeReq("/api/auth/whatsapp/send-code", { phone: "+27821234567" }));
  const verify = otpIdentifierKey(fakeReq("/api/auth/verify-phone-code", { phone: "27821234567" }));
  assert.equal(sms, "phone:+27821234567");
  assert.equal(whatsapp, sms);
  assert.equal(verify, sms);

  assert.equal(otpIdentifierKey(fakeReq("/api/auth/send-phone-code", { phone: "123" })), null);
  assert.equal(otpIdentifierKey(fakeReq("/api/auth/whatsapp/send-code", { phone: "123456" })), null);
  assert.equal(otpIdentifierKey(fakeReq("/api/auth/send-phone-code", { phone: "123456" })), "phone:123456");

  const email = otpIdentifierKey(fakeReq("/api/auth/send-email-code", { email: "User@Example.com" }));
  assert.equal(email, "email:user@example.com");
  assert.equal(
    otpIdentifierKey(fakeReq("/api/auth/verify-email-code", { email: "USER@example.com" })),
    email,
  );
  assert.equal(
    otpIdentifierKey(fakeReq("/api/auth/verify-email-code", { email: "  User@Example.com  " })),
    email,
  );
  assert.equal(otpIdentifierKey(fakeReq("/api/auth/send-email-code", { email: "not-an-email" })), null);
  assert.equal(otpIdentifierKey(fakeReq("/api/auth/send-email-code", { email: " user@example.com" })), null);

  assert.equal(
    otpIdentifierKey(
      fakeReq("/api/auth/whatsapp/send-code", { phone: "+27821234567", email: "not-an-email" }),
    ),
    "phone:+27821234567",
  );
});

test("app setup trusts one proxy hop and routes no longer share phoneVerifyLimiter", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const index = readFileSync(join(dir, "index.ts"), "utf8");
  assert.match(index, /app\.set\("trust proxy", 1\)/);

  const routes = readFileSync(join(dir, "routes.ts"), "utf8");
  assert.equal(routes.includes("phoneVerifyLimiter"), false);
  assert.equal(routes.includes("RATE_LIMIT_VALIDATE"), false);
  for (const path of [
    "/api/auth/send-phone-code",
    "/api/auth/send-email-code",
    "/api/auth/whatsapp/send-code",
  ]) {
    assert.match(routes, new RegExp(`app\\.post\\("${path}", otpSendLimiters,`));
  }
  for (const path of [
    "/api/auth/verify-email-code",
    "/api/auth/verify-phone-code",
    "/api/auth/whatsapp/verify",
  ]) {
    assert.match(routes, new RegExp(`app\\.post\\("${path}", otpVerifyLimiters,`));
  }

  const gitignore = readFileSync(join(dir, "../.gitignore"), "utf8");
  assert.match(gitignore, /^node_modules\/$/m);
  assert.match(gitignore, /^dist\/$/m);
});

type Hit = {
  status: number;
  body: { message?: string; ok?: boolean; verified?: boolean };
  retryAfter: string | null;
  type: string | null;
};

async function withApp(setup: (app: Express) => void, fn: (base: string) => Promise<void>) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  setup(app);
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function post(base: string, path: string, body: unknown, forwardedFor = "203.0.113.10"): Promise<Hit> {
  const res = await fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": forwardedFor,
    },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let parsed: Hit["body"] = {};
  try {
    parsed = JSON.parse(text) as Hit["body"];
  } catch {
    parsed = { message: text };
  }
  return {
    status: res.status,
    body: parsed,
    retryAfter: res.headers.get("retry-after"),
    type: res.headers.get("content-type"),
  };
}

function assertLimited(hit: Hit) {
  assert.equal(hit.status, 429);
  assert.deepEqual(hit.body, { message: MESSAGE });
  assert.match(hit.type || "", /application\/json/);
  const seconds = Number(hit.retryAfter);
  assert.equal(Number.isInteger(seconds), true);
  assert.equal(seconds > 0, true);
}

function sendPhone(req: Request, res: Response) {
  const raw = req.body?.phone;
  if (!raw || String(raw).trim().length < 6) {
    return res.status(400).json({ message: "Valid phone number is required" });
  }
  res.json({ message: "Verification code sent to your phone" });
}

function sendEmail(req: Request, res: Response) {
  const email = req.body?.email;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: "Valid email address is required" });
  }
  res.json({ message: "Verification code sent to your email" });
}

function sendWhatsapp(req: Request, res: Response) {
  const raw = req.body?.phone;
  if (!raw || String(raw).trim().length < 6) {
    return res.status(400).json({ message: "Valid phone number is required" });
  }
  if (!normaliseMobile(String(raw).trim())) {
    return res.status(400).json({ message: "Could not parse phone number" });
  }
  res.json({ message: "Verification code sent via WhatsApp" });
}

function verifyAny(req: Request, res: Response) {
  const email = req.body?.email;
  const phone = req.body?.phone ? String(req.body.phone).trim() : "";
  const code = req.body?.code;
  const identifierOk = req.path.includes("email")
    ? typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    : phone.length >= 6 && (req.path.includes("whatsapp") ? normaliseMobile(phone) != null : true);
  if (!identifierOk || code == null || String(code).trim() === "") {
    return res.status(400).json({
      message: req.path.includes("email")
        ? "Email and code are required"
        : "Phone number and code are required",
    });
  }
  if (String(code).trim() !== "000000") {
    return res.status(400).json({ message: "Incorrect code. Please try again." });
  }
  res.json({ verified: true });
}

function mountOtp(app: Express, limiters: OtpLimiterSet) {
  const send = [limiters.sendPerIdentifier15m, limiters.sendPerIdentifier1h, limiters.sendPerIp1h];
  const verify = [limiters.verifyPerIdentifier15m, limiters.verifyPerIp15m];
  app.post("/api/auth/send-phone-code", send, sendPhone);
  app.post("/api/auth/send-email-code", send, sendEmail);
  app.post("/api/auth/whatsapp/send-code", send, sendWhatsapp);
  app.post("/api/auth/verify-phone-code", verify, verifyAny);
  app.post("/api/auth/verify-email-code", verify, verifyAny);
  app.post("/api/auth/whatsapp/verify", verify, verifyAny);
}

test("send-code buckets are per phone, and the fourth try in 15 minutes is the old 429", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => mountOtp(app, limiters), async (base) => {
    const path = "/api/auth/whatsapp/send-code";
    const ip = "203.0.113.10";
    for (let i = 0; i < OTP_LIMITS.sendPerIdentifierPer15Min; i++) {
      const hit = await post(base, path, { phone: "0821110001" }, ip);
      assert.equal(hit.status, 200);
    }
    assertLimited(await post(base, path, { phone: "+27821110001" }, ip));
    assertLimited(await post(base, path, { phone: "27821110001" }, "203.0.113.11"));
    const other = await post(base, path, { phone: "0821110002" }, ip);
    assert.equal(other.status, 200);

    const shared = "+27821110003";
    assert.equal((await post(base, "/api/auth/whatsapp/send-code", { phone: shared }, ip)).status, 200);
    assert.equal((await post(base, "/api/auth/whatsapp/send-code", { phone: shared }, ip)).status, 200);
    assert.equal((await post(base, "/api/auth/send-phone-code", { phone: shared }, ip)).status, 200);
    assertLimited(await post(base, "/api/auth/send-phone-code", { phone: shared }, ip));
  });
});

test("send-code email bucket is case-insensitive", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => mountOtp(app, limiters), async (base) => {
    const path = "/api/auth/send-email-code";
    for (const email of ["User@Example.com", "user@example.com", "USER@example.com"]) {
      assert.equal((await post(base, path, { email })).status, 200);
    }
    assertLimited(await post(base, path, { email: "user@example.com" }));
    assert.equal((await post(base, path, { email: "other@example.com" })).status, 200);
  });
});

test("invalid send bodies skip the identifier bucket and still consume the IP cap", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => mountOtp(app, limiters), async (base) => {
    const path = "/api/auth/send-phone-code";
    const ip = "203.0.113.30";
    for (let i = 0; i < 5; i++) {
      const hit = await post(base, path, { phone: "12" }, ip);
      assert.equal(hit.status, 400);
      assert.equal(hit.body.message, "Valid phone number is required");
    }
    for (let i = 0; i < OTP_LIMITS.sendPerIdentifierPer15Min; i++) {
      assert.equal((await post(base, path, { phone: "0823334444" }, ip)).status, 200);
    }
    assertLimited(await post(base, path, { phone: "0823334444" }, ip));

    const wa = "/api/auth/whatsapp/send-code";
    for (let i = 0; i < 4; i++) {
      const hit = await post(base, wa, { phone: "123456" }, "203.0.113.31");
      assert.equal(hit.status, 400);
      assert.equal(hit.body.message, "Could not parse phone number");
    }
    assert.equal((await post(base, wa, { phone: "+27824440000" }, "203.0.113.31")).status, 200);
  });
});

test("twenty invalid sends from one IP block that IP and not a different client", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => mountOtp(app, limiters), async (base) => {
    const path = "/api/auth/send-phone-code";
    const ip = "203.0.113.40";
    for (let i = 0; i < OTP_LIMITS.sendPerIpPerHour; i++) {
      const hit = await post(base, path, { phone: "" }, ip);
      assert.equal(hit.status, 400, `invalid ${i} was ${hit.status}`);
    }
    assertLimited(await post(base, path, { phone: "0821112222" }, ip));
    assert.equal((await post(base, path, { phone: "0821112222" }, "203.0.113.41")).status, 200);
  });
});

test("IP cap follows the trusted hop, so a spoofed X-Forwarded-For entry is not a new client", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => mountOtp(app, limiters), async (base) => {
    const path = "/api/auth/send-phone-code";
    const ip = "203.0.113.50";
    for (let i = 0; i < OTP_LIMITS.sendPerIpPerHour; i++) {
      const phone = `+2783${String(1000000 + i)}`;
      const hit = await post(base, path, { phone }, ip);
      assert.equal(hit.status, 200, `send ${i} status ${hit.status} body ${JSON.stringify(hit.body)}`);
    }
    assertLimited(await post(base, path, { phone: "+27839990000" }, ip));
    assertLimited(
      await post(base, path, { phone: "+27839990001" }, `198.51.100.9, ${ip}`),
    );
    assert.equal(
      (await post(base, path, { phone: "+27839990002" }, "198.51.100.20")).status,
      200,
    );
  });
});

test("the hourly per-identifier send cap trips on the 11th send when the 15-minute cap is not in front", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => {
    app.post("/api/auth/send-phone-code", limiters.sendPerIdentifier1h, sendPhone);
  }, async (base) => {
    const phone = "+27826667777";
    for (let i = 0; i < OTP_LIMITS.sendPerIdentifierPerHour; i++) {
      assert.equal((await post(base, "/api/auth/send-phone-code", { phone })).status, 200);
    }
    assertLimited(await post(base, "/api/auth/send-phone-code", { phone }));
  });
});

test("wrong verify codes count and missing identifiers do not", async () => {
  const limiters = createOtpLimiters();
  await withApp((app) => mountOtp(app, limiters), async (base) => {
    const path = "/api/auth/whatsapp/verify";
    const ip = "203.0.113.60";
    const phone = "+27824445555";
    for (let i = 0; i < OTP_LIMITS.verifyPerIdentifierPer15Min; i++) {
      const hit = await post(base, path, { phone, code: "111111" }, ip);
      assert.equal(hit.status, 400);
      assert.equal(hit.body.message, "Incorrect code. Please try again.");
    }
    assertLimited(await post(base, path, { phone, code: "999999" }, ip));

    const fresh = "+27824445556";
    for (let i = 0; i < 12; i++) {
      const hit = await post(base, path, { phone: fresh }, ip);
      assert.equal(hit.status, 400);
      assert.equal(hit.body.message, "Phone number and code are required");
    }
    for (let i = 0; i < OTP_LIMITS.verifyPerIdentifierPer15Min; i++) {
      const hit = await post(base, path, { phone: fresh, code: "222222" }, ip);
      assert.equal(hit.status, 400);
    }
    assertLimited(await post(base, path, { phone: fresh, code: "222222" }, ip));

    const emailPath = "/api/auth/verify-email-code";
    for (let i = 0; i < OTP_LIMITS.verifyPerIdentifierPer15Min; i++) {
      const hit = await post(base, emailPath, { email: "Person@Example.com", code: "333333" }, "203.0.113.61");
      assert.equal(hit.status, 400);
    }
    assertLimited(
      await post(base, emailPath, { email: "person@example.com", code: "333333" }, "203.0.113.61"),
    );
    // Surrounding spaces still hit the same verify bucket. The route trims before lookup.
    assertLimited(
      await post(base, emailPath, { email: "  person@example.com  ", code: "444444" }, "203.0.113.61"),
    );

    const spaced = "spaced@example.com";
    const spacedIp = "203.0.113.62";
    for (let i = 0; i < OTP_LIMITS.verifyPerIdentifierPer15Min - 1; i++) {
      assert.equal((await post(base, emailPath, { email: spaced, code: "555555" }, spacedIp)).status, 400);
    }
    const padded = await post(base, emailPath, { email: `  ${spaced}  `, code: "555555" }, spacedIp);
    assert.equal(padded.status, 400);
    assertLimited(await post(base, emailPath, { email: spaced, code: "555555" }, spacedIp));
  });
});

test("Apple Review phone is not counted by send, verify, or the IP cap", async () => {
  const prevPhone = process.env.APPLE_REVIEW_PHONE;
  const prevCode = process.env.APPLE_REVIEW_CODE;
  process.env.APPLE_REVIEW_PHONE = "0820001111";
  process.env.APPLE_REVIEW_CODE = "654321";
  try {
    const limiters = createOtpLimiters();
    await withApp((app) => mountOtp(app, limiters), async (base) => {
      const ip = "203.0.113.70";
      for (let i = 0; i < OTP_LIMITS.sendPerIpPerHour + 5; i++) {
        const hit = await post(base, "/api/auth/whatsapp/send-code", { phone: "0820001111" }, ip);
        assert.equal(hit.status, 200, `review send ${i} status ${hit.status}`);
      }
      for (let i = 0; i < OTP_LIMITS.sendPerIdentifierPer15Min; i++) {
        assert.equal(
          (await post(base, "/api/auth/whatsapp/send-code", { phone: "+27825556666" }, ip)).status,
          200,
        );
      }
      assertLimited(await post(base, "/api/auth/whatsapp/send-code", { phone: "+27825556666" }, ip));

      for (let i = 0; i < OTP_LIMITS.verifyPerIdentifierPer15Min + 5; i++) {
        const hit = await post(
          base,
          "/api/auth/whatsapp/verify",
          { phone: "+27820001111", code: "000000" },
          ip,
        );
        assert.equal(hit.status, 200, `review verify ${i} status ${hit.status}`);
      }
    });
  } finally {
    if (prevPhone === undefined) delete process.env.APPLE_REVIEW_PHONE;
    else process.env.APPLE_REVIEW_PHONE = prevPhone;
    if (prevCode === undefined) delete process.env.APPLE_REVIEW_CODE;
    else process.env.APPLE_REVIEW_CODE = prevCode;
  }
});
