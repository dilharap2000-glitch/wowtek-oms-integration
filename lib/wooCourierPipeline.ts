import { connectToMongoDB } from '@/lib/mongodb';
import {
  getApiConfig,
  getProducts,
  saveOrder,
  saveWaybill,
  saveWebhookEvent,
} from '@/lib/db';
import {
  broadcastLiveUpdate,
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
} from '@/types';

const inFlightBookingLocks = new Set<string>();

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
}

export interface ProcessWooOrderResult {
  action:
    | 'skipped_unpaid_or_status'
    | 'excluded_not_required'
    | 'manual_review'
    | 'already_booked'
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

export async function processWooOrderWithCourier(
  opts: ProcessWooOrderOptions
): Promise<ProcessWooOrderResult> {
  const receivedAt = new Date().toISOString();
  const { rawOrderObj, source, eventTopic, signatureReason, isManualRetry } = opts;

  const wcOrderId = String(
    rawOrderObj?.id ||
      rawOrderObj?.order_id ||
      rawOrderObj?.number ||
      Math.floor(10000 + Math.random() * 90000)
  ).trim();
  const invoiceNumber = `WT-WC-${wcOrderId}`;
  const bookingRef = `WT-TE-WC-${wcOrderId}`;

  // Load real server-side config (MongoDB app_settings + fallback to getApiConfig)
  const mongoApiConfig = await readServerApiConfigFromMongo();
  const fallbackConfig = await getApiConfig().catch(() => ({} as ApiIntegrationConfig));
  const apiConfig: Partial<ApiIntegrationConfig> = {
    ...fallbackConfig,
    ...(mongoApiConfig || {}),
  };

  // Load MongoDB connection, catalog, aliases, and existing order/waybill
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
          : db
              .collection('orders')
              .findOne({
                $or: [
                  { invoiceNumber },
                  { wcOrderId },
                  { wcOrderId: Number(wcOrderId) },
                  { id: `ord-wc-${wcOrderId}` },
                ],
              })
              .catch(() => null),
        db
          .collection('waybills')
          .findOne({
            $or: [
              { bookingRef },
              { wcOrderId },
              { wcOrderId: Number(wcOrderId) },
              { orderId: `ord-wc-${wcOrderId}` },
              { orderId: invoiceNumber },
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
    }
  } catch (err: any) {
    console.warn('[WooCourierPipeline] MongoDB pre-check error:', err?.message || err);
  }

  // Evaluate simplified delivery-method-based WooCommerce courier eligibility
  const eligibility = await evaluateWooOrderCourierEligibility({
    rawOrderObj,
    catalog,
    apiConfig,
    existingOrderDoc: existingOrder,
    allowManualReviewOverride: opts.allowManualReviewOverride,
  });

  const billing = rawOrderObj?.billing || {};
  const shipping = rawOrderObj?.shipping || {};
  const firstName = shipping.first_name || billing.first_name || 'Online';
  const lastName = shipping.last_name || billing.last_name || 'Customer';
  const customerName = `${firstName} ${lastName}`.trim() || 'Online Customer';
  const customerPhone = String(
    billing.phone || shipping.phone || rawOrderObj?.customer_phone || ''
  ).trim();
  const deliveryAddress = String(
    shipping.address_1 || billing.address_1 || rawOrderObj?.shipping_address || ''
  ).trim();
  const city = String(shipping.city || billing.city || '').trim() || 'Colombo';
  const state = String(shipping.state || billing.state || '').trim();
  const grossTotal = parseFloat(rawOrderObj?.total || '0') || 0;

  // 1. Unpaid / Non-processing status -> skip importing & never book waybill
  if (!eligibility.shouldImportOrder) {
    const skipReason = eligibility.reason || `Order status '${rawOrderObj?.status || 'pending'}' skipped.`;
    const skippedEvent: WebhookEvent = {
      id: `evt-skip-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: existingOrder?.id || `ord-wc-${wcOrderId}`,
      invoiceNumber,
      customerName,
      customerPhone,
      amount: grossTotal,
      status: 'skipped',
      skipReason,
      orderStatus: String(rawOrderObj?.status || 'pending'),
      courierStatus: 'COURIER_NOT_REQUIRED',
      courierSkipReason: skipReason,
      rawPayload: rawOrderObj,
      receivedAt,
      errorMessage: skipReason,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('webhook_events').updateOne(
          { id: skippedEvent.id },
          { $set: skippedEvent },
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_logs').insertOne({
          event: 'order.skipped',
          orderId: wcOrderId,
          status: rawOrderObj?.status || 'pending',
          reason: skipReason,
          createdAt: new Date(),
        }),
      ]).catch(() => {});
    }

    saveServerWebhookEvent(skippedEvent);
    await saveWebhookEvent(skippedEvent);
    broadcastLiveUpdate({
      type: 'webhook_skipped',
      event: skippedEvent,
      timestamp: receivedAt,
    });

    return {
      action: 'skipped_unpaid_or_status',
      reason: skipReason,
      webhookEvent: skippedEvent,
      smsSent: false,
      smsRecipient: customerPhone,
      atlasConnected: Boolean(mongoConn),
      mongoDbName: mongoConn?.db.databaseName || '',
    };
  }

  // 2. Build/normalize Order Items & Financial Calculations
  const stableOrderId = existingOrder?.id || `ord-wc-${wcOrderId}`;
  const lineItemsRaw: any[] = Array.isArray(rawOrderObj?.line_items) ? rawOrderObj.line_items : [];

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

    // Digital / Gift items don't require physical warehouse stock checks
    const isDigitalGift = isGiftOrNonPhysicalItem(li, matched);
    const isRegistered = Boolean(
      isDigitalGift ||
        (matched &&
          typeof matched.costPrice === 'number' &&
          matched.costPrice > 0 &&
          (availableStock >= quantity || existingOrder?.inventoryDeducted))
    );
    const costPrice = matched && typeof matched.costPrice === 'number' && matched.costPrice > 0 ? matched.costPrice : 0;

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
    };
  });

  if (items.length === 0) {
    hasUnregisteredItems = true;
    unregisteredItemsCount = 1;
    items.push({
      sku: 'WT-WC-DIRECT',
      barcode: '4792038100142',
      name: rawOrderObj?.item_name || 'WooCommerce Web Order Item',
      quantity: 1,
      unitPrice: grossTotal,
      costPrice: 0,
      isRegistered: false,
    });
  }

  const computedTotal = grossTotal || items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
  const costOfGoods = items.reduce((s, i) => s + (i.costPrice || 0) * i.quantity, 0);

  const rawPayment = String(
    rawOrderObj?.payment_method || rawOrderObj?.payment_method_title || 'card'
  ).toLowerCase();
  let paymentGateway = 'card_online';
  let paymentGatewayName = rawOrderObj?.payment_method_title || 'Online Card Payment';
  let gatewayFeePercent = 3.0;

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
  }

  const gatewayFeeAmount = Math.round((computedTotal * gatewayFeePercent) / 100);
  const rawShippingTotal = Number(rawOrderObj?.shipping_total);
  const courierFee =
    eligibility.courierStatus === 'COURIER_NOT_REQUIRED'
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
  const finalOrderStatus: OrderStatus = hasUnregisteredItems ? 'Pending' : 'Processing';

  const geo = resolveSriLankaLocation({
    city,
    state,
    address: deliveryAddress,
    explicitCityId: shipping.city_id || billing.city_id || rawOrderObj?.city_id,
  });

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
      status: finalOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null,
      paymentStatus: eligibility.isPaid ? 'Paid' : eligibility.isCod ? 'COD' : 'Paid',
      transactionId: rawOrderObj?.transaction_id || existingOrder?.transactionId,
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
      courierSkipReason: undefined,
      waybillBookingRef: bookingRef,
      createdAt: existingOrder?.createdAt || rawOrderObj?.date_created || receivedAt,
      updatedAt: receivedAt,
    };

    const preservedWaybillObj: TransExpressWaybill | null = existingWaybill
      ? { ...existingWaybill, id: existingWaybill.id || preservedWaybillId }
      : null;

    if (mongoConn) {
      await mongoConn.db.collection('orders').updateOne(
        { $or: [{ id: stableOrderId }, { invoiceNumber }] },
        buildSafeMongoUpdate(updatedOrder, ['waybillError', 'courierSkipReason']),
        { upsert: true }
      );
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
      customerPhone,
      amount: computedTotal,
      status: 'success',
      orderStatus: updatedOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      waybillId: preservedWaybillId,
      waybillNumber: preservedTracking,
      courierStatus: 'BOOKED',
      smsSent: Boolean(updatedOrder.smsConfirmationSent),
      smsStatus: updatedOrder.smsStatus,
      smsRecipient: updatedOrder.smsRecipient || resolveCustomerSmsPhone({ billingPhone: billing.phone, shippingPhone: shipping.phone, fallbackPhone: customerPhone }).formattedPhone,
      smsCampaignId: updatedOrder.smsCampaignId,
      rawPayload: rawOrderObj,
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

  // 4. Excluded Order (Store Pickup / Gift Product) -> Save Order with COURIER_NOT_REQUIRED, NEVER call Trans Express
  if (
    !eligibility.eligible &&
    eligibility.courierStatus === 'COURIER_NOT_REQUIRED'
  ) {
    const excludedOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway,
      paymentGatewayName,
      customerName,
      customerPhone,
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
      status: finalOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null,
      paymentStatus: eligibility.isPaid ? 'Paid' : eligibility.isCod ? 'COD' : 'Paid',
      transactionId: rawOrderObj?.transaction_id || undefined,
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
      smsConfirmationSent: false,
      createdAt: existingOrder?.createdAt || rawOrderObj?.date_created || receivedAt,
      updatedAt: receivedAt,
      notes: `Live WooCommerce Order #${wcOrderId}. ${eligibility.reason}. ${rawOrderObj?.customer_note || ''}`.trim(),
    };

    const excludedEvent: WebhookEvent = {
      id: `evt-excl-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: excludedOrder.id,
      invoiceNumber,
      customerName,
      customerPhone,
      amount: computedTotal,
      status: 'success',
      skipReason: eligibility.reason,
      orderStatus: excludedOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierStatus: 'COURIER_NOT_REQUIRED',
      courierSkipReason: eligibility.reason,
      smsSent: false,
      rawPayload: rawOrderObj,
      receivedAt,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('orders').updateOne(
          { $or: [{ id: stableOrderId }, { invoiceNumber }] },
          buildSafeMongoUpdate(excludedOrder, ['waybillError', 'waybillNumber', 'waybillId', 'transExpressTrackingNumber']),
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_events').updateOne(
          { id: excludedEvent.id },
          buildSafeMongoUpdate(excludedEvent),
          { upsert: true }
        ),
      ]).catch((err) => {
        console.warn('[WooCourierPipeline] Excluded order MongoDB write error:', err?.message || err);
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
      status: finalOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null,
      paymentStatus: eligibility.isPaid ? 'Paid' : eligibility.isCod ? 'COD' : 'Paid',
      transactionId: rawOrderObj?.transaction_id || undefined,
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
      smsConfirmationSent: false,
      createdAt: existingOrder?.createdAt || rawOrderObj?.date_created || receivedAt,
      updatedAt: receivedAt,
      notes: `Live WooCommerce Order #${wcOrderId}. [MANUAL REVIEW REQUIRED] ${eligibility.reason} ${rawOrderObj?.customer_note || ''}`.trim(),
    };

    const manualReviewEvent: WebhookEvent = {
      id: `evt-rev-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source,
      event: eventTopic,
      orderId: manualReviewOrder.id,
      invoiceNumber,
      customerName,
      customerPhone,
      amount: computedTotal,
      status: 'processing',
      skipReason: eligibility.reason,
      orderStatus: manualReviewOrder.status,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: 'MANUAL_REVIEW',
      courierStatus: 'MANUAL_REVIEW',
      courierSkipReason: eligibility.reason,
      smsSent: false,
      rawPayload: rawOrderObj,
      receivedAt,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('orders').updateOne(
          { $or: [{ id: stableOrderId }, { invoiceNumber }] },
          buildSafeMongoUpdate(manualReviewOrder, ['waybillError', 'waybillNumber', 'waybillId', 'transExpressTrackingNumber']),
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_events').updateOne(
          { id: manualReviewEvent.id },
          buildSafeMongoUpdate(manualReviewEvent),
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_logs').insertOne({
          event: 'order.manual_review',
          orderId: manualReviewOrder.id,
          invoiceNumber,
          shippingMethod: eligibility.shippingMethod,
          shippingInstanceId: eligibility.shippingInstanceId,
          shippingMethodTitle: eligibility.shippingMethodTitle,
          reason: eligibility.reason,
          createdAt: new Date(),
        }),
      ]).catch((err) => {
        console.warn('[WooCourierPipeline] Manual review MongoDB write error:', err?.message || err);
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
      status: finalOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null,
      paymentStatus: eligibility.isPaid ? 'Paid' : eligibility.isCod ? 'COD' : 'Paid',
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      waybillGenerated: false,
      waybillError: eligibility.reason || 'Missing valid recipient delivery details.',
      courierStatus: 'FAILED',
      waybillAttempts: Number(existingOrder?.waybillAttempts || 0) + 1,
      waybillLastAttemptAt: receivedAt,
      waybillBookingRef: bookingRef,
      createdAt: existingOrder?.createdAt || rawOrderObj?.date_created || receivedAt,
      updatedAt: receivedAt,
    };

    if (mongoConn) {
      await mongoConn.db.collection('orders').updateOne(
        { $or: [{ id: stableOrderId }, { invoiceNumber }] },
        buildSafeMongoUpdate(invalidOrder),
        { upsert: true }
      );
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
      customerPhone,
      amount: computedTotal,
      status: 'failed',
      orderStatus: invalidOrder.status,
      waybillError: invalidOrder.waybillError,
      courierStatus: 'FAILED',
      rawPayload: rawOrderObj,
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
    // Prepare physical items description (if order has mixed physical + gift card, list physical items first)
    const physicalLineItems = lineItemsRaw.filter((li) => !isGiftOrNonPhysicalItem(li));
    const descriptionSource = physicalLineItems.length > 0 ? physicalLineItems : lineItemsRaw;
    const orderDescription =
      descriptionSource.length > 0
        ? descriptionSource.map((i: any) => `${i.name || 'Item'} (x${i.quantity || 1})`).join(', ')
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
      explicitCityId: Number(shipping.city_id || billing.city_id || rawOrderObj?.city_id) || undefined,
      note: `${rawOrderObj?.customer_note ? `${rawOrderObj.customer_note} | ` : ''}Ref: ${bookingRef}`,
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
        resolveCustomerSmsPhone({
          billingPhone: billing.phone,
          shippingPhone: shipping.phone,
          fallbackPhone: customerPhone,
        }).formattedPhone || normalizeTransExpressPhone(customerPhone) || customerPhone;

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
      };
    }

    const nextCourierStatus: Order['courierStatus'] = realWaybill
      ? 'BOOKED'
      : teResult.timedOut
      ? 'INDETERMINATE_TIMEOUT'
      : 'FAILED';

    const phoneResolution = resolveCustomerSmsPhone({
      billingPhone: billing.phone,
      shippingPhone: shipping.phone,
      fallbackPhone: customerPhone,
    });

    const newOrder: Order = {
      ...(existingOrder || {}),
      id: stableOrderId,
      invoiceNumber,
      wcOrderId,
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
      status: finalOrderStatus,
      isPaid: eligibility.isPaid,
      datePaid: rawOrderObj?.date_paid || rawOrderObj?.date_paid_gmt || null,
      paymentStatus: eligibility.isPaid ? 'Paid' : eligibility.isCod ? 'COD' : 'Paid',
      transactionId: rawOrderObj?.transaction_id || existingOrder?.transactionId,
      shippingMethod: eligibility.shippingMethod,
      shippingMethodTitle: eligibility.shippingMethodTitle,
      shippingInstanceId: eligibility.shippingInstanceId,
      courierDecision: eligibility.decision,
      courierDecisionReason: eligibility.reason,
      courierCodAmount: eligibility.codAmount,
      createdAt: existingOrder?.createdAt || rawOrderObj?.date_created || receivedAt,
      updatedAt: receivedAt,
      waybillGenerated: Boolean(realWaybill),
      waybillNumber: realWaybill?.trackingNumber,
      waybillId: realWaybill?.id,
      transExpressTrackingNumber: realWaybill?.trackingNumber,
      waybillError: realWaybill ? undefined : teResult.errorMessage,
      courierStatus: nextCourierStatus,
      courierSkipReason: undefined,
      waybillAttempts: attemptNumber,
      waybillLastAttemptAt: receivedAt,
      waybillBookingRef: bookingRef,
      waybillLastRequestRef: teResult.redactedRequestRef,
      transExpressResponse: teResult.responseSummary,
      smsConfirmationSent: Boolean(existingOrder?.smsConfirmationSent),
      smsStatus: realWaybill ? existingOrder?.smsStatus || 'PENDING' : existingOrder?.smsStatus,
      smsRecipient: phoneResolution.formattedPhone || existingOrder?.smsRecipient,
      notes: `Live WooCommerce Order #${wcOrderId}. Event: ${eventTopic}. ${signatureReason || 'Verified'}.${
        realWaybill
          ? ` [Trans Express Waybill: ${realWaybill.trackingNumber}]`
          : ` [Trans Express Courier Error: ${teResult.errorMessage}]`
      } ${rawOrderObj?.customer_note || ''}`.trim(),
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
              { $or: [{ id: realWaybill.id }, { trackingNumber: realWaybill.trackingNumber }, { bookingRef }] },
              buildSafeMongoUpdate(realWaybill),
              { upsert: true }
            )
          );
        }

        // Only upsert customer / deduct stock once per order
        if (!existingOrder) {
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
              if (!item.sku || !item.isRegistered || item.costPrice <= 0) continue;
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
        console.warn('[WooCourierPipeline] MongoDB write error:', mongoErr?.message || mongoErr);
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
      rawPayload: rawOrderObj,
      receivedAt,
      errorMessage: teResult.errorMessage,
    };

    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('webhook_events').updateOne(
          { id: webhookEvent.id },
          { $set: webhookEvent },
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_logs').insertOne({
          event: realWaybill ? 'order.processed' : 'waybill.failed',
          orderId: newOrder.id,
          invoiceNumber: newOrder.invoiceNumber,
          trackingNumber: realWaybill?.trackingNumber || null,
          smsStatus: smsStatus || null,
          smsCampaignId: smsCampaignId || null,
          error: teResult.errorMessage || null,
          createdAt: new Date(),
        }),
      ]).catch(() => {});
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
