// ============================================================================
// JM MAKER SPORTSWEAR — CUSTOMER ACCOUNT PORTAL DATA & STORAGE SERVICE
// Connects the 7-Section Customer Account Portal and Owner Dashboard Customer
// Portal Admin Module directly to live Supabase PostgreSQL tables, strict
// per-customer RLS policies, atomic RPCs, Realtime channels, and the private
// `jm-store-customer-files` Storage bucket. Zero fabricated or mock records.
// ============================================================================

import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  ORDER_PACKAGE_OPTIONS,
  sortSizeCodes,
  STANDARD_SIZES,
} from "../config/constants";
import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import type {
  CustomerActivityEntry,
  CustomerCatalogProduct,
  CustomerCatalogSizeStock,
  CustomerDeliveryMonitorRow,
  CustomerDocumentRecord,
  CustomerNotification,
  CustomerOrderRequest,
  CustomerOrderRequestInput,
  CustomerOrderRequestStatus,
  CustomerOrderStatusHistoryEntry,
  CustomerPaymentMonitorRow,
  CustomerProfile,
  CustomerTransactionRow,
  OrderUnitOfMeasurement,
} from "../types/customer.types";
import type {
  CustomerActivityRow,
  CustomerNotificationRow,
  CustomerOrderRequestRow,
  CustomerRow,
  CustomOrderRow,
  InventoryItemRow,
  InventoryItemSizeRow,
  SalesLogbookRow,
} from "../types/database.types";
import type { CustomOrder } from "../types/system.types";
import {
  computeOrderPaymentStatus,
  computeRemainingBalance,
} from "../utils/calculations";
import { compressImageFile } from "../utils/imageCompressor";
import { logWarn } from "../utils/logger";
import { validatePhMobileNumber } from "../utils/phoneValidation";

export const CUSTOMER_FILES_BUCKET_ID = "jm-store-customer-files";
const CUSTOMER_FILE_REF_PREFIX = `supabase-storage://${CUSTOMER_FILES_BUCKET_ID}/`;
export const MAX_CUSTOMER_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_CUSTOMER_AVATAR_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_ATTACHMENT_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

const ALLOWED_AVATAR_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

function dataUrlToBlob(dataUrl: string): { blob: Blob; ext: string } {
  const [meta, b64] = dataUrl.split(",");
  const mimeMatch = meta?.match(/data:([^;]+);base64/i);
  const contentType = mimeMatch?.[1] || "image/jpeg";
  const binStr = atob(b64 || "");
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i += 1) {
    bytes[i] = binStr.charCodeAt(i);
  }
  const ext = contentType.includes("png")
    ? "png"
    : contentType.includes("webp")
    ? "webp"
    : "jpg";
  return { blob: new Blob([bytes], { type: contentType }), ext };
}

function sanitizeStem(fileName: string, fallback = "file"): string {
  const stem = (fileName || fallback)
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return stem || fallback;
}

export function isCustomerStorageReference(value?: string | null): boolean {
  return Boolean(value && value.startsWith(CUSTOMER_FILE_REF_PREFIX));
}

export function validateCustomerAttachmentFile(file?: File | null): {
  valid: boolean;
  isPdf?: boolean;
  error?: string;
} {
  if (!file) {
    return { valid: false, error: "Please choose a file to attach." };
  }
  const mime = (file.type || "").toLowerCase();
  const isPdfExt = /\.pdf$/i.test(file.name || "");
  const isImgExt = /\.(jpe?g|png|webp)$/i.test(file.name || "");
  const isPdf = mime === "application/pdf" || isPdfExt;

  if (!ALLOWED_ATTACHMENT_MIMES.has(mime) && !isPdfExt && !isImgExt) {
    return {
      valid: false,
      error: "Unsupported file format. Please upload a JPG, PNG, WEBP, or PDF file.",
    };
  }
  if (file.size <= 0) {
    return { valid: false, error: "The selected file is empty." };
  }
  if (file.size > MAX_CUSTOMER_ATTACHMENT_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      valid: false,
      error: `File is too large (${mb} MB). Maximum allowed size is 10 MB.`,
    };
  }
  return { valid: true, isPdf };
}

export function validateCustomerAvatarFile(file?: File | null): {
  valid: boolean;
  error?: string;
} {
  if (!file) {
    return { valid: false, error: "Please select an image file." };
  }
  const mime = (file.type || "").toLowerCase();
  const isImgExt = /\.(jpe?g|png|webp)$/i.test(file.name || "");
  if (!ALLOWED_AVATAR_MIMES.has(mime) && !isImgExt) {
    return {
      valid: false,
      error: "Unsupported image format. Please choose JPG, PNG, or WEBP.",
    };
  }
  if (file.size <= 0) {
    return { valid: false, error: "Selected image file is empty." };
  }
  if (file.size > MAX_CUSTOMER_AVATAR_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      valid: false,
      error: `Image is too large (${mb} MB). Maximum size is 5 MB.`,
    };
  }
  return { valid: true };
}

export async function uploadCustomerAttachmentAsync(
  file: File,
  userId: string
): Promise<{
  success: boolean;
  storageRef?: string;
  previewUrl?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  error?: string;
}> {
  const check = validateCustomerAttachmentFile(file);
  if (!check.valid) {
    return { success: false, error: check.error };
  }

  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "File storage is unavailable because Supabase is not configured.",
    };
  }

  try {
    let uploadBody: Blob = file;
    let contentType = file.type || (check.isPdf ? "application/pdf" : "image/jpeg");
    let ext = check.isPdf
      ? "pdf"
      : file.name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() || "jpg";
    let previewUrl: string | undefined;

    if (!check.isPdf) {
      const compressedDataUrl = await compressImageFile(file, 1440, 0.86);
      const converted = dataUrlToBlob(compressedDataUrl);
      uploadBody = converted.blob;
      contentType = converted.blob.type;
      ext = converted.ext;
      previewUrl = compressedDataUrl;
    }

    const rand = Math.random().toString(36).slice(2, 10);
    const stem = sanitizeStem(file.name, "reference");
    const objectPath = `${userId}/order-ref-${Date.now()}-${rand}-${stem}.${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from(CUSTOMER_FILES_BUCKET_ID)
      .upload(objectPath, uploadBody, {
        contentType,
        cacheControl: "31536000",
        upsert: false,
      });

    if (uploadErr) {
      logWarn("CustomerPortalService", "Attachment upload failed.", uploadErr);
      return {
        success: false,
        error: `Upload failed: ${uploadErr.message}`,
      };
    }

    const storageRef = `${CUSTOMER_FILE_REF_PREFIX}${objectPath}`;
    if (!previewUrl) {
      previewUrl = (await resolveCustomerFileSignedUrlAsync(storageRef)) || storageRef;
    }
    return {
      success: true,
      storageRef,
      previewUrl,
      fileName: file.name,
      mimeType: contentType,
      sizeBytes: uploadBody.size,
    };
  } catch (err) {
    logWarn("CustomerPortalService", "Unexpected attachment upload error.", err);
    return {
      success: false,
      error: "Unable to process or upload the selected file. Please try again.",
    };
  }
}

export async function uploadCustomerAvatarAsync(
  file: File,
  userId: string
): Promise<{
  success: boolean;
  storageRef?: string;
  previewUrl?: string;
  error?: string;
}> {
  const check = validateCustomerAvatarFile(file);
  if (!check.valid) {
    return { success: false, error: check.error };
  }
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase Storage is not configured.",
    };
  }

  try {
    const compressedDataUrl = await compressImageFile(file, 420, 0.86);
    const { blob, ext } = dataUrlToBlob(compressedDataUrl);
    const rand = Math.random().toString(36).slice(2, 9);
    const objectPath = `${userId}/avatar-${Date.now()}-${rand}.${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from(CUSTOMER_FILES_BUCKET_ID)
      .upload(objectPath, blob, {
        contentType: blob.type,
        cacheControl: "31536000",
        upsert: false,
      });

    if (uploadErr) {
      return {
        success: false,
        error: `Avatar upload failed: ${uploadErr.message}`,
      };
    }

    const storageRef = `${CUSTOMER_FILE_REF_PREFIX}${objectPath}`;
    signedUrlCache.set(storageRef, {
      url: compressedDataUrl,
      expiresAt: Date.now() + 50 * 60 * 1000,
    });

    return {
      success: true,
      storageRef,
      previewUrl: compressedDataUrl,
    };
  } catch (err) {
    logWarn("CustomerPortalService", "Unexpected avatar upload error.", err);
    return {
      success: false,
      error: "Unable to upload profile image. Please try another JPG, PNG, or WEBP.",
    };
  }
}

export async function resolveCustomerFileSignedUrlAsync(
  ref?: string | null
): Promise<string | null> {
  if (!ref) return null;
  if (!isCustomerStorageReference(ref)) return ref;
  if (!isSupabaseConfigured() || !supabase) return null;

  const cached = signedUrlCache.get(ref);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const objectPath = ref.slice(CUSTOMER_FILE_REF_PREFIX.length);
  const { data, error } = await supabase.storage
    .from(CUSTOMER_FILES_BUCKET_ID)
    .createSignedUrl(objectPath, 3600);

  if (error || !data?.signedUrl) {
    logWarn("CustomerPortalService", "Could not create signed URL.", error);
    return null;
  }

  signedUrlCache.set(ref, {
    url: data.signedUrl,
    expiresAt: Date.now() + 50 * 60 * 1000,
  });
  return data.signedUrl;
}

export async function removeCustomerFileFromStorageAsync(
  ref?: string | null
): Promise<void> {
  if (!ref || !isCustomerStorageReference(ref)) return;
  if (!isSupabaseConfigured() || !supabase) return;
  const objectPath = ref.slice(CUSTOMER_FILE_REF_PREFIX.length);
  try {
    await supabase.storage.from(CUSTOMER_FILES_BUCKET_ID).remove([objectPath]);
    signedUrlCache.delete(ref);
  } catch (err) {
    logWarn("CustomerPortalService", "Storage cleanup skipped.", err);
  }
}

// ============================================================================
// CUSTOMER PROFILE & ACTIVITIES CRUD
// ============================================================================

export async function recordCustomerActivityAsync(params: {
  authUserId: string;
  customerId: string;
  category: CustomerActivityEntry["category"];
  action: string;
  detail: string;
}): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;
  if (!params.authUserId || !params.customerId) return;
  try {
    await supabase.from("customer_activities").insert({
      customer_auth_user_id: params.authUserId,
      customer_id: params.customerId,
      category: params.category,
      action: params.action,
      detail: params.detail,
    });
  } catch (err) {
    logWarn("CustomerPortalService", "Failed to log customer activity.", err);
  }
}

export async function fetchCustomerProfileAsync(
  authUserId: string
): Promise<CustomerProfile | null> {
  if (!isSupabaseConfigured() || !supabase) return null;

  const { data, error } = await supabase.rpc("ensure_customer_profile");
  if (error) {
    logWarn("CustomerPortalService", "ensure_customer_profile failed.", error);
    return null;
  }

  const parsed = data as {
    success?: boolean;
    customer?: {
      id?: string;
      customerCode?: string;
      fullName?: string;
      age?: number | null;
      completeAddress?: string;
      address?: string;
      phoneNumber?: string;
      contactNumber?: string;
      companyName?: string;
      email?: string;
      avatarUrl?: string;
      isVerified?: boolean;
      createdAt?: string;
    };
  } | null;

  if (!parsed?.success || !parsed.customer) return null;
  const c = parsed.customer;
  const rawAvatar = c.avatarUrl || "";
  const resolvedAvatar = isCustomerStorageReference(rawAvatar)
    ? (await resolveCustomerFileSignedUrlAsync(rawAvatar)) || ""
    : rawAvatar;

  const parsedAge =
    typeof c.age === "number" && Number.isFinite(c.age) ? c.age : null;
  const addr = c.completeAddress || c.address || "";
  const phone = c.phoneNumber || c.contactNumber || "";

  return {
    id: c.id || "",
    authUserId,
    customerCode: c.customerCode || "",
    fullName: c.fullName || "JM Customer",
    age: parsedAge,
    completeAddress: addr,
    address: addr,
    phoneNumber: phone,
    contactNumber: phone,
    companyName: c.companyName || "",
    email: c.email || "",
    avatarUrl: resolvedAvatar,
    isVerified: Boolean(c.isVerified),
    profileCompleted: Boolean(
      c.fullName && parsedAge && addr.trim().length >= 3 && phone.trim().length >= 7
    ),
    createdAt: c.createdAt || new Date().toISOString(),
  };
}

export async function updateCustomerProfileAsync(
  authUserId: string,
  updates: {
    fullName: string;
    age: string | number;
    completeAddress: string;
    phoneNumber: string;
    companyName?: string;
    avatarStorageRef?: string;
  }
): Promise<{
  success: boolean;
  profile?: CustomerProfile;
  errors?: {
    fullName?: string;
    age?: string;
    completeAddress?: string;
    phoneNumber?: string;
  };
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const fieldErrors: {
    fullName?: string;
    age?: string;
    completeAddress?: string;
    phoneNumber?: string;
  } = {};

  const cleanName = updates.fullName.trim();
  if (cleanName.length < 2) {
    fieldErrors.fullName = "Full name must be at least 2 characters.";
  }

  const rawAge = String(updates.age ?? "").trim();
  const parsedAge = Number.parseInt(rawAge, 10);
  if (!rawAge || !/^\d+$/.test(rawAge) || !Number.isFinite(parsedAge)) {
    fieldErrors.age = "Please enter your age.";
  } else if (parsedAge < 13 || parsedAge > 120) {
    fieldErrors.age = "Age must be between 13 and 120.";
  }

  const cleanAddr = updates.completeAddress.trim();
  if (cleanAddr.length < 5) {
    fieldErrors.completeAddress =
      "Please enter your complete address (at least 5 characters).";
  }

  const phoneCheck = validatePhMobileNumber(updates.phoneNumber || "", true);
  if (!phoneCheck.valid) {
    fieldErrors.phoneNumber = phoneCheck.error || "Enter a valid phone number.";
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      success: false,
      errors: fieldErrors,
      error: "Please fix the highlighted profile fields.",
    };
  }

  const normalizedPhone = phoneCheck.normalized || updates.phoneNumber.trim();
  const cleanCompany = (updates.companyName || "").trim();

  const payload: Partial<CustomerRow> = {
    full_name: cleanName,
    age: parsedAge,
    address: cleanAddr,
    contact_number: normalizedPhone,
    organization: cleanCompany,
    updated_at: new Date().toISOString(),
  };

  if (updates.avatarStorageRef !== undefined) {
    payload.avatar_url = updates.avatarStorageRef;
  }

  const { data, error } = await supabase
    .from("customers")
    .update(payload)
    .eq("auth_user_id", authUserId)
    .select(
      "id, auth_user_id, customer_code, full_name, age, organization, contact_number, email, address, avatar_url, is_verified, created_at"
    )
    .single();

  if (error || !data) {
    return {
      success: false,
      error: error?.message || "Unable to save profile updates right now.",
    };
  }

  await supabase.auth.updateUser({
    data: {
      full_name: cleanName,
      age: parsedAge,
      complete_address: cleanAddr,
      address: cleanAddr,
      company_name: cleanCompany,
      mobile_number: normalizedPhone,
    },
  });

  await recordCustomerActivityAsync({
    authUserId,
    customerId: data.id,
    category: "Account",
    action: "Profile Updated",
    detail: `Updated account details (${cleanName}, Age ${parsedAge}).`,
  });

  const rawAvatar = data.avatar_url || "";
  const resolvedAvatar = isCustomerStorageReference(rawAvatar)
    ? (await resolveCustomerFileSignedUrlAsync(rawAvatar)) || ""
    : rawAvatar;

  return {
    success: true,
    profile: {
      id: data.id,
      authUserId: data.auth_user_id || authUserId,
      customerCode: data.customer_code,
      fullName: data.full_name,
      age: data.age ?? parsedAge,
      completeAddress: data.address || cleanAddr,
      address: data.address || cleanAddr,
      phoneNumber: data.contact_number || normalizedPhone,
      contactNumber: data.contact_number || normalizedPhone,
      companyName: data.organization || "",
      email: data.email || "",
      avatarUrl: resolvedAvatar,
      isVerified: Boolean(data.is_verified),
      profileCompleted: true,
      createdAt: data.created_at,
    },
  };
}

export async function updateCustomerAvatarInDatabaseAsync(
  authUserId: string,
  customerId: string,
  storageRef: string
): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }
  const { error } = await supabase
    .from("customers")
    .update({
      avatar_url: storageRef,
      updated_at: new Date().toISOString(),
    })
    .eq("auth_user_id", authUserId);

  if (error) {
    return { success: false, error: error.message };
  }

  await recordCustomerActivityAsync({
    authUserId,
    customerId,
    category: "Account",
    action: "Profile Photo Updated",
    detail: "Uploaded a new customer profile photo.",
  });
  return { success: true };
}

export async function updateCustomerPasswordAsync(
  newPassword: string,
  confirmPassword: string
): Promise<{ success: boolean; error?: string }> {
  if (!newPassword || newPassword.length < 8) {
    return {
      success: false,
      error: "New password must be at least 8 characters long.",
    };
  }
  if (newPassword !== confirmPassword) {
    return { success: false, error: "Passwords do not match." };
  }
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) {
    return {
      success: false,
      error: error.message || "Unable to update your password.",
    };
  }
  return { success: true };
}

// ============================================================================
// PRODUCT CATALOG (Live Supabase Stock Apparel + Standard JM Maker Packages)
// ============================================================================

const BUILTIN_PACKAGE_CATALOG: CustomerCatalogProduct[] =
  ORDER_PACKAGE_OPTIONS.map((pkg, idx) => {
    const specsByIdx = [
      "Breathable drifit athletic mesh, full sublimation print, anti-fade ink, reinforced athletic stitching.",
      "Quick-dry sports fabric upper jersey supporting V-Neck or Round Neck collar, chest crest, and back print.",
      "Structured Polo Collar sublimation shirt tailored for organizations, coaching staff, and team events.",
      "Lightweight athletic cut sleeveless jersey built for basketball leagues and high-intensity court play.",
    ];
    const colorsByIdx = [
      "Red / Black / White",
      "Black / Gold / Navy Blue",
      "White / Red / Black",
      "Maroon / Yellow / Royal Blue",
    ];
    const typesByIdx = [
      "Full Sublimation Uniform",
      "Upper Jersey",
      "Team Polo Shirt",
      "Sleeveless Jersey",
    ];
    return {
      id: `JM-PKG-00${idx + 1}`,
      skuCode: `JM-PKG-00${idx + 1}`,
      name: pkg.label,
      productType: typesByIdx[idx] || "Custom Apparel",
      description: specsByIdx[idx] || "Custom JM Maker Sportswear package.",
      colorway: colorsByIdx[idx] || "Red / Black / White",
      specifications: specsByIdx[idx] || "",
      sizeSummary: STANDARD_SIZES.join(", "),
      unitPrice: pkg.price,
      stockQty: 0,
      unitOfMeasurement: idx === 0 ? "sets" : "pcs",
      lowStockThreshold: DEFAULT_LOW_STOCK_THRESHOLD,
      availabilityStatus: "Made to Order",
      source: "custom_package",
      sizes: STANDARD_SIZES.map((s, sIdx) => ({
        sizeLabel: s,
        stockQty: 0,
        sortOrder: sIdx,
      })),
      updatedAt: new Date().toISOString(),
    };
  });

export async function fetchCustomerProductCatalogAsync(): Promise<
  CustomerCatalogProduct[]
> {
  if (!isSupabaseConfigured() || !supabase) {
    return [...BUILTIN_PACKAGE_CATALOG];
  }

  const { data: items, error: itemsErr } = await supabase
    .from("inventory_items")
    .select(
      "id, sku_code, item_name, category, product_description, product_subcategory, size_info, size_options, color_info, qty, unit_price, low_stock_threshold, status, image_url, updated_at"
    )
    .eq("category", "Stock Apparel")
    .order("item_name", { ascending: true });

  if (itemsErr || !items) {
    logWarn("CustomerPortalService", "Failed to load Product Catalog.", itemsErr);
    return [...BUILTIN_PACKAGE_CATALOG];
  }

  const itemRows = items as InventoryItemRow[];
  const itemIds = itemRows.map((row) => row.id);
  const sizesByItem = new Map<string, CustomerCatalogSizeStock[]>();

  if (itemIds.length > 0) {
    const { data: sizeRows } = await supabase
      .from("inventory_item_sizes")
      .select("id, inventory_item_id, size_code, qty")
      .in("inventory_item_id", itemIds);

    for (const s of (sizeRows || []) as InventoryItemSizeRow[]) {
      const list = sizesByItem.get(s.inventory_item_id) || [];
      list.push({
        sizeLabel: s.size_code,
        stockQty: Math.max(0, Math.floor(Number(s.qty) || 0)),
        sortOrder: 0,
      });
      sizesByItem.set(s.inventory_item_id, list);
    }
  }

  const stockProducts: CustomerCatalogProduct[] = itemRows.map((row) => {
    const rawSizes = sizesByItem.get(row.id) || [];
    const sortedCodes = sortSizeCodes(rawSizes.map((s) => s.sizeLabel));
    const sortedSizes: CustomerCatalogSizeStock[] = sortedCodes.map(
      (code, idx) => {
        const match = rawSizes.find(
          (s) => s.sizeLabel.toUpperCase() === code.toUpperCase()
        );
        return {
          sizeLabel: code,
          stockQty: match ? match.stockQty : 0,
          sortOrder: idx,
        };
      }
    );

    const qty = Math.max(0, Math.floor(Number(row.qty) || 0));
    const threshold = Math.max(
      0,
      Math.floor(Number(row.low_stock_threshold) || DEFAULT_LOW_STOCK_THRESHOLD)
    );
    const availabilityStatus: CustomerCatalogProduct["availabilityStatus"] =
      qty <= 0 ? "Out of Stock" : qty <= threshold ? "Low Stock" : "In Stock";

    return {
      id: row.id,
      skuCode: row.sku_code || "SKU",
      name: row.item_name || "Sportswear Item",
      productType: row.product_subcategory || "Stock Apparel",
      description:
        row.product_description || "Ready-to-order JM Maker sportswear item.",
      colorway: row.color_info || "Standard Colorway",
      specifications: row.product_description || "Athletic sports fabric",
      sizeSummary:
        sortedSizes.length > 0
          ? sortedSizes.map((s) => s.sizeLabel).join(", ")
          : row.size_info || STANDARD_SIZES.join(", "),
      unitPrice: Number(row.unit_price) || 0,
      stockQty: qty,
      unitOfMeasurement: "pcs",
      lowStockThreshold: threshold,
      availabilityStatus,
      source: "finished_goods",
      imageUrl: row.image_url || undefined,
      sizes: sortedSizes,
      updatedAt: row.updated_at,
    };
  });

  return [...stockProducts, ...BUILTIN_PACKAGE_CATALOG];
}

// ============================================================================
// CUSTOM ORDER REQUESTS & 10-STAGE STATUS MAPPING
// ============================================================================

async function mapOrderRequestRowAsync(
  row: CustomerOrderRequestRow,
  orderCodeByUuid?: Map<string, string>,
  customerCodeByUuid?: Map<string, string>
): Promise<CustomerOrderRequest> {
  const rawBreakdown =
    row.size_breakdown && typeof row.size_breakdown === "object"
      ? (row.size_breakdown as Record<string, unknown>)
      : {};
  const sizeBreakdown: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawBreakdown)) {
    const num = Math.max(0, Math.floor(Number(v) || 0));
    if (num > 0) sizeBreakdown[k] = num;
  }

  const rawHistory = Array.isArray(row.status_history) ? row.status_history : [];
  const statusHistory: CustomerOrderStatusHistoryEntry[] = [];
  for (const entry of rawHistory) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      statusHistory.push({
        status: String(rec.status || "Submitted"),
        timestamp: String(rec.timestamp || ""),
        note: String(rec.note || ""),
      });
    }
  }

  const rawAttachment = row.attachment_url || null;
  const resolvedAttachment = rawAttachment
    ? await resolveCustomerFileSignedUrlAsync(rawAttachment)
    : null;

  const rawStatus =
    row.status === "Quotation in Progress"
      ? "Under Review"
      : row.status || "Submitted";

  const unitPrice = Math.max(0, Number(row.unit_price) || 0);
  const qty = Math.max(1, Math.floor(Number(row.quantity) || 1));
  const rawSubtotal =
    row.order_subtotal !== undefined && row.order_subtotal !== null
      ? Number(row.order_subtotal)
      : row.quoted_amount !== null
      ? Number(row.quoted_amount)
      : unitPrice * qty;
  const orderSubtotal = Math.max(0, Number.isFinite(rawSubtotal) ? rawSubtotal : 0);
  const discountPercentage = Math.max(
    0,
    Math.min(100, Number(row.discount_percentage) || 0)
  );
  const discountAmount =
    row.discount_amount !== undefined && row.discount_amount !== null
      ? Math.max(0, Number(row.discount_amount) || 0)
      : Number(((orderSubtotal * discountPercentage) / 100).toFixed(2));
  const totalAmountDue =
    row.total_amount_due !== undefined && row.total_amount_due !== null
      ? Math.max(0, Number(row.total_amount_due) || 0)
      : Math.max(0, Number((orderSubtotal - discountAmount).toFixed(2)));
  const initialPayment = Math.max(0, Number(row.initial_payment) || 0);
  const amountPaid = Math.max(0, Number(row.amount_paid) || 0);
  const remainingBalance =
    row.remaining_balance !== undefined && row.remaining_balance !== null
      ? Math.max(0, Number(row.remaining_balance) || 0)
      : Math.max(0, Number((totalAmountDue - amountPaid).toFixed(2)));
  const paymentStatus: CustomerOrderRequest["paymentStatus"] =
    row.payment_status ||
    (amountPaid <= 0
      ? "Unpaid"
      : remainingBalance <= 0 && totalAmountDue > 0
      ? "Fully Paid"
      : "Partially Paid");

  return {
    id: row.id,
    referenceCode: row.reference_code,
    customerId: row.customer_id,
    customerCode: customerCodeByUuid?.get(row.customer_id) || "",
    customerName: row.customer_name,
    companyName: row.company_name || "",
    contactInfo: row.contact_info,
    productDescription: row.product_description,
    productSku: row.product_sku || "",
    unitPrice,
    orderSubtotal,
    discountPercentage,
    discountAmount,
    discountAuthorizedByName: row.discount_authorized_by_name || "",
    initialPayment,
    amountPaid,
    totalAmountDue,
    remainingBalance,
    paymentStatus,
    requestedSpecs: row.requested_specs || "",
    colorOptions: Array.isArray(row.color_options) ? row.color_options : [],
    designSpecOptions: Array.isArray(row.design_spec_options)
      ? row.design_spec_options
      : [],
    fabricBaseColor: row.fabric_base_color || "",
    fontColor: row.font_color || "",
    jerseyNumberColor: row.jersey_number_color || "",
    additionalColorDesign: row.additional_color_design || "",
    suggestedDesignChanges: row.suggested_design_changes || "",
    suggestedDesignChangesNote: row.suggested_design_changes_note || "",
    dimensionsOrSizes: row.dimensions_or_sizes || "",
    sizeBreakdown,
    quantity: qty,
    unitOfMeasurement: (row.unit_of_measurement || "pcs") as OrderUnitOfMeasurement,
    targetDeliveryDate: row.target_delivery_date || null,
    additionalInstructions: row.additional_instructions || "",
    attachmentUrl: resolvedAttachment || rawAttachment,
    rawAttachmentRef: rawAttachment,
    attachmentName: row.attachment_name || null,
    attachmentMimeType: row.attachment_mime_type || null,
    attachmentSizeBytes: row.attachment_size_bytes ?? null,
    status: rawStatus as CustomerOrderRequestStatus,
    quotedAmount: row.quoted_amount !== null ? Number(row.quoted_amount) : null,
    ownerNotes: row.owner_response_notes || "",
    linkedOrderId: row.linked_order_id || null,
    linkedOrderCode: row.linked_order_id
      ? orderCodeByUuid?.get(row.linked_order_id) || null
      : null,
    deliveryReference: row.delivery_reference || null,
    dispatchDate: row.dispatch_date || null,
    expectedDeliveryDate:
      row.expected_delivery_date || row.target_delivery_date || null,
    actualDeliveryDate: row.actual_delivery_date || null,
    statusHistory,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function submitCustomerOrderRequestAsync(
  input: CustomerOrderRequestInput
): Promise<{
  success: boolean;
  request?: CustomerOrderRequest;
  referenceCode?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: "Supabase is not configured. Cannot submit custom order request.",
    };
  }

  const { data, error } = await supabase.rpc("submit_customer_order_request", {
    p_customer_name: input.customerName.trim(),
    p_company_name: input.companyName.trim(),
    p_contact_info: input.contactInfo.trim(),
    p_product_description: input.productDescription.trim(),
    p_requested_specs: input.requestedSpecs.trim(),
    p_color_options: input.colorOptions,
    p_design_spec_options: input.designSpecOptions,
    p_dimensions_or_sizes: input.dimensionsOrSizes.trim(),
    p_size_breakdown: input.sizeBreakdown,
    p_quantity: Math.max(1, Math.floor(Number(input.quantity) || 1)),
    p_unit_of_measurement: input.unitOfMeasurement || "pcs",
    p_target_delivery_date: input.targetDeliveryDate || null,
    p_additional_instructions: input.additionalInstructions.trim(),
    p_attachment_url: input.attachmentUrl || null,
    p_attachment_name: input.attachmentName || null,
    p_attachment_mime_type: input.attachmentMimeType || null,
    p_attachment_size_bytes: input.attachmentSizeBytes ?? null,
    p_product_sku: (input.productSku || "").trim(),
    p_unit_price: Math.max(0, Number(input.unitPrice) || 0),
    p_fabric_base_color: (input.fabricBaseColor || "").trim(),
    p_font_color: (input.fontColor || "").trim(),
    p_jersey_number_color: (input.jerseyNumberColor || "").trim(),
    p_additional_color_design: (input.additionalColorDesign || "").trim(),
    p_suggested_design_changes: (input.suggestedDesignChanges || "").trim(),
    p_suggested_design_changes_note: (
      input.suggestedDesignChangesNote || ""
    ).trim(),
  });

  if (error) {
    return {
      success: false,
      error: error.message || "Unable to submit custom order request.",
    };
  }

  const parsed = data as {
    success?: boolean;
    error?: string;
    request?: CustomerOrderRequestRow;
  } | null;

  if (!parsed?.success || !parsed.request) {
    return {
      success: false,
      error: parsed?.error || "Unable to save custom order request.",
    };
  }

  const mapped = await mapOrderRequestRowAsync(parsed.request);
  return {
    success: true,
    request: mapped,
    referenceCode: mapped.referenceCode,
  };
}

export async function cancelCustomerOrderRequestAsync(
  requestId: string,
  authUserId?: string,
  customerId?: string,
  referenceCode?: string,
  reason = "Cancelled by customer via Customer Portal"
): Promise<{ success: boolean; referenceCode?: string; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const { data, error } = await supabase.rpc("cancel_customer_order_request", {
    p_request_id: requestId,
    p_reason: reason,
  });

  if (error) {
    return { success: false, error: error.message };
  }

  const parsed = data as {
    success?: boolean;
    referenceCode?: string;
    error?: string;
  } | null;

  if (!parsed?.success) {
    return {
      success: false,
      error: parsed?.error || "Unable to cancel order request.",
    };
  }

  if (authUserId && customerId) {
    await recordCustomerActivityAsync({
      authUserId,
      customerId,
      category: "Order",
      action: `Cancelled ${parsed.referenceCode || referenceCode || "Order"}`,
      detail: reason,
    });
  }

  return { success: true, referenceCode: parsed.referenceCode };
}

// ============================================================================
// FULL CUSTOMER PORTAL LIVE SNAPSHOT (Strictly RLS-Scoped — Zero Fabricated Data)
// ============================================================================

function mapCustomOrderRowForCustomer(row: CustomOrderRow): CustomOrder {
  const totalAmount = Number(row.total_amount) || 0;
  const discountAmount = Number(row.discount_amount) || 0;
  const orderSubtotal =
    row.order_subtotal !== undefined && Number(row.order_subtotal) > 0
      ? Number(row.order_subtotal)
      : totalAmount + discountAmount;
  const amountPaid = Number(row.amount_paid) || 0;
  return {
    id: row.order_code,
    dbId: row.id,
    customerId: row.customer_id || undefined,
    clientName: row.client_name,
    teamName: row.team_name || undefined,
    clientContact: row.client_contact,
    sublimationType: row.sublimation_type,
    designDetails: row.design_details,
    colorway: row.colorway,
    printingOption: row.printing_option,
    orderNotes: row.order_notes,
    unitPrice: Number(row.unit_price) || 0,
    sizes: { XS: 0, S: 0, M: 0, L: 0, XL: 0, XXL: 0 },
    totalQty: Math.max(1, Number(row.total_qty) || 1),
    orderSource: row.order_source || "walk_in",
    orderSubtotal,
    discountPercentage: Number(row.discount_percentage) || 0,
    discountAmount,
    discountAuthorizedByName: row.discount_authorized_by_name || undefined,
    initialPayment: Number(row.initial_payment) || 0,
    totalAmount,
    amountPaid,
    remainingBalance:
      row.remaining_balance !== undefined
        ? Number(row.remaining_balance)
        : computeRemainingBalance(totalAmount, amountPaid),
    paymentStatus:
      row.payment_status || computeOrderPaymentStatus(totalAmount, amountPaid),
    fabricBaseColor: row.fabric_base_color || undefined,
    fontColor: row.font_color || undefined,
    jerseyNumberColor: row.jersey_number_color || undefined,
    additionalColorDesign: row.additional_color_design || undefined,
    suggestedDesignChanges: row.suggested_design_changes || undefined,
    suggestedDesignChangesNote: row.suggested_design_changes_note || undefined,
    stage: row.stage,
    specsVerified: Boolean(row.specs_verified),
    createdAt: row.order_date || row.created_at,
    fulfilledAt: row.fulfilled_at || undefined,
    jerseyTemplateImage: row.jersey_template_url || undefined,
    jerseyTemplateName: row.jersey_template_name || undefined,
  };
}

export interface CustomerPortalSnapshot {
  profile: CustomerProfile;
  catalogProducts: CustomerCatalogProduct[];
  requests: CustomerOrderRequest[];
  linkedPosOrders: CustomOrder[];
  transactions: CustomerTransactionRow[];
  payments: CustomerPaymentMonitorRow[];
  deliveries: CustomerDeliveryMonitorRow[];
  documents: CustomerDocumentRecord[];
  notifications: CustomerNotification[];
  activities: CustomerActivityEntry[];
}

export async function fetchCustomerPortalSnapshotAsync(
  authUserId: string
): Promise<CustomerPortalSnapshot | null> {
  if (!isSupabaseConfigured() || !supabase) return null;

  const loadedProfile = await fetchCustomerProfileAsync(authUserId);
  if (!loadedProfile) return null;

  const [
    catalogProducts,
    requestsRes,
    ordersRes,
    salesRes,
    notifsRes,
    actsRes,
  ] = await Promise.all([
    fetchCustomerProductCatalogAsync(),
    supabase
      .from("customer_order_requests")
      .select("*")
      .order("created_at", { ascending: false }),
    supabase
      .from("custom_orders")
      .select("*")
      .order("created_at", { ascending: false }),
    supabase
      .from("sales_transactions")
      .select("*")
      .order("recorded_at", { ascending: false }),
    supabase
      .from("customer_notifications")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(40),
    supabase
      .from("customer_activities")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(40),
  ]);

  const rawOrders = (ordersRes.data || []) as CustomOrderRow[];
  const orderCodeByUuid = new Map<string, string>();
  for (const ord of rawOrders) {
    orderCodeByUuid.set(ord.id, ord.order_code);
  }
  const customerCodeByUuid = new Map<string, string>([
    [loadedProfile.id, loadedProfile.customerCode],
  ]);

  const rawRequests = (requestsRes.data || []) as CustomerOrderRequestRow[];
  const requests = await Promise.all(
    rawRequests.map((row) =>
      mapOrderRequestRowAsync(row, orderCodeByUuid, customerCodeByUuid)
    )
  );

  const linkedPosOrders = rawOrders.map(mapCustomOrderRowForCustomer);

  // A. Transaction History (strictly from real public.sales_transactions rows)
  const rawSales = (salesRes.data || []) as SalesLogbookRow[];
  const transactions: CustomerTransactionRow[] = rawSales.map((row) => ({
    transactionRef: row.log_no,
    orderNumber:
      row.order_reference ||
      (row.order_id ? orderCodeByUuid.get(row.order_id) : "") ||
      "—",
    transactionDate: row.transaction_date || row.recorded_at,
    productDescription: row.particulars,
    quantity: Math.max(1, Number(row.qty) || 1),
    transactionValue: Number(row.amount_paid) || 0,
    paymentMethod: row.payment_method || "Cash",
    paymentType: row.payment_type,
    isVerified: row.is_verified !== false,
  }));

  // B. Payment Monitoring & Total Payments Breakdown (strictly from customer's own
  // submitted custom order requests + linked/standalone production custom_orders)
  const rawOrdersById = new Map<string, CustomOrderRow>();
  for (const ord of rawOrders) {
    rawOrdersById.set(ord.id, ord);
  }
  const coveredOrderIds = new Set<string>();
  const payments: CustomerPaymentMonitorRow[] = [];

  for (const req of requests) {
    if (req.status === "Cancelled" && !req.linkedOrderId) continue;
    const linkedOrd = req.linkedOrderId
      ? rawOrdersById.get(req.linkedOrderId)
      : undefined;
    if (linkedOrd) {
      coveredOrderIds.add(linkedOrd.id);
    }

    const firstSale = linkedOrd
      ? rawSales.find(
          (s) =>
            s.order_id === linkedOrd.id ||
            s.order_reference === linkedOrd.order_code
        )
      : undefined;

    const rawDiscAmt = linkedOrd
      ? Math.max(0, Number(linkedOrd.discount_amount) || 0)
      : req.discountAmount;
    const rawSubtotal = linkedOrd
      ? Number(linkedOrd.order_subtotal) > 0
        ? Number(linkedOrd.order_subtotal)
        : Math.max(0, (Number(linkedOrd.total_amount) || 0) + rawDiscAmt)
      : req.orderSubtotal;
    const discPct = linkedOrd
      ? Math.max(0, Number(linkedOrd.discount_percentage) || 0)
      : req.discountPercentage;
    const discAmt =
      rawDiscAmt > 0
        ? rawDiscAmt
        : Number(((rawSubtotal * discPct) / 100).toFixed(2));
    const totalDue = linkedOrd
      ? Math.max(0, Number(linkedOrd.total_amount) || 0)
      : Math.max(0, Number((rawSubtotal - discAmt).toFixed(2)));
    const paidAmt = linkedOrd
      ? Math.max(0, Number(linkedOrd.amount_paid) || 0)
      : req.amountPaid;
    const initPay = linkedOrd
      ? Math.max(0, Number(linkedOrd.initial_payment) || 0)
      : req.initialPayment;
    const balance = computeRemainingBalance(totalDue, paidAmt);
    const payStatus: CustomerPaymentMonitorRow["paymentStatus"] =
      paidAmt <= 0
        ? "Unpaid"
        : balance <= 0 && totalDue > 0
        ? "Fully Paid"
        : "Partially Paid";

    payments.push({
      invoiceNumber:
        firstSale?.or_number ||
        (linkedOrd
          ? `INV-${linkedOrd.order_code.replace(/^#/, "")}`
          : `BILL-${req.referenceCode.replace(/^REQ-/, "")}`),
      orderNumber: linkedOrd ? linkedOrd.order_code : req.referenceCode,
      invoiceDate: linkedOrd
        ? linkedOrd.order_date || linkedOrd.created_at
        : req.createdAt,
      productDescription: linkedOrd
        ? linkedOrd.sublimation_type
        : req.productDescription,
      originalSubtotal: rawSubtotal,
      discountPercentage: discPct,
      discountAmount: discAmt,
      discountAuthorizedByName: linkedOrd
        ? linkedOrd.discount_authorized_by_name || req.discountAuthorizedByName
        : req.discountAuthorizedByName,
      initialPayment: paidAmt > 0 ? initPay : 0,
      totalAmountDue: totalDue,
      invoiceAmount: totalDue,
      amountPaid: paidAmt,
      outstandingBalance: balance,
      paymentDueDate: req.targetDeliveryDate || "Upon Order Confirmation",
      paymentStatus: payStatus,
    });
  }

  for (const ord of rawOrders) {
    if (coveredOrderIds.has(ord.id)) continue;
    const firstSale = rawSales.find(
      (s) => s.order_id === ord.id || s.order_reference === ord.order_code
    );
    const discAmt = Math.max(0, Number(ord.discount_amount) || 0);
    const subtotal =
      Number(ord.order_subtotal) > 0
        ? Number(ord.order_subtotal)
        : Math.max(0, (Number(ord.total_amount) || 0) + discAmt);
    const discPct = Math.max(0, Number(ord.discount_percentage) || 0);
    const totalAmt = Math.max(0, Number(ord.total_amount) || 0);
    const paidAmt = Math.max(0, Number(ord.amount_paid) || 0);
    const initPay = paidAmt > 0 ? Math.max(0, Number(ord.initial_payment) || 0) : 0;
    const balance = computeRemainingBalance(totalAmt, paidAmt);
    const payStatus: CustomerPaymentMonitorRow["paymentStatus"] =
      paidAmt <= 0
        ? "Unpaid"
        : balance <= 0 && totalAmt > 0
        ? "Fully Paid"
        : "Partially Paid";

    payments.push({
      invoiceNumber:
        firstSale?.or_number || `INV-${ord.order_code.replace(/^#/, "")}`,
      orderNumber: ord.order_code,
      invoiceDate: ord.order_date || ord.created_at,
      productDescription: ord.sublimation_type,
      originalSubtotal: subtotal,
      discountPercentage: discPct,
      discountAmount: discAmt,
      discountAuthorizedByName: ord.discount_authorized_by_name || "",
      initialPayment: initPay,
      totalAmountDue: totalAmt,
      invoiceAmount: totalAmt,
      amountPaid: paidAmt,
      outstandingBalance: balance,
      paymentDueDate: "Upon Release",
      paymentStatus: payStatus,
    });
  }

  // C. Delivery Monitoring (strictly from real requests & production orders)
  const deliveries: CustomerDeliveryMonitorRow[] = [];
  for (const r of requests) {
    if (
      r.deliveryReference ||
      r.dispatchDate ||
      r.actualDeliveryDate ||
      [
        "In Production",
        "Ready for Delivery",
        "Dispatched",
        "Delivered",
        "Completed",
      ].includes(r.status)
    ) {
      deliveries.push({
        deliveryRef:
          r.deliveryReference || `DLV-${r.referenceCode.replace(/^REQ-/, "")}`,
        orderNumber: r.linkedOrderCode || r.referenceCode,
        productDescription: r.productDescription,
        dispatchDate: r.dispatchDate || "Pending Dispatch",
        expectedDeliveryDate:
          r.expectedDeliveryDate || r.targetDeliveryDate || "To Be Scheduled",
        actualDeliveryDate: r.actualDeliveryDate || "Pending Delivery",
        deliveryStatus: r.status,
      });
    }
  }
  for (const ord of linkedPosOrders) {
    const alreadyCovered = deliveries.some((d) => d.orderNumber === ord.id);
    if (!alreadyCovered) {
      deliveries.push({
        deliveryRef: `DLV-${ord.id.replace(/^#/, "")}`,
        orderNumber: ord.id,
        productDescription: ord.sublimationType,
        dispatchDate:
          ord.stage === "Released"
            ? ord.fulfilledAt || "Dispatched"
            : "Pending Dispatch",
        expectedDeliveryDate: "Scheduled by JM Maker",
        actualDeliveryDate:
          ord.stage === "Released"
            ? ord.fulfilledAt || "Delivered"
            : "Pending Delivery",
        deliveryStatus: ord.stage === "Released" ? "Delivered" : ord.stage,
      });
    }
  }

  // D. Authorized Customer Documents (derived strictly from real database rows)
  const documents: CustomerDocumentRecord[] = [];
  for (const r of requests) {
    documents.push({
      id: `DOC-SO-${r.id}`,
      docNumber: `SO-${r.referenceCode.replace(/^REQ-/, "")}`,
      docType: "Sales Order",
      title: `Custom Order Request — ${r.productDescription}`,
      relatedOrderRef: r.linkedOrderCode || r.referenceCode,
      dateIssued: r.createdAt,
      statusLabel: r.status,
      amount: r.quotedAmount,
      summaryLines: [
        `Customer: ${r.customerName}${r.companyName ? ` (${r.companyName})` : ""}`,
        `Contact: ${r.contactInfo}`,
        `Product: ${r.productDescription}`,
        `Quantity: ${r.quantity} ${r.unitOfMeasurement}`,
        r.fabricBaseColor ? `Fabric Base Color: ${r.fabricBaseColor}` : "",
        r.fontColor ? `Font Color: ${r.fontColor}` : "",
        r.jerseyNumberColor ? `Jersey Number Color: ${r.jerseyNumberColor}` : "",
        r.additionalColorDesign
          ? `Additional Color Design: ${r.additionalColorDesign}`
          : "",
        r.suggestedDesignChanges
          ? `Suggested Design Changes: ${r.suggestedDesignChanges}${
              r.suggestedDesignChangesNote
                ? ` (${r.suggestedDesignChangesNote})`
                : ""
            }`
          : "",
        !r.fabricBaseColor && r.colorOptions.length
          ? `Colors: ${r.colorOptions.join(" / ")}`
          : "",
        r.designSpecOptions.length
          ? `Design Specs: ${r.designSpecOptions.join(", ")}`
          : "",
        r.requestedSpecs ? `Specifications: ${r.requestedSpecs}` : "",
        r.additionalInstructions
          ? `Additional Instructions: ${r.additionalInstructions}`
          : "",
      ].filter(Boolean),
    });

    if (r.quotedAmount !== null || r.status === "Quotation Sent") {
      documents.push({
        id: `DOC-QT-${r.id}`,
        docNumber: `QT-${r.referenceCode.replace(/^REQ-/, "")}`,
        docType: "Quotation",
        title: `Official Quotation — ${r.productDescription}`,
        relatedOrderRef: r.referenceCode,
        dateIssued: r.updatedAt,
        statusLabel: r.status,
        amount: r.quotedAmount,
        summaryLines: [
          `Quotation For: ${r.customerName}`,
          `Item: ${r.productDescription} (${r.quantity} ${r.unitOfMeasurement})`,
          `Quoted Total: ${
            r.quotedAmount !== null ? `₱${r.quotedAmount.toFixed(2)}` : "Pending"
          }`,
          r.ownerNotes ? `JM Maker Note: ${r.ownerNotes}` : "",
        ].filter(Boolean),
      });
    }

    if (
      ["Ready for Delivery", "Dispatched", "Delivered", "Completed"].includes(
        r.status
      )
    ) {
      documents.push({
        id: `DOC-DR-${r.id}`,
        docNumber:
          r.deliveryReference || `DR-${r.referenceCode.replace(/^REQ-/, "")}`,
        docType: "Delivery Receipt",
        title: `Delivery Receipt — ${r.productDescription}`,
        relatedOrderRef: r.linkedOrderCode || r.referenceCode,
        dateIssued: r.actualDeliveryDate || r.dispatchDate || r.updatedAt,
        statusLabel: r.status,
        amount: r.quotedAmount,
        summaryLines: [
          `Recipient: ${r.customerName}`,
          `Delivery Address: ${loadedProfile.completeAddress || "On file"}`,
          `Items: ${r.productDescription} (${r.quantity} ${r.unitOfMeasurement})`,
          `Dispatch Date: ${r.dispatchDate || "Pending"}`,
          `Delivery Status: ${r.status}`,
        ],
      });
    }

    if (r.attachmentUrl && r.attachmentName) {
      documents.push({
        id: `DOC-ATT-${r.id}`,
        docNumber: `SPEC-${r.referenceCode.replace(/^REQ-/, "")}`,
        docType: "Product Document",
        title: r.attachmentName,
        relatedOrderRef: r.referenceCode,
        dateIssued: r.createdAt,
        statusLabel: "Attached File",
        amount: null,
        summaryLines: [
          `Attached to: ${r.referenceCode} — ${r.productDescription}`,
          `File Name: ${r.attachmentName}`,
        ],
        attachmentDataUrl: r.attachmentUrl,
        attachmentFileName: r.attachmentName,
        attachmentMimeType: r.attachmentMimeType,
      });
    }
  }

  for (const p of payments) {
    documents.push({
      id: `DOC-INV-${p.invoiceNumber}-${p.orderNumber}`,
      docNumber: p.invoiceNumber,
      docType: "Invoice",
      title: `Billing Invoice — ${p.productDescription}`,
      relatedOrderRef: p.orderNumber,
      dateIssued: p.invoiceDate,
      statusLabel: p.paymentStatus,
      amount: p.invoiceAmount,
      summaryLines: [
        `Billed To: ${loadedProfile.fullName}`,
        `Order Reference: ${p.orderNumber}`,
        `Original Order Subtotal: ₱${p.originalSubtotal.toFixed(2)}`,
        `Discount (${p.discountPercentage}%): -₱${p.discountAmount.toFixed(2)}`,
        `Total Amount Due: ₱${p.totalAmountDue.toFixed(2)}`,
        `Initial Payment / Downpayment: ₱${p.initialPayment.toFixed(2)}`,
        `Total Amount Paid: ₱${p.amountPaid.toFixed(2)}`,
        `Remaining Balance: ₱${p.outstandingBalance.toFixed(2)}`,
        `Payment Status: ${p.paymentStatus}`,
      ],
    });
  }

  const notifications: CustomerNotification[] = (
    (notifsRes.data || []) as CustomerNotificationRow[]
  ).map((row) => ({
    id: row.id,
    customerId: row.customer_id,
    requestId: row.request_id || null,
    title: row.title,
    message: row.message,
    severity: row.severity || "info",
    isRead: Boolean(row.is_read),
    createdAt: row.created_at,
  }));

  const activities: CustomerActivityEntry[] = (
    (actsRes.data || []) as CustomerActivityRow[]
  ).map((row) => ({
    id: row.id,
    customerId: row.customer_id,
    category: row.category || "Account",
    action: row.action,
    detail: row.detail || "",
    timestamp: row.created_at,
  }));

  return {
    profile: loadedProfile,
    catalogProducts,
    requests,
    linkedPosOrders,
    transactions,
    payments,
    deliveries,
    documents,
    notifications,
    activities,
  };
}

export async function markCustomerNotificationsReadAsync(
  ids?: string[]
): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;
  let query = supabase
    .from("customer_notifications")
    .update({ is_read: true })
    .eq("is_read", false);

  if (ids && ids.length > 0) {
    query = query.in("id", ids);
  }
  await query;
}

// ============================================================================
// OWNER DASHBOARD ADMIN MODULE HELPERS (Live Supabase)
// ============================================================================

export async function ownerFetchCustomerPortalAdminDataAsync(): Promise<{
  requests: CustomerOrderRequest[];
  registeredCustomers: CustomerProfile[];
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { requests: [], registeredCustomers: [] };
  }

  const [reqsRes, custsRes, ordersRes] = await Promise.all([
    supabase
      .from("customer_order_requests")
      .select("*")
      .order("created_at", { ascending: false }),
    supabase
      .from("customers")
      .select(
        "id, auth_user_id, customer_code, full_name, age, address, contact_number, email, organization, avatar_url, account_type, is_verified, created_at, updated_at"
      )
      .order("created_at", { ascending: false }),
    supabase.from("custom_orders").select("id, order_code"),
  ]);

  const orderCodeByUuid = new Map<string, string>();
  for (const ord of (ordersRes.data || []) as Array<{
    id: string;
    order_code: string;
  }>) {
    orderCodeByUuid.set(ord.id, ord.order_code);
  }

  const rawCustomers = (custsRes.data || []) as CustomerRow[];
  const customerCodeByUuid = new Map<string, string>();
  for (const c of rawCustomers) {
    customerCodeByUuid.set(c.id, c.customer_code);
  }

  const registeredCustomers: CustomerProfile[] = rawCustomers
    .filter((c) => c.account_type === "registered" || Boolean(c.auth_user_id))
    .map((c) => ({
      id: c.id,
      authUserId: c.auth_user_id || "",
      customerCode: c.customer_code,
      fullName: c.full_name,
      age: c.age ?? null,
      completeAddress: c.address || "",
      address: c.address || "",
      phoneNumber: c.contact_number || "",
      contactNumber: c.contact_number || "",
      companyName: c.organization || "",
      email: c.email || "",
      avatarUrl: c.avatar_url || "",
      isVerified: Boolean(c.is_verified),
      profileCompleted: Boolean(c.full_name),
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }));

  const rawRequests = (reqsRes.data || []) as CustomerOrderRequestRow[];
  const requests = await Promise.all(
    rawRequests.map((r) =>
      mapOrderRequestRowAsync(r, orderCodeByUuid, customerCodeByUuid)
    )
  );

  return { requests, registeredCustomers };
}

export async function ownerUpdateOrderRequestInSupabaseAsync(
  requestId: string,
  updates: {
    status: CustomerOrderRequestStatus;
    quotedAmount: number | null;
    ownerNotes: string;
    dispatchDate?: string | null;
    expectedDeliveryDate?: string | null;
    actualDeliveryDate?: string | null;
    discountPercentage?: number | null;
  }
): Promise<{
  success: boolean;
  request?: CustomerOrderRequest;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const { data, error } = await supabase.rpc(
    "owner_update_customer_order_request",
    {
      p_request_id: requestId,
      p_status: updates.status,
      p_quoted_amount: updates.quotedAmount,
      p_owner_notes: updates.ownerNotes.trim(),
      p_dispatch_date: updates.dispatchDate || null,
      p_expected_delivery_date: updates.expectedDeliveryDate || null,
      p_actual_delivery_date: updates.actualDeliveryDate || null,
      p_discount_percentage:
        updates.discountPercentage !== undefined
          ? updates.discountPercentage
          : null,
    }
  );

  if (error) {
    return { success: false, error: error.message };
  }

  const parsed = data as {
    success?: boolean;
    error?: string;
    request?: CustomerOrderRequestRow;
  } | null;

  if (!parsed?.success || !parsed.request) {
    return {
      success: false,
      error: parsed?.error || "Unable to update customer order request.",
    };
  }

  const mapped = await mapOrderRequestRowAsync(parsed.request);
  return { success: true, request: mapped };
}

export async function ownerLinkRequestToOrderInSupabaseAsync(
  requestId: string,
  orderCode: string
): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const { data, error } = await supabase.rpc(
    "owner_link_customer_request_to_order",
    {
      p_request_id: requestId,
      p_order_code: orderCode,
    }
  );

  if (error) {
    return { success: false, error: error.message };
  }

  const parsed = data as { success?: boolean; error?: string } | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: parsed?.error || "Unable to link request to POS order.",
    };
  }
  return { success: true };
}

// ============================================================================
// LIVE REALTIME SUBSCRIPTIONS (Customer Portal & Owner Admin)
// ============================================================================

export function subscribeToCustomerPortalRealtime(
  authUserId: string,
  onChange: () => void
): () => void {
  if (!isSupabaseConfigured() || !supabase) return () => {};

  let debounceTimer: number | undefined;
  const trigger = (): void => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => onChange(), 350);
  };

  const channel = supabase
    .channel(`customer-portal-${authUserId}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "inventory_items" },
      trigger
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "inventory_item_sizes" },
      trigger
    )
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "customer_order_requests",
        filter: `customer_auth_user_id=eq.${authUserId}`,
      },
      trigger
    )
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "customer_notifications",
        filter: `customer_auth_user_id=eq.${authUserId}`,
      },
      trigger
    )
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "customer_activities",
        filter: `customer_auth_user_id=eq.${authUserId}`,
      },
      trigger
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "custom_orders" },
      trigger
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "sales_transactions" },
      trigger
    )
    .subscribe();

  return () => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    void supabase?.removeChannel(channel);
  };
}

export function subscribeToOwnerCustomerPortalRealtime(
  onChange: () => void
): () => void {
  if (!isSupabaseConfigured() || !supabase) return () => {};

  let debounceTimer: number | undefined;
  const trigger = (): void => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => onChange(), 400);
  };

  const channel = supabase
    .channel("owner-customer-portal-admin")
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "customer_order_requests" },
      trigger
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "customers" },
      trigger
    )
    .subscribe();

  return () => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    void supabase?.removeChannel(channel);
  };
}
