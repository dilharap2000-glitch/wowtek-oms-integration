import { NextRequest, NextResponse } from 'next/server';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { resolveWooRestCredentials, testWooRestConnection } from '@/lib/wooPaymentSync';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const stored = (await readServerApiConfigFromMongo()) || {};
    const creds = resolveWooRestCredentials(stored);
    const probeParam = req.nextUrl.searchParams.get('probe');
    const orderIdParam = req.nextUrl.searchParams.get('orderId') || undefined;
    const envVarsPresent = {
      WC_URL: Boolean(process.env.WC_URL?.trim()),
      WC_CONSUMER_KEY: Boolean(process.env.WC_CONSUMER_KEY?.trim()),
      WC_CONSUMER_SECRET: Boolean(process.env.WC_CONSUMER_SECRET?.trim()),
    };

    if (probeParam === '1' || probeParam === 'true' || orderIdParam) {
      const devOverrideUrl =
        process.env.NODE_ENV !== 'production'
          ? req.headers.get('x-wowtek-test-woo-url') || undefined
          : undefined;
      const probeResult = await testWooRestConnection(stored, devOverrideUrl, orderIdParam);
      return NextResponse.json({
        ...probeResult,
        envVarsPresent,
        readOnly: true,
        courierBooked: false,
      });
    }

    return NextResponse.json({
      ok: true,
      configured: creds.configured,
      source: creds.source,
      missingEnvVars: creds.missingEnvVars,
      storeUrl: creds.wcUrl || '',
      envVarsPresent,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Failed to read WooCommerce integration status' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const rawOverride =
      body?.apiConfig && typeof body.apiConfig === 'object' ? body.apiConfig : null;
    const orderId =
      body?.orderId !== undefined
        ? body.orderId
        : body?.wcOrderId !== undefined
        ? body.wcOrderId
        : undefined;
    const stored = (await readServerApiConfigFromMongo()) || {};
    let mergedOverride: Record<string, any> = { ...stored };

    if (rawOverride) {
      for (const [k, v] of Object.entries(rawOverride)) {
        if (
          (k === 'woocommerceConsumerKey' ||
            k === 'woocommerceConsumerSecret' ||
            k === 'woocommerceWebhookSecret') &&
          !String(v || '').trim()
        ) {
          continue;
        }
        if (v !== undefined) {
          mergedOverride[k] = v;
        }
      }
    }

    const devOverrideUrl =
      process.env.NODE_ENV !== 'production'
        ? req.headers.get('x-wowtek-test-woo-url') || undefined
        : undefined;

    const result = await testWooRestConnection(mergedOverride, devOverrideUrl, orderId);
    return NextResponse.json(
      {
        ...result,
        envVarsPresent: {
          WC_URL: Boolean(process.env.WC_URL?.trim()),
          WC_CONSUMER_KEY: Boolean(process.env.WC_CONSUMER_KEY?.trim()),
          WC_CONSUMER_SECRET: Boolean(process.env.WC_CONSUMER_SECRET?.trim()),
        },
        readOnly: true,
        courierBooked: false,
      },
      { status: 200 }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        ok: false,
        configured: false,
        httpStatus: 500,
        message: err?.message || 'WooCommerce REST connection test failed.',
      },
      { status: 500 }
    );
  }
}
