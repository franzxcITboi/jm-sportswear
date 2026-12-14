// ============================================================================
// JM MAKER SPORTSWEAR — LOCAL PROTOTYPE CUSTOMER PORTAL & ACCOUNT SERVICE
// 100% local persistence using browser localStorage, seamlessly integrated
// with the existing SystemState store (`jm_pos_inventory_system_v3`) so
// products, customers, orders, payments, and deliveries stay unified with
// ZERO cloud/Supabase dependency and ZERO duplicate records.
//
// Future backend integration note: All public functions share clean async-
// friendly contracts so Supabase or another API can be swapped in later.
// ============================================================================

import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  ORDER_PACKAGE_OPTIONS,
  sortSizeCodes,
  STANDARD_SIZES,
} from "../config/constants";
import {
  appendAuditLog,
  findOrCreateCustomer,
  generateNextCustomerCode,
  loadSystemState,
  pushNotification,
  saveSystemState,
} from "../store/systemStore";
import type { OwnerSession } from "../types/auth.types";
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
  CustomerPaymentMonitorRow,
  CustomerProfile,
  CustomerTransactionRow,
} from "../types/customer.types";
import type { CustomOrder, SystemState } from "../types/system.types";
import { computeOrderPaymentStatus, computeRemainingBalance } from "../utils/calculations";
import { formatLogbookDateNow, formatTimeNow, getTodayIsoDate } from "../utils/formatters";
import { compressImageFile } from "../utils/imageCompressor";
import { validatePhMobileNumber } from "../utils/phoneValidation";

export const LOCAL_PORTAL_STORAGE_KEY = "jm_customer_portal_local_v1";
const LOCAL_OWNER_DEFAULT_EMAILS = new Set([
  "owner@jmmaker.ph",
  "jmmakersportswear16@gmail.com",
  "admin@jmmaker.ph",
]);
const LOCAL_OWNER_DEFAULT_PASSWORDS = new Set(["jmmaker2022", "owner1234"]);

export const MAX_LOCAL_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4 MB localStorage-safe cap

interface LocalPortalDatabase {
  customers: CustomerProfile[];
  orderRequests: CustomerOrderRequest[];
  notifications: CustomerNotification[];
  activities: CustomerActivityEntry[];
}

function createEmptyLocalPortalDb(): LocalPortalDatabase {
  return {
    customers: [],
    orderRequests: [],
    notifications: [],
    activities: [],
  };
}

function loadLocalPortalDb(): LocalPortalDatabase {
  try {
    const raw = localStorage.getItem(LOCAL_PORTAL_STORAGE_KEY);
    if (!raw) return createEmptyLocalPortalDb();
    const parsed = JSON.parse(raw) as Partial<LocalPortalDatabase>;
    return {
      customers: Array.isArray(parsed.customers) ? parsed.customers : [],
      orderRequests: Array.isArray(parsed.orderRequests)
        ? parsed.orderRequests
        : [],
      notifications: Array.isArray(parsed.notifications)
        ? parsed.notifications
        : [],
      activities: Array.isArray(parsed.activities) ? parsed.activities : [],
    };
  } catch {
    return createEmptyLocalPortalDb();
  }
}

function saveLocalPortalDb(db: LocalPortalDatabase): void {
  localStorage.setItem(LOCAL_PORTAL_STORAGE_KEY, JSON.stringify(db));
}

function normalizePhoneLookup(raw: string): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("63") && digits.length === 12) {
    return `0${digits.slice(2)}`;
  }
  if (digits.startsWith("9") && digits.length === 10) {
    return `0${digits}`;
  }
  return digits;
}

function syncCustomerIntoSystemState(profile: CustomerProfile): void {
  const sys = loadSystemState();
  if (!Array.isArray(sys.customers)) sys.customers = [];

  const phoneNorm = normalizePhoneLookup(profile.phoneNumber);
  const existing = sys.customers.find(
    (c) =>
      c.customerCode === profile.customerCode ||
      c.id === profile.customerCode ||
      (phoneNorm && normalizePhoneLookup(c.contactNumber) === phoneNorm)
  );

  if (existing) {
    existing.fullName = profile.fullName;
    existing.age = profile.age;
    existing.address = profile.completeAddress;
    existing.contactNumber = profile.phoneNumber;
    if (profile.companyName) existing.organization = profile.companyName;
    if (profile.email) existing.email = profile.email;
  } else {
    sys.customers.unshift({
      id: profile.customerCode,
      customerCode: profile.customerCode,
      fullName: profile.fullName,
      age: profile.age,
      address: profile.completeAddress,
      contactNumber: profile.phoneNumber,
      email: profile.email || "",
      organization: profile.companyName || "",
      notes: "Registered via Customer Portal",
      createdAt: formatLogbookDateNow(),
    });
  }
  saveSystemState(sys);
}

function recordCustomerActivityInternal(
  db: LocalPortalDatabase,
  customerId: string,
  category: CustomerActivityEntry["category"],
  action: string,
  detail: string
): void {
  db.activities.unshift({
    id: `ACT-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    customerId,
    category,
    action,
    detail,
    timestamp: formatLogbookDateNow(),
  });
  if (db.activities.length > 200) {
    db.activities = db.activities.slice(0, 200);
  }
}

function pushCustomerNotificationInternal(
  db: LocalPortalDatabase,
  notif: Omit<CustomerNotification, "id" | "isRead" | "createdAt">
): void {
  db.notifications.unshift({
    id: `CNOTIF-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    isRead: false,
    createdAt: new Date().toISOString(),
    ...notif,
  });
  if (db.notifications.length > 150) {
    db.notifications = db.notifications.slice(0, 150);
  }
}

// ============================================================================
// 1. LOCAL CUSTOMER ACCOUNT CREATION & RETURNING SIGN-IN
// ============================================================================

export interface LocalCustomerCreateInput {
  fullName: string;
  age: string | number;
  completeAddress: string;
  phoneNumber: string;
}

export interface LocalCustomerValidationResult {
  valid: boolean;
  errors: {
    fullName?: string;
    age?: string;
    completeAddress?: string;
    phoneNumber?: string;
  };
  normalizedPhone?: string;
  parsedAge?: number;
}

export function validateLocalCustomerProfileInput(
  input: LocalCustomerCreateInput
): LocalCustomerValidationResult {
  const errors: LocalCustomerValidationResult["errors"] = {};

  const name = String(input.fullName || "").trim();
  if (!name) {
    errors.fullName = "Full Name is required.";
  } else if (name.length < 2) {
    errors.fullName = "Full Name must be at least 2 characters.";
  }

  const ageRaw = String(input.age ?? "").trim();
  const parsedAge = Number.parseInt(ageRaw, 10);
  if (!ageRaw) {
    errors.age = "Age is required.";
  } else if (!Number.isFinite(parsedAge) || String(parsedAge) !== ageRaw) {
    errors.age = "Enter a valid whole number for Age.";
  } else if (parsedAge < 13 || parsedAge > 120) {
    errors.age = "Age must be between 13 and 120.";
  }

  const address = String(input.completeAddress || "").trim();
  if (!address) {
    errors.completeAddress = "Complete Address is required.";
  } else if (address.length < 6) {
    errors.completeAddress = "Please enter your complete street, barangay, and city.";
  }

  const phoneCheck = validatePhMobileNumber(String(input.phoneNumber || ""), true);
  if (!phoneCheck.valid) {
    errors.phoneNumber =
      phoneCheck.error || "Enter a valid Philippine phone number (e.g., 09171234567).";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    normalizedPhone: phoneCheck.valid ? phoneCheck.normalized : undefined,
    parsedAge: Number.isFinite(parsedAge) ? parsedAge : undefined,
  };
}

function buildCustomerSessionFromProfile(profile: CustomerProfile): OwnerSession {
  return {
    userId: profile.id,
    email: profile.email || profile.phoneNumber,
    mobileNumber: profile.phoneNumber,
    ownerName: profile.fullName,
    companyName: profile.companyName,
    customerId: profile.id,
    customerCode: profile.customerCode,
    age: profile.age,
    address: profile.completeAddress,
    avatarUrl: profile.avatarUrl,
    loggedInAt: formatTimeNow(),
    role: "customer",
    authMode: "local_prototype",
  };
}

/**
 * Registers a new local Customer Account (4 required fields: Full Name, Age,
 * Complete Address, Phone Number), persists locally, syncs into SystemState,
 * and returns the active Customer session.
 */
export function createLocalCustomerAccount(input: LocalCustomerCreateInput): {
  success: boolean;
  profile?: CustomerProfile;
  session?: OwnerSession;
  errors?: LocalCustomerValidationResult["errors"];
  error?: string;
} {
  const check = validateLocalCustomerProfileInput(input);
  if (!check.valid || !check.normalizedPhone || !check.parsedAge) {
    return {
      success: false,
      errors: check.errors,
      error: "Please complete all required customer information fields.",
    };
  }

  const db = loadLocalPortalDb();
  const sys = loadSystemState();
  const normalizedPhone = check.normalizedPhone;
  const lookupPhone = normalizePhoneLookup(normalizedPhone);

  const duplicate = db.customers.find(
    (c) => normalizePhoneLookup(c.phoneNumber) === lookupPhone
  );
  if (duplicate) {
    return {
      success: false,
      errors: {
        phoneNumber:
          "This phone number already has a customer account. Please sign in instead.",
      },
      error: "An account with this phone number already exists. Please use Sign In.",
    };
  }

  const combinedExisting = [
    ...(sys.customers || []),
    ...db.customers.map((c) => ({
      id: c.customerCode,
      customerCode: c.customerCode,
      fullName: c.fullName,
      contactNumber: c.phoneNumber,
      createdAt: c.createdAt,
    })),
  ];
  const customerCode = generateNextCustomerCode(combinedExisting);
  const nowIso = new Date().toISOString();

  const created: CustomerProfile = {
    id: `CUST-LOCAL-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    authUserId: `local-${customerCode.toLowerCase()}`,
    customerCode,
    loginIdentifier: normalizedPhone,
    fullName: input.fullName.trim(),
    age: check.parsedAge,
    completeAddress: input.completeAddress.trim(),
    phoneNumber: normalizedPhone,
    companyName: "",
    email: "",
    avatarUrl: "",
    profileCompleted: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  db.customers.unshift(created);
  recordCustomerActivityInternal(
    db,
    created.id,
    "Account",
    "Customer Account Created",
    `Registered profile ${customerCode} (${created.fullName}).`
  );
  pushCustomerNotificationInternal(db, {
    customerId: created.id,
    requestId: null,
    title: "Welcome to JM Maker Sportswear!",
    message:
      "Your customer account is ready. Browse our Product Catalog or submit a Custom Order Request anytime.",
    severity: "success",
  });
  saveLocalPortalDb(db);
  syncCustomerIntoSystemState(created);

  return {
    success: true,
    profile: created,
    session: buildCustomerSessionFromProfile(created),
  };
}

/**
 * Signs in a returning local Customer by Phone Number or Full Name.
 */
export function signInLocalCustomer(identifier: string): {
  success: boolean;
  profile?: CustomerProfile;
  session?: OwnerSession;
  error?: string;
} {
  const raw = String(identifier || "").trim();
  if (!raw) {
    return {
      success: false,
      error: "Please enter your registered Phone Number or Full Name.",
    };
  }

  const db = loadLocalPortalDb();
  const phoneNorm = normalizePhoneLookup(raw);
  const lowerRaw = raw.toLowerCase();

  let matched = db.customers.find((c) => {
    const cPhone = normalizePhoneLookup(c.phoneNumber);
    if (phoneNorm.length >= 10 && cPhone === phoneNorm) return true;
    if (c.fullName.trim().toLowerCase() === lowerRaw) return true;
    if (c.customerCode.toLowerCase() === lowerRaw) return true;
    if (c.email && c.email.trim().toLowerCase() === lowerRaw) return true;
    return false;
  });

  // Also check if customer exists in Owner's SystemState.customers (reuse existing records!)
  if (!matched) {
    const sys = loadSystemState();
    const sysCust = (sys.customers || []).find((c) => {
      const cPhone = normalizePhoneLookup(c.contactNumber);
      if (phoneNorm.length >= 10 && cPhone === phoneNorm) return true;
      if (c.fullName.trim().toLowerCase() === lowerRaw) return true;
      if (c.customerCode.toLowerCase() === lowerRaw) return true;
      return false;
    });

    if (sysCust) {
      const nowIso = new Date().toISOString();
      matched = {
        id: `CUST-LOCAL-${sysCust.customerCode}`,
        authUserId: `local-${sysCust.customerCode.toLowerCase()}`,
        customerCode: sysCust.customerCode,
        loginIdentifier: sysCust.contactNumber || sysCust.fullName,
        fullName: sysCust.fullName,
        age: sysCust.age ?? null,
        completeAddress: sysCust.address || "",
        phoneNumber: sysCust.contactNumber || "",
        companyName: sysCust.organization || "",
        email: sysCust.email || "",
        avatarUrl: "",
        profileCompleted: Boolean(
          sysCust.fullName && sysCust.age && sysCust.address && sysCust.contactNumber
        ),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      db.customers.unshift(matched);
      saveLocalPortalDb(db);
    }
  }

  if (!matched) {
    return {
      success: false,
      error:
        "No registered customer account matches that phone number or name. Click 'Create New Account' to register.",
    };
  }

  recordCustomerActivityInternal(
    db,
    matched.id,
    "Account",
    "Signed In",
    "Accessed Customer Account Portal."
  );
  saveLocalPortalDb(db);

  return {
    success: true,
    profile: matched,
    session: buildCustomerSessionFromProfile(matched),
  };
}

/**
 * Authenticates the Store Owner locally for the prototype (no Supabase/cloud auth).
 * Checks any locally saved owner accounts first, plus built-in local prototype owner credentials.
 */
export function signInLocalOwner(
  emailInput: string,
  passwordInput: string
): {
  success: boolean;
  session?: OwnerSession;
  error?: string;
} {
  const email = String(emailInput || "").trim().toLowerCase();
  const password = String(passwordInput || "");

  if (!email) {
    return { success: false, error: "Please enter the Owner email address." };
  }
  if (!password) {
    return { success: false, error: "Please enter the Owner password." };
  }

  // 1. Check any locally registered owner accounts saved earlier
  try {
    const raw = localStorage.getItem("jm_owner_registered_accounts");
    if (raw) {
      const list = JSON.parse(raw) as Array<{
        ownerName: string;
        email: string;
        mobileNumber?: string;
        password: string;
      }>;
      const found = list.find(
        (acc) =>
          acc.email.trim().toLowerCase() === email && acc.password === password
      );
      if (found) {
        return {
          success: true,
          session: {
            userId: `local-owner-${found.email}`,
            email: found.email,
            mobileNumber: found.mobileNumber || "",
            ownerName: found.ownerName || "JM Maker Owner",
            loggedInAt: formatTimeNow(),
            role: "owner_manager",
            authMode: "local_prototype",
          },
        };
      }
    }
  } catch {
    // ignore local parse issues
  }

  // 2. Built-in local prototype owner credentials
  if (
    LOCAL_OWNER_DEFAULT_EMAILS.has(email) &&
    LOCAL_OWNER_DEFAULT_PASSWORDS.has(password)
  ) {
    return {
      success: true,
      session: {
        userId: "local-owner-admin",
        email,
        ownerName: "JM Maker Owner",
        loggedInAt: formatTimeNow(),
        role: "owner_manager",
        authMode: "local_prototype",
      },
    };
  }

  return {
    success: false,
    error:
      "Incorrect owner email or password. For local testing, use owner@jmmaker.ph and jmmaker2022.",
  };
}

// ============================================================================
// 2. CUSTOMER PROFILE READ & UPDATE
// ============================================================================

export function getLocalCustomerProfile(
  customerId: string
): CustomerProfile | null {
  const db = loadLocalPortalDb();
  return (
    db.customers.find(
      (c) => c.id === customerId || c.customerCode === customerId
    ) || null
  );
}

export function getAllLocalCustomerProfiles(): CustomerProfile[] {
  return loadLocalPortalDb().customers;
}

export function updateLocalCustomerProfile(
  customerId: string,
  updates: {
    fullName: string;
    age: string | number;
    completeAddress: string;
    phoneNumber: string;
    companyName?: string;
    email?: string;
    avatarUrl?: string;
  }
): {
  success: boolean;
  profile?: CustomerProfile;
  errors?: LocalCustomerValidationResult["errors"];
  error?: string;
} {
  const check = validateLocalCustomerProfileInput({
    fullName: updates.fullName,
    age: updates.age,
    completeAddress: updates.completeAddress,
    phoneNumber: updates.phoneNumber,
  });

  if (!check.valid || !check.normalizedPhone || !check.parsedAge) {
    return {
      success: false,
      errors: check.errors,
      error: "Please fix the highlighted profile fields.",
    };
  }

  const db = loadLocalPortalDb();
  const target = db.customers.find((c) => c.id === customerId);
  if (!target) {
    return { success: false, error: "Customer profile not found." };
  }

  const newPhoneNorm = normalizePhoneLookup(check.normalizedPhone);
  const conflict = db.customers.find(
    (c) =>
      c.id !== customerId && normalizePhoneLookup(c.phoneNumber) === newPhoneNorm
  );
  if (conflict) {
    return {
      success: false,
      errors: { phoneNumber: "Another customer account already uses this phone number." },
      error: "Phone number already in use.",
    };
  }

  target.fullName = updates.fullName.trim();
  target.age = check.parsedAge;
  target.completeAddress = updates.completeAddress.trim();
  target.phoneNumber = check.normalizedPhone;
  if (updates.companyName !== undefined) {
    target.companyName = updates.companyName.trim();
  }
  if (updates.email !== undefined) {
    target.email = updates.email.trim().toLowerCase();
  }
  if (updates.avatarUrl !== undefined) {
    target.avatarUrl = updates.avatarUrl;
  }
  target.profileCompleted = true;
  target.updatedAt = new Date().toISOString();

  recordCustomerActivityInternal(
    db,
    target.id,
    "Account",
    "Profile Updated",
    `Updated personal details (${target.fullName}, Age ${target.age}).`
  );
  saveLocalPortalDb(db);
  syncCustomerIntoSystemState(target);

  return { success: true, profile: target };
}

// ============================================================================
// 3. PRODUCT CATALOG (Unified from Existing SystemState + JM Maker Packages)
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

/**
 * Returns the customer-facing Product Catalog by combining existing store
 * products from `SystemState.inventory` (`Stock Apparel`) with JM Maker's
 * standard custom apparel packages — ZERO duplicated product records.
 */
export function getCustomerProductCatalog(): CustomerCatalogProduct[] {
  const sys = loadSystemState();
  const stockProducts: CustomerCatalogProduct[] = (sys.inventory || [])
    .filter((item) => item.category === "Stock Apparel")
    .map((item) => {
      const sizeBreakdown = item.sizeBreakdown || {};
      const sortedCodes = sortSizeCodes(Object.keys(sizeBreakdown));
      const sizes: CustomerCatalogSizeStock[] = sortedCodes.map((code, idx) => ({
        sizeLabel: code,
        stockQty: Math.max(0, Math.floor(Number(sizeBreakdown[code]) || 0)),
        sortOrder: idx,
      }));
      const qty = Math.max(0, Math.floor(Number(item.qty) || 0));
      const threshold = Math.max(
        0,
        Math.floor(Number(item.lowStockThreshold) || DEFAULT_LOW_STOCK_THRESHOLD)
      );
      const availabilityStatus: CustomerCatalogProduct["availabilityStatus"] =
        qty <= 0 ? "Out of Stock" : qty <= threshold ? "Low Stock" : "In Stock";

      return {
        id: item.id,
        skuCode: item.id,
        name: item.itemName,
        productType: item.productSubcategory || "Stock Apparel",
        description: item.description || "Ready-to-order JM Maker sportswear item.",
        colorway: item.colorInfo || "Standard Colorway",
        specifications: item.description || "Athletic sports fabric",
        sizeSummary:
          sizes.length > 0
            ? sizes.map((s) => s.sizeLabel).join(", ")
            : item.sizeInfo || STANDARD_SIZES.join(", "),
        unitPrice: Number(item.unitPrice) || 0,
        stockQty: qty,
        unitOfMeasurement: "pcs",
        lowStockThreshold: threshold,
        availabilityStatus,
        source: "finished_goods",
        imageUrl: item.imageUrl || undefined,
        sizes,
        updatedAt: new Date().toISOString(),
      };
    });

  return [...stockProducts, ...BUILTIN_PACKAGE_CATALOG];
}

// ============================================================================
// 4. LOCAL FILE ATTACHMENTS & AVATARS (Compressed Data URLs — Zero Cloud)
// ============================================================================

export async function processLocalCustomerAttachment(file: File): Promise<{
  success: boolean;
  dataUrl?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  error?: string;
}> {
  if (!file) {
    return { success: false, error: "Please select a file to attach." };
  }
  const mime = (file.type || "").toLowerCase();
  const isPdf = mime === "application/pdf" || /\.pdf$/i.test(file.name || "");
  const isImg =
    ["image/jpeg", "image/jpg", "image/png", "image/webp"].includes(mime) ||
    /\.(jpe?g|png|webp)$/i.test(file.name || "");

  if (!isPdf && !isImg) {
    return {
      success: false,
      error: "Unsupported format. Please upload JPG, PNG, WEBP, or PDF.",
    };
  }
  if (file.size <= 0) {
    return { success: false, error: "Selected file is empty." };
  }
  if (file.size > MAX_LOCAL_ATTACHMENT_BYTES) {
    return {
      success: false,
      error: "File exceeds the 4 MB local prototype limit. Please pick a smaller file.",
    };
  }

  try {
    if (isImg) {
      const compressed = await compressImageFile(file, 960, 0.8);
      return {
        success: true,
        dataUrl: compressed,
        fileName: file.name,
        mimeType: "image/jpeg",
        sizeBytes: Math.round((compressed.length * 3) / 4),
      };
    }

    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Read failed"));
      reader.readAsDataURL(file);
    });
    return {
      success: true,
      dataUrl,
      fileName: file.name,
      mimeType: "application/pdf",
      sizeBytes: file.size,
    };
  } catch {
    return {
      success: false,
      error: "Unable to read the selected file. Please try another image or PDF.",
    };
  }
}

export async function processLocalCustomerAvatar(file: File): Promise<{
  success: boolean;
  dataUrl?: string;
  error?: string;
}> {
  const mime = (file?.type || "").toLowerCase();
  const isImg =
    ["image/jpeg", "image/jpg", "image/png", "image/webp"].includes(mime) ||
    /\.(jpe?g|png|webp)$/i.test(file?.name || "");
  if (!file || !isImg) {
    return { success: false, error: "Choose a JPG, PNG, or WEBP image." };
  }
  if (file.size > 5 * 1024 * 1024) {
    return { success: false, error: "Profile photo must be 5 MB or smaller." };
  }
  try {
    const compressed = await compressImageFile(file, 320, 0.82);
    return { success: true, dataUrl: compressed };
  } catch {
    return { success: false, error: "Unable to process profile image." };
  }
}

// ============================================================================
// 5. CUSTOM ORDER REQUESTS (Customer Submit + Owner Management)
// ============================================================================

export function submitLocalCustomerOrderRequest(
  customerId: string,
  input: CustomerOrderRequestInput
): {
  success: boolean;
  request?: CustomerOrderRequest;
  error?: string;
} {
  const db = loadLocalPortalDb();
  const customer = db.customers.find((c) => c.id === customerId);
  if (!customer) {
    return { success: false, error: "Please sign in to your customer account first." };
  }

  if (input.customerName.trim().length < 2) {
    return { success: false, error: "Customer name must be at least 2 characters." };
  }
  if (input.contactInfo.trim().length < 4) {
    return { success: false, error: "Please provide a valid contact number." };
  }
  if (input.productDescription.trim().length < 3) {
    return {
      success: false,
      error: "Please enter a product description (at least 3 characters).",
    };
  }
  if (!Number.isFinite(input.quantity) || input.quantity < 1) {
    return { success: false, error: "Requested quantity must be at least 1." };
  }
  if (input.targetDeliveryDate && input.targetDeliveryDate < getTodayIsoDate()) {
    return { success: false, error: "Target delivery date cannot be in the past." };
  }

  const year = new Date().getFullYear();
  const nextNum = db.orderRequests.length + 1;
  let referenceCode = `REQ-${year}-${String(nextNum).padStart(4, "0")}`;
  let seq = nextNum;
  while (db.orderRequests.some((r) => r.referenceCode === referenceCode)) {
    seq += 1;
    referenceCode = `REQ-${year}-${String(seq).padStart(4, "0")}`;
  }

  const nowIso = new Date().toISOString();
  const created: CustomerOrderRequest = {
    id: `CREQ-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    referenceCode,
    customerId: customer.id,
    customerCode: customer.customerCode,
    customerName: input.customerName.trim(),
    companyName: input.companyName.trim(),
    contactInfo: input.contactInfo.trim(),
    productDescription: input.productDescription.trim(),
    requestedSpecs: input.requestedSpecs.trim(),
    colorOptions: input.colorOptions,
    designSpecOptions: input.designSpecOptions,
    dimensionsOrSizes: input.dimensionsOrSizes.trim(),
    sizeBreakdown: input.sizeBreakdown,
    quantity: Math.floor(input.quantity),
    unitOfMeasurement: input.unitOfMeasurement || "pcs",
    targetDeliveryDate: input.targetDeliveryDate || null,
    additionalInstructions: input.additionalInstructions.trim(),
    attachmentUrl: input.attachmentUrl || null,
    attachmentName: input.attachmentName || null,
    attachmentMimeType: input.attachmentMimeType || null,
    attachmentSizeBytes: input.attachmentSizeBytes ?? null,
    status: "Submitted",
    quotedAmount: null,
    ownerNotes: "",
    linkedOrderId: null,
    deliveryReference: null,
    dispatchDate: null,
    expectedDeliveryDate: input.targetDeliveryDate || null,
    actualDeliveryDate: null,
    statusHistory: [
      {
        status: "Submitted",
        timestamp: formatLogbookDateNow(),
        note: "Custom order request submitted by customer.",
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  db.orderRequests.unshift(created);
  recordCustomerActivityInternal(
    db,
    customer.id,
    "Order",
    `Submitted ${referenceCode}`,
    `${created.productDescription} (${created.quantity} ${created.unitOfMeasurement}).`
  );
  pushCustomerNotificationInternal(db, {
    customerId: customer.id,
    requestId: created.id,
    title: `Order Request Submitted — ${referenceCode}`,
    message: `Your custom order for "${created.productDescription}" (${created.quantity} ${created.unitOfMeasurement}) is now Submitted and awaiting JM Maker review.`,
    severity: "success",
  });
  saveLocalPortalDb(db);

  // Also alert the Owner Dashboard in shared SystemState!
  const sys = loadSystemState();
  pushNotification(sys, {
    title: `New Customer Order Request — ${referenceCode}`,
    message: `${created.customerName} requested "${created.productDescription}" (${created.quantity} ${created.unitOfMeasurement}).`,
    category: "Orders & Payments",
    severity: "urgent",
    targetPage: "customer-portal",
  });
  saveSystemState(sys);

  return { success: true, request: created };
}

export function getCustomerOrderRequestsForUser(
  customerId: string
): CustomerOrderRequest[] {
  const db = loadLocalPortalDb();
  return db.orderRequests.filter((r) => r.customerId === customerId);
}

export function getAllLocalCustomerOrderRequests(): CustomerOrderRequest[] {
  return loadLocalPortalDb().orderRequests;
}

export function cancelLocalCustomerOrderRequest(
  customerId: string,
  requestId: string
): { success: boolean; error?: string } {
  const db = loadLocalPortalDb();
  const req = db.orderRequests.find(
    (r) => r.id === requestId && r.customerId === customerId
  );
  if (!req) return { success: false, error: "Order request not found." };
  if (req.status !== "Submitted" && req.status !== "Under Review") {
    return {
      success: false,
      error: `Order ${req.referenceCode} is already "${req.status}" and cannot be cancelled directly.`,
    };
  }

  req.status = "Cancelled";
  req.updatedAt = new Date().toISOString();
  req.statusHistory.push({
    status: "Cancelled",
    timestamp: formatLogbookDateNow(),
    note: "Cancelled by customer.",
  });

  recordCustomerActivityInternal(
    db,
    customerId,
    "Order",
    `Cancelled ${req.referenceCode}`,
    req.productDescription
  );
  saveLocalPortalDb(db);
  return { success: true };
}

/**
 * Owner-side action inside Owner Dashboard -> Customer Portal:
 * Updates status (10-stage pipeline), quoted amount, owner notes, and delivery dates.
 */
export function ownerUpdateCustomerOrderRequest(
  requestId: string,
  updates: {
    status: CustomerOrderRequestStatus;
    quotedAmount: number | null;
    ownerNotes: string;
    dispatchDate?: string | null;
    expectedDeliveryDate?: string | null;
    actualDeliveryDate?: string | null;
  }
): { success: boolean; request?: CustomerOrderRequest; error?: string } {
  const db = loadLocalPortalDb();
  const req = db.orderRequests.find((r) => r.id === requestId);
  if (!req) return { success: false, error: "Customer request not found." };

  const prevStatus = req.status;
  req.status = updates.status;
  req.quotedAmount =
    updates.quotedAmount !== null && Number.isFinite(updates.quotedAmount) && updates.quotedAmount >= 0
      ? Math.round(updates.quotedAmount * 100) / 100
      : null;
  req.ownerNotes = updates.ownerNotes.trim();
  if (updates.dispatchDate !== undefined) {
    req.dispatchDate = updates.dispatchDate || null;
  }
  if (updates.expectedDeliveryDate !== undefined) {
    req.expectedDeliveryDate = updates.expectedDeliveryDate || null;
  }
  if (updates.actualDeliveryDate !== undefined) {
    req.actualDeliveryDate = updates.actualDeliveryDate || null;
  }
  if (
    (updates.status === "Dispatched" ||
      updates.status === "Delivered" ||
      updates.status === "Ready for Delivery") &&
    !req.deliveryReference
  ) {
    req.deliveryReference = `DLV-${req.referenceCode.replace(/^REQ-/, "")}`;
  }
  if (updates.status === "Dispatched" && !req.dispatchDate) {
    req.dispatchDate = getTodayIsoDate();
  }
  if (
    (updates.status === "Delivered" || updates.status === "Completed") &&
    !req.actualDeliveryDate
  ) {
    req.actualDeliveryDate = getTodayIsoDate();
  }

  req.updatedAt = new Date().toISOString();

  if (prevStatus !== req.status || req.ownerNotes) {
    req.statusHistory.push({
      status: req.status,
      timestamp: formatLogbookDateNow(),
      note:
        req.ownerNotes ||
        `Status updated by JM Maker from ${prevStatus} to ${req.status}.`,
    });
    pushCustomerNotificationInternal(db, {
      customerId: req.customerId,
      requestId: req.id,
      title: `Order ${req.referenceCode} — ${req.status}`,
      message:
        req.ownerNotes ||
        `Your order request "${req.productDescription}" status is now ${req.status}.`,
      severity:
        req.status === "Cancelled"
          ? "warning"
          : req.status === "Completed" || req.status === "Delivered"
            ? "success"
            : "info",
    });
  }

  saveLocalPortalDb(db);
  return { success: true, request: req };
}

/**
 * Converts a Customer Portal Order Request into a real CustomOrder inside
 * `SystemState.orders` so existing POS, Fulfillment, Payment Proofs, and
 * Sales History work seamlessly with ZERO duplication!
 */
export function ownerConvertRequestToPosOrder(
  state: SystemState,
  requestId: string
): { success: boolean; orderId?: string; error?: string } {
  const db = loadLocalPortalDb();
  const req = db.orderRequests.find((r) => r.id === requestId);
  if (!req) return { success: false, error: "Customer request not found." };
  if (req.linkedOrderId) {
    return {
      success: false,
      error: `Request ${req.referenceCode} is already linked to Order ${req.linkedOrderId}.`,
    };
  }

  const cust = findOrCreateCustomer(state, {
    customerId: req.customerCode,
    fullName: req.customerName,
    contactNumber: req.contactInfo,
    organization: req.companyName,
  });

  const usedNums = state.orders
    .map((o) => Number.parseInt(o.id.replace(/\D/g, ""), 10))
    .filter((n) => !Number.isNaN(n));
  const nextNum = usedNums.length > 0 ? Math.max(...usedNums) + 1 : 1001;
  const orderId = `#${nextNum}`;

  const qty = Math.max(1, req.quantity);
  const totalAmount =
    req.quotedAmount && req.quotedAmount > 0 ? req.quotedAmount : qty * 800;
  const unitPrice = Math.round((totalAmount / qty) * 100) / 100;

  const sizes: CustomOrder["sizes"] = {
    XS: 0,
    S: 0,
    M: 0,
    L: 0,
    XL: 0,
    XXL: 0,
  };
  let sizeSum = 0;
  for (const [k, v] of Object.entries(req.sizeBreakdown || {})) {
    const cleanQty = Math.max(0, Math.floor(Number(v) || 0));
    if (cleanQty > 0) {
      sizes[k] = cleanQty;
      sizeSum += cleanQty;
    }
  }
  if (sizeSum === 0) {
    sizes.L = qty;
  }

  const newOrder: CustomOrder = {
    id: orderId,
    customerId: cust?.id || req.customerCode,
    clientName: req.customerName,
    teamName: req.companyName || undefined,
    clientContact: req.contactInfo,
    sublimationType: req.productDescription,
    designDetails: [req.designSpecOptions.join(", "), req.requestedSpecs]
      .filter(Boolean)
      .join(" — "),
    colorway: req.colorOptions.join(" / ") || "Custom Colorway",
    printingOption: req.designSpecOptions.join(", ") || "Custom Sublimation",
    orderNotes: [
      `Converted from Customer Portal ${req.referenceCode}`,
      req.dimensionsOrSizes ? `Sizes/Dims: ${req.dimensionsOrSizes}` : "",
      req.additionalInstructions,
    ]
      .filter(Boolean)
      .join(" | "),
    unitPrice,
    sizes,
    totalQty: qty,
    discountAmount: 0,
    totalAmount,
    amountPaid: 0,
    remainingBalance: computeRemainingBalance(totalAmount, 0),
    paymentStatus: computeOrderPaymentStatus(totalAmount, 0),
    stage: "Order Received",
    specsVerified: true,
    createdAt: formatLogbookDateNow(),
    jerseyTemplateImage:
      req.attachmentUrl && req.attachmentMimeType?.startsWith("image/")
        ? req.attachmentUrl
        : undefined,
    jerseyTemplateName: req.attachmentName || undefined,
  };

  state.orders.unshift(newOrder);
  state.selectedOrderId = orderId;
  appendAuditLog(
    state,
    "Customer Portal",
    `Converted customer request ${req.referenceCode} into POS Custom Order ${orderId}.`,
    { actionType: "order_update", relatedOrderId: orderId }
  );
  saveSystemState(state);

  req.linkedOrderId = orderId;
  if (req.status === "Submitted" || req.status === "Under Review") {
    req.status = "Approved";
  }
  req.quotedAmount = totalAmount;
  req.updatedAt = new Date().toISOString();
  req.statusHistory.push({
    status: req.status,
    timestamp: formatLogbookDateNow(),
    note: `Linked to JM Maker Production Order ${orderId}.`,
  });
  pushCustomerNotificationInternal(db, {
    customerId: req.customerId,
    requestId: req.id,
    title: `Order Confirmed — ${orderId}`,
    message: `Your custom order request ${req.referenceCode} has been confirmed as Production Order ${orderId}.`,
    severity: "success",
  });
  saveLocalPortalDb(db);

  return { success: true, orderId };
}

// ============================================================================
// 6. CUSTOMER-SCOPED TRANSACTIONS, PAYMENTS, DELIVERY & DOCUMENTS (NEVER FABRICATED)
// ============================================================================

function matchesCustomerOrder(
  order: CustomOrder,
  profile: CustomerProfile,
  linkedIds: Set<string>
): boolean {
  if (linkedIds.has(order.id)) return true;
  if (order.customerId && order.customerId === profile.customerCode) return true;
  const custPhone = normalizePhoneLookup(profile.phoneNumber);
  const ordPhone = normalizePhoneLookup(order.clientContact || "");
  if (custPhone.length >= 10 && ordPhone === custPhone) return true;
  if (
    order.clientName.trim().toLowerCase() === profile.fullName.trim().toLowerCase()
  ) {
    return true;
  }
  return false;
}

export function getCustomerMonitoringData(profile: CustomerProfile): {
  requests: CustomerOrderRequest[];
  linkedPosOrders: CustomOrder[];
  transactions: CustomerTransactionRow[];
  payments: CustomerPaymentMonitorRow[];
  deliveries: CustomerDeliveryMonitorRow[];
  documents: CustomerDocumentRecord[];
  notifications: CustomerNotification[];
  activities: CustomerActivityEntry[];
} {
  const db = loadLocalPortalDb();
  const sys = loadSystemState();

  const requests = db.orderRequests.filter((r) => r.customerId === profile.id);
  const linkedOrderIds = new Set(
    requests.map((r) => r.linkedOrderId).filter((v): v is string => Boolean(v))
  );

  const linkedPosOrders = (sys.orders || []).filter((o) =>
    matchesCustomerOrder(o, profile, linkedOrderIds)
  );
  const ownedOrderIdSet = new Set(linkedPosOrders.map((o) => o.id));

  // A. Transaction History (strictly from existing SystemState.salesLogbook)
  const ownedLogs = (sys.salesLogbook || []).filter((entry) => {
    if (entry.customerId && entry.customerId === profile.customerCode) return true;
    if (ownedOrderIdSet.has(entry.orderId)) return true;
    if (
      entry.clientName.trim().toLowerCase() ===
      profile.fullName.trim().toLowerCase()
    ) {
      return true;
    }
    return false;
  });

  const transactions: CustomerTransactionRow[] = ownedLogs.map((e) => ({
    transactionRef: e.logNo,
    orderNumber: e.orderId,
    transactionDate: e.isoDate || e.dateTime,
    productDescription: e.particulars,
    quantity: e.qty,
    transactionValue: e.amountPaid,
    paymentMethod: e.paymentMethod || "Cash",
    paymentType: e.paymentType,
    isVerified: e.isVerified !== false,
  }));

  // B. Payment Monitoring (strictly from real linked CustomOrders)
  const payments: CustomerPaymentMonitorRow[] = linkedPosOrders.map((o) => {
    const firstLog = ownedLogs.find((l) => l.orderId === o.id);
    const matchingReq = requests.find((r) => r.linkedOrderId === o.id);
    const balance = computeRemainingBalance(o.totalAmount, o.amountPaid);
    const payStatus: CustomerPaymentMonitorRow["paymentStatus"] =
      balance <= 0
        ? "Paid"
        : o.amountPaid > 0
          ? "Partially Paid"
          : "Unpaid";
    return {
      invoiceNumber: firstLog?.orNumber || `INV-${o.id.replace("#", "")}`,
      orderNumber: o.id,
      invoiceDate: o.createdAt,
      productDescription: o.sublimationType,
      invoiceAmount: o.totalAmount,
      amountPaid: o.amountPaid,
      outstandingBalance: balance,
      paymentDueDate: matchingReq?.targetDeliveryDate || "Upon Release",
      paymentStatus: payStatus,
    };
  });

  // C. Delivery Monitoring (strictly from real Requests & Linked POS Orders)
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
        orderNumber: r.linkedOrderId || r.referenceCode,
        productDescription: r.productDescription,
        dispatchDate: r.dispatchDate || "Pending Dispatch",
        expectedDeliveryDate:
          r.expectedDeliveryDate || r.targetDeliveryDate || "To Be Scheduled",
        actualDeliveryDate: r.actualDeliveryDate || "Pending Delivery",
        deliveryStatus: r.status,
      });
    }
  }
  for (const o of linkedPosOrders) {
    const alreadyCovered = deliveries.some((d) => d.orderNumber === o.id);
    if (!alreadyCovered) {
      deliveries.push({
        deliveryRef: `DLV-${o.id.replace("#", "")}`,
        orderNumber: o.id,
        productDescription: o.sublimationType,
        dispatchDate:
          o.stage === "Released" ? o.fulfilledAt || "Dispatched" : "Pending Dispatch",
        expectedDeliveryDate: "Scheduled by JM Maker",
        actualDeliveryDate:
          o.stage === "Released" ? o.fulfilledAt || "Delivered" : "Pending Delivery",
        deliveryStatus: o.stage === "Released" ? "Delivered" : o.stage,
      });
    }
  }

  // D. Authorized Customer Documents (strictly derived from real customer records)
  const documents: CustomerDocumentRecord[] = [];
  for (const r of requests) {
    // Sales Order / Request Summary
    documents.push({
      id: `DOC-SO-${r.id}`,
      docNumber: `SO-${r.referenceCode.replace(/^REQ-/, "")}`,
      docType: "Sales Order",
      title: `Custom Order Request — ${r.productDescription}`,
      relatedOrderRef: r.referenceCode,
      dateIssued: r.createdAt,
      statusLabel: r.status,
      amount: r.quotedAmount,
      summaryLines: [
        `Customer: ${r.customerName}${r.companyName ? ` (${r.companyName})` : ""}`,
        `Contact: ${r.contactInfo}`,
        `Product: ${r.productDescription}`,
        `Quantity: ${r.quantity} ${r.unitOfMeasurement}`,
        r.colorOptions.length ? `Colors: ${r.colorOptions.join(" / ")}` : "",
        r.designSpecOptions.length
          ? `Design Specs: ${r.designSpecOptions.join(", ")}`
          : "",
        r.requestedSpecs ? `Notes: ${r.requestedSpecs}` : "",
      ].filter(Boolean),
    });

    // Quotation document if quoted or status reached Quotation Sent+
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
          `Quoted Total: ${r.quotedAmount !== null ? `₱${r.quotedAmount.toFixed(2)}` : "Pending"}`,
          r.ownerNotes ? `JM Maker Note: ${r.ownerNotes}` : "",
        ].filter(Boolean),
      });
    }

    // Delivery Receipt if dispatched / delivered / completed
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
        relatedOrderRef: r.linkedOrderId || r.referenceCode,
        dateIssued: r.actualDeliveryDate || r.dispatchDate || r.updatedAt,
        statusLabel: r.status,
        amount: r.quotedAmount,
        summaryLines: [
          `Recipient: ${r.customerName}`,
          `Delivery Address: ${profile.completeAddress || "On file"}`,
          `Items: ${r.productDescription} (${r.quantity} ${r.unitOfMeasurement})`,
          `Dispatch Date: ${r.dispatchDate || "Pending"}`,
          `Delivery Status: ${r.status}`,
        ],
      });
    }

    // Product Document if customer attached a reference drawing/spec file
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

  // Invoice documents from real sales logbook / linked POS orders
  for (const p of payments) {
    documents.push({
      id: `DOC-INV-${p.invoiceNumber}`,
      docNumber: p.invoiceNumber,
      docType: "Invoice",
      title: `Billing Invoice — ${p.productDescription}`,
      relatedOrderRef: p.orderNumber,
      dateIssued: p.invoiceDate,
      statusLabel: p.paymentStatus,
      amount: p.invoiceAmount,
      summaryLines: [
        `Billed To: ${profile.fullName}`,
        `Order Reference: ${p.orderNumber}`,
        `Invoice Total: ₱${p.invoiceAmount.toFixed(2)}`,
        `Amount Paid: ₱${p.amountPaid.toFixed(2)}`,
        `Outstanding Balance: ₱${p.outstandingBalance.toFixed(2)}`,
        `Payment Status: ${p.paymentStatus}`,
      ],
    });
  }

  return {
    requests,
    linkedPosOrders,
    transactions,
    payments,
    deliveries,
    documents,
    notifications: db.notifications.filter((n) => n.customerId === profile.id),
    activities: db.activities.filter((a) => a.customerId === profile.id),
  };
}

export function markLocalCustomerNotificationsRead(
  customerId: string,
  notificationId?: string
): void {
  const db = loadLocalPortalDb();
  db.notifications.forEach((n) => {
    if (n.customerId !== customerId) return;
    if (!notificationId || n.id === notificationId) {
      n.isRead = true;
    }
  });
  saveLocalPortalDb(db);
}
