import { NextRequest, NextResponse } from 'next/server';
import {
  getAdminAuthStatus,
  issueAdminSessionToken,
  verifyOrInitializeAdminPasscode,
} from '@/lib/adminAuth';

export const dynamic = 'force-dynamic';

export async function GET() {
  const status = await getAdminAuthStatus();
  return NextResponse.json({
    ok: true,
    ...status,
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const passcode = String(body?.passcode || '');

    const result = await verifyOrInitializeAdminPasscode(passcode);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error || 'Authentication failed.' },
        { status: 401 }
      );
    }

    const session = issueAdminSessionToken(3600);
    return NextResponse.json({
      ok: true,
      initialized: Boolean(result.initialized),
      token: session.token,
      expiresAt: session.expiresAt,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Admin authentication failed.' },
      { status: 500 }
    );
  }
}
