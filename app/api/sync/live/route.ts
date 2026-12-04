import { NextRequest, NextResponse } from 'next/server';
import { getServerStore, saveServerOrder, clearServerWebhookEvents } from '@/lib/serverStore';
import { connectToMongoDB, isMongoConfigured } from '@/lib/mongodb';
import { verifyAdminBearerToken } from '@/lib/adminAuth';
import { Order, TransExpressWaybill, WebhookEvent, StoreMapping, Product } from '@/types';
import { DEFAULT_STORE_MAPPINGS } from '@/lib/storeMappings';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
  'Surrogate-Control': 'no-store',
};

function toEpochMs(val: unknown): number {
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? 0 : val.getTime();
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'string' && val.trim()) {
    const t = Date.parse(val.trim());
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

function normalizeIsoTimestamp(val: unknown): string | undefined {
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val.toISOString();
  if (typeof val === 'string' && val.trim()) return val;
  return undefined;
}

/**
 * GET /api/sync/live
 * Fast live synchronization endpoint used by client-side dashboard polling.
 * Connects directly to MongoDB Atlas as primary source of truth,
 * normalizes mixed BSON Date vs ISO string timestamps cleanly, and ensures
 * WooCommerce orders & webhook events are never crowded out by other channels.
 */
export async function GET() {
  const store = getServerStore();
  const mongoConfigured = isMongoConfigured();
  let atlasConnected = false;
  let mongoDbName = '';
  let atlasOrders: Order[] = [];
  let atlasWaybills: TransExpressWaybill[] = [];
  let atlasEvents: WebhookEvent[] = [];
  let atlasStores: StoreMapping[] = [];
  let atlasProducts: Product[] = [];

  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      atlasConnected = true;
      mongoDbName = mongoConn.db.databaseName;

      // Query live collections directly from MongoDB Atlas, explicitly ensuring WooCommerce
      // orders & events are fetched alongside general recent documents (avoids BSON Date > String sort skew).
      const [
        generalOrderDocs,
        wooOrderDocs,
        waybillDocs,
        generalEventDocs,
        wooEventDocs,
        storeDocs,
        productDocs,
      ] = await Promise.all([
        mongoConn.db
          .collection('orders')
          .find({})
          .sort({ _id: -1 })
          .limit(200)
          .toArray(),
        mongoConn.db
          .collection('orders')
          .find({
            $or: [
              { channel: 'woocommerce' },
              { wcOrderId: { $exists: true } },
              { invoiceNumber: /^WT-WC-/i },
            ],
          })
          .sort({ updatedAt: -1, _id: -1 })
          .limit(100)
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('waybills')
          .find({})
          .sort({ _id: -1 })
          .limit(120)
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('webhook_events')
          .find({})
          .sort({ receivedAt: -1, _id: -1 })
          .limit(100)
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('webhook_events')
          .find({
            $or: [
              { source: 'woocommerce' },
              { invoiceNumber: /^WT-WC-/i },
              { event: /woo|order\.|webhook\./i },
            ],
          })
          .sort({ receivedAt: -1, _id: -1 })
          .limit(80)
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('store_mappings')
          .find({})
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('products')
          .find({})
          .toArray()
          .catch(() => []),
      ]);

      const mergedOrdersMap = new Map<string, Order>();
      for (const doc of [...wooOrderDocs, ...generalOrderDocs]) {
        const { _id, ...rest } = doc;
        const oid = (rest as Partial<Order>).id || _id.toString();
        const existing = mergedOrdersMap.get(oid);
        const normalizedCreatedAt = normalizeIsoTimestamp(rest.createdAt);
        const normalizedUpdatedAt = normalizeIsoTimestamp(rest.updatedAt);
        const candidate = {
          ...rest,
          ...(normalizedCreatedAt ? { createdAt: normalizedCreatedAt } : {}),
          ...(normalizedUpdatedAt ? { updatedAt: normalizedUpdatedAt } : {}),
          _id: _id.toString(),
          id: oid,
        } as unknown as Order;
        if (!existing) {
          mergedOrdersMap.set(oid, candidate);
        }
      }

      atlasOrders = Array.from(mergedOrdersMap.values())
        .sort((a, b) => {
          const tsA = toEpochMs(a.createdAt) || toEpochMs(a.updatedAt);
          const tsB = toEpochMs(b.createdAt) || toEpochMs(b.updatedAt);
          if (tsB !== tsA) return tsB - tsA;
          return toEpochMs(b.updatedAt) - toEpochMs(a.updatedAt);
        })
        .slice(0, 150);

      atlasWaybills = waybillDocs.map(({ _id, ...rest }) => ({
        ...rest,
        id: (rest as Partial<TransExpressWaybill>).id || _id.toString(),
      })) as TransExpressWaybill[];

      const mergedEventsMap = new Map<string, WebhookEvent>();
      for (const doc of [...wooEventDocs, ...generalEventDocs]) {
        const { _id, ...rest } = doc;
        const eid = (rest as Partial<WebhookEvent>).id || _id.toString();
        const normalizedReceivedAt = normalizeIsoTimestamp(rest.receivedAt);
        if (!mergedEventsMap.has(eid)) {
          mergedEventsMap.set(eid, {
            ...rest,
            ...(normalizedReceivedAt ? { receivedAt: normalizedReceivedAt } : {}),
            _id: _id.toString(),
            id: eid,
          } as unknown as WebhookEvent);
        }
      }

      atlasEvents = Array.from(mergedEventsMap.values())
        .sort((a, b) => toEpochMs(b.receivedAt) - toEpochMs(a.receivedAt))
        .slice(0, 120);

      if (storeDocs && storeDocs.length > 0) {
        atlasStores = storeDocs.map(({ _id, ...rest }) => ({
          ...rest,
          id: (rest as Partial<StoreMapping>).id || _id.toString(),
        })) as StoreMapping[];
      }
      if (productDocs && productDocs.length > 0) {
        atlasProducts = productDocs.map(({ _id, ...rest }) => ({
          ...rest,
          id: (rest as Partial<Product>).id || _id.toString(),
        })) as Product[];
      }
    }
  } catch (err) {
    console.error('[Sync Live GET Error]:', err);
    atlasConnected = false;
  }

  // If MongoDB Atlas is configured but unavailable, do NOT return stale process-local memory pretending to be synced
  const shouldUseLocalFallback = !atlasConnected && !mongoConfigured;
  const finalOrders = atlasConnected ? atlasOrders : shouldUseLocalFallback ? store.orders : null;
  const finalWaybills = atlasConnected ? atlasWaybills : shouldUseLocalFallback ? store.waybills : null;
  const finalEvents = atlasConnected ? atlasEvents : shouldUseLocalFallback ? store.webhookEvents : null;
  const finalStores = atlasStores.length > 0 ? atlasStores : DEFAULT_STORE_MAPPINGS;

  return NextResponse.json(
    {
      success: atlasConnected || shouldUseLocalFallback,
      dbStatus: atlasConnected ? 'connected' : mongoConfigured ? 'offline' : 'fallback',
      databaseEngine: atlasConnected
        ? 'MongoDB Atlas Connected (Live)'
        : mongoConfigured
        ? 'MongoDB Atlas Temporarily Unavailable'
        : 'Mock DB Fallback (Offline)',
      databaseName: mongoDbName || (atlasConnected ? 'wowtek_pro' : 'in-memory'),
      orders: finalOrders,
      waybills: finalWaybills,
      webhookEvents: finalEvents,
      stores: finalStores,
      products: atlasProducts,
      lastUpdated: store.lastUpdated,
      listenerActive: true,
      timestamp: new Date().toISOString(),
    },
    {
      status: !atlasConnected && mongoConfigured ? 503 : 200,
      headers: NO_CACHE_HEADERS,
    }
  );
}

/**
 * POST /api/sync/live
 * Clears or syncs state from client
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    if (body.action === 'clear_events') {
      clearServerWebhookEvents();
      try {
        const mongoConn = await connectToMongoDB();
        if (mongoConn) {
          await mongoConn.db.collection('webhook_events').deleteMany({});
        }
      } catch {}
      const store = getServerStore();
      return NextResponse.json({ success: true, webhookEvents: store.webhookEvents });
    }

    if (body.action === 'sync_client_order' && body.order) {
      saveServerOrder(body.order);
      try {
        const mongoConn = await connectToMongoDB();
        if (mongoConn) {
          await mongoConn.db.collection('orders').updateOne(
            { $or: [{ id: body.order.id }, { invoiceNumber: body.order.invoiceNumber }] },
            { $set: body.order },
            { upsert: true }
          );
        }
      } catch {}
      const store = getServerStore();
      return NextResponse.json({ success: true, orders: store.orders });
    }

    if (
      body.action === 'delete_test_artifacts' &&
      process.env.NODE_ENV !== 'production'
    ) {
      const auth = verifyAdminBearerToken(req);
      if (!auth.authorized) {
        return NextResponse.json({ success: false, error: auth.error }, { status: 401 });
      }
      const wcOrderIds = Array.isArray(body.wcOrderIds)
        ? body.wcOrderIds.map((v: unknown) => String(v).trim()).filter(Boolean)
        : [];
      const extraTrackings = Array.isArray(body.trackingNumbers)
        ? body.trackingNumbers.map((v: unknown) => String(v).trim()).filter(Boolean)
        : [];
      const webhookEventIds = Array.isArray(body.webhookEventIds)
        ? body.webhookEventIds.map((v: unknown) => String(v).trim()).filter(Boolean)
        : [];
      const invoices = wcOrderIds.map((id: string) => `WT-WC-${id}`);
      const orderIds = wcOrderIds.map((id: string) => `ord-wc-${id}`);

      const store = getServerStore();
      store.orders = store.orders.filter(
        (o) =>
          !wcOrderIds.includes(String(o.wcOrderId || '')) &&
          !invoices.includes(o.invoiceNumber) &&
          !orderIds.includes(o.id)
      );
      store.waybills = store.waybills.filter(
        (w) =>
          !wcOrderIds.includes(String(w.wcOrderId || '')) &&
          !orderIds.includes(w.orderId) &&
          !extraTrackings.includes(w.trackingNumber)
      );
      store.webhookEvents = store.webhookEvents.filter(
        (e) =>
          !invoices.includes(e.invoiceNumber || '') &&
          !orderIds.includes(e.orderId || '') &&
          !webhookEventIds.includes(e.id)
      );

      const mongoConn = await connectToMongoDB().catch(() => null);
      if (mongoConn && (wcOrderIds.length > 0 || webhookEventIds.length > 0)) {
        const db = mongoConn.db;
        const ops: Promise<any>[] = [];

        if (wcOrderIds.length > 0) {
          ops.push(
            db.collection('orders').deleteMany({
              $or: [
                { wcOrderId: { $in: wcOrderIds } },
                { invoiceNumber: { $in: invoices } },
                { id: { $in: orderIds } },
              ],
            }),
            db.collection('waybills').deleteMany({
              $or: [
                { wcOrderId: { $in: wcOrderIds } },
                { orderId: { $in: orderIds } },
                ...(extraTrackings.length > 0 ? [{ trackingNumber: { $in: extraTrackings } }] : []),
              ],
            }),
            db.collection('sms_notifications').deleteMany({
              wcOrderId: { $in: wcOrderIds },
            })
          );
        }

        const eventFilters: Record<string, any>[] = [];
        if (wcOrderIds.length > 0) {
          eventFilters.push({ invoiceNumber: { $in: invoices } }, { orderId: { $in: orderIds } });
        }
        if (webhookEventIds.length > 0) {
          eventFilters.push({ id: { $in: webhookEventIds } });
        }
        if (eventFilters.length > 0) {
          ops.push(db.collection('webhook_events').deleteMany({ $or: eventFilters }));
        }

        const logFilters: Record<string, any>[] = [];
        if (wcOrderIds.length > 0) {
          logFilters.push(
            { wcOrderId: { $in: wcOrderIds } },
            { orderId: { $in: wcOrderIds } },
            { orderId: { $in: orderIds } },
            { invoiceNumber: { $in: invoices } }
          );
        }
        if (webhookEventIds.length > 0) {
          logFilters.push({ webhookEventId: { $in: webhookEventIds } });
        }
        if (logFilters.length > 0) {
          ops.push(db.collection('webhook_logs').deleteMany({ $or: logFilters }));
        }

        await Promise.all(ops);
      }

      return NextResponse.json({
        success: true,
        cleaned: wcOrderIds.length + webhookEventIds.length,
      });
    }

    const store = getServerStore();
    return NextResponse.json({ success: true, store });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 400 });
  }
}
