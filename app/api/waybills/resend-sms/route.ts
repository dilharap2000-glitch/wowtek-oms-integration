import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminBearerToken } from '@/lib/adminAuth';
import { connectToMongoDB } from '@/lib/mongodb';
import { getServerStore } from '@/lib/serverStore';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { sendTransExpressTrackingSms } from '@/lib/trackingSms';

export const dynamic = 'force-dynamic';

/**
 * POST /api/waybills/resend-sms
 * Admin-guarded manual SMSlenz resend for an existing booked waybill.
 * Strictly NEVER calls Trans Express or creates a second waybill.
 */
export async function POST(req: NextRequest) {
  const authCheck = verifyAdminBearerToken(req);
  if (!authCheck.authorized) {
    return NextResponse.json(
      { ok: false, error: authCheck.error || 'Unauthorized admin request.' },
      { status: 401 }
    );
  }

  try {
    const body = await req.json();
    const waybillIdInput = String(body?.waybillId || '').trim();
    const orderIdInput = String(body?.orderId || '').trim();
    const trackingInput = String(body?.trackingNumber || '').trim();

    if (!waybillIdInput && !orderIdInput && !trackingInput) {
      return NextResponse.json(
        { ok: false, error: 'waybillId, orderId, or trackingNumber is required.' },
        { status: 400 }
      );
    }

    const mongoConn = await connectToMongoDB().catch(() => null);
    let orderDoc: any = null;
    let waybillDoc: any = null;

    if (mongoConn) {
      const db = mongoConn.db;
      const wbQuery: any[] = [];
      if (waybillIdInput) wbQuery.push({ id: waybillIdInput });
      if (trackingInput) wbQuery.push({ trackingNumber: trackingInput });
      if (orderIdInput) wbQuery.push({ orderId: orderIdInput }, { wcOrderId: orderIdInput });
      if (wbQuery.length > 0) {
        waybillDoc = await db.collection('waybills').findOne({ $or: wbQuery }).catch(() => null);
      }

      const ordQuery: any[] = [];
      if (orderIdInput) {
        ordQuery.push(
          { id: orderIdInput },
          { invoiceNumber: orderIdInput },
          { wcOrderId: orderIdInput }
        );
      }
      if (waybillDoc?.orderId) ordQuery.push({ id: waybillDoc.orderId });
      if (waybillIdInput) ordQuery.push({ waybillId: waybillIdInput });
      if (trackingInput) ordQuery.push({ waybillNumber: trackingInput });
      if (ordQuery.length > 0) {
        orderDoc = await db.collection('orders').findOne({ $or: ordQuery }).catch(() => null);
      }
    }

    const store = getServerStore();
    if (!waybillDoc) {
      waybillDoc =
        store.waybills.find(
          (w) =>
            (waybillIdInput && w.id === waybillIdInput) ||
            (trackingInput && w.trackingNumber === trackingInput) ||
            (orderIdInput && (w.orderId === orderIdInput || String(w.wcOrderId || '') === orderIdInput))
        ) || null;
    }
    if (!orderDoc) {
      orderDoc =
        store.orders.find(
          (o) =>
            (orderIdInput &&
              (o.id === orderIdInput ||
                o.invoiceNumber === orderIdInput ||
                String(o.wcOrderId || '') === orderIdInput)) ||
            (waybillDoc && (o.id === waybillDoc.orderId || o.waybillNumber === waybillDoc.trackingNumber)) ||
            (waybillIdInput && o.waybillId === waybillIdInput) ||
            (trackingInput && o.waybillNumber === trackingInput)
        ) || null;
    }

    if (!orderDoc && !waybillDoc) {
      return NextResponse.json(
        { ok: false, error: 'Order or waybill record not found.' },
        { status: 404 }
      );
    }

    if (orderDoc?.courierStatus === 'COURIER_NOT_REQUIRED') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Order is marked COURIER_NOT_REQUIRED (Store Pickup / Gift). Tracking SMS is disabled.',
        },
        { status: 400 }
      );
    }

    if (orderDoc?.courierStatus === 'MANUAL_REVIEW') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Order is awaiting Manual Review and has no courier waybill yet.',
        },
        { status: 400 }
      );
    }

    const trackingNumber = String(
      waybillDoc?.trackingNumber || orderDoc?.waybillNumber || orderDoc?.transExpressTrackingNumber || ''
    ).trim();

    if (!trackingNumber) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Order does not have a saved Trans Express tracking number yet.',
        },
        { status: 400 }
      );
    }

    const wcOrderId = String(
      orderDoc?.wcOrderId ||
        waybillDoc?.wcOrderId ||
        String(orderDoc?.invoiceNumber || orderDoc?.id || '').replace(/^WT-WC-|^ord-wc-/i, '')
    ).trim();
    const orderId = String(orderDoc?.id || waybillDoc?.orderId || `ord-wc-${wcOrderId}`);
    const waybillId = String(waybillDoc?.id || orderDoc?.waybillId || trackingNumber);
    const customerName = String(
      orderDoc?.customerName || waybillDoc?.recipientName || 'Customer'
    ).trim();
    const fallbackPhone = String(
      orderDoc?.customerPhone || waybillDoc?.recipientPhone || ''
    ).trim();

    const mongoConfig = await readServerApiConfigFromMongo();
    const devSmsOverride =
      process.env.NODE_ENV !== 'production' && typeof body?.smsEndpointOverrideUrl === 'string'
        ? body.smsEndpointOverrideUrl
        : undefined;

    const smsResult = await sendTransExpressTrackingSms({
      wcOrderId,
      orderId,
      waybillId,
      trackingNumber,
      customerName,
      fallbackPhone,
      forceResend: true,
      overrideConfig: mongoConfig,
      endpointOverrideUrl: devSmsOverride,
    });

    let updatedOrder = orderDoc;
    let updatedWaybill = waybillDoc;
    if (mongoConn) {
      updatedOrder = await mongoConn.db.collection('orders').findOne({ id: orderId }).catch(() => orderDoc);
      updatedWaybill = await mongoConn.db
        .collection('waybills')
        .findOne({ $or: [{ id: waybillId }, { trackingNumber }] })
        .catch(() => waybillDoc);
    }

    return NextResponse.json(
      {
        ok: smsResult.ok,
        message: smsResult.ok
          ? `Tracking SMS resent to ${smsResult.recipient} for waybill ${trackingNumber}.`
          : smsResult.error || 'Failed to resend tracking SMS.',
        error: smsResult.ok ? undefined : smsResult.error,
        smsResult,
        order: updatedOrder,
        waybill: updatedWaybill,
      },
      { status: smsResult.ok ? 200 : 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Unexpected error while resending tracking SMS.' },
      { status: 500 }
    );
  }
}
