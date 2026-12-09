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

import {
  addCustomMultiValues,
  formatMultiValues,
  parseMultiValues,
  PREDEFINED_JERSEY_COLORS,
  PREDEFINED_PRODUCT_SIZES,
  PREDEFINED_PRODUCT_SPECS,
  removeMultiValue,
  renderMultiSelectComboboxHtml,
  renderMultiSelectPickerHtml,
  renderMultiValueBadgesHtml,
  toggleMultiValue,
} from "../components/multiSelectPicker";
import { isSupabaseConfigured } from "../lib/supabaseClient";
import { getOwnerSession } from "../services/authService";
import { isUuid } from "../services/supabaseMappers";
import {
  deleteInventoryItemInSupabase,
  fetchInventoryItemsFromSupabase,
  recordWalkInStockSaleInSupabase,
  saveInventoryItemToSupabase,
} from "../services/supabaseRepository";
import {
  appendAuditLog,
  pushNotification,
  recordFinishedGoodsSale,
  recordInventoryMovement,
  saveSystemState,
} from "../store/systemStore";
import type {
  InventoryItem,
  InventoryMovementType,
  PaymentMethod,
} from "../types/system.types";
import { computeStockStatus, roundCurrency } from "../utils/calculations";
import {
  escapeHtml,
  handleImagePreviewClick,
  restoreInputFocus,
} from "../utils/dom";
import { formatPeso } from "../utils/formatters";
import {
  renderMiniJerseyThumbHtml,
  renderSearchBoxHtml,
  renderStackedJerseysIcon,
} from "../utils/icons";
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
  let modalDraft = {
    name: "",
    category: "Stock Jersey",
    sizeInfo: "",
    colorInfo: "",
    specs: "",
    qty: "",
    price: "",
    threshold: "",
  };
  const modalTouched = new Set<string>();
  let sizeComboOpen = false;
  let sizeComboQuery = "";
  let modalSaveError = "";
  let inventoryLoadError = "";
  let isReloadingInventory = false;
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

  function nextUniqueMovementCode(): string {
    const year = new Date().getFullYear();
    const existing = new Set(
      (ctx.state.inventoryMovements || []).map((m) => m.movementCode)
    );
    let seq = (ctx.state.inventoryMovements || []).length + 1;
    let code = `MOV-${year}-${String(seq).padStart(4, "0")}`;
    while (existing.has(code)) {
      seq += 1;
      code = `MOV-${year}-${String(seq).padStart(4, "0")}`;
    }
    return code;
  }

  function setModalSavingUi(saving: boolean, errorMessage = ""): void {
    modalSaveError = errorMessage;
    const submitBtn = document.getElementById(
      "invSubmitModalBtn"
    ) as HTMLButtonElement | null;
    const cancelBtn = document.getElementById(
      "invCancelModalBtn"
    ) as HTMLButtonElement | null;
    if (submitBtn) {
      submitBtn.disabled = saving;
      submitBtn.textContent = saving
        ? "Saving..."
        : modalMode === "edit"
        ? "Save Changes"
        : modalMode === "restock"
        ? "Confirm Restock"
        : "Save Product";
    }
    if (cancelBtn) {
      cancelBtn.disabled = saving;
    }

    const formEl = document.getElementById("invRestockForm");
    let errEl = document.getElementById("invModalSaveError");
    if (errorMessage) {
      if (!errEl && formEl) {
        errEl = document.createElement("div");
        errEl.id = "invModalSaveError";
        errEl.className = "verif-limit-warning";
        errEl.setAttribute("role", "alert");
        errEl.style.marginBottom = "10px";
        errEl.style.background = "var(--red-status-bg)";
        errEl.style.borderColor = "var(--red-status-border)";
        errEl.style.color = "var(--red-status-text)";
        formEl.prepend(errEl);
      }
      if (errEl) {
        errEl.textContent = errorMessage;
        errEl.hidden = false;
      }
    } else if (errEl) {
      errEl.remove();
    }
  }

  function patchModalPhotoPreviewInPlace(
    imgSrc?: string,
    fileName?: string
  ): void {
    const uploadBox = document.getElementById("invModalUploadBox");
    if (!uploadBox) return;
    const leftEl = uploadBox.querySelector<HTMLElement>(".upload-left");
    if (!leftEl) return;
    leftEl.innerHTML = `${
      imgSrc
        ? `<img src="${escapeHtml(imgSrc)}" alt="Preview" class="upload-thumb" />`
        : `<div class="upload-placeholder-icon">+</div>`
    }
    <div class="upload-meta">
      <span class="upload-title">Product Photo</span>
      <span class="upload-sub">${escapeHtml(
        fileName || "Optional (JPG, PNG, WEBP)"
      )}</span>
    </div>`;
  }

  async function reloadInventoryFromSupabase(): Promise<void> {
    const session = getOwnerSession();
    if (!isSupabaseConfigured() || !session?.userId || isReloadingInventory) {
      return;
    }
    isReloadingInventory = true;
    inventoryLoadError = "";
    render();
    try {
      const res = await fetchInventoryItemsFromSupabase(session.userId);
      if (!res.success || !res.data) {
        inventoryLoadError =
          res.error || "Unable to load Finished Goods from Supabase.";
        ctx.showToast(inventoryLoadError);
        return;
      }
      ctx.state.inventory = res.data;
      saveSystemState(ctx.state);
      inventoryLoadError = "";
      ctx.showToast(
        `Loaded ${res.data.filter((i) => i.category === "Stock Apparel").length} Finished Goods product(s) from database.`
      );
    } finally {
      isReloadingInventory = false;
      render();
    }
  }

  function renderSizeComboboxHtml(): string {
    return renderMultiSelectComboboxHtml({
      comboboxKey: "inv-sizes",
      label: "Size Specifications",
      predefinedOptions: PREDEFINED_PRODUCT_SIZES,
      selectedValues: parseMultiValues(modalDraft.sizeInfo, /[,/|•]+/),
      inputId: "invSizeComboInput",
      queryText: sizeComboQuery,
      isOpen: sizeComboOpen,
    });
  }

  function renderColorPickerHtml(): string {
    return renderMultiSelectPickerHtml({
      pickerKey: "inv-colors",
      label: "Color / Colorway",
      predefinedOptions: PREDEFINED_JERSEY_COLORS,
      selectedValues: parseMultiValues(modalDraft.colorInfo, /[/,|•]+/),
      customPlaceholder: "Add custom color (e.g., Crimson, Sky Blue)...",
      customInputId: "invCustomColorInput",
      showColorSwatches: true,
      emptyHint: "Select multiple product colors or add custom colors.",
    });
  }

  function renderSpecsPickerHtml(): string {
    return renderMultiSelectPickerHtml({
      pickerKey: "inv-specs",
      label: "Product Specifications / Details",
      predefinedOptions: PREDEFINED_PRODUCT_SPECS,
      selectedValues: parseMultiValues(modalDraft.specs, /[,|•]+/),
      customPlaceholder: "",
      customInputId: "invCustomSpecInput",
      showColorSwatches: false,
      emptyHint: "Select predefined fabric & print details or add custom specs.",
    });
  }

  /**
   * Patches a multi-select picker in-place without destroying/remounting
   * the modal DOM — preserves `.jm-modal-card` scroll position natively.
   */
  function patchPickerInPlace(
    pickerKey: "inv-colors" | "inv-specs",
    refocusInputId?: string
  ): void {
    if (!container) return;
    const existing = container.querySelector<HTMLElement>(
      `[data-ms-picker="${pickerKey}"]`
    );
    if (!existing) {
      render();
      return;
    }
    const existingInputVal =
      refocusInputId
        ? ""
        : existing.querySelector<HTMLInputElement>(
            `[data-ms-custom-input="${pickerKey}"]`
          )?.value || "";

    const temp = document.createElement("div");
    temp.innerHTML =
      pickerKey === "inv-colors"
        ? renderColorPickerHtml()
        : renderSpecsPickerHtml();
    const replacement = temp.firstElementChild as HTMLElement | null;
    if (!replacement) return;
    existing.replaceWith(replacement);

    const nextInput = replacement.querySelector<HTMLInputElement>(
      `[data-ms-custom-input="${pickerKey}"]`
    );
    if (nextInput && existingInputVal) {
      nextInput.value = existingInputVal;
    }
    if (refocusInputId) {
      const targetEl = document.getElementById(refocusInputId);
      targetEl?.focus({ preventScroll: true });
    }
  }

  /**
   * Patches the Size Specifications combobox in-place without remounting
   * the modal — prevents any scroll jump during multi-size selection.
   */
  function patchSizeComboboxInPlace(refocusInput = false): void {
    if (!container) return;
    const existing = container.querySelector<HTMLElement>(
      `[data-ms-combobox="inv-sizes"]`
    );
    if (!existing) {
      render();
      return;
    }
    const temp = document.createElement("div");
    temp.innerHTML = renderSizeComboboxHtml();
    const replacement = temp.firstElementChild as HTMLElement | null;
    if (!replacement) return;
    existing.replaceWith(replacement);

    if (refocusInput) {
      const inputEl = document.getElementById(
        "invSizeComboInput"
      ) as HTMLInputElement | null;
      if (inputEl) {
        inputEl.focus({ preventScroll: true });
        const len = inputEl.value.length;
        try {
          inputEl.setSelectionRange(len, len);
        } catch {
          // ignore
        }
      }
    }
  }

  function addCustomSizeFromCombo(raw: string): void {
    const cur = parseMultiValues(modalDraft.sizeInfo, /[,/|•]+/);
    const { next, addedCount } = addCustomMultiValues(cur, raw, /[,/|]+/);
    if (addedCount === 0) {
      if (raw.trim()) {
        ctx.showToast("This size is already selected.");
      }
      return;
    }
    modalDraft.sizeInfo = formatMultiValues(next, ", ");
    sizeComboQuery = "";
    sizeComboOpen = true;
    patchSizeComboboxInPlace(true);
  }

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
        (item.colorInfo || "").toLowerCase().includes(q) ||
        (item.sizeInfo || "").toLowerCase().includes(q) ||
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
                : `<div class="product-thumb-wrap" data-upload-photo-id="${escapeHtml(item.id)}" title="Click to upload product photo">
                    ${renderMiniJerseyThumbHtml({
                      colorway: item.colorInfo,
                      label: item.itemName,
                    })}
                  </div>`;

              return `<tr>
                <td>
                  <div class="product-cell">
                    ${thumbHtml}
                    <div>
                      <strong>${escapeHtml(item.itemName)}</strong>
                      <div style="font-size:0.74rem;color:var(--text-muted);margin-top:2px;">
                        ${escapeHtml(item.productSubcategory || "Stock Jersey")} &bull; Sizes: ${escapeHtml(
                item.sizeInfo || "Assorted"
              )}
                      </div>
                      <div style="margin-top:4px;display:flex;flex-wrap:wrap;align-items:center;gap:5px;">
                        ${renderMultiValueBadgesHtml(item.colorInfo, /[/,|•]+/, true, "Standard")}
                      </div>
                      ${
                        item.description
                          ? `<div style="margin-top:4px;">${renderMultiValueBadgesHtml(
                              item.description,
                              /[,|•]+/,
                              false,
                              ""
                            )}</div>`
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

            ${(() => {
              const nameValid = modalDraft.name.trim().length >= 2;
              const nameErr =
                modalTouched.has("name") && !nameValid
                  ? "Product name is required (at least 2 characters)."
                  : "";
              const qtyNum = Number(modalDraft.qty);
              const qtyValid =
                modalDraft.qty.trim() !== "" &&
                Number.isFinite(qtyNum) &&
                (modalMode === "edit" ? qtyNum >= 0 : qtyNum >= 1);
              const qtyErr =
                modalTouched.has("qty") && !qtyValid
                  ? modalMode === "edit"
                    ? "Enter a stock quantity of 0 or more."
                    : "Enter at least 1 piece to stock."
                  : "";
              const priceNum = Number(modalDraft.price);
              const priceValid =
                modalDraft.price.trim() !== "" &&
                Number.isFinite(priceNum) &&
                priceNum > 0;
              const priceErr =
                modalTouched.has("price") && !priceValid
                  ? "Enter a unit price greater than \u20B10."
                  : "";
              const thresholdHasVal =
                modalDraft.threshold.trim() !== "" &&
                Number(modalDraft.threshold) >= 1;
              return `
            ${
              modalSaveError
                ? `<div id="invModalSaveError" class="verif-limit-warning" style="margin-bottom:10px;background:var(--red-status-bg);border-color:var(--red-status-border);color:var(--red-status-text);" role="alert">${escapeHtml(
                    modalSaveError
                  )}</div>`
                : ""
            }
            <div class="form-grid-2">
              <div class="field">
                <label for="invModalName">Product Name *</label>
                <input type="text" id="invModalName" value="${escapeHtml(
                  modalDraft.name
                )}" placeholder="e.g., Pro Sublimation Basketball Jersey" class="${
                  nameErr ? "input-error" : nameValid ? "input-valid" : ""
                }" ${modalMode === "restock" ? "readonly" : ""} required />
                <span id="invModalNameError" class="field-error-text">${escapeHtml(nameErr)}</span>
              </div>
              <div class="field">
                <label for="invModalCategory">Product Category *</label>
                <select id="invModalCategory" class="input-valid">
                  ${FINISHED_GOODS_CATEGORIES.map(
                    (cat) =>
                      `<option value="${cat}" ${
                        modalDraft.category === cat ? "selected" : ""
                      }>${cat}</option>`
                  ).join("")}
                </select>
              </div>
            </div>

            ${renderSizeComboboxHtml()}

            ${renderColorPickerHtml()}

            ${renderSpecsPickerHtml()}

            <div class="form-grid-3">
              <div class="field">
                <label for="invModalQty">${
                  modalMode === "edit"
                    ? "Stock Quantity (pcs) *"
                    : "Quantity to Stock (pcs) *"
                }</label>
                <input type="number" id="invModalQty" min="${
                  modalMode === "edit" ? "0" : "1"
                }" value="${escapeHtml(modalDraft.qty)}" class="${
                  qtyErr ? "input-error" : qtyValid ? "input-valid" : ""
                }" required />
                <span id="invModalQtyError" class="field-error-text">${escapeHtml(qtyErr)}</span>
              </div>
              <div class="field">
                <label for="invModalPrice">Unit Price (\u20B1) *</label>
                <input type="number" id="invModalPrice" min="1" step="0.01" value="${escapeHtml(
                  modalDraft.price
                )}" class="${
                  priceErr ? "input-error" : priceValid ? "input-valid" : ""
                }" required />
                <span id="invModalPriceError" class="field-error-text">${escapeHtml(priceErr)}</span>
              </div>
              <div class="field">
                <label for="invModalThreshold">Low-Stock Alert</label>
                <input type="number" id="invModalThreshold" min="1" value="${escapeHtml(
                  modalDraft.threshold
                )}" class="${thresholdHasVal ? "input-valid" : ""}" />
              </div>
            </div>`;
            })()}

            <div id="invModalUploadBox" class="upload-box" style="margin-top:4px;">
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
              <button type="button" id="invCancelModalBtn" class="btn btn-light" ${
                isSubmittingRestock ? "disabled" : ""
              }>Cancel</button>
              <button type="submit" id="invSubmitModalBtn" class="btn btn-red" ${
                isSubmittingRestock ? "disabled" : ""
              }>${
                isSubmittingRestock
                  ? "Saving..."
                  : modalMode === "edit"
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
            ${renderStackedJerseysIcon("slate", "sm")}
            <h2>Finished Goods Inventory</h2>
            ${renderInfoTip("Manage ready-to-sell sportswear inventory. Click Restock Products to add new items or replenish existing stock.")}
          </div>
          <div class="toolbar-group">
            ${renderSearchBoxHtml({
              id: "invSearchInput",
              value: searchQuery,
              placeholder: "Search products, color, or specs...",
              extraClass: "search-box-wide",
            })}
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

        ${
          inventoryLoadError
            ? `<div class="verif-limit-warning" style="margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:var(--red-status-bg);border-color:var(--red-status-border);color:var(--red-status-text);" role="alert">
                <span>${escapeHtml(inventoryLoadError)}</span>
                <button type="button" id="invRetryLoadBtn" class="btn btn-light btn-sm" ${
                  isReloadingInventory ? "disabled" : ""
                }>${isReloadingInventory ? "Reloading..." : "Retry Loading"}</button>
              </div>`
            : ""
        }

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

  function hydrateModalDraftFromItem(mode: ModalMode, item?: InventoryItem): void {
    modalTouched.clear();
    modalSaveError = "";
    sizeComboOpen = false;
    sizeComboQuery = "";
    if (mode === "new" || !item) {
      modalDraft = {
        name: "",
        category: "Stock Jersey",
        sizeInfo: "",
        colorInfo: "",
        specs: "",
        qty: "",
        price: "",
        threshold: "",
      };
      return;
    }
    const parsedSizes = parseMultiValues(item.sizeInfo, /[,/|•]+/);
    modalDraft = {
      name: item.itemName || "",
      category: item.productSubcategory || "Stock Jersey",
      sizeInfo: formatMultiValues(parsedSizes, ", "),
      colorInfo: item.colorInfo || "",
      specs: item.description || "",
      qty: mode === "edit" ? String(item.qty ?? 0) : "",
      price: item.unitPrice ? String(item.unitPrice) : "",
      threshold:
        item.lowStockThreshold !== undefined && item.lowStockThreshold !== null
          ? String(item.lowStockThreshold)
          : "",
    };
  }

  function openModal(mode: ModalMode, itemId = ""): void {
    modalMode = mode;
    const stockItems = ctx.state.inventory.filter(
      (i) => i.category === "Stock Apparel"
    );
    targetItemId = itemId || stockItems[0]?.id || "";
    const targetItem = stockItems.find((i) => i.id === targetItemId);
    hydrateModalDraftFromItem(mode, targetItem);
    stagedImage = undefined;
    stagedImageName = undefined;
    modalOpen = true;
    render();
  }

  function closeModal(): void {
    modalOpen = false;
    modalTouched.clear();
    modalSaveError = "";
    sizeComboOpen = false;
    sizeComboQuery = "";
    stagedImage = undefined;
    stagedImageName = undefined;
    render();
  }

  function addCustomEntryForInvPicker(pickerKey: string, raw: string): void {
    if (pickerKey === "inv-colors") {
      const cur = parseMultiValues(modalDraft.colorInfo, /[/,|•]+/);
      const { next, addedCount } = addCustomMultiValues(cur, raw, /[/,|]+/);
      if (addedCount === 0) {
        ctx.showToast("Enter a custom color name (not already selected).");
        return;
      }
      modalDraft.colorInfo = formatMultiValues(next, " / ");
      patchPickerInPlace("inv-colors", "invCustomColorInput");
      return;
    }
    if (pickerKey === "inv-specs") {
      const cur = parseMultiValues(modalDraft.specs, /[,|•]+/);
      const { next, addedCount } = addCustomMultiValues(cur, raw, /[,|]+/);
      if (addedCount === 0) {
        ctx.showToast("Enter a custom specification (not already selected).");
        return;
      }
      modalDraft.specs = formatMultiValues(next, ", ");
      patchPickerInPlace("inv-specs", "invCustomSpecInput");
    }
  }

  // ---------------- Delegated Events ----------------
  container?.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "invSearchInput") {
      searchQuery = target.value;
      render();
      restoreInputFocus("invSearchInput");
    } else if (target.id === "invModalName") {
      modalDraft.name = target.value;
      const valid = target.value.trim().length >= 2;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", modalTouched.has("name") && !valid);
      const errEl = document.getElementById("invModalNameError");
      if (errEl) {
        errEl.textContent =
          modalTouched.has("name") && !valid
            ? "Product name is required (at least 2 characters)."
            : "";
      }
    } else if (target.id === "invSizeComboInput") {
      sizeComboQuery = target.value;
      sizeComboOpen = true;
      patchSizeComboboxInPlace(true);
    } else if (target.id === "invModalQty") {
      modalDraft.qty = target.value;
      const n = Number(target.value);
      const valid =
        target.value.trim() !== "" &&
        Number.isFinite(n) &&
        (modalMode === "edit" ? n >= 0 : n >= 1);
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", modalTouched.has("qty") && !valid);
      const errEl = document.getElementById("invModalQtyError");
      if (errEl) {
        errEl.textContent =
          modalTouched.has("qty") && !valid
            ? modalMode === "edit"
              ? "Enter a stock quantity of 0 or more."
              : "Enter at least 1 piece to stock."
            : "";
      }
    } else if (target.id === "invModalPrice") {
      modalDraft.price = target.value;
      const n = Number(target.value);
      const valid = target.value.trim() !== "" && Number.isFinite(n) && n > 0;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", modalTouched.has("price") && !valid);
      const errEl = document.getElementById("invModalPriceError");
      if (errEl) {
        errEl.textContent =
          modalTouched.has("price") && !valid
            ? "Enter a unit price greater than \u20B10."
            : "";
      }
    } else if (target.id === "invModalThreshold") {
      modalDraft.threshold = target.value;
      target.classList.toggle(
        "input-valid",
        target.value.trim() !== "" && Number(target.value) >= 1
      );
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

  container?.addEventListener("focusout", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "invModalName") {
      modalTouched.add("name");
      const valid = target.value.trim().length >= 2;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
      const errEl = document.getElementById("invModalNameError");
      if (errEl) {
        errEl.textContent = valid
          ? ""
          : "Product name is required (at least 2 characters).";
      }
    } else if (target.id === "invModalQty") {
      modalTouched.add("qty");
      const n = Number(target.value);
      const valid =
        target.value.trim() !== "" &&
        Number.isFinite(n) &&
        (modalMode === "edit" ? n >= 0 : n >= 1);
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
      const errEl = document.getElementById("invModalQtyError");
      if (errEl) {
        errEl.textContent = valid
          ? ""
          : modalMode === "edit"
          ? "Enter a stock quantity of 0 or more."
          : "Enter at least 1 piece to stock.";
      }
    } else if (target.id === "invModalPrice") {
      modalTouched.add("price");
      const n = Number(target.value);
      const valid = target.value.trim() !== "" && Number.isFinite(n) && n > 0;
      target.classList.toggle("input-valid", valid);
      target.classList.toggle("input-error", !valid);
      const errEl = document.getElementById("invModalPriceError");
      if (errEl) {
        errEl.textContent = valid
          ? ""
          : "Enter a unit price greater than \u20B10.";
      }
    }
  });

  container?.addEventListener("focusin", (e) => {
    const target = e.target as HTMLElement;
    if (target.id === "invSizeComboInput" && !sizeComboOpen) {
      sizeComboOpen = true;
      patchSizeComboboxInPlace(true);
    }
  });

  container?.addEventListener("keydown", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "invSizeComboInput") {
      if (e.key === "Enter") {
        e.preventDefault();
        if (target.value.trim()) {
          addCustomSizeFromCombo(target.value);
        } else if (!sizeComboOpen) {
          sizeComboOpen = true;
          patchSizeComboboxInPlace(true);
        }
        return;
      }
      if (e.key === "Escape" && sizeComboOpen) {
        e.preventDefault();
        e.stopPropagation();
        sizeComboOpen = false;
        patchSizeComboboxInPlace(true);
        return;
      }
      if (e.key === "Backspace" && !target.value) {
        const cur = parseMultiValues(modalDraft.sizeInfo, /[,/|•]+/);
        if (cur.length > 0) {
          modalDraft.sizeInfo = formatMultiValues(cur.slice(0, -1), ", ");
          patchSizeComboboxInPlace(true);
        }
        return;
      }
    }
    const pickerKey = target.getAttribute?.("data-ms-custom-input");
    if (pickerKey && e.key === "Enter") {
      e.preventDefault();
      addCustomEntryForInvPicker(pickerKey, target.value);
    }
  });

  container?.addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;

    if (target.id === "invExistingSelect") {
      targetItemId = target.value;
      const found = ctx.state.inventory.find((i) => i.id === targetItemId);
      hydrateModalDraftFromItem("restock", found);
      stagedImage = undefined;
      stagedImageName = undefined;
      render();
      return;
    }

    if (target.id === "invModalCategory") {
      modalDraft.category = target.value;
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
        patchModalPhotoPreviewInPlace(stagedImage, stagedImageName);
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
        const compressed = await compressImageFile(file, 480, 0.8);
        const candidate: InventoryItem = { ...item, imageUrl: compressed };
        if (isSupabaseConfigured()) {
          const session = getOwnerSession();
          if (!session?.userId) {
            ctx.showToast("Your owner session has expired. Please sign in again.");
            return;
          }
          const saveRes = await saveInventoryItemToSupabase({
            personalOwnerId: session.userId,
            item: candidate,
            audit: {
              action: `Updated product photo for "${item.itemName}".`,
              recordAffected: item.itemName,
              previousValue: item.imageUrl ? "Photo set" : "No photo",
              updatedValue: "Photo updated",
              actorName: session.ownerName || "JM Maker Owner/Manager",
            },
          });
          if (!saveRes.success || !saveRes.data) {
            ctx.showToast(
              saveRes.error || "Unable to save product photo to Supabase."
            );
            return;
          }
          Object.assign(item, saveRes.data.item);
        } else {
          item.imageUrl = compressed;
        }
        saveSystemState(ctx.state);
        ctx.refreshAll();
        ctx.showToast(`Photo updated and saved for ${item.itemName}.`);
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

    // Size Specifications multi-select combobox interactions (all in-place, zero scroll jump)
    const comboRemove = target.closest<HTMLElement>("[data-ms-combo-remove]");
    if (comboRemove) {
      e.stopPropagation();
      const val = comboRemove.getAttribute("data-ms-value") || "";
      const next = removeMultiValue(
        parseMultiValues(modalDraft.sizeInfo, /[,/|•]+/),
        val
      );
      modalDraft.sizeInfo = formatMultiValues(next, ", ");
      patchSizeComboboxInPlace(false);
      return;
    }

    const comboOption = target.closest<HTMLElement>("[data-ms-combo-option]");
    if (comboOption) {
      e.stopPropagation();
      const val = comboOption.getAttribute("data-ms-value") || "";
      const next = toggleMultiValue(
        parseMultiValues(modalDraft.sizeInfo, /[,/|•]+/),
        val
      );
      modalDraft.sizeInfo = formatMultiValues(next, ", ");
      sizeComboQuery = "";
      sizeComboOpen = true;
      patchSizeComboboxInPlace(false);
      return;
    }

    const comboAddCustom = target.closest<HTMLElement>(
      "[data-ms-combo-add-custom]"
    );
    if (comboAddCustom) {
      e.stopPropagation();
      const val = comboAddCustom.getAttribute("data-ms-value") || sizeComboQuery;
      addCustomSizeFromCombo(val);
      return;
    }

    const comboToggle = target.closest<HTMLElement>("[data-ms-combo-toggle]");
    if (comboToggle) {
      e.stopPropagation();
      sizeComboOpen = !sizeComboOpen;
      patchSizeComboboxInPlace(sizeComboOpen);
      return;
    }

    const comboControl = target.closest<HTMLElement>("[data-ms-combo-control]");
    if (comboControl) {
      if (!sizeComboOpen) {
        sizeComboOpen = true;
        patchSizeComboboxInPlace(true);
      } else {
        document
          .getElementById("invSizeComboInput")
          ?.focus({ preventScroll: true });
      }
      return;
    }

    if (sizeComboOpen && !target.closest('[data-ms-combobox="inv-sizes"]')) {
      sizeComboOpen = false;
      patchSizeComboboxInPlace(false);
    }

    const msToggle = target.closest<HTMLElement>("[data-ms-toggle]");
    if (msToggle) {
      const key = msToggle.getAttribute("data-ms-toggle") || "";
      const val = msToggle.getAttribute("data-ms-value") || "";
      if (key === "inv-colors") {
        const next = toggleMultiValue(
          parseMultiValues(modalDraft.colorInfo, /[/,|•]+/),
          val
        );
        modalDraft.colorInfo = formatMultiValues(next, " / ");
        patchPickerInPlace("inv-colors");
        return;
      }
      if (key === "inv-specs") {
        const next = toggleMultiValue(
          parseMultiValues(modalDraft.specs, /[,|•]+/),
          val
        );
        modalDraft.specs = formatMultiValues(next, ", ");
        patchPickerInPlace("inv-specs");
        return;
      }
    }

    const msRemove = target.closest<HTMLElement>("[data-ms-remove]");
    if (msRemove) {
      const key = msRemove.getAttribute("data-ms-remove") || "";
      const val = msRemove.getAttribute("data-ms-value") || "";
      if (key === "inv-colors") {
        const next = removeMultiValue(
          parseMultiValues(modalDraft.colorInfo, /[/,|•]+/),
          val
        );
        modalDraft.colorInfo = formatMultiValues(next, " / ");
        patchPickerInPlace("inv-colors");
        return;
      }
      if (key === "inv-specs") {
        const next = removeMultiValue(
          parseMultiValues(modalDraft.specs, /[,|•]+/),
          val
        );
        modalDraft.specs = formatMultiValues(next, ", ");
        patchPickerInPlace("inv-specs");
        return;
      }
    }

    const msAdd = target.closest<HTMLElement>("[data-ms-add]");
    if (msAdd) {
      const key = msAdd.getAttribute("data-ms-add") || "";
      const inputEl = container.querySelector<HTMLInputElement>(
        `[data-ms-custom-input="${key}"]`
      );
      if (inputEl) {
        addCustomEntryForInvPicker(key, inputEl.value);
      }
      return;
    }

    if (target.closest("#invRetryLoadBtn")) {
      void reloadInventoryFromSupabase();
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

      let auditDbId: string | undefined;
      if (isSupabaseConfigured()) {
        const session = getOwnerSession();
        if (!session?.userId) {
          ctx.showToast("Your owner session has expired. Please sign in again.");
          return;
        }
        const delRes = await deleteInventoryItemInSupabase({
          personalOwnerId: session.userId,
          item,
          actorName: session.ownerName || "JM Maker Owner/Manager",
        });
        if (!delRes.success) {
          ctx.showToast(
            delRes.error || "Failed to delete product from Supabase database."
          );
          return;
        }
        auditDbId = delRes.data?.auditDbId;
      }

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
      if (auditDbId && ctx.state.auditLogs[0]) {
        ctx.state.auditLogs[0].id = auditDbId;
      }
      saveSystemState(ctx.state);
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
      const nextQty = prev + delta;
      const nextStatus = computeStockStatus(nextQty, item.lowStockThreshold ?? 10);
      const candidate: InventoryItem = {
        ...item,
        qty: nextQty,
        status: nextStatus,
      };
      const movCode = nextUniqueMovementCode();
      let movDbId: string | undefined;

      if (isSupabaseConfigured()) {
        const session = getOwnerSession();
        if (!session?.userId) {
          ctx.showToast("Your owner session has expired. Please sign in again.");
          return;
        }
        const saveRes = await saveInventoryItemToSupabase({
          personalOwnerId: session.userId,
          item: candidate,
          movement: {
            movementCode: movCode,
            movementType: "Manual Adjustment",
            qtyChange: delta,
            previousQty: prev,
            newQty: nextQty,
            referenceCode: item.id,
            reason: "Quick stock adjustment",
            actorName: session.ownerName || "JM Maker Owner/Manager",
          },
        });
        if (!saveRes.success || !saveRes.data) {
          ctx.showToast(
            saveRes.error || "Unable to save stock adjustment to Supabase."
          );
          return;
        }
        Object.assign(item, saveRes.data.item);
        movDbId = saveRes.data.movementDbId;
      } else {
        item.qty = nextQty;
        item.status = nextStatus;
      }

      const movEntry = recordInventoryMovement(ctx.state, {
        inventoryItemId: item.id,
        itemName: item.itemName,
        movementType: "Manual Adjustment",
        qtyChange: delta,
        previousQty: prev,
        newQty: item.qty,
        referenceCode: item.id,
        reason: "Quick stock adjustment",
      });
      movEntry.movementCode = movCode;
      movEntry.id = movCode;
      if (movDbId) movEntry.dbId = movDbId;

      if (item.status === "Low Stock" || item.status === "Out of Stock") {
        pushNotification(ctx.state, {
          title: `${item.status} — ${item.itemName}`,
          message: `${item.itemName} now has ${item.qty} pcs remaining.`,
          category: "Inventory",
          severity: item.qty === 0 ? "urgent" : "warning",
          targetPage: "inventory",
        });
      }

      saveSystemState(ctx.state);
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

    modalTouched.add("name");
    modalTouched.add("qty");
    modalTouched.add("price");

    // Capture any un-clicked custom text left in size / color / spec inputs before saving
    const pendingSize = (
      (document.getElementById("invSizeComboInput") as HTMLInputElement | null)
        ?.value ?? sizeComboQuery
    ).trim();
    if (pendingSize) {
      const { next } = addCustomMultiValues(
        parseMultiValues(modalDraft.sizeInfo, /[,/|•]+/),
        pendingSize,
        /[,/|]+/
      );
      modalDraft.sizeInfo = formatMultiValues(next, ", ");
      sizeComboQuery = "";
    }
    const pendingColor = (
      document.getElementById("invCustomColorInput") as HTMLInputElement | null
    )?.value.trim();
    if (pendingColor) {
      const { next } = addCustomMultiValues(
        parseMultiValues(modalDraft.colorInfo, /[/,|•]+/),
        pendingColor,
        /[/,|]+/
      );
      modalDraft.colorInfo = formatMultiValues(next, " / ");
    }
    const pendingSpec = (
      document.getElementById("invCustomSpecInput") as HTMLInputElement | null
    )?.value.trim();
    if (pendingSpec) {
      const { next } = addCustomMultiValues(
        parseMultiValues(modalDraft.specs, /[,|•]+/),
        pendingSpec,
        /[,|]+/
      );
      modalDraft.specs = formatMultiValues(next, ", ");
    }

    const name = (
      (document.getElementById("invModalName") as HTMLInputElement | null)?.value ??
      modalDraft.name
    ).trim();
    const category =
      (document.getElementById("invModalCategory") as HTMLSelectElement | null)
        ?.value || modalDraft.category || "Stock Jersey";
    const sizeInfo = modalDraft.sizeInfo.trim() || "Assorted";
    const colorInfo = modalDraft.colorInfo.trim() || "Standard";
    const specs = modalDraft.specs.trim();
    const qty = Number(
      (document.getElementById("invModalQty") as HTMLInputElement | null)?.value ||
        modalDraft.qty ||
        "0"
    );
    const price = Number(
      (document.getElementById("invModalPrice") as HTMLInputElement | null)?.value ||
        modalDraft.price ||
        "0"
    );
    const rawThreshold = (
      (document.getElementById("invModalThreshold") as HTMLInputElement | null)
        ?.value ?? modalDraft.threshold
    ).trim();
    const threshold =
      rawThreshold !== "" ? Math.max(1, Number(rawThreshold) || 10) : 10;

    if (!name || name.length < 2) {
      render();
      ctx.showToast("Please enter the product name (at least 2 characters).");
      return;
    }
    if (!Number.isFinite(price) || price <= 0) {
      render();
      ctx.showToast("Please enter a valid unit price greater than \u20B10.");
      return;
    }
    if (modalMode !== "edit" && qty < 1) {
      render();
      ctx.showToast("Quantity to stock must be at least 1 pc.");
      return;
    }
    if (modalMode === "edit" && qty < 0) {
      render();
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
      setModalSavingUi(true, "");

      const persistCandidate = async (
        candidate: InventoryItem,
        movementMeta:
          | {
              movementCode: string;
              movementType: InventoryMovementType;
              qtyChange: number;
              previousQty: number;
              newQty: number;
              referenceCode: string;
              reason: string;
            }
          | undefined,
        auditMeta: {
          action: string;
          recordAffected: string;
          previousValue: string;
          updatedValue: string;
        }
      ): Promise<{
        ok: boolean;
        savedItem?: InventoryItem;
        movementDbId?: string;
        auditDbId?: string;
      }> => {
        if (!isSupabaseConfigured()) {
          return { ok: true, savedItem: candidate };
        }
        const session = getOwnerSession();
        if (!session?.userId) {
          const msg =
            "Your owner session has expired. Please sign in again to save products.";
          setModalSavingUi(false, msg);
          ctx.showToast(msg);
          return { ok: false };
        }
        const actorName = session.ownerName || "JM Maker Owner/Manager";
        const dbRes = await saveInventoryItemToSupabase({
          personalOwnerId: session.userId,
          item: candidate,
          movement: movementMeta ? { ...movementMeta, actorName } : undefined,
          audit: { ...auditMeta, actorName },
        });
        if (!dbRes.success || !dbRes.data) {
          const errMsg =
            dbRes.error ||
            "Failed to save product to Supabase database. Please check your connection and try again.";
          setModalSavingUi(false, errMsg);
          ctx.showToast(errMsg);
          return { ok: false };
        }
        return {
          ok: true,
          savedItem: dbRes.data.item,
          movementDbId: dbRes.data.movementDbId,
          auditDbId: dbRes.data.auditDbId,
        };
      };

      if (modalMode === "edit") {
        const existing = ctx.state.inventory.find((i) => i.id === targetItemId);
        if (!existing) {
          setModalSavingUi(false, "Selected product was not found.");
          return;
        }
        const prevQty = existing.qty;
        const candidate: InventoryItem = {
          ...existing,
          itemName: name,
          productSubcategory: category,
          sizeInfo,
          colorInfo,
          description: specs,
          unitPrice: price,
          lowStockThreshold: threshold,
          qty,
          status: computeStockStatus(qty, threshold),
          imageUrl: stagedImage || existing.imageUrl,
        };
        const movCode = qty !== prevQty ? nextUniqueMovementCode() : undefined;
        const movMeta =
          qty !== prevQty && movCode
            ? {
                movementCode: movCode,
                movementType: "Manual Adjustment" as InventoryMovementType,
                qtyChange: qty - prevQty,
                previousQty: prevQty,
                newQty: qty,
                referenceCode: existing.id,
                reason: "Product details updated",
              }
            : undefined;
        const auditMeta = {
          action: `Updated finished product "${candidate.itemName}" (${qty} pcs, ${formatPeso(price, true)}).`,
          recordAffected: candidate.itemName,
          previousValue: `${prevQty} pcs`,
          updatedValue: `${qty} pcs`,
        };

        const persisted = await persistCandidate(candidate, movMeta, auditMeta);
        if (!persisted.ok || !persisted.savedItem) return;

        Object.assign(existing, persisted.savedItem);
        if (movMeta) {
          const movEntry = recordInventoryMovement(ctx.state, {
            inventoryItemId: existing.id,
            itemName: existing.itemName,
            movementType: movMeta.movementType,
            qtyChange: movMeta.qtyChange,
            previousQty: movMeta.previousQty,
            newQty: movMeta.newQty,
            referenceCode: movMeta.referenceCode,
            reason: movMeta.reason,
          });
          movEntry.movementCode = movMeta.movementCode;
          movEntry.id = movMeta.movementCode;
          if (persisted.movementDbId) movEntry.dbId = persisted.movementDbId;
        }
        appendAuditLog(ctx.state, "Inventory", auditMeta.action, {
          actionType: "inventory_update",
          recordAffected: auditMeta.recordAffected,
          previousValue: auditMeta.previousValue,
          updatedValue: auditMeta.updatedValue,
        });
        if (persisted.auditDbId && ctx.state.auditLogs[0]) {
          ctx.state.auditLogs[0].id = persisted.auditDbId;
        }

        inventoryLoadError = "";
        saveSystemState(ctx.state);
        closeModal();
        ctx.refreshAll();
        ctx.showToast(`Product "${existing.itemName}" updated and saved.`);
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
        const nextQty = prevQty + qty;
        const candidate: InventoryItem = {
          ...existingMatch,
          qty: nextQty,
          unitPrice: price,
          productSubcategory: category,
          sizeInfo,
          colorInfo,
          description: specs || existingMatch.description,
          lowStockThreshold: threshold,
          status: computeStockStatus(nextQty, threshold),
          imageUrl: stagedImage || existingMatch.imageUrl,
        };
        const movCode = nextUniqueMovementCode();
        const movMeta = {
          movementCode: movCode,
          movementType: "Restock" as InventoryMovementType,
          qtyChange: qty,
          previousQty: prevQty,
          newQty: nextQty,
          referenceCode: existingMatch.id,
          reason: `Restocked +${qty} pcs`,
        };
        const auditMeta = {
          action: `Restocked ${existingMatch.itemName} (+${qty} pcs -> ${nextQty} pcs).`,
          recordAffected: existingMatch.itemName,
          previousValue: `${prevQty} pcs`,
          updatedValue: `${nextQty} pcs`,
        };

        const persisted = await persistCandidate(candidate, movMeta, auditMeta);
        if (!persisted.ok || !persisted.savedItem) return;

        Object.assign(existingMatch, persisted.savedItem);
        const movEntry = recordInventoryMovement(ctx.state, {
          inventoryItemId: existingMatch.id,
          itemName: existingMatch.itemName,
          movementType: movMeta.movementType,
          qtyChange: movMeta.qtyChange,
          previousQty: movMeta.previousQty,
          newQty: existingMatch.qty,
          referenceCode: movMeta.referenceCode,
          reason: movMeta.reason,
        });
        movEntry.movementCode = movMeta.movementCode;
        movEntry.id = movMeta.movementCode;
        if (persisted.movementDbId) movEntry.dbId = persisted.movementDbId;

        appendAuditLog(ctx.state, "Inventory", auditMeta.action, {
          actionType: "inventory_update",
          recordAffected: auditMeta.recordAffected,
          previousValue: auditMeta.previousValue,
          updatedValue: auditMeta.updatedValue,
        });
        if (persisted.auditDbId && ctx.state.auditLogs[0]) {
          ctx.state.auditLogs[0].id = persisted.auditDbId;
        }

        inventoryLoadError = "";
        saveSystemState(ctx.state);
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
      )}-${Date.now().toString().slice(-4)}`;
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
      const movCode = nextUniqueMovementCode();
      const movMeta = {
        movementCode: movCode,
        movementType: "Initial Stock" as InventoryMovementType,
        qtyChange: qty,
        previousQty: 0,
        newQty: qty,
        referenceCode: sku,
        reason: "Added via Restock Products",
      };
      const auditMeta = {
        action: `Added finished product "${name}" (${qty} pcs @ ${formatPeso(price, true)}).`,
        recordAffected: name,
        previousValue: "0 pcs",
        updatedValue: `${qty} pcs`,
      };

      const persisted = await persistCandidate(newItem, movMeta, auditMeta);
      if (!persisted.ok || !persisted.savedItem) return;

      ctx.state.inventory.unshift(persisted.savedItem);
      const movEntry = recordInventoryMovement(ctx.state, {
        inventoryItemId: persisted.savedItem.id,
        itemName: persisted.savedItem.itemName,
        movementType: movMeta.movementType,
        qtyChange: movMeta.qtyChange,
        previousQty: 0,
        newQty: persisted.savedItem.qty,
        referenceCode: persisted.savedItem.id,
        reason: movMeta.reason,
      });
      movEntry.movementCode = movMeta.movementCode;
      movEntry.id = movMeta.movementCode;
      if (persisted.movementDbId) movEntry.dbId = persisted.movementDbId;

      appendAuditLog(ctx.state, "Inventory", auditMeta.action, {
        actionType: "inventory_update",
        recordAffected: auditMeta.recordAffected,
        previousValue: auditMeta.previousValue,
        updatedValue: auditMeta.updatedValue,
      });
      if (persisted.auditDbId && ctx.state.auditLogs[0]) {
        ctx.state.auditLogs[0].id = persisted.auditDbId;
      }

      inventoryLoadError = "";
      saveSystemState(ctx.state);
      closeModal();
      ctx.refreshAll();
      ctx.showToast(
        `Added "${persisted.savedItem.itemName}" (${persisted.savedItem.qty} pcs) to Finished Goods Inventory.`
      );
    } catch (err) {
      logError("Inventory", "Unexpected error saving Finished Goods product.", err);
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Unexpected error while saving product. Please try again.";
      setModalSavingUi(false, msg);
      ctx.showToast(msg);
    } finally {
      isSubmittingRestock = false;
    }
  });

  return { render };
}
