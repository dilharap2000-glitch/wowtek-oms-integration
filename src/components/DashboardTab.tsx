'use client';

import React from 'react';
import {
  TrendingUp,
  Package,
  Truck,
  ShieldCheck,
  DollarSign,
  ShoppingCart,
  AlertTriangle,
  ArrowUpRight,
  Database,
  Building2,
  Clock,
  PlusCircle,
  CheckCircle2,
  X,
  RefreshCw,
} from 'lucide-react';
import { Order, Product, TransExpressWaybill, WarrantyRecord, ExpenseItem, WebhookEvent, StoreMapping } from '@/types';
import { WebhookAuditLogSection } from './WebhookAuditLogSection';
import { A4WarrantyInvoiceModal } from './A4WarrantyInvoiceModal';
import { ThermalWaybillModal } from './ThermalWaybillModal';
import { RestockGRNForm } from '@/components/GRNForms';
import { OrderActionCell, type OrderActionType } from './OrderActionCell';
import {
  getRawUberOrderStatus,
  isPingRow,
  isUberItem,
  isWooItem,
  normalizeUberOrderStage,
} from '@/lib/orderFilters';

interface DashboardTabProps {
  orders: Order[];
  waybills: TransExpressWaybill[];
  products?: Product[];
  warranties: WarrantyRecord[];
  expenses: ExpenseItem[];
  webhookEvents?: WebhookEvent[];
  dbStatus: { status: 'connected' | 'fallback'; latencyMs: number; database: string };
  stores?: StoreMapping[];
  onNavigateTab: (tab: string) => void;
  onRefreshWebhookEvents?: () => void;
  onClearWebhookEvents?: () => void;
  onTriggerTestOrder?: () => Promise<void>;
  onRestockProduct?: (
    sku: string,
    addedStore: number,
    addedWarehouse: number,
    costPrice?: number,
    grnBatch?: string,
    supplier?: string
  ) => Promise<any>;
  onOrderStatusSync?: (rawOrder: any, nextStatus: Order['status']) => void;
  onAcceptUberEatsOrder?: (
    rawOrder: any,
    reason?: string
  ) => Promise<{
    ok: boolean;
    synced?: boolean;
    status?: string;
    nextStatus?: string;
    uberStatus?: number | string;
    uberStatusCode?: number | string;
    uberError?: string | null;
    error?: string;
    message?: string;
  }>;
  onRefreshLiveSync?: () => Promise<void> | void;
  onOrderUpdated?: (order: Order, waybill?: TransExpressWaybill | null) => void;
}

export const DashboardTab: React.FC<DashboardTabProps> = ({
  orders,
  waybills,
  products = [],
  warranties,
  expenses,
  webhookEvents = [],
  dbStatus,
  stores = [],
  onNavigateTab,
  onRefreshWebhookEvents,
  onClearWebhookEvents,
  onTriggerTestOrder,
  onRestockProduct,
  onOrderStatusSync,
  onAcceptUberEatsOrder,
  onRefreshLiveSync,
  onOrderUpdated,
}) => {
  const [selectedOrderForInvoice, setSelectedOrderForInvoice] = React.useState<Order | null>(null);
  const [selectedOrderForThermalPrint, setSelectedOrderForThermalPrint] = React.useState<Order | null>(null);
  const [selectedUberOrder, setSelectedUberOrder] = React.useState<Order | null>(null);

  // Quick Restock state from backlog
  const [quickRestockItem, setQuickRestockItem] = React.useState<{
    sku: string;
    name: string;
    suggestedCost: number;
  } | null>(null);
  const [restockStoreQty, setRestockStoreQty] = React.useState(10);
  const [restockWarehouseQty, setRestockWarehouseQty] = React.useState(0);
  const [restockCostPrice, setRestockCostPrice] = React.useState<number | ''>(4200);
  const [restockBatch, setRestockBatch] = React.useState(`GRN-${new Date().getFullYear()}-RESTOCK`);
  const [restockSupplier, setRestockSupplier] = React.useState('WOWTEK Direct Import');
  const [restockLoading, setRestockLoading] = React.useState(false);
  const [restockSuccessMsg, setRestockSuccessMsg] = React.useState<string | null>(null);

  const [orderActionLoading, setOrderActionLoading] = React.useState<string | null>(null);
  const [uberFulfillmentBusy, setUberFulfillmentBusy] = React.useState<string | null>(null);
  const [dmcDraft, setDmcDraft] = React.useState<number>(1);
  const [fulfillmentDraft, setFulfillmentDraft] = React.useState<{
    itemIndex: number;
    itemId: string;
    instanceId?: string;
    itemTitle: string;
    actionType: 'REMOVE_ITEM' | 'ADJUST_ITEM' | 'REPLACE_FOR_ME';
    availableQty: number;
    substituteId: string;
    substituteTitle: string;
  } | null>(null);
  const [orderActionToast, setOrderActionToast] = React.useState<{ message: string; isError: boolean } | null>(null);
  const [orderFilterTab, setOrderFilterTab] = React.useState<'ALL' | 'NEW' | 'PREPARING' | 'READY' | 'DONE'>('ALL');
  const [orderSearch, setOrderSearch] = React.useState('');

  // Auto-refresh orders polling (3-second interval + visibility/focus resume with sequence & rate-limit guards)
  const [liveOrders, setLiveOrders] = React.useState<Order[]>(orders || []);
  const isFetchingOrdersRef = React.useRef(false);
  const rateLimitUntilRef = React.useRef(0);
  const fetchSeqRef = React.useRef(0);
  const latestAppliedOrderSeqRef = React.useRef(0);
  const optimisticStatusRef = React.useRef<
    Record<string, { status: string; setAt: number }>
  >({});
  const inFlightActionKeysRef = React.useRef<Set<string>>(new Set());

  type UberOrderActionTarget = {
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
    rawPayload?: {
      meta?: { resource_id?: string };
      order?: { id?: string };
      order_id?: string;
      id?: string;
    };
  };

  const normalizeOrderKey = (val: unknown): string =>
    String(val || '')
      .replace(/^#/, '')
      .trim()
      .toLowerCase();

  const extractNormalizedOrderKeys = React.useCallback((item: any): string[] => {
    const rawVals = [
      item?.id,
      item?._id,
      item?.orderId,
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
  }, []);

  const getUberTargetOrderId = React.useCallback(
    (order?: UberOrderActionTarget | null): string => {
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
      if (exactUuid) return exactUuid;

      return candidates[0] || '';
    },
    []
  );

  const applyOptimisticOverrides = React.useCallback((list: Order[]): Order[] => {
    const overrides = optimisticStatusRef.current;
    if (!overrides || Object.keys(overrides).length === 0) return list;

    const now = Date.now();
    for (const [k, entry] of Object.entries(overrides)) {
      if (!entry || now - entry.setAt > 4000) {
        delete overrides[k];
      }
    }
    if (Object.keys(overrides).length === 0) return list;

    return list.map((o) => {
      const candidateKeys = extractNormalizedOrderKeys(o);
      const matchedKey = candidateKeys.find((k) => overrides[k]);
      if (!matchedKey) return o;
      const entry = overrides[matchedKey];
      const serverStatus = String((o as any).uberStatus || o.status || '').trim().toUpperCase();
      const serverUpdatedMs = o.updatedAt ? Date.parse(String(o.updatedAt)) : NaN;

      if (
        serverStatus === String(entry.status).trim().toUpperCase() ||
        (!Number.isNaN(serverUpdatedMs) && serverUpdatedMs > entry.setAt + 250)
      ) {
        delete overrides[matchedKey];
        return o;
      }

      return {
        ...o,
        status: entry.status,
        uberStatus: entry.status,
        orderStatus: entry.status,
      } as Order;
    });
  }, [extractNormalizedOrderKeys]);

  const fetchOrders = React.useCallback(async (force = false) => {
    if (typeof document !== 'undefined' && document.hidden && !force) return;
    if (!force && Date.now() < rateLimitUntilRef.current) return;
    if (!force && isFetchingOrdersRef.current) return;

    isFetchingOrdersRef.current = true;
    const reqSeq = ++fetchSeqRef.current;
    try {
      const res = await fetch('/api/orders', {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' },
      });
      if (res.status === 429) {
        rateLimitUntilRef.current = Date.now() + 30_000;
        return;
      }

      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        const rawText = await res.text().catch(() => '');
        if (rawText.toLowerCase().includes('rate exceeded')) {
          rateLimitUntilRef.current = Date.now() + 30_000;
          return;
        }
        console.warn(`Orders fetch returned non-JSON (${res.status}):`, rawText.slice(0, 120));
        return;
      }

      const data = await res.json();
      const list = Array.isArray(data) ? data : (Array.isArray(data.orders) ? data.orders : null);
      if (Array.isArray(list)) {
        if (reqSeq < latestAppliedOrderSeqRef.current) return;
        latestAppliedOrderSeqRef.current = reqSeq;
        setLiveOrders(applyOptimisticOverrides(list));
      }
    } catch (err) {
      console.error('Error fetching orders:', err);
    } finally {
      isFetchingOrdersRef.current = false;
    }
  }, [applyOptimisticOverrides]);

  React.useEffect(() => {
    const interval = setInterval(() => {
      void fetchOrders(false);
    }, 3000);

    const handleResumeSync = () => {
      if (typeof document === 'undefined' || !document.hidden) {
        void fetchOrders(true);
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleResumeSync);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleResumeSync);
      window.addEventListener('online', handleResumeSync);
    }

    return () => {
      clearInterval(interval);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleResumeSync);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleResumeSync);
        window.removeEventListener('online', handleResumeSync);
      }
    };
  }, [fetchOrders]);

  React.useEffect(() => {
    latestAppliedOrderSeqRef.current = ++fetchSeqRef.current;
    setLiveOrders(applyOptimisticOverrides(orders || []));
  }, [orders, applyOptimisticOverrides]);

  // ඕනෑම තැනක (Table හෝ Card) Accept / Ready / Cancel — Uber Eats confirm වූ පසු පමණක් status update වේ
  const handleOrderAction = async (
    action: 'accept' | 'ready' | 'cancel' | 'ACCEPT' | 'READY' | 'CANCEL',
    order: UberOrderActionTarget,
    reason?: string,
    e?: React.SyntheticEvent
  ): Promise<boolean> => {
    e?.preventDefault?.();
    e?.stopPropagation?.();

    const targetOrderId = getUberTargetOrderId(order).replace(/^#/, '');
    const targetKeys = extractNormalizedOrderKeys(order);
    const normalizedAction = action.toUpperCase() as 'ACCEPT' | 'READY' | 'CANCEL';

    if (!targetOrderId && targetKeys.length === 0) {
      console.error('Missing order ID for action:', order);
      setOrderActionToast({
        message: 'Valid Uber Eats Order ID not found for this order.',
        isError: true,
      });
      setTimeout(() => setOrderActionToast(null), 5000);
      return false;
    }

    const lockKeys = Array.from(
      new Set([targetOrderId.toLowerCase(), ...targetKeys].filter(Boolean))
    );
    if (lockKeys.some((k) => inFlightActionKeysRef.current.has(k))) {
      return false;
    }

    for (const k of lockKeys) {
      inFlightActionKeysRef.current.add(k);
    }
    setOrderActionLoading(`${targetOrderId}-${normalizedAction}`);

    try {
      let httpStatus = 200;
      let data: any = {};

      if (normalizedAction === 'ACCEPT' && onAcceptUberEatsOrder) {
        data = await onAcceptUberEatsOrder(order, reason);
        httpStatus = Number(data?.uberStatusCode || data?.uberStatus || (data?.ok ? 204 : 502));
      } else {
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
        httpStatus = res.status;
        data = await res.json().catch(() => ({}));
      }

      const acceptNon204 =
        normalizedAction === 'ACCEPT' &&
        Number(data?.uberStatusCode ?? data?.uberStatus ?? httpStatus) !== 204;

      if (!data?.ok || !data?.synced || acceptNon204) {
        const errCode = data?.uberStatusCode || data?.uberStatus || httpStatus;
        const errMsg =
          data?.uberError ||
          data?.error ||
          data?.message ||
          `Uber Eats returned HTTP ${errCode}${normalizedAction === 'ACCEPT' ? ' (expected 204)' : ''}`;

        console.error('[Uber Eats Order Action Failed]:', {
          action: normalizedAction,
          orderId: targetOrderId,
          httpStatus,
          uberStatusCode: errCode,
          error: errMsg,
          response: data,
        });

        setOrderActionToast({
          message: `Uber Eats Error (${errCode}): ${errMsg}`,
          isError: true,
        });
        setTimeout(() => setOrderActionToast(null), 7000);
        return false;
      }

      const confirmedStatus: Order['status'] = (
        data?.status ||
        data?.nextStatus ||
        (normalizedAction === 'ACCEPT'
          ? 'ACCEPTED'
          : normalizedAction === 'READY'
          ? 'READY_FOR_PICKUP'
          : 'CANCELLED')
      ) as Order['status'];

      const nowMs = Date.now();
      latestAppliedOrderSeqRef.current = ++fetchSeqRef.current;
      for (const k of targetKeys) {
        optimisticStatusRef.current[k] = { status: confirmedStatus, setAt: nowMs };
      }

      const matchesTarget = (o: any) => {
        if (o === order) return true;
        const itemKeys = extractNormalizedOrderKeys(o);
        return itemKeys.some((k) => targetKeys.includes(k));
      };

      setLiveOrders((prev) =>
        (prev || []).map((o) =>
          matchesTarget(o)
            ? ({
                ...o,
                status: confirmedStatus,
                uberStatus: confirmedStatus,
                orderStatus: confirmedStatus,
                uberSynced: true,
              } as Order)
            : o
        )
      );

      setSelectedUberOrder((prev) =>
        prev && matchesTarget(prev)
          ? ({ ...prev, status: confirmedStatus, uberStatus: confirmedStatus } as Order)
          : prev
      );

      if (onOrderStatusSync) {
        onOrderStatusSync(order, confirmedStatus);
      }

      void fetchOrders(true);
      void onRefreshLiveSync?.();

      setOrderActionToast({
        message:
          data?.message ||
          `Order ${normalizedAction === 'CANCEL' ? 'cancelled' : `${normalizedAction.toLowerCase()}ed`} on Uber Eats!`,
        isError: false,
      });
      setTimeout(() => setOrderActionToast(null), 4000);
      return true;
    } catch (err: unknown) {
      const networkMsg =
        err instanceof Error ? err.message : 'Network error communicating with server.';
      console.error('[Uber Eats Order Action Exception]:', err);
      setOrderActionToast({
        message: `Order action failed: ${networkMsg}`,
        isError: true,
      });
      setTimeout(() => setOrderActionToast(null), 6000);
      return false;
    } finally {
      for (const k of lockKeys) {
        inFlightActionKeysRef.current.delete(k);
      }
      setOrderActionLoading((curr) =>
        curr === `${targetOrderId}-${normalizedAction}` ? null : curr
      );
    }
  };

  const handleUberFulfillmentAction = async (
    order: any,
    payload: {
      action: 'get_order' | 'update_dmc' | 'update_ready_time' | 'resolve_fulfillment_issues';
      delivery_partner_count?: number;
      addMinutes?: number;
      fulfillment_issues?: Array<Record<string, unknown>>;
    }
  ) => {
    const targetOrderId = String(
      order?.uberOrderId ||
        order?.uber_order_id ||
        order?.rawPayload?.meta?.resource_id ||
        order?.rawPayload?.order?.id ||
        order?.orderId ||
        order?.id ||
        ''
    ).trim();
    if (!targetOrderId) {
      setOrderActionToast({
        message: 'Uber Eats UUID is missing for this order.',
        isError: true,
      });
      return false;
    }

    setUberFulfillmentBusy(payload.action);
    try {
      const res = await fetch('/api/ubereats/fulfillment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: targetOrderId, ...payload }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        const errMsg = data?.error || `Uber Eats returned HTTP ${res.status}`;
        setOrderActionToast({
          message: `Uber Eats Error (${res.status}): ${errMsg}`,
          isError: true,
        });
        setTimeout(() => setOrderActionToast(null), 6500);
        return false;
      }

      if (payload.action === 'update_dmc' && payload.delivery_partner_count) {
        setSelectedUberOrder((prev) =>
          prev ? ({ ...prev, deliveryPartnerCount: payload.delivery_partner_count } as Order) : prev
        );
      } else if (payload.action === 'update_ready_time' && data?.readyForPickupTime) {
        setSelectedUberOrder((prev) =>
          prev ? ({ ...prev, readyForPickupTime: data.readyForPickupTime } as Order) : prev
        );
      } else if (payload.action === 'get_order' && Array.isArray(data?.items)) {
        setSelectedUberOrder((prev) =>
          prev
            ? ({
                ...prev,
                items: data.items,
                grossTotal: data.grossTotal ?? prev.grossTotal,
                status: data.status || prev.status,
              } as Order)
            : prev
        );
      } else if (payload.action === 'resolve_fulfillment_issues') {
        setFulfillmentDraft(null);
      }

      void fetchOrders(true);
      void onRefreshLiveSync?.();

      setOrderActionToast({
        message: data?.message || 'Synced cleanly with Uber Eats.',
        isError: false,
      });
      setTimeout(() => setOrderActionToast(null), 4500);
      return true;
    } catch (err: unknown) {
      setOrderActionToast({
        message: err instanceof Error ? err.message : 'Network error calling fulfillment endpoint.',
        isError: true,
      });
      setTimeout(() => setOrderActionToast(null), 6000);
      return false;
    } finally {
      setUberFulfillmentBusy(null);
    }
  };

  const handleReturnOrder = async (orderId: string) => {
    setOrderActionLoading(`${orderId}-return`);
    try {
      const res = await fetch('/api/orders/return', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setOrderActionToast({
          message: 'Return successful and store stock updated!',
          isError: false,
        });
        setTimeout(() => setOrderActionToast(null), 5000);
        await fetchOrders(true);
      } else {
        setOrderActionToast({
          message: `Error: ${data.message || data.error || 'Failed to process return'}`,
          isError: true,
        });
        setTimeout(() => setOrderActionToast(null), 5000);
      }
    } catch (err: unknown) {
      setOrderActionToast({
        message: `Error: ${err instanceof Error ? err.message : 'Network error'}`,
        isError: true,
      });
      setTimeout(() => setOrderActionToast(null), 5000);
    } finally {
      setOrderActionLoading(null);
    }
  };

  // Defensive array bindings — do not fall back to stale orders when liveOrders is explicitly []
  const safeOrders = React.useMemo(
    () => (Array.isArray(liveOrders) ? liveOrders : orders) || [],
    [liveOrders, orders]
  );
  const safeWaybills = waybills || [];
  const safeWarranties = warranties || [];
  const safeExpenses = expenses || [];
  const safeWebhookEvents = React.useMemo(
    () => webhookEvents || [],
    [webhookEvents]
  );

  // Financial computations (PREVENT FAKE PROFIT DISPLAY)
  const totalGrossRevenue = safeOrders
    .filter((o) => o && o.status !== 'Returned')
    .reduce((sum, o) => sum + (o?.grossTotal || 0), 0);

  // Strictly compute Net Profit from verified orders only
  const verifiedProfitOrders = safeOrders.filter(
    (o) => o && o.status !== 'Returned' && !o.hasUnregisteredItems && o.profitStatus !== 'Pending / Inventory Not Found'
  );
  const totalNetProfit = verifiedProfitOrders.reduce((sum, o) => sum + (o?.netProfit || 0), 0);

  const pendingProfitOrdersCount = safeOrders.filter(
    (o) => o && (o.hasUnregisteredItems || o.profitStatus === 'Pending / Inventory Not Found')
  ).length;

  const pendingBacklogOrders = safeOrders.filter(
    (o) =>
      o &&
      (o.hasUnregisteredItems === true ||
        o.profitStatus === 'Pending / Inventory Not Found' ||
        o.status === 'Pending')
  );

  const handleOpenQuickRestock = (item: { sku: string; name: string; suggestedCost: number }) => {
    setQuickRestockItem(item);
    setRestockStoreQty(10);
    setRestockWarehouseQty(5);
    setRestockCostPrice(item.suggestedCost > 0 ? item.suggestedCost : 4200);
    setRestockBatch(`GRN-${new Date().getFullYear()}-OCT-${Math.floor(100 + Math.random() * 900)}`);
  };

  const handleExecuteRestock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickRestockItem || !onRestockProduct) return;
    setRestockLoading(true);
    try {
      const res = await onRestockProduct(
        quickRestockItem.sku,
        restockStoreQty,
        restockWarehouseQty,
        typeof restockCostPrice === 'number' ? restockCostPrice : 0,
        restockBatch,
        restockSupplier
      );
      setQuickRestockItem(null);
      setRestockSuccessMsg(
        res?.message ||
          `GRN Restock processed for ${quickRestockItem.sku}! Pending orders auto-deducted and moved to active with verified profits.`
      );
      setTimeout(() => setRestockSuccessMsg(null), 6000);
    } catch (err: any) {
      console.error('Restock error:', err);
    } finally {
      setRestockLoading(false);
    }
  };

  const totalExpenses = safeExpenses.reduce((sum, e) => sum + (e?.amount || 0), 0);
  const totalCommissionsDeducted = safeOrders.reduce(
    (sum, o) => sum + (o?.platformFeeAmount || 0) + (o?.gatewayFeeAmount || 0),
    0
  );

  // Channel breakdown
  const wcOrders = safeOrders.filter((o) => isWooItem(o));
  const pkmOrders = safeOrders.filter((o) => /pickme/i.test(String(o?.channel || (o as any)?.source || '')));
  const ubrOrders = React.useMemo(() => {
    const baseUberOrders = safeOrders.filter((o) => isUberItem(o));
    const existingKeys = new Set<string>();
    for (const o of baseUberOrders) {
      for (const k of extractNormalizedOrderKeys(o)) {
        existingKeys.add(k);
      }
    }
    const extraUberFromWebhooks: Order[] = [];
    for (const evt of safeWebhookEvents) {
      if (!isUberItem(evt) || isPingRow(evt)) continue;
      const evtKeys = extractNormalizedOrderKeys(evt);
      if (evtKeys.some((k) => existingKeys.has(k))) continue;
      for (const k of evtKeys) existingKeys.add(k);
      const amt = Number(evt.amount || 0);
      const fee = Math.round(amt * 0.154);
      const evtStatus = getRawUberOrderStatus(evt) || 'PENDING_ACCEPTANCE';
      extraUberFromWebhooks.push({
        ...(evt as any),
        id: evt.orderId || evt.id,
        invoiceNumber: evt.invoiceNumber || evt.orderId || evt.id,
        channel: 'ubereats',
        source: 'ubereats',
        channelName: `Uber Eats Retail (${evt.storeName || evt.branchName || 'Central Hub'})`,
        storeId: evt.storeId || 'ubr-central',
        storeName: evt.storeName || 'Uber Eats Store',
        branchName: evt.branchName || 'Central Hub',
        paymentGateway: 'card_online',
        paymentGatewayName: 'Uber In-App Payment',
        customerName: evt.customerName || 'Uber Customer',
        customerPhone: evt.customerPhone || '',
        deliveryAddress: 'Uber Eats Delivery',
        city: evt.branchName || 'Colombo',
        items: Array.isArray((evt as any).items) ? (evt as any).items : [],
        grossTotal: amt,
        platformFeePercent: 15.4,
        platformFeeAmount: fee,
        gatewayFeePercent: 0,
        gatewayFeeAmount: 0,
        courierFee: 0,
        costOfGoods: 0,
        netProfit: Math.max(0, amt - fee),
        profitStatus: 'Calculated',
        hasUnregisteredItems: false,
        unregisteredItemsCount: 0,
        status: evtStatus as Order['status'],
        uberStatus: evtStatus,
        orderStatus: evtStatus,
        createdAt: evt.receivedAt,
        updatedAt: evt.receivedAt,
        waybillGenerated: false,
      } as Order);
    }
    return [...baseUberOrders, ...extraUberFromWebhooks].sort((a, b) => {
      const stageA = normalizeUberOrderStage(getRawUberOrderStatus(a), true);
      const stageB = normalizeUberOrderStage(getRawUberOrderStatus(b), true);
      if (stageA === 'PENDING' && stageB !== 'PENDING') return -1;
      if (stageB === 'PENDING' && stageA !== 'PENDING') return 1;
      const timeA = Date.parse(String(a.createdAt || a.updatedAt || '')) || 0;
      const timeB = Date.parse(String(b.createdAt || b.updatedAt || '')) || 0;
      return timeB - timeA;
    });
  }, [safeOrders, safeWebhookEvents, extractNormalizedOrderKeys]);
  const posOrders = safeOrders.filter((o) => /pos/i.test(String(o?.channel || '')) || o?.isPosSale);
  const invoiceTableOrders = React.useMemo(() => {
    const parseTs = (val: unknown): number => {
      if (val instanceof Date) return Number.isNaN(val.getTime()) ? 0 : val.getTime();
      if (typeof val === 'string' && val.trim()) {
        const t = Date.parse(val.trim());
        return Number.isNaN(t) ? 0 : t;
      }
      return 0;
    };
    return [...safeOrders]
      .filter((o) => !isPingRow(o))
      .sort((a, b) => {
        const tsA = parseTs(a.createdAt) || parseTs(a.updatedAt);
        const tsB = parseTs(b.createdAt) || parseTs(b.updatedAt);
        if (tsB !== tsA) return tsB - tsA;
        return parseTs(b.updatedAt) - parseTs(a.updatedAt);
      });
  }, [safeOrders]);
  const wooWebhookRows = React.useMemo(
    () =>
      [...safeWebhookEvents]
        .filter((evt) => isWooItem(evt))
        .sort((a, b) => {
          const tsA = Date.parse(String(a?.receivedAt || '')) || 0;
          const tsB = Date.parse(String(b?.receivedAt || '')) || 0;
          return tsB - tsA;
        }),
    [safeWebhookEvents]
  );

  const pendingWaybills = safeWaybills.filter((w) => w?.status === 'Queued' || w?.status === 'Manifested');
  const activeWarranties = safeWarranties.filter((w) => w?.status === 'Active');
  const expiringWarranties = safeWarranties.filter((w) => w?.status === 'Expiring Soon');
  const returnedOrders = safeOrders.filter((o) => o?.status === 'Returned' || o?.status === 'Partially Returned');

  return (
    <div className="space-y-6">
      {/* DB Connectivity & System Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm relative overflow-hidden">
        <div className="flex items-center gap-3 relative">
          <div className="w-10 h-10 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent-primary)]">
            <Database className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-[var(--text-primary)]">Database Engine:</span>
              <span
                className={`text-[11px] px-2.5 py-0.5 rounded-full font-mono font-semibold flex items-center gap-1.5 border border-[var(--border-subtle)] ${
                  dbStatus.status === 'connected'
                    ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]'
                    : 'bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${dbStatus.status === 'connected' ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
                {dbStatus.status === 'connected'
                  ? 'MongoDB Atlas Connected (Live)'
                  : 'Mock DB Fallback (Offline)'}
              </span>
              <span className="text-xs text-[var(--text-secondary)] font-mono">
                {dbStatus.latencyMs}ms latency
              </span>
            </div>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              {dbStatus.status === 'connected'
                ? 'MongoDB Atlas live connection established with connection pooling. Real orders and webhooks persisted directly.'
                : 'Offline resilient fallback active. Real WooCommerce orders prioritized.'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 relative">
          <button
            onClick={() => onNavigateTab('pos')}
            className="px-4 py-2 bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors shadow-sm cursor-pointer active:scale-95 whitespace-nowrap"
          >
            <ShoppingCart className="w-3.5 h-3.5" />
            <span>Open POS Terminal</span>
          </button>
        </div>
      </div>

      {/* KPI Stats Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Gross Revenue */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm transition-colors duration-200 hover:border-[var(--accent-primary)]">
          <div className="flex items-center justify-between text-[var(--text-secondary)] text-xs font-medium uppercase tracking-wider mb-2">
            <span>Gross Revenue</span>
            <div className="p-1.5 rounded-xl bg-[var(--bg-subtle)] text-[var(--accent-primary)] border border-[var(--border-subtle)]">
              <DollarSign className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-[var(--text-primary)]">
            Rs. {totalGrossRevenue.toLocaleString('en-US', { minimumFractionDigits: 2 })}
          </div>
          <div className="flex items-center justify-between mt-3 text-xs text-[var(--text-secondary)] pt-2.5 border-t border-[var(--border-subtle)]">
            <span>{orders.length} total orders / invoices</span>
            <span className="text-[var(--accent-primary)] flex items-center font-semibold">
              +19.2% <ArrowUpRight className="w-3 h-3 ml-0.5" />
            </span>
          </div>
        </div>

        {/* Net Profit */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm transition-colors duration-200 hover:border-[var(--accent-primary)]">
          <div className="flex items-center justify-between text-[var(--text-secondary)] text-xs font-medium uppercase tracking-wider mb-2">
            <span>Net Operating Profit</span>
            <div className="p-1.5 rounded-xl bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border border-[var(--border-subtle)]">
              <TrendingUp className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            Rs. {totalNetProfit.toLocaleString('en-US', { minimumFractionDigits: 2 })}
          </div>
          {pendingProfitOrdersCount > 0 ? (
            <div className="mt-2.5 pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between text-[11px]">
              <span className="text-amber-700 dark:text-amber-400 flex items-center gap-1 font-mono">
                <AlertTriangle className="w-3 h-3 flex-shrink-0" />
                <span>{pendingProfitOrdersCount} pending valuation</span>
              </span>
              <span className="text-[var(--text-secondary)] font-mono text-[10px]">Real records only</span>
            </div>
          ) : (
            <div className="flex items-center justify-between mt-3 text-xs text-[var(--text-secondary)] pt-2.5 border-t border-[var(--border-subtle)]">
              <span>After Verified COGS</span>
              <span className="text-[var(--text-primary)] font-mono font-semibold">
                {((totalNetProfit / (totalGrossRevenue || 1)) * 100).toFixed(1)}% margin
              </span>
            </div>
          )}
        </div>

        {/* Courier Queue */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm transition-colors duration-200 hover:border-[var(--accent-primary)]">
          <div className="flex items-center justify-between text-[var(--text-secondary)] text-xs font-medium uppercase tracking-wider mb-2">
            <span>Trans Express Queue</span>
            <div className="p-1.5 rounded-xl bg-cyan-50 dark:bg-cyan-500/10 text-cyan-700 dark:text-cyan-400 border border-cyan-200 dark:border-cyan-500/20">
              <Truck className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-[var(--text-primary)]">
            {pendingWaybills.length}{' '}
            <span className="text-xs font-sans font-normal text-[var(--text-secondary)]">pending</span>
          </div>
          <div className="flex items-center justify-between mt-3 text-xs text-[var(--text-secondary)] pt-2.5 border-t border-[var(--border-subtle)]">
            <span>{waybills.length} total shipments</span>
            <button
              onClick={() => onNavigateTab('waybills')}
              className="text-[var(--accent-primary)] hover:text-[var(--accent-primary-hover)] transition-colors font-medium cursor-pointer"
            >
              View Queue →
            </button>
          </div>
        </div>

        {/* Warranty & Returns */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm transition-colors duration-200 hover:border-[var(--accent-primary)]">
          <div className="flex items-center justify-between text-[var(--text-secondary)] text-xs font-medium uppercase tracking-wider mb-2">
            <span>Warranties & Returns</span>
            <div className="p-1.5 rounded-xl bg-[var(--bg-subtle)] text-[var(--accent-primary)] border border-[var(--border-subtle)]">
              <ShieldCheck className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-[var(--text-primary)]">
            {activeWarranties.length}
            {returnedOrders.length > 0 && (
              <span className="ml-2 text-xs font-sans font-normal text-amber-700 dark:text-amber-400">
                ({returnedOrders.length} returns)
              </span>
            )}
          </div>
          <div className="flex items-center justify-between mt-3 text-xs text-[var(--text-secondary)] pt-2.5 border-t border-[var(--border-subtle)]">
            <span>SMSlenz automated</span>
            <button
              onClick={() => onNavigateTab('warranty')}
              className="text-[var(--accent-primary)] hover:text-[var(--accent-primary-hover)] transition-colors font-medium cursor-pointer"
            >
              Manage →
            </button>
          </div>
        </div>
      </div>

      {/* RESTOCK SUCCESS TOAST BANNER */}
      {restockSuccessMsg && (
        <div className="p-3.5 bg-[var(--badge-ready-bg)] border border-[var(--border-subtle)] text-[var(--badge-ready-text)] rounded-2xl flex items-center justify-between text-xs shadow-sm">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span className="font-medium">{restockSuccessMsg}</span>
          </div>
          <button
            onClick={() => setRestockSuccessMsg(null)}
            className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* PENDING INVENTORY BACKLOG QUEUE (AUTO-DEDUCTION ENGINE) */}
      {pendingBacklogOrders.length > 0 && (
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-amber-300 dark:border-amber-500/30 shadow-sm space-y-3.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-[var(--border-subtle)]">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-[var(--badge-pending-bg)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--badge-pending-text)]">
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Pending / Inventory Not Found Backlog Queue
                  </h3>
                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]">
                    {pendingBacklogOrders.length} Backlog Orders
                  </span>
                </div>
                <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                  Orders holding unregistered items or out-of-stock SKUs. When a new GRN / restock occurs, stock will be automatically deducted, warnings cleared, and verified Net Profit updated instantly.
                </p>
              </div>
            </div>

            <button
              onClick={() => onNavigateTab('products')}
              className="self-start sm:self-auto text-xs text-[var(--accent-primary)] hover:text-[var(--accent-primary-hover)] font-medium cursor-pointer"
            >
              Open Inventory & GRN →
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--bg-subtle)] text-[var(--text-secondary)] uppercase font-mono text-[10px] tracking-wider border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-3 px-3.5">Invoice No</th>
                  <th className="py-3 px-3.5">Channel</th>
                  <th className="py-3 px-3.5">Customer</th>
                  <th className="py-3 px-3.5">Backlog Items Waiting for Stock</th>
                  <th className="py-3 px-3.5 text-right">Gross Total</th>
                  <th className="py-3 px-3.5 text-center">Quick Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-sans">
                {pendingBacklogOrders.map((order) => {
                  const unregItems = (order.items || []).filter(
                    (it) => !it.isRegistered || it.costPrice <= 0
                  );
                  const displayItems = unregItems.length > 0 ? unregItems : order.items || [];

                  return (
                    <tr key={order.id} className="hover:bg-[var(--bg-subtle)]/60 transition-colors">
                      <td className="py-3 px-3.5 font-mono text-[var(--accent-primary)] font-semibold">
                        {order.invoiceNumber}
                      </td>
                      <td className="py-3 px-3.5">
                        <span className="px-2 py-0.5 rounded-md text-[10px] uppercase font-mono bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)]">
                          {order.channel}
                        </span>
                      </td>
                      <td className="py-3 px-3.5 text-[var(--text-primary)]">
                        <div className="font-medium">{order.customerName}</div>
                        <div className="text-[10px] text-[var(--text-secondary)] font-mono">{order.customerPhone}</div>
                      </td>
                      <td className="py-3 px-3.5 space-y-1">
                        {displayItems.map((it, idx) => (
                          <div key={idx} className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono text-[var(--badge-pending-text)] font-semibold text-[11px]">
                              {it.sku || 'UNREGISTERED'}
                            </span>
                            <span className="text-[var(--text-secondary)] text-[11px]">
                              &ldquo;{it.name}&rdquo; ({it.quantity} qty)
                            </span>
                            <span className="text-[9px] px-1.5 py-0.2 rounded-full bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]">
                              Awaiting GRN
                            </span>
                          </div>
                        ))}
                      </td>
                      <td className="py-3 px-3.5 text-right font-mono tabular-nums text-[var(--text-primary)] font-medium">
                        Rs. {(order.grossTotal || 0).toLocaleString()}
                      </td>
                      <td className="py-3 px-3.5 text-center">
                        {displayItems[0] && (
                          <button
                            onClick={() =>
                              handleOpenQuickRestock({
                                sku: displayItems[0].sku || 'WT-RESTOCK',
                                name: displayItems[0].name,
                                suggestedCost: displayItems[0].costPrice || 0,
                              })
                            }
                            className="px-3 py-1 bg-[var(--badge-pending-bg)] hover:opacity-90 border border-amber-400/40 text-[var(--badge-pending-text)] rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 transition-all cursor-pointer active:scale-95"
                            title="Add stock via Inward GRN to automatically resolve this backlog order"
                          >
                            <PlusCircle className="w-3.5 h-3.5" />
                            <span>Inward Restock</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Channel Performance & Recent Invoices */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Multi-Channel Distribution */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">Dynamic Channel Fees</h3>
              <button
                onClick={() => onNavigateTab('settings')}
                className="text-xs text-[var(--accent-primary)] hover:text-[var(--accent-primary-hover)] cursor-pointer"
              >
                Edit Fees →
              </button>
            </div>

            <div className="space-y-3">
              {/* POS In-Store */}
              <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                <div className="flex items-center justify-between text-xs mb-1">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-blue-500"></span>
                    <span className="font-medium text-[var(--text-primary)]">In-Store POS Retail</span>
                  </div>
                  <span className="text-[var(--text-secondary)] font-mono">{posOrders.length} sales</span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--text-secondary)]">0% Platform Fee</span>
                  <span className="text-[var(--text-primary)] font-mono tabular-nums font-medium">
                    Rs. {(posOrders || []).reduce((s, o) => s + (o?.grossTotal || 0), 0).toLocaleString()}
                  </span>
                </div>
              </div>

              {/* PickMe (20%) */}
              <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                <div className="flex items-center justify-between text-xs mb-1">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-amber-500"></span>
                    <span className="font-medium text-[var(--text-primary)]">PickMe Market (20%)</span>
                    {stores.filter((s) => s.platform === 'pickme').length > 0 && (
                      <span className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]">
                        {stores.filter((s) => s.platform === 'pickme' && s.isActive !== false).length} Branches
                      </span>
                    )}
                  </div>
                  <span className="text-[var(--text-secondary)] font-mono">{(pkmOrders || []).length} orders</span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--text-secondary)]">
                    Comm: -Rs. {(pkmOrders || []).reduce((s, o) => s + (o?.platformFeeAmount || 0), 0).toLocaleString()}
                  </span>
                  <span className="text-[var(--text-primary)] font-mono tabular-nums font-medium">
                    Rs. {(pkmOrders || []).reduce((s, o) => s + (o?.grossTotal || 0), 0).toLocaleString()}
                  </span>
                </div>
              </div>

              {/* Uber Eats (15.4%) */}
              <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                <div className="flex items-center justify-between text-xs mb-1">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                    <span className="font-medium text-[var(--text-primary)]">Uber Eats Retail (15.4%)</span>
                    {stores.filter((s) => s.platform === 'ubereats').length > 0 && (
                      <span className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]">
                        {stores.filter((s) => s.platform === 'ubereats' && s.isActive !== false).length} Branches
                      </span>
                    )}
                  </div>
                  <span className="text-[var(--text-secondary)] font-mono">{(ubrOrders || []).length} orders</span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--text-secondary)]">
                    Comm: -Rs. {(ubrOrders || []).reduce((s, o) => s + (o?.platformFeeAmount || 0), 0).toLocaleString()}
                  </span>
                  <span className="text-[var(--text-primary)] font-mono tabular-nums font-medium">
                    Rs. {(ubrOrders || []).reduce((s, o) => s + (o?.grossTotal || 0), 0).toLocaleString()}
                  </span>
                </div>

                {/* Live Uber Eats Action Items */}
                <div className="space-y-2.5 overflow-visible">
                {ubrOrders.slice(0, 8)
                  .map((order, idx) => {
                    const uberOrder = order as any;
                    const effectiveStatus = getRawUberOrderStatus(uberOrder) || 'PENDING_ACCEPTANCE';
                    const stage = normalizeUberOrderStage(effectiveStatus, true);
                    const uberOriginalUuid =
                      getUberTargetOrderId(uberOrder) ||
                      String(uberOrder._id || order.id || order.invoiceNumber || `ubr-${idx}`);
                    const displayOrderCode = uberOrder.display_id
                      ? String(uberOrder.display_id).replace(/^UBER-/i, '').toUpperCase()
                      : String(uberOrder.order_number || uberOrder.short_display_id || order.invoiceNumber || '')
                          .replace(/^UBER-/i, '')
                          .toUpperCase();

                    return (
                      <div
                        key={`${order.id || uberOriginalUuid || 'ubr'}-${idx}`}
                        className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-sm order-card"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                              {order.branchName ? `Uber Eats (${order.branchName})` : 'Uber Eats Retail (Central Hub)'}
                            </h3>
                            <span className="font-mono text-[11px] font-bold text-[var(--accent-primary)]">
                              #{displayOrderCode}
                            </span>
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                                stage === 'READY' || stage === 'COMPLETED'
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                  : stage === 'CANCELLED'
                                  ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300'
                                  : stage === 'ACCEPTED'
                                  ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]'
                                  : 'bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]'
                              }`}
                            >
                              {effectiveStatus}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-[var(--text-secondary)] truncate">
                            {order.customerName} • {order.city || order.branchName || 'Colombo'} •{' '}
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              Rs. {Number(order.grossTotal || 0).toLocaleString()}
                            </span>
                          </p>
                        </div>

                        <OrderActionCell
                          orderId={uberOriginalUuid}
                          status={effectiveStatus}
                          loading={Boolean(
                            orderActionLoading && orderActionLoading.startsWith(`${uberOriginalUuid}-`)
                          )}
                          isUberOrder={isUberItem(order)}
                          onAction={(_, actionType: OrderActionType, reason) =>
                            handleOrderAction(
                              actionType.toLowerCase() as 'accept' | 'ready' | 'cancel',
                              uberOrder,
                              reason
                            )
                          }
                          onPrintLabel={() => setSelectedOrderForThermalPrint(order)}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* WooCommerce */}
              <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                <div className="flex items-center justify-between text-xs mb-1">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-indigo-500"></span>
                    <span className="font-medium text-[var(--text-primary)]">WooCommerce Website</span>
                  </div>
                  <span className="text-[var(--text-secondary)] font-mono">{(wcOrders || []).length} orders</span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--text-secondary)]">Trans Express Auto-Linked</span>
                  <span className="text-[var(--text-primary)] font-mono tabular-nums font-medium">
                    Rs. {(wcOrders || []).reduce((s, o) => s + (o?.grossTotal || 0), 0).toLocaleString()}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="mt-4 pt-3 border-t border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] flex justify-between">
            <span>Total Fees & Gateway Costs:</span>
            <span className="text-amber-700 dark:text-amber-400 font-mono tabular-nums font-medium">
              -Rs. {totalCommissionsDeducted.toLocaleString()}
            </span>
          </div>
        </div>

        {/* Live Invoices Table */}
        <div className="lg:col-span-2 p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">Recent Transactions & Invoices</h3>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                Multi-channel aggregation with automated platform & payment gateway fees
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab('pos')}
              className="text-xs text-[var(--accent-primary)] hover:text-[var(--accent-primary-hover)] font-medium cursor-pointer"
            >
              Open Invoices & Returns →
            </button>
          </div>

          {/* Clean Orders Filter Tabs + Search */}
          {(() => {
            const matchesTab = (order: Order, tab: typeof orderFilterTab) => {
              if (tab === 'ALL') return true;
              const isUber = isUberItem(order);
              if (isUber) {
                const stage = normalizeUberOrderStage(getRawUberOrderStatus(order), true);
                if (tab === 'NEW') return stage === 'PENDING';
                if (tab === 'PREPARING') return stage === 'ACCEPTED';
                if (tab === 'READY') return stage === 'READY';
                return stage === 'COMPLETED' || stage === 'CANCELLED';
              }
              const s = String((order as any).uberStatus || order.status || '').trim().toUpperCase();
              if (tab === 'NEW') {
                return (
                  s === 'PENDING_ACCEPTANCE' ||
                  s === 'PENDING ACCEPTANCE' ||
                  s === 'CREATED' ||
                  s === 'PENDING' ||
                  s === 'NEW'
                );
              }
              if (tab === 'PREPARING') return s === 'PROCESSING' || s === 'ACCEPTED' || s === 'PREPARING';
              if (tab === 'READY') return s === 'READY_FOR_PICKUP' || s === 'READY FOR PICKUP' || s === 'READY';
              return s === 'COMPLETED' || s === 'DELIVERED' || s === 'CANCELLED' || s === 'RETURNED';
            };
            const q = orderSearch.trim().toLowerCase();
            const filteredTableOrders = invoiceTableOrders.filter((o) => {
              if (!matchesTab(o, orderFilterTab)) return false;
              if (!q) return true;
              return (
                String(o.invoiceNumber || '').toLowerCase().includes(q) ||
                String((o as any).display_id || '').toLowerCase().includes(q) ||
                String(o.customerName || '').toLowerCase().includes(q) ||
                String(o.channelName || '').toLowerCase().includes(q)
              );
            });

            return (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[
                      { key: 'ALL', label: `All Orders (${invoiceTableOrders.length})` },
                      { key: 'NEW', label: `New (${invoiceTableOrders.filter((o) => matchesTab(o, 'NEW')).length})` },
                      { key: 'PREPARING', label: `Preparing (${invoiceTableOrders.filter((o) => matchesTab(o, 'PREPARING')).length})` },
                      { key: 'READY', label: `Ready (${invoiceTableOrders.filter((o) => matchesTab(o, 'READY')).length})` },
                      { key: 'DONE', label: 'Completed / Cancelled' },
                    ].map((tab) => {
                      const active = orderFilterTab === tab.key;
                      return (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setOrderFilterTab(tab.key as typeof orderFilterTab)}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                            active
                              ? 'bg-[var(--accent-primary)] text-white shadow-sm'
                              : 'border border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                          }`}
                        >
                          {tab.label}
                        </button>
                      );
                    })}
                  </div>

                  <input
                    type="text"
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                    placeholder="Search order #, customer, channel..."
                    className="w-full sm:w-56 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent-primary)] focus:outline-none"
                  />
                </div>

                {/* Mobile Card View (Phone UI) */}
                <div className="md:hidden space-y-2.5">
                  {filteredTableOrders.length === 0 ? (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] py-8 px-4 text-center text-xs text-[var(--text-secondary)]">
                      {safeOrders.length === 0 ? 'No Recent Invoices or Orders' : 'Orders හමු වුණේ නැහැ.'}
                    </div>
                  ) : (
                    filteredTableOrders.slice(0, 20).map((order, idx) => {
                      const isUber = isUberItem(order);
                      const targetUberId = getUberTargetOrderId(order as any);
                      const idToPass = String((order as any)._id || order.id || order.invoiceNumber);
                      const rowStatus = isUber
                        ? getRawUberOrderStatus(order) || 'PENDING_ACCEPTANCE'
                        : String((order as any).uberStatus || order.status || '');
                      const rowStatusUpper = rowStatus.toUpperCase();
                      const uberStage = isUber ? normalizeUberOrderStage(rowStatus, true) : null;
                      const displayOrderNo = isUber
                        ? String(
                            (order as any).display_id ||
                              (order as any).order_number ||
                              (order as any).short_display_id ||
                              order.invoiceNumber ||
                              ''
                          )
                            .replace(/^UBER-/i, '')
                            .toUpperCase()
                        : order.invoiceNumber;

                      return (
                        <div
                          key={`mob-${order.id || order.invoiceNumber || 'ord'}-${idx}`}
                          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3.5 space-y-2.5 shadow-sm"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-mono font-bold text-xs text-[var(--accent-primary)]">
                                  {displayOrderNo}
                                </span>
                                <span
                                  className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold ${
                                    (uberStage ? uberStage === 'READY' || uberStage === 'COMPLETED' : false) ||
                                    rowStatusUpper === 'COMPLETED' ||
                                    rowStatusUpper === 'DELIVERED' ||
                                    rowStatusUpper === 'READY_FOR_PICKUP' ||
                                    rowStatusUpper === 'READY FOR PICKUP' ||
                                    rowStatusUpper === 'READY'
                                      ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]'
                                      : uberStage === 'CANCELLED' ||
                                        rowStatusUpper === 'RETURNED' ||
                                        rowStatusUpper === 'CANCELLED'
                                      ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300'
                                      : 'bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]'
                                  }`}
                                >
                                  {rowStatus}
                                </span>
                              </div>
                              <p className="mt-1 text-xs font-medium text-[var(--text-primary)] truncate">
                                {order.customerName}
                              </p>
                              <p className="text-[11px] text-[var(--text-secondary)] truncate">
                                {order.channelName}
                              </p>
                            </div>
                            <div className="text-right shrink-0">
                              <div className="font-mono text-xs font-bold text-emerald-700 dark:text-emerald-400">
                                Rs. {Number(order.grossTotal || 0).toLocaleString()}
                              </div>
                              <div className="text-[10px] font-mono text-[var(--text-secondary)]">
                                Net: Rs. {Number(order.netProfit || 0).toLocaleString()}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center justify-end pt-1 border-t border-[var(--border-subtle)]">
                            <OrderActionCell
                              orderId={targetUberId || idToPass}
                              status={rowStatus}
                              loading={Boolean(
                                targetUberId &&
                                  orderActionLoading &&
                                  orderActionLoading.startsWith(`${targetUberId}-`)
                              )}
                              isUberOrder={isUber}
                              readyLabel="Mark Ready"
                              onAction={(_, actionType: OrderActionType, reason) =>
                                handleOrderAction(
                                  actionType.toLowerCase() as 'accept' | 'ready' | 'cancel',
                                  order as any,
                                  reason
                                )
                              }
                              onPrintInvoice={() => setSelectedOrderForInvoice(order)}
                              onPrintLabel={() => setSelectedOrderForThermalPrint(order)}
                              onReturnOrder={
                                order.status !== 'Returned' ? () => handleReturnOrder(idToPass) : undefined
                              }
                              returning={orderActionLoading === `${idToPass}-return`}
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="hidden md:block overflow-x-auto lg:overflow-visible rounded-xl border border-[var(--border-subtle)]">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] text-[var(--text-secondary)] uppercase font-mono text-[10px] tracking-wider">
                      <tr>
                        <th className="py-3 px-3.5">Invoice No</th>
                        <th className="py-3 px-3.5">Channel &amp; Gateway</th>
                        <th className="py-3 px-3.5">Customer</th>
                        <th className="py-3 px-3.5 text-center">Status</th>
                        <th className="py-3 px-3.5 text-right">Net Profit</th>
                        <th className="py-3 px-3.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)] font-sans text-[var(--text-primary)]">
                      {filteredTableOrders.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-12 text-center text-[var(--text-secondary)]">
                            <div className="flex flex-col items-center justify-center gap-2 max-w-sm mx-auto">
                              <ShoppingCart className="w-8 h-8 text-[var(--text-secondary)] opacity-60" />
                              <p className="font-semibold text-[var(--text-primary)] text-xs">
                                {safeOrders.length === 0 ? 'No Recent Invoices or Orders' : 'Orders හමු වුණේ නැහැ.'}
                              </p>
                              <p className="text-[11px] text-[var(--text-secondary)]">
                                {safeOrders.length === 0
                                  ? 'Create sales orders in the POS terminal or connect external store webhooks to populate real-time analytics.'
                                  : 'Try clearing the search filter or selecting another order tab.'}
                              </p>
                              {safeOrders.length === 0 && (
                                <button
                                  type="button"
                                  onClick={() => onNavigateTab('pos')}
                                  className="mt-1 px-3.5 py-1.5 bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white rounded-xl text-xs font-semibold shadow-sm transition-colors cursor-pointer"
                                >
                                  Open POS Terminal
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ) : (
                        filteredTableOrders.slice(0, 20).map((order, idx) => {
                          const targetUberId = getUberTargetOrderId(order as any);
                          const idToPass = String((order as any)._id || order.id || order.invoiceNumber);
                          const isUberBusy = Boolean(
                            targetUberId && orderActionLoading && orderActionLoading.startsWith(`${targetUberId}-`)
                          );
                          const isReturning = orderActionLoading === `${idToPass}-return`;

                          return (
                            <tr
                              key={`${order.id || order.invoiceNumber || 'ord'}-${idx}`}
                              className="hover:bg-[var(--bg-subtle)]/50 transition-colors duration-150"
                            >
                              <td className="py-3 px-3.5 font-mono font-medium text-[var(--text-primary)]">
                                <div className="font-bold text-[var(--accent-primary)]">
                                  {isUberItem(order)
                                    ? String(
                                        (order as any).display_id ||
                                          (order as any).order_number ||
                                          (order as any).short_display_id ||
                                          order.invoiceNumber ||
                                          ''
                                      )
                                        .replace(/^UBER-/i, '')
                                        .toUpperCase()
                                    : order.invoiceNumber}
                                </div>
                                {order.waybillNumber ? (
                                  <div className="text-[10px] text-cyan-700 dark:text-cyan-400 font-mono flex items-center gap-1 mt-0.5">
                                    <Truck className="w-2.5 h-2.5" />
                                    <span>TX: {order.waybillNumber}</span>
                                  </div>
                                ) : order.courierStatus === 'COURIER_NOT_REQUIRED' ? (
                                  <div
                                    className="text-[10px] text-[var(--text-secondary)] font-mono flex items-center gap-1 mt-0.5 truncate max-w-[145px]"
                                    title={order.courierSkipReason || 'Courier not required'}
                                  >
                                    <span className="truncate">
                                      {/pickup/i.test(String(order.courierSkipReason || ''))
                                        ? 'Store Pickup · No Courier'
                                        : 'Gift/Digital · No Courier'}
                                    </span>
                                  </div>
                                ) : order.waybillError ? (
                                  <div
                                    className="text-[10px] text-rose-700 dark:text-rose-400 font-mono flex items-center gap-1 mt-0.5 truncate max-w-[120px]"
                                    title={order.waybillError}
                                  >
                                    <AlertTriangle className="w-2.5 h-2.5 flex-shrink-0" />
                                    <span className="truncate">Courier Error</span>
                                  </div>
                                ) : null}
                              </td>
                              <td className="py-3 px-3.5">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[var(--text-primary)] font-medium">{order.channelName}</span>
                                  {order.branchName && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                                      📍 {order.branchName}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 text-[10px] text-[var(--text-secondary)] font-mono mt-0.5">
                                  <span className="text-[var(--accent-primary)]">
                                    {order.paymentGatewayName} ({order.gatewayFeePercent}%)
                                  </span>
                                  {order.externalStoreId && (
                                    <span className="text-[var(--text-secondary)]">· {order.externalStoreId}</span>
                                  )}
                                </div>
                              </td>
                              <td className="py-3 px-3.5">
                                <div className="text-[var(--text-primary)] font-medium">{order.customerName}</div>
                                <div className="text-[var(--text-secondary)] text-[11px]">{order.city}</div>
                              </td>
                              <td className="py-3 px-3.5 text-center">
                                {(() => {
                                  const isUber = isUberItem(order);
                                  const rowStatus = isUber
                                    ? getRawUberOrderStatus(order) || 'PENDING_ACCEPTANCE'
                                    : String((order as any).uberStatus || order.status || '');
                                  const rowStatusUpper = rowStatus.toUpperCase();
                                  const uberStage = isUber ? normalizeUberOrderStage(rowStatus, true) : null;
                                  return (
                                    <span
                                      className={`inline-block px-2.5 py-0.5 rounded-full text-[10px] font-mono font-semibold ${
                                        (uberStage ? uberStage === 'READY' || uberStage === 'COMPLETED' : false) ||
                                        rowStatusUpper === 'COMPLETED' ||
                                        rowStatusUpper === 'DELIVERED' ||
                                        rowStatusUpper === 'READY_FOR_PICKUP' ||
                                        rowStatusUpper === 'READY FOR PICKUP' ||
                                        rowStatusUpper === 'READY'
                                          ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)]'
                                          : uberStage === 'CANCELLED' ||
                                            rowStatusUpper === 'RETURNED' ||
                                            rowStatusUpper === 'CANCELLED'
                                          ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30'
                                          : 'bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]'
                                      }`}
                                    >
                                      {rowStatus}
                                    </span>
                                  );
                                })()}
                              </td>
                              <td className="py-3 px-3.5 text-right font-mono tabular-nums font-semibold">
                                {order.profitStatus === 'Pending / Inventory Not Found' || order.hasUnregisteredItems ? (
                                  <span className="inline-block px-2 py-0.5 rounded text-[10px] font-mono bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] whitespace-nowrap">
                                    Pending Valuation
                                  </span>
                                ) : (
                                  <span className="text-emerald-700 dark:text-emerald-400">
                                    Rs. {Number(order.netProfit || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                                  </span>
                                )}
                              </td>
                              <td className="py-3 px-3.5 text-right">
                                {(() => {
                                  const isUber = isUberItem(order);
                                  const rowStatus = isUber
                                    ? getRawUberOrderStatus(order) || 'PENDING_ACCEPTANCE'
                                    : String((order as any).uberStatus || order.status || '');
                                  return (
                                    <OrderActionCell
                                      orderId={targetUberId || idToPass}
                                      status={rowStatus}
                                      loading={isUberBusy}
                                      isUberOrder={isUber}
                                      readyLabel="Mark Ready"
                                  onAction={(_, actionType: OrderActionType, reason) =>
                                    handleOrderAction(
                                      actionType.toLowerCase() as 'accept' | 'ready' | 'cancel',
                                      order as any,
                                      reason
                                    )
                                  }
                                      onPrintInvoice={() => setSelectedOrderForInvoice(order)}
                                      onPrintLabel={() => setSelectedOrderForThermalPrint(order)}
                                      onReturnOrder={
                                        order.status !== 'Returned' ? () => handleReturnOrder(idToPass) : undefined
                                      }
                                      returning={isReturning}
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
              </>
            );
          })()}
        </div>
      </div>

      {/* Live WooCommerce Webhook Audit Stream */}
      <WebhookAuditLogSection
        events={wooWebhookRows}
        orders={orders}
        waybills={waybills}
        onRefreshEvents={onRefreshWebhookEvents}
        onClearEvents={onClearWebhookEvents}
        onTriggerTestOrder={onTriggerTestOrder}
        title="Live WooCommerce Webhook Events & Transaction Stream"
        subtitle="Authoritative WooCommerce order verification active. Auto-executes Trans Express waybills and SMSlenz confirmations for eligible courier shipments."
        onNavigateTab={onNavigateTab}
        onOrderStatusSync={onOrderStatusSync}
        onOrderUpdated={onOrderUpdated}
      />

      {/* A4 Warranty Invoice Modal */}
      {selectedOrderForInvoice && (
        <A4WarrantyInvoiceModal
          order={selectedOrderForInvoice}
          onClose={() => setSelectedOrderForInvoice(null)}
          products={products}
        />
      )}

      {/* 4x6 Daraz-Style Thermal Shipping Waybill Modal */}
      {selectedOrderForThermalPrint && (
        <ThermalWaybillModal
          order={selectedOrderForThermalPrint}
          orders={orders}
          waybills={waybills}
          products={products}
          onClose={() => setSelectedOrderForThermalPrint(null)}
        />
      )}

      {/* Uber Eats Order Action Modal */}
      {selectedUberOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 dark:bg-black/80 backdrop-blur-sm">
          <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl max-w-lg w-full p-6 shadow-2xl relative max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
                <h3 className="text-sm font-bold text-[var(--text-primary)]">Uber Eats Order Dispatcher</h3>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={Boolean(uberFulfillmentBusy)}
                  onClick={() => handleUberFulfillmentAction(selectedUberOrder, { action: 'get_order' })}
                  className="px-2 py-1 rounded-lg text-[10px] font-medium bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  title="Sync latest items & state via GET /v2/eats/order"
                >
                  <RefreshCw className={`w-3 h-3 ${uberFulfillmentBusy === 'get_order' ? 'animate-spin' : ''}`} />
                  <span>Sync v2</span>
                </button>
                <button
                  onClick={() => {
                    setFulfillmentDraft(null);
                    setSelectedUberOrder(null);
                  }}
                  className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] p-1 rounded-lg hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="mt-4 space-y-2.5 text-xs text-[var(--text-primary)]">
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Order ID:</span>
                <span className="font-mono font-bold text-[var(--accent-primary)]">
                  {isUberItem(selectedUberOrder)
                    ? String(
                        (selectedUberOrder as any).display_id ||
                          (selectedUberOrder as any).order_number ||
                          (selectedUberOrder as any).short_display_id ||
                          selectedUberOrder.invoiceNumber ||
                          selectedUberOrder.id ||
                          ''
                      )
                        .replace(/^UBER-/i, '')
                        .toUpperCase()
                    : (selectedUberOrder.invoiceNumber || selectedUberOrder.id)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Customer:</span>
                <span className="font-medium text-[var(--text-primary)]">{selectedUberOrder.customerName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Branch Location:</span>
                <span className="font-medium text-[var(--text-primary)]">📍 {selectedUberOrder.branchName || 'Colombo Main'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Current Status:</span>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)]">
                  {getRawUberOrderStatus(selectedUberOrder) || 'PENDING_ACCEPTANCE'}
                </span>
              </div>
              {selectedUberOrder.liveOrderEditSummary && (
                <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-700/40 text-[11px] text-amber-800 dark:text-amber-300">
                  {selectedUberOrder.liveOrderEditSummary}
                </div>
              )}
              <div className="flex justify-between pt-2 border-t border-[var(--border-subtle)]">
                <span className="text-[var(--text-secondary)]">Gross Total:</span>
                <span className="font-mono font-bold text-[var(--text-primary)] text-sm">
                  Rs. {selectedUberOrder.grossTotal?.toLocaleString()}
                </span>
              </div>
            </div>

            {/* Retail Fulfillment, DMC & Ready Time Controls */}
            <div className="mt-4 pt-3 border-t border-[var(--border-subtle)] space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-secondary)]">Riders (DMC):</span>
                  <select
                    value={dmcDraft}
                    onChange={(e) => setDmcDraft(Number(e.target.value) || 1)}
                    className="px-2 py-1 rounded-md bg-[var(--bg-app)] border border-[var(--border-subtle)] text-[11px] font-mono"
                  >
                    {[1, 2, 3, 4, 5].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={Boolean(uberFulfillmentBusy)}
                    onClick={() =>
                      handleUberFulfillmentAction(selectedUberOrder, {
                        action: 'update_dmc',
                        delivery_partner_count: dmcDraft,
                      })
                    }
                    className="px-2 py-1 rounded-md text-[10px] font-semibold bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
                  >
                    {uberFulfillmentBusy === 'update_dmc' ? 'Saving...' : 'Set DMC'}
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">Ready in:</span>
                  {[10, 15, 20].map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      disabled={Boolean(uberFulfillmentBusy)}
                      onClick={() =>
                        handleUberFulfillmentAction(selectedUberOrder, {
                          action: 'update_ready_time',
                          addMinutes: mins,
                        })
                      }
                      className="px-2 py-1 rounded-md text-[10px] font-mono bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
                    >
                      +{mins}m
                    </button>
                  ))}
                </div>
              </div>

              {(selectedUberOrder.items || []).length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                    Retail Item Fulfillment (Out of Stock / Adjust / Substitute)
                  </div>
                  <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                    {(selectedUberOrder.items || []).map((it, idx) => {
                      const itemId = String(it.uberItemId || it.sku || `item-${idx + 1}`);
                      return (
                        <div
                          key={`${itemId}-${idx}`}
                          className="flex items-center justify-between gap-2 p-2 rounded-lg bg-[var(--bg-subtle)]/70 border border-[var(--border-subtle)] text-[11px]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="font-medium text-[var(--text-primary)] truncate">
                              {it.quantity}x {it.name}
                            </div>
                            <div className="text-[10px] font-mono text-[var(--text-secondary)] truncate">
                              ID: {itemId}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setFulfillmentDraft({
                                itemIndex: idx,
                                itemId,
                                instanceId: it.uberInstanceId,
                                itemTitle: it.name,
                                actionType: 'REMOVE_ITEM',
                                availableQty: Math.max(0, (it.quantity || 1) - 1),
                                substituteId: '',
                                substituteTitle: '',
                              })
                            }
                            className="px-2 py-1 rounded text-[10px] font-medium bg-[var(--bg-surface)] hover:bg-[var(--border-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)] cursor-pointer shrink-0"
                          >
                            Resolve Issue
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {fulfillmentDraft && (
                    <div className="p-2.5 rounded-lg bg-[var(--bg-app)] border border-[var(--border-subtle)] space-y-2 text-[11px]">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-[var(--text-primary)] truncate">
                          {fulfillmentDraft.itemTitle}
                        </span>
                        <button
                          type="button"
                          onClick={() => setFulfillmentDraft(null)}
                          className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        {(['REMOVE_ITEM', 'ADJUST_ITEM', 'REPLACE_FOR_ME'] as const).map((act) => (
                          <button
                            key={act}
                            type="button"
                            onClick={() => setFulfillmentDraft({ ...fulfillmentDraft, actionType: act })}
                            className={`px-2 py-1 rounded text-[10px] font-medium border cursor-pointer ${
                              fulfillmentDraft.actionType === act
                                ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)]'
                                : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-subtle)]'
                            }`}
                          >
                            {act === 'REMOVE_ITEM'
                              ? 'Out of Stock'
                              : act === 'ADJUST_ITEM'
                              ? 'Partial Qty'
                              : 'Substitute'}
                          </button>
                        ))}
                      </div>
                      {fulfillmentDraft.actionType === 'ADJUST_ITEM' && (
                        <input
                          type="number"
                          min={0}
                          value={fulfillmentDraft.availableQty}
                          onChange={(e) =>
                            setFulfillmentDraft({
                              ...fulfillmentDraft,
                              availableQty: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          placeholder="Available quantity"
                          className="w-full px-2.5 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono"
                        />
                      )}
                      {fulfillmentDraft.actionType === 'REPLACE_FOR_ME' && (
                        <div className="grid grid-cols-2 gap-1.5">
                          <input
                            type="text"
                            value={fulfillmentDraft.substituteId}
                            onChange={(e) =>
                              setFulfillmentDraft({ ...fulfillmentDraft, substituteId: e.target.value })
                            }
                            placeholder="Substitute Item ID / SKU"
                            className="px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono"
                          />
                          <input
                            type="text"
                            value={fulfillmentDraft.substituteTitle}
                            onChange={(e) =>
                              setFulfillmentDraft({
                                ...fulfillmentDraft,
                                substituteTitle: e.target.value,
                              })
                            }
                            placeholder="Substitute Name"
                            className="px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs"
                          />
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(uberFulfillmentBusy)}
                        onClick={() =>
                          handleUberFulfillmentAction(selectedUberOrder, {
                            action: 'resolve_fulfillment_issues',
                            fulfillment_issues: [
                              {
                                fulfillment_issue_type:
                                  fulfillmentDraft.actionType === 'ADJUST_ITEM'
                                    ? 'PARTIAL_AVAILABILITY'
                                    : 'OUT_OF_ITEM',
                                fulfillment_action_type: fulfillmentDraft.actionType,
                                root_item: {
                                  id: fulfillmentDraft.itemId,
                                  ...(fulfillmentDraft.instanceId
                                    ? { instance_id: fulfillmentDraft.instanceId }
                                    : {}),
                                  title: fulfillmentDraft.itemTitle,
                                },
                                ...(fulfillmentDraft.actionType === 'ADJUST_ITEM'
                                  ? { item_availability_info: { quantity: fulfillmentDraft.availableQty } }
                                  : {}),
                                ...(fulfillmentDraft.actionType === 'REPLACE_FOR_ME' &&
                                fulfillmentDraft.substituteId
                                  ? {
                                      item_substitute: {
                                        id: fulfillmentDraft.substituteId,
                                        title: fulfillmentDraft.substituteTitle || 'Substitute Item',
                                      },
                                    }
                                  : {}),
                              },
                            ],
                          })
                        }
                        className="w-full py-1.5 rounded-lg bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white font-semibold text-xs cursor-pointer disabled:opacity-50"
                      >
                        {uberFulfillmentBusy === 'resolve_fulfillment_issues'
                          ? 'Sending to Uber Eats...'
                          : 'Submit Fulfillment Resolution'}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Action Button Group */}
            <div className="flex gap-2 mt-4">
              {(() => {
                const modalStage = normalizeUberOrderStage(
                  getRawUberOrderStatus(selectedUberOrder),
                  isUberItem(selectedUberOrder)
                );
                if (modalStage === 'PENDING') {
                  return (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(orderActionLoading)}
                        onClick={async () => {
                          const ok = await handleOrderAction('accept', selectedUberOrder as any);
                          if (ok) setSelectedUberOrder(null);
                        }}
                        className="bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white px-3.5 py-2 rounded-lg font-semibold flex-1 cursor-pointer transition-colors text-xs inline-flex items-center justify-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{orderActionLoading?.endsWith('-ACCEPT') ? 'Accepting...' : 'Accept'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(orderActionLoading)}
                        onClick={async () => {
                          const ok = await handleOrderAction('cancel', selectedUberOrder as any);
                          if (ok) setSelectedUberOrder(null);
                        }}
                        className="rounded-lg border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25 px-3.5 py-2 font-semibold flex-1 cursor-pointer transition-colors text-xs inline-flex items-center justify-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span>Deny / Cancel</span>
                      </button>
                    </>
                  );
                }
                if (modalStage === 'ACCEPTED') {
                  return (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(orderActionLoading)}
                        onClick={async () => {
                          const ok = await handleOrderAction('ready', selectedUberOrder as any);
                          if (ok) setSelectedUberOrder(null);
                        }}
                        className="bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white px-3.5 py-2 rounded-lg font-semibold flex-1 cursor-pointer transition-colors text-xs inline-flex items-center justify-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{orderActionLoading?.endsWith('-READY') ? 'Updating...' : 'Ready'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(orderActionLoading)}
                        onClick={async () => {
                          const ok = await handleOrderAction('cancel', selectedUberOrder as any);
                          if (ok) setSelectedUberOrder(null);
                        }}
                        className="rounded-lg border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25 px-3.5 py-2 font-semibold flex-1 cursor-pointer transition-colors text-xs inline-flex items-center justify-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    </>
                  );
                }
                if (modalStage === 'READY') {
                  return (
                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300">
                      ✓ Ready for Pickup
                    </span>
                  );
                }
                if (modalStage === 'CANCELLED') {
                  return (
                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300">
                      Cancelled
                    </span>
                  );
                }
                return null;
              })()}
            </div>
          </div>
        </div>
      )}
      {/* QUICK INWARD RESTOCK MODAL (BACKLOG AUTO-DEDUCTION) */}
      {quickRestockItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 dark:bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-xl">
            {(() => {
              const targetWaiting = safeOrders.filter(
                (o) =>
                  (o.hasUnregisteredItems ||
                    o.profitStatus === 'Pending / Inventory Not Found' ||
                    o.status === 'Pending') &&
                  (o.items || []).some(
                    (it) =>
                      (it.sku && it.sku.toUpperCase() === quickRestockItem.sku.toUpperCase()) ||
                      (it.name && it.name.toLowerCase().includes(quickRestockItem.name.toLowerCase())) ||
                      (quickRestockItem.name && quickRestockItem.name.toLowerCase().includes(it.name.toLowerCase()))
                  )
              );
              const targetNeededUnits = targetWaiting.reduce((sum, o) => {
                const match = (o.items || []).filter(
                  (it) =>
                    (!it.isRegistered || it.costPrice <= 0 || o.hasUnregisteredItems || o.status === 'Pending') &&
                    ((it.sku && it.sku.toUpperCase() === quickRestockItem.sku.toUpperCase()) ||
                      (it.name && it.name.toLowerCase().includes(quickRestockItem.name.toLowerCase())) ||
                      (quickRestockItem.name && quickRestockItem.name.toLowerCase().includes(it.name.toLowerCase())))
                );
                return sum + match.reduce((s, it) => s + (it.quantity || 1), 0);
              }, 0);

              const currentProd = products.find((p) => p.sku.toUpperCase() === quickRestockItem.sku.toUpperCase());
              const currentStoreHeld = currentProd?.storeStock ?? currentProd?.stockStore ?? currentProd?.stockQuantity ?? 0;

              return (
                <RestockGRNForm
                  product={{
                    sku: quickRestockItem.sku,
                    title: quickRestockItem.name,
                    name: quickRestockItem.name,
                    costPrice: quickRestockItem.suggestedCost,
                    currentStoreStock: currentStoreHeld,
                  }}
                  suppliers={[
                    { name: 'WOWTEK Direct Import' },
                    { name: 'Singer Digital Sri Lanka' },
                    { name: 'Chama Computers Colombo' },
                  ]}
                  pendingWaitingCount={targetWaiting.length}
                  pendingNeededUnits={targetNeededUnits}
                  onRestock={async (data) => {
                    if (!onRestockProduct) return;
                    setRestockLoading(true);
                    try {
                      const res = await onRestockProduct(
                        data.sku,
                        data.restockQty,
                        0, // Store stock only
                        data.costPrice,
                        data.batchRef,
                        data.supplier
                      );
                      setQuickRestockItem(null);
                      setRestockSuccessMsg(
                        res?.message ||
                          `GRN Restock processed for ${data.sku}! Pending backlog orders auto-deducted and moved to active with verified profits.`
                      );
                      setTimeout(() => setRestockSuccessMsg(null), 6000);
                    } catch (err: any) {
                      console.error('Restock error:', err);
                    } finally {
                      setRestockLoading(false);
                    }
                  }}
                  onCancel={() => setQuickRestockItem(null)}
                />
              );
            })()}
          </div>
        </div>
      )}

      {/* Order Action Feedback Toast */}
      {orderActionToast && (
        <div
          className={`fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-xl text-xs font-semibold shadow-2xl flex items-center gap-2 border ${
            orderActionToast.isError
              ? 'bg-rose-50 text-rose-800 border-rose-300 dark:bg-rose-950 dark:text-rose-200 dark:border-rose-700/60'
              : 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border-[var(--border-subtle)]'
          }`}
        >
          {orderActionToast.isError ? (
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
          ) : (
            <CheckCircle2 className="w-4 h-4" />
          )}
          <span>{orderActionToast.message}</span>
        </div>
      )}
    </div>
  );
};
