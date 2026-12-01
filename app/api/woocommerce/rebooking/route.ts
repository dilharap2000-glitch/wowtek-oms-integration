import { NextRequest, NextResponse } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';
import { getApiConfig, getProducts, saveOrder, saveWaybill } from '@/lib/db';
import {
  broadcastLiveUpdate,
  getServerStore,
  saveServerOrder,
  saveServerWaybill,
} from '@/lib/serverStore';
import { findBestProductMatch } from '@/lib/productMatching';
import {
  normalizeTransExpressPhone,
  readServerApiConfigFromMongo,
  resolveSriLankaLocation,
} from '@/lib/transExpress';
import {
  evaluateWooOrderCourierEligibility,
  isGiftOrNonPhysicalItem,
} from '@/lib/wooEligibility';
import {
  extractUnparsedTransExpressTracking,
  fetchAuthoritativeWooOrder,
  mergeAuthoritativeWooOrder,
  resolveWooRestCredentials,
} from '@/lib/wooPaymentSync';
import { resolveCustomerSmsPhone } from '@/lib/trackingSms';
import {
  ApiIntegrationConfig,
  Order,
  OrderItem,
  Product,
  ProductAlias,
  TransExpressWaybill,
  WooBookingHistoryData,
  WooPaymentDiagnostics,
} from '@/types';

export const dynamic = 'force-dynamic';

function sanitizeScalarId(val: unknown): string {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  const s = String(val).trim();
  if (!s || s.length > 120 || s.includes('$') || s.includes('{') || s.includes('}')) {
    return '';
  }
  return s;
}

function normalizeWcId(val: unknown): string {
  const s = sanitizeScalarId(val).replace(/^#/, '');
  if (!s) return '';
  return s.replace(/^WT-WC-/i, '').replace(/^ord-wc-/i, '').split('-')[0];
}

function buildSafeMongoUpdate(
  doc: Record<string, any>,
  unsetKeys: string[] = []
): { $set: Record<string, any>; $unset?: Record<string, string> } {
  const unsetSet = new Set(unsetKeys);
  const setObj: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc || {})) {
    if (k === '_id' || unsetSet.has(k) || v === undefined) continue;
    setObj[k] = v;
  }
  if (unsetSet.size === 0) return { $set: setObj };
  const unsetObj: Record<string, string> = {};
  for (const k of unsetSet) unsetObj[k] = '';
  return { $set: setObj, $unset: unsetObj };
}

function mapOmsOrderToSyntheticWcRaw(ord: any, fallbackEvent?: any): any {
  const wcId = normalizeWcId(
    ord?.wcOrderId ||
      ord?.invoiceNumber ||
      ord?.id ||
      fallbackEvent?.invoiceNumber ||
      fallbackEvent?.orderId
  );
  const rawStatusLower = String(ord?.wcStatus || ord?.status || fallbackEvent?.orderStatus || 'pending')
    .toLowerCase()
    .trim();

  let status = 'pending';
  if (rawStatusLower === 'completed' || rawStatusLower === 'delivered') status = 'completed';
  else if (rawStatusLower === 'processing' || rawStatusLower === 'accepted') status = 'processing';
  else if (rawStatusLower === 'cancelled' || rawStatusLower === 'canceled') status = 'cancelled';
  else if (rawStatusLower === 'returned' || rawStatusLower === 'refunded') status = 'refunded';
  else if (rawStatusLower === 'on-hold' || rawStatusLower === 'on hold') status = 'on-hold';
  else if (rawStatusLower === 'failed') status = 'failed';

  const fullName = String(ord?.customerName || fallbackEvent?.customerName || 'Online Customer').trim();
  const parts = fullName.split(/\s+/);
  const firstName = parts[0] || 'Online';
  const lastName = parts.slice(1).join(' ') || 'Customer';

  return {
    id: Number(wcId) || wcId,
    number: wcId,
    status,
    total: String(ord?.grossTotal ?? fallbackEvent?.amount ?? 0),
    date_created: ord?.createdAt || fallbackEvent?.receivedAt,
    date_paid: ord?.datePaid || null,
    is_paid: ord?.isPaid,
    payment_status: ord?.paymentStatus,
    transaction_id: ord?.transactionId,
    payment_method: ord?.paymentGateway || 'card_online',
    payment_method_title: ord?.paymentGatewayName || ord?.paymentGateway || 'Online Payment',
    shipping_total: String(ord?.courierFee ?? 0),
    billing: {
      first_name: firstName,
      last_name: lastName,
      phone: ord?.customerPhone || fallbackEvent?.customerPhone || '',
      address_1: ord?.deliveryAddress || '',
      city: ord?.city || 'Colombo',
    },
    shipping: {
      first_name: firstName,
      last_name: lastName,
      phone: ord?.customerPhone || fallbackEvent?.customerPhone || '',
      address_1: ord?.deliveryAddress || '',
      city: ord?.city || 'Colombo',
    },
    shipping_lines:
      ord?.shippingMethod || fallbackEvent?.shippingMethod
        ? [
            {
              method_id: ord?.shippingMethod || fallbackEvent?.shippingMethod,
              method_title:
                ord?.shippingMethodTitle ||
                fallbackEvent?.shippingMethodTitle ||
                ord?.shippingMethod ||
                fallbackEvent?.shippingMethod,
              instance_id: ord?.shippingInstanceId || fallbackEvent?.shippingInstanceId || '',
              total: String(ord?.courierFee ?? 0),
            },
          ]
        : [],
    line_items: Array.isArray(ord?.items)
      ? ord.items.map((it: any, idx: number) => ({
          id: idx + 1,
          sku: it.sku,
          name: it.name,
          quantity: it.quantity || 1,
          price: String(it.unitPrice ?? 0),
          total: String((Number(it.unitPrice) || 0) * (Number(it.quantity) || 1)),
          isDigitalGift: Boolean(it.isDigitalGift),
        }))
      : [],
  };
}

async function resolveOrderRecords(params: {
  mongoConn: Awaited<ReturnType<typeof connectToMongoDB>>;
  wcOrderIdInput?: string;
  orderIdInput?: string;
  invoiceInput?: string;
  webhookEventIdInput?: string;
}) {
  const store = getServerStore();
  const db = params.mongoConn?.db || null;

  let webhookEventDoc: any = null;
  if (params.webhookEventIdInput) {
    if (db) {
      webhookEventDoc = await db
        .collection('webhook_events')
        .findOne({ id: params.webhookEventIdInput })
        .catch(() => null);
    }
    if (!webhookEventDoc) {
      webhookEventDoc = store.webhookEvents.find((e) => e.id === params.webhookEventIdInput) || null;
    }
  }

  const resolvedWcId =
    normalizeWcId(params.wcOrderIdInput) ||
    normalizeWcId(params.invoiceInput) ||
    normalizeWcId(params.orderIdInput) ||
    normalizeWcId(webhookEventDoc?.rawPayload?.id) ||
    normalizeWcId(webhookEventDoc?.invoiceNumber) ||
    normalizeWcId(webhookEventDoc?.orderId);

  const invoiceNumber =
    sanitizeScalarId(params.invoiceInput) ||
    sanitizeScalarId(webhookEventDoc?.invoiceNumber) ||
    (resolvedWcId ? `WT-WC-${resolvedWcId}` : '');

  const orderIdFilters: any[] = [];
  if (params.orderIdInput) orderIdFilters.push({ id: params.orderIdInput }, { orderId: params.orderIdInput });
  if (invoiceNumber) orderIdFilters.push({ invoiceNumber }, { orderId: invoiceNumber });
  if (resolvedWcId) {
    orderIdFilters.push(
      { wcOrderId: resolvedWcId },
      ...(Number.isFinite(Number(resolvedWcId)) ? [{ wcOrderId: Number(resolvedWcId) }] : []),
      { id: `ord-wc-${resolvedWcId}` }
    );
  }

  let existingOrder: any = null;
  if (db && orderIdFilters.length > 0) {
    existingOrder = await db
      .collection('orders')
      .findOne({
        $or: orderIdFilters.map((f) => {
          if ('orderId' in f) return { id: f.orderId };
          return f;
        }),
      })
      .catch(() => null);
  }
  if (!existingOrder) {
    existingOrder =
      store.orders.find(
        (o) =>
          (params.orderIdInput && o.id === params.orderIdInput) ||
          (invoiceNumber && o.invoiceNumber === invoiceNumber) ||
          (resolvedWcId &&
            (String(o.wcOrderId || '') === resolvedWcId || o.id === `ord-wc-${resolvedWcId}`))
      ) || null;
  }

  const finalWcId =
    resolvedWcId ||
    normalizeWcId(existingOrder?.wcOrderId || existingOrder?.invoiceNumber || existingOrder?.id);
  const finalInvoice =
    existingOrder?.invoiceNumber || invoiceNumber || (finalWcId ? `WT-WC-${finalWcId}` : '');
  const stableOrderId = existingOrder?.id || (finalWcId ? `ord-wc-${finalWcId}` : params.orderIdInput || '');
  const bookingRef =
    existingOrder?.waybillBookingRef ||
    (finalWcId ? `WT-TE-WC-${finalWcId}` : finalInvoice ? `WT-TE-${finalInvoice}` : '');

  let relatedEvents: any[] = [];
  if (db) {
    const evtOr: any[] = [];
    if (finalInvoice) evtOr.push({ invoiceNumber: finalInvoice });
    if (stableOrderId) evtOr.push({ orderId: stableOrderId });
    if (params.orderIdInput) evtOr.push({ orderId: params.orderIdInput });
    if (params.webhookEventIdInput) evtOr.push({ id: params.webhookEventIdInput });
    if (finalWcId) {
      evtOr.push({ 'rawPayload.id': finalWcId });
      if (Number.isFinite(Number(finalWcId))) {
        evtOr.push({ 'rawPayload.id': Number(finalWcId) });
      }
    }
    if (evtOr.length > 0) {
      relatedEvents = await db
        .collection('webhook_events')
        .find({ $or: evtOr })
        .sort({ receivedAt: -1 })
        .limit(30)
        .toArray()
        .catch(() => []);
    }
  } else {
    relatedEvents = store.webhookEvents
      .filter(
        (ev) =>
          (finalInvoice && ev.invoiceNumber === finalInvoice) ||
          (stableOrderId && ev.orderId === stableOrderId) ||
          (finalWcId && String(ev.rawPayload?.id || '') === finalWcId) ||
          (params.webhookEventIdInput && ev.id === params.webhookEventIdInput)
      )
      .sort((a, b) => String(b.receivedAt || '').localeCompare(String(a.receivedAt || '')))
      .slice(0, 30);
  }

  if (!webhookEventDoc && relatedEvents.length > 0) {
    webhookEventDoc = relatedEvents.find((e) => e?.rawPayload?.id) || relatedEvents[0];
  }

  let existingWaybill: any = null;
  const wbOr: any[] = [];
  if (bookingRef) wbOr.push({ bookingRef });
  if (finalWcId) {
    wbOr.push({ wcOrderId: finalWcId });
    if (Number.isFinite(Number(finalWcId))) wbOr.push({ wcOrderId: Number(finalWcId) });
  }
  if (stableOrderId) wbOr.push({ orderId: stableOrderId });
  if (finalInvoice) wbOr.push({ orderId: finalInvoice });
  if (existingOrder?.waybillNumber) wbOr.push({ trackingNumber: existingOrder.waybillNumber });
  if (existingOrder?.waybillId) wbOr.push({ id: existingOrder.waybillId });

  if (db && wbOr.length > 0) {
    existingWaybill = await db
      .collection('waybills')
      .findOne({ $or: wbOr, status: { $ne: 'Failed' } })
      .catch(() => null);
  }
  if (!existingWaybill) {
    existingWaybill =
      store.waybills.find(
        (w) =>
          w.status !== 'Failed' &&
          ((bookingRef && w.bookingRef === bookingRef) ||
            (finalWcId && String(w.wcOrderId || '') === finalWcId) ||
            (stableOrderId && w.orderId === stableOrderId) ||
            (finalInvoice && w.orderId === finalInvoice) ||
            (existingOrder?.waybillNumber && w.trackingNumber === existingOrder.waybillNumber))
      ) || null;
  }

  let smsNotifications: any[] = [];
  if (db) {
    const smsOr: any[] = [];
    if (finalWcId) smsOr.push({ wcOrderId: finalWcId });
    if (stableOrderId) smsOr.push({ orderId: stableOrderId });
    const trk = existingWaybill?.trackingNumber || existingOrder?.waybillNumber;
    if (trk) smsOr.push({ trackingNumber: trk });
    if (smsOr.length > 0) {
      smsNotifications = await db
        .collection('sms_notifications')
        .find({ $or: smsOr })
        .sort({ updatedAt: -1 })
        .limit(10)
        .toArray()
        .catch(() => []);
    }
  }

  return {
    wcOrderId: finalWcId,
    invoiceNumber: finalInvoice,
    stableOrderId,
    bookingRef,
    existingOrder,
    webhookEventDoc,
    relatedEvents,
    existingWaybill,
    smsNotifications,
  };
}

async function buildBookingHistoryData(resolved: Awaited<ReturnType<typeof resolveOrderRecords>>): Promise<WooBookingHistoryData> {
  const cleanOrder = resolved.existingOrder
    ? (() => {
        const { _id, ...rest } = resolved.existingOrder;
        return rest;
      })()
    : null;
  const cleanWaybill = resolved.existingWaybill
    ? (() => {
        const { _id, ...rest } = resolved.existingWaybill;
        return rest;
      })()
    : null;

  return {
    wcOrderId: resolved.wcOrderId,
    invoiceNumber: resolved.invoiceNumber,
    order: cleanOrder,
    waybill: cleanWaybill,
    smsNotifications: resolved.smsNotifications.map((s) => ({
      id: String(s.id || s.notificationKey || ''),
      status: String(s.status || 'PENDING'),
      recipient: String(s.customerPhone || ''),
      campaignId: s.campaignId ? String(s.campaignId) : undefined,
      sentAt: s.sentAt ? String(s.sentAt) : undefined,
      lastAttemptAt: s.lastAttemptAt ? String(s.lastAttemptAt) : undefined,
      retryCount: Number(s.retryCount || 0),
      errorMessage: s.errorMessage ? String(s.errorMessage) : undefined,
    })),
    events: resolved.relatedEvents.map((ev) => ({
      id: String(ev.id || ''),
      source: String(ev.source || 'woocommerce'),
      event: String(ev.event || ''),
      status: String(ev.status || ''),
      orderStatus: ev.resolvedOrderStatus || ev.orderStatus,
      courierStatus: ev.courierStatus,
      courierDecision: ev.courierDecision,
      shippingMethod: ev.shippingMethod,
      shippingMethodTitle: ev.shippingMethodTitle,
      waybillNumber: ev.waybillNumber,
      waybillError: ev.waybillError || ev.errorMessage,
      skipReason: ev.skipReason || ev.courierSkipReason,
      smsSent: Boolean(ev.smsSent),
      smsStatus: ev.smsStatus,
      smsCampaignId: ev.smsCampaignId || ev.smsMessageId,
      receivedAt: String(ev.receivedAt || ''),
      reconciledAt: ev.reconciledAt ? String(ev.reconciledAt) : undefined,
    })),
  };
}

/**
 * GET /api/woocommerce/rebooking
 * - ?action=booking_history&wcOrderId=... returns WooBookingHistoryData for View Booking History
 * - Otherwise returns the current Rebooking Queue items
 */
export async function GET(req: NextRequest) {
  try {
    const action = req.nextUrl.searchParams.get('action') || 'queue';
    const mongoConn = await connectToMongoDB().catch(() => null);

    if (action === 'booking_history') {
      const wcOrderIdInput = sanitizeScalarId(req.nextUrl.searchParams.get('wcOrderId'));
      const orderIdInput = sanitizeScalarId(req.nextUrl.searchParams.get('orderId'));
      const invoiceInput = sanitizeScalarId(req.nextUrl.searchParams.get('invoiceNumber'));
      const webhookEventIdInput = sanitizeScalarId(req.nextUrl.searchParams.get('webhookEventId'));

      if (!wcOrderIdInput && !orderIdInput && !invoiceInput && !webhookEventIdInput) {
        return NextResponse.json(
          { ok: false, error: 'Order reference is required to load booking history.' },
          { status: 400 }
        );
      }

      const resolved = await resolveOrderRecords({
        mongoConn,
        wcOrderIdInput,
        orderIdInput,
        invoiceInput,
        webhookEventIdInput,
      });

      const history = await buildBookingHistoryData(resolved);
      return NextResponse.json({ ok: true, history });
    }

    const store = getServerStore();
    let ordersList: Order[] = store.orders;
    if (mongoConn) {
      const docs = await mongoConn.db
        .collection('orders')
        .find({
          $or: [
            { courierStatus: 'READY_FOR_REBOOKING' },
            { rebookingStatus: 'READY_FOR_REBOOKING' },
            { courierStatus: 'FAILED' },
            { courierStatus: 'INDETERMINATE_TIMEOUT' },
          ],
        })
        .sort({ updatedAt: -1 })
        .limit(100)
        .toArray()
        .catch(() => []);
      ordersList = docs.map(({ _id, ...rest }) => rest as Order);
    } else {
      ordersList = store.orders.filter(
        (o) =>
          o.courierStatus === 'READY_FOR_REBOOKING' ||
          o.rebookingStatus === 'READY_FOR_REBOOKING' ||
          o.courierStatus === 'FAILED' ||
          o.courierStatus === 'INDETERMINATE_TIMEOUT'
      );
    }

    return NextResponse.json({
      ok: true,
      queue: ordersList.filter((o) => !o.waybillGenerated && o.courierStatus !== 'COURIER_NOT_REQUIRED'),
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Failed to read WooCommerce rebooking data.' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/woocommerce/rebooking
 * Actions:
 *  - booking_history: Return full merged WooCommerce / Trans Express / SMSlenz audit trail
 *  - recheck_payment: Query authoritative WC REST (or fallback) and sync payment + delivery + waybill status
 *  - move_to_rebooking_queue: Run all 6 verification steps & move eligible courier orders to READY_FOR_REBOOKING
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = sanitizeScalarId(body?.action);
    const wcOrderIdInput = sanitizeScalarId(body?.wcOrderId);
    const orderIdInput = sanitizeScalarId(body?.orderId);
    const invoiceInput = sanitizeScalarId(body?.invoiceNumber);
    const webhookEventIdInput = sanitizeScalarId(body?.webhookEventId);
    const skipWooRestCheck = Boolean(body?.skipWooRestCheck);

    if (!['recheck_payment', 'move_to_rebooking_queue', 'booking_history'].includes(action)) {
      return NextResponse.json(
        { ok: false, error: 'Unsupported rebooking action.' },
        { status: 400 }
      );
    }

    if (!wcOrderIdInput && !orderIdInput && !invoiceInput && !webhookEventIdInput) {
      return NextResponse.json(
        { ok: false, error: 'WooCommerce order identifier is required.' },
        { status: 400 }
      );
    }

    const mongoConn = await connectToMongoDB().catch(() => null);
    const resolved = await resolveOrderRecords({
      mongoConn,
      wcOrderIdInput,
      orderIdInput,
      invoiceInput,
      webhookEventIdInput,
    });

    if (action === 'booking_history') {
      const history = await buildBookingHistoryData(resolved);
      return NextResponse.json({ ok: true, history });
    }

    if (!resolved.existingOrder && !resolved.webhookEventDoc && !resolved.wcOrderId) {
      return NextResponse.json(
        { ok: false, error: 'WooCommerce order record not found in OMS.' },
        { status: 404 }
      );
    }

    const mongoApiConfig = await readServerApiConfigFromMongo();
    const fallbackConfig = await getApiConfig().catch(() => ({} as ApiIntegrationConfig));
    const apiConfig: Partial<ApiIntegrationConfig> = {
      ...fallbackConfig,
      ...(mongoApiConfig || {}),
    };

    const devWooRestOverride =
      process.env.NODE_ENV !== 'production'
        ? typeof body?.wooRestBaseOverride === 'string'
          ? body.wooRestBaseOverride
          : req.headers.get('x-wowtek-test-woo-url') || undefined
        : undefined;

    const wooCreds = resolveWooRestCredentials(apiConfig, devWooRestOverride);
    const latestPayloadEvent = resolved.relatedEvents.find(
      (ev) => ev?.rawPayload && typeof ev.rawPayload === 'object' && ev.rawPayload.id
    );
    const fallbackContext =
      latestPayloadEvent?.rawPayload ||
      mapOmsOrderToSyntheticWcRaw(resolved.existingOrder, resolved.webhookEventDoc);
    let workingRaw = fallbackContext;

    // Step 1: Always fetch the authoritative WooCommerce order directly from REST API (/wp-json/wc/v3/orders/{id})
    let wooRestChecked = false;
    let wooRestError: string | undefined;
    if (!skipWooRestCheck && wooCreds.configured && resolved.wcOrderId) {
      const remoteRes = await fetchAuthoritativeWooOrder({
        wcOrderId: resolved.wcOrderId,
        apiConfig,
        overrideBaseUrl: devWooRestOverride,
      });
      if (remoteRes.checked && remoteRes.order) {
        wooRestChecked = true;
        // Authoritative REST payload replaces stale payment/status/date_paid/transaction_id fields completely
        workingRaw = mergeAuthoritativeWooOrder(remoteRes.order, fallbackContext);
      } else {
        wooRestError = remoteRes.error || 'WooCommerce REST API returned an invalid response.';
      }
    } else if (!skipWooRestCheck && !wooCreds.configured) {
      wooRestError =
        'WooCommerce REST API credentials are not configured (set WC_URL / WC_CONSUMER_KEY / WC_CONSUMER_SECRET or save them in Integrations Hub).';
    }

    const effectiveAllowOfflineTest =
      process.env.NODE_ENV !== 'production' && skipWooRestCheck;

    // Never trust stale local order.created / MongoDB PENDING_PAYMENT when Recheck cannot reach WooCommerce REST
    if (action === 'recheck_payment' && !effectiveAllowOfflineTest) {
      if (!wooCreds.configured) {
        const blockedDiagnostics: WooPaymentDiagnostics = {
          wcOrderId: resolved.wcOrderId || 'unknown',
          paymentMethod: String(
            fallbackContext?.payment_method || resolved.existingOrder?.paymentGateway || 'unknown'
          ),
          paymentMethodTitle:
            fallbackContext?.payment_method_title || resolved.existingOrder?.paymentGatewayName,
          wcStatus: String(
            resolved.existingOrder?.wcStatus || fallbackContext?.status || 'unknown'
          ),
          datePaid: resolved.existingOrder?.datePaid || null,
          dateModified: resolved.existingOrder?.wcDateModified || null,
          transactionIdPresent: Boolean(resolved.existingOrder?.transactionId),
          lastWooSyncAt: new Date().toISOString(),
          wooRestChecked: false,
          wooRestConfigured: false,
          wooRestSource: wooCreds.source,
          wooRestError,
          deliveryMethod:
            resolved.existingOrder?.shippingMethodTitle ||
            resolved.existingOrder?.shippingMethod ||
            'unknown',
          deliveryClassification: resolved.existingOrder?.courierDecision || 'UNKNOWN',
          finalOmsPaymentClassification: resolved.existingOrder?.paymentStatus || 'Pending',
          blockedReason: wooRestError,
        };
        return NextResponse.json(
          {
            ok: false,
            wooRestChecked: false,
            wooRestConfigured: false,
            wooRestError,
            diagnostics: blockedDiagnostics,
            error: wooRestError,
          },
          { status: 400 }
        );
      }

      if (!wooRestChecked) {
        const failedDiagnostics: WooPaymentDiagnostics = {
          wcOrderId: resolved.wcOrderId || 'unknown',
          paymentMethod: String(
            fallbackContext?.payment_method || resolved.existingOrder?.paymentGateway || 'unknown'
          ),
          paymentMethodTitle:
            fallbackContext?.payment_method_title || resolved.existingOrder?.paymentGatewayName,
          wcStatus: String(
            resolved.existingOrder?.wcStatus || fallbackContext?.status || 'unknown'
          ),
          datePaid: resolved.existingOrder?.datePaid || null,
          dateModified: resolved.existingOrder?.wcDateModified || null,
          transactionIdPresent: Boolean(resolved.existingOrder?.transactionId),
          lastWooSyncAt: new Date().toISOString(),
          wooRestChecked: false,
          wooRestConfigured: true,
          wooRestSource: wooCreds.source,
          wooRestError,
          deliveryMethod:
            resolved.existingOrder?.shippingMethodTitle ||
            resolved.existingOrder?.shippingMethod ||
            'unknown',
          deliveryClassification: resolved.existingOrder?.courierDecision || 'UNKNOWN',
          finalOmsPaymentClassification: resolved.existingOrder?.paymentStatus || 'Pending',
          blockedReason: wooRestError,
        };
        return NextResponse.json(
          {
            ok: false,
            wooRestChecked: false,
            wooRestConfigured: true,
            wooRestError,
            diagnostics: failedDiagnostics,
            error: `Unable to fetch live WooCommerce order #${resolved.wcOrderId}: ${wooRestError}. Cached payment status was NOT trusted.`,
          },
          { status: 502 }
        );
      }
    }

    // Load catalog + aliases for accurate shipping/gift item classification
    let catalog: Product[] = await getProducts().catch(() => []);
    let aliases: ProductAlias[] = [];
    if (mongoConn) {
      const [mongoProducts, mongoAliases] = await Promise.all([
        mongoConn.db.collection('products').find({}).toArray().catch(() => []),
        mongoConn.db.collection('product_aliases').find({}).toArray().catch(() => []),
      ]);
      if (mongoProducts.length > 0) {
        catalog = mongoProducts.map(({ _id, ...rest }) => rest as Product);
      }
      if (mongoAliases.length > 0) {
        aliases = mongoAliases.map(({ _id, ...rest }) => rest as ProductAlias);
      }
    }

    // Steps 2, 3, 4: Verify payment status, read shipping method, classify Store Pickup vs Courier Delivery
    const eligibility = await evaluateWooOrderCourierEligibility({
      rawOrderObj: workingRaw,
      catalog,
      apiConfig,
      existingOrderDoc: resolved.existingOrder,
      skipWooRestCheck: true,
    });

    const effectiveRaw = eligibility.effectiveRawOrderObj || workingRaw;
    const billing = effectiveRaw?.billing || {};
    const shipping = effectiveRaw?.shipping || {};
    const firstName =
      shipping.first_name || billing.first_name || resolved.existingOrder?.customerName || 'Online';
    const lastName = shipping.last_name || billing.last_name || '';
    const customerName =
      `${firstName} ${lastName}`.trim() || resolved.existingOrder?.customerName || 'Online Customer';
    const rawPhone = String(
      billing.phone ||
        shipping.phone ||
        effectiveRaw?.customer_phone ||
        resolved.existingOrder?.customerPhone ||
        ''
    ).trim();
    const phoneResolution = resolveCustomerSmsPhone({
      billingPhone: billing.phone,
      shippingPhone: shipping.phone,
      fallbackPhone: rawPhone,
    });
    const customerPhone =
      phoneResolution.formattedPhone || rawPhone || resolved.existingOrder?.customerPhone || '';
    const deliveryAddress =
      String(
        shipping.address_1 ||
          billing.address_1 ||
          effectiveRaw?.shipping_address ||
          resolved.existingOrder?.deliveryAddress ||
          ''
      ).trim() ||
      eligibility.shippingMethodTitle ||
      'Delivery Address';
    const city = String(
      shipping.city || billing.city || resolved.existingOrder?.city || 'Colombo'
    ).trim();
    const state = String(shipping.state || billing.state || '').trim();
    const grossTotal =
      parseFloat(effectiveRaw?.total || '0') || Number(resolved.existingOrder?.grossTotal || 0);

    const lineItemsRaw: any[] = Array.isArray(effectiveRaw?.line_items)
      ? effectiveRaw.line_items
      : [];
    let hasUnregisteredItems = Boolean(resolved.existingOrder?.hasUnregisteredItems);
    let unregisteredItemsCount = Number(resolved.existingOrder?.unregisteredItemsCount || 0);

    const items: OrderItem[] =
      lineItemsRaw.length > 0
        ? (() => {
            hasUnregisteredItems = false;
            unregisteredItemsCount = 0;
            return lineItemsRaw.map((li: any) => {
              const sku =
                String(li?.sku || '').trim() || `WT-WC-${li?.product_id || li?.id || 'ITEM'}`;
              const name = String(li?.name || 'WooCommerce Product').trim();
              const quantity = Math.max(1, parseInt(li?.quantity, 10) || 1);
              const unitPrice = parseFloat(
                li?.price || (li?.total ? Number(li.total) / quantity : 0) || '0'
              );
              const matched = findBestProductMatch(
                { externalName: name, externalSku: sku, channel: 'woocommerce' },
                catalog,
                aliases
              ).matchedProduct;
              const isDigitalGift = isGiftOrNonPhysicalItem(li, matched);
              const isRegistered = Boolean(
                isDigitalGift ||
                  (matched && typeof matched.costPrice === 'number' && matched.costPrice > 0)
              );
              const costPrice =
                matched && typeof matched.costPrice === 'number' && matched.costPrice > 0
                  ? matched.costPrice
                  : 0;
              if (!isRegistered) {
                hasUnregisteredItems = true;
                unregisteredItemsCount += 1;
              }
              return {
                sku: matched?.sku || sku,
                barcode:
                  matched?.barcode ||
                  `479${Math.floor(1000000000 + Math.random() * 9000000000)}`,
                name,
                quantity,
                unitPrice,
                costPrice,
                isRegistered,
                ...(isDigitalGift ? { isDigitalGift: true } : {}),
              };
            });
          })()
        : Array.isArray(resolved.existingOrder?.items) && resolved.existingOrder.items.length > 0
        ? resolved.existingOrder.items
        : [
            {
              sku: 'WT-WC-DIRECT',
              barcode: '4792038100142',
              name: 'WooCommerce Web Order Item',
              quantity: 1,
              unitPrice: grossTotal,
              costPrice: 0,
              isRegistered: false,
            },
          ];

    const computedTotal =
      grossTotal || items.reduce((s, i) => s + (Number(i.unitPrice) || 0) * (Number(i.quantity) || 1), 0);
    const costOfGoods = items.reduce(
      (s, i) => s + (Number(i.costPrice) || 0) * (Number(i.quantity) || 1),
      0
    );

    const rawPayment = String(
      effectiveRaw?.payment_method ||
        effectiveRaw?.payment_method_title ||
        resolved.existingOrder?.paymentGateway ||
        'card'
    ).toLowerCase();
    let paymentGateway = resolved.existingOrder?.paymentGateway || 'card_online';
    let paymentGatewayName =
      effectiveRaw?.payment_method_title ||
      resolved.existingOrder?.paymentGatewayName ||
      'Online Card Payment';
    let gatewayFeePercent = resolved.existingOrder?.gatewayFeePercent ?? 3.0;

    if (eligibility.isCod) {
      paymentGateway = 'cash_cod';
      paymentGatewayName = 'Cash on Delivery (COD)';
      gatewayFeePercent = 0.0;
    } else if (rawPayment.includes('payzy')) {
      paymentGateway = 'payzy';
      paymentGatewayName = 'Payzy BNPL';
      gatewayFeePercent = 12.0;
    } else if (rawPayment.includes('koko')) {
      paymentGateway = 'koko';
      paymentGatewayName = 'Koko Pay (3x Installments)';
      gatewayFeePercent = 12.0;
    } else if (rawPayment.includes('mintpay')) {
      paymentGateway = 'mintpay';
      paymentGatewayName = 'Mintpay (Pay in 3)';
      gatewayFeePercent = 12.0;
    } else if (rawPayment.includes('onepay')) {
      paymentGateway = 'onepay';
      paymentGatewayName = 'OnePay Sri Lanka';
      gatewayFeePercent = 3.0;
    } else if (rawPayment.includes('payhere')) {
      paymentGateway = 'payhere';
      paymentGatewayName = 'PayHere Online Gateway';
      gatewayFeePercent = 3.0;
    } else if (rawPayment.includes('bacs')) {
      paymentGateway = 'bank_transfer';
      paymentGatewayName = effectiveRaw?.payment_method_title || 'Direct Bank Transfer';
      gatewayFeePercent = 0.0;
    }

    const gatewayFeeAmount = Math.round((computedTotal * gatewayFeePercent) / 100);
    const rawShippingTotal = Number(effectiveRaw?.shipping_total);
    const courierFee =
      eligibility.courierStatus === 'COURIER_NOT_REQUIRED' ||
      !eligibility.paymentTruth.shouldBookCourier
        ? 0
        : !Number.isNaN(rawShippingTotal) && rawShippingTotal > 0
        ? rawShippingTotal
        : eligibility.isCod
        ? 450
        : 350;

    const profitStatus = hasUnregisteredItems ? 'Pending / Inventory Not Found' : 'Calculated';
    const netProfit = hasUnregisteredItems
      ? 0
      : Math.round(computedTotal - costOfGoods - gatewayFeeAmount - courierFee);

    // Step 5: Check whether a Trans Express waybill already exists or can be recovered from unparsed responses
    let unparsedCandidate = extractUnparsedTransExpressTracking(resolved.existingOrder);
    if (!unparsedCandidate) {
      for (const ev of resolved.relatedEvents) {
        const cand = extractUnparsedTransExpressTracking(ev);
        if (cand) {
          unparsedCandidate = cand;
          break;
        }
      }
    }

    const existingTracking =
      resolved.existingWaybill?.trackingNumber ||
      (resolved.existingOrder?.waybillGenerated ? resolved.existingOrder?.waybillNumber : undefined) ||
      unparsedCandidate ||
      undefined;

    // Step 6: Check whether an SMS tracking notification was already sent
    const sentSmsDoc = resolved.smsNotifications.find((s) => s.status === 'SENT');
    const smsAlreadySent = Boolean(
      sentSmsDoc ||
        resolved.existingWaybill?.smsStatus === 'SENT' ||
        resolved.existingOrder?.smsConfirmationSent ||
        resolved.existingOrder?.smsStatus === 'SENT'
    );
    const existingSmsStatus = sentSmsDoc
      ? 'SENT'
      : resolved.existingWaybill?.smsStatus || resolved.existingOrder?.smsStatus || 'PENDING';
    const existingSmsCampaignId =
      sentSmsDoc?.campaignId ||
      resolved.existingWaybill?.smsCampaignId ||
      resolved.existingOrder?.smsCampaignId;

    const nowIso = new Date().toISOString();
    const diagnostics: WooPaymentDiagnostics = {
      wcOrderId: resolved.wcOrderId,
      paymentMethod: String(effectiveRaw?.payment_method || paymentGateway || 'unknown'),
      paymentMethodTitle: paymentGatewayName,
      wcStatus: eligibility.paymentTruth.wcStatus,
      datePaid: eligibility.paymentTruth.datePaid,
      dateModified: eligibility.paymentTruth.dateModified,
      transactionIdPresent: Boolean(
        eligibility.paymentTruth.transactionId || resolved.existingOrder?.transactionId
      ),
      lastWooSyncAt: nowIso,
      wooRestChecked,
      wooRestConfigured: wooCreds.configured,
      wooRestSource: wooCreds.source,
      wooRestError,
      deliveryMethod: eligibility.shippingMethodTitle || eligibility.shippingMethod || 'unmapped',
      deliveryClassification: eligibility.deliveryClassification,
      finalOmsPaymentClassification: eligibility.paymentTruth.paymentStatusLabel,
      blockedReason: eligibility.paymentTruth.shouldBookCourier
        ? undefined
        : eligibility.paymentTruth.reason,
    };

    // Guard move_to_rebooking_queue if an unbooked/unpaid order could not reach configured WooCommerce REST API
    if (
      action === 'move_to_rebooking_queue' &&
      !effectiveAllowOfflineTest &&
      !existingTracking &&
      wooCreds.configured &&
      !wooRestChecked
    ) {
      return NextResponse.json(
        {
          ok: false,
          wooRestChecked: false,
          wooRestConfigured: true,
          wooRestError,
          diagnostics,
          error: `Unable to verify latest payment status for WooCommerce order #${resolved.wcOrderId}: ${wooRestError}.`,
        },
        { status: 502 }
      );
    }

    const baseOrderFields: Order = {
      ...(resolved.existingOrder || {}),
      id: resolved.stableOrderId,
      invoiceNumber: resolved.invoiceNumber,
      wcOrderId: resolved.wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      wcDateModified: eligibility.paymentTruth.dateModified,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone,
      deliveryAddress,
      city,
      items,
      grossTotal: computedTotal,
      platformFeePercent: 0,
      platformFeeAmount: 0,
      gatewayFeePercent,
      gatewayFeeAmount,
      courierFee,
      costOfGoods,
      netProfit,
      profitStatus,
      hasUnregisteredItems,
      unregisteredItemsCount,
      status: eligibility.paymentTruth.omsOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId:
        eligibility.paymentTruth.transactionId || resolved.existingOrder?.transactionId,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierCodAmount: eligibility.codAmount,
      waybillBookingRef: resolved.bookingRef,
      lastWooRestCheckAt: nowIso,
      lastWooRestVerified: wooRestChecked,
      paymentDiagnostics: diagnostics,
      rebookingCheckedAt: nowIso,
      createdAt:
        resolved.existingOrder?.createdAt ||
        effectiveRaw?.date_created ||
        resolved.webhookEventDoc?.receivedAt ||
        nowIso,
      updatedAt: nowIso,
    };

    const persistOrderAndEvents = async (params: {
      updatedOrder: Order;
      recoveredWaybill?: TransExpressWaybill | null;
      unsetOrderKeys?: string[];
      eventPatch: Record<string, any>;
      eventUnsetKeys?: string[];
    }) => {
      const db = mongoConn?.db;
      const store = getServerStore();
      store.webhookEvents.forEach((ev) => {
        if (
          (params.updatedOrder.invoiceNumber &&
            ev.invoiceNumber === params.updatedOrder.invoiceNumber) ||
          (params.updatedOrder.id && ev.orderId === params.updatedOrder.id)
        ) {
          Object.assign(ev, params.eventPatch);
          if (Array.isArray(params.eventUnsetKeys)) {
            for (const key of params.eventUnsetKeys) {
              delete (ev as any)[key];
            }
          }
        }
      });

      if (db) {
        await db.collection('orders').updateOne(
          { $or: [{ id: params.updatedOrder.id }, { invoiceNumber: params.updatedOrder.invoiceNumber }] },
          buildSafeMongoUpdate(params.updatedOrder, params.unsetOrderKeys || []),
          { upsert: true }
        );
        if (params.recoveredWaybill) {
          await db.collection('waybills').updateOne(
            {
              $or: [
                { id: params.recoveredWaybill.id },
                { trackingNumber: params.recoveredWaybill.trackingNumber },
                { bookingRef: resolved.bookingRef },
              ],
            },
            buildSafeMongoUpdate(params.recoveredWaybill),
            { upsert: true }
          );
        }
        if (params.updatedOrder.invoiceNumber || resolved.wcOrderId) {
          const evtOrFilter: any[] = [
            ...(params.updatedOrder.invoiceNumber
              ? [{ invoiceNumber: params.updatedOrder.invoiceNumber }]
              : []),
            { orderId: params.updatedOrder.id },
            ...(resolved.wcOrderId
              ? [
                  { 'rawPayload.id': resolved.wcOrderId },
                  ...(Number.isFinite(Number(resolved.wcOrderId))
                    ? [{ 'rawPayload.id': Number(resolved.wcOrderId) }]
                    : []),
                ]
              : []),
          ];
          await db
            .collection('webhook_events')
            .updateMany(
              { $or: evtOrFilter },
              buildSafeMongoUpdate(params.eventPatch, params.eventUnsetKeys || [])
            )
            .catch(() => {});
        }
      }

      saveServerOrder(params.updatedOrder);
      await saveOrder(params.updatedOrder);
      if (params.recoveredWaybill) {
        saveServerWaybill(params.recoveredWaybill);
        await saveWaybill(params.recoveredWaybill);
        broadcastLiveUpdate({
          type: 'waybill_saved',
          waybill: params.recoveredWaybill,
          timestamp: nowIso,
        });
      }
      broadcastLiveUpdate({
        type: 'order_saved',
        order: params.updatedOrder,
        timestamp: nowIso,
      });
    };

    // Decision A: Waybill already exists (or unparsed tracking recovered) -> Link cleanly & prevent duplicate booking
    if (existingTracking) {
      let linkedWaybill: TransExpressWaybill | null = resolved.existingWaybill || null;
      if (!linkedWaybill) {
        const geo = resolveSriLankaLocation({
          city,
          state,
          address: deliveryAddress,
          explicitCityId: shipping.city_id || billing.city_id || effectiveRaw?.city_id,
        });
        linkedWaybill = {
          id: resolved.existingOrder?.waybillId || existingTracking,
          orderId: resolved.stableOrderId,
          wcOrderId: resolved.wcOrderId,
          bookingRef: resolved.bookingRef,
          trackingNumber: existingTracking,
          recipientName: customerName,
          recipientPhone: normalizeTransExpressPhone(customerPhone) || customerPhone,
          destination: `${deliveryAddress}, ${city}`,
          district: geo.district,
          cityId: geo.cityId,
          codAmount: eligibility.codAmount,
          weightKg: eligibility.weightKg,
          status: 'Queued',
          bookingDate: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })}`,
          courierNotes: `Linked Trans Express Waybill (${existingTracking}). Order #${resolved.wcOrderId}.`,
          labelPrinted: false,
          attemptCount: Number(resolved.existingOrder?.waybillAttempts || 1),
          smsStatus: existingSmsStatus,
          smsCampaignId: existingSmsCampaignId,
          smsRecipient: phoneResolution.formattedPhone || customerPhone,
          labelSource: 'internal_dispatch_document',
          itemsManifest: items
            .filter((i) => !i.isDigitalGift)
            .map((i) => ({
              sku: i.sku,
              name: i.name,
              quantity: i.quantity,
              unitPrice: i.unitPrice,
            })),
        };
      }

      const reasonMsg = `Existing waybill ${existingTracking} linked cleanly (duplicate booking prevented). Tracking SMS status: ${
        smsAlreadySent ? 'already sent' : existingSmsStatus
      }.`;

      const linkedOrder: Order = {
        ...baseOrderFields,
        courierDecision: eligibility.decision,
        courierDecisionReason: eligibility.reason,
        courierStatus: 'BOOKED',
        waybillGenerated: true,
        waybillNumber: existingTracking,
        waybillId: linkedWaybill.id,
        transExpressTrackingNumber: existingTracking,
        waybillError: undefined,
        courierSkipReason: undefined,
        smsConfirmationSent: smsAlreadySent,
        smsStatus: existingSmsStatus,
        smsCampaignId: existingSmsCampaignId,
        rebookingStatus: 'ALREADY_BOOKED',
        rebookingReason: reasonMsg,
      };

      await persistOrderAndEvents({
        updatedOrder: linkedOrder,
        recoveredWaybill: resolved.existingWaybill ? null : linkedWaybill,
        unsetOrderKeys: ['waybillError', 'courierSkipReason'],
        eventPatch: {
          status: 'success',
          orderId: linkedOrder.id,
          orderStatus: linkedOrder.status,
          resolvedOrderStatus: linkedOrder.status,
          courierStatus: 'BOOKED',
          courierDecision: linkedOrder.courierDecision,
          waybillId: linkedWaybill.id,
          waybillNumber: existingTracking,
          smsSent: smsAlreadySent,
          smsStatus: existingSmsStatus,
          smsCampaignId: existingSmsCampaignId,
          rebookingStatus: 'ALREADY_BOOKED',
          rebookingReason: reasonMsg,
          reconciledAt: nowIso,
        },
        eventUnsetKeys: ['skipReason', 'courierSkipReason', 'errorMessage', 'waybillError'],
      });

      return NextResponse.json({
        ok: true,
        outcome: 'ALREADY_BOOKED',
        eligibleForRebooking: false,
        duplicatePrevented: true,
        existingTrackingNumber: existingTracking,
        smsAlreadySent,
        smsStatus: existingSmsStatus,
        wooRestChecked,
        wooRestError,
        diagnostics,
        message: reasonMsg,
        order: linkedOrder,
        waybill: linkedWaybill,
      });
    }

    // Decision B: Store Pickup / Pure Digital Gift / Cancelled / Refunded -> COURIER_NOT_REQUIRED (never queued)
    if (!eligibility.eligible && eligibility.courierStatus === 'COURIER_NOT_REQUIRED') {
      const reasonMsg =
        eligibility.reason ||
        `Courier not required (${eligibility.decision || eligibility.paymentTruth.wcStatus}). Not added to Rebooking Queue.`;
      const excludedOrder: Order = {
        ...baseOrderFields,
        courierFee: 0,
        courierCodAmount: 0,
        courierDecision: eligibility.decision,
        courierDecisionReason: reasonMsg,
        courierStatus: 'COURIER_NOT_REQUIRED',
        courierSkipReason: reasonMsg,
        waybillGenerated: false,
        waybillNumber: undefined,
        waybillId: undefined,
        transExpressTrackingNumber: undefined,
        waybillError: undefined,
        rebookingStatus: 'EXCLUDED_NOT_REQUIRED',
        rebookingReason: reasonMsg,
      };

      await persistOrderAndEvents({
        updatedOrder: excludedOrder,
        unsetOrderKeys: ['waybillError', 'waybillNumber', 'waybillId', 'transExpressTrackingNumber'],
        eventPatch: {
          status: 'success',
          orderId: excludedOrder.id,
          orderStatus: excludedOrder.status,
          resolvedOrderStatus: excludedOrder.status,
          courierStatus: 'COURIER_NOT_REQUIRED',
          courierDecision: excludedOrder.courierDecision,
          shippingMethod: eligibility.shippingMethod,
          shippingMethodTitle: eligibility.shippingMethodTitle,
          skipReason: reasonMsg,
          courierSkipReason: reasonMsg,
          rebookingStatus: 'EXCLUDED_NOT_REQUIRED',
          rebookingReason: reasonMsg,
          reconciledAt: nowIso,
          ...(wooRestChecked ? { rawPayload: effectiveRaw } : {}),
        },
        eventUnsetKeys: ['errorMessage', 'waybillError'],
      });

      return NextResponse.json({
        ok: true,
        outcome: 'COURIER_NOT_REQUIRED',
        eligibleForRebooking: false,
        smsAlreadySent,
        smsStatus: existingSmsStatus,
        wooRestChecked,
        wooRestError,
        diagnostics,
        message: reasonMsg,
        order: excludedOrder,
      });
    }

    // Decision C: Payment Still Pending / On-Hold -> Keep PENDING_PAYMENT & explain clearly
    if (!eligibility.paymentTruth.shouldBookCourier) {
      const reasonMsg = `${eligibility.paymentTruth.reason} Order remains in PENDING_PAYMENT and cannot be booked until payment completes in WooCommerce.`;
      const pendingOrder: Order = {
        ...baseOrderFields,
        courierDecision: 'UNPAID_SKIPPED',
        courierDecisionReason: reasonMsg,
        courierStatus: 'PENDING_PAYMENT',
        courierSkipReason: eligibility.paymentTruth.reason,
        waybillGenerated: false,
        rebookingStatus: 'BLOCKED_PENDING_PAYMENT',
        rebookingReason: reasonMsg,
      };

      await persistOrderAndEvents({
        updatedOrder: pendingOrder,
        eventPatch: {
          status: 'skipped',
          orderId: pendingOrder.id,
          orderStatus: pendingOrder.status,
          resolvedOrderStatus: pendingOrder.status,
          courierStatus: 'PENDING_PAYMENT',
          courierDecision: 'UNPAID_SKIPPED',
          shippingMethod: eligibility.shippingMethod,
          shippingMethodTitle: eligibility.shippingMethodTitle,
          skipReason: eligibility.paymentTruth.reason,
          courierSkipReason: eligibility.paymentTruth.reason,
          rebookingStatus: 'BLOCKED_PENDING_PAYMENT',
          rebookingReason: reasonMsg,
        },
      });

      return NextResponse.json({
        ok: true,
        blocked: action === 'move_to_rebooking_queue',
        outcome: 'PENDING_PAYMENT',
        eligibleForRebooking: false,
        smsAlreadySent,
        smsStatus: existingSmsStatus,
        wooRestChecked,
        wooRestError,
        diagnostics,
        message: reasonMsg,
        order: pendingOrder,
      });
    }

    // Decision D: Unknown Shipping Method -> Mark MANUAL_REVIEW
    if (!eligibility.eligible && eligibility.courierStatus === 'MANUAL_REVIEW') {
      const reasonMsg = `${eligibility.reason} Marked as MANUAL_REVIEW for admin shipping inspection.`;
      const reviewOrder: Order = {
        ...baseOrderFields,
        courierDecision: 'MANUAL_REVIEW',
        courierDecisionReason: reasonMsg,
        courierStatus: 'MANUAL_REVIEW',
        courierSkipReason: eligibility.reason,
        waybillGenerated: false,
        rebookingStatus: 'MANUAL_REVIEW',
        rebookingReason: reasonMsg,
      };

      await persistOrderAndEvents({
        updatedOrder: reviewOrder,
        eventPatch: {
          status: 'processing',
          orderId: reviewOrder.id,
          orderStatus: reviewOrder.status,
          resolvedOrderStatus: reviewOrder.status,
          courierStatus: 'MANUAL_REVIEW',
          courierDecision: 'MANUAL_REVIEW',
          shippingMethod: eligibility.shippingMethod,
          shippingMethodTitle: eligibility.shippingMethodTitle,
          rebookingStatus: 'MANUAL_REVIEW',
          rebookingReason: reasonMsg,
          reconciledAt: nowIso,
        },
        eventUnsetKeys: ['skipReason', 'courierSkipReason', 'errorMessage'],
      });

      return NextResponse.json({
        ok: true,
        outcome: 'MANUAL_REVIEW',
        eligibleForRebooking: false,
        smsAlreadySent,
        smsStatus: existingSmsStatus,
        wooRestChecked,
        wooRestError,
        diagnostics,
        message: reasonMsg,
        order: reviewOrder,
      });
    }

    // Decision E: Payment Confirmed (or COD in processing/completed) + Courier Delivery + NO Waybill exists
    if (action === 'move_to_rebooking_queue') {
      const reasonMsg = `Payment verified (${eligibility.paymentTruth.paymentStatusLabel} · ${eligibility.paymentTruth.wcStatus}) & Courier Delivery (${eligibility.shippingMethodTitle || eligibility.shippingMethod}). Moved to Trans Express Rebooking Queue.`;
      const queuedOrder: Order = {
        ...baseOrderFields,
        courierDecision: 'COURIER_DELIVERY',
        courierDecisionReason: eligibility.reason,
        courierStatus: 'READY_FOR_REBOOKING',
        courierSkipReason: undefined,
        waybillGenerated: false,
        rebookingStatus: 'READY_FOR_REBOOKING',
        rebookingReason: reasonMsg,
        rebookingRequestedAt: nowIso,
      };

      await persistOrderAndEvents({
        updatedOrder: queuedOrder,
        unsetOrderKeys: ['courierSkipReason'],
        eventPatch: {
          status: 'success',
          orderId: queuedOrder.id,
          orderStatus: queuedOrder.status,
          resolvedOrderStatus: queuedOrder.status,
          courierStatus: 'READY_FOR_REBOOKING',
          courierDecision: 'COURIER_DELIVERY',
          shippingMethod: eligibility.shippingMethod,
          shippingMethodTitle: eligibility.shippingMethodTitle,
          rebookingStatus: 'READY_FOR_REBOOKING',
          rebookingReason: reasonMsg,
          reconciledAt: nowIso,
          ...(wooRestChecked ? { rawPayload: effectiveRaw } : {}),
        },
        eventUnsetKeys: ['skipReason', 'courierSkipReason', 'errorMessage'],
      });

      return NextResponse.json({
        ok: true,
        outcome: 'READY_FOR_REBOOKING',
        eligibleForRebooking: true,
        smsAlreadySent,
        smsStatus: existingSmsStatus,
        wooRestChecked,
        wooRestError,
        diagnostics,
        message: reasonMsg,
        order: queuedOrder,
      });
    }

    // action === 'recheck_payment' for an eligible paid Courier Delivery order without waybill yet:
    // Mark as READY_FOR_REBOOKING so it immediately enters / is allowed in the Rebooking Queue.
    const nextCourierStatus: Order['courierStatus'] =
      resolved.existingOrder?.courierStatus === 'FAILED' ||
      resolved.existingOrder?.courierStatus === 'INDETERMINATE_TIMEOUT'
        ? resolved.existingOrder.courierStatus
        : 'READY_FOR_REBOOKING';

    const recheckMsg = `WooCommerce payment confirmed (${eligibility.paymentTruth.paymentStatusLabel} · ${eligibility.paymentTruth.wcStatus}). Delivery: ${
      eligibility.shippingMethodTitle || eligibility.shippingMethod
    }. Eligible for Rebooking Queue.`;

    const syncedEligibleOrder: Order = {
      ...baseOrderFields,
      courierDecision: 'COURIER_DELIVERY',
      courierDecisionReason: eligibility.reason,
      courierStatus: nextCourierStatus,
      courierSkipReason: undefined,
      waybillGenerated: false,
      rebookingStatus: 'READY_FOR_REBOOKING',
      rebookingReason: recheckMsg,
      rebookingRequestedAt: resolved.existingOrder?.rebookingRequestedAt || nowIso,
    };

    await persistOrderAndEvents({
      updatedOrder: syncedEligibleOrder,
      unsetOrderKeys: ['courierSkipReason'],
      eventPatch: {
        status: 'success',
        orderId: syncedEligibleOrder.id,
        orderStatus: syncedEligibleOrder.status,
        resolvedOrderStatus: syncedEligibleOrder.status,
        courierStatus: nextCourierStatus,
        courierDecision: 'COURIER_DELIVERY',
        shippingMethod: eligibility.shippingMethod,
        shippingMethodTitle: eligibility.shippingMethodTitle,
        rebookingStatus: 'READY_FOR_REBOOKING',
        rebookingReason: recheckMsg,
        reconciledAt: nowIso,
        ...(wooRestChecked ? { rawPayload: effectiveRaw } : {}),
      },
      eventUnsetKeys: ['skipReason', 'courierSkipReason', 'errorMessage'],
    });

    return NextResponse.json({
      ok: true,
      outcome: 'PAYMENT_CONFIRMED_ELIGIBLE',
      eligibleForRebooking: true,
      smsAlreadySent,
      smsStatus: existingSmsStatus,
      wooRestChecked,
      wooRestError,
      diagnostics,
      message: recheckMsg,
      order: syncedEligibleOrder,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Rebooking verification failed.' },
      { status: 500 }
    );
  }
}
