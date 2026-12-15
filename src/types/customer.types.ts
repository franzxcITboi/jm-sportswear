// ============================================================================
// JM MAKER SPORTSWEAR — CUSTOMER ACCOUNT PORTAL TYPES
// Unified types supporting local prototype storage today and future Supabase
// backend integration cleanly with zero type friction.
// ============================================================================

export const CUSTOMER_ORDER_STATUSES = [
  "Submitted",
  "Under Review",
  "Quotation Sent",
  "Approved",
  "In Production",
  "Ready for Delivery",
  "Dispatched",
  "Delivered",
  "Completed",
  "Cancelled",
] as const;

export type CustomerOrderRequestStatus =
  (typeof CUSTOMER_ORDER_STATUSES)[number];

export const ORDER_UNITS_OF_MEASUREMENT = [
  "pcs",
  "sets",
  "dozens",
  "packs",
  "boxes",
] as const;

export type OrderUnitOfMeasurement =
  (typeof ORDER_UNITS_OF_MEASUREMENT)[number];

export interface CustomerProfile {
  id: string;
  authUserId: string;
  customerCode: string;
  loginIdentifier?: string;
  fullName: string;
  age: number | null;
  completeAddress: string;
  phoneNumber: string;
  /** Optional aliases preserved for future Supabase repository compatibility */
  contactNumber?: string;
  address?: string;
  companyName: string;
  email: string;
  avatarUrl: string;
  isVerified?: boolean;
  profileCompleted: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface CustomerCatalogSizeStock {
  sizeLabel: string;
  stockQty: number;
  sortOrder: number;
}

export interface CustomerCatalogProduct {
  id: string;
  skuCode: string;
  name: string;
  productType: string;
  description: string;
  colorway: string;
  specifications: string;
  sizeSummary: string;
  unitPrice: number;
  stockQty: number;
  unitOfMeasurement: string;
  lowStockThreshold: number;
  availabilityStatus: "In Stock" | "Low Stock" | "Out of Stock" | "Made to Order";
  source?: "finished_goods" | "custom_package";
  imageUrl?: string;
  sizes: CustomerCatalogSizeStock[];
  updatedAt: string;
}

export interface CustomerOrderStatusHistoryEntry {
  status: string;
  timestamp: string;
  note: string;
}

export interface CustomerOrderRequest {
  id: string;
  referenceCode: string;
  customerId: string;
  customerCode: string;
  customerName: string;
  companyName: string;
  contactInfo: string;
  productDescription: string;
  productSku: string;
  unitPrice: number;
  orderSubtotal: number;
  discountPercentage: number;
  discountAmount: number;
  discountAuthorizedByName: string;
  initialPayment: number;
  amountPaid: number;
  totalAmountDue: number;
  remainingBalance: number;
  paymentStatus: "Unpaid" | "Partially Paid" | "Fully Paid";
  requestedSpecs: string;
  colorOptions: string[];
  designSpecOptions: string[];
  fabricBaseColor: string;
  fontColor: string;
  jerseyNumberColor: string;
  additionalColorDesign: string;
  suggestedDesignChanges: string;
  suggestedDesignChangesNote: string;
  dimensionsOrSizes: string;
  sizeBreakdown: Record<string, number>;
  quantity: number;
  unitOfMeasurement: OrderUnitOfMeasurement;
  targetDeliveryDate: string | null;
  additionalInstructions: string;
  attachmentUrl: string | null;
  attachmentName: string | null;
  attachmentMimeType: string | null;
  attachmentSizeBytes: number | null;
  status: CustomerOrderRequestStatus;
  quotedAmount: number | null;
  ownerNotes: string;
  linkedOrderId: string | null;
  linkedOrderCode?: string | null;
  rawAttachmentRef?: string | null;
  deliveryReference: string | null;
  dispatchDate: string | null;
  expectedDeliveryDate: string | null;
  actualDeliveryDate: string | null;
  statusHistory: CustomerOrderStatusHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomerOrderRequestInput {
  customerName: string;
  companyName: string;
  contactInfo: string;
  productDescription: string;
  productSku?: string;
  unitPrice?: number;
  requestedSpecs: string;
  colorOptions: string[];
  designSpecOptions: string[];
  fabricBaseColor?: string;
  fontColor?: string;
  jerseyNumberColor?: string;
  additionalColorDesign?: string;
  suggestedDesignChanges?: string;
  suggestedDesignChangesNote?: string;
  dimensionsOrSizes: string;
  sizeBreakdown: Record<string, number>;
  quantity: number;
  unitOfMeasurement: OrderUnitOfMeasurement;
  targetDeliveryDate: string | null;
  additionalInstructions: string;
  attachmentUrl?: string | null;
  attachmentName?: string | null;
  attachmentMimeType?: string | null;
  attachmentSizeBytes?: number | null;
}

export interface CustomerNotification {
  id: string;
  customerId: string;
  requestId: string | null;
  title: string;
  message: string;
  severity: "info" | "success" | "warning" | "urgent";
  isRead: boolean;
  createdAt: string;
}

export interface CustomerActivityEntry {
  id: string;
  customerId: string;
  action: string;
  detail: string;
  category: "Account" | "Order" | "Document" | "Catalog";
  timestamp: string;
}

export interface CustomerTransactionRow {
  transactionRef: string;
  orderNumber: string;
  transactionDate: string;
  productDescription: string;
  quantity: number;
  transactionValue: number;
  paymentMethod: string;
  paymentType: string;
  isVerified: boolean;
}

export interface CustomerPaymentMonitorRow {
  invoiceNumber: string;
  orderNumber: string;
  invoiceDate: string;
  productDescription: string;
  originalSubtotal: number;
  discountPercentage: number;
  discountAmount: number;
  discountAuthorizedByName?: string;
  initialPayment: number;
  totalAmountDue: number;
  invoiceAmount: number;
  amountPaid: number;
  outstandingBalance: number;
  paymentDueDate: string;
  paymentStatus: "Paid" | "Fully Paid" | "Partially Paid" | "Unpaid";
}

export interface CustomerDeliveryMonitorRow {
  deliveryRef: string;
  orderNumber: string;
  productDescription: string;
  dispatchDate: string;
  expectedDeliveryDate: string;
  actualDeliveryDate: string;
  deliveryStatus: string;
}

export type CustomerDocumentType =
  | "Quotation"
  | "Sales Order"
  | "Invoice"
  | "Delivery Receipt"
  | "Product Document";

export interface CustomerDocumentRecord {
  id: string;
  docNumber: string;
  docType: CustomerDocumentType;
  title: string;
  relatedOrderRef: string;
  dateIssued: string;
  statusLabel: string;
  amount: number | null;
  summaryLines: string[];
  attachmentDataUrl?: string | null;
  attachmentFileName?: string | null;
  attachmentMimeType?: string | null;
}
