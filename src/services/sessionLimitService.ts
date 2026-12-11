// ============================================================================
// JM MAKER SPORTSWEAR — CONCURRENT ACTIVE USER SESSION MANAGEMENT SERVICE
//
// Security & Concurrency Architecture (Migration 018):
//   - Database-backed atomic slot enforcement (`pg_advisory_xact_lock` in
//     `public.claim_active_session`) with default max 3 simultaneous active
//     authenticated users (configurable 1..10, recommended 2–3).
//   - Multi-tab friendly: Tabs within the SAME browser profile share one
//     opaque random `session_key` stored in localStorage so opening extra tabs
//     never consumes extra user slots. Separate browsers/devices/Incognito
//     windows generate distinct keys and occupy separate slots.
//   - Zero secrets stored: `active_user_sessions` stores ONLY the opaque
//     random `session_key`, display name/email, device label, and timestamps
//     (never passwords, JWTs, or refresh tokens).
//   - Inactivity & abandoned-session cleanup: Tracks user interaction across
//     tabs, sends periodic heartbeats while active, automatically releases
//     expired sessions on both client and server, and supports admin remote
//     revocation for disconnected/crashed devices.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import { logWarn } from "../utils/logger";

const BROWSER_SESSION_KEY_STORAGE = "jm_browser_session_key_v1";
const LAST_ACTIVITY_STORAGE_KEY = "jm_session_last_activity_ms_v1";
const SESSION_SYNC_STORAGE_EVENT = "jm_session_sync_broadcast_v1";
const SESSION_SYNC_CHANNEL_NAME = "jm_active_session_sync_v1";
const HEARTBEAT_INTERVAL_MS = 45_000;
const ACTIVITY_THROTTLE_MS = 5_000;

export interface ActiveSessionClaimResult {
  allowed: boolean;
  reused?: boolean;
  sessionId?: string;
  activeCount: number;
  maxAllowed: number;
  inactivityMinutes: number;
  expiresAt?: string;
  error?: string;
}

export interface ActiveSessionHeartbeatResult {
  active: boolean;
  reason?: string;
  activeCount?: number;
  maxAllowed?: number;
  inactivityMinutes?: number;
  expiresAt?: string;
}

export interface ActiveSessionSummaryItem {
  id: string;
  userEmail: string;
  userDisplayName: string;
  deviceLabel: string;
  createdAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
  isCurrentUser: boolean;
}

export interface ConcurrentSessionStatusResult {
  success: boolean;
  activeCount: number;
  maxAllowed: number;
  inactivityMinutes: number;
  sessions: ActiveSessionSummaryItem[];
  currentSessionId?: string | null;
  error?: string;
}

let activeClaimedSessionId: string | null = null;

function generateOpaqueSessionKey(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns a stable opaque random session key shared across tabs of the SAME
 * browser profile (so multiple tabs reuse 1 concurrent slot without consuming
 * extra slots). Never contains tokens, JWTs, or user secrets.
 */
export function getOrCreateBrowserSessionKey(): string {
  try {
    const existing = localStorage.getItem(BROWSER_SESSION_KEY_STORAGE);
    if (existing && /^[a-f0-9]{32,96}$/i.test(existing)) {
      return existing;
    }
    const fresh = generateOpaqueSessionKey();
    localStorage.setItem(BROWSER_SESSION_KEY_STORAGE, fresh);
    return fresh;
  } catch {
    return generateOpaqueSessionKey();
  }
}

export function getActiveClaimedSessionId(): string | null {
  return activeClaimedSessionId;
}

export function detectBrowserDeviceLabel(): string {
  if (typeof navigator === "undefined") return "Web Browser";
  const ua = navigator.userAgent || "";
  let browser = "Browser";
  if (/FBAN|FBAV|Messenger/i.test(ua)) browser = "Messenger WebView";
  else if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";

  let os = "Device";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  return `${browser} on ${os}`;
}

export function touchSharedBrowserActivity(): void {
  try {
    localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(Date.now()));
  } catch {
    // ignore storage quota restrictions
  }
}

function getSharedLastActivityMs(): number {
  try {
    const raw = localStorage.getItem(LAST_ACTIVITY_STORAGE_KEY);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {
    // ignore
  }
  return Date.now();
}

function broadcastSessionSyncEvent(
  eventType: "SIGNED_OUT" | "SESSION_EXPIRED" | "SESSION_REVOKED",
  notice?: string
): void {
  const payload = {
    type: eventType,
    notice: notice || "",
    at: Date.now(),
  };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(SESSION_SYNC_CHANNEL_NAME);
      ch.postMessage(payload);
      ch.close();
    }
  } catch {
    // ignore
  }
  try {
    localStorage.setItem(SESSION_SYNC_STORAGE_EVENT, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

/**
 * Atomically claims (or reuses for the same browser) an active user slot via
 * Supabase PostgreSQL `claim_active_session` (protected by advisory lock).
 */
export async function claimActiveSessionAsync(): Promise<ActiveSessionClaimResult> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      allowed: true,
      reused: true,
      activeCount: 1,
      maxAllowed: 3,
      inactivityMinutes: 15,
    };
  }

  const sessionKey = getOrCreateBrowserSessionKey();
  const deviceLabel = detectBrowserDeviceLabel();

  const { data, error } = await supabase.rpc("claim_active_session", {
    p_session_key: sessionKey,
    p_device_label: deviceLabel,
  });

  if (error || !data || typeof data !== "object") {
    logWarn("SessionLimit", "claim_active_session RPC error.", error);
    return {
      allowed: false,
      activeCount: 0,
      maxAllowed: 3,
      inactivityMinutes: 15,
      error:
        error?.message ||
        "Unable to verify simultaneous active user limit. Please try signing in again.",
    };
  }

  const res = data as Record<string, unknown>;
  const allowed = Boolean(res.allowed);
  if (allowed && typeof res.sessionId === "string") {
    activeClaimedSessionId = res.sessionId;
    touchSharedBrowserActivity();
  }

  return {
    allowed,
    reused: Boolean(res.reused),
    sessionId: typeof res.sessionId === "string" ? res.sessionId : undefined,
    activeCount: Number(res.activeCount) || 0,
    maxAllowed: Number(res.maxAllowed) || 3,
    inactivityMinutes: Number(res.inactivityMinutes) || 15,
    expiresAt: typeof res.expiresAt === "string" ? res.expiresAt : undefined,
    error: typeof res.error === "string" ? res.error : undefined,
  };
}

/**
 * Sends a server heartbeat extending the current session slot's expiry and
 * verifying that the slot was not expired or revoked remotely.
 */
export async function heartbeatActiveSessionAsync(): Promise<ActiveSessionHeartbeatResult> {
  if (!isSupabaseConfigured() || !supabase) {
    return { active: true, activeCount: 1, maxAllowed: 3, inactivityMinutes: 15 };
  }

  const sessionKey = getOrCreateBrowserSessionKey();
  const { data, error } = await supabase.rpc("heartbeat_active_session", {
    p_session_key: sessionKey,
  });

  if (error || !data || typeof data !== "object") {
    // Transient network error: do not falsely kick the user out on one blip
    logWarn("SessionLimit", "heartbeat_active_session network warning.", error);
    return { active: true };
  }

  const res = data as Record<string, unknown>;
  return {
    active: Boolean(res.active),
    reason: typeof res.reason === "string" ? res.reason : undefined,
    activeCount:
      typeof res.activeCount === "number" ? res.activeCount : undefined,
    maxAllowed: typeof res.maxAllowed === "number" ? res.maxAllowed : undefined,
    inactivityMinutes:
      typeof res.inactivityMinutes === "number"
        ? res.inactivityMinutes
        : undefined,
    expiresAt: typeof res.expiresAt === "string" ? res.expiresAt : undefined,
  };
}

/**
 * Releases this browser's active session slot immediately (called on logout or
 * inactivity expiration) and notifies sibling tabs in the same browser.
 */
export async function releaseActiveSessionAsync(
  reason: "logout" | "expired_inactivity" | "session_closed" = "logout"
): Promise<void> {
  activeClaimedSessionId = null;
  if (reason === "logout") {
    broadcastSessionSyncEvent("SIGNED_OUT");
  } else if (reason === "expired_inactivity") {
    broadcastSessionSyncEvent(
      "SESSION_EXPIRED",
      "Your session expired due to inactivity. Please sign in again."
    );
  }

  if (!isSupabaseConfigured() || !supabase) return;

  try {
    const sessionKey = getOrCreateBrowserSessionKey();
    await supabase.rpc("release_active_session", {
      p_session_key: sessionKey,
      p_reason: reason,
    });
  } catch (err) {
    logWarn("SessionLimit", "Failed releasing active session slot.", err);
  }
}

/** Fetches the live concurrent session count, policy settings, and active list. */
export async function getConcurrentSessionStatusAsync(): Promise<ConcurrentSessionStatusResult> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: true,
      activeCount: 1,
      maxAllowed: 3,
      inactivityMinutes: 15,
      sessions: [],
      currentSessionId: null,
    };
  }

  const { data, error } = await supabase.rpc("get_concurrent_session_status");
  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      activeCount: 0,
      maxAllowed: 3,
      inactivityMinutes: 15,
      sessions: [],
      error: error?.message || "Unable to load active user sessions.",
    };
  }

  const res = data as Record<string, unknown>;
  if (!res.success) {
    return {
      success: false,
      activeCount: 0,
      maxAllowed: 3,
      inactivityMinutes: 15,
      sessions: [],
      error: String(res.error || "Unable to load active user sessions."),
    };
  }

  const rawSessions = Array.isArray(res.sessions)
    ? (res.sessions as Array<Record<string, unknown>>)
    : [];

  return {
    success: true,
    activeCount: Number(res.activeCount) || 0,
    maxAllowed: Number(res.maxAllowed) || 3,
    inactivityMinutes: Number(res.inactivityMinutes) || 15,
    currentSessionId: activeClaimedSessionId,
    sessions: rawSessions.map((s) => ({
      id: String(s.id || ""),
      userEmail: String(s.userEmail || ""),
      userDisplayName: String(s.userDisplayName || "JM Maker Owner"),
      deviceLabel: String(s.deviceLabel || "Web Browser"),
      createdAt: String(s.createdAt || ""),
      lastHeartbeatAt: String(s.lastHeartbeatAt || ""),
      expiresAt: String(s.expiresAt || ""),
      isCurrentUser: Boolean(s.isCurrentUser),
    })),
  };
}

/** Updates configurable max simultaneous users (1..10) & inactivity timeout (2..120m). */
export async function updateConcurrentSessionConfigAsync(
  maxSessions: number,
  inactivityMinutes: number
): Promise<{
  success: boolean;
  maxAllowed?: number;
  inactivityMinutes?: number;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase is not configured in offline mode.",
    };
  }

  const { data, error } = await supabase.rpc(
    "update_concurrent_session_config",
    {
      p_max_sessions: Math.floor(maxSessions),
      p_inactivity_minutes: Math.floor(inactivityMinutes),
    }
  );

  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      error: error?.message || "Unable to update concurrent session policy.",
    };
  }

  const res = data as Record<string, unknown>;
  return res.success
    ? {
        success: true,
        maxAllowed: Number(res.maxAllowed) || maxSessions,
        inactivityMinutes: Number(res.inactivityMinutes) || inactivityMinutes,
      }
    : {
        success: false,
        error: String(res.error || "Unable to update concurrent session policy."),
      };
}

/** Remotely revokes an active session slot (e.g. a forgotten or stuck browser). */
export async function revokeActiveSessionByIdAsync(
  sessionId: string
): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const { data, error } = await supabase.rpc("revoke_active_session_by_id", {
    p_session_id: sessionId,
  });

  if (error || !data || typeof data !== "object") {
    return {
      success: false,
      error: error?.message || "Unable to revoke active session.",
    };
  }

  const res = data as Record<string, unknown>;
  if (res.success && sessionId === activeClaimedSessionId) {
    broadcastSessionSyncEvent(
      "SESSION_REVOKED",
      "Your active session was closed from Account Security."
    );
  }

  return res.success
    ? { success: true }
    : { success: false, error: String(res.error || "Unable to revoke session.") };
}

/**
 * Starts the dashboard heartbeat + cross-tab inactivity monitor.
 * Returns a cleanup function.
 */
export function startActiveSessionMonitor(options: {
  initialInactivityMinutes: number;
  onSessionInvalidated: (notice: string) => void;
}): () => void {
  if (!isSupabaseConfigured() || typeof window === "undefined") {
    return () => undefined;
  }

  let inactivityMinutes = Math.max(2, options.initialInactivityMinutes || 15);
  let lastThrottleWrite = 0;
  let invalidated = false;

  const triggerInvalidation = (notice: string): void => {
    if (invalidated) return;
    invalidated = true;
    options.onSessionInvalidated(notice);
  };

  touchSharedBrowserActivity();

  const handleUserActivity = (): void => {
    const now = Date.now();
    if (now - lastThrottleWrite >= ACTIVITY_THROTTLE_MS) {
      lastThrottleWrite = now;
      touchSharedBrowserActivity();
    }
  };

  const activityEvents: Array<keyof WindowEventMap> = [
    "pointerdown",
    "keydown",
    "touchstart",
    "scroll",
  ];
  activityEvents.forEach((evt) => {
    window.addEventListener(evt, handleUserActivity, { passive: true });
  });

  const handleVisibilityChange = (): void => {
    if (document.visibilityState === "visible") {
      void runHeartbeatTick();
    }
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);

  const runHeartbeatTick = async (): Promise<void> => {
    if (invalidated) return;
    const idleMs = Date.now() - getSharedLastActivityMs();
    if (idleMs >= inactivityMinutes * 60_000) {
      await releaseActiveSessionAsync("expired_inactivity");
      triggerInvalidation(
        `Your session expired after ${inactivityMinutes} minutes of inactivity. Please sign in again.`
      );
      return;
    }

    const hb = await heartbeatActiveSessionAsync();
    if (typeof hb.inactivityMinutes === "number" && hb.inactivityMinutes >= 2) {
      inactivityMinutes = hb.inactivityMinutes;
    }
    if (!hb.active) {
      const reasonMsg =
        hb.reason === "revoked_by_admin"
          ? "Your session was closed remotely by an administrator."
          : hb.reason === "expired_inactivity"
          ? "Your session expired due to inactivity. Please sign in again."
          : "Your active session is no longer valid. Please sign in again.";
      triggerInvalidation(reasonMsg);
    }
  };

  const intervalId = window.setInterval(() => {
    void runHeartbeatTick();
  }, HEARTBEAT_INTERVAL_MS);

  // Sync explicit logout / expiration immediately across sibling tabs
  let channel: BroadcastChannel | null = null;
  const handleSyncPayload = (payload: { type?: string; notice?: string }): void => {
    if (!payload?.type) return;
    if (payload.type === "SIGNED_OUT") {
      triggerInvalidation("You have been signed out.");
    } else if (
      payload.type === "SESSION_EXPIRED" ||
      payload.type === "SESSION_REVOKED"
    ) {
      triggerInvalidation(
        payload.notice || "Your active session ended. Please sign in again."
      );
    }
  };

  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(SESSION_SYNC_CHANNEL_NAME);
      channel.onmessage = (ev) => {
        if (ev.data && typeof ev.data === "object") {
          handleSyncPayload(ev.data as { type?: string; notice?: string });
        }
      };
    }
  } catch {
    channel = null;
  }

  const handleStorageEvent = (ev: StorageEvent): void => {
    if (ev.key === SESSION_SYNC_STORAGE_EVENT && ev.newValue) {
      try {
        const parsed = JSON.parse(ev.newValue) as {
          type?: string;
          notice?: string;
        };
        handleSyncPayload(parsed);
      } catch {
        // ignore
      }
    }
  };
  window.addEventListener("storage", handleStorageEvent);

  return () => {
    window.clearInterval(intervalId);
    activityEvents.forEach((evt) => {
      window.removeEventListener(evt, handleUserActivity);
    });
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("storage", handleStorageEvent);
    try {
      channel?.close();
    } catch {
      // ignore
    }
  };
}
