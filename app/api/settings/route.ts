import { NextRequest, NextResponse } from 'next/server';
import { connectToMongoDB } from '@/lib/mongodb';
import { DEFAULT_PLATFORMS, DEFAULT_GATEWAYS } from '@/lib/db';
import {
  clearUberAccessTokenCache,
  getUberCredentialState,
  isUsableUberValue,
} from '@/lib/uberToken';
import {
  cleanBearerToken,
  clearTransExpressTokenCache,
  getTransExpressStatusSnapshot,
  isUsableTransExpressValue,
  validateTransExpressUrl,
} from '@/lib/transExpress';
import {
  DEFAULT_COURIER_SHIPPING_METHOD_IDS,
  DEFAULT_PICKUP_SHIPPING_METHOD_IDS,
  parseConfiguredMethodIdList,
} from '@/lib/deliveryClassifier';
import {
  KNOWN_PLACEHOLDER_WC_KEYS,
  KNOWN_PLACEHOLDER_WC_SECRETS,
  KNOWN_PLACEHOLDER_WC_URLS,
} from '@/lib/wooPaymentSync';

export const dynamic = 'force-dynamic';

function isValidSecretValue(val: unknown): val is string {
  return typeof val === 'string' && isUsableUberValue(val);
}

function cleanClientId(val: unknown): string {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  return isUsableUberValue(trimmed) ? trimmed : '';
}

function redactApiConfigForClient(apiConfig: Record<string, any> | null | undefined) {
  if (!apiConfig || typeof apiConfig !== 'object') return null;
  const hasSecret =
    isValidSecretValue(apiConfig.uberEatsClientSecret) ||
    isValidSecretValue(apiConfig.oauthClientSecret) ||
    isValidSecretValue(apiConfig.clientSecret);
  const hasWebhookSecret =
    isValidSecretValue(apiConfig.uberEatsWebhookSecret) ||
    isValidSecretValue(apiConfig.uberWebhookSecret) ||
    isValidSecretValue(apiConfig.webhookSigningKey) ||
    isValidSecretValue(apiConfig.webhookSecret);

  const hasTransExpressApiKey = Boolean(cleanBearerToken(apiConfig.transExpressApiKey));
  const hasTransExpressPassword = isUsableTransExpressValue(apiConfig.transExpressPassword);
  const rawSmsKey = typeof apiConfig.smsApiKey === 'string' ? apiConfig.smsApiKey.trim() : '';
  const hasSmsApiKey =
    Boolean(rawSmsKey) &&
    rawSmsKey.toLowerCase() !== 'smslenz_live_token_77192' &&
    rawSmsKey.toLowerCase() !== 'your_smslenz_api_key_here';

  const rawWcUrl = typeof apiConfig.woocommerceUrl === 'string' ? apiConfig.woocommerceUrl.trim() : '';
  const cleanedWcUrl =
    rawWcUrl && !KNOWN_PLACEHOLDER_WC_URLS.has(rawWcUrl.toLowerCase()) ? rawWcUrl : '';
  const rawWcKey =
    typeof apiConfig.woocommerceConsumerKey === 'string'
      ? apiConfig.woocommerceConsumerKey.trim()
      : '';
  const hasWcKey =
    Boolean(rawWcKey) && !KNOWN_PLACEHOLDER_WC_KEYS.has(rawWcKey.toLowerCase());
  const rawWcSecret =
    typeof apiConfig.woocommerceConsumerSecret === 'string'
      ? apiConfig.woocommerceConsumerSecret.trim()
      : '';
  const hasWcSecret =
    Boolean(rawWcSecret) && !KNOWN_PLACEHOLDER_WC_SECRETS.has(rawWcSecret.toLowerCase());
  const rawWcWebhookSecret =
    typeof apiConfig.woocommerceWebhookSecret === 'string'
      ? apiConfig.woocommerceWebhookSecret.trim()
      : '';
  const hasWcWebhookSecret =
    Boolean(rawWcWebhookSecret) &&
    rawWcWebhookSecret.toLowerCase() !== 'whsec_99182a4c90' &&
    rawWcWebhookSecret.toLowerCase() !== 'placeholder';

  const {
    woocommerceConsumerKey: _wc1,
    woocommerceConsumerSecret: _wc2,
    woocommerceWebhookSecret: _wc3,
    uberEatsClientSecret: _s1,
    oauthClientSecret: _s2,
    clientSecret: _s3,
    uberEatsWebhookSecret: _w1,
    uberWebhookSecret: _w2,
    webhookSigningKey: _w3,
    webhookSecret: _w4,
    uberEatsAccessToken: _t1,
    uberAccessToken: _t2,
    transExpressApiKey: _te1,
    transExpressPassword: _te2,
    smsApiKey: _sms1,
    ...safeConfig
  } = apiConfig;

  const cleanedClientId =
    cleanClientId(safeConfig.uberEatsClientId) || cleanClientId(safeConfig.oauthClientId);

  return {
    ...safeConfig,
    woocommerceUrl: cleanedWcUrl,
    woocommerceConsumerKey: '',
    woocommerceConsumerKeyConfigured: hasWcKey || Boolean(process.env.WC_CONSUMER_KEY?.trim()),
    woocommerceConsumerSecret: '',
    woocommerceConsumerSecretConfigured:
      hasWcSecret || Boolean(process.env.WC_CONSUMER_SECRET?.trim()),
    woocommerceWebhookSecret: '',
    woocommerceWebhookSecretConfigured:
      hasWcWebhookSecret || Boolean(process.env.WC_WEBHOOK_SECRET?.trim()),
    wooCourierShippingMethodIds: parseConfiguredMethodIdList(
      safeConfig.wooCourierShippingMethodIds,
      DEFAULT_COURIER_SHIPPING_METHOD_IDS
    ),
    wooPickupShippingMethodIds: parseConfiguredMethodIdList(
      safeConfig.wooPickupShippingMethodIds,
      DEFAULT_PICKUP_SHIPPING_METHOD_IDS
    ),
    uberEatsClientId: cleanedClientId,
    oauthClientId: cleanedClientId,
    uberEatsClientSecret: '',
    uberEatsClientSecretConfigured: hasSecret,
    uberEatsWebhookSecret: '',
    uberEatsWebhookSecretConfigured: hasWebhookSecret,
    uberEnv:
      safeConfig.uberEnv === 'production' || safeConfig.uberEnv === 'sandbox'
        ? safeConfig.uberEnv
        : 'sandbox',
    uberAuthSource:
      safeConfig.uberAuthSource === 'mongo' || safeConfig.uberAuthSource === 'env'
        ? safeConfig.uberAuthSource
        : 'auto',
    transExpressApiKey: '',
    transExpressApiKeyConfigured: hasTransExpressApiKey,
    transExpressPassword: '',
    transExpressPasswordConfigured: hasTransExpressPassword,
    smsApiKey: '',
    smsApiKeyConfigured: hasSmsApiKey || Boolean(process.env.SMSLENZ_API_KEY?.trim()),
    transExpressEnv:
      safeConfig.transExpressEnv === 'sandbox' || safeConfig.transExpressEnv === 'production'
        ? safeConfig.transExpressEnv
        : 'production',
    transExpressAuthSource:
      safeConfig.transExpressAuthSource === 'mongo' || safeConfig.transExpressAuthSource === 'env'
        ? safeConfig.transExpressAuthSource
        : 'auto',
  };
}

export async function GET() {
  try {
    const mongoConn = await connectToMongoDB();
    const [uberStatus, transExpressStatus] = await Promise.all([
      getUberCredentialState().catch(() => null),
      getTransExpressStatusSnapshot().catch(() => null),
    ]);
    if (mongoConn) {
      const settings = await mongoConn.db.collection('settings').findOne({ id: 'app_settings' });
      if (settings) {
        return NextResponse.json({
          success: true,
          platforms: settings.platforms || DEFAULT_PLATFORMS,
          gateways: settings.gateways || DEFAULT_GATEWAYS,
          apiConfig: redactApiConfigForClient(settings.apiConfig),
          uberStatus,
          transExpressStatus,
        });
      }
    }
    return NextResponse.json({
      success: true,
      platforms: DEFAULT_PLATFORMS,
      gateways: DEFAULT_GATEWAYS,
      apiConfig: null,
      uberStatus,
      transExpressStatus,
    });
  } catch (err: any) {
    console.warn('[Settings API GET] MongoDB read error:', err.message);
  }

  return NextResponse.json({
    success: true,
    platforms: DEFAULT_PLATFORMS,
    gateways: DEFAULT_GATEWAYS,
    apiConfig: null,
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { platforms, gateways, apiConfig } = body;
    let safeResponseConfig = apiConfig ? redactApiConfigForClient(apiConfig) : undefined;

    try {
      const mongoConn = await connectToMongoDB();
      if (mongoConn) {
        const updatePayload: any = { updatedAt: new Date().toISOString() };
        if (platforms) updatePayload.platforms = platforms;
        if (gateways) updatePayload.gateways = gateways;

        if (apiConfig && typeof apiConfig === 'object') {
          const existingDoc = await mongoConn.db
            .collection('settings')
            .findOne({ id: 'app_settings' });
          const existingApiConfig = (existingDoc?.apiConfig || {}) as Record<string, any>;

          const {
            woocommerceConsumerKey: incomingWcKey,
            woocommerceConsumerKeyConfigured: _ignoredWcKeyFlag,
            woocommerceConsumerSecret: incomingWcSecret,
            woocommerceConsumerSecretConfigured: _ignoredWcSecretFlag,
            woocommerceWebhookSecret: incomingWcWebhookSecret,
            woocommerceWebhookSecretConfigured: _ignoredWcWebhookFlag,
            uberEatsClientSecret: incomingSecret,
            uberEatsClientSecretConfigured: _ignoredFlag,
            uberEatsWebhookSecret: incomingWebhookSecret,
            uberEatsWebhookSecretConfigured: _ignoredWebhookFlag,
            transExpressApiKey: incomingTeKey,
            transExpressApiKeyConfigured: _ignoredTeFlag,
            transExpressPassword: incomingTePassword,
            transExpressPasswordConfigured: _ignoredTePwdFlag,
            smsApiKey: incomingSmsKey,
            smsApiKeyConfigured: _ignoredSmsFlag,
            ...restIncoming
          } = apiConfig as Record<string, any>;

          const mergedConfig: Record<string, any> = {
            ...existingApiConfig,
            ...restIncoming,
          };

          // WooCommerce URL & credential preservation (never save placeholder constants)
          if (typeof restIncoming.woocommerceUrl === 'string') {
            const trimmedWcUrl = restIncoming.woocommerceUrl.trim().replace(/\/+$/, '');
            if (trimmedWcUrl && !KNOWN_PLACEHOLDER_WC_URLS.has(trimmedWcUrl.toLowerCase())) {
              mergedConfig.woocommerceUrl = trimmedWcUrl;
            } else if (
              typeof existingApiConfig.woocommerceUrl === 'string' &&
              existingApiConfig.woocommerceUrl.trim() &&
              !KNOWN_PLACEHOLDER_WC_URLS.has(existingApiConfig.woocommerceUrl.trim().toLowerCase())
            ) {
              mergedConfig.woocommerceUrl = existingApiConfig.woocommerceUrl.trim();
            } else {
              delete mergedConfig.woocommerceUrl;
            }
          }

          const cleanedWcKey = typeof incomingWcKey === 'string' ? incomingWcKey.trim() : '';
          if (cleanedWcKey && !KNOWN_PLACEHOLDER_WC_KEYS.has(cleanedWcKey.toLowerCase())) {
            mergedConfig.woocommerceConsumerKey = cleanedWcKey;
          } else if (
            typeof existingApiConfig.woocommerceConsumerKey === 'string' &&
            existingApiConfig.woocommerceConsumerKey.trim() &&
            !KNOWN_PLACEHOLDER_WC_KEYS.has(
              existingApiConfig.woocommerceConsumerKey.trim().toLowerCase()
            )
          ) {
            mergedConfig.woocommerceConsumerKey = existingApiConfig.woocommerceConsumerKey.trim();
          } else {
            delete mergedConfig.woocommerceConsumerKey;
          }

          const cleanedWcSecret =
            typeof incomingWcSecret === 'string' ? incomingWcSecret.trim() : '';
          if (cleanedWcSecret && !KNOWN_PLACEHOLDER_WC_SECRETS.has(cleanedWcSecret.toLowerCase())) {
            mergedConfig.woocommerceConsumerSecret = cleanedWcSecret;
          } else if (
            typeof existingApiConfig.woocommerceConsumerSecret === 'string' &&
            existingApiConfig.woocommerceConsumerSecret.trim() &&
            !KNOWN_PLACEHOLDER_WC_SECRETS.has(
              existingApiConfig.woocommerceConsumerSecret.trim().toLowerCase()
            )
          ) {
            mergedConfig.woocommerceConsumerSecret =
              existingApiConfig.woocommerceConsumerSecret.trim();
          } else {
            delete mergedConfig.woocommerceConsumerSecret;
          }

          const cleanedWcWebhookSecret =
            typeof incomingWcWebhookSecret === 'string' ? incomingWcWebhookSecret.trim() : '';
          if (
            cleanedWcWebhookSecret &&
            cleanedWcWebhookSecret.toLowerCase() !== 'whsec_99182a4c90' &&
            cleanedWcWebhookSecret.toLowerCase() !== 'placeholder'
          ) {
            mergedConfig.woocommerceWebhookSecret = cleanedWcWebhookSecret;
          } else if (
            typeof existingApiConfig.woocommerceWebhookSecret === 'string' &&
            existingApiConfig.woocommerceWebhookSecret.trim() &&
            existingApiConfig.woocommerceWebhookSecret.trim().toLowerCase() !== 'whsec_99182a4c90'
          ) {
            mergedConfig.woocommerceWebhookSecret =
              existingApiConfig.woocommerceWebhookSecret.trim();
          } else {
            delete mergedConfig.woocommerceWebhookSecret;
          }

          const rawIncomingClientId =
            restIncoming.uberEatsClientId ?? restIncoming.oauthClientId;
          if (typeof rawIncomingClientId === 'string') {
            const cleaned = cleanClientId(rawIncomingClientId);
            mergedConfig.uberEatsClientId = cleaned;
            mergedConfig.oauthClientId = cleaned;
          } else {
            const existingCleaned =
              cleanClientId(existingApiConfig.uberEatsClientId) ||
              cleanClientId(existingApiConfig.oauthClientId);
            mergedConfig.uberEatsClientId = existingCleaned;
            mergedConfig.oauthClientId = existingCleaned;
          }

          if (typeof restIncoming.uberEatsStoreId === 'string') {
            mergedConfig.uberEatsStoreId = restIncoming.uberEatsStoreId.trim();
          }

          mergedConfig.uberEnv =
            restIncoming.uberEnv === 'production' || restIncoming.uberEnv === 'sandbox'
              ? restIncoming.uberEnv
              : existingApiConfig.uberEnv === 'production'
              ? 'production'
              : 'sandbox';

          mergedConfig.uberAuthSource =
            restIncoming.uberAuthSource === 'mongo' ||
            restIncoming.uberAuthSource === 'env' ||
            restIncoming.uberAuthSource === 'auto'
              ? restIncoming.uberAuthSource
              : existingApiConfig.uberAuthSource || 'auto';

          if (isValidSecretValue(incomingSecret)) {
            mergedConfig.uberEatsClientSecret = incomingSecret.trim();
          } else if (isValidSecretValue(existingApiConfig.uberEatsClientSecret)) {
            mergedConfig.uberEatsClientSecret = existingApiConfig.uberEatsClientSecret;
          } else {
            delete mergedConfig.uberEatsClientSecret;
          }

          if (isValidSecretValue(incomingWebhookSecret)) {
            mergedConfig.uberEatsWebhookSecret = incomingWebhookSecret.trim();
          } else if (isValidSecretValue(existingApiConfig.uberEatsWebhookSecret)) {
            mergedConfig.uberEatsWebhookSecret = existingApiConfig.uberEatsWebhookSecret;
          } else {
            delete mergedConfig.uberEatsWebhookSecret;
          }

          // Trans Express normalization & secret handling
          if (typeof restIncoming.transExpressApiUrl === 'string' && restIncoming.transExpressApiUrl.trim()) {
            mergedConfig.transExpressApiUrl = validateTransExpressUrl(restIncoming.transExpressApiUrl);
          }
          if (typeof restIncoming.transExpressEmail === 'string') {
            mergedConfig.transExpressEmail = restIncoming.transExpressEmail.trim();
          }
          if (typeof restIncoming.transExpressAccountId === 'string') {
            mergedConfig.transExpressAccountId = restIncoming.transExpressAccountId.trim();
          }
          mergedConfig.transExpressEnv =
            restIncoming.transExpressEnv === 'sandbox' || restIncoming.transExpressEnv === 'production'
              ? restIncoming.transExpressEnv
              : existingApiConfig.transExpressEnv || 'production';
          mergedConfig.transExpressAuthSource =
            restIncoming.transExpressAuthSource === 'mongo' ||
            restIncoming.transExpressAuthSource === 'env' ||
            restIncoming.transExpressAuthSource === 'auto'
              ? restIncoming.transExpressAuthSource
              : existingApiConfig.transExpressAuthSource || 'auto';

          const cleanedIncomingTeKey = cleanBearerToken(incomingTeKey);
          const cleanedExistingTeKey = cleanBearerToken(existingApiConfig.transExpressApiKey);
          if (cleanedIncomingTeKey) {
            mergedConfig.transExpressApiKey = cleanedIncomingTeKey;
          } else if (cleanedExistingTeKey) {
            mergedConfig.transExpressApiKey = cleanedExistingTeKey;
          } else {
            delete mergedConfig.transExpressApiKey;
          }

          if (isUsableTransExpressValue(incomingTePassword)) {
            mergedConfig.transExpressPassword = incomingTePassword.trim();
          } else if (isUsableTransExpressValue(existingApiConfig.transExpressPassword)) {
            mergedConfig.transExpressPassword = existingApiConfig.transExpressPassword;
          } else {
            delete mergedConfig.transExpressPassword;
          }

          // SMSlenz secret preservation
          const cleanedSmsKey = typeof incomingSmsKey === 'string' ? incomingSmsKey.trim() : '';
          if (
            cleanedSmsKey &&
            cleanedSmsKey !== 'smslenz_live_token_77192' &&
            cleanedSmsKey !== 'your_smslenz_api_key_here'
          ) {
            mergedConfig.smsApiKey = cleanedSmsKey;
          } else if (
            typeof existingApiConfig.smsApiKey === 'string' &&
            existingApiConfig.smsApiKey.trim()
          ) {
            mergedConfig.smsApiKey = existingApiConfig.smsApiKey.trim();
          } else {
            delete mergedConfig.smsApiKey;
          }

          if (restIncoming.wooCourierShippingMethodIds !== undefined) {
            mergedConfig.wooCourierShippingMethodIds = parseConfiguredMethodIdList(
              restIncoming.wooCourierShippingMethodIds,
              DEFAULT_COURIER_SHIPPING_METHOD_IDS
            );
          } else if (existingApiConfig.wooCourierShippingMethodIds) {
            mergedConfig.wooCourierShippingMethodIds = parseConfiguredMethodIdList(
              existingApiConfig.wooCourierShippingMethodIds,
              DEFAULT_COURIER_SHIPPING_METHOD_IDS
            );
          }

          if (restIncoming.wooPickupShippingMethodIds !== undefined) {
            mergedConfig.wooPickupShippingMethodIds = parseConfiguredMethodIdList(
              restIncoming.wooPickupShippingMethodIds,
              DEFAULT_PICKUP_SHIPPING_METHOD_IDS
            );
          } else if (existingApiConfig.wooPickupShippingMethodIds) {
            mergedConfig.wooPickupShippingMethodIds = parseConfiguredMethodIdList(
              existingApiConfig.wooPickupShippingMethodIds,
              DEFAULT_PICKUP_SHIPPING_METHOD_IDS
            );
          }

          updatePayload.apiConfig = mergedConfig;
          safeResponseConfig = redactApiConfigForClient(mergedConfig);
        }

        await mongoConn.db.collection('settings').updateOne(
          { id: 'app_settings' },
          { $set: updatePayload },
          { upsert: true }
        );
        if (apiConfig) {
          clearUberAccessTokenCache();
          clearTransExpressTokenCache();
        }
      }
    } catch (err: any) {
      console.warn('[Settings API POST] MongoDB write error:', err.message);
    }

    const [uberStatus, transExpressStatus] = await Promise.all([
      getUberCredentialState().catch(() => null),
      getTransExpressStatusSnapshot().catch(() => null),
    ]);

    return NextResponse.json({
      success: true,
      ...(platforms ? { platforms } : {}),
      ...(gateways ? { gateways } : {}),
      ...(safeResponseConfig ? { apiConfig: safeResponseConfig } : {}),
      uberStatus,
      transExpressStatus,
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
