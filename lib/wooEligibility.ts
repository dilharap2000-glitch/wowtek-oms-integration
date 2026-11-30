import { ApiIntegrationConfig, Order, Product } from '@/types';
import {
  calculateCourierCodAmount,
  classifyWooDeliveryMethod,
  DeliveryClassification,
  isCodPaymentMethod,
} from '@/lib/deliveryClassifier';

export type EligibilitySkipCategory =
  | 'ORDER_STATUS_NOT_PROCESSING'
  | 'UNPAID_OR_PENDING_PAYMENT'
  | 'STORE_PICKUP'
  | 'GIFT_PRODUCT'
  | 'UNKNOWN_SHIPPING_METHOD'
  | 'INVALID_SHIPPING_DETAILS';

export interface WooEligibilityResult {
  eligible: boolean;
  courierStatus: 'ELIGIBLE' | 'COURIER_NOT_REQUIRED' | 'MANUAL_REVIEW' | 'FAILED';
  decision: Order['courierDecision'];
  deliveryClassification: DeliveryClassification;
  skipCategory?: EligibilitySkipCategory;
  reason?: string;
  shouldImportOrder: boolean;
  isPaid: boolean;
  isCod: boolean;
  codAmount: number;
  advancePaid: number;
  codReason: string;
  weightKg: number;
  physicalItemsCount: number;
  giftItemsCount: number;
  shippingMethod: string;
  shippingInstanceId: string;
  shippingMethodTitle: string;
  shippingMatchedRule: string;
  verifiedViaWooRest?: boolean;
}

const KNOWN_PLACEHOLDER_WC_URLS = new Set(['https://store.wowtek.lk']);
const KNOWN_PLACEHOLDER_WC_KEYS = new Set(['ck_7f99148d9a20078b671a5c68dfb9101']);

function hasMetaFlag(metaList: any[], keyMatcher: RegExp, truthyValue?: boolean): boolean {
  if (!Array.isArray(metaList)) return false;
  for (const m of metaList) {
    const k = String(m?.key || '').trim().toLowerCase();
    if (!keyMatcher.test(k)) continue;
    if (!truthyValue) return true;
    const v = String(m?.value ?? '').trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes' || v === 'y') return true;
  }
  return false;
}

/**
 * Classifies whether a WooCommerce line item is strictly non-physical / Gift Card / Digital Voucher.
 * Intentionally avoids false positives on physical hardware whose title includes "gift"
 * (e.g., "Gaming Mouse Gift Box Edition") unless virtual, downloadable, or explicitly a gift-card/voucher.
 */
export function isGiftOrNonPhysicalItem(li: any, matchedCatalogProduct?: Product | null): boolean {
  if (!li || typeof li !== 'object') return false;

  if (
    li.virtual === true ||
    li.downloadable === true ||
    li.requires_shipping === false ||
    li.needs_shipping === false
  ) {
    return true;
  }

  const productType = String(li.product_type || li.type || '').toLowerCase().trim();
  if (
    productType === 'gift-card' ||
    productType === 'gift_card' ||
    productType === 'pw-gift-card' ||
    productType === 'ywgc' ||
    productType === 'giftcard' ||
    productType === 'voucher' ||
    productType === 'virtual'
  ) {
    return true;
  }

  const metaData = Array.isArray(li.meta_data) ? li.meta_data : [];
  if (
    hasMetaFlag(
      metaData,
      /^(_?ywgc|_?pw_gift_card|_?gift_card|_?is_gift_card|_?voucher|_?virtual|_?downloadable)/i
    ) ||
    hasMetaFlag(metaData, /^(_?is_gift|gift_product|exclude_courier)$/i, true)
  ) {
    return true;
  }

  const categories = Array.isArray(li.categories)
    ? li.categories
    : Array.isArray(li.category)
    ? li.category
    : [];
  const categoryStrings = categories
    .map((c: any) => String(c?.slug || c?.name || c || '').toLowerCase().trim())
    .filter(Boolean);
  if (matchedCatalogProduct?.category) {
    categoryStrings.push(matchedCatalogProduct.category.toLowerCase().trim());
  }

  if (
    categoryStrings.some((cat) =>
      /^(gift[-\s]?cards?|gift[-\s]?vouchers?|e[-\s]?gifts?|digital[-\s]?gifts?|vouchers?|digital|gift)$/i.test(
        cat
      )
    )
  ) {
    return true;
  }

  const nameLower = String(li.name || '').toLowerCase();
  const skuLower = String(li.sku || '').toLowerCase();
  if (
    /\b(gift\s*card|e-?gift|gift\s*voucher|digital\s*voucher|store\s*credit|voucher\s*code|free\s*gift\s*promo)\b/i.test(
      nameLower
    ) ||
    /^(gc-|giftcard|voucher)/i.test(skuLower)
  ) {
    return true;
  }

  return false;
}

/**
 * Legacy-compatible helper backed by the centralized delivery method classifier.
 */
export function isStorePickupOrder(
  rawOrderObj: any,
  apiConfig?: Partial<ApiIntegrationConfig> | null
): {
  isPickup: boolean;
  shippingMethod: string;
  shippingInstanceId: string;
  shippingMethodTitle: string;
} {
  const classified = classifyWooDeliveryMethod(rawOrderObj, apiConfig);
  return {
    isPickup: classified.classification === 'STORE_PICKUP',
    shippingMethod: classified.shippingMethodId,
    shippingInstanceId: classified.shippingInstanceId,
    shippingMethodTitle: classified.shippingMethodTitle,
  };
}

/**
 * Optional server-side verification against WooCommerce REST API.
 * Only rejects if remote WooCommerce explicitly reports non-processing status or needs_payment=true.
 */
async function verifyOrderStatusViaWooRest(
  wcOrderId: string | number,
  apiConfig?: Partial<ApiIntegrationConfig> | null
): Promise<{
  checked: boolean;
  isProcessing?: boolean;
  needsPayment?: boolean;
  error?: string;
}> {
  const wcUrl = (process.env.WC_URL || apiConfig?.woocommerceUrl || '').trim().replace(/\/+$/, '');
  const wcKey = (process.env.WC_CONSUMER_KEY || apiConfig?.woocommerceConsumerKey || '').trim();
  const wcSecret = (process.env.WC_CONSUMER_SECRET || apiConfig?.woocommerceConsumerSecret || '').trim();

  if (
    !wcUrl ||
    !wcKey ||
    !wcSecret ||
    KNOWN_PLACEHOLDER_WC_URLS.has(wcUrl) ||
    KNOWN_PLACEHOLDER_WC_KEYS.has(wcKey)
  ) {
    return { checked: false };
  }

  try {
    const url = new URL(`${wcUrl}/wp-json/wc/v3/orders/${encodeURIComponent(String(wcOrderId))}`);
    const auth = Buffer.from(`${wcKey}:${wcSecret}`).toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return { checked: false, error: `WC REST HTTP ${res.status}` };
    }
    const remoteOrder = await res.json();
    const remoteStatus = String(remoteOrder?.status || '').toLowerCase().trim();
    return {
      checked: true,
      isProcessing: remoteStatus === 'processing',
      needsPayment: remoteOrder?.needs_payment === true,
    };
  } catch (err: any) {
    return { checked: false, error: err?.message };
  }
}

/**
 * Simplified Delivery-Method-Based WooCommerce Courier Eligibility Evaluator:
 * - Payment method NEVER decides whether a courier waybill is created (COD, Mintpay, Payzy, OnePay, PayHere, Card, etc. all supported).
 * - Selected WooCommerce shipping method is the ONLY primary courier eligibility decision:
 *     - COURIER_DELIVERY -> create Trans Express waybill
 *     - STORE_PICKUP -> COURIER_NOT_REQUIRED (skip booking & SMS)
 *     - UNKNOWN_MANUAL_REVIEW -> MANUAL_REVIEW (import order, never auto-book)
 * - Payment method ONLY determines COD collection amount (0 for prepaid, remaining balance for COD).
 */
export async function evaluateWooOrderCourierEligibility(params: {
  rawOrderObj: any;
  catalog?: Product[];
  apiConfig?: Partial<ApiIntegrationConfig> | null;
  existingOrderDoc?: any;
  allowManualReviewOverride?: boolean;
}): Promise<WooEligibilityResult> {
  const {
    rawOrderObj,
    catalog = [],
    apiConfig,
    existingOrderDoc,
    allowManualReviewOverride = false,
  } = params;

  const wcStatus = String(rawOrderObj?.status || '').toLowerCase().trim();
  const grossTotal = parseFloat(rawOrderObj?.total || 0) || 0;
  const metaList = Array.isArray(rawOrderObj?.meta_data) ? rawOrderObj.meta_data : [];

  const delivery = classifyWooDeliveryMethod(rawOrderObj, apiConfig);
  const codInfo = calculateCourierCodAmount({
    rawOrderObj,
    grossTotal,
    existingAdvancePaid: existingOrderDoc?.advancePaid,
    existingBalanceDue: existingOrderDoc?.balanceDue,
  });

  // 1. Order Status Gate: ONLY 'processing' qualifies for automatic booking.
  if (wcStatus !== 'processing') {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      decision: 'UNPAID_SKIPPED',
      deliveryClassification: delivery.classification,
      skipCategory: 'ORDER_STATUS_NOT_PROCESSING',
      reason:
        wcStatus === 'pending' || wcStatus === 'on-hold' || wcStatus === 'failed'
          ? `Order status '${wcStatus || 'pending'}' is unpaid/not confirmed for shipping.`
          : `Order status '${wcStatus || 'unknown'}' does not trigger automatic waybill booking (requires 'processing').`,
      shouldImportOrder: false,
      isPaid: false,
      isCod: codInfo.isCod,
      codAmount: 0,
      advancePaid: 0,
      codReason: codInfo.codReason,
      weightKg: 1.0,
      physicalItemsCount: 0,
      giftItemsCount: 0,
      shippingMethod: delivery.shippingMethodId,
      shippingInstanceId: delivery.shippingInstanceId,
      shippingMethodTitle: delivery.shippingMethodTitle,
      shippingMatchedRule: delivery.matchedRule,
    };
  }

  // 2. Explicit Unpaid Guard (never depends on gateway ID)
  const explicitPaymentStatus = String(
    rawOrderObj?.payment_status || rawOrderObj?.paymentStatus || ''
  )
    .toLowerCase()
    .trim();

  if (
    rawOrderObj?.needs_payment === true ||
    explicitPaymentStatus === 'unpaid' ||
    explicitPaymentStatus === 'pending' ||
    explicitPaymentStatus === 'failed'
  ) {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      decision: 'UNPAID_SKIPPED',
      deliveryClassification: delivery.classification,
      skipCategory: 'UNPAID_OR_PENDING_PAYMENT',
      reason: `Payment not completed (${explicitPaymentStatus || 'needs_payment=true'}). Courier booking skipped.`,
      shouldImportOrder: false,
      isPaid: false,
      isCod: codInfo.isCod,
      codAmount: 0,
      advancePaid: 0,
      codReason: codInfo.codReason,
      weightKg: 1.0,
      physicalItemsCount: 0,
      giftItemsCount: 0,
      shippingMethod: delivery.shippingMethodId,
      shippingInstanceId: delivery.shippingInstanceId,
      shippingMethodTitle: delivery.shippingMethodTitle,
      shippingMatchedRule: delivery.matchedRule,
    };
  }

  const hasPayloadPaidProof = Boolean(
    rawOrderObj?.date_paid ||
      rawOrderObj?.date_paid_gmt ||
      rawOrderObj?.set_paid === true ||
      rawOrderObj?.is_paid === true ||
      (rawOrderObj?.transaction_id && String(rawOrderObj.transaction_id).trim().length > 0) ||
      hasMetaFlag(metaList, /^(_paid_date|_date_paid|paid_at)$/i) ||
      rawOrderObj?.needs_payment === false ||
      explicitPaymentStatus === 'paid' ||
      explicitPaymentStatus === 'completed'
  );

  let verifiedViaWooRest = false;
  if (!codInfo.isCod && !hasPayloadPaidProof && rawOrderObj?.id) {
    const remoteCheck = await verifyOrderStatusViaWooRest(rawOrderObj.id, apiConfig);
    if (remoteCheck.checked) {
      verifiedViaWooRest = true;
      if (!remoteCheck.isProcessing || remoteCheck.needsPayment) {
        return {
          eligible: false,
          courierStatus: 'COURIER_NOT_REQUIRED',
          decision: 'UNPAID_SKIPPED',
          deliveryClassification: delivery.classification,
          skipCategory: 'UNPAID_OR_PENDING_PAYMENT',
          reason:
            'WooCommerce REST verification indicates order is no longer processing or still awaits payment.',
          shouldImportOrder: false,
          isPaid: false,
          isCod: codInfo.isCod,
          codAmount: 0,
          advancePaid: 0,
          codReason: codInfo.codReason,
          weightKg: 1.0,
          physicalItemsCount: 0,
          giftItemsCount: 0,
          shippingMethod: delivery.shippingMethodId,
          shippingInstanceId: delivery.shippingInstanceId,
          shippingMethodTitle: delivery.shippingMethodTitle,
          shippingMatchedRule: delivery.matchedRule,
          verifiedViaWooRest: true,
        };
      }
    }
  }

  // Since order is in 'processing' and not marked unpaid, prepaid gateways are treated as paid.
  const isPaid = !codInfo.isCod ? true : Boolean(hasPayloadPaidProof);

  // Compute physical vs gift/non-physical items and total weight
  const lineItems: any[] = Array.isArray(rawOrderObj?.line_items) ? rawOrderObj.line_items : [];
  let giftItemsCount = 0;
  let physicalItemsCount = 0;
  let totalWeightKg = 0;

  for (const li of lineItems) {
    const sku = String(li?.sku || '').trim();
    const matchedProd = catalog.find(
      (p) =>
        (sku && p.sku.toLowerCase() === sku.toLowerCase()) ||
        p.name.toLowerCase() === String(li?.name || '').toLowerCase()
    );
    const qty = Math.max(1, parseInt(li?.quantity, 10) || 1);

    if (isGiftOrNonPhysicalItem(li, matchedProd)) {
      giftItemsCount += 1;
    } else {
      physicalItemsCount += 1;
      const itemWeight = parseFloat(li?.weight || '0');
      if (Number.isFinite(itemWeight) && itemWeight > 0) {
        totalWeightKg += itemWeight * qty;
      } else {
        totalWeightKg += 0.5 * qty;
      }
    }
  }

  const finalWeightKg = Number(Math.max(0.5, totalWeightKg || 1.0).toFixed(2));

  // 3. Store Pickup / Local Pickup Exclusion -> COURIER_NOT_REQUIRED
  if (delivery.classification === 'STORE_PICKUP') {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      decision: 'STORE_PICKUP',
      deliveryClassification: delivery.classification,
      skipCategory: 'STORE_PICKUP',
      reason: delivery.reason,
      shouldImportOrder: true,
      isPaid,
      isCod: codInfo.isCod,
      codAmount: 0,
      advancePaid: codInfo.advancePaid,
      codReason: codInfo.codReason,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: delivery.shippingMethodId,
      shippingInstanceId: delivery.shippingInstanceId,
      shippingMethodTitle: delivery.shippingMethodTitle,
      shippingMatchedRule: delivery.matchedRule,
      verifiedViaWooRest,
    };
  }

  // 4. Non-Physical / Gift-Only Exclusion -> COURIER_NOT_REQUIRED
  if (
    rawOrderObj?.needs_shipping === false ||
    (lineItems.length > 0 && physicalItemsCount === 0 && giftItemsCount > 0)
  ) {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      decision: 'NON_PHYSICAL_GIFT',
      deliveryClassification: delivery.classification,
      skipCategory: 'GIFT_PRODUCT',
      reason: 'Gift Product / Digital Order – Courier Not Required',
      shouldImportOrder: true,
      isPaid,
      isCod: codInfo.isCod,
      codAmount: 0,
      advancePaid: codInfo.advancePaid,
      codReason: codInfo.codReason,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: delivery.shippingMethodId,
      shippingInstanceId: delivery.shippingInstanceId,
      shippingMethodTitle: delivery.shippingMethodTitle,
      shippingMatchedRule: delivery.matchedRule,
      verifiedViaWooRest,
    };
  }

  // 5. Unknown Shipping Method Gate -> MANUAL_REVIEW (unless explicitly approved by admin)
  if (delivery.classification === 'UNKNOWN_MANUAL_REVIEW' && !allowManualReviewOverride) {
    return {
      eligible: false,
      courierStatus: 'MANUAL_REVIEW',
      decision: 'MANUAL_REVIEW',
      deliveryClassification: delivery.classification,
      skipCategory: 'UNKNOWN_SHIPPING_METHOD',
      reason: delivery.reason,
      shouldImportOrder: true,
      isPaid,
      isCod: codInfo.isCod,
      codAmount: codInfo.codAmount,
      advancePaid: codInfo.advancePaid,
      codReason: codInfo.codReason,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: delivery.shippingMethodId,
      shippingInstanceId: delivery.shippingInstanceId,
      shippingMethodTitle: delivery.shippingMethodTitle,
      shippingMatchedRule: delivery.matchedRule,
      verifiedViaWooRest,
    };
  }

  // 6. Required Delivery Details Gate
  const billing = rawOrderObj?.billing || {};
  const shipping = rawOrderObj?.shipping || {};
  const recipientName = `${shipping.first_name || billing.first_name || ''} ${
    shipping.last_name || billing.last_name || ''
  }`.trim();
  const recipientPhone = String(
    billing.phone || shipping.phone || rawOrderObj?.customer_phone || ''
  ).replace(/[^0-9]/g, '');
  const deliveryAddr = String(
    shipping.address_1 || billing.address_1 || rawOrderObj?.shipping_address || ''
  ).trim();

  if (!recipientName || recipientPhone.length < 9 || !deliveryAddr) {
    return {
      eligible: false,
      courierStatus: 'FAILED',
      decision: 'COURIER_DELIVERY',
      deliveryClassification: delivery.classification,
      skipCategory: 'INVALID_SHIPPING_DETAILS',
      reason: `Missing valid recipient delivery details (${
        !recipientName ? 'name' : recipientPhone.length < 9 ? 'phone' : 'address'
      }).`,
      shouldImportOrder: true,
      isPaid,
      isCod: codInfo.isCod,
      codAmount: codInfo.codAmount,
      advancePaid: codInfo.advancePaid,
      codReason: codInfo.codReason,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: delivery.shippingMethodId,
      shippingInstanceId: delivery.shippingInstanceId,
      shippingMethodTitle: delivery.shippingMethodTitle,
      shippingMatchedRule: delivery.matchedRule,
      verifiedViaWooRest,
    };
  }

  return {
    eligible: true,
    courierStatus: 'ELIGIBLE',
    decision: 'COURIER_DELIVERY',
    deliveryClassification: delivery.classification,
    reason: allowManualReviewOverride
      ? `Manual admin approval for courier booking (${delivery.shippingMethodTitle || delivery.shippingMethodId})`
      : delivery.reason,
    shouldImportOrder: true,
    isPaid,
    isCod: codInfo.isCod,
    codAmount: codInfo.codAmount,
    advancePaid: codInfo.advancePaid,
    codReason: codInfo.codReason,
    weightKg: finalWeightKg,
    physicalItemsCount,
    giftItemsCount,
    shippingMethod: delivery.shippingMethodId,
    shippingInstanceId: delivery.shippingInstanceId,
    shippingMethodTitle: delivery.shippingMethodTitle,
    shippingMatchedRule: delivery.matchedRule,
    verifiedViaWooRest,
  };
}

export { isCodPaymentMethod };
