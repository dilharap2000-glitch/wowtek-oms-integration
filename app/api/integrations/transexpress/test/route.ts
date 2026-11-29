import { NextRequest, NextResponse } from 'next/server';
import {
  getTransExpressStatusSnapshot,
  readServerApiConfigFromMongo,
  testTransExpressConnection,
} from '@/lib/transExpress';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const snapshot = await getTransExpressStatusSnapshot();
    return NextResponse.json({
      ok: true,
      snapshot,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Failed to read Trans Express status' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const rawOverride = body?.apiConfig && typeof body.apiConfig === 'object' ? body.apiConfig : null;
    let mergedOverride: Record<string, any> | null = null;
    if (rawOverride) {
      const stored = (await readServerApiConfigFromMongo()) || {};
      mergedOverride = { ...stored };
      for (const [k, v] of Object.entries(rawOverride)) {
        if ((k === 'transExpressApiKey' || k === 'transExpressPassword') && !String(v || '').trim()) {
          continue;
        }
        if (v !== undefined) {
          mergedOverride[k] = v;
        }
      }
    }
    const result = await testTransExpressConnection(mergedOverride);
    return NextResponse.json(result, {
      status: 200, // Return JSON payload cleanly so UI displays exact upstream HTTP 401/403 status & details
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        ok: false,
        httpStatus: 500,
        message: err?.message || 'Trans Express test connection failed',
        details: '',
      },
      { status: 500 }
    );
  }
}
