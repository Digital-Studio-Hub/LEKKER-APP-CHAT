/**
 * Transactional email for Lekker Chat (verification, password reset, report alerts).
 * Sends only through the SMTP2GO HTTP API, once per email, with no fallback.
 *
 * Env:
 *   SMTP2GO_CHAT_API_KEY           — required; dedicated to Lekker Chat
 * Optional:
 *   SYSTEM_FROM_EMAIL              — default noreply@lekker.network
 *   SYSTEM_FROM_NAME               — default Lekker Chat
 *   SAFETY_REPORT_ALERT_TO         — comma-separated recipients; default warren@ and info@ digitalstudiohub.com
 */

const SMTP2GO_SEND_URL = "https://api.smtp2go.com/v3/email/send";
const SMTP2GO_SEND_TIMEOUT_MS = 20_000;

export type EmailProviderName = "smtp2go";
export type EmailDeliveryResult = {
  status: "sent" | "not_configured" | "rejected" | "unconfirmed";
};

const LINE_BREAKS = /[\r\n\u0085\u2028\u2029]+/g;

function smtp2goConfig(): { key: string; error?: string } {
  const key = (process.env.SMTP2GO_CHAT_API_KEY || "").trim();
  if (!key) return { key: "", error: "SMTP2GO_CHAT_API_KEY is not set" };
  for (const other of ["SMTP2GO_API_KEY", "SMTP2GO_LEKKER_NETWORK_API_KEY"]) {
    if (key === (process.env[other] || "").trim()) {
      return { key: "", error: `SMTP2GO_CHAT_API_KEY must be a dedicated key and must differ from ${other}` };
    }
  }
  if (/[^\x21-\x7e]/.test(key)) {
    return { key: "", error: "SMTP2GO_CHAT_API_KEY is not valid" };
  }
  return { key };
}

export function smtp2goApiKey(): string {
  return smtp2goConfig().key;
}

function sender(): string {
  const email = (process.env.SYSTEM_FROM_EMAIL || "noreply@lekker.network").trim();
  const name = process.env.SYSTEM_FROM_NAME ? process.env.SYSTEM_FROM_NAME.trim() : "Lekker Chat";
  const validAddress = /^[a-z0-9.!#$%&'*+/=?^`{|}~_-]+@lekker\.network$/i.test(email);
  const forbidden =
    email.toLowerCase() === "support@lekker.network" ||
    /delano|digitalstudiohub/i.test(email + " " + name);
  const validName = !/[<>"\r\n\u0000-\u001f\u007f\u0085\u2028\u2029@,;]/.test(name);
  if (!validAddress || forbidden || !validName || /[\r\n]/.test(process.env.SYSTEM_FROM_EMAIL || "")) {
    return "Cledwyn <cledwyn@lekker.network>";
  }
  return name ? `${name} <${email}>` : `${email}`;
}

function normalizeRecipients(to: string | string[]): string[] {
  const values = (Array.isArray(to) ? to : [to])
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  const unique: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (!unique.some((existing) => existing.toLowerCase() === key)) unique.push(value);
  }
  return unique;
}

export function isSmtp2goConfigured(): boolean {
  return Boolean(smtp2goApiKey());
}

export function isTransactionalEmailConfigured(): boolean {
  return plannedEmailProviders().length > 0;
}

export function plannedEmailProviders(): EmailProviderName[] {
  return isSmtp2goConfigured() ? ["smtp2go"] : [];
}

export function emailDeliveryMessage(result: EmailDeliveryResult): string {
  if (result.status === "unconfirmed") {
    return "We couldn't confirm your email was sent. Please check your inbox before asking for another code.";
  }
  return "We couldn't send your email. Please try again later.";
}

export async function deliverTransactionalEmail(
  to: string | string[],
  subject: string,
  html: string,
  text: string,
): Promise<EmailDeliveryResult> {
  const finish = (status: EmailDeliveryResult["status"], detail: string): EmailDeliveryResult => {
    if (status === "sent") console.log(`[Email] smtp2go success`);
    else console.error(`[Email] smtp2go ${status}: ${detail}`);
    return { status };
  };

  const recipients = normalizeRecipients(to);
  if (!recipients.length) return finish("rejected", "No recipients provided");
  if (recipients.some((recipient) => /[\r\n\u0085\u2028\u2029]/.test(recipient))) {
    return finish("rejected", "Invalid recipient");
  }

  const config = smtp2goConfig();
  if (!config.key) return finish("not_configured", config.error || "Email is not configured");

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let response: Response;
  let raw: string;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("timeout"));
      }, SMTP2GO_SEND_TIMEOUT_MS);
    });
    const request = (async () => {
      const res = await fetch(SMTP2GO_SEND_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Smtp2go-Api-Key": config.key,
        },
        body: JSON.stringify({
          sender: sender(),
          to: recipients,
          subject: String(subject).replace(LINE_BREAKS, " "),
          html_body: html,
          text_body: text,
        }),
        redirect: "error",
        signal: controller.signal,
      });
      // The status alone decides these cases; the body is not needed.
      if (res.status >= 400 && res.status < 500 && res.status !== 408) {
        void res.body?.cancel().catch(() => {});
        return { res, body: "" };
      }
      if (res.status >= 500 || res.status === 408) {
        void res.body?.cancel().catch(() => {});
        return { res, body: "" };
      }
      return { res, body: await res.text() };
    })();
    const completed = await Promise.race([request, timeout]);
    response = completed.res;
    raw = completed.body;
  } catch {
    return finish("unconfirmed", "We couldn't confirm the email was sent (request timed out or failed)");
  } finally {
    if (timer) clearTimeout(timer);
  }

  const status = response.status;
  if (status >= 400 && status < 500 && status !== 408) {
    return finish("rejected", `SMTP2GO rejected the email (HTTP ${status})`);
  }
  if (!response.ok) {
    return finish("unconfirmed", `We couldn't confirm the email was sent (HTTP ${status})`);
  }

  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = null;
  }
  const data = payload && typeof payload === "object" ? payload.data : null;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return finish("unconfirmed", "We couldn't confirm the email was sent (unclear answer)");
  }

  const failed = data.failed ?? 0;
  const failures = data.failures ?? [];
  const succeeded = data.succeeded;
  if (
    typeof failed !== "number" ||
    !Array.isArray(failures) ||
    (succeeded !== undefined && typeof succeeded !== "number")
  ) {
    return finish("unconfirmed", "We couldn't confirm the email was sent (unclear answer)");
  }
  if (data.error || data.error_code || failed > 0 || failures.length > 0) {
    if (typeof succeeded === "number" && succeeded > 0) {
      return finish("unconfirmed", "We couldn't confirm the email was sent to every recipient");
    }
    return finish("rejected", "SMTP2GO rejected the email");
  }
  if (
    typeof data.email_id !== "string" ||
    !data.email_id.trim() ||
    typeof succeeded !== "number" ||
    succeeded !== recipients.length
  ) {
    return finish("unconfirmed", "We couldn't confirm the email was sent (unclear answer)");
  }
  return finish("sent", "");
}

export async function sendTransactionalEmail(
  to: string | string[],
  subject: string,
  html: string,
  text: string,
): Promise<boolean> {
  return (await deliverTransactionalEmail(to, subject, html, text)).status === "sent";
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function otpEmailHtml(opts: {
  firstName: string;
  code: string;
  heading: string;
  body: string;
  ignoreLine: string;
}): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background-color:#1A1A1A;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#1A1A1A;padding:40px 20px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background-color:#252525;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background-color:#F5B800;padding:32px 24px;text-align:center;">
              <h1 style="margin:0;color:#1A1A1A;font-size:24px;font-weight:700;">Lekker Chat</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 24px;">
              <p style="margin:0 0 16px;color:#FFFFFF;font-size:16px;">Hi ${escapeHtml(opts.firstName)},</p>
              <p style="margin:0 0 24px;color:#B0B0B0;font-size:14px;line-height:22px;">
                ${opts.body}
              </p>
              <table width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding:16px 0;">
                    <div style="background-color:#1A1A1A;border:2px solid #F5B800;border-radius:12px;padding:20px 32px;display:inline-block;">
                      <span style="font-size:36px;font-weight:700;color:#F5B800;letter-spacing:12px;font-family:monospace;">${escapeHtml(opts.code)}</span>
                    </div>
                  </td>
                </tr>
              </table>
              <p style="margin:24px 0 0;color:#B0B0B0;font-size:13px;line-height:20px;">
                ${opts.ignoreLine}
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 24px 24px;border-top:1px solid #333333;text-align:center;">
              <p style="margin:0;color:#666666;font-size:12px;">
                Powered by <a href="https://lekker.network" style="color:#F5B800;text-decoration:none;">Lekker Network</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendEmailVerificationEmailDetailed(toEmail: string, code: string, firstName: string): Promise<EmailDeliveryResult> {
  const subject = `${code} is your Lekker Chat email verification code`;
  const text = `Hi ${firstName},\n\nYour Lekker Chat verification code is ${code}. It expires in 15 minutes.\n\nIf you didn't request this, ignore this email.`;
  const html = otpEmailHtml({
    firstName,
    code,
    heading: "Verify email",
    body: "Welcome to Lekker Chat! Use the code below to verify your email address. This code expires in 15 minutes.",
    ignoreLine: "If you didn't create a Lekker Chat account, you can safely ignore this email.",
  });
  try {
    return await deliverTransactionalEmail(toEmail, subject, html, text);
  } catch {
    console.error("[Email] Failed to send email verification");
    return { status: "unconfirmed" };
  }
}

export async function sendEmailVerificationEmail(toEmail: string, code: string, firstName: string): Promise<boolean> {
  return (await sendEmailVerificationEmailDetailed(toEmail, code, firstName)).status === "sent";
}

export async function sendPasswordResetEmail(toEmail: string, code: string, firstName: string): Promise<boolean> {
  const subject = `${code} is your Lekker Chat password reset code`;
  const text = `Hi ${firstName},\n\nYour Lekker Chat password reset code is ${code}. It expires in 15 minutes.\n\nIf you didn't request this, ignore this email.`;
  const html = otpEmailHtml({
    firstName,
    code,
    heading: "Reset password",
    body: "You requested to reset your password. Use the code below to continue. This code expires in 15 minutes.",
    ignoreLine: "If you didn't request this, you can safely ignore this email. Your password won't be changed.",
  });
  try {
    return await sendTransactionalEmail(toEmail, subject, html, text);
  } catch {
    console.error("[Email] Failed to send password reset email");
    return false;
  }
}


/**
 * Moderation alert for a new safety report. Never throws; returns false on any failure
 * so the caller's report flow is unaffected. Sends to every address in SAFETY_REPORT_ALERT_TO
 * (default warren@digitalstudiohub.com and info@digitalstudiohub.com).
 */
export async function sendSafetyReportAlertEmail(
  input: import("./safety-report-alert").SafetyReportAlertInput,
): Promise<boolean> {
  try {
    const { buildSafetyReportAlert } = await import("./safety-report-alert");
    const alert = buildSafetyReportAlert(input);
    const ok = await sendTransactionalEmail(alert.to, alert.subject, alert.html, alert.text);
    if (!ok) {
      console.error("[Email] Safety report alert was not fully confirmed");
    }
    return ok;
  } catch {
    console.error("[Email] Failed to send safety report alert");
    return false;
  }
}
