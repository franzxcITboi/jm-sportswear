// ============================================================================
// JM MAKER SPORTSWEAR — DIRECT BUYER PAYMENT VERIFICATION PAGE CONTROLLER
// Token-gated page requiring NO buyer login or account. Resolves the unique
// ?token=... link created by the Owner/Manager, lets the buyer submit a
// payment receipt screenshot and reference number, and displays live status.
// ============================================================================

import { STORAGE_KEY } from "../config/constants";
import { paymentAdapter } from "../services/paymentAdapter";
import {
  normalizeReferenceNumber,
  validateProofImageFile,
} from "../services/paymentValidation";
import { uploadImageToSupabaseStorage } from "../services/storageService";
import type {
  PaymentProofSubmission,
  PaymentVerificationLink,
} from "../types/system.types";
import { escapeHtml, sanitizeHttpUrl } from "../utils/dom";
import { formatPeso } from "../utils/formatters";
import { logError } from "../utils/logger";

let activeToken = "";
let stagedImageDataUrl = "";
let stagedImagePreviewUrl = "";
let stagedFileName = "";
let stagedMimeType = "";
let stagedFileSizeBytes = 0;

function showFormError(message: string): void {
  const el = document.getElementById("formErrorBanner");
  if (!el) return;
  el.textContent = message;
  el.hidden = !message;
}

function updateReferenceNumberState(input: HTMLInputElement): void {
  const isValid = normalizeReferenceNumber(input.value).length >= 4;
  input.classList.toggle("input-valid", isValid);
  input.classList.toggle("input-error", input.value.trim().length > 0 && !isValid);
  input.setAttribute("aria-invalid", String(input.value.trim().length > 0 && !isValid));
}

function clearStagedScreenshot(): void {
  stagedImageDataUrl = "";
  stagedImagePreviewUrl = "";
  stagedFileName = "";
  stagedMimeType = "";
  stagedFileSizeBytes = 0;

  const input = document.getElementById(
    "proofFileInput"
  ) as HTMLInputElement | null;
  if (input) input.value = "";

  const emptyEl = document.getElementById("uploadEmptyState");
  const previewEl = document.getElementById("uploadPreviewState");
  if (emptyEl) emptyEl.hidden = false;
  if (previewEl) previewEl.hidden = true;
}

function openLightbox(src: string): void {
  const modal = document.getElementById("proofLightboxModal");
  const img = document.getElementById("lightboxImg") as HTMLImageElement | null;
  if (!modal || !img || !src) return;
  img.src = src;
  modal.hidden = false;
}

function closeLightbox(): void {
  const modal = document.getElementById("proofLightboxModal");
  if (modal) modal.hidden = true;
}

function showInvalidState(title: string, message: string): void {
  const invalidEl = document.getElementById("linkInvalidState");
  const formState = document.getElementById("paymentFormState");
  const confirmState = document.getElementById("submissionConfirmedState");
  const titleEl = document.getElementById("linkInvalidTitle");
  const msgEl = document.getElementById("linkInvalidMessage");

  if (formState) formState.hidden = true;
  if (confirmState) confirmState.hidden = true;
  if (invalidEl) invalidEl.hidden = false;
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
}

function showConfirmationState(
  link: PaymentVerificationLink,
  submission: PaymentProofSubmission
): void {
  const invalidEl = document.getElementById("linkInvalidState");
  const formState = document.getElementById("paymentFormState");
  const confirmState = document.getElementById("submissionConfirmedState");
  const headingEl = document.getElementById("confirmHeading");
  const messageEl = document.getElementById("confirmMessage");
  const detailsEl = document.getElementById("confirmDetailsCard");

  if (invalidEl) invalidEl.hidden = true;
  if (formState) formState.hidden = true;
  if (confirmState) confirmState.hidden = false;

  const isApproved = submission.status === "Approved";
  if (headingEl) {
    headingEl.textContent = isApproved
      ? "Payment Verified & Marked PAID"
      : "Payment Proof Submitted";
  }
  if (messageEl) {
    messageEl.textContent = isApproved
      ? "Your payment has been confirmed as PAID and VERIFIED by JM Maker Sportswear. Thank you!"
      : "Your payment proof has been successfully submitted. Please wait for the owner to verify your transaction.";
  }

  if (detailsEl) {
    detailsEl.innerHTML = `
      <div class="confirm-row">
        <span>Transaction</span>
        <strong>${escapeHtml(link.orderLabel)}</strong>
      </div>
      <div class="confirm-row">
        <span>Reference Number</span>
        <strong><code>${escapeHtml(submission.referenceNumber)}</code></strong>
      </div>
      <div class="confirm-row">
        <span>Amount</span>
        <strong>${formatPeso(submission.amount, true)}</strong>
      </div>
      ${
        isApproved
          ? `<div class="confirm-row">
              <span>Payment Status</span>
              <span class="status-pill status-approved">PAID</span>
            </div>`
          : ""
      }
      <div class="confirm-row">
        <span>Verification Status</span>
        <span class="status-pill ${
          isApproved ? "status-approved" : "status-pending"
        }">${isApproved ? "VERIFIED" : escapeHtml(submission.status)}</span>
      </div>
      <div class="confirm-row">
        <span>Submitted</span>
        <strong>${escapeHtml(submission.submittedAt)}</strong>
      </div>
    `;
  }
}

async function renderTokenPage(): Promise<void> {
  try {
    const params = new URLSearchParams(window.location.search);
    activeToken = (params.get("token") || "").trim();

    const resolved = await paymentAdapter.resolveVerificationLinkAsync(activeToken);

    if (!resolved.valid || !resolved.link) {
      const titleMap: Record<string, string> = {
        missing: "Direct Verification Link Required",
        not_found: "Invalid Verification Link",
        revoked: "Link Revoked by Owner",
        expired: "Verification Link Expired",
      };
      showInvalidState(
        titleMap[resolved.reason || "missing"] || "Verification Link Unavailable",
        resolved.message ||
          "Please contact JM Maker Sportswear to request a direct payment verification link."
      );
      return;
    }

    const { link, latestSubmission } = resolved;

    // Show confirmation view if a Pending Verification or Approved proof already exists,
    // or if the link itself was verified/settled directly by the owner.
    if (
      latestSubmission &&
      (latestSubmission.status === "Pending Verification" ||
        latestSubmission.status === "Approved")
    ) {
      showConfirmationState(link, latestSubmission);
      return;
    }

    if (link.status === "Verified") {
      showConfirmationState(link, {
        id: link.id,
        submissionCode: `VER-${link.orderId}`,
        linkToken: link.token,
        orderId: link.orderId,
        orderLabel: link.orderLabel,
        buyerName: link.buyerName,
        buyerEmail: "",
        paymentMethod: "GCash",
        referenceNumber: "Verified by Owner",
        amount: link.expectedAmount,
        paymentDate: "",
        proofImageDataUrl: "",
        proofFileName: "",
        proofMimeType: "",
        proofFileSizeBytes: 0,
        buyerNotes: "",
        status: "Approved",
        submittedAt: link.createdAt,
      });
      return;
    }

    // Show direct payment proof submission form
    const invalidEl = document.getElementById("linkInvalidState");
    const formState = document.getElementById("paymentFormState");
    const confirmState = document.getElementById("submissionConfirmedState");
    if (invalidEl) invalidEl.hidden = true;
    if (confirmState) confirmState.hidden = true;
    if (formState) formState.hidden = false;

    const stripEl = document.getElementById("transactionContextStrip");
    if (stripEl) {
      const safePayLink = sanitizeHttpUrl(resolved.storePaymentLink);
      const payLinkHtml = safePayLink
        ? `<div style="flex-basis:100%;margin-top:8px;padding-top:8px;border-top:1px dashed #e5e7eb;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
            <div style="min-width:0;">
              <span style="font-size:0.74rem;color:#6b7280;display:block;">${escapeHtml(
                resolved.storePaymentLinkLabel || "Send Payment Here"
              )}:</span>
              <a href="${escapeHtml(
                safePayLink
              )}" target="_blank" rel="noopener noreferrer" style="font-size:0.8rem;font-weight:700;color:#c62828;word-break:break-all;">${escapeHtml(
            safePayLink
          )}</a>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <a href="${escapeHtml(
                safePayLink
              )}" target="_blank" rel="noopener noreferrer" class="btn-outline btn-sm" style="text-decoration:none;">Open Payment Link &#8599;</a>
              <button type="button" id="buyerCopyStorePayLinkBtn" data-store-pay-link="${escapeHtml(
                safePayLink
              )}" class="btn-outline btn-sm">Copy Link</button>
            </div>
          </div>`
        : "";

      stripEl.innerHTML = `
        <div>
          <span>Transaction:</span><br />
          <strong>${escapeHtml(link.orderLabel)}</strong>
        </div>
        <div style="text-align:right;">
          <span>Amount Due:</span><br />
          <span class="tx-amount">${formatPeso(link.expectedAmount, true)}</span>
        </div>
        ${payLinkHtml}
      `;

      const copyStoreLinkBtn = document.getElementById("buyerCopyStorePayLinkBtn");
      copyStoreLinkBtn?.addEventListener("click", async () => {
        const url = copyStoreLinkBtn.getAttribute("data-store-pay-link") || "";
        if (!url) return;
        try {
          await navigator.clipboard.writeText(url);
          copyStoreLinkBtn.textContent = "Copied!";
          setTimeout(() => {
            copyStoreLinkBtn.textContent = "Copy Link";
          }, 2000);
        } catch {
          copyStoreLinkBtn.textContent = "Copy manually";
        }
      });
    }

    // Show owner's rejection feedback when buyer needs to re-upload proof
    const rejectBanner = document.getElementById("rejectionNoticeBanner");
    if (rejectBanner) {
      if (latestSubmission && latestSubmission.status === "Rejected") {
        rejectBanner.innerHTML = `
          <strong>Previous submission was rejected:</strong> ${escapeHtml(
            latestSubmission.rejectionReason ||
              "Please upload a clearer receipt and double-check your reference number."
          )}
        `;
        rejectBanner.hidden = false;
      } else {
        rejectBanner.hidden = true;
      }
    }
  } catch (err) {
    logError("BuyerVerification", "Failed to resolve payment verification link.", err);
    showInvalidState(
      "Unable to Load Verification Link",
      "We could not verify this payment link right now. Please check your internet connection and refresh the page."
    );
  }
}

function initDirectVerificationPage(): void {
  const referenceInput = document.getElementById(
    "referenceNumberInput"
  ) as HTMLInputElement | null;
  referenceInput?.addEventListener("input", () =>
    updateReferenceNumberState(referenceInput)
  );

  const fileInput = document.getElementById(
    "proofFileInput"
  ) as HTMLInputElement | null;

  document
    .getElementById("chooseProofBtn")
    ?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      fileInput?.click();
    });
  document
    .getElementById("uploadEmptyState")
    ?.addEventListener("click", () => fileInput?.click());
  document
    .getElementById("replaceProofBtn")
    ?.addEventListener("click", () => fileInput?.click());
  document
    .getElementById("removeProofBtn")
    ?.addEventListener("click", clearStagedScreenshot);

  fileInput?.addEventListener("change", async () => {
    showFormError("");
    const file = fileInput.files?.[0];
    if (!file) return;

    const check = validateProofImageFile(file);
    if (!check.valid) {
      fileInput.value = "";
      showFormError(check.error || "Please select a valid image screenshot.");
      return;
    }

    const chooseBtn = document.getElementById(
      "chooseProofBtn"
    ) as HTMLButtonElement | null;
    if (chooseBtn) {
      chooseBtn.disabled = true;
      chooseBtn.textContent = "Uploading...";
    }

    try {
      const upRes = await uploadImageToSupabaseStorage({
        file,
        folder: "proofs",
        maxDimension: 1080,
        quality: 0.84,
      });
      if (!upRes.success || !upRes.url) {
        fileInput.value = "";
        showFormError(
          upRes.error || "Could not upload screenshot. Please try another JPG, PNG, or WEBP."
        );
        return;
      }

      stagedImageDataUrl = upRes.url;
      stagedImagePreviewUrl = upRes.previewUrl || upRes.url;
      stagedFileName = file.name;
      stagedMimeType =
        file.type === "image/png"
          ? "image/png"
          : file.type === "image/webp"
          ? "image/webp"
          : "image/jpeg";
      stagedFileSizeBytes = file.size;

      const previewImg = document.getElementById(
        "proofPreviewImg"
      ) as HTMLImageElement | null;
      const nameEl = document.getElementById("proofFileName");
      const sizeEl = document.getElementById("proofFileSize");
      const emptyEl = document.getElementById("uploadEmptyState");
      const previewEl = document.getElementById("uploadPreviewState");

      if (previewImg) previewImg.src = stagedImagePreviewUrl;
      if (nameEl) nameEl.textContent = file.name;
      if (sizeEl) {
        sizeEl.textContent = `${Math.max(1, Math.round(file.size / 1024))} KB • ${
          upRes.persistedInStorage ? "Uploaded & ready" : "Ready for local submission"
        }`;
      }
      if (emptyEl) emptyEl.hidden = true;
      if (previewEl) previewEl.hidden = false;
    } catch (err) {
      logError("BuyerVerification", "Failed to process receipt screenshot.", err);
      showFormError("Could not process screenshot. Please try another image.");
    } finally {
      if (chooseBtn) {
        chooseBtn.disabled = false;
        chooseBtn.textContent = "Choose Image";
      }
    }
  });

  document
    .getElementById("proofPreviewImg")
    ?.addEventListener("click", () => openLightbox(stagedImagePreviewUrl));
  document
    .getElementById("closeLightboxBtn")
    ?.addEventListener("click", closeLightbox);
  document
    .getElementById("proofLightboxModal")
    ?.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).id === "proofLightboxModal") {
        closeLightbox();
      }
    });

  document
    .getElementById("paymentVerificationForm")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      showFormError("");

      const refInput = document.getElementById(
        "referenceNumberInput"
      ) as HTMLInputElement;
      const notesInput = document.getElementById(
        "additionalNotesInput"
      ) as HTMLTextAreaElement;
      const submitBtn = document.getElementById(
        "submitProofBtn"
      ) as HTMLButtonElement | null;

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Submitting Payment Proof...";
      }

      try {
        const result = await paymentAdapter.submitTokenizedProofAsync({
          token: activeToken,
          referenceNumber: refInput.value,
          buyerNotes: notesInput.value,
          proofImageDataUrl: stagedImageDataUrl,
          proofFileName: stagedFileName,
          proofMimeType: stagedMimeType,
          proofFileSizeBytes: stagedFileSizeBytes,
        });

        if (!result.success || !result.data) {
          showFormError(result.error || "Unable to submit payment proof.");
          return;
        }

        clearStagedScreenshot();
        refInput.value = "";
        updateReferenceNumberState(refInput);
        notesInput.value = "";

        const resolved = await paymentAdapter.resolveVerificationLinkAsync(
          activeToken
        );
        if (resolved.link) {
          showConfirmationState(resolved.link, result.data);
        } else {
          await renderTokenPage();
        }
      } catch (err) {
        logError("BuyerVerification", "Failed to submit payment proof.", err);
        showFormError(
          "An unexpected network error occurred while submitting your payment proof. Please try again."
        );
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Submit Payment Proof";
        }
      }
    });

  // Live update if the Owner/Manager approves, rejects, or revokes in another tab
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY) {
      void renderTokenPage();
    }
  });

  void renderTokenPage();
}

initDirectVerificationPage();
