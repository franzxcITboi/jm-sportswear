// ============================================================================
// JM MAKER SPORTSWEAR — STEP-BY-STEP ORDER FULFILLMENT DIAGRAM VIEW
// Master Overhaul (Part 7):
//   - Square/rectangular step panels arranged in logical order connected by
//     directional arrows (→ on desktop, ↓ on mobile) matching the diagram
//   - Clear per-step statuses: Pending, In Progress, Completed
//   - Dynamic overall fulfillment completion percentage & progress bar
//   - Never counts cancelled or skipped steps as completed
//   - Clickable step panels & prominent "Edit Steps" action for owner corrections
// ============================================================================

import { getOrderChecklist } from "../../store/systemStore";
import type { CustomOrder, WorkflowStage } from "../../types/system.types";
import {
  computeOrderPaymentStatus,
  computeRemainingBalance,
  getOrderFinancialSummary,
} from "../../utils/calculations";
import { escapeHtml } from "../../utils/dom";
import {
  formatPeso,
  formatSizeSummary,
  formatStageEcommerce,
} from "../../utils/formatters";
import { renderInfoTip } from "../../utils/infoTip";

export type FulfillmentStepState = "Pending" | "In Progress" | "Completed";

const STEP_META: Array<{
  stepNum: number;
  stage: WorkflowStage;
  title: string;
}> = [
  { stepNum: 1, stage: "Order Received", title: "Order Received" },
  { stepNum: 2, stage: "Production", title: "Production" },
  { stepNum: 3, stage: "Quality Inspection", title: "Quality Inspection" },
  { stepNum: 4, stage: "Ready for Release", title: "Ready for Release" },
];

export function getStepIndex(stage: WorkflowStage): number {
  if (stage === "Order Received") return 1;
  if (stage === "Production") return 2;
  if (stage === "Quality Inspection") return 3;
  if (stage === "Ready for Release") return 4;
  if (stage === "Released") return 5;
  return 0; // Cancelled
}

/**
 * Dynamically calculates completed steps and completion percentage (0%–100%).
 * Cancelled orders always evaluate to 0 completed steps (0%).
 */
export function computeFulfillmentProgress(order: CustomOrder): {
  completedSteps: number;
  totalSteps: number;
  percent: number;
  stepStates: FulfillmentStepState[];
} {
  const totalSteps = STEP_META.length;
  if (order.stage === "Cancelled") {
    return {
      completedSteps: 0,
      totalSteps,
      percent: 0,
      stepStates: STEP_META.map(() => "Pending"),
    };
  }

  const currentIdx = getStepIndex(order.stage);
  const stepStates: FulfillmentStepState[] = STEP_META.map((step) => {
    if (currentIdx > step.stepNum) return "Completed";
    if (currentIdx === step.stepNum) return "In Progress";
    return "Pending";
  });

  const completedSteps = stepStates.filter((s) => s === "Completed").length;
  const percent = Math.round((completedSteps / totalSteps) * 100);
  return { completedSteps, totalSteps, percent, stepStates };
}

export function renderActiveFulfillmentWorkspace(
  order: CustomOrder,
  inlineErrorMsg: string,
  historyPanelHtml = ""
): string {
  const chk = getOrderChecklist(order);
  const progress = computeFulfillmentProgress(order);
  const fin = getOrderFinancialSummary(order);
  const balance = fin.remainingBalance;
  const isPaid = fin.isFullyPaid;
  const isPartiallyPaid = fin.isPartiallyPaid;
  const payBadgeCls = isPaid
    ? "tag-green"
    : isPartiallyPaid
    ? "tag-blue"
    : "tag-amber";
  const payBadgeText = isPaid
    ? "PAID"
    : isPartiallyPaid
    ? `PARTIALLY PAID • TO PAY ${formatPeso(balance, true)}`
    : `TO PAY ${formatPeso(balance, true)}`;

  const flowDiagramHtml = STEP_META.map((step, idx) => {
    const stepStatus = progress.stepStates[idx];
    const cls =
      stepStatus === "Completed"
        ? "is-completed"
        : stepStatus === "In Progress"
        ? "is-in-progress"
        : "is-pending";
    const arrowHtml =
      idx < STEP_META.length - 1
        ? `<div class="fulfill-flow-arrow ${
            stepStatus === "Completed" ? "is-done-arrow" : ""
          }" aria-hidden="true">
            <svg viewBox="0 0 36 20" width="32" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="2" y1="10" x2="30" y2="10"></line>
              <polyline points="23 4 31 10 23 16"></polyline>
            </svg>
          </div>`
        : "";

    return `
      <button
        type="button"
        class="fulfill-square-card ${cls}"
        data-wf-edit-step="${step.stage}"
        title="Click to edit ${step.title}"
      >
        <div class="fulfill-square-top">
          <span class="fulfill-square-num">${
            stepStatus === "Completed" ? "&#10003;" : step.stepNum
          }</span>
          <span class="fulfill-square-pill">${stepStatus}</span>
        </div>
        <div class="fulfill-square-body">
          <span class="fulfill-square-kicker">Step ${step.stepNum}</span>
          <strong class="fulfill-square-title">${step.title}</strong>
        </div>
      </button>
      ${arrowHtml}
    `;
  }).join("");

  let taskBodyHtml = "";
  if (order.stage === "Cancelled") {
    taskBodyHtml = `
      <div class="fulfill-task-card">
        <div class="fulfill-task-head">
          <div>
            <span class="fulfill-step-eyebrow">CANCELLED</span>
            <h3>Order #${order.id} Cancelled</h3>
          </div>
          <button type="button" id="wfRestoreOrderBtn" class="btn btn-red btn-sm">Restore Order</button>
        </div>
      </div>
    `;
  } else if (order.stage === "Released") {
    taskBodyHtml = `
      <div class="fulfill-task-card fulfill-done-card">
        <div class="fulfill-task-head">
          <div>
            <span class="fulfill-step-eyebrow" style="color:var(--green-text);">FULFILLMENT COMPLETED (100%)</span>
            <h3>Order #${order.id} Released</h3>
          </div>
          <span class="status-pill status-available">PAID &bull; Released ${
            order.fulfilledAt || ""
          }</span>
        </div>
      </div>
    `;
  } else if (order.stage === "Order Received") {
    taskBodyHtml = `
      <div class="fulfill-task-card">
        <div class="fulfill-task-head">
          <div>
            <span class="fulfill-step-eyebrow">STEP 1 OF 4 &bull; IN PROGRESS</span>
            <h3>Review Order Specifications</h3>
          </div>
          <button type="button" id="wfEditOrderDetailsBtn" class="btn btn-light btn-sm">Edit Specs</button>
        </div>
        <div class="fulfill-review-grid">
          <div class="fulfill-review-box">
            <span class="fulfill-box-label">Customer</span>
            <strong>${escapeHtml(order.clientName)}</strong>
            <small>${escapeHtml(order.clientContact || "No contact")}</small>
          </div>
          <div class="fulfill-review-box">
            <span class="fulfill-box-label">Package &amp; Sizes</span>
            <strong>${escapeHtml(order.sublimationType)} (${order.totalQty} pcs)</strong>
            <small>${formatSizeSummary(order.sizes)}</small>
          </div>
          <div class="fulfill-review-box">
            <span class="fulfill-box-label">Color &amp; Specs</span>
            <strong>${escapeHtml(order.colorway)} &bull; ${escapeHtml(order.printingOption)}</strong>
            <small>${escapeHtml(order.designDetails || order.orderNotes || "Standard specs")}</small>
          </div>
          <div class="fulfill-review-box">
            <span class="fulfill-box-label">Payment Status</span>
            <strong style="color:${isPaid ? "var(--green-text)" : "var(--brand-red)"};">${
      isPaid
        ? `PAID (${formatPeso(order.totalAmount, true)})`
        : isPartiallyPaid
        ? `PARTIALLY PAID — TO PAY ${formatPeso(balance, true)}`
        : `TO PAY (${formatPeso(balance, true)})`
    }</strong>
            ${
              order.jerseyTemplateImage
                ? `<button type="button" class="proof-inline-chip" style="margin-top:4px;" data-preview-src="${escapeHtml(order.jerseyTemplateImage)}" data-preview-title="Template #${escapeHtml(order.id)}"><span>View Template</span></button>`
                : ""
            }
          </div>
        </div>
        <div class="fulfill-task-actions">
          <button type="button" id="wfStep1ConfirmBtn" class="btn btn-red">
            &#10003; Complete Step 1 &amp; Start Production &rarr;
          </button>
        </div>
      </div>
    `;
  } else if (order.stage === "Production") {
    taskBodyHtml = `
      <div class="fulfill-task-card">
        <div class="fulfill-task-head">
          <div>
            <span class="fulfill-step-eyebrow">STEP 2 OF 4 &bull; IN PROGRESS</span>
            <h3>Production</h3>
          </div>
        </div>
        <div class="fulfill-checklist">
          <label class="fulfill-check-row ${chk.designPrepared ? "is-checked" : ""}">
            <input type="checkbox" data-check-field="designPrepared" ${chk.designPrepared ? "checked" : ""} />
            <div><strong>Design &amp; layout prepared</strong></div>
          </label>
          <label class="fulfill-check-row ${chk.itemsProduced ? "is-checked" : ""}">
            <input type="checkbox" data-check-field="itemsProduced" ${chk.itemsProduced ? "checked" : ""} />
            <div><strong>Items printed &amp; sewn (${order.totalQty} pcs)</strong></div>
          </label>
        </div>
        <div class="fulfill-task-actions">
          <button type="button" id="wfStep2DoneBtn" class="btn btn-red">
            &#10003; Complete Step 2 &rarr; Quality Inspection
          </button>
        </div>
      </div>
    `;
  } else if (order.stage === "Quality Inspection") {
    taskBodyHtml = `
      <div class="fulfill-task-card">
        <div class="fulfill-task-head">
          <div>
            <span class="fulfill-step-eyebrow">STEP 3 OF 4 &bull; IN PROGRESS</span>
            <h3>Quality Inspection</h3>
          </div>
        </div>
        <div class="fulfill-checklist">
          <label class="fulfill-check-row ${chk.quantitiesVerified ? "is-checked" : ""}">
            <input type="checkbox" data-check-field="quantitiesVerified" ${chk.quantitiesVerified ? "checked" : ""} />
            <div><strong>Size counts verified (${formatSizeSummary(order.sizes)})</strong></div>
          </label>
          <label class="fulfill-check-row ${chk.qualityChecked ? "is-checked" : ""}">
            <input type="checkbox" data-check-field="qualityChecked" ${chk.qualityChecked ? "checked" : ""} />
            <div><strong>Print, stitching &amp; colorway inspected</strong></div>
          </label>
        </div>
        <div class="fulfill-task-actions">
          <button type="button" id="wfStep3DoneBtn" class="btn btn-red">
            &#10003; Complete Step 3 &rarr; Ready for Release
          </button>
        </div>
      </div>
    `;
  } else {
    taskBodyHtml = `
      <div class="fulfill-task-card">
        <div class="fulfill-task-head">
          <div>
            <span class="fulfill-step-eyebrow">STEP 4 OF 4 &bull; IN PROGRESS</span>
            <h3>Ready for Release</h3>
          </div>
          <span class="status-pill ${isPaid ? "status-available" : "status-pending"}">${
      isPaid ? "PAID" : `TO PAY ${formatPeso(balance, true)}`
    }</span>
        </div>
        <div class="fulfill-task-actions" style="justify-content:space-between;">
          ${
            !isPaid
              ? `<button type="button" id="wfGoPaymentProofsBtn" class="btn btn-light btn-sm">Verify Payment &rarr;</button>`
              : `<span></span>`
          }
          <button type="button" id="wfConfirmReleaseBtn" class="btn btn-red">
            &#10003; Complete &amp; Release Order
          </button>
        </div>
      </div>
    `;
  }

  return `
    <section class="module-card">
      <div class="module-top">
        <div class="title-with-tip">
          <h2>Order #${escapeHtml(order.id)} &mdash; ${escapeHtml(order.clientName)}</h2>
          ${
            order.teamName
              ? `<span class="module-tag tag-blue">${escapeHtml(order.teamName)}</span>`
              : ""
          }
          ${renderInfoTip("Track step-by-step fulfillment progress. Click any step box or Edit Steps to correct a status or note.")}
        </div>
        <div class="toolbar-group">
          <span class="module-tag ${payBadgeCls}" title="Connected live payment status (independent of fulfillment progress)">${payBadgeText}</span>
          <span class="module-tag ${
            progress.percent === 100
              ? "tag-green"
              : order.stage === "Cancelled"
              ? "tag-red"
              : "tag-blue"
          }">${formatStageEcommerce(order.stage)}</span>
          <button type="button" id="wfEditFulfillmentBtn" class="btn btn-light btn-sm">
            &#9998; Edit Steps
          </button>
        </div>
      </div>

      <!-- OVERALL FULFILLMENT PROGRESS BAR -->
      <div class="fulfill-progress-strip">
        <div class="fulfill-progress-meta">
          <span>Fulfillment Progress (${progress.completedSteps} of ${progress.totalSteps} steps completed)</span>
          <strong class="fulfill-progress-pct">${progress.percent}%</strong>
        </div>
        <div class="fulfill-progress-track" role="progressbar" aria-valuenow="${progress.percent}" aria-valuemin="0" aria-valuemax="100">
          <div class="fulfill-progress-fill ${
            progress.percent === 100 ? "is-complete" : ""
          }" style="width:${progress.percent}%;"></div>
        </div>
      </div>

      <!-- STEP-BY-STEP CONNECTED SQUARE FLOWCHART -->
      <div class="fulfill-flow-diagram">${flowDiagramHtml}</div>

      ${
        inlineErrorMsg
          ? `<div class="fulfill-alert fulfill-alert-error" role="alert">${escapeHtml(inlineErrorMsg)}</div>`
          : ""
      }

      ${taskBodyHtml}
      ${historyPanelHtml}
    </section>
  `;
}
