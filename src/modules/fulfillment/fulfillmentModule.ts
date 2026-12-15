// ============================================================================
// JM MAKER SPORTSWEAR — ORDER FULFILLMENT MODULE (EDITABLE STEPS)
// Overhauled per adviser feedback:
//   - Editable Order Fulfillment Steps modal allowing the owner to correct
//     stage, checklist flags, and order notes whenever errors occur
//   - Transparent per-order Fulfillment Modification History log
//   - Confirmation pop-ups on every stage change, edit, cancel, or restore
//   - Compact spacing and ⓘ info tooltips
// ============================================================================

import { getOwnerSession } from "../../services/authService";
import {
  appendAuditLog,
  getOrderChecklist,
  getSelectedOrder,
  pushNotification,
  syncCustomOrderInventory,
} from "../../store/systemStore";
import type { FulfillmentEditLog, WorkflowStage } from "../../types/system.types";
import { getOrderFinancialSummary } from "../../utils/calculations";
import {
  escapeHtml,
  handleImagePreviewClick,
  restoreInputFocus,
} from "../../utils/dom";
import {
  formatLogbookDateNow,
  formatPeso,
  formatSizeSummary,
  formatStageEcommerce,
} from "../../utils/formatters";
import { renderJerseyOrderIcon, renderSearchBoxHtml } from "../../utils/icons";
import { renderInfoTip } from "../../utils/infoTip";
import type { ModuleContext } from "../moduleTypes";
import { renderActiveFulfillmentWorkspace } from "./fulfillmentStepsView";

type FulfillmentFilter =
  | "ALL"
  | "Order Received"
  | "Production"
  | "Quality Inspection"
  | "Ready for Release"
  | "Released"
  | "Cancelled";

const ALL_STAGES: WorkflowStage[] = [
  "Order Received",
  "Production",
  "Quality Inspection",
  "Ready for Release",
  "Released",
  "Cancelled",
];

export function initWorkflowModule(ctx: ModuleContext): { render: () => void } {
  const container = document.getElementById("workflowPageContent");
  let statusFilter: FulfillmentFilter = "ALL";
  let searchQuery = "";
  let inlineErrorMsg = "";
  let editModalOpen = false;

  function render(): void {
    if (!container) return;
    const orders = ctx.state.orders || [];
    const order = getSelectedOrder(ctx.state);

    if (!order || orders.length === 0) {
      container.innerHTML = `
        <section class="module-card">
          <div class="module-top">
            <div class="title-with-tip">
              <h2>Order Fulfillment</h2>
              ${renderInfoTip("Track and edit custom jersey progress across Order Received, Production, Quality Inspection, and Ready for Release.")}
            </div>
            <span class="module-tag tag-blue">0 Orders</span>
          </div>
          <div class="empty-state-panel">
            <p class="empty-state-title">No orders to fulfill yet</p>
            <button type="button" id="wfCreateFirstOrderBtn" class="btn btn-red btn-sm">
              + Create Custom Order &rarr;
            </button>
          </div>
        </section>
      `;
      return;
    }

    const filteredOrders = orders.filter((o) => {
      const matchesStatus = statusFilter === "ALL" || o.stage === statusFilter;
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !q ||
        o.id.toLowerCase().includes(q) ||
        o.clientName.toLowerCase().includes(q) ||
        o.sublimationType.toLowerCase().includes(q);
      return matchesStatus && matchesSearch;
    });

    const queueRows =
      filteredOrders.length > 0
        ? filteredOrders
            .map((o) => {
              const isSelected = o.id === order.id;
              const fin = getOrderFinancialSummary(o);
              const isPaid = fin.isFullyPaid;
              const bal = fin.remainingBalance;
              const stageCls =
                o.stage === "Released"
                  ? "status-available"
                  : o.stage === "Cancelled"
                  ? "status-out"
                  : "status-pending";
              return `<tr class="${isSelected ? "is-selected-row" : ""}" data-wf-select-id="${escapeHtml(
                o.id
              )}">
                <td><strong>#${escapeHtml(o.id)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(o.createdAt)}</small></td>
                <td><strong>${escapeHtml(o.clientName)}</strong></td>
                <td>${escapeHtml(o.sublimationType)}<br/><small style="color:var(--text-muted);">${
                o.totalQty
              } pcs (${formatSizeSummary(o.sizes)})</small></td>
                <td>
                  <strong>${formatPeso(o.totalAmount)}</strong><br/>
                  <span class="status-pill ${
                    isPaid ? "status-available" : "status-pending"
                  }" style="font-size:0.69rem;">${
                isPaid
                  ? "PAID"
                  : fin.isPartiallyPaid
                  ? `PARTIAL • BAL ${formatPeso(bal)}`
                  : `TO PAY ${formatPeso(bal)}`
              }</span>
                </td>
                <td><span class="status-pill ${stageCls}">${formatStageEcommerce(
                o.stage
              )}</span></td>
                <td>
                  <div style="display:flex;gap:4px;">
                    <button type="button" class="btn ${
                      isSelected ? "btn-red" : "btn-light"
                    } btn-sm" data-wf-open-id="${o.id}">${
                isSelected ? "Active" : "Open"
              }</button>
                    ${
                      o.stage !== "Released" && o.stage !== "Cancelled"
                        ? `<button type="button" class="btn btn-danger-outline btn-sm" data-wf-cancel-id="${o.id}">Cancel</button>`
                        : ""
                    }
                  </div>
                </td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:14px;">No matching orders.</td></tr>`;

    const chk = getOrderChecklist(order);
    const editHistory = order.fulfillmentEditHistory || [];

    const editModalHtml = editModalOpen
      ? `
      <div id="wfEditModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="wfEditModalTitle">
        <div class="jm-modal-card jm-restock-modal">
          <div class="jm-modal-head">
            <h3 id="wfEditModalTitle">Edit Fulfillment Steps &mdash; Order #${order.id}</h3>
            <button type="button" class="modal-close-btn" id="wfCloseEditModalBtn" aria-label="Close">&times;</button>
          </div>
          <form id="wfEditFulfillmentForm" novalidate>
            <div class="field">
              <label for="wfEditStageSelect">Order Fulfillment Stage</label>
              <select id="wfEditStageSelect">
                ${ALL_STAGES.map(
                  (st) =>
                    `<option value="${st}" ${
                      order.stage === st ? "selected" : ""
                    }>${formatStageEcommerce(st)}</option>`
                ).join("")}
              </select>
            </div>

            <div class="field">
              <label>Editable Step Checkpoints</label>
              <div class="wf-edit-checks-grid">
                <label class="wf-edit-check-item"><input type="checkbox" id="wfEditChkReviewed" ${chk.orderReviewed ? "checked" : ""} /> <span>Step 1: Order Reviewed</span></label>
                <label class="wf-edit-check-item"><input type="checkbox" id="wfEditChkDesign" ${chk.designPrepared ? "checked" : ""} /> <span>Step 2: Design Prepared</span></label>
                <label class="wf-edit-check-item"><input type="checkbox" id="wfEditChkProduced" ${chk.itemsProduced ? "checked" : ""} /> <span>Step 2: Items Produced</span></label>
                <label class="wf-edit-check-item"><input type="checkbox" id="wfEditChkQty" ${chk.quantitiesVerified ? "checked" : ""} /> <span>Step 3: Quantities Verified</span></label>
                <label class="wf-edit-check-item"><input type="checkbox" id="wfEditChkQuality" ${chk.qualityChecked ? "checked" : ""} /> <span>Step 3: Quality Inspected</span></label>
              </div>
            </div>

            <div class="field">
              <label for="wfEditOrderNotes">Order / Production Notes</label>
              <input type="text" id="wfEditOrderNotes" value="${escapeHtml(order.orderNotes || "")}" placeholder="Update order notes or instructions" />
            </div>

            <div class="field">
              <label for="wfEditReasonInput">Reason for Modification *</label>
              <input type="text" id="wfEditReasonInput" placeholder="e.g., Corrected stage after re-checking print alignment" required />
            </div>

            <div class="jm-modal-actions">
              <button type="button" id="wfCancelEditModalBtn" class="btn btn-light">Cancel</button>
              <button type="submit" class="btn btn-red">Save Fulfillment Changes</button>
            </div>
          </form>
        </div>
      </div>
    `
      : "";

    const historyPanelHtml =
      editHistory.length > 0
        ? `<div class="wf-history-box">
            <strong>Fulfillment Modification History (${editHistory.length})</strong>
            <div class="wf-history-list">
              ${editHistory
                .slice(0, 6)
                .map(
                  (h) => `<div class="wf-history-item">
                    <span><strong>${escapeHtml(h.field)}:</strong> ${escapeHtml(h.previousValue)} &rarr; <strong>${escapeHtml(h.updatedValue)}</strong>${
                    h.note ? ` <em>(${escapeHtml(h.note)})</em>` : ""
                  }</span>
                    <small>${escapeHtml(h.timestamp)}</small>
                  </div>`
                )
                .join("")}
            </div>
          </div>`
        : "";

    container.innerHTML = `
      ${renderActiveFulfillmentWorkspace(order, inlineErrorMsg, historyPanelHtml)}

      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderJerseyOrderIcon("red", "sm")}
            <h2>Fulfillment Queue (${orders.length})</h2>
            ${renderInfoTip("Select any custom order to view or edit its fulfillment progress.")}
          </div>
          ${renderSearchBoxHtml({
            id: "wfSearchInput",
            value: searchQuery,
            placeholder: "Search order #, customer, or package...",
            extraClass: "search-box-wide",
          })}
        </div>

        <div class="toolbar-group" style="padding-bottom:6px;">
          <button type="button" class="btn ${statusFilter === "ALL" ? "btn-red" : "btn-light"} btn-sm" data-wf-filter="ALL">All (${orders.length})</button>
          <button type="button" class="btn ${statusFilter === "Order Received" ? "btn-red" : "btn-light"} btn-sm" data-wf-filter="Order Received">1. Received</button>
          <button type="button" class="btn ${statusFilter === "Production" ? "btn-red" : "btn-light"} btn-sm" data-wf-filter="Production">2. Production</button>
          <button type="button" class="btn ${statusFilter === "Quality Inspection" ? "btn-red" : "btn-light"} btn-sm" data-wf-filter="Quality Inspection">3. QC</button>
          <button type="button" class="btn ${statusFilter === "Ready for Release" ? "btn-red" : "btn-light"} btn-sm" data-wf-filter="Ready for Release">4. Ready</button>
          <button type="button" class="btn ${statusFilter === "Released" ? "btn-red" : "btn-light"} btn-sm" data-wf-filter="Released">Released</button>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Order #</th><th>Customer</th><th>Package &amp; Sizes</th><th>Payment</th><th>Stage</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>${queueRows}</tbody>
          </table>
        </div>
      </section>

      ${editModalHtml}
    `;
  }

  function recordFulfillmentEdit(
    order: NonNullable<ReturnType<typeof getSelectedOrder>>,
    field: string,
    previousValue: string,
    updatedValue: string,
    note?: string
  ): void {
    if (!order.fulfillmentEditHistory) order.fulfillmentEditHistory = [];
    const entry: FulfillmentEditLog = {
      id: `FE-${Date.now().toString(36)}`,
      timestamp: formatLogbookDateNow(),
      field,
      previousValue,
      updatedValue,
      note,
      editedBy: getOwnerSession()?.ownerName || "Owner",
    };
    order.fulfillmentEditHistory.unshift(entry);
    if (order.fulfillmentEditHistory.length > 30) {
      order.fulfillmentEditHistory = order.fulfillmentEditHistory.slice(0, 30);
    }
  }

  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "wfSearchInput") {
      searchQuery = target.value;
      render();
      restoreInputFocus("wfSearchInput");
    }
  });

  container?.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement;
    const field = target.getAttribute("data-check-field") as
      | keyof ReturnType<typeof getOrderChecklist>
      | null;
    if (!field) return;
    const order = getSelectedOrder(ctx.state);
    if (!order) return;
    const chk = getOrderChecklist(order);
    chk[field] = Boolean(target.checked);
    inlineErrorMsg = "";
    ctx.refreshAll();
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (handleImagePreviewClick(target, ctx.openImagePreview, "Design Template")) {
      return;
    }

    if (target.closest("#wfCreateFirstOrderBtn")) {
      ctx.navigateTo("pos-specs");
      return;
    }

    if (target.closest("#wfEditFulfillmentBtn") || target.closest("[data-wf-edit-step]")) {
      editModalOpen = true;
      inlineErrorMsg = "";
      render();
      return;
    }

    if (
      target.closest("#wfCloseEditModalBtn") ||
      target.closest("#wfCancelEditModalBtn") ||
      target.id === "wfEditModal"
    ) {
      editModalOpen = false;
      render();
      return;
    }

    if (target.closest("#wfEditOrderDetailsBtn")) {
      ctx.navigateTo("pos-specs", getSelectedOrder(ctx.state)?.id);
      return;
    }

    if (target.closest("#wfGoPaymentProofsBtn")) {
      ctx.navigateTo("payment-proofs", getSelectedOrder(ctx.state)?.id);
      return;
    }

    const filterBtn = target.closest("[data-wf-filter]") as HTMLElement | null;
    if (filterBtn) {
      statusFilter = (filterBtn.getAttribute("data-wf-filter") ||
        "ALL") as FulfillmentFilter;
      render();
      return;
    }

    const openBtn = target.closest("[data-wf-open-id]") as HTMLElement | null;
    if (openBtn) {
      const id = openBtn.getAttribute("data-wf-open-id");
      if (id) {
        ctx.state.selectedOrderId = id;
        inlineErrorMsg = "";
        ctx.refreshAll();
      }
      return;
    }

    const cancelBtn = target.closest("[data-wf-cancel-id]") as HTMLElement | null;
    if (cancelBtn) {
      const id = cancelBtn.getAttribute("data-wf-cancel-id");
      const targetOrd = ctx.state.orders.find((o) => o.id === id);
      if (!targetOrd) return;

      const ok = await ctx.confirmAction({
        title: "Cancel Custom Order",
        message: `Are you sure you want to cancel Order #${targetOrd.id} (${targetOrd.clientName})?`,
        confirmLabel: "Cancel Order",
        tone: "danger",
      });
      if (!ok) return;

      const prev = targetOrd.stage;
      targetOrd.stage = "Cancelled";
      syncCustomOrderInventory(ctx.state, targetOrd);
      recordFulfillmentEdit(targetOrd, "Stage", prev, "Cancelled", "Cancelled by owner");
      appendAuditLog(ctx.state, "Fulfillment", `Cancelled Order #${targetOrd.id}.`, {
        actionType: "order_update",
        relatedOrderId: targetOrd.id,
        recordAffected: `Order #${targetOrd.id}`,
        previousValue: prev,
        updatedValue: "Cancelled",
      });
      ctx.refreshAll();
      ctx.showToast(`Order #${targetOrd.id} cancelled.`);
      return;
    }

    const order = getSelectedOrder(ctx.state);
    if (!order) return;
    const chk = getOrderChecklist(order);

    // Step 1 -> Step 2
    if (target.closest("#wfStep1ConfirmBtn")) {
      const ok = await ctx.confirmAction({
        title: "Confirm Step 1 Review",
        message: `Move Order #${order.id} to Step 2 — Production?`,
        confirmLabel: "Confirm",
      });
      if (!ok) return;

      const prev = order.stage;
      chk.orderReviewed = true;
      order.specsVerified = true;
      order.stage = "Production";
      inlineErrorMsg = "";
      recordFulfillmentEdit(order, "Stage", prev, "Production", "Step 1 reviewed");
      appendAuditLog(ctx.state, "Fulfillment", `Order #${order.id} moved to Production.`, {
        actionType: "order_update",
        relatedOrderId: order.id,
        recordAffected: `Order #${order.id}`,
        previousValue: prev,
        updatedValue: "Production",
      });
      ctx.refreshAll();
      ctx.showToast(`Order #${order.id} moved to Production.`);
      return;
    }

    // Step 2 -> Step 3
    if (target.closest("#wfStep2DoneBtn")) {
      if (!chk.designPrepared || !chk.itemsProduced) {
        inlineErrorMsg = "Please complete all preparation tasks before advancing.";
        render();
        return;
      }
      const ok = await ctx.confirmAction({
        title: "Complete Production",
        message: `Advance Order #${order.id} to Step 3 — Quality Inspection?`,
        confirmLabel: "Confirm",
      });
      if (!ok) return;

      const prev = order.stage;
      order.stage = "Quality Inspection";
      syncCustomOrderInventory(ctx.state, order);
      inlineErrorMsg = "";
      recordFulfillmentEdit(order, "Stage", prev, "Quality Inspection", "Production done");
      appendAuditLog(
        ctx.state,
        "Fulfillment",
        `Order #${order.id} moved to Quality Inspection.`,
        {
          actionType: "order_update",
          relatedOrderId: order.id,
          recordAffected: `Order #${order.id}`,
          previousValue: prev,
          updatedValue: "Quality Inspection",
        }
      );
      ctx.refreshAll();
      ctx.showToast(`Order #${order.id} moved to Quality Inspection.`);
      return;
    }

    // Step 3 -> Step 4
    if (target.closest("#wfStep3DoneBtn")) {
      if (!chk.quantitiesVerified || !chk.qualityChecked) {
        inlineErrorMsg = "Please verify quantities and quality check before advancing.";
        render();
        return;
      }
      const ok = await ctx.confirmAction({
        title: "Complete Quality Inspection",
        message: `Mark Order #${order.id} as Ready for Release?`,
        confirmLabel: "Confirm",
      });
      if (!ok) return;

      const prev = order.stage;
      order.stage = "Ready for Release";
      syncCustomOrderInventory(ctx.state, order);
      inlineErrorMsg = "";
      recordFulfillmentEdit(order, "Stage", prev, "Ready for Release", "QC passed");
      appendAuditLog(
        ctx.state,
        "Fulfillment",
        `Order #${order.id} marked Ready for Release.`,
        {
          actionType: "order_update",
          relatedOrderId: order.id,
          recordAffected: `Order #${order.id}`,
          previousValue: prev,
          updatedValue: "Ready for Release",
        }
      );
      pushNotification(ctx.state, {
        title: `Order Ready for Release — #${order.id}`,
        message: `${order.clientName} (${order.totalQty} pcs) passed inspection.`,
        category: "Fulfillment",
        severity: "success",
        targetPage: "workflow",
        linkedOrderId: order.id,
      });
      ctx.refreshAll();
      ctx.showToast(`Order #${order.id} is Ready for Release.`);
      return;
    }

    // Step 4 -> Released
    if (target.closest("#wfConfirmReleaseBtn")) {
      const balance = getOrderFinancialSummary(order).remainingBalance;
      if (balance > 0) {
        inlineErrorMsg = `Cannot release order: unpaid balance of ${formatPeso(
          balance,
          true
        )} remains.`;
        render();
        return;
      }
      const ok = await ctx.confirmAction({
        title: "Complete Order Release",
        message: `Confirm releasing Order #${order.id} (${order.clientName}) to the customer?`,
        confirmLabel: "Confirm Release",
      });
      if (!ok) return;

      const prev = order.stage;
      order.stage = "Released";
      order.fulfilledAt = formatLogbookDateNow();
      syncCustomOrderInventory(ctx.state, order);
      inlineErrorMsg = "";
      recordFulfillmentEdit(order, "Stage", prev, "Released", "Released to customer");
      appendAuditLog(
        ctx.state,
        "Fulfillment",
        `Order #${order.id} released to customer.`,
        {
          actionType: "order_update",
          relatedOrderId: order.id,
          recordAffected: `Order #${order.id}`,
          previousValue: prev,
          updatedValue: "Released",
        }
      );
      ctx.refreshAll();
      ctx.showToast(`Order #${order.id} released & completed!`);
      return;
    }

    // Restore Cancelled Order
    if (target.closest("#wfRestoreOrderBtn")) {
      const ok = await ctx.confirmAction({
        title: "Restore Order",
        message: `Restore Order #${order.id} back to Order Received?`,
        confirmLabel: "Restore",
      });
      if (!ok) return;

      order.stage = "Order Received";
      syncCustomOrderInventory(ctx.state, order);
      recordFulfillmentEdit(order, "Stage", "Cancelled", "Order Received", "Restored");
      appendAuditLog(
        ctx.state,
        "Fulfillment",
        `Restored cancelled Order #${order.id} back to Order Received.`,
        {
          actionType: "order_update",
          relatedOrderId: order.id,
          recordAffected: `Order #${order.id}`,
          previousValue: "Cancelled",
          updatedValue: "Order Received",
        }
      );
      ctx.refreshAll();
      ctx.showToast(`Order #${order.id} restored.`);
    }
  });

  // Editable Order Fulfillment Modal Save (Requirement 8)
  container?.addEventListener("submit", async (e) => {
    const form = e.target as HTMLFormElement;
    if (form.id !== "wfEditFulfillmentForm") return;
    e.preventDefault();

    const order = getSelectedOrder(ctx.state);
    if (!order) return;

    const newStage = (
      (document.getElementById("wfEditStageSelect") as HTMLSelectElement | null)
        ?.value || order.stage
    ) as WorkflowStage;
    const reason =
      (document.getElementById("wfEditReasonInput") as HTMLInputElement | null)
        ?.value.trim() || "";
    const newNotes =
      (document.getElementById("wfEditOrderNotes") as HTMLInputElement | null)
        ?.value.trim() || "";

    if (!reason) {
      ctx.showToast("Please enter a brief reason for modifying fulfillment details.");
      return;
    }

    const balance = getOrderFinancialSummary(order).remainingBalance;
    if (newStage === "Released" && balance > 0) {
      ctx.showToast(
        `Cannot set stage to Released while TO PAY balance (${formatPeso(
          balance,
          true
        )}) remains.`
      );
      return;
    }

    const confirmed = await ctx.confirmAction({
      title: "Save Fulfillment Modifications",
      message: `Apply edits to Order #${order.id} (Stage: ${formatStageEcommerce(
        newStage
      )})?`,
      confirmLabel: "Save Changes",
    });
    if (!confirmed) return;

    const prevStage = order.stage;
    const chk = getOrderChecklist(order);
    const prevChecks = [
      chk.orderReviewed ? "Rev" : "",
      chk.designPrepared ? "Des" : "",
      chk.itemsProduced ? "Prod" : "",
      chk.quantitiesVerified ? "Qty" : "",
      chk.qualityChecked ? "QC" : "",
    ]
      .filter(Boolean)
      .join("/") || "None";

    chk.orderReviewed = Boolean(
      (document.getElementById("wfEditChkReviewed") as HTMLInputElement | null)
        ?.checked
    );
    chk.designPrepared = Boolean(
      (document.getElementById("wfEditChkDesign") as HTMLInputElement | null)
        ?.checked
    );
    chk.itemsProduced = Boolean(
      (document.getElementById("wfEditChkProduced") as HTMLInputElement | null)
        ?.checked
    );
    chk.quantitiesVerified = Boolean(
      (document.getElementById("wfEditChkQty") as HTMLInputElement | null)
        ?.checked
    );
    chk.qualityChecked = Boolean(
      (document.getElementById("wfEditChkQuality") as HTMLInputElement | null)
        ?.checked
    );

    const newChecks = [
      chk.orderReviewed ? "Rev" : "",
      chk.designPrepared ? "Des" : "",
      chk.itemsProduced ? "Prod" : "",
      chk.quantitiesVerified ? "Qty" : "",
      chk.qualityChecked ? "QC" : "",
    ]
      .filter(Boolean)
      .join("/") || "None";

    order.stage = newStage;
    order.specsVerified = chk.orderReviewed;
    order.orderNotes = newNotes;
    if (newStage === "Released" && !order.fulfilledAt) {
      order.fulfilledAt = formatLogbookDateNow();
    } else if (newStage !== "Released") {
      order.fulfilledAt = undefined;
    }

    syncCustomOrderInventory(ctx.state, order);

    if (prevStage !== newStage) {
      recordFulfillmentEdit(order, "Stage", prevStage, newStage, reason);
    }
    if (prevChecks !== newChecks) {
      recordFulfillmentEdit(order, "Checkpoints", prevChecks, newChecks, reason);
    }
    if (prevStage === newStage && prevChecks === newChecks) {
      recordFulfillmentEdit(order, "Notes", "Updated", newNotes || "Cleared", reason);
    }

    appendAuditLog(
      ctx.state,
      "Fulfillment",
      `Edited fulfillment for Order #${order.id}: ${reason}.`,
      {
        actionType: "order_update",
        relatedOrderId: order.id,
        recordAffected: `Order #${order.id}`,
        previousValue: `${prevStage} (${prevChecks})`,
        updatedValue: `${newStage} (${newChecks})`,
      }
    );

    editModalOpen = false;
    inlineErrorMsg = "";
    ctx.refreshAll();
    ctx.showToast(`Fulfillment updated for Order #${order.id}.`);
  });

  return { render };
}
