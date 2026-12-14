// ============================================================================
// JM MAKER SPORTSWEAR — CUSTOMER ACCOUNT PORTAL DATA & STORAGE SERVICE
// Connects the Customer Account Portal directly to live Supabase PostgreSQL
// tables, strict per-customer RLS policies, atomic RPCs, and the private
// `jm-store-customer-files` Storage bucket. Zero hardcoded or mock data.
// ============================================================================

import { sortSizeCodes } from "../config/constants";
import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import type {
  CustomerCatalogProduct,
  CustomerCatalogSizeStock,
  CustomerNotification,
  CustomerOrderRequest,
  CustomerOrderRequestInput,
  CustomerOrderRequestStatus,
  CustomerOrderStatusHistoryEntry,
  CustomerProfile,
  OrderUnitOfMeasurement,
} from "../types/customer.types";
import type {
  CustomerNotificationRow,
  CustomerOrderRequestRow,
  InventoryItemRow,
  InventoryItemSizeRow,
} from "../types/database.types";
import { compressImageFile } from "../utils/imageCompressor";
import { logWarn } from "../utils/logger";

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

    return {
      success: true,
      storageRef: `${CUSTOMER_FILE_REF_PREFIX}${objectPath}`,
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
// CUSTOMER PROFILE CRUD (Strictly scoped to current authenticated customer)
// ============================================================================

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
      companyName?: string;
      contactNumber?: string;
      email?: string;
      address?: string;
      avatarUrl?: string;
      createdAt?: string;
    };
  } | null;

  if (!parsed?.success || !parsed.customer) return null;

  return {
    id: parsed.customer.id || "",
    authUserId,
    customerCode: parsed.customer.customerCode || "",
    fullName: parsed.customer.fullName || "JM Customer",
    age: null,
    completeAddress: parsed.customer.address || "",
    phoneNumber: parsed.customer.contactNumber || "",
    companyName: parsed.customer.companyName || "",
    contactNumber: parsed.customer.contactNumber || "",
    email: parsed.customer.email || "",
    address: parsed.customer.address || "",
    avatarUrl: parsed.customer.avatarUrl || "",
    profileCompleted: Boolean(parsed.customer.fullName),
    createdAt: parsed.customer.createdAt || new Date().toISOString(),
  };
}

export async function updateCustomerProfileAsync(
  authUserId: string,
  updates: {
    fullName: string;
    companyName: string;
    contactNumber: string;
    address: string;
    avatarUrl?: string;
  }
): Promise<{ success: boolean; profile?: CustomerProfile; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const cleanName = updates.fullName.trim();
  if (cleanName.length < 2) {
    return { success: false, error: "Full name must be at least 2 characters." };
  }

  const payload: {
    full_name: string;
    organization: string;
    contact_number: string;
    address: string;
    avatar_url?: string;
    updated_at: string;
  } = {
    full_name: cleanName,
    organization: updates.companyName.trim(),
    contact_number: updates.contactNumber.trim(),
    address: updates.address.trim(),
    updated_at: new Date().toISOString(),
  };

  if (updates.avatarUrl !== undefined) {
    payload.avatar_url = updates.avatarUrl;
  }

  const { data, error } = await supabase
    .from("customers")
    .update(payload)
    .eq("auth_user_id", authUserId)
    .select(
      "id, auth_user_id, customer_code, full_name, organization, contact_number, email, address, avatar_url, created_at"
    )
    .single();

  if (error || !data) {
    return {
      success: false,
      error: error?.message || "Unable to save profile updates right now.",
    };
  }

  // Keep Supabase Auth metadata aligned in best-effort manner
  await supabase.auth.updateUser({
    data: {
      full_name: cleanName,
      company_name: updates.companyName.trim(),
      mobile_number: updates.contactNumber.trim(),
    },
  });

  return {
    success: true,
    profile: {
      id: data.id,
      authUserId: data.auth_user_id || authUserId,
      customerCode: data.customer_code,
      fullName: data.full_name,
      age: null,
      completeAddress: data.address || "",
      phoneNumber: data.contact_number || "",
      companyName: data.organization || "",
      contactNumber: data.contact_number || "",
      email: data.email || "",
      address: data.address || "",
      avatarUrl: data.avatar_url || "",
      profileCompleted: Boolean(data.full_name),
      createdAt: data.created_at,
    },
  };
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
// FINISHED GOODS INVENTORY CATALOG (Live read-only from Supabase)
// ============================================================================

export async function fetchFinishedGoodsCatalogAsync(): Promise<
  CustomerCatalogProduct[]
> {
  if (!isSupabaseConfigured() || !supabase) return [];

  const { data: items, error: itemsErr } = await supabase
    .from("inventory_items")
    .select(
      "id, sku_code, item_name, category, product_description, product_subcategory, size_info, size_options, color_info, qty, unit_price, low_stock_threshold, status, image_url, updated_at"
    )
    .eq("category", "Stock Apparel")
    .order("item_name", { ascending: true });

  if (itemsErr || !items) {
    logWarn("CustomerPortalService", "Failed to load Finished Goods catalog.", itemsErr);
    return [];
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

  return itemRows.map((row) => {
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
    const threshold = Math.max(0, Math.floor(Number(row.low_stock_threshold) || 10));
    const availabilityStatus: CustomerCatalogProduct["availabilityStatus"] =
      qty <= 0 ? "Out of Stock" : qty <= threshold ? "Low Stock" : "In Stock";

    return {
      id: row.id,
      skuCode: row.sku_code || "SKU",
      name: row.item_name || "Sportswear Item",
      productType: row.product_subcategory || "Stock Apparel",
      description: row.product_description || "",
      colorway: row.color_info || "",
      specifications: row.product_description || "",
      sizeSummary:
        sortedSizes.length > 0
          ? sortedSizes.map((s) => s.sizeLabel).join(", ")
          : row.size_info || "Standard Sizes",
      unitPrice: Number(row.unit_price) || 0,
      stockQty: qty,
      unitOfMeasurement: "pcs",
      lowStockThreshold: threshold,
      availabilityStatus,
      imageUrl: row.image_url || undefined,
      sizes: sortedSizes,
      updatedAt: row.updated_at,
    };
  });
}

// ============================================================================
// CUSTOMER CUSTOM ORDER REQUESTS & 8-STAGE STATUS TRACKING
// ============================================================================

function mapOrderRequestRow(row: CustomerOrderRequestRow): CustomerOrderRequest {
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

  return {
    id: row.id,
    referenceCode: row.reference_code,
    customerId: row.customer_id,
    customerName: row.customer_name,
    companyName: row.company_name || "",
    contactInfo: row.contact_info,
    productDescription: row.product_description,
    requestedSpecs: row.requested_specs || "",
    colorOptions: Array.isArray(row.color_options) ? row.color_options : [],
    designSpecOptions: Array.isArray(row.design_spec_options)
      ? row.design_spec_options
      : [],
    dimensionsOrSizes: row.dimensions_or_sizes || "",
    sizeBreakdown,
    quantity: Math.max(1, Math.floor(Number(row.quantity) || 1)),
    unitOfMeasurement: (row.unit_of_measurement || "pcs") as OrderUnitOfMeasurement,
    targetDeliveryDate: row.target_delivery_date || null,
    additionalInstructions: row.additional_instructions || "",
    attachmentUrl: row.attachment_url || null,
    attachmentName: row.attachment_name || null,
    attachmentMimeType: row.attachment_mime_type || null,
    attachmentSizeBytes: row.attachment_size_bytes ?? null,
    status: (row.status || "Submitted") as CustomerOrderRequestStatus,
    quotedAmount: row.quoted_amount !== null ? Number(row.quoted_amount) : null,
    ownerNotes: row.owner_notes || "",
    customerCode: "",
    linkedOrderId: row.linked_order_id || null,
    deliveryReference: null,
    dispatchDate: null,
    expectedDeliveryDate: row.target_delivery_date || null,
    actualDeliveryDate: null,
    statusHistory,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function fetchCustomerOrderRequestsAsync(): Promise<
  CustomerOrderRequest[]
> {
  if (!isSupabaseConfigured() || !supabase) return [];

  const { data, error } = await supabase
    .from("customer_order_requests")
    .select("*")
    .order("created_at", { ascending: false });

  if (error || !data) {
    logWarn("CustomerPortalService", "Failed to fetch customer order requests.", error);
    return [];
  }

  return (data as CustomerOrderRequestRow[]).map(mapOrderRequestRow);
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

  const mapped = mapOrderRequestRow(parsed.request);
  return {
    success: true,
    request: mapped,
    referenceCode: mapped.referenceCode,
  };
}

export async function cancelCustomerOrderRequestAsync(
  requestId: string,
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

  return { success: true, referenceCode: parsed.referenceCode };
}

// ============================================================================
// CUSTOMER NOTIFICATIONS
// ============================================================================

export async function fetchCustomerNotificationsAsync(): Promise<
  CustomerNotification[]
> {
  if (!isSupabaseConfigured() || !supabase) return [];

  const { data, error } = await supabase
    .from("customer_notifications")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(40);

  if (error || !data) {
    logWarn("CustomerPortalService", "Failed to load customer notifications.", error);
    return [];
  }

  return (data as CustomerNotificationRow[]).map((row) => ({
    id: row.id,
    customerId: row.customer_id,
    requestId: row.request_id || null,
    title: row.title,
    message: row.message,
    severity: row.severity || "info",
    isRead: Boolean(row.is_read),
    createdAt: row.created_at,
  }));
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
// LIVE REALTIME SUBSCRIPTION (Inventory, Own Requests & Notifications)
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
    .subscribe();

  return () => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    void supabase?.removeChannel(channel);
  };
}
