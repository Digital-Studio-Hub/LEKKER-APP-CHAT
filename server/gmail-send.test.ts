import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import * as mail from "./gmail";

const MAIL_ENV = [
  "SMTP2GO_CHAT_API_KEY",
  "SMTP2GO_LEKKER_NETWORK_API_KEY",
  "SMTP2GO_API_KEY",
  "SYSTEM_ZEPTOMAIL_API_KEY",
  "SYSTEM_FROM_EMAIL",
  "SYSTEM_FROM_NAME",
  "SYSTEM_EMAIL_PROVIDER",
  "SAFETY_REPORT_ALERT_TO",
  "CHAT_WHATSAPP_ONLY",
];
const saved: Record<string, string | undefined> = {};
let calls: { url: string; init: RequestInit; body: any }[] = [];
let respond: (init: RequestInit) => Promise<Response>;
const originalFetch = globalThis.fetch;
let logs: string[] = [];
const original = { log: console.log, error: console.error, warn: console.warn };

const success = (count = 1) =>
  new Response(JSON.stringify({ data: { email_id: "email-123", succeeded: count, failed: 0, failures: [] } }), { status: 200 });

beforeEach(() => {
  for (const name of MAIL_ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.SMTP2GO_CHAT_API_KEY = "chat-test-key";
  calls = [];
  logs = [];
  respond = async () => success();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init || {}, body: JSON.parse(String(init?.body || "{}")) });
    return respond(init || {});
  }) as typeof fetch;
  for (const level of ["log", "error", "warn"] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  }
});

afterEach(() => {
  mock.timers.reset();
  for (const name of MAIL_ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  globalThis.fetch = originalFetch;
  Object.assign(console, original);
});

function send() {
  return mail.deliverTransactionalEmail("user@example.com", "Hello", "<p>Hello</p>", "Hello");
}

test("sends multiple recipients in one SMTP2GO request with the Chat key", async () => {
  respond = async () => success(2);
  const ok = await mail.sendTransactionalEmail(
    ["one@example.com", "ONE@example.com", "two@example.com"], "Review this", "<p>hi</p>", "hi",
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.smtp2go.com/v3/email/send");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(calls[0].body.to, ["one@example.com", "two@example.com"]);
  assert.equal(calls[0].body.sender, "Lekker Chat <noreply@lekker.network>");
  assert.equal(new Headers(calls[0].init.headers).get("X-Smtp2go-Api-Key"), "chat-test-key");
  assert.equal(calls[0].body.api_key, undefined);
});

test("never uses or falls back to other keys or providers", async () => {
  delete process.env.SMTP2GO_CHAT_API_KEY;
  process.env.SMTP2GO_API_KEY = "customer-test-key";
  process.env.SMTP2GO_LEKKER_NETWORK_API_KEY = "system-test-key";
  process.env.SYSTEM_ZEPTOMAIL_API_KEY = "other-test-key";
  process.env[["INBOUND", "API", "KEY"].join("_")] = "removed-test-key";
  try {
    for (const provider of ["auto", "smtp2go", "zeptomail", "other"]) {
      process.env.SYSTEM_EMAIL_PROVIDER = provider;
      assert.equal((await send()).status, "not_configured");
      assert.deepEqual(mail.plannedEmailProviders(), []);
    }
  } finally {
    delete process.env[["INBOUND", "API", "KEY"].join("_")];
  }
  assert.equal(calls.length, 0);
});

test("refuses a Chat key equal to the customer or system key", async () => {
  for (const name of ["SMTP2GO_API_KEY", "SMTP2GO_LEKKER_NETWORK_API_KEY"]) {
    process.env[name] = " chat-test-key ";
    assert.equal((await send()).status, "not_configured");
    assert.equal(mail.isTransactionalEmailConfigured(), false);
    delete process.env[name];
  }
  assert.equal(calls.length, 0);
  process.env.SMTP2GO_API_KEY = "customer-test-key";
  process.env.SMTP2GO_LEKKER_NETWORK_API_KEY = "system-test-key";
  process.env.SYSTEM_EMAIL_PROVIDER = "zeptomail";
  assert.equal((await send()).status, "sent");
  assert.equal(calls.length, 1);
});

const cases: { name: string; status: number; body: string; expected: string }[] = [
  { name: "HTTP 400", status: 400, body: "private provider body", expected: "rejected" },
  { name: "HTTP 401", status: 401, body: "private provider body", expected: "rejected" },
  { name: "HTTP 429", status: 429, body: "private provider body", expected: "rejected" },
  { name: "error in HTTP 200", status: 200, body: JSON.stringify({ data: { error: "private provider body" } }), expected: "rejected" },
  { name: "failed recipient", status: 200, body: JSON.stringify({ data: { succeeded: 0, failed: 1, failures: ["private provider body"] } }), expected: "rejected" },
  { name: "HTTP 408", status: 408, body: "private provider body", expected: "unconfirmed" },
  { name: "HTTP 500", status: 500, body: JSON.stringify({ data: { email_id: "x", succeeded: 1 } }), expected: "unconfirmed" },
  { name: "HTTP 503", status: 503, body: "private provider body", expected: "unconfirmed" },
  { name: "invalid JSON", status: 200, body: "private provider body", expected: "unconfirmed" },
  { name: "empty answer", status: 204, body: "", expected: "unconfirmed" },
  { name: "null answer", status: 200, body: "null", expected: "unconfirmed" },
  { name: "missing email id", status: 200, body: JSON.stringify({ data: { succeeded: 1, failed: 0 } }), expected: "unconfirmed" },
  { name: "missing success", status: 200, body: JSON.stringify({ data: { email_id: "x", failed: 0 } }), expected: "unconfirmed" },
  { name: "unexpected counts", status: 200, body: JSON.stringify({ data: { email_id: "x", succeeded: "1" } }), expected: "unconfirmed" },
  { name: "contradictory answer", status: 200, body: JSON.stringify({ data: { email_id: "x", succeeded: 1, failed: 1 } }), expected: "unconfirmed" },
];

for (const c of cases) {
  test(c.name + " is not sent and is never retried", async () => {
    process.env.SYSTEM_ZEPTOMAIL_API_KEY = "other-test-key";
    respond = async () => new Response(c.status === 204 ? null : c.body, { status: c.status });
    assert.equal((await send()).status, c.expected);
    assert.equal(calls.length, 1);
    assert.equal(logs.join("\n").includes("private provider body"), false);
    assert.equal(logs.join("\n").includes("chat-test-key"), false);
  });
}

test("network failure is unconfirmed and not retried", async () => {
  respond = async () => { throw new Error("chat-test-key private provider body"); };
  assert.equal((await send()).status, "unconfirmed");
  assert.equal(calls.length, 1);
  assert.equal(logs.join("\n").includes("chat-test-key"), false);
  assert.equal(logs.join("\n").includes("private provider body"), false);
});

test("stops after 20 seconds, including while reading the response", async () => {
  for (const readingBody of [false, true]) {
    calls.length = 0;
    respond = async () => {
      if (!readingBody) return new Promise<Response>(() => {});
      return { status: 200, ok: true, text: () => new Promise<string>(() => {}) } as unknown as Response;
    };
    mock.timers.enable({ apis: ["setTimeout"] });
    let done = false;
    const pending = send().then((r) => { done = true; return r; });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(19_999);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(done, false);
    mock.timers.tick(1);
    assert.equal((await pending).status, "unconfirmed");
    mock.timers.reset();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.signal?.aborted, true);
  }
});

test("keeps an existing lekker.network sender and replaces invalid senders", async () => {
  process.env.SYSTEM_FROM_EMAIL = "hello@lekker.network";
  process.env.SYSTEM_FROM_NAME = "Cledwyn";
  await send();
  assert.equal(calls[0].body.sender, "Cledwyn <hello@lekker.network>");
  for (const bad of ["someone@example.com", "support@lekker.network", "SUPPORT@lekker.network", "delano@lekker.network", "delano@digitalstudiohub.com", "a@lekker.network.example.com", "a@lekker.network\r\nBcc: b@example.com"]) {
    process.env.SYSTEM_FROM_EMAIL = bad;
    await send();
    assert.equal(calls[calls.length - 1].body.sender, "Cledwyn <cledwyn@lekker.network>");
  }
  process.env.SYSTEM_FROM_EMAIL = "noreply@lekker.network";
  for (const name of ["Delano Alexander", "Lekker\r\nBcc: person"]) {
    process.env.SYSTEM_FROM_NAME = name;
    await send();
    assert.equal(calls[calls.length - 1].body.sender, "Cledwyn <cledwyn@lekker.network>");
  }
});

test("escapes user values, removes subject line breaks and logs no codes", async () => {
  const name = '<img src=x onerror="bad"> & \'x\'';
  await mail.sendEmailVerificationEmail("user@example.com", "482917", name);
  await mail.sendPasswordResetEmail("user@example.com", "593826", name);
  for (const c of calls) {
    assert.equal(c.body.html_body.includes("<img"), false);
    assert.ok(c.body.html_body.includes("&lt;img src=x onerror=&quot;bad&quot;&gt; &amp; &#39;x&#39;"));
    assert.ok(c.body.text_body.includes(name));
  }
  await mail.sendTransactionalEmail("user@example.com", "One\r\nTwo\nThree\u2028Four", "", "");
  assert.equal(/[\r\n\u2028]/.test(calls[2].body.subject), false);
  assert.equal(logs.join("\n").includes("482917"), false);
  assert.equal(logs.join("\n").includes("593826"), false);
});

test("safety report alert still escapes content and reports failure", async () => {
  respond = async () => success(2);
  const input = { reportId: "r1", reportType: "user", reason: "<b>x</b>\nY", reporterId: "u1" };
  assert.equal(await mail.sendSafetyReportAlertEmail(input), true);
  assert.deepEqual(calls[0].body.to, ["warren@digitalstudiohub.com", "info@digitalstudiohub.com"]);
  assert.ok(calls[0].body.html_body.includes("&lt;b&gt;x&lt;/b&gt; Y"));
  respond = async () => new Response("no", { status: 500 });
  assert.equal(await mail.sendSafetyReportAlertEmail(input), false);
  assert.equal(calls.length, 2);
});

// Run the real route handlers with a stubbed database, storage and SMS sender.
function routes(options: { user?: any; sms?: boolean; dbError?: boolean } = {}) {
  const source = fs.readFileSync(path.join(__dirname, "routes.ts"), "utf8");
  const sf = ts.createSourceFile("routes.ts", source, ts.ScriptTarget.Latest, true);
  const wanted = ["/api/auth/send-email-code", "/api/auth/forgot-password", "/api/safety/report"];
  const chunks: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sf) === "app.post") {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first) && wanted.includes(first.text)) chunks.push(node.getText(sf) + ";");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.equal(chunks.length, wanted.length);

  const savedRows: any[] = [];
  const handlers: Record<string, any> = {};
  const middleware: Record<string, unknown[]> = {};
  const eq = () => ({});
  const db = {
    delete: () => ({ where: async () => {} }),
    insert: () => ({ values: async (v: any) => {
      if (options.dbError) throw new Error("db failure " + v.code);
      savedRows.push(v);
    } }),
  };
  let smsCount = 0;
  const context = {
    ...mail,
    app: { post: (url: string, ...fns: any[]) => { handlers[url] = fns[fns.length - 1]; middleware[url] = fns.slice(0, -1); } },
    db, eq, process, console, Date, Math,
    emailVerificationCodes: {}, passwordResetCodes: {},
    otpSendLimiters: "otp-limiters", resetRequestLimiter: "reset-limiter", authMiddleware: "auth",
    storage: {
      getUserByEmail: async () => options.user,
      getUserByPhone: async () => options.user,
      logAuthEvent: async () => {},
      createContentReport: async (v: any) => { savedRows.push(v); return { id: "report-1" }; },
    },
    sendPasswordResetSMS: async () => { smsCount++; return options.sms ?? true; },
  };
  const js = ts.transpileModule(chunks.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(js, context);
  return {
    savedRows, middleware,
    sms: () => smsCount,
    async call(url: string, body: any) {
      let status = 200;
      let data: any;
      const res = {
        status(code: number) { status = code; return res; },
        json(value: any) { data = JSON.parse(JSON.stringify(value)); return res; },
      };
      await handlers[url]({ body, user: { userId: "u1" }, headers: {}, ip: "127.0.0.1" }, res);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      return { status, data };
    },
  };
}

test("verification route returns success or a clear error using the existing shape", async () => {
  const r = routes();
  const body = { email: "User@example.com", firstName: "Sam" };
  assert.deepEqual(await r.call("/api/auth/send-email-code", body), {
    status: 200, data: { message: "Verification code sent to your email" },
  });
  respond = async () => new Response("rejected", { status: 400 });
  assert.deepEqual(await r.call("/api/auth/send-email-code", body), {
    status: 502, data: { message: "We couldn't send your email. Please try again later." },
  });
  respond = async () => new Response("error", { status: 503 });
  assert.deepEqual(await r.call("/api/auth/send-email-code", body), {
    status: 502, data: { message: "We couldn't confirm your email was sent. Please check your inbox before asking for another code." },
  });
  delete process.env.SMTP2GO_CHAT_API_KEY;
  assert.equal((await r.call("/api/auth/send-email-code", body)).status, 502);
  assert.equal(calls.length, 3);
  assert.equal(r.savedRows.length, 4);
  assert.deepEqual(r.middleware["/api/auth/send-email-code"], ["otp-limiters"]);
});

test("database errors do not write verification codes to logs", async () => {
  const r = routes({ dbError: true });
  const result = await r.call("/api/auth/send-email-code", { email: "user@example.com" });
  assert.deepEqual(result, { status: 500, data: { message: "Failed to send email verification code. Please try again." } });
  assert.equal(calls.length, 0);
  assert.deepEqual(logs, ["Send email code error"]);
});

test("password reset keeps its generic response, SMS and disabled state", async () => {
  const user = { id: "u1", email: "user@example.com", phone: "+27000000000", firstName: "Sam" };
  const r = routes({ user });
  assert.equal((await r.call("/api/auth/forgot-password", { identifier: user.email })).status, 410);
  assert.equal(calls.length, 0);
  process.env.CHAT_WHATSAPP_ONLY = "false";
  respond = async () => new Response("no", { status: 500 });
  const failed = await r.call("/api/auth/forgot-password", { identifier: user.email });
  const missing = await routes().call("/api/auth/forgot-password", { identifier: "none@example.com" });
  assert.deepEqual(failed, { status: 200, data: { message: "If an account exists, a reset code has been sent." } });
  assert.deepEqual(missing, failed);
  assert.equal(r.sms(), 1);
  assert.equal(calls.length, 1);
});

test("saved safety report still succeeds when the alert email fails", async () => {
  const r = routes();
  respond = async () => new Response("no", { status: 500 });
  const result = await r.call("/api/safety/report", { reportType: "user", reason: "spam" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(result.status, 201);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.reportId, "report-1");
  assert.equal(calls.length, 1);
  assert.equal(r.savedRows.length, 1);
});
