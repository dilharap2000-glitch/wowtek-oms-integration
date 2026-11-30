import { NextRequest, NextResponse } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';
import { getServerStore } from '@/lib/serverStore';
import { processWooOrderWithCourier } from '@/lib/wooCourierPipeline';
import {
  bookTransExpressWaybill,
  readServerApiConfigFromMongo,
  normalizeTransExpressPhone,
} from '@/lib/transExpress';
import { saveOrder, saveWaybill } from '@/lib/db';
import {
  broadcastLiveUpdate,
  saveServerOrder,
  saveServerWaybill,
} from '@/lib/serverStore';
import { calculateCourierCodAmount } from '@/lib/deliveryClassifier';
import { sendTransExpressTrackingSms } from '@/lib/trackingSms';
import { extractUnparsedTransExpressTracking } from '@/lib/wooPaymentSync';
import { Order, TransExpressWaybill } from '@/types';

export const dynamic = 'force-dynamic';

/**
 * POST /api/waybills/retry
 * Safely retries a failed Trans Express waybill booking for an eligible order,
 * or approves & books a MANUAL_REVIEW order when allowManualReviewBooking === true.
 * Prevents duplicate bookings and rejects COURIER_NOT_REQUIRED orders.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const targetId = String(body?.orderId || body?.id || body?.invoiceNumber || '').trim();
    const allowManualReviewBooking = Boolean(body?.allowManualReviewBooking);

    if (!targetId) {
      return NextResponse.json(
        { ok: false, error: 'orderId or invoiceNumber is required.' },
        { status: 400 }
      );
    }

    let orderDoc: any = null;
    const mongoConn = await connectToMongoDB();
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

    if (!orderDoc) {
      const store = getServerStore();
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
            'Order is marked COURIER_NOT_REQUIRED (Gift / Store Pickup) and does not use Trans Express.',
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

    if (orderDoc.waybillGenerated && orderDoc.waybillNumber) {
      return NextResponse.json({
        ok: true,
        alreadyBooked: true,
        message: `Order ${orderDoc.invoiceNumber} already has waybill ${orderDoc.waybillNumber}.`,
        order: orderDoc,
      });
    }

    const unparsedTracking = extractUnparsedTransExpressTracking(orderDoc);
    if (unparsedTracking) {
      const recoveredWaybill: TransExpressWaybill = {
        id: orderDoc.waybillId || unparsedTracking,
        orderId: orderDoc.id,
        wcOrderId: orderDoc.wcOrderId,
        bookingRef: orderDoc.waybillBookingRef || `WT-TE-${orderDoc.invoiceNumber || orderDoc.id}`,
        trackingNumber: unparsedTracking,
        recipientName: orderDoc.customerName,
        recipientPhone: normalizeTransExpressPhone(orderDoc.customerPhone) || orderDoc.customerPhone,
        destination: `${orderDoc.deliveryAddress}, ${orderDoc.city}`,
        district: orderDoc.city || 'Colombo',
        codAmount: orderDoc.courierCodAmount ?? 0,
        weightKg: 1.0,
        status: 'Queued',
        bookingDate: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
        courierNotes: `Recovered Trans Express Waybill (${unparsedTracking}). Order #${orderDoc.wcOrderId || orderDoc.invoiceNumber}`,
        labelPrinted: false,
        attemptCount: Number(orderDoc.waybillAttempts || 1),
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
        waybillError: undefined,
        courierStatus: 'BOOKED',
        updatedAt: new Date().toISOString(),
      };

      if (mongoConn) {
        const { _id, waybillError: _ignored, courierSkipReason: _skip, ...setFields } = recoveredOrder as any;
        await mongoConn.db.collection('orders').updateOne(
          { id: recoveredOrder.id },
          { $set: setFields, $unset: { waybillError: '', courierSkipReason: '' } }
        );
        await mongoConn.db.collection('waybills').updateOne(
          { $or: [{ id: recoveredWaybill.id }, { trackingNumber: unparsedTracking }] },
          { $set: recoveredWaybill },
          { upsert: true }
        );
      }

      saveServerOrder(recoveredOrder);
      await saveOrder(recoveredOrder);
      saveServerWaybill(recoveredWaybill);
      await saveWaybill(recoveredWaybill);

      return NextResponse.json({
        ok: true,
        alreadyBooked: true,
        recovered: true,
        message: `Recovered existing Trans Express waybill ${unparsedTracking} without re-booking.`,
        order: recoveredOrder,
        waybill: recoveredWaybill,
      });
    }

    // Check if an original rawPayload exists in webhook_events for full eligibility re-evaluation
    let rawPayload: any = null;
    if (mongoConn) {
      const evtDoc = await mongoConn.db
        .collection('webhook_events')
        .findOne(
          {
            source: { $in: ['woocommerce', 'manual_sync'] },
            $or: [{ orderId: orderDoc.id }, { invoiceNumber: orderDoc.invoiceNumber }],
          },
          { sort: { receivedAt: -1 } }
        )
        .catch(() => null);
      if (evtDoc?.rawPayload && typeof evtDoc.rawPayload === 'object' && evtDoc.rawPayload.id) {
        rawPayload = evtDoc.rawPayload;
      }
    }

    const devCourierOverride =
      process.env.NODE_ENV !== 'production' && typeof body?.endpointOverrideUrl === 'string'
        ? body.endpointOverrideUrl
        : undefined;
    const devSmsOverride =
      process.env.NODE_ENV !== 'production' && typeof body?.smsEndpointOverrideUrl === 'string'
        ? body.smsEndpointOverrideUrl
        : undefined;

    if (rawPayload) {
      const pipelineResult = await processWooOrderWithCourier({
        rawOrderObj: rawPayload,
        source: 'manual_sync',
        eventTopic: allowManualReviewBooking ? 'waybill.manual_review_approved' : 'waybill.manual_retry',
        signatureReason: allowManualReviewBooking
          ? 'Manual Review Approved by Admin'
          : 'Manual Courier Retry',
        isManualRetry: true,
        allowManualReviewOverride: allowManualReviewBooking,
        existingOrderDoc: orderDoc,
        endpointOverrideUrl: devCourierOverride,
        smsEndpointOverrideUrl: devSmsOverride,
      });

      return NextResponse.json({
        ok: pipelineResult.action === 'booked' || pipelineResult.action === 'already_booked',
        action: pipelineResult.action,
        message:
          pipelineResult.action === 'booked'
            ? `Waybill ${pipelineResult.waybill?.trackingNumber} generated!`
            : pipelineResult.reason || 'Trans Express booking failed.',
        error: pipelineResult.action === 'failed' ? pipelineResult.reason : undefined,
        order: pipelineResult.order,
        waybill: pipelineResult.waybill || null,
        smsResult: {
          sent: pipelineResult.smsSent,
          status: pipelineResult.smsStatus,
          recipient: pipelineResult.smsRecipient,
          campaignId: pipelineResult.smsCampaignId,
          error: pipelineResult.smsError,
        },
      });
    }

    // Fallback direct retry using normalized Order document fields
    const mongoConfig = await readServerApiConfigFromMongo();
    const wcOrderId = String(
      orderDoc.wcOrderId ||
        String(orderDoc.invoiceNumber || orderDoc.id).replace(/^WT-WC-|^ord-wc-/i, '')
    );
    const bookingRef = orderDoc.waybillBookingRef || `WT-TE-${orderDoc.invoiceNumber || orderDoc.id}`;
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
      note: `${allowManualReviewBooking ? 'Manual Review Approved' : 'Manual Retry'} | Ref: ${bookingRef}`,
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
          { $or: [{ id: createdWaybill.id }, { trackingNumber: createdWaybill.trackingNumber }] },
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
