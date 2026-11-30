import { ApiIntegrationConfig, OrderStatus } from '@/types';
import { isCodPaymentMethod } from '@/lib/deliveryClassifier';

export const KNOWN_PLACEHOLDER_WC_URLS = new Set([
  'https://store.wowtek.lk',
  'http://store.wowtek.lk',
  'https://example.com',
]);

export const KNOWN_PLACEHOLDER_WC_KEYS = new Set([
  'ck_7f99148d9a20078b671a5c68dfb9101',
  'your_woocommerce_consumer_key',
  'placeholder',
]);

export interface WooRestCredentials {
  configured: boolean;
  wcUrl: string;
  wcKey: string;
  wcSecret: string;
  source: 'test_override' | 'env' | 'mongo' | 'none';
}

export interface WooPaymentTruth {
  wcStatus: string;
  isPaid: boolean;
  isCod: boolean;
  isFullyRefunded: boolean;
  refundedTotal: number;
  hasPayloadPaidProof: boolean;
  paymentStatusLabel: 'Paid' | 'COD' | 'Pending' | 'On-Hold' | 'Failed' | 'Cancelled' | 'Refunded';
  omsOrderStatus: OrderStatus;
  shouldBookCourier: boolean;
  datePaid: string | null;
  dateCompleted: string | null;
  transactionId?: string;
  reason: string;
}

function escapeRegExp(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

function validateSafeWooOrigin(rawUrl: string, allowDevLocalhost: boolean): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (isLocal && !allowDevLocalhost) {
      return '';
    }
    // Block cloud metadata & link-local SSRF vectors
    if (
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host.endsWith('.internal')
    ) {
      return '';
    }
    if (!isLocal && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

export function resolveWooRestCredentials(
  apiConfig?: Partial<ApiIntegrationConfig> | null,
  overrideBaseUrl?: string
): WooRestCredentials {
  const allowDevLocal = process.env.NODE_ENV !== 'production';

  if (allowDevLocal && overrideBaseUrl) {
    const validOverride = validateSafeWooOrigin(overrideBaseUrl, true);
    if (validOverride) {
      return {
        configured: true,
        wcUrl: validOverride,
        wcKey: (process.env.WC_CONSUMER_KEY || apiConfig?.woocommerceConsumerKey || 'ck_test').trim(),
        wcSecret: (process.env.WC_CONSUMER_SECRET || apiConfig?.woocommerceConsumerSecret || 'cs_test').trim(),
        source: 'test_override',
      };
    }
  }

  const envUrl = (process.env.WC_URL || '').trim().replace(/\/+$/, '');
  const envKey = (process.env.WC_CONSUMER_KEY || '').trim();
  const envSecret = (process.env.WC_CONSUMER_SECRET || '').trim();

  const mongoUrl = (apiConfig?.woocommerceUrl || '').trim().replace(/\/+$/, '');
  const mongoKey = (apiConfig?.woocommerceConsumerKey || '').trim();
  const mongoSecret = (apiConfig?.woocommerceConsumerSecret || '').trim();

  const isUsableSet = (u: string, k: string, s: string) =>
    Boolean(
      u &&
        k &&
        s &&
        !KNOWN_PLACEHOLDER_WC_URLS.has(u.toLowerCase()) &&
        !KNOWN_PLACEHOLDER_WC_KEYS.has(k.toLowerCase()) &&
        Boolean(validateSafeWooOrigin(u, allowDevLocal))
    );

  if (isUsableSet(envUrl, envKey, envSecret)) {
    return {
      configured: true,
      wcUrl: validateSafeWooOrigin(envUrl, allowDevLocal),
      wcKey: envKey,
      wcSecret: envSecret,
      source: 'env',
    };
  }

  if (isUsableSet(mongoUrl, mongoKey, mongoSecret)) {
    return {
      configured: true,
      wcUrl: validateSafeWooOrigin(mongoUrl, allowDevLocal),
      wcKey: mongoKey,
      wcSecret: mongoSecret,
      source: 'mongo',
    };
  }

  return {
    configured: false,
    wcUrl: '',
    wcKey: '',
    wcSecret: '',
    source: 'none',
  };
}

export async function fetchAuthoritativeWooOrder(params: {
  wcOrderId: string | number;
  apiConfig?: Partial<ApiIntegrationConfig> | null;
  overrideBaseUrl?: string;
}): Promise<{
  checked: boolean;
  configured: boolean;
  httpStatus?: number;
  order?: any;
  error?: string;
}> {
  const creds = resolveWooRestCredentials(params.apiConfig, params.overrideBaseUrl);
  if (!creds.configured) {
    return { checked: false, configured: false };
  }

  try {
    const url = new URL(
      `${creds.wcUrl}/wp-json/wc/v3/orders/${encodeURIComponent(String(params.wcOrderId).trim())}`
    );
    const auth = Buffer.from(`${creds.wcKey}:${creds.wcSecret}`).toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return {
        checked: false,
        configured: true,
        httpStatus: res.status,
        error: `WooCommerce REST HTTP ${res.status}`,
      };
    }

    const order = await res.json();
    return {
      checked: Boolean(order && typeof order === 'object'),
      configured: true,
      httpStatus: res.status,
      order,
    };
  } catch (err: any) {
    return {
      checked: false,
      configured: true,
      error: err?.message || 'WooCommerce REST connection error',
    };
  }
}

export async function fetchRecentWooOrders(params: {
  dateFrom?: string;
  dateTo?: string;
  statuses?: string[];
  perPage?: number;
  maxPages?: number;
  apiConfig?: Partial<ApiIntegrationConfig> | null;
  overrideBaseUrl?: string;
}): Promise<{
  configured: boolean;
  ok: boolean;
  orders: any[];
  error?: string;
}> {
  const creds = resolveWooRestCredentials(params.apiConfig, params.overrideBaseUrl);
  if (!creds.configured) {
    return {
      configured: false,
      ok: false,
      orders: [],
      error: 'WooCommerce REST API credentials are not configured (set WC_URL, WC_CONSUMER_KEY, WC_CONSUMER_SECRET or configure in Integrations).',
    };
  }

  const perPage = Math.min(100, Math.max(1, params.perPage || 50));
  const maxPages = Math.min(5, Math.max(1, params.maxPages || 2));
  const auth = Buffer.from(`${creds.wcKey}:${creds.wcSecret}`).toString('base64');
  const collected: any[] = [];

  try {
    for (let page = 1; page <= maxPages; page++) {
      const url = new URL(`${creds.wcUrl}/wp-json/wc/v3/orders`);
      url.searchParams.set('status', params.statuses?.length ? params.statuses.join(',') : 'any');
      url.searchParams.set('per_page', String(perPage));
      url.searchParams.set('page', String(page));
      url.searchParams.set('orderby', 'date');
      url.searchParams.set('order', 'desc');
      if (params.dateFrom) {
        const afterDate = new Date(params.dateFrom);
        if (!Number.isNaN(afterDate.getTime())) {
          url.searchParams.set('after', afterDate.toISOString());
        }
      }
      if (params.dateTo) {
        const beforeDate = new Date(params.dateTo);
        if (!Number.isNaN(beforeDate.getTime())) {
          beforeDate.setUTCHours(23, 59, 59, 999);
          url.searchParams.set('before', beforeDate.toISOString());
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      const res = await fetch(url.toString(), {
        headers: {
          Authorization: `Basic ${auth}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        return {
          configured: true,
          ok: collected.length > 0,
          orders: collected,
          error: `WooCommerce REST HTTP ${res.status}`,
        };
      }

      const batch = await res.json();
      if (!Array.isArray(batch) || batch.length === 0) {
        break;
      }
      collected.push(...batch);
      if (batch.length < perPage) {
        break;
      }
    }

    return {
      configured: true,
      ok: true,
      orders: collected,
    };
  } catch (err: any) {
    return {
      configured: true,
      ok: collected.length > 0,
      orders: collected,
      error: err?.message || 'WooCommerce REST poll failed',
    };
  }
}

export function determineWooPaymentTruth(rawOrderObj: any): WooPaymentTruth {
  const wcStatus = String(rawOrderObj?.status || '').toLowerCase().trim() || 'pending';
  const grossTotal = parseFloat(rawOrderObj?.total || '0') || 0;
  const metaList = Array.isArray(rawOrderObj?.meta_data) ? rawOrderObj.meta_data : [];
  const isCod = isCodPaymentMethod(rawOrderObj);

  const refundsArr = Array.isArray(rawOrderObj?.refunds) ? rawOrderObj.refunds : [];
  const sumRefunds = refundsArr.reduce((acc: number, r: any) => {
    const val = Math.abs(parseFloat(r?.total ?? r?.amount ?? '0') || 0);
    return acc + val;
  }, 0);
  const explicitRefundedTotal = Math.abs(parseFloat(rawOrderObj?.total_refunded || '0') || 0);
  const refundedTotal = Math.max(sumRefunds, explicitRefundedTotal);
  const isFullyRefunded =
    wcStatus === 'refunded' || (grossTotal > 0 && refundedTotal >= grossTotal - 0.01);

  const explicitPaymentStatus = String(
    rawOrderObj?.payment_status || rawOrderObj?.paymentStatus || ''
  )
    .toLowerCase()
    .trim();

  const datePaid = rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null;
  const dateCompleted = rawOrderObj?.date_completed || rawOrderObj?.date_completed_gmt || null;
  const transactionId = rawOrderObj?.transaction_id
    ? String(rawOrderObj.transaction_id).trim() || undefined
    : undefined;

  const hasPayloadPaidProof = Boolean(
    datePaid ||
      rawOrderObj?.set_paid === true ||
      rawOrderObj?.is_paid === true ||
      Boolean(transactionId) ||
      hasMetaFlag(metaList, /^(_paid_date|_date_paid|paid_at)$/i) ||
      rawOrderObj?.needs_payment === false ||
      explicitPaymentStatus === 'paid' ||
      explicitPaymentStatus === 'completed' ||
      (wcStatus === 'completed' && !isCod)
  );

  // Explicit cancelled / failed / refunded statuses
  if (isFullyRefunded) {
    return {
      wcStatus,
      isPaid: false,
      isCod,
      isFullyRefunded: true,
      refundedTotal: refundedTotal || grossTotal,
      hasPayloadPaidProof,
      paymentStatusLabel: 'Refunded',
      omsOrderStatus: 'Returned',
      shouldBookCourier: false,
      datePaid,
      dateCompleted,
      transactionId,
      reason: `Order refunded in WooCommerce (${wcStatus}). Courier booking disabled.`,
    };
  }

  if (wcStatus === 'cancelled') {
    return {
      wcStatus,
      isPaid: false,
      isCod,
      isFullyRefunded: false,
      refundedTotal,
      hasPayloadPaidProof: false,
      paymentStatusLabel: 'Cancelled',
      omsOrderStatus: 'Cancelled',
      shouldBookCourier: false,
      datePaid,
      dateCompleted,
      transactionId,
      reason: 'Order cancelled in WooCommerce. Courier booking disabled.',
    };
  }

  if (wcStatus === 'failed') {
    return {
      wcStatus,
      isPaid: false,
      isCod,
      isFullyRefunded: false,
      refundedTotal,
      hasPayloadPaidProof: false,
      paymentStatusLabel: 'Failed',
      omsOrderStatus: 'Cancelled',
      shouldBookCourier: false,
      datePaid,
      dateCompleted,
      transactionId,
      reason: 'WooCommerce payment failed. Courier booking disabled.',
    };
  }

  if (wcStatus === 'on-hold') {
    return {
      wcStatus,
      isPaid: false,
      isCod,
      isFullyRefunded: false,
      refundedTotal,
      hasPayloadPaidProof: false,
      paymentStatusLabel: 'On-Hold',
      omsOrderStatus: 'Pending',
      shouldBookCourier: false,
      datePaid,
      dateCompleted,
      transactionId,
      reason: 'Order status is on-hold (awaiting payment verification in WooCommerce).',
    };
  }

  if (wcStatus === 'pending') {
    return {
      wcStatus,
      isPaid: false,
      isCod,
      isFullyRefunded: false,
      refundedTotal,
      hasPayloadPaidProof: false,
      paymentStatusLabel: 'Pending',
      omsOrderStatus: 'Pending',
      shouldBookCourier: false,
      datePaid,
      dateCompleted,
      transactionId,
      reason: 'Order status is pending payment in WooCommerce.',
    };
  }

  // Processing or Completed statuses
  if (wcStatus === 'processing' || wcStatus === 'completed') {
    const explicitlyUnpaid =
      rawOrderObj?.needs_payment === true ||
      explicitPaymentStatus === 'unpaid' ||
      explicitPaymentStatus === 'pending' ||
      explicitPaymentStatus === 'failed';

    if (explicitlyUnpaid) {
      return {
        wcStatus,
        isPaid: false,
        isCod,
        isFullyRefunded: false,
        refundedTotal,
        hasPayloadPaidProof: false,
        paymentStatusLabel: 'Pending',
        omsOrderStatus: 'Pending',
        shouldBookCourier: false,
        datePaid,
        dateCompleted,
        transactionId,
        reason: `WooCommerce order reports '${explicitPaymentStatus || 'needs_payment=true'}' despite status '${wcStatus}'.`,
      };
    }

    const paidConfirmed = !isCod ? true : Boolean(hasPayloadPaidProof || wcStatus === 'completed');
    return {
      wcStatus,
      isPaid: paidConfirmed,
      isCod,
      isFullyRefunded: false,
      refundedTotal,
      hasPayloadPaidProof: paidConfirmed,
      paymentStatusLabel: isCod ? (paidConfirmed ? 'Paid' : 'COD') : 'Paid',
      omsOrderStatus: wcStatus === 'completed' ? 'Completed' : 'Processing',
      shouldBookCourier: true,
      datePaid: datePaid || (wcStatus === 'completed' ? dateCompleted : null),
      dateCompleted,
      transactionId,
      reason:
        wcStatus === 'completed'
          ? 'WooCommerce order status is completed & payment verified.'
          : isCod
          ? 'WooCommerce COD order confirmed in processing status.'
          : 'WooCommerce prepaid payment confirmed in processing status.',
    };
  }

  // Any other custom/unconfirmed WooCommerce status
  return {
    wcStatus,
    isPaid: hasPayloadPaidProof,
    isCod,
    isFullyRefunded: false,
    refundedTotal,
    hasPayloadPaidProof,
    paymentStatusLabel: hasPayloadPaidProof ? 'Paid' : 'Pending',
    omsOrderStatus: 'Pending',
    shouldBookCourier: false,
    datePaid,
    dateCompleted,
    transactionId,
    reason: `Order status '${wcStatus}' is not confirmed for shipping.`,
  };
}

/**
 * Extracts a previously issued Trans Express tracking number stored in legacy
 * response/error metadata (for example WT-WC-9803 where HTTP 200 returned
 * {"order":{"waybill_id":"BG714451"}}).
 */
export function extractUnparsedTransExpressTracking(orderDoc: any): string | null {
  if (!orderDoc || typeof orderDoc !== 'object') return null;

  const directCandidates = [
    orderDoc.waybillNumber,
    orderDoc.transExpressTrackingNumber,
    orderDoc.transExpressResponse?.data?.order?.waybill_id,
    orderDoc.transExpressResponse?.order?.waybill_id,
    orderDoc.transExpressResponse?.data?.waybill_id,
    orderDoc.transExpressResponse?.waybill_id,
    orderDoc.transExpressResponse?.tracking_number,
    orderDoc.transExpressResponse?.data?.tracking_number,
  ];

  for (const cand of directCandidates) {
    if (typeof cand === 'string' && /^[A-Za-z0-9-]{4,32}$/.test(cand.trim())) {
      return cand.trim();
    }
  }

  const errText = String(orderDoc.waybillError || '');
  if (
    errText &&
    (errText.includes('HTTP 200') || errText.includes('Record successfully added'))
  ) {
    const waybillMatch = errText.match(
      /"(?:waybill_id|tracking_number|tracking_no|waybill_no|waybill_number)"\s*:\s*"([A-Za-z0-9-]{4,32})"/i
    );
    if (waybillMatch?.[1]) {
      return waybillMatch[1].trim();
    }
  }

  return null;
}

export async function findExistingWooOrderDoc(db: any, wcOrderId: string | number): Promise<any | null> {
  const idStr = String(wcOrderId || '').trim().replace(/^#/, '');
  if (!idStr) return null;
  const invoiceNumber = `WT-WC-${idStr}`;
  const numId = Number(idStr);
  const idRegex = new RegExp(`^ord-wc-${escapeRegExp(idStr)}(?:-|$)`, 'i');

  return db
    .collection('orders')
    .findOne({
      $or: [
        { invoiceNumber },
        { wcOrderId: idStr },
        ...(Number.isFinite(numId) ? [{ wcOrderId: numId }] : []),
        { id: `ord-wc-${idStr}` },
        { id: { $regex: idRegex } },
      ],
    })
    .catch(() => null);
}
