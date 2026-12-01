import { NextRequest, NextResponse } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';
import { getServerStore } from '@/lib/serverStore';
import { generateCode128Bars } from '@/lib/barcode128';
import { resolveTransExpressCredentials } from '@/lib/transExpress';
import { Order, TransExpressWaybill } from '@/types';

export const dynamic = 'force-dynamic';

function escapeHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapTextLines(text: string, maxChars: number, maxLines: number): string[] {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxChars) {
      current = `${current} ${w}`;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) break;
      current = w;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(4, maxChars - 3))}...`;
  }
  return lines;
}

function buildWaybillSvgDocument(params: {
  format: '4x6' | 'a4';
  trackingNumber: string;
  recipientName: string;
  deliveryAddress: string;
  destinationDistrict: string;
  recipientPhone: string;
  orderInvoice: string;
  bookingDateStr: string;
  weightKg: number;
  isCod: boolean;
  codAmount: number;
  parcelItems: Array<{ sku?: string; name: string; quantity: number; unitPrice: number }>;
  omittedGiftCount: number;
  barcode: { rects: Array<{ x: number; width: number }>; totalWidth: number };
}): string {
  const isA4 = params.format === 'a4';
  const W = isA4 ? 794 : 600;
  const H = isA4 ? 1123 : 900;
  const pad = isA4 ? 32 : 20;
  const innerW = W - pad * 2;
  const fontFamily = 'Helvetica Neue, Helvetica, Arial, sans-serif';
  const monoFamily = 'Courier New, Courier, monospace';

  // Header
  const headerY = pad;
  const headerH = isA4 ? 86 : 74;

  // Barcode box
  const barcodeBoxY = headerY + headerH + 12;
  const barcodeBoxH = isA4 ? 136 : 112;
  const barcodeTargetW = innerW - (isA4 ? 140 : 72);
  const barcodeX = pad + (innerW - barcodeTargetW) / 2;
  const barcodeBarY = barcodeBoxY + (isA4 ? 32 : 26);
  const barcodeBarH = isA4 ? 64 : 52;
  const scaleX = barcodeTargetW / Math.max(1, params.barcode.totalWidth);
  const barcodeRectsSvg = params.barcode.rects
    .map(
      (r) =>
        `<rect x="${(barcodeX + r.x * scaleX).toFixed(2)}" y="${barcodeBarY}" width="${Math.max(
          0.9,
          r.width * scaleX
        ).toFixed(2)}" height="${barcodeBarH}" fill="#000000" />`
    )
    .join('');

  // Deliver To / Return To row
  const cardsY = barcodeBoxY + barcodeBoxH + 12;
  const gap = 10;
  const cardW = (innerW - gap) / 2;
  const addrLines = wrapTextLines(params.deliveryAddress, isA4 ? 34 : 26, 3);
  const cardH = Math.max(isA4 ? 156 : 134, 72 + addrLines.length * 18 + (params.destinationDistrict ? 18 : 0) + 22);

  // Items Manifest Table
  const itemsY = cardsY + cardH + 12;
  const visibleItems = params.parcelItems.slice(0, isA4 ? 10 : 6);
  const extraItemsCount = Math.max(0, params.parcelItems.length - visibleItems.length);
  const rowH = isA4 ? 34 : 30;
  const omittedH = params.omittedGiftCount > 0 ? 30 : 0;
  const extraH = extraItemsCount > 0 ? 22 : 0;
  const itemsHeaderH = 48;
  const itemsMinH = isA4 ? 260 : 185;
  const computedItemsH = Math.max(
    itemsMinH,
    itemsHeaderH + visibleItems.length * rowH + omittedH + extraH + 12
  );

  // Metadata + COD footer pinned cleanly inside frame
  const footerMetaH = isA4 ? 64 : 56;
  const codBoxH = isA4 ? 118 : 96;
  const disclaimerH = 26;
  const bottomStartY = H - pad - disclaimerH - codBoxH - footerMetaH - 22;
  const finalItemsH = Math.max(130, Math.min(computedItemsH, bottomStartY - itemsY - 12));

  const metaY = itemsY + finalItemsH + 12;
  const metaColW = innerW / 4;
  const codY = metaY + footerMetaH + 12;
  const disclaimerY = codY + codBoxH + 18;

  const addrTextSvg = addrLines
    .map(
      (line, idx) =>
        `<text x="${pad + 12}" y="${cardsY + 68 + idx * 18}" font-family="${fontFamily}" font-size="${
          isA4 ? 13 : 11.5
        }" fill="#111111">${escapeHtml(line)}</text>`
    )
    .join('');

  const districtY = cardsY + 68 + addrLines.length * 18;
  const telY = districtY + (params.destinationDistrict ? 19 : 4);

  let currentRowY = itemsY + 52;
  const itemRowsSvg = visibleItems
    .map((it, idx) => {
      const y = currentRowY;
      currentRowY += rowH;
      const truncatedName = wrapTextLines(it.name, isA4 ? 42 : 30, 1)[0] || it.name;
      return `
        <line x1="${pad + 10}" y1="${y + rowH - 6}" x2="${pad + innerW - 10}" y2="${
        y + rowH - 6
      }" stroke="#d4d4d8" stroke-dasharray="3,3" stroke-width="1" />
        <text x="${pad + 18}" y="${y + 13}" text-anchor="middle" font-family="${monoFamily}" font-size="${
        isA4 ? 12 : 11
      }" fill="#111111">${idx + 1}</text>
        <text x="${pad + 38}" y="${y + 12}" font-family="${fontFamily}" font-size="${
        isA4 ? 12.5 : 11
      }" font-weight="700" fill="#000000">${escapeHtml(truncatedName)}</text>
        ${
          it.sku
            ? `<text x="${pad + 38}" y="${y + 23}" font-family="${monoFamily}" font-size="${
                isA4 ? 10 : 9
              }" fill="#52525b">SKU: ${escapeHtml(it.sku)}</text>`
            : ''
        }
        <text x="${pad + innerW - 125}" y="${y + 14}" text-anchor="middle" font-family="${fontFamily}" font-size="${
        isA4 ? 12.5 : 11
      }" font-weight="700" fill="#000000">${Number(it.quantity || 1)}</text>
        <text x="${pad + innerW - 14}" y="${y + 14}" text-anchor="end" font-family="${monoFamily}" font-size="${
        isA4 ? 12 : 10.5
      }" fill="#000000">Rs. ${Number(it.unitPrice || 0).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}</text>
      `;
    })
    .join('');

  const codTitle =
    params.isCod && params.codAmount > 0
      ? 'CASH ON DELIVERY (COD)'
      : 'PREPAID SHIPMENT · DO NOT COLLECT CASH';
  const codSubtitle =
    params.isCod && params.codAmount > 0
      ? 'COLLECT FULL CASH BEFORE HANDING OVER PARCEL'
      : 'PAYMENT CONFIRMED · DIRECT HANDOVER';
  const codAmtText = `Rs. ${Number(params.codAmount || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" />
  <rect x="${pad - 6}" y="${pad - 6}" width="${innerW + 12}" height="${
    H - pad * 2 + 12
  }" fill="#ffffff" stroke="#000000" stroke-width="2.5" />

  <!-- Header -->
  <text x="${pad}" y="${headerY + 26}" font-family="${fontFamily}" font-size="${
    isA4 ? 28 : 22
  }" font-weight="800" fill="#000000" letter-spacing="0.5">WOWTEK</text>
  <text x="${pad}" y="${headerY + 46}" font-family="${fontFamily}" font-size="${
    isA4 ? 12 : 10.5
  }" fill="#18181b">T/9 Pubudugama, Udumulla, Mulleriyawa</text>
  <text x="${pad}" y="${headerY + 62}" font-family="${fontFamily}" font-size="${
    isA4 ? 11.5 : 10
  }" font-weight="700" fill="#18181b">HOTLINE: 077 967 3004 · COURIER: TRANS EXPRESS SRI LANKA</text>
  <rect x="${pad + innerW - (isA4 ? 182 : 156)}" y="${headerY + 4}" width="${
    isA4 ? 182 : 156
  }" height="${isA4 ? 30 : 26}" fill="#ffffff" stroke="#000000" stroke-width="2" />
  <text x="${pad + innerW - (isA4 ? 91 : 78)}" y="${headerY + (isA4 ? 24 : 21)}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 12 : 10.5
  }" font-weight="700" fill="#000000">${isA4 ? 'A4 DISPATCH WAYBILL' : '4X6 DISPATCH LABEL'}</text>
  <line x1="${pad}" y1="${headerY + headerH}" x2="${pad + innerW}" y2="${
    headerY + headerH
  }" stroke="#000000" stroke-width="2.5" />

  <!-- Barcode -->
  <rect x="${pad}" y="${barcodeBoxY}" width="${innerW}" height="${barcodeBoxH}" fill="#ffffff" stroke="#000000" stroke-width="1.5" />
  <text x="${W / 2}" y="${barcodeBoxY + 18}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 10
  }" font-weight="700" fill="#000000">TRANS EXPRESS LIVE TRACKING BARCODE</text>
  ${barcodeRectsSvg}
  <text x="${W / 2}" y="${barcodeBoxY + barcodeBoxH - 10}" text-anchor="middle" font-family="${monoFamily}" font-size="${
    isA4 ? 19 : 16
  }" font-weight="800" fill="#000000">* ${escapeHtml(params.trackingNumber)} *</text>

  <!-- Recipient & Sender Cards -->
  <rect x="${pad}" y="${cardsY}" width="${cardW}" height="${cardH}" fill="#ffffff" stroke="#000000" stroke-width="1.5" />
  <text x="${pad + 12}" y="${cardsY + 20}" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 10
  }" font-weight="700" fill="#000000">DELIVER TO (RECIPIENT)</text>
  <line x1="${pad + 10}" y1="${cardsY + 26}" x2="${pad + cardW - 10}" y2="${
    cardsY + 26
  }" stroke="#000000" stroke-width="1" />
  <text x="${pad + 12}" y="${cardsY + 46}" font-family="${fontFamily}" font-size="${
    isA4 ? 15 : 13
  }" font-weight="700" fill="#000000">${escapeHtml(params.recipientName)}</text>
  ${addrTextSvg}
  ${
    params.destinationDistrict
      ? `<text x="${pad + 12}" y="${districtY}" font-family="${fontFamily}" font-size="${
          isA4 ? 12.5 : 11
        }" font-weight="600" fill="#27272a">${escapeHtml(params.destinationDistrict)}</text>`
      : ''
  }
  <text x="${pad + 12}" y="${telY}" font-family="${fontFamily}" font-size="${
    isA4 ? 13 : 11.5
  }" font-weight="700" fill="#000000">TEL: ${escapeHtml(params.recipientPhone)}</text>

  <rect x="${pad + cardW + gap}" y="${cardsY}" width="${cardW}" height="${cardH}" fill="#ffffff" stroke="#000000" stroke-width="1.5" />
  <text x="${pad + cardW + gap + 12}" y="${cardsY + 20}" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 10
  }" font-weight="700" fill="#000000">RETURN TO (SENDER)</text>
  <line x1="${pad + cardW + gap + 10}" y1="${cardsY + 26}" x2="${pad + innerW - 10}" y2="${
    cardsY + 26
  }" stroke="#000000" stroke-width="1" />
  <text x="${pad + cardW + gap + 12}" y="${cardsY + 46}" font-family="${fontFamily}" font-size="${
    isA4 ? 15 : 13
  }" font-weight="700" fill="#000000">WOWTEK</text>
  <text x="${pad + cardW + gap + 12}" y="${cardsY + 68}" font-family="${fontFamily}" font-size="${
    isA4 ? 13 : 11.5
  }" fill="#111111">T/9 Pubudugama, Udumulla</text>
  <text x="${pad + cardW + gap + 12}" y="${cardsY + 86}" font-family="${fontFamily}" font-size="${
    isA4 ? 13 : 11.5
  }" fill="#111111">Mulleriyawa, Sri Lanka</text>
  <text x="${pad + cardW + gap + 12}" y="${cardsY + 110}" font-family="${fontFamily}" font-size="${
    isA4 ? 13 : 11.5
  }" font-weight="700" fill="#000000">TEL: 077 967 3004</text>

  <!-- Parcel Manifest -->
  <rect x="${pad}" y="${itemsY}" width="${innerW}" height="${finalItemsH}" fill="#ffffff" stroke="#000000" stroke-width="1.5" />
  <text x="${pad + 12}" y="${itemsY + 20}" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 10
  }" font-weight="700" fill="#000000">PHYSICAL PARCEL MANIFEST</text>
  <line x1="${pad + 10}" y1="${itemsY + 26}" x2="${pad + innerW - 10}" y2="${
    itemsY + 26
  }" stroke="#000000" stroke-width="1" />
  <text x="${pad + 18}" y="${itemsY + 41}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" font-weight="700" fill="#000000">#</text>
  <text x="${pad + 38}" y="${itemsY + 41}" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" font-weight="700" fill="#000000">PHYSICAL ITEM / SKU</text>
  <text x="${pad + innerW - 125}" y="${itemsY + 41}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" font-weight="700" fill="#000000">QTY</text>
  <text x="${pad + innerW - 14}" y="${itemsY + 41}" text-anchor="end" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" font-weight="700" fill="#000000">VALUE</text>
  <line x1="${pad + 10}" y1="${itemsY + 47}" x2="${pad + innerW - 10}" y2="${
    itemsY + 47
  }" stroke="#000000" stroke-width="1" />
  ${itemRowsSvg}
  ${
    extraItemsCount > 0
      ? `<text x="${pad + 38}" y="${currentRowY + 12}" font-family="${fontFamily}" font-size="${
          isA4 ? 11 : 9.5
        }" font-style="italic" fill="#52525b">+ ${extraItemsCount} more item(s)</text>`
      : ''
  }
  ${
    params.omittedGiftCount > 0
      ? `<text x="${pad + 12}" y="${itemsY + finalItemsH - 10}" font-family="${fontFamily}" font-size="${
          isA4 ? 11 : 9.5
        }" fill="#3f3f46">Note: ${params.omittedGiftCount} digital / eGift item(s) omitted from physical parcel manifest.</text>`
      : ''
  }

  <!-- Metadata Strip -->
  <rect x="${pad}" y="${metaY}" width="${innerW}" height="${footerMetaH}" fill="#ffffff" stroke="#000000" stroke-width="1.5" />
  <line x1="${pad + metaColW}" y1="${metaY}" x2="${pad + metaColW}" y2="${
    metaY + footerMetaH
  }" stroke="#000000" stroke-width="1" />
  <line x1="${pad + metaColW * 2}" y1="${metaY}" x2="${pad + metaColW * 2}" y2="${
    metaY + footerMetaH
  }" stroke="#000000" stroke-width="1" />
  <line x1="${pad + metaColW * 3}" y1="${metaY}" x2="${pad + metaColW * 3}" y2="${
    metaY + footerMetaH
  }" stroke="#000000" stroke-width="1" />
  <text x="${pad + metaColW * 0.5}" y="${metaY + 19}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" fill="#3f3f46">ORDER ID</text>
  <text x="${pad + metaColW * 0.5}" y="${metaY + 41}" text-anchor="middle" font-family="${monoFamily}" font-size="${
    isA4 ? 13 : 11
  }" font-weight="700" fill="#000000">${escapeHtml(params.orderInvoice)}</text>
  <text x="${pad + metaColW * 1.5}" y="${metaY + 19}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" fill="#3f3f46">BOOKING DATE</text>
  <text x="${pad + metaColW * 1.5}" y="${metaY + 41}" text-anchor="middle" font-family="${monoFamily}" font-size="${
    isA4 ? 12 : 10
  }" font-weight="700" fill="#000000">${escapeHtml(params.bookingDateStr)}</text>
  <text x="${pad + metaColW * 2.5}" y="${metaY + 19}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" fill="#3f3f46">COURIER</text>
  <text x="${pad + metaColW * 2.5}" y="${metaY + 41}" text-anchor="middle" font-family="${monoFamily}" font-size="${
    isA4 ? 12.5 : 10.5
  }" font-weight="700" fill="#000000">TRANS EXPRESS</text>
  <text x="${pad + metaColW * 3.5}" y="${metaY + 19}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11 : 9.5
  }" fill="#3f3f46">WEIGHT</text>
  <text x="${pad + metaColW * 3.5}" y="${metaY + 41}" text-anchor="middle" font-family="${monoFamily}" font-size="${
    isA4 ? 13 : 11
  }" font-weight="700" fill="#000000">${escapeHtml(params.weightKg)} KG</text>

  <!-- COD / Prepaid Banner -->
  <rect x="${pad}" y="${codY}" width="${innerW}" height="${codBoxH}" fill="#000000" stroke="#000000" stroke-width="2" />
  <text x="${W / 2}" y="${codY + (isA4 ? 26 : 22)}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 13 : 11
  }" font-weight="700" fill="#ffffff">${escapeHtml(codTitle)}</text>
  <text x="${W / 2}" y="${codY + (isA4 ? 68 : 56)}" text-anchor="middle" font-family="${monoFamily}" font-size="${
    isA4 ? 28 : 23
  }" font-weight="800" fill="#ffffff">${escapeHtml(codAmtText)}</text>
  <text x="${W / 2}" y="${codY + (isA4 ? 98 : 80)}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 11.5 : 9.5
  }" fill="#e4e4e7">${escapeHtml(codSubtitle)}</text>

  <!-- Footer -->
  <text x="${W / 2}" y="${disclaimerY}" text-anchor="middle" font-family="${fontFamily}" font-size="${
    isA4 ? 10 : 8.5
  }" fill="#52525b">WOWTEK Dispatch Waybill · Live Trans Express Tracking No: ${escapeHtml(
    params.trackingNumber
  )}</text>
</svg>`;
}

function validateSafeTransExpressLabelUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const isDevLocal =
      process.env.NODE_ENV !== 'production' && (host === '127.0.0.1' || host === 'localhost');
    if (host.endsWith('.transexpress.lk') || host === 'transexpress.lk') {
      if (parsed.protocol === 'https:') return parsed;
    }
    if (isDevLocal && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveWaybillAndOrder(queryId: string): Promise<{
  waybill: TransExpressWaybill | null;
  order: Order | null;
}> {
  const cleanId = queryId.trim();
  const mongoConn = await connectToMongoDB().catch(() => null);

  let waybill: TransExpressWaybill | null = null;
  let order: Order | null = null;

  if (mongoConn) {
    const db = mongoConn.db;
    const wbDoc = await db
      .collection('waybills')
      .findOne({
        $or: [
          { id: cleanId },
          { trackingNumber: cleanId },
          { orderId: cleanId },
          { bookingRef: cleanId },
          { wcOrderId: cleanId },
        ],
      })
      .catch(() => null);
    if (wbDoc) {
      const { _id, ...rest } = wbDoc as any;
      waybill = rest as TransExpressWaybill;
    }

    const orderDoc = await db
      .collection('orders')
      .findOne({
        $or: [
          ...(waybill?.orderId ? [{ id: waybill.orderId }] : []),
          ...(waybill?.trackingNumber ? [{ waybillNumber: waybill.trackingNumber }] : []),
          { id: cleanId },
          { invoiceNumber: cleanId },
          { waybillNumber: cleanId },
          { transExpressTrackingNumber: cleanId },
          { wcOrderId: cleanId },
        ],
      })
      .catch(() => null);
    if (orderDoc) {
      const { _id, ...rest } = orderDoc as any;
      order = rest as Order;
    }
  }

  if (!waybill || !order) {
    const store = getServerStore();
    if (!waybill) {
      waybill =
        store.waybills.find(
          (w) =>
            w.id === cleanId ||
            w.trackingNumber === cleanId ||
            w.orderId === cleanId ||
            w.bookingRef === cleanId ||
            String(w.wcOrderId || '') === cleanId
        ) || null;
    }
    if (!order) {
      order =
        store.orders.find(
          (o) =>
            (waybill && (o.id === waybill.orderId || o.waybillNumber === waybill.trackingNumber)) ||
            o.id === cleanId ||
            o.invoiceNumber === cleanId ||
            o.waybillNumber === cleanId ||
            o.transExpressTrackingNumber === cleanId ||
            String(o.wcOrderId || '') === cleanId
        ) || null;
    }
  }

  return { waybill, order };
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const queryId =
    searchParams.get('id') ||
    searchParams.get('trackingNumber') ||
    searchParams.get('orderId') ||
    '';
  const format = searchParams.get('format') === 'a4' ? 'a4' : '4x6';
  const outputParam = (searchParams.get('output') || searchParams.get('type') || '').toLowerCase();
  const wantsSvgImage = outputParam === 'svg' || outputParam === 'image' || outputParam === 'png';
  const isDownload = searchParams.get('download') === '1' || searchParams.get('download') === 'true';
  const isMetaOnly = searchParams.get('meta') === '1' || searchParams.get('meta') === 'true';

  if (!queryId.trim()) {
    return NextResponse.json(
      { ok: false, error: 'Missing required parameter: id or trackingNumber.' },
      { status: 400 }
    );
  }

  const { waybill, order } = await resolveWaybillAndOrder(queryId);
  if (!waybill && !order) {
    return NextResponse.json(
      { ok: false, error: `Waybill or order '${queryId}' not found.` },
      { status: 404 }
    );
  }

  const trackingNumber =
    waybill?.trackingNumber ||
    order?.waybillNumber ||
    order?.transExpressTrackingNumber ||
    '';

  if (!trackingNumber) {
    return NextResponse.json(
      { ok: false, error: 'No booked Trans Express tracking number found for this order.' },
      { status: 400 }
    );
  }

  // Check if an explicit Trans Express provider PDF URL/endpoint exists
  const templateEndpoint =
    waybill?.labelUrl || (process.env.TRANS_EXPRESS_LABEL_API_URL || '').trim();
  let providerUrl: URL | null = null;
  if (templateEndpoint) {
    const resolvedStr = templateEndpoint
      .replace(/\{trackingNumber\}|\{waybill_id\}/gi, encodeURIComponent(trackingNumber))
      .replace(/\{waybillId\}/gi, encodeURIComponent(waybill?.id || trackingNumber));
    providerUrl = validateSafeTransExpressLabelUrl(resolvedStr);
  }

  // Filter parcel items to exclude digital/eGift items
  const allOrderItems = Array.isArray(order?.items) ? order.items : [];
  const omittedGiftCount = allOrderItems.filter((it) => it.isDigitalGift).length;
  const manifestSource =
    Array.isArray(waybill?.itemsManifest) && waybill.itemsManifest.length > 0
      ? waybill.itemsManifest
      : allOrderItems.filter((it) => !it.isDigitalGift);

  const parcelItems =
    manifestSource.length > 0
      ? manifestSource
      : [
          {
            sku: 'WT-PKG-01',
            name: waybill?.courierNotes || 'WOWTEK Physical Hardware Parcel',
            quantity: 1,
            unitPrice: waybill?.codAmount || order?.grossTotal || 0,
          },
        ];

  // Try fetching an official carrier PDF/Image if configured
  if (providerUrl && !isMetaOnly) {
    try {
      const creds = await resolveTransExpressCredentials();
      const headers: Record<string, string> = { Accept: 'application/pdf, image/*, */*' };
      if (creds.apiToken) {
        headers.Authorization = `Bearer ${creds.apiToken}`;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const upstream = await fetch(providerUrl.toString(), {
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (
        upstream.ok &&
        (contentType.includes('application/pdf') ||
          contentType.startsWith('image/png') ||
          contentType.startsWith('image/jpeg') ||
          contentType.startsWith('image/webp'))
      ) {
        const fileBytes = await upstream.arrayBuffer();
        const ext = contentType.includes('pdf')
          ? 'pdf'
          : contentType.includes('png')
          ? 'png'
          : contentType.includes('webp')
          ? 'webp'
          : 'jpg';
        return new NextResponse(fileBytes, {
          status: 200,
          headers: {
            'Content-Type': contentType.split(';')[0].trim(),
            'X-Waybill-Label-Source': 'provider_api',
            'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="TransExpress-Waybill-${trackingNumber.replace(/[^A-Za-z0-9_-]/g, '')}.${ext}"`,
          },
        });
      }
    } catch {
      // Fall through cleanly to honest internal dispatch document generation
    }
  }

  if (isMetaOnly) {
    return NextResponse.json({
      ok: true,
      trackingNumber,
      format,
      officialProviderPdfAvailable: Boolean(providerUrl),
      labelSource: providerUrl ? 'provider_api' : 'internal_dispatch_document',
      disclaimer:
        'Trans Express single-auto upload API returns JSON tracking metadata only and does not expose a carrier-hosted PDF label endpoint. WOWTEK generates an internal 4x6 / A4 Dispatch Waybill carrying your live Trans Express tracking number and physical parcel manifest.',
      physicalItemsCount: parcelItems.length,
      omittedGiftCount,
    });
  }

  const recipientName = order?.customerName || waybill?.recipientName || 'Valued Customer';
  const recipientPhone = order?.customerPhone || waybill?.recipientPhone || '';
  const deliveryAddress = order?.deliveryAddress || waybill?.destination || '';
  const destinationDistrict = waybill?.district || order?.city || '';
  const orderInvoice = order?.invoiceNumber || waybill?.orderId || `WT-WC-${waybill?.wcOrderId || ''}`;
  const bookingDateStr =
    waybill?.bookingDate ||
    (order?.createdAt
      ? new Date(order.createdAt).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        })
      : new Date().toLocaleDateString('en-GB'));
  const weightKg = waybill?.weightKg || 1.0;

  const isCod =
    waybill !== null
      ? Number(waybill.codAmount || 0) > 0
      : Boolean(
          order &&
            (order.courierCodAmount
              ? order.courierCodAmount > 0
              : order.paymentGateway === 'cash_cod')
        );
  const codAmount =
    waybill !== null
      ? Number(waybill.codAmount || 0)
      : isCod && order
      ? Number(order.courierCodAmount ?? order.grossTotal ?? 0)
      : 0;

  const barcode = generateCode128Bars(trackingNumber, format === 'a4' ? 2.2 : 1.8);

  if (wantsSvgImage) {
    const svgDoc = buildWaybillSvgDocument({
      format,
      trackingNumber,
      recipientName,
      deliveryAddress,
      destinationDistrict,
      recipientPhone,
      orderInvoice,
      bookingDateStr,
      weightKg,
      isCod,
      codAmount,
      parcelItems,
      omittedGiftCount,
      barcode,
    });
    return new NextResponse(svgDoc, {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'X-Waybill-Label-Source': 'internal_dispatch_document',
        'Cache-Control': 'no-store',
        'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="WOWTEK-Waybill-${trackingNumber.replace(/[^A-Za-z0-9_-]/g, '')}-${format}.svg"`,
      },
    });
  }

  const barcodeSvg = `<svg viewBox="0 0 ${barcode.totalWidth} 44" style="width: ${
    format === 'a4' ? '340px' : '92%'
  }; height: ${format === 'a4' ? '52px' : '38px'}; display: inline-block;" preserveAspectRatio="none">${barcode.rects
    .map((r) => `<rect x="${r.x}" y="0" width="${r.width}" height="44" fill="#000000" />`)
    .join('')}</svg>`;

  const itemsRowsHtml = parcelItems
    .map(
      (it, idx) => `
      <tr>
        <td style="text-align:center; font-family:monospace;">${idx + 1}</td>
        <td>
          <strong>${escapeHtml(it.name)}</strong>
          ${it.sku ? `<div style="font-size:${format === 'a4' ? '8.5pt' : '7pt'}; color:#444;">SKU: ${escapeHtml(it.sku)}</div>` : ''}
        </td>
        <td style="text-align:center; font-weight:bold;">${Number(it.quantity || 1)}</td>
        <td style="text-align:right; font-family:monospace;">Rs. ${Number(it.unitPrice || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
      </tr>`
    )
    .join('');

  const omittedGiftBanner =
    omittedGiftCount > 0
      ? `<div style="margin-top:6px; padding:4px 6px; border:1px dashed #666; font-size:${
          format === 'a4' ? '8.5pt' : '7pt'
        }; background:#f8f8f8;">
          Note: ${omittedGiftCount} digital / eGift item(s) on this order were delivered electronically and omitted from the physical courier parcel manifest.
        </div>`
      : '';

  const pageCss =
    format === 'a4'
      ? `@page { size: A4 portrait; margin: 12mm; }`
      : `@page { size: 100mm 150mm; margin: 4mm; }`;

  const containerCss =
    format === 'a4'
      ? `max-width: 186mm; padding: 16px; border: 2px solid #000;`
      : `max-width: 100mm; padding: 6px; border: 2px solid #000;`;

  const htmlDoc = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>WOWTEK Dispatch Waybill (${format.toUpperCase()}) - ${escapeHtml(trackingNumber)}</title>
<style>
  ${pageCss}
  *, *::before, *::after { box-sizing: border-box; }
  body {
    font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;
    color: #000;
    background: #fff;
    margin: 0;
    padding: ${format === 'a4' ? '12px' : '0'};
    font-size: ${format === 'a4' ? '10.5pt' : '8.5pt'};
    line-height: 1.3;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .toolbar {
    max-width: ${format === 'a4' ? '186mm' : '100mm'};
    margin: 0 auto 10px auto;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 10px;
    background: #f3f4f6;
    border: 1px solid #d1d5db;
    border-radius: 6px;
    font-size: 12px;
  }
  .btn {
    background: #6d28d9;
    color: #fff;
    border: none;
    padding: 6px 12px;
    border-radius: 4px;
    cursor: pointer;
    font-weight: 600;
  }
  @media print {
    .toolbar { display: none !important; }
    body { padding: 0 !important; }
  }
  .sheet {
    margin: 0 auto;
    background: #fff;
    ${containerCss}
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    border-bottom: 2px solid #000;
    padding-bottom: 6px;
    margin-bottom: 8px;
  }
  .brand { font-size: ${format === 'a4' ? '20pt' : '15pt'}; font-weight: 800; letter-spacing: 0.5px; }
  .doc-badge {
    border: 1.5px solid #000;
    padding: 3px 8px;
    font-weight: 700;
    font-size: ${format === 'a4' ? '9.5pt' : '7.5pt'};
    text-transform: uppercase;
  }
  .barcode-box {
    border: 1px solid #000;
    text-align: center;
    padding: ${format === 'a4' ? '10px' : '5px'};
    margin-bottom: 8px;
  }
  .tracking-code {
    font-family: 'Courier New', monospace;
    font-size: ${format === 'a4' ? '14pt' : '10pt'};
    font-weight: 800;
    margin-top: 3px;
  }
  .grid-2 { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
  .grid-2 td { width: 50%; vertical-align: top; padding: 3px; }
  .card { border: 1px solid #000; padding: ${format === 'a4' ? '10px' : '6px'}; min-height: ${format === 'a4' ? '92px' : '64px'}; }
  .card-title { font-size: ${format === 'a4' ? '8.5pt' : '7pt'}; font-weight: 700; text-transform: uppercase; border-bottom: 1px solid #000; padding-bottom: 2px; margin-bottom: 4px; }
  .items-wrap { border: 1px solid #000; padding: ${format === 'a4' ? '10px' : '5px'}; margin-bottom: 8px; }
  table.items { width: 100%; border-collapse: collapse; }
  table.items th { font-size: ${format === 'a4' ? '8.5pt' : '7pt'}; text-transform: uppercase; border-bottom: 1px solid #000; padding: 4px 3px; text-align: left; }
  table.items td { font-size: ${format === 'a4' ? '9.5pt' : '8pt'}; padding: 4px 3px; border-bottom: 1px dashed #ccc; vertical-align: top; }
  .meta-table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
  .meta-table td { width: 25%; border: 1px solid #000; padding: ${format === 'a4' ? '6px' : '4px'}; text-align: center; font-size: ${format === 'a4' ? '8.5pt' : '7pt'}; }
  .meta-val { display: block; font-weight: 700; font-family: monospace; margin-top: 2px; font-size: ${format === 'a4' ? '10pt' : '8.5pt'}; }
  .cod-box { background: #000; color: #fff; text-align: center; padding: ${format === 'a4' ? '10px' : '6px'}; border: 2px solid #000; }
  .cod-amt { font-size: ${format === 'a4' ? '18pt' : '13pt'}; font-weight: 800; font-family: monospace; margin: 2px 0; }
  .disclosure {
    margin-top: 8px;
    font-size: ${format === 'a4' ? '8pt' : '6.2pt'};
    text-align: center;
    color: #333;
    border-top: 1px solid #ddd;
    padding-top: 4px;
  }
</style>
</head>
<body>
  <div class="toolbar">
    <span><strong>WOWTEK Dispatch Waybill</strong> (${format.toUpperCase()}) · Tracking: <code>${escapeHtml(trackingNumber)}</code></span>
    <button class="btn" onclick="window.print()">Print ${format.toUpperCase()} Waybill</button>
  </div>

  <div class="sheet">
    <div class="header">
      <div>
        <div class="brand">WOWTEK</div>
        <div style="font-size:${format === 'a4' ? '9pt' : '7pt'};">
          T/9 Pubudugama, Udumulla, Mulleriyawa<br>
          HOTLINE: 077 967 3004 · COURIER: TRANS EXPRESS SRI LANKA
        </div>
      </div>
      <div class="doc-badge">${format === 'a4' ? 'A4 Dispatch Waybill' : '4x6 Dispatch Label'}</div>
    </div>

    <div class="barcode-box">
      <div style="font-size:${format === 'a4' ? '8.5pt' : '7pt'}; font-weight:700; text-transform:uppercase; margin-bottom:4px;">
        Trans Express Live Tracking Barcode
      </div>
      ${barcodeSvg}
      <div class="tracking-code">* ${escapeHtml(trackingNumber)} *</div>
    </div>

    <table class="grid-2">
      <tr>
        <td>
          <div class="card">
            <div class="card-title">Deliver To (Recipient)</div>
            <div style="font-weight:700; font-size:${format === 'a4' ? '11pt' : '9pt'};">${escapeHtml(recipientName)}</div>
            <div>${escapeHtml(deliveryAddress)}</div>
            ${destinationDistrict ? `<div>${escapeHtml(destinationDistrict)}</div>` : ''}
            <div style="font-weight:700; margin-top:4px;">TEL: ${escapeHtml(recipientPhone)}</div>
          </div>
        </td>
        <td>
          <div class="card">
            <div class="card-title">Return To (Sender)</div>
            <div style="font-weight:700; font-size:${format === 'a4' ? '11pt' : '9pt'};">WOWTEK</div>
            <div>T/9 Pubudugama, Udumulla, Mulleriyawa</div>
            <div style="font-weight:700; margin-top:4px;">TEL: 077 967 3004</div>
          </div>
        </td>
      </tr>
    </table>

    <div class="items-wrap">
      <div class="card-title">Physical Parcel Manifest</div>
      <table class="items">
        <thead>
          <tr>
            <th style="width:8%; text-align:center;">#</th>
            <th style="width:58%;">Physical Item / SKU</th>
            <th style="width:12%; text-align:center;">Qty</th>
            <th style="width:22%; text-align:right;">Value</th>
          </tr>
        </thead>
        <tbody>${itemsRowsHtml}</tbody>
      </table>
      ${omittedGiftBanner}
    </div>

    <table class="meta-table">
      <tr>
        <td>Order ID<span class="meta-val">${escapeHtml(orderInvoice)}</span></td>
        <td>Booking Date<span class="meta-val">${escapeHtml(bookingDateStr)}</span></td>
        <td>Courier<span class="meta-val">TRANS EXPRESS</span></td>
        <td>Weight<span class="meta-val">${escapeHtml(weightKg)} KG</span></td>
      </tr>
    </table>

    <div class="cod-box">
      <div style="font-size:${format === 'a4' ? '9pt' : '7pt'}; text-transform:uppercase;">
        ${isCod && codAmount > 0 ? 'CASH ON DELIVERY (COD)' : 'PREPAID SHIPMENT · DO NOT COLLECT CASH'}
      </div>
      <div class="cod-amt">
        Rs. ${codAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
      </div>
      <div style="font-size:${format === 'a4' ? '8pt' : '6.5pt'};">
        ${isCod && codAmount > 0 ? 'COLLECT FULL CASH BEFORE HANDING OVER PARCEL' : 'PAYMENT CONFIRMED · DIRECT HANDOVER'}
      </div>
    </div>

    <div class="disclosure">
      WOWTEK Internal Dispatch Waybill using live Trans Express Tracking No (${escapeHtml(trackingNumber)}) · Trans Express single-auto API does not expose an external carrier PDF URL.
    </div>
  </div>
</body>
</html>`;

  return new NextResponse(htmlDoc, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Waybill-Label-Source': 'internal_dispatch_document',
      'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="WOWTEK-Waybill-${trackingNumber.replace(/[^A-Za-z0-9_-]/g, '')}-${format}.html"`,
    },
  });
}
