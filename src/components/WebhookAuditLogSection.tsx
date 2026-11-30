'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Globe,
  Radio,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Code,
  Copy,
  Check,
  Truck,
  MessageSquare,
  RefreshCw,
  Trash2,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  X,
  Play,
  Zap,
  Key,
} from 'lucide-react';
import { Order, OrderStatus, TransExpressWaybill, WebhookEvent } from '@/types';
import { OrderActionCell, type OrderActionType } from './OrderActionCell';
import { getRawUberOrderStatus, isUberItem, isWooItem } from '@/lib/orderFilters';

interface WebhookAuditLogSectionProps {
  events: WebhookEvent[];
  orders?: Order[];
  waybills?: TransExpressWaybill[];
  onRefreshEvents?: () => void;
  onClearEvents?: () => void;
  onTriggerTestOrder?: (status?: 'processing' | 'pending') => Promise<void>;
  title?: string;
  subtitle?: string;
  compact?: boolean;
  onNavigateTab?: (tab: string) => void;
  onOrderStatusSync?: (rawOrder: any, nextStatus: OrderStatus) => void;
}

const normalizeOrderKey = (val: unknown): string =>
  String(val || '')
    .replace(/^#/, '')
    .trim()
    .toLowerCase();

const extractNormalizedOrderKeys = (item: any): string[] => {
  const rawVals = [
    item?.id,
    item?._id,
    item?.orderId,
    item?._id ? String(item._id) : undefined,
    item?.order_id,
    item?.uberOrderId,
    item?.uber_order_id,
    item?.orderNumber,
    item?.invoiceNumber,
    item?.invoiceRef,
    item?.reference,
    item?.display_id,
    item?.eventId,
  ];
  const keys: string[] = [];
  for (const val of rawVals) {
    const norm = normalizeOrderKey(val);
    if (!norm) continue;
    keys.push(norm);
    const strippedUber = norm.replace(/^uber-/i, '');
    if (strippedUber && strippedUber !== norm) keys.push(strippedUber);
  }
  return keys;
};

export const WebhookAuditLogSection: React.FC<WebhookAuditLogSectionProps> = ({
  events,
  orders = [],
  waybills = [],
  onRefreshEvents,
  onClearEvents,
  onTriggerTestOrder,
  title = 'Incoming Webhook Events & Transaction Audit Log',
  subtitle = 'Authoritative WooCommerce verification active: Processing & Completed paid/COD orders sync into OMS and book Trans Express by shipping method.',
  compact = false,
  onNavigateTab,
  onOrderStatusSync,
}) => {
  const [selectedEventForPayload, setSelectedEventForPayload] = useState<WebhookEvent | null>(null);
  const [liveEvents, setLiveEvents] = useState<WebhookEvent[]>(events || []);
  const optimisticEventStatusRef = useRef<Record<string, { status: string; setAt: number }>>({});
  const [copiedPayload, setCopiedPayload] = useState(false);
  const [isSimulating, setIsSimulating] = useState(false);
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [orderActionFeedback, setOrderActionFeedback] = useState<{ message: string; isError: boolean } | null>(null);
  const [orderActionLoadingId, setOrderActionLoadingId] = useState<string | null>(null);
  const inFlightActionKeysRef = useRef<Set<string>>(new Set());

  const getEventTargetOrderId = (order: any): string => {
    const candidates = [
      order?.uber_order_id,
      order?.uberOrderId,
      order?.rawPayload?.meta?.resource_id,
      order?.rawPayload?.order?.id,
      order?.rawPayload?.order_id,
      order?.orderId,
      order?.order_id,
      order?.eventId,
      order?.orderNumber,
      order?.invoiceNumber,
      order?.id,
      order?._id,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const exactUuid = candidates.find((c) => uuidRegex.test(c));
    return exactUuid || candidates[0] || '';
  };

  useEffect(() => {
    const overrides = optimisticEventStatusRef.current;
    const now = Date.now();
    for (const [k, entry] of Object.entries(overrides)) {
      if (!entry || now - entry.setAt > 4000) {
        delete overrides[k];
      }
    }
    if (!overrides || Object.keys(overrides).length === 0) {
      setLiveEvents(events || []);
      return;
    }
    setLiveEvents(
      (events || []).map((ev) => {
        const keys = extractNormalizedOrderKeys(ev);
        const match = keys.find((k) => overrides[k]);
        if (!match) return ev;
        const entry = overrides[match];
        const serverStatus = String((ev as any).uberStatus || ev.orderStatus || '').trim().toUpperCase();
        if (serverStatus === String(entry.status).trim().toUpperCase()) {
          delete overrides[match];
          return ev;
        }
        return {
          ...ev,
          orderStatus: entry.status,
          uberStatus: entry.status,
        } as WebhookEvent;
      })
    );
  }, [events]);

  // ඕනෑම තැනක (Table හෝ Card) Accept / Ready / Cancel — Uber Eats confirm වූ පසු පමණක් status update වේ
  const handleOrderAction = async (
    action: 'accept' | 'ready' | 'cancel' | 'ACCEPT' | 'READY' | 'CANCEL',
    order: {
      uber_order_id?: string;
      uberOrderId?: string;
      orderId?: string;
      order_id?: string;
      orderNumber?: string;
      invoiceNumber?: string;
      invoiceRef?: string;
      reference?: string;
      eventId?: string;
      id?: string;
      _id?: string;
      display_id?: string;
      storeId?: string;
      externalStoreId?: string;
    },
    reason?: string,
    e?: React.SyntheticEvent
  ) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();

    const targetOrderId = getEventTargetOrderId(order).replace(/^#/, '');
    const targetKeys = extractNormalizedOrderKeys(order);
    const normalizedAction = action.toUpperCase() as 'ACCEPT' | 'READY' | 'CANCEL';

    if (!targetOrderId && targetKeys.length === 0) {
      console.error('Missing order ID for action:', order);
      setOrderActionFeedback({
        message: 'Valid Uber Eats Order ID not found for this order.',
        isError: true,
      });
      setTimeout(() => setOrderActionFeedback(null), 5000);
      return;
    }

    const lockKeys = Array.from(
      new Set([targetOrderId.toLowerCase(), ...targetKeys].filter(Boolean))
    );
    if (lockKeys.some((k) => inFlightActionKeysRef.current.has(k))) {
      return;
    }

    for (const k of lockKeys) {
      inFlightActionKeysRef.current.add(k);
    }
    setOrderActionLoadingId(targetOrderId);

    try {
      const res = await fetch('/api/orders/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: targetOrderId,
          action: normalizedAction,
          reason,
          storeId: order.storeId || order.externalStoreId,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data?.synced) {
        const errCode = data?.uberStatusCode || data?.uberStatus || res.status;
        const errMsg =
          data?.uberError ||
          data?.error ||
          data?.message ||
          `Uber Eats rejected ${normalizedAction} request.`;

        console.error('[Uber Eats Webhook Action Failed]:', {
          action: normalizedAction,
          orderId: targetOrderId,
          httpStatus: res.status,
          uberStatusCode: errCode,
          error: errMsg,
          response: data,
        });

        setOrderActionFeedback({
          message: `Uber Eats Error (${errCode}): ${errMsg}`,
          isError: true,
        });
        setTimeout(() => setOrderActionFeedback(null), 7000);
        return;
      }

      const confirmedStatus: OrderStatus = (
        data?.status ||
        data?.nextStatus ||
        (normalizedAction === 'ACCEPT'
          ? 'ACCEPTED'
          : normalizedAction === 'READY'
          ? 'READY_FOR_PICKUP'
          : 'CANCELLED')
      ) as OrderStatus;

      const nowMs = Date.now();
      for (const k of targetKeys) {
        optimisticEventStatusRef.current[k] = { status: confirmedStatus, setAt: nowMs };
      }

      const matchesTarget = (item: any) => {
        if (item === order) return true;
        const itemKeys = extractNormalizedOrderKeys(item);
        return itemKeys.some((k) => targetKeys.includes(k));
      };

      setLiveEvents((prev) =>
        (prev || []).map((item) =>
          matchesTarget(item)
            ? ({
                ...item,
                orderStatus: confirmedStatus,
                uberStatus: confirmedStatus,
              } as WebhookEvent)
            : item
        )
      );

      if (onOrderStatusSync) {
        onOrderStatusSync(order, confirmedStatus);
      }

      void onRefreshEvents?.();

      setOrderActionFeedback({
        message:
          data?.message ||
          `Order ${normalizedAction === 'CANCEL' ? 'cancelled' : `${normalizedAction.toLowerCase()}ed`} on Uber Eats!`,
        isError: false,
      });
      setTimeout(() => setOrderActionFeedback(null), 4000);
    } catch (err: unknown) {
      const networkMsg =
        err instanceof Error ? err.message : 'Network error communicating with server.';
      console.error('[Uber Eats Webhook Action Exception]:', err);
      setOrderActionFeedback({
        message: `Order action failed: ${networkMsg}`,
        isError: true,
      });
      setTimeout(() => setOrderActionFeedback(null), 6000);
    } finally {
      for (const k of lockKeys) {
        inFlightActionKeysRef.current.delete(k);
      }
      setOrderActionLoadingId((curr) => (curr === targetOrderId ? null : curr));
    }
  };

  const handleCopyPayload = (payload: any) => {
    navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    setCopiedPayload(true);
    setTimeout(() => setCopiedPayload(false), 2000);
  };

  const handleCopyWebhookUrl = () => {
    const url = typeof window !== 'undefined' ? `${window.location.origin}/api/webhooks/woocommerce` : '/api/webhooks/woocommerce';
    navigator.clipboard.writeText(url);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  const handleCopySecret = () => {
    setCopiedSecret(true);
    setTimeout(() => setCopiedSecret(false), 2000);
  };

  const handleRunTestOrder = async (status: 'processing' | 'pending' = 'processing') => {
    if (!onTriggerTestOrder) return;
    setIsSimulating(true);
    try {
      await onTriggerTestOrder(status);
    } finally {
      setIsSimulating(false);
    }
  };

  const isWooFeed = /woo/i.test(title || '');
  const safeEvents = (liveEvents || []).filter((e) => (isWooFeed ? isWooItem(e) : true));

  const resolveEffectiveEventState = (evt: WebhookEvent) => {
    const evtInv = normalizeOrderKey(evt.invoiceNumber);
    const evtOrdId = normalizeOrderKey(evt.orderId);
    const evtWcId = evtInv.replace(/^wt-wc-/, '').replace(/^ord-wc-/, '');

    const matchedOrder = (orders || []).find((o) => {
      const oInv = normalizeOrderKey(o.invoiceNumber);
      const oId = normalizeOrderKey(o.id);
      const oWc = normalizeOrderKey(o.wcOrderId);
      return (
        (evtOrdId && (oId === evtOrdId || oInv === evtOrdId)) ||
        (evtInv && (oInv === evtInv || oId === evtInv)) ||
        (evtWcId && oWc === evtWcId)
      );
    });

    const matchedWaybill = (waybills || []).find((w) => {
      if (w.status === 'Failed') return false;
      const wOrdId = normalizeOrderKey(w.orderId);
      const wWc = normalizeOrderKey(w.wcOrderId);
      const wTrk = normalizeOrderKey(w.trackingNumber);
      const ordTrk = normalizeOrderKey(matchedOrder?.waybillNumber || evt.waybillNumber);
      return (
        (matchedOrder && (wOrdId === normalizeOrderKey(matchedOrder.id) || wOrdId === normalizeOrderKey(matchedOrder.invoiceNumber))) ||
        (evtOrdId && wOrdId === evtOrdId) ||
        (evtInv && wOrdId === evtInv) ||
        (evtWcId && wWc === evtWcId) ||
        (ordTrk && wTrk === ordTrk)
      );
    });

    const effectiveTracking =
      matchedWaybill?.trackingNumber ||
      (matchedOrder?.waybillGenerated ? matchedOrder?.waybillNumber : undefined) ||
      evt.waybillNumber;

    const effectiveCourierStatus =
      matchedOrder?.courierStatus ||
      evt.courierStatus ||
      (effectiveTracking ? 'BOOKED' : undefined);

    const effectiveWaybillError = effectiveTracking
      ? undefined
      : matchedOrder?.waybillError || evt.waybillError;

    const effectiveSmsSent = Boolean(
      matchedWaybill?.smsStatus === 'SENT' ||
        matchedOrder?.smsConfirmationSent ||
        matchedOrder?.smsStatus === 'SENT' ||
        evt.smsSent
    );
    const effectiveSmsStatus =
      matchedWaybill?.smsStatus || matchedOrder?.smsStatus || evt.smsStatus;
    const effectiveSmsCampaignId =
      matchedWaybill?.smsCampaignId ||
      matchedOrder?.smsCampaignId ||
      evt.smsCampaignId ||
      evt.smsMessageId;

    const isResolvedTerminal =
      effectiveCourierStatus === 'COURIER_NOT_REQUIRED' ||
      matchedOrder?.status === 'Cancelled' ||
      matchedOrder?.status === 'Returned' ||
      evt.resolvedOrderStatus === 'Cancelled' ||
      evt.resolvedOrderStatus === 'Returned';

    const effectiveSkipped =
      !effectiveTracking &&
      !isResolvedTerminal &&
      effectiveCourierStatus !== 'MANUAL_REVIEW' &&
      (evt.status === 'skipped' || effectiveCourierStatus === 'PENDING_PAYMENT');

    const effectiveSuccess =
      Boolean(effectiveTracking) ||
      isResolvedTerminal ||
      (evt.status === 'success' && !effectiveSkipped);

    const isReconciled =
      Boolean(evt.reconciledAt) ||
      (evt.status === 'skipped' && (Boolean(effectiveTracking) || isResolvedTerminal));

    return {
      matchedOrder,
      matchedWaybill,
      effectiveTracking,
      effectiveCourierStatus,
      effectiveWaybillError,
      effectiveSmsSent,
      effectiveSmsStatus,
      effectiveSmsCampaignId,
      isResolvedTerminal,
      effectiveSkipped,
      effectiveSuccess,
      isReconciled,
    };
  };

  const filteredEvents = safeEvents.filter((e) => {
    if (!e) return false;
    const eff = resolveEffectiveEventState(e);
    if (filterStatus === 'all') return true;
    if (filterStatus === 'processing' || filterStatus === 'success') return eff.effectiveSuccess;
    if (filterStatus === 'skipped') return eff.effectiveSkipped;
    if (filterStatus === 'failed') return e.status === 'failed' || Boolean(eff.effectiveWaybillError);
    return true;
  });

  const skippedCount = safeEvents.filter((e) => e && resolveEffectiveEventState(e).effectiveSkipped).length;
  const processedCount = safeEvents.filter((e) => e && resolveEffectiveEventState(e).effectiveSuccess).length;

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-sm">
      {/* Header Bar */}
      <div className="p-4 sm:p-5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="relative flex items-center justify-center">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse"></span>
            </div>
            <h3 className="text-sm sm:text-base font-bold text-[var(--text-primary)] tracking-tight flex items-center gap-2">
              <Globe className="w-4 h-4 text-[var(--accent-primary)]" />
              {title}
            </h3>
            <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-medium bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]">
              Live Listener Active
            </span>
            <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-medium bg-[var(--bg-surface)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
              Policy: Verified Payment + Shipping Method
            </span>
          </div>
          <p className="text-xs text-[var(--text-secondary)] mt-1">{subtitle}</p>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleCopyWebhookUrl}
            className="px-3 py-1.5 bg-[var(--bg-surface)] hover:opacity-90 border border-[var(--border-subtle)] rounded-xl text-xs font-mono text-[var(--text-primary)] transition-all flex items-center gap-1.5 cursor-pointer"
            title="Copy Public WooCommerce Webhook URL"
          >
            {copiedUrl ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-[var(--accent-primary)]" />}
            <span>{copiedUrl ? 'Copied URL!' : '/api/webhooks/woocommerce'}</span>
          </button>

          <button
            type="button"
            onClick={handleCopySecret}
            className="px-3 py-1.5 bg-[var(--bg-surface)] hover:opacity-90 border border-[var(--border-subtle)] rounded-xl text-xs font-mono text-[var(--text-primary)] transition-all flex items-center gap-1.5 cursor-pointer"
            title="Manage WooCommerce Webhook Signing Secret in Integrations Hub"
          >
            {copiedSecret ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Key className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />}
            <span>{copiedSecret ? 'Configured on Server' : 'Secret: Managed in Integrations'}</span>
          </button>

          {onTriggerTestOrder && (
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => handleRunTestOrder('processing')}
                disabled={isSimulating}
                className="px-3 py-1.5 bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] disabled:opacity-50 text-white rounded-xl text-xs font-semibold shadow-sm flex items-center gap-1.5 transition-all cursor-pointer active:scale-95"
                title="Test order with status 'processing' (triggers TE waybill + SMS)"
              >
                {isSimulating ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Zap className="w-3.5 h-3.5" />
                )}
                <span>Test &apos;Processing&apos; Order</span>
              </button>

              <button
                onClick={() => handleRunTestOrder('pending')}
                disabled={isSimulating}
                className="px-3 py-1.5 bg-[var(--badge-pending-bg)] hover:opacity-90 disabled:opacity-50 text-[var(--badge-pending-text)] border border-[var(--border-subtle)] rounded-xl text-xs font-medium shadow-sm flex items-center gap-1.5 transition-all cursor-pointer active:scale-95"
                title="Test order with status 'pending' (verifies strict skip filter)"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>Test &apos;Pending&apos; (Skip)</span>
              </button>
            </div>
          )}

          {onRefreshEvents && (
            <button
              onClick={onRefreshEvents}
              className="p-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)] rounded-xl transition-colors cursor-pointer"
              title="Refresh Audit Stream"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          )}

          {onClearEvents && events.length > 0 && (
            <button
              onClick={onClearEvents}
              className="p-2 text-[var(--text-secondary)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-[var(--bg-surface)] rounded-xl transition-colors cursor-pointer"
              title="Reset Audit Log"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="px-4 py-2.5 bg-[var(--bg-app)] border-b border-[var(--border-subtle)] flex items-center gap-2 overflow-x-auto text-xs">
        <span className="text-[var(--text-secondary)] font-medium">Filter Audit Feed:</span>
        <button
          onClick={() => setFilterStatus('all')}
          className={`px-3 py-1 rounded-lg text-xs font-medium transition-all cursor-pointer ${
            filterStatus === 'all'
              ? 'bg-[var(--accent-primary)] text-white shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
          }`}
        >
          All Events ({safeEvents.length})
        </button>
        <button
          onClick={() => setFilterStatus('processing')}
          className={`px-3 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
            filterStatus === 'processing'
              ? 'bg-emerald-600 text-white shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
          }`}
        >
          <CheckCircle2 className="w-3 h-3" />
          <span>Processed ({processedCount})</span>
        </button>
        <button
          onClick={() => setFilterStatus('skipped')}
          className={`px-3 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
            filterStatus === 'skipped'
              ? 'bg-amber-600 text-white shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
          }`}
        >
          <AlertTriangle className="w-3 h-3" />
          <span>Skipped / Pending Payment ({skippedCount})</span>
        </button>
      </div>

      {/* Mobile Card List (Phone UI) */}
      <div className="md:hidden divide-y divide-[var(--border-subtle)]">
        {filteredEvents.length === 0 ? (
          <div className="py-10 px-4 text-center text-xs text-[var(--text-secondary)]">
            Waiting for Incoming WooCommerce Orders...
          </div>
        ) : (
          (filteredEvents || []).slice(0, compact ? 6 : 25).map((evt) => {
            const targetId = getEventTargetOrderId(evt);
            const isUber = isUberItem(evt);
            const uberStatus =
              getRawUberOrderStatus(evt) || (isUber ? 'PENDING_ACCEPTANCE' : '');
            return (
              <div key={`mob-${evt.id}`} className="p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono font-bold text-xs text-[var(--text-primary)]">
                      {evt.invoiceNumber || evt.id}
                    </span>
                    <span className="ml-2 text-[10px] font-mono text-[var(--text-secondary)]">
                      {evt.source}
                    </span>
                  </div>
                  <span className="font-mono font-bold text-xs text-emerald-700 dark:text-emerald-400">
                    {evt.amount !== undefined ? `Rs. ${evt.amount.toLocaleString()}` : '-'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs text-[var(--text-secondary)] truncate">
                    {evt.customerName || 'Listener Ping / System Handshake'}
                  </div>
                  <OrderActionCell
                    orderId={targetId || evt.id}
                    status={uberStatus}
                    loading={Boolean(targetId && orderActionLoadingId === targetId)}
                    isUberOrder={isUber}
                    onAction={(_, actionType: OrderActionType, reason) =>
                      handleOrderAction(
                        actionType.toLowerCase() as 'accept' | 'ready' | 'cancel',
                        evt as any,
                        reason
                      )
                    }
                    onViewJson={() => setSelectedEventForPayload(evt)}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Events Table / Feed (Desktop) */}
      <div className="hidden md:block overflow-x-auto lg:overflow-visible">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] uppercase font-mono text-[10px] tracking-wider">
              <th className="py-2.5 px-4">Timestamp & Event</th>
              <th className="py-2.5 px-4">Order / Invoice Ref</th>
              <th className="py-2.5 px-4">Customer Details</th>
              <th className="py-2.5 px-4 text-right">Order Amount</th>
              <th className="py-2.5 px-4 text-center">Trans Express Waybill</th>
              <th className="py-2.5 px-4 text-center">SMSlenz Confirmation</th>
              <th className="py-2.5 px-4 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)] font-sans text-[var(--text-primary)]">
            {filteredEvents.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-12 text-center text-[var(--text-secondary)]">
                  <div className="flex flex-col items-center justify-center gap-2 max-w-sm mx-auto">
                    <Radio className="w-8 h-8 text-[var(--text-secondary)] opacity-60 animate-pulse" />
                    <p className="font-semibold text-[var(--text-primary)] text-xs">Waiting for Incoming WooCommerce Orders...</p>
                    <p className="text-[11px] text-[var(--text-secondary)]">
                      Strict Filter Active: Orders are only ingested when payment is confirmed and status is &apos;processing&apos;. Pending and on-hold orders are safely skipped.
                    </p>
                    {onTriggerTestOrder && (
                      <div className="flex items-center gap-2 mt-2">
                        <button
                          onClick={() => handleRunTestOrder('processing')}
                          className="px-3 py-1.5 bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <Zap className="w-3.5 h-3.5" />
                          <span>Test &apos;Processing&apos; Order</span>
                        </button>
                        <button
                          onClick={() => handleRunTestOrder('pending')}
                          className="px-3 py-1.5 bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] border border-[var(--border-subtle)] rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <AlertTriangle className="w-3.5 h-3.5" />
                          <span>Test &apos;Pending&apos; Skip</span>
                        </button>
                      </div>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              (filteredEvents || []).slice(0, compact ? 6 : 25).map((evt) => {
                const item = evt;
                const eff = resolveEffectiveEventState(evt);
                const isSuccess = eff.effectiveSuccess;
                const isSkipped = eff.effectiveSkipped;
                const timeStr = new Date(evt.receivedAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                });
                const dateStr = new Date(evt.receivedAt).toLocaleDateString('en-GB');

                return (
                  <tr key={evt.id} className="hover:bg-[var(--bg-subtle)]/50 transition-colors">
                    {/* Timestamp & Source */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--text-primary)]">
                        <Clock className="w-3 h-3 text-[var(--text-secondary)]" />
                        <span>{timeStr}</span>
                        <span className="text-[var(--text-secondary)] text-[10px]">({dateStr})</span>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.2 rounded border ${
                            evt.source === 'woocommerce'
                              ? 'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/70 dark:text-purple-300 dark:border-purple-800'
                              : evt.source === 'pickme'
                              ? 'bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] border-[var(--border-subtle)]'
                              : evt.source === 'ubereats'
                              ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border-[var(--border-subtle)]'
                              : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]'
                          }`}
                        >
                          {evt.source}
                        </span>
                        {evt.branchName && (
                          <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-[var(--bg-subtle)] text-[var(--text-primary)] border border-[var(--border-subtle)]">
                            📍 {evt.branchName}
                          </span>
                        )}
                        <span className="text-[10px] text-[var(--text-secondary)] font-mono truncate max-w-[120px]">
                          {evt.event}
                        </span>
                      </div>
                    </td>

                    {/* Order Reference */}
                    <td className="py-3 px-4">
                      {evt.invoiceNumber ? (
                        <div className="font-mono font-bold text-[var(--text-primary)] flex items-center gap-1">
                          <span>
                            {evt.source === 'ubereats'
                              ? String((evt as any).display_id || (evt as any).order_number || evt.invoiceNumber || '')
                                  .replace(/^UBER-/i, '')
                                  .toUpperCase()
                              : evt.invoiceNumber}
                          </span>
                        </div>
                      ) : (
                        <span className="text-[var(--text-secondary)] font-mono text-[11px]">{evt.id}</span>
                      )}
                      <div className="mt-1">
                        {isSkipped ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold font-mono bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]">
                            <AlertTriangle className="w-3 h-3" />
                            Skipped (Pending Payment)
                          </span>
                        ) : eff.effectiveCourierStatus === 'MANUAL_REVIEW' && !eff.effectiveTracking ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold font-mono bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]">
                            <AlertTriangle className="w-3 h-3" />
                            Manual Review
                          </span>
                        ) : isSuccess ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold font-mono bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]">
                            <CheckCircle2 className="w-3 h-3" />
                            {eff.isReconciled
                              ? 'Reconciled · Resolved'
                              : eff.isResolvedTerminal
                              ? eff.matchedOrder?.status || 'Excluded / Synced'
                              : 'Processed (Payment Confirmed)'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold font-mono bg-rose-100 text-rose-700 border border-rose-200 dark:bg-rose-950/80 dark:text-rose-300 dark:border-rose-800">
                            <AlertTriangle className="w-3 h-3" />
                            Failed / Parse Error
                          </span>
                        )}
                      </div>
                    </td>

                    {/* Customer Info */}
                    <td className="py-3 px-4">
                      {evt.customerName ? (
                        <div>
                          <div className="font-medium text-[var(--text-primary)]">{evt.customerName}</div>
                          <div className="text-[var(--text-secondary)] font-mono text-[11px]">{evt.customerPhone}</div>
                        </div>
                      ) : (
                        <span className="text-[var(--text-secondary)] italic">Listener Ping / System Handshake</span>
                      )}
                    </td>

                    {/* Order Amount */}
                    <td className="py-3 px-4 text-right">
                      {evt.amount !== undefined ? (
                        <div className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                          Rs. {evt.amount.toLocaleString()}
                        </div>
                      ) : (
                        <span className="text-[var(--text-secondary)] font-mono">-</span>
                      )}
                    </td>

                    {/* Trans Express Waybill Status */}
                    <td className="py-3 px-4 text-center">
                      {eff.effectiveTracking ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] font-mono text-[10px] flex items-center gap-1">
                            <Truck className="w-3 h-3" />
                            <span>{eff.effectiveTracking}</span>
                          </span>
                          <span className="text-[9px] text-[var(--badge-ready-text)] mt-0.5 font-mono">
                            {eff.isReconciled ? 'Reconciled Waybill' : 'Live API Waybill'}
                          </span>
                        </div>
                      ) : eff.effectiveWaybillError ? (
                        <div className="inline-flex flex-col items-center max-w-[150px]">
                          <span
                            className="px-2 py-0.5 rounded bg-rose-100 text-rose-700 border border-rose-200 dark:bg-red-950/80 dark:border-red-800 dark:text-red-300 font-mono text-[10px] flex items-center gap-1"
                            title={eff.effectiveWaybillError}
                          >
                            <AlertTriangle className="w-3 h-3 flex-shrink-0" />
                            <span>Courier Rejected</span>
                          </span>
                          <span
                            className="text-[9px] text-rose-700 dark:text-red-400 mt-0.5 font-mono truncate max-w-[140px] text-center"
                            title={eff.effectiveWaybillError}
                          >
                            {eff.effectiveWaybillError}
                          </span>
                        </div>
                      ) : eff.effectiveCourierStatus === 'COURIER_NOT_REQUIRED' ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)] font-mono text-[10px]">
                            Courier Not Required
                          </span>
                          <span className="text-[9px] text-[var(--text-secondary)] mt-0.5 font-mono truncate max-w-[130px]">
                            {eff.matchedOrder?.status === 'Cancelled' || eff.matchedOrder?.status === 'Returned'
                              ? eff.matchedOrder.status
                              : eff.matchedOrder?.courierDecision === 'STORE_PICKUP'
                              ? 'Store Pickup'
                              : 'Excluded'}
                          </span>
                        </div>
                      ) : eff.effectiveCourierStatus === 'MANUAL_REVIEW' ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] font-mono text-[10px]">
                            Manual Review
                          </span>
                          <span className="text-[9px] text-[var(--text-secondary)] mt-0.5 font-mono">Unmapped Shipping</span>
                        </div>
                      ) : isSkipped ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] font-mono text-[10px]">
                            No Waybill
                          </span>
                          <span className="text-[9px] text-[var(--text-secondary)] mt-0.5 font-mono">Awaiting Payment</span>
                        </div>
                      ) : isSuccess && !evt.orderId ? (
                        <span className="text-[10px] text-[var(--text-secondary)] font-mono">N/A (Ping)</span>
                      ) : (
                        <span className="text-[10px] text-[var(--badge-pending-text)] font-mono">Queued</span>
                      )}
                    </td>

                    {/* SMSlenz Confirmation Status */}
                    <td className="py-3 px-4 text-center">
                      {eff.effectiveSmsSent ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] font-mono text-[10px] flex items-center gap-1">
                            <MessageSquare className="w-3 h-3" />
                            <span>Dispatched</span>
                          </span>
                          <span className="text-[9px] text-[var(--text-secondary)] mt-0.5 font-mono">
                            {eff.effectiveSmsCampaignId || 'SMSlenz Gateway'}
                          </span>
                        </div>
                      ) : eff.effectiveCourierStatus === 'COURIER_NOT_REQUIRED' ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)] font-mono text-[10px]">
                            Not Required
                          </span>
                          <span className="text-[9px] text-[var(--text-secondary)] mt-0.5 font-mono">No Courier</span>
                        </div>
                      ) : isSkipped ? (
                        <div className="inline-flex flex-col items-center">
                          <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)] font-mono text-[10px]">
                            Skipped
                          </span>
                          <span className="text-[9px] text-[var(--text-secondary)] mt-0.5 font-mono">Unpaid Order</span>
                        </div>
                      ) : evt.customerPhone ? (
                        <span className="text-[10px] text-[var(--text-secondary)] font-mono">
                          {eff.effectiveSmsStatus || 'Pending'}
                        </span>
                      ) : (
                        <span className="text-[10px] text-[var(--text-secondary)] font-mono">-</span>
                      )}
                    </td>

                    {/* Action Column */}
                    <td className="py-3 px-4 text-right">
                      {(() => {
                        const targetId = getEventTargetOrderId(item);
                        const isUber = isUberItem(item);
                        const uberStatus =
                          getRawUberOrderStatus(item) || (isUber ? 'PENDING_ACCEPTANCE' : '');
                        return (
                          <OrderActionCell
                            orderId={targetId || evt.id}
                            status={uberStatus}
                            loading={Boolean(targetId && orderActionLoadingId === targetId)}
                            isUberOrder={isUber}
                            onAction={(_, actionType: OrderActionType, reason) =>
                              handleOrderAction(
                                actionType.toLowerCase() as 'accept' | 'ready' | 'cancel',
                                item as any,
                                reason
                              )
                            }
                            onViewJson={() => setSelectedEventForPayload(evt)}
                          />
                        );
                      })()}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Raw Payload Modal */}
      {selectedEventForPayload && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 dark:bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl overflow-hidden shadow-2xl flex flex-col max-h-[85vh]">
            <div className="p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Code className="w-4 h-4 text-[var(--accent-primary)]" />
                <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                  Raw WooCommerce Webhook Payload: {selectedEventForPayload.invoiceNumber || selectedEventForPayload.id}
                </h4>
              </div>
              <button
                onClick={() => setSelectedEventForPayload(null)}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded-lg hover:bg-[var(--bg-surface)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 bg-[var(--bg-app)] border-b border-[var(--border-subtle)] text-xs flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                <span>Source: <strong className="text-[var(--accent-primary)]">{selectedEventForPayload.source}</strong></span>
                <span>·</span>
                <span>Event: <strong className="text-[var(--text-primary)]">{selectedEventForPayload.event}</strong></span>
                <span>·</span>
                <span>Received: {new Date(selectedEventForPayload.receivedAt).toLocaleString()}</span>
              </div>

              <button
                onClick={() => handleCopyPayload(selectedEventForPayload.rawPayload)}
                className="px-2.5 py-1 bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                {copiedPayload ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedPayload ? 'Copied JSON!' : 'Copy Raw Payload'}</span>
              </button>
            </div>

            {selectedEventForPayload.waybillError && (
              <div className="px-4 py-2.5 bg-rose-50 dark:bg-red-950/70 border-b border-rose-200 dark:border-red-900/80 flex items-start gap-2.5 text-xs text-rose-800 dark:text-red-200">
                <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">Trans Express Courier Gateway Rejection:</div>
                  <div className="font-mono text-[11px] mt-0.5">{selectedEventForPayload.waybillError}</div>
                  {selectedEventForPayload.transExpressResponse && (
                    <div className="mt-1 text-[10px] opacity-80 font-mono">
                      API Response: {typeof selectedEventForPayload.transExpressResponse === 'object' ? JSON.stringify(selectedEventForPayload.transExpressResponse) : String(selectedEventForPayload.transExpressResponse)}
                    </div>
                  )}
                </div>
              </div>
            )}

            {selectedEventForPayload.status === 'skipped' && (
              <div className="px-4 py-2 bg-[var(--badge-pending-bg)] border-b border-[var(--border-subtle)] flex items-center gap-2 text-xs text-[var(--badge-pending-text)]">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  {selectedEventForPayload.skipReason || 'Order skipped: Payment Pending (strict filter requires "processing" status).'}
                </span>
              </div>
            )}

            <div className="p-4 overflow-y-auto flex-1 font-mono text-xs bg-[var(--bg-app)]">
              <pre className="text-[var(--accent-primary)] whitespace-pre-wrap leading-relaxed select-text">
                {JSON.stringify(selectedEventForPayload.rawPayload, null, 2)}
              </pre>
            </div>

            <div className="p-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex justify-end">
              <button
                onClick={() => setSelectedEventForPayload(null)}
                className="px-4 py-1.5 bg-[var(--bg-subtle)] hover:opacity-90 border border-[var(--border-subtle)] text-[var(--text-primary)] rounded-lg text-xs font-semibold cursor-pointer"
              >
                Close Viewer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Action Feedback Toast */}
      {orderActionFeedback && (
        <div
          className={`fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-xl text-xs font-semibold shadow-2xl flex items-center gap-2 border ${
            orderActionFeedback.isError
              ? 'bg-rose-50 text-rose-800 border-rose-300 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-700/60'
              : 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border-[var(--border-subtle)]'
          }`}
        >
          {orderActionFeedback.isError ? (
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
          ) : (
            <Check className="w-4 h-4" />
          )}
          <span>{orderActionFeedback.message}</span>
        </div>
      )}
    </div>
  );
};
