import { connectToMongoDB, isMongoConfigured } from '@/lib/mongodb';
import {
  getApiConfig,
  getProducts,
  saveOrder,
  saveWaybill,
  saveWebhookEvent,
} from '@/lib/db';
import {
  broadcastLiveUpdate,
  getServerStore,
  saveServerOrder,
  saveServerWaybill,
  saveServerWebhookEvent,
} from '@/lib/serverStore';
import { findBestProductMatch } from '@/lib/productMatching';
import { formatSriLankanPhone } from '@/lib/phoneUtils';
import {
  bookTransExpressWaybill,
  normalizeTransExpressPhone,
  readServerApiConfigFromMongo,
  resolveSriLankaLocation,
} from '@/lib/transExpress';
import {
  evaluateWooOrderCourierEligibility,
  isGiftOrNonPhysicalItem,
} from '@/lib/wooEligibility';
import { normalizeWooPaymentGateway } from '@/lib/deliveryClassifier';
import {
  extractUnparsedTransExpressTracking,
  findExistingWooOrderDoc,
  resolveWooRestCredentials,
} from '@/lib/wooPaymentSync';
import {
  resolveCustomerSmsPhone,
  sendTransExpressTrackingSms,
} from '@/lib/trackingSms';
import {
  ApiIntegrationConfig,
  Order,
  OrderItem,
  OrderStatus,
  Product,
  ProductAlias,
  TransExpressWaybill,
  WebhookEvent,
  WooPaymentDiagnostics,
} from '@/types';

const inFlightBookingLocks = new Set<string>();
const perOrderExecutionQueue = new Map<string, Promise<unknown>>();

export interface ProcessWooOrderOptions {
  rawOrderObj: any;
  source: 'woocommerce' | 'manual_sync';
  eventTopic: string;
  signatureReason?: string;
  isManualRetry?: boolean;
  allowManualReviewOverride?: boolean;
  existingOrderDoc?: any;
  endpointOverrideUrl?: string;
  smsEndpointOverrideUrl?: string;
  wooRestBaseOverride?: string;
  skipWooRestCheck?: boolean;
  forceWooRestCheck?: boolean;
  webhookSignatureVerified?: boolean;
  webhookMeta?: {
    wcWebhookId?: string;
    wcDeliveryId?: string;
    wcSource?: string;
  };
}

export interface ProcessWooOrderResult {
  action:
    | 'skipped_unpaid_or_status'
    | 'status_synced'
    | 'excluded_not_required'
    | 'manual_review'
    | 'already_booked'
    | 'recovered_existing_waybill'
    | 'booked'
    | 'failed';
  reason?: string;
  order?: Order;
  waybill?: TransExpressWaybill | null;
  webhookEvent?: WebhookEvent;
  smsSent: boolean;
  smsStatus?: 'PENDING' | 'SENT' | 'FAILED';
  smsRecipient: string;
  smsMessageId?: string;
  smsCampaignId?: string;
  smsError?: string;
  smsDuplicatePrevented?: boolean;
  atlasConnected: boolean;
  mongoDbName: string;
  endpointUsed?: string;
}

function buildSafeMongoUpdate(
  doc: Record<string, any>,
  unsetKeys: string[] = []
): { $set: Record<string, any>; $unset?: Record<string, string> } {
  const unsetSet = new Set(unsetKeys);
  const setObj: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc || {})) {
    if (k === '_id') continue;
    if (unsetSet.has(k)) continue;
    if (v === undefined) continue;
    setObj[k] = v;
  }
  if (unsetSet.size === 0) {
    return { $set: setObj };
  }
  const unsetObj: Record<string, string> = {};
  for (const k of unsetSet) {
    unsetObj[k] = '';
  }
  return { $set: setObj, $unset: unsetObj };
}

function normalizeWooTimestamp(
  existingVal: unknown,
  dateGmt: unknown,
  dateLocal: unknown,
  fallbackIso: string
): string {
  if (existingVal instanceof Date && !Number.isNaN(existingVal.getTime())) {
    return existingVal.toISOString();
  }
  if (typeof existingVal === 'string' && existingVal.trim()) {
    const parsed = Date.parse(existingVal.trim());
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }

  const gmtStr = typeof dateGmt === 'string' ? dateGmt.trim() : '';
  if (gmtStr) {
    const withTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(gmtStr) ? gmtStr : `${gmtStr}Z`;
    const parsedGmt = Date.parse(withTz);
    if (!Number.isNaN(parsedGmt)) return new Date(parsedGmt).toISOString();
  }

  const localStr = typeof dateLocal === 'string' ? dateLocal.trim() : '';
  if (localStr) {
    const parsedLocal = Date.parse(localStr);
    if (!Number.isNaN(parsedLocal)) return new Date(parsedLocal).toISOString();
  }

  return fallbackIso;
}

async function resolveHistoricalSkippedWebhookEvents(params: {
  mongoConn: Awaited<ReturnType<typeof connectToMongoDB>>;
  invoiceNumber: string;
  orderId: string;
  orderStatus: string;
  courierStatus?: string;
  courierDecision?: string;
  isPaid?: boolean;
  waybillId?: string;
  waybillNumber?: string;
  smsSent?: boolean;
  smsStatus?: Order['smsStatus'];
  smsRecipient?: string;
  smsCampaignId?: string;
  reason?: string;
  rawPayload?: any;
}) {
  const reconciledAt = new Date().toISOString();
  const isNowBooked = Boolean(params.waybillNumber);

  const patch: Partial<WebhookEvent> = {
    orderId: params.orderId,
    resolvedOrderStatus: params.orderStatus,
    orderStatus: params.orderStatus,
    courierStatus: params.courierStatus,
    courierDecision: params.courierDecision,
    reconciledAt,
  };

  if (params.rawPayload && typeof params.rawPayload === 'object') {
    patch.rawPayload = params.rawPayload;
  }

  let unsetFields: string[] = [];

  if (isNowBooked) {
    patch.status = 'success';
    patch.waybillId = params.waybillId;
    patch.waybillNumber = params.waybillNumber;
    patch.skipReason = undefined;
    patch.courierSkipReason = undefined;
    patch.errorMessage = undefined;
    unsetFields = ['skipReason', 'courierSkipReason', 'errorMessage', 'waybillError'];
    if (params.smsSent !== undefined) patch.smsSent = params.smsSent;
    if (params.smsStatus) patch.smsStatus = params.smsStatus;
    if (params.smsRecipient) patch.smsRecipient = params.smsRecipient;
    if (params.smsCampaignId) {
      patch.smsCampaignId = params.smsCampaignId;
      patch.smsMessageId = params.smsCampaignId;
    }
  } else if (params.courierStatus === 'COURIER_NOT_REQUIRED') {
    patch.status = 'success';
    patch.skipReason = params.reason;
    patch.courierSkipReason = params.reason;
    unsetFields = ['errorMessage'];
  } else if (params.isPaid) {
    patch.status = params.courierStatus === 'FAILED' ? 'failed' : 'success';
    patch.skipReason = undefined;
    patch.courierSkipReason = undefined;
    unsetFields = ['skipReason', 'courierSkipReason', 'errorMessage'];
  }

  // Update process-local serverStore events too
  const store = getServerStore();
  store.webhookEvents.forEach((ev) => {
    if (
      (ev.invoiceNumber === params.invoiceNumber || ev.orderId === params.orderId) &&
      (ev.status === 'skipped' || (isNowBooked && !ev.waybillNumber))
    ) {
      Object.assign(ev, patch);
      if (isNowBooked || params.isPaid) {
        delete ev.skipReason;
        delete ev.courierSkipReason;
        delete ev.errorMessage;
        if (isNowBooked) delete ev.waybillError;
      }
    }
  });

  if (params.mongoConn) {
    const filter = {
      $or: [{ invoiceNumber: params.invoiceNumber }, { orderId: params.orderId }],
      status: 'skipped',
    };
    const updateOp =
      unsetFields.length > 0
        ? buildSafeMongoUpdate(patch, unsetFields)
        : buildSafeMongoUpdate(patch);
    await params.mongoConn.db
      .collection('webhook_events')
      .updateMany(filter, updateOp)
      .catch(() => {});
  }
}

export async function processWooOrderWithCourier(
  opts: ProcessWooOrderOptions
): Promise<ProcessWooOrderResult> {
  const rawId =
    opts.rawOrderObj?.id ??
    opts.rawOrderObj?.order_id ??
    opts.rawOrderObj?.number ??
    opts.existingOrderDoc?.wcOrderId;

  const normalizedId = rawId !== undefined && rawId !== null
    ? String(rawId).trim().replace(/^#/, '')
    : '';

  if (!normalizedId || normalizedId === 'undefined' || normalizedId === 'null') {
    if (opts.source === 'woocommerce') {
      throw new Error('Missing WooCommerce order ID in webhook payload.');
    }
  }

  const queueKey = normalizedId || `manual-${Date.now()}`;
  const previousRun = perOrderExecutionQueue.get(queueKey) || Promise.resolve();

  const currentRun = previousRun
    .catch(() => undefined)
    .then(() => processWooOrderWithCourierImpl(opts, normalizedId));

  perOrderExecutionQueue.set(queueKey, currentRun);

  try {
    return await currentRun;
  } finally {
    if (perOrderExecutionQueue.get(queueKey) === currentRun) {
      perOrderExecutionQueue.delete(queueKey);
    }
  }
}

async function processWooOrderWithCourierImpl(
  opts: ProcessWooOrderOptions,
  resolvedWcOrderId: string
): Promise<ProcessWooOrderResult> {
  const receivedAt = new Date().toISOString();
  const { rawOrderObj, source, eventTopic, signatureReason, isManualRetry } = opts;

  const wcOrderId =
    resolvedWcOrderId ||
    String(Math.floor(10000 + Math.random() * 90000)).trim();
  const invoiceNumber = `WT-WC-${wcOrderId}`;
  const bookingRef = `WT-TE-WC-${wcOrderId}`;

  const mongoApiConfig = await readServerApiConfigFromMongo();
  const fallbackConfig = await getApiConfig().catch(() => ({} as ApiIntegrationConfig));
  const apiConfig: Partial<ApiIntegrationConfig> = {
    ...fallbackConfig,
    ...(mongoApiConfig || {}),
  };

  let mongoConn: Awaited<ReturnType<typeof connectToMongoDB>> = null;
  let catalog: Product[] = await getProducts();
  let aliases: ProductAlias[] = [];
  let existingOrder: any = opts.existingOrderDoc || null;
  let existingWaybill: any = null;

  try {
    mongoConn = await connectToMongoDB();
    if (mongoConn) {
      const db = mongoConn.db;
      const [mongoProducts, mongoAliases, foundOrder, foundWaybill] = await Promise.all([
        db.collection('products').find({}).toArray().catch(() => []),
        db.collection('product_aliases').find({}).toArray().catch(() => []),
        existingOrder
          ? Promise.resolve(existingOrder)
          : findExistingWooOrderDoc(db, wcOrderId),
        db
          .collection('waybills')
          .findOne({
            $or: [
              { bookingRef },
              { wcOrderId },
              { wcOrderId: Number(wcOrderId) },
              { orderId: `ord-wc-${wcOrderId}` },
              { orderId: invoiceNumber },
              ...(existingOrder?.id ? [{ orderId: existingOrder.id }] : []),
              ...(existingOrder?.waybillNumber
                ? [{ trackingNumber: existingOrder.waybillNumber }]
                : []),
            ],
            status: { $ne: 'Failed' },
          })
          .catch(() => null),
      ]);

      if (mongoProducts.length > 0) {
        catalog = mongoProducts.map(({ _id, ...rest }) => rest as Product);
      }
      if (mongoAliases.length > 0) {
        aliases = mongoAliases.map(({ _id, ...rest }) => rest as ProductAlias);
      }
      if (foundOrder) existingOrder = foundOrder;
      if (foundWaybill) existingWaybill = foundWaybill;
    } else if (isMongoConfigured()) {
      throw new Error(
        'MongoDB database is configured but unavailable; refusing to silently discard WooCommerce order.'
      );
    } else {
      const store = getServerStore();
      if (!existingOrder) {
        existingOrder =
          store.orders.find(
            (o) =>
              o.invoiceNumber === invoiceNumber ||
              String(o.wcOrderId || '') === wcOrderId ||
              o.id === `ord-wc-${wcOrderId}` ||
              o.id.startsWith(`ord-wc-${wcOrderId}-`)
          ) || null;
      }
      existingWaybill =
        store.waybills.find(
          (w) =>
            w.bookingRef === bookingRef ||
            String(w.wcOrderId || '') === wcOrderId ||
            w.orderId === invoiceNumber ||
            (existingOrder &&
              (w.orderId === existingOrder.id || w.trackingNumber === existingOrder.waybillNumber))
        ) || null;
    }
  } catch (err: any) {
    if (isMongoConfigured() && !mongoConn) {
      throw err;
    }
    console.warn('[WooCourierPipeline] MongoDB pre-check error:', err?.message || err);
  }

  // Persist atomic baseline order record & receipt log IMMEDIATELY before slow REST/Courier API calls
  // so no incoming WooCommerce webhook order is ever dropped due to timeout or downstream exception.
  const preStableOrderId = existingOrder?.id || `ord-wc-${wcOrderId}`;
  const quickBilling = rawOrderObj?.billing || {};
  const quickShipping = rawOrderObj?.shipping || {};
  const quickCustomerName =
    `${quickShipping.first_name || quickBilling.first_name || 'Online'} ${
      quickShipping.last_name || quickBilling.last_name || 'Customer'
    }`.trim() || 'Online Customer';
  const quickPhone = String(
    quickBilling.phone || quickShipping.phone || rawOrderObj?.customer_phone || ''
  ).trim();
  const quickAddress = String(
    quickShipping.address_1 || quickBilling.address_1 || rawOrderObj?.shipping_address || ''
  ).trim();
  const quickCity = String(quickShipping.city || quickBilling.city || '').trim() || 'Colombo';
  const quickTotal = parseFloat(rawOrderObj?.total || '0') || 0;
  const quickCreatedAt = normalizeWooTimestamp(
    existingOrder?.createdAt,
    rawOrderObj?.date_created_gmt,
    rawOrderObj?.date_created,
    receivedAt
  );

  if (mongoConn) {
    const baselineInsert: Record<string, any> = {
      id: preStableOrderId,
      orderId: preStableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: String(rawOrderObj?.status || 'pending'),
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway: String(rawOrderObj?.payment_method || 'unknown'),
      paymentGatewayName: String(
        rawOrderObj?.payment_method_title || rawOrderObj?.payment_method || 'WooCommerce'
      ),
      customerName: quickCustomerName,
      customerPhone: quickPhone,
      deliveryAddress: quickAddress,
      city: quickCity,
      grossTotal: quickTotal,
      status: 'Pending',
      isPaid: false,
      waybillGenerated: false,
      courierStatus: 'INGESTING',
      createdAt: quickCreatedAt,
    };

    await mongoConn.db.collection('orders').updateOne(
      { $or: [{ id: preStableOrderId }, { invoiceNumber }] },
      {
        $setOnInsert: baselineInsert,
        $set: {
          updatedAt: receivedAt,
          lastWebhookTopic: eventTopic,
          lastWebhookReceivedAt: receivedAt,
          ...(opts.webhookMeta ? { lastWebhookMeta: opts.webhookMeta } : {}),
        },
      },
      { upsert: true }
    );

    await mongoConn.db
      .collection('webhook_logs')
      .insertOne({
        event: 'webhook.received',
        topic: eventTopic,
        wcOrderId,
        orderId: preStableOrderId,
        invoiceNumber,
        wcStatus: String(rawOrderObj?.status || 'unknown'),
        deliveryId: opts.webhookMeta?.wcDeliveryId || null,
        webhookId: opts.webhookMeta?.wcWebhookId || null,
        createdAt: new Date(),
      })
      .catch((logErr: any) => {
        console.warn('[WooCourierPipeline] Non-fatal webhook_logs insert warning:', logErr?.message || logErr);
      });
  }

  // Evaluate eligibility + authoritative WooCommerce REST payment truth
  const eligibility = await evaluateWooOrderCourierEligibility({
    rawOrderObj,
    catalog,
    apiConfig,
    existingOrderDoc: existingOrder,
    allowManualReviewOverride: opts.allowManualReviewOverride,
    wooRestBaseOverride:
      process.env.NODE_ENV !== 'production' ? opts.wooRestBaseOverride : undefined,
    skipWooRestCheck: opts.skipWooRestCheck,
    forceWooRestCheck: opts.forceWooRestCheck,
    webhookSignatureVerified: opts.webhookSignatureVerified,
  });

  const effectiveRaw = eligibility.effectiveRawOrderObj || rawOrderObj;
  const billing = effectiveRaw?.billing || {};
  const shipping = effectiveRaw?.shipping || {};
  const firstName = shipping.first_name || billing.first_name || 'Online';
  const lastName = shipping.last_name || billing.last_name || 'Customer';
  const customerName = `${firstName} ${lastName}`.trim() || 'Online Customer';
  const customerPhone = String(
    billing.phone || shipping.phone || effectiveRaw?.customer_phone || ''
  ).trim();
  const deliveryAddress = String(
    shipping.address_1 || billing.address_1 || effectiveRaw?.shipping_address || ''
  ).trim();
  const city = String(shipping.city || billing.city || '').trim() || 'Colombo';
  const state = String(shipping.state || billing.state || '').trim();
  const grossTotal = parseFloat(effectiveRaw?.total || '0') || 0;

  const stableOrderId = existingOrder?.id || `ord-wc-${wcOrderId}`;
  const lineItemsRaw: any[] = Array.isArray(effectiveRaw?.line_items) ? effectiveRaw.line_items : [];

  let hasUnregisteredItems = false;
  let unregisteredItemsCount = 0;

  const items: OrderItem[] = lineItemsRaw.map((li: any) => {
    const sku = String(li?.sku || '').trim() || `WT-WC-${li?.product_id || li?.id || 'ITEM'}`;
    const name = String(li?.name || 'WooCommerce Product').trim();
    const quantity = Math.max(1, parseInt(li?.quantity, 10) || 1);
    const unitPrice = parseFloat(li?.price || (li?.total ? Number(li.total) / quantity : 0) || '0');

    const matchResult = findBestProductMatch(
      { externalName: name, externalSku: sku, channel: 'woocommerce' },
      catalog,
      aliases
    );
    const matched = matchResult.matchedProduct;
    const availableStock = matched
      ? (matched.stockStore || 0) + (matched.stockWarehouse || 0)
      : 0;

    const isDigitalGift = isGiftOrNonPhysicalItem(li, matched);
    const isRegistered = Boolean(
      isDigitalGift ||
        (matched &&
          typeof matched.costPrice === 'number' &&
          matched.costPrice > 0 &&
          (availableStock >= quantity || existingOrder?.inventoryDeducted))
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
      barcode: matched?.barcode || `479${Math.floor(1000000000 + Math.random() * 9000000000)}`,
      name,
      quantity,
      unitPrice,
      costPrice,
      isRegistered,
      ...(isDigitalGift ? { isDigitalGift: true } : {}),
    };
  });

  if (items.length === 0) {
    hasUnregisteredItems = true;
    unregisteredItemsCount = 1;
    items.push({
      sku: 'WT-WC-DIRECT',
      barcode: '4792038100142',
      name: effectiveRaw?.item_name || 'WooCommerce Web Order Item',
      quantity: 1,
      unitPrice: grossTotal,
      costPrice: 0,
      isRegistered: false,
    });
  }

  const physicalItemsForManifest = items
    .filter((it) => !it.isDigitalGift)
    .map((it) => ({
      sku: it.sku,
      name: it.name,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
    }));

  const computedTotal = grossTotal || items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
  const costOfGoods = items.reduce((s, i) => s + (i.costPrice || 0) * i.quantity, 0);

  const normalizedGw = normalizeWooPaymentGateway(effectiveRaw, eligibility.isCod);
  const paymentGateway = normalizedGw.paymentGateway;
  const paymentGatewayName = normalizedGw.paymentGatewayName;
  const gatewayFeePercent = normalizedGw.gatewayFeePercent;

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

  const authoritativeOrderStatus: OrderStatus = eligibility.paymentTruth.omsOrderStatus;
  const phoneResolution = resolveCustomerSmsPhone({
    billingPhone: billing.phone,
    shippingPhone: shipping.phone,
    fallbackPhone: customerPhone,
  });
  const geo = resolveSriLankaLocation({
    city,
    state,
    address: deliveryAddress,
    explicitCityId: shipping.city_id || billing.city_id || effectiveRaw?.city_id,
  });

  const wooCreds = resolveWooRestCredentials(
    apiConfig,
    process.env.NODE_ENV !== 'production' ? opts.wooRestBaseOverride : undefined
  );
  const paymentDiagnostics: WooPaymentDiagnostics = {
    wcOrderId,
    paymentMethod: String(effectiveRaw?.payment_method || paymentGateway || 'unknown'),
    paymentMethodTitle: paymentGatewayName,
    wcStatus: eligibility.paymentTruth.wcStatus,
    datePaid: eligibility.paymentTruth.datePaid,
    dateModified: eligibility.paymentTruth.dateModified,
    transactionIdPresent: Boolean(
      eligibility.paymentTruth.transactionId || existingOrder?.transactionId
    ),
    lastWooSyncAt: receivedAt,
    wooRestChecked: Boolean(eligibility.verifiedViaWooRest),
    wooRestConfigured: wooCreds.configured,
    wooRestSource: wooCreds.source,
    wooRestError: eligibility.wooRestError,
    deliveryMethod: eligibility.shippingMethodTitle || eligibility.shippingMethod || 'unmapped',
    deliveryClassification: eligibility.deliveryClassification,
    finalOmsPaymentClassification: eligibility.paymentTruth.paymentStatusLabel,
    blockedReason: eligibility.paymentTruth.shouldBookCourier
      ? undefined
      : eligibility.paymentTruth.reason,
  };

  // 1. Unpaid / Pending / On-Hold / Cancelled / Failed / Refunded ->
  //    Synchronize OMS order status accurately without booking Trans Express or sending SMS.
  if (!eligibility.paymentTruth.shouldBookCourier) {
    const hasExistingWaybill = Boolean(
      existingWaybill || (existingOrder?.waybillGenerated && existingOrder?.waybillNumber)
    );
    const isTerminal =
      eligibility.paymentTruth.isFullyRefunded ||
      eligibility.paymentTruth.wcStatus === 'cancelled' ||
      eligibility.paymentTruth.wcStatus === 'failed';

    // Guard against out-of-order / stale pending webhooks downgrading an already-verified paid/booked order
    const existingWasVerifiedPaid = Boolean(
      existingOrder &&
        (existingOrder.isPaid === true ||
          ['Processing', 'Completed', 'Ready for Pickup', 'Delivered'].includes(
            existingOrder.status
          ))
    );
    const incomingModTs = eligibility.paymentTruth.dateModified
      ? Date.parse(eligibility.paymentTruth.dateModified)
      : NaN;
    const existingModTs = existingOrder?.wcDateModified
      ? Date.parse(existingOrder.wcDateModified)
      : NaN;
    const isStaleOutOfOrderPending =
      !isTerminal &&
      (hasExistingWaybill || existingWasVerifiedPaid) &&
      (eventTopic.includes('order.created') ||
        Number.isNaN(incomingModTs) ||
        (!Number.isNaN(existingModTs) && incomingModTs <= existingModTs) ||
        !eligibility.verifiedViaWooRest);

    if (isStaleOutOfOrderPending && existingOrder) {
      const preservedReason = `Ignored stale/out-of-order '${eventTopic}' (${eligibility.paymentTruth.wcStatus}) because OMS already verified ${
        hasExistingWaybill ? `waybill ${existingWaybill?.trackingNumber || existingOrder.waybillNumber}` : existingOrder.paymentStatus || 'Paid'
      }.`;
      const staleEvent: WebhookEvent = {
        id: `evt-stale-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        source,
        event: `${eventTopic} (stale_ignored)`,
        orderId: existingOrder.id,
        invoiceNumber,
        customerName: existingOrder.customerName || customerName,
        customerPhone: existingOrder.customerPhone || phoneResolution.formattedPhone || customerPhone,
        amount: existingOrder.grossTotal ?? computedTotal,
        status: 'success',
        orderStatus: existingOrder.status,
        resolvedOrderStatus: existingOrder.status,
        shippingMethod: existingOrder.shippingMethod || eligibility.shippingMethod,
        shippingMethodTitle: existingOrder.shippingMethodTitle || eligibility.shippingMethodTitle,
        shippingInstanceId: existingOrder.shippingInstanceId || eligibility.shippingInstanceId,
        courierDecision: existingOrder.courierDecision,
        courierStatus: existingOrder.courierStatus,
        waybillId: existingWaybill?.id || existingOrder.waybillId,
        waybillNumber: existingWaybill?.trackingNumber || existingOrder.waybillNumber,
        smsSent: Boolean(existingOrder.smsConfirmationSent),
        smsStatus: existingOrder.smsStatus,
        smsRecipient: existingOrder.smsRecipient,
        smsCampaignId: existingOrder.smsCampaignId,
        rawPayload: effectiveRaw,
        receivedAt,
      };
      saveServerWebhookEvent(staleEvent);
      await saveWebhookEvent(staleEvent);
      if (mongoConn) {
        await mongoConn.db
          .collection('webhook_events')
          .updateOne({ id: staleEvent.id }, buildSafeMongoUpdate(staleEvent), { upsert: true })
          .catch(() => {});
      }
      return {
        action: hasExistingWaybill ? 'already_booked' : 'status_synced',
        reason: preservedReason,
        order: existingOrder as Order,
        waybill: existingWaybill || null,
        webhookEvent: staleEvent,
        smsSent: Boolean(existingOrder.smsConfirmationSent),
        smsStatus: existingOrder.smsStatus,
        smsRecipient: existingOrder.smsRecipient || '',
        smsCampaignId: existingOrder.smsCampaignId,
        smsDuplicatePrevented: Boolean(existingOrder.smsConfirmationSent),
        atlasConnected: Boolean(mongoConn),
        mongoDbName: mongoConn?.db.databaseName || '',
      };
    }

    const skipReason =
      eligibility.reason ||
      `Order status '${eligibility.paymentTruth.wcStatus}' skipped (${eligibility.paymentTruth.paymentStatusLabel}).`;

    const syncedUnpaidOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      wcDateModified: eligibility.paymentTruth.dateModified,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
      deliveryAddress,
      city,
      items,
      grossTotal: computedTotal,
      platformFeePercent: 0,
      platformFeeAmount: 0,
      gatewayFeePercent,
      gatewayFeeAmount,
      courierFee: hasExistingWaybill ? existingOrder?.courierFee ?? courierFee : 0,
      costOfGoods,
      netProfit,
      profitStatus,
      hasUnregisteredItems,
      unregisteredItemsCount,
      status: authoritativeOrderStatus,
      isPaid: false,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId:
        eligibility.paymentTruth.transactionId || existingOrder?.transactionId,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: hasExistingWaybill ? existingOrder?.courierDecision : 'UNPAID_SKIPPED',
      courierDecisionReason: skipReason,
      courierCodAmount: hasExistingWaybill ? existingOrder?.courierCodAmount ?? 0 : 0,
      waybillGenerated: Boolean(hasExistingWaybill),
      waybillNumber: existingWaybill?.trackingNumber || existingOrder?.waybillNumber,
      waybillId: existingWaybill?.id || existingOrder?.waybillId,
      transExpressTrackingNumber:
        existingWaybill?.trackingNumber || existingOrder?.transExpressTrackingNumber,
      courierStatus: hasExistingWaybill
        ? existingOrder?.courierStatus || 'BOOKED'
        : isTerminal
        ? 'COURIER_NOT_REQUIRED'
        : 'PENDING_PAYMENT',
      courierSkipReason: hasExistingWaybill ? undefined : skipReason,
      waybillBookingRef: bookingRef,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
      notes: `Live WooCommerce Order #${wcOrderId} (WC: ${eligibility.paymentTruth.wcStatus}). ${skipReason}`.trim(),
    };

    const syncEvent: WebhookEvent = {
      id: `${isTerminal ? 'evt-sync' : 'evt-skip'}-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: syncedUnpaidOrder.id,
      invoiceNumber,
      customerName,
      customerPhone: syncedUnpaidOrder.customerPhone,
      amount: computedTotal,
      status: isTerminal ? 'success' : 'skipped',
      skipReason,
      orderStatus: authoritativeOrderStatus,
      resolvedOrderStatus: authoritativeOrderStatus,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: syncedUnpaidOrder.courierDecision,
      courierStatus: syncedUnpaidOrder.courierStatus,
      courierSkipReason: skipReason,
      smsSent: false,
      rawPayload: effectiveRaw,
      receivedAt,
      errorMessage: isTerminal ? undefined : skipReason,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('orders').updateOne(
          { $or: [{ id: stableOrderId }, { invoiceNumber }] },
          buildSafeMongoUpdate(syncedUnpaidOrder),
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_events').updateOne(
          { id: syncEvent.id },
          buildSafeMongoUpdate(syncEvent),
          { upsert: true }
        ),
      ]);

      await mongoConn.db
        .collection('webhook_logs')
        .insertOne({
          event: isTerminal ? 'order.status_synced' : 'order.skipped',
          orderId: wcOrderId,
          invoiceNumber,
          status: eligibility.paymentTruth.wcStatus,
          reason: skipReason,
          createdAt: new Date(),
        })
        .catch((logErr: any) => {
          console.warn('[WooCourierPipeline] webhook_logs insert warning:', logErr?.message || logErr);
        });

      if (isTerminal) {
        await resolveHistoricalSkippedWebhookEvents({
          mongoConn,
          invoiceNumber,
          orderId: syncedUnpaidOrder.id,
          orderStatus: authoritativeOrderStatus,
          courierStatus: syncedUnpaidOrder.courierStatus,
          courierDecision: syncedUnpaidOrder.courierDecision,
          reason: skipReason,
          rawPayload: eligibility.verifiedViaWooRest ? effectiveRaw : undefined,
        });
      }
    }

    saveServerOrder(syncedUnpaidOrder);
    await saveOrder(syncedUnpaidOrder);
    saveServerWebhookEvent(syncEvent);
    await saveWebhookEvent(syncEvent);
    broadcastLiveUpdate({
      type: isTerminal ? 'order_saved' : 'webhook_skipped',
      order: syncedUnpaidOrder,
      event: syncEvent,
      timestamp: receivedAt,
    });

    return {
      action: isTerminal ? 'status_synced' : 'skipped_unpaid_or_status',
      reason: skipReason,
      order: syncedUnpaidOrder,
      waybill: existingWaybill || null,
      webhookEvent: syncEvent,
      smsSent: false,
      smsRecipient: syncedUnpaidOrder.customerPhone,
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 2. Check for previously unparsed Trans Express tracking numbers (e.g. WT-WC-9803 with "waybill_id":"BG714451" inside waybillError or webhook_events)
  let unparsedRecoveredTracking =
    !existingWaybill && !(existingOrder?.waybillGenerated && existingOrder?.waybillNumber)
      ? extractUnparsedTransExpressTracking(existingOrder)
      : null;

  if (
    !unparsedRecoveredTracking &&
    !existingWaybill &&
    !(existingOrder?.waybillGenerated && existingOrder?.waybillNumber) &&
    mongoConn
  ) {
    const recentEvts = await mongoConn.db
      .collection('webhook_events')
      .find({
        $or: [{ invoiceNumber }, { orderId: stableOrderId }],
      })
      .sort({ receivedAt: -1 })
      .limit(10)
      .toArray()
      .catch(() => []);
    for (const ev of recentEvts) {
      const candidate = extractUnparsedTransExpressTracking(ev);
      if (candidate) {
        unparsedRecoveredTracking = candidate;
        break;
      }
    }
  }

  if (unparsedRecoveredTracking) {
    const recoveredWaybillId =
      existingOrder?.waybillId || unparsedRecoveredTracking;
    const bookingDate = `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString(
      [],
      { hour: '2-digit', minute: '2-digit' }
    )}`;

    const recoveredWaybill: TransExpressWaybill = {
      id: recoveredWaybillId,
      orderId: stableOrderId,
      wcOrderId,
      bookingRef,
      trackingNumber: unparsedRecoveredTracking,
      recipientName: customerName,
      recipientPhone: normalizeTransExpressPhone(customerPhone) || customerPhone,
      destination: `${deliveryAddress}, ${city}`,
      district: geo.district,
      cityId: geo.cityId,
      codAmount: eligibility.codAmount,
      weightKg: eligibility.weightKg,
      status: 'Queued',
      bookingDate,
      courierNotes: `Recovered Trans Express Waybill (${unparsedRecoveredTracking}). WooCommerce Order #${wcOrderId}. ${paymentGatewayName}`,
      labelPrinted: false,
      attemptCount: Number(existingOrder?.waybillAttempts || 1),
      smsStatus: existingOrder?.smsStatus || 'PENDING',
      smsRecipient: phoneResolution.formattedPhone || customerPhone,
      labelSource: 'internal_dispatch_document',
      itemsManifest: physicalItemsForManifest,
    };

    const recoveredOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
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
      status: authoritativeOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId: eligibility.paymentTruth.transactionId || existingOrder?.transactionId,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierDecisionReason: eligibility.reason,
      courierCodAmount: eligibility.codAmount,
      waybillGenerated: true,
      waybillNumber: unparsedRecoveredTracking,
      waybillId: recoveredWaybill.id,
      transExpressTrackingNumber: unparsedRecoveredTracking,
      waybillError: undefined,
      courierStatus: 'BOOKED',
      courierSkipReason: undefined,
      waybillBookingRef: bookingRef,
      wcDateModified: eligibility.paymentTruth.dateModified,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('orders').updateOne(
          { $or: [{ id: stableOrderId }, { invoiceNumber }] },
          buildSafeMongoUpdate(recoveredOrder, ['waybillError', 'courierSkipReason']),
          { upsert: true }
        ),
        mongoConn.db.collection('waybills').updateOne(
          {
            $or: [
              { id: recoveredWaybill.id },
              { trackingNumber: recoveredWaybill.trackingNumber },
              { bookingRef },
            ],
          },
          buildSafeMongoUpdate(recoveredWaybill),
          { upsert: true }
        ),
      ]);
    }

    saveServerOrder(recoveredOrder);
    await saveOrder(recoveredOrder);
    saveServerWaybill(recoveredWaybill);
    await saveWaybill(recoveredWaybill);

    const smsResult = await sendTransExpressTrackingSms({
      wcOrderId,
      orderId: recoveredOrder.id,
      waybillId: recoveredWaybill.id,
      trackingNumber: recoveredWaybill.trackingNumber,
      customerName,
      billingPhone: billing.phone,
      shippingPhone: shipping.phone,
      fallbackPhone: customerPhone,
      overrideConfig: apiConfig,
      endpointOverrideUrl:
        process.env.NODE_ENV !== 'production' ? opts.smsEndpointOverrideUrl : undefined,
    });

    recoveredOrder.smsStatus = smsResult.status;
    recoveredOrder.smsRecipient = smsResult.recipient;
    recoveredOrder.smsCampaignId = smsResult.campaignId;
    recoveredOrder.smsSentAt = smsResult.sentAt;
    recoveredOrder.smsRetryCount = smsResult.retryCount;
    recoveredOrder.smsError = smsResult.error;
    recoveredOrder.smsNotificationKey = smsResult.notificationKey;
    recoveredOrder.smsConfirmationSent = smsResult.status === 'SENT';

    await resolveHistoricalSkippedWebhookEvents({
      mongoConn,
      invoiceNumber,
      orderId: recoveredOrder.id,
      orderStatus: recoveredOrder.status,
      courierStatus: 'BOOKED',
      courierDecision: recoveredOrder.courierDecision,
      waybillId: recoveredWaybill.id,
      waybillNumber: recoveredWaybill.trackingNumber,
      smsSent: smsResult.status === 'SENT',
      smsStatus: smsResult.status,
      smsRecipient: smsResult.recipient,
      smsCampaignId: smsResult.campaignId,
    });

    const recoverEvent: WebhookEvent = {
      id: `evt-rec-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: `${eventTopic} (waybill_recovered)`,
      orderId: recoveredOrder.id,
      invoiceNumber,
      customerName,
      customerPhone: recoveredOrder.customerPhone,
      amount: computedTotal,
      status: 'success',
      orderStatus: recoveredOrder.status,
      resolvedOrderStatus: recoveredOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      waybillId: recoveredWaybill.id,
      waybillNumber: recoveredWaybill.trackingNumber,
      courierStatus: 'BOOKED',
      smsSent: smsResult.status === 'SENT',
      smsStatus: smsResult.status,
      smsRecipient: smsResult.recipient,
      smsCampaignId: smsResult.campaignId,
      rawPayload: effectiveRaw,
      receivedAt,
    };

    saveServerWebhookEvent(recoverEvent);
    await saveWebhookEvent(recoverEvent);
    if (mongoConn) {
      await mongoConn.db
        .collection('webhook_events')
        .updateOne({ id: recoverEvent.id }, buildSafeMongoUpdate(recoverEvent), { upsert: true })
        .catch(() => {});
    }

    broadcastLiveUpdate({
      type: 'waybill_saved',
      waybill: recoveredWaybill,
      order: recoveredOrder,
      event: recoverEvent,
      timestamp: receivedAt,
    });

    return {
      action: 'recovered_existing_waybill',
      reason: `Recovered existing Trans Express waybill ${recoveredWaybill.trackingNumber} without re-booking.`,
      order: recoveredOrder,
      waybill: recoveredWaybill,
      webhookEvent: recoverEvent,
      smsSent: smsResult.status === 'SENT',
      smsStatus: smsResult.status,
      smsRecipient: smsResult.recipient,
      smsCampaignId: smsResult.campaignId,
      smsError: smsResult.error,
      smsDuplicatePrevented: Boolean(smsResult.skippedDuplicate),
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 3. Duplicate Prevention Check: Already booked?
  if (
    existingWaybill ||
    (existingOrder?.waybillGenerated && existingOrder?.waybillNumber)
  ) {
    const preservedTracking =
      existingWaybill?.trackingNumber || existingOrder?.waybillNumber;
    const preservedWaybillId =
      existingWaybill?.id || existingOrder?.waybillId || preservedTracking;

    const updatedOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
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
      status: authoritativeOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId: eligibility.paymentTruth.transactionId || existingOrder?.transactionId,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierDecisionReason: eligibility.reason,
      courierCodAmount: eligibility.codAmount,
      waybillGenerated: true,
      waybillNumber: preservedTracking,
      waybillId: preservedWaybillId,
      transExpressTrackingNumber: preservedTracking,
      waybillError: undefined,
      courierStatus: 'BOOKED',
      rebookingStatus: existingOrder?.rebookingStatus ? 'ALREADY_BOOKED' : undefined,
      courierSkipReason: undefined,
      waybillBookingRef: bookingRef,
      wcDateModified: eligibility.paymentTruth.dateModified,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
    };

    const preservedWaybillObj: TransExpressWaybill | null = existingWaybill
      ? {
          ...existingWaybill,
          id: existingWaybill.id || preservedWaybillId,
          itemsManifest: existingWaybill.itemsManifest || physicalItemsForManifest,
        }
      : null;

    if (mongoConn) {
      await mongoConn.db.collection('orders').updateOne(
        { $or: [{ id: stableOrderId }, { invoiceNumber }] },
        buildSafeMongoUpdate(updatedOrder, ['waybillError', 'courierSkipReason']),
        { upsert: true }
      );
      await resolveHistoricalSkippedWebhookEvents({
        mongoConn,
        invoiceNumber,
        orderId: updatedOrder.id,
        orderStatus: updatedOrder.status,
        courierStatus: 'BOOKED',
        courierDecision: updatedOrder.courierDecision,
        waybillId: preservedWaybillId,
        waybillNumber: preservedTracking,
        smsSent: Boolean(updatedOrder.smsConfirmationSent),
        smsStatus: updatedOrder.smsStatus,
        smsRecipient: updatedOrder.smsRecipient,
        smsCampaignId: updatedOrder.smsCampaignId,
      });
    }
    saveServerOrder(updatedOrder);
    await saveOrder(updatedOrder);

    const dupEvent: WebhookEvent = {
      id: `evt-dup-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: `${eventTopic} (deduplicated)`,
      orderId: updatedOrder.id,
      invoiceNumber,
      customerName,
      customerPhone: updatedOrder.customerPhone,
      amount: computedTotal,
      status: 'success',
      orderStatus: updatedOrder.status,
      resolvedOrderStatus: updatedOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      waybillId: preservedWaybillId,
      waybillNumber: preservedTracking,
      courierStatus: 'BOOKED',
      smsSent: Boolean(updatedOrder.smsConfirmationSent),
      smsStatus: updatedOrder.smsStatus,
      smsRecipient: updatedOrder.smsRecipient || phoneResolution.formattedPhone,
      smsCampaignId: updatedOrder.smsCampaignId,
      rawPayload: effectiveRaw,
      receivedAt,
    };
    saveServerWebhookEvent(dupEvent);
    await saveWebhookEvent(dupEvent);
    if (mongoConn) {
      await mongoConn.db
        .collection('webhook_events')
        .updateOne({ id: dupEvent.id }, { $set: dupEvent }, { upsert: true })
        .catch(() => {});
    }

    return {
      action: 'already_booked',
      reason: `Duplicate prevented: Waybill ${preservedTracking} already exists for WooCommerce Order #${wcOrderId}.`,
      order: updatedOrder,
      waybill: preservedWaybillObj,
      webhookEvent: dupEvent,
      smsSent: Boolean(updatedOrder.smsConfirmationSent),
      smsStatus: updatedOrder.smsStatus,
      smsRecipient: dupEvent.smsRecipient || '',
      smsCampaignId: updatedOrder.smsCampaignId,
      smsDuplicatePrevented: true,
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 4. Excluded Order (Store Pickup / Pure eGift Order) -> Save Order with COURIER_NOT_REQUIRED, NEVER call Trans Express or SMS
  if (
    !eligibility.eligible &&
    eligibility.courierStatus === 'COURIER_NOT_REQUIRED'
  ) {
    const excludedOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
      deliveryAddress: deliveryAddress || eligibility.shippingMethodTitle || 'Store Pickup / Digital',
      city,
      items,
      grossTotal: computedTotal,
      platformFeePercent: 0,
      platformFeeAmount: 0,
      gatewayFeePercent,
      gatewayFeeAmount,
      courierFee: 0,
      costOfGoods,
      netProfit,
      profitStatus,
      hasUnregisteredItems,
      unregisteredItemsCount,
      status: authoritativeOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId: eligibility.paymentTruth.transactionId || undefined,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierDecisionReason: eligibility.reason,
      courierCodAmount: 0,
      waybillGenerated: false,
      waybillNumber: undefined,
      waybillId: undefined,
      transExpressTrackingNumber: undefined,
      waybillError: undefined,
      courierStatus: 'COURIER_NOT_REQUIRED',
      courierSkipReason: eligibility.reason || 'Courier Not Required',
      waybillBookingRef: bookingRef,
      wcDateModified: eligibility.paymentTruth.dateModified,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      smsConfirmationSent: false,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
      notes: `Live WooCommerce Order #${wcOrderId}. ${eligibility.reason}. ${effectiveRaw?.customer_note || ''}`.trim(),
    };

    const excludedEvent: WebhookEvent = {
      id: `evt-excl-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: excludedOrder.id,
      invoiceNumber,
      customerName,
      customerPhone: excludedOrder.customerPhone,
      amount: computedTotal,
      status: 'success',
      skipReason: eligibility.reason,
      orderStatus: excludedOrder.status,
      resolvedOrderStatus: excludedOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierStatus: 'COURIER_NOT_REQUIRED',
      courierSkipReason: eligibility.reason,
      smsSent: false,
      rawPayload: effectiveRaw,
      receivedAt,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('orders').updateOne(
          { $or: [{ id: stableOrderId }, { invoiceNumber }] },
          buildSafeMongoUpdate(excludedOrder, [
            'waybillError',
            'waybillNumber',
            'waybillId',
            'transExpressTrackingNumber',
          ]),
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_events').updateOne(
          { id: excludedEvent.id },
          buildSafeMongoUpdate(excludedEvent),
          { upsert: true }
        ),
      ]);

      await resolveHistoricalSkippedWebhookEvents({
        mongoConn,
        invoiceNumber,
        orderId: excludedOrder.id,
        orderStatus: excludedOrder.status,
        courierStatus: 'COURIER_NOT_REQUIRED',
        courierDecision: excludedOrder.courierDecision,
        reason: eligibility.reason,
      });
    }

    saveServerOrder(excludedOrder);
    await saveOrder(excludedOrder);
    saveServerWebhookEvent(excludedEvent);
    await saveWebhookEvent(excludedEvent);

    broadcastLiveUpdate({
      type: 'new_order_webhook',
      order: excludedOrder,
      waybill: null,
      event: excludedEvent,
      timestamp: receivedAt,
    });

    return {
      action: 'excluded_not_required',
      reason: eligibility.reason,
      order: excludedOrder,
      waybill: null,
      webhookEvent: excludedEvent,
      smsSent: false,
      smsRecipient: normalizeTransExpressPhone(customerPhone),
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 4b. Unknown Shipping Method -> Mark MANUAL_REVIEW, NEVER auto-book Trans Express or send tracking SMS
  if (!eligibility.eligible && eligibility.courierStatus === 'MANUAL_REVIEW') {
    const manualReviewOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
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
      status: authoritativeOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId: eligibility.paymentTruth.transactionId || undefined,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: 'MANUAL_REVIEW',
      courierDecisionReason: eligibility.reason,
      courierCodAmount: eligibility.codAmount,
      waybillGenerated: false,
      waybillNumber: undefined,
      waybillId: undefined,
      transExpressTrackingNumber: undefined,
      waybillError: undefined,
      courierStatus: 'MANUAL_REVIEW',
      courierSkipReason: eligibility.reason,
      waybillBookingRef: bookingRef,
      wcDateModified: eligibility.paymentTruth.dateModified,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      smsConfirmationSent: false,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
      notes: `Live WooCommerce Order #${wcOrderId}. [MANUAL REVIEW REQUIRED] ${eligibility.reason} ${effectiveRaw?.customer_note || ''}`.trim(),
    };

    const manualReviewEvent: WebhookEvent = {
      id: `evt-rev-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: manualReviewOrder.id,
      invoiceNumber,
      customerName,
      customerPhone: manualReviewOrder.customerPhone,
      amount: computedTotal,
      status: 'processing',
      skipReason: eligibility.reason,
      orderStatus: manualReviewOrder.status,
      resolvedOrderStatus: manualReviewOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: 'MANUAL_REVIEW',
      courierStatus: 'MANUAL_REVIEW',
      courierSkipReason: eligibility.reason,
      smsSent: false,
      rawPayload: effectiveRaw,
      receivedAt,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('orders').updateOne(
          { $or: [{ id: stableOrderId }, { invoiceNumber }] },
          buildSafeMongoUpdate(manualReviewOrder, [
            'waybillError',
            'waybillNumber',
            'waybillId',
            'transExpressTrackingNumber',
          ]),
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_events').updateOne(
          { id: manualReviewEvent.id },
          buildSafeMongoUpdate(manualReviewEvent),
          { upsert: true }
        ),
      ]);

      await mongoConn.db
        .collection('webhook_logs')
        .insertOne({
          event: 'order.manual_review',
          orderId: manualReviewOrder.id,
          invoiceNumber,
          shippingMethod: eligibility.shippingMethod,
          shippingInstanceId: eligibility.shippingInstanceId,
          shippingMethodTitle: eligibility.shippingMethodTitle,
          reason: eligibility.reason,
          createdAt: new Date(),
        })
        .catch((logErr: any) => {
          console.warn('[WooCourierPipeline] Manual review log insert warning:', logErr?.message || logErr);
        });

      await resolveHistoricalSkippedWebhookEvents({
        mongoConn,
        invoiceNumber,
        orderId: manualReviewOrder.id,
        orderStatus: manualReviewOrder.status,
        courierStatus: 'MANUAL_REVIEW',
        courierDecision: 'MANUAL_REVIEW',
        isPaid: eligibility.isPaid,
        reason: eligibility.reason,
        rawPayload: eligibility.verifiedViaWooRest ? effectiveRaw : undefined,
      });
    }

    saveServerOrder(manualReviewOrder);
    await saveOrder(manualReviewOrder);
    saveServerWebhookEvent(manualReviewEvent);
    await saveWebhookEvent(manualReviewEvent);

    broadcastLiveUpdate({
      type: 'new_order_webhook',
      order: manualReviewOrder,
      waybill: null,
      event: manualReviewEvent,
      timestamp: receivedAt,
    });

    return {
      action: 'manual_review',
      reason: eligibility.reason,
      order: manualReviewOrder,
      waybill: null,
      webhookEvent: manualReviewEvent,
      smsSent: false,
      smsRecipient: normalizeTransExpressPhone(customerPhone),
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 5. Invalid shipping details -> Record FAILED order without hitting Trans Express API
  if (!eligibility.eligible && eligibility.courierStatus === 'FAILED') {
    const invalidOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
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
      status: authoritativeOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      waybillGenerated: false,
      waybillError: eligibility.reason || 'Missing valid recipient delivery details.',
      courierStatus: 'FAILED',
      waybillAttempts: Number(existingOrder?.waybillAttempts || 0) + 1,
      waybillLastAttemptAt: receivedAt,
      waybillBookingRef: bookingRef,
      wcDateModified: eligibility.paymentTruth.dateModified,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
    };

    if (mongoConn) {
      await mongoConn.db.collection('orders').updateOne(
        { $or: [{ id: stableOrderId }, { invoiceNumber }] },
        buildSafeMongoUpdate(invalidOrder),
        { upsert: true }
      );
      await resolveHistoricalSkippedWebhookEvents({
        mongoConn,
        invoiceNumber,
        orderId: invalidOrder.id,
        orderStatus: invalidOrder.status,
        courierStatus: 'FAILED',
        courierDecision: invalidOrder.courierDecision,
        isPaid: eligibility.isPaid,
        reason: invalidOrder.waybillError,
        rawPayload: eligibility.verifiedViaWooRest ? effectiveRaw : undefined,
      });
    }
    saveServerOrder(invalidOrder);
    await saveOrder(invalidOrder);

    const errEvt: WebhookEvent = {
      id: `evt-inv-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: invalidOrder.id,
      invoiceNumber,
      customerName,
      customerPhone: invalidOrder.customerPhone,
      amount: computedTotal,
      status: 'failed',
      orderStatus: invalidOrder.status,
      waybillError: invalidOrder.waybillError,
      courierStatus: 'FAILED',
      rawPayload: effectiveRaw,
      receivedAt,
      errorMessage: invalidOrder.waybillError,
    };
    saveServerWebhookEvent(errEvt);
    await saveWebhookEvent(errEvt);
    if (mongoConn) {
      await mongoConn.db
        .collection('webhook_events')
        .updateOne({ id: errEvt.id }, { $set: errEvt }, { upsert: true })
        .catch(() => {});
    }

    broadcastLiveUpdate({
      type: 'new_order_webhook',
      order: invalidOrder,
      waybill: null,
      event: errEvt,
      timestamp: receivedAt,
    });

    return {
      action: 'failed',
      reason: invalidOrder.waybillError,
      order: invalidOrder,
      waybill: null,
      webhookEvent: errEvt,
      smsSent: false,
      smsRecipient: normalizeTransExpressPhone(customerPhone),
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 6. Prevent blind automatic retry when previous attempt ended in INDETERMINATE_TIMEOUT
  if (!isManualRetry && existingOrder?.courierStatus === 'INDETERMINATE_TIMEOUT') {
    const warnMsg =
      existingOrder.waybillError ||
      'Previous booking attempt timed out (indeterminate). Verify in Trans Express Portal before manual retry.';
    return {
      action: 'failed',
      reason: warnMsg,
      order: existingOrder as Order,
      waybill: null,
      smsSent: false,
      smsRecipient: normalizeTransExpressPhone(customerPhone),
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 7. Acquire concurrency booking lock before calling Trans Express API
  const lockKey = bookingRef;
  if (inFlightBookingLocks.has(lockKey)) {
    return {
      action: 'already_booked',
      reason: `Booking already in progress for Order #${wcOrderId}.`,
      order: existingOrder as Order,
      waybill: null,
      smsSent: false,
      smsRecipient: normalizeTransExpressPhone(customerPhone),
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  inFlightBookingLocks.add(lockKey);
  if (mongoConn) {
    try {
      const lockCheck = await mongoConn.db.collection('orders').findOneAndUpdate(
        {
          $or: [{ id: stableOrderId }, { invoiceNumber }],
          waybillGenerated: { $ne: true },
          courierStatus: { $ne: 'BOOKING_IN_PROGRESS' },
        },
        {
          $set: {
            courierStatus: 'BOOKING_IN_PROGRESS',
            waybillBookingRef: bookingRef,
            updatedAt: receivedAt,
          },
        },
        { returnDocument: 'after' }
      );
      if (lockCheck && lockCheck.waybillGenerated && lockCheck.waybillNumber) {
        inFlightBookingLocks.delete(lockKey);
        return {
          action: 'already_booked',
          reason: `Waybill ${lockCheck.waybillNumber} already booked concurrently.`,
          order: lockCheck as unknown as Order,
          waybill: null,
          smsSent: Boolean(lockCheck.smsConfirmationSent),
          smsRecipient: normalizeTransExpressPhone(customerPhone),
          atlasConnected: true,
          mongoDbName: mongoConn.db.databaseName,
        };
      }
    } catch {
      // Order may not exist in MongoDB yet; inFlightBookingLocks still guards this process
    }
  }

  try {
    // Mixed physical + digital eGift card handling:
    // Ship physical items ONLY; exclude eGift/virtual items from Trans Express payload & manifest.
    const physicalLineItems = lineItemsRaw.filter((li) => {
      const sku = String(li?.sku || '').trim();
      const matchedProd = catalog.find(
        (p) =>
          (sku && p.sku.toLowerCase() === sku.toLowerCase()) ||
          p.name.toLowerCase() === String(li?.name || '').toLowerCase()
      );
      return !isGiftOrNonPhysicalItem(li, matchedProd);
    });
    const orderDescription =
      physicalLineItems.length > 0
        ? physicalLineItems.map((i: any) => `${i.name || 'Item'} (x${i.quantity || 1})`).join(', ')
        : physicalItemsForManifest.length > 0
        ? physicalItemsForManifest.map((i) => `${i.name} (x${i.quantity})`).join(', ')
        : items.map((i) => `${i.name} (x${i.quantity})`).join(', ');

    const attemptNumber = Number(existingOrder?.waybillAttempts || 0) + 1;

    const devEndpointOverride =
      process.env.NODE_ENV !== 'production' ? opts.endpointOverrideUrl : undefined;
    const devSmsEndpointOverride =
      process.env.NODE_ENV !== 'production' ? opts.smsEndpointOverrideUrl : undefined;

    const teResult = await bookTransExpressWaybill({
      bookingRef,
      orderNo: wcOrderId,
      customerName,
      address: `${deliveryAddress}, ${city}`.trim(),
      city,
      state,
      phone: customerPhone,
      phone2: shipping.phone && shipping.phone !== customerPhone ? shipping.phone : '',
      description: orderDescription,
      codAmount: eligibility.codAmount,
      weightKg: eligibility.weightKg,
      explicitCityId: Number(shipping.city_id || billing.city_id || effectiveRaw?.city_id) || undefined,
      note: `${effectiveRaw?.customer_note ? `${effectiveRaw.customer_note} | ` : ''}Ref: ${bookingRef}`,
      overrideConfig: apiConfig,
      endpointOverrideUrl: devEndpointOverride,
    });

    let realWaybill: TransExpressWaybill | null = null;
    if (teResult.ok && teResult.trackingNumber) {
      const bookingDate = `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString(
        [],
        { hour: '2-digit', minute: '2-digit' }
      )}`;
      const resolvedPhoneForDisplay =
        phoneResolution.formattedPhone || normalizeTransExpressPhone(customerPhone) || customerPhone;

      const labelUrlFromResponse =
        teResult.responseSummary?.data?.label_url ||
        teResult.responseSummary?.data?.waybill_pdf_url ||
        teResult.responseSummary?.data?.pdf_url ||
        teResult.responseSummary?.label_url ||
        teResult.responseSummary?.waybill_pdf_url ||
        teResult.responseSummary?.pdf_url ||
        undefined;

      realWaybill = {
        id: teResult.waybillId || teResult.trackingNumber,
        orderId: stableOrderId,
        wcOrderId,
        bookingRef,
        trackingNumber: teResult.trackingNumber,
        recipientName: customerName,
        recipientPhone: normalizeTransExpressPhone(customerPhone) || customerPhone,
        destination: `${deliveryAddress}, ${city}`,
        district: teResult.district || geo.district,
        cityId: teResult.cityId || geo.cityId,
        codAmount: eligibility.codAmount,
        weightKg: eligibility.weightKg,
        status: 'Queued',
        bookingDate,
        courierNotes: `Live Trans Express Barcode Waybill (${teResult.trackingNumber}). WooCommerce Order #${wcOrderId}. ${paymentGatewayName} (${eligibility.codReason})`,
        labelPrinted: false,
        attemptCount: attemptNumber,
        smsStatus: 'PENDING',
        smsRecipient: resolvedPhoneForDisplay,
        labelUrl: labelUrlFromResponse ? String(labelUrlFromResponse) : undefined,
        labelSource: labelUrlFromResponse ? 'provider_api' : 'internal_dispatch_document',
        itemsManifest: physicalItemsForManifest,
      };
    }

    const nextCourierStatus: Order['courierStatus'] = realWaybill
      ? 'BOOKED'
      : teResult.timedOut
      ? 'INDETERMINATE_TIMEOUT'
      : 'FAILED';

    const shouldDeductInventoryNow = Boolean(!existingOrder?.inventoryDeducted);

    const newOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      wcStatus: eligibility.paymentTruth.wcStatus,
      refundedTotal: eligibility.paymentTruth.refundedTotal,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone: phoneResolution.formattedPhone || customerPhone,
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
      status: authoritativeOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: eligibility.paymentTruth.datePaid,
      paymentStatus: eligibility.paymentTruth.paymentStatusLabel,
      transactionId: eligibility.paymentTruth.transactionId || existingOrder?.transactionId,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierDecisionReason: eligibility.reason,
      courierCodAmount: eligibility.codAmount,
      createdAt: normalizeWooTimestamp(
        existingOrder?.createdAt,
        effectiveRaw?.date_created_gmt,
        effectiveRaw?.date_created,
        receivedAt
      ),
      updatedAt: receivedAt,
      waybillGenerated: Boolean(realWaybill),
      waybillNumber: realWaybill?.trackingNumber,
      waybillId: realWaybill?.id,
      transExpressTrackingNumber: realWaybill?.trackingNumber,
      waybillError: realWaybill ? undefined : teResult.errorMessage,
      courierStatus: nextCourierStatus,
      rebookingStatus:
        isManualRetry ||
        existingOrder?.courierStatus === 'READY_FOR_REBOOKING' ||
        existingOrder?.rebookingStatus === 'READY_FOR_REBOOKING'
          ? realWaybill
            ? 'REBOOKED'
            : 'FAILED'
          : existingOrder?.rebookingStatus,
      rebookingReason:
        isManualRetry ||
        existingOrder?.courierStatus === 'READY_FOR_REBOOKING' ||
        existingOrder?.rebookingStatus === 'READY_FOR_REBOOKING'
          ? realWaybill
            ? `Waybill ${realWaybill.trackingNumber} booked via Rebooking Queue.`
            : teResult.errorMessage
          : existingOrder?.rebookingReason,
      courierSkipReason: undefined,
      waybillAttempts: attemptNumber,
      waybillLastAttemptAt: receivedAt,
      waybillBookingRef: bookingRef,
      waybillLastRequestRef: teResult.redactedRequestRef,
      transExpressResponse: teResult.responseSummary,
      wcDateModified: eligibility.paymentTruth.dateModified,
      lastWooRestCheckAt: receivedAt,
      lastWooRestVerified: Boolean(eligibility.verifiedViaWooRest),
      paymentDiagnostics,
      inventoryDeducted: existingOrder?.inventoryDeducted || shouldDeductInventoryNow,
      smsConfirmationSent: Boolean(existingOrder?.smsConfirmationSent),
      smsStatus: realWaybill ? existingOrder?.smsStatus || 'PENDING' : existingOrder?.smsStatus,
      smsRecipient: phoneResolution.formattedPhone || existingOrder?.smsRecipient,
      notes: `Live WooCommerce Order #${wcOrderId}. Event: ${eventTopic}. ${signatureReason || 'Verified'}.${
        realWaybill
          ? ` [Trans Express Waybill: ${realWaybill.trackingNumber}]`
          : ` [Trans Express Courier Error: ${teResult.errorMessage}]`
      } ${effectiveRaw?.customer_note || ''}`.trim(),
    };

    // Persist Order & Waybill to MongoDB Atlas FIRST before triggering Customer Tracking SMS
    let atlasConnected = false;
    let mongoDbName = '';
    if (mongoConn) {
      try {
        mongoDbName = mongoConn.db.databaseName;
        const db = mongoConn.db;
        const unsetKeys: string[] = ['courierSkipReason'];
        if (realWaybill) {
          unsetKeys.push('waybillError');
        }

        const mongoOps: Promise<any>[] = [
          db.collection('orders').updateOne(
            { $or: [{ id: newOrder.id }, { invoiceNumber: newOrder.invoiceNumber }] },
            buildSafeMongoUpdate(newOrder, unsetKeys),
            { upsert: true }
          ),
        ];

        if (realWaybill) {
          mongoOps.push(
            db.collection('waybills').updateOne(
              {
                $or: [
                  { id: realWaybill.id },
                  { trackingNumber: realWaybill.trackingNumber },
                  { bookingRef },
                ],
              },
              buildSafeMongoUpdate(realWaybill),
              { upsert: true }
            )
          );
        }

        if (shouldDeductInventoryNow) {
          const normPhone = formatSriLankanPhone(customerPhone);
          if (normPhone) {
            mongoOps.push(
              db.collection('customers').updateOne(
                { phone: normPhone },
                {
                  $set: {
                    name: customerName || 'Valued Customer',
                    lastOrderDate: new Date(),
                    source: 'WooCommerce',
                    address: `${deliveryAddress}, ${city}`.trim(),
                  },
                  $inc: { totalOrders: 1 },
                  $setOnInsert: { createdAt: new Date() },
                },
                { upsert: true }
              )
            );
          }

          if (Array.isArray(newOrder.items)) {
            for (const item of newOrder.items) {
              if (item.isDigitalGift || !item.sku || !item.isRegistered || item.costPrice <= 0) {
                continue;
              }
              const existingProduct = await db.collection('products').findOne({
                $or: [
                  { sku: item.sku },
                  ...(item.barcode ? [{ barcode: item.barcode }] : []),
                  { name: item.name },
                ],
              });
              if (existingProduct) {
                await db.collection('products').updateOne(
                  { _id: existingProduct._id },
                  { $inc: { stockStore: -item.quantity } }
                );
              }
            }
          }
        }

        await Promise.all(mongoOps);
        atlasConnected = true;
      } catch (mongoErr: any) {
        console.error('[WooCourierPipeline] MongoDB write error:', mongoErr?.message || mongoErr);
        throw new Error(`MongoDB order persistence failed: ${mongoErr?.message || 'Unknown error'}`);
      }
    }

    saveServerOrder(newOrder);
    await saveOrder(newOrder);
    if (realWaybill) {
      saveServerWaybill(realWaybill);
      await saveWaybill(realWaybill);
    }

    // ONLY AFTER Trans Express waybill succeeds AND database persistence is confirmed -> Send SMSlenz tracking SMS
    const dbPersisted = mongoConn ? atlasConnected : true;
    let smsSent = Boolean(newOrder.smsConfirmationSent);
    let smsStatus = newOrder.smsStatus;
    let smsRecipient = newOrder.smsRecipient || phoneResolution.formattedPhone;
    let smsCampaignId = newOrder.smsCampaignId;
    let smsError = newOrder.smsError;
    let smsDuplicatePrevented = false;

    if (realWaybill?.trackingNumber && dbPersisted) {
      const smsResult = await sendTransExpressTrackingSms({
        wcOrderId,
        orderId: newOrder.id,
        waybillId: realWaybill.id,
        trackingNumber: realWaybill.trackingNumber,
        customerName,
        billingPhone: billing.phone,
        shippingPhone: shipping.phone,
        fallbackPhone: customerPhone,
        overrideConfig: apiConfig,
        endpointOverrideUrl: devSmsEndpointOverride,
      });

      smsSent = smsResult.status === 'SENT';
      smsStatus = smsResult.status;
      smsRecipient = smsResult.recipient || smsRecipient;
      smsCampaignId = smsResult.campaignId;
      smsError = smsResult.error;
      smsDuplicatePrevented = Boolean(smsResult.skippedDuplicate);

      newOrder.smsStatus = smsResult.status;
      newOrder.smsRecipient = smsResult.recipient;
      newOrder.smsCampaignId = smsResult.campaignId;
      newOrder.smsSentAt = smsResult.sentAt;
      newOrder.smsRetryCount = smsResult.retryCount;
      newOrder.smsError = smsResult.error;
      newOrder.smsNotificationKey = smsResult.notificationKey;
      newOrder.smsConfirmationSent = smsSent;

      realWaybill.smsStatus = smsResult.status;
      realWaybill.smsRecipient = smsResult.recipient;
      realWaybill.smsCampaignId = smsResult.campaignId;
      realWaybill.smsSentAt = smsResult.sentAt;
      realWaybill.smsRetryCount = smsResult.retryCount;
      realWaybill.smsError = smsResult.error;
      realWaybill.smsNotificationKey = smsResult.notificationKey;
    }

    if (realWaybill || eligibility.isPaid) {
      await resolveHistoricalSkippedWebhookEvents({
        mongoConn,
        invoiceNumber: newOrder.invoiceNumber,
        orderId: newOrder.id,
        orderStatus: newOrder.status,
        courierStatus: nextCourierStatus,
        courierDecision: newOrder.courierDecision,
        isPaid: eligibility.isPaid,
        waybillId: realWaybill?.id,
        waybillNumber: realWaybill?.trackingNumber,
        smsSent,
        smsStatus,
        smsRecipient,
        smsCampaignId,
        rawPayload: eligibility.verifiedViaWooRest ? effectiveRaw : undefined,
      });
    }

    const webhookEvent: WebhookEvent = {
      id: `evt-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: isManualRetry ? 'waybill.manual_retry' : eventTopic,
      orderId: newOrder.id,
      invoiceNumber: newOrder.invoiceNumber,
      customerName: newOrder.customerName,
      customerPhone: newOrder.customerPhone,
      amount: newOrder.grossTotal,
      status: realWaybill ? 'success' : 'failed',
      orderStatus: newOrder.status,
      resolvedOrderStatus: newOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      waybillId: realWaybill?.id,
      waybillNumber: realWaybill?.trackingNumber,
      waybillError: teResult.errorMessage,
      courierStatus: nextCourierStatus,
      transExpressResponse: teResult.responseSummary,
      smsSent,
      smsStatus,
      smsRecipient,
      smsCampaignId,
      smsMessageId: smsCampaignId || undefined,
      smsError,
      smsGateway: 'SMSlenz',
      rawPayload: effectiveRaw,
      receivedAt,
      errorMessage: teResult.errorMessage,
    };

    if (mongoConn) {
      await mongoConn.db.collection('webhook_events').updateOne(
        { id: webhookEvent.id },
        buildSafeMongoUpdate(webhookEvent),
        { upsert: true }
      );
      await mongoConn.db
        .collection('webhook_logs')
        .insertOne({
          event: realWaybill ? 'order.processed' : 'waybill.failed',
          orderId: newOrder.id,
          invoiceNumber: newOrder.invoiceNumber,
          trackingNumber: realWaybill?.trackingNumber || null,
          smsStatus: smsStatus || null,
          smsCampaignId: smsCampaignId || null,
          error: teResult.errorMessage || null,
          createdAt: new Date(),
        })
        .catch((logErr: any) => {
          console.warn('[WooCourierPipeline] webhook_logs insert warning:', logErr?.message || logErr);
        });
    }

    saveServerWebhookEvent(webhookEvent);
    await saveWebhookEvent(webhookEvent);

    broadcastLiveUpdate({
      type: 'new_order_webhook',
      order: newOrder,
      waybill: realWaybill,
      event: webhookEvent,
      timestamp: receivedAt,
    });
    if (realWaybill) {
      broadcastLiveUpdate({
        type: 'waybill_saved',
        waybill: realWaybill,
        timestamp: receivedAt,
      });
    }

    return {
      action: realWaybill ? 'booked' : 'failed',
      reason: teResult.errorMessage,
      order: newOrder,
      waybill: realWaybill,
      webhookEvent,
      smsSent,
      smsStatus,
      smsRecipient,
      smsMessageId: smsCampaignId || undefined,
      smsCampaignId,
      smsError,
      smsDuplicatePrevented,
      atlasConnected,
      mongoDbName,
      endpointUsed: teResult.endpointUsed,
    };
  } finally {
    inFlightBookingLocks.delete(lockKey);
  }
}
