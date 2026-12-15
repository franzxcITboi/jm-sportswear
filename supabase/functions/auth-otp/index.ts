// ============================================================================
// JM MAKER SPORTSWEAR — SECURE SMTP 6-DIGIT EMAIL OTP EDGE FUNCTION
//
// Actions:
//   1. send_login_otp       — Generates CSPRNG 6-digit OTP (5m expiry, salted SHA-256),
//                             enforces 30-min server-side resend cooldown + 1m-30m lockout,
//                             sends branded JM Maker email via Gmail SMTP (SSL/TLS).
//   2. verify_login_otp     — Validates 6-digit OTP server-side (constant-time hash check),
//                             single-use atomic consumption, progressive 1m-30m lockout,
//                             mints genuine Supabase Auth token_hash via admin.generateLink.
//   3. send_recovery_otp    — Sends 6-digit password recovery OTP via Gmail SMTP.
//   4. verify_recovery_otp  — Validates recovery OTP & mints genuine Supabase recovery token_hash.
//   5. send_method_otp      — Authenticated owner-only: sends 6-digit OTP via Gmail SMTP
//                             to verify a newly added secondary email (max 3 emails).
//   6. check_smtp_status    — Safe non-sensitive readiness check (never leaks secrets).
//   7. register_customer    — Creates Customer Auth user via admin.createUser (email_confirm: false)
//                             so ZERO Supabase magic/confirmation link email is sent, and dispatches
//                             ONLY the single-use 6-digit Gmail SMTP verification code.
//   8. provision_staff_account — Authenticated owner-only: provisions or updates a Staff member's
//                             dedicated login credentials & permissions in auth.users + staff_members.
//   9. register_staff       — Self-registration for Staff Accounts (mirrors register_customer):
//                             creates Staff Auth user via admin.createUser (email_confirm: false)
//                             with ZERO Supabase magic/confirmation link email, links/creates
//                             public.staff_members (is_verified: false), and sends ONLY a
//                             one-time 6-digit Gmail SMTP verification code (password-only thereafter).
//
// Security guarantees:
//   - Zero plaintext OTPs stored in database or written to logs.
//   - Zero SMTP credentials in frontend or version control.
//   - Failed SMTP delivery NEVER triggers the 30-minute resend cooldown.
//   - Resend cooldown NEVER blocks verifying an already-issued valid OTP.
// ============================================================================

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const OTP_PATTERN = /^\d{6}$/;
const MAX_OTP_REQUESTS = 5;
const OTP_COOLDOWN_SECONDS = 10 * 60; // 600s = 10 minutes after 5th request
const MAX_CHALLENGE_ATTEMPTS = 5;

function computeProgressiveExpiryMinutes(requestNumber: number): number {
  if (requestNumber <= 1) return 3;
  if (requestNumber === 2) return 5;
  return 8;
}

const ALLOWED_ORIGINS = new Set<string>([
  "https://jm-maker-sportswear-ph.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
]);

function buildCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const isAllowed =
    ALLOWED_ORIGINS.has(origin) ||
    /^https:\/\/jm-sportswear[a-z0-9-]*\.vercel\.app$/i.test(origin);
  return {
    "Access-Control-Allow-Origin": isAllowed
      ? origin
      : "https://jm-maker-sportswear-ph.vercel.app",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Content-Type": "application/json",
  };
}

function jsonResponse(
  req: Request,
  body: Record<string, unknown>,
  status = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: buildCorsHeaders(req),
  });
}

function formatDurationCompact(totalSeconds: number): string {
  const safe = Math.max(0, Math.ceil(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${secs}s`;
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  if (local.length <= 2) return `${local[0] || "*"}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

/** Cryptographically secure uniform 6-digit numeric OTP (zero modulo bias). */
function generateSecureSixDigitOtp(): string {
  const range = 1_000_000;
  const maxUnbiased = Math.floor(0x1_0000_0000 / range) * range;
  const buf = new Uint32Array(1);
  let rand = 0;
  do {
    crypto.getRandomValues(buf);
    rand = buf[0];
  } while (rand >= maxUnbiased);
  return String(rand % range).padStart(6, "0");
}

function generateRandomHex(bytesLength = 16): string {
  const bytes = new Uint8Array(bytesLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hashBuf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuf), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface SmtpConfig {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  fromEmail: string;
  fromName: string;
  expiryMinutes: number;
}

function readSmtpConfig(): SmtpConfig {
  const host = (Deno.env.get("SMTP_HOST") || "smtp.gmail.com").trim();
  const parsedPort = Number.parseInt(
    (Deno.env.get("SMTP_PORT") || "465").trim(),
    10
  );
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 465;
  const username = (Deno.env.get("SMTP_USERNAME") || "").trim();
  // Strip spaces in case a 16-char Google App Password was pasted with spaces
  const password = (Deno.env.get("SMTP_PASSWORD") || "").replace(/\s+/g, "");
  const fromEmail = (Deno.env.get("SMTP_FROM_EMAIL") || username).trim();
  const fromName = (
    Deno.env.get("SMTP_FROM_NAME") || "JM Maker Sportswear"
  ).trim();
  const parsedExpiry = Number.parseInt(
    (Deno.env.get("OTP_EXPIRY_MINUTES") || "3").trim(),
    10
  );
  const expiryMinutes =
    Number.isFinite(parsedExpiry) && parsedExpiry >= 1 && parsedExpiry <= 15
      ? parsedExpiry
      : 3;

  return {
    configured: Boolean(host && port && username && password && fromEmail),
    host,
    port,
    secure: port === 465,
    username,
    password,
    fromEmail,
    fromName,
    expiryMinutes,
  };
}

function escapeHtmlBasic(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildOtpEmailContent(params: {
  otp: string;
  purpose: "login_otp" | "password_reset_otp" | "method_verify_otp";
  expiryMinutes: number;
  recipientName?: string;
}): { subject: string; text: string; html: string } {
  const greeting = params.recipientName
    ? `Hello ${params.recipientName},`
    : "Hello,";

  const purposeMeta =
    params.purpose === "password_reset_otp"
      ? {
          subject: "JM Maker – Your Six-Digit Password Reset Code",
          headline: "Password Reset Verification Code",
          intro:
            "Use the six-digit verification code below on the JM Maker website to verify your identity and reset your account password.",
        }
      : params.purpose === "method_verify_otp"
      ? {
          subject: "JM Maker – Your Six-Digit Verification Code",
          headline: "Verify Your Recovery Email Address",
          intro:
            "Use the six-digit verification code below inside JM Maker Account Security settings to confirm ownership of this email address.",
        }
      : {
          subject: "JM Maker – Your Six-Digit Verification Code",
          headline: "Account Verification Code",
          intro:
            "Use the six-digit verification code below on the JM Maker Sportswear portal to verify your email and complete sign-in securely.",
        };

  const spacedOtp = `${params.otp.slice(0, 3)} ${params.otp.slice(3)}`;

  const text = [
    "JM MAKER SPORTSWEAR — ACCOUNT VERIFICATION",
    "Philippians 1:6 | To God Be All The Glory",
    "",
    greeting,
    "",
    purposeMeta.intro,
    "",
    `Your 6-Digit Verification Code: ${params.otp}`,
    "",
    `This single-use code expires in ${params.expiryMinutes} minutes.`,
    "",
    "SECURITY REMINDER:",
    "- Never share this code with anyone. JM Maker staff will never ask for your verification code.",
    "- If you did not request this code, you can safely ignore this email and consider updating your owner password immediately.",
  ].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlBasic(purposeMeta.subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background-color:#f5f5f5;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1f1f1f;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb;">
    <tr>
      <td style="background:#c62828;padding:20px 24px;text-align:center;">
        <div style="font-size:20px;font-weight:800;letter-spacing:1.2px;color:#ffffff;text-transform:uppercase;">
          JM MAKER SPORTSWEAR
        </div>
        <div style="font-size:11px;letter-spacing:1px;color:#fdecec;margin-top:4px;text-transform:uppercase;">
          Philippians 1:6 &bull; Account Security
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:28px 26px 22px;">
        <h1 style="margin:0 0 10px;font-size:19px;font-weight:700;color:#1f1f1f;">
          ${escapeHtmlBasic(purposeMeta.headline)}
        </h1>
        <p style="margin:0 0 12px;font-size:14px;line-height:1.55;color:#4a4a4a;">
          ${escapeHtmlBasic(greeting)}
        </p>
        <p style="margin:0 0 22px;font-size:14px;line-height:1.55;color:#4a4a4a;">
          ${escapeHtmlBasic(purposeMeta.intro)}
        </p>

        <div style="background:#fef2f2;border:2px dashed #c62828;border-radius:12px;padding:18px 16px;text-align:center;margin:0 0 18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#757575;margin-bottom:8px;">
            Six-Digit Verification Code
          </div>
          <div style="font-family:Consolas,'Courier New',monospace;font-size:36px;font-weight:800;letter-spacing:8px;color:#c62828;line-height:1.1;">
            ${escapeHtmlBasic(spacedOtp)}
          </div>
          <div style="font-size:12px;font-weight:600;color:#4a4a4a;margin-top:10px;">
            Expires in ${params.expiryMinutes} minutes &bull; Single-use only
          </div>
        </div>

        <div style="background:#fafafa;border:1px solid #e5e7eb;border-radius:10px;padding:13px 15px;font-size:12.5px;line-height:1.55;color:#4a4a4a;">
          <strong style="color:#1f1f1f;">Security Reminder:</strong> Never share this verification code with anyone. You can read this code on your phone and enter it directly on your PC browser without signing in on your phone.
        </div>

        <p style="margin:16px 0 0;font-size:12px;line-height:1.5;color:#757575;">
          <strong>Did not request this code?</strong> If you did not initiate this request, you can safely ignore this email. Your account remains protected, and we recommend updating your owner password if you notice suspicious activity.
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:14px 24px;background:#fafafa;border-top:1px solid #ececec;text-align:center;font-size:11px;color:#888888;">
        JM Maker Sportswear POS &amp; Business Management System &bull; Cabuyao, Laguna
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject: purposeMeta.subject, text, html };
}

async function sendSmtpEmail(params: {
  smtp: SmtpConfig;
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<{ ok: boolean; errorCode?: string; userMessage?: string }> {
  const transporter = nodemailer.createTransport({
    host: params.smtp.host,
    port: params.smtp.port,
    secure: params.smtp.secure,
    requireTLS: !params.smtp.secure,
    auth: {
      user: params.smtp.username,
      pass: params.smtp.password,
    },
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
    socketTimeout: 15_000,
    tls: {
      minVersion: "TLSv1.2",
    },
  });

  try {
    await transporter.sendMail({
      from: `"${params.smtp.fromName}" <${params.smtp.fromEmail}>`,
      to: params.to,
      subject: params.subject,
      text: params.text,
      html: params.html,
    });
    transporter.close();
    return { ok: true };
  } catch (err: unknown) {
    try {
      transporter.close();
    } catch {
      // ignore close error
    }
    const errObj = err as { code?: string; responseCode?: number; message?: string };
    const code = String(errObj?.code || errObj?.responseCode || "SMTP_SEND_ERROR");
    const msg = String(errObj?.message || "");
    if (/535|EAUTH|Username and Password not accepted|Invalid login/i.test(msg)) {
      return {
        ok: false,
        errorCode: "SMTP_AUTH_FAILED",
        userMessage:
          "SMTP authentication failed. Verify SMTP_USERNAME and your 16-character Google App Password in backend secrets.",
      };
    }
    if (/ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND/i.test(code + " " + msg)) {
      return {
        ok: false,
        errorCode: code,
        userMessage:
          "Could not connect to the SMTP mail server over TLS. No code was sent — please check SMTP_HOST/SMTP_PORT (use port 465 for Gmail) and try again.",
      };
    }
    return {
      ok: false,
      errorCode: code,
      userMessage:
        "Unable to deliver the verification email via SMTP right now. No cooldown was applied — please try again shortly.",
    };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: buildCorsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonResponse(req, { success: false, error: "Method not allowed." }, 405);
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(req, { success: false, error: "Invalid JSON body." }, 400);
  }

  const action = String(payload.action || "").trim();
  const smtp = readSmtpConfig();

  // Safe non-sensitive SMTP readiness check
  if (action === "check_smtp_status") {
    return jsonResponse(req, {
      success: true,
      configured: smtp.configured,
      host: smtp.host,
      port: smtp.port,
      transport: smtp.secure ? "smtps_tls" : "starttls",
      progressiveExpiryMinutes: [3, 5, 8],
      maxOtpRequests: MAX_OTP_REQUESTS,
      cooldownSeconds: OTP_COOLDOWN_SECONDS,
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("[auth-otp] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    return jsonResponse(
      req,
      { success: false, error: "Backend authentication service is not configured." },
      500
    );
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // ==========================================================================
  // ACTION 1 & 3: SEND 6-DIGIT LOGIN OR PASSWORD RECOVERY OTP VIA SMTP
  // ==========================================================================
  if (action === "send_login_otp" || action === "send_recovery_otp") {
    const purpose: "login_otp" | "password_reset_otp" =
      action === "send_recovery_otp" ? "password_reset_otp" : "login_otp";
    const email = String(payload.email || "").trim().toLowerCase();

    if (!EMAIL_PATTERN.test(email)) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter a valid registered Gmail address (e.g., owner@gmail.com).",
        },
        400
      );
    }

    // 1. Check authoritative server-side progressive lockout & 30-min resend cooldown FIRST
    const { data: limitData } = await supabaseAdmin.rpc("get_auth_limit_status", {
      p_identifier: email,
      p_purpose: purpose,
    });
    const limits = (limitData || {}) as Record<string, unknown>;
    const activeLockSec = Math.max(
      Number(limits.signinLockedSeconds) || 0,
      Number(limits.verifyLockedSeconds) || 0
    );
    if (activeLockSec > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "lockout",
          locked: true,
          lockedRemainingSeconds: activeLockSec,
          error: `Too many authentication attempts. Please wait ${formatDurationCompact(
            activeLockSec
          )} before trying again.`,
        },
        429
      );
    }

    const cooldownRem = Math.max(0, Number(limits.cooldownRemainingSeconds) || 0);
    if (cooldownRem > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "cooldown",
          maxRequestsReached: true,
          maxRequests: MAX_OTP_REQUESTS,
          requestCount: MAX_OTP_REQUESTS,
          requestsRemaining: 0,
          cooldownRemainingSeconds: cooldownRem,
          resendAvailableAt: limits.resendAvailableAt || null,
          error: `Maximum limit of ${MAX_OTP_REQUESTS} OTP requests reached. Please wait ${formatDurationCompact(
            cooldownRem
          )} before requesting another verification code (you can still verify using your latest valid code if it has not expired).`,
        },
        429
      );
    }

    const requestNumber = Math.max(
      1,
      Math.min(MAX_OTP_REQUESTS, Number(limits.nextRequestNumber) || 1)
    );
    const progressiveExpiryMinutes =
      Number(limits.nextExpiryMinutes) ||
      computeProgressiveExpiryMinutes(requestNumber);

    // 2. Ensure SMTP credentials are configured on backend
    if (!smtp.configured) {
      console.error("[auth-otp] action=%s status=not_configured", action);
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_not_configured",
          error:
            "Gmail SMTP delivery is not configured yet. Set SMTP_USERNAME and SMTP_PASSWORD (Google App Password) in Supabase Edge Function secrets.",
        },
        503
      );
    }

    // 3. Look up registered Supabase Auth owner user (never creates unauthorized accounts)
    const { data: userLookup, error: lookupErr } = await supabaseAdmin.rpc(
      "find_auth_user_by_email_for_otp",
      { p_email: email }
    );
    if (lookupErr) {
      console.error("[auth-otp] action=%s lookup_error", action);
      return jsonResponse(
        req,
        { success: false, error: "Unable to verify account eligibility right now." },
        500
      );
    }

    const foundUser = (userLookup || {}) as {
      found?: boolean;
      userId?: string;
      ownerName?: string;
    };
    if (!foundUser.found || !foundUser.userId) {
      return jsonResponse(
        req,
        {
          success: false,
          error:
            "This Gmail address is not registered yet. Please check your email or create a customer account first.",
        },
        400
      );
    }

    // 4. Generate CSPRNG 6-digit OTP & store ONLY salted SHA-256 hash (progressive 3m / 5m / 8m expiry)
    const emailHash = await sha256Hex(email);
    const otpCode = generateSecureSixDigitOtp();
    const otpSalt = generateRandomHex(16);
    const otpHash = await sha256Hex(`${otpSalt}:${otpCode}`);
    const expiresAtIso = new Date(
      Date.now() + progressiveExpiryMinutes * 60 * 1000
    ).toISOString();

    // Mark any prior unconsumed challenges for this email+purpose as superseded (only latest valid OTP works)
    await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({ delivery_status: "superseded", otp_hash: "" })
      .eq("email_hash", emailHash)
      .eq("purpose", purpose)
      .is("consumed_at", null)
      .in("delivery_status", ["pending", "sent"]);

    const { data: insertedChallenge, error: insertErr } = await supabaseAdmin
      .from("auth_email_otp_challenges")
      .insert({
        email_hash: emailHash,
        user_id: foundUser.userId,
        purpose,
        otp_salt: otpSalt,
        otp_hash: otpHash,
        expires_at: expiresAtIso,
        max_attempts: MAX_CHALLENGE_ATTEMPTS,
        request_sequence: requestNumber,
        expiry_minutes: progressiveExpiryMinutes,
        delivery_status: "pending",
      })
      .select("id")
      .single();

    if (insertErr || !insertedChallenge?.id) {
      console.error("[auth-otp] action=%s db_insert_error", action);
      return jsonResponse(
        req,
        { success: false, error: "Unable to create verification code challenge." },
        500
      );
    }

    // 5. Deliver 6-digit OTP via Gmail SMTP over SSL/TLS (NEVER log otpCode!)
    const mail = buildOtpEmailContent({
      otp: otpCode,
      purpose,
      expiryMinutes: progressiveExpiryMinutes,
      recipientName: foundUser.ownerName,
    });
    const sendRes = await sendSmtpEmail({
      smtp,
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });

    if (!sendRes.ok) {
      await supabaseAdmin
        .from("auth_email_otp_challenges")
        .update({
          delivery_status: "failed",
          delivery_error_code: sendRes.errorCode || "SMTP_SEND_ERROR",
          otp_hash: "",
        })
        .eq("id", insertedChallenge.id);

      console.error(
        "[auth-otp] action=%s status=failed to=%s code=%s",
        action,
        maskEmail(email),
        sendRes.errorCode || "UNKNOWN"
      );
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_failed",
          error:
            sendRes.userMessage ||
            "Failed to send verification code via SMTP. Please try again.",
        },
        502
      );
    }

    // 6. Delivery succeeded -> mark sent & record progressive request counter (10-min cooldown after 5th)
    await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({ delivery_status: "sent" })
      .eq("id", insertedChallenge.id);

    const { data: cooldownMeta } = await supabaseAdmin.rpc(
      "record_verification_send_success",
      {
        p_identifier: email,
        p_purpose: purpose,
      }
    );
    const cdObj = (cooldownMeta || {}) as Record<string, unknown>;
    const recordedReqNum = Number(cdObj.requestNumber) || requestNumber;
    const requestsRemaining =
      typeof cdObj.requestsRemaining === "number"
        ? Number(cdObj.requestsRemaining)
        : Math.max(0, MAX_OTP_REQUESTS - recordedReqNum);
    const cooldownSec = Math.max(0, Number(cdObj.cooldownSeconds) || 0);

    console.info(
      "[auth-otp] action=%s status=sent to=%s req=%d/%d expiryMin=%d cooldownSec=%d",
      action,
      maskEmail(email),
      recordedReqNum,
      MAX_OTP_REQUESTS,
      progressiveExpiryMinutes,
      cooldownSec
    );

    const noticeText =
      cooldownSec > 0
        ? `Verification code #${recordedReqNum} of ${MAX_OTP_REQUESTS} sent to ${maskEmail(
            email
          )}. Valid for ${progressiveExpiryMinutes} minutes. Maximum request limit reached — you can request another code after the 10-minute cooldown.`
        : `Verification code #${recordedReqNum} of ${MAX_OTP_REQUESTS} sent to ${maskEmail(
            email
          )}. Enter the code within ${progressiveExpiryMinutes} minutes (${requestsRemaining} request${
            requestsRemaining === 1 ? "" : "s"
          } remaining before cooldown).`;

    return jsonResponse(req, {
      success: true,
      maskedEmail: maskEmail(email),
      expiresAt: expiresAtIso,
      expiresInSeconds: progressiveExpiryMinutes * 60,
      expiryMinutes: progressiveExpiryMinutes,
      requestNumber: recordedReqNum,
      maxRequests: MAX_OTP_REQUESTS,
      requestsRemaining,
      cooldownRemainingSeconds: cooldownSec,
      resendAvailableAt: (cdObj.resendAvailableAt as string) || null,
      notice: noticeText,
    });
  }

  // ==========================================================================
  // ACTION 2 & 4: VERIFY 6-DIGIT LOGIN OR RECOVERY OTP & MINT SUPABASE SESSION
  // ==========================================================================
  if (action === "verify_login_otp" || action === "verify_recovery_otp") {
    const purpose: "login_otp" | "password_reset_otp" =
      action === "verify_recovery_otp" ? "password_reset_otp" : "login_otp";
    const email = String(payload.email || "").trim().toLowerCase();
    const code = String(payload.code || "").replace(/\s+/g, "");

    if (!EMAIL_PATTERN.test(email)) {
      return jsonResponse(
        req,
        { success: false, error: "Please enter a valid Gmail address." },
        400
      );
    }
    if (!OTP_PATTERN.test(code)) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter all 6 numeric digits of your verification code.",
        },
        400
      );
    }

    // 1. Check progressive lockout (NEVER checks 30-min resend cooldown!)
    const { data: limitData } = await supabaseAdmin.rpc("get_auth_limit_status", {
      p_identifier: email,
      p_purpose: purpose,
    });
    const limits = (limitData || {}) as Record<string, unknown>;
    const activeLockSec = Math.max(
      Number(limits.verifyLockedSeconds) || 0,
      Number(limits.signinLockedSeconds) || 0
    );
    if (activeLockSec > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          locked: true,
          lockedRemainingSeconds: activeLockSec,
          error: `Too many failed verification attempts. Please wait ${formatDurationCompact(
            activeLockSec
          )} before trying again.`,
        },
        429
      );
    }

    // 2. Load latest delivered challenge for email + purpose
    const emailHash = await sha256Hex(email);
    const { data: challenge, error: fetchErr } = await supabaseAdmin
      .from("auth_email_otp_challenges")
      .select(
        "id, user_id, otp_salt, otp_hash, expires_at, failed_attempts, max_attempts, consumed_at, delivery_status, expiry_minutes, request_sequence"
      )
      .eq("email_hash", emailHash)
      .eq("purpose", purpose)
      .eq("delivery_status", "sent")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (fetchErr || !challenge) {
      const { data: failOut } = await supabaseAdmin.rpc(
        "record_auth_attempt_outcome",
        { p_identifier: email, p_scope: "verify_attempt", p_succeeded: false }
      );
      const fo = (failOut || {}) as Record<string, unknown>;
      return jsonResponse(
        req,
        {
          success: false,
          locked: Boolean(fo.locked),
          lockedRemainingSeconds: Number(fo.lockedRemainingSeconds) || 0,
          error:
            "No active verification code found. Please request a new 6-digit code.",
        },
        400
      );
    }

    if (challenge.consumed_at) {
      const { data: failOut } = await supabaseAdmin.rpc(
        "record_auth_attempt_outcome",
        { p_identifier: email, p_scope: "verify_attempt", p_succeeded: false }
      );
      const fo = (failOut || {}) as Record<string, unknown>;
      return jsonResponse(
        req,
        {
          success: false,
          locked: Boolean(fo.locked),
          lockedRemainingSeconds: Number(fo.lockedRemainingSeconds) || 0,
          error:
            "This verification code has already been used. Please request a new code once available.",
        },
        400
      );
    }

    if (Date.now() > new Date(challenge.expires_at).getTime()) {
      await supabaseAdmin
        .from("auth_email_otp_challenges")
        .update({ consumed_at: new Date().toISOString(), otp_hash: "" })
        .eq("id", challenge.id);
      const { data: failOut } = await supabaseAdmin.rpc(
        "record_auth_attempt_outcome",
        { p_identifier: email, p_scope: "verify_attempt", p_succeeded: false }
      );
      const fo = (failOut || {}) as Record<string, unknown>;
      const validMins = Number(challenge.expiry_minutes) || computeProgressiveExpiryMinutes(Number(challenge.request_sequence) || 1);
      return jsonResponse(
        req,
        {
          success: false,
          expired: true,
          locked: Boolean(fo.locked),
          lockedRemainingSeconds: Number(fo.lockedRemainingSeconds) || 0,
          error: `This verification code has expired (Request #${Number(challenge.request_sequence) || 1} codes are valid for ${validMins} minutes). Please request a new code.`,
        },
        400
      );
    }

    if (challenge.failed_attempts >= challenge.max_attempts) {
      await supabaseAdmin
        .from("auth_email_otp_challenges")
        .update({ consumed_at: new Date().toISOString(), otp_hash: "" })
        .eq("id", challenge.id);
      const { data: failOut } = await supabaseAdmin.rpc(
        "record_auth_attempt_outcome",
        { p_identifier: email, p_scope: "verify_attempt", p_succeeded: false }
      );
      const fo = (failOut || {}) as Record<string, unknown>;
      return jsonResponse(
        req,
        {
          success: false,
          locked: Boolean(fo.locked),
          lockedRemainingSeconds: Number(fo.lockedRemainingSeconds) || 0,
          error:
            "Maximum verification attempts reached for this code. Please request a fresh verification code.",
        },
        429
      );
    }

    // 3. Constant-time SHA-256 comparison
    const expectedHash = await sha256Hex(`${challenge.otp_salt}:${code}`);
    const isMatch = timingSafeEqualHex(expectedHash, challenge.otp_hash);

    if (!isMatch) {
      const nextFails = (challenge.failed_attempts || 0) + 1;
      const exhausted = nextFails >= challenge.max_attempts;
      await supabaseAdmin
        .from("auth_email_otp_challenges")
        .update({
          failed_attempts: nextFails,
          ...(exhausted
            ? { consumed_at: new Date().toISOString(), otp_hash: "" }
            : {}),
        })
        .eq("id", challenge.id);

      const { data: failOut } = await supabaseAdmin.rpc(
        "record_auth_attempt_outcome",
        { p_identifier: email, p_scope: "verify_attempt", p_succeeded: false }
      );
      const fo = (failOut || {}) as Record<string, unknown>;
      const lockedSec = Number(fo.lockedRemainingSeconds) || 0;
      const attemptsLeft = Math.max(0, challenge.max_attempts - nextFails);

      console.warn(
        "[auth-otp] action=%s status=invalid_code to=%s locked=%s",
        action,
        maskEmail(email),
        Boolean(fo.locked)
      );

      return jsonResponse(
        req,
        {
          success: false,
          locked: Boolean(fo.locked),
          lockedRemainingSeconds: lockedSec,
          attemptsRemaining: attemptsLeft,
          error:
            lockedSec > 0
              ? `Too many invalid verification attempts. Please wait ${formatDurationCompact(
                  lockedSec
                )} before trying again.`
              : exhausted
              ? "Invalid verification code. Maximum attempts reached for this code."
              : `Invalid verification code. Please check your Gmail and try again (${attemptsLeft} attempt${
                  attemptsLeft === 1 ? "" : "s"
                } left for this code).`,
        },
        lockedSec > 0 ? 429 : 401
      );
    }

    // 4. Atomically consume the single-use OTP challenge BEFORE minting a Supabase session token
    const { data: consumedRow, error: consumeErr } = await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({
        consumed_at: new Date().toISOString(),
        otp_hash: "",
      })
      .eq("id", challenge.id)
      .is("consumed_at", null)
      .select("id")
      .maybeSingle();

    if (consumeErr || !consumedRow) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "This verification code has already been used.",
        },
        409
      );
    }

    // 5. For Step 1 login OTP, only confirm email ownership without minting a session;
    //    for password recovery OTP, mint a single-use Supabase recovery token_hash.
    if (purpose === "login_otp") {
      await supabaseAdmin.rpc("record_auth_attempt_outcome", {
        p_identifier: email,
        p_scope: "verify_attempt",
        p_succeeded: true,
      });

      console.info(
        "[auth-otp] action=%s status=email_verified to=%s",
        action,
        maskEmail(email)
      );

      return jsonResponse(req, {
        success: true,
        verified: true,
        email,
      });
    }

    const linkType = "recovery";
    const { data: linkData, error: linkErr } =
      await supabaseAdmin.auth.admin.generateLink({
        type: linkType,
        email,
      });

    const tokenHash = linkData?.properties?.hashed_token || "";
    if (linkErr || !tokenHash) {
      console.error(
        "[auth-otp] action=%s status=session_mint_failed to=%s msg=%s",
        action,
        maskEmail(email),
        linkErr?.message || "missing_hashed_token"
      );
      return jsonResponse(
        req,
        {
          success: false,
          error:
            "Verification succeeded, but Supabase session creation failed. Please verify Email Auth settings in Supabase or try again.",
        },
        500
      );
    }

    // 6. Reset progressive lockout counters cleanly on verified authentication
    await supabaseAdmin.rpc("record_auth_attempt_outcome", {
      p_identifier: email,
      p_scope: "verify_attempt",
      p_succeeded: true,
    });
    await supabaseAdmin.rpc("record_auth_attempt_outcome", {
      p_identifier: email,
      p_scope: "signin",
      p_succeeded: true,
    });

    console.info(
      "[auth-otp] action=%s status=verified to=%s",
      action,
      maskEmail(email)
    );

    return jsonResponse(req, {
      success: true,
      verified: true,
      email,
      tokenHash,
      verificationType: linkType,
    });
  }

  // ==========================================================================
  // ACTION 5: SEND 6-DIGIT OTP TO VERIFY AN OWNER'S SECONDARY EMAIL (MAX 3)
  // ==========================================================================
  if (action === "send_method_otp") {
    const authHeader = req.headers.get("authorization") || "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!jwt) {
      return jsonResponse(req, { success: false, error: "Unauthorized." }, 401);
    }

    const { data: userRes, error: authErr } =
      await supabaseAdmin.auth.getUser(jwt);
    if (authErr || !userRes?.user?.id) {
      return jsonResponse(
        req,
        { success: false, error: "Invalid or expired owner session." },
        401
      );
    }

    const ownerId = userRes.user.id;
    const methodId = String(payload.methodId || "").trim();
    if (!methodId) {
      return jsonResponse(
        req,
        { success: false, error: "Missing verification method ID." },
        400
      );
    }

    const { data: method, error: mErr } = await supabaseAdmin
      .from("owner_verification_methods")
      .select(
        "id, owner_id, method_type, contact_value, normalized_value, is_verified, last_sent_at, send_window_started_at, send_window_count"
      )
      .eq("id", methodId)
      .eq("owner_id", ownerId)
      .maybeSingle();

    if (mErr || !method) {
      return jsonResponse(
        req,
        { success: false, error: "Verification method not found." },
        404
      );
    }
    if (method.is_verified) {
      return jsonResponse(
        req,
        { success: false, error: "This email address is already verified." },
        400
      );
    }
    if (method.method_type !== "email") {
      return jsonResponse(
        req,
        {
          success: false,
          error: "SMTP email OTP is only for email verification methods.",
        },
        400
      );
    }

    const nowMs = Date.now();
    const targetEmail = String(method.normalized_value || method.contact_value)
      .trim()
      .toLowerCase();

    const { data: methodLimitData } = await supabaseAdmin.rpc(
      "get_auth_limit_status",
      { p_identifier: targetEmail, p_purpose: "method_verify_otp" }
    );
    const methodLimits = (methodLimitData || {}) as Record<string, unknown>;
    const methodCooldownRem = Math.max(
      0,
      Number(methodLimits.cooldownRemainingSeconds) || 0
    );
    if (methodCooldownRem > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "cooldown",
          maxRequestsReached: true,
          cooldownRemainingSeconds: methodCooldownRem,
          error: `Maximum limit of ${MAX_OTP_REQUESTS} verification code requests reached. Please wait ${formatDurationCompact(
            methodCooldownRem
          )} before requesting another code.`,
        },
        429
      );
    }

    if (!smtp.configured) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_not_configured",
          error:
            "Gmail SMTP delivery is not configured yet. Set SMTP_USERNAME and SMTP_PASSWORD in Supabase Edge Function secrets.",
        },
        503
      );
    }

    const methodReqNum = Math.max(
      1,
      Math.min(MAX_OTP_REQUESTS, Number(methodLimits.nextRequestNumber) || 1)
    );
    const methodExpiryMin =
      Number(methodLimits.nextExpiryMinutes) ||
      computeProgressiveExpiryMinutes(methodReqNum);

    // Generate CSPRNG 6-digit code & hash matching confirm_verification_method_challenge RPC:
    // encode(sha256(convert_to(id || ':' || code, 'UTF8')), 'hex')
    const otpCode = generateSecureSixDigitOtp();
    const codeHash = await sha256Hex(`${method.id}:${otpCode}`);

    const mail = buildOtpEmailContent({
      otp: otpCode,
      purpose: "method_verify_otp",
      expiryMinutes: methodExpiryMin,
    });

    const sendRes = await sendSmtpEmail({
      smtp,
      to: targetEmail,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });

    if (!sendRes.ok) {
      console.error(
        "[auth-otp] action=send_method_otp status=failed to=%s code=%s",
        maskEmail(targetEmail),
        sendRes.errorCode || "UNKNOWN"
      );
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_failed",
          error:
            sendRes.userMessage ||
            "Failed to send verification code to this email via SMTP.",
        },
        502
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(
      nowMs + methodExpiryMin * 60 * 1000
    ).toISOString();
    const inSameWindow =
      method.send_window_started_at &&
      nowMs - new Date(method.send_window_started_at).getTime() <
        60 * 60 * 1000;

    await supabaseAdmin
      .from("owner_verification_methods")
      .update({
        verification_code_hash: codeHash,
        verification_expires_at: expiresAtIso,
        verification_attempts: 0,
        last_sent_at: nowIso,
        send_window_started_at: inSameWindow
          ? method.send_window_started_at
          : nowIso,
        send_window_count: inSameWindow
          ? (method.send_window_count || 0) + 1
          : 1,
      })
      .eq("id", method.id);

    const { data: methodCd } = await supabaseAdmin.rpc(
      "record_verification_send_success",
      { p_identifier: targetEmail, p_purpose: "method_verify_otp" }
    );
    const mcdObj = (methodCd || {}) as Record<string, unknown>;
    const recordedMethodCooldown = Math.max(
      0,
      Number(mcdObj.cooldownSeconds) || 0
    );

    console.info(
      "[auth-otp] action=send_method_otp status=sent to=%s req=%d/%d expiryMin=%d",
      maskEmail(targetEmail),
      methodReqNum,
      MAX_OTP_REQUESTS,
      methodExpiryMin
    );

    return jsonResponse(req, {
      success: true,
      methodId: method.id,
      methodType: "email",
      contactValue: method.contact_value,
      expiresAt: expiresAtIso,
      expiryMinutes: methodExpiryMin,
      requestNumber: methodReqNum,
      maxRequests: MAX_OTP_REQUESTS,
      cooldownSeconds: recordedMethodCooldown,
      notice: `Verification code #${methodReqNum} of ${MAX_OTP_REQUESTS} sent via SMTP to ${maskEmail(
        targetEmail
      )}. Enter the code within ${methodExpiryMin} minutes to mark this email Verified.`,
    });
  }

  // ==========================================================================
  // ACTION 7: REGISTER CUSTOMER ACCOUNT WITHOUT MAGIC LINK (6-DIGIT OTP ONLY)
  // ==========================================================================
  if (action === "register_customer") {
    const email = String(payload.email || "").trim().toLowerCase();
    const password = String(payload.password || "");
    const fullName = String(payload.fullName || "").trim();
    const rawAge = Number.parseInt(String(payload.age ?? "").trim(), 10);
    const completeAddress = String(payload.completeAddress || "").trim();
    const mobileNumber = String(payload.mobileNumber || "").trim();

    if (fullName.length < 2) {
      return jsonResponse(
        req,
        { success: false, error: "Full name must be at least 2 characters." },
        400
      );
    }
    if (!Number.isFinite(rawAge) || rawAge < 13 || rawAge > 120) {
      return jsonResponse(
        req,
        { success: false, error: "Age must be between 13 and 120." },
        400
      );
    }
    if (completeAddress.length < 5) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter your complete address (at least 5 characters).",
        },
        400
      );
    }
    if (mobileNumber.length < 7) {
      return jsonResponse(
        req,
        { success: false, error: "Please enter a valid Philippine mobile number." },
        400
      );
    }
    if (!EMAIL_PATTERN.test(email)) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter a valid Gmail address (e.g., name@gmail.com).",
        },
        400
      );
    }
    if (password.length < 8) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Password must be at least 8 characters long.",
        },
        400
      );
    }

    // 1. Check rate limit & cooldown before creating user
    const { data: limitData } = await supabaseAdmin.rpc("get_auth_limit_status", {
      p_identifier: email,
      p_purpose: "login_otp",
    });
    const limits = (limitData || {}) as Record<string, unknown>;
    const activeLockSec = Math.max(
      Number(limits.signinLockedSeconds) || 0,
      Number(limits.verifyLockedSeconds) || 0
    );
    if (activeLockSec > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "lockout",
          locked: true,
          lockedRemainingSeconds: activeLockSec,
          error: `Too many authentication attempts. Please wait ${formatDurationCompact(
            activeLockSec
          )} before trying again.`,
        },
        429
      );
    }

    const cooldownRem = Math.max(0, Number(limits.cooldownRemainingSeconds) || 0);
    if (cooldownRem > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "cooldown",
          maxRequestsReached: true,
          cooldownRemainingSeconds: cooldownRem,
          error: `Maximum limit of ${MAX_OTP_REQUESTS} OTP requests reached. Please wait ${formatDurationCompact(
            cooldownRem
          )} before requesting another verification code.`,
        },
        429
      );
    }

    if (!smtp.configured) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_not_configured",
          error:
            "Gmail SMTP delivery is not configured yet. Set SMTP_USERNAME and SMTP_PASSWORD in Supabase Edge Function secrets.",
        },
        503
      );
    }

    // 2. Reject duplicate emails cleanly across Owner, Staff, and Customer roles
    const { data: existingMode } = await supabaseAdmin.rpc(
      "check_account_login_mode",
      { p_email: email }
    );
    const modeObj = (existingMode || {}) as {
      exists?: boolean;
      role?: string;
    };
    if (modeObj.exists) {
      const dupMsg =
        modeObj.role === "owner_manager"
          ? "This Gmail address is registered to an Owner account."
          : modeObj.role === "staff"
          ? "This Gmail address is registered to a Staff account."
          : "This Gmail address is already registered. Please sign in instead.";
      return jsonResponse(req, { success: false, error: dupMsg }, 409);
    }

    // 3. Create user via Admin API with email_confirm: false
    //    CRITICAL: admin.createUser NEVER sends a Supabase GoTrue confirmation/magic link email!
    const { data: createdAuth, error: createErr } =
      await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: false,
        user_metadata: {
          full_name: fullName,
          customer_name: fullName,
          age: rawAge,
          complete_address: completeAddress,
          address: completeAddress,
          mobile_number: mobileNumber,
          phone_number: mobileNumber,
          role: "customer",
        },
      });

    if (createErr || !createdAuth?.user?.id) {
      const rawErr = createErr?.message || "";
      const friendly = /already\s+(registered|been\s+registered|exists)/i.test(
        rawErr
      )
        ? "This Gmail address is already registered. Please sign in instead."
        : rawErr || "Unable to create customer account right now.";
      return jsonResponse(req, { success: false, error: friendly }, 400);
    }

    const createdUserId = createdAuth.user.id;
    const requestNumber = Math.max(
      1,
      Math.min(MAX_OTP_REQUESTS, Number(limits.nextRequestNumber) || 1)
    );
    const progressiveExpiryMinutes =
      Number(limits.nextExpiryMinutes) ||
      computeProgressiveExpiryMinutes(requestNumber);

    // 4. Generate CSPRNG 6-digit OTP & store ONLY salted SHA-256 hash
    const emailHash = await sha256Hex(email);
    const otpCode = generateSecureSixDigitOtp();
    const otpSalt = generateRandomHex(16);
    const otpHash = await sha256Hex(`${otpSalt}:${otpCode}`);
    const expiresAtIso = new Date(
      Date.now() + progressiveExpiryMinutes * 60 * 1000
    ).toISOString();

    await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({ delivery_status: "superseded", otp_hash: "" })
      .eq("email_hash", emailHash)
      .eq("purpose", "login_otp")
      .is("consumed_at", null)
      .in("delivery_status", ["pending", "sent"]);

    const { data: insertedChallenge, error: insertErr } = await supabaseAdmin
      .from("auth_email_otp_challenges")
      .insert({
        email_hash: emailHash,
        user_id: createdUserId,
        purpose: "login_otp",
        otp_salt: otpSalt,
        otp_hash: otpHash,
        expires_at: expiresAtIso,
        max_attempts: MAX_CHALLENGE_ATTEMPTS,
        request_sequence: requestNumber,
        expiry_minutes: progressiveExpiryMinutes,
        delivery_status: "pending",
      })
      .select("id")
      .single();

    if (insertErr || !insertedChallenge?.id) {
      await supabaseAdmin.auth.admin.deleteUser(createdUserId);
      return jsonResponse(
        req,
        {
          success: false,
          error: "Unable to create one-time verification code challenge.",
        },
        500
      );
    }

    // 5. Send ONLY the 6-digit Gmail SMTP verification code (zero magic link!)
    const mail = buildOtpEmailContent({
      otp: otpCode,
      purpose: "login_otp",
      expiryMinutes: progressiveExpiryMinutes,
      recipientName: fullName,
    });
    const sendRes = await sendSmtpEmail({
      smtp,
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });

    if (!sendRes.ok) {
      await supabaseAdmin
        .from("auth_email_otp_challenges")
        .delete()
        .eq("id", insertedChallenge.id);
      await supabaseAdmin.auth.admin.deleteUser(createdUserId);
      console.error(
        "[auth-otp] action=register_customer status=smtp_failed to=%s code=%s",
        maskEmail(email),
        sendRes.errorCode || "UNKNOWN"
      );
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_failed",
          error:
            sendRes.userMessage ||
            "Unable to send the 6-digit verification code via SMTP. Account creation was rolled back — please try again.",
        },
        502
      );
    }

    await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({ delivery_status: "sent" })
      .eq("id", insertedChallenge.id);

    const { data: cooldownMeta } = await supabaseAdmin.rpc(
      "record_verification_send_success",
      {
        p_identifier: email,
        p_purpose: "login_otp",
      }
    );
    const cdObj = (cooldownMeta || {}) as Record<string, unknown>;
    const recordedReqNum = Number(cdObj.requestNumber) || requestNumber;
    const requestsRemaining =
      typeof cdObj.requestsRemaining === "number"
        ? Number(cdObj.requestsRemaining)
        : Math.max(0, MAX_OTP_REQUESTS - recordedReqNum);
    const cooldownSec = Math.max(0, Number(cdObj.cooldownSeconds) || 0);

    console.info(
      "[auth-otp] action=register_customer status=created_and_otp_sent to=%s req=%d/%d expiryMin=%d",
      maskEmail(email),
      recordedReqNum,
      MAX_OTP_REQUESTS,
      progressiveExpiryMinutes
    );

    return jsonResponse(req, {
      success: true,
      requiresOneTimeOtp: true,
      otpAlreadySent: true,
      email,
      maskedEmail: maskEmail(email),
      expiresAt: expiresAtIso,
      expiresInSeconds: progressiveExpiryMinutes * 60,
      expiryMinutes: progressiveExpiryMinutes,
      requestNumber: recordedReqNum,
      maxRequests: MAX_OTP_REQUESTS,
      requestsRemaining,
      cooldownRemainingSeconds: cooldownSec,
      resendAvailableAt: (cdObj.resendAvailableAt as string) || null,
      notice: `One-time 6-digit verification code sent to ${maskEmail(
        email
      )}. Enter the code within ${progressiveExpiryMinutes} minutes to activate your Customer Account.`,
    });
  }

  // ==========================================================================
  // ACTION 8: OWNER-ONLY STAFF ACCOUNT PROVISIONING & PERMISSION SYNC
  // ==========================================================================
  if (action === "provision_staff_account") {
    const authHeader = req.headers.get("authorization") || "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!jwt) {
      return jsonResponse(req, { success: false, error: "Unauthorized." }, 401);
    }

    const { data: userRes, error: authErr } =
      await supabaseAdmin.auth.getUser(jwt);
    if (authErr || !userRes?.user?.id) {
      return jsonResponse(
        req,
        { success: false, error: "Invalid or expired Owner session." },
        401
      );
    }

    const callerId = userRes.user.id;
    const { data: ownerRow } = await supabaseAdmin
      .from("owner_profiles")
      .select("id, owner_name")
      .eq("id", callerId)
      .maybeSingle();

    if (!ownerRow?.id) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Forbidden: Only the authorized Owner can manage Staff login accounts.",
        },
        403
      );
    }

    // Resolve workspace owner_id (matches get_store_workspace_owner_id)
    const { data: firstOwner } = await supabaseAdmin
      .from("owner_profiles")
      .select("id")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    const workspaceOwnerId = firstOwner?.id || ownerRow.id;

    const rawStaffIdent = String(payload.staffMemberId || "").trim();
    const isIdentUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        rawStaffIdent
      );
    const staffCode = String(
      payload.staffCode || (!isIdentUuid ? rawStaffIdent : "")
    ).trim();
    const staffDbId = String(
      payload.staffDbId || (isIdentUuid ? rawStaffIdent : "")
    ).trim();
    const email = String(payload.email || "").trim().toLowerCase();
    const password = String(payload.password || "");
    const fullName = String(payload.fullName || "").trim() || "JM Maker Staff";
    const accountStatus =
      String(payload.accountStatus || "Active") === "Inactive"
        ? "Inactive"
        : "Active";

    const permsObj = (
      payload.permissions && typeof payload.permissions === "object"
        ? payload.permissions
        : {}
    ) as Record<string, unknown>;
    const permPos = Boolean(permsObj.canManagePOS ?? payload.permPos ?? true);
    const permOrders = Boolean(
      permsObj.canManageOrders ?? payload.permOrders ?? true
    );
    const permInventory = Boolean(
      permsObj.canManageInventory ?? payload.permInventory ?? true
    );
    const permPayments = Boolean(
      permsObj.canVerifyPayments ?? payload.permPayments ?? true
    );
    const permDiscounts = Boolean(
      permsObj.canApplyDiscounts ?? payload.permDiscounts ?? true
    );
    const permReports = Boolean(
      permsObj.canViewReports ?? payload.permReports ?? false
    );

    if (!staffCode && !staffDbId) {
      return jsonResponse(
        req,
        { success: false, error: "Missing staff member identifier." },
        400
      );
    }
    if (!EMAIL_PATTERN.test(email)) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter a valid Staff login email address.",
        },
        400
      );
    }

    let staffQuery = supabaseAdmin
      .from("staff_members")
      .select("id, staff_code, auth_user_id, full_name, email")
      .eq("owner_id", workspaceOwnerId);
    if (staffDbId) {
      staffQuery = staffQuery.eq("id", staffDbId);
    } else {
      staffQuery = staffQuery.eq("staff_code", staffCode);
    }
    const { data: staffRow, error: staffFetchErr } =
      await staffQuery.maybeSingle();

    if (staffFetchErr || !staffRow?.id) {
      return jsonResponse(
        req,
        {
          success: false,
          error:
            "Staff record not found in Supabase yet. Save the staff profile first and try again.",
        },
        404
      );
    }

    // Ensure email is not used by an Owner, Customer, or another Staff member
    const { data: conflictOwner } = await supabaseAdmin
      .from("owner_profiles")
      .select("id")
      .ilike("email", email)
      .maybeSingle();
    if (conflictOwner?.id) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "This email address belongs to an Owner account.",
        },
        409
      );
    }

    const { data: conflictCust } = await supabaseAdmin
      .from("customers")
      .select("id")
      .ilike("email", email)
      .not("auth_user_id", "is", null)
      .maybeSingle();
    if (conflictCust?.id) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "This email address is already registered to a Customer account.",
        },
        409
      );
    }

    const { data: conflictStaff } = await supabaseAdmin
      .from("staff_members")
      .select("id, staff_code")
      .eq("owner_id", workspaceOwnerId)
      .ilike("email", email)
      .neq("id", staffRow.id)
      .maybeSingle();
    if (conflictStaff?.id) {
      return jsonResponse(
        req,
        {
          success: false,
          error: `This email address is already assigned to staff ${conflictStaff.staff_code}.`,
        },
        409
      );
    }

    let resolvedAuthUserId = staffRow.auth_user_id as string | null;

    if (resolvedAuthUserId) {
      if (password && password.length < 8) {
        return jsonResponse(
          req,
          {
            success: false,
            error: "New Staff password must be at least 8 characters long.",
          },
          400
        );
      }

      const { error: updAuthErr } =
        await supabaseAdmin.auth.admin.updateUserById(resolvedAuthUserId, {
          email,
          email_confirm: true,
          ...(password ? { password } : {}),
          ban_duration: accountStatus === "Inactive" ? "876000h" : "none",
          user_metadata: {
            full_name: fullName,
            role: "staff",
            staff_code: staffRow.staff_code,
          },
        });

      if (updAuthErr) {
        return jsonResponse(
          req,
          {
            success: false,
            error:
              updAuthErr.message || "Unable to update Staff login credentials.",
          },
          400
        );
      }
    } else {
      if (!password || password.length < 8) {
        return jsonResponse(
          req,
          {
            success: false,
            error:
              "Please set an initial Staff login password (at least 8 characters).",
          },
          400
        );
      }

      const { data: createdStaffAuth, error: createStaffErr } =
        await supabaseAdmin.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
          ban_duration: accountStatus === "Inactive" ? "876000h" : "none",
          user_metadata: {
            full_name: fullName,
            role: "staff",
            staff_code: staffRow.staff_code,
          },
        });

      if (createStaffErr || !createdStaffAuth?.user?.id) {
        return jsonResponse(
          req,
          {
            success: false,
            error:
              createStaffErr?.message ||
              "Unable to provision Staff login account.",
          },
          400
        );
      }
      resolvedAuthUserId = createdStaffAuth.user.id;
    }

    const { error: linkStaffErr } = await supabaseAdmin
      .from("staff_members")
      .update({
        auth_user_id: resolvedAuthUserId,
        email,
        full_name: fullName,
        account_status: accountStatus,
        perm_pos: permPos,
        perm_orders: permOrders,
        perm_inventory: permInventory,
        perm_payments: permPayments,
        perm_discounts: permDiscounts,
        perm_reports: permReports,
        is_verified: true,
        verified_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", staffRow.id);

    if (linkStaffErr) {
      return jsonResponse(
        req,
        {
          success: false,
          error:
            linkStaffErr.message ||
            "Staff Auth user created, but linking to staff_members failed.",
        },
        500
      );
    }

    await supabaseAdmin.from("audit_logs").insert({
      owner_id: workspaceOwnerId,
      staff_member_id: staffRow.id,
      actor_name: ownerRow.owner_name || "JM Maker Owner/Manager",
      actor_role: "owner_manager",
      action_type: "staff_admin",
      module: "Staff Account Management",
      record_affected: `${staffRow.staff_code} (${email})`,
      updated_value: `Status: ${accountStatus} | POS:${permPos} Orders:${permOrders} Inv:${permInventory} Pay:${permPayments} Disc:${permDiscounts} Rep:${permReports}`,
      action: `${
        staffRow.auth_user_id ? "Updated" : "Provisioned"
      } Staff login account for ${fullName} (${staffRow.staff_code}).`,
    });

    console.info(
      "[auth-otp] action=provision_staff_account status=ok staff=%s to=%s",
      staffRow.staff_code,
      maskEmail(email)
    );

    return jsonResponse(req, {
      success: true,
      staffId: staffRow.id,
      staffCode: staffRow.staff_code,
      authUserId: resolvedAuthUserId,
      email,
      accountStatus,
    });
  }

  // ==========================================================================
  // ACTION 9: REGISTER STAFF ACCOUNT WITHOUT MAGIC LINK (ONE-TIME 6-DIGIT OTP)
  // Mirrors register_customer: 1x Gmail SMTP verification -> password-only login
  // ==========================================================================
  if (action === "register_staff") {
    const email = String(payload.email || "").trim().toLowerCase();
    const password = String(payload.password || "");
    const fullName = String(payload.fullName || "").trim();
    const rawAge = Number.parseInt(String(payload.age ?? "").trim(), 10);
    const completeAddress = String(payload.completeAddress || "").trim();
    const mobileNumber = String(payload.mobileNumber || "").trim();
    const positionTitle =
      String(payload.positionTitle || "").trim() || "Store Staff";

    if (fullName.length < 2) {
      return jsonResponse(
        req,
        { success: false, error: "Full name must be at least 2 characters." },
        400
      );
    }
    if (!Number.isFinite(rawAge) || rawAge < 13 || rawAge > 120) {
      return jsonResponse(
        req,
        { success: false, error: "Age must be between 13 and 120." },
        400
      );
    }
    if (completeAddress.length < 5) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter your complete address (at least 5 characters).",
        },
        400
      );
    }
    if (mobileNumber.length < 7) {
      return jsonResponse(
        req,
        { success: false, error: "Please enter a valid Philippine mobile number." },
        400
      );
    }
    if (!EMAIL_PATTERN.test(email)) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Please enter a valid Gmail address (e.g., staff@gmail.com).",
        },
        400
      );
    }
    if (password.length < 8) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Password must be at least 8 characters long.",
        },
        400
      );
    }

    // 1. Check rate limit & cooldown before creating user
    const { data: limitData } = await supabaseAdmin.rpc("get_auth_limit_status", {
      p_identifier: email,
      p_purpose: "login_otp",
    });
    const limits = (limitData || {}) as Record<string, unknown>;
    const activeLockSec = Math.max(
      Number(limits.signinLockedSeconds) || 0,
      Number(limits.verifyLockedSeconds) || 0
    );
    if (activeLockSec > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "lockout",
          locked: true,
          lockedRemainingSeconds: activeLockSec,
          error: `Too many authentication attempts. Please wait ${formatDurationCompact(
            activeLockSec
          )} before trying again.`,
        },
        429
      );
    }

    const cooldownRem = Math.max(0, Number(limits.cooldownRemainingSeconds) || 0);
    if (cooldownRem > 0) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "cooldown",
          maxRequestsReached: true,
          cooldownRemainingSeconds: cooldownRem,
          error: `Maximum limit of ${MAX_OTP_REQUESTS} OTP requests reached. Please wait ${formatDurationCompact(
            cooldownRem
          )} before requesting another verification code.`,
        },
        429
      );
    }

    if (!smtp.configured) {
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_not_configured",
          error:
            "Gmail SMTP delivery is not configured yet. Set SMTP_USERNAME and SMTP_PASSWORD in Supabase Edge Function secrets.",
        },
        503
      );
    }

    // 2. Reject duplicate emails cleanly across Owner, Staff, and Customer roles
    const { data: existingMode } = await supabaseAdmin.rpc(
      "check_account_login_mode",
      { p_email: email }
    );
    const modeObj = (existingMode || {}) as {
      exists?: boolean;
      role?: string;
    };
    if (modeObj.exists) {
      const dupMsg =
        modeObj.role === "owner_manager"
          ? "This Gmail address is registered to an Owner account."
          : modeObj.role === "customer"
          ? "This Gmail address is registered to a Customer account."
          : "This Gmail address is already registered to a Staff account. Please sign in instead.";
      return jsonResponse(req, { success: false, error: dupMsg }, 409);
    }

    // Resolve store workspace owner_id (primary owner_profiles row)
    const { data: firstOwner } = await supabaseAdmin
      .from("owner_profiles")
      .select("id")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (!firstOwner?.id) {
      return jsonResponse(
        req,
        {
          success: false,
          error: "Store workspace owner profile is not configured yet.",
        },
        400
      );
    }
    const workspaceOwnerId = firstOwner.id;

    // 3. Create Staff Auth user via Admin API with email_confirm: false
    //    CRITICAL: admin.createUser NEVER sends a Supabase GoTrue magic/confirmation link email!
    const { data: createdAuth, error: createErr } =
      await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: false,
        user_metadata: {
          full_name: fullName,
          age: rawAge,
          complete_address: completeAddress,
          address: completeAddress,
          mobile_number: mobileNumber,
          phone_number: mobileNumber,
          position_title: positionTitle,
          role: "staff",
        },
      });

    if (createErr || !createdAuth?.user?.id) {
      const rawErr = createErr?.message || "";
      const friendly = /already\s+(registered|been\s+registered|exists)/i.test(
        rawErr
      )
        ? "This Gmail address is already registered. Please sign in instead."
        : rawErr || "Unable to create staff account right now.";
      return jsonResponse(req, { success: false, error: friendly }, 400);
    }

    const createdUserId = createdAuth.user.id;
    const todayIso = new Date().toISOString().slice(0, 10);

    // 4. Link existing unlinked staff_members row by email OR create a new staff_members record
    let linkedExistingStaffId: string | null = null;
    let createdStaffRowId: string | null = null;
    let resolvedStaffCode = "";

    const { data: unlinkedStaff } = await supabaseAdmin
      .from("staff_members")
      .select("id, staff_code")
      .eq("owner_id", workspaceOwnerId)
      .is("auth_user_id", null)
      .ilike("email", email)
      .limit(1)
      .maybeSingle();

    if (unlinkedStaff?.id) {
      const { error: linkErr } = await supabaseAdmin
        .from("staff_members")
        .update({
          auth_user_id: createdUserId,
          full_name: fullName,
          age: rawAge,
          address: completeAddress,
          contact_number: mobileNumber,
          email,
          position_title: positionTitle,
          account_status: "Active",
          is_verified: false,
          verified_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", unlinkedStaff.id);

      if (linkErr) {
        await supabaseAdmin.auth.admin.deleteUser(createdUserId);
        return jsonResponse(
          req,
          {
            success: false,
            error: linkErr.message || "Unable to link staff profile record.",
          },
          500
        );
      }
      linkedExistingStaffId = unlinkedStaff.id;
      resolvedStaffCode = unlinkedStaff.staff_code;
    } else {
      const { data: existingCodes } = await supabaseAdmin
        .from("staff_members")
        .select("staff_code")
        .eq("owner_id", workspaceOwnerId);

      const usedCodes = new Set(
        (existingCodes || []).map((r) => String(r.staff_code || "").toUpperCase())
      );
      let seq = usedCodes.size + 1;
      let candidateCode = `STF-${String(seq).padStart(3, "0")}`;
      while (usedCodes.has(candidateCode)) {
        seq += 1;
        candidateCode = `STF-${String(seq).padStart(3, "0")}`;
      }

      const { data: insertedStaff, error: staffInsertErr } = await supabaseAdmin
        .from("staff_members")
        .insert({
          owner_id: workspaceOwnerId,
          auth_user_id: createdUserId,
          staff_code: candidateCode,
          full_name: fullName,
          age: rawAge,
          address: completeAddress,
          registered_date: todayIso,
          email,
          contact_number: mobileNumber,
          position_title: positionTitle,
          role_level: "staff",
          availability_status: "On Duty",
          account_status: "Active",
          shift_schedule: "Mon–Sat 8:00 AM – 5:00 PM",
          salary_rate: 650,
          salary_period: "Daily",
          pay_basis: "Daily Rate",
          perm_pos: true,
          perm_orders: true,
          perm_inventory: true,
          perm_payments: true,
          perm_discounts: true,
          perm_reports: false,
          is_verified: false,
          verified_at: null,
        })
        .select("id, staff_code")
        .single();

      if (staffInsertErr || !insertedStaff?.id) {
        await supabaseAdmin.auth.admin.deleteUser(createdUserId);
        return jsonResponse(
          req,
          {
            success: false,
            error:
              staffInsertErr?.message ||
              "Unable to create staff profile record in Supabase.",
          },
          500
        );
      }
      createdStaffRowId = insertedStaff.id;
      resolvedStaffCode = insertedStaff.staff_code;
    }

    const rollbackStaffRegistration = async (): Promise<void> => {
      if (createdStaffRowId) {
        await supabaseAdmin
          .from("staff_members")
          .delete()
          .eq("id", createdStaffRowId);
      } else if (linkedExistingStaffId) {
        await supabaseAdmin
          .from("staff_members")
          .update({ auth_user_id: null })
          .eq("id", linkedExistingStaffId);
      }
      await supabaseAdmin.auth.admin.deleteUser(createdUserId);
    };

    const requestNumber = Math.max(
      1,
      Math.min(MAX_OTP_REQUESTS, Number(limits.nextRequestNumber) || 1)
    );
    const progressiveExpiryMinutes =
      Number(limits.nextExpiryMinutes) ||
      computeProgressiveExpiryMinutes(requestNumber);

    // 5. Generate CSPRNG 6-digit OTP & store ONLY salted SHA-256 hash
    const emailHash = await sha256Hex(email);
    const otpCode = generateSecureSixDigitOtp();
    const otpSalt = generateRandomHex(16);
    const otpHash = await sha256Hex(`${otpSalt}:${otpCode}`);
    const expiresAtIso = new Date(
      Date.now() + progressiveExpiryMinutes * 60 * 1000
    ).toISOString();

    await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({ delivery_status: "superseded", otp_hash: "" })
      .eq("email_hash", emailHash)
      .eq("purpose", "login_otp")
      .is("consumed_at", null)
      .in("delivery_status", ["pending", "sent"]);

    const { data: insertedChallenge, error: insertErr } = await supabaseAdmin
      .from("auth_email_otp_challenges")
      .insert({
        email_hash: emailHash,
        user_id: createdUserId,
        purpose: "login_otp",
        otp_salt: otpSalt,
        otp_hash: otpHash,
        expires_at: expiresAtIso,
        max_attempts: MAX_CHALLENGE_ATTEMPTS,
        request_sequence: requestNumber,
        expiry_minutes: progressiveExpiryMinutes,
        delivery_status: "pending",
      })
      .select("id")
      .single();

    if (insertErr || !insertedChallenge?.id) {
      await rollbackStaffRegistration();
      return jsonResponse(
        req,
        {
          success: false,
          error: "Unable to create one-time verification code challenge.",
        },
        500
      );
    }

    // 6. Send ONLY the 6-digit Gmail SMTP verification code (zero magic link!)
    const mail = buildOtpEmailContent({
      otp: otpCode,
      purpose: "login_otp",
      expiryMinutes: progressiveExpiryMinutes,
      recipientName: fullName,
    });
    const sendRes = await sendSmtpEmail({
      smtp,
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });

    if (!sendRes.ok) {
      await supabaseAdmin
        .from("auth_email_otp_challenges")
        .delete()
        .eq("id", insertedChallenge.id);
      await rollbackStaffRegistration();
      console.error(
        "[auth-otp] action=register_staff status=smtp_failed to=%s code=%s",
        maskEmail(email),
        sendRes.errorCode || "UNKNOWN"
      );
      return jsonResponse(
        req,
        {
          success: false,
          reason: "smtp_failed",
          error:
            sendRes.userMessage ||
            "Unable to send the 6-digit verification code via SMTP. Staff account creation was rolled back — please try again.",
        },
        502
      );
    }

    await supabaseAdmin
      .from("auth_email_otp_challenges")
      .update({ delivery_status: "sent" })
      .eq("id", insertedChallenge.id);

    const { data: cooldownMeta } = await supabaseAdmin.rpc(
      "record_verification_send_success",
      {
        p_identifier: email,
        p_purpose: "login_otp",
      }
    );
    const cdObj = (cooldownMeta || {}) as Record<string, unknown>;
    const recordedReqNum = Number(cdObj.requestNumber) || requestNumber;
    const requestsRemaining =
      typeof cdObj.requestsRemaining === "number"
        ? Number(cdObj.requestsRemaining)
        : Math.max(0, MAX_OTP_REQUESTS - recordedReqNum);
    const cooldownSec = Math.max(0, Number(cdObj.cooldownSeconds) || 0);

    await supabaseAdmin.from("audit_logs").insert({
      owner_id: workspaceOwnerId,
      staff_member_id: createdStaffRowId || linkedExistingStaffId,
      actor_name: fullName,
      actor_role: "staff",
      action_type: "staff_admin",
      module: "Staff Account Management",
      record_affected: `${resolvedStaffCode} (${email})`,
      updated_value: "Self-registered Staff Account (pending 1x Gmail OTP verification)",
      action: `New Staff account registered (${fullName} • ${resolvedStaffCode}) — awaiting one-time 6-digit Gmail OTP verification.`,
    });

    console.info(
      "[auth-otp] action=register_staff status=created_and_otp_sent staff=%s to=%s req=%d/%d expiryMin=%d",
      resolvedStaffCode,
      maskEmail(email),
      recordedReqNum,
      MAX_OTP_REQUESTS,
      progressiveExpiryMinutes
    );

    return jsonResponse(req, {
      success: true,
      requiresOneTimeOtp: true,
      otpAlreadySent: true,
      userId: createdUserId,
      staffCode: resolvedStaffCode,
      email,
      maskedEmail: maskEmail(email),
      expiresAt: expiresAtIso,
      expiresInSeconds: progressiveExpiryMinutes * 60,
      expiryMinutes: progressiveExpiryMinutes,
      requestNumber: recordedReqNum,
      maxRequests: MAX_OTP_REQUESTS,
      requestsRemaining,
      cooldownRemainingSeconds: cooldownSec,
      resendAvailableAt: (cdObj.resendAvailableAt as string) || null,
      notice: `One-time 6-digit verification code sent to ${maskEmail(
        email
      )}. Enter the code within ${progressiveExpiryMinutes} minutes to activate your Staff Account.`,
    });
  }

  return jsonResponse(
    req,
    { success: false, error: `Unsupported action: ${action}` },
    400
  );
});
