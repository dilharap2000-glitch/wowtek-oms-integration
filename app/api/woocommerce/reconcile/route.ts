import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminBearerToken } from '@/lib/adminAuth';
import { connectToMongoDB } from '@/lib/mongodb';
import { getApiConfig, getProducts } from '@/lib/db';
import { getServerStore } from '@/lib/serverStore';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { classifyWooDeliveryMethod } from '@/lib/deliveryClassifier';
import { isGiftOrNonPhysicalItem } from '@/lib/wooEligibility';
import { processWooOrderWithCourier } from '@/lib/wooCourierPipeline';
import {
  determineWooPaymentTruth,
  extractUnparsedTransExpressTracking,
  fetchAuthoritativeWooOrder,
  fetchRecentWooOrders,
  mergeAuthoritativeWooOrder,
  resolveWooRestCredentials,
} from '@/lib/wooPaymentSync';
import {
  ApiIntegrationConfig,
  Product,
  WooReconcileDecision,
  WooReconcilePreviewItem,
} from '@/types';

export const dynamic = 'force-dynamic';

interface CandidateBundle {
  wcOrderId: string;
  invoiceNumber: string;
  rawObj: any;
  omsOrder: any | null;
  existingWaybill: any | null;
  recoveredCandidate: string | null;
  source: 'woo_rest' | 'oms_and_webhooks' | 'merged';
  preview: WooReconcilePreviewItem;
}

function normalizeWcId(val: unknown): string {
  const s = String(val || '').trim().replace(/^#/, '');
  if (!s) return '';
  return s.replace(/^WT-WC-/i, '').replace(/^ord-wc-/i, '').split('-')[0];
}

function mapOmsOrderToSyntheticWcRaw(ord: any): any {
  const wcId = normalizeWcId(ord?.wcOrderId || ord?.invoiceNumber || ord?.id);
  const rawStatusLower = String(ord?.wcStatus || ord?.status || 'pending')
    .toLowerCase()
    .trim();

  let status = 'pending';
  if (rawStatusLower === 'completed' || rawStatusLower === 'delivered') {
    status = 'completed';
  } else if (rawStatusLower === 'processing' || rawStatusLower === 'accepted') {
    status = 'processing';
  } else if (rawStatusLower === 'cancelled' || rawStatusLower === 'canceled') {
    status = 'cancelled';
  } else if (rawStatusLower === 'returned' || rawStatusLower === 'refunded') {
    status = 'refunded';
  } else if (rawStatusLower === 'on-hold' || rawStatusLower === 'on hold') {
    status = 'on-hold';
  } else if (rawStatusLower === 'failed') {
    status = 'failed';
  }

  const nameParts = String(ord?.customerName || 'Online Customer').trim().split(/\s+/);
  const firstName = nameParts[0] || 'Online';
  const lastName = nameParts.slice(1).join(' ') || 'Customer';

  return {
    id: Number(wcId) || wcId,
    number: wcId,
    status,
    total: String(ord?.grossTotal ?? 0),
    date_created: ord?.createdAt,
    date_paid: ord?.datePaid || null,
    is_paid: ord?.isPaid,
    payment_status: ord?.paymentStatus,
    transaction_id: ord?.transactionId,
    payment_method: ord?.paymentGateway || 'card',
    payment_method_title: ord?.paymentGatewayName || ord?.paymentGateway || 'Online Payment',
    shipping_total: String(ord?.courierFee ?? 0),
    billing: {
      first_name: firstName,
      last_name: lastName,
      phone: ord?.customerPhone || '',
      address_1: ord?.deliveryAddress || '',
      city: ord?.city || 'Colombo',
    },
    shipping: {
      first_name: firstName,
      last_name: lastName,
      phone: ord?.customerPhone || '',
      address_1: ord?.deliveryAddress || '',
      city: ord?.city || 'Colombo',
    },
    shipping_lines: ord?.shippingMethod
      ? [
          {
            method_id: ord.shippingMethod,
            method_title: ord.shippingMethodTitle || ord.shippingMethod,
            instance_id: ord.shippingInstanceId || '',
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

function isWithinDateRange(isoLike: unknown, dateFrom?: string, dateTo?: string): boolean {
  if (!dateFrom && !dateTo) return true;
  if (!isoLike) return true;
  const ts = Date.parse(String(isoLike));
  if (Number.isNaN(ts)) return true;

  if (dateFrom) {
    const fromMs = Date.parse(dateFrom);
    if (!Number.isNaN(fromMs) && ts < fromMs) return false;
  }
  if (dateTo) {
    const toDate = new Date(dateTo);
    if (!Number.isNaN(toDate.getTime())) {
      toDate.setUTCHours(23, 59, 59, 999);
      if (ts > toDate.getTime()) return false;
    }
  }
  return true;
}

async function buildReconcileCandidates(params: {
  dateFrom?: string;
  dateTo?: string;
  wooBaseUrlOverride?: string;
}): Promise<{
  wooRestConfigured: boolean;
  wooRestSource: string;
  wooRestError?: string;
  candidates: CandidateBundle[];
}> {
  const mongoApiConfig = await readServerApiConfigFromMongo();
  const fallbackConfig = await getApiConfig().catch(() => ({} as ApiIntegrationConfig));
  const apiConfig: Partial<ApiIntegrationConfig> = {
    ...fallbackConfig,
    ...(mongoApiConfig || {}),
  };

  const creds = resolveWooRestCredentials(apiConfig, params.wooBaseUrlOverride);

  const mongoConn = await connectToMongoDB().catch(() => null);
  let omsOrders: any[] = [];
  let waybills: any[] = [];
  let webhookEvents: any[] = [];
  let catalog: Product[] = await getProducts().catch(() => []);

  if (mongoConn) {
    const db = mongoConn.db;
    const [ordersDocs, waybillDocs, eventDocs, productDocs] = await Promise.all([
      db.collection('orders').find({}).sort({ createdAt: -1 }).toArray().catch(() => []),
      db.collection('waybills').find({}).toArray().catch(() => []),
      db
        .collection('webhook_events')
        .find({ source: { $in: ['woocommerce', 'manual_sync'] } })
        .sort({ receivedAt: -1 })
        .limit(400)
        .toArray()
        .catch(() => []),
      db.collection('products').find({}).toArray().catch(() => []),
    ]);
    omsOrders = ordersDocs;
    waybills = waybillDocs;
    webhookEvents = eventDocs;
    if (productDocs.length > 0) {
      catalog = productDocs.map(({ _id, ...rest }) => rest as Product);
    }
  } else {
    const store = getServerStore();
    omsOrders = store.orders;
    waybills = store.waybills;
    webhookEvents = store.webhookEvents.filter(
      (e) => e.source === 'woocommerce' || e.source === 'manual_sync'
    );
  }

  let restOrders: any[] = [];
  let wooRestError: string | undefined;
  if (creds.configured) {
    const pollRes = await fetchRecentWooOrders({
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      statuses: ['any'],
      perPage: 50,
      maxPages: 3,
      apiConfig,
      overrideBaseUrl: params.wooBaseUrlOverride,
    });
    restOrders = pollRes.orders || [];
    if (!pollRes.ok && pollRes.error) {
      wooRestError = pollRes.error;
    }
  }

  // Index OMS Orders & Waybills by normalized WC order ID
  const omsByWcId = new Map<string, any>();
  for (const ord of omsOrders) {
    const isWoo =
      ord?.channel === 'woocommerce' ||
      String(ord?.invoiceNumber || '').startsWith('WT-WC-') ||
      Boolean(ord?.wcOrderId);
    if (!isWoo) continue;
    const wcId = normalizeWcId(ord?.wcOrderId || ord?.invoiceNumber || ord?.id);
    if (!wcId) continue;
    if (!omsByWcId.has(wcId)) {
      omsByWcId.set(wcId, ord);
    }
  }

  const waybillByWcId = new Map<string, any>();
  const waybillByTracking = new Map<string, any>();
  for (const wb of waybills) {
    if (wb?.status === 'Failed') continue;
    if (wb?.trackingNumber) {
      waybillByTracking.set(String(wb.trackingNumber).trim(), wb);
    }
    const wcId = normalizeWcId(wb?.wcOrderId || wb?.orderId);
    if (wcId && !waybillByWcId.has(wcId)) {
      waybillByWcId.set(wcId, wb);
    }
  }

  const webhookRawByWcId = new Map<string, any>();
  for (const evt of webhookEvents) {
    if (!evt || evt.event === 'webhook.ping') continue;
    const rawId = evt.rawPayload?.id || evt.invoiceNumber || evt.orderId;
    const wcId = normalizeWcId(rawId);
    if (!wcId || webhookRawByWcId.has(wcId)) continue;
    if (evt.rawPayload && typeof evt.rawPayload === 'object' && evt.rawPayload.id) {
      webhookRawByWcId.set(wcId, { raw: evt.rawPayload, receivedAt: evt.receivedAt });
    }
  }

  const restByWcId = new Map<string, any>();
  for (const ro of restOrders) {
    const wcId = normalizeWcId(ro?.id || ro?.number);
    if (wcId) restByWcId.set(wcId, ro);
  }

  // Gather union of all WooCommerce order IDs within date range
  const allWcIds = new Set<string>();
  for (const wcId of restByWcId.keys()) {
    allWcIds.add(wcId);
  }
  for (const [wcId, ord] of omsByWcId.entries()) {
    if (isWithinDateRange(ord?.createdAt || ord?.updatedAt, params.dateFrom, params.dateTo)) {
      allWcIds.add(wcId);
    }
  }
  for (const [wcId, entry] of webhookRawByWcId.entries()) {
    if (isWithinDateRange(entry?.receivedAt || entry?.raw?.date_created, params.dateFrom, params.dateTo)) {
      allWcIds.add(wcId);
    }
  }

  // For OMS/webhook orders not in the recent WC REST batch, verify directly with WC REST if configured
  if (creds.configured) {
    const missingFromRest = Array.from(allWcIds)
      .filter((id) => !restByWcId.has(id) && /^\d+$/.test(id))
      .slice(0, 30);

    await Promise.all(
      missingFromRest.map(async (id) => {
        const res = await fetchAuthoritativeWooOrder({
          wcOrderId: id,
          apiConfig,
          overrideBaseUrl: params.wooBaseUrlOverride,
        });
        if (res.checked && res.order) {
          restByWcId.set(id, res.order);
        }
      })
    );
  }

  const candidates: CandidateBundle[] = [];

  for (const wcOrderId of allWcIds) {
    const restRaw = restByWcId.get(wcOrderId) || null;
    const omsOrder = omsByWcId.get(wcOrderId) || null;
    const webhookRaw = webhookRawByWcId.get(wcOrderId)?.raw || null;

    if (!restRaw && !omsOrder && !webhookRaw) continue;

    // Prioritize live Woo REST truth -> then raw webhook payload -> then OMS record
    const rawObj = restRaw
      ? mergeAuthoritativeWooOrder(restRaw, webhookRaw)
      : webhookRaw || mapOmsOrderToSyntheticWcRaw(omsOrder);

    const source: CandidateBundle['source'] =
      restRaw && (omsOrder || webhookRaw)
        ? 'merged'
        : restRaw
        ? 'woo_rest'
        : 'oms_and_webhooks';

    const existingWaybill =
      waybillByWcId.get(wcOrderId) ||
      (omsOrder?.waybillNumber ? waybillByTracking.get(String(omsOrder.waybillNumber).trim()) : null) ||
      null;

    const recoveredCandidate =
      !existingWaybill && !(omsOrder?.waybillGenerated && omsOrder?.waybillNumber)
        ? extractUnparsedTransExpressTracking(omsOrder)
        : null;

    const existingTracking =
      existingWaybill?.trackingNumber ||
      (omsOrder?.waybillGenerated && omsOrder?.waybillNumber ? omsOrder.waybillNumber : null) ||
      null;

    const paymentTruth = determineWooPaymentTruth(rawObj);
    const delivery = classifyWooDeliveryMethod(rawObj, apiConfig);

    const lineItems: any[] = Array.isArray(rawObj?.line_items) ? rawObj.line_items : [];
    let giftCount = 0;
    let physicalCount = 0;
    for (const li of lineItems) {
      const sku = String(li?.sku || '').trim();
      const matched = catalog.find(
        (p) =>
          (sku && p.sku.toLowerCase() === sku.toLowerCase()) ||
          p.name.toLowerCase() === String(li?.name || '').toLowerCase()
      );
      if (isGiftOrNonPhysicalItem(li, matched)) {
        giftCount += 1;
      } else {
        physicalCount += 1;
      }
    }

    const isPureGift =
      rawObj?.needs_shipping === false ||
      (lineItems.length > 0 && physicalCount === 0 && giftCount > 0);

    let recoveryDecision: WooReconcileDecision;
    let recoveryReason: string;

    if (existingTracking) {
      recoveryDecision = 'ALREADY_BOOKED';
      recoveryReason = `Waybill ${existingTracking} already booked cleanly. Protected against duplicate booking.`;
    } else if (recoveredCandidate) {
      recoveryDecision = 'RECOVER_EXISTING_WAYBILL';
      recoveryReason = `Trans Express waybill ${recoveredCandidate} was already issued (found inside legacy response/error metadata). Recover DB + send SMS without re-booking courier.`;
    } else if (!paymentTruth.shouldBookCourier) {
      const prevStatusNorm = String(omsOrder?.wcStatus || omsOrder?.status || '').toLowerCase();
      const needsOmsUpdate =
        !omsOrder ||
        prevStatusNorm !== paymentTruth.wcStatus ||
        (omsOrder?.courierStatus !== 'COURIER_NOT_REQUIRED' &&
          (paymentTruth.isFullyRefunded ||
            paymentTruth.wcStatus === 'cancelled' ||
            paymentTruth.wcStatus === 'failed'));
      if (needsOmsUpdate && (paymentTruth.isFullyRefunded || paymentTruth.wcStatus === 'cancelled' || paymentTruth.wcStatus === 'failed')) {
        recoveryDecision = 'UPDATE_STATUS_ONLY';
        recoveryReason = paymentTruth.reason;
      } else {
        recoveryDecision = 'SKIP_STILL_UNPAID';
        recoveryReason = paymentTruth.reason;
      }
    } else if (delivery.classification === 'STORE_PICKUP') {
      recoveryDecision = 'MARK_COURIER_NOT_REQUIRED';
      recoveryReason = delivery.reason;
    } else if (isPureGift) {
      recoveryDecision = 'MARK_COURIER_NOT_REQUIRED';
      recoveryReason = 'Pure digital / eGift order — Courier Not Required.';
    } else if (delivery.classification === 'UNKNOWN_MANUAL_REVIEW') {
      recoveryDecision = 'MANUAL_REVIEW';
      recoveryReason = delivery.reason;
    } else {
      recoveryDecision = 'BOOK_COURIER_AND_SMS';
      recoveryReason =
        omsOrder?.waybillError
          ? `Previously failed (${omsOrder.waybillError}). Payment verified (${paymentTruth.wcStatus}) & shipping eligible — ready to book Trans Express + send SMS.`
          : `Missed/skipped paid order verified (${paymentTruth.wcStatus}). Ready to book Trans Express + send SMS.`;
    }

    const billing = rawObj?.billing || {};
    const shipping = rawObj?.shipping || {};
    const customerName =
      omsOrder?.customerName ||
      `${shipping.first_name || billing.first_name || 'Online'} ${
        shipping.last_name || billing.last_name || 'Customer'
      }`.trim();

    const invoiceNumber = omsOrder?.invoiceNumber || `WT-WC-${wcOrderId}`;
    const grossTotal = parseFloat(rawObj?.total || omsOrder?.grossTotal || '0') || 0;

    candidates.push({
      wcOrderId,
      invoiceNumber,
      rawObj,
      omsOrder,
      existingWaybill,
      recoveredCandidate,
      source,
      preview: {
        wcOrderId,
        invoiceNumber,
        omsOrderId: omsOrder?.id,
        customerName,
        grossTotal,
        currentWooStatus: paymentTruth.wcStatus,
        previousOmsStatus: omsOrder?.status,
        paymentMethod: String(rawObj?.payment_method_title || rawObj?.payment_method || omsOrder?.paymentGatewayName || 'Online'),
        paymentStatus: paymentTruth.paymentStatusLabel,
        shippingMethod: delivery.shippingMethodId || 'unmapped',
        shippingMethodTitle: delivery.shippingMethodTitle || omsOrder?.shippingMethodTitle || 'Unknown',
        existingWaybill: existingTracking,
        recoveredWaybillCandidate: recoveredCandidate,
        recoveryDecision,
        recoveryReason,
        source,
      },
    });
  }

  // Sort: recoverable/missed eligible orders first, then descending by numeric WC ID
  const priority: Record<WooReconcileDecision, number> = {
    RECOVER_EXISTING_WAYBILL: 0,
    BOOK_COURIER_AND_SMS: 1,
    MANUAL_REVIEW: 2,
    MARK_COURIER_NOT_REQUIRED: 3,
    UPDATE_STATUS_ONLY: 4,
    SKIP_STILL_UNPAID: 5,
    ALREADY_BOOKED: 6,
  };

  candidates.sort((a, b) => {
    const pDiff = priority[a.preview.recoveryDecision] - priority[b.preview.recoveryDecision];
    if (pDiff !== 0) return pDiff;
    return Number(b.wcOrderId || 0) - Number(a.wcOrderId || 0);
  });

  return {
    wooRestConfigured: creds.configured,
    wooRestSource: creds.source,
    wooRestError,
    candidates,
  };
}

export async function GET(req: NextRequest) {
  const auth = verifyAdminBearerToken(req);
  if (!auth.authorized) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }

  const mongoApiConfig = await readServerApiConfigFromMongo();
  const fallbackConfig = await getApiConfig().catch(() => ({} as ApiIntegrationConfig));
  const creds = resolveWooRestCredentials({ ...fallbackConfig, ...(mongoApiConfig || {}) });

  return NextResponse.json({
    ok: true,
    wooRestConfigured: creds.configured,
    wooRestSource: creds.source,
    storeUrl: creds.wcUrl || fallbackConfig.woocommerceUrl || 'not_configured',
  });
}

export async function POST(req: NextRequest) {
  const auth = verifyAdminBearerToken(req);
  if (!auth.authorized) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const mode: 'preview' | 'apply' = body?.mode === 'apply' ? 'apply' : 'preview';
    const dateFrom = typeof body?.dateFrom === 'string' && body.dateFrom.trim() ? body.dateFrom.trim() : undefined;
    const dateTo = typeof body?.dateTo === 'string' && body.dateTo.trim() ? body.dateTo.trim() : undefined;
    const selectedIds = Array.isArray(body?.selectedWcOrderIds)
      ? new Set(body.selectedWcOrderIds.map((id: unknown) => normalizeWcId(id)))
      : null;

    const isNonProd = process.env.NODE_ENV !== 'production';
    const wooBaseUrlOverride = isNonProd
      ? body?.wooBaseUrlOverride || req.headers.get('x-wowtek-test-woo-url') || undefined
      : undefined;
    const courierEndpointOverride = isNonProd
      ? body?.courierEndpointOverride || req.headers.get('x-wowtek-test-courier-url') || undefined
      : undefined;
    const smsEndpointOverride = isNonProd
      ? body?.smsEndpointOverride || req.headers.get('x-wowtek-test-sms-url') || undefined
      : undefined;

    const scan = await buildReconcileCandidates({
      dateFrom,
      dateTo,
      wooBaseUrlOverride,
    });

    const previews = scan.candidates.map((c) => c.preview);
    const summary = {
      scannedCount: previews.length,
      alreadyBookedCount: previews.filter((p) => p.recoveryDecision === 'ALREADY_BOOKED').length,
      recoverableWaybillCount: previews.filter(
        (p) => p.recoveryDecision === 'RECOVER_EXISTING_WAYBILL'
      ).length,
      bookableCount: previews.filter((p) => p.recoveryDecision === 'BOOK_COURIER_AND_SMS').length,
      courierNotRequiredCount: previews.filter(
        (p) => p.recoveryDecision === 'MARK_COURIER_NOT_REQUIRED'
      ).length,
      manualReviewCount: previews.filter((p) => p.recoveryDecision === 'MANUAL_REVIEW').length,
      statusUpdateOnlyCount: previews.filter((p) => p.recoveryDecision === 'UPDATE_STATUS_ONLY')
        .length,
      stillUnpaidCount: previews.filter((p) => p.recoveryDecision === 'SKIP_STILL_UNPAID').length,
    };

    if (mode === 'preview') {
      return NextResponse.json({
        ok: true,
        mode: 'preview',
        wooRestConfigured: scan.wooRestConfigured,
        wooRestSource: scan.wooRestSource,
        wooRestError: scan.wooRestError,
        summary,
        items: previews,
      });
    }

    // APPLY MODE: Process selected (or all non-ALREADY_BOOKED) items
    const targets = scan.candidates.filter((c) => {
      if (selectedIds && selectedIds.size > 0) {
        return selectedIds.has(c.wcOrderId);
      }
      return c.preview.recoveryDecision !== 'ALREADY_BOOKED';
    });

    let waybillsCreatedCount = 0;
    let waybillsRecoveredCount = 0;
    let smsSentCount = 0;
    let courierNotRequiredCount = 0;
    let manualReviewCount = 0;
    let skippedUnpaidCount = 0;
    let statusUpdatedCount = 0;
    let alreadyBookedCount = 0;
    let errorsCount = 0;

    const results: Array<{
      wcOrderId: string;
      invoiceNumber: string;
      decision: WooReconcileDecision;
      action: string;
      trackingNumber?: string | null;
      smsSent: boolean;
      smsStatus?: string;
      reason?: string;
    }> = [];

    for (const candidate of targets) {
      // Strictly never re-book or overwrite an existing successful waybill
      if (candidate.preview.recoveryDecision === 'ALREADY_BOOKED') {
        alreadyBookedCount += 1;
        results.push({
          wcOrderId: candidate.wcOrderId,
          invoiceNumber: candidate.invoiceNumber,
          decision: candidate.preview.recoveryDecision,
          action: 'already_booked',
          trackingNumber: candidate.preview.existingWaybill,
          smsSent: false,
          reason: candidate.preview.recoveryReason,
        });
        continue;
      }

      const res = await processWooOrderWithCourier({
        rawOrderObj: candidate.rawObj,
        source: 'manual_sync',
        eventTopic: 'order.reconciled',
        signatureReason: 'Admin WooCommerce Reconciliation',
        existingOrderDoc: candidate.omsOrder,
        wooRestBaseOverride: wooBaseUrlOverride,
        endpointOverrideUrl: courierEndpointOverride,
        smsEndpointOverrideUrl: smsEndpointOverride,
        skipWooRestCheck: true,
      });

      if (res.action === 'booked') waybillsCreatedCount += 1;
      else if (res.action === 'recovered_existing_waybill') waybillsRecoveredCount += 1;
      else if (res.action === 'excluded_not_required') courierNotRequiredCount += 1;
      else if (res.action === 'manual_review') manualReviewCount += 1;
      else if (res.action === 'skipped_unpaid_or_status') skippedUnpaidCount += 1;
      else if (res.action === 'status_synced') statusUpdatedCount += 1;
      else if (res.action === 'already_booked') alreadyBookedCount += 1;
      else if (res.action === 'failed') errorsCount += 1;

      if (res.smsSent) smsSentCount += 1;

      results.push({
        wcOrderId: candidate.wcOrderId,
        invoiceNumber: candidate.invoiceNumber,
        decision: candidate.preview.recoveryDecision,
        action: res.action,
        trackingNumber: res.waybill?.trackingNumber || res.order?.waybillNumber || null,
        smsSent: res.smsSent,
        smsStatus: res.smsStatus,
        reason: res.reason,
      });
    }

    const recoveredCount = waybillsCreatedCount + waybillsRecoveredCount;
    const eligibleCount = targets.filter(
      (t) =>
        t.preview.recoveryDecision === 'BOOK_COURIER_AND_SMS' ||
        t.preview.recoveryDecision === 'RECOVER_EXISTING_WAYBILL'
    ).length;

    return NextResponse.json({
      ok: true,
      mode: 'apply',
      wooRestConfigured: scan.wooRestConfigured,
      scannedCount: scan.candidates.length,
      processedCount: targets.length,
      eligibleCount,
      recoveredCount,
      waybillsCreatedCount,
      waybillsRecoveredCount,
      smsSentCount,
      courierNotRequiredCount,
      manualReviewCount,
      statusUpdatedCount,
      skippedUnpaidCount,
      alreadyBookedCount,
      errorsCount,
      results,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Reconciliation failed.' },
      { status: 500 }
    );
  }
}
