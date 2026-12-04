import { NextRequest, NextResponse } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';
import { getServerStore, clearServerWebhookEvents } from '@/lib/serverStore';
import { WebhookEvent } from '@/types';

export const dynamic = 'force-dynamic';

const toEpochMs = (val: unknown): number => {
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? 0 : val.getTime();
  if (typeof val === 'string' && val.trim()) {
    const t = Date.parse(val.trim());
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
};

/**
 * GET /api/webhooks/events
 * Returns the latest incoming webhook transaction audit log directly from MongoDB Atlas
 */
export async function GET() {
  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      const [generalEvents, wooEvents] = await Promise.all([
        mongoConn.db
          .collection('webhook_events')
          .find({})
          .sort({ receivedAt: -1, _id: -1 })
          .limit(120)
          .toArray(),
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
      ]);

      const merged = new Map<string, WebhookEvent>();
      for (const doc of [...wooEvents, ...generalEvents]) {
        const { _id, ...rest } = doc;
        const eid = (rest as Partial<WebhookEvent>).id || _id.toString();
        if (!merged.has(eid)) {
          merged.set(eid, {
            ...rest,
            receivedAt:
              rest.receivedAt instanceof Date ? rest.receivedAt.toISOString() : rest.receivedAt,
            id: eid,
          } as WebhookEvent);
        }
      }

      const clean = Array.from(merged.values())
        .sort((a, b) => toEpochMs(b.receivedAt) - toEpochMs(a.receivedAt))
        .slice(0, 150);

      return NextResponse.json({ success: true, count: clean.length, events: clean });
    }
  } catch (err: any) {
    console.warn('[Webhook Events API GET] MongoDB read error:', err.message);
  }

  const store = getServerStore();
  const finalEvents = Array.isArray(store.webhookEvents)
    ? [...store.webhookEvents].sort((a, b) => toEpochMs(b.receivedAt) - toEpochMs(a.receivedAt))
    : [];
  return NextResponse.json({
    success: true,
    count: finalEvents.length,
    events: finalEvents,
  });
}

/**
 * DELETE /api/webhooks/events
 * Clears or resets the audit log in MongoDB Atlas
 */
export async function DELETE() {
  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      await mongoConn.db.collection('webhook_events').deleteMany({});
    }
  } catch (err: any) {
    console.warn('[Webhook Events API DELETE] MongoDB delete error:', err.message);
  }

  clearServerWebhookEvents();

  return NextResponse.json({
    success: true,
    message: 'Webhook audit events cleared.',
    events: [],
  });
}
