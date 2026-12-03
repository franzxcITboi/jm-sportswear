// ============================================================================
// JM MAKER SPORTSWEAR — FINISHED GOODS INVENTORY MODULE
// Overhauled per adviser feedback:
//   - Removed "Record Finished Goods Sale" feature
//   - Replaced separate restock panel with single "+ Restock Products" button
//     that opens a unified modal pop-up for adding new products or restocking
//     existing products (with Confirmation Pop-Ups)
//   - Preserves finished-goods stock adjustments, completed custom pickup
//     staging, and stock movement history
// ============================================================================

import { isSupabaseConfigured } from "../lib/supabaseClient";
import { isUuid } from "../services/supabaseMappers";
import { recordWalkInStockSaleInSupabase } from "../services/supabaseRepository";
import {
  appendAuditLog,
  pushNotification,
  recordFinishedGoodsSale,
  recordInventoryMovement,
} from "../store/systemStore";
import type { InventoryItem, PaymentMethod } from "../types/system.types";
import { computeStockStatus, roundCurrency } from "../utils/calculations";
import {
  escapeHtml,
  handleImagePreviewClick,
  restoreInputFocus,
} from "../utils/dom";
import { formatPeso } from "../utils/formatters";
import { renderInfoTip } from "../utils/infoTip";
import { compressImageFile } from "../utils/imageCompressor";
import { logError } from "../utils/logger";
import type { ModuleContext } from "./moduleTypes";

type StockFilter = "ALL" | "In Stock" | "Low Stock" | "Out of Stock";
type ModalMode = "new" | "restock" | "edit";

const FINISHED_GOODS_CATEGORIES = [
  "Stock Jersey",
  "Basketball Jersey",
  "Team Polo Shirt",
  "Sublimation Shorts",
  "Training Shirt",
  "General Apparel",
];

export function initInventoryModule(ctx: ModuleContext): { render: () => void } {
  const container = document.getElementById("inventoryPageContent");

  let stockFilter: StockFilter = "ALL";
  let searchQuery = "";
  let modalOpen = false;
  let modalMode: ModalMode = "new";
  let targetItemId = "";
  let stagedImage: string | undefined;
  let stagedImageName: string | undefined;
  let pendingPhotoItemId: string | null = null;
  let showMovements = false;
  let isSubmittingRestock = false;
  let saleModalOpen = false;
  let saleItemId = "";
  let saleQty = 1;
  let saleBuyerName = "";
  let saleMethod: PaymentMethod = "Cash";
  let saleRefNumber = "";
  let saleRemarks = "";
  let isSubmittingSale = false;

  function render(): void {
    if (!container) return;

    const blankItems = ctx.state.inventory.filter(
      (i) => i.category === "Stock Apparel"
    );
    const completedCustomItems = ctx.state.inventory.filter(
      (i) => i.category === "Completed Custom"
    );

    const inStockCount = blankItems.filter(
      (i) => computeStockStatus(i.qty, i.lowStockThreshold ?? 10) === "In Stock"
    ).length;
    const lowStockCount = blankItems.filter(
      (i) => computeStockStatus(i.qty, i.lowStockThreshold ?? 10) === "Low Stock"
    ).length;
    const outOfStockCount = blankItems.filter(
      (i) =>
        computeStockStatus(i.qty, i.lowStockThreshold ?? 10) === "Out of Stock"
    ).length;

    const filteredItems = blankItems.filter((item) => {
      const cond = computeStockStatus(item.qty, item.lowStockThreshold ?? 10);
      const matchesStatus = stockFilter === "ALL" || cond === stockFilter;
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !q ||
        item.itemName.toLowerCase().includes(q) ||
        (item.productSubcategory || "").toLowerCase().includes(q) ||
        (item.description || "").toLowerCase().includes(q) ||
        cond.toLowerCase().includes(q);
      return matchesStatus && matchesSearch;
    });

    const rowsHtml =
      filteredItems.length > 0
        ? filteredItems
            .map((item) => {
              const cond = computeStockStatus(
                item.qty,
                item.lowStockThreshold ?? 10
              );
              const pillClass =
                cond === "Out of Stock"
                  ? "status-out"
                  : cond === "Low Stock"
                  ? "status-low-warn"
                  : "status-available";

              const thumbHtml = item.imageUrl
                ? `<div class="product-thumb-wrap" data-preview-src="${escapeHtml(item.imageUrl)}" data-preview-title="${escapeHtml(item.itemName)}" title="View photo">
                    <img src="${escapeHtml(item.imageUrl)}" alt="${escapeHtml(item.itemName)}" />
                  </div>`
                : `<div class="product-thumb-wrap" data-upload-photo-id="${escapeHtml(item.id)}" title="Upload photo">
                    <span class="product-thumb-placeholder" aria-hidden="true">+</span>
                  </div>`;

              return `<tr>
                <td>
                  <div class="product-cell">
                    ${thumbHtml}
                    <div>
                      <strong>${escapeHtml(item.itemName)}</strong>
                      <div style="font-size:0.74rem;color:var(--text-muted);">
                        ${escapeHtml(item.productSubcategory || "Stock Jersey")} &bull; ${escapeHtml(
                item.sizeInfo || "Assorted"
              )} &bull; ${escapeHtml(item.colorInfo || "Standard")}
                      </div>
                      ${
                        item.description
                          ? `<div style="font-size:0.72rem;color:var(--text-secondary);">${escapeHtml(item.description)}</div>`
                          : ""
                      }
                    </div>
                  </div>
                </td>
                <td><strong>${formatPeso(item.unitPrice || 0, true)}</strong></td>
                <td>
                  <strong>${item.qty} pcs</strong>
                  <div style="font-size:0.71rem;color:var(--text-muted);">Alert &le; ${
                    item.lowStockThreshold ?? 10
                  }</div>
                </td>
                <td><span class="status-pill ${pillClass}">${cond}</span></td>
                <td>
                  <div class="qty-adjust-group">
                    ${
                      item.qty > 0
                        ? `<button type="button" class="btn btn-red btn-sm" data-sell-item-id="${item.id}" title="Record Finished Goods Sale">Sell</button>`
                        : ""
                    }
                    <button type="button" class="btn btn-light btn-sm" data-quick-restock-id="${
                      item.id
                    }" title="Restock product">+ Restock</button>
                    <button type="button" class="btn btn-light btn-sm" data-qty-id="${
                      item.id
                    }" data-delta="-1" title="Decrease by 1">&minus;1</button>
                    <button type="button" class="btn btn-light btn-sm" data-edit-item-id="${
                      item.id
                    }" title="Edit product">Edit</button>
                    <button type="button" class="btn btn-danger-outline btn-sm" data-del-item-id="${
                      item.id
                    }" title="Remove product">Delete</button>
                  </div>
                </td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:20px;">${
            blankItems.length === 0
              ? 'No finished goods products yet. Click <strong>+ Restock Products</strong> to add inventory.'
              : "No matching products found."
          }</td></tr>`;

    const completedRowsHtml =
      completedCustomItems.length > 0
        ? completedCustomItems
            .map(
              (item) => `<tr>
                <td><strong>${escapeHtml(item.itemName)}</strong></td>
                <td>${item.linkedOrderId ? `#${escapeHtml(item.linkedOrderId)}` : "—"}</td>
                <td><strong>${item.qty} pcs</strong></td>
                <td><span class="status-pill status-pending">Pending Release</span></td>
                <td>
                  <button type="button" class="btn btn-light btn-sm" data-go-wf="${escapeHtml(
                    item.linkedOrderId || ""
                  )}">Release &rarr;</button>
                </td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:12px;">No completed custom orders awaiting pickup.</td></tr>`;

    const movements = ctx.state.inventoryMovements || [];
    const movementRowsHtml =
      movements.length > 0
        ? movements
            .slice(0, 20)
            .map(
              (m) => `<tr>
                <td><strong>${escapeHtml(m.movementCode)}</strong><br/><small style="color:var(--text-muted);">${escapeHtml(m.timestamp)}</small></td>
                <td><strong>${escapeHtml(m.itemName)}</strong></td>
                <td><span class="module-tag tag-blue">${escapeHtml(m.movementType)}</span></td>
                <td><strong style="color:${
                  m.qtyChange >= 0 ? "var(--green-text)" : "var(--brand-red)"
                };">${m.qtyChange > 0 ? `+${m.qtyChange}` : m.qtyChange} pcs</strong></td>
                <td>${m.previousQty} &rarr; <strong>${m.newQty} pcs</strong></td>
                <td>${escapeHtml(m.reason || "—")}</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:12px;">No stock movements recorded yet.</td></tr>`;

    // Build Restock / Add / Edit Product Modal Pop-Up
    const editTarget: InventoryItem | undefined = blankItems.find(
      (i) => i.id === targetItemId
    );
    const activeModalItem =
      modalMode === "edit" || modalMode === "restock" ? editTarget : undefined;

    const modalHtml = modalOpen
      ? `
      <div id="invRestockModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="invRestockModalTitle">
        <div class="jm-modal-card jm-restock-modal">
          <div class="jm-modal-head">
            <h3 id="invRestockModalTitle">${
              modalMode === "edit"
                ? "Edit Finished Product"
                : modalMode === "restock"
                ? "Restock Existing Product"
                : "Restock Products"
            }</h3>
            <button type="button" class="modal-close-btn" id="invCloseModalBtn" aria-label="Close">&times;</button>
          </div>

          ${
            modalMode !== "edit"
              ? `<div style="display:flex;gap:6px;margin-bottom:12px;">
                  <button type="button" id="invModeNewBtn" class="btn ${
                    modalMode === "new" ? "btn-red" : "btn-light"
                  } btn-sm" style="flex:1;">+ Add New Product</button>
                  <button type="button" id="invModeRestockBtn" class="btn ${
                    modalMode === "restock" ? "btn-red" : "btn-light"
                  } btn-sm" style="flex:1;" ${
                    blankItems.length === 0 ? "disabled" : ""
                  }>Update Existing Stock</button>
                </div>`
              : ""
          }

          <form id="invRestockForm" novalidate>
            ${
              modalMode === "restock"
                ? `<div class="field">
                    <label for="invExistingSelect">Select Existing Product *</label>
                    <select id="invExistingSelect">
                      ${blankItems
                        .map(
                          (item) =>
                            `<option value="${item.id}" ${
                              item.id === targetItemId ? "selected" : ""
                            }>${item.itemName} (Current: ${item.qty} pcs • ${formatPeso(
                              item.unitPrice
                            )})</option>`
                        )
                        .join("")}
                    </select>
                  </div>`
                : ""
            }

            <div class="form-grid-2">
              <div class="field">
                <label for="invModalName">Product Name *</label>
                <input type="text" id="invModalName" value="${escapeHtml(
                  activeModalItem ? activeModalItem.itemName : ""
                )}" placeholder="e.g., Pro Sublimation Basketball Jersey" ${
      modalMode === "restock" ? "readonly" : ""
    } required />
              </div>
              <div class="field">
                <label for="invModalCategory">Product Category *</label>
                <select id="invModalCategory">
                  ${FINISHED_GOODS_CATEGORIES.map(
                    (cat) =>
                      `<option value="${cat}" ${
                        (activeModalItem?.productSubcategory || "Stock Jersey") ===
                        cat
                          ? "selected"
                          : ""
                      }>${cat}</option>`
                  ).join("")}
                </select>
              </div>
            </div>

            <div class="form-grid-2">
              <div class="field">
                <label for="invModalSize">Size Specifications</label>
                <input type="text" id="invModalSize" value="${escapeHtml(
                  activeModalItem?.sizeInfo || ""
                )}" placeholder="e.g., S, M, L, XL" />
              </div>
              <div class="field">
                <label for="invModalColor">Color / Colorway</label>
                <input type="text" id="invModalColor" value="${escapeHtml(
                  activeModalItem?.colorInfo || ""
                )}" placeholder="e.g., Red / Black" />
              </div>
            </div>

            <div class="field">
              <label for="invModalSpecs">Product Specifications / Details</label>
              <input type="text" id="invModalSpecs" value="${escapeHtml(
                activeModalItem?.description || ""
              )}" placeholder="e.g., Breathable drifit mesh, full sublimation" />
            </div>

            <div class="form-grid-3">
              <div class="field">
                <label for="invModalQty">${
                  modalMode === "edit"
                    ? "Stock Quantity (pcs) *"
                    : "Quantity to Stock (pcs) *"
                }</label>
                <input type="number" id="invModalQty" min="${
                  modalMode === "edit" ? "0" : "1"
                }" value="${
      modalMode === "edit" ? activeModalItem?.qty ?? 0 : ""
    }" placeholder="e.g., 20" required />
              </div>
              <div class="field">
                <label for="invModalPrice">Unit Price (\u20B1) *</label>
                <input type="number" id="invModalPrice" min="1" step="0.01" value="${
                  activeModalItem?.unitPrice || ""
                }" placeholder="e.g., 350" required />
              </div>
              <div class="field">
                <label for="invModalThreshold">Low-Stock Alert</label>
                <input type="number" id="invModalThreshold" min="1" value="${
                  activeModalItem?.lowStockThreshold ?? 10
                }" />
              </div>
            </div>

            <div class="upload-box" style="margin-top:4px;">
              <input type="file" id="invModalImageInput" accept="image/jpeg,image/png,image/webp,image/*" hidden />
              <div class="upload-left">
                ${
                  stagedImage || activeModalItem?.imageUrl
                    ? `<img src="${
                        stagedImage || activeModalItem?.imageUrl
                      }" alt="Preview" class="upload-thumb" />`
                    : `<div class="upload-placeholder-icon">+</div>`
                }
                <div class="upload-meta">
                  <span class="upload-title">Product Photo</span>
                  <span class="upload-sub">${escapeHtml(
                    stagedImageName || "Optional (JPG, PNG, WEBP)"
                  )}</span>
                </div>
              </div>
              <button type="button" id="invModalPickImgBtn" class="btn btn-light btn-sm">Upload</button>
            </div>

            <div class="jm-modal-actions">
              <button type="button" id="invCancelModalBtn" class="btn btn-light">Cancel</button>
              <button type="submit" class="btn btn-red">${
                modalMode === "edit"
                  ? "Save Changes"
                  : modalMode === "restock"
                  ? "Confirm Restock"
                  : "Save Product"
              }</button>
            </div>
          </form>
        </div>
      </div>
    `
      : "";

    container.innerHTML = `
      <input type="file" id="invQuickPhotoInput" accept="image/jpeg,image/png,image/webp,image/*" hidden />

      <!-- MAIN FINISHED GOODS INVENTORY PANEL -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Finished Goods Inventory</h2>
            ${renderInfoTip("Manage ready-to-sell sportswear inventory. Click Restock Products to add new items or replenish existing stock.")}
          </div>
          <div class="toolbar-group">
            <input
              type="search"
              id="invSearchInput"
              class="toolbar-input"
              placeholder="Search products..."
              value="${escapeHtml(searchQuery)}"
            />
            <button type="button" id="openRecordFgSaleBtn" class="btn btn-light btn-sm" ${
              blankItems.filter((i) => i.qty > 0).length === 0 ? "disabled" : ""
            }>
              Record Finished Goods Sale
            </button>
            <button type="button" id="openRestockModalBtn" class="btn btn-red btn-sm">
              + Restock Products
            </button>
          </div>
        </div>

        <div class="toolbar-group" style="padding-bottom:6px;">
          <button type="button" class="btn ${
            stockFilter === "ALL" ? "btn-red" : "btn-light"
          } btn-sm" data-stock-filter="ALL">All (${blankItems.length})</button>
          <button type="button" class="btn ${
            stockFilter === "In Stock" ? "btn-red" : "btn-light"
          } btn-sm" data-stock-filter="In Stock">In Stock (${inStockCount})</button>
          <button type="button" class="btn ${
            stockFilter === "Low Stock" ? "btn-red" : "btn-light"
          } btn-sm" data-stock-filter="Low Stock">Low Stock (${lowStockCount})</button>
          <button type="button" class="btn ${
            stockFilter === "Out of Stock" ? "btn-red" : "btn-light"
          } btn-sm" data-stock-filter="Out of Stock">Out of Stock (${outOfStockCount})</button>
        </div>

        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Product &amp; Specs</th>
                <th>Unit Price</th>
                <th>Stock Qty</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- COMPLETED CUSTOM ORDERS READY FOR PICKUP -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Completed Custom Orders Ready for Pickup</h2>
            ${renderInfoTip("Custom orders that finished production and are staged for customer release.")}
          </div>
          <span class="module-tag tag-green">${completedCustomItems.length} Ready</span>
        </div>
        <div class="table-scroll">
          <table class="clean-table">
            <thead>
              <tr>
                <th>Custom Order Batch</th>
                <th>Order #</th>
                <th>Qty</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>${completedRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- COMPACT STOCK MOVEMENT HISTORY (COLLAPSIBLE TO REDUCE SCROLL) -->
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            <h2>Stock Movement History (${movements.length})</h2>
            ${renderInfoTip("Chronological ledger of restocks, manual adjustments, and completed custom order releases.")}
          </div>
          <button type="button" id="invToggleMovementsBtn" class="btn btn-light btn-sm">
            ${showMovements ? "Hide History" : "Show History"}
          </button>
        </div>
        ${
          showMovements
            ? `<div class="table-scroll">
                <table class="clean-table">
                  <thead>
                    <tr>
                      <th>Code &amp; Date</th>
                      <th>Product</th>
                      <th>Type</th>
                      <th>Change</th>
                      <th>Before &rarr; After</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>${movementRowsHtml}</tbody>
                </table>
              </div>`
            : ""
        }
      </section>

      ${modalHtml}
      ${(() => {
        if (!saleModalOpen) return "";
        const availableStock = blankItems.filter((i) => i.qty > 0);
        const selItem =
          availableStock.find((i) => i.id === saleItemId) || availableStock[0];
        if (!selItem) return "";
        saleItemId = selItem.id;
        const clampedQty = Math.min(selItem.qty, Math.max(1, saleQty));
        const saleTotal = roundCurrency(clampedQty * (selItem.unitPrice || 0));
        return `
          <div id="invRecordSaleModal" class="jm-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="invSaleModalTitle">
            <div class="jm-modal-card jm-restock-modal">
              <div class="jm-modal-head">
                <h3 id="invSaleModalTitle">Record Finished Goods Sale</h3>
                <button type="button" class="modal-close-btn" id="invCloseSaleModalBtn" aria-label="Close">&times;</button>
              </div>
              <form id="invRecordSaleForm" novalidate>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-color);margin-bottom:10px;">
                  <div>
                    <span style="font-size:0.72rem;font-weight:700;text-transform:uppercase;color:var(--text-muted);display:block;">Sales Category</span>
                    <strong style="font-size:0.86rem;color:var(--green-text);">Finished Goods (Ready-to-Sell Stock)</strong>
                  </div>
                  <button type="button" id="invSwitchToCustomOrderBtn" class="btn btn-light btn-sm">Switch to Custom Orders &rarr;</button>
                </div>

                <div class="field">
                  <label for="invSaleItemSelect">Select Finished Product *</label>
                  <select id="invSaleItemSelect" required>
                    ${availableStock
                      .map(
                        (item) =>
                          `<option value="${escapeHtml(item.id)}" ${
                            item.id === selItem.id ? "selected" : ""
                          }>${escapeHtml(item.itemName)} (${escapeHtml(
                            item.sizeInfo || "Assorted"
                          )}) — ${item.qty} pcs @ ${formatPeso(
                            item.unitPrice || 0,
                            true
                          )}</option>`
                      )
                      .join("")}
                  </select>
                </div>

                <div class="form-grid-2">
                  <div class="field">
                    <label for="invSaleBuyerInput">Customer Name</label>
                    <input type="text" id="invSaleBuyerInput" value="${escapeHtml(
                      saleBuyerName
                    )}" placeholder="Walk-In Customer" />
                  </div>
                  <div class="field">
                    <label for="invSaleQtyInput">Quantity Sold (Max ${selItem.qty}) *</label>
                    <input type="number" id="invSaleQtyInput" min="1" max="${selItem.qty}" step="1" value="${clampedQty}" required />
                  </div>
                </div>

                <div class="form-grid-2">
                  <div class="field">
                    <label for="invSaleMethodSelect">Payment Method</label>
                    <select id="invSaleMethodSelect">
                      <option value="Cash" ${saleMethod === "Cash" ? "selected" : ""}>Cash</option>
                      <option value="GCash" ${saleMethod === "GCash" ? "selected" : ""}>GCash</option>
                      <option value="Bank Transfer" ${saleMethod === "Bank Transfer" ? "selected" : ""}>Bank Transfer</option>
                      <option value="Maya" ${saleMethod === "Maya" ? "selected" : ""}>Maya</option>
                    </select>
                  </div>
                  ${
                    saleMethod !== "Cash"
                      ? `<div class="field">
                          <label for="invSaleRefInput">Reference # ${saleMethod === "GCash" ? "*" : "(Optional)"}</label>
                          <input type="text" id="invSaleRefInput" value="${escapeHtml(saleRefNumber)}" placeholder="e.g., 902184756123" />
                        </div>`
                      : `<div class="field">
                          <label for="invSaleRemarksInput">Remarks (Optional)</label>
                          <input type="text" id="invSaleRemarksInput" value="${escapeHtml(saleRemarks)}" placeholder="Walk-in cash purchase" />
                        </div>`
                  }
                </div>

                <div class="calc-summary-strip" style="margin-bottom:8px;">
                  <span>Total Amount (<strong id="invSaleQtyPreview">${clampedQty}</strong> pcs &times; ${formatPeso(
          selItem.unitPrice || 0,
          true
        )})</span>
                  <strong id="invSaleTotalPreview" style="color:var(--green-text);font-size:1rem;">${formatPeso(
                    saleTotal,
                    true
                  )}</strong>
                </div>

                <div class="jm-modal-actions">
                  <button type="button" id="invCancelSaleModalBtn" class="btn btn-light">Cancel</button>
                  <button type="submit" class="btn btn-red" ${isSubmittingSale ? "disabled" : ""}>${
          isSubmittingSale ? "Recording..." : "Confirm Finished Goods Sale"
        }</button>
                </div>
              </form>
            </div>
          </div>
        `;
      })()}
    `;
  }

  function openSaleModal(itemId = ""): void {
    const stockWithQty = ctx.state.inventory.filter(
      (i) => i.category === "Stock Apparel" && i.qty > 0
    );
    if (stockWithQty.length === 0) {
      ctx.showToast("No in-stock finished goods available to sell. Restock products first.");
      return;
    }
    saleItemId = itemId || stockWithQty[0].id;
    saleQty = 1;
    saleBuyerName = "";
    saleMethod = "Cash";
    saleRefNumber = "";
    saleRemarks = "";
    saleModalOpen = true;
    render();
  }

  function closeSaleModal(): void {
    saleModalOpen = false;
    render();
  }

  function openModal(mode: ModalMode, itemId = ""): void {
    modalMode = mode;
    const stockItems = ctx.state.inventory.filter(
      (i) => i.category === "Stock Apparel"
    );
    targetItemId = itemId || stockItems[0]?.id || "";
    stagedImage = undefined;
    stagedImageName = undefined;
    modalOpen = true;
    render();
  }

  function closeModal(): void {
    modalOpen = false;
    stagedImage = undefined;
    stagedImageName = undefined;
    render();
  }

  // ---------------- Delegated Events ----------------
  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "invSearchInput") {
      searchQuery = target.value;
      render();
      restoreInputFocus("invSearchInput");
    } else if (target.id === "invSaleBuyerInput") {
      saleBuyerName = target.value;
    } else if (target.id === "invSaleRefInput") {
      saleRefNumber = target.value;
    } else if (target.id === "invSaleRemarksInput") {
      saleRemarks = target.value;
    } else if (target.id === "invSaleQtyInput") {
      const sel = ctx.state.inventory.find((i) => i.id === saleItemId);
      const maxQ = sel ? sel.qty : 1;
      saleQty = Math.min(maxQ, Math.max(1, Math.floor(Number(target.value) || 1)));
      const qtyEl = document.getElementById("invSaleQtyPreview");
      const totEl = document.getElementById("invSaleTotalPreview");
      if (qtyEl) qtyEl.textContent = String(saleQty);
      if (totEl && sel) {
        totEl.textContent = formatPeso(roundCurrency(saleQty * (sel.unitPrice || 0)), true);
      }
    }
  });

  container?.addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;

    if (target.id === "invExistingSelect") {
      targetItemId = target.value;
      stagedImage = undefined;
      stagedImageName = undefined;
      render();
      return;
    }

    if (target.id === "invSaleItemSelect") {
      saleItemId = target.value;
      saleQty = 1;
      render();
      return;
    }

    if (target.id === "invSaleMethodSelect") {
      saleMethod = (target.value || "Cash") as PaymentMethod;
      if (saleMethod === "Cash") saleRefNumber = "";
      render();
      return;
    }

    if (target.id === "invModalImageInput") {
      const file = (target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        stagedImage = await compressImageFile(file, 480, 0.8);
        stagedImageName = file.name;
        render();
      } catch (err) {
        logError("Inventory", "Failed to compress product photo.", err);
        ctx.showToast("Failed to process image. Use JPG, PNG, or WEBP.");
      }
      return;
    }

    if (target.id === "invQuickPhotoInput" && pendingPhotoItemId) {
      const file = (target as HTMLInputElement).files?.[0];
      const item = ctx.state.inventory.find((i) => i.id === pendingPhotoItemId);
      pendingPhotoItemId = null;
      if (!file || !item) return;
      try {
        item.imageUrl = await compressImageFile(file, 480, 0.8);
        ctx.refreshAll();
        ctx.showToast(`Photo updated for ${item.itemName}.`);
      } catch (err) {
        logError("Inventory", "Quick photo upload failed.", err);
        ctx.showToast("Unable to upload image.");
      }
    }
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;

    if (handleImagePreviewClick(target, ctx.openImagePreview, "Product Photo")) {
      return;
    }

    if (target.closest("#openRestockModalBtn")) {
      openModal("new");
      return;
    }

    if (target.closest("#openRecordFgSaleBtn")) {
      openSaleModal();
      return;
    }

    const sellBtn = target.closest("[data-sell-item-id]") as HTMLElement | null;
    if (sellBtn) {
      openSaleModal(sellBtn.getAttribute("data-sell-item-id") || "");
      return;
    }

    if (
      target.closest("#invCloseSaleModalBtn") ||
      target.closest("#invCancelSaleModalBtn") ||
      target.id === "invRecordSaleModal"
    ) {
      closeSaleModal();
      return;
    }

    if (target.closest("#invSwitchToCustomOrderBtn")) {
      closeSaleModal();
      ctx.navigateTo("pos-specs");
      return;
    }

    if (target.closest("#invCloseModalBtn") || target.closest("#invCancelModalBtn")) {
      closeModal();
      return;
    }

    if (target.id === "invRestockModal") {
      closeModal();
      return;
    }

    if (target.closest("#invModeNewBtn")) {
      openModal("new");
      return;
    }

    if (target.closest("#invModeRestockBtn")) {
      openModal("restock");
      return;
    }

    if (target.closest("#invModalPickImgBtn")) {
      document.getElementById("invModalImageInput")?.click();
      return;
    }

    if (target.closest("#invToggleMovementsBtn")) {
      showMovements = !showMovements;
      render();
      return;
    }

    const filterBtn = target.closest("[data-stock-filter]") as HTMLElement | null;
    if (filterBtn) {
      const f = filterBtn.getAttribute("data-stock-filter") as StockFilter | null;
      if (f) {
        stockFilter = f;
        render();
      }
      return;
    }

    const uploadWrap = target.closest("[data-upload-photo-id]") as HTMLElement | null;
    if (uploadWrap) {
      pendingPhotoItemId = uploadWrap.getAttribute("data-upload-photo-id");
      document.getElementById("invQuickPhotoInput")?.click();
      return;
    }

    const restockBtn = target.closest(
      "[data-quick-restock-id]"
    ) as HTMLElement | null;
    if (restockBtn) {
      const id = restockBtn.getAttribute("data-quick-restock-id") || "";
      openModal("restock", id);
      return;
    }

    const editBtn = target.closest("[data-edit-item-id]") as HTMLElement | null;
    if (editBtn) {
      const id = editBtn.getAttribute("data-edit-item-id") || "";
      openModal("edit", id);
      return;
    }

    const delBtn = target.closest("[data-del-item-id]") as HTMLElement | null;
    if (delBtn) {
      const id = delBtn.getAttribute("data-del-item-id") || "";
      const item = ctx.state.inventory.find((i) => i.id === id);
      if (!item) return;

      const ok = await ctx.confirmAction({
        title: "Delete Finished Product",
        message: `Are you sure you want to remove "${item.itemName}" from Finished Goods Inventory?`,
        confirmLabel: "Delete",
        tone: "danger",
      });
      if (!ok) return;

      ctx.state.inventory = ctx.state.inventory.filter((i) => i.id !== id);
      appendAuditLog(
        ctx.state,
        "Inventory",
        `Deleted finished product ${item.itemName}.`,
        {
          actionType: "inventory_update",
          recordAffected: item.itemName,
          previousValue: `${item.qty} pcs`,
          updatedValue: "Removed",
        }
      );
      ctx.refreshAll();
      ctx.showToast(`Removed "${item.itemName}".`);
      return;
    }

    const qtyBtn = target.closest("[data-qty-id]") as HTMLElement | null;
    if (qtyBtn) {
      const id = qtyBtn.getAttribute("data-qty-id") || "";
      const delta = Number(qtyBtn.getAttribute("data-delta") || "0");
      const item = ctx.state.inventory.find((i) => i.id === id);
      if (!item || !delta) return;

      if (item.qty + delta < 0) {
        ctx.showToast("Cannot reduce stock below 0 pcs.");
        return;
      }

      const ok = await ctx.confirmAction({
        title: "Adjust Stock Quantity",
        message: `Update "${item.itemName}" stock from ${item.qty} pcs to ${
          item.qty + delta
        } pcs?`,
        confirmLabel: "Confirm",
      });
      if (!ok) return;

      const prev = item.qty;
      item.qty = prev + delta;
      item.status = computeStockStatus(item.qty, item.lowStockThreshold ?? 10);

      recordInventoryMovement(ctx.state, {
        inventoryItemId: item.id,
        itemName: item.itemName,
        movementType: "Manual Adjustment",
        qtyChange: delta,
        previousQty: prev,
        newQty: item.qty,
        referenceCode: item.id,
        reason: "Quick stock adjustment",
      });

      if (item.status === "Low Stock" || item.status === "Out of Stock") {
        pushNotification(ctx.state, {
          title: `${item.status} — ${item.itemName}`,
          message: `${item.itemName} now has ${item.qty} pcs remaining.`,
          category: "Inventory",
          severity: item.qty === 0 ? "urgent" : "warning",
          targetPage: "inventory",
        });
      }

      ctx.refreshAll();
      ctx.showToast(`${item.itemName} updated to ${item.qty} pcs.`);
      return;
    }

    const wfBtn = target.closest("[data-go-wf]") as HTMLElement | null;
    if (wfBtn) {
      const oid = wfBtn.getAttribute("data-go-wf") || undefined;
      ctx.navigateTo("workflow", oid);
    }
  });

  container?.addEventListener("submit", async (e) => {
    const form = e.target as HTMLFormElement;

    if (form.id === "invRecordSaleForm") {
      e.preventDefault();
      if (isSubmittingSale) return;
      const item = ctx.state.inventory.find(
        (i) => i.id === saleItemId && i.category === "Stock Apparel"
      );
      if (!item) {
        ctx.showToast("Please select a valid Finished Goods product.");
        return;
      }

      const qtyVal = Math.floor(
        Number(
          (document.getElementById("invSaleQtyInput") as HTMLInputElement | null)
            ?.value || saleQty
        ) || 0
      );
      if (qtyVal < 1 || qtyVal > item.qty) {
        ctx.showToast(
          `Enter a quantity between 1 and ${item.qty} pcs available.`
        );
        return;
      }

      const buyer =
        (
          document.getElementById("invSaleBuyerInput") as HTMLInputElement | null
        )?.value.trim() || "Walk-In Customer";
      const method = (
        (
          document.getElementById("invSaleMethodSelect") as HTMLSelectElement | null
        )?.value || saleMethod
      ) as PaymentMethod;
      const refNum =
        method === "Cash"
          ? ""
          : (
              document.getElementById("invSaleRefInput") as HTMLInputElement | null
            )?.value.trim() || "";
      const notes =
        (
          document.getElementById("invSaleRemarksInput") as HTMLInputElement | null
        )?.value.trim() || "";
      const totalAmt = roundCurrency(qtyVal * (item.unitPrice || 0));

      isSubmittingSale = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: "Confirm Finished Goods Sale",
          message: `Record Finished Goods sale of ${qtyVal} pcs "${item.itemName}" to ${buyer} for ${formatPeso(
            totalAmt,
            true
          )} via ${method}?`,
          confirmLabel: "Confirm Sale",
        });
        if (!confirmed) return;

        let rpcLogNo: string | undefined;
        let rpcOrNumber: string | undefined;
        if (isSupabaseConfigured() && isUuid(item.dbId)) {
          const rpcRes = await recordWalkInStockSaleInSupabase({
            inventoryItemId: item.dbId,
            clientName: buyer,
            qty: qtyVal,
            paymentMethod: method,
            referenceNumber: refNum || null,
          });
          if (!rpcRes.success) {
            ctx.showToast(rpcRes.error || "Unable to record finished goods sale.");
            return;
          }
          rpcLogNo = rpcRes.data?.logNo;
          rpcOrNumber = rpcRes.data?.orNumber;
        }

        const localRes = recordFinishedGoodsSale(ctx.state, {
          inventoryItemId: item.id,
          clientName: buyer,
          qty: qtyVal,
          paymentMethod: method,
          referenceNumber: refNum || undefined,
          remarks: notes || undefined,
          logNo: rpcLogNo,
          orNumber: rpcOrNumber,
        });

        if (!localRes.success) {
          ctx.showToast(localRes.error || "Unable to record finished goods sale.");
          return;
        }

        closeSaleModal();
        ctx.refreshAll();
        ctx.showToast(
          `Finished Goods sale recorded (${qtyVal} pcs, ${formatPeso(
            totalAmt,
            true
          )}). Inventory & Sales Reports updated!`
        );
      } finally {
        isSubmittingSale = false;
      }
      return;
    }

    if (form.id !== "invRestockForm") return;
    e.preventDefault();
    if (isSubmittingRestock) return;

    const name = (
      document.getElementById("invModalName") as HTMLInputElement | null
    )?.value.trim();
    const category =
      (
        document.getElementById("invModalCategory") as HTMLSelectElement | null
      )?.value || "Stock Jersey";
    const sizeInfo =
      (document.getElementById("invModalSize") as HTMLInputElement | null)?.value.trim() ||
      "Assorted";
    const colorInfo =
      (document.getElementById("invModalColor") as HTMLInputElement | null)?.value.trim() ||
      "Standard";
    const specs =
      (document.getElementById("invModalSpecs") as HTMLInputElement | null)?.value.trim() ||
      "";
    const qty = Number(
      (document.getElementById("invModalQty") as HTMLInputElement | null)?.value || "0"
    );
    const price = Number(
      (document.getElementById("invModalPrice") as HTMLInputElement | null)?.value || "0"
    );
    const threshold = Math.max(
      1,
      Number(
        (document.getElementById("invModalThreshold") as HTMLInputElement | null)
          ?.value || "10"
      )
    );

    if (!name) {
      ctx.showToast("Please enter the product name.");
      return;
    }
    if (price <= 0) {
      ctx.showToast("Please enter a valid unit price greater than \u20B10.");
      return;
    }
    if (modalMode !== "edit" && qty < 1) {
      ctx.showToast("Quantity to stock must be at least 1 pc.");
      return;
    }
    if (modalMode === "edit" && qty < 0) {
      ctx.showToast("Stock quantity cannot be negative.");
      return;
    }

    const confirmMsg =
      modalMode === "edit"
        ? `Save updated details for "${name}" (${qty} pcs at ${formatPeso(price, true)})?`
        : modalMode === "restock"
        ? `Add +${qty} pcs restock to "${name}" at ${formatPeso(price, true)}?`
        : `Add "${name}" (${qty} pcs at ${formatPeso(price, true)}) to Finished Goods Inventory?`;

    isSubmittingRestock = true;
    const confirmed = await ctx.confirmAction({
      title:
        modalMode === "edit"
          ? "Update Product"
          : modalMode === "restock"
          ? "Confirm Product Restock"
          : "Add Finished Product",
      message: confirmMsg,
      confirmLabel: "Confirm",
    });
    if (!confirmed) {
      isSubmittingRestock = false;
      return;
    }

    try {

    if (modalMode === "edit") {
      const existing = ctx.state.inventory.find((i) => i.id === targetItemId);
      if (!existing) return;
      const prevQty = existing.qty;
      existing.itemName = name;
      existing.productSubcategory = category;
      existing.sizeInfo = sizeInfo;
      existing.colorInfo = colorInfo;
      existing.description = specs;
      existing.unitPrice = price;
      existing.lowStockThreshold = threshold;
      existing.qty = qty;
      existing.status = computeStockStatus(qty, threshold);
      if (stagedImage) existing.imageUrl = stagedImage;

      if (qty !== prevQty) {
        recordInventoryMovement(ctx.state, {
          inventoryItemId: existing.id,
          itemName: existing.itemName,
          movementType: "Manual Adjustment",
          qtyChange: qty - prevQty,
          previousQty: prevQty,
          newQty: qty,
          referenceCode: existing.id,
          reason: "Product details updated",
        });
      }
      appendAuditLog(
        ctx.state,
        "Inventory",
        `Updated finished product "${existing.itemName}" (${qty} pcs, ${formatPeso(price, true)}).`,
        {
          actionType: "inventory_update",
          recordAffected: existing.itemName,
          previousValue: `${prevQty} pcs`,
          updatedValue: `${qty} pcs`,
        }
      );
      closeModal();
      ctx.refreshAll();
      ctx.showToast(`Product "${existing.itemName}" updated.`);
      return;
    }

    // Restock existing product OR match existing by exact name
    const existingMatch =
      modalMode === "restock"
        ? ctx.state.inventory.find((i) => i.id === targetItemId)
        : ctx.state.inventory.find(
            (i) =>
              i.category === "Stock Apparel" &&
              i.itemName.trim().toLowerCase() === name.toLowerCase()
          );

    if (existingMatch) {
      const prevQty = existingMatch.qty;
      existingMatch.qty += qty;
      existingMatch.unitPrice = price;
      existingMatch.productSubcategory = category;
      existingMatch.sizeInfo = sizeInfo;
      existingMatch.colorInfo = colorInfo;
      if (specs) existingMatch.description = specs;
      existingMatch.lowStockThreshold = threshold;
      existingMatch.status = computeStockStatus(
        existingMatch.qty,
        threshold
      );
      if (stagedImage) existingMatch.imageUrl = stagedImage;

      recordInventoryMovement(ctx.state, {
        inventoryItemId: existingMatch.id,
        itemName: existingMatch.itemName,
        movementType: "Restock",
        qtyChange: qty,
        previousQty: prevQty,
        newQty: existingMatch.qty,
        referenceCode: existingMatch.id,
        reason: `Restocked +${qty} pcs`,
      });
      appendAuditLog(
        ctx.state,
        "Inventory",
        `Restocked ${existingMatch.itemName} (+${qty} pcs -> ${existingMatch.qty} pcs).`,
        {
          actionType: "inventory_update",
          recordAffected: existingMatch.itemName,
          previousValue: `${prevQty} pcs`,
          updatedValue: `${existingMatch.qty} pcs`,
        }
      );
      closeModal();
      ctx.refreshAll();
      ctx.showToast(
        `Restocked "${existingMatch.itemName}" (+${qty} pcs). New stock: ${existingMatch.qty} pcs.`
      );
      return;
    }

    // Brand new Finished Goods product
    const sku = `INV-FG-${String(ctx.state.inventory.length + 1).padStart(
      3,
      "0"
    )}-${Date.now().toString().slice(-3)}`;
    const newItem: InventoryItem = {
      id: sku,
      itemName: name,
      category: "Stock Apparel",
      productSubcategory: category,
      sizeInfo,
      colorInfo,
      description: specs,
      qty,
      unitPrice: price,
      lowStockThreshold: threshold,
      imageUrl: stagedImage,
      status: computeStockStatus(qty, threshold),
    };
    ctx.state.inventory.unshift(newItem);

    recordInventoryMovement(ctx.state, {
      inventoryItemId: sku,
      itemName: name,
      movementType: "Initial Stock",
      qtyChange: qty,
      previousQty: 0,
      newQty: qty,
      referenceCode: sku,
      reason: "Added via Restock Products",
    });
    appendAuditLog(
      ctx.state,
      "Inventory",
      `Added finished product "${name}" (${qty} pcs @ ${formatPeso(price, true)}).`,
      {
        actionType: "inventory_update",
        recordAffected: name,
        previousValue: "0 pcs",
        updatedValue: `${qty} pcs`,
      }
    );

    closeModal();
    ctx.refreshAll();
    ctx.showToast(`Added "${name}" (${qty} pcs) to Finished Goods Inventory.`);
    } finally {
      isSubmittingRestock = false;
    }
  });

  return { render };
}
