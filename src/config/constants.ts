// ============================================================================
// JM MAKER SPORTSWEAR — APPLICATION CONSTANTS & CONFIGURATION
// Centralized pricing tables, storage keys, workflow stages, asset paths,
// and avatar customization palettes.
// ============================================================================

import type {
  CharacterAccessory,
  CharacterHairStyle,
  WorkflowStage,
} from "../types/system.types";

/** Public asset paths served from /public/images/ */
export const DEFAULT_LOGO_PATH = "./images/logo.png";

/** Current localStorage keys (preserved identically to prevent data loss) */
export const STORAGE_KEY = "jm_pos_inventory_system_v3";
export const LEGACY_STORAGE_KEYS = [
  "jm_pos_inventory_system_v2",
  "jm_pos_inventory_system_v1",
];
export const OWNER_AVATAR_KEY = "jm_owner_custom_avatar";
export const OWNER_AVATAR_CONFIG_KEY = "jm_owner_avatar_config_v3";
export const THEME_STORAGE_KEY = "jm_dashboard_theme";

/** Active sequential fulfillment stages (Steps 1–4 before Released/Fulfilled) */
export const WORKFLOW_STAGES: WorkflowStage[] = [
  "Order Received",
  "Production",
  "Quality Inspection",
  "Ready for Release",
];

/** Per-piece surcharge for XXL custom jerseys (removed per adviser overhaul) */
export const XXL_SURCHARGE_PER_PIECE = 0;

/** Default low-stock threshold for Finished Goods Inventory */
export const DEFAULT_LOW_STOCK_THRESHOLD = 10;

/** Authoritative standard daily rate (₱650.00/day) for Present staff attendance */
export const DEFAULT_STAFF_DAILY_RATE = 650;

/** Canonical standard sportswear size order shared across POS and Finished Goods */
export const STANDARD_SIZES = ["XS", "S", "M", "L", "XL", "XXL"] as const;

const SIZE_ORDER_RANK: Record<string, number> = {
  "3XS": 0,
  "2XS": 1,
  XXS: 1,
  XS: 2,
  S: 3,
  M: 4,
  L: 5,
  XL: 6,
  XXL: 7,
  "2XL": 7,
  "3XL": 8,
  XXXL: 8,
  "4XL": 9,
  XXXXL: 9,
  "5XL": 10,
  FREE: 11,
};

/** Sorts standard + custom size codes in natural garment order (XS -> XXL -> 3XL -> custom). */
export function sortSizeCodes(codes: string[]): string[] {
  const unique = Array.from(
    new Set(codes.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean))
  );
  return unique.sort((a, b) => {
    const ra = SIZE_ORDER_RANK[a] ?? 100;
    const rb = SIZE_ORDER_RANK[b] ?? 100;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

/** Normalizes a user-entered custom size code (e.g., "3xl" -> "3XL") matching DB constraints. */
export function normalizeCustomSizeCode(raw: string): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\-_]/g, "")
    .replace(/^[-_]+/, "")
    .slice(0, 16);
}

/** Pricing lookup table for apparel packages */
export const SUBLIMATION_PRICES: Record<string, number> = {
  "Full Sublimation Set (Jersey + Shorts)": 800,
  "Sublimation Upper Jersey Only": 550,
  "Custom Team Polo Shirt": 650,
  "Sleeveless Sublimation Jersey": 500,
  "Stock Blank Jersey": 350,
  "Sublimation Type-A (Full Set)": 800,
  "Sublimation Type-B (Upper Only)": 550,
  "Custom Team Polo": 650,
};

/** Selectable custom order package options shown in Custom Orders & POS */
export const ORDER_PACKAGE_OPTIONS: Array<{ label: string; price: number }> = [
  { label: "Full Sublimation Set (Jersey + Shorts)", price: 800 },
  { label: "Sublimation Upper Jersey Only", price: 550 },
  { label: "Custom Team Polo Shirt", price: 650 },
  { label: "Sleeveless Sublimation Jersey", price: 500 },
];

/** Default Owner-authorized discount percentages (%) */
export const DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES = [
  0, 5, 10, 15, 20,
] as const;

/** Shared custom request sentinel option across Color Palette & Design Changes dropdowns */
export const CUSTOM_COLOR_REQUEST_OPTION = "Other / Custom Request";

/** Color Palette / Colorway — Dropdown 1: Fabric Base Color */
export const FABRIC_BASE_COLOR_OPTIONS = [
  "JM Crimson Red",
  "Jet Black",
  "Pure White",
  "Royal Blue",
  "Navy Blue",
  "Court Emerald Green",
  "Championship Gold",
  "Athletic Gray",
  "Maroon",
  "All-Star Violet",
  "Sunset Orange",
  CUSTOM_COLOR_REQUEST_OPTION,
] as const;

/** Color Palette / Colorway — Dropdown 2: Font Color */
export const FONT_COLOR_OPTIONS = [
  "Pure White",
  "Jet Black",
  "Championship Gold",
  "JM Crimson Red",
  "Royal Blue",
  "Silver Metallic",
  "Neon Yellow",
  "Navy Blue",
  "Two-Tone Outlined",
  CUSTOM_COLOR_REQUEST_OPTION,
] as const;

/** Color Palette / Colorway — Dropdown 3: Jersey Number Color */
export const JERSEY_NUMBER_COLOR_OPTIONS = [
  "Pure White",
  "Jet Black",
  "Championship Gold",
  "JM Crimson Red",
  "Royal Blue",
  "White with Black Outline",
  "Gold with Black Outline",
  "Red with White Outline",
  CUSTOM_COLOR_REQUEST_OPTION,
] as const;

/** Color Palette / Colorway — Dropdown 4: Additional / Requested Color Design */
export const ADDITIONAL_COLOR_DESIGN_OPTIONS = [
  "None (Solid Base)",
  "Side Panel Accent Trim",
  "Gradient Sublimation Fade",
  "Pinstripe Athletic Pattern",
  "Camo / Geometric Pattern",
  "Contrast Collar & Armhole Ribbing",
  "Two-Tone Split Jersey",
  CUSTOM_COLOR_REQUEST_OPTION,
] as const;

/** Suggested Changes to Design Specifications dropdown options */
export const SUGGESTED_DESIGN_CHANGES_OPTIONS = [
  "No Changes (Use Standard Package Design)",
  "Switch Collar Style (V-Neck / Round Neck / Polo Collar)",
  "Adjust Chest Crest / Team Logo Placement or Size",
  "Change Back Player Name & Number Font / Layout",
  "Add Sponsor / Sleeve / Shorts Logo",
  "Modify Side Trim or Piping Pattern",
  "Adjust Jersey Cut (Slim Athletic / Regular / Relaxed)",
  CUSTOM_COLOR_REQUEST_OPTION,
] as const;

// ================= AVATAR CUSTOMIZATION OPTIONS =================

export const CHARACTER_HAIR_STYLES: Array<{
  id: CharacterHairStyle;
  label: string;
}> = [
  { id: "fade", label: "Short Fade" },
  { id: "part", label: "Classic Part" },
  { id: "spiky", label: "Spiky Crop" },
  { id: "curly", label: "Curly Afro" },
  { id: "long", label: "Long Wavy" },
  { id: "bun", label: "Top Bun" },
  { id: "cap", label: "Sports Cap" },
  { id: "headband", label: "Headband" },
];

export const CHARACTER_ACCESSORIES: Array<{
  id: CharacterAccessory;
  label: string;
}> = [
  { id: "none", label: "Friendly Smile" },
  { id: "grin", label: "Big Grin" },
  { id: "glasses", label: "Eyeglasses" },
  { id: "shades", label: "Sunglasses" },
  { id: "mic", label: "Pro Headset" },
];

export const CHARACTER_SKIN_TONES: Array<{
  id: string;
  label: string;
  hex: string;
}> = [
  { id: "light", label: "Light", hex: "#fde2c8" },
  { id: "fair", label: "Fair", hex: "#f5cba7" },
  { id: "tan", label: "Warm Tan", hex: "#e0ac69" },
  { id: "moreno", label: "Moreno", hex: "#c68642" },
  { id: "deep", label: "Deep Brown", hex: "#8d5524" },
];

export const CHARACTER_HAIR_COLORS: Array<{
  id: string;
  label: string;
  hex: string;
}> = [
  { id: "black", label: "Jet Black", hex: "#18181b" },
  { id: "brown", label: "Chestnut Brown", hex: "#451a03" },
  { id: "auburn", label: "Auburn Red", hex: "#9a3412" },
  { id: "blonde", label: "Golden Blonde", hex: "#ca8a04" },
  { id: "silver", label: "Silver Grey", hex: "#64748b" },
];

export const CHARACTER_JERSEY_COLORS: Array<{
  id: string;
  label: string;
  hex: string;
}> = [
  { id: "crimson", label: "JM Crimson", hex: "#c62828" },
  { id: "navy", label: "Royal Blue", hex: "#1d4ed8" },
  { id: "emerald", label: "Court Green", hex: "#047857" },
  { id: "gold", label: "Trophy Gold", hex: "#d97706" },
  { id: "charcoal", label: "Stealth Black", hex: "#1f2937" },
  { id: "violet", label: "All-Star Violet", hex: "#6d28d9" },
];

export const AVATAR_COLORS: Array<{ id: string; label: string; hex: string }> = [
  { id: "soft-red", label: "Soft Crimson", hex: "#fee2e2" },
  { id: "soft-blue", label: "Court Sky", hex: "#dbeafe" },
  { id: "soft-emerald", label: "Mint Studio", hex: "#d1fae5" },
  { id: "soft-gold", label: "Warm Gold", hex: "#fef3c7" },
  { id: "soft-violet", label: "Soft Violet", hex: "#ede9fe" },
  { id: "dark-arena", label: "Night Arena", hex: "#1e293b" },
  { id: "bold-red", label: "Bold Red", hex: "#c62828" },
];
