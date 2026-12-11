// ============================================================================
// JM MAKER SPORTSWEAR — PHILIPPINE MOBILE NUMBER VALIDATION & NORMALIZATION
// Accepts both Philippine mobile formats:
//   - Format A: 639XXXXXXXXX or +639XXXXXXXXX (e.g., 639171234567)
//   - Format B: 09XXXXXXXXX                   (e.g., 09171234567)
// Prevents duplicate country codes, rejects invalid digit counts/prefixes,
// and normalizes all valid inputs into consistent international format:
//   +639XXXXXXXXX
// ============================================================================

export const PH_MOBILE_INTL_REGEX = /^\+639\d{9}$/;
export const PH_MOBILE_63_REGEX = /^639\d{9}$/;
export const PH_MOBILE_LOCAL_REGEX = /^09\d{9}$/;

/** Canonical international format regex (+639XXXXXXXXX) */
export const PH_MOBILE_REGEX = PH_MOBILE_INTL_REGEX;

export const PH_MOBILE_EXAMPLE = "09171234567 or 639171234567";
export const PH_MOBILE_ERROR_MESSAGE =
  "Invalid mobile number. Enter a valid Philippine mobile number (09XXXXXXXXX or 639XXXXXXXXX).";

export interface PhoneValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

/**
 * Sanitizes live user input for Philippine mobile numbers:
 * - Preserves optional leading '+' and digits only
 * - Collapses accidental duplicate country codes (+63+63, +6363, 6363)
 * - Collapses accidental "+6309..." or "6309..." into "+639..." / "639..."
 * - Caps length cleanly to the maximum valid format length (13 chars)
 */
export function sanitizePhMobileInput(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";

  // Keep only digits and '+'
  let cleaned = trimmed.replace(/[^\d+]/g, "");

  // Keep '+' only at the very start
  if (cleaned.includes("+")) {
    const startsWithPlus = cleaned.startsWith("+");
    cleaned = cleaned.replace(/\+/g, "");
    if (startsWithPlus) cleaned = `+${cleaned}`;
  }

  // Prevent duplicated country codes (+6363..., 6363...)
  while (cleaned.startsWith("+6363")) {
    cleaned = `+63${cleaned.slice(5)}`;
  }
  while (cleaned.startsWith("6363")) {
    cleaned = `63${cleaned.slice(4)}`;
  }

  // Collapse accidental "+6309..." or "6309..."
  if (cleaned.startsWith("+6309")) {
    cleaned = `+639${cleaned.slice(5)}`;
  } else if (cleaned.startsWith("6309")) {
    cleaned = `639${cleaned.slice(4)}`;
  }

  // Enforce per-format max length so users don't overshoot
  if (cleaned.startsWith("+")) return cleaned.slice(0, 13);
  if (cleaned.startsWith("63")) return cleaned.slice(0, 12);
  if (cleaned.startsWith("0")) return cleaned.slice(0, 11);
  return cleaned.slice(0, 13);
}

/**
 * Normalizes any valid Philippine mobile input (09XXXXXXXXX, 639XXXXXXXXX, or
 * +639XXXXXXXXX) to canonical international format (+639XXXXXXXXX).
 * Returns null if invalid.
 */
export function normalizePhMobileNumber(raw: string): string | null {
  const sanitized = sanitizePhMobileInput(raw);
  if (!sanitized) return null;

  if (PH_MOBILE_INTL_REGEX.test(sanitized)) {
    return sanitized;
  }
  if (PH_MOBILE_63_REGEX.test(sanitized)) {
    return `+${sanitized}`;
  }
  if (PH_MOBILE_LOCAL_REGEX.test(sanitized)) {
    return `+63${sanitized.slice(1)}`;
  }
  return null;
}

/**
 * Validates a Philippine mobile number in either 09XXXXXXXXX, 639XXXXXXXXX,
 * or +639XXXXXXXXX format and returns the normalized +639XXXXXXXXX value.
 */
export function validatePhMobileNumber(
  raw: string,
  required = true
): PhoneValidationResult {
  const sanitized = sanitizePhMobileInput(raw);

  if (!sanitized) {
    if (!required) {
      return { valid: true, normalized: "" };
    }
    return {
      valid: false,
      normalized: "",
      error: `${PH_MOBILE_ERROR_MESSAGE} Example: ${PH_MOBILE_EXAMPLE}.`,
    };
  }

  const normalized = normalizePhMobileNumber(sanitized);
  if (!normalized) {
    return {
      valid: false,
      normalized: sanitized,
      error: `${PH_MOBILE_ERROR_MESSAGE} Example: ${PH_MOBILE_EXAMPLE}.`,
    };
  }

  return {
    valid: true,
    normalized,
  };
}

/**
 * Masks a valid Philippine mobile number for 2FA display (e.g., +63917****567).
 */
export function maskPhMobileNumber(mobile: string): string {
  const normalized = normalizePhMobileNumber(mobile) || sanitizePhMobileInput(mobile);
  if (normalized.length < 10) return normalized;
  return `${normalized.slice(0, 6)}****${normalized.slice(-3)}`;
}

/**
 * Masks an email address for 2FA display (e.g., jm***r@gmail.com).
 */
export function maskEmailAddress(email: string): string {
  const trimmed = String(email || "").trim();
  const [user, domain] = trimmed.split("@");
  if (!user || !domain) return trimmed;
  if (user.length <= 2) return `${user[0] || "*"}***@${domain}`;
  return `${user.slice(0, 2)}***${user.slice(-1)}@${domain}`;
}

/**
 * Attaches live typing validation & blur normalization (+639XXXXXXXXX) to a
 * Philippine mobile input accepting 09XXXXXXXXX, 639XXXXXXXXX, or +639XXXXXXXXX.
 */
export function bindLivePhMobileValidation(
  inputEl: HTMLInputElement | null,
  errorEl: HTMLElement | null,
  required = true
): void {
  if (!inputEl) return;
  let hasBlurred = false;

  const validateNow = (isBlurEvent: boolean): void => {
    if (isBlurEvent) hasBlurred = true;
    const sanitized = sanitizePhMobileInput(inputEl.value);
    if (sanitized !== inputEl.value) {
      inputEl.value = sanitized;
    }

    if (!sanitized) {
      inputEl.classList.remove("input-valid");
      const showMissing = hasBlurred && required;
      inputEl.classList.toggle("input-error", showMissing);
      if (errorEl) {
        errorEl.textContent = showMissing
          ? `${PH_MOBILE_ERROR_MESSAGE} Example: ${PH_MOBILE_EXAMPLE}.`
          : "";
      }
      return;
    }

    const res = validatePhMobileNumber(sanitized, required);
    if (res.valid) {
      if (res.normalized && isBlurEvent) {
        inputEl.value = res.normalized;
      }
      inputEl.classList.remove("input-error");
      inputEl.classList.add("input-valid");
      if (errorEl) errorEl.textContent = "";
      return;
    }

    inputEl.classList.remove("input-valid");
    // Only show red error indicator after the user finishes interacting (blur)
    const showInvalid = hasBlurred;
    inputEl.classList.toggle("input-error", showInvalid);
    if (errorEl) {
      errorEl.textContent = showInvalid
        ? res.error || PH_MOBILE_ERROR_MESSAGE
        : "";
    }
  };

  inputEl.addEventListener("input", () => validateNow(false));
  inputEl.addEventListener("blur", () => validateNow(true));
}
