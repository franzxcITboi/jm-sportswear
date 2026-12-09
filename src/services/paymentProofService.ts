// ============================================================================
// JM MAKER SPORTSWEAR — PAYMENT PROOF BUSINESS LOGIC SERVICE
// Separates buyer proof submission, Owner/Manager verification (approve/reject),
// and store payment instructions from UI components.
// ============================================================================

import {
  appendAuditLog,
  appendLogbookEntry,
  loadSystemState,
  pushNotification,
  saveSystemState,
  syncOrderFinancialState,
} from "../store/systemStore";
import type { OwnerSession } from "../types/auth.types";
import type {
  PaymentProofStatus,
  PaymentProofSubmission,
  SystemState,
} from "../types/system.types";
import { computeRemainingBalance, roundCurrency } from "../utils/calculations";
import { formatPeso, getTodayIsoDate } from "../utils/formatters";
import type { TokenizedSubmissionPayload } from "./paymentValidation";
import {
  assertAdminVerificationAccess,
  normalizeReferenceNumber,
  validateTokenizedPaymentSubmission,
} from "./paymentValidation";

export interface ServiceResult<T = undefined> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  conflictingLogNo?: string;
}

/**
 * Owner/Manager-only: updates the simple configurable customer payment link URL.
 * Does NOT manage payment accounts, banking credentials, or live payment APIs.
 */
export function saveStorePaymentLinkSetting(
  state: SystemState,
  ownerSession: OwnerSession | null,
  rawUrl: string,
  rawLabel?: string
): ServiceResult<{ url: string; label: string }> {
  const authCheck = assertAdminVerificationAccess(ownerSession);
  if (!authCheck.valid) {
    return { success: false, error: authCheck.error };
  }

  const trimmedUrl = rawUrl.trim();
  if (trimmedUrl && !/^https?:\/\/\S+$/i.test(trimmedUrl)) {
    return {
      success: false,
      error:
        "Please enter a valid payment link starting with https:// or http:// (or leave blank to clear).",
    };
  }

  const prevUrl = state.storePaymentLink || "(none)";
  const cleanLabel =
    (rawLabel || "").trim() || "Official JM Maker Customer Payment Link";
  state.storePaymentLink = trimmedUrl;
  state.storePaymentLinkLabel = cleanLabel;

  appendAuditLog(
    state,
    "Payment Links",
    trimmedUrl
      ? `Updated configurable customer payment link (${cleanLabel}).`
      : "Cleared configurable customer payment link.",
    {
      actionType: "payment",
      recordAffected: "Store Payment Link",
      previousValue: prevUrl,
      updatedValue: trimmedUrl || "(cleared)",
    }
  );
  saveSystemState(state);
  return { success: true, data: { url: trimmedUrl, label: cleanLabel } };
}

/**
 * Buyer action (NO LOGIN REQUIRED): submits payment receipt screenshot +
 * reference number via unique token link. Always starts as "Pending Verification".
 */
export function submitTokenizedPaymentProof(
  payload: TokenizedSubmissionPayload
): ServiceResult<PaymentProofSubmission> {
  const state = loadSystemState();
  const existingSubmissions = state.paymentProofSubmissions || [];
  const link =
    (state.paymentVerificationLinks || []).find(
      (l) => l.token === payload.token.trim()
    ) || null;

  const check = validateTokenizedPaymentSubmission(
    payload,
    link,
    existingSubmissions
  );
  if (!check.valid || !link) {
    return { success: false, error: check.error };
  }

  const nextSeq = existingSubmissions.length + 1;
  const submissionCode = `PAY-${new Date().getFullYear()}-${String(
    nextSeq
  ).padStart(4, "0")}`;
  const normalizedRef = normalizeReferenceNumber(payload.referenceNumber);

  const submission: PaymentProofSubmission = {
    id: `SUB-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    submissionCode,
    linkToken: link.token,
    orderId: link.orderId,
    orderLabel: link.orderLabel,
    buyerName: link.buyerName,
    buyerEmail: "",
    paymentMethod: "GCash",
    referenceNumber: normalizedRef,
    amount: link.expectedAmount,
    paymentDate: getTodayIsoDate(),
    proofImageDataUrl: payload.proofImageDataUrl,
    proofFileName: payload.proofFileName,
    proofMimeType: payload.proofMimeType,
    proofFileSizeBytes: payload.proofFileSizeBytes,
    buyerNotes: (payload.buyerNotes || "").trim(),
    status: "Pending Verification",
    submittedAt: new Date().toLocaleString("en-US", {
      month: "short",
      day: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  };

  state.paymentProofSubmissions = [submission, ...existingSubmissions];
  link.status = "Submitted";
  link.submissionId = submission.id;

  pushNotification(state, {
    title: `New Payment Proof Submitted — ${submissionCode}`,
    message: `${submission.buyerName} uploaded a payment screenshot (Ref: ${
      submission.referenceNumber
    }, ${formatPeso(submission.amount, true)}) for ${submission.orderLabel}.`,
    category: "Orders & Payments",
    severity: "urgent",
    targetPage: "payment-proofs",
    linkedOrderId: link.orderId,
  });

  appendAuditLog(
    state,
    "Payment Proofs",
    `Received payment proof ${submissionCode} via link for ${submission.orderLabel} (Ref: ${submission.referenceNumber}).`
  );

  saveSystemState(state);
  return { success: true, data: submission };
}

export interface ApprovedProofRpcMeta {
  logNo?: string;
  orNumber?: string;
  newAmountPaid?: number;
  remainingBalance?: number;
}

/**
 * Owner/Manager-only: approves or rejects a submitted payment proof.
 * - Rejecting requires a clear reason and re-activates the link for resubmission.
 * - Approving credits the linked order balance, guards against overpayment or
 *   duplicate crediting, revokes/updates active links, and logs a verified
 *   Custom Order Sales History entry.
 */
export function verifyPaymentProofSubmission(
  state: SystemState,
  ownerSession: OwnerSession | null,
  submissionId: string,
  decision: Extract<PaymentProofStatus, "Approved" | "Rejected">,
  rejectionReason = "",
  rpcMeta?: ApprovedProofRpcMeta
): ServiceResult<PaymentProofSubmission> {
  const authCheck = assertAdminVerificationAccess(ownerSession);
  if (!authCheck.valid) {
    return { success: false, error: authCheck.error };
  }

  const submission = (state.paymentProofSubmissions || []).find(
    (s) => s.id === submissionId
  );
  if (!submission) {
    return { success: false, error: "Payment submission record not found." };
  }

  if (submission.status === "Approved") {
    return {
      success: false,
      error: "This payment proof has already been verified and credited.",
    };
  }

  // Safeguard against duplicate verification or overpayment on already-settled orders
  if (decision === "Approved") {
    const alreadyLoggedByCode = (state.salesLogbook || []).some(
      (entry) =>
        entry.remarks.includes(submission.submissionCode) ||
        (rpcMeta?.logNo ? entry.logNo === rpcMeta.logNo : false)
    );
    const normRef = normalizeReferenceNumber(submission.referenceNumber || "");
    const alreadyLoggedByRef =
      !rpcMeta?.logNo &&
      normRef.length >= 4 &&
      (state.salesLogbook || []).some(
        (entry) =>
          normalizeReferenceNumber(entry.referenceNumber || "") === normRef
      );
    if (alreadyLoggedByCode || alreadyLoggedByRef) {
      return {
        success: false,
        error:
          "Duplicate payment detected: this transaction reference or submission has already been verified and recorded.",
      };
    }

    const linkedOrderCheck = state.orders.find((o) => o.id === submission.orderId);
    if (!rpcMeta && linkedOrderCheck) {
      const currentRemaining = computeRemainingBalance(
        linkedOrderCheck.totalAmount,
        linkedOrderCheck.amountPaid
      );
      if (currentRemaining <= 0) {
        return {
          success: false,
          error: `Order #${linkedOrderCheck.id} is already Fully Paid (₱0.00 remaining). Reject this duplicate proof instead.`,
        };
      }
      if (roundCurrency(submission.amount) > currentRemaining) {
        return {
          success: false,
          error: `Submitted amount (${formatPeso(
            submission.amount,
            true
          )}) exceeds remaining balance (${formatPeso(
            currentRemaining,
            true
          )}) for Order #${linkedOrderCheck.id}.`,
        };
      }
    }
  }

  if (decision === "Rejected" && rejectionReason.trim().length < 5) {
    return {
      success: false,
      error:
        "Please provide a clear rejection reason (at least 5 characters).",
    };
  }

  const nowStamp = new Date().toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  submission.status = decision;
  submission.verifiedAt = nowStamp;
  submission.verifiedBy = ownerSession?.ownerName || "JM Maker Owner/Manager";

  const associatedLink = (state.paymentVerificationLinks || []).find(
    (l) => l.token === submission.linkToken
  );

  if (decision === "Rejected") {
    submission.rejectionReason = rejectionReason.trim();
    if (associatedLink && associatedLink.status !== "Revoked") {
      associatedLink.status = "Active";
    }

    pushNotification(state, {
      title: `Payment Proof Rejected — ${submission.submissionCode}`,
      message: `Rejected payment proof from ${submission.buyerName} (${submission.orderLabel}). Reason: ${submission.rejectionReason}`,
      category: "Orders & Payments",
      severity: "warning",
      targetPage: "payment-proofs",
      linkedOrderId: submission.orderId,
    });
    appendAuditLog(
      state,
      "Payment Verification",
      `Rejected payment proof ${submission.submissionCode} (${submission.orderLabel}). Reason: ${submission.rejectionReason}`
    );
  } else {
    submission.rejectionReason = undefined;
    if (associatedLink) {
      associatedLink.status = "Verified";
    }

    const linkedOrder = state.orders.find((o) => o.id === submission.orderId);
    let balanceRemaining = 0;
    let qty = 1;
    let unitPrice = submission.amount;
    let particulars = `Verified Buyer Payment — Order #${submission.orderId}`;
    let paymentType:
      | "Downpayment"
      | "Partial Payment"
      | "Balance Settlement"
      | "Full Payment" = "Full Payment";

    if (linkedOrder) {
      const previousPaid = roundCurrency(linkedOrder.amountPaid);
      const verifiedAmt = roundCurrency(submission.amount);
      linkedOrder.amountPaid =
        typeof rpcMeta?.newAmountPaid === "number"
          ? roundCurrency(
              Math.min(
                roundCurrency(linkedOrder.totalAmount),
                Math.max(0, rpcMeta.newAmountPaid)
              )
            )
          : roundCurrency(
              Math.min(
                roundCurrency(linkedOrder.totalAmount),
                previousPaid + verifiedAmt
              )
            );
      syncOrderFinancialState(linkedOrder);
      balanceRemaining =
        typeof rpcMeta?.remainingBalance === "number"
          ? Math.max(0, roundCurrency(rpcMeta.remainingBalance))
          : linkedOrder.remainingBalance ??
            computeRemainingBalance(
              linkedOrder.totalAmount,
              linkedOrder.amountPaid
            );
      qty = linkedOrder.totalQty || 1;
      unitPrice =
        linkedOrder.unitPrice || roundCurrency(verifiedAmt / Math.max(1, qty));
      particulars = `${linkedOrder.sublimationType} (Verified Proof ${submission.submissionCode})`;
      paymentType =
        balanceRemaining === 0
          ? previousPaid === 0
            ? "Full Payment"
            : "Balance Settlement"
          : previousPaid === 0
          ? "Downpayment"
          : "Partial Payment";

      // Synchronize remaining active links for this order without auto-revoking:
      // Payment links must ONLY be marked "Revoked" on explicit owner revocation.
      (state.paymentVerificationLinks || []).forEach((lnk) => {
        if (lnk.orderId === linkedOrder.id && lnk.status === "Active") {
          if (balanceRemaining <= 0) {
            lnk.status = "Verified";
          } else {
            lnk.expectedAmount = balanceRemaining;
          }
        }
      });
    }

    const alreadyLogged = state.salesLogbook.some(
      (entry) =>
        entry.remarks.includes(submission.submissionCode) ||
        (rpcMeta?.logNo ? entry.logNo === rpcMeta.logNo : false)
    );
    if (!alreadyLogged) {
      appendLogbookEntry(state, {
        logNo: rpcMeta?.logNo,
        orNumber: rpcMeta?.orNumber,
        orderId: `#${submission.orderId}`,
        clientName: linkedOrder ? linkedOrder.clientName : submission.buyerName,
        particulars,
        qty,
        unitPrice,
        paymentType,
        paymentMethod: submission.paymentMethod,
        salesCategory: "custom_orders",
        isVerified: true,
        referenceNumber: submission.referenceNumber,
        paymentProofImage: submission.proofImageDataUrl,
        amountPaid: submission.amount,
        balanceRemaining,
        isoDate: submission.paymentDate,
        remarks: `Approved payment proof ${submission.submissionCode} by ${submission.verifiedBy}`,
      });
    }

    pushNotification(state, {
      title: `Payment Approved — ${submission.submissionCode}`,
      message: `Approved ${formatPeso(submission.amount, true)} from ${
        submission.buyerName
      } (${submission.orderLabel}) and recorded to Sales History.`,
      category: "Orders & Payments",
      severity: "success",
      targetPage: "sales-logbook",
      linkedOrderId: linkedOrder?.id,
    });

    appendAuditLog(
      state,
      "Payment Verification",
      `Approved payment proof ${submission.submissionCode} (${formatPeso(
        submission.amount,
        true
      )}, Ref: ${submission.referenceNumber}) for ${submission.orderLabel}.`
    );
  }

  saveSystemState(state);
  return { success: true, data: submission };
}

export interface RevokedProofRpcMeta {
  newAmountPaid?: number;
  remainingBalance?: number;
  removedLogNo?: string;
}

/**
 * Owner/Manager-only EXPLICIT revocation of an already-confirmed payment proof.
 * Never triggered automatically by page refreshes or unrelated updates.
 * Reverses the credited amount on the linked order, removes the matching verified
 * sales log entry, marks the submission as revoked/rejected with reason, and marks
 * the associated payment link as Revoked.
 */
export function revokeApprovedPaymentProof(
  state: SystemState,
  ownerSession: OwnerSession | null,
  submissionId: string,
  revocationReason: string,
  rpcMeta?: RevokedProofRpcMeta
): ServiceResult<PaymentProofSubmission> {
  const authCheck = assertAdminVerificationAccess(ownerSession);
  if (!authCheck.valid) {
    return { success: false, error: authCheck.error };
  }

  const cleanedReason = (revocationReason || "").trim();
  if (cleanedReason.length < 5) {
    return {
      success: false,
      error: "Please provide a clear revocation reason (at least 5 characters).",
    };
  }

  const submission = (state.paymentProofSubmissions || []).find(
    (s) => s.id === submissionId
  );
  if (!submission) {
    return { success: false, error: "Payment submission record not found." };
  }
  if (submission.status !== "Approved") {
    return {
      success: false,
      error: "Only confirmed/verified payment proofs can be revoked.",
    };
  }

  const nowStamp = new Date().toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const actorName = ownerSession?.ownerName || "JM Maker Owner/Manager";

  submission.status = "Rejected";
  submission.rejectionReason = `Revoked by Owner: ${cleanedReason}`;
  submission.verifiedAt = nowStamp;
  submission.verifiedBy = actorName;

  const associatedLink = (state.paymentVerificationLinks || []).find(
    (l) => l.token === submission.linkToken
  );
  if (associatedLink) {
    associatedLink.status = "Revoked";
  }

  const linkedOrder = state.orders.find((o) => o.id === submission.orderId);
  if (linkedOrder) {
    const prevPaid = roundCurrency(linkedOrder.amountPaid);
    const nextPaid =
      typeof rpcMeta?.newAmountPaid === "number"
        ? roundCurrency(Math.max(0, rpcMeta.newAmountPaid))
        : roundCurrency(Math.max(0, prevPaid - roundCurrency(submission.amount)));
    linkedOrder.amountPaid = nextPaid;
    syncOrderFinancialState(linkedOrder);
  }

  const normRef = normalizeReferenceNumber(submission.referenceNumber || "");
  state.salesLogbook = (state.salesLogbook || []).filter((entry) => {
    if (rpcMeta?.removedLogNo && entry.logNo === rpcMeta.removedLogNo) {
      return false;
    }
    if (entry.remarks.includes(submission.submissionCode)) {
      return false;
    }
    if (
      normRef.length >= 4 &&
      entry.orderId.replace(/^#/, "") === submission.orderId &&
      normalizeReferenceNumber(entry.referenceNumber || "") === normRef &&
      roundCurrency(entry.amountPaid) === roundCurrency(submission.amount)
    ) {
      return false;
    }
    return true;
  });

  pushNotification(state, {
    title: `Payment Confirmation Revoked — ${submission.submissionCode}`,
    message: `Owner revoked verified payment (${formatPeso(
      submission.amount,
      true
    )}) for ${submission.orderLabel}. Reason: ${cleanedReason}`,
    category: "Orders & Payments",
    severity: "warning",
    targetPage: "payment-proofs",
    linkedOrderId: submission.orderId,
  });

  appendAuditLog(
    state,
    "Payment Verification",
    `Revoked payment confirmation ${submission.submissionCode} (${formatPeso(
      submission.amount,
      true
    )}) for ${submission.orderLabel}. Reason: ${cleanedReason}`,
    {
      actionType: "payment",
      relatedOrderId: submission.orderId,
      recordAffected: submission.submissionCode,
      previousValue: "PAID / VERIFIED",
      updatedValue: "Revoked",
    }
  );

  saveSystemState(state);
  return { success: true, data: submission };
}
