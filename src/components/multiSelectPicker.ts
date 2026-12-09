// ============================================================================
// JM MAKER SPORTSWEAR — REUSABLE MULTI-SELECT CHIP PICKER + CUSTOM ADDER
// Supports predefined multi-select options + adding custom entries while
// serializing cleanly to/from existing PostgreSQL text columns with zero
// schema breakage or data loss.
// ============================================================================

import { escapeHtml } from "../utils/dom";

export const PREDEFINED_PRODUCT_SIZES: readonly string[] = [
  "XS",
  "S",
  "M",
  "L",
  "XL",
  "XXL",
  "XXXL",
  "XXXXL",
];

export const PREDEFINED_JERSEY_COLORS: readonly string[] = [
  "Red",
  "Black",
  "White",
  "Gold",
  "Navy Blue",
  "Royal Blue",
  "Green",
  "Yellow",
  "Gray",
  "Maroon",
  "Orange",
  "Purple",
];

export const PREDEFINED_PRODUCT_SPECS: readonly string[] = [
  "Breathable Drifit Mesh",
  "Full Sublimation Print",
  "Quick-Dry Sports Fabric",
  "Anti-Fade Ink",
  "Reinforced Athletic Stitching",
  "V-Neck",
  "Round Neck",
  "Polo Collar",
  "Lightweight Athletic Cut",
];

export const PREDEFINED_DESIGN_SPECS: readonly string[] = [
  "V-Neck",
  "Round Neck",
  "Polo Collar",
  "Chest Crest",
  "Back Print",
  "Sleeve Stripes",
  "Player Name & Number",
  "Side Panels",
];

const COLOR_SWATCH_MAP: Record<string, string> = {
  red: "#c62828",
  black: "#18181b",
  white: "#ffffff",
  gold: "#d97706",
  "navy blue": "#1e3a8a",
  "royal blue": "#2563eb",
  blue: "#2563eb",
  green: "#15803d",
  yellow: "#eab308",
  gray: "#6b7280",
  grey: "#6b7280",
  maroon: "#7f1d1d",
  orange: "#ea580c",
  purple: "#7e22ce",
  pink: "#db2777",
  teal: "#0d9488",
};

const PLACEHOLDER_DEFAULTS = new Set([
  "standard",
  "standard colorway",
  "assorted",
  "none",
  "n/a",
]);

/**
 * Parses a persisted string (e.g., "Red / Black / Gold" or "V-Neck, Chest Crest")
 * into a clean, deduplicated array of selected values.
 */
export function parseMultiValues(
  raw: string | undefined | null,
  separatorRegex: RegExp = /[/,|•]+/
): string[] {
  const cleaned = String(raw || "").trim();
  if (!cleaned) return [];
  if (PLACEHOLDER_DEFAULTS.has(cleaned.toLowerCase())) return [];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of cleaned.split(separatorRegex)) {
    const item = part.trim().replace(/\s+/g, " ");
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/**
 * Serializes a list of selected values back to a clean, human-readable string
 * for PostgreSQL persistence and display.
 */
export function formatMultiValues(
  values: string[],
  separator: " / " | ", " = ", "
): string {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const v of values) {
    const item = String(v || "").trim().replace(/\s+/g, " ");
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique.join(separator);
}

/** Toggles a value in a multi-select list (case-insensitive deduplication). */
export function toggleMultiValue(current: string[], value: string): string[] {
  const clean = value.trim().replace(/\s+/g, " ");
  if (!clean) return current;
  const targetKey = clean.toLowerCase();
  const exists = current.some((v) => v.toLowerCase() === targetKey);
  if (exists) {
    return current.filter((v) => v.toLowerCase() !== targetKey);
  }
  return [...current, clean];
}

/** Adds one or more custom entries (supports comma/slash-separated quick entry). */
export function addCustomMultiValues(
  current: string[],
  rawInput: string,
  separatorRegex: RegExp = /[/,|]+/
): { next: string[]; addedCount: number } {
  const incoming = parseMultiValues(rawInput, separatorRegex);
  if (incoming.length === 0) return { next: current, addedCount: 0 };
  const existingKeys = new Set(current.map((v) => v.toLowerCase()));
  const next = [...current];
  let addedCount = 0;
  for (const item of incoming) {
    const key = item.toLowerCase();
    if (!existingKeys.has(key)) {
      existingKeys.add(key);
      next.push(item);
      addedCount += 1;
    }
  }
  return { next, addedCount };
}

/** Removes a specific value from a multi-select list (case-insensitive). */
export function removeMultiValue(current: string[], value: string): string[] {
  const targetKey = value.trim().toLowerCase();
  return current.filter((v) => v.toLowerCase() !== targetKey);
}

export interface MultiSelectPickerRenderOptions {
  pickerKey: string;
  label: string;
  predefinedOptions: readonly string[];
  selectedValues: string[];
  customPlaceholder: string;
  customInputId: string;
  showColorSwatches?: boolean;
  disabled?: boolean;
  emptyHint?: string;
}

/**
 * Renders an accessible, responsive multi-select chip picker with selected tags,
 * predefined toggle buttons, and a custom entry input + "+ Add" button.
 */
export function renderMultiSelectPickerHtml(
  opts: MultiSelectPickerRenderOptions
): string {
  const selectedKeys = new Set(
    opts.selectedValues.map((v) => v.trim().toLowerCase())
  );
  const hasSelection = opts.selectedValues.length > 0;
  const predefinedKeys = new Set(
    opts.predefinedOptions.map((o) => o.toLowerCase())
  );

  const renderDot = (label: string): string => {
    if (!opts.showColorSwatches) return "";
    const hex = COLOR_SWATCH_MAP[label.trim().toLowerCase()];
    const style = hex
      ? `background:${hex};${
          hex === "#ffffff" ? "border:1px solid #cbd5e1;" : ""
        }`
      : "background:conic-gradient(#c62828, #eab308, #2563eb, #15803d, #c62828);";
    return `<span class="ms-color-dot" style="${style}" aria-hidden="true"></span>`;
  };

  const selectedPillsHtml = hasSelection
    ? opts.selectedValues
        .map((val) => {
          const isCustom = !predefinedKeys.has(val.trim().toLowerCase());
          return `<span class="ms-selected-pill ${isCustom ? "is-custom" : ""}">
            ${renderDot(val)}
            <span>${escapeHtml(val)}</span>
            ${
              opts.disabled
                ? ""
                : `<button type="button" class="ms-pill-remove" data-ms-remove="${escapeHtml(
                    opts.pickerKey
                  )}" data-ms-value="${escapeHtml(
                    val
                  )}" aria-label="Remove ${escapeHtml(val)}">&times;</button>`
            }
          </span>`;
        })
        .join("")
    : `<span class="ms-empty-hint">${escapeHtml(
        opts.emptyHint || "Select one or more options below, or add a custom entry."
      )}</span>`;

  const optionChipsHtml = opts.predefinedOptions
    .map((option) => {
      const isSelected = selectedKeys.has(option.toLowerCase());
      return `<button
        type="button"
        class="ms-option-chip ${isSelected ? "is-selected" : ""}"
        data-ms-toggle="${escapeHtml(opts.pickerKey)}"
        data-ms-value="${escapeHtml(option)}"
        aria-pressed="${isSelected ? "true" : "false"}"
        ${opts.disabled ? "disabled" : ""}
      >
        ${renderDot(option)}
        <span>${escapeHtml(option)}</span>
      </button>`;
    })
    .join("");

  return `
    <div class="ms-picker-box ${hasSelection ? "is-valid-picker" : ""}" data-ms-picker="${escapeHtml(
    opts.pickerKey
  )}">
      <div class="ms-picker-head">
        <span class="ms-picker-label">${escapeHtml(opts.label)}</span>
        ${
          hasSelection
            ? `<span class="ms-valid-count">&#10003; ${opts.selectedValues.length} selected</span>`
            : `<span class="ms-optional-tag">Multi-select</span>`
        }
      </div>
      <div class="ms-selected-list" aria-live="polite">${selectedPillsHtml}</div>
      <div class="ms-options-grid">${optionChipsHtml}</div>
      ${
        opts.disabled
          ? ""
          : `<div class="ms-custom-row">
              <input
                type="text"
                id="${escapeHtml(opts.customInputId)}"
                class="ms-custom-input"
                data-ms-custom-input="${escapeHtml(opts.pickerKey)}"
                ${
                  opts.customPlaceholder
                    ? `placeholder="${escapeHtml(opts.customPlaceholder)}"`
                    : ""
                }
              />
              <button
                type="button"
                class="btn btn-light btn-sm ms-add-btn"
                data-ms-add="${escapeHtml(opts.pickerKey)}"
              >+ Add</button>
            </div>`
      }
    </div>
  `;
}

export interface MultiSelectComboboxRenderOptions {
  comboboxKey: string;
  label: string;
  predefinedOptions: readonly string[];
  selectedValues: string[];
  inputId: string;
  queryText?: string;
  isOpen?: boolean;
  disabled?: boolean;
  placeholder?: string;
}

/**
 * Renders an accessible, responsive multi-select dropdown/combobox with
 * removable selected tags, predefined options, and inline custom option entry.
 */
export function renderMultiSelectComboboxHtml(
  opts: MultiSelectComboboxRenderOptions
): string {
  const query = (opts.queryText || "").trim();
  const queryLower = query.toLowerCase();
  const isOpen = Boolean(opts.isOpen) && !opts.disabled;
  const selectedKeys = new Set(
    opts.selectedValues.map((v) => v.trim().toLowerCase())
  );
  const predefinedKeys = new Set(
    opts.predefinedOptions.map((o) => o.toLowerCase())
  );
  const hasSelection = opts.selectedValues.length > 0;

  const filteredOptions = queryLower
    ? opts.predefinedOptions.filter((o) =>
        o.toLowerCase().includes(queryLower)
      )
    : opts.predefinedOptions;

  const canAddCustom =
    query.length > 0 &&
    !selectedKeys.has(queryLower) &&
    !opts.predefinedOptions.some((o) => o.toLowerCase() === queryLower);

  const tagsHtml = opts.selectedValues
    .map((val) => {
      const isCustom = !predefinedKeys.has(val.trim().toLowerCase());
      return `<span class="ms-selected-pill ${isCustom ? "is-custom" : ""}">
        <span>${escapeHtml(val)}</span>
        ${
          opts.disabled
            ? ""
            : `<button type="button" class="ms-pill-remove" data-ms-combo-remove="${escapeHtml(
                opts.comboboxKey
              )}" data-ms-value="${escapeHtml(
                val
              )}" aria-label="Remove ${escapeHtml(val)}">&times;</button>`
        }
      </span>`;
    })
    .join("");

  const optionsHtml = filteredOptions
    .map((option) => {
      const isSelected = selectedKeys.has(option.toLowerCase());
      return `<button
        type="button"
        role="option"
        aria-selected="${isSelected ? "true" : "false"}"
        class="ms-combo-option ${isSelected ? "is-selected" : ""}"
        data-ms-combo-option="${escapeHtml(opts.comboboxKey)}"
        data-ms-value="${escapeHtml(option)}"
      >
        <span class="ms-combo-check" aria-hidden="true">${
          isSelected ? "&#10003;" : ""
        }</span>
        <span>${escapeHtml(option)}</span>
      </button>`;
    })
    .join("");

  const customAddOptionHtml = canAddCustom
    ? `<button
        type="button"
        class="ms-combo-option ms-combo-add-custom"
        data-ms-combo-add-custom="${escapeHtml(opts.comboboxKey)}"
        data-ms-value="${escapeHtml(query)}"
      >
        <span class="ms-combo-add-plus" aria-hidden="true">+</span>
        <span>Add custom size &ldquo;${escapeHtml(query)}&rdquo;</span>
      </button>`
    : "";

  const emptyMenuHtml =
    !optionsHtml && !customAddOptionHtml
      ? `<div class="ms-combo-empty">${
          query && selectedKeys.has(queryLower)
            ? `Size &ldquo;${escapeHtml(query)}&rdquo; is already selected.`
            : "Type a custom size and press Enter to add."
        }</div>`
      : "";

  return `
    <div class="field ms-combobox-field" data-ms-combobox="${escapeHtml(
      opts.comboboxKey
    )}">
      <div class="ms-picker-head">
        <label class="ms-picker-label" for="${escapeHtml(
          opts.inputId
        )}">${escapeHtml(opts.label)}</label>
        ${
          hasSelection
            ? `<span class="ms-valid-count">&#10003; ${opts.selectedValues.length} selected</span>`
            : `<span class="ms-optional-tag">Multi-select</span>`
        }
      </div>
      <div
        class="ms-combobox-control ${isOpen ? "is-open" : ""} ${
          hasSelection ? "is-valid-picker" : ""
        } ${opts.disabled ? "is-disabled" : ""}"
        data-ms-combo-control="${escapeHtml(opts.comboboxKey)}"
      >
        <div class="ms-combobox-tags">
          ${tagsHtml}
          <input
            type="text"
            id="${escapeHtml(opts.inputId)}"
            class="ms-combobox-input"
            data-ms-combo-input="${escapeHtml(opts.comboboxKey)}"
            value="${escapeHtml(opts.queryText || "")}"
            ${
              opts.placeholder !== undefined
                ? opts.placeholder
                  ? `placeholder="${escapeHtml(opts.placeholder)}"`
                  : ""
                : `placeholder="${
                    hasSelection ? "Add more sizes..." : "Select or type sizes..."
                  }"`
            }
            autocomplete="off"
            aria-haspopup="listbox"
            aria-expanded="${isOpen ? "true" : "false"}"
            ${opts.disabled ? "disabled" : ""}
          />
        </div>
        ${
          opts.disabled
            ? ""
            : `<button
                type="button"
                class="ms-combobox-caret"
                data-ms-combo-toggle="${escapeHtml(opts.comboboxKey)}"
                aria-label="Toggle ${escapeHtml(opts.label)} options"
                aria-expanded="${isOpen ? "true" : "false"}"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
              </button>`
        }
      </div>
      <div
        class="ms-combobox-menu"
        data-ms-combo-menu="${escapeHtml(opts.comboboxKey)}"
        role="listbox"
        aria-multiselectable="true"
        ${isOpen ? "" : "hidden"}
      >
        ${optionsHtml}
        ${customAddOptionHtml}
        ${emptyMenuHtml}
      </div>
    </div>
  `;
}

/**
 * Renders read-only chips for saved multi-select strings inside tables or
 * order cards so multiple colors/specifications stay crisp and scannable.
 */
export function renderMultiValueBadgesHtml(
  raw: string | undefined | null,
  separatorRegex: RegExp = /[/,|•]+/,
  showSwatches = false,
  fallbackText = "—"
): string {
  const items = parseMultiValues(raw, separatorRegex);
  if (items.length === 0) {
    return `<span style="color:var(--text-muted);">${escapeHtml(fallbackText)}</span>`;
  }
  return `<span class="ms-display-tags">${items
    .map((val) => {
      const hex = showSwatches
        ? COLOR_SWATCH_MAP[val.trim().toLowerCase()]
        : undefined;
      const dot = showSwatches
        ? `<span class="ms-color-dot" style="${
            hex
              ? `background:${hex};${
                  hex === "#ffffff" ? "border:1px solid #cbd5e1;" : ""
                }`
              : "background:conic-gradient(#c62828, #eab308, #2563eb, #15803d, #c62828);"
          }" aria-hidden="true"></span>`
        : "";
      return `<span class="ms-display-tag">${dot}${escapeHtml(val)}</span>`;
    })
    .join("")}</span>`;
}
