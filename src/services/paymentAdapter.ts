// ============================================================================
// JM MAKER SPORTSWEAR — PAYMENT VERIFICATION ADAPTER BOUNDARY
// Unifies Supabase PostgreSQL RPCs (when configured) with localStorage fallback
// so UI modules and buyer.html work identically in both modes without rewrites.
// ============================================================================

import { getDataStorageMode, isSupabaseConfigured } from "../lib/supabaseClient";
import type { OwnerSession } from "../types/auth.types";
import type {
  PaymentProofStatus,
  PaymentProofSubmission,
  PaymentVerificationLink,
  SystemState,
} from "../types/system.types";
import type {
  CreatePaymentLinkInput,
  ResolvedVerificationLink,
} from "./paymentLinkService";
import {
  buildPaymentVerificationUrl,
  createPaymentVerificationLink,
  resolvePaymentVerificationLink,
  revokePaymentVerificationLink,
} from "./paymentLinkService";
import type {
  ApprovedProofRpcMeta,
  RevokedProofRpcMeta,
  ServiceResult,
} from "./paymentProofService";
import {
  revokeApprovedPaymentProof,
  saveStorePaymentLinkSetting,
  submitTokenizedPaymentProof,
  verifyPaymentProofSubmission,
} from "./paymentProofService";
import type { TokenizedSubmissionPayload } from "./paymentValidation";
import { isUuid } from "./supabaseMappers";
import {
  approvePaymentProofInSupabase,
  rejectPaymentProofInSupabase,
  resolveVerificationLinkFromSupabase,
  revokePaymentConfirmationInSupabase,
  revokePaymentVerificationLinkInSupabase,
  submitTokenizedProofToSupabase,
} from "./supabaseRepository";

export interface IPaymentDataAdapter {
  readonly mode: "frontend-local" | "supabase";
  createVerificationLink(
    state: SystemState,
    ownerSession: OwnerSession | null,
    input: CreatePaymentLinkInput
  ): ServiceResult<PaymentVerificationLink>;
  revokeVerificationLink(
    state: SystemState,
    ownerSession: OwnerSession | null,
    linkId: string
  ): ServiceResult<PaymentVerificationLink>;
  revokeVerificationLinkAsync(
    state: SystemState,
    ownerSession: OwnerSession | null,
    linkId: string
  ): Promise<ServiceResult<PaymentVerificationLink>>;
  revokeConfirmationAsync(
    state: SystemState,
    ownerSession: OwnerSession | null,
    submissionId: string,
    reason: string
  ): Promise<ServiceResult<PaymentProofSubmission>>;
  resolveVerificationLink(token: string | null): ResolvedVerificationLink;
  resolveVerificationLinkAsync(
    token: string | null
  ): Promise<ResolvedVerificationLink>;
  buildVerificationUrl(token: string): string;
  submitTokenizedProof(
    payload: TokenizedSubmissionPayload
  ): ServiceResult<PaymentProofSubmission>;
  submitTokenizedProofAsync(
    payload: TokenizedSubmissionPayload
  ): Promise<ServiceResult<PaymentProofSubmission>>;
  verifySubmission(
    state: SystemState,
    ownerSession: OwnerSession | null,
    submissionId: string,
    decision: Extract<PaymentProofStatus, "Approved" | "Rejected">,
    rejectionReason?: string
  ): ServiceResult<PaymentProofSubmission>;
  verifySubmissionAsync(
    state: SystemState,
    ownerSession: OwnerSession | null,
    submissionId: string,
    decision: Extract<PaymentProofStatus, "Approved" | "Rejected">,
    rejectionReason?: string
  ): Promise<ServiceResult<PaymentProofSubmission>>;
  saveStorePaymentLink(
    state: SystemState,
    ownerSession: OwnerSession | null,
    url: string,
    label?: string
  ): ServiceResult<{ url: string; label: string }>;
}

/** Dual-mode adapter: routes to Supabase RPCs when configured, else localStorage. */
export const paymentAdapter: IPaymentDataAdapter = {
  get mode() {
    return getDataStorageMode();
  },

  createVerificationLink(state, ownerSession, input) {
    return createPaymentVerificationLink(state, ownerSession, input);
  },

  revokeVerificationLink(state, ownerSession, linkId) {
    return revokePaymentVerificationLink(state, ownerSession, linkId);
  },

  async revokeVerificationLinkAsync(state, ownerSession, linkId) {
    if (isSupabaseConfigured() && isUuid(linkId)) {
      const rpcRes = await revokePaymentVerificationLinkInSupabase(linkId);
      if (!rpcRes.success) {
        return {
          success: false,
          error:
            rpcRes.error || "Unable to revoke payment verification link in database.",
        };
      }
    }
    return revokePaymentVerificationLink(state, ownerSession, linkId);
  },

  async revokeConfirmationAsync(state, ownerSession, submissionId, reason) {
    let rpcMeta: RevokedProofRpcMeta | undefined;
    if (isSupabaseConfigured() && isUuid(submissionId)) {
      const rpcRes = await revokePaymentConfirmationInSupabase(
        submissionId,
        reason
      );
      if (!rpcRes.success) {
        return {
          success: false,
          error:
            rpcRes.error ||
            "Unable to revoke confirmed payment in database.",
        };
      }
      rpcMeta = {
        newAmountPaid: rpcRes.data?.newAmountPaid,
        remainingBalance: rpcRes.data?.remainingBalance,
        removedLogNo: rpcRes.data?.removedLogNo,
      };
    }
    return revokeApprovedPaymentProof(
      state,
      ownerSession,
      submissionId,
      reason,
      rpcMeta
    );
  },

  resolveVerificationLink(token) {
    return resolvePaymentVerificationLink(token);
  },

  async resolveVerificationLinkAsync(token) {
    if (isSupabaseConfigured()) {
      return resolveVerificationLinkFromSupabase(token);
    }
    return resolvePaymentVerificationLink(token);
  },

  buildVerificationUrl(token) {
    return buildPaymentVerificationUrl(token);
  },

  submitTokenizedProof(payload) {
    return submitTokenizedPaymentProof(payload);
  },

  async submitTokenizedProofAsync(payload) {
    if (isSupabaseConfigured()) {
      return submitTokenizedProofToSupabase(payload);
    }
    return submitTokenizedPaymentProof(payload);
  },

  verifySubmission(
    state,
    ownerSession,
    submissionId,
    decision,
    rejectionReason = ""
  ) {
    return verifyPaymentProofSubmission(
      state,
      ownerSession,
      submissionId,
      decision,
      rejectionReason
    );
  },

  async verifySubmissionAsync(
    state,
    ownerSession,
    submissionId,
    decision,
    rejectionReason = ""
  ) {
    let rpcMeta: ApprovedProofRpcMeta | undefined;
    if (isSupabaseConfigured() && isUuid(submissionId)) {
      if (decision === "Approved") {
        const rpcRes = await approvePaymentProofInSupabase(submissionId);
        if (!rpcRes.success) {
          return {
            success: false,
            error:
              rpcRes.error ||
              "Backend verification safeguard rejected this transaction.",
            code: rpcRes.code,
            conflictingLogNo: rpcRes.conflictingLogNo,
          };
        }
        rpcMeta = {
          logNo: rpcRes.data?.logNo,
          orNumber: rpcRes.data?.orNumber,
          newAmountPaid: rpcRes.data?.newAmountPaid,
          remainingBalance: rpcRes.data?.remainingBalance,
        };
      } else {
        const rpcRes = await rejectPaymentProofInSupabase(
          submissionId,
          rejectionReason
        );
        if (!rpcRes.success) {
          return {
            success: false,
            error:
              rpcRes.error ||
              "Backend verification safeguard rejected this action.",
          };
        }
      }
    }
    return verifyPaymentProofSubmission(
      state,
      ownerSession,
      submissionId,
      decision,
      rejectionReason,
      rpcMeta
    );
  },

  saveStorePaymentLink(state, ownerSession, url, label) {
    return saveStorePaymentLinkSetting(state, ownerSession, url, label);
  },
};
