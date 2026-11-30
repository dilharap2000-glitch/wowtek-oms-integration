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

  const {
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
