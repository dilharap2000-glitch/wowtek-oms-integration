import crypto from 'crypto';
import { NextRequest } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';

const g = globalThis as unknown as {
  _wowtekEphemeralAdminSecret?: string;
  _wowtekMemoryAdminHash?: { salt: string; hash: string } | null;
};

function getSigningSecret(): string {
  const envSecret = (process.env.ADMIN_SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) return envSecret;
  if (!g._wowtekEphemeralAdminSecret) {
    g._wowtekEphemeralAdminSecret = crypto.randomBytes(32).toString('hex');
  }
  return g._wowtekEphemeralAdminSecret;
}

function hashPasscode(passcode: string, salt: string): string {
  return crypto.scryptSync(passcode, salt, 64).toString('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function getAdminAuthStatus(): Promise<{
  configured: boolean;
  source: 'env' | 'mongo' | 'unconfigured';
}> {
  const envPass = (process.env.ADMIN_PASSCODE || '').trim();
  if (envPass.length >= 4) {
    return { configured: true, source: 'env' };
  }

  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      const doc = await mongoConn.db.collection('settings').findOne({ id: 'admin_security' });
      if (doc?.passcodeHash && doc?.passcodeSalt) {
        return { configured: true, source: 'mongo' };
      }
    }
  } catch {
    // Ignore DB lookup errors
  }

  if (g._wowtekMemoryAdminHash?.hash && g._wowtekMemoryAdminHash?.salt) {
    return { configured: true, source: 'mongo' };
  }

  return { configured: false, source: 'unconfigured' };
}

export async function verifyOrInitializeAdminPasscode(passcodeRaw: string): Promise<{
  ok: boolean;
  initialized?: boolean;
  error?: string;
}> {
  const passcode = String(passcodeRaw || '').trim();
  if (passcode.length < 4) {
    return { ok: false, error: 'Admin passcode must be at least 4 characters.' };
  }

  const envPass = (process.env.ADMIN_PASSCODE || '').trim();
  if (envPass.length >= 4) {
    if (safeEqualStrings(passcode, envPass)) {
      return { ok: true };
    }
    return { ok: false, error: 'Invalid administrator passcode.' };
  }

  const mongoConn = await connectToMongoDB().catch(() => null);
  let storedSalt = '';
  let storedHash = '';

  if (mongoConn) {
    const doc = await mongoConn.db
      .collection('settings')
      .findOne({ id: 'admin_security' })
      .catch(() => null);
    if (doc?.passcodeHash && doc?.passcodeSalt) {
      storedHash = String(doc.passcodeHash);
      storedSalt = String(doc.passcodeSalt);
    }
  } else if (g._wowtekMemoryAdminHash) {
    storedHash = g._wowtekMemoryAdminHash.hash;
    storedSalt = g._wowtekMemoryAdminHash.salt;
  }

  if (storedHash && storedSalt) {
    const candidateHash = hashPasscode(passcode, storedSalt);
    if (safeEqualStrings(candidateHash, storedHash)) {
      return { ok: true };
    }
    return { ok: false, error: 'Invalid administrator passcode.' };
  }

  // First-run setup: hash and persist the initial admin passcode cleanly
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasscode(passcode, salt);
  g._wowtekMemoryAdminHash = { salt, hash };

  if (mongoConn) {
    await mongoConn.db.collection('settings').updateOne(
      { id: 'admin_security' },
      {
        $set: {
          id: 'admin_security',
          passcodeSalt: salt,
          passcodeHash: hash,
          updatedAt: new Date().toISOString(),
        },
      },
      { upsert: true }
    );
  }

  return { ok: true, initialized: true };
}

export function issueAdminSessionToken(ttlSeconds = 3600): {
  token: string;
  expiresAt: string;
} {
  const expMs = Date.now() + ttlSeconds * 1000;
  const payload = Buffer.from(
    JSON.stringify({
      role: 'admin',
      exp: expMs,
      nonce: crypto.randomBytes(8).toString('hex'),
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');
  return {
    token: `${payload}.${sig}`,
    expiresAt: new Date(expMs).toISOString(),
  };
}

export function verifyAdminBearerToken(req: NextRequest | Request): {
  authorized: boolean;
  error?: string;
} {
  const authHeader = req.headers.get('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { authorized: false, error: 'Administrator authorization token required.' };
  }

  const rawToken = match[1].trim();
  const parts = rawToken.split('.');
  if (parts.length !== 2) {
    return { authorized: false, error: 'Malformed administrator token.' };
  }

  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payloadB64)
    .digest('base64url');

  if (!safeEqualStrings(sigB64, expectedSig)) {
    return { authorized: false, error: 'Invalid administrator authorization token.' };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (decoded?.role !== 'admin' || typeof decoded?.exp !== 'number' || decoded.exp < Date.now()) {
      return { authorized: false, error: 'Administrator session expired. Please verify again.' };
    }
    return { authorized: true };
  } catch {
    return { authorized: false, error: 'Invalid administrator token payload.' };
  }
}

export async function resetAdminPasscode(): Promise<void> {
  g._wowtekMemoryAdminHash = null;
  const mongoConn = await connectToMongoDB().catch(() => null);
  if (mongoConn) {
    await mongoConn.db
      .collection('settings')
      .deleteOne({ id: 'admin_security' })
      .catch(() => {});
  }
}
