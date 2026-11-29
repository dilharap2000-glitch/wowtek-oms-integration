import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  broadcastLiveUpdate,
  getServerStore,
  saveServerWebhookEvent,
  saveServerOrder,
} from '@/lib/serverStore';
import { connectToMongoDB } from '@/lib/mongodb';
import { resolveUberConfigurationAsync } from '@/lib/uberToken';
import { WebhookEvent, Order, OrderItem } from '@/types';

export const dynamic = 'force-dynamic';

// Fallback in-memory idempotency guard when MongoDB is unavailable
const recentProcessedEventIds = new Set<string>();

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, x-uber-signature, x-uber-store-id, x-store-id, x-location-id',
    },
  });
}

type CandidateSecretEntry = {
  secret: string;
  sourceLabel: string;
};

async function getCandidateWebhookSecrets(): Promise<CandidateSecretEntry[]> {
  const cfg = await resolveUberConfigurationAsync().catch(() => null);
  const rawEntries: Array<{ value: unknown; sourceLabel: string }> = [
    { value: process.env.UBER_WEBHOOK_SECRET, sourceLabel: 'env:UBER_WEBHOOK_SECRET' },
    { value: process.env.UBER_WEBHOOK_SIGNING_KEY, sourceLabel: 'env:UBER_WEBHOOK_SIGNING_KEY' },
    { value: process.env.UBER_WEBHOOK_CLIENT_SECRET, sourceLabel: 'env:UBER_WEBHOOK_CLIENT_SECRET' },
    { value: process.env.UBER_PRIMARY_SECRET, sourceLabel: 'env:UBER_PRIMARY_SECRET' },
    { value: process.env.UBER_SECONDARY_SECRET, sourceLabel: 'env:UBER_SECONDARY_SECRET' },
    { value: cfg?.clientSecret, sourceLabel: `resolvedCfg:${cfg?.credentialSource || 'active'}` },
    { value: process.env.UBER_SANDBOX_CLIENT_SECRET, sourceLabel: 'env:UBER_SANDBOX_CLIENT_SECRET' },
    { value: process.env.UBER_PROD_CLIENT_SECRET, sourceLabel: 'env:UBER_PROD_CLIENT_SECRET' },
    { value: process.env.UBER_CLIENT_SECRET, sourceLabel: 'env:UBER_CLIENT_SECRET' },
    { value: process.env.ClientSecret, sourceLabel: 'env:ClientSecret' },
    { value: process.env.OAuth_ClientSecret, sourceLabel: 'env:OAuth_ClientSecret' },
  ];

  // Also load any saved Uber webhook/client secrets directly from MongoDB regardless of active authSource/env filter
  try {
    const mongoConn = await connectToMongoDB(1).catch(() => null);
    if (mongoConn) {
      const { db } = mongoConn;
      const [appSettingsDoc, uberSettingsType, uberSettingsKey, uberSettingsCol] = await Promise.all([
        db.collection('settings').findOne({ id: 'app_settings' }).catch(() => null),
        db.collection('settings').findOne({ type: 'uber' }).catch(() => null),
        db.collection('settings').findOne({ key: 'uber_eats' }).catch(() => null),
        db.collection('uber_settings').findOne({}).catch(() => null),
      ]);
      const apiCfg = (appSettingsDoc?.apiConfig || {}) as Record<string, unknown>;
      const mongoSources: Array<{ doc: Record<string, unknown> | null | undefined; prefix: string }> = [
        { doc: apiCfg, prefix: 'mongo:app_settings.apiConfig' },
        { doc: uberSettingsType, prefix: 'mongo:settings(type=uber)' },
        { doc: uberSettingsKey, prefix: 'mongo:settings(key=uber_eats)' },
        { doc: uberSettingsCol, prefix: 'mongo:uber_settings' },
      ];
      const secretKeys = [
        'uberEatsWebhookSecret',
        'uberWebhookSecret',
        'webhookSigningKey',
        'webhookSecret',
        'primarySecret',
        'secondarySecret',
        'uberEatsClientSecret',
        'oauthClientSecret',
        'OAuth_ClientSecret',
        'ClientSecret',
        'clientSecret',
      ];
      for (const { doc, prefix } of mongoSources) {
        if (!doc || typeof doc !== 'object') continue;
        for (const key of secretKeys) {
          if (typeof doc[key] === 'string') {
            rawEntries.push({ value: doc[key], sourceLabel: `${prefix}.${key}` });
          }
        }
      }
    }
  } catch {
    // Non-fatal: continue with env & resolvedCfg candidates
  }

  const deduped = new Map<string, CandidateSecretEntry>();
  for (const item of rawEntries) {
    if (typeof item.value !== 'string') continue;
    const trimmed = item.value.trim();
    if (
      !trimmed ||
      trimmed.length < 6 ||
      trimmed.toLowerCase().startsWith('your_uber_') ||
      trimmed.toLowerCase().startsWith('replace_with_')
    ) {
      continue;
    }
    if (!deduped.has(trimmed)) {
      deduped.set(trimmed, { secret: trimmed, sourceLabel: item.sourceLabel });
    }
  }

  return Array.from(deduped.values());
}

async function verifyUberSignature(
  rawBodyBytes: Buffer,
  signatureHeader: string | null
): Promise<{
  verified: boolean | null;
  hasSecret: boolean;
  checkedSources: string[];
  matchedSource?: string;
}> {
  const candidates = await getCandidateWebhookSecrets();
  const hasSecret = candidates.length > 0;
  const checkedSources = candidates.map((c) => c.sourceLabel);

  if (!signatureHeader || !signatureHeader.trim()) {
    return { verified: null, hasSecret, checkedSources };
  }
  if (!hasSecret) {
    return { verified: null, hasSecret: false, checkedSources };
  }

  const rawHeader = signatureHeader.trim();
  const cleanSignature = rawHeader.replace(/^sha256=/i, '').trim();
  const cleanHex = cleanSignature.toLowerCase();
  const incomingHexBuf = Buffer.from(cleanHex, 'utf8');

  let incomingB64Decoded: Buffer | null = null;
  if (/^[A-Za-z0-9+/=_-]+$/.test(cleanSignature)) {
    try {
      const normalizedB64 = cleanSignature.replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(normalizedB64, 'base64');
      if (decoded.length === 32) {
        incomingB64Decoded = decoded;
      }
    } catch {
      incomingB64Decoded = null;
    }
  }

  for (const candidate of candidates) {
    try {
      const hmacDigest = crypto.createHmac('sha256', candidate.secret).update(rawBodyBytes).digest();

      const expectedHexBuf = Buffer.from(hmacDigest.toString('hex').toLowerCase(), 'utf8');
      if (
        incomingHexBuf.length === expectedHexBuf.length &&
        crypto.timingSafeEqual(incomingHexBuf, expectedHexBuf)
      ) {
        return {
          verified: true,
          hasSecret: true,
          checkedSources,
          matchedSource: candidate.sourceLabel,
        };
      }

      if (
        incomingB64Decoded &&
        incomingB64Decoded.length === hmacDigest.length &&
        crypto.timingSafeEqual(incomingB64Decoded, hmacDigest)
      ) {
        return {
          verified: true,
          hasSecret: true,
          checkedSources,
          matchedSource: `${candidate.sourceLabel}:base64`,
        };
      }
    } catch {
      // Check next candidate secret
    }
  }

  return { verified: false, hasSecret: true, checkedSources };
}

function normalizeWebhookItems(items: any[], fallbackName: string, fallbackAmount: number): OrderItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    return [
      {
        sku: 'WT-UBR-ITEM',
        barcode: '4790000000000',
        name: fallbackName || 'Uber Eats Retail Order',
        quantity: 1,
        unitPrice: fallbackAmount,
        costPrice: 0,
        isRegistered: false,
      },
    ];
  }

  return items.map((it: any) => {
    const qty = parseInt(String(it?.quantity || 1), 10) || 1;
    const rawUnitCents = it?.price?.unit_price?.amount;
    const rawTotalCents = it?.price?.total_price?.amount;
    const rawDirectPrice = it?.price ?? it?.unit_price ?? 0;
    const unitPrice =
      rawUnitCents !== undefined && rawUnitCents !== null
        ? Number(rawUnitCents) / 100
        : rawTotalCents !== undefined && rawTotalCents !== null
        ? Number(rawTotalCents) / 100 / qty
        : typeof rawDirectPrice === 'number'
        ? rawDirectPrice
        : parseFloat(String(rawDirectPrice)) || 0;

    return {
      sku: it?.external_data || it?.sku || `WT-UBR-${it?.id || 'ITEM'}`,
      barcode: it?.barcode || '4790000000000',
      name: it?.name || it?.title || 'Uber Eats Item',
      quantity: qty,
      unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
      costPrice: parseFloat(String(it?.costPrice || 0)) || 0,
      isRegistered: true,
      uberItemId: it?.id ? String(it.id) : it?.uberItemId ? String(it.uberItemId) : undefined,
      uberInstanceId: it?.instance_id
        ? String(it.instance_id)
        : it?.uberInstanceId
        ? String(it.uberInstanceId)
        : undefined,
      replacementPreference:
        it?.fulfillment_action?.action_type || it?.special_instructions || undefined,
    };
  });
}

async function isDuplicateWebhookEvent(
  eventId: string,
  meta?: { orderId?: string; eventType?: string }
): Promise<boolean> {
  if (!eventId) return false;

  const eventLower = String(meta?.eventType || '').toLowerCase();
  const isOrderCreationEvent =
    !eventLower.startsWith('store.') &&
    eventLower !== 'eats.report.success' &&
    Boolean(meta?.orderId);

  const checkOrderPresent = async (): Promise<boolean> => {
    if (!isOrderCreationEvent || !meta?.orderId) return true;
    try {
      const mongoConn = await connectToMongoDB();
      if (mongoConn) {
        const orderExists = await mongoConn.db
          .collection('orders')
          .findOne(
            {
              $or: [
                { uberOrderId: meta.orderId },
                { uber_order_id: meta.orderId },
                { orderId: meta.orderId },
              ],
            },
            { projection: { _id: 1 } }
          )
          .catch(() => null);
        return Boolean(orderExists);
      }
    } catch {
      return true;
    }
    const localOrders = getServerStore().orders || [];
    return localOrders.some(
      (o: any) =>
        o?.uberOrderId === meta.orderId ||
        o?.uber_order_id === meta.orderId ||
        o?.orderId === meta.orderId
    );
  };

  if (recentProcessedEventIds.has(eventId)) {
    return await checkOrderPresent();
  }

  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      const existing = await mongoConn.db
        .collection('webhook_events')
        .findOne({ uberEventId: eventId, status: { $ne: 'failed' } }, { projection: { _id: 1 } })
        .catch(() => null);
      if (existing) {
        const orderPresent = await checkOrderPresent();
        if (orderPresent) {
          recentProcessedEventIds.add(eventId);
          return true;
        }
      }
    }
  } catch {
    // Non-blocking idempotency check
  }
  return false;
}

function recordProcessedEventId(eventId: string) {
  if (!eventId) return;
  recentProcessedEventIds.add(eventId);
  if (recentProcessedEventIds.size > 1000) {
    const first = recentProcessedEventIds.values().next().value;
    if (first) recentProcessedEventIds.delete(first);
  }
}

async function saveUberWebhookEvent(
  payload: any,
  signatureVerified: boolean | null = null,
  uberEventId?: string
) {
  try {
    const now = new Date().toISOString();
    const eventType = String(
      payload?.event_type || payload?.event || 'orders.notification'
    ).trim();
    const eventLower = eventType.toLowerCase();

    // 1. Handle Uber Eats Financial Settlement Report Event
    if (eventLower === 'eats.report.success') {
      const { report_type, report_metadata } = payload;
      broadcastLiveUpdate({
        type: 'ubereats_report_processed',
        reportType: report_type,
        workflowId: report_metadata?.workflow_id,
        timestamp: now,
      });
      const mongoConn = await connectToMongoDB();
      if (mongoConn && uberEventId) {
        await mongoConn.db.collection('webhook_events').updateOne(
          { uberEventId },
          {
            $set: {
              id: `evt-uber-${uberEventId}`,
              uberEventId,
              source: 'ubereats',
              event: eventType,
              status: 'success',
              rawPayload: payload,
              receivedAt: now,
            },
          },
          { upsert: true }
        );
      }
      return;
    }

    // 2. Handle Store Provisioned / Deprovisioned Webhooks
    if (eventLower === 'store.provisioned' || eventLower === 'store.deprovisioned') {
      const storeId = String(
        payload?.meta?.resource_id ||
          payload?.meta?.user_id ||
          payload?.store_id ||
          payload?.store?.id ||
          'ba8761b9-5679-4bcd-845d-8b0baacf9e5d'
      ).trim();
      const provisioned = eventLower === 'store.provisioned';

      const storeEvt: WebhookEvent = {
        id: `evt-uber-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        source: 'ubereats',
        event: eventType,
        orderId: 'N/A',
        invoiceNumber: 'N/A',
        storeId,
        storeName: payload?.store?.name || 'Uber Eats Store',
        branchName: 'Central Hub',
        amount: 0,
        status: 'success',
        orderStatus: provisioned ? 'ONLINE' : 'DEPROVISIONED',
        rawPayload: payload,
        receivedAt: now,
      };
      saveServerWebhookEvent(storeEvt);
      broadcastLiveUpdate({
        type: 'uber_store_provisioning_event',
        event: eventType,
        storeId,
        provisioned,
        timestamp: now,
      });

      const mongoConn = await connectToMongoDB();
      if (mongoConn) {
        await Promise.allSettled([
          mongoConn.db.collection('webhook_events').updateOne(
            uberEventId ? { uberEventId } : { id: storeEvt.id },
            {
              $set: {
                ...storeEvt,
                ...(uberEventId ? { uberEventId } : {}),
                ...(signatureVerified !== null ? { uberSignatureVerified: signatureVerified } : {}),
              },
            },
            { upsert: true }
          ),
          mongoConn.db.collection('app_settings').updateOne(
            { key: 'uber_store_state', storeId },
            {
              $set: {
                key: 'uber_store_state',
                storeId,
                integrationActive: provisioned,
                lastWebhookEvent: eventType,
                updatedAt: now,
              },
            },
            { upsert: true }
          ),
        ]);
      }
      return;
    }

    const orderData = payload?.order || payload || {};
    const fullOrderId = String(
      payload?.meta?.resource_id ||
        payload?.order?.id ||
        payload?.order_id ||
        payload?.id ||
        ''
    ).trim();

    const rawDisplay = String(
      payload?.order?.display_id ||
        payload?.display_id ||
        (fullOrderId ? fullOrderId.slice(-5).toUpperCase() : '')
    )
      .replace(/^#/, '')
      .trim()
      .toUpperCase();

    const shortDisplayId = rawDisplay.replace(/^UBER-/i, '') || `UBR${Date.now().toString().slice(-5)}`;
    const displayId = `UBER-${shortDisplayId}`;

    const cfgSnapshot = await resolveUberConfigurationAsync().catch(() => null);
    const storeId = String(
      payload?.meta?.user_id ||
        payload?.order?.store?.id ||
        payload?.store_id ||
        orderData?.store_id ||
        cfgSnapshot?.storeId ||
        'ba8761b9-5679-4bcd-845d-8b0baacf9e5d'
    ).trim();

    const rawIncomingStatus = String(
      payload?.order?.current_state ||
        payload?.meta?.status ||
        orderData?.status ||
        orderData?.state ||
        payload?.current_order_state?.status ||
        ''
    ).trim();

    const normalizedIncoming = rawIncomingStatus
      .toUpperCase()
      .replace(/[\s-]+/g, '_');

    const isFailureWebhook = eventLower.includes('failure');
    const isReleaseWebhook = eventLower.includes('release');
    const isFulfillmentResolvedWebhook = eventLower.includes('fulfillment_issues.resolved');
    const isInitialNotificationEvent =
      eventLower === 'orders.notification' ||
      eventLower === 'orders.scheduled.notification' ||
      eventLower === 'orders.release';
    const isCustomerOrderEditWebhook =
      eventLower.includes('customer_order_edit') ||
      eventLower.includes('order_edit') ||
      (!isInitialNotificationEvent && !isReleaseWebhook && eventLower.includes('edit'));
    const isCancelledWebhook =
      eventLower.includes('cancel') ||
      normalizedIncoming.includes('CANCEL') ||
      normalizedIncoming.includes('DENI') ||
      normalizedIncoming.includes('DENY');

    const isPendingWebhook =
      !normalizedIncoming ||
      normalizedIncoming === 'POS' ||
      normalizedIncoming === 'POS_CREATED' ||
      normalizedIncoming === 'ORDER_CREATED' ||
      normalizedIncoming === 'CREATED' ||
      normalizedIncoming === 'NEW' ||
      normalizedIncoming === 'OFFERED' ||
      normalizedIncoming === 'PENDING' ||
      normalizedIncoming === 'PENDING_ACCEPTANCE' ||
      normalizedIncoming === 'AWAITING_ACCEPTANCE' ||
      normalizedIncoming === 'WAITING_ACCEPTANCE' ||
      normalizedIncoming === 'UNACCEPTED' ||
      normalizedIncoming.includes('PENDING');

    const resolvedStatus = isFailureWebhook
      ? 'FAILED'
      : isCancelledWebhook
      ? 'CANCELLED'
      : isReleaseWebhook && !normalizedIncoming
      ? 'ACCEPTED'
      : isPendingWebhook
      ? 'PENDING_ACCEPTANCE'
      : normalizedIncoming;

    const resolvedUberStatus = resolvedStatus;

    const rawCents =
      payload?.order?.payment?.charges?.total?.amount ??
      payload?.payment?.charges?.total?.amount;
    const rawFallbackTotal =
      orderData?.total ??
      payload?.total ??
      payload?.current_order_state?.total_price?.amount ??
      0;
    const amount =
      rawCents !== undefined && rawCents !== null
        ? Number(rawCents) / 100 || 0
        : typeof rawFallbackTotal === 'number'
        ? rawFallbackTotal > 1000
          ? rawFallbackTotal / 100
          : rawFallbackTotal
        : parseFloat(String(rawFallbackTotal)) || 0;

    const customerName = String(
      payload?.order?.eater?.first_name ||
        payload?.customer_name ||
        payload?.customer?.name ||
        orderData?.customer?.name ||
        'Uber Customer · Colombo'
    ).trim();

    const customerPhone = String(
      payload?.order?.eater?.phone ||
        payload?.customer_phone ||
        payload?.customer?.phone ||
        orderData?.customer?.phone ||
        '+94 77 123 4567'
    ).trim();

    const rawItems =
      orderData?.items ||
      orderData?.carts ||
      orderData?.cart?.items ||
      payload?.current_order_state?.items ||
      payload?.updated_items ||
      [];

    const orderItems = normalizeWebhookItems(
      rawItems,
      payload?.item_name || 'Uber Eats Retail Order',
      amount
    );

    const computedAmount =
      amount > 0
        ? amount
        : orderItems.reduce((sum, it) => sum + (Number(it.unitPrice) || 0) * (it.quantity || 1), 0);
    const feeAmount = Math.round((computedAmount * 15.4) / 100);
    const effectiveOrderId = fullOrderId || shortDisplayId;

    const resolvedFulfillmentIssues = Array.isArray(payload?.fulfillment_issues)
      ? payload.fulfillment_issues
      : Array.isArray(payload?.order?.cart?.fulfillment_issues)
      ? payload.order.cart.fulfillment_issues
      : undefined;

    const editSummary = isFulfillmentResolvedWebhook
      ? `Customer fulfillment issue response received (${resolvedFulfillmentIssues?.length ?? 0} issue(s))`
      : isCustomerOrderEditWebhook
      ? `Live order edit (${eventType}) synced — ${orderItems.length} item(s), Rs. ${computedAmount}`
      : undefined;

    const evt: WebhookEvent = {
      id: `evt-uber-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source: 'ubereats',
      event: eventType,
      orderId: effectiveOrderId,
      invoiceNumber: displayId,
      storeId,
      storeName: payload?.order?.store?.name || payload?.store_name || 'Uber Eats Store',
      branchName: 'Central Hub',
      amount: computedAmount,
      status: isFailureWebhook ? 'failed' : 'success',
      orderStatus: resolvedStatus,
      customerName,
      customerPhone,
      rawPayload: payload,
      receivedAt: now,
    };

    const newOrder: Order = {
      id: `ord-ubr-${shortDisplayId}`,
      invoiceNumber: displayId,
      channel: 'ubereats',
      channelName: `Uber Eats Retail (${payload?.order?.store?.name || payload?.store_name || 'Central Hub'})`,
      storeId,
      storeName: payload?.order?.store?.name || payload?.store_name || 'Uber Eats Store',
      branchName: 'Central Hub',
      externalStoreId: storeId,
      paymentGateway: 'card_online',
      paymentGatewayName: 'Uber In-App Payment',
      customerName,
      customerPhone,
      deliveryAddress: payload?.delivery_address || orderData?.delivery_address || 'Delivery Address',
      city: 'Colombo',
      items: orderItems,
      grossTotal: computedAmount,
      platformFeePercent: 15.4,
      platformFeeAmount: feeAmount,
      gatewayFeePercent: 0,
      gatewayFeeAmount: 0,
      courierFee: 0,
      costOfGoods: 0,
      netProfit: Math.max(0, computedAmount - feeAmount),
      profitStatus: 'Calculated',
      hasUnregisteredItems: false,
      unregisteredItemsCount: 0,
      status: resolvedStatus as Order['status'],
      createdAt: now,
      updatedAt: now,
      waybillGenerated: false,
      notes: isFailureWebhook
        ? `Uber Order Failure: ${payload?.meta?.failure_reason || payload?.failure_reason || payload?.reason || 'Order failed on Uber'}`
        : `Uber Eats Live Order: ${displayId}`,
      ...(resolvedFulfillmentIssues
        ? {
            fulfillmentStatus: 'CUSTOMER_RESOLVED' as const,
            fulfillmentIssues: resolvedFulfillmentIssues,
          }
        : {}),
      ...(isCustomerOrderEditWebhook || isFulfillmentResolvedWebhook
        ? {
            lastLiveOrderEditAt: now,
            liveOrderEditSummary: editSummary,
          }
        : {}),
    };

    const extraOrderFields = {
      channel: 'ubereats',
      source: 'ubereats',
      provider: 'ubereats',
      eventType,
      orderId: effectiveOrderId,
      uberOrderId: fullOrderId || null,
      uber_order_id: fullOrderId || null,
      orderNumber: shortDisplayId,
      displayId: shortDisplayId,
      display_id: displayId,
      formatted_display_id: displayId,
      short_display_id: shortDisplayId,
      clean_order_id: shortDisplayId,
      uberStatus: resolvedUberStatus,
      orderStatus: resolvedStatus,
      amount: computedAmount,
      rawPayload: payload,
    };

    const orderPayloadWithExtra = { ...newOrder, ...extraOrderFields } as Order;

    saveServerWebhookEvent(evt);
    saveServerOrder(orderPayloadWithExtra);

    console.info('[Uber Webhook] Stage 4 Normalized', {
      eventType,
      eventId: uberEventId || null,
      orderId: effectiveOrderId,
      invoiceNumber: displayId,
      storeId,
      resolvedStatus,
      isCustomerOrderEditWebhook,
      amount: computedAmount,
      itemCount: orderItems.length,
    });

    broadcastLiveUpdate({
      type: 'webhook_ubereats_event',
      data: {
        eventType,
        orderId: effectiveOrderId,
        uber_order_id: fullOrderId || null,
        display_id: displayId,
        storeId,
        status: resolvedStatus,
        uberStatus: resolvedUberStatus,
        items: orderItems,
        amount: computedAmount,
        invoiceNumber: displayId,
        fulfillmentStatus: newOrder.fulfillmentStatus,
        liveOrderEditSummary: editSummary,
        rawPayload: payload,
      },
      timestamp: now,
    });

    if (isFulfillmentResolvedWebhook) {
      broadcastLiveUpdate({
        type: 'order_fulfillment_resolved',
        orderId: effectiveOrderId,
        uber_order_id: fullOrderId || null,
        fulfillmentIssues: resolvedFulfillmentIssues,
        order: orderPayloadWithExtra,
        event: evt,
        timestamp: now,
      });
    } else if (isCustomerOrderEditWebhook) {
      broadcastLiveUpdate({
        type: 'order_live_edited',
        orderId: effectiveOrderId,
        uber_order_id: fullOrderId || null,
        summary: editSummary,
        items: orderItems,
        amount: computedAmount,
        order: orderPayloadWithExtra,
        event: evt,
        timestamp: now,
      });
    } else if (isFailureWebhook) {
      broadcastLiveUpdate({
        type: 'order_failed',
        orderId: effectiveOrderId,
        uber_order_id: fullOrderId || null,
        reason: payload?.meta?.failure_reason || payload?.failure_reason || payload?.reason,
        order: orderPayloadWithExtra,
        event: evt,
        timestamp: now,
      });
    } else {
      broadcastLiveUpdate({
        type: 'new_order_webhook',
        order: orderPayloadWithExtra,
        event: evt,
        timestamp: now,
      });
    }

    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      const db = mongoConn.db;
      const nowDate = new Date();

      const webhookEventFilter = uberEventId ? { uberEventId } : { id: evt.id };
      await db.collection('webhook_events').updateOne(
        webhookEventFilter,
        {
          $set: {
            ...evt,
            ...extraOrderFields,
            ...(uberEventId ? { uberEventId } : {}),
            ...(signatureVerified !== null ? { uberSignatureVerified: signatureVerified } : {}),
          },
        },
        { upsert: true }
      );

      const omsFilter = fullOrderId
        ? {
            $or: [
              { uberOrderId: fullOrderId },
              { uber_order_id: fullOrderId },
              { orderId: fullOrderId },
            ],
          }
        : { invoiceNumber: displayId };
      const existingOms = await db.collection('oms_orders').findOne(omsFilter).catch(() => null);
      const existingOmsUpper = String(
        existingOms?.uberStatus || existingOms?.orderStatus || existingOms?.status || ''
      )
        .trim()
        .toUpperCase();
      const omsProgressed =
        existingOmsUpper === 'ACCEPTED' ||
        existingOmsUpper === 'READY_FOR_PICKUP' ||
        existingOmsUpper === 'READY' ||
        existingOmsUpper === 'COMPLETED' ||
        existingOmsUpper === 'CANCELLED';
      const preserveOmsStatus =
        omsProgressed &&
        !isFailureWebhook &&
        !isCancelledWebhook &&
        resolvedStatus === 'PENDING_ACCEPTANCE';

      const omsDoc = {
        ...extraOrderFields,
        state: orderData?.state || (preserveOmsStatus ? existingOmsUpper : resolvedStatus),
        status: preserveOmsStatus ? existingOms?.status || existingOmsUpper : resolvedStatus,
        ...(preserveOmsStatus
          ? {
              uberStatus: existingOms?.uberStatus || existingOmsUpper,
              orderStatus: existingOms?.orderStatus || existingOmsUpper,
            }
          : {}),
        carts: orderData?.carts || (orderData?.cart ? [orderData.cart] : rawItems),
        items: orderItems,
        grossTotal: computedAmount,
        platformFeeAmount: feeAmount,
        netProfit: Math.max(0, computedAmount - feeAmount),
        invoiceNumber: displayId,
        storeId,
        customerName,
        customerPhone,
        deliveryAddress: newOrder.deliveryAddress,
        ...(resolvedFulfillmentIssues
          ? {
              fulfillmentStatus: 'CUSTOMER_RESOLVED',
              fulfillmentIssues: resolvedFulfillmentIssues,
            }
          : {}),
        ...(isCustomerOrderEditWebhook || isFulfillmentResolvedWebhook
          ? {
              lastLiveOrderEditAt: now,
              liveOrderEditSummary: editSummary,
            }
          : {}),
        updated_at: nowDate,
        updatedAt: now,
      };

      await db.collection('oms_orders').updateOne(
        omsFilter,
        {
          $set: omsDoc,
          $setOnInsert: {
            created_at: nowDate,
            createdAt: now,
          },
        },
        { upsert: true }
      );

      const fullOrderDoc = {
        ...newOrder,
        ...extraOrderFields,
        ...(signatureVerified !== null ? { uberSignatureVerified: signatureVerified } : {}),
        ...(isReleaseWebhook ? { fastReleaseTriggeredAt: now } : {}),
        ...(isCustomerOrderEditWebhook ? { lastWebhookEditedAt: now } : {}),
        updatedAt: now,
      };
      const { createdAt: docCreatedAt, ...docWithoutCreatedAt } = fullOrderDoc;

      const upsertTarget = async (colName: string) => {
        if (fullOrderId) {
          const matchFilter = {
            $or: [
              { uberOrderId: fullOrderId },
              { uber_order_id: fullOrderId },
              { orderId: fullOrderId },
              {
                invoiceNumber: displayId,
                channel: 'ubereats',
                uberOrderId: { $in: [null, ''] },
              },
            ],
          };
          const existingDoc = await db.collection(colName).findOne(matchFilter).catch(() => null);
          const existingUpper = String(
            existingDoc?.uberStatus || existingDoc?.orderStatus || existingDoc?.status || ''
          )
            .trim()
            .toUpperCase();
          const alreadyProgressed =
            existingUpper === 'ACCEPTED' ||
            existingUpper === 'READY_FOR_PICKUP' ||
            existingUpper === 'READY' ||
            existingUpper === 'COMPLETED' ||
            existingUpper === 'CANCELLED';

          // Never let a duplicate notification, release, or live edit regress an accepted/ready order
          const shouldPreserveStatus =
            alreadyProgressed &&
            !isFailureWebhook &&
            !isCancelledWebhook &&
            resolvedStatus === 'PENDING_ACCEPTANCE';

          const setFields: Record<string, any> = {
            ...docWithoutCreatedAt,
            orderId: fullOrderId,
            uberOrderId: fullOrderId,
          };

          if (shouldPreserveStatus && existingDoc) {
            setFields.status = existingDoc.status || existingUpper;
            setFields.uberStatus = existingDoc.uberStatus || existingUpper;
            setFields.orderStatus = existingDoc.orderStatus || existingUpper;
          }

          return await db.collection(colName).updateOne(
            matchFilter,
            {
              $set: setFields,
              $setOnInsert: { createdAt: docCreatedAt || now },
            },
            { upsert: true }
          );
        } else {
          return await db.collection(colName).insertOne({
            ...fullOrderDoc,
            createdAt: docCreatedAt || now,
          });
        }
      };

      const ordersWriteRes = await upsertTarget('orders');
      console.info('[Uber Webhook] Stage 5 Mongo Persisted', {
        database: db.databaseName,
        collection: 'orders',
        orderId: effectiveOrderId,
        invoiceNumber: displayId,
        upsertedCount: (ordersWriteRes as any)?.upsertedCount ?? 0,
        matchedCount: (ordersWriteRes as any)?.matchedCount ?? 0,
        modifiedCount: (ordersWriteRes as any)?.modifiedCount ?? 0,
      });

      const collections = await db.listCollections().toArray().catch(() => []);
      const legacyUberCol = collections.find(
        (c) =>
          /^uber.*order/i.test(c.name) &&
          c.name !== 'orders' &&
          c.name !== 'oms_orders'
      )?.name;
      if (legacyUberCol) {
        await upsertTarget(legacyUberCol).catch((legacyErr) => {
          console.warn('[Uber Webhook] Legacy collection sync warning:', legacyErr?.message || legacyErr);
        });
      }
    } else {
      console.info('[Uber Webhook] Stage 5 Persisted to ServerStore (MongoDB offline/unconfigured)', {
        orderId: effectiveOrderId,
        invoiceNumber: displayId,
      });
    }
    return { ok: true, orderId: effectiveOrderId, eventType, resolvedStatus };
  } catch (err) {
    console.error('[Uber Webhook] Stage 5 DB save error:', err);
    return { ok: false, error: err instanceof Error ? err.message : 'DB save error' };
  }
}

async function recordRejectedWebhookAudit(params: {
  rawBody: string;
  reason: string;
  hasSignatureHeader: boolean;
  checkedSources: string[];
}) {
  try {
    const now = new Date().toISOString();
    let parsedPreview: Record<string, any> = {};
    try {
      parsedPreview = params.rawBody ? JSON.parse(params.rawBody) : {};
    } catch {
      parsedPreview = {};
    }
    const eventType = String(parsedPreview?.event_type || 'orders.notification').trim();
    const orderId = String(
      parsedPreview?.meta?.resource_id || parsedPreview?.order?.id || parsedPreview?.order_id || 'N/A'
    ).trim();
    const storeId = String(
      parsedPreview?.meta?.user_id ||
        parsedPreview?.order?.store?.id ||
        parsedPreview?.store_id ||
        'ba8761b9-5679-4bcd-845d-8b0baacf9e5d'
    ).trim();

    const auditEvt: WebhookEvent = {
      id: `evt-uber-err-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source: 'ubereats',
      event: `${eventType} (Rejected 401)`,
      orderId,
      invoiceNumber: orderId !== 'N/A' ? `UBER-${orderId.slice(-5).toUpperCase()}` : 'N/A',
      storeId,
      storeName: 'Uber Eats Store',
      branchName: 'Central Hub',
      amount: 0,
      status: 'failed',
      orderStatus: 'SIG_FAILED_401',
      rawPayload: {
        error: params.reason,
        hasSignatureHeader: params.hasSignatureHeader,
        checkedSecretSources: params.checkedSources,
        eventType,
        orderId,
        storeId,
      },
      receivedAt: now,
    };
    saveServerWebhookEvent(auditEvt);
    broadcastLiveUpdate({ type: 'webhook_error', event: auditEvt, timestamp: now });

    const mongoConn = await connectToMongoDB(1).catch(() => null);
    if (mongoConn) {
      await mongoConn.db
        .collection('webhook_events')
        .insertOne(auditEvt)
        .catch(() => null);
    }
  } catch {
    // Non-fatal audit logging
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawArrayBuf = await req.arrayBuffer();
    const rawBodyBytes = Buffer.from(rawArrayBuf);
    const rawBody = rawBodyBytes.toString('utf8');
    const signatureHeader = req.headers.get('x-uber-signature');

    console.info('[Uber Webhook] Stage 1 Received', {
      contentLength: rawBodyBytes.length,
      hasSignatureHeader: Boolean(signatureHeader && signatureHeader.trim()),
      contentType: req.headers.get('content-type') || 'unknown',
    });

    const sigCheck = await verifyUberSignature(rawBodyBytes, signatureHeader);

    console.info('[Uber Webhook] Stage 2 Signature', {
      verified: sigCheck.verified,
      hasSecret: sigCheck.hasSecret,
      candidateCount: sigCheck.checkedSources.length,
      checkedSources: sigCheck.checkedSources,
      matchedSource: sigCheck.matchedSource || null,
    });

    if (sigCheck.verified === false) {
      console.warn('[Uber Webhook] Invalid x-uber-signature rejected with HTTP 401', {
        checkedSources: sigCheck.checkedSources,
      });
      await recordRejectedWebhookAudit({
        rawBody,
        reason: 'Invalid x-uber-signature HMAC-SHA256 digest',
        hasSignatureHeader: Boolean(signatureHeader),
        checkedSources: sigCheck.checkedSources,
      });
      return NextResponse.json(
        { ok: false, error: 'Invalid x-uber-signature HMAC-SHA256 digest.' },
        { status: 401 }
      );
    }

    if (process.env.UBER_WEBHOOK_STRICT === 'true' && sigCheck.hasSecret && sigCheck.verified === null) {
      await recordRejectedWebhookAudit({
        rawBody,
        reason: 'Missing required x-uber-signature header (UBER_WEBHOOK_STRICT=true)',
        hasSignatureHeader: false,
        checkedSources: sigCheck.checkedSources,
      });
      return NextResponse.json(
        { ok: false, error: 'Missing required x-uber-signature header.' },
        { status: 401 }
      );
    }

    let payload: any = {};
    try {
      payload = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      payload = { raw: rawBody };
    }

    const eventId = typeof payload?.event_id === 'string' ? payload.event_id.trim() : '';
    const eventType = String(payload?.event_type || payload?.event || 'orders.notification').trim();
    const orderIdForDedupe = String(
      payload?.meta?.resource_id || payload?.order?.id || payload?.order_id || payload?.id || ''
    ).trim();

    console.info('[Uber Webhook] Stage 3 Parsed', {
      eventType,
      eventId: eventId || null,
      orderId: orderIdForDedupe || null,
      metaStatus: payload?.meta?.status || null,
    });

    if (
      eventId &&
      (await isDuplicateWebhookEvent(eventId, { orderId: orderIdForDedupe, eventType }))
    ) {
      console.info('[Uber Webhook] Duplicate event skipped cleanly', {
        eventId,
        orderId: orderIdForDedupe || null,
      });
      return NextResponse.json(
        {
          ok: true,
          received: true,
          duplicate: true,
          event_id: eventId,
          ...(sigCheck.verified !== null ? { signatureVerified: sigCheck.verified } : {}),
        },
        { status: 200 }
      );
    }

    const saveResult = await saveUberWebhookEvent(payload, sigCheck.verified, eventId || undefined);
    if (saveResult?.ok) {
      recordProcessedEventId(eventId);
    }

    return NextResponse.json(
      {
        ok: true,
        received: true,
        ...(eventId ? { event_id: eventId } : {}),
        ...(sigCheck.verified !== null ? { signatureVerified: sigCheck.verified } : {}),
      },
      { status: 200 }
    );
  } catch (err: any) {
    console.error('[Uber Webhook] Handler error:', err);
    return NextResponse.json({ ok: true, received: true }, { status: 200 });
  }
}

export async function GET() {
  return NextResponse.json(
    {
      ok: true,
      service: 'ubereats-webhook',
      status: 'online',
      platform: 'ubereats',
      endpoint: '/api/webhooks/ubereats',
    },
    { status: 200 }
  );
}
