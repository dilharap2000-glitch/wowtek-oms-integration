import { connectToMongoDB } from '@/lib/mongodb';
import { ApiIntegrationConfig } from '@/types';
import { formatSriLankanPhone } from '@/lib/phoneUtils';

export type TransExpressCredentialSource = 'mongo' | 'env' | 'none';
export type TransExpressEnvironment = 'production' | 'sandbox';
export type TransExpressAuthMode = 'bearer_token' | 'login_exchange' | 'unconfigured';

const DEFAULT_PORTAL_UPLOAD_URL = 'https://portal.transexpress.lk/api/orders/upload/single-auto';
const ALLOWED_TRANSEXPRESS_HOSTS = new Set([
  'portal.transexpress.lk',
  'v2.transexpress.lk',
  'docs.transexpress.lk',
  'api.transexpress.lk',
]);

const KNOWN_PLACEHOLDER_TOKENS = new Set([
  'tx_live_e9914bca88172c',
  'your_trans_express_api_key_here',
  'your_api_key_here',
  'changeme',
  'placeholder',
  'test_token',
]);

interface CachedLoginToken {
  token: string;
  cacheKey: string;
  expiresAtMs: number;
}

const g = globalThis as unknown as {
  _wowtekTransExpressTokenCache?: CachedLoginToken | null;
};

export function isUsableTransExpressValue(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'null' ||
    lower === 'undefined' ||
    lower === 'none' ||
    lower === 'n/a' ||
    KNOWN_PLACEHOLDER_TOKENS.has(lower)
  ) {
    return false;
  }
  return true;
}

export function cleanBearerToken(raw: unknown): string {
  if (!isUsableTransExpressValue(raw)) return '';
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^Bearer\s+/i, '')
    .replace(/[\r\n]+/g, '')
    .trim();
}

export function maskSecretPreview(secret: string): string {
  if (!secret) return '';
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function clearTransExpressTokenCache(): void {
  g._wowtekTransExpressTokenCache = null;
}

export function validateTransExpressUrl(rawUrl: unknown): string {
  if (!isUsableTransExpressValue(rawUrl)) return DEFAULT_PORTAL_UPLOAD_URL;
  let candidate = String(rawUrl).trim();
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    const isDevLocalTest =
      process.env.NODE_ENV !== 'production' && (host === '127.0.0.1' || host === 'localhost');

    if (!ALLOWED_TRANSEXPRESS_HOSTS.has(host) && !host.endsWith('.transexpress.lk') && !isDevLocalTest) {
      console.warn(`[Trans Express] Blocked non-allowlisted URL host: ${host}, falling back to default portal URL`);
      return DEFAULT_PORTAL_UPLOAD_URL;
    }

    if (parsed.protocol !== 'https:' && !isDevLocalTest) {
      parsed.protocol = 'https:';
    }

    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    const isWebFrontendOrLanding =
      !cleanPath ||
      cleanPath === '/' ||
      cleanPath === '/landing' ||
      cleanPath === '/home' ||
      cleanPath === '/login' ||
      cleanPath === '/dashboard' ||
      cleanPath === '/index.php';

    // v2.transexpress.lk serves an SPA HTML page (returns 405 HTML on POST).
    // Always route Trans Express API upload traffic to portal.transexpress.lk/api/orders/upload/single-auto.
    if (host === 'v2.transexpress.lk' || (host.endsWith('.transexpress.lk') && isWebFrontendOrLanding)) {
      return DEFAULT_PORTAL_UPLOAD_URL;
    }

    if (isDevLocalTest && (!cleanPath || cleanPath === '/')) {
      return `${parsed.origin}/api/orders/upload/single-auto`;
    }

    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return DEFAULT_PORTAL_UPLOAD_URL;
  }
}

export interface ResolvedTransExpressCredentials {
  env: TransExpressEnvironment;
  authSourceMode: 'auto' | 'mongo' | 'env';
  credentialSource: TransExpressCredentialSource;
  authMode: TransExpressAuthMode;
  uploadUrl: string;
  apiBaseOrigin: string;
  apiToken: string;
  email: string;
  password: string;
  accountId: string;
  pickupBranch: string;
  defaultCityId: number;
  hasCredentials: boolean;
  conflictWarning?: string;
}

export async function readServerApiConfigFromMongo(): Promise<Partial<ApiIntegrationConfig> | null> {
  try {
    const mongoConn = await connectToMongoDB();
    if (!mongoConn) return null;
    const doc = await mongoConn.db.collection('settings').findOne({ id: 'app_settings' });
    return (doc?.apiConfig || null) as Partial<ApiIntegrationConfig> | null;
  } catch (err: any) {
    console.warn('[Trans Express] Mongo settings read error:', err?.message || err);
    return null;
  }
}

export async function resolveTransExpressCredentials(
  overrideConfig?: Partial<ApiIntegrationConfig> | null
): Promise<ResolvedTransExpressCredentials> {
  const mongoConfig = overrideConfig ?? (await readServerApiConfigFromMongo());

  const envRaw =
    process.env.TRANS_EXPRESS_ENV ||
    mongoConfig?.transExpressEnv ||
    'production';
  const env: TransExpressEnvironment =
    String(envRaw).toLowerCase() === 'sandbox' ? 'sandbox' : 'production';

  const authSourceMode: 'auto' | 'mongo' | 'env' =
    mongoConfig?.transExpressAuthSource === 'mongo' ||
    mongoConfig?.transExpressAuthSource === 'env'
      ? mongoConfig.transExpressAuthSource
      : 'auto';

  const envToken =
    cleanBearerToken(process.env.TRANS_EXPRESS_API_KEY) ||
    cleanBearerToken(process.env.TRANS_EXPRESS_CLIENT_TOKEN) ||
    cleanBearerToken(process.env.TRANS_EXPRESS_TOKEN) ||
    cleanBearerToken(process.env.TRANS_EXPRESS_BEARER_TOKEN);

  const envEmail = isUsableTransExpressValue(process.env.TRANS_EXPRESS_EMAIL || process.env.TRANS_EXPRESS_USERNAME)
    ? String(process.env.TRANS_EXPRESS_EMAIL || process.env.TRANS_EXPRESS_USERNAME).trim()
    : '';
  const envPassword = isUsableTransExpressValue(process.env.TRANS_EXPRESS_PASSWORD)
    ? String(process.env.TRANS_EXPRESS_PASSWORD).trim()
    : '';

  const mongoToken = cleanBearerToken(mongoConfig?.transExpressApiKey);
  const mongoEmail = isUsableTransExpressValue(mongoConfig?.transExpressEmail)
    ? String(mongoConfig?.transExpressEmail).trim()
    : '';
  const mongoPassword = isUsableTransExpressValue(mongoConfig?.transExpressPassword)
    ? String(mongoConfig?.transExpressPassword).trim()
    : '';

  const hasEnvCreds = Boolean(envToken || (envEmail && envPassword));
  const hasMongoCreds = Boolean(mongoToken || (mongoEmail && mongoPassword));

  let credentialSource: TransExpressCredentialSource = 'none';
  let apiToken = '';
  let email = '';
  let password = '';

  if (authSourceMode === 'mongo') {
    if (hasMongoCreds) {
      credentialSource = 'mongo';
      apiToken = mongoToken;
      email = mongoEmail;
      password = mongoPassword;
    }
  } else if (authSourceMode === 'env') {
    if (hasEnvCreds) {
      credentialSource = 'env';
      apiToken = envToken;
      email = envEmail;
      password = envPassword;
    }
  } else {
    // Auto: Prefer Integrations UI (MongoDB) when user explicitly configured a real non-placeholder token,
    // otherwise use Vercel Environment Variables so rotating tokens in either UI or Vercel works seamlessly.
    if (hasMongoCreds) {
      credentialSource = 'mongo';
      apiToken = mongoToken;
      email = mongoEmail;
      password = mongoPassword;
    } else if (hasEnvCreds) {
      credentialSource = 'env';
      apiToken = envToken;
      email = envEmail;
      password = envPassword;
    }
  }

  let conflictWarning: string | undefined;
  if (authSourceMode === 'auto' && mongoToken && envToken && mongoToken !== envToken) {
    conflictWarning =
      'Both Integration UI (MongoDB) and Vercel Env contain different Trans Express API tokens. Currently using Integration UI (MongoDB) token.';
  }

  const rawUrl =
    (credentialSource === 'mongo' ? mongoConfig?.transExpressApiUrl : undefined) ||
    process.env.TRANS_EXPRESS_API_URL ||
    mongoConfig?.transExpressApiUrl ||
    DEFAULT_PORTAL_UPLOAD_URL;

  const uploadUrl = validateTransExpressUrl(rawUrl);
  let apiBaseOrigin = 'https://portal.transexpress.lk';
  try {
    apiBaseOrigin = new URL(uploadUrl).origin;
  } catch {
    apiBaseOrigin = 'https://portal.transexpress.lk';
  }

  const authMode: TransExpressAuthMode = apiToken
    ? 'bearer_token'
    : email && password
    ? 'login_exchange'
    : 'unconfigured';

  const accountId = isUsableTransExpressValue(mongoConfig?.transExpressAccountId)
    ? String(mongoConfig?.transExpressAccountId).trim()
    : (process.env.TRANS_EXPRESS_ACCOUNT_ID || '').trim();

  const pickupBranch = isUsableTransExpressValue(mongoConfig?.transExpressPickupBranch)
    ? String(mongoConfig?.transExpressPickupBranch).trim()
    : 'Colombo Main Sorting Facility (Borella)';

  const defaultCityId = Number(
    mongoConfig?.transExpressDefaultCityId || process.env.TRANS_EXPRESS_DEFAULT_CITY_ID || 864
  );

  return {
    env,
    authSourceMode,
    credentialSource,
    authMode,
    uploadUrl,
    apiBaseOrigin,
    apiToken,
    email,
    password,
    accountId,
    pickupBranch,
    defaultCityId: Number.isFinite(defaultCityId) && defaultCityId > 0 ? defaultCityId : 864,
    hasCredentials: authMode !== 'unconfigured',
    conflictWarning,
  };
}

export async function getTransExpressStatusSnapshot() {
  const resolved = await resolveTransExpressCredentials();
  return {
    env: resolved.env,
    authSourceMode: resolved.authSourceMode,
    credentialSource: resolved.credentialSource,
    authMode: resolved.authMode,
    uploadUrl: resolved.uploadUrl,
    tokenConfigured: Boolean(resolved.apiToken),
    tokenPreview: resolved.apiToken ? maskSecretPreview(resolved.apiToken) : '',
    loginConfigured: Boolean(resolved.email && resolved.password),
    email: resolved.email || '',
    accountId: resolved.accountId,
    pickupBranch: resolved.pickupBranch,
    defaultCityId: resolved.defaultCityId,
    hasCredentials: resolved.hasCredentials,
    conflictWarning: resolved.conflictWarning,
  };
}

async function loginAndGetBearerToken(
  creds: ResolvedTransExpressCredentials,
  forceRefresh = false
): Promise<{ token: string; error?: string }> {
  if (!creds.email || !creds.password) {
    return { token: '', error: 'Trans Express login email/password not configured.' };
  }

  const cacheKey = `${creds.apiBaseOrigin}:${creds.email}`;
  if (
    !forceRefresh &&
    g._wowtekTransExpressTokenCache &&
    g._wowtekTransExpressTokenCache.cacheKey === cacheKey &&
    g._wowtekTransExpressTokenCache.expiresAtMs > Date.now() + 30_000
  ) {
    return { token: g._wowtekTransExpressTokenCache.token };
  }

  const loginCandidates = [
    `${creds.apiBaseOrigin}/api/login`,
    `${creds.apiBaseOrigin}/api/auth/login`,
    `${creds.apiBaseOrigin}/api/v1/login`,
  ];

  let lastErr = 'Unable to authenticate with Trans Express login endpoint.';
  for (const loginUrl of loginCandidates) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(loginUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ email: creds.email, password: creds.password }),
        signal: controller.signal,
      });
      clearTimeout(t);

      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }

      const token = cleanBearerToken(
        parsed?.token ||
          parsed?.access_token ||
          parsed?.data?.token ||
          parsed?.data?.access_token
      );

      if (res.ok && token) {
        g._wowtekTransExpressTokenCache = {
          token,
          cacheKey,
          expiresAtMs: Date.now() + 45 * 60 * 1000,
        };
        return { token };
      }

      if (res.status !== 404) {
        lastErr = parsed?.message || parsed?.error || `HTTP ${res.status}`;
      }
    } catch (err: any) {
      lastErr = err?.message || 'Login network failure';
    }
  }

  return { token: '', error: lastErr };
}

// ---------------------------------------------------------------------------
// Sri Lanka 25-District & City Mapping for Trans Express Routing
// ---------------------------------------------------------------------------
interface SriLankaGeoEntry {
  district: string;
  cityId: number;
  keywords: string[];
}

const SRI_LANKA_GEO_ENTRIES: SriLankaGeoEntry[] = [
  {
    district: 'Colombo',
    cityId: 864,
    keywords: [
      'colombo', 'bambalapitiya', 'kollupitiya', 'wellawatte', 'dehiwala', 'mount lavinia',
      'nugegoda', 'maharagama', 'kotte', 'rajagiriya', 'battaramulla', 'malabe', 'kaduwela',
      'homagama', 'moratuwa', 'mulleriyawa', 'angoda', 'kotikawatta', 'borella', 'pettah',
      'thalawathugoda', 'pannipitiya', 'piliyandala', 'kesbewa', 'boralesgamuwa', 'nawala',
      'kolonnawa', 'cinnamon gardens', 'kirulapone', 'havelock',
    ],
  },
  {
    district: 'Gampaha',
    cityId: 258,
    keywords: [
      'gampaha', 'negombo', 'kelaniya', 'wattala', 'kadawatha', 'ja-ela', 'ja ela',
      'kiribathgoda', 'ragama', 'kandana', 'minuwangoda', 'veyangoda', 'nittambuwa',
      'mirigama', 'divulapitiya', 'katunayake', 'seeduwa', 'ganemulla',
    ],
  },
  {
    district: 'Kalutara',
    cityId: 616,
    keywords: [
      'kalutara', 'panadura', 'horana', 'beruwala', 'aluthgama', 'wadduwa',
      'bandaragama', 'matugama', 'ingiriya', 'dharga town',
    ],
  },
  {
    district: 'Kandy',
    cityId: 942,
    keywords: ['kandy', 'peradeniya', 'katugastota', 'gampola', 'nawalapitiya', 'kundasale', 'digana', 'pilimatalawa', 'kadugannawa'],
  },
  { district: 'Matale', cityId: 945, keywords: ['matale', 'dambulla', 'sigiriya', 'galewela', 'ukuwela'] },
  { district: 'Nuwara Eliya', cityId: 1048, keywords: ['nuwara eliya', 'nuwaraeliya', 'hatton', 'talawakelle', 'ragala'] },
  { district: 'Galle', cityId: 517, keywords: ['galle', 'hikkaduwa', 'ambalangoda', 'unawatuna', 'elpitiya', 'karapitiya', 'ahangama', 'bentota'] },
  { district: 'Matara', cityId: 741, keywords: ['matara', 'weligama', 'akuressa', 'dikwella', 'hakmana', 'kamburupitiya'] },
  { district: 'Hambantota', cityId: 535, keywords: ['hambantota', 'tangalle', 'tissamaharama', 'ambalantota', 'beliatta'] },
  { district: 'Jaffna', cityId: 295, keywords: ['jaffna', 'nallur', 'chavakachcheri', 'point pedro', 'chankanai'] },
  { district: 'Kilinochchi', cityId: 1568, keywords: ['kilinochchi', 'paranthan', 'pallai'] },
  { district: 'Mannar', cityId: 1013, keywords: ['mannar', 'pesalai', 'nanattan'] },
  { district: 'Vavuniya', cityId: 425, keywords: ['vavuniya', 'omanthai'] },
  { district: 'Mullaitivu', cityId: 2554, keywords: ['mullaitivu', 'puthukkudiyiruppu'] },
  { district: 'Batticaloa', cityId: 126, keywords: ['batticaloa', 'kattankudy', 'eravur', 'valachchenai', 'kalkudah'] },
  { district: 'Ampara', cityId: 1049, keywords: ['ampara', 'kalmunai', 'akkaraipattu', 'sainthamaruthu', 'uhana'] },
  { district: 'Trincomalee', cityId: 422, keywords: ['trincomalee', 'kinniya', 'kantale', 'muttur'] },
  { district: 'Kurunegala', cityId: 939, keywords: ['kurunegala', 'kuliyapitiya', 'narammala', 'pannala', 'wariyapola', 'polgahawela', 'nikaweratiya', 'mawatagama'] },
  { district: 'Puttalam', cityId: 364, keywords: ['puttalam', 'chilaw', 'wennappuwa', 'marawila', 'dankotuwa', 'nattandiya'] },
  { district: 'Anuradhapura', cityId: 3, keywords: ['anuradhapura', 'kekirawa', 'thambuttegama', 'eppawala', 'medawachchiya'] },
  { district: 'Polonnaruwa', cityId: 2067, keywords: ['polonnaruwa', 'kaduruwela', 'hingurakgoda', 'medirigiriya'] },
  { district: 'Badulla', cityId: 1166, keywords: ['badulla', 'bandarawela', 'ella', 'haputale', 'mahiyanganaya', 'welimada'] },
  { district: 'Monaragala', cityId: 1065, keywords: ['monaragala', 'moneragala', 'wellawaya', 'bibile', 'buttala', 'kataragama'] },
  { district: 'Ratnapura', cityId: 839, keywords: ['ratnapura', 'embilipitiya', 'balangoda', 'pelmadulla', 'kuruwita', 'eheliyagoda'] },
  { district: 'Kegalle', cityId: 1051, keywords: ['kegalle', 'mawanella', 'warakapola', 'rambukkana', 'ruwanwella', 'deraniyagala'] },
];

export function resolveSriLankaLocation(params: {
  city?: string;
  state?: string;
  address?: string;
  explicitCityId?: unknown;
  defaultCityId?: number;
}): { district: string; cityId: number } {
  const combined = `${params.city || ''} ${params.state || ''} ${params.address || ''}`
    .toLowerCase()
    .trim();

  let district = 'Colombo';
  let mappedCityId = params.defaultCityId || 864;

  for (const entry of SRI_LANKA_GEO_ENTRIES) {
    if (entry.keywords.some((kw) => combined.includes(kw))) {
      district = entry.district;
      mappedCityId = entry.cityId;
      break;
    }
  }

  const parsedExplicit = Number(params.explicitCityId);
  const cityId = Number.isFinite(parsedExplicit) && parsedExplicit > 0 ? parsedExplicit : mappedCityId;

  return { district, cityId };
}

export function normalizeTransExpressPhone(phone: string): string {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('94') && digits.length === 11) {
    return `0${digits.slice(2)}`;
  }
  if (digits.startsWith('0') && digits.length === 10) {
    return digits;
  }
  if (digits.length === 9) {
    return `0${digits}`;
  }
  return formatSriLankanPhone(phone) || digits;
}

export interface TransExpressBookingInput {
  bookingRef: string;
  orderNo: string;
  customerName: string;
  address: string;
  city: string;
  state?: string;
  phone: string;
  phone2?: string;
  description: string;
  codAmount: number;
  weightKg?: number;
  explicitCityId?: number;
  note?: string;
  overrideConfig?: Partial<ApiIntegrationConfig> | null;
  endpointOverrideUrl?: string;
}

export interface TransExpressBookingResult {
  ok: boolean;
  trackingNumber?: string;
  waybillId?: string;
  district: string;
  cityId: number;
  endpointUsed: string;
  credentialSource: TransExpressCredentialSource;
  httpStatus?: number;
  timedOut?: boolean;
  errorCode?: string;
  errorMessage?: string;
  redactedRequestRef: string;
  responseSummary?: any;
}

export function sanitizeTransExpressResponse(raw: any): any {
  if (!raw || typeof raw !== 'object') return raw;
  const clone = Array.isArray(raw) ? [...raw] : { ...raw };
  for (const key of ['token', 'access_token', 'api_key', 'password', 'secret', 'authorization']) {
    if (key in clone) {
      clone[key] = '[REDACTED]';
    }
  }
  return clone;
}

export async function bookTransExpressWaybill(
  input: TransExpressBookingInput
): Promise<TransExpressBookingResult> {
  const creds = await resolveTransExpressCredentials(input.overrideConfig);
  const geo = resolveSriLankaLocation({
    city: input.city,
    state: input.state,
    address: input.address,
    explicitCityId: input.explicitCityId,
    defaultCityId: creds.defaultCityId,
  });

  const uploadUrl = input.endpointOverrideUrl
    ? validateTransExpressUrl(input.endpointOverrideUrl)
    : creds.uploadUrl;
  const redactedRequestRef = `${input.bookingRef} | ${uploadUrl} | src:${creds.credentialSource}`;

  if (!creds.hasCredentials) {
    return {
      ok: false,
      district: geo.district,
      cityId: geo.cityId,
      endpointUsed: creds.uploadUrl,
      credentialSource: creds.credentialSource,
      errorCode: 'MISSING_CREDENTIALS',
      errorMessage:
        'Trans Express API credentials not configured. Enter a valid Trans Express API token in Integrations UI or set TRANS_EXPRESS_API_KEY.',
      redactedRequestRef,
    };
  }

  let bearerToken = creds.apiToken;
  if (!bearerToken && creds.email && creds.password) {
    const loginRes = await loginAndGetBearerToken(creds, false);
    if (!loginRes.token) {
      return {
        ok: false,
        district: geo.district,
        cityId: geo.cityId,
        endpointUsed: creds.uploadUrl,
        credentialSource: creds.credentialSource,
        httpStatus: 401,
        errorCode: 'LOGIN_FAILED',
        errorMessage: `Trans Express Authentication Failed: ${loginRes.error || 'Unable to obtain Bearer token'}`,
        redactedRequestRef,
      };
    }
    bearerToken = loginRes.token;
  }

  const normalizedPhone = normalizeTransExpressPhone(input.phone);
  const normalizedPhone2 = input.phone2 ? normalizeTransExpressPhone(input.phone2) : '';

  const payload = {
    order_no: String(input.orderNo).slice(0, 60),
    customer_name: String(input.customerName || 'Customer').trim().slice(0, 120),
    address: String(input.address || '').trim().slice(0, 250),
    description: String(input.description || 'WOWTEK Order').trim().slice(0, 250),
    phone_no: normalizedPhone,
    phone_no2: normalizedPhone2,
    cod: Math.max(0, Math.round(Number(input.codAmount) || 0)),
    city_id: geo.cityId,
    weight: Number((input.weightKg && input.weightKg > 0 ? input.weightKg : 1.0).toFixed(2)),
    note: String(input.note || `WOWTEK Ref: ${input.bookingRef}`).trim().slice(0, 250),
  };

  const executePost = async (tokenToUse: string) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${tokenToUse}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await res.text();
      return { res, text };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  try {
    let { res, text } = await executePost(bearerToken);

    // If initial token failed with 401/403 AND login credentials are also configured, refresh token once cleanly
    if ((res.status === 401 || res.status === 403) && creds.email && creds.password) {
      const refreshed = await loginAndGetBearerToken(creds, true);
      if (refreshed.token && refreshed.token !== bearerToken) {
        bearerToken = refreshed.token;
        ({ res, text } = await executePost(bearerToken));
      }
    }

    // In 'auto' mode, if a stale MongoDB token returned 401/403 and a valid env token exists, recover via env token
    if (
      (res.status === 401 || res.status === 403) &&
      creds.authSourceMode === 'auto' &&
      creds.credentialSource === 'mongo'
    ) {
      const envFallbackToken =
        cleanBearerToken(process.env.TRANS_EXPRESS_API_KEY) ||
        cleanBearerToken(process.env.TRANS_EXPRESS_CLIENT_TOKEN) ||
        cleanBearerToken(process.env.TRANS_EXPRESS_TOKEN) ||
        cleanBearerToken(process.env.TRANS_EXPRESS_BEARER_TOKEN);
      if (envFallbackToken && envFallbackToken !== bearerToken) {
        bearerToken = envFallbackToken;
        ({ res, text } = await executePost(bearerToken));
      }
    }

    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { rawBody: text.slice(0, 400) };
    }

    const sanitizedSummary = sanitizeTransExpressResponse(parsed);

    if (res.ok) {
      const resData = parsed?.data || parsed;
      const returnedTracking =
        resData?.order?.waybill_id ||
        resData?.waybill_id ||
        resData?.tracking_number ||
        resData?.tracking_no ||
        resData?.waybill_number ||
        resData?.waybill_no ||
        resData?.barcode ||
        parsed?.order?.waybill_id ||
        parsed?.waybill_id ||
        parsed?.tracking_number ||
        parsed?.tracking_no ||
        parsed?.waybill_number ||
        parsed?.waybill_no;

      if (returnedTracking) {
        const trackingStr = String(returnedTracking).trim();
        const waybillIdStr = String(
          resData?.order?.waybill_id ||
            resData?.waybill_id ||
            resData?.id ||
            parsed?.order?.waybill_id ||
            parsed?.waybill_id ||
            trackingStr
        ).trim();

        return {
          ok: true,
          trackingNumber: trackingStr,
          waybillId: waybillIdStr,
          district: geo.district,
          cityId: geo.cityId,
          endpointUsed: creds.uploadUrl,
          credentialSource: creds.credentialSource,
          httpStatus: res.status,
          redactedRequestRef,
          responseSummary: sanitizedSummary,
        };
      }

      return {
        ok: false,
        district: geo.district,
        cityId: geo.cityId,
        endpointUsed: creds.uploadUrl,
        credentialSource: creds.credentialSource,
        httpStatus: res.status,
        errorCode: 'MISSING_TRACKING_NUMBER',
        errorMessage: `Trans Express HTTP ${res.status}: Response succeeded but no waybill/tracking number was returned.`,
        redactedRequestRef,
        responseSummary: sanitizedSummary,
      };
    }

    const detail =
      parsed?.message ||
      parsed?.error ||
      parsed?.errors ||
      text.slice(0, 240) ||
      `HTTP ${res.status}`;
    const detailStr = typeof detail === 'object' ? JSON.stringify(detail) : String(detail);

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        district: geo.district,
        cityId: geo.cityId,
        endpointUsed: creds.uploadUrl,
        credentialSource: creds.credentialSource,
        httpStatus: res.status,
        errorCode: 'UNAUTHENTICATED_401',
        errorMessage: `Trans Express HTTP ${res.status}: ${detailStr} (source: ${creds.credentialSource}). Verify API token or account login in Integrations Hub.`,
        redactedRequestRef,
        responseSummary: sanitizedSummary,
      };
    }

    return {
      ok: false,
      district: geo.district,
      cityId: geo.cityId,
      endpointUsed: creds.uploadUrl,
      credentialSource: creds.credentialSource,
      httpStatus: res.status,
      errorCode: `HTTP_${res.status}`,
      errorMessage: `Trans Express HTTP ${res.status}: ${detailStr}`,
      redactedRequestRef,
      responseSummary: sanitizedSummary,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
    return {
      ok: false,
      district: geo.district,
      cityId: geo.cityId,
      endpointUsed: creds.uploadUrl,
      credentialSource: creds.credentialSource,
      timedOut: isAbort,
      errorCode: isAbort ? 'TIMEOUT_INDETERMINATE' : 'NETWORK_ERROR',
      errorMessage: isAbort
        ? 'Trans Express API request timed out (10s). Check Trans Express Portal before retrying to avoid duplicate waybills.'
        : `Trans Express Network Error: ${err?.message || 'Connection failed'}`,
      redactedRequestRef,
    };
  }
}

export async function testTransExpressConnection(
  overrideConfig?: Partial<ApiIntegrationConfig> | null
): Promise<{
  ok: boolean;
  httpStatus?: number;
  message: string;
  details: string;
  snapshot: Awaited<ReturnType<typeof getTransExpressStatusSnapshot>>;
}> {
  const creds = await resolveTransExpressCredentials(overrideConfig);
  const snapshot = {
    env: creds.env,
    authSourceMode: creds.authSourceMode,
    credentialSource: creds.credentialSource,
    authMode: creds.authMode,
    uploadUrl: creds.uploadUrl,
    tokenConfigured: Boolean(creds.apiToken),
    tokenPreview: creds.apiToken ? maskSecretPreview(creds.apiToken) : '',
    loginConfigured: Boolean(creds.email && creds.password),
    email: creds.email || '',
    accountId: creds.accountId,
    pickupBranch: creds.pickupBranch,
    defaultCityId: creds.defaultCityId,
    hasCredentials: creds.hasCredentials,
    conflictWarning: creds.conflictWarning,
  };

  if (!creds.hasCredentials) {
    return {
      ok: false,
      httpStatus: 400,
      message: 'Trans Express credentials are missing or still set to a placeholder.',
      details: `Enter a valid API Token from Trans Express Portal (My Profile -> API Key) or set TRANS_EXPRESS_API_KEY. Endpoint: ${creds.uploadUrl}`,
      snapshot,
    };
  }

  let tokenToTest = creds.apiToken;
  if (!tokenToTest && creds.email && creds.password) {
    const loginRes = await loginAndGetBearerToken(creds, true);
    if (!loginRes.token) {
      return {
        ok: false,
        httpStatus: 401,
        message: `Trans Express login failed: ${loginRes.error || 'Unauthenticated'}`,
        details: `Endpoint origin: ${creds.apiBaseOrigin} | Source: ${creds.credentialSource}`,
        snapshot,
      };
    }
    tokenToTest = loginRes.token;
  }

  // Verify real Bearer authentication directly against the upload endpoint with an intentionally empty payload
  // (401/403 = Unauthenticated; 400/422 JSON validation = Bearer accepted without creating any shipment).
  let lastStatus = 0;
  let lastBody = '';
  try {
    const executePing = async (token: string) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        return await fetch(creds.uploadUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    let res = await executePing(tokenToTest);
    if ((res.status === 401 || res.status === 403) && creds.email && creds.password) {
      const refreshed = await loginAndGetBearerToken(creds, true);
      if (refreshed.token && refreshed.token !== tokenToTest) {
        tokenToTest = refreshed.token;
        res = await executePing(tokenToTest);
      }
    }

    lastStatus = res.status;
    const contentType = res.headers.get('content-type') || '';
    lastBody = (await res.text()).slice(0, 240);

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        httpStatus: res.status,
        message: `Trans Express HTTP ${res.status}: Unauthenticated`,
        details: `Token rejected at ${creds.uploadUrl} (source: ${creds.credentialSource}, token: ${maskSecretPreview(tokenToTest)}).`,
        snapshot,
      };
    }

    if (
      contentType.includes('application/json') &&
      (res.status === 400 || res.status === 422 || res.ok)
    ) {
      return {
        ok: true,
        httpStatus: res.status,
        message: `Trans Express Token Accepted (Auth verified · HTTP ${res.status} JSON)`,
        details: `Verified against ${creds.uploadUrl} | Source: ${creds.credentialSource} | No test shipment created.`,
        snapshot,
      };
    }

    return {
      ok: false,
      httpStatus: res.status,
      message: `Unexpected Trans Express response (HTTP ${res.status})`,
      details: `Endpoint ${creds.uploadUrl} returned ${contentType || 'unknown content-type'}: ${lastBody}`,
      snapshot,
    };
  } catch (err: any) {
    lastBody = err?.message || 'Network error';
  }

  return {
    ok: false,
    httpStatus: lastStatus || 502,
    message: `Trans Express connection check returned ${lastStatus || 'network error'}`,
    details: `${lastBody || 'Unable to verify endpoint'} (${creds.uploadUrl})`,
    snapshot,
  };
}
