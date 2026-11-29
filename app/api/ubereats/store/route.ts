import { NextRequest, NextResponse } from 'next/server';
import {
  activateUberStoreIntegration,
  getUberStoreIntegrationDetails,
  getUberStoreStatus,
  removeUberStoreIntegration,
  resolveUberConfigurationAsync,
  setUberStoreStatus,
  updateUberStoreIntegration,
  updateUberStorePrepTime,
} from '@/lib/uberClient';
import { connectToMongoDB } from '@/lib/mongodb';

export const maxDuration = 30;
export const dynamic = 'force-dynamic';

const DEFAULT_STORE_ID = 'ba8761b9-5679-4bcd-845d-8b0baacf9e5d';

async function resolveStoreId(explicit?: unknown): Promise<string> {
  const fromParam = typeof explicit === 'string' ? explicit.trim() : '';
  if (fromParam) return fromParam;
  const cfg = await resolveUberConfigurationAsync();
  return (cfg.storeId || DEFAULT_STORE_ID).trim();
}

export async function GET(req: NextRequest) {
  try {
    const storeId = await resolveStoreId(req.nextUrl.searchParams.get('storeId'));
    const action = (req.nextUrl.searchParams.get('action') || 'status').trim().toLowerCase();
    const envParam = req.nextUrl.searchParams.get('environment');
    const isSandbox =
      envParam === 'sandbox' ? true : envParam === 'production' ? false : undefined;

    if (action === 'integration' || action === 'pos_data' || action === 'get_integration') {
      const res = await getUberStoreIntegrationDetails(storeId, { isSandbox });
      return NextResponse.json(
        {
          ok: res.ok,
          status: res.status,
          storeId,
          environment: res.env,
          endpoint: res.url,
          data: res.data,
          error: res.error,
          uberResponse: res.uberResponse,
        },
        { status: res.ok ? 200 : res.status >= 400 && res.status < 600 ? res.status : 502 }
      );
    }

    const res = await getUberStoreStatus(storeId, { isSandbox });
    return NextResponse.json(
      {
        ok: res.ok,
        status: res.status,
        storeId,
        environment: res.env,
        endpoint: res.url,
        data: res.data,
        error: res.error,
        uberResponse: res.uberResponse,
      },
      { status: res.ok ? 200 : res.status >= 400 && res.status < 600 ? res.status : 502 }
    );
  } catch (err: unknown) {
    console.error('[GET /api/ubereats/store Error]:', err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || '').trim().toLowerCase();
    const storeId = await resolveStoreId(body?.storeId || body?.store_id);
    const isSandbox =
      typeof body?.isSandbox === 'boolean'
        ? body.isSandbox
        : body?.environment === 'sandbox'
        ? true
        : body?.environment === 'production'
        ? false
        : undefined;

    let res;
    if (action === 'get_status' || action === 'store_status') {
      res = await getUberStoreStatus(storeId, { isSandbox });
    } else if (action === 'set_status' || action === 'set_store_online' || action === 'set_store_paused') {
      const targetStatus =
        action === 'set_store_paused' ||
        String(body?.status || '').trim().toUpperCase() === 'PAUSED'
          ? 'PAUSED'
          : 'ONLINE';
      res = await setUberStoreStatus(storeId, targetStatus, {
        pausedUntil: typeof body?.paused_until === 'string' ? body.paused_until : undefined,
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
        isSandbox,
      });
    } else if (action === 'update_prep_time' || action === 'prep_time') {
      const prepMinutes = Number(body?.default_prep_time ?? body?.defaultPrepTime ?? 15);
      res = await updateUberStorePrepTime(storeId, prepMinutes, { isSandbox });
    } else if (action === 'get_integration' || action === 'get_pos_data') {
      res = await getUberStoreIntegrationDetails(storeId, { isSandbox });
    } else if (action === 'activate_integration') {
      res = await activateUberStoreIntegration(
        storeId,
        {
          is_order_manager: body?.is_order_manager ?? true,
          pos_integration_enabled: body?.pos_integration_enabled ?? true,
          integrator_store_id: body?.integrator_store_id || 'WOWTEK-CENTRAL-HUB',
          integrator_brand_id: body?.integrator_brand_id || 'WOWTEK-OMS',
          merchant_store_id: body?.merchant_store_id,
          store_configuration_data: body?.store_configuration_data,
        },
        { isSandbox }
      );
    } else if (action === 'update_integration') {
      res = await updateUberStoreIntegration(
        storeId,
        {
          is_order_manager: body?.is_order_manager ?? true,
          pos_integration_enabled: body?.pos_integration_enabled ?? true,
          integrator_store_id: body?.integrator_store_id || 'WOWTEK-CENTRAL-HUB',
          integrator_brand_id: body?.integrator_brand_id || 'WOWTEK-OMS',
          merchant_store_id: body?.merchant_store_id,
          store_configuration_data: body?.store_configuration_data,
        },
        { isSandbox }
      );
    } else if (action === 'remove_integration' || action === 'delete_integration') {
      res = await removeUberStoreIntegration(storeId, { isSandbox });
    } else {
      return NextResponse.json(
        {
          ok: false,
          error: `Unsupported store action "${action}". Supported: get_status, set_status, update_prep_time, get_integration, activate_integration, update_integration, remove_integration.`,
        },
        { status: 400 }
      );
    }

    if (res.ok && ['activate_integration', 'update_integration', 'remove_integration', 'delete_integration', 'set_status', 'set_store_online', 'set_store_paused', 'update_prep_time'].includes(action)) {
      try {
        const mongoConn = await connectToMongoDB();
        if (mongoConn) {
          const now = new Date().toISOString();
          await mongoConn.db.collection('app_settings').updateOne(
            { key: 'uber_store_state', storeId },
            {
              $set: {
                key: 'uber_store_state',
                storeId,
                lastAction: action,
                environment: res.env,
                ...(action.includes('remove') || action.includes('delete')
                  ? { integrationActive: false }
                  : action.includes('activate') || action.includes('update_integration')
                  ? { integrationActive: true }
                  : {}),
                ...(action.includes('status')
                  ? {
                      storeStatus:
                        action === 'set_store_paused' ||
                        String(body?.status || '').toUpperCase() === 'PAUSED'
                          ? 'PAUSED'
                          : 'ONLINE',
                    }
                  : {}),
                ...(action.includes('prep_time')
                  ? { defaultPrepTime: Number(body?.default_prep_time ?? body?.defaultPrepTime ?? 15) }
                  : {}),
                updatedAt: now,
              },
            },
            { upsert: true }
          );
        }
      } catch {
        // Non-blocking audit persistence
      }
    }

    return NextResponse.json(
      {
        ok: res.ok,
        status: res.status,
        action,
        storeId,
        environment: res.env,
        endpoint: res.url,
        data: res.data,
        error: res.error,
        uberResponse: res.uberResponse,
      },
      { status: res.ok ? 200 : res.status >= 400 && res.status < 600 ? res.status : 502 }
    );
  } catch (err: unknown) {
    console.error('[POST /api/ubereats/store Error]:', err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}
