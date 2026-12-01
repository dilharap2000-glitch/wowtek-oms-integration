import { connectToMongoDB } from '@/lib/mongodb';
import { formatSriLankanPhone, isValidSriLankanPhone } from '@/lib/phoneUtils';
import {
  broadcastLiveUpdate,
  getServerStore,
  saveServerOrder,
  saveServerSmsLog,
  saveServerWaybill,
  SmsCampaignLog,
} from '@/lib/serverStore';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { ApiIntegrationConfig, SmsNotificationRecord } from '@/types';

const DEFAULT_SMSLENZ_URL = 'https://www.smslenz.lk/api/send-sms';
const ALLOWED_SMSLENZ_HOSTS = new Set(['www.smslenz.lk', 'smslenz.lk']);
const KNOWN_PLACEHOLDER_SMS_KEYS = new Set([
  'smslenz_live_token_77192',
  'your_smslenz_api_key',
  'your_smslenz_api_key_here',
  'your_api_key_here',
  'changeme',
  'placeholder',
]);

const inFlightSmsLocks = new Set<string>();
const g = globalThis as unknown as {
  _wowtekSmsNotificationsIndexed?: boolean;
  _wowtekMemorySmsNotifications?: Map<string, SmsNotificationRecord>;
};

function getMemoryNotificationMap(): Map<string, SmsNotificationRecord> {
  if (!g._wowtekMemorySmsNotifications) {
    g._wowtekMemorySmsNotifications = new Map();
  }
  return g._wowtekMemorySmsNotifications;
}

export function buildTransExpressNotificationKey(params: {
  wcOrderId: string | number;
  waybillId: string;
}): string {
  const wc = String(params.wcOrderId || '').trim().replace(/^#/, '');
  const wb = String(params.waybillId || '').trim();
  return `${wc}::${wb}::TRANS_EXPRESS_TRACKING`;
}

export function buildTransExpressTrackingSmsMessage(params: {
  customerName?: string;
  orderId: string | number;
  trackingNumber: string;
}): string {
  const safeName = String(params.customerName || 'Customer').trim() || 'Customer';
  const safeOrderId = String(params.orderId || '').trim().replace(/^#/, '');
  const safeTracking = String(params.trackingNumber || '').trim();

  const message = [
    `Hi ${safeName}!`,
    '',
    `Your WOWTEK order #${safeOrderId} has been booked with Trans Express Courier.`,
    '',
    `Tracking No: ${safeTracking}`,
    '',
    'Thank you for shopping with WOWTEK!',
    '',
    'wowtek.lk',
  ].join('\n');

  return message.length > 1500 ? message.slice(0, 1500) : message;
}

export function resolveCustomerSmsPhone(params: {
  billingPhone?: unknown;
  shippingPhone?: unknown;
  fallbackPhone?: unknown;
}): { valid: boolean; formattedPhone: string; error?: string } {
  const candidates = [params.billingPhone, params.shippingPhone, params.fallbackPhone]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  for (const raw of candidates) {
    const formatted = formatSriLankanPhone(raw);
    if (isValidSriLankanPhone(formatted)) {
      return { valid: true, formattedPhone: formatted };
    }
  }

  return {
    valid: false,
    formattedPhone: candidates[0] ? formatSriLankanPhone(candidates[0]) : '',
    error:
      candidates.length === 0
        ? 'Missing customer phone number for tracking SMS.'
        : `Invalid Sri Lankan phone number '${candidates[0]}' (expected +94XXXXXXXXX).`,
  };
}

function validateSmslenzEndpoint(rawUrl?: string): string {
  const candidate = String(rawUrl || process.env.SMSLENZ_API_URL || DEFAULT_SMSLENZ_URL).trim();
  if (!candidate) return DEFAULT_SMSLENZ_URL;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    const isDevLocalTest =
      process.env.NODE_ENV !== 'production' && (host === '127.0.0.1' || host === 'localhost');
    if (!ALLOWED_SMSLENZ_HOSTS.has(host) && !isDevLocalTest) {
      return DEFAULT_SMSLENZ_URL;
    }
    if (parsed.protocol !== 'https:' && !isDevLocalTest) {
      parsed.protocol = 'https:';
    }
    return parsed.toString();
  } catch {
    return DEFAULT_SMSLENZ_URL;
  }
}

function sanitizeSmsProviderResponse(raw: any): any {
  if (!raw || typeof raw !== 'object') return raw;
  const clone = Array.isArray(raw) ? [...raw] : { ...raw };
  for (const key of ['api_key', 'user_id', 'password', 'token', 'secret', 'authorization']) {
    if (key in clone) {
      clone[key] = '[REDACTED]';
    }
  }
  return clone;
}

function isUsableSmsValue(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'null' ||
    lower === 'undefined' ||
    lower === 'none' ||
    KNOWN_PLACEHOLDER_SMS_KEYS.has(lower)
  ) {
    return false;
  }
  return true;
}

async function resolveSmslenzCredentials(
  overrideConfig?: Partial<ApiIntegrationConfig> | null
): Promise<{
  ok: boolean;
  userId: string;
  apiKey: string;
  senderId: string;
  endpointUrl: string;
  source: 'mongo' | 'env' | 'none';
  error?: string;
}> {
  const mongoConfig = overrideConfig ?? (await readServerApiConfigFromMongo());

  const mongoUserId = isUsableSmsValue(mongoConfig?.smsUserId)
    ? String(mongoConfig?.smsUserId).trim()
    : '';
  const mongoApiKey = isUsableSmsValue(mongoConfig?.smsApiKey)
    ? String(mongoConfig?.smsApiKey).trim()
    : '';
  const mongoSenderId = isUsableSmsValue(mongoConfig?.smsSenderId)
    ? String(mongoConfig?.smsSenderId).trim()
    : '';

  const envUserId = isUsableSmsValue(process.env.SMSLENZ_USER_ID)
    ? String(process.env.SMSLENZ_USER_ID).trim()
    : '';
  const envApiKey = isUsableSmsValue(process.env.SMSLENZ_API_KEY)
    ? String(process.env.SMSLENZ_API_KEY).trim()
    : '';
  const envSenderId = isUsableSmsValue(process.env.SMSLENZ_SENDER_ID)
    ? String(process.env.SMSLENZ_SENDER_ID).trim()
    : '';

  const endpointUrl = validateSmslenzEndpoint(process.env.SMSLENZ_API_URL);

  const userId = envUserId || mongoUserId || '588';
  const apiKey = envApiKey || mongoApiKey;
  const senderId = envSenderId || mongoSenderId || 'WOWTEK';
  const source: 'mongo' | 'env' | 'none' = envApiKey
    ? 'env'
    : mongoApiKey
    ? 'mongo'
    : 'none';

  if (!apiKey) {
    return {
      ok: false,
      userId,
      apiKey: '',
      senderId,
      endpointUrl,
      source: 'none',
      error:
        'SMSlenz API key is not configured on the server (set SMSLENZ_API_KEY or save SMSlenz API Key in Integrations Hub).',
    };
  }

  return {
    ok: true,
    userId,
    apiKey,
    senderId,
    endpointUrl,
    source,
  };
}

async function ensureSmsNotificationsIndex(db: any) {
  if (g._wowtekSmsNotificationsIndexed) return;
  try {
    await db
      .collection('sms_notifications')
      .createIndex({ notificationKey: 1 }, { unique: true, background: true });
    g._wowtekSmsNotificationsIndexed = true;
  } catch {
    // Index creation may fail if duplicates already exist or permissions restricted; atomic queries still run
  }
}

export interface SendTrackingSmsInput {
  wcOrderId: string | number;
  orderId: string;
  waybillId: string;
  trackingNumber: string;
  customerName: string;
  billingPhone?: unknown;
  shippingPhone?: unknown;
  fallbackPhone?: unknown;
  forceResend?: boolean;
  overrideConfig?: Partial<ApiIntegrationConfig> | null;
  endpointOverrideUrl?: string; // Allowed in non-production test harness only
}

export interface SendTrackingSmsResult {
  ok: boolean;
  status: 'PENDING' | 'SENT' | 'FAILED';
  skippedDuplicate?: boolean;
  notificationKey: string;
  recipient: string;
  message: string;
  campaignId?: string;
  sentAt?: string;
  retryCount: number;
  error?: string;
  providerResponse?: any;
}

export async function sendTransExpressTrackingSms(
  input: SendTrackingSmsInput
): Promise<SendTrackingSmsResult> {
  const nowIso = new Date().toISOString();
  const wcOrderIdStr = String(input.wcOrderId || '').trim().replace(/^#/, '');
  const waybillIdStr = String(input.waybillId || input.trackingNumber || '').trim();
  const trackingNumber = String(input.trackingNumber || '').trim();
  const notificationKey = buildTransExpressNotificationKey({
    wcOrderId: wcOrderIdStr || input.orderId,
    waybillId: waybillIdStr || trackingNumber,
  });

  const phoneCheck = resolveCustomerSmsPhone({
    billingPhone: input.billingPhone,
    shippingPhone: input.shippingPhone,
    fallbackPhone: input.fallbackPhone,
  });

  const message = buildTransExpressTrackingSmsMessage({
    customerName: input.customerName,
    orderId: wcOrderIdStr || input.orderId,
    trackingNumber,
  });

  if (!trackingNumber) {
    return {
      ok: false,
      status: 'FAILED',
      notificationKey,
      recipient: phoneCheck.formattedPhone,
      message,
      retryCount: 0,
      error: 'Cannot send tracking SMS without a saved Trans Express tracking number.',
    };
  }

  const mongoConn = await connectToMongoDB().catch(() => null);
  if (mongoConn) {
    await ensureSmsNotificationsIndex(mongoConn.db);
  }

  // Duplicate guard (process + persistent atomic lock)
  if (!input.forceResend && inFlightSmsLocks.has(notificationKey)) {
    return {
      ok: true,
      status: 'PENDING',
      skippedDuplicate: true,
      notificationKey,
      recipient: phoneCheck.formattedPhone,
      message,
      retryCount: 0,
    };
  }

  const memMap = getMemoryNotificationMap();

  if (!input.forceResend) {
    if (mongoConn) {
      const existing = (await mongoConn.db
        .collection('sms_notifications')
        .findOne({ notificationKey })
        .catch(() => null)) as SmsNotificationRecord | null;

      if (existing && (existing.status === 'SENT' || existing.status === 'SENDING')) {
        return {
          ok: existing.status === 'SENT',
          status: existing.status === 'SENT' ? 'SENT' : 'PENDING',
          skippedDuplicate: true,
          notificationKey,
          recipient: existing.customerPhone || phoneCheck.formattedPhone,
          message: existing.message || message,
          campaignId: existing.campaignId,
          sentAt: existing.sentAt,
          retryCount: Number(existing.retryCount || 0),
        };
      }
    } else {
      const memExisting = memMap.get(notificationKey);
      if (memExisting && (memExisting.status === 'SENT' || memExisting.status === 'SENDING')) {
        return {
          ok: memExisting.status === 'SENT',
          status: memExisting.status === 'SENT' ? 'SENT' : 'PENDING',
          skippedDuplicate: true,
          notificationKey,
          recipient: memExisting.customerPhone || phoneCheck.formattedPhone,
          message: memExisting.message || message,
          campaignId: memExisting.campaignId,
          sentAt: memExisting.sentAt,
          retryCount: Number(memExisting.retryCount || 0),
        };
      }
    }
  }

  inFlightSmsLocks.add(notificationKey);

  try {
    let retryCount = 0;

    // Atomic MongoDB claim to eliminate race conditions on concurrent duplicate webhooks
    if (mongoConn) {
      const claimFilter: Record<string, unknown> = input.forceResend
        ? { notificationKey }
        : {
            notificationKey,
            status: { $nin: ['SENT', 'SENDING'] },
          };

      try {
        const claimed = await mongoConn.db.collection('sms_notifications').findOneAndUpdate(
          claimFilter,
          {
            $set: {
              id: `smsnotif-${wcOrderIdStr}-${waybillIdStr}`,
              notificationKey,
              wcOrderId: wcOrderIdStr,
              orderId: input.orderId,
              waybillId: waybillIdStr,
              trackingNumber,
              notificationType: 'TRANS_EXPRESS_TRACKING',
              customerName: input.customerName || 'Customer',
              customerPhone: phoneCheck.formattedPhone,
              message,
              status: 'SENDING',
              lastAttemptAt: nowIso,
              updatedAt: nowIso,
            },
            $inc: { retryCount: input.forceResend ? 1 : 0 },
            $setOnInsert: { createdAt: nowIso },
          },
          { upsert: true, returnDocument: 'after' }
        );
        retryCount = Number(claimed?.retryCount || 0);
      } catch (claimErr: any) {
        // E11000 duplicate key on concurrent insert means another worker already owns/sent this notification
        if (!input.forceResend && claimErr?.code === 11000) {
          const existing = (await mongoConn.db
            .collection('sms_notifications')
            .findOne({ notificationKey })
            .catch(() => null)) as SmsNotificationRecord | null;
          return {
            ok: existing?.status === 'SENT',
            status: existing?.status === 'SENT' ? 'SENT' : 'PENDING',
            skippedDuplicate: true,
            notificationKey,
            recipient: existing?.customerPhone || phoneCheck.formattedPhone,
            message,
            campaignId: existing?.campaignId,
            sentAt: existing?.sentAt,
            retryCount: Number(existing?.retryCount || 0),
          };
        }
        throw claimErr;
      }
    } else {
      const prevMem = memMap.get(notificationKey);
      retryCount = prevMem ? Number(prevMem.retryCount || 0) + (input.forceResend ? 1 : 0) : 0;
      memMap.set(notificationKey, {
        id: `smsnotif-${wcOrderIdStr}-${waybillIdStr}`,
        notificationKey,
        wcOrderId: wcOrderIdStr,
        orderId: input.orderId,
        waybillId: waybillIdStr,
        trackingNumber,
        notificationType: 'TRANS_EXPRESS_TRACKING',
        customerName: input.customerName || 'Customer',
        customerPhone: phoneCheck.formattedPhone,
        message,
        status: 'SENDING',
        retryCount,
        lastAttemptAt: nowIso,
        createdAt: prevMem?.createdAt || nowIso,
        updatedAt: nowIso,
      });
    }

    const persistNotificationOutcome = async (outcome: {
      status: 'SENT' | 'FAILED';
      campaignId?: string;
      sentAt?: string;
      errorMessage?: string;
      providerResponse?: any;
    }) => {
      const finishedAt = new Date().toISOString();
      const notifFields: Partial<SmsNotificationRecord> = {
        status: outcome.status,
        customerPhone: phoneCheck.formattedPhone,
        message,
        retryCount,
        lastAttemptAt: finishedAt,
        updatedAt: finishedAt,
      };
      if (outcome.campaignId) notifFields.campaignId = outcome.campaignId;
      if (outcome.sentAt) notifFields.sentAt = outcome.sentAt;
      if (outcome.errorMessage) notifFields.errorMessage = outcome.errorMessage;
      if (outcome.providerResponse) notifFields.providerResponse = outcome.providerResponse;

      const memPrev = memMap.get(notificationKey);
      memMap.set(notificationKey, {
        id: memPrev?.id || `smsnotif-${wcOrderIdStr}-${waybillIdStr}`,
        notificationKey,
        wcOrderId: wcOrderIdStr,
        orderId: input.orderId,
        waybillId: waybillIdStr,
        trackingNumber,
        notificationType: 'TRANS_EXPRESS_TRACKING',
        customerName: input.customerName || 'Customer',
        customerPhone: phoneCheck.formattedPhone,
        message,
        status: outcome.status,
        campaignId: outcome.campaignId,
        providerResponse: outcome.providerResponse,
        retryCount,
        sentAt: outcome.sentAt,
        lastAttemptAt: finishedAt,
        errorMessage: outcome.errorMessage,
        createdAt: memPrev?.createdAt || finishedAt,
        updatedAt: finishedAt,
      });

      const orderSmsUpdate: Record<string, any> = {
        smsStatus: outcome.status,
        smsRecipient: phoneCheck.formattedPhone,
        smsRetryCount: retryCount,
        smsNotificationKey: notificationKey,
        smsConfirmationSent: outcome.status === 'SENT',
        updatedAt: finishedAt,
      };
      if (outcome.campaignId) orderSmsUpdate.smsCampaignId = outcome.campaignId;
      if (outcome.sentAt) orderSmsUpdate.smsSentAt = outcome.sentAt;
      if (outcome.errorMessage) {
        orderSmsUpdate.smsError = outcome.errorMessage;
      }

      const waybillSmsUpdate: Record<string, any> = {
        smsStatus: outcome.status,
        smsRecipient: phoneCheck.formattedPhone,
        smsRetryCount: retryCount,
        smsNotificationKey: notificationKey,
      };
      if (outcome.campaignId) waybillSmsUpdate.smsCampaignId = outcome.campaignId;
      if (outcome.sentAt) waybillSmsUpdate.smsSentAt = outcome.sentAt;
      if (outcome.errorMessage) {
        waybillSmsUpdate.smsError = outcome.errorMessage;
      }

      if (mongoConn) {
        await Promise.all([
          mongoConn.db.collection('sms_notifications').updateOne(
            { notificationKey },
            {
              $set: notifFields,
              ...(outcome.status === 'SENT' ? { $unset: { errorMessage: '' } } : {}),
            },
            { upsert: true }
          ),
          mongoConn.db.collection('orders').updateOne(
            { $or: [{ id: input.orderId }, { wcOrderId: wcOrderIdStr }, { wcOrderId: Number(wcOrderIdStr) }] },
            {
              $set: orderSmsUpdate,
              ...(outcome.status === 'SENT' ? { $unset: { smsError: '' } } : {}),
            }
          ),
          mongoConn.db.collection('waybills').updateOne(
            { $or: [{ id: waybillIdStr }, { trackingNumber }] },
            {
              $set: waybillSmsUpdate,
              ...(outcome.status === 'SENT' ? { $unset: { smsError: '' } } : {}),
            }
          ),
        ]).catch((err) => {
          console.warn('[TrackingSMS] MongoDB sync error:', err?.message || err);
        });
      }

      // Sync local serverStore + SSE
      const store = getServerStore();
      const localOrder = store.orders.find(
        (o) =>
          o.id === input.orderId ||
          String(o.wcOrderId || '') === wcOrderIdStr ||
          o.waybillNumber === trackingNumber
      );
      if (localOrder) {
        const mergedOrder = {
          ...localOrder,
          ...orderSmsUpdate,
          ...(outcome.status === 'SENT' ? { smsError: undefined } : {}),
        };
        saveServerOrder(mergedOrder);
      }
      const localWaybill = store.waybills.find(
        (w) => w.id === waybillIdStr || w.trackingNumber === trackingNumber
      );
      if (localWaybill) {
        const mergedWaybill = {
          ...localWaybill,
          ...waybillSmsUpdate,
          ...(outcome.status === 'SENT' ? { smsError: undefined } : {}),
        };
        saveServerWaybill(mergedWaybill);
      }

      // Record into sms_logs so SMS History & CRM tab also sees tracking notifications
      const campaignLog: SmsCampaignLog = {
        id: `sms-te-${wcOrderIdStr}-${Date.now()}`,
        campaignType: 'single',
        senderId: 'WOWTEK',
        messageTemplate: message,
        previewMessage: message,
        recipientsCount: 1,
        sentCount: outcome.status === 'SENT' ? 1 : 0,
        deliveredCount: 0,
        failedCount: outcome.status === 'FAILED' ? 1 : 0,
        status: outcome.status === 'SENT' ? 'Sent' : 'Failed',
        timestamp: finishedAt,
        recipients: [
          {
            name: input.customerName || 'Customer',
            phone: phoneCheck.formattedPhone,
            source: 'WooCommerce Trans Express',
            renderedMessage: message,
            status: outcome.status === 'SENT' ? 'Sent' : 'Failed',
            gatewayMessage:
              outcome.errorMessage ||
              (outcome.campaignId ? `Campaign ID: ${outcome.campaignId}` : 'SMSlenz Tracking Notification'),
          },
        ],
      };
      saveServerSmsLog(campaignLog);
      if (mongoConn) {
        await mongoConn.db
          .collection('sms_logs')
          .insertOne({
            ...campaignLog,
            notificationKey,
            waybillId: waybillIdStr,
            trackingNumber,
            createdAt: new Date(),
          })
          .catch(() => {});
      }

      broadcastLiveUpdate({
        type: 'sms_tracking_updated',
        orderId: input.orderId,
        waybillId: waybillIdStr,
        trackingNumber,
        smsStatus: outcome.status,
        campaignId: outcome.campaignId,
        timestamp: finishedAt,
      });
    };

    // Validate phone number strictly before calling SMSlenz
    if (!phoneCheck.valid) {
      const errMsg = phoneCheck.error || 'Invalid Sri Lankan customer phone number.';
      await persistNotificationOutcome({ status: 'FAILED', errorMessage: errMsg });
      return {
        ok: false,
        status: 'FAILED',
        notificationKey,
        recipient: phoneCheck.formattedPhone,
        message,
        retryCount,
        error: errMsg,
      };
    }

    // Resolve server-side SMSlenz credentials
    const creds = await resolveSmslenzCredentials(input.overrideConfig);
    if (!creds.ok) {
      const errMsg = creds.error || 'SMSlenz credentials not configured.';
      await persistNotificationOutcome({ status: 'FAILED', errorMessage: errMsg });
      return {
        ok: false,
        status: 'FAILED',
        notificationKey,
        recipient: phoneCheck.formattedPhone,
        message,
        retryCount,
        error: errMsg,
      };
    }

    const endpointUrl = input.endpointOverrideUrl
      ? validateSmslenzEndpoint(input.endpointOverrideUrl)
      : creds.endpointUrl;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          user_id: creds.userId,
          api_key: creds.apiKey,
          sender_id: creds.senderId,
          contact: phoneCheck.formattedPhone,
          message,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      const rawText = await res.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { rawBody: rawText.slice(0, 300) };
      }

      const sanitized = sanitizeSmsProviderResponse(parsed);
      const dataStatus = String(parsed?.data?.status || '').toLowerCase().trim();
      const succeeded =
        res.ok &&
        (parsed?.success === true || dataStatus === 'success');

      if (succeeded) {
        const campaignId = parsed?.data?.campaign_id
          ? String(parsed.data.campaign_id).trim()
          : parsed?.campaign_id
          ? String(parsed.campaign_id).trim()
          : undefined;
        const sentAt = new Date().toISOString();

        await persistNotificationOutcome({
          status: 'SENT',
          campaignId,
          sentAt,
          providerResponse: sanitized,
        });

        return {
          ok: true,
          status: 'SENT',
          notificationKey,
          recipient: String(parsed?.data?.recipient_number || phoneCheck.formattedPhone),
          message,
          campaignId,
          sentAt,
          retryCount,
          providerResponse: sanitized,
        };
      }

      const providerErr =
        parsed?.message ||
        parsed?.error ||
        parsed?.data?.message ||
        `SMSlenz rejected request (HTTP ${res.status})`;

      await persistNotificationOutcome({
        status: 'FAILED',
        errorMessage: String(providerErr),
        providerResponse: sanitized,
      });

      return {
        ok: false,
        status: 'FAILED',
        notificationKey,
        recipient: phoneCheck.formattedPhone,
        message,
        retryCount,
        error: String(providerErr),
        providerResponse: sanitized,
      };
    } catch (err: any) {
      const errMsg =
        err?.name === 'AbortError'
          ? 'SMSlenz API request timed out (8s).'
          : `SMSlenz network error: ${err?.message || 'Connection failed'}`;

      await persistNotificationOutcome({
        status: 'FAILED',
        errorMessage: errMsg,
      });

      return {
        ok: false,
        status: 'FAILED',
        notificationKey,
        recipient: phoneCheck.formattedPhone,
        message,
        retryCount,
        error: errMsg,
      };
    }
  } finally {
    inFlightSmsLocks.delete(notificationKey);
  }
}
