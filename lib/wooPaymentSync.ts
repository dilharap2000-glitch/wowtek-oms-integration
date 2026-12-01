import { ApiIntegrationConfig, OrderStatus } from '@/types';
import {
  classifyWooDeliveryMethod,
  DeliveryClassification,
  isCodPaymentMethod,
} from '@/lib/deliveryClassifier';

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

export const KNOWN_PLACEHOLDER_WC_SECRETS = new Set([
  'cs_8819024fba99165b4c107e3240a1b9',
  'your_woocommerce_consumer_secret',
  'placeholder',
]);

export interface WooRestCredentials {
  configured: boolean;
  wcUrl: string;
  wcKey: string;
  wcSecret: string;
  source: 'test_override' | 'env' | 'mongo' | 'env_incomplete' | 'none';
  missingEnvVars?: string[];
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
  dateModified: string | null;
  transactionId?: string;
  reason: string;
}

function escapeRegExp(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasNonEmptyMeta(metaList: any[], keyMatcher: RegExp): boolean {
  if (!Array.isArray(metaList)) return false;
  for (const m of metaList) {
    const k = String(m?.key || '').trim().toLowerCase();
    if (!keyMatcher.test(k)) continue;
    const rawVal = m?.value;
    if (rawVal === null || rawVal === undefined) continue;
    const v = String(rawVal).trim().toLowerCase();
    if (v && v !== '0' && v !== 'false' && v !== 'null' && v !== 'pending' && v !== 'failed' && v !== 'cancelled') {
      return true;
    }
  }
  return false;
}

function hasMetaStatusMatch(metaList: any[], keyMatcher: RegExp, valueMatcher: RegExp): boolean {
  if (!Array.isArray(metaList)) return false;
  for (const m of metaList) {
    const k = String(m?.key || '').trim().toLowerCase();
    if (!keyMatcher.test(k)) continue;
    const v = String(m?.value ?? '').trim().toLowerCase();
    if (valueMatcher.test(v)) return true;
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

  const isNonPlaceholderUrl = (u: string) =>
    Boolean(u && !KNOWN_PLACEHOLDER_WC_URLS.has(u.toLowerCase()) && validateSafeWooOrigin(u, allowDevLocal));
  const isNonPlaceholderKey = (k: string) =>
    Boolean(k && !KNOWN_PLACEHOLDER_WC_KEYS.has(k.toLowerCase()));
  const isNonPlaceholderSecret = (s: string) =>
    Boolean(s && !KNOWN_PLACEHOLDER_WC_SECRETS.has(s.toLowerCase()));

  const isUsableSet = (u: string, k: string, s: string) =>
    Boolean(isNonPlaceholderUrl(u) && isNonPlaceholderKey(k) && isNonPlaceholderSecret(s));

  if (isUsableSet(envUrl, envKey, envSecret)) {
    return {
      configured: true,
      wcUrl: validateSafeWooOrigin(envUrl, allowDevLocal),
      wcKey: envKey,
      wcSecret: envSecret,
      source: 'env',
    };
  }

  // Never silently fall back to stale MongoDB credentials if any WooCommerce environment variable is configured
  const hasAnyEnvPresence =
    Boolean(envUrl && !KNOWN_PLACEHOLDER_WC_URLS.has(envUrl.toLowerCase())) ||
    isNonPlaceholderKey(envKey) ||
    isNonPlaceholderSecret(envSecret);

  if (hasAnyEnvPresence) {
    const missingEnvVars: string[] = [];
    if (!isNonPlaceholderUrl(envUrl)) missingEnvVars.push('WC_URL');
    if (!isNonPlaceholderKey(envKey)) missingEnvVars.push('WC_CONSUMER_KEY');
    if (!isNonPlaceholderSecret(envSecret)) missingEnvVars.push('WC_CONSUMER_SECRET');
    return {
      configured: false,
      wcUrl: validateSafeWooOrigin(envUrl, allowDevLocal) || '',
      wcKey: '',
      wcSecret: '',
      source: 'env_incomplete',
      missingEnvVars,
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

/**
 * Uses the live WooCommerce REST response as the authoritative source of truth.
 * Never carries over stale payment_status, is_paid, needs_payment, status, date_paid,
 * or transaction_id fields from old webhook payloads or MongoDB order snapshots.
 */
export function mergeAuthoritativeWooOrder(remoteOrder: any, fallbackContext?: any): any {
  if (!remoteOrder || typeof remoteOrder !== 'object') {
    return fallbackContext;
  }

  const remoteShippingLines = Array.isArray(remoteOrder.shipping_lines)
    ? remoteOrder.shipping_lines
    : [];
  const remoteLineItems = Array.isArray(remoteOrder.line_items)
    ? remoteOrder.line_items
    : [];

  return {
    ...remoteOrder,
    shipping_lines:
      remoteShippingLines.length > 0
        ? remoteShippingLines
        : Array.isArray(fallbackContext?.shipping_lines)
        ? fallbackContext.shipping_lines
        : [],
    line_items:
      remoteLineItems.length > 0
        ? remoteLineItems
        : Array.isArray(fallbackContext?.line_items)
        ? fallbackContext.line_items
        : [],
  };
}

export interface WooOrderProbeSummary {
  wcOrderId: string;
  orderNumber: string;
  wcStatus: string;
  paymentMethod: string;
  paymentMethodTitle: string;
  shippingMethods: Array<{
    methodId: string;
    methodTitle: string;
    instanceId: string;
  }>;
  deliveryClassification: DeliveryClassification;
  isPaid: boolean;
  paymentStatusLabel: WooPaymentTruth['paymentStatusLabel'];
  datePaid: string | null;
  dateModified: string | null;
  transactionIdPresent: boolean;
  total: string;
  currency: string;
}

export async function testWooRestConnection(
  apiConfig?: Partial<ApiIntegrationConfig> | null,
  overrideBaseUrl?: string,
  orderId?: string | number
): Promise<{
  ok: boolean;
  configured: boolean;
  source: WooRestCredentials['source'];
  storeUrl: string;
  httpStatus?: number;
  message: string;
  details?: string;
  missingEnvVars?: string[];
  orderProbe?: WooOrderProbeSummary;
}> {
  const creds = resolveWooRestCredentials(apiConfig, overrideBaseUrl);
  if (!creds.configured) {
    const isIncompleteEnv = creds.source === 'env_incomplete';
    return {
      ok: false,
      configured: false,
      source: creds.source,
      storeUrl: creds.wcUrl || '',
      httpStatus: 400,
      missingEnvVars: creds.missingEnvVars,
      message: isIncompleteEnv
        ? `Incomplete WooCommerce environment configuration (missing/invalid: ${(creds.missingEnvVars || []).join(', ')}). Refusing to fall back silently to stale MongoDB credentials.`
        : 'WooCommerce REST API credentials are not configured (set WC_URL, WC_CONSUMER_KEY, WC_CONSUMER_SECRET or save them in Integrations).',
    };
  }

  const cleanOrderId =
    orderId !== undefined && orderId !== null
      ? String(orderId).trim().replace(/^#/, '')
      : '';
  if (cleanOrderId && !/^[A-Za-z0-9_-]{1,64}$/.test(cleanOrderId)) {
    return {
      ok: false,
      configured: true,
      source: creds.source,
      storeUrl: creds.wcUrl,
      httpStatus: 400,
      message: 'Invalid WooCommerce Order ID format.',
    };
  }

  try {
    const endpointPath = cleanOrderId
      ? `/wp-json/wc/v3/orders/${encodeURIComponent(cleanOrderId)}`
      : '/wp-json/wc/v3/orders';
    const url = new URL(`${creds.wcUrl}${endpointPath}`);
    if (!cleanOrderId) {
      url.searchParams.set('per_page', '1');
    }
    const auth = Buffer.from(`${creds.wcKey}:${creds.wcSecret}`).toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      let safeErrCode = '';
      try {
        const errBody = await res.json();
        if (typeof errBody?.code === 'string') safeErrCode = errBody.code;
      } catch {
        // Ignore non-JSON error payloads
      }
      return {
        ok: false,
        configured: true,
        source: creds.source,
        storeUrl: creds.wcUrl,
        httpStatus: res.status,
        message: cleanOrderId
          ? `WooCommerce REST order #${cleanOrderId} request failed (HTTP ${res.status})`
          : `WooCommerce REST API returned HTTP ${res.status}`,
        details:
          res.status === 401 || res.status === 403
            ? `Authentication rejected (${safeErrCode || 'check Read/Write permissions on Consumer Key & Secret'}).`
            : res.status === 404 && cleanOrderId
            ? `Order #${cleanOrderId} was not found (${safeErrCode || 'verify WooCommerce order ID'}).`
            : `Store: ${creds.wcUrl} · Verify Store Base URL supports /wp-json/wc/v3/orders.${safeErrCode ? ` (${safeErrCode})` : ''}`,
      };
    }

    const payload = await res.json();

    if (cleanOrderId) {
      const paymentTruth = determineWooPaymentTruth(payload);
      const delivery = classifyWooDeliveryMethod(payload, apiConfig);
      const shippingLines = Array.isArray(payload?.shipping_lines)
        ? payload.shipping_lines.map((s: any) => ({
            methodId: String(s?.method_id || ''),
            methodTitle: String(s?.method_title || ''),
            instanceId: String(s?.instance_id || ''),
          }))
        : [];
      const orderProbe: WooOrderProbeSummary = {
        wcOrderId: String(payload?.id || cleanOrderId),
        orderNumber: String(payload?.number || payload?.id || cleanOrderId),
        wcStatus: paymentTruth.wcStatus,
        paymentMethod: String(payload?.payment_method || ''),
        paymentMethodTitle: String(payload?.payment_method_title || payload?.payment_method || ''),
        shippingMethods: shippingLines,
        deliveryClassification: delivery.classification,
        isPaid: paymentTruth.isPaid,
        paymentStatusLabel: paymentTruth.paymentStatusLabel,
        datePaid: paymentTruth.datePaid,
        dateModified: paymentTruth.dateModified,
        transactionIdPresent: Boolean(paymentTruth.transactionId),
        total: String(payload?.total ?? ''),
        currency: String(payload?.currency ?? ''),
      };

      return {
        ok: true,
        configured: true,
        source: creds.source,
        storeUrl: creds.wcUrl,
        httpStatus: res.status,
        message: `Verified WooCommerce order #${orderProbe.orderNumber} via ${creds.source} (HTTP ${res.status} OK)`,
        details: `Status: ${orderProbe.wcStatus} (${orderProbe.paymentStatusLabel}) · Payment: ${orderProbe.paymentMethodTitle || orderProbe.paymentMethod} · Shipping: ${shippingLines.map((s: any) => `${s.methodTitle || s.methodId}${s.instanceId ? `:${s.instanceId}` : ''}`).join(', ') || 'none'} (${orderProbe.deliveryClassification})`,
        orderProbe,
      };
    }

    return {
      ok: true,
      configured: true,
      source: creds.source,
      storeUrl: creds.wcUrl,
      httpStatus: res.status,
      message: `Connected to WooCommerce REST API (HTTP ${res.status} OK)`,
      details: `Source: ${creds.source} · Store: ${creds.wcUrl}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      configured: true,
      source: creds.source,
      storeUrl: creds.wcUrl,
      httpStatus: 502,
      message: err?.message || 'Unable to reach WooCommerce REST API.',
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

  const rawDatePaid = rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null;
  const datePaid =
    typeof rawDatePaid === 'string' && rawDatePaid.trim() ? rawDatePaid.trim() : null;
  const rawDateCompleted =
    rawOrderObj?.date_completed || rawOrderObj?.date_completed_gmt || null;
  const dateCompleted =
    typeof rawDateCompleted === 'string' && rawDateCompleted.trim()
      ? rawDateCompleted.trim()
      : null;
  const rawDateModified =
    rawOrderObj?.date_modified || rawOrderObj?.date_modified_gmt || null;
  const dateModified =
    typeof rawDateModified === 'string' && rawDateModified.trim()
      ? rawDateModified.trim()
      : null;

  const rawTxId = rawOrderObj?.transaction_id ? String(rawOrderObj.transaction_id).trim() : '';
  const transactionId =
    rawTxId && rawTxId.toLowerCase() !== 'null' && rawTxId.toLowerCase() !== 'undefined'
      ? rawTxId
      : undefined;

  const hasMetaPaidProof =
    hasNonEmptyMeta(metaList, /^(_paid_date|_date_paid|paid_at)$/i) ||
    hasNonEmptyMeta(
      metaList,
      /^(_?mintpay_(purchase|order|transaction|txn|payment)_?(id|ref)|_?payzy_.*(id|ref|tx|payment)|_?koko_.*(id|ref|order_id|txn|payment|token)|_?onepay_.*(id|ref|transaction|txn)|_?payhere_.*(id|payment_id|order)|_?ceypay_.*(id|ref|order_id|txn|qr|payment|hash)|_?transaction_id)$/i
    ) ||
    hasMetaStatusMatch(
      metaList,
      /^(_?mintpay_?(payment_)?status|_?payzy_?(payment_)?status|_?koko_?(payment_)?status|_?onepay_?(payment_)?status|_?payhere_?(payment_)?status|_?ceypay_?(payment_)?status|_?payment_status)$/i,
      /^(paid|completed|approved|success|succeeded|settled|confirmed)$/i
    );

  const hasMetaUnpaidOrFailedStatus = hasMetaStatusMatch(
    metaList,
    /^(_?mintpay_?(payment_)?status|_?payzy_?(payment_)?status|_?koko_?(payment_)?status|_?onepay_?(payment_)?status|_?payhere_?(payment_)?status|_?ceypay_?(payment_)?status|_?payment_status)$/i,
    /^(pending|unpaid|failed|declined|cancelled|canceled|expired|error|on-hold|awaiting)$/i
  );

  const explicitlyUnpaid =
    rawOrderObj?.is_paid === false ||
    rawOrderObj?.needs_payment === true ||
    hasMetaUnpaidOrFailedStatus ||
    explicitPaymentStatus === 'unpaid' ||
    explicitPaymentStatus === 'pending' ||
    explicitPaymentStatus === 'failed' ||
    explicitPaymentStatus === 'on-hold' ||
    explicitPaymentStatus === 'cancelled';

  const hasPayloadPaidProof = Boolean(
    !explicitlyUnpaid &&
      (datePaid ||
        rawOrderObj?.set_paid === true ||
        rawOrderObj?.is_paid === true ||
        Boolean(transactionId) ||
        hasMetaPaidProof ||
        rawOrderObj?.needs_payment === false ||
        explicitPaymentStatus === 'paid' ||
        explicitPaymentStatus === 'completed' ||
        (wcStatus === 'completed' && !isCod && Boolean(dateCompleted || rawOrderObj?.is_paid !== false)))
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
      dateModified,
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
      dateModified,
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
      dateModified,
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
      dateModified,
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
      dateModified,
      transactionId,
      reason: 'Order status is pending payment in WooCommerce.',
    };
  }

  // Processing or Completed statuses
  if (wcStatus === 'processing' || wcStatus === 'completed') {
    if (isCod) {
      if (
        explicitPaymentStatus === 'unpaid' ||
        explicitPaymentStatus === 'failed' ||
        explicitPaymentStatus === 'cancelled' ||
        hasMetaUnpaidOrFailedStatus
      ) {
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
          dateModified,
          transactionId,
          reason: `WooCommerce COD order reports '${explicitPaymentStatus || 'unpaid'}' despite status '${wcStatus}'.`,
        };
      }
      const codPaidConfirmed = Boolean(hasPayloadPaidProof || wcStatus === 'completed');
      return {
        wcStatus,
        isPaid: codPaidConfirmed,
        isCod: true,
        isFullyRefunded: false,
        refundedTotal,
        hasPayloadPaidProof: codPaidConfirmed,
        paymentStatusLabel: codPaidConfirmed ? 'Paid' : 'COD',
        omsOrderStatus: wcStatus === 'completed' ? 'Completed' : 'Processing',
        shouldBookCourier: true,
        datePaid: datePaid || (wcStatus === 'completed' ? dateCompleted : null),
        dateCompleted,
        dateModified,
        transactionId,
        reason:
          wcStatus === 'completed'
            ? 'WooCommerce COD order completed & verified.'
            : 'WooCommerce COD order confirmed in processing status.',
      };
    }

    // Prepaid gateways (Payzy, Mintpay, Koko, OnePay, PayHere, CeyPay, Card, etc.):
    // Per WooCommerce paid-order semantics, 'processing' and 'completed' indicate payment confirmed
    // UNLESS WooCommerce or gateway metadata explicitly indicates unpaid/pending/failed/cancelled.
    // Additionally, wooEligibility still verifies via WooCommerce REST whenever paid proof metadata
    // (date_paid / transaction_id) is absent so unverified plugins cannot slip through prematurely.
    if (explicitlyUnpaid) {
      const detailReason =
        rawOrderObj?.is_paid === false
          ? 'WooCommerce reports is_paid=false'
          : rawOrderObj?.needs_payment === true
          ? 'WooCommerce reports needs_payment=true'
          : hasMetaUnpaidOrFailedStatus
          ? 'Payment gateway metadata reports unpaid/failed/pending state'
          : `WooCommerce order reports '${explicitPaymentStatus}'`;
      return {
        wcStatus,
        isPaid: false,
        isCod: false,
        isFullyRefunded: false,
        refundedTotal,
        hasPayloadPaidProof: false,
        paymentStatusLabel: 'Pending',
        omsOrderStatus: 'Pending',
        shouldBookCourier: false,
        datePaid,
        dateCompleted,
        dateModified,
        transactionId,
        reason: `${detailReason} despite status '${wcStatus}'.`,
      };
    }

    return {
      wcStatus,
      isPaid: true,
      isCod: false,
      isFullyRefunded: false,
      refundedTotal,
      hasPayloadPaidProof,
      paymentStatusLabel: 'Paid',
      omsOrderStatus: wcStatus === 'completed' ? 'Completed' : 'Processing',
      shouldBookCourier: true,
      datePaid: datePaid || (wcStatus === 'completed' ? dateCompleted : null),
      dateCompleted,
      dateModified,
      transactionId,
      reason:
        wcStatus === 'completed'
          ? 'WooCommerce order status is completed & payment verified.'
          : hasPayloadPaidProof
          ? 'WooCommerce prepaid payment verified in processing status.'
          : 'WooCommerce confirmed paid order status (processing).',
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
    dateModified,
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
