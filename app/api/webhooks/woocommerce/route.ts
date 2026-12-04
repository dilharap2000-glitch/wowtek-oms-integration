import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { getApiConfig } from '@/lib/db';
import { connectToMongoDB, isMongoConfigured } from '@/lib/mongodb';
import {
  saveServerWebhookEvent,
  broadcastLiveUpdate,
} from '@/lib/serverStore';
import { WebhookEvent } from '@/types';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { processWooOrderWithCourier } from '@/lib/wooCourierPipeline';
import { resolveWooRestCredentials } from '@/lib/wooPaymentSync';

export const dynamic = 'force-dynamic';

class WebhookPayloadValidationError extends Error {
  isClientPayloadError = true;
  code: string;

  constructor(message: string, code = 'INVALID_PAYLOAD') {
    super(message);
    this.name = 'WebhookPayloadValidationError';
    this.code = code;
  }
}

interface SafeWebhookMeta {
  topic: string;
  resource?: string;
  event?: string;
  wcWebhookId?: string;
  wcDeliveryId?: string;
  wcSource?: string;
  contentType: string;
  bodyBytes: number;
  signatureHeaderPresent: boolean;
  signatureAlgorithm: string;
  secretConfigured: boolean;
  secretSource: 'env' | 'mongo' | 'none';
}

function redactPayloadForLog(payload: unknown): any {
  if (!payload || typeof payload !== 'object') return payload;
  if (Array.isArray(payload)) return payload.map(redactPayloadForLog);
  const sensitiveKeyPattern = /secret|token|password|card_number|cvv|cvc|authorization|api_key|consumer_key|consumer_secret/i;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (sensitiveKeyPattern.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      out[k] = redactPayloadForLog(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function persistWebhookDiagnostic(params: {
  eventDoc: WebhookEvent;
  logEntry: Record<string, any>;
  broadcastType?: 'webhook_ping' | 'webhook_error';
}): Promise<boolean> {
  saveServerWebhookEvent(params.eventDoc);

  let mongoPersisted = false;
  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      await Promise.all([
        mongoConn.db.collection('webhook_events').updateOne(
          { id: params.eventDoc.id },
          { $set: params.eventDoc },
          { upsert: true }
        ),
        mongoConn.db.collection('webhook_logs').insertOne({
          ...params.logEntry,
          webhookEventId: params.eventDoc.id,
          createdAt: new Date(),
        }),
      ]);
      mongoPersisted = true;
    }
  } catch (dbErr: any) {
    console.error('[WooCommerce Webhook] Failed persisting diagnostic log to MongoDB:', dbErr?.message || dbErr);
  }

  if (params.broadcastType) {
    broadcastLiveUpdate({
      type: params.broadcastType,
      event: params.eventDoc,
      timestamp: params.eventDoc.receivedAt,
    });
  }

  return mongoPersisted;
}

/**
 * Validates WooCommerce HMAC-SHA256 webhook signature using the configured secret
 * (`WC_WEBHOOK_SECRET` env var or Integrations Hub `woocommerceWebhookSecret`).
 * Rejects tampered/unsigned requests when a secret is configured; when no secret is
 * configured yet, allows ingestion ONLY with `signatureVerified: false` so the
 * pipeline enforces authoritative WooCommerce REST verification before booking.
 */
function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string
): { valid: boolean; signatureVerified: boolean; reason: string; algorithm: string } {
  const cleanSecret = String(secret || '').trim();
  const cleanSig = String(signatureHeader || '').trim();

  if (!cleanSecret) {
    return {
      valid: true,
      signatureVerified: false,
      reason: 'No webhook secret configured on server; WooCommerce REST check enforced when configured.',
      algorithm: 'unconfigured',
    };
  }

  if (!cleanSig) {
    return {
      valid: false,
      signatureVerified: false,
      reason: 'Missing x-wc-webhook-signature header for configured webhook secret.',
      algorithm: 'missing',
    };
  }

  try {
    const expectedBase64 = crypto.createHmac('sha256', cleanSecret).update(rawBody).digest('base64');
    const trimmedBase64 = crypto
      .createHmac('sha256', cleanSecret)
      .update(rawBody.trim())
      .digest('base64');
    const hexDigest = crypto.createHmac('sha256', cleanSecret).update(rawBody).digest('hex');

    // Constant-time checks across UTF-8 & base64 representations
    const safeEqualStrings = (a: string, b: string) => {
      const aBuf = Buffer.from(a, 'utf8');
      const bBuf = Buffer.from(b, 'utf8');
      return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
    };

    if (safeEqualStrings(cleanSig, expectedBase64)) {
      return {
        valid: true,
        signatureVerified: true,
        reason: 'HMAC-SHA256 signature verified.',
        algorithm: 'sha256/base64',
      };
    }

    if (safeEqualStrings(cleanSig, trimmedBase64)) {
      return {
        valid: true,
        signatureVerified: true,
        reason: 'HMAC-SHA256 signature verified (trimmed payload).',
        algorithm: 'sha256/base64-trimmed',
      };
    }

    if (safeEqualStrings(cleanSig.toLowerCase(), hexDigest.toLowerCase())) {
      return {
        valid: true,
        signatureVerified: true,
        reason: 'HMAC-SHA256 hex signature verified.',
        algorithm: 'sha256/hex',
      };
    }

    const sigBuf = Buffer.from(cleanSig, 'base64');
    const expBuf = Buffer.from(expectedBase64, 'base64');
    if (sigBuf.length > 0 && sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
      return {
        valid: true,
        signatureVerified: true,
        reason: 'HMAC-SHA256 timing-safe buffer match verified.',
        algorithm: 'sha256/buffer',
      };
    }
  } catch {
    // Fall through to signature mismatch rejection
  }

  return {
    valid: false,
    signatureVerified: false,
    reason: 'Invalid x-wc-webhook-signature HMAC-SHA256 digest.',
    algorithm: 'mismatch',
  };
}

/**
 * Safely parses incoming WooCommerce JSON or application/x-www-form-urlencoded bodies.
 * Throws WebhookPayloadValidationError when JSON is malformed or payload is empty.
 */
function parseIncomingWebhookBody(rawText: string, contentType: string): any {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new WebhookPayloadValidationError(
      'Empty WooCommerce webhook request body.',
      'EMPTY_BODY'
    );
  }

  const looksLikeJson = contentType.includes('json') || /^[\[{]/.test(trimmed);

  try {
    return JSON.parse(trimmed);
  } catch (jsonErr: any) {
    if (looksLikeJson && !contentType.includes('x-www-form-urlencoded')) {
      throw new WebhookPayloadValidationError(
        `Malformed WooCommerce JSON payload: ${jsonErr?.message || 'Invalid JSON syntax'}`,
        'JSON_PARSE_ERROR'
      );
    }
  }

  // Handle application/x-www-form-urlencoded (e.g. webhook_id=123 or payload={...})
  const urlParams = new URLSearchParams(rawText);
  const obj: Record<string, any> = {};
  urlParams.forEach((v, k) => {
    obj[k] = v;
  });

  if (typeof obj.payload === 'string' && obj.payload.trim()) {
    try {
      return JSON.parse(obj.payload);
    } catch (nestedErr: any) {
      throw new WebhookPayloadValidationError(
        `Malformed JSON inside form-encoded 'payload' parameter: ${nestedErr?.message || 'Invalid JSON'}`,
        'FORM_PAYLOAD_JSON_ERROR'
      );
    }
  }

  // Handle nested bracket notation e.g. order[id]=11754
  if (Object.keys(obj).length > 0) {
    const keys = Object.keys(obj);
    if (keys.length === 1 && obj[keys[0]] === '' && /^[\[{]/.test(keys[0].trim())) {
      throw new WebhookPayloadValidationError(
        'Malformed WooCommerce JSON payload.',
        'JSON_PARSE_ERROR'
      );
    }
    if (obj['order[id]'] !== undefined && obj.id === undefined) {
      obj.id = obj['order[id]'];
    }
    return obj;
  }

  throw new WebhookPayloadValidationError(
    'Unsupported or unparseable WooCommerce webhook payload.',
    'UNPARSEABLE_BODY'
  );
}

/**
 * Extracts and normalizes WooCommerce order payloads across standard REST webhooks
 * (`order.created`, `order.updated`) and WooCommerce action hooks (`{ arg: 11754 }`).
 */
function normalizeIncomingWebhookOrder(parsedData: any, topicHeader: string): {
  rawOrderObj: any;
  isMinimalPayload: boolean;
} {
  let candidate: any = Array.isArray(parsedData)
    ? typeof parsedData[0] === 'object' && parsedData[0] !== null
      ? { ...parsedData[0] }
      : { id: parsedData[0] }
    : parsedData?.order && typeof parsedData.order === 'object'
    ? { ...parsedData.order }
    : parsedData?.data && typeof parsedData.data === 'object'
    ? { ...parsedData.data }
    : typeof parsedData === 'object' && parsedData !== null
    ? { ...parsedData }
    : {};

  // WooCommerce `action.woocommerce_*` hooks frequently deliver `{ "arg": 11754 }`
  if (candidate.id === undefined && candidate.order_id === undefined && candidate.arg !== undefined) {
    if (typeof candidate.arg === 'object' && candidate.arg !== null) {
      candidate = { ...candidate.arg, ...candidate };
      if (candidate.id === undefined && candidate.arg.id !== undefined) {
        candidate.id = candidate.arg.id;
      }
    } else if (
      (typeof candidate.arg === 'number' && Number.isFinite(candidate.arg)) ||
      (typeof candidate.arg === 'string' && candidate.arg.trim().length > 0)
    ) {
      candidate.id = String(candidate.arg).trim().replace(/^#/, '');
    }
  } else if (candidate.id === undefined && candidate.order_id !== undefined) {
    candidate.id = String(candidate.order_id).trim().replace(/^#/, '');
  }

  const hasStatus = Boolean(String(candidate.status || '').trim());
  const hasShippingLines = Array.isArray(candidate.shipping_lines) && candidate.shipping_lines.length > 0;
  const isMinimalPayload = !hasStatus || !hasShippingLines;

  // Provide conservative topic fallback ONLY when the webhook payload carries no status field
  // (WooCommerce REST check will still override this with the live store status when configured)
  if (!hasStatus) {
    if (topicHeader.includes('failed')) {
      candidate.status = 'failed';
    } else if (topicHeader.includes('cancelled') || topicHeader.includes('canceled')) {
      candidate.status = 'cancelled';
    } else if (topicHeader.includes('refunded')) {
      candidate.status = 'refunded';
    } else if (topicHeader.includes('order_status_completed')) {
      candidate.status = 'completed';
    } else if (topicHeader.includes('payment_complete') || topicHeader.includes('payment.completed')) {
      candidate.status = 'processing';
    }
  }

  return { rawOrderObj: candidate, isMinimalPayload };
}

/**
 * OPTIONS /api/webhooks/woocommerce
 * CORS preflight response for webhook dispatchers and test tools
 */
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, x-wc-webhook-topic, x-wc-webhook-source, x-wc-webhook-signature, x-wc-webhook-id, x-wc-webhook-delivery-id, x-wc-webhook-resource, x-wc-webhook-event',
    },
  });
}

/**
 * POST /api/webhooks/woocommerce
 * Primary live endpoint for WooCommerce webhook deliveries.
 * Validates signatures cleanly, persists incoming orders immediately to MongoDB,
 * verifies payment state via WooCommerce REST when needed,
 * books Trans Express on eligible Courier Delivery orders, and sends SMSlenz tracking SMS.
 */
export async function POST(req: NextRequest) {
  const receivedAt = new Date().toISOString();
  let rawText = '';
  const contentType = (req.headers.get('content-type') || '').toLowerCase();

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': 'application/json',
  };

  const topicHeader = (
    req.headers.get('x-wc-webhook-topic') ||
    req.headers.get('x-wc-webhook-event') ||
    'order.created'
  )
    .trim()
    .toLowerCase();
  const signatureHeader = req.headers.get('x-wc-webhook-signature');
  const wcWebhookId = req.headers.get('x-wc-webhook-id') || undefined;
  const wcDeliveryId = req.headers.get('x-wc-webhook-delivery-id') || undefined;
  const wcResource = req.headers.get('x-wc-webhook-resource') || undefined;
  const wcEventHeader = req.headers.get('x-wc-webhook-event') || undefined;
  const wcSource = req.headers.get('x-wc-webhook-source') || undefined;

  let diagnosticMeta: SafeWebhookMeta = {
    topic: topicHeader,
    resource: wcResource,
    event: wcEventHeader,
    wcWebhookId,
    wcDeliveryId,
    wcSource,
    contentType,
    bodyBytes: 0,
    signatureHeaderPresent: Boolean(signatureHeader),
    signatureAlgorithm: 'pending',
    secretConfigured: Boolean(process.env.WC_WEBHOOK_SECRET?.trim()),
    secretSource: process.env.WC_WEBHOOK_SECRET?.trim() ? 'env' : 'none',
  };

  try {
    rawText = await req.text();
    diagnosticMeta.bodyBytes = Buffer.byteLength(rawText, 'utf8');

    const mongoConfig = await readServerApiConfigFromMongo();
    const apiConfig = { ...(await getApiConfig()), ...(mongoConfig || {}) };
    const envSecret = (process.env.WC_WEBHOOK_SECRET || '').trim();
    const mongoSecret = (apiConfig.woocommerceWebhookSecret || '').trim();
    const effectiveSecret = envSecret || mongoSecret;

    diagnosticMeta.secretConfigured = Boolean(effectiveSecret);
    diagnosticMeta.secretSource = envSecret ? 'env' : mongoSecret ? 'mongo' : 'none';

    // 1. Verify signature against raw bytes FIRST (reject unauthorized requests loudly with 401 + Mongo diagnostic)
    const sigCheck = verifyWebhookSignature(rawText, signatureHeader, effectiveSecret);
    diagnosticMeta.signatureAlgorithm = sigCheck.algorithm;

    if (!sigCheck.valid) {
      let bestOrderId: string | undefined;
      try {
        const preview = JSON.parse(rawText);
        const candidateId = preview?.id ?? preview?.order_id ?? preview?.number;
        if (candidateId !== undefined) bestOrderId = String(candidateId).replace(/^#/, '');
      } catch {
        // Ignore parse failures during 401 diagnostic extraction
      }

      const rejectedEvent: WebhookEvent = {
        id: `evt-sig-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        source: 'woocommerce',
        event: `${topicHeader} (signature_rejected)`,
        orderId: bestOrderId ? `ord-wc-${bestOrderId}` : undefined,
        invoiceNumber: bestOrderId ? `WT-WC-${bestOrderId}` : undefined,
        status: 'failed',
        rawPayload: {
          diagnostics: diagnosticMeta,
          signatureAlgorithm: sigCheck.algorithm,
        },
        receivedAt,
        errorMessage: sigCheck.reason,
      };

      await persistWebhookDiagnostic({
        eventDoc: rejectedEvent,
        broadcastType: 'webhook_error',
        logEntry: {
          event: 'webhook.signature_rejected',
          httpStatus: 401,
          orderId: bestOrderId || null,
          invoiceNumber: rejectedEvent.invoiceNumber || null,
          error: sigCheck.reason,
          diagnostics: diagnosticMeta,
        },
      });

      return NextResponse.json(
        {
          success: false,
          error: sigCheck.reason,
          signatureVerification: sigCheck,
          webhookEventId: rejectedEvent.id,
          receivedAt,
        },
        { status: 401, headers: corsHeaders }
      );
    }

    // 2. Parse body safely (throws WebhookPayloadValidationError -> 400 on malformed JSON or empty body)
    const parsedData = parseIncomingWebhookBody(rawText, contentType);

    // 3. Detect WooCommerce Webhook Ping ONLY when no real order payload identity is present
    const hasOrderIdentity = Boolean(
      parsedData &&
        typeof parsedData === 'object' &&
        (parsedData.id !== undefined ||
          parsedData.order_id !== undefined ||
          parsedData.number !== undefined ||
          parsedData.arg !== undefined ||
          (parsedData.billing && typeof parsedData.billing === 'object') ||
          (parsedData.order &&
            typeof parsedData.order === 'object' &&
            (parsedData.order.id !== undefined || parsedData.order.order_id !== undefined)) ||
          (parsedData.data &&
            typeof parsedData.data === 'object' &&
            (parsedData.data.id !== undefined || parsedData.data.order_id !== undefined)))
    );

    const isPing =
      !hasOrderIdentity &&
      (topicHeader.includes('ping') ||
        parsedData?.webhook_id !== undefined ||
        parsedData?.ping !== undefined ||
        parsedData?.status === 'active');

    if (isPing) {
      const pingEvent: WebhookEvent = {
        id: `evt-ping-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        source: 'woocommerce',
        event: 'webhook.ping',
        status: 'success',
        rawPayload: redactPayloadForLog(parsedData),
        receivedAt,
      };

      const persisted = await persistWebhookDiagnostic({
        eventDoc: pingEvent,
        broadcastType: 'webhook_ping',
        logEntry: {
          event: 'webhook.ping',
          httpStatus: 200,
          diagnostics: diagnosticMeta,
          webhookId: parsedData?.webhook_id || wcWebhookId || null,
        },
      });

      if (isMongoConfigured() && !persisted) {
        return NextResponse.json(
          {
            success: false,
            error: 'MongoDB database is configured but unreachable; failed to persist webhook ping.',
            receivedAt,
          },
          { status: 500, headers: corsHeaders }
        );
      }

      return NextResponse.json(
        {
          success: true,
          message:
            'WooCommerce Webhook Ping verified. WOWTEK Pro listener is active and ready for live orders.',
          secretVerified: sigCheck.signatureVerified,
          signatureStatus: sigCheck.reason,
          webhookEventId: pingEvent.id,
          timestamp: receivedAt,
        },
        { headers: corsHeaders }
      );
    }

    // 4. Normalize order object & require valid WooCommerce order identity
    const { rawOrderObj, isMinimalPayload } = normalizeIncomingWebhookOrder(parsedData, topicHeader);

    const candidateOrderId = rawOrderObj?.id ?? rawOrderObj?.order_id ?? rawOrderObj?.number;
    if (
      candidateOrderId === undefined ||
      candidateOrderId === null ||
      String(candidateOrderId).trim() === ''
    ) {
      throw new WebhookPayloadValidationError(
        'Invalid WooCommerce webhook payload: missing order ID.',
        'MISSING_ORDER_ID'
      );
    }

    const devCourierOverride =
      process.env.NODE_ENV !== 'production'
        ? req.headers.get('x-wowtek-test-courier-url') || undefined
        : undefined;
    const devSmsOverride =
      process.env.NODE_ENV !== 'production'
        ? req.headers.get('x-wowtek-test-sms-url') || undefined
        : undefined;
    const devWooRestOverride =
      process.env.NODE_ENV !== 'production'
        ? req.headers.get('x-wowtek-test-woo-url') || undefined
        : undefined;

    const shouldForceRest =
      isMinimalPayload ||
      !sigCheck.signatureVerified ||
      topicHeader.includes('payment') ||
      topicHeader.includes('action.') ||
      topicHeader.includes('order.updated');

    const result = await processWooOrderWithCourier({
      rawOrderObj,
      source: 'woocommerce',
      eventTopic: topicHeader,
      signatureReason: sigCheck.reason,
      forceWooRestCheck: shouldForceRest,
      webhookSignatureVerified: sigCheck.signatureVerified,
      endpointOverrideUrl: devCourierOverride,
      smsEndpointOverrideUrl: devSmsOverride,
      wooRestBaseOverride: devWooRestOverride,
      webhookMeta: {
        wcWebhookId,
        wcDeliveryId,
        wcSource,
      },
    });

    if (result.action === 'skipped_unpaid_or_status' || result.action === 'status_synced') {
      return NextResponse.json(
        {
          success: true,
          action: result.action,
          status: result.action === 'status_synced' ? 'Synced' : 'Skipped',
          reason: result.reason,
          order: result.order
            ? {
                id: result.order.id,
                invoiceNumber: result.order.invoiceNumber,
                wcStatus: result.order.wcStatus || null,
                status: result.order.status,
                paymentStatus: result.order.paymentStatus || null,
                courierStatus: result.order.courierStatus || null,
                waybillGenerated: Boolean(result.order.waybillGenerated),
                waybillNumber: result.order.waybillNumber || null,
              }
            : null,
          signatureVerification: sigCheck,
          webhookEventId: result.webhookEvent?.id,
          persistence: {
            databaseEngine: result.atlasConnected
              ? 'MongoDB Atlas Connected (Live)'
              : 'Mock DB Fallback (Offline)',
            atlasConnected: result.atlasConnected,
            databaseName: result.mongoDbName || 'wowpos',
          },
        },
        { headers: corsHeaders }
      );
    }

    const order = result.order;
    const realWaybill = result.waybill;

    return NextResponse.json(
      {
        success: true,
        action: result.action,
        message:
          result.action === 'excluded_not_required'
            ? `Order ${order?.invoiceNumber} imported (${result.reason}).`
            : result.action === 'manual_review'
            ? `Order ${order?.invoiceNumber} queued for Manual Review (${result.reason}).`
            : result.action === 'already_booked'
            ? `Duplicate prevented: Order ${order?.invoiceNumber} already has waybill ${order?.waybillNumber}.`
            : `Webhook received and processed for Order ID: ${order?.invoiceNumber}`,
        order: order
          ? {
              id: order.id,
              invoiceNumber: order.invoiceNumber,
              status: order.status,
              wcStatus: order.wcStatus || null,
              isPaid: Boolean(order.isPaid),
              paymentStatus: order.paymentStatus || null,
              datePaid: order.datePaid || null,
              grossTotal: order.grossTotal,
              customerName: order.customerName,
              shippingMethod: order.shippingMethod || null,
              shippingInstanceId: order.shippingInstanceId || null,
              shippingMethodTitle: order.shippingMethodTitle || null,
              courierDecision: order.courierDecision || null,
              courierCodAmount: order.courierCodAmount ?? null,
              waybillGenerated: order.waybillGenerated,
              waybillNumber: order.waybillNumber || null,
              waybillId: order.waybillId || null,
              transExpressTrackingNumber: order.transExpressTrackingNumber || null,
              waybillError: order.waybillError || null,
              courierStatus: order.courierStatus || null,
              courierSkipReason: order.courierSkipReason || null,
              smsStatus: order.smsStatus || null,
              smsRecipient: order.smsRecipient || null,
              smsCampaignId: order.smsCampaignId || null,
              smsError: order.smsError || null,
            }
          : null,
        pipeline: {
          transExpressWaybill:
            result.action === 'excluded_not_required'
              ? {
                  success: true,
                  skipped: true,
                  courierStatus: 'COURIER_NOT_REQUIRED',
                  reason: result.reason,
                  apiDispatched: false,
                }
              : result.action === 'manual_review'
              ? {
                  success: true,
                  manualReview: true,
                  courierStatus: 'MANUAL_REVIEW',
                  reason: result.reason,
                  apiDispatched: false,
                }
              : realWaybill
              ? {
                  success: true,
                  id: realWaybill.id,
                  trackingNumber: realWaybill.trackingNumber,
                  code: realWaybill.trackingNumber,
                  codAmount: realWaybill.codAmount,
                  status: realWaybill.status,
                  apiDispatched: result.action !== 'already_booked',
                  deduplicated: result.action === 'already_booked',
                  gatewayEndpoint:
                    result.endpointUsed || 'https://portal.transexpress.lk/api/orders/upload/single-auto',
                }
              : {
                  success: false,
                  apiDispatched: false,
                  error: order?.waybillError || result.reason,
                  gatewayEndpoint:
                    result.endpointUsed || 'https://portal.transexpress.lk/api/orders/upload/single-auto',
                },
          smslenz: {
            dispatched: result.smsSent,
            status: result.smsStatus || (result.smsSent ? 'SENT' : undefined),
            recipient: result.smsRecipient,
            campaignId: result.smsCampaignId || result.smsMessageId,
            messageId: result.smsCampaignId || result.smsMessageId,
            duplicatePrevented: result.smsDuplicatePrevented || false,
            error: result.smsError,
          },
        },
        signatureVerification: sigCheck,
        webhookEventId: result.webhookEvent?.id,
        persistence: {
          databaseEngine: result.atlasConnected
            ? 'MongoDB Atlas Connected (Live)'
            : 'Mock DB Fallback (Offline)',
          atlasConnected: result.atlasConnected,
          databaseName: result.mongoDbName || 'wowpos',
        },
      },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    const isClientError = Boolean(err?.isClientPayloadError);
    const httpStatus = isClientError ? 400 : 500;
    const errorMsg = err?.message || 'Failed to process WooCommerce webhook payload';

    console.error(`[WooCommerce Webhook POST ${httpStatus}]:`, {
      topic: topicHeader,
      deliveryId: wcDeliveryId,
      code: err?.code || (isClientError ? 'CLIENT_ERROR' : 'INTERNAL_ERROR'),
      error: errorMsg,
    });

    const failedEvent: WebhookEvent = {
      id: `evt-err-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      source: 'woocommerce',
      event: isClientError ? `${topicHeader} (invalid_payload)` : `${topicHeader} (ingestion_error)`,
      status: 'failed',
      rawPayload: {
        diagnostics: diagnosticMeta,
        errorCode: err?.code || (isClientError ? 'CLIENT_ERROR' : 'INTERNAL_ERROR'),
        error: errorMsg,
        rawTextPreview: rawText.slice(0, 600),
      },
      receivedAt,
      errorMessage: errorMsg,
    };

    await persistWebhookDiagnostic({
      eventDoc: failedEvent,
      broadcastType: 'webhook_error',
      logEntry: {
        event: isClientError ? 'webhook.invalid_payload' : 'webhook.internal_error',
        httpStatus,
        errorCode: err?.code || (isClientError ? 'CLIENT_ERROR' : 'INTERNAL_ERROR'),
        error: errorMsg,
        diagnostics: diagnosticMeta,
      },
    });

    return NextResponse.json(
      {
        success: false,
        error: errorMsg,
        errorCode: err?.code || (isClientError ? 'CLIENT_ERROR' : 'INTERNAL_ERROR'),
        webhookEventId: failedEvent.id,
        receivedAt,
      },
      { status: httpStatus, headers: corsHeaders }
    );
  }
}

/**
 * GET /api/webhooks/woocommerce
 * Status, instructions, and safe listener health diagnostics (never returns secrets)
 */
export async function GET() {
  const mongoConfig = await readServerApiConfigFromMongo();
  const config = { ...(await getApiConfig()), ...(mongoConfig || {}) };
  const envSecretConfigured = Boolean((process.env.WC_WEBHOOK_SECRET || '').trim());
  const mongoSecretConfigured = Boolean((config.woocommerceWebhookSecret || '').trim());

  let recentDiagnostics: {
    mongoConnected: boolean;
    lastReceivedAt: string | null;
    lastEvent: string | null;
    lastStatus: string | null;
    lastError: string | null;
    recentFailures24h: number;
    recentSuccesses24h: number;
    latestWooOrderId: string | null;
    latestWooOrderAt: string | null;
  } = {
    mongoConnected: false,
    lastReceivedAt: null,
    lastEvent: null,
    lastStatus: null,
    lastError: null,
    recentFailures24h: 0,
    recentSuccesses24h: 0,
    latestWooOrderId: null,
    latestWooOrderAt: null,
  };

  try {
    const mongoConn = await connectToMongoDB();
    if (mongoConn) {
      recentDiagnostics.mongoConnected = true;
      const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const sinceDate = new Date(Date.now() - 24 * 60 * 60 * 1000);

      const [latestWooEvents, recentLogs, latestWooOrders] = await Promise.all([
        mongoConn.db
          .collection('webhook_events')
          .find({ $or: [{ source: 'woocommerce' }, { invoiceNumber: /^WT-WC-/i }] })
          .sort({ receivedAt: -1, _id: -1 })
          .limit(20)
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('webhook_logs')
          .find({ createdAt: { $gte: sinceDate } })
          .sort({ createdAt: -1, _id: -1 })
          .limit(25)
          .toArray()
          .catch(() => []),
        mongoConn.db
          .collection('orders')
          .find({ $or: [{ channel: 'woocommerce' }, { invoiceNumber: /^WT-WC-/i }] })
          .sort({ updatedAt: -1, _id: -1 })
          .limit(5)
          .toArray()
          .catch(() => []),
      ]);

      const latestEvt = latestWooEvents[0];
      const latestLog = recentLogs[0];
      const latestLogError = recentLogs.find((l) => Boolean(l?.error) || (Number(l?.httpStatus) >= 400));

      recentDiagnostics.lastReceivedAt =
        latestEvt?.receivedAt ||
        (latestLog?.createdAt instanceof Date
          ? latestLog.createdAt.toISOString()
          : latestLog?.createdAt || null);
      recentDiagnostics.lastEvent = latestEvt?.event || latestLog?.event || null;
      recentDiagnostics.lastStatus = latestEvt?.status || (latestLog?.httpStatus ? `HTTP ${latestLog.httpStatus}` : null);
      recentDiagnostics.lastError =
        latestEvt?.status === 'failed'
          ? latestEvt?.errorMessage || latestLogError?.error || null
          : latestLogError?.error || null;

      recentDiagnostics.recentFailures24h = latestWooEvents.filter(
        (e) => e?.status === 'failed' && String(e?.receivedAt || '') >= sinceIso
      ).length;
      recentDiagnostics.recentSuccesses24h = latestWooEvents.filter(
        (e) => e?.status !== 'failed' && String(e?.receivedAt || '') >= sinceIso
      ).length;

      const sortedWooOrders = [...latestWooOrders].sort((a, b) => {
        const tsA = Date.parse(String(a?.createdAt || a?.updatedAt || '')) || 0;
        const tsB = Date.parse(String(b?.createdAt || b?.updatedAt || '')) || 0;
        return tsB - tsA;
      });
      if (sortedWooOrders[0]) {
        recentDiagnostics.latestWooOrderId =
          sortedWooOrders[0].invoiceNumber || sortedWooOrders[0].id || null;
        recentDiagnostics.latestWooOrderAt =
          sortedWooOrders[0].createdAt instanceof Date
            ? sortedWooOrders[0].createdAt.toISOString()
            : sortedWooOrders[0].createdAt || sortedWooOrders[0].updatedAt || null;
      }
    }
  } catch {
    // Non-fatal health probe
  }

  return NextResponse.json(
    {
      status: 'online',
      service: 'WOWTEK Pro WooCommerce Webhook Listener',
      version: '5.1.0 (Atomic Ingestion + Safe Diagnostics + Delivery-Method-Based Trans Express)',
      listenerUrl: '/api/webhooks/woocommerce',
      configuredStoreUrl:
        resolveWooRestCredentials(config).wcUrl || config.woocommerceUrl || 'not_configured',
      webhookSecretConfigured: envSecretConfigured || mongoSecretConfigured,
      secretSource: envSecretConfigured ? 'env' : mongoSecretConfigured ? 'mongo' : 'none',
      mongoConfigured: isMongoConfigured(),
      diagnostics: recentDiagnostics,
      signatureHandling: 'HMAC-SHA256 with configurable secret (MongoDB / Env)',
      supportedTopics: [
        'order.created',
        'order.updated',
        'payment.completed',
        'payment.failed',
        'order.cancelled',
        'action.woocommerce_payment_complete',
        'action.woocommerce_order_status_processing',
        'action.woocommerce_order_status_failed',
        'action.woocommerce_order_status_cancelled',
        'webhook.ping',
      ],
      statusFilterPolicy:
        "DELIVERY-METHOD-BASED: Paid/processing orders classify by WooCommerce shipping method (not payment gateway). Courier Delivery books Trans Express regardless of payment method (COD=balance, Prepaid=0); Store Pickup skips courier & SMS; Unknown methods enter MANUAL_REVIEW.",
      autoPipelineActive: {
        transExpressCourier: 'https://portal.transexpress.lk/api/orders/upload/single-auto',
        smslenzInstantSms: 'https://www.smslenz.lk/api/send-sms (+94 post-persistence tracking SMS)',
        liveDashboardBroadcast: 'Zero-latency SSE stream (/api/webhooks/stream) & polling',
      },
    },
    {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/json',
      },
    }
  );
}
