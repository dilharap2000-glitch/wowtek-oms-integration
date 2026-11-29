import { ApiIntegrationConfig, Product } from '@/types';

export type EligibilitySkipCategory =
  | 'ORDER_STATUS_NOT_PROCESSING'
  | 'UNPAID_OR_PENDING_PAYMENT'
  | 'STORE_PICKUP'
  | 'GIFT_PRODUCT'
  | 'INVALID_SHIPPING_DETAILS';

export interface WooEligibilityResult {
  eligible: boolean;
  courierStatus: 'ELIGIBLE' | 'COURIER_NOT_REQUIRED' | 'FAILED';
  skipCategory?: EligibilitySkipCategory;
  reason?: string;
  shouldImportOrder: boolean;
  isPaid: boolean;
  isCod: boolean;
  codAmount: number;
  weightKg: number;
  physicalItemsCount: number;
  giftItemsCount: number;
  shippingMethod: string;
  shippingMethodTitle: string;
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

function getMetaNumeric(metaList: any[], keys: string[]): number | null {
  if (!Array.isArray(metaList)) return null;
  for (const m of metaList) {
    const k = String(m?.key || '').trim().toLowerCase();
    if (keys.includes(k)) {
      const n = Number(m?.value);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * Classifies whether a WooCommerce line item is strictly non-physical / Gift Card / Digital Voucher.
 * Intentionally avoids false positives on physical hardware whose title includes "gift"
 * (e.g., "Gaming Mouse Gift Box Edition") unless virtual, downloadable, or explicitly a gift-card/voucher.
 */
export function isGiftOrNonPhysicalItem(li: any, matchedCatalogProduct?: Product | null): boolean {
  if (!li || typeof li !== 'object') return false;

  if (li.virtual === true || li.downloadable === true || li.requires_shipping === false || li.needs_shipping === false) {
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
  // Explicit gift card / voucher / e-gift titles or gift-card SKU prefixes ONLY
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
 * Checks if WooCommerce order selected Store Pickup / Local Pickup.
 */
export function isStorePickupOrder(rawOrderObj: any): {
  isPickup: boolean;
  shippingMethod: string;
  shippingMethodTitle: string;
} {
  const shippingLines = Array.isArray(rawOrderObj?.shipping_lines) ? rawOrderObj.shipping_lines : [];
  const firstLine = shippingLines[0] || {};
  const shippingMethod = String(
    firstLine.method_id || rawOrderObj?.shipping_method || ''
  )
    .toLowerCase()
    .trim();
  const shippingMethodTitle = String(
    firstLine.method_title || rawOrderObj?.shipping_method_title || ''
  ).trim();
  const combined = `${shippingMethod} ${shippingMethodTitle}`.toLowerCase();

  const pickupKeywords = [
    'local_pickup',
    'store_pickup',
    'self_pickup',
    'pickup_location',
    'pickup in store',
    'store pickup',
    'collect from store',
    'warehouse pickup',
    'in-store pickup',
  ];

  const isPickupByLines = shippingLines.some((sl: any) => {
    const mid = String(sl?.method_id || '').toLowerCase();
    const mtitle = String(sl?.method_title || '').toLowerCase();
    return (
      mid.includes('local_pickup') ||
      mid.includes('pickup') ||
      pickupKeywords.some((kw) => mtitle.includes(kw))
    );
  });

  const isPickupByTopLevel =
    pickupKeywords.some((kw) => combined.includes(kw)) ||
    hasMetaFlag(rawOrderObj?.meta_data || [], /(_local_pickup|store_pickup|pickup_location)/i, true);

  return {
    isPickup: isPickupByLines || isPickupByTopLevel,
    shippingMethod: shippingMethod || 'flat_rate',
    shippingMethodTitle: shippingMethodTitle || (isPickupByLines ? 'Local Pickup' : 'Courier Delivery'),
  };
}

/**
 * Optional server-side verification against WooCommerce REST API when webhook payload
 * does not explicitly supply payment completion evidence on online gateways.
 */
async function verifyOrderPaymentViaWooRest(
  wcOrderId: string | number,
  apiConfig?: Partial<ApiIntegrationConfig> | null
): Promise<{ checked: boolean; isProcessing?: boolean; isPaid?: boolean; error?: string }> {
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
    const remotePaid = Boolean(
      remoteOrder?.date_paid ||
        remoteOrder?.date_paid_gmt ||
        remoteOrder?.set_paid === true ||
        remoteOrder?.transaction_id ||
        remoteOrder?.needs_payment === false
    );
    return {
      checked: true,
      isProcessing: remoteStatus === 'processing',
      isPaid: remotePaid,
    };
  } catch (err: any) {
    return { checked: false, error: err?.message };
  }
}

export async function evaluateWooOrderCourierEligibility(params: {
  rawOrderObj: any;
  catalog?: Product[];
  apiConfig?: Partial<ApiIntegrationConfig> | null;
}): Promise<WooEligibilityResult> {
  const { rawOrderObj, catalog = [], apiConfig } = params;

  const wcStatus = String(rawOrderObj?.status || '').toLowerCase().trim();
  const paymentMethod = String(
    rawOrderObj?.payment_method || rawOrderObj?.payment_method_title || ''
  )
    .toLowerCase()
    .trim();

  const isCod =
    paymentMethod === 'cod' ||
    paymentMethod.includes('cash on delivery') ||
    paymentMethod.includes('cash_on_delivery') ||
    paymentMethod === 'cash_cod';

  const grossTotal = parseFloat(rawOrderObj?.total || 0) || 0;
  const metaList = Array.isArray(rawOrderObj?.meta_data) ? rawOrderObj.meta_data : [];

  const pickupCheck = isStorePickupOrder(rawOrderObj);

  // 1. Order Status Gate: ONLY 'processing' qualifies for automatic booking.
  // Pending, on-hold, failed, cancelled, refunded, or completed orders are NOT auto-booked.
  if (wcStatus !== 'processing') {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      skipCategory: 'ORDER_STATUS_NOT_PROCESSING',
      reason:
        wcStatus === 'pending' || wcStatus === 'on-hold' || wcStatus === 'failed'
          ? `Order status '${wcStatus || 'pending'}' is unpaid/not confirmed for shipping.`
          : `Order status '${wcStatus || 'unknown'}' does not trigger automatic waybill booking (requires 'processing').`,
      shouldImportOrder: false,
      isPaid: false,
      isCod,
      codAmount: 0,
      weightKg: 1.0,
      physicalItemsCount: 0,
      giftItemsCount: 0,
      shippingMethod: pickupCheck.shippingMethod,
      shippingMethodTitle: pickupCheck.shippingMethodTitle,
    };
  }

  // 2. Payment Verification Gate (server-side verified, no frontend trust)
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
      skipCategory: 'UNPAID_OR_PENDING_PAYMENT',
      reason: `Payment not completed (${explicitPaymentStatus || 'needs_payment=true'}). Courier booking skipped.`,
      shouldImportOrder: false,
      isPaid: false,
      isCod,
      codAmount: 0,
      weightKg: 1.0,
      physicalItemsCount: 0,
      giftItemsCount: 0,
      shippingMethod: pickupCheck.shippingMethod,
      shippingMethodTitle: pickupCheck.shippingMethodTitle,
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
  if (!isCod && !hasPayloadPaidProof && rawOrderObj?.id) {
    const remoteCheck = await verifyOrderPaymentViaWooRest(rawOrderObj.id, apiConfig);
    if (remoteCheck.checked) {
      verifiedViaWooRest = true;
      if (!remoteCheck.isProcessing || !remoteCheck.isPaid) {
        return {
          eligible: false,
          courierStatus: 'COURIER_NOT_REQUIRED',
          skipCategory: 'UNPAID_OR_PENDING_PAYMENT',
          reason:
            'WooCommerce REST verification indicates payment is not completed yet.',
          shouldImportOrder: false,
          isPaid: false,
          isCod,
          codAmount: 0,
          weightKg: 1.0,
          physicalItemsCount: 0,
          giftItemsCount: 0,
          shippingMethod: pickupCheck.shippingMethod,
          shippingMethodTitle: pickupCheck.shippingMethodTitle,
          verifiedViaWooRest: true,
        };
      }
    }
  }

  // Order is confirmed `processing` & payment eligible (either paid online gateway or COD confirmed processing)
  const isPaid = !isCod ? true : Boolean(hasPayloadPaidProof);

  // Calculate COD amount: 0 for fully prepaid gateways; full payable (or remaining balance) for COD
  const advancePaid =
    getMetaNumeric(metaList, ['advance_paid', '_advance_paid', 'paid_amount']) ?? 0;
  const balanceMeta = getMetaNumeric(metaList, ['balance_due', '_balance_due', 'cod_amount']);
  const codAmount = isCod
    ? Math.max(0, Math.round(balanceMeta !== null ? balanceMeta : grossTotal - advancePaid))
    : 0;

  // Compute physical vs gift/non-physical items and total weight
  const lineItems: any[] = Array.isArray(rawOrderObj?.line_items) ? rawOrderObj.line_items : [];
  let giftItemsCount = 0;
  let physicalItemsCount = 0;
  let totalWeightKg = 0;

  for (const li of lineItems) {
    const sku = String(li?.sku || '').trim();
    const matchedProd = catalog.find(
      (p) => (sku && p.sku.toLowerCase() === sku.toLowerCase()) || p.name.toLowerCase() === String(li?.name || '').toLowerCase()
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

  // 3. Store Pickup Exclusion -> COURIER_NOT_REQUIRED (import order cleanly, skip Trans Express)
  if (pickupCheck.isPickup) {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      skipCategory: 'STORE_PICKUP',
      reason: 'Store Pickup – Courier Not Required',
      shouldImportOrder: true,
      isPaid,
      isCod,
      codAmount,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: pickupCheck.shippingMethod,
      shippingMethodTitle: pickupCheck.shippingMethodTitle,
      verifiedViaWooRest,
    };
  }

  // 4. Gift / Digital / Non-Physical Exclusion -> COURIER_NOT_REQUIRED (import order cleanly, skip Trans Express)
  if (
    rawOrderObj?.needs_shipping === false ||
    (lineItems.length > 0 && physicalItemsCount === 0 && giftItemsCount > 0)
  ) {
    return {
      eligible: false,
      courierStatus: 'COURIER_NOT_REQUIRED',
      skipCategory: 'GIFT_PRODUCT',
      reason: 'Gift Product – Courier Not Required',
      shouldImportOrder: true,
      isPaid,
      isCod,
      codAmount,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: pickupCheck.shippingMethod,
      shippingMethodTitle: pickupCheck.shippingMethodTitle,
      verifiedViaWooRest,
    };
  }

  // 5. Required Delivery Details Gate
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
      skipCategory: 'INVALID_SHIPPING_DETAILS',
      reason: `Missing valid recipient delivery details (${
        !recipientName ? 'name' : recipientPhone.length < 9 ? 'phone' : 'address'
      }).`,
      shouldImportOrder: true,
      isPaid,
      isCod,
      codAmount,
      weightKg: finalWeightKg,
      physicalItemsCount,
      giftItemsCount,
      shippingMethod: pickupCheck.shippingMethod,
      shippingMethodTitle: pickupCheck.shippingMethodTitle,
      verifiedViaWooRest,
    };
  }

  return {
    eligible: true,
    courierStatus: 'ELIGIBLE',
    shouldImportOrder: true,
    isPaid,
    isCod,
    codAmount,
    weightKg: finalWeightKg,
    physicalItemsCount,
    giftItemsCount,
    shippingMethod: pickupCheck.shippingMethod,
    shippingMethodTitle: pickupCheck.shippingMethodTitle,
    verifiedViaWooRest,
  };
}
