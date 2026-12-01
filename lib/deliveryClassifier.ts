import { ApiIntegrationConfig } from '@/types';

export type DeliveryClassification =
  | 'COURIER_DELIVERY'
  | 'STORE_PICKUP'
  | 'UNKNOWN_MANUAL_REVIEW';

export interface WooShippingLineSnapshot {
  methodId: string;
  instanceId: string;
  methodKey: string;
  methodTitle: string;
}

export interface DeliveryClassificationResult {
  classification: DeliveryClassification;
  shippingMethodId: string;
  shippingInstanceId: string;
  shippingMethodKey: string;
  shippingMethodTitle: string;
  rawShippingLines: WooShippingLineSnapshot[];
  matchedRule: string;
  reason: string;
}

export const DEFAULT_COURIER_SHIPPING_METHOD_IDS: string[] = [
  'flat_rate',
  'free_shipping',
  'transexpress',
  'trans_express',
  'courier',
  'courier_delivery',
  'flexible_shipping',
];

export const DEFAULT_PICKUP_SHIPPING_METHOD_IDS: string[] = [
  'local_pickup',
  'store_pickup',
  'self_pickup',
  'pickup_location',
  'wc_pickup_store',
];

const PICKUP_TITLE_FALLBACK_KEYWORDS = [
  'local pickup',
  'store pickup',
  'in-store pickup',
  'in store pickup',
  'collect from store',
  'self pickup',
  'warehouse pickup',
  'pickup in store',
];

function normalizeIdToken(val: unknown): string {
  return String(val || '')
    .trim()
    .toLowerCase();
}

export function parseConfiguredMethodIdList(
  rawList: unknown,
  fallbackDefaults: string[]
): string[] {
  if (Array.isArray(rawList)) {
    const cleaned = rawList
      .map((item) => normalizeIdToken(item))
      .filter(Boolean);
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : [...fallbackDefaults];
  }
  if (typeof rawList === 'string' && rawList.trim().length > 0) {
    const cleaned = rawList
      .split(/[\n,;]+/)
      .map((item) => normalizeIdToken(item))
      .filter(Boolean);
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : [...fallbackDefaults];
  }
  return [...fallbackDefaults];
}

function hasPickupMetaFlag(metaList: unknown): boolean {
  if (!Array.isArray(metaList)) return false;
  for (const m of metaList) {
    const k = normalizeIdToken(m?.key);
    if (!/(_local_pickup|store_pickup|pickup_location|is_store_pickup)/i.test(k)) {
      continue;
    }
    const v = normalizeIdToken(m?.value);
    if (v === '1' || v === 'true' || v === 'yes' || v === 'y') {
      return true;
    }
  }
  return false;
}

function extractWooShippingLines(rawOrderObj: any): WooShippingLineSnapshot[] {
  const lines = Array.isArray(rawOrderObj?.shipping_lines) ? rawOrderObj.shipping_lines : [];
  const snapshots: WooShippingLineSnapshot[] = [];

  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const rawMethodId = normalizeIdToken(line.method_id || line.shipping_method || '');
    const rawInstanceId = normalizeIdToken(line.instance_id ?? '');

    // WooCommerce sometimes embeds instance ID into method_id like "flat_rate:3"
    let baseMethodId = rawMethodId;
    let instanceId = rawInstanceId;
    if (rawMethodId.includes(':')) {
      const [prefix, suffix] = rawMethodId.split(':');
      baseMethodId = normalizeIdToken(prefix);
      if (!instanceId && suffix) {
        instanceId = normalizeIdToken(suffix);
      }
    }

    const methodKey = instanceId && baseMethodId ? `${baseMethodId}:${instanceId}` : baseMethodId;
    const methodTitle = String(line.method_title || line.title || line.name || '').trim();

    if (baseMethodId || methodTitle || instanceId) {
      snapshots.push({
        methodId: baseMethodId,
        instanceId,
        methodKey,
        methodTitle,
      });
    }
  }

  // Top-level fallback fields when shipping_lines is empty
  if (snapshots.length === 0) {
    const topMethodIdRaw = normalizeIdToken(
      rawOrderObj?.shipping_method || rawOrderObj?.shippingMethod || ''
    );
    const topInstanceIdRaw = normalizeIdToken(
      rawOrderObj?.shipping_instance_id || rawOrderObj?.shippingInstanceId || ''
    );
    const topTitle = String(
      rawOrderObj?.shipping_method_title || rawOrderObj?.shippingMethodTitle || ''
    ).trim();

    let baseMethodId = topMethodIdRaw;
    let instanceId = topInstanceIdRaw;
    if (topMethodIdRaw.includes(':')) {
      const [prefix, suffix] = topMethodIdRaw.split(':');
      baseMethodId = normalizeIdToken(prefix);
      if (!instanceId && suffix) {
        instanceId = normalizeIdToken(suffix);
      }
    }
    const methodKey = instanceId && baseMethodId ? `${baseMethodId}:${instanceId}` : baseMethodId;

    if (baseMethodId || topTitle || instanceId) {
      snapshots.push({
        methodId: baseMethodId,
        instanceId,
        methodKey,
        methodTitle: topTitle,
      });
    }
  }

  return snapshots;
}

function matchesMethodEntry(
  line: WooShippingLineSnapshot,
  configuredSet: Set<string>,
  exactCompositeOnly: boolean
): boolean {
  if (exactCompositeOnly) {
    return Boolean(line.methodKey && line.methodKey.includes(':') && configuredSet.has(line.methodKey));
  }
  if (line.methodKey && configuredSet.has(line.methodKey)) return true;
  if (line.methodId && configuredSet.has(line.methodId)) return true;
  return false;
}

/**
 * Centralized WooCommerce Delivery Method Classifier.
 *
 * Precedence:
 * 1. Exact configured `method_id:instance_id` match (Pickup, then Courier).
 * 2. Configured `method_id` match (Pickup, then Courier).
 * 3. Explicit pickup metadata flags (only when no courier method ID was matched).
 * 4. Title-based pickup fallback ONLY when no stable method_id is available.
 * 5. Unknown/missing shipping method -> UNKNOWN_MANUAL_REVIEW (never auto-book).
 */
export function classifyWooDeliveryMethod(
  rawOrderObj: any,
  apiConfig?: Partial<ApiIntegrationConfig> | null
): DeliveryClassificationResult {
  const courierIds = parseConfiguredMethodIdList(
    apiConfig?.wooCourierShippingMethodIds ?? process.env.WOO_COURIER_SHIPPING_METHOD_IDS,
    DEFAULT_COURIER_SHIPPING_METHOD_IDS
  );
  const pickupIds = parseConfiguredMethodIdList(
    apiConfig?.wooPickupShippingMethodIds ?? process.env.WOO_PICKUP_SHIPPING_METHOD_IDS,
    DEFAULT_PICKUP_SHIPPING_METHOD_IDS
  );

  const courierSet = new Set(courierIds);
  const pickupSet = new Set(pickupIds);

  const rawShippingLines = extractWooShippingLines(rawOrderObj);
  const primary = rawShippingLines[0] || {
    methodId: '',
    instanceId: '',
    methodKey: '',
    methodTitle: '',
  };

  // 1. Exact composite method_id:instance_id matches first (allows overriding a specific instance)
  const pickupComposite = rawShippingLines.find((l) => matchesMethodEntry(l, pickupSet, true));
  if (pickupComposite) {
    return {
      classification: 'STORE_PICKUP',
      shippingMethodId: pickupComposite.methodId,
      shippingInstanceId: pickupComposite.instanceId,
      shippingMethodKey: pickupComposite.methodKey,
      shippingMethodTitle: pickupComposite.methodTitle || 'Store Pickup',
      rawShippingLines,
      matchedRule: `configured_pickup_instance:${pickupComposite.methodKey}`,
      reason: `Store Pickup matched by shipping method instance '${pickupComposite.methodKey}' (${pickupComposite.methodTitle || 'In-Store Collection'}) – Courier Not Required`,
    };
  }

  const courierComposite = rawShippingLines.find((l) => matchesMethodEntry(l, courierSet, true));
  if (courierComposite) {
    return {
      classification: 'COURIER_DELIVERY',
      shippingMethodId: courierComposite.methodId,
      shippingInstanceId: courierComposite.instanceId,
      shippingMethodKey: courierComposite.methodKey,
      shippingMethodTitle: courierComposite.methodTitle || 'Courier Delivery',
      rawShippingLines,
      matchedRule: `configured_courier_instance:${courierComposite.methodKey}`,
      reason: `Courier Delivery matched by shipping method instance '${courierComposite.methodKey}' (${courierComposite.methodTitle || 'Trans Express'})`,
    };
  }

  // 2. Stable method_id matches (do not rely solely on displayed title when method_id exists)
  const pickupById = rawShippingLines.find((l) => matchesMethodEntry(l, pickupSet, false));
  if (pickupById) {
    return {
      classification: 'STORE_PICKUP',
      shippingMethodId: pickupById.methodId,
      shippingInstanceId: pickupById.instanceId,
      shippingMethodKey: pickupById.methodKey,
      shippingMethodTitle: pickupById.methodTitle || 'Store Pickup',
      rawShippingLines,
      matchedRule: `configured_pickup_method:${pickupById.methodId}`,
      reason: `Store Pickup matched by shipping method ID '${pickupById.methodId}' (${pickupById.methodTitle || 'Local Pickup'}) – Courier Not Required`,
    };
  }

  const courierById = rawShippingLines.find((l) => matchesMethodEntry(l, courierSet, false));
  if (courierById) {
    return {
      classification: 'COURIER_DELIVERY',
      shippingMethodId: courierById.methodId,
      shippingInstanceId: courierById.instanceId,
      shippingMethodKey: courierById.methodKey,
      shippingMethodTitle: courierById.methodTitle || 'Courier Delivery',
      rawShippingLines,
      matchedRule: `configured_courier_method:${courierById.methodId}`,
      reason: `Courier Delivery matched by shipping method ID '${courierById.methodId}' (${courierById.methodTitle || 'Trans Express'})`,
    };
  }

  // 3. Explicit pickup metadata flags when method_id wasn't configured as courier
  if (hasPickupMetaFlag(rawOrderObj?.meta_data)) {
    return {
      classification: 'STORE_PICKUP',
      shippingMethodId: primary.methodId || 'store_pickup',
      shippingInstanceId: primary.instanceId,
      shippingMethodKey: primary.methodKey || primary.methodId || 'store_pickup',
      shippingMethodTitle: primary.methodTitle || 'Store Pickup',
      rawShippingLines,
      matchedRule: 'pickup_meta_flag',
      reason: 'Store Pickup matched by order metadata flag – Courier Not Required',
    };
  }

  // 4. Only if NO stable method_id exists at all, allow clear pickup title fallback
  if (!primary.methodId && primary.methodTitle) {
    const titleLower = primary.methodTitle.toLowerCase();
    if (PICKUP_TITLE_FALLBACK_KEYWORDS.some((kw) => titleLower.includes(kw))) {
      return {
        classification: 'STORE_PICKUP',
        shippingMethodId: 'local_pickup',
        shippingInstanceId: primary.instanceId,
        shippingMethodKey: 'local_pickup',
        shippingMethodTitle: primary.methodTitle,
        rawShippingLines,
        matchedRule: 'title_fallback_pickup',
        reason: `Store Pickup matched by title fallback '${primary.methodTitle}' – Courier Not Required`,
      };
    }
  }

  // 5. Unknown or missing shipping method -> Manual review (never auto-book Trans Express)
  const displayDesc = primary.methodKey
    ? `'${primary.methodKey}' (${primary.methodTitle || 'No title'})`
    : primary.methodTitle
    ? `'${primary.methodTitle}' (missing method_id)`
    : '(no shipping method specified)';

  return {
    classification: 'UNKNOWN_MANUAL_REVIEW',
    shippingMethodId: primary.methodId || 'unknown',
    shippingInstanceId: primary.instanceId,
    shippingMethodKey: primary.methodKey || primary.methodId || 'unknown',
    shippingMethodTitle: primary.methodTitle || 'Unknown Shipping Method',
    rawShippingLines,
    matchedRule: 'unknown_shipping_method',
    reason: `Unknown shipping method ${displayDesc} is not mapped to Courier Delivery or Store Pickup — marked for manual review.`,
  };
}

/**
 * Normalizes a WooCommerce payment gateway ID / title across common Sri Lankan plugin variants:
 * Payzy, Mintpay, Koko, OnePay, PayHere, CeyPay, COD, Bank Transfer, and Card/Online.
 */
export function normalizeWooPaymentGateway(
  rawOrderObj: any,
  isCodOverride?: boolean
): {
  paymentGateway: string;
  paymentGatewayName: string;
  gatewayFeePercent: number;
  isKnownPrepaidGateway: boolean;
} {
  const methodId = normalizeIdToken(
    rawOrderObj?.payment_method || rawOrderObj?.paymentGateway || ''
  );
  const methodTitle = String(
    rawOrderObj?.payment_method_title || rawOrderObj?.paymentGatewayName || ''
  ).trim();
  const combined = `${methodId} ${methodTitle.toLowerCase()}`;

  if (
    isCodOverride === true ||
    (isCodOverride === undefined && isCodPaymentMethod(rawOrderObj))
  ) {
    return {
      paymentGateway: 'cash_cod',
      paymentGatewayName: 'Cash on Delivery (COD)',
      gatewayFeePercent: 0.0,
      isKnownPrepaidGateway: false,
    };
  }

  if (combined.includes('payzy')) {
    return {
      paymentGateway: 'payzy',
      paymentGatewayName: 'Payzy BNPL',
      gatewayFeePercent: 12.0,
      isKnownPrepaidGateway: true,
    };
  }
  if (combined.includes('mintpay')) {
    return {
      paymentGateway: 'mintpay',
      paymentGatewayName: 'Mintpay (Pay in 3)',
      gatewayFeePercent: 12.0,
      isKnownPrepaidGateway: true,
    };
  }
  if (combined.includes('koko')) {
    return {
      paymentGateway: 'koko',
      paymentGatewayName: 'Koko Pay (3x Installments)',
      gatewayFeePercent: 12.0,
      isKnownPrepaidGateway: true,
    };
  }
  if (combined.includes('onepay')) {
    return {
      paymentGateway: 'onepay',
      paymentGatewayName: 'OnePay Sri Lanka',
      gatewayFeePercent: 3.0,
      isKnownPrepaidGateway: true,
    };
  }
  if (combined.includes('payhere')) {
    return {
      paymentGateway: 'payhere',
      paymentGatewayName: 'PayHere Online Gateway',
      gatewayFeePercent: 3.0,
      isKnownPrepaidGateway: true,
    };
  }
  if (combined.includes('ceypay')) {
    return {
      paymentGateway: 'ceypay',
      paymentGatewayName: 'CeyPay LankaQR / Online',
      gatewayFeePercent: 3.0,
      isKnownPrepaidGateway: true,
    };
  }
  if (combined.includes('bacs') || combined.includes('bank_transfer') || combined.includes('bank transfer')) {
    return {
      paymentGateway: 'bank_transfer',
      paymentGatewayName: methodTitle || 'Direct Bank Transfer',
      gatewayFeePercent: 0.0,
      isKnownPrepaidGateway: true,
    };
  }

  return {
    paymentGateway: 'card_online',
    paymentGatewayName: methodTitle || 'Online Card Payment',
    gatewayFeePercent: 3.0,
    isKnownPrepaidGateway: Boolean(methodId),
  };
}

/**
 * Determines whether the WooCommerce payment gateway is Cash on Delivery (COD) vs Prepaid.
 * Payment method NEVER decides courier eligibility; it only determines COD collection amount.
 */
export function isCodPaymentMethod(rawOrderObj: any): boolean {
  const methodId = normalizeIdToken(rawOrderObj?.payment_method || rawOrderObj?.paymentGateway || '');
  const methodTitle = normalizeIdToken(
    rawOrderObj?.payment_method_title || rawOrderObj?.paymentGatewayName || ''
  );
  const combined = `${methodId} ${methodTitle}`;

  // Known prepaid / online / BNPL / QR gateways (including common plugin prefixes like wc_ceypay, koko_pay, etc.) -> strictly NOT COD
  const prepaidTokens = [
    'mintpay',
    'payzy',
    'onepay',
    'payhere',
    'koko',
    'ceypay',
    'card',
    'stripe',
    'bacs',
    'bank_transfer',
    'webxpay',
    'genie',
    'frimi',
  ];
  if (prepaidTokens.some((tok) => combined.includes(tok))) {
    return false;
  }

  if (
    methodId === 'cod' ||
    methodId === 'cash_cod' ||
    methodId === 'cash_on_delivery' ||
    methodTitle.includes('cash on delivery') ||
    methodTitle.includes('cash_on_delivery') ||
    methodTitle === 'cod'
  ) {
    return true;
  }

  return false;
}

function getNumericMeta(metaList: any[], keys: string[]): number | null {
  if (!Array.isArray(metaList)) return null;
  for (const m of metaList) {
    const k = normalizeIdToken(m?.key);
    if (keys.includes(k)) {
      const n = Number(m?.value);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * Calculates the exact COD amount to collect by Trans Express:
 * - Prepaid gateways (Mintpay, Payzy, OnePay, PayHere, Card, etc.): ALWAYS 0.
 * - COD orders: remaining outstanding balance (grossTotal - advancePaid, or explicit balance_due).
 */
export function calculateCourierCodAmount(params: {
  rawOrderObj: any;
  grossTotal: number;
  existingAdvancePaid?: number;
  existingBalanceDue?: number;
}): { isCod: boolean; codAmount: number; advancePaid: number; codReason: string } {
  const { rawOrderObj, grossTotal, existingAdvancePaid = 0, existingBalanceDue } = params;
  const isCod = isCodPaymentMethod(rawOrderObj);

  if (!isCod) {
    return {
      isCod: false,
      codAmount: 0,
      advancePaid: Math.max(0, Math.round(grossTotal)),
      codReason: `Prepaid gateway (${rawOrderObj?.payment_method || rawOrderObj?.payment_method_title || 'Online'}) — COD amount set to Rs. 0`,
    };
  }

  const metaList = Array.isArray(rawOrderObj?.meta_data) ? rawOrderObj.meta_data : [];
  const metaAdvance =
    getNumericMeta(metaList, [
      'advance_paid',
      '_advance_paid',
      'paid_amount',
      'deposit_paid',
      '_deposit_amount',
      'partial_payment',
    ]) ?? 0;

  const advancePaid = Math.max(0, Math.max(metaAdvance, Number(existingAdvancePaid) || 0));

  const explicitRemaining =
    getNumericMeta(metaList, [
      'balance_due',
      '_balance_due',
      'remaining_balance',
      '_remaining_balance',
      'cod_amount',
      '_cod_amount',
    ]) ?? (typeof existingBalanceDue === 'number' && existingBalanceDue >= 0 ? existingBalanceDue : null);

  const codAmount =
    explicitRemaining !== null
      ? Math.max(0, Math.round(explicitRemaining))
      : Math.max(0, Math.round(grossTotal - advancePaid));

  return {
    isCod: true,
    codAmount,
    advancePaid,
    codReason:
      advancePaid > 0
        ? `COD remaining balance: Rs. ${grossTotal} - Rs. ${advancePaid} advance = Rs. ${codAmount}`
        : `COD full payable amount: Rs. ${codAmount}`,
  };
}
