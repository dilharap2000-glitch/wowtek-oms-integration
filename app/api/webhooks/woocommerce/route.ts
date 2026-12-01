import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { getApiConfig, saveWebhookEvent } from '@/lib/db';
import {
  saveServerWebhookEvent,
  broadcastLiveUpdate,
} from '@/lib/serverStore';
import { WebhookEvent } from '@/types';
import { readServerApiConfigFromMongo } from '@/lib/transExpress';
import { processWooOrderWithCourier } from '@/lib/wooCourierPipeline';
import { resolveWooRestCredentials } from '@/lib/wooPaymentSync';

export const dynamic = 'force-dynamic';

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
        'Content-Type, Authorization, x-wc-webhook-topic, x-wc-webhook-source, x-wc-webhook-signature, x-wc-webhook-id, x-wc-webhook-resource, x-wc-webhook-event',
    },
  });
}

/**
 * POST /api/webhooks/woocommerce
 * Primary live endpoint for WooCommerce webhook deliveries.
 * Validates signatures cleanly, verifies payment state via WooCommerce REST when needed,
 * books Trans Express on eligible Courier Delivery orders, and sends SMSlenz tracking SMS.
 */
export async function POST(req: NextRequest) {
  const receivedAt = new Date().toISOString();
  let rawText = '';

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': 'application/json',
  };

  try {
    rawText = await req.text();

    const topicHeader = (
      req.headers.get('x-wc-webhook-topic') ||
      req.headers.get('x-wc-webhook-event') ||
      'order.created'
    ).toLowerCase();

    const signatureHeader = req.headers.get('x-wc-webhook-signature');

    const mongoConfig = await readServerApiConfigFromMongo();
    const apiConfig = { ...(await getApiConfig()), ...(mongoConfig || {}) };
    const effectiveSecret = (
      process.env.WC_WEBHOOK_SECRET ||
      apiConfig.woocommerceWebhookSecret ||
      ''
    ).trim();

    // Parse incoming payload safely (JSON or WooCommerce form-urlencoded ping)
    let parsedData: any = {};
    try {
      parsedData = JSON.parse(rawText);
    } catch {
      try {
        const urlParams = new URLSearchParams(rawText);
        const obj: any = {};
        urlParams.forEach((v, k) => {
          obj[k] = v;
        });
        parsedData = obj;
      } catch {
        parsedData = { raw: rawText };
      }
    }

    const isPing =
      topicHeader.includes('ping') ||
      parsedData.webhook_id !== undefined ||
      parsedData.ping !== undefined ||
      (parsedData.status === 'active' && !parsedData.id && !parsedData.billing);

    const sigCheck = verifyWebhookSignature(rawText, signatureHeader, effectiveSecret);
    if (!sigCheck.valid) {
      const rejectedEvent: WebhookEvent = {
        id: `evt-sig-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        source: 'woocommerce',
        event: `${topicHeader} (signature_rejected)`,
        status: 'failed',
        rawPayload: { topic: topicHeader, algorithm: sigCheck.algorithm },
        receivedAt,
        errorMessage: sigCheck.reason,
      };
      saveServerWebhookEvent(rejectedEvent);
      await saveWebhookEvent(rejectedEvent);

      return NextResponse.json(
        {
          success: false,
          error: sigCheck.reason,
          signatureVerification: sigCheck,
          receivedAt,
        },
        { status: 401, headers: corsHeaders }
      );
    }

    // -------------------------------------------------------------------------
    // Handle WooCommerce Webhook Ping / Handshake verification test
    // -------------------------------------------------------------------------
    if (isPing) {
      const pingEvent: WebhookEvent = {
        id: `evt-ping-${Date.now()}`,
        source: 'woocommerce',
        event: 'webhook.ping',
        status: 'success',
        rawPayload: parsedData,
        receivedAt,
      };

      saveServerWebhookEvent(pingEvent);
      await saveWebhookEvent(pingEvent);

      broadcastLiveUpdate({
        type: 'webhook_ping',
        event: pingEvent,
      });

      return NextResponse.json(
        {
          success: true,
          message:
            'WooCommerce Webhook Ping verified. WOWTEK Pro listener is active and ready for live orders.',
          secretVerified: sigCheck.signatureVerified,
          signatureStatus: sigCheck.reason,
          timestamp: receivedAt,
        },
        { headers: corsHeaders }
      );
    }

    const { rawOrderObj, isMinimalPayload } = normalizeIncomingWebhookOrder(parsedData, topicHeader);

    if (
      rawOrderObj?.id === undefined &&
      rawOrderObj?.order_id === undefined &&
      rawOrderObj?.number === undefined
    ) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invalid WooCommerce webhook payload: missing order ID.',
          receivedAt,
        },
        { status: 400, headers: corsHeaders }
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
    const failedEvent: WebhookEvent = {
      id: `evt-err-${Date.now()}`,
      source: 'woocommerce',
      event: 'order.parse_error',
      status: 'failed',
      rawPayload: { error: err?.message, rawText: rawText.slice(0, 1000) },
      receivedAt,
      errorMessage: err?.message || 'Error processing WooCommerce payload',
    };

    saveServerWebhookEvent(failedEvent);
    await saveWebhookEvent(failedEvent);

    broadcastLiveUpdate({
      type: 'webhook_error',
      event: failedEvent,
    });

    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Failed to process WooCommerce webhook payload',
        receivedAt,
      },
      { status: 400, headers: corsHeaders }
    );
  }
}

/**
 * GET /api/webhooks/woocommerce
 * Status, instructions, and ping test info
 */
export async function GET() {
  const mongoConfig = await readServerApiConfigFromMongo();
  const config = { ...(await getApiConfig()), ...(mongoConfig || {}) };

  return NextResponse.json(
    {
      status: 'online',
      service: 'WOWTEK Pro WooCommerce Webhook Listener',
      version: '5.0.0 (Delivery-Method-Based Trans Express + Post-DB SMSlenz)',
      listenerUrl: '/api/webhooks/woocommerce',
      configuredStoreUrl:
        resolveWooRestCredentials(config).wcUrl || config.woocommerceUrl || 'not_configured',
      webhookSecretConfigured: Boolean(
        process.env.WC_WEBHOOK_SECRET || config.woocommerceWebhookSecret
      ),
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
