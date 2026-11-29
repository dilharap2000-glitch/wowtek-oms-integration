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
import { Order, TransExpressWaybill } from '@/types';

export const dynamic = 'force-dynamic';

/**
 * POST /api/waybills/retry
 * Safely retries a failed Trans Express waybill booking for an eligible order.
 * Prevents duplicate bookings and rejects COURIER_NOT_REQUIRED orders.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const targetId = String(body?.orderId || body?.id || body?.invoiceNumber || '').trim();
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

    if (orderDoc.waybillGenerated && orderDoc.waybillNumber) {
      return NextResponse.json({
        ok: true,
        alreadyBooked: true,
        message: `Order ${orderDoc.invoiceNumber} already has waybill ${orderDoc.waybillNumber}.`,
        order: orderDoc,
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

    if (rawPayload) {
      const pipelineResult = await processWooOrderWithCourier({
        rawOrderObj: rawPayload,
        source: 'manual_sync',
        eventTopic: 'waybill.manual_retry',
        signatureReason: 'Manual Courier Retry',
        isManualRetry: true,
        existingOrderDoc: orderDoc,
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
      });
    }

    // Fallback direct retry using normalized Order document fields
    const mongoConfig = await readServerApiConfigFromMongo();
    const wcOrderId = String(
      orderDoc.wcOrderId ||
        String(orderDoc.invoiceNumber || orderDoc.id).replace(/^WT-WC-|^ord-wc-/i, '')
    );
    const bookingRef = orderDoc.waybillBookingRef || `WT-TE-${orderDoc.invoiceNumber || orderDoc.id}`;
    const isCod =
      orderDoc.paymentGateway === 'cash_cod' ||
      String(orderDoc.paymentGatewayName || '').toLowerCase().includes('cod');

    const totalWeight = (orderDoc.items || []).reduce(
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
        (orderDoc.items || [])
          .map((i: any) => `${i.name || 'Item'} (x${i.quantity || 1})`)
          .join(', ') || 'WOWTEK Order',
      codAmount: isCod ? Number(orderDoc.grossTotal || 0) : 0,
      weightKg: Math.max(0.5, totalWeight || 1.0),
      note: `Manual Retry | Ref: ${bookingRef}`,
      overrideConfig: mongoConfig,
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
        codAmount: isCod ? Number(orderDoc.grossTotal || 0) : 0,
        weightKg: Math.max(0.5, totalWeight || 1.0),
        status: 'Queued',
        bookingDate: `${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })}`,
        courierNotes: `Live Trans Express Barcode Waybill (${teRes.trackingNumber}). Order #${wcOrderId}.`,
        labelPrinted: false,
        attemptCount: attempts,
      };
    }

    const updatedOrder: Order = {
      ...orderDoc,
      id: orderDoc.id,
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
      waybillAttempts: attempts,
      waybillLastAttemptAt: nowIso,
      waybillBookingRef: bookingRef,
      waybillLastRequestRef: teRes.redactedRequestRef,
      transExpressResponse: teRes.responseSummary,
      updatedAt: nowIso,
    };

    if (mongoConn) {
      const setData: any = { ...updatedOrder };
      delete setData._id;
      const unsetData: any = {};
      if (createdWaybill) {
        delete setData.waybillError;
        unsetData.waybillError = '';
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
    }

    saveServerOrder(updatedOrder);
    await saveOrder(updatedOrder);
    if (createdWaybill) {
      saveServerWaybill(createdWaybill);
      await saveWaybill(createdWaybill);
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
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Retry failed unexpectedly.' },
      { status: 500 }
    );
  }
}
