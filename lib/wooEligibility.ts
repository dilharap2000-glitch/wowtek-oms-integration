import { ApiIntegrationConfig, Order, Product } from '@/types';
import {
  calculateCourierCodAmount,
  classifyWooDeliveryMethod,
  DeliveryClassification,
  isCodPaymentMethod,
} from '@/lib/deliveryClassifier';
import {
  determineWooPaymentTruth,
  fetchAuthoritativeWooOrder,
  mergeAuthoritativeWooOrder,
  WooPaymentTruth,
} from '@/lib/wooPaymentSync';

export type EligibilitySkipCategory =
  | 'ORDER_STATUS_NOT_PROCESSING'
  | 'UNPAID_OR_PENDING_PAYMENT'
  | 'CANCELLED_OR_REFUNDED'
  | 'STORE_PICKUP'
  | 'GIFT_PRODUCT'
  | 'UNKNOWN_SHIPPING_METHOD'
  | 'INVALID_SHIPPING_DETAILS';

export interface WooEligibilityResult {
  eligible: boolean;
  courierStatus:
    | 'ELIGIBLE'
    | 'COURIER_NOT_REQUIRED'
    | 'MANUAL_REVIEW'
    | 'PENDING_PAYMENT'
    | 'FAILED';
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
  wooRestError?: string;
  paymentTruth: WooPaymentTruth;
  effectiveRawOrderObj: any;
}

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
 * Classifies whether a WooCommerce line item is strictly non-physical / eGift Card / Digital Voucher.
 * Intentionally avoids false positives on physical hardware whose title includes "gift"
 * (e.g., "Gaming Mouse Gift Box Edition") unless virtual, downloadable, or explicitly a gift-card/voucher.
 */
export function isGiftOrNonPhysicalItem(li: any, matchedCatalogProduct?: Product | null): boolean {
  if (!li || typeof li !== 'object') return false;

  if (
    li.isDigitalGift === true ||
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
    productType === 'virtual' ||
    productType === 'egift' ||
    productType === 'e-gift'
  ) {
    return true;
  }

  const metaData = Array.isArray(li.meta_data) ? li.meta_data : [];
  if (
    hasMetaFlag(
      metaData,
      /^(_?ywgc|_?pw_gift_card|_?gift_card|_?is_gift_card|_?voucher|_?virtual|_?downloadable)/i
    ) ||
    hasMetaFlag(metaData, /^(_?is_gift|gift_product|exclude_courier|is_digital_gift)$/i, true)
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
    /\b(gift\s*card|e-?gift(\s*card)?|gift\s*voucher|digital\s*voucher|store\s*credit|voucher\s*code|free\s*gift\s*promo)\b/i.test(
      nameLower
    ) ||
    /^(gc-|egift|e-gift|giftcard|voucher)/i.test(skuLower)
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
 * Delivery-Method-Based + Authoritative WooCommerce Status Evaluator:
 * - Verifies authoritative order state from WooCommerce REST when configured (especially for
 *   pending/on-hold webhooks or missing paid proof so delayed gateway callbacks or out-of-order
 *   webhooks are never missed).
 * - Payment method NEVER decides whether a courier waybill is created (COD, Mintpay, Payzy,
 *   OnePay, PayHere, Card, etc. all supported when order is in 'processing' or 'completed' and not refunded).
 * - Selected WooCommerce shipping method decides COURIER_DELIVERY vs STORE_PICKUP vs MANUAL_REVIEW.
 * - Mixed Physical + eGift orders remain eligible for courier delivery of physical items ONLY.
 */
export async function evaluateWooOrderCourierEligibility(params: {
  rawOrderObj: any;
  catalog?: Product[];
  apiConfig?: Partial<ApiIntegrationConfig> | null;
  existingOrderDoc?: any;
  allowManualReviewOverride?: boolean;
  wooRestBaseOverride?: string;
  skipWooRestCheck?: boolean;
  forceWooRestCheck?: boolean;
  webhookSignatureVerified?: boolean;
}): Promise<WooEligibilityResult> {
  const {
    rawOrderObj,
    catalog = [],
    apiConfig,
    existingOrderDoc,
    allowManualReviewOverride = false,
    wooRestBaseOverride,
    skipWooRestCheck = false,
    forceWooRestCheck = false,
    webhookSignatureVerified,
  } = params;

  let effectiveRawOrderObj = rawOrderObj;
  let verifiedViaWooRest = false;
  let wooRestError: string | undefined;

  const initialTruth = determineWooPaymentTruth(effectiveRawOrderObj);
  const missingShippingLines =
    !Array.isArray(rawOrderObj?.shipping_lines) || rawOrderObj.shipping_lines.length === 0;
  const missingStatusField = !rawOrderObj?.status;

  // Check authoritative WooCommerce REST state when:
  // 1) Caller explicitly requests a fresh REST check (e.g. Recheck / Rebooking / payment action webhook)
  // 2) Webhook signature was not cryptographically verified
  // 3) Payload is minimal/incomplete (missing status or shipping_lines)
  // 4) Order arrives as pending/on-hold (payment may have completed via callback or out-of-order)
  // 5) Order is prepaid 'processing' without explicit paid proof in the webhook payload
  const shouldQueryWooRest =
    !skipWooRestCheck &&
    Boolean(rawOrderObj?.id) &&
    (forceWooRestCheck ||
      webhookSignatureVerified === false ||
      missingStatusField ||
      missingShippingLines ||
      initialTruth.wcStatus === 'pending' ||
      initialTruth.wcStatus === 'on-hold' ||
      (initialTruth.wcStatus === 'processing' && !initialTruth.isCod && !initialTruth.hasPayloadPaidProof));

  if (shouldQueryWooRest) {
    const remoteRes = await fetchAuthoritativeWooOrder({
      wcOrderId: rawOrderObj.id,
      apiConfig,
      overrideBaseUrl: wooRestBaseOverride,
    });
    if (remoteRes.checked && remoteRes.order) {
      verifiedViaWooRest = true;
      effectiveRawOrderObj = mergeAuthoritativeWooOrder(remoteRes.order, rawOrderObj);
    } else if (remoteRes.error) {
      wooRestError = remoteRes.error;
    }
  }

  const paymentTruth = determineWooPaymentTruth(effectiveRawOrderObj);
  const grossTotal = parseFloat(effectiveRawOrderObj?.total || '0') || 0;

  const delivery = classifyWooDeliveryMethod(effectiveRawOrderObj, apiConfig);
  const codInfo = calculateCourierCodAmount({
    rawOrderObj: effectiveRawOrderObj,
    grossTotal,
    existingAdvancePaid: existingOrderDoc?.advancePaid,
    existingBalanceDue: existingOrderDoc?.balanceDue,
  });

  // Compute physical vs digital/eGift items and physical-only parcel weight
  const lineItems: any[] = Array.isArray(effectiveRawOrderObj?.line_items)
    ? effectiveRawOrderObj.line_items
    : [];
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

  // 1. Order Status / Payment Gate:
  // Import & synchronize ALL statuses cleanly into OMS, but ONLY allow courier booking when
  // status is 'processing' or 'completed' and payment is verified / valid COD (and not refunded).
  if (!paymentTruth.shouldBookCourier) {
    const isTerminalStatus =
      paymentTruth.isFullyRefunded ||
      paymentTruth.wcStatus === 'cancelled' ||
      paymentTruth.wcStatus === 'failed';

    return {
      eligible: false,
      courierStatus: isTerminalStatus ? 'COURIER_NOT_REQUIRED' : 'PENDING_PAYMENT',
      decision: 'UNPAID_SKIPPED',
      deliveryClassification: delivery.classification,
      skipCategory: isTerminalStatus ? 'CANCELLED_OR_REFUNDED' : 'UNPAID_OR_PENDING_PAYMENT',
      reason: paymentTruth.reason,
      shouldImportOrder: true,
      isPaid: paymentTruth.isPaid,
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
      wooRestError,
      paymentTruth,
      effectiveRawOrderObj,
    };
  }

  // 2. Store Pickup / Local Pickup Exclusion -> COURIER_NOT_REQUIRED
  if (delivery.classification === 'STORE_PICKUP') {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      decision: 'STORE_PICKUP',
      deliveryClassification: delivery.classification,
      skipCategory: 'STORE_PICKUP',
      reason: delivery.reason,
      shouldImportOrder: true,
      isPaid: paymentTruth.isPaid,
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
      wooRestError,
      paymentTruth,
      effectiveRawOrderObj,
    };
  }

  // 3. Pure Non-Physical / eGift-Only Exclusion -> COURIER_NOT_REQUIRED
  // NOTE: Mixed physical + eGift orders (physicalItemsCount > 0 && giftItemsCount > 0) DO NOT hit this branch!
  if (
    effectiveRawOrderObj?.needs_shipping === false ||
    (lineItems.length > 0 && physicalItemsCount === 0 && giftItemsCount > 0)
  ) {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      decision: 'NON_PHYSICAL_GIFT',
      deliveryClassification: delivery.classification,
      skipCategory: 'GIFT_PRODUCT',
      reason: 'Gift Card / Digital Order Only – Courier Not Required',
      shouldImportOrder: true,
      isPaid: paymentTruth.isPaid,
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
      wooRestError,
      paymentTruth,
      effectiveRawOrderObj,
    };
  }

  // 4. Unknown Shipping Method Gate -> MANUAL_REVIEW (unless explicitly approved by admin)
  if (delivery.classification === 'UNKNOWN_MANUAL_REVIEW' && !allowManualReviewOverride) {
    return {
      eligible: false,
      courierStatus: 'MANUAL_REVIEW',
      decision: 'MANUAL_REVIEW',
      deliveryClassification: delivery.classification,
      skipCategory: 'UNKNOWN_SHIPPING_METHOD',
      reason: delivery.reason,
      shouldImportOrder: true,
      isPaid: paymentTruth.isPaid,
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
      wooRestError,
      paymentTruth,
      effectiveRawOrderObj,
    };
  }

  // 5. Required Delivery Details Gate
  const billing = effectiveRawOrderObj?.billing || {};
  const shipping = effectiveRawOrderObj?.shipping || {};
  const recipientName = `${shipping.first_name || billing.first_name || ''} ${
    shipping.last_name || billing.last_name || ''
  }`.trim();
  const recipientPhone = String(
    billing.phone || shipping.phone || effectiveRawOrderObj?.customer_phone || ''
  ).replace(/[^0-9]/g, '');
  const deliveryAddr = String(
    shipping.address_1 || billing.address_1 || effectiveRawOrderObj?.shipping_address || ''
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
      isPaid: paymentTruth.isPaid,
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
      wooRestError,
      paymentTruth,
      effectiveRawOrderObj,
    };
  }

  const mixedNotice =
    giftItemsCount > 0 && physicalItemsCount > 0
      ? ` (Mixed order: shipping ${physicalItemsCount} physical item(s); ${giftItemsCount} digital/eGift item(s) excluded from parcel)`
      : '';

  return {
    eligible: true,
    courierStatus: 'ELIGIBLE',
    decision: 'COURIER_DELIVERY',
    deliveryClassification: delivery.classification,
    reason:
      (allowManualReviewOverride
        ? `Manual admin approval for courier booking (${delivery.shippingMethodTitle || delivery.shippingMethodId})`
        : delivery.reason) + mixedNotice,
    shouldImportOrder: true,
    isPaid: paymentTruth.isPaid,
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
    wooRestError,
    paymentTruth,
    effectiveRawOrderObj,
  };
}

export { isCodPaymentMethod };
