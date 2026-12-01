export interface PlatformConfig {
  id: string;
  name: string;
  code: string;
  feePercent: number; // e.g. PickMe: 20%, Uber Eats: 15.4%, WooCommerce: 0%, POS In-store: 0%
  isCustom: boolean;
  active: boolean;
}

export interface PaymentGatewayConfig {
  id: string;
  name: string;
  code: string;
  feePercent: number; // e.g. COD/Cash: 0%, Payzy: 12%, Koko: 12%, Mintpay: 12%, Card/Online: 3%
  isCustom: boolean;
  active: boolean;
}

export type ProfitCalculationStatus = 'Calculated' | 'Pending / Inventory Not Found';

export interface ProductAlias {
  id: string;
  channel: 'all' | 'woocommerce' | 'pickme' | 'ubereats' | 'pos';
  externalTitle: string;
  targetSku: string;
  targetProductName?: string;
  notes?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface OrderItem {
  sku: string;
  barcode: string;
  name: string;
  quantity: number;
  unitPrice: number;
  costPrice: number;
  originalPrice?: number;
  discountAmount?: number;
  discountPercent?: number;
  discountType?: 'fixed' | 'percent';
  serialNumber?: string;
  allocatedSerials?: string[];
  isSerialized?: boolean;
  isRegistered?: boolean;
  returned?: boolean;
  returnedQty?: number;
  uberItemId?: string;
  uberInstanceId?: string;
  fulfillmentIssueType?: 'OUT_OF_ITEM' | 'PARTIAL_AVAILABILITY';
  fulfillmentActionType?: 'REMOVE_ITEM' | 'REPLACE_FOR_ME' | 'SUBSTITUTE_ME' | 'ADJUST_ITEM';
  availableQuantity?: number;
  substituteItem?: {
    id: string;
    title: string;
    priceAmount?: number;
    currencyCode?: string;
  };
  replacementPreference?: string;
  isDigitalGift?: boolean;
}

export interface StoreMapping {
  id: string;
  platform: 'ubereats' | 'pickme';
  externalStoreId: string;
  externalStoreName: string;
  branchName: string;
  address?: string;
  city?: string;
  phone?: string;
  commissionFeePercent?: number; // Custom platform commission override for this branch
  isActive: boolean;
  createdAt: string;
  updatedAt?: string;
}

export type OrderStatus =
  | 'Pending'
  | 'PENDING'
  | 'PENDING_ACCEPTANCE'
  | 'ACCEPTED'
  | 'Processing'
  | 'Ready for Pickup'
  | 'READY_FOR_PICKUP'
  | 'Completed'
  | 'Delivered'
  | 'Returned'
  | 'Partially Returned'
  | 'Cancelled'
  | 'CANCELLED';

export interface Order {
  id: string;
  invoiceNumber: string;
  channel: string; // e.g. 'woocommerce' | 'pickme' | 'ubereats' | 'pos'
  channelName: string;
  storeId?: string; // e.g. 'store-pkm-bambalapitiya'
  storeName?: string; // e.g. 'WOWTEK Bambalapitiya Flagship'
  branchName?: string; // e.g. 'Bambalapitiya'
  externalStoreId?: string; // e.g. 'MERCH-PKM-COL-4491'
  paymentGateway: string; // e.g. 'cash_cod' | 'payzy' | 'koko' | 'mintpay' | 'card_online'
  paymentGatewayName: string;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  city: string;
  items: OrderItem[];
  grossTotal: number;
  platformFeePercent: number;
  platformFeeAmount: number;
  gatewayFeePercent: number;
  gatewayFeeAmount: number;
  courierFee: number;
  shippingCost?: number;
  costOfGoods: number;
  netProfit: number;
  profitStatus?: ProfitCalculationStatus;
  hasUnregisteredItems?: boolean;
  unregisteredItemsCount?: number;
  status: OrderStatus;
  createdAt: string;
  updatedAt: string;
  waybillGenerated: boolean;
  waybillNumber?: string;
  waybillId?: string;
  transExpressTrackingNumber?: string;
  waybillError?: string;
  wcOrderId?: string | number;
  isPaid?: boolean;
  datePaid?: string | null;
  paymentStatus?: string;
  transactionId?: string;
  shippingMethod?: string;
  shippingMethodTitle?: string;
  shippingInstanceId?: string;
  courierStatus?:
    | 'BOOKED'
    | 'READY_FOR_REBOOKING'
    | 'FAILED'
    | 'COURIER_NOT_REQUIRED'
    | 'MANUAL_REVIEW'
    | 'PENDING_PAYMENT'
    | 'PENDING_RETRY'
    | 'BOOKING_IN_PROGRESS'
    | 'INDETERMINATE_TIMEOUT';
  courierDecision?:
    | 'COURIER_DELIVERY'
    | 'STORE_PICKUP'
    | 'NON_PHYSICAL_GIFT'
    | 'MANUAL_REVIEW'
    | 'UNPAID_SKIPPED';
  courierDecisionReason?: string;
  courierSkipReason?: string;
  courierCodAmount?: number;
  waybillAttempts?: number;
  waybillLastAttemptAt?: string;
  waybillBookingRef?: string;
  waybillLastRequestRef?: string;
  transExpressResponse?: any;
  rebookingStatus?:
    | 'READY_FOR_REBOOKING'
    | 'REBOOKED'
    | 'ALREADY_BOOKED'
    | 'BLOCKED_PENDING_PAYMENT'
    | 'EXCLUDED_NOT_REQUIRED'
    | 'MANUAL_REVIEW'
    | 'FAILED';
  rebookingReason?: string;
  rebookingRequestedAt?: string;
  rebookingCheckedAt?: string;
  lastWooRestCheckAt?: string;
  lastWooRestVerified?: boolean;
  wcDateModified?: string | null;
  wcStatus?: string;
  refundedTotal?: number;
  paymentDiagnostics?: WooPaymentDiagnostics;
  inventoryDeducted?: boolean;
  notes?: string;
  isPosSale?: boolean;
  baseSubtotal?: number;
  feeSurchargeAdded?: boolean;
  returnedAt?: string;
  returnReason?: string;
  smsConfirmationSent?: boolean;
  smsStatus?: SmsTrackingStatus;
  smsRecipient?: string;
  smsCampaignId?: string;
  smsSentAt?: string;
  smsRetryCount?: number;
  smsError?: string;
  smsNotificationKey?: string;
  isCreditSale?: boolean;
  creditDueDate?: string;
  creditSettled?: boolean;
  creditSettledAt?: string;
  advancePaid?: number; // Advance paid at checkout or cumulative paid
  balanceDue?: number; // Outstanding balance to be collected
  advancePaymentMethod?: string; // e.g. 'Cash' | 'Card' | 'Bank Transfer'
  creditNotes?: string;
  creditPaymentHistory?: CreditPaymentRecord[];
  billDiscountAmount?: number;
  billDiscountPercent?: number;
  billDiscountType?: 'fixed' | 'percent';
  totalDiscount?: number;
  uberOrderId?: string;
  uber_order_id?: string;
  uberStatus?: string;
  uberSynced?: boolean;
  deliveryPartnerCount?: number;
  readyForPickupTime?: string;
  fulfillmentStatus?: string;
  fulfillmentIssues?: unknown[];
  lastLiveOrderEditAt?: string;
  liveOrderEditSummary?: string;
}

export interface CreditPaymentRecord {
  id: string;
  orderId: string;
  invoiceNumber: string;
  amount: number;
  paymentMethod: string; // 'Cash' | 'Card' | 'Bank Transfer' | 'Cheque'
  date: string;
  notes?: string;
  receiptNumber?: string;
  recordedBy?: string;
}

export interface CreditCustomerSummary {
  customerName: string;
  customerPhone: string;
  totalOrders: number;
  totalCreditAmount: number;
  totalPaidAmount: number;
  totalBalanceDue: number;
  earliestDueDate?: string;
  latestDueDate?: string;
  isOverdue: boolean;
  orders: Order[];
}

export interface Supplier {
  id: string;
  name: string;
  contactPerson: string;
  phone: string;
  email: string;
  address: string;
  categories: string; // Provided Brands / Categories e.g. 'ASUS, MSI, Motherboards'
  paymentTerms: string; // e.g. 'Net 30 Days', 'Cash on Delivery', 'Credit 14 Days'
  notes?: string;
  active: boolean;
  createdAt: string;
  updatedAt?: string;
}

export type SupplierRmaStatus =
  | 'Pending with Supplier'
  | 'Repaired'
  | 'Replaced'
  | 'Rejected/Returned';

export interface SupplierRmaClaim {
  id: string;
  warrantyId?: string;
  serialNumber: string;
  productSku: string;
  productName: string;
  customerName: string;
  customerPhone: string;
  supplierId: string;
  supplierName: string;
  rmaNumber: string; // RMA Reference Number / Supplier Invoice Ref
  dateSent: string; // Date Sent to Supplier
  status: SupplierRmaStatus;
  expectedReturnDate: string; // Expected Return Date
  actualReturnDate?: string;
  issueDescription?: string;
  notes?: string;
  replacementSerial?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Product {
  id: string;
  sku: string;
  skuCode?: string;
  barcode: string;
  name: string;
  title?: string;
  category: string;
  costPrice: number;
  sellingPrice: number;
  storeStock?: number;
  stockStore: number;
  stockWarehouse?: number;
  stockReserved?: number;
  stockQuantity?: number;
  grnBatch: string;
  lastBatchRef?: string;
  supplier: string;
  supplierId?: string;
  warrantyPeriodMonths?: number;
  warrantyMonths?: number;
  lastRestockedAt?: string | Date;
  minThreshold?: number;
  isActive?: boolean;
  isSerialized?: boolean;
  activeSerials?: ProductSerialItem[];
  serialNumbers?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export type ProductSerialStatus =
  | 'Available'
  | 'In-Stock'
  | 'Sold'
  | 'RMA_Defective'
  | 'RMA_Replaced'
  | 'Missing';

export interface ProductSerialItem {
  serialNumber: string;
  imei?: string;
  addedAt?: string;
  status: ProductSerialStatus | string;
  orderId?: string;
  invoiceNumber?: string;
  soldAt?: string;
  customerName?: string;
  customerPhone?: string;
  rmaRef?: string;
  supplier?: string;
  source?: string;
  batchRef?: string;
  originalDefectiveSerial?: string;
  costPrice?: number;
  sellingPrice?: number;
  notes?: string;
  discrepancyReason?: string;
  reportedMissingAt?: string;
  isAutoGenerated?: boolean;
}

export interface TransExpressWaybill {
  id: string;
  orderId: string;
  wcOrderId?: string | number;
  bookingRef?: string;
  trackingNumber: string;
  recipientName: string;
  recipientPhone: string;
  destination: string;
  district: string;
  cityId?: number;
  codAmount: number;
  weightKg: number;
  status: 'Queued' | 'Manifested' | 'Dispatched' | 'Out for Delivery' | 'Delivered' | 'Returned' | 'Failed';
  bookingDate: string;
  courierNotes: string;
  labelPrinted: boolean;
  attemptCount?: number;
  smsStatus?: SmsTrackingStatus;
  smsRecipient?: string;
  smsCampaignId?: string;
  smsSentAt?: string;
  smsRetryCount?: number;
  smsError?: string;
  smsNotificationKey?: string;
  labelUrl?: string;
  labelSource?: 'provider_api' | 'internal_dispatch_document';
  itemsManifest?: Array<{
    sku?: string;
    name: string;
    quantity: number;
    unitPrice: number;
  }>;
}

export type SmsTrackingStatus = 'PENDING' | 'SENT' | 'FAILED';

export interface SmsNotificationRecord {
  id?: string;
  notificationKey: string;
  wcOrderId: string;
  orderId: string;
  invoiceNumber?: string;
  waybillId: string;
  trackingNumber: string;
  notificationType: 'TRANS_EXPRESS_TRACKING';
  customerName: string;
  customerPhone: string;
  message: string;
  status: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED';
  campaignId?: string;
  providerResponse?: Record<string, unknown>;
  retryCount: number;
  sentAt?: string;
  lastAttemptAt?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WarrantyRecord {
  id: string;
  serialNumber: string;
  productSku: string;
  productName: string;
  customerName: string;
  customerPhone: string;
  customerWarrantyStart: string;
  customerWarrantyMonths: number;
  customerWarrantyEnd: string;
  supplierName: string;
  supplierWarrantyEnd: string;
  smsStatus: 'Sent' | 'Scheduled' | 'Failed';
  smsGateway: 'SMSlenz' | 'Dialog' | 'Mobitel';
  lastSmsDate?: string;
  status: 'Active' | 'Expiring Soon' | 'Expired' | 'Claim In Progress';
}

export type ExpenseCategory =
  | 'Stock Purchases'
  | 'Operational'
  | 'Logistics'
  | 'Platform Fees'
  | 'Staff & Utility';

export interface ExpenseItem {
  id: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  date: string;
  channel: string;
  reference: string;
}

export interface ApiIntegrationConfig {
  woocommerceUrl: string;
  woocommerceConsumerKey: string;
  woocommerceConsumerKeyConfigured?: boolean;
  woocommerceConsumerSecret: string;
  woocommerceConsumerSecretConfigured?: boolean;
  woocommerceWebhookSecret: string;
  woocommerceWebhookSecretConfigured?: boolean;
  wooCourierShippingMethodIds?: string[];
  wooPickupShippingMethodIds?: string[];
  pickmeMerchantId: string;
  pickmeApiKey: string;
  pickmeBranchId: string;
  uberEatsStoreId: string;
  uberEatsClientId?: string;
  oauthClientId?: string;
  uberEatsClientSecret: string;
  uberEatsClientSecretConfigured?: boolean;
  uberEatsWebhookSecret?: string;
  uberEatsWebhookSecretConfigured?: boolean;
  uberEnv?: 'sandbox' | 'production';
  uberAuthSource?: 'auto' | 'mongo' | 'env';
  transExpressAccountId: string;
  transExpressApiKey: string;
  transExpressApiKeyConfigured?: boolean;
  transExpressPickupBranch: string;
  transExpressApiUrl?: string;
  transExpressEnv?: 'production' | 'sandbox';
  transExpressAuthSource?: 'auto' | 'mongo' | 'env';
  transExpressEmail?: string;
  transExpressPassword?: string;
  transExpressPasswordConfigured?: boolean;
  transExpressDefaultCityId?: number;
  smsGatewayProvider: 'SMSlenz' | 'Dialog' | 'Mobitel';
  smsUserId: string; // e.g. '588' for SMSlenz
  smsApiKey: string;
  smsApiKeyConfigured?: boolean;
  smsSenderId: string; // Sender Mask, e.g. 'WOWTEK'
  smsAutoNotifyWarranty: boolean;
  smsAutoNotifyOrder: boolean;
  smsExpiryReminderDays: number;
}

export interface SmsSendRequest {
  user_id?: string;
  api_key?: string;
  sender_id?: string;
  contact: string;
  message: string;
  triggerType?: 'warranty_registered' | 'warranty_expiry' | 'order_confirmed' | 'test';
  referenceId?: string;
}

export interface SmsSendResponse {
  success: boolean;
  message: string;
  provider: string;
  messageId?: string;
  recipient: string;
  timestamp: string;
  rawResponse?: any;
}

export interface DatabaseHealthStatus {
  status: 'connected' | 'fallback';
  latencyMs: number;
  database: string;
  message: string;
  timestamp: string;
  recordCounts: {
    orders: number;
    products: number;
    waybills: number;
    warranties: number;
    expenses: number;
    suppliers?: number;
    rmaClaims?: number;
  };
}

export interface WebhookEvent {
  id: string;
  source: 'woocommerce' | 'pickme' | 'ubereats' | 'manual_sync';
  event: string; // e.g. 'order.created' | 'order.updated'
  orderId?: string;
  invoiceNumber?: string;
  storeId?: string;
  storeName?: string;
  branchName?: string;
  customerName?: string;
  customerPhone?: string;
  amount?: number;
  status: 'success' | 'failed' | 'processing' | 'skipped';
  skipReason?: string;
  orderStatus?: string;
  shippingMethod?: string;
  shippingMethodTitle?: string;
  shippingInstanceId?: string;
  courierDecision?: string;
  waybillId?: string;
  waybillNumber?: string;
  waybillError?: string;
  courierStatus?: string;
  courierSkipReason?: string;
  transExpressResponse?: any;
  smsSent?: boolean;
  smsStatus?: SmsTrackingStatus;
  smsRecipient?: string;
  smsCampaignId?: string;
  smsMessageId?: string;
  smsError?: string;
  smsGateway?: string;
  rawPayload: any;
  receivedAt: string;
  errorMessage?: string;
  resolvedOrderStatus?: string;
  reconciledAt?: string;
  rebookingStatus?: string;
  rebookingReason?: string;
}

export interface WooBookingHistoryData {
  wcOrderId: string;
  invoiceNumber: string;
  order: Partial<Order> | null;
  waybill: Partial<TransExpressWaybill> | null;
  smsNotifications: Array<{
    id: string;
    status: string;
    recipient: string;
    campaignId?: string;
    sentAt?: string;
    lastAttemptAt?: string;
    retryCount: number;
    errorMessage?: string;
  }>;
  events: Array<{
    id: string;
    source: string;
    event: string;
    status: string;
    orderStatus?: string;
    courierStatus?: string;
    courierDecision?: string;
    shippingMethod?: string;
    shippingMethodTitle?: string;
    waybillNumber?: string;
    waybillError?: string;
    skipReason?: string;
    smsSent?: boolean;
    smsStatus?: string;
    smsCampaignId?: string;
    receivedAt: string;
    reconciledAt?: string;
  }>;
}

export type WooReconcileDecision =
  | 'ALREADY_BOOKED'
  | 'RECOVER_EXISTING_WAYBILL'
  | 'BOOK_COURIER_AND_SMS'
  | 'MARK_COURIER_NOT_REQUIRED'
  | 'MANUAL_REVIEW'
  | 'UPDATE_STATUS_ONLY'
  | 'SKIP_STILL_UNPAID';

export interface WooReconcilePreviewItem {
  wcOrderId: string;
  invoiceNumber: string;
  omsOrderId?: string;
  customerName: string;
  grossTotal: number;
  currentWooStatus: string;
  previousOmsStatus?: string;
  paymentMethod: string;
  paymentStatus: string;
  shippingMethod: string;
  shippingMethodTitle: string;
  existingWaybill?: string | null;
  recoveredWaybillCandidate?: string | null;
  recoveryDecision: WooReconcileDecision;
  recoveryReason: string;
  source: 'woo_rest' | 'oms_and_webhooks' | 'merged';
}

export interface WooPaymentDiagnostics {
  wcOrderId: string;
  paymentMethod: string;
  paymentMethodTitle?: string;
  wcStatus: string;
  datePaid: string | null;
  dateModified?: string | null;
  transactionIdPresent: boolean;
  lastWooSyncAt: string;
  wooRestChecked: boolean;
  wooRestConfigured: boolean;
  wooRestSource?: string;
  wooRestError?: string;
  deliveryMethod: string;
  deliveryClassification: string;
  finalOmsPaymentClassification: string;
  blockedReason?: string;
}


