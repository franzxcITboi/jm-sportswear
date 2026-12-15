// ============================================================================
// JM MAKER SPORTSWEAR — PAYMENT PROOF & AUTOMATIC PAYMENT LINK MODULE
// Master Overhaul (Part 6):
//   - Removed "Customer Payment Link (Configurable Shareable Link)" panel
//   - Explicit "Generate Payment Link" button tied to the selected custom
//     order's exact outstanding balance (prevents duplicate active links)
//   - Clear payment statuses: Awaiting Payment, Proof Submitted, Verified, Rejected
//   - Owner-only "Confirm Payment" action with exact confirmation dialog and
//     atomic duplicate-verification safeguards (frontend + Supabase RPC)
//   - Supports partial payments until verified payments equal total order due
// ============================================================================

import { isSupabaseConfigured } from "../lib/supabaseClient";
import { getOwnerSession } from "../services/authService";
import { paymentAdapter } from "../services/paymentAdapter";
import { isPaymentLinkExpired } from "../services/paymentValidation";
import {
  isPrivateProofStorageReference,
  resolveStoredImageUrl,
} from "../services/storageService";
import {
  flushSupabaseStateSync,
  scheduleSupabaseStateSync,
} from "../services/supabaseRepository";
import { saveSystemState } from "../store/systemStore";
import type {
  CustomOrder,
  PaymentProofStatus,
  PaymentProofSubmission,
  PaymentVerificationLink,
} from "../types/system.types";
import { computeRemainingBalance, roundCurrency } from "../utils/calculations";
import {
  copyToClipboard,
  escapeHtml,
  handleImagePreviewClick,
  restoreInputFocus,
} from "../utils/dom";
import { formatPeso } from "../utils/formatters";
import { renderPesoPaymentIcon, renderSearchBoxHtml } from "../utils/icons";
import { renderInfoTip } from "../utils/infoTip";
import { logWarn } from "../utils/logger";
import type { ModuleContext } from "./moduleTypes";

type StatusFilter = "ALL" | PaymentProofStatus;

function formatProofStatusLabel(status: PaymentProofStatus): string {
  if (status === "Pending Verification") return "Proof Submitted";
  if (status === "Approved") return "VERIFIED";
  return "Rejected";
}

function formatLinkDisplayStatus(
  link: PaymentVerificationLink,
  submissions: PaymentProofSubmission[],
  linkedOrder?: CustomOrder
): {
  label: string;
  secondaryLabel?: string;
  pillCls: string;
  isConfirmed: boolean;
} {
  if (link.status === "Revoked") {
    return { label: "Revoked", pillCls: "status-out", isConfirmed: false };
  }
  const latestSub = submissions.find((s) => s.linkToken === link.token);
  const orderRem = linkedOrder
    ? computeRemainingBalance(linkedOrder.totalAmount, linkedOrder.amountPaid)
    : 0;
  const isOrderFullyPaid = Boolean(linkedOrder && orderRem <= 0);

  // Confirmed / verified payments stay permanently PAID + VERIFIED (never flip to Expired/Awaiting/Revoked)
  if (
    link.status === "Verified" ||
    latestSub?.status === "Approved" ||
    isOrderFullyPaid
  ) {
    return {
      label: isOrderFullyPaid || !linkedOrder ? "PAID" : "PARTIALLY PAID",
      secondaryLabel: "VERIFIED",
      pillCls: "status-available",
      isConfirmed: true,
    };
  }

  if (link.status === "Expired" || isPaymentLinkExpired(link)) {
    return { label: "Expired", pillCls: "status-out", isConfirmed: false };
  }
  if (latestSub?.status === "Pending Verification" || link.status === "Submitted") {
    return { label: "Proof Submitted", pillCls: "status-pending", isConfirmed: false };
  }
  if (latestSub?.status === "Rejected") {
    return {
      label: "Awaiting Payment (Resubmit)",
      pillCls: "status-low-warn",
      isConfirmed: false,
    };
  }
  return {
    label: "Awaiting Payment",
    pillCls: "status-processing",
    isConfirmed: false,
  };
}

export function initPaymentVerificationModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("paymentProofsPageContent");
  let statusFilter: StatusFilter = "ALL";
  let searchQuery = "";
  let rejectingSubmissionId: string | null = null;
  let revokingConfirmSubmissionId: string | null = null;
  let confirmModalSubId: string | null = null;
  let confirmModalBusy = false;
  let confirmModalError: string | null = null;
  let confirmModalErrorCode: string | null = null;
  let selectedLinkOrderId = "";
  let highlightedLinkToken = "";
  let inFlightSubmissionId: string | null = null;
  let inFlightLinkId: string | null = null;
  const resolvedPrivateProofUrls = new Map<string, string>();
  const pendingPrivateProofUrls = new Map<string, Promise<string>>();

  function resolvePrivateProofUrl(reference: string): Promise<string> {
    const cached = resolvedPrivateProofUrls.get(reference);
    if (cached) return Promise.resolve(cached);

    const pending = pendingPrivateProofUrls.get(reference);
    if (pending) return pending;

    const request = resolveStoredImageUrl(reference)
      .then((url) => {
        resolvedPrivateProofUrls.set(reference, url);
        return url;
      })
      .finally(() => pendingPrivateProofUrls.delete(reference));
    pendingPrivateProofUrls.set(reference, request);
    return request;
  }

  function hydratePrivateProofImages(root: ParentNode): void {
    const nodes = root.querySelectorAll<HTMLElement>(
      "[data-private-proof-image-ref], [data-private-proof-preview-ref]"
    );
    nodes.forEach((node) => {
      const reference =
        node.getAttribute("data-private-proof-image-ref") ||
        node.getAttribute("data-private-proof-preview-ref") ||
        "";
      if (!reference) return;

      void resolvePrivateProofUrl(reference)
        .then((url) => {
          if (!node.isConnected) return;
          if (node instanceof HTMLImageElement) node.src = url;
          if (node.hasAttribute("data-private-proof-preview-ref")) {
            node.setAttribute("data-preview-src", url);
          }
        })
        .catch((err) => {
          logWarn("PaymentVerification", "Could not load private payment proof.", err);
        });
    });
  }

  /**
   * Ensures active custom orders with an outstanding balance have an up-to-date
   * non-duplicate active payment verification link.
   */
  function syncAutoLinksForActiveOrders(): boolean {
    const ownerSession = getOwnerSession();
    if (!ownerSession) return false;
    let createdAny = false;

    for (const order of ctx.state.orders || []) {
      if (order.stage === "Cancelled") continue;
      const balance = computeRemainingBalance(order.totalAmount, order.amountPaid);
      if (balance <= 0) continue;

      const existingActive = (ctx.state.paymentVerificationLinks || []).find(
        (l) =>
          l.orderId === order.id &&
          l.status === "Active" &&
          !isPaymentLinkExpired(l)
      );

      if (existingActive) {
        if (roundCurrency(existingActive.expectedAmount) !== balance) {
          existingActive.expectedAmount = balance;
        }
        continue;
      }

      const hasPendingProof = (ctx.state.paymentProofSubmissions || []).some(
        (s) => s.orderId === order.id && s.status === "Pending Verification"
      );
      if (hasPendingProof) continue;

      const res = paymentAdapter.createVerificationLink(
        ctx.state,
        ownerSession,
        {
          orderId: order.id,
          buyerName: order.clientName,
          expectedAmount: balance,
          expiresInDays: 7,
        }
      );
      if (res.success) createdAny = true;
    }

    return createdAny;
  }

  function getOrGenerateOrderPaymentLink(order: CustomOrder): {
    success: boolean;
    link?: PaymentVerificationLink;
    reused?: boolean;
    error?: string;
  } {
    const balance = computeRemainingBalance(order.totalAmount, order.amountPaid);
    if (balance <= 0) {
      return {
        success: false,
        error: `Order #${order.id} is already fully PAID with no remaining balance.`,
      };
    }

    const existingActive = (ctx.state.paymentVerificationLinks || []).find(
      (l) =>
        l.orderId === order.id &&
        l.status === "Active" &&
        !isPaymentLinkExpired(l)
    );
    if (existingActive) {
      existingActive.expectedAmount = balance;
      return { success: true, link: existingActive, reused: true };
    }

    const res = paymentAdapter.createVerificationLink(
      ctx.state,
      getOwnerSession(),
      {
        orderId: order.id,
        buyerName: order.clientName,
        expectedAmount: balance,
        expiresInDays: 7,
      }
    );
    if (!res.success || !res.data) {
      return {
        success: false,
        error: res.error || "Unable to generate payment link.",
      };
    }
    return { success: true, link: res.data, reused: false };
  }

  function render(): void {
    if (syncAutoLinksForActiveOrders()) {
      saveSystemState(ctx.state);
      const ownerId = getOwnerSession()?.userId;
      if (isSupabaseConfigured() && ownerId) {
        scheduleSupabaseStateSync(ownerId, ctx.state);
      }
    }

    const orders = ctx.state.orders || [];
    const unpaidOrders = orders.filter(
      (o) =>
        o.stage !== "Cancelled" &&
        computeRemainingBalance(o.totalAmount, o.amountPaid) > 0
    );

    if (
      !selectedLinkOrderId ||
      !unpaidOrders.some((o) => o.id === selectedLinkOrderId)
    ) {
      const preferred =
        unpaidOrders.find((o) => o.id === ctx.state.selectedOrderId) ||
        unpaidOrders[0];
      selectedLinkOrderId = preferred?.id || "";
    }

    const submissions: PaymentProofSubmission[] =
      ctx.state.paymentProofSubmissions || [];
    const links: PaymentVerificationLink[] =
      ctx.state.paymentVerificationLinks || [];

    const awaitingCount = links.filter((l) => {
      const lo = orders.find((o) => o.id === l.orderId);
      const st = formatLinkDisplayStatus(l, submissions, lo);
      return !st.isConfirmed && l.status === "Active" && !isPaymentLinkExpired(l);
    }).length;
    const submittedCount = submissions.filter(
      (s) => s.status === "Pending Verification"
    ).length;
    const verifiedCount = submissions.filter(
      (s) => s.status === "Approved"
    ).length;
    const rejectedCount = submissions.filter(
      (s) => s.status === "Rejected"
    ).length;

    const badge = document.getElementById("navPaymentsBadge");
    if (badge) {
      badge.textContent = String(submittedCount);
      badge.hidden = submittedCount === 0;
    }

    if (!container) return;

    const highlightedLink = highlightedLinkToken
      ? links.find((l) => l.token === highlightedLinkToken)
      : undefined;
    const highlightedUrl = highlightedLink
      ? paymentAdapter.buildVerificationUrl(highlightedLink.token)
      : "";

    const orderSelectOptions =
      unpaidOrders.length > 0
        ? unpaidOrders
            .map((o) => {
              const bal = computeRemainingBalance(o.totalAmount, o.amountPaid);
              return `<option value="${escapeHtml(o.id)}" ${
                selectedLinkOrderId === o.id ? "selected" : ""
              }>Order #${escapeHtml(o.id)} &mdash; ${escapeHtml(o.clientName)} (Balance: ${formatPeso(
                bal,
                true
              )})</option>`;
            })
            .join("")
        : `<option value="">All active custom orders are PAID</option>`;

    const filteredSubmissions = submissions.filter((sub) => {
      const matchesStatus =
        statusFilter === "ALL" || sub.status === statusFilter;
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !q ||
        sub.buyerName.toLowerCase().includes(q) ||
        sub.orderId.toLowerCase().includes(q) ||
        sub.referenceNumber.toLowerCase().includes(q) ||
        sub.submissionCode.toLowerCase().includes(q);
      return matchesStatus && matchesSearch;
    });

    const linkRows =
      links.length > 0
        ? links
            .map((link) => {
              const linkedOrder = orders.find((o) => o.id === link.orderId);
              const statusInfo = formatLinkDisplayStatus(
                link,
                submissions,
                linkedOrder
              );
              const orderRem = linkedOrder
                ? computeRemainingBalance(
                    linkedOrder.totalAmount,
                    linkedOrder.amountPaid
                  )
                : 0;
              const isLinkActive =
                !statusInfo.isConfirmed &&
                link.status === "Active" &&
                !isPaymentLinkExpired(link);
              const isLinkBusy = inFlightLinkId === link.id;
              const url = paymentAdapter.buildVerificationUrl(link.token);
              return `<tr>
                <td>
                  <strong>Order #${escapeHtml(link.orderId)}</strong> &mdash; ${escapeHtml(link.buyerName)}
                  <div style="font-size:0.72rem;color:var(--text-muted);word-break:break-all;">${escapeHtml(url)}</div>
                </td>
                <td>
                  <strong>${formatPeso(link.expectedAmount, true)}</strong>
                  ${
                    linkedOrder
                      ? `<div style="font-size:0.71rem;color:${
                          orderRem <= 0 ? "var(--green-text)" : "var(--text-muted)"
                        };">${
                          orderRem <= 0
                            ? "Order PAID"
                            : `Balance: ${formatPeso(orderRem, true)}`
                        }</div>`
                      : ""
                  }
                </td>
                <td>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;">
                    <span class="status-pill ${statusInfo.pillCls}">${statusInfo.label}</span>
                    ${
                      statusInfo.secondaryLabel
                        ? `<span class="status-pill status-available">${statusInfo.secondaryLabel}</span>`
                        : ""
                    }
                  </div>
                </td>
                <td>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    <button type="button" class="btn btn-red btn-sm" data-copy-link-token="${
                      link.token
                    }">Copy Link</button>
                    <a href="${url}" target="_blank" rel="noopener noreferrer" class="btn btn-light btn-sm" style="text-decoration:none;">Open &#8599;</a>
                    ${
                      isLinkActive
                        ? `<button type="button" class="btn btn-danger-outline btn-sm" data-revoke-link-id="${link.id}" ${isLinkBusy ? "disabled" : ""}>${
                            isLinkBusy ? "Revoking..." : "Revoke"
                          }</button>`
                        : !statusInfo.isConfirmed && orderRem > 0
                        ? `<button type="button" class="btn btn-light btn-sm" data-regen-order-id="${link.orderId}">Generate Payment Link</button>`
                        : ""
                    }
                  </div>
                </td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:16px;">No active custom order payment links yet. Select an order above and click <strong>Generate Payment Link</strong>.</td></tr>`;

    const subRows =
      filteredSubmissions.length > 0
        ? filteredSubmissions
            .map((sub) => {
              const linkedOrder = orders.find((o) => o.id === sub.orderId);
              const orderRem = linkedOrder
                ? computeRemainingBalance(
                    linkedOrder.totalAmount,
                    linkedOrder.amountPaid
                  )
                : 0;
              const isApproved = sub.status === "Approved";
              const isRevoked =
                sub.status === "Rejected" &&
                Boolean(sub.rejectionReason?.startsWith("Revoked by Owner:"));
              const statusCls = isApproved
                ? "status-available"
                : sub.status === "Rejected"
                ? "status-out"
                : "status-pending";
              const statusLabel = isRevoked
                ? "Revoked"
                : formatProofStatusLabel(sub.status);
              const paymentBadgeLabel = isApproved
                ? orderRem <= 0 || !linkedOrder
                  ? "PAID"
                  : "PARTIALLY PAID"
                : "";
              const isRejecting = rejectingSubmissionId === sub.id;
              const isRevokingConfirm = revokingConfirmSubmissionId === sub.id;
              const isBusy = inFlightSubmissionId === sub.id;
              const isPrivateProof = isPrivateProofStorageReference(
                sub.proofImageDataUrl
              );
              const proofImageUrl = isPrivateProof ? "" : sub.proofImageDataUrl;
              const privateProofAttrs = isPrivateProof
                ? `data-private-proof-preview-ref="${escapeHtml(
                    sub.proofImageDataUrl
                  )}"`
                : "";
              const privateProofImageAttrs = isPrivateProof
                ? `data-private-proof-image-ref="${escapeHtml(
                    sub.proofImageDataUrl
                  )}"`
                : "";

              return `<tr>
                <td>
                  <strong>${escapeHtml(sub.submissionCode)}</strong>
                  <div style="font-size:0.72rem;color:var(--text-muted);">${escapeHtml(sub.submittedAt)}</div>
                </td>
                <td>
                  <strong>Order #${escapeHtml(sub.orderId)} &mdash; ${escapeHtml(sub.buyerName)}</strong>
                  ${
                    sub.buyerNotes
                      ? `<div style="font-size:0.72rem;color:var(--text-secondary);">${escapeHtml(sub.buyerNotes)}</div>`
                      : ""
                  }
                </td>
                <td>
                  <strong>${escapeHtml(sub.paymentMethod)}</strong><br/>
                  <code>${escapeHtml(sub.referenceNumber)}</code>
                </td>
                <td><strong style="color:var(--green-text);">${formatPeso(
                  sub.amount,
                  true
                )}</strong></td>
                <td>
                  <button type="button" class="proof-inline-chip" data-preview-src="${escapeHtml(
                    proofImageUrl
                  )}" ${privateProofAttrs} data-preview-title="Payment Proof — #${escapeHtml(sub.orderId)}">
                    <img src="${escapeHtml(
                      proofImageUrl
                    )}" ${privateProofImageAttrs} alt="Proof" />
                    <span>Inspect</span>
                  </button>
                </td>
                <td>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;">
                    ${
                      paymentBadgeLabel
                        ? `<span class="status-pill status-available">${paymentBadgeLabel}</span>`
                        : ""
                    }
                    <span class="status-pill ${statusCls}">${statusLabel}</span>
                  </div>
                  ${
                    sub.rejectionReason
                      ? `<div style="font-size:0.72rem;color:var(--brand-red);margin-top:3px;">${escapeHtml(sub.rejectionReason)}</div>`
                      : ""
                  }
                </td>
                <td>
                  ${
                    sub.status === "Pending Verification"
                      ? isRejecting
                        ? `<div style="display:flex;flex-direction:column;gap:4px;min-width:190px;">
                            <input type="text" id="rejectReasonInput_${sub.id}" class="toolbar-input" placeholder="Short rejection reason..." />
                            <div style="display:flex;gap:4px;">
                              <button type="button" class="btn btn-red btn-sm" data-confirm-reject-id="${sub.id}" ${isBusy ? "disabled" : ""}>Confirm Reject</button>
                              <button type="button" class="btn btn-light btn-sm" data-cancel-reject>Cancel</button>
                            </div>
                          </div>`
                        : `<div style="display:flex;gap:5px;flex-wrap:wrap;">
                            <button type="button" class="btn btn-red btn-sm" data-approve-sub-id="${sub.id}" ${isBusy ? "disabled" : ""}>${
                            isBusy ? "Verifying..." : "Confirm Payment"
                          }</button>
                            <button type="button" class="btn btn-danger-outline btn-sm" data-start-reject-id="${sub.id}" ${isBusy ? "disabled" : ""}>Reject</button>
                          </div>`
                      : isApproved
                      ? isRevokingConfirm
                        ? `<div style="display:flex;flex-direction:column;gap:4px;min-width:195px;">
                            <input type="text" id="revokeConfirmReasonInput_${sub.id}" class="toolbar-input" placeholder="Reason to revoke confirmation..." />
                            <div style="display:flex;gap:4px;">
                              <button type="button" class="btn btn-red btn-sm" data-confirm-revoke-confirm-id="${sub.id}" ${isBusy ? "disabled" : ""}>${
                              isBusy ? "Revoking..." : "Confirm Revoke"
                            }</button>
                              <button type="button" class="btn btn-light btn-sm" data-cancel-revoke-confirm>Cancel</button>
                            </div>
                          </div>`
                        : `<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;">
                            <span style="font-size:0.73rem;color:var(--text-muted);">${escapeHtml(
                              sub.verifiedAt || "Verified"
                            )}</span>
                            <button type="button" class="btn btn-danger-outline btn-sm" data-start-revoke-confirm-id="${sub.id}" ${isBusy ? "disabled" : ""}>Revoke Confirmation</button>
                          </div>`
                      : `<span style="font-size:0.74rem;color:var(--text-muted);">${escapeHtml(
                          sub.verifiedAt || "Processed"
                        )}</span>`
                  }
                </td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:18px;">No submitted payment proofs yet.</td></tr>`;

    container.innerHTML = `
      <div class="kpi-strip compact-kpi-strip">
        <div class="kpi-box kpi-box-with-icon">
          ${renderPesoPaymentIcon("slate")}
          <div class="kpi-box-body">
            <span class="kpi-label">Awaiting Payment</span>
            <strong class="kpi-val">${awaitingCount}</strong>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderPesoPaymentIcon("amber")}
          <div class="kpi-box-body">
            <span class="kpi-label">Proof Submitted</span>
            <strong class="kpi-val ${submittedCount > 0 ? "kpi-amber" : ""}">${submittedCount}</strong>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderPesoPaymentIcon("green")}
          <div class="kpi-box-body">
            <span class="kpi-label">Verified</span>
            <strong class="kpi-val kpi-green">${verifiedCount}</strong>
          </div>
        </div>
        <div class="kpi-box kpi-box-with-icon">
          ${renderPesoPaymentIcon("red")}
          <div class="kpi-box-body">
            <span class="kpi-label">Rejected</span>
            <strong class="kpi-val ${rejectedCount > 0 ? "kpi-red" : ""}">${rejectedCount}</strong>
          </div>
        </div>
      </div>

      <!-- AUTOMATIC PAYMENT LINK GENERATION (NO MANUAL CONFIG PANEL) -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderPesoPaymentIcon("amber", "sm")}
            <h2>Automatic Order Payment Links</h2>
            ${renderInfoTip("Select any custom order with an unpaid balance and click Generate Payment Link. Existing active links are reused automatically to prevent duplicates.")}
          </div>
          <span class="module-tag tag-green">Auto-Balanced</span>
        </div>

        <div class="pay-link-generator-bar">
          <select id="payLinkOrderSelect" class="toolbar-input" style="flex:1;min-width:220px;" ${
            unpaidOrders.length === 0 ? "disabled" : ""
          }>${orderSelectOptions}</select>
          <button type="button" id="payGenerateLinkBtn" class="btn btn-red btn-sm" ${
            unpaidOrders.length === 0 ? "disabled" : ""
          }>Generate Payment Link</button>
        </div>

        ${
          highlightedLink && highlightedUrl
            ? `<div class="auto-link-strip">
                <div style="min-width:0;flex:1;">
                  <strong>Ready to Share &mdash; Order #${highlightedLink.orderId} (${formatPeso(
                highlightedLink.expectedAmount,
                true
              )})</strong>
                  <div class="auto-link-url">
                    <a href="${highlightedUrl}" target="_blank" rel="noopener noreferrer">${highlightedUrl}</a>
                  </div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" class="btn btn-red btn-sm" data-copy-link-token="${
                    highlightedLink.token
                  }">Copy Link</button>
                  <a href="${highlightedUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-light btn-sm" style="text-decoration:none;">Open &#8599;</a>
                </div>
              </div>`
            : ""
        }

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Order &amp; Shareable Link</th>
                <th>Amount Due</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>${linkRows}</tbody>
          </table>
        </div>
      </section>

      <!-- SUBMITTED BUYER PAYMENT PROOFS -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderPesoPaymentIcon("green", "sm")}
            <h2>Payment Proof Verification</h2>
            ${renderInfoTip("Submitting proof does not mark an order paid. Click Confirm Payment only after verifying the received funds; balances, receipts, and sales reports update automatically.")}
          </div>
          <div class="toolbar-group">
            ${renderSearchBoxHtml({
              id: "paySearchInput",
              value: searchQuery,
              placeholder: "Search order, customer, or reference...",
              extraClass: "search-box-wide",
            })}
          </div>
        </div>

        <div class="toolbar-group" style="padding-bottom:6px;">
          <button type="button" class="btn ${statusFilter === "ALL" ? "btn-red" : "btn-light"} btn-sm" data-pay-filter="ALL">All (${submissions.length})</button>
          <button type="button" class="btn ${statusFilter === "Pending Verification" ? "btn-red" : "btn-light"} btn-sm" data-pay-filter="Pending Verification">Proof Submitted (${submittedCount})</button>
          <button type="button" class="btn ${statusFilter === "Approved" ? "btn-red" : "btn-light"} btn-sm" data-pay-filter="Approved">Verified (${verifiedCount})</button>
          <button type="button" class="btn ${statusFilter === "Rejected" ? "btn-red" : "btn-light"} btn-sm" data-pay-filter="Rejected">Rejected (${rejectedCount})</button>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Txn Code &amp; Date</th>
                <th>Order / Customer</th>
                <th>Method &amp; Ref</th>
                <th>Amount</th>
                <th>Proof</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>${subRows}</tbody>
          </table>
        </div>
      </section>
      ${renderTwoStepConfirmModalHtml(submissions, orders)}
    `;
    hydratePrivateProofImages(container);
  }

  function renderTwoStepConfirmModalHtml(
    submissions: PaymentProofSubmission[],
    orders: CustomOrder[]
  ): string {
    if (!confirmModalSubId) return "";
    const sub = submissions.find((s) => s.id === confirmModalSubId);
    if (!sub) return "";
    const linkedOrder = orders.find((o) => o.id === sub.orderId);
    const currentRem = linkedOrder
      ? computeRemainingBalance(linkedOrder.totalAmount, linkedOrder.amountPaid)
      : null;
    const projectedRem =
      currentRem !== null ? Math.max(0, roundCurrency(currentRem - sub.amount)) : null;
    const isPrivateProof = isPrivateProofStorageReference(sub.proofImageDataUrl);
    const proofImageUrl = isPrivateProof ? "" : sub.proofImageDataUrl;
    const privateProofAttrs = isPrivateProof
      ? `data-private-proof-preview-ref="${escapeHtml(sub.proofImageDataUrl)}"`
      : "";
    const privateProofImageAttrs = isPrivateProof
      ? `data-private-proof-image-ref="${escapeHtml(sub.proofImageDataUrl)}"`
      : "";

    return `
      <div id="payTwoStepModalBackdrop" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="payTwoStepModalTitle">
        <div class="jm-modal-card" style="max-width:540px;">
          <div class="jm-modal-head">
            <div>
              <span class="module-tag ${confirmModalBusy ? "tag-amber" : "tag-blue"}" style="margin-bottom:4px;display:inline-flex;">
                ${confirmModalBusy ? "Step 2 of 2 • Saving to Database..." : "Step 1 of 2 • Review & Confirm Payment"}
              </span>
              <h3 id="payTwoStepModalTitle" style="margin:2px 0 0;">Confirm Payment Verification</h3>
            </div>
            <button type="button" class="preview-close-btn" id="payTwoStepCloseBtn" aria-label="Close confirmation modal" ${
              confirmModalBusy ? "disabled" : ""
            }>&times;</button>
          </div>

          <div style="display:flex;flex-direction:column;gap:12px;margin-top:8px;">
            <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;background:var(--bg-subtle);border:1px solid var(--border-color);border-radius:10px;padding:12px;">
              <div>
                <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Customer</div>
                <div style="font-size:0.88rem;font-weight:700;color:var(--text-primary);margin-top:2px;">${escapeHtml(sub.buyerName)}</div>
              </div>
              <div>
                <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Order Reference</div>
                <div style="font-size:0.88rem;font-weight:700;color:var(--text-primary);margin-top:2px;">Order #${escapeHtml(sub.orderId)} &bull; ${escapeHtml(sub.submissionCode)}</div>
              </div>
              <div>
                <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Payment Amount</div>
                <div style="font-size:1.05rem;font-weight:800;color:var(--green-text);margin-top:2px;">${formatPeso(sub.amount, true)}</div>
              </div>
              <div>
                <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Current Status</div>
                <div style="margin-top:3px;"><span class="status-pill status-pending">${escapeHtml(formatProofStatusLabel(sub.status))}</span></div>
              </div>
              <div>
                <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Method &amp; Reference #</div>
                <div style="font-size:0.84rem;font-weight:600;color:var(--text-primary);margin-top:2px;">${escapeHtml(sub.paymentMethod)} &bull; <code>${escapeHtml(sub.referenceNumber)}</code></div>
              </div>
              <div>
                <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Balance After Confirm</div>
                <div style="font-size:0.84rem;font-weight:700;color:${
                  projectedRem === 0 ? "var(--green-text)" : "var(--text-primary)"
                };margin-top:2px;">
                  ${
                    currentRem !== null && projectedRem !== null
                      ? `${formatPeso(currentRem, true)} &rarr; ${
                          projectedRem === 0 ? "PAID (₱0.00)" : formatPeso(projectedRem, true)
                        }`
                      : "Verified into Sales History"
                  }
                </div>
              </div>
            </div>

            ${
              sub.proofImageDataUrl
                ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;border:1px solid var(--border-color);border-radius:10px;padding:8px 10px;">
                    <div style="display:flex;align-items:center;gap:10px;min-width:0;">
                      <img src="${escapeHtml(proofImageUrl)}" ${privateProofImageAttrs} alt="Payment Proof" style="width:48px;height:48px;object-fit:cover;border-radius:6px;border:1px solid var(--border-color);flex-shrink:0;" />
                      <div style="min-width:0;">
                        <div style="font-size:0.8rem;font-weight:600;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(sub.proofFileName || "Payment Screenshot")}</div>
                        <div style="font-size:0.72rem;color:var(--text-muted);">Submitted ${escapeHtml(sub.submittedAt)}</div>
                      </div>
                    </div>
                    <button type="button" class="btn btn-light btn-sm" data-preview-src="${escapeHtml(
                      proofImageUrl
                    )}" ${privateProofAttrs} data-preview-title="Payment Proof — #${escapeHtml(sub.orderId)}">Inspect Proof</button>
                  </div>`
                : ""
            }

            <p style="margin:0;font-size:0.8rem;color:var(--text-secondary);line-height:1.45;">
              Confirm receipt of <strong>${formatPeso(sub.amount, true)}</strong> via <strong>${escapeHtml(sub.paymentMethod)}</strong> before crediting this order in Supabase.
            </p>

            ${
              confirmModalError
                ? `<div role="alert" style="background:rgba(220,38,38,0.08);border:1px solid rgba(220,38,38,0.45);border-left:4px solid var(--brand-red);border-radius:8px;padding:10px 12px;color:var(--brand-red);font-size:0.81rem;line-height:1.45;">
                    <strong style="display:block;margin-bottom:3px;">${
                      confirmModalErrorCode === "DUPLICATE_REFERENCE"
                        ? "Duplicate Reference Number Blocked"
                        : "Payment Confirmation Failed"
                    }</strong>
                    <span>${escapeHtml(confirmModalError)}</span>
                  </div>`
                : ""
            }

            <div class="jm-modal-actions" style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:1px solid var(--border-color);">
              <button type="button" class="btn btn-light" id="payTwoStepCancelBtn" ${
                confirmModalBusy ? "disabled" : ""
              }>Cancel</button>
              ${
                confirmModalError
                  ? `<button type="button" class="btn btn-danger-outline" id="payTwoStepSwitchRejectBtn" data-switch-reject-id="${escapeHtml(
                      sub.id
                    )}" ${confirmModalBusy ? "disabled" : ""}>Reject Proof Instead</button>`
                  : ""
              }
              <button type="button" class="btn btn-red" id="payTwoStepFinalConfirmBtn" data-final-confirm-sub-id="${escapeHtml(
                sub.id
              )}" ${confirmModalBusy ? "disabled" : ""}>
                ${
                  confirmModalBusy
                    ? "Confirming Payment..."
                    : confirmModalError
                    ? "Retry Confirmation"
                    : "Confirm & Credit Payment"
                }
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "paySearchInput") {
      searchQuery = target.value;
      render();
      restoreInputFocus("paySearchInput");
    }
  });

  container?.addEventListener("change", (e) => {
    const target = e.target as HTMLSelectElement;
    if (target.id === "payLinkOrderSelect") {
      selectedLinkOrderId = target.value;
    }
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const privateProofPreview = target.closest<HTMLElement>(
      "[data-private-proof-preview-ref]"
    );
    if (privateProofPreview) {
      const reference =
        privateProofPreview.getAttribute("data-private-proof-preview-ref") || "";
      try {
        const src = await resolvePrivateProofUrl(reference);
        ctx.openImagePreview(
          src,
          privateProofPreview.getAttribute("data-preview-title") || "Payment Proof"
        );
      } catch (err) {
        logWarn("PaymentVerification", "Could not open private payment proof.", err);
        ctx.showToast("Payment proof could not be loaded. Please try again.", "error");
      }
      return;
    }

    if (handleImagePreviewClick(target, ctx.openImagePreview, "Payment Proof")) {
      return;
    }

    if (target.closest("#payGenerateLinkBtn")) {
      const order = ctx.state.orders.find((o) => o.id === selectedLinkOrderId);
      if (!order) {
        ctx.showToast("Select an active custom order with a balance due first.");
        return;
      }
      const res = getOrGenerateOrderPaymentLink(order);
      if (!res.success || !res.link) {
        ctx.showToast(res.error || "Unable to generate payment link.");
        return;
      }
      highlightedLinkToken = res.link.token;
      ctx.refreshAll();
      const genOwnerId = getOwnerSession()?.userId;
      if (isSupabaseConfigured() && genOwnerId) {
        await flushSupabaseStateSync(genOwnerId, ctx.state);
      }
      ctx.showToast(
        res.reused
          ? `Active payment link ready for Order #${order.id} (${formatPeso(
              res.link.expectedAmount,
              true
            )}).`
          : `Payment link generated for Order #${order.id} (${formatPeso(
              res.link.expectedAmount,
              true
            )}).`
      );
      return;
    }

    const filterBtn = target.closest("[data-pay-filter]") as HTMLElement | null;
    if (filterBtn) {
      statusFilter = (filterBtn.getAttribute("data-pay-filter") ||
        "ALL") as StatusFilter;
      render();
      return;
    }

    const copyBtn = target.closest("[data-copy-link-token]") as HTMLElement | null;
    if (copyBtn) {
      const token = copyBtn.getAttribute("data-copy-link-token") || "";
      const copyOwnerId = getOwnerSession()?.userId;
      if (isSupabaseConfigured() && copyOwnerId) {
        await flushSupabaseStateSync(copyOwnerId, ctx.state);
      }
      const url = paymentAdapter.buildVerificationUrl(token);
      const ok = await copyToClipboard(url);
      ctx.showToast(ok ? "Payment link copied to clipboard." : "Could not copy.");
      return;
    }

    const revokeBtn = target.closest("[data-revoke-link-id]") as HTMLElement | null;
    if (revokeBtn) {
      const linkId = revokeBtn.getAttribute("data-revoke-link-id") || "";
      if (!linkId || inFlightLinkId === linkId) return;
      const confirmed = await ctx.confirmAction({
        title: "Revoke Payment Link",
        message: "Are you sure you want to explicitly revoke this unverified payment link?",
        confirmLabel: "Revoke",
        tone: "danger",
      });
      if (!confirmed) return;

      inFlightLinkId = linkId;
      render();
      const res = await paymentAdapter.revokeVerificationLinkAsync(
        ctx.state,
        getOwnerSession(),
        linkId
      );
      inFlightLinkId = null;
      if (!res.success) {
        render();
        ctx.showToast(res.error || "Unable to revoke link.");
        return;
      }
      ctx.refreshAll();
      ctx.showToast("Payment link explicitly revoked by owner.");
      return;
    }

    const regenBtn = target.closest("[data-regen-order-id]") as HTMLElement | null;
    if (regenBtn) {
      const orderId = regenBtn.getAttribute("data-regen-order-id") || "";
      const order = ctx.state.orders.find((o) => o.id === orderId);
      if (!order) return;

      const rem = computeRemainingBalance(order.totalAmount, order.amountPaid);
      if (rem <= 0) {
        ctx.showToast(`Order #${order.id} is already fully PAID.`);
        return;
      }

      const confirmed = await ctx.confirmAction({
        title: "Generate Payment Link",
        message: `Generate a payment link for Order #${order.id} (${
          order.clientName
        }) for the remaining balance of ${formatPeso(rem, true)}?`,
        confirmLabel: "Confirm",
      });
      if (!confirmed) return;

      const res = getOrGenerateOrderPaymentLink(order);
      if (!res.success || !res.link) {
        ctx.showToast(res.error || "Unable to generate payment link.");
        return;
      }
      highlightedLinkToken = res.link.token;
      ctx.refreshAll();
      const regenOwnerId = getOwnerSession()?.userId;
      if (isSupabaseConfigured() && regenOwnerId) {
        await flushSupabaseStateSync(regenOwnerId, ctx.state);
      }
      ctx.showToast(`Payment link generated for Order #${order.id}.`);
      return;
    }

    // Step 1: Open Two-Step Payment Confirmation Modal with full transaction review
    const approveBtn = target.closest("[data-approve-sub-id]") as HTMLElement | null;
    if (approveBtn) {
      const subId = approveBtn.getAttribute("data-approve-sub-id") || "";
      if (!subId || inFlightSubmissionId === subId || confirmModalBusy) return;

      confirmModalSubId = subId;
      confirmModalBusy = false;
      confirmModalError = null;
      confirmModalErrorCode = null;
      render();
      return;
    }

    // Two-Step Modal: Close / Cancel (disabled while DB write is in-flight)
    if (
      target.id === "payTwoStepModalBackdrop" ||
      target.closest("#payTwoStepCloseBtn") ||
      target.closest("#payTwoStepCancelBtn")
    ) {
      if (confirmModalBusy) return;
      confirmModalSubId = null;
      confirmModalError = null;
      confirmModalErrorCode = null;
      render();
      return;
    }

    // Two-Step Modal: Switch directly to inline Reject flow if duplicate/invalid proof
    const switchRejectBtn = target.closest(
      "#payTwoStepSwitchRejectBtn"
    ) as HTMLElement | null;
    if (switchRejectBtn) {
      if (confirmModalBusy) return;
      const subId = switchRejectBtn.getAttribute("data-switch-reject-id") || "";
      confirmModalSubId = null;
      confirmModalError = null;
      confirmModalErrorCode = null;
      rejectingSubmissionId = subId || null;
      render();
      const inputEl = document.getElementById(
        `rejectReasonInput_${subId}`
      ) as HTMLInputElement | null;
      if (inputEl) {
        inputEl.value = "Duplicate reference number — please resubmit new payment receipt";
        inputEl.focus();
      }
      return;
    }

    // Step 2: Execute authoritative Supabase confirmation inside modal
    const finalConfirmBtn = target.closest(
      "#payTwoStepFinalConfirmBtn"
    ) as HTMLElement | null;
    if (finalConfirmBtn) {
      const subId = finalConfirmBtn.getAttribute("data-final-confirm-sub-id") || "";
      if (!subId || confirmModalBusy || inFlightSubmissionId === subId) return;

      const sub = (ctx.state.paymentProofSubmissions || []).find(
        (s) => s.id === subId
      );
      if (!sub) {
        confirmModalError = "Payment proof record could not be found. Refresh and try again.";
        render();
        return;
      }

      confirmModalBusy = true;
      confirmModalError = null;
      confirmModalErrorCode = null;
      inFlightSubmissionId = subId;
      render();

      try {
        const res = await paymentAdapter.verifySubmissionAsync(
          ctx.state,
          getOwnerSession(),
          subId,
          "Approved"
        );

        if (!res.success) {
          confirmModalError =
            res.error || "Unable to confirm payment in Supabase database.";
          confirmModalErrorCode = res.code || null;
          ctx.showToast(confirmModalError);
          return;
        }

        // Only close modal & show success AFTER database confirms the operation
        confirmModalSubId = null;
        confirmModalError = null;
        confirmModalErrorCode = null;
        ctx.refreshAll();
        ctx.showToast(
          `Payment verified and credited (${sub.submissionCode} • ${formatPeso(
            sub.amount,
            true
          )}).`
        );
      } catch (err) {
        confirmModalError =
          err instanceof Error
            ? err.message
            : "Unexpected error while confirming payment. Previous status was preserved.";
        confirmModalErrorCode = null;
        ctx.showToast(confirmModalError);
      } finally {
        confirmModalBusy = false;
        inFlightSubmissionId = null;
        if (confirmModalSubId) {
          render();
        }
      }
      return;
    }

    const startRejBtn = target.closest(
      "[data-start-reject-id]"
    ) as HTMLElement | null;
    if (startRejBtn) {
      rejectingSubmissionId = startRejBtn.getAttribute("data-start-reject-id");
      render();
      return;
    }

    if (target.closest("[data-cancel-reject]")) {
      rejectingSubmissionId = null;
      render();
      return;
    }

    const confirmRejBtn = target.closest(
      "[data-confirm-reject-id]"
    ) as HTMLElement | null;
    if (confirmRejBtn) {
      const subId = confirmRejBtn.getAttribute("data-confirm-reject-id") || "";
      if (!subId || inFlightSubmissionId === subId) return;

      const reasonInput = document.getElementById(
        `rejectReasonInput_${subId}`
      ) as HTMLInputElement | null;
      const reason = reasonInput?.value.trim() || "";
      if (reason.length < 5) {
        ctx.showToast("Please enter a short rejection reason (min 5 characters).");
        return;
      }

      const confirmed = await ctx.confirmAction({
        title: "Reject Payment Proof",
        message: `Reject this submission with reason: "${reason}"?`,
        confirmLabel: "Confirm",
        tone: "danger",
      });
      if (!confirmed) return;

      inFlightSubmissionId = subId;
      render();
      const res = await paymentAdapter.verifySubmissionAsync(
        ctx.state,
        getOwnerSession(),
        subId,
        "Rejected",
        reason
      );
      inFlightSubmissionId = null;

      if (!res.success) {
        render();
        ctx.showToast(res.error || "Unable to reject submission.");
        return;
      }
      rejectingSubmissionId = null;
      ctx.refreshAll();
      ctx.showToast(
        "Payment proof rejected. Customer can resubmit using their link."
      );
      return;
    }

    const startRevokeConfirmBtn = target.closest(
      "[data-start-revoke-confirm-id]"
    ) as HTMLElement | null;
    if (startRevokeConfirmBtn) {
      revokingConfirmSubmissionId = startRevokeConfirmBtn.getAttribute(
        "data-start-revoke-confirm-id"
      );
      rejectingSubmissionId = null;
      render();
      return;
    }

    if (target.closest("[data-cancel-revoke-confirm]")) {
      revokingConfirmSubmissionId = null;
      render();
      return;
    }

    const confirmRevokeConfirmBtn = target.closest(
      "[data-confirm-revoke-confirm-id]"
    ) as HTMLElement | null;
    if (confirmRevokeConfirmBtn) {
      const subId =
        confirmRevokeConfirmBtn.getAttribute("data-confirm-revoke-confirm-id") ||
        "";
      if (!subId || inFlightSubmissionId === subId) return;

      const reasonInput = document.getElementById(
        `revokeConfirmReasonInput_${subId}`
      ) as HTMLInputElement | null;
      const reason = reasonInput?.value.trim() || "";
      if (reason.length < 5) {
        ctx.showToast(
          "Please enter a clear revocation reason (min 5 characters)."
        );
        return;
      }

      const confirmed = await ctx.confirmAction({
        title: "Revoke Payment Confirmation",
        message: `Are you sure you want to explicitly revoke this confirmed payment? This will reverse the credited amount on the order, remove its verified sales record, and mark the link as Revoked. Reason: "${reason}"`,
        confirmLabel: "Revoke Confirmation",
        tone: "danger",
      });
      if (!confirmed) return;

      inFlightSubmissionId = subId;
      render();
      const res = await paymentAdapter.revokeConfirmationAsync(
        ctx.state,
        getOwnerSession(),
        subId,
        reason
      );
      inFlightSubmissionId = null;

      if (!res.success) {
        render();
        ctx.showToast(res.error || "Unable to revoke payment confirmation.");
        return;
      }
      revokingConfirmSubmissionId = null;
      ctx.refreshAll();
      ctx.showToast(
        "Payment confirmation revoked by owner. Order balance, link, and sales records synchronized."
      );
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && confirmModalSubId && !confirmModalBusy) {
      confirmModalSubId = null;
      confirmModalError = null;
      confirmModalErrorCode = null;
      render();
    }
  });

  return { render };
}
