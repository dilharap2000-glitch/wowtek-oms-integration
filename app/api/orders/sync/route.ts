import { NextRequest, NextResponse } from 'next/server';
import { getOrders, getApiConfig } from '@/lib/db';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { processWooOrderWithCourier } from '@/lib/wooCourierPipeline';
import {
  fetchRecentWooOrders,
  resolveWooRestCredentials,
} from '@/lib/wooPaymentSync';

export const dynamic = 'force-dynamic';

/**
 * GET /api/orders/sync
 * Polls the connected WooCommerce store for all recent orders (processing, completed, pending, on-hold, cancelled, failed, refunded)
 */
export async function GET(req: NextRequest) {
  const mongoApiConfig = await readServerApiConfigFromMongo();
  const config = { ...(await getApiConfig()), ...(mongoApiConfig || {}) };
  const existingOrders = await getOrders();

  const devWooOverride =
    process.env.NODE_ENV !== 'production'
      ? req.headers.get('x-wowtek-test-woo-url') || undefined
      : undefined;
  const devCourierOverride =
    process.env.NODE_ENV !== 'production'
      ? req.headers.get('x-wowtek-test-courier-url') || undefined
      : undefined;
  const devSmsOverride =
    process.env.NODE_ENV !== 'production'
      ? req.headers.get('x-wowtek-test-sms-url') || undefined
      : undefined;

  const creds = resolveWooRestCredentials(config, devWooOverride);

  if (creds.configured) {
    try {
      const pollRes = await fetchRecentWooOrders({
        statuses: ['any'],
        perPage: 50,
        maxPages: 2,
        apiConfig: config,
        overrideBaseUrl: devWooOverride,
      });

      if (pollRes.ok) {
        const liveOrders = pollRes.orders;
        const newlyImported: any[] = [];
        const excludedCount = { count: 0 };
        const deduplicatedCount = { count: 0 };
        const manualReviewCount = { count: 0 };
        const syncedUnpaidOrTerminalCount = { count: 0 };

        for (const wcOrder of liveOrders) {
          const res = await processWooOrderWithCourier({
            rawOrderObj: wcOrder,
            source: 'manual_sync',
            eventTopic: 'order.polled_from_api',
            signatureReason: 'WooCommerce REST API Authoritative Sync',
            wooRestBaseOverride: devWooOverride,
            endpointOverrideUrl: devCourierOverride,
            smsEndpointOverrideUrl: devSmsOverride,
            skipWooRestCheck: true,
          });

          if (
            res.action === 'booked' ||
            res.action === 'recovered_existing_waybill' ||
            res.action === 'failed' ||
            res.action === 'excluded_not_required' ||
            res.action === 'manual_review'
          ) {
            if (res.order) newlyImported.push(res.order);
            if (res.action === 'excluded_not_required') excludedCount.count += 1;
            if (res.action === 'manual_review') manualReviewCount.count += 1;
          } else if (res.action === 'already_booked') {
            deduplicatedCount.count += 1;
          } else if (
            res.action === 'skipped_unpaid_or_status' ||
            res.action === 'status_synced'
          ) {
            syncedUnpaidOrTerminalCount.count += 1;
          }
        }

        return NextResponse.json({
          success: true,
          message: `Synced WooCommerce store (${liveOrders.length} orders checked). ${newlyImported.length} booked/classified (${deduplicatedCount.count} already booked, ${excludedCount.count} courier not required, ${manualReviewCount.count} manual review, ${syncedUnpaidOrTerminalCount.count} unpaid/terminal status synced).`,
          importedCount: newlyImported.length,
          deduplicatedCount: deduplicatedCount.count,
          excludedCount: excludedCount.count,
          manualReviewCount: manualReviewCount.count,
          syncedUnpaidOrTerminalCount: syncedUnpaidOrTerminalCount.count,
          orders: newlyImported,
        });
      }
    } catch (err: any) {
      console.warn('[Orders Sync GET] WooCommerce polling notice:', err?.message);
    }
  }

  return NextResponse.json({
    success: true,
    message: 'WooCommerce sync polling endpoint active.',
    storeUrl: creds.wcUrl || 'not_configured',
    wooRestConfigured: creds.configured,
    status: creds.configured ? 'polling_ready' : 'awaiting_wc_rest_credentials',
    activeOrderCount: existingOrders.filter((o) => o.channel === 'woocommerce').length,
    timestamp: new Date().toISOString(),
  });
}

          /* Legacy inline polling loop replaced by unified processWooOrderWithCourier above */

/**
 * POST /api/orders/sync
 * Manually trigger order synchronization or simulate a live incoming test order
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = body.action || 'simulate_test_order';
    const receivedAt = new Date().toISOString();

    if (action === 'simulate_test_order' || body.simulate === true) {
      const platform = (body.platform || 'woocommerce').toLowerCase();
      const testOrderId = Math.floor(10000 + Math.random() * 90000);
      const testPhone = body.customerPhone || '0778912345';
      const customerName = body.customerName || 'Kasun Wickramasinghe';
      const totalAmount = body.total || 22800;

      if (platform === 'pickme') {
        const branchId = body.branchId || body.storeId || 'BR-BAMBALAPITIYA-01';
        const pickmePayload = {
          order_id: testOrderId,
          branch_id: branchId,
          merchant_id: 'MERCH-PKM-COL-4491',
          branch_name: body.branchName || 'Bambalapitiya Flagship',
          total: totalAmount,
          currency: 'LKR',
          created_at: receivedAt,
          customer: {
            name: customerName,
            phone: testPhone,
          },
          delivery_address: 'No. 88 Bauddhaloka Mawatha, Colombo 04',
          items: [
            {
              id: 'pkm-it-01',
              name: body.productName || 'Soundcore anker r50i True wireless earbuds',
              sku: body.sku || 'WT-ANK-R50I',
              quantity: 1,
              price: totalAmount,
            },
          ],
        };

        const res = await fetch(`${req.nextUrl.origin}/api/webhooks/pickme?branch_id=${encodeURIComponent(branchId)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-pickme-branch-id': branchId,
          },
          body: JSON.stringify(pickmePayload),
        });

        const data = await res.json();
        return NextResponse.json(data);
      }

      if (platform === 'ubereats') {
        const storeId =
          body.storeId || body.externalStoreId || 'ba8761b9-5679-4bcd-845d-8b0baacf9e5d';
        const uberPayload = {
          order_id: testOrderId,
          store_id: storeId,
          store_name: body.storeName || 'WOWTEK Electronics - Colombo 03',
          branch_name: body.branchName || 'Bambalapitiya / Col 03',
          total: totalAmount,
          currency: 'LKR',
          created_at: receivedAt,
          customer: {
            name: customerName,
            phone: testPhone,
          },
          delivery_address: 'No. 24 Alfred House Gardens, Colombo 03',
          items: [
            {
              id: 'ubr-it-01',
              title: body.productName || 'Anker r50i earbuds',
              sku: body.sku || 'WT-ANK-R50I',
              quantity: 1,
              price: totalAmount,
            },
          ],
        };

        const res = await fetch(`${req.nextUrl.origin}/api/webhooks/ubereats?store_id=${encodeURIComponent(storeId)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-uber-store-id': storeId,
          },
          body: JSON.stringify(uberPayload),
        });

        const data = await res.json();
        return NextResponse.json(data);
      }

      // Default: WooCommerce
      const testStatus = body.status || 'processing';
      const testPaymentMethod = String(body.paymentMethod || 'cod').toLowerCase();
      const isSimulatedPaidPrepaid = testStatus === 'processing' && testPaymentMethod !== 'cod';
      const gatewayTitleMap: Record<string, string> = {
        mintpay: 'Mintpay (Pay in 3)',
        payzy: 'Payzy BNPL',
        koko: 'Koko Pay (3x Installments)',
        onepay: 'OnePay Sri Lanka',
        payhere: 'PayHere Online Gateway',
        ceypay: 'CeyPay LankaQR / Online',
        cod: 'Cash on Delivery (COD)',
      };
      const testPayload = {
        id: testOrderId,
        status: testStatus,
        total: totalAmount.toString(),
        currency: 'LKR',
        date_created: receivedAt,
        date_paid: isSimulatedPaidPrepaid ? receivedAt : null,
        transaction_id: isSimulatedPaidPrepaid ? `TXN-${testOrderId}` : '',
        needs_payment: testStatus !== 'processing',
        payment_method: testPaymentMethod,
        payment_method_title: gatewayTitleMap[testPaymentMethod] || 'Online Card Payment',
        shipping_lines: [
          {
            method_id: 'flat_rate',
            method_title: 'Flat Rate Delivery',
            total: '450.00',
          },
        ],
        billing: {
          first_name: customerName.split(' ')[0],
          last_name: customerName.split(' ')[1] || 'Perera',
          phone: testPhone,
          email: 'kasun.test@wowtek.lk',
          address_1: 'No. 142 Galle Road, Bambalapitiya',
          city: 'Colombo 04',
          country: 'LK',
        },
        shipping: {
          first_name: customerName.split(' ')[0],
          last_name: customerName.split(' ')[1] || 'Perera',
          address_1: 'No. 142 Galle Road, Bambalapitiya',
          city: 'Colombo 04',
          country: 'LK',
        },
        line_items: [
          {
            id: 881,
            product_id: 104,
            name: body.productName || 'Kingston NV2 1TB PCIe 4.0 NVMe SSD',
            sku: body.sku || 'WT-SSD-1TB-NVME',
            quantity: 1,
            price: totalAmount.toString(),
            total: totalAmount.toString(),
            virtual: false,
            downloadable: false,
          },
        ],
      };

      const simResult = await processWooOrderWithCourier({
        rawOrderObj: testPayload,
        source: 'woocommerce',
        eventTopic: 'order.created',
        signatureReason: 'Internal OMS Simulation Dispatch',
        skipWooRestCheck: true,
        webhookSignatureVerified: true,
      });

      return NextResponse.json({
        success: true,
        action: simResult.action,
        status: simResult.action === 'skipped_unpaid_or_status' ? 'Skipped' : 'Processed',
        reason: simResult.reason,
        order: simResult.order || null,
        waybill: simResult.waybill || null,
        webhookEventId: simResult.webhookEvent?.id,
      });
    }

    return NextResponse.json({ success: true, message: 'Sync request received.' });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
