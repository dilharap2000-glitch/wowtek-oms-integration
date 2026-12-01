import { NextRequest, NextResponse } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';
import { getServerStore, saveServerOrder, saveServerWaybill, broadcastLiveUpdate } from '@/lib/serverStore';
import { processWooOrderWithCourier } from '@/lib/wooCourierPipeline';
import {
  bookTransExpressWaybill,
  readServerApiConfigFromMongo,
  normalizeTransExpressPhone,
} from '@/lib/transExpress';
import { saveOrder, saveWaybill } from '@/lib/db';
import { calculateCourierCodAmount, classifyWooDeliveryMethod } from '@/lib/deliveryClassifier';
import { sendTransExpressTrackingSms } from '@/lib/trackingSms';
import { extractUnparsedTransExpressTracking, determineWooPaymentTruth } from '@/lib/wooPaymentSync';
import { Order, TransExpressWaybill } from '@/types';

export const dynamic = 'force-dynamic';

function sanitizeScalarId(val: unknown): string {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  const str = String(val).trim();
  if (!str || str.length > 120 || str.includes('$') || str.includes('{') || str.includes('}')) {
    return '';
  }
  return str;
}

/**
 * POST /api/waybills/retry
 * Safely retries / creates a Trans Express waybill booking for an eligible order
 * (including READY_FOR_REBOOKING, FAILED, INDETERMINATE_TIMEOUT, or approved MANUAL_REVIEW).
 * Enforces strict duplicate-waybill protection and blocks PENDING_PAYMENT & COURIER_NOT_REQUIRED orders.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const targetId = sanitizeScalarId(
      body?.orderId || body?.id || body?.invoiceNumber || body?.wcOrderId
    );
    const allowManualReviewBooking = Boolean(body?.allowManualReviewBooking);
    const skipWooRestCheck = Boolean(body?.skipWooRestCheck);

    if (!targetId) {
      return NextResponse.json(
        { ok: false, error: 'Valid orderId or invoiceNumber is required.' },
        { status: 400 }
      );
    }

    let orderDoc: any = null;
    const mongoConn = await connectToMongoDB().catch(() => null);
    if (mongoConn) {
      orderDoc = await mongoConn.db.collection('orders').findOne({
        $or: [
          { id: targetId },
          { invoiceNumber: targetId },
          { wcOrderId: targetId },
          ...(Number.isFinite(Number(targetId)) ? [{ wcOrderId: Number(targetId) }] : []),
        ],
      });
    }

    const store = getServerStore();
    if (!orderDoc) {
      orderDoc = store.orders.find(
        (o) =>
          o.id === targetId ||
          o.invoiceNumber === targetId ||
          String(o.wcOrderId || '') === targetId
      );
    }

    if (!orderDoc) {
      return NextResponse.json(
        { ok: false, error: `Order '${targetId}' not found.` },
        { status: 404 }
      );
    }

    if (orderDoc.courierStatus === 'COURIER_NOT_REQUIRED') {
      return NextResponse.json(
        {
          ok: false,
          error:
            orderDoc.courierSkipReason ||
            'Order is marked COURIER_NOT_REQUIRED (Store Pickup / Gift / Cancelled) and does not use Trans Express.',
          order: orderDoc,
        },
        { status: 400 }
      );
    }

    if (orderDoc.courierStatus === 'MANUAL_REVIEW' && !allowManualReviewBooking) {
      return NextResponse.json(
        {
          ok: false,
          error:
            orderDoc.courierDecisionReason ||
            orderDoc.courierSkipReason ||
            'Order has an unknown shipping method awaiting Manual Review. Use "Approve & Book Courier" to book Trans Express.',
          order: orderDoc,
        },
        { status: 400 }
      );
    }

    const wcOrderId = String(
      orderDoc.wcOrderId ||
        String(orderDoc.invoiceNumber || orderDoc.id).replace(/^WT-WC-|^ord-wc-/i, '')
    ).trim();
    const bookingRef =
      orderDoc.waybillBookingRef ||
      (wcOrderId ? `WT-TE-WC-${wcOrderId}` : `WT-TE-${orderDoc.invoiceNumber || orderDoc.id}`);

    // 1. Check MongoDB & in-memory waybills collection first (catches out-of-sync orders or INDETERMINATE_TIMEOUT recoveries)
    let existingWaybillDoc: any = null;
    if (mongoConn) {
      existingWaybillDoc = await mongoConn.db
        .collection('waybills')
        .findOne({
          $or: [
            { bookingRef },
            ...(wcOrderId ? [{ wcOrderId }, { wcOrderId: Number(wcOrderId) }] : []),
            { orderId: orderDoc.id },
            ...(orderDoc.invoiceNumber ? [{ orderId: orderDoc.invoiceNumber }] : []),
            ...(orderDoc.waybillNumber ? [{ trackingNumber: orderDoc.waybillNumber }] : []),
          ],
          status: { $ne: 'Failed' },
        })
        .catch(() => null);
    }
    if (!existingWaybillDoc) {
      existingWaybillDoc =
        store.waybills.find(
          (w) =>
            w.status !== 'Failed' &&
            (w.bookingRef === bookingRef ||
              (wcOrderId && String(w.wcOrderId || '') === wcOrderId) ||
              w.orderId === orderDoc.id ||
              (orderDoc.invoiceNumber && w.orderId === orderDoc.invoiceNumber) ||
              (orderDoc.waybillNumber && w.trackingNumber === orderDoc.waybillNumber))
        ) || null;
    }

    const devCourierOverride =
      process.env.NODE_ENV !== 'production'
        ? typeof body?.endpointOverrideUrl === 'string'
          ? body.endpointOverrideUrl
          : req.headers.get('x-wowtek-test-courier-url') || undefined
        : undefined;
    const devSmsOverride =
      process.env.NODE_ENV !== 'production'
        ? typeof body?.smsEndpointOverrideUrl === 'string'
          ? body.smsEndpointOverrideUrl
          : req.headers.get('x-wowtek-test-sms-url') || undefined
        : undefined;
    const devWooRestOverride =
      process.env.NODE_ENV !== 'production'
        ? typeof body?.wooRestBaseOverride === 'string'
          ? body.wooRestBaseOverride
          : req.headers.get('x-wowtek-test-woo-url') || undefined
        : undefined;

    const mongoConfig = await readServerApiConfigFromMongo();

    // If a non-failed waybill already exists OR orderDoc already has a waybill -> link cleanly & never re-book
    if (existingWaybillDoc || (orderDoc.waybillGenerated && orderDoc.waybillNumber)) {
      const preservedTracking =
        existingWaybillDoc?.trackingNumber || orderDoc.waybillNumber;
      const preservedWaybillId =
        existingWaybillDoc?.id || orderDoc.waybillId || preservedTracking;

      const syncedOrder: Order = {
        ...orderDoc,
        waybillGenerated: true,
        waybillNumber: preservedTracking,
        waybillId: preservedWaybillId,
        transExpressTrackingNumber: preservedTracking,
        waybillBookingRef: bookingRef,
        waybillError: undefined,
        courierSkipReason: undefined,
        courierStatus: 'BOOKED',
        rebookingStatus: 'ALREADY_BOOKED',
        rebookingReason: `Linked existing waybill ${preservedTracking} (duplicate booking prevented).`,
        updatedAt: new Date().toISOString(),
      };

      if (mongoConn) {
        const { _id, waybillError: _e, courierSkipReason: _s, ...setFields } = syncedOrder as any;
        await mongoConn.db.collection('orders').updateOne(
          { id: syncedOrder.id },
          { $set: setFields, $unset: { waybillError: '', courierSkipReason: '' } }
        );
      }
      saveServerOrder(syncedOrder);
      await saveOrder(syncedOrder);

      return NextResponse.json({
        ok: true,
        alreadyBooked: true,
        message: `Order ${orderDoc.invoiceNumber} already has waybill ${preservedTracking}. Duplicate booking prevented.`,
        order: syncedOrder,
        waybill: existingWaybillDoc || null,
      });
    }

    // 2. Scan orderDoc + recent webhook_events for any unparsed Trans Express tracking number
    let unparsedTracking = extractUnparsedTransExpressTracking(orderDoc);
    let recentEventsForOrder: any[] = [];
    if (mongoConn) {
      recentEventsForOrder = await mongoConn.db
        .collection('webhook_events')
        .find({
          source: { $in: ['woocommerce', 'manual_sync'] },
          $or: [
            { orderId: orderDoc.id },
            ...(orderDoc.invoiceNumber ? [{ invoiceNumber: orderDoc.invoiceNumber }] : []),
          ],
        })
        .sort({ receivedAt: -1 })
        .limit(10)
        .toArray()
        .catch(() => []);
      if (!unparsedTracking) {
        for (const ev of recentEventsForOrder) {
          const candidate = extractUnparsedTransExpressTracking(ev);
          if (candidate) {
            unparsedTracking = candidate;
            break;
          }
        }
      }
    }

    if (unparsedTracking) {
      const recoveredWaybill: TransExpressWaybill = {
        id: orderDoc.waybillId || unparsedTracking,
        orderId: orderDoc.id,
        wcOrderId,
        bookingRef,
        trackingNumber: unparsedTracking,
        recipientName: orderDoc.customerName,
        recipientPhone: normalizeTransExpressPhone(orderDoc.customerPhone) || orderDoc.customerPhone,
        destination: `${orderDoc.deliveryAddress}, ${orderDoc.city}`,
        district: orderDoc.city || 'Colombo',
        codAmount: orderDoc.courierCodAmount ?? 0,
        weightKg: 1.0,
        status: 'Queued',
        bookingDate: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })}`,
        courierNotes: `Recovered Trans Express Waybill (${unparsedTracking}). Order #${wcOrderId || orderDoc.invoiceNumber}`,
        labelPrinted: false,
        attemptCount: Number(orderDoc.waybillAttempts || 1),
        smsStatus: orderDoc.smsStatus || 'PENDING',
        labelSource: 'internal_dispatch_document',
        itemsManifest: (orderDoc.items || [])
          .filter((i: any) => !i.isDigitalGift)
          .map((i: any) => ({
            sku: i.sku,
            name: i.name,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
          })),
      };

      const recoveredOrder: Order = {
        ...orderDoc,
        waybillGenerated: true,
        waybillNumber: unparsedTracking,
        waybillId: recoveredWaybill.id,
        transExpressTrackingNumber: unparsedTracking,
        waybillBookingRef: bookingRef,
        waybillError: undefined,
        courierSkipReason: undefined,
        courierStatus: 'BOOKED',
        rebookingStatus: 'ALREADY_BOOKED',
        rebookingReason: `Recovered existing Trans Express waybill ${unparsedTracking} without re-booking.`,
        updatedAt: new Date().toISOString(),
      };

      let dbSaved = false;
      if (mongoConn) {
        const { _id, waybillError: _ignored, courierSkipReason: _skip, ...setFields } = recoveredOrder as any;
        await mongoConn.db.collection('orders').updateOne(
          { id: recoveredOrder.id },
          { $set: setFields, $unset: { waybillError: '', courierSkipReason: '' } }
        );
        await mongoConn.db.collection('waybills').updateOne(
          { $or: [{ id: recoveredWaybill.id }, { trackingNumber: unparsedTracking }, { bookingRef }] },
          { $set: recoveredWaybill },
          { upsert: true }
        );
        dbSaved = true;
      }

      saveServerOrder(recoveredOrder);
      await saveOrder(recoveredOrder);
      saveServerWaybill(recoveredWaybill);
      await saveWaybill(recoveredWaybill);

      let smsResult: Awaited<ReturnType<typeof sendTransExpressTrackingSms>> | null = null;
      if ((mongoConn ? dbSaved : true) && !recoveredOrder.smsConfirmationSent && recoveredOrder.smsStatus !== 'SENT') {
        smsResult = await sendTransExpressTrackingSms({
          wcOrderId,
          orderId: recoveredOrder.id,
          waybillId: recoveredWaybill.id,
          trackingNumber: recoveredWaybill.trackingNumber,
          customerName: recoveredOrder.customerName || 'Customer',
          fallbackPhone: recoveredOrder.customerPhone,
          overrideConfig: mongoConfig,
          endpointOverrideUrl: devSmsOverride,
        });
        recoveredOrder.smsStatus = smsResult.status;
        recoveredOrder.smsRecipient = smsResult.recipient;
        recoveredOrder.smsCampaignId = smsResult.campaignId;
        recoveredOrder.smsSentAt = smsResult.sentAt;
        recoveredOrder.smsError = smsResult.error;
        recoveredOrder.smsConfirmationSent = smsResult.status === 'SENT';
        recoveredWaybill.smsStatus = smsResult.status;
        recoveredWaybill.smsCampaignId = smsResult.campaignId;
      }

      return NextResponse.json({
        ok: true,
        alreadyBooked: true,
        recovered: true,
        message: `Recovered existing Trans Express waybill ${unparsedTracking} without re-booking.`,
        order: recoveredOrder,
        waybill: recoveredWaybill,
        smsResult,
      });
    }

    // 3. Check if an original rawPayload exists in webhook_events for full eligibility re-evaluation
    let rawPayload: any = null;
    for (const evtDoc of recentEventsForOrder) {
      if (evtDoc?.rawPayload && typeof evtDoc.rawPayload === 'object' && evtDoc.rawPayload.id) {
        rawPayload = evtDoc.rawPayload;
        break;
      }
    }

    if (rawPayload) {
      const pipelineResult = await processWooOrderWithCourier({
        rawOrderObj: rawPayload,
        source: 'manual_sync',
        eventTopic: allowManualReviewBooking ? 'waybill.manual_review_approved' : 'waybill.manual_retry',
        signatureReason: allowManualReviewBooking
          ? 'Manual Review Approved by Admin'
          : orderDoc.courierStatus === 'READY_FOR_REBOOKING'
          ? 'Rebooking Queue Execution'
          : 'Manual Courier Retry',
        isManualRetry: true,
        allowManualReviewOverride: allowManualReviewBooking,
        existingOrderDoc: orderDoc,
        endpointOverrideUrl: devCourierOverride,
        smsEndpointOverrideUrl: devSmsOverride,
        wooRestBaseOverride: devWooRestOverride,
        skipWooRestCheck,
      });

      const isOk =
        pipelineResult.action === 'booked' ||
        pipelineResult.action === 'already_booked' ||
        pipelineResult.action === 'recovered_existing_waybill';

      return NextResponse.json(
        {
          ok: isOk,
          action: pipelineResult.action,
          message:
            pipelineResult.action === 'booked'
              ? `Waybill ${pipelineResult.waybill?.trackingNumber} generated!`
              : pipelineResult.reason || 'Trans Express booking failed.',
          error: !isOk ? pipelineResult.reason : undefined,
          order: pipelineResult.order,
          waybill: pipelineResult.waybill || null,
          smsResult: {
            sent: pipelineResult.smsSent,
            status: pipelineResult.smsStatus,
            recipient: pipelineResult.smsRecipient,
            campaignId: pipelineResult.smsCampaignId,
            error: pipelineResult.smsError,
            duplicatePrevented: pipelineResult.smsDuplicatePrevented,
          },
        },
        { status: isOk ? 200 : pipelineResult.action === 'skipped_unpaid_or_status' || pipelineResult.action === 'excluded_not_required' ? 400 : 200 }
      );
    }

    // 4. Fallback direct path (no rawPayload in webhook_events): enforce strict Payment & Delivery gates!
    if (orderDoc.courierStatus === 'PENDING_PAYMENT') {
      return NextResponse.json(
        {
          ok: false,
          error:
            orderDoc.rebookingReason ||
            orderDoc.courierSkipReason ||
            'Payment is still Pending in WooCommerce. Cannot create a Trans Express waybill until payment is confirmed.',
          order: orderDoc,
        },
        { status: 400 }
      );
    }

    const syntheticTruth = determineWooPaymentTruth({
      status:
        orderDoc.wcStatus ||
        (String(orderDoc.status || '').toLowerCase() === 'completed'
          ? 'completed'
          : String(orderDoc.status || '').toLowerCase() === 'processing'
          ? 'processing'
          : String(orderDoc.status || '').toLowerCase()),
      payment_method: orderDoc.paymentGateway,
      payment_method_title: orderDoc.paymentGatewayName,
      date_paid: orderDoc.datePaid,
      is_paid: orderDoc.isPaid,
      payment_status: orderDoc.paymentStatus,
      total: String(orderDoc.grossTotal || 0),
    });

    if (!syntheticTruth.shouldBookCourier) {
      return NextResponse.json(
        {
          ok: false,
          error:
            syntheticTruth.reason ||
            'Order payment is not confirmed in WooCommerce. Recheck WooCommerce payment before creating a waybill.',
          order: orderDoc,
        },
        { status: 400 }
      );
    }

    const delivery = classifyWooDeliveryMethod(
      {
        shipping_lines: orderDoc.shippingMethod
          ? [
              {
                method_id: orderDoc.shippingMethod,
                method_title: orderDoc.shippingMethodTitle || orderDoc.shippingMethod,
                instance_id: orderDoc.shippingInstanceId || '',
              },
            ]
          : [],
      },
      mongoConfig
    );

    if (delivery.classification === 'STORE_PICKUP') {
      return NextResponse.json(
        {
          ok: false,
          error: delivery.reason || 'Store Pickup orders do not use Trans Express.',
          order: orderDoc,
        },
        { status: 400 }
      );
    }

    const codInfo = calculateCourierCodAmount({
      rawOrderObj: orderDoc,
      grossTotal: Number(orderDoc.grossTotal || 0),
      existingAdvancePaid: orderDoc.advancePaid,
      existingBalanceDue: orderDoc.balanceDue,
    });

    const physicalItems = (orderDoc.items || []).filter((i: any) => !i.isDigitalGift);
    const totalWeight = (physicalItems.length > 0 ? physicalItems : orderDoc.items || []).reduce(
      (sum: number, it: any) => sum + 0.5 * (Number(it.quantity) || 1),
      0
    );

    const teRes = await bookTransExpressWaybill({
      bookingRef,
      orderNo: wcOrderId,
      customerName: orderDoc.customerName || 'Customer',
      address: `${orderDoc.deliveryAddress || ''}, ${orderDoc.city || 'Colombo'}`.trim(),
      city: orderDoc.city || 'Colombo',
      phone: orderDoc.customerPhone || '',
      description:
        (physicalItems.length > 0 ? physicalItems : orderDoc.items || [])
          .map((i: any) => `${i.name || 'Item'} (x${i.quantity || 1})`)
          .join(', ') || 'WOWTEK Order',
      codAmount: codInfo.codAmount,
      weightKg: Math.max(0.5, totalWeight || 1.0),
      note: `${allowManualReviewBooking ? 'Manual Review Approved' : 'Rebooking Queue'} | Ref: ${bookingRef}`,
      overrideConfig: mongoConfig,
      endpointOverrideUrl: devCourierOverride,
    });

    const attempts = Number(orderDoc.waybillAttempts || 0) + 1;
    const nowIso = new Date().toISOString();

    let createdWaybill: TransExpressWaybill | null = null;
    if (teRes.ok && teRes.trackingNumber) {
      createdWaybill = {
        id: teRes.waybillId || teRes.trackingNumber,
        orderId: orderDoc.id,
        wcOrderId,
        bookingRef,
        trackingNumber: teRes.trackingNumber,
        recipientName: orderDoc.customerName,
        recipientPhone: normalizeTransExpressPhone(orderDoc.customerPhone) || orderDoc.customerPhone,
        destination: `${orderDoc.deliveryAddress}, ${orderDoc.city}`,
        district: teRes.district,
        cityId: teRes.cityId,
        codAmount: codInfo.codAmount,
        weightKg: Math.max(0.5, totalWeight || 1.0),
        status: 'Queued',
        bookingDate: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })}`,
        courierNotes: `Live Trans Express Barcode Waybill (${teRes.trackingNumber}). Order #${wcOrderId}. (${codInfo.codReason})`,
        labelPrinted: false,
        attemptCount: attempts,
        smsStatus: 'PENDING',
        itemsManifest: physicalItems.map((i: any) => ({
          sku: i.sku,
          name: i.name,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
        })),
      };
    }

    const updatedOrder: Order = {
      ...orderDoc,
      id: orderDoc.id,
      courierDecision: createdWaybill ? 'COURIER_DELIVERY' : orderDoc.courierDecision,
      courierCodAmount: codInfo.codAmount,
      waybillGenerated: Boolean(createdWaybill),
      waybillNumber: createdWaybill?.trackingNumber || orderDoc.waybillNumber,
      waybillId: createdWaybill?.id || orderDoc.waybillId,
      transExpressTrackingNumber:
        createdWaybill?.trackingNumber || orderDoc.transExpressTrackingNumber,
      waybillError: createdWaybill ? undefined : teRes.errorMessage,
      courierStatus: createdWaybill
        ? 'BOOKED'
        : teRes.timedOut
        ? 'INDETERMINATE_TIMEOUT'
        : 'FAILED',
      rebookingStatus: createdWaybill ? 'REBOOKED' : 'FAILED',
      rebookingReason: createdWaybill
        ? `Waybill ${createdWaybill.trackingNumber} booked via Rebooking Queue.`
        : teRes.errorMessage,
      courierSkipReason: createdWaybill ? undefined : orderDoc.courierSkipReason,
      waybillAttempts: attempts,
      waybillLastAttemptAt: nowIso,
      waybillBookingRef: bookingRef,
      waybillLastRequestRef: teRes.redactedRequestRef,
      transExpressResponse: teRes.responseSummary,
      updatedAt: nowIso,
    };

    let atlasPersisted = false;
    if (mongoConn) {
      const setData: any = {};
      for (const [k, v] of Object.entries(updatedOrder)) {
        if (k === '_id' || v === undefined) continue;
        setData[k] = v;
      }
      const unsetData: any = {};
      if (createdWaybill) {
        delete setData.waybillError;
        delete setData.courierSkipReason;
        unsetData.waybillError = '';
        unsetData.courierSkipReason = '';
      }
      await mongoConn.db.collection('orders').updateOne(
        { id: updatedOrder.id },
        {
          $set: setData,
          ...(Object.keys(unsetData).length > 0 ? { $unset: unsetData } : {}),
        }
      );
      if (createdWaybill) {
        await mongoConn.db.collection('waybills').updateOne(
          {
            $or: [
              { id: createdWaybill.id },
              { trackingNumber: createdWaybill.trackingNumber },
              { bookingRef },
            ],
          },
          { $set: createdWaybill },
          { upsert: true }
        );
      }
      atlasPersisted = true;
    }

    saveServerOrder(updatedOrder);
    await saveOrder(updatedOrder);
    if (createdWaybill) {
      saveServerWaybill(createdWaybill);
      await saveWaybill(createdWaybill);
    }

    const dbPersisted = mongoConn ? atlasPersisted : true;
    let smsResult: Awaited<ReturnType<typeof sendTransExpressTrackingSms>> | null = null;

    if (createdWaybill?.trackingNumber && dbPersisted) {
      smsResult = await sendTransExpressTrackingSms({
        wcOrderId,
        orderId: updatedOrder.id,
        waybillId: createdWaybill.id,
        trackingNumber: createdWaybill.trackingNumber,
        customerName: updatedOrder.customerName || 'Customer',
        fallbackPhone: updatedOrder.customerPhone,
        overrideConfig: mongoConfig,
        endpointOverrideUrl: devSmsOverride,
      });

      updatedOrder.smsStatus = smsResult.status;
      updatedOrder.smsRecipient = smsResult.recipient;
      updatedOrder.smsCampaignId = smsResult.campaignId;
      updatedOrder.smsSentAt = smsResult.sentAt;
      updatedOrder.smsRetryCount = smsResult.retryCount;
      updatedOrder.smsError = smsResult.error;
      updatedOrder.smsNotificationKey = smsResult.notificationKey;
      updatedOrder.smsConfirmationSent = smsResult.status === 'SENT';

      createdWaybill.smsStatus = smsResult.status;
      createdWaybill.smsRecipient = smsResult.recipient;
      createdWaybill.smsCampaignId = smsResult.campaignId;
      createdWaybill.smsSentAt = smsResult.sentAt;
      createdWaybill.smsRetryCount = smsResult.retryCount;
      createdWaybill.smsError = smsResult.error;
      createdWaybill.smsNotificationKey = smsResult.notificationKey;
    }

    if (createdWaybill && mongoConn && updatedOrder.invoiceNumber) {
      await mongoConn.db
        .collection('webhook_events')
        .updateMany(
          { invoiceNumber: updatedOrder.invoiceNumber, status: 'skipped' },
          {
            $set: {
              status: 'success',
              orderId: updatedOrder.id,
              orderStatus: updatedOrder.status,
              resolvedOrderStatus: updatedOrder.status,
              courierStatus: 'BOOKED',
              rebookingStatus: 'REBOOKED',
              waybillId: createdWaybill.id,
              waybillNumber: createdWaybill.trackingNumber,
              smsSent: Boolean(updatedOrder.smsConfirmationSent),
              smsStatus: updatedOrder.smsStatus,
              smsRecipient: updatedOrder.smsRecipient,
              smsCampaignId: updatedOrder.smsCampaignId,
              reconciledAt: nowIso,
            },
            $unset: { skipReason: '', courierSkipReason: '', errorMessage: '', waybillError: '' },
          }
        )
        .catch(() => {});
    }

    if (createdWaybill) {
      broadcastLiveUpdate({ type: 'waybill_saved', waybill: createdWaybill, timestamp: nowIso });
    }
    broadcastLiveUpdate({ type: 'order_saved', order: updatedOrder, timestamp: nowIso });

    return NextResponse.json({
      ok: Boolean(createdWaybill),
      message: createdWaybill
        ? `Waybill ${createdWaybill.trackingNumber} generated successfully!`
        : teRes.errorMessage || 'Trans Express retry failed.',
      error: createdWaybill ? undefined : teRes.errorMessage,
      order: updatedOrder,
      waybill: createdWaybill,
      smsResult,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Retry failed unexpectedly.' },
      { status: 500 }
    );
  }
}
