// ============================================================================
// JM MAKER SPORTSWEAR — FINISHED GOODS INVENTORY MODULE
// Overhauled per adviser feedback:
//   - Removed "Record Finished Goods Sale" feature
//   - Replaced separate restock panel with single "+ Restock Apparels" button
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
  PREDEFINED_PRODUCT_SPECS,
  removeMultiValue,
  renderMultiSelectPickerHtml,
  renderMultiValueBadgesHtml,
  toggleMultiValue,
} from "../components/multiSelectPicker";
import {
  normalizeCustomSizeCode,
  sortSizeCodes,
  STANDARD_SIZES,
} from "../config/constants";
import { isSupabaseConfigured } from "../lib/supabaseClient";
import { getOwnerSession } from "../services/authService";
import {
  removeImageFromSupabaseStorage,
  uploadImageToSupabaseStorage,
} from "../services/storageService";
import { isUuid } from "../services/supabaseMappers";
import {
  deleteInventoryItemInSupabase,
  fetchInventoryItemsFromSupabase,
  recordWalkInStockSaleInSupabase,
  restockInventoryItemBySizeInSupabase,
  saveInventoryItemToSupabase,
} from "../services/supabaseRepository";
import {
  appendAuditLog,
  hasDuplicatePaymentReference,
  normalizePaymentRef,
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
import { logError } from "../utils/logger";
import type { ModuleContext } from "./moduleTypes";

type StockFilter = "ALL" | "In Stock" | "Low Stock" | "Out of Stock";
type ModalMode = "new" | "restock" | "edit";

const FINISHED_GOODS_CATEGORIES = [
  "Hats",
  "Socks",
  "Shirts",
  "Uniforms",
  "Jackets",
  "Other Apparel",
  "Stock Jersey",
  "Basketball Jersey",
  "Team Polo Shirt",
  "Sublimation Shorts",
  "Training Shirt",
  "General Apparel",
];

const DEFAULT_RESTOCK_SIZES: readonly string[] = STANDARD_SIZES;

function validateSizeQtyString(raw: string): {
  valid: boolean;
  value: number;
  error: string;
} {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") {
    return { valid: true, value: 0, error: "" };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: 0,
      error: "Whole number >= 0 only",
    };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > 100000) {
    return {
      valid: false,
      value: 0,
      error: "Must be 0–100,000",
    };
  }
  return { valid: true, value: n, error: "" };
}

function createRestockIdempotencyKey(itemId: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `rst_${itemId || "new"}_${Date.now()}_${rand}`;
}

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
  let modalSizeList: string[] = [...DEFAULT_RESTOCK_SIZES];
  let modalSizeQtyMap: Record<string, string> = {
    XS: "0",
    S: "0",
    M: "0",
    L: "0",
    XL: "0",
    XXL: "0",
  };
  let sizeMatrixEditedInEditMode = false;
  let restockIdempotencyKey = "";
  let modalSaveError = "";
  let inventoryLoadError = "";
  let isReloadingInventory = false;
  let stagedImage: string | undefined;
  let stagedImageName: string | undefined;
  let modalImageRemoved = false;
  let isUploadingModalImage = false;
  let pendingPhotoItemId: string | null = null;
  let showMovements = false;
  let isSubmittingRestock = false;
  let saleModalOpen = false;
  let saleItemId = "";
  let saleSizeCode = "";
  let saleQty = 1;
  let saleBuyerName = "";
  let saleMethod: PaymentMethod = "Cash";
  let saleRefNumber = "";
  let saleRemarks = "";
  let isSubmittingSale = false;

  function isOneSizeProduct(category = modalDraft.category, name = modalDraft.name): boolean {
    return (
      /^(hats?|socks?)$/i.test(category.trim()) ||
      /\b(hats?|socks?)\b/i.test(name.trim())
    );
  }

  function updateModalSizeMode(
    category: string,
    name: string,
    item?: InventoryItem
  ): boolean {
    const shouldBeOneSize = isOneSizeProduct(category, name);
    const currentlyOneSize =
      modalSizeList.length === 1 && modalSizeList[0] === "ONE SIZE";

    if (shouldBeOneSize) {
      if (currentlyOneSize) return false;
      const currentTotal = modalSizeList.reduce((total, size) => {
        const quantity = validateSizeQtyString(modalSizeQtyMap[size] ?? "0");
        return total + (quantity.valid ? quantity.value : 0);
      }, 0);
      const existingTotal =
        modalMode === "edit" && item
          ? Object.values(item.sizeBreakdown || {}).reduce(
              (total, quantity) => total + Math.max(0, Number(quantity) || 0),
              0
            )
          : 0;
      const oneSizeQuantity =
        modalMode === "edit" && item
          ? existingTotal || item.qty
          : currentTotal;
      modalSizeList = ["ONE SIZE"];
      modalSizeQtyMap = { "ONE SIZE": String(oneSizeQuantity) };
      return true;
    }

    // Already in multi-size mode: preserve custom sizes and entered quantities
    if (!currentlyOneSize) return false;

    const sizes = new Set<string>(DEFAULT_RESTOCK_SIZES);
    for (const size of Object.keys(item?.sizeBreakdown || {})) {
      const clean = size.trim().toUpperCase();
      if (clean && clean !== "ONE SIZE") sizes.add(clean);
    }
    modalSizeList = sortSizeCodes(Array.from(sizes));
    const updatedQtyMap: Record<string, string> = {};
    for (const size of modalSizeList) {
      const existingQuantity = item?.sizeBreakdown?.[size];
      updatedQtyMap[size] =
        modalSizeQtyMap[size] ??
        (modalMode === "edit" && existingQuantity !== undefined
          ? String(existingQuantity)
          : "0");
    }
    modalSizeQtyMap = updatedQtyMap;
    return true;
  }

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
    const actionsEl = uploadBox.querySelector<HTMLElement>(".upload-actions");
    if (leftEl) {
      leftEl.innerHTML = `${
        imgSrc
          ? `<img src="${escapeHtml(imgSrc)}" alt="Preview" class="upload-thumb" data-preview-src="${escapeHtml(
              imgSrc
            )}" data-preview-title="Product Photo" />`
          : `<button type="button" class="upload-placeholder-icon" data-inv-trigger-photo title="Upload product photo" aria-label="Upload product photo">+</button>`
      }
      <div class="upload-meta">
        <span class="upload-title">Product Photo</span>
        <span class="upload-sub">${escapeHtml(
          isUploadingModalImage
            ? "Uploading to storage..."
            : fileName || "JPG, PNG, WEBP (max 5 MB)"
        )}</span>
      </div>`;
    }
    if (actionsEl) {
      actionsEl.innerHTML = `
        <button type="button" id="invModalPickImgBtn" class="btn btn-light btn-sm" ${
          isUploadingModalImage ? "disabled" : ""
        }>${isUploadingModalImage ? "Uploading..." : imgSrc ? "Replace" : "Upload"}</button>
        ${
          imgSrc && !isUploadingModalImage
            ? `<button type="button" id="invModalRemoveImgBtn" class="btn btn-danger-outline btn-sm">Remove</button>`
            : ""
        }
      `;
    }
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

  function computeSizeAllocationSummary(existingItem?: InventoryItem): {
    totalEntered: number;
    hasInvalidCell: boolean;
    invalidDetails: string[];
    cleanQuantities: Record<string, number>;
    activeParts: string[];
    activeSizeCodes: string[];
    currentTotal: number;
    projectedTotal: number;
  } {
    let totalEntered = 0;
    let hasInvalidCell = false;
    const invalidDetails: string[] = [];
    const cleanQuantities: Record<string, number> = {};
    const activeParts: string[] = [];
    const activeSizeCodes: string[] = [];

    for (const sz of modalSizeList) {
      const check = validateSizeQtyString(modalSizeQtyMap[sz] ?? "0");
      if (!check.valid) {
        hasInvalidCell = true;
        invalidDetails.push(`${sz}: ${check.error}`);
      } else {
        cleanQuantities[sz] = check.value;
        if (check.value > 0) {
          totalEntered += check.value;
          activeSizeCodes.push(sz);
          activeParts.push(
            modalMode === "restock"
              ? `${sz}: +${check.value}`
              : `${sz}: ${check.value}`
          );
        }
      }
    }

    const currentTotal = existingItem ? existingItem.qty : 0;
    const projectedTotal =
      modalMode === "restock" ? currentTotal + totalEntered : totalEntered;

    return {
      totalEntered,
      hasInvalidCell,
      invalidDetails,
      cleanQuantities,
      activeParts,
      activeSizeCodes,
      currentTotal,
      projectedTotal,
    };
  }

  function renderSizeBreakdownMatrixHtml(existingItem?: InventoryItem): string {
    const summary = computeSizeAllocationSummary(existingItem);
    const isRestock = modalMode === "restock";
    const isEdit = modalMode === "edit";
    const isOneSize = isOneSizeProduct();
    const isLegacyUntracked = Boolean(
      existingItem &&
        existingItem.qty > 0 &&
        (!existingItem.sizeBreakdown ||
          Object.keys(existingItem.sizeBreakdown).length === 0)
    );

    const cellsHtml = modalSizeList
      .map((sz) => {
        const rawVal = modalSizeQtyMap[sz] ?? "0";
        const check = validateSizeQtyString(rawVal);
        const curSizeQty = existingItem?.sizeBreakdown?.[sz] ?? 0;
        const isCustom = !DEFAULT_RESTOCK_SIZES.includes(sz);
        const cls = !check.valid
          ? "input-error"
          : check.value > 0
          ? "input-valid"
          : "";
        return `
          <div class="field size-cell" style="margin-bottom:0;">
            <label for="invSizeQty_${escapeHtml(sz)}" style="display:flex;align-items:center;justify-content:center;gap:4px;">
              <span>${escapeHtml(sz)}</span>
              ${
                isCustom
                  ? `<button type="button" data-remove-custom-size="${escapeHtml(
                      sz
                    )}" title="Remove custom size ${escapeHtml(
                      sz
                    )}" style="border:none;background:transparent;color:var(--brand-red);cursor:pointer;font-size:0.78rem;padding:0 2px;line-height:1;">&times;</button>`
                  : ""
              }
            </label>
            ${
              isRestock
                ? `<div style="font-size:0.66rem;color:var(--text-muted);text-align:center;margin-bottom:2px;">Cur: <strong>${curSizeQty}</strong></div>`
                : ""
            }
            <input
              type="number"
              id="invSizeQty_${escapeHtml(sz)}"
              data-inv-size-qty="${escapeHtml(sz)}"
              min="0"
              step="1"
              inputmode="numeric"
              value="${escapeHtml(rawVal)}"
              class="${cls}"
              aria-label="${escapeHtml(sz)} ${
          isRestock ? "additional stock" : "stock quantity"
        }"
            />
            ${
              !check.valid
                ? `<span class="field-error-text" style="font-size:0.66rem;text-align:center;">${escapeHtml(
                    check.error
                  )}</span>`
                : ""
            }
          </div>
        `;
      })
      .join("");

    const matrixTitle = isRestock
      ? isOneSize
        ? "Restock Quantity (ONE SIZE)"
        : "Restock Quantity by Size (XS – XXL)"
      : isEdit
      ? isOneSize
        ? "Stock Quantity (ONE SIZE)"
        : "Stock Quantity by Size (XS – XXL)"
      : isOneSize
        ? "Initial Stock (ONE SIZE)"
        : "Initial Stock by Size (XS – XXL)";

    const badgeText = isRestock
      ? `Total Restock: +${summary.totalEntered} pcs`
      : `Total Stock: ${summary.totalEntered} pcs`;

    const summaryLine = isRestock
      ? summary.totalEntered > 0
        ? `Adding <strong>+${summary.totalEntered} pcs</strong> (${escapeHtml(
            summary.activeParts.join(" • ")
          )}) &bull; Current: <strong>${summary.currentTotal} pcs</strong> &rarr; New Total: <strong style="color:var(--green-text);">${summary.projectedTotal} pcs</strong>`
        : `Enter additional pieces per size above (Current total: <strong>${summary.currentTotal} pcs</strong>).`
      : isEdit && isLegacyUntracked && !sizeMatrixEditedInEditMode
      ? `Current total: <strong>${summary.currentTotal} pcs</strong>. Enter per-size stock above to update.`
      : summary.totalEntered > 0
      ? `Total Allocated: <strong>${summary.totalEntered} pcs</strong> (${escapeHtml(
          summary.activeParts.join(" • ")
        )})`
      : `Enter stock quantities for one or more sizes above (Total: <strong>0 pcs</strong>).`;

    const showZeroError =
      modalTouched.has("qty") &&
      !summary.hasInvalidCell &&
      modalMode !== "edit" &&
      summary.totalEntered < 1;

    return `
      <div class="size-matrix-box" data-inv-size-matrix>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <span class="matrix-title" style="margin:0;">${matrixTitle} *</span>
          <span id="invSizeTotalBadge" class="status-pill ${
            summary.hasInvalidCell
              ? "status-out"
              : summary.totalEntered > 0
              ? "status-available"
              : "status-pending"
          }">${badgeText}</span>
        </div>

        <div class="size-grid">
          ${cellsHtml}
        </div>

        ${
          isOneSize
            ? ""
            : `<div class="ms-custom-row" style="margin-top:8px;">
                <input
                  type="text"
                  id="invAddCustomSizeInput"
                  placeholder="Add custom size (e.g., 3XL, 4XL, FREE)..."
                  maxlength="20"
                />
                <button type="button" id="invAddCustomSizeBtn" class="btn btn-light btn-sm">+ Add Size</button>
              </div>`
        }

        <div id="invSizeTotalSummary" style="margin-top:8px;font-size:0.77rem;color:var(--text-secondary);background:var(--bg-card);border:1px solid var(--border-color);border-radius:8px;padding:7px 10px;line-height:1.45;">
          ${summaryLine}
        </div>
        <div id="invSizeMatrixError" class="field-error-text" style="margin-top:4px;">${
          summary.hasInvalidCell
            ? escapeHtml(`Invalid size quantity (${summary.invalidDetails.join("; ")}).`)
            : showZeroError
            ? "Enter a quantity of at least 1 in a size; adding a size label alone does not add stock."
            : ""
        }</div>
      </div>
    `;
  }

  function patchSizeMatrixInPlace(existingItem?: InventoryItem): void {
    if (!container) return;
    const existingEl = container.querySelector<HTMLElement>(
      "[data-inv-size-matrix]"
    );
    if (!existingEl) return;
    const temp = document.createElement("div");
    temp.innerHTML = renderSizeBreakdownMatrixHtml(existingItem);
    const replacement = temp.firstElementChild as HTMLElement | null;
    if (replacement) existingEl.replaceWith(replacement);
  }

  function updateSizeSummaryLiveInPlace(existingItem?: InventoryItem): void {
    const summary = computeSizeAllocationSummary(existingItem);
    const badgeEl = document.getElementById("invSizeTotalBadge");
    const summaryEl = document.getElementById("invSizeTotalSummary");
    const errEl = document.getElementById("invSizeMatrixError");
    const isRestock = modalMode === "restock";

    if (badgeEl) {
      badgeEl.textContent = isRestock
        ? `Total Restock: +${summary.totalEntered} pcs`
        : `Total Stock: ${summary.totalEntered} pcs`;
      badgeEl.className = `status-pill ${
        summary.hasInvalidCell
          ? "status-out"
          : summary.totalEntered > 0
          ? "status-available"
          : "status-pending"
      }`;
    }

    if (summaryEl) {
      if (isRestock) {
        summaryEl.innerHTML =
          summary.totalEntered > 0
            ? `Adding <strong>+${summary.totalEntered} pcs</strong> (${escapeHtml(
                summary.activeParts.join(" • ")
              )}) &bull; Current: <strong>${summary.currentTotal} pcs</strong> &rarr; New Total: <strong style="color:var(--green-text);">${summary.projectedTotal} pcs</strong>`
            : `Enter additional pieces per size above (Current total: <strong>${summary.currentTotal} pcs</strong>).`;
      } else {
        summaryEl.innerHTML =
          summary.totalEntered > 0
            ? `Total Allocated: <strong>${summary.totalEntered} pcs</strong> (${escapeHtml(
                summary.activeParts.join(" • ")
              )})`
            : `Enter stock quantities for one or more sizes above (Total: <strong>0 pcs</strong>).`;
      }
    }

    if (errEl) {
      if (summary.hasInvalidCell) {
        errEl.textContent = `Invalid size quantity (${summary.invalidDetails.join("; ")}).`;
      } else if (
        modalTouched.has("qty") &&
        modalMode !== "edit" &&
        summary.totalEntered < 1
      ) {
        errEl.textContent =
          "Enter a quantity of at least 1 in a size; adding a size label alone does not add stock.";
      } else {
        errEl.textContent = "";
      }
    }
  }

  function addCustomSizeToMatrix(raw: string): void {
    if (isOneSizeProduct()) {
      ctx.showToast("Hats and socks use ONE SIZE and cannot have custom sizes.", "advisory");
      return;
    }
    const clean = normalizeCustomSizeCode(raw);
    if (!clean) {
      ctx.showToast("Enter a custom size label (e.g., 3XL, 4XL, FREE).", "advisory");
      return;
    }
    if (modalSizeList.includes(clean)) {
      ctx.showToast(`Size ${clean} is already in the size grid.`, "advisory");
      return;
    }
    modalSizeList = sortSizeCodes([...modalSizeList, clean]);
    modalSizeQtyMap[clean] = "0";
    const activeItem =
      modalMode === "edit" || modalMode === "restock"
        ? ctx.state.inventory.find((i) => i.id === targetItemId)
        : undefined;
    patchSizeMatrixInPlace(activeItem);
    document
      .getElementById(`invSizeQty_${clean}`)
      ?.focus({ preventScroll: true });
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
      customPlaceholder: "Add custom spec (e.g., Mesh Side Panel)...",
      customInputId: "invCustomSpecInput",
      showColorSwatches: false,
      emptyHint: "Select fabric & print details or add custom specs.",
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
                ? `<div class="product-thumb-wrap" data-preview-src="${escapeHtml(item.imageUrl)}" data-preview-title="${escapeHtml(item.itemName)}" title="View product photo">
                    <img src="${escapeHtml(item.imageUrl)}" alt="${escapeHtml(item.itemName)}" />
                  </div>`
                : `<button type="button" class="product-thumb-wrap" data-upload-photo-id="${escapeHtml(item.id)}" title="Click (+) to upload product photo" aria-label="Upload photo for ${escapeHtml(item.itemName)}" style="position:relative;border:none;background:transparent;padding:0;cursor:pointer;">
                    ${renderMiniJerseyThumbHtml({
                      colorway: item.colorInfo,
                      label: item.itemName,
                    })}
                    <span class="product-thumb-upload-badge" aria-hidden="true">+</span>
                  </button>`;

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
                      ${
                        item.sizeBreakdown &&
                        Object.keys(item.sizeBreakdown).length > 0
                          ? `<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;">
                              ${sortSizeCodes(Object.keys(item.sizeBreakdown))
                                .filter((sz) => (item.sizeBreakdown?.[sz] ?? 0) > 0)
                                .map(
                                  (sz) =>
                                    `<span class="module-tag tag-blue" style="font-size:0.68rem;padding:1px 6px;">${escapeHtml(
                                      sz
                                    )}: ${item.sizeBreakdown?.[sz] ?? 0}</span>`
                                )
                                .join("")}
                            </div>`
                          : ""
                      }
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
              ? 'No finished goods products yet. Click <strong>+ Restock Apparels</strong> to add inventory.'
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
                : "Restock Apparels"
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

            ${renderSizeBreakdownMatrixHtml(activeModalItem)}

            ${renderColorPickerHtml()}

            ${renderSpecsPickerHtml()}

            <div class="form-grid-2">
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
                <label for="invModalThreshold">Low-Stock Alert Threshold</label>
                <input type="number" id="invModalThreshold" min="1" value="${escapeHtml(
                  modalDraft.threshold
                )}" placeholder="10" class="${thresholdHasVal ? "input-valid" : ""}" />
              </div>
            </div>`;
            })()}

            ${(() => {
              const currentModalImg =
                stagedImage || (!modalImageRemoved ? activeModalItem?.imageUrl : undefined);
              return `<div id="invModalUploadBox" class="upload-box" style="margin-top:4px;">
              <input type="file" id="invModalImageInput" accept="image/jpeg,image/png,image/webp" hidden />
              <div class="upload-left">
                ${
                  currentModalImg
                    ? `<img src="${escapeHtml(
                        currentModalImg
                      )}" alt="Preview" class="upload-thumb" data-preview-src="${escapeHtml(
                        currentModalImg
                      )}" data-preview-title="Product Photo" />`
                    : `<button type="button" class="upload-placeholder-icon" data-inv-trigger-photo title="Upload product photo" aria-label="Upload product photo">+</button>`
                }
                <div class="upload-meta">
                  <span class="upload-title">Product Photo</span>
                  <span class="upload-sub">${escapeHtml(
                    isUploadingModalImage
                      ? "Uploading to storage..."
                      : stagedImageName ||
                          (currentModalImg ? "Saved photo attached" : "JPG, PNG, WEBP (max 5 MB)")
                  )}</span>
                </div>
              </div>
              <div class="upload-actions">
                <button type="button" id="invModalPickImgBtn" class="btn btn-light btn-sm" ${
                  isUploadingModalImage ? "disabled" : ""
                }>${
                  isUploadingModalImage
                    ? "Uploading..."
                    : currentModalImg
                    ? "Replace"
                    : "Upload"
                }</button>
                ${
                  currentModalImg && !isUploadingModalImage
                    ? `<button type="button" id="invModalRemoveImgBtn" class="btn btn-danger-outline btn-sm">Remove</button>`
                    : ""
                }
              </div>
            </div>`;
            })()}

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
                  ? "Confirm Apparel Restock"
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
          </div>
          <div class="toolbar-group inv-primary-actions">
            <button type="button" id="openRecordFgSaleBtn" class="btn btn-light btn-sm" ${
              blankItems.filter((i) => i.qty > 0).length === 0 ? "disabled" : ""
            }>
              Record Finished Goods Sale
            </button>
            <button type="button" id="openRestockModalBtn" class="btn btn-red btn-sm">
              + Restock Apparels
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

        <div class="inv-filter-toolbar">
          <div class="toolbar-group">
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
          ${renderSearchBoxHtml({
            id: "invSearchInput",
            value: searchQuery,
            placeholder: "Search products, color, or specs...",
            extraClass: "search-box-wide",
          })}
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
        const saleSizeEntries = selItem.sizeBreakdown
          ? sortSizeCodes(Object.keys(selItem.sizeBreakdown))
              .map((sz) => [sz, selItem.sizeBreakdown?.[sz] ?? 0] as const)
              .filter(([, q]) => q > 0)
          : [];
        if (saleSizeEntries.length > 0) {
          if (!saleSizeEntries.some(([sz]) => sz === saleSizeCode)) {
            saleSizeCode = saleSizeEntries[0][0];
          }
        } else {
          saleSizeCode = "";
        }
        const saleMaxQty =
          saleSizeCode && selItem.sizeBreakdown?.[saleSizeCode]
            ? selItem.sizeBreakdown[saleSizeCode]
            : selItem.qty;
        const clampedQty = Math.min(saleMaxQty, Math.max(1, saleQty));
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

                ${
                  saleSizeEntries.length > 0
                    ? `<div class="field">
                        <label for="invSaleSizeSelect">Select Size *</label>
                        <select id="invSaleSizeSelect" required>
                          ${saleSizeEntries
                            .map(
                              ([sz, q]) =>
                                `<option value="${escapeHtml(sz)}" ${
                                  sz === saleSizeCode ? "selected" : ""
                                }>${escapeHtml(sz)} &mdash; ${q} pc${
                                  q === 1 ? "" : "s"
                                } available</option>`
                            )
                            .join("")}
                        </select>
                      </div>`
                    : ""
                }

                <div class="form-grid-2">
                  <div class="field">
                    <label for="invSaleBuyerInput">Customer Name</label>
                    <input type="text" id="invSaleBuyerInput" value="${escapeHtml(
                      saleBuyerName
                    )}" placeholder="Walk-In Customer" />
                  </div>
                  <div class="field">
                    <label for="invSaleQtyInput">Quantity Sold (Max ${saleMaxQty}) *</label>
                    <input type="number" id="invSaleQtyInput" min="1" max="${saleMaxQty}" step="1" value="${clampedQty}" required />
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
    saleSizeCode = "";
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
    sizeMatrixEditedInEditMode = false;
    restockIdempotencyKey = createRestockIdempotencyKey(item?.id || "new");

    const sizeSet = new Set<string>(DEFAULT_RESTOCK_SIZES);
    if (item?.sizeBreakdown) {
      for (const sz of Object.keys(item.sizeBreakdown)) {
        const clean = sz.trim().toUpperCase();
        if (clean) sizeSet.add(clean);
      }
    }
    if (item?.sizeInfo) {
      for (const tok of parseMultiValues(item.sizeInfo, /[,/|•]+/)) {
        const clean = tok.trim().toUpperCase();
        if (clean && clean !== "ASSORTED" && clean.length <= 16) {
          sizeSet.add(clean);
        }
      }
    }
    modalSizeList = sortSizeCodes(Array.from(sizeSet));
    modalSizeQtyMap = {};
    for (const sz of modalSizeList) {
      if (mode === "edit" && item?.sizeBreakdown && item.sizeBreakdown[sz] !== undefined) {
        modalSizeQtyMap[sz] = String(item.sizeBreakdown[sz]);
      } else {
        modalSizeQtyMap[sz] = "0";
      }
    }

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
      updateModalSizeMode(modalDraft.category, modalDraft.name);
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
    updateModalSizeMode(modalDraft.category, modalDraft.name, item);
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
    modalImageRemoved = false;
    isUploadingModalImage = false;
    modalOpen = true;
    render();
  }

  function closeModal(): void {
    modalOpen = false;
    modalTouched.clear();
    modalSaveError = "";
    stagedImage = undefined;
    stagedImageName = undefined;
    modalImageRemoved = false;
    isUploadingModalImage = false;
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
    } else if (target.hasAttribute("data-inv-size-qty")) {
      const sz = target.getAttribute("data-inv-size-qty") || "";
      if (sz) {
        modalSizeQtyMap[sz] = target.value;
        if (modalMode === "edit") sizeMatrixEditedInEditMode = true;
        const check = validateSizeQtyString(target.value);
        target.classList.toggle("input-error", !check.valid);
        target.classList.toggle("input-valid", check.valid && check.value > 0);
        const activeItem =
          modalMode === "edit" || modalMode === "restock"
            ? ctx.state.inventory.find((i) => i.id === targetItemId)
            : undefined;
        updateSizeSummaryLiveInPlace(activeItem);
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
      const maxQ =
        saleSizeCode && sel?.sizeBreakdown?.[saleSizeCode]
          ? sel.sizeBreakdown[saleSizeCode]
          : sel
          ? sel.qty
          : 1;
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
    } else if (target.hasAttribute("data-inv-size-qty")) {
      modalTouched.add("qty");
      const sz = target.getAttribute("data-inv-size-qty") || "";
      const check = validateSizeQtyString(target.value);
      if (check.valid && target.value.trim() === "") {
        target.value = "0";
        if (sz) modalSizeQtyMap[sz] = "0";
      }
      target.classList.toggle("input-error", !check.valid);
      target.classList.toggle("input-valid", check.valid && check.value > 0);
      const activeItem =
        modalMode === "edit" || modalMode === "restock"
          ? ctx.state.inventory.find((i) => i.id === targetItemId)
          : undefined;
      updateSizeSummaryLiveInPlace(activeItem);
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

  container?.addEventListener("keydown", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "invAddCustomSizeInput" && e.key === "Enter") {
      e.preventDefault();
      addCustomSizeToMatrix(target.value);
      return;
    }
    const pickerKey = target.getAttribute?.("data-ms-custom-input");
    if (pickerKey && e.key === "Enter") {
      e.preventDefault();
      addCustomEntryForInvPicker(pickerKey, target.value);
    }
  });

  container?.addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;

    if (target.id === "invModalName") {
      modalDraft.name = target.value;
      const activeItem =
        modalMode === "edit" || modalMode === "restock"
          ? ctx.state.inventory.find((i) => i.id === targetItemId)
          : undefined;
      if (updateModalSizeMode(modalDraft.category, modalDraft.name, activeItem)) {
        render();
      }
      return;
    }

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
      const activeItem =
        modalMode === "edit" || modalMode === "restock"
          ? ctx.state.inventory.find((i) => i.id === targetItemId)
          : undefined;
      updateModalSizeMode(modalDraft.category, modalDraft.name, activeItem);
      render();
      return;
    }

    if (target.id === "invSaleItemSelect") {
      saleItemId = target.value;
      saleSizeCode = "";
      saleQty = 1;
      render();
      return;
    }

    if (target.id === "invSaleSizeSelect") {
      saleSizeCode = target.value;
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
      const inputEl = target as HTMLInputElement;
      const file = inputEl.files?.[0];
      inputEl.value = "";
      if (!file) return;
      const existingItem =
        modalMode === "edit" || modalMode === "restock"
          ? ctx.state.inventory.find((i) => i.id === targetItemId)
          : undefined;
      isUploadingModalImage = true;
      patchModalPhotoPreviewInPlace(
        stagedImage || (!modalImageRemoved ? existingItem?.imageUrl : undefined),
        file.name
      );
      try {
        const upRes = await uploadImageToSupabaseStorage({
          file,
          folder: "products",
          maxDimension: 720,
          quality: 0.84,
        });
        if (!upRes.success || !upRes.url) {
          ctx.showToast(
            upRes.error || "Failed to upload product photo. Use JPG, PNG, or WEBP (max 5 MB).",
            "error"
          );
          return;
        }
        stagedImage = upRes.url;
        stagedImageName = upRes.fileName || file.name;
        modalImageRemoved = false;
        ctx.showToast(`Product photo "${stagedImageName}" ready.`, "success");
      } catch (err) {
        logError("Inventory", "Failed to upload product photo.", err);
        ctx.showToast("Failed to process image. Use JPG, PNG, or WEBP (max 5 MB).", "error");
      } finally {
        isUploadingModalImage = false;
        patchModalPhotoPreviewInPlace(
          stagedImage || (!modalImageRemoved ? existingItem?.imageUrl : undefined),
          stagedImageName
        );
      }
      return;
    }

    if (target.id === "invQuickPhotoInput" && pendingPhotoItemId) {
      const inputEl = target as HTMLInputElement;
      const file = inputEl.files?.[0];
      inputEl.value = "";
      const item = ctx.state.inventory.find((i) => i.id === pendingPhotoItemId);
      pendingPhotoItemId = null;
      if (!file || !item) return;
      try {
        const upRes = await uploadImageToSupabaseStorage({
          file,
          folder: "products",
          maxDimension: 720,
          quality: 0.84,
        });
        if (!upRes.success || !upRes.url) {
          ctx.showToast(upRes.error || "Unable to upload product photo.", "error");
          return;
        }
        const candidate: InventoryItem = { ...item, imageUrl: upRes.url };
        if (isSupabaseConfigured()) {
          const session = getOwnerSession();
          if (!session?.userId) {
            ctx.showToast("Your owner session has expired. Please sign in again.", "error");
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
              saveRes.error || "Unable to save product photo to Supabase.",
              "error"
            );
            return;
          }
          Object.assign(item, saveRes.data.item);
        } else {
          item.imageUrl = upRes.url;
        }
        saveSystemState(ctx.state);
        ctx.refreshAll();
        ctx.showToast(`Photo uploaded and saved for ${item.itemName}.`, "success");
      } catch (err) {
        logError("Inventory", "Quick photo upload failed.", err);
        ctx.showToast("Unable to upload image.", "error");
      }
    }
  });

  container?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;

    if (handleImagePreviewClick(target, ctx.openImagePreview, "Product Photo")) {
      return;
    }

    if (target.closest("#invAddCustomSizeBtn")) {
      const inp = document.getElementById(
        "invAddCustomSizeInput"
      ) as HTMLInputElement | null;
      if (inp) {
        addCustomSizeToMatrix(inp.value);
      }
      return;
    }

    const removeSizeBtn = target.closest<HTMLElement>("[data-remove-custom-size]");
    if (removeSizeBtn) {
      const sz = removeSizeBtn.getAttribute("data-remove-custom-size") || "";
      if (sz && !DEFAULT_RESTOCK_SIZES.includes(sz)) {
        modalSizeList = modalSizeList.filter((s) => s !== sz);
        delete modalSizeQtyMap[sz];
        const activeItem =
          modalMode === "edit" || modalMode === "restock"
            ? ctx.state.inventory.find((i) => i.id === targetItemId)
            : undefined;
        patchSizeMatrixInPlace(activeItem);
      }
      return;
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

    if (
      target.closest("#invModalPickImgBtn") ||
      target.closest("[data-inv-trigger-photo]")
    ) {
      if (!isUploadingModalImage) {
        document.getElementById("invModalImageInput")?.click();
      }
      return;
    }

    if (target.closest("#invModalRemoveImgBtn")) {
      if (stagedImage) {
        void removeImageFromSupabaseStorage(stagedImage);
      }
      stagedImage = undefined;
      stagedImageName = undefined;
      modalImageRemoved = true;
      patchModalPhotoPreviewInPlace(undefined, undefined);
      ctx.showToast("Product photo removed.", "info");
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

      const selectedSize =
        (
          document.getElementById("invSaleSizeSelect") as HTMLSelectElement | null
        )?.value || saleSizeCode || "";
      const maxSaleStock =
        selectedSize && item.sizeBreakdown?.[selectedSize] !== undefined
          ? item.sizeBreakdown[selectedSize]
          : item.qty;

      const qtyVal = Math.floor(
        Number(
          (document.getElementById("invSaleQtyInput") as HTMLInputElement | null)
            ?.value || saleQty
        ) || 0
      );
      if (qtyVal < 1 || qtyVal > maxSaleStock) {
        ctx.showToast(
          `Enter a quantity between 1 and ${maxSaleStock} pcs available${
            selectedSize ? ` (Size ${selectedSize})` : ""
          }.`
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
      const normRef = method === "Cash" ? "" : normalizePaymentRef(refNum);
      if (method === "GCash" && normRef.length < 4) {
        ctx.showToast(
          "Enter the GCash reference number (at least 4 characters)."
        );
        return;
      }
      if (normRef && normRef.length < 4) {
        ctx.showToast(
          "Payment reference number must be at least 4 characters."
        );
        return;
      }
      if (normRef && hasDuplicatePaymentReference(ctx.state, normRef)) {
        ctx.showToast(
          `Duplicate reference number "${normRef}" already exists in verified records.`
        );
        return;
      }
      const notes =
        (
          document.getElementById("invSaleRemarksInput") as HTMLInputElement | null
        )?.value.trim() || "";
      const totalAmt = roundCurrency(qtyVal * (item.unitPrice || 0));

      isSubmittingSale = true;
      try {
        const confirmed = await ctx.confirmAction({
          title: "Confirm Finished Goods Sale",
          message: `Record Finished Goods sale of ${qtyVal} pcs "${item.itemName}"${
            selectedSize ? ` (Size ${selectedSize})` : ""
          } to ${buyer} for ${formatPeso(totalAmt, true)} via ${method}?`,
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
            referenceNumber: normRef || null,
            sizeCode: selectedSize || null,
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
          referenceNumber: normRef || undefined,
          remarks: notes || undefined,
          sizeCode: selectedSize || undefined,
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

    // Sync any latest size input values straight from DOM before validating
    container
      .querySelectorAll<HTMLInputElement>("[data-inv-size-qty]")
      .forEach((inp) => {
        const sz = inp.getAttribute("data-inv-size-qty") || "";
        if (sz) modalSizeQtyMap[sz] = inp.value;
      });

    // Capture any un-clicked custom text left in color / spec inputs before saving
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
    const colorInfo = modalDraft.colorInfo.trim() || "Standard";
    const specs = modalDraft.specs.trim();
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

    const activeExistingItem =
      modalMode === "edit" || modalMode === "restock"
        ? ctx.state.inventory.find((i) => i.id === targetItemId)
        : undefined;
    const sizeSummary = computeSizeAllocationSummary(activeExistingItem);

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
    if (sizeSummary.hasInvalidCell) {
      render();
      ctx.showToast(
        `Invalid stock quantity (${sizeSummary.invalidDetails.join("; ")}).`
      );
      return;
    }
    if (modalMode !== "edit" && sizeSummary.totalEntered < 1) {
      render();
      ctx.showToast(
        "Enter a quantity of at least 1 in a size; adding a size label alone does not add stock."
      );
      return;
    }

    const qty = sizeSummary.totalEntered;
    const oneSizeProduct = isOneSizeProduct(category, name);
    const derivedSizeInfo = oneSizeProduct
      ? "ONE SIZE"
      : sizeSummary.activeSizeCodes.length > 0
        ? sizeSummary.activeSizeCodes.join(", ")
        : activeExistingItem?.sizeInfo || "Assorted";
    const sizeSummaryLabel =
      sizeSummary.activeParts.length > 0
        ? sizeSummary.activeParts.join(", ")
        : derivedSizeInfo;

    const isLegacyUntrackedEdit = Boolean(
      modalMode === "edit" &&
        activeExistingItem &&
        activeExistingItem.qty > 0 &&
        (!activeExistingItem.sizeBreakdown ||
          Object.keys(activeExistingItem.sizeBreakdown).length === 0) &&
        !sizeMatrixEditedInEditMode
    );
    const effectiveEditQty = isLegacyUntrackedEdit
      ? activeExistingItem!.qty
      : qty;

    const confirmMsg =
      modalMode === "edit"
        ? `Save updated details for "${name}" (${effectiveEditQty} pcs${
            !isLegacyUntrackedEdit && sizeSummary.activeParts.length > 0
              ? ` • ${sizeSummaryLabel}`
              : ""
          } at ${formatPeso(price, true)})?`
        : modalMode === "restock"
        ? `Add +${qty} pcs restock to "${name}" (${sizeSummaryLabel}) at ${formatPeso(
            price,
            true
          )}?`
        : `Add "${name}" (${qty} pcs • ${sizeSummaryLabel} at ${formatPeso(
            price,
            true
          )}) to Finished Goods Inventory?`;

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

    const activeIdempotencyKey =
      restockIdempotencyKey || createRestockIdempotencyKey(targetItemId || "new");

    try {
      setModalSavingUi(true, "");

      const persistMetadataOnly = async (
        candidate: InventoryItem,
        auditMeta?: {
          action: string;
          recordAffected: string;
          previousValue: string;
          updatedValue: string;
        }
      ): Promise<{ ok: boolean; savedItem?: InventoryItem; auditDbId?: string }> => {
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
          audit: auditMeta ? { ...auditMeta, actorName } : undefined,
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
        const nextSizeBreakdown: Record<string, number> = {};
        for (const [k, v] of Object.entries(sizeSummary.cleanQuantities)) {
          if (v > 0) nextSizeBreakdown[k] = v;
        }

        const resolvedEditImg = modalImageRemoved
          ? undefined
          : stagedImage || existing.imageUrl;

        const candidate: InventoryItem = {
          ...existing,
          itemName: name,
          productSubcategory: category,
          sizeInfo: isLegacyUntrackedEdit ? existing.sizeInfo : derivedSizeInfo,
          colorInfo,
          description: specs,
          unitPrice: price,
          lowStockThreshold: threshold,
          qty: isLegacyUntrackedEdit ? existing.qty : prevQty,
          status: computeStockStatus(effectiveEditQty, threshold),
          imageUrl: resolvedEditImg,
        };

        const persisted = await persistMetadataOnly(
          candidate,
          isLegacyUntrackedEdit
            ? {
                action: `Updated finished product "${candidate.itemName}" (${effectiveEditQty} pcs, ${formatPeso(price, true)}).`,
                recordAffected: candidate.itemName,
                previousValue: `${prevQty} pcs`,
                updatedValue: `${effectiveEditQty} pcs`,
              }
            : undefined
        );
        if (!persisted.ok || !persisted.savedItem) return;

        const prevBreakdown = existing.sizeBreakdown
          ? { ...existing.sizeBreakdown }
          : undefined;
        Object.assign(existing, persisted.savedItem);
        if (prevBreakdown) {
          existing.sizeBreakdown = prevBreakdown;
        }

        if (!isLegacyUntrackedEdit) {
          if (isSupabaseConfigured() && isUuid(existing.dbId)) {
            const setSizeQuantities: Record<string, number> = {
              ...sizeSummary.cleanQuantities,
            };
            for (const prevSize of Object.keys(prevBreakdown || {})) {
              const cleanPrevSize = prevSize.trim().toUpperCase();
              if (cleanPrevSize && !(cleanPrevSize in setSizeQuantities)) {
                setSizeQuantities[cleanPrevSize] = 0;
              }
            }

            const sizeRpc = await restockInventoryItemBySizeInSupabase({
              inventoryItemId: existing.dbId,
              sizeQuantities: setSizeQuantities,
              mode: "set",
              unitPrice: price,
              lowStockThreshold: threshold,
              reason: "Product stock updated by size",
              idempotencyKey: activeIdempotencyKey,
            });
            if (!sizeRpc.success || !sizeRpc.data) {
              const errMsg =
                sizeRpc.error || "Failed to save per-size stock in Supabase.";
              setModalSavingUi(false, errMsg);
              ctx.showToast(errMsg);
              return;
            }
            existing.qty = sizeRpc.data.newQty;
            existing.sizeInfo = sizeRpc.data.sizeInfo;
            existing.sizeBreakdown =
              Object.keys(sizeRpc.data.sizeBreakdown).length > 0
                ? sizeRpc.data.sizeBreakdown
                : undefined;
            existing.status = sizeRpc.data.status;
            if (sizeRpc.data.movementCode && existing.qty !== prevQty) {
              const movEntry = recordInventoryMovement(ctx.state, {
                inventoryItemId: existing.id,
                itemName: existing.itemName,
                movementType: "Manual Adjustment",
                qtyChange: existing.qty - prevQty,
                previousQty: prevQty,
                newQty: existing.qty,
                referenceCode: existing.id,
                reason: `Updated stock by size (${sizeSummaryLabel})`,
              });
              movEntry.movementCode = sizeRpc.data.movementCode;
              movEntry.id = sizeRpc.data.movementCode;
            }
          } else {
            existing.qty = qty;
            existing.sizeInfo = derivedSizeInfo;
            existing.sizeBreakdown =
              Object.keys(nextSizeBreakdown).length > 0
                ? nextSizeBreakdown
                : undefined;
            existing.status = computeStockStatus(qty, threshold);
            if (qty !== prevQty) {
              recordInventoryMovement(ctx.state, {
                inventoryItemId: existing.id,
                itemName: existing.itemName,
                movementType: "Manual Adjustment",
                qtyChange: qty - prevQty,
                previousQty: prevQty,
                newQty: qty,
                referenceCode: existing.id,
                reason: `Updated stock by size (${sizeSummaryLabel})`,
              });
            }
          }
        }

        inventoryLoadError = "";
        saveSystemState(ctx.state);
        closeModal();
        ctx.refreshAll();
        ctx.showToast(
          `Product "${existing.itemName}" updated (${existing.qty} pcs).`
        );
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
        const metadataChanged =
          existingMatch.productSubcategory !== category ||
          existingMatch.colorInfo !== colorInfo ||
          (specs && existingMatch.description !== specs) ||
          Boolean(stagedImage) ||
          modalImageRemoved;

        if (metadataChanged) {
          const metaRes = await persistMetadataOnly({
            ...existingMatch,
            productSubcategory: category,
            colorInfo,
            description: specs || existingMatch.description,
            unitPrice: price,
            lowStockThreshold: threshold,
            imageUrl: modalImageRemoved
              ? undefined
              : stagedImage || existingMatch.imageUrl,
          });
          if (!metaRes.ok || !metaRes.savedItem) return;
          Object.assign(existingMatch, metaRes.savedItem);
        }

        if (isSupabaseConfigured() && isUuid(existingMatch.dbId)) {
          const rpcRes = await restockInventoryItemBySizeInSupabase({
            inventoryItemId: existingMatch.dbId,
            sizeQuantities: sizeSummary.cleanQuantities,
            mode: "add",
            unitPrice: price,
            lowStockThreshold: threshold,
            reason: `Restocked by size`,
            idempotencyKey: activeIdempotencyKey,
          });
          if (!rpcRes.success || !rpcRes.data) {
            const errMsg =
              rpcRes.error || "Failed to restock product by size in Supabase.";
            setModalSavingUi(false, errMsg);
            ctx.showToast(errMsg);
            return;
          }
          existingMatch.qty = rpcRes.data.newQty;
          existingMatch.unitPrice = price;
          existingMatch.lowStockThreshold = threshold;
          existingMatch.sizeInfo = rpcRes.data.sizeInfo;
          existingMatch.sizeBreakdown = rpcRes.data.sizeBreakdown;
          existingMatch.status = rpcRes.data.status;

          const movEntry = recordInventoryMovement(ctx.state, {
            inventoryItemId: existingMatch.id,
            itemName: existingMatch.itemName,
            movementType: "Restock",
            qtyChange: rpcRes.data.delta,
            previousQty: prevQty,
            newQty: rpcRes.data.newQty,
            referenceCode: existingMatch.id,
            reason: `Restocked by size (${sizeSummaryLabel})`,
          });
          if (rpcRes.data.movementCode) {
            movEntry.movementCode = rpcRes.data.movementCode;
            movEntry.id = rpcRes.data.movementCode;
          }
        } else {
          const mergedBreakdown: Record<string, number> = {
            ...(existingMatch.sizeBreakdown || {}),
          };
          for (const [sz, addQ] of Object.entries(sizeSummary.cleanQuantities)) {
            if (addQ > 0) {
              mergedBreakdown[sz] = (mergedBreakdown[sz] || 0) + addQ;
            }
          }
          const nextQty = prevQty + qty;
          existingMatch.qty = nextQty;
          existingMatch.unitPrice = price;
          existingMatch.lowStockThreshold = threshold;
          existingMatch.sizeBreakdown = mergedBreakdown;
          existingMatch.sizeInfo = sortSizeCodes(
            Object.keys(mergedBreakdown).filter((k) => mergedBreakdown[k] > 0)
          ).join(", ");
          existingMatch.status = computeStockStatus(nextQty, threshold);
          recordInventoryMovement(ctx.state, {
            inventoryItemId: existingMatch.id,
            itemName: existingMatch.itemName,
            movementType: "Restock",
            qtyChange: qty,
            previousQty: prevQty,
            newQty: nextQty,
            referenceCode: existingMatch.id,
            reason: `Restocked by size (${sizeSummaryLabel})`,
          });
        }

        inventoryLoadError = "";
        saveSystemState(ctx.state);
        closeModal();
        ctx.refreshAll();
        ctx.showToast(
          `Restocked "${existingMatch.itemName}" (+${qty} pcs: ${sizeSummaryLabel}). New stock: ${existingMatch.qty} pcs.`
        );
        return;
      }

      // Brand new Finished Goods product with size breakdown
      const sku = `INV-FG-${String(ctx.state.inventory.length + 1).padStart(
        3,
        "0"
      )}-${Date.now().toString().slice(-4)}`;
      const initialBreakdown: Record<string, number> = {};
      for (const [sz, q] of Object.entries(sizeSummary.cleanQuantities)) {
        if (q > 0) initialBreakdown[sz] = q;
      }

      const newItem: InventoryItem = {
        id: sku,
        itemName: name,
        category: "Stock Apparel",
        productSubcategory: category,
        sizeInfo: derivedSizeInfo,
        colorInfo,
        description: specs,
        qty: isSupabaseConfigured() ? 0 : qty,
        unitPrice: price,
        lowStockThreshold: threshold,
        imageUrl: stagedImage,
        sizeBreakdown: initialBreakdown,
        status: computeStockStatus(qty, threshold),
      };

      const persisted = await persistMetadataOnly(newItem);
      if (!persisted.ok || !persisted.savedItem) return;

      const finalItem = persisted.savedItem;

      if (isSupabaseConfigured() && isUuid(finalItem.dbId)) {
        const sizeRpc = await restockInventoryItemBySizeInSupabase({
          inventoryItemId: finalItem.dbId,
          sizeQuantities: sizeSummary.cleanQuantities,
          mode: "set",
          unitPrice: price,
          lowStockThreshold: threshold,
          reason: "Added via Restock Apparels (by size)",
          idempotencyKey: activeIdempotencyKey,
        });
        if (!sizeRpc.success || !sizeRpc.data) {
          const errMsg =
            sizeRpc.error ||
            "Product created, but saving per-size stock failed. Retry to allocate sizes.";
          setModalSavingUi(false, errMsg);
          ctx.showToast(errMsg);
          return;
        }
        finalItem.qty = sizeRpc.data.newQty;
        finalItem.sizeInfo = sizeRpc.data.sizeInfo;
        finalItem.sizeBreakdown = sizeRpc.data.sizeBreakdown;
        finalItem.status = sizeRpc.data.status;

        ctx.state.inventory.unshift(finalItem);
        const movEntry = recordInventoryMovement(ctx.state, {
          inventoryItemId: finalItem.id,
          itemName: finalItem.itemName,
          movementType: "Initial Stock",
          qtyChange: finalItem.qty,
          previousQty: 0,
          newQty: finalItem.qty,
          referenceCode: finalItem.id,
          reason: `Added via Restock Apparels (${sizeSummaryLabel})`,
        });
        if (sizeRpc.data.movementCode) {
          movEntry.movementCode = sizeRpc.data.movementCode;
          movEntry.id = sizeRpc.data.movementCode;
        }
      } else {
        finalItem.qty = qty;
        finalItem.sizeBreakdown = initialBreakdown;
        finalItem.status = computeStockStatus(qty, threshold);
        ctx.state.inventory.unshift(finalItem);
        recordInventoryMovement(ctx.state, {
          inventoryItemId: finalItem.id,
          itemName: finalItem.itemName,
          movementType: "Initial Stock",
          qtyChange: qty,
          previousQty: 0,
          newQty: qty,
          referenceCode: finalItem.id,
          reason: `Added via Restock Apparels (${sizeSummaryLabel})`,
        });
      }

      inventoryLoadError = "";
      saveSystemState(ctx.state);
      closeModal();
      ctx.refreshAll();
      ctx.showToast(
        `Added "${finalItem.itemName}" (${finalItem.qty} pcs • ${sizeSummaryLabel}) to Finished Goods Inventory.`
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
