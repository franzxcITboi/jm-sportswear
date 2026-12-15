// ============================================================================
// JM MAKER SPORTSWEAR — DEDICATED STAFF PORTAL SUPABASE DATA & RPC SERVICE
// Connects the Staff Operations Portal (`staff.html`) live to Supabase tables,
// Realtime subscriptions, and least-privilege atomic RPCs (Migration 0029).
// Zero fabricated stats, zero service-role keys, full Staff RBAC enforcement.
// ============================================================================

import {
  DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES,
  DEFAULT_LOW_STOCK_THRESHOLD,
  STANDARD_SIZES,
  sortSizeCodes,
} from "../config/constants";
import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import type {
  CustomerOrderRequest,
  CustomerOrderRequestStatus,
  CustomerOrderStatusHistoryEntry,
  OrderUnitOfMeasurement,
} from "../types/customer.types";
import type {
  CustomerOrderRequestRow,
  CustomerRow,
  CustomOrderRow,
  InventoryItemRow,
  InventoryItemSizeRow,
  OrderSizeItemRow,
  SalesLogbookRow,
} from "../types/database.types";
import type {
  CustomerRecord,
  CustomOrder,
  InventoryItem,
  PaymentMethod,
  SalesLogbookEntry,
  SizeBreakdown,
  WorkflowStage,
} from "../types/system.types";
import {
  computeOrderPaymentStatus,
  computeRemainingBalance,
} from "../utils/calculations";
import { logWarn } from "../utils/logger";
import { resolveCustomerFileSignedUrlAsync } from "./customerPortalService";

export interface StaffPortalSnapshot {
  onlineRequests: CustomerOrderRequest[];
  customOrders: CustomOrder[];
  customers: CustomerRecord[];
  inventoryItems: InventoryItem[];
  salesTransactions: SalesLogbookEntry[];
  authorizedDiscounts: number[];
}

function normalizeDiscountList(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [...DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES];
  }
  const clean = Array.from(
    new Set(
      raw
        .map((v) => Math.round(Number(v)))
        .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100)
    )
  ).sort((a, b) => a - b);
  if (!clean.includes(0)) clean.unshift(0);
  return clean;
}

export async function fetchAuthorizedDiscountsAsync(): Promise<number[]> {
  if (!isSupabaseConfigured() || !supabase) {
    return [...DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES];
  }
  const { data, error } = await supabase.rpc(
    "get_authorized_discount_percentages"
  );
  if (error || !data || typeof data !== "object" || Array.isArray(data)) {
    return [...DEFAULT_AUTHORIZED_DISCOUNT_PERCENTAGES];
  }
  const parsed = data as { percentages?: unknown };
  return normalizeDiscountList(parsed.percentages);
}

async function mapRequestRowAsync(
  row: CustomerOrderRequestRow,
  orderCodeByUuid: Map<string, string>,
  customerCodeByUuid: Map<string, string>
): Promise<CustomerOrderRequest> {
  const rawBreakdown =
    row.size_breakdown && typeof row.size_breakdown === "object"
      ? (row.size_breakdown as Record<string, unknown>)
      : {};
  const sizeBreakdown: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawBreakdown)) {
    const n = Math.max(0, Math.floor(Number(v) || 0));
    if (n > 0) sizeBreakdown[k] = n;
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

  const rawStatus =
    row.status === "Quotation in Progress"
      ? "Under Review"
      : row.status || "Submitted";

  return {
    id: row.id,
    referenceCode: row.reference_code,
    customerId: row.customer_id,
    customerCode: customerCodeByUuid.get(row.customer_id) || "",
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
      ? orderCodeByUuid.get(row.linked_order_id) || null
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

export async function fetchStaffPortalSnapshotAsync(): Promise<StaffPortalSnapshot | null> {
  if (!isSupabaseConfigured() || !supabase) return null;

  const [
    requestsRes,
    ordersRes,
    orderSizesRes,
    customersRes,
    invRes,
    invSizesRes,
    salesRes,
    authorizedDiscounts,
  ] = await Promise.all([
    supabase
      .from("customer_order_requests")
      .select("*")
      .order("created_at", { ascending: false }),
    supabase
      .from("custom_orders")
      .select("*")
      .order("created_at", { ascending: false }),
    supabase.from("order_size_items").select("*"),
    supabase
      .from("customers")
      .select("*")
      .order("full_name", { ascending: true }),
    supabase
      .from("inventory_items")
      .select("*")
      .eq("category", "Stock Apparel")
      .order("item_name", { ascending: true }),
    supabase.from("inventory_item_sizes").select("*"),
    supabase
      .from("sales_transactions")
      .select("*")
      .order("recorded_at", { ascending: false })
      .limit(120),
    fetchAuthorizedDiscountsAsync(),
  ]);

  const rawOrders = (ordersRes.data || []) as CustomOrderRow[];
  const rawOrderSizes = (orderSizesRes.data || []) as OrderSizeItemRow[];
  const rawCustomers = (customersRes.data || []) as CustomerRow[];
  const rawRequests = (requestsRes.data || []) as CustomerOrderRequestRow[];
  const rawInv = (invRes.data || []) as InventoryItemRow[];
  const rawInvSizes = (invSizesRes.data || []) as InventoryItemSizeRow[];
  const rawSales = (salesRes.data || []) as SalesLogbookRow[];

  const orderCodeByUuid = new Map<string, string>();
  for (const ord of rawOrders) {
    orderCodeByUuid.set(ord.id, ord.order_code);
  }
  const customerCodeByUuid = new Map<string, string>();
  for (const c of rawCustomers) {
    customerCodeByUuid.set(c.id, c.customer_code);
  }

  const sizesByOrderId = new Map<string, SizeBreakdown>();
  for (const row of rawOrderSizes) {
    const cur: SizeBreakdown = sizesByOrderId.get(row.order_id) || {
      XS: 0,
      S: 0,
      M: 0,
      L: 0,
      XL: 0,
      XXL: 0,
    };
    const key = String(row.size_code || "").trim().toUpperCase();
    if (key) {
      cur[key] = Math.max(0, Math.floor(Number(row.quantity) || 0));
    }
    sizesByOrderId.set(row.order_id, cur);
  }

  const customOrders: CustomOrder[] = rawOrders.map((row) => {
    const totalAmount = Math.max(0, Number(row.total_amount) || 0);
    const discountAmount = Math.max(0, Number(row.discount_amount) || 0);
    const orderSubtotal =
      row.order_subtotal !== undefined && Number(row.order_subtotal) > 0
        ? Number(row.order_subtotal)
        : totalAmount + discountAmount;
    const amountPaid = Math.max(0, Number(row.amount_paid) || 0);
    const remainingBalance =
      row.remaining_balance !== undefined
        ? Math.max(0, Number(row.remaining_balance) || 0)
        : computeRemainingBalance(totalAmount, amountPaid);
    return {
      id: row.order_code,
      dbId: row.id,
      customerId: row.customer_id
        ? customerCodeByUuid.get(row.customer_id) || row.customer_id
        : undefined,
      clientName: row.client_name,
      teamName: row.team_name || undefined,
      clientContact: row.client_contact || "",
      sublimationType: row.sublimation_type,
      designDetails: row.design_details || "",
      colorway: row.colorway || "",
      printingOption: row.printing_option || "",
      orderNotes: row.order_notes || "",
      unitPrice: Math.max(0, Number(row.unit_price) || 0),
      sizes: sizesByOrderId.get(row.id) || {
        XS: 0,
        S: 0,
        M: 0,
        L: 0,
        XL: 0,
        XXL: 0,
      },
      totalQty: Math.max(1, Math.floor(Number(row.total_qty) || 1)),
      orderSource: row.order_source === "online" ? "online" : "walk_in",
      orderSubtotal,
      discountPercentage: Math.max(0, Number(row.discount_percentage) || 0),
      discountAmount,
      discountAuthorizedBy: row.discount_authorized_by || undefined,
      discountAuthorizedByName: row.discount_authorized_by_name || undefined,
      initialPayment: Math.max(0, Number(row.initial_payment) || 0),
      totalAmount,
      amountPaid,
      remainingBalance,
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
      fulfilledAt: row.fulfilled_at || undefined,
      createdAt: row.order_date || row.created_at,
      jerseyTemplateImage: row.jersey_template_url || undefined,
      jerseyTemplateName: row.jersey_template_name || undefined,
    };
  });

  const onlineRequests = await Promise.all(
    rawRequests.map((r) =>
      mapRequestRowAsync(r, orderCodeByUuid, customerCodeByUuid)
    )
  );

  const customers: CustomerRecord[] = rawCustomers.map((c) => ({
    id: c.customer_code,
    dbId: c.id,
    customerCode: c.customer_code,
    fullName: c.full_name,
    age: c.age ?? null,
    address: c.address || "",
    contactNumber: c.contact_number || "",
    email: c.email || "",
    organization: c.organization || "",
    notes: c.notes || "",
    createdAt: c.created_at,
  }));

  const invSizesByItem = new Map<string, Record<string, number>>();
  for (const s of rawInvSizes) {
    const map = invSizesByItem.get(s.inventory_item_id) || {};
    map[s.size_code] = Math.max(0, Math.floor(Number(s.qty) || 0));
    invSizesByItem.set(s.inventory_item_id, map);
  }

  const inventoryItems: InventoryItem[] = rawInv.map((row) => {
    const sizeBreakdown = invSizesByItem.get(row.id) || {};
    const sizeCodes = sortSizeCodes(Object.keys(sizeBreakdown));
    const qty = Math.max(0, Math.floor(Number(row.qty) || 0));
    const threshold = Math.max(
      0,
      Math.floor(Number(row.low_stock_threshold) || DEFAULT_LOW_STOCK_THRESHOLD)
    );
    const status =
      qty <= 0 ? "Out of Stock" : qty <= threshold ? "Low Stock" : "In Stock";
    return {
      id: row.sku_code || row.id,
      dbId: row.id,
      itemName: row.item_name,
      category: row.category,
      productSubcategory: row.product_subcategory || "Stock Apparel",
      description: row.product_description || "",
      sizeInfo:
        sizeCodes.length > 0
          ? sizeCodes.join(", ")
          : row.size_info || STANDARD_SIZES.join(", "),
      colorInfo: row.color_info || "",
      qty,
      unitPrice: Math.max(0, Number(row.unit_price) || 0),
      imageUrl: row.image_url || undefined,
      lowStockThreshold: threshold,
      sizeBreakdown,
      status,
    };
  });

  const salesTransactions: SalesLogbookEntry[] = rawSales.map((row) => ({
    dbId: row.id,
    logNo: row.log_no,
    dateTime: row.recorded_at || row.created_at,
    isoDate: row.transaction_date || (row.recorded_at || "").slice(0, 10),
    orNumber: row.or_number,
    orderId: row.order_reference,
    customerId: row.customer_id
      ? customerCodeByUuid.get(row.customer_id) || row.customer_id
      : undefined,
    clientName: row.client_name,
    particulars: row.particulars,
    qty: Math.max(1, Math.floor(Number(row.qty) || 1)),
    unitPrice: Math.max(0, Number(row.unit_price) || 0),
    paymentType: row.payment_type,
    paymentMethod: row.payment_method,
    salesCategory: row.sales_category || "custom_orders",
    isVerified: row.is_verified !== false,
    verifiedAt: row.verified_at || undefined,
    referenceNumber: row.reference_number || undefined,
    paymentProofImage: row.payment_proof_image_url || undefined,
    amountPaid: Math.max(0, Number(row.amount_paid) || 0),
    balanceRemaining: Math.max(0, Number(row.balance_remaining) || 0),
    remarks: row.remarks || "",
  }));

  return {
    onlineRequests,
    customOrders,
    customers,
    inventoryItems,
    salesTransactions,
    authorizedDiscounts,
  };
}

export async function staffUpdateOnlineRequestAsync(
  requestId: string,
  updates: {
    status: CustomerOrderRequestStatus;
    quotedAmount: number | null;
    ownerNotes: string;
    discountPercentage?: number | null;
    dispatchDate?: string | null;
    expectedDeliveryDate?: string | null;
    actualDeliveryDate?: string | null;
  }
): Promise<{ success: boolean; error?: string }> {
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
  if (error) return { success: false, error: error.message };
  const parsed = data as { success?: boolean; error?: string } | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: parsed?.error || "Unable to update online order request.",
    };
  }
  return { success: true };
}

export interface StaffCreateCustomOrderInput {
  clientName: string;
  clientContact: string;
  teamName?: string;
  customerDbId?: string | null;
  customerEmail?: string;
  customerAddress?: string;
  sublimationType: string;
  unitPrice: number;
  sizes: Record<string, number>;
  colorway?: string;
  printingOption?: string;
  designDetails?: string;
  fabricBaseColor?: string;
  fontColor?: string;
  jerseyNumberColor?: string;
  additionalColorDesign?: string;
  suggestedDesignChanges?: string;
  suggestedDesignChangesNote?: string;
  orderNotes?: string;
  discountPercentage?: number;
  initialPayment?: number;
  paymentMethod?: PaymentMethod;
  paymentReference?: string | null;
  orderSource?: "online" | "walk_in";
  linkedRequestId?: string | null;
}

export async function staffCreateWalkInOrPosCustomOrderAsync(
  input: StaffCreateCustomOrderInput
): Promise<{
  success: boolean;
  orderId?: string;
  orderCode?: string;
  orderSubtotal?: number;
  discountPercentage?: number;
  discountAmount?: number;
  totalAmount?: number;
  amountPaid?: number;
  remainingBalance?: number;
  paymentStatus?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }

  const { data, error } = await supabase.rpc(
    "create_pos_or_walkin_custom_order",
    {
      p_client_name: input.clientName.trim(),
      p_client_contact: (input.clientContact || "").trim(),
      p_team_name: (input.teamName || "").trim(),
      p_customer_id: input.customerDbId || null,
      p_customer_email: (input.customerEmail || "").trim(),
      p_customer_address: (input.customerAddress || "").trim(),
      p_sublimation_type: input.sublimationType.trim(),
      p_unit_price: Math.max(0, Number(input.unitPrice) || 0),
      p_sizes: input.sizes,
      p_colorway: (input.colorway || "").trim(),
      p_printing_option: (input.printingOption || "Full Sublimation").trim(),
      p_design_details: (input.designDetails || "").trim(),
      p_fabric_base_color: (input.fabricBaseColor || "").trim(),
      p_font_color: (input.fontColor || "").trim(),
      p_jersey_number_color: (input.jerseyNumberColor || "").trim(),
      p_additional_color_design: (input.additionalColorDesign || "").trim(),
      p_suggested_design_changes: (input.suggestedDesignChanges || "").trim(),
      p_suggested_design_changes_note: (
        input.suggestedDesignChangesNote || ""
      ).trim(),
      p_order_notes: (input.orderNotes || "").trim(),
      p_jersey_template_url: null,
      p_jersey_template_name: null,
      p_discount_percentage: Math.max(0, Number(input.discountPercentage) || 0),
      p_initial_payment: Math.max(0, Number(input.initialPayment) || 0),
      p_payment_method: input.paymentMethod || "Cash",
      p_payment_reference: input.paymentReference || null,
      p_order_source: input.orderSource || "walk_in",
      p_linked_request_id: input.linkedRequestId || null,
    }
  );

  if (error) {
    logWarn("StaffPortalService", "create_pos_or_walkin_custom_order failed.", error);
    return { success: false, error: error.message };
  }

  const parsed = data as Record<string, unknown> | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: String(parsed?.error || "Unable to create custom order."),
    };
  }

  return {
    success: true,
    orderId: parsed.orderId ? String(parsed.orderId) : undefined,
    orderCode: parsed.orderCode ? String(parsed.orderCode) : undefined,
    orderSubtotal: Number(parsed.orderSubtotal) || 0,
    discountPercentage: Number(parsed.discountPercentage) || 0,
    discountAmount: Number(parsed.discountAmount) || 0,
    totalAmount: Number(parsed.totalAmount) || 0,
    amountPaid: Number(parsed.amountPaid) || 0,
    remainingBalance: Number(parsed.remainingBalance) || 0,
    paymentStatus: parsed.paymentStatus ? String(parsed.paymentStatus) : "Unpaid",
  };
}

export async function staffUpdateCustomOrderProgressAsync(
  orderDbId: string,
  stage: WorkflowStage,
  notes?: string
): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }
  const { data, error } = await supabase.rpc("update_custom_order_progress", {
    p_order_id: orderDbId,
    p_stage: stage,
    p_notes: notes || null,
  });
  if (error) return { success: false, error: error.message };
  const parsed = data as { success?: boolean; error?: string } | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: parsed?.error || "Unable to update order stage.",
    };
  }
  return { success: true };
}

export async function staffApplyAuthorizedDiscountAsync(
  orderDbId: string,
  discountPercentage: number
): Promise<{
  success: boolean;
  discountPercentage?: number;
  discountAmount?: number;
  totalAmount?: number;
  remainingBalance?: number;
  paymentStatus?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }
  const { data, error } = await supabase.rpc(
    "apply_authorized_order_discount",
    {
      p_order_id: orderDbId,
      p_discount_percentage: Math.max(0, Number(discountPercentage) || 0),
    }
  );
  if (error) return { success: false, error: error.message };
  const parsed = data as Record<string, unknown> | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: String(parsed?.error || "Unable to apply authorized discount."),
    };
  }
  return {
    success: true,
    discountPercentage: Number(parsed.discountPercentage) || 0,
    discountAmount: Number(parsed.discountAmount) || 0,
    totalAmount: Number(parsed.totalAmount) || 0,
    remainingBalance: Number(parsed.remainingBalance) || 0,
    paymentStatus: parsed.paymentStatus ? String(parsed.paymentStatus) : undefined,
  };
}

export async function staffRecordOrderPaymentAsync(params: {
  orderDbId: string;
  amount: number;
  paymentMethod: PaymentMethod;
  referenceNumber?: string | null;
  paymentDate?: string;
  remarks?: string;
}): Promise<{
  success: boolean;
  logNo?: string;
  orNumber?: string;
  amountPaid?: number;
  balanceRemaining?: number;
  paymentStatus?: string;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }
  const { data, error } = await supabase.rpc("record_order_payment", {
    p_order_id: params.orderDbId,
    p_amount: Math.max(0, Number(params.amount) || 0),
    p_payment_method: params.paymentMethod || "Cash",
    p_reference_number: params.referenceNumber || null,
    p_payment_date: params.paymentDate || undefined,
    p_remarks: params.remarks || "",
  });
  if (error) return { success: false, error: error.message };
  const parsed = data as Record<string, unknown> | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: String(parsed?.error || "Unable to record order payment."),
    };
  }
  return {
    success: true,
    logNo: parsed.logNo ? String(parsed.logNo) : undefined,
    orNumber: parsed.orNumber ? String(parsed.orNumber) : undefined,
    amountPaid: Number(parsed.amountPaid) || 0,
    balanceRemaining: Number(parsed.balanceRemaining) || 0,
    paymentStatus: parsed.paymentStatus ? String(parsed.paymentStatus) : undefined,
  };
}

export async function staffRecordWalkInStockSaleAsync(params: {
  inventoryItemDbId: string;
  clientName: string;
  qty: number;
  paymentMethod: PaymentMethod;
  referenceNumber?: string | null;
  sizeCode?: string | null;
  discountPercentage?: number;
  customerDbId?: string | null;
}): Promise<{
  success: boolean;
  logNo?: string;
  orNumber?: string;
  grossAmount?: number;
  discountPercentage?: number;
  discountAmount?: number;
  totalAmount?: number;
  remainingQty?: number;
  error?: string;
}> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }
  const { data, error } = await supabase.rpc("record_walk_in_stock_sale", {
    p_inventory_item_id: params.inventoryItemDbId,
    p_client_name: params.clientName.trim(),
    p_qty: Math.max(1, Math.floor(Number(params.qty) || 1)),
    p_payment_method: params.paymentMethod || "Cash",
    p_reference_number: params.referenceNumber || null,
    p_payment_proof_image_url: null,
    p_size_code: params.sizeCode || null,
    p_discount_percentage: Math.max(0, Number(params.discountPercentage) || 0),
    p_customer_id: params.customerDbId || null,
  });
  if (error) return { success: false, error: error.message };
  const parsed = data as Record<string, unknown> | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: String(parsed?.error || "Unable to record POS stock sale."),
    };
  }
  return {
    success: true,
    logNo: parsed.logNo ? String(parsed.logNo) : undefined,
    orNumber: parsed.orNumber ? String(parsed.orNumber) : undefined,
    grossAmount: Number(parsed.grossAmount) || 0,
    discountPercentage: Number(parsed.discountPercentage) || 0,
    discountAmount: Number(parsed.discountAmount) || 0,
    totalAmount: Number(parsed.totalAmount) || 0,
    remainingQty: Number(parsed.remainingQty) || 0,
  };
}

export async function staffRestockInventoryItemAsync(params: {
  inventoryItemDbId: string;
  sizeQuantities: Record<string, number>;
  reason?: string;
}): Promise<{ success: boolean; newQty?: number; error?: string }> {
  if (!isSupabaseConfigured() || !supabase) {
    return { success: false, error: "Supabase is not configured." };
  }
  const { data, error } = await supabase.rpc("restock_inventory_item_by_size", {
    p_inventory_item_id: params.inventoryItemDbId,
    p_size_quantities: params.sizeQuantities,
    p_mode: "add",
    p_reason: params.reason || "Staff inventory restock",
    p_idempotency_key: `staff-restock-${params.inventoryItemDbId}-${Date.now()}`,
  });
  if (error) return { success: false, error: error.message };
  const parsed = data as Record<string, unknown> | null;
  if (!parsed?.success) {
    return {
      success: false,
      error: String(parsed?.error || "Unable to restock inventory item."),
    };
  }
  return { success: true, newQty: Number(parsed.newQty) || 0 };
}

export function subscribeToStaffPortalRealtime(onChange: () => void): () => void {
  if (!isSupabaseConfigured() || !supabase) return () => {};

  let timer: number | undefined;
  const trigger = (): void => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => onChange(), 350);
  };

  const channel = supabase
    .channel("staff-operations-portal-live")
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "customer_order_requests" },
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
      { event: "*", schema: "public", table: "customers" },
      trigger
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "app_security_settings" },
      trigger
    )
    .subscribe();

  return () => {
    if (timer) window.clearTimeout(timer);
    void supabase?.removeChannel(channel);
  };
}
