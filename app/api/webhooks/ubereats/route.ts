import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { broadcastLiveUpdate, saveServerWebhookEvent, saveServerOrder } from '@/lib/serverStore';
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

async function getCandidateWebhookSecrets(): Promise<string[]> {
  const cfg = await resolveUberConfigurationAsync().catch(() => null);
  const candidates = [
    process.env.UBER_WEBHOOK_SECRET,
    process.env.UBER_WEBHOOK_SIGNING_KEY,
    cfg?.clientSecret,
    process.env.UBER_SANDBOX_CLIENT_SECRET,
    process.env.UBER_PROD_CLIENT_SECRET,
    process.env.UBER_CLIENT_SECRET,
  ]
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && !v.toLowerCase().startsWith('your_uber_'));
  return Array.from(new Set(candidates));
}

async function verifyUberSignature(
  rawBody: string,
  signatureHeader: string | null
): Promise<{ verified: boolean | null; hasSecret: boolean }> {
  const secrets = await getCandidateWebhookSecrets();
  const hasSecret = secrets.length > 0;
  if (!signatureHeader || !signatureHeader.trim()) {
    return { verified: null, hasSecret };
  }
  if (!hasSecret) {
    return { verified: null, hasSecret: false };
  }

  const cleanIncoming = signatureHeader.trim().toLowerCase().replace(/^sha256=/, '');
  const incomingBuf = Buffer.from(cleanIncoming, 'utf8');

  for (const secret of secrets) {
    try {
      const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(rawBody, 'utf8')
        .digest('hex')
        .toLowerCase();
      const expectedBuf = Buffer.from(expectedHex, 'utf8');
      if (incomingBuf.length === expectedBuf.length && crypto.timingSafeEqual(incomingBuf, expectedBuf)) {
        return { verified: true, hasSecret: true };
      }
    } catch {
      // Check next candidate secret
    }
  }

  return { verified: false, hasSecret: true };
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

async function isDuplicateWebhookEvent(eventId: string): Promise<boolean> {
  if (!eventId) return false;
  if (recentProcessedEventIds.has(eventId)) return true;

  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      const existing = await mongoConn.db
        .collection('webhook_events')
        .findOne({ uberEventId: eventId }, { projection: { _id: 1 } })
        .catch(() => null);
      if (existing) {
        recentProcessedEventIds.add(eventId);
        return true;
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

    const storeId = String(
      payload?.meta?.user_id ||
        payload?.order?.store?.id ||
        payload?.store_id ||
        orderData?.store_id ||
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
    const isCustomerOrderEditWebhook =
      eventLower.includes('customer_order_edit') ||
      eventLower.includes('order_edit') ||
      eventLower.includes('edit') ||
      eventLower.includes('scheduled.notification') ||
      Boolean(payload?.order?.cart || payload?.current_order_state);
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

    saveServerWebhookEvent(evt);
    saveServerOrder({ ...newOrder, ...extraOrderFields } as Order);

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
        timestamp: now,
      });
    } else if (isFailureWebhook) {
      broadcastLiveUpdate({
        type: 'order_failed',
        orderId: effectiveOrderId,
        uber_order_id: fullOrderId || null,
        reason: payload?.meta?.failure_reason || payload?.failure_reason || payload?.reason,
        timestamp: now,
      });
    } else {
      broadcastLiveUpdate({
        type: 'new_order_webhook',
        order: { ...newOrder, ...extraOrderFields },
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

      const collections = await db.listCollections().toArray().catch(() => []);
      const targetColName =
        collections.find((c) => /uber.*order|order/i.test(c.name))?.name || 'orders';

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
              { invoiceNumber: displayId },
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

          await db.collection(colName).updateOne(
            matchFilter,
            {
              $set: setFields,
              $setOnInsert: { createdAt: docCreatedAt || now },
            },
            { upsert: true }
          );
        } else {
          await db.collection(colName).insertOne({
            ...fullOrderDoc,
            createdAt: docCreatedAt || now,
          });
        }
      };

      await upsertTarget(targetColName);
      if (targetColName !== 'orders') {
        await upsertTarget('orders');
      }
    }
  } catch (err) {
    console.error('Webhook DB save error:', err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signatureHeader = req.headers.get('x-uber-signature');
    const sigCheck = await verifyUberSignature(rawBody, signatureHeader);

    if (sigCheck.verified === false) {
      console.warn('[Uber Webhook] Invalid x-uber-signature rejected with HTTP 401');
      return NextResponse.json(
        { ok: false, error: 'Invalid x-uber-signature HMAC-SHA256 digest.' },
        { status: 401 }
      );
    }

    if (process.env.UBER_WEBHOOK_STRICT === 'true' && sigCheck.hasSecret && sigCheck.verified === null) {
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
    if (eventId && (await isDuplicateWebhookEvent(eventId))) {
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

    recordProcessedEventId(eventId);
    await saveUberWebhookEvent(payload, sigCheck.verified, eventId || undefined);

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
    console.error('Uber webhook handler error:', err);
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
