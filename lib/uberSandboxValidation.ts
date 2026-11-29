import { NextRequest, NextResponse } from 'next/server';
import {
  acceptUberEatsOrder,
  activateUberStoreIntegration,
  denyUberEatsOrder,
  getUberAccessTokenAttempt,
  getUberCredentialState,
  getUberEatsOrderDetails,
  getUberStoreIntegrationDetails,
  getUberStoreStatus,
  markUberEatsOrderReady,
  removeUberStoreIntegration,
  resolveUberConfigurationAsync,
  resolveUberEnvironment,
  resolveUberOrderFulfillmentIssues,
  setUberStoreStatus,
  updateUberOrderDeliveryPartnerCount,
  updateUberOrderReadyTime,
  updateUberStoreIntegration,
  updateUberStorePrepTime,
  type UberApiCallResult,
  type UberFulfillmentIssueInput,
} from '@/lib/uberClient';

const DEFAULT_STORE_ID = (
  process.env.UBER_STORE_ID ||
  process.env.UBER_SANDBOX_STORE_ID ||
  'ba8761b9-5679-4bcd-845d-8b0baacf9e5d'
).trim();

export type UberSandboxTestResult = {
  feature: string;
  method: string;
  path: string;
  status: number | string;
  ok: boolean;
  response?: unknown;
  error?: string;
};

export async function getUberSandboxStatus() {
  const resolved = await resolveUberConfigurationAsync();
  const activeState = await getUberCredentialState();
  const defaultStoreId = resolved.storeId || DEFAULT_STORE_ID;

  return NextResponse.json({
    environment: resolved.baseUrl,
    activeRuntimeEnvironment: resolved.env,
    activeBaseUrl: activeState.baseUrl,
    tokenUrl: activeState.tokenUrl,
    tokenConfigured: activeState.hasCredentials,
    secretConfigured: activeState.secretConfigured,
    authSourceMode: activeState.authSourceMode,
    credentialSource: activeState.credentialSource,
    credentialPair: activeState.credentialPair,
    clientIdPreview: activeState.clientIdPreview,
    partialWarning: activeState.partialWarning,
    envOverridesMongo: activeState.envOverridesMongo,
    conflictWarning: activeState.conflictWarning,
    defaultStoreIdConfigured: Boolean(defaultStoreId),
    defaultStoreId: defaultStoreId || undefined,
    ...(resolved.env !== 'sandbox'
      ? {
          runtimeWarning:
            'Runtime is currently resolving to PRODUCTION for order actions; switch Environment to Sandbox if using the Test Store.',
        }
      : {}),
  });
}

async function runSingleFeatureValidation(body: {
  feature: string;
  storeId?: string;
  store_id?: string;
  orderId?: string;
  order_id?: string;
  host?: string;
  integrator_store_id?: string;
  integrator_brand_id?: string;
  default_prep_time?: number;
  delivery_partner_count?: number;
  ready_for_pickup_time?: string;
  fulfillment_issues?: UberFulfillmentIssueInput[];
  environment?: 'sandbox' | 'production';
}) {
  const resolved = await resolveUberConfigurationAsync(
    body.environment ? { explicitEnv: body.environment } : undefined
  );
  const feature = String(body.feature || 'store_status').trim();
  const storeId = String(body.storeId || body.store_id || resolved.storeId || DEFAULT_STORE_ID).trim();
  const orderId = String(body.orderId || body.order_id || '').trim();
  const integratorStoreId = (body.integrator_store_id || 'WOWTEK-CENTRAL-HUB').trim();
  const integratorBrandId = (body.integrator_brand_id || 'WOWTEK-OMS').trim();
  const targetEnv = body.environment ? resolveUberEnvironment(body.environment === 'sandbox') : resolved.env;
  const targetSandbox = targetEnv === 'sandbox';
  const preferredHost = String(body.host || '').trim().replace(/\/+$/, '') || undefined;

  if (feature === 'test_ping') {
    const auth = await getUberAccessTokenAttempt(targetSandbox, { forceRefresh: true });
    if (!auth.ok || !auth.token) {
      const errStatus = auth.status || 401;
      return NextResponse.json(
        {
          ok: false,
          status: errStatus,
          oauthOk: false,
          error: 'Failed to get Uber OAuth token',
          reason: auth.error,
          environment: auth.env || targetEnv,
          tokenUrl: auth.tokenUrl,
          baseUrl: auth.baseUrl,
          hasCredentials: auth.hasCredentials,
          credentialSource: auth.credentialSource,
          credentialPair: auth.credentialPair,
          clientIdPreview: auth.clientIdPreview,
          envOverridesMongo: auth.envOverridesMongo,
          conflictWarning: auth.conflictWarning,
          details: auth.details,
        },
        { status: errStatus }
      );
    }
  }

  let callRes: UberApiCallResult | null = null;

  if (feature === 'store_status' || feature === 'test_ping') {
    callRes = await getUberStoreStatus(storeId, { isSandbox: targetSandbox, preferredHost });
  } else if (feature === 'stores_list') {
    const auth = await getUberAccessTokenAttempt(targetSandbox, { requiredScope: 'eats.store' });
    if (!auth.ok || !auth.token) {
      return NextResponse.json(
        {
          ok: false,
          status: auth.status || 401,
          oauthOk: false,
          error: auth.error || 'Failed to get Uber OAuth token',
          environment: auth.env || targetEnv,
        },
        { status: auth.status || 401 }
      );
    }
    const base = preferredHost || auth.baseUrl || resolved.baseUrl;
    const endpoint = `${base}/v1/eats/stores`;
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    });
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    return NextResponse.json(
      {
        ok: res.ok,
        oauthOk: true,
        status: res.status,
        feature,
        environment: auth.env || targetEnv,
        storeId,
        endpoint,
        tokenUrl: auth.tokenUrl,
        credentialSource: auth.credentialSource,
        clientIdPreview: auth.clientIdPreview,
        data: parsed,
      },
      { status: res.ok ? 200 : res.status }
    );
  } else if (feature === 'set_store_online') {
    callRes = await setUberStoreStatus(storeId, 'ONLINE', { isSandbox: targetSandbox, preferredHost });
  } else if (feature === 'set_store_paused') {
    callRes = await setUberStoreStatus(storeId, 'PAUSED', {
      isSandbox: targetSandbox,
      preferredHost,
      reason: 'Paused via WOWTEK OMS validation control',
    });
  } else if (feature === 'update_prep_time') {
    callRes = await updateUberStorePrepTime(storeId, Number(body.default_prep_time) || 15, {
      isSandbox: targetSandbox,
      preferredHost,
    });
  } else if (feature === 'get_integration') {
    callRes = await getUberStoreIntegrationDetails(storeId, {
      isSandbox: targetSandbox,
      preferredHost,
    });
  } else if (feature === 'activate_integration') {
    callRes = await activateUberStoreIntegration(
      storeId,
      {
        is_order_manager: true,
        pos_integration_enabled: true,
        integrator_store_id: integratorStoreId,
        integrator_brand_id: integratorBrandId,
      },
      { isSandbox: targetSandbox, preferredHost }
    );
  } else if (feature === 'update_integration') {
    callRes = await updateUberStoreIntegration(
      storeId,
      {
        is_order_manager: true,
        pos_integration_enabled: true,
        integrator_store_id: integratorStoreId,
        integrator_brand_id: integratorBrandId,
      },
      { isSandbox: targetSandbox, preferredHost }
    );
  } else if (feature === 'remove_integration') {
    callRes = await removeUberStoreIntegration(storeId, {
      isSandbox: targetSandbox,
      preferredHost,
    });
  } else if (feature === 'get_order') {
    if (!orderId) {
      return NextResponse.json({ ok: false, error: 'orderId is required for get_order' }, { status: 400 });
    }
    callRes = await getUberEatsOrderDetails(orderId, { isSandbox: targetSandbox });
  } else if (feature === 'update_dmc') {
    if (!orderId) {
      return NextResponse.json({ ok: false, error: 'orderId is required for update_dmc' }, { status: 400 });
    }
    callRes = await updateUberOrderDeliveryPartnerCount(
      orderId,
      Number(body.delivery_partner_count) || 1,
      { isSandbox: targetSandbox }
    );
  } else if (feature === 'update_ready_time') {
    if (!orderId) {
      return NextResponse.json({ ok: false, error: 'orderId is required for update_ready_time' }, { status: 400 });
    }
    const iso = body.ready_for_pickup_time || new Date(Date.now() + 15 * 60_000).toISOString();
    callRes = await updateUberOrderReadyTime(orderId, iso, { isSandbox: targetSandbox });
  } else if (feature === 'resolve_fulfillment') {
    if (!orderId) {
      return NextResponse.json(
        { ok: false, error: 'orderId is required for resolve_fulfillment' },
        { status: 400 }
      );
    }
    const issues: UberFulfillmentIssueInput[] =
      Array.isArray(body.fulfillment_issues) && body.fulfillment_issues.length > 0
        ? body.fulfillment_issues
        : [
            {
              fulfillment_issue_type: 'OUT_OF_ITEM',
              fulfillment_action_type: 'REMOVE_ITEM',
              root_item: { id: 'validation-item-1' },
            },
          ];
    callRes = await resolveUberOrderFulfillmentIssues(orderId, issues, {
      isSandbox: targetSandbox,
    });
  } else {
    return NextResponse.json({ ok: false, error: `Unknown feature: ${feature}` }, { status: 400 });
  }

  const httpStatus = callRes.ok
    ? 200
    : callRes.status >= 400 && callRes.status < 600
    ? callRes.status
    : 502;

  return NextResponse.json(
    {
      ok: callRes.ok,
      oauthOk: callRes.status !== 401 && callRes.status !== 403,
      status: callRes.status,
      feature,
      environment: callRes.env || targetEnv,
      storeId,
      endpoint: callRes.url,
      tokenUrl: callRes.tokenUrl,
      credentialSource: callRes.credentialSource,
      clientIdPreview: callRes.clientIdPreview,
      error: callRes.error,
      data: callRes.data ?? callRes.uberResponse,
    },
    { status: httpStatus }
  );
}

export async function runUberSandboxValidation(req: NextRequest) {
  let body: {
    feature?: string;
    storeId?: string;
    store_id?: string;
    orderId?: string;
    order_id?: string;
    integration_id?: string;
    integrator_store_id?: string;
    integrator_brand_id?: string;
    default_prep_time?: number;
    delivery_partner_count?: number;
    ready_for_pickup_time?: string;
    fulfillment_issues?: UberFulfillmentIssueInput[];
    host?: string;
    run_cancel?: boolean;
    run_deprovision?: boolean;
    environment?: 'sandbox' | 'production';
  } = {};

  try {
    body = await req.json();
  } catch {
    body = {};
  }

  if (body.feature) {
    return runSingleFeatureValidation({
      feature: body.feature,
      storeId: body.storeId,
      store_id: body.store_id,
      orderId: body.orderId,
      order_id: body.order_id,
      host: body.host,
      integrator_store_id: body.integrator_store_id,
      integrator_brand_id: body.integrator_brand_id,
      default_prep_time: body.default_prep_time,
      delivery_partner_count: body.delivery_partner_count,
      ready_for_pickup_time: body.ready_for_pickup_time,
      fulfillment_issues: body.fulfillment_issues,
      environment: body.environment,
    });
  }

  const resolved = await resolveUberConfigurationAsync(
    body.environment ? { explicitEnv: body.environment } : undefined
  );
  const targetSandbox = resolved.env === 'sandbox';
  const baseUrl = (body.host || resolved.baseUrl).trim().replace(/\/+$/, '');
  const auth = await getUberAccessTokenAttempt(targetSandbox);

  if (!auth.ok || !auth.token) {
    return NextResponse.json(
      {
        error: auth.error || 'Uber OAuth credentials are not configured cleanly.',
        status: auth.status || 401,
        environment: auth.env || resolved.env,
        tokenUrl: auth.tokenUrl,
        credentialSource: auth.credentialSource,
        conflictWarning: auth.conflictWarning,
      },
      { status: auth.status || 400 }
    );
  }

  const storeId = (body.store_id || body.storeId || resolved.storeId || DEFAULT_STORE_ID).trim();
  const orderId = (body.order_id || body.orderId || '').trim();
  const integratorStoreId = (
    body.integrator_store_id ||
    body.integration_id ||
    'WOWTEK-CENTRAL-HUB'
  ).trim();
  const integratorBrandId = (body.integrator_brand_id || 'WOWTEK-OMS').trim();
  const runCancel = Boolean(body.run_cancel);
  const runDeprovision = Boolean(body.run_deprovision);

  const results: UberSandboxTestResult[] = [];
  const pushResult = (feature: string, method: string, path: string, res: { ok: boolean; status: number; uberResponse?: unknown; data?: unknown; error?: string }) => {
    results.push({
      feature,
      method,
      path,
      status: res.status,
      ok: res.ok,
      response: res.data ?? res.uberResponse,
      ...(res.error ? { error: res.error } : {}),
    });
  };

  if (storeId) {
    const encStore = encodeURIComponent(storeId);
    pushResult('Retrieve Store Status', 'GET', `/v1/eats/store/${encStore}/status`, await getUberStoreStatus(storeId, { isSandbox: targetSandbox, preferredHost: baseUrl }));
    pushResult('Set Store Status', 'POST', `/v1/eats/store/${encStore}/status`, await setUberStoreStatus(storeId, 'ONLINE', { isSandbox: targetSandbox, preferredHost: baseUrl }));
    pushResult('Update Prep Time', 'POST', `/v1/eats/store/${encStore}/prep-time`, await updateUberStorePrepTime(storeId, 15, { isSandbox: targetSandbox, preferredHost: baseUrl }));
    pushResult(
      'Activate Integration',
      'POST',
      `/v1/eats/stores/${encStore}/pos_data`,
      await activateUberStoreIntegration(
        storeId,
        {
          is_order_manager: true,
          pos_integration_enabled: true,
          integrator_store_id: integratorStoreId,
          integrator_brand_id: integratorBrandId,
        },
        { isSandbox: targetSandbox, preferredHost: baseUrl }
      )
    );
    pushResult('Get Integration Details', 'GET', `/v1/eats/stores/${encStore}/pos_data`, await getUberStoreIntegrationDetails(storeId, { isSandbox: targetSandbox, preferredHost: baseUrl }));
    pushResult(
      'Update Integration Details',
      'PATCH',
      `/v1/eats/stores/${encStore}/pos_data`,
      await updateUberStoreIntegration(
        storeId,
        {
          is_order_manager: true,
          pos_integration_enabled: true,
          integrator_store_id: integratorStoreId,
          integrator_brand_id: integratorBrandId,
        },
        { isSandbox: targetSandbox, preferredHost: baseUrl }
      )
    );

    if (runDeprovision) {
      pushResult('Remove Integration', 'DELETE', `/v1/eats/stores/${encStore}/pos_data`, await removeUberStoreIntegration(storeId, { isSandbox: targetSandbox, preferredHost: baseUrl }));
    }
  } else {
    results.push({
      feature: 'Store & Integration Endpoints',
      method: 'SKIPPED',
      path: '/v1/eats/stores/...',
      status: 'MISSING_STORE_ID',
      ok: false,
      error: 'Store UUID is required.',
    });
  }

  if (orderId) {
    const encOrder = encodeURIComponent(orderId);
    pushResult('Get Order Details', 'GET', `/v2/eats/order/${encOrder}`, await getUberEatsOrderDetails(orderId, { isSandbox: targetSandbox }));
    pushResult('Accept Order', 'POST', `/v1/eats/orders/${encOrder}/accept_pos_order`, await acceptUberEatsOrder(orderId, { isSandbox: targetSandbox }));
    pushResult('Update Delivery Partner Count', 'POST', `/v1/delivery/order/${encOrder}/update-delivery-partner-count`, await updateUberOrderDeliveryPartnerCount(orderId, 1, { isSandbox: targetSandbox }));
    pushResult('Update Order Ready Time', 'POST', `/v1/delivery/order/${encOrder}/update-ready-time`, await updateUberOrderReadyTime(orderId, new Date(Date.now() + 15 * 60_000).toISOString(), { isSandbox: targetSandbox }));
    pushResult('Mark Order Ready', 'POST', `/v1/delivery/order/${encOrder}/ready`, await markUberEatsOrderReady(orderId, { isSandbox: targetSandbox }));

    if (runCancel) {
      pushResult('Deny / Cancel Order', 'POST', `/v1/eats/orders/${encOrder}/deny_pos_order`, await denyUberEatsOrder(orderId, { reason: 'POS_NOT_READY', explanation: 'Validation test cancellation', isSandbox: targetSandbox }));
    }
  } else {
    results.push({
      feature: 'Order Endpoints',
      method: 'SKIPPED',
      path: '/v1/eats/orders/...',
      status: 'MISSING_ORDER_ID',
      ok: false,
      error: 'Sandbox order UUID (order_id) was not provided.',
    });
  }

  return NextResponse.json({
    environment: `${resolved.env} (${baseUrl})`,
    tokenUrl: auth.tokenUrl,
    credentialSource: auth.credentialSource,
    clientIdPreview: auth.clientIdPreview,
    tested_at: new Date().toISOString(),
    results,
  });
}
