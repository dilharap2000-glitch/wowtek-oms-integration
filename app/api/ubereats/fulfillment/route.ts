import { NextRequest, NextResponse } from 'next/server';
import {
  processUberDeliveryPartnerCount,
  processUberFulfillmentResolution,
  processUberOrderReadyTime,
  syncUberOrderDetailsToDb,
} from '@/lib/uberOrderActionService';
import type { UberFulfillmentIssueInput } from '@/lib/uberClient';

export const maxDuration = 30;
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || '').trim().toLowerCase();
    const orderId = String(body?.orderId || body?.order_id || '').trim();
    const isSandbox =
      typeof body?.isSandbox === 'boolean'
        ? body.isSandbox
        : body?.environment === 'sandbox'
        ? true
        : body?.environment === 'production'
        ? false
        : undefined;

    if (!orderId) {
      return NextResponse.json(
        { ok: false, error: 'orderId is required.' },
        { status: 400 }
      );
    }

    if (action === 'get_order' || action === 'refresh_order' || action === 'sync_order') {
      const res = await syncUberOrderDetailsToDb({ orderId, isSandbox });
      return NextResponse.json(res.body, { status: res.httpStatus });
    }

    if (action === 'update_dmc' || action === 'delivery_partner_count') {
      const count = Number(body?.delivery_partner_count ?? body?.deliveryPartnerCount ?? body?.count);
      if (!Number.isFinite(count) || count < 1 || count > 5) {
        return NextResponse.json(
          { ok: false, error: 'delivery_partner_count must be an integer between 1 and 5.' },
          { status: 400 }
        );
      }
      const res = await processUberDeliveryPartnerCount({
        orderId,
        deliveryPartnerCount: count,
        isSandbox,
      });
      return NextResponse.json(res.body, { status: res.httpStatus });
    }

    if (action === 'update_ready_time' || action === 'ready_time') {
      const readyForPickupTime =
        typeof body?.ready_for_pickup_time === 'string'
          ? body.ready_for_pickup_time
          : typeof body?.readyForPickupTime === 'string'
          ? body.readyForPickupTime
          : undefined;
      const addMinutes =
        body?.addMinutes !== undefined ? Number(body.addMinutes) : undefined;
      const res = await processUberOrderReadyTime({
        orderId,
        readyForPickupTime,
        addMinutes,
        isSandbox,
      });
      return NextResponse.json(res.body, { status: res.httpStatus });
    }

    if (
      action === 'resolve_fulfillment_issues' ||
      action === 'resolve_fulfillment' ||
      action === 'fulfillment'
    ) {
      const rawIssues = Array.isArray(body?.fulfillment_issues)
        ? body.fulfillment_issues
        : Array.isArray(body?.fulfillmentIssues)
        ? body.fulfillmentIssues
        : [];

      if (rawIssues.length === 0) {
        return NextResponse.json(
          { ok: false, error: 'fulfillment_issues array with at least one issue is required.' },
          { status: 400 }
        );
      }

      const normalizedIssues: UberFulfillmentIssueInput[] = rawIssues.map((issue: any) => {
        const issueType =
          String(issue?.fulfillment_issue_type || 'OUT_OF_ITEM').toUpperCase() ===
          'PARTIAL_AVAILABILITY'
            ? 'PARTIAL_AVAILABILITY'
            : 'OUT_OF_ITEM';

        const rawActionType = String(issue?.fulfillment_action_type || 'REMOVE_ITEM').toUpperCase();
        const actionType: UberFulfillmentIssueInput['fulfillment_action_type'] =
          rawActionType === 'REPLACE_FOR_ME' ||
          rawActionType === 'SUBSTITUTE_ME' ||
          rawActionType === 'ADJUST_ITEM'
            ? rawActionType
            : 'REMOVE_ITEM';

        const rootId = String(
          issue?.root_item?.id || issue?.uberItemId || issue?.itemId || issue?.id || ''
        ).trim();
        const instanceId = String(
          issue?.root_item?.instance_id || issue?.uberInstanceId || issue?.instance_id || ''
        ).trim();
        const rootTitle = String(issue?.root_item?.title || issue?.name || '').trim();

        const entry: UberFulfillmentIssueInput = {
          fulfillment_issue_type: issueType,
          fulfillment_action_type: actionType,
          root_item: {
            id: rootId,
            ...(instanceId ? { instance_id: instanceId } : {}),
            ...(rootTitle ? { title: rootTitle } : {}),
          },
        };

        if (
          (actionType === 'REPLACE_FOR_ME' || actionType === 'SUBSTITUTE_ME') &&
          issue?.item_substitute?.id
        ) {
          entry.item_substitute = {
            id: String(issue.item_substitute.id).trim(),
            ...(issue.item_substitute.title
              ? { title: String(issue.item_substitute.title).trim() }
              : {}),
            ...(issue.item_substitute.quantity !== undefined
              ? { quantity: Number(issue.item_substitute.quantity) || 1 }
              : {}),
            ...(issue.item_substitute.price?.amount !== undefined
              ? {
                  price: {
                    amount: Number(issue.item_substitute.price.amount) || 0,
                    currency_code: String(issue.item_substitute.price.currency_code || 'LKR'),
                  },
                }
              : {}),
          };
        }

        if (
          (issueType === 'PARTIAL_AVAILABILITY' || actionType === 'ADJUST_ITEM') &&
          issue?.item_availability_info?.quantity !== undefined
        ) {
          entry.item_availability_info = {
            quantity: Math.max(0, Math.trunc(Number(issue.item_availability_info.quantity))),
          };
        }

        return entry;
      });

      const missingRootId = normalizedIssues.find((it) => !it.root_item.id);
      if (missingRootId) {
        return NextResponse.json(
          { ok: false, error: 'Each fulfillment issue requires root_item.id.' },
          { status: 400 }
        );
      }

      const res = await processUberFulfillmentResolution({
        orderId,
        fulfillmentIssues: normalizedIssues,
        isSandbox,
      });
      return NextResponse.json(res.body, { status: res.httpStatus });
    }

    return NextResponse.json(
      {
        ok: false,
        error: `Unsupported fulfillment action "${action}". Supported: get_order, resolve_fulfillment_issues, update_dmc, update_ready_time.`,
      },
      { status: 400 }
    );
  } catch (err: unknown) {
    console.error('[/api/ubereats/fulfillment Error]:', err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}
