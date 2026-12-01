'use client';

import React, { useState } from 'react';
import {
  Truck,
  Printer,
  Search,
  CheckCircle2,
  Clock,
  AlertCircle,
  Package,
  DollarSign,
  Trash2,
  FileText,
  AlertTriangle,
  RefreshCw,
  ShieldOff,
  Send,
  MessageSquare,
  Lock,
  ShieldCheck,
  X,
  Download,
  History,
  ImageDown,
} from 'lucide-react';
import {
  Order,
  OrderStatus,
  Product,
  TransExpressWaybill,
  WebhookEvent,
  WooReconcilePreviewItem,
} from '@/types';
import { downloadWaybillAsImage } from '@/lib/waybillImageDownload';
import { WebhookAuditLogSection } from './WebhookAuditLogSection';
import { A4WarrantyInvoiceModal } from './A4WarrantyInvoiceModal';
import { ThermalWaybillModal } from './ThermalWaybillModal';
import { isWooItem } from '@/lib/orderFilters';

interface WaybillsTabProps {
  waybills: TransExpressWaybill[];
  orders?: Order[];
  products?: Product[];
  webhookEvents?: WebhookEvent[];
  onUpdateWaybillStatus: (id: string, status: TransExpressWaybill['status']) => void;
  onMarkLabelPrinted: (id: string) => void;
  onRefreshWebhookEvents?: () => void;
  onClearWebhookEvents?: () => void;
  onTriggerTestOrder?: () => Promise<void>;
  onDeleteWaybill?: (id: string) => void;
  onOrderStatusSync?: (rawOrder: any, nextStatus: OrderStatus) => void;
  onReconcileRefresh?: () => Promise<void> | void;
  onOrderUpdated?: (order: Order, waybill?: TransExpressWaybill | null) => void;
  onRetryWaybill?: (
    order: Order,
    options?: { allowManualReviewBooking?: boolean }
  ) => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  onResendTrackingSms?: (params: {
    waybillId?: string;
    orderId?: string;
    trackingNumber?: string;
    adminToken: string;
  }) => Promise<{
    ok: boolean;
    statusCode: number;
    message?: string;
    error?: string;
  }>;
}

export const WaybillsTab: React.FC<WaybillsTabProps> = ({
  waybills,
  orders = [],
  products = [],
  webhookEvents = [],
  onUpdateWaybillStatus,
  onMarkLabelPrinted,
  onRefreshWebhookEvents,
  onClearWebhookEvents,
  onTriggerTestOrder,
  onDeleteWaybill,
  onOrderStatusSync,
  onReconcileRefresh,
  onOrderUpdated,
  onRetryWaybill,
  onResendTrackingSms,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedOrderForInvoice, setSelectedOrderForInvoice] = useState<Order | null>(null);
  const [selectedWaybillForPrint, setSelectedWaybillForPrint] = useState<TransExpressWaybill | null>(
    null
  );
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [retryingOrderId, setRetryingOrderId] = useState<string | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<{
    orderId: string;
    ok: boolean;
    message: string;
  } | null>(null);

  // Admin session token kept in React memory only (never persisted to localStorage)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [resendingSmsKey, setResendingSmsKey] = useState<string | null>(null);
  const [adminModalOpen, setAdminModalOpen] = useState(false);
  const [adminPasscodeConfigured, setAdminPasscodeConfigured] = useState<boolean | null>(null);
  const [adminPasscodeInput, setAdminPasscodeInput] = useState('');
  const [adminAuthLoading, setAdminAuthLoading] = useState(false);
  const [adminAuthError, setAdminAuthError] = useState<string | null>(null);
  const [pendingResendTarget, setPendingResendTarget] = useState<{
    wb: TransExpressWaybill;
    order?: Order;
  } | null>(null);

  // Admin-only WooCommerce Order Reconciliation modal state
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [reconcileDateFrom, setReconcileDateFrom] = useState('');
  const [reconcileDateTo, setReconcileDateTo] = useState('');
  const [reconcileLoading, setReconcileLoading] = useState(false);
  const [reconcileApplying, setReconcileApplying] = useState(false);
  const [reconcileError, setReconcileError] = useState<string | null>(null);
  const [reconcileItems, setReconcileItems] = useState<WooReconcilePreviewItem[]>([]);
  const [reconcileMeta, setReconcileMeta] = useState<{
    wooRestConfigured: boolean;
    wooRestError?: string;
    summary?: Record<string, number>;
  } | null>(null);
  const [reconcileSelectedIds, setReconcileSelectedIds] = useState<string[]>([]);
  const [reconcileApplyReport, setReconcileApplyReport] = useState<{
    scannedCount: number;
    waybillsCreatedCount: number;
    waybillsRecoveredCount: number;
    smsSentCount: number;
    courierNotRequiredCount: number;
    skippedUnpaidCount: number;
    errorsCount: number;
  } | null>(null);
  const [downloadingWaybillKey, setDownloadingWaybillKey] = useState<string | null>(null);

  const safeWaybills = waybills || [];
  const safeOrders = orders || [];

  // 7 Core Logistics Metrics
  const queuedCount = safeWaybills.filter((w) => w?.status === 'Queued').length;
  const inTransitCount = safeWaybills.filter(
    (w) => w?.status === 'Manifested' || w?.status === 'Dispatched'
  ).length;
  const outForDeliveryCount = safeWaybills.filter((w) => w?.status === 'Out for Delivery').length;
  const deliveredCount = safeWaybills.filter((w) => w?.status === 'Delivered').length;
  const totalCodCollection = safeWaybills.reduce((sum, w) => sum + (Number(w?.codAmount) || 0), 0);

  // Exclude COURIER_NOT_REQUIRED, MANUAL_REVIEW, and already-booked orders from Courier API Errors
  const failedCourierOrders = safeOrders.filter(
    (o) =>
      Boolean(o?.waybillError) &&
      o?.courierStatus !== 'COURIER_NOT_REQUIRED' &&
      o?.courierStatus !== 'MANUAL_REVIEW' &&
      !o?.waybillGenerated
  );

  // Manual Review Orders (Unknown / Unmapped Shipping Method awaiting admin review)
  const manualReviewOrders = safeOrders.filter(
    (o) => o?.courierStatus === 'MANUAL_REVIEW' && !o?.waybillGenerated
  );

  // Separate Excluded Orders (Store Pickup & Gift / Non-Physical Orders)
  const excludedCourierOrders = safeOrders.filter(
    (o) => o?.courierStatus === 'COURIER_NOT_REQUIRED'
  );

  // Rebooking Queue (Orders moved from Audit Feed + failed/timeout orders awaiting waybill creation)
  const rebookingQueueOrders = safeOrders.filter(
    (o) =>
      !o?.waybillGenerated &&
      o?.courierStatus !== 'COURIER_NOT_REQUIRED' &&
      o?.courierStatus !== 'PENDING_PAYMENT' &&
      (o?.courierStatus === 'READY_FOR_REBOOKING' ||
        o?.rebookingStatus === 'READY_FOR_REBOOKING' ||
        o?.courierStatus === 'FAILED' ||
        o?.courierStatus === 'INDETERMINATE_TIMEOUT')
  );

  const courierApiErrorCount = failedCourierOrders.length;

  const findMatchedOrder = (wb: TransExpressWaybill): Order | undefined => {
    return safeOrders.find(
      (o) =>
        o.id === wb.orderId ||
        o.invoiceNumber === wb.orderId ||
        (wb.wcOrderId && String(o.wcOrderId || '') === String(wb.wcOrderId)) ||
        o.transExpressTrackingNumber === wb.trackingNumber ||
        o.waybillNumber === wb.trackingNumber
    );
  };

  const normalizedQuery = (searchQuery || '').toLowerCase().trim();

  const filteredWaybills = safeWaybills.filter((wb) => {
    if (!wb) return false;
    const matchesStatus = statusFilter === 'all' || wb.status === statusFilter;
    const matchedOrder = findMatchedOrder(wb);
    const wcDisplayId =
      matchedOrder?.invoiceNumber ||
      (wb.wcOrderId ? `WT-WC-${wb.wcOrderId}` : wb.orderId || '');
    const matchesSearch =
      !normalizedQuery ||
      (wb.trackingNumber || '').toLowerCase().includes(normalizedQuery) ||
      (wb.recipientName || '').toLowerCase().includes(normalizedQuery) ||
      (wb.destination || '').toLowerCase().includes(normalizedQuery) ||
      (wb.district || '').toLowerCase().includes(normalizedQuery) ||
      wcDisplayId.toLowerCase().includes(normalizedQuery) ||
      String(wb.wcOrderId || '').toLowerCase().includes(normalizedQuery);
    return matchesStatus && matchesSearch;
  });

  const filteredFailedOrders = failedCourierOrders.filter((ord) => {
    if (!normalizedQuery) return true;
    return (
      (ord.invoiceNumber || '').toLowerCase().includes(normalizedQuery) ||
      String(ord.wcOrderId || '').toLowerCase().includes(normalizedQuery) ||
      (ord.customerName || '').toLowerCase().includes(normalizedQuery) ||
      (ord.city || '').toLowerCase().includes(normalizedQuery) ||
      (ord.waybillError || '').toLowerCase().includes(normalizedQuery)
    );
  });

  const filteredRebookingQueueOrders = rebookingQueueOrders.filter((ord) => {
    if (!normalizedQuery) return true;
    return (
      (ord.invoiceNumber || '').toLowerCase().includes(normalizedQuery) ||
      String(ord.wcOrderId || '').toLowerCase().includes(normalizedQuery) ||
      (ord.customerName || '').toLowerCase().includes(normalizedQuery) ||
      (ord.customerPhone || '').toLowerCase().includes(normalizedQuery) ||
      (ord.shippingMethodTitle || ord.shippingMethod || '').toLowerCase().includes(normalizedQuery) ||
      (ord.waybillError || ord.rebookingReason || '').toLowerCase().includes(normalizedQuery) ||
      (ord.waybillNumber || ord.transExpressTrackingNumber || '').toLowerCase().includes(normalizedQuery)
    );
  });

  const hasReadyForRebooking = rebookingQueueOrders.some(
    (o) => o?.courierStatus === 'READY_FOR_REBOOKING' || o?.rebookingStatus === 'READY_FOR_REBOOKING'
  );

  const handlePrintLabel = (wb: TransExpressWaybill) => {
    setSelectedWaybillForPrint(wb);
    onMarkLabelPrinted(wb.id);
  };

  const handleRetryClick = async (
    ord: Order,
    options?: { allowManualReviewBooking?: boolean }
  ) => {
    if (!onRetryWaybill) return;
    setRetryingOrderId(ord.id);
    setRetryFeedback(null);
    try {
      const result = await onRetryWaybill(ord, options);
      setRetryFeedback({
        orderId: ord.id,
        ok: result.ok,
        message:
          result.ok
            ? result.message || 'Waybill generated successfully!'
            : result.error || result.message || 'Waybill retry failed.',
      });
    } catch (err: any) {
      setRetryFeedback({
        orderId: ord.id,
        ok: false,
        message: err?.message || 'Retry request failed.',
      });
    } finally {
      setRetryingOrderId(null);
    }
  };

  const openAdminModalForResend = async (wb: TransExpressWaybill, order?: Order) => {
    setPendingResendTarget({ wb, order });
    setAdminPasscodeInput('');
    setAdminAuthError(null);
    setAdminModalOpen(true);
    try {
      const res = await fetch('/api/admin/auth', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (typeof data?.configured === 'boolean') {
        setAdminPasscodeConfigured(data.configured);
      }
    } catch {
      // Non-blocking
    }
  };

  const executeTrackingSmsResend = async (
    wb: TransExpressWaybill,
    order: Order | undefined,
    tokenToUse: string
  ) => {
    if (!onResendTrackingSms) return;
    const key = wb.id || wb.trackingNumber;
    setResendingSmsKey(key);
    setRetryFeedback(null);
    try {
      const res = await onResendTrackingSms({
        waybillId: wb.id,
        orderId: order?.id || wb.orderId,
        trackingNumber: wb.trackingNumber,
        adminToken: tokenToUse,
      });

      if (res.statusCode === 401) {
        setAdminToken(null);
        await openAdminModalForResend(wb, order);
        setAdminAuthError(res.error || 'Administrator session expired. Please verify passcode.');
        return;
      }

      setRetryFeedback({
        orderId: order?.id || wb.id,
        ok: res.ok,
        message: res.ok
          ? res.message || `Tracking SMS resent for ${wb.trackingNumber}.`
          : res.error || res.message || 'Failed to resend tracking SMS.',
      });
    } finally {
      setResendingSmsKey(null);
    }
  };

  const handleResendSmsClick = async (wb: TransExpressWaybill, order?: Order) => {
    if (!onResendTrackingSms) return;
    if (!adminToken) {
      await openAdminModalForResend(wb, order);
      return;
    }
    await executeTrackingSmsResend(wb, order, adminToken);
  };

  const handleAdminPasscodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminPasscodeInput.trim()) return;
    setAdminAuthLoading(true);
    setAdminAuthError(null);
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: adminPasscodeInput.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data?.token) {
        setAdminAuthError(data?.error || 'Invalid administrator passcode.');
        return;
      }
      setAdminToken(data.token);
      setAdminModalOpen(false);
      setAdminPasscodeInput('');
      if (pendingResendTarget) {
        const target = pendingResendTarget;
        setPendingResendTarget(null);
        await executeTrackingSmsResend(target.wb, target.order, data.token);
      } else if (reconcileOpen) {
        await runReconcilePreview(data.token);
      }
    } catch (err: any) {
      setAdminAuthError(err?.message || 'Failed to verify administrator passcode.');
    } finally {
      setAdminAuthLoading(false);
    }
  };

  const handleDownloadWaybillImage = async (
    wb: TransExpressWaybill,
    format: '4x6' | 'a4'
  ) => {
    const key = `${wb.id}-img-${format}`;
    setDownloadingWaybillKey(key);
    try {
      const lookupId = wb.trackingNumber || wb.id || wb.orderId;
      const result = await downloadWaybillAsImage({
        lookupId,
        trackingNumber: wb.trackingNumber || wb.id,
        format,
      });
      if (!result.ok) {
        setRetryFeedback({
          orderId: wb.id,
          ok: false,
          message: result.error || `Failed to generate ${format.toUpperCase()} waybill image.`,
        });
        return;
      }
      onMarkLabelPrinted(wb.id);
    } catch (err: any) {
      setRetryFeedback({
        orderId: wb.id,
        ok: false,
        message: err?.message || 'Waybill image download failed.',
      });
    } finally {
      setDownloadingWaybillKey(null);
    }
  };

  const handleDownloadWaybillDocument = async (
    wb: TransExpressWaybill,
    format: '4x6' | 'a4'
  ) => {
    const key = `${wb.id}-${format}`;
    setDownloadingWaybillKey(key);
    try {
      const lookupId = encodeURIComponent(wb.trackingNumber || wb.id || wb.orderId);
      const res = await fetch(`/api/waybills/label?id=${lookupId}&format=${format}&download=1`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setRetryFeedback({
          orderId: wb.id,
          ok: false,
          message: data?.error || `Failed to generate ${format.toUpperCase()} waybill document.`,
        });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const ext = (res.headers.get('content-type') || '').includes('pdf') ? 'pdf' : 'html';
      link.download = `WOWTEK-Waybill-${wb.trackingNumber || wb.id}-${format}.${ext}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      onMarkLabelPrinted(wb.id);
    } catch (err: any) {
      setRetryFeedback({
        orderId: wb.id,
        ok: false,
        message: err?.message || 'Waybill download failed.',
      });
    } finally {
      setDownloadingWaybillKey(null);
    }
  };

  const openReconcileModal = async () => {
    setReconcileError(null);
    setReconcileApplyReport(null);
    setReconcileOpen(true);
    try {
      const authRes = await fetch('/api/admin/auth', { cache: 'no-store' });
      const authData = await authRes.json().catch(() => ({}));
      if (typeof authData?.configured === 'boolean') {
        setAdminPasscodeConfigured(authData.configured);
      }
    } catch {
      // Non-blocking
    }
    if (adminToken) {
      await runReconcilePreview(adminToken);
    }
  };

  const runReconcilePreview = async (tokenOverride?: string) => {
    const tokenToUse = tokenOverride || adminToken;
    if (!tokenToUse) return;
    setReconcileLoading(true);
    setReconcileError(null);
    setReconcileApplyReport(null);
    try {
      const res = await fetch('/api/woocommerce/reconcile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenToUse}`,
        },
        body: JSON.stringify({
          mode: 'preview',
          dateFrom: reconcileDateFrom || undefined,
          dateTo: reconcileDateTo || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setAdminToken(null);
        setReconcileError(data?.error || 'Admin authorization required.');
        return;
      }
      if (!res.ok || !data?.ok) {
        setReconcileError(data?.error || 'Failed to scan WooCommerce orders.');
        return;
      }
      const list: WooReconcilePreviewItem[] = Array.isArray(data.items) ? data.items : [];
      setReconcileItems(list);
      setReconcileMeta({
        wooRestConfigured: Boolean(data.wooRestConfigured),
        wooRestError: data.wooRestError,
        summary: data.summary,
      });
      setReconcileSelectedIds(
        list
          .filter(
            (it) =>
              it.recoveryDecision === 'RECOVER_EXISTING_WAYBILL' ||
              it.recoveryDecision === 'BOOK_COURIER_AND_SMS' ||
              it.recoveryDecision === 'MARK_COURIER_NOT_REQUIRED' ||
              it.recoveryDecision === 'UPDATE_STATUS_ONLY'
          )
          .map((it) => it.wcOrderId)
      );
    } catch (err: any) {
      setReconcileError(err?.message || 'Reconciliation preview scan failed.');
    } finally {
      setReconcileLoading(false);
    }
  };

  const runReconcileApply = async () => {
    if (!adminToken || reconcileSelectedIds.length === 0) return;
    setReconcileApplying(true);
    setReconcileError(null);
    try {
      const res = await fetch('/api/woocommerce/reconcile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          mode: 'apply',
          dateFrom: reconcileDateFrom || undefined,
          dateTo: reconcileDateTo || undefined,
          selectedWcOrderIds: reconcileSelectedIds,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setAdminToken(null);
        setReconcileError(data?.error || 'Administrator session expired.');
        return;
      }
      if (!res.ok || !data?.ok) {
        setReconcileError(data?.error || 'Failed to apply WooCommerce reconciliation.');
        return;
      }
      setReconcileApplyReport({
        scannedCount: Number(data.scannedCount || 0),
        waybillsCreatedCount: Number(data.waybillsCreatedCount || 0),
        waybillsRecoveredCount: Number(data.waybillsRecoveredCount || 0),
        smsSentCount: Number(data.smsSentCount || 0),
        courierNotRequiredCount: Number(data.courierNotRequiredCount || 0),
        skippedUnpaidCount: Number(data.skippedUnpaidCount || 0),
        errorsCount: Number(data.errorsCount || 0),
      });
      await runReconcilePreview(adminToken);
      await onReconcileRefresh?.();
      onRefreshWebhookEvents?.();
    } catch (err: any) {
      setReconcileError(err?.message || 'Failed to apply reconciliation.');
    } finally {
      setReconcileApplying(false);
    }
  };

  const openInvoiceForWaybill = (wb: TransExpressWaybill) => {
    const matchedOrder = findMatchedOrder(wb);
    if (matchedOrder) {
      setSelectedOrderForInvoice(matchedOrder);
      return;
    }

    const matchedProd = products.find(
      (p) =>
        (wb.courierNotes && p.name.toLowerCase().includes(wb.courierNotes.toLowerCase())) ||
        p.barcode === wb.trackingNumber
    );
    const validCost = matchedProd && matchedProd.costPrice > 0 ? matchedProd.costPrice : 0;
    const isRegistered = Boolean(matchedProd && matchedProd.costPrice > 0);

    setSelectedOrderForInvoice({
      id: wb.orderId || wb.id,
      invoiceNumber: wb.wcOrderId ? `WT-WC-${wb.wcOrderId}` : `WT-WC-${wb.id.slice(-5)}`,
      wcOrderId: wb.wcOrderId,
      channel: 'woocommerce',
      channelName: 'WooCommerce Store',
      paymentGateway: wb.codAmount > 0 ? 'cash_cod' : 'card_online',
      paymentGatewayName: wb.codAmount > 0 ? 'Cash on Delivery (COD)' : 'Prepaid / Online Card',
      customerName: wb.recipientName,
      customerPhone: wb.recipientPhone,
      deliveryAddress: wb.destination,
      city: wb.district,
      items: [
        {
          sku: matchedProd?.sku || 'WT-WC-PKG',
          barcode: wb.trackingNumber,
          name: wb.courierNotes || 'E-Commerce Package Order',
          quantity: 1,
          unitPrice: wb.codAmount || 0,
          costPrice: validCost,
          isRegistered,
        },
      ],
      grossTotal: wb.codAmount || 0,
      platformFeePercent: 0,
      platformFeeAmount: 0,
      gatewayFeePercent: 0,
      gatewayFeeAmount: 0,
      courierFee: 450,
      costOfGoods: validCost,
      netProfit: isRegistered ? Math.max(0, (wb.codAmount || 0) - validCost - 450) : 0,
      profitStatus: isRegistered ? 'Calculated' : 'Pending / Inventory Not Found',
      hasUnregisteredItems: !isRegistered,
      status: 'Processing',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waybillGenerated: true,
      waybillNumber: wb.trackingNumber,
      transExpressTrackingNumber: wb.trackingNumber,
    });
  };

  return (
    <div className="space-y-6 text-[var(--text-primary)]">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-[var(--text-primary)] tracking-tight">
            Trans Express Logistics Queue
          </h2>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Automated courier waybill generation for eligible paid WooCommerce orders, Single Auto API uploads, district routing, and COD tracking.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={openReconcileModal}
            className="px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer"
            title="Admin-only: Scan WooCommerce & recover missed or unparsed Trans Express orders"
          >
            <History className="w-3.5 h-3.5" />
            <span>Reconcile WooCommerce Orders</span>
          </button>

          <div className="px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-purple-500/30 text-xs text-[var(--text-secondary)] flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                courierApiErrorCount > 0 ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'
              }`}
            ></span>
            <span className="font-mono text-[11px] text-purple-600 dark:text-purple-300">
              Single Auto API: {courierApiErrorCount > 0 ? `${courierApiErrorCount} Error(s)` : 'Ready'}
            </span>
          </div>
        </div>
      </div>

      {/* 7 Real-time Logistics Metric Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
        <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-[var(--text-secondary)] text-xs">
            <span>Total Waybills</span>
            <Package className="w-4 h-4 text-purple-600 dark:text-purple-400" />
          </div>
          <div className="text-xl font-bold text-[var(--text-primary)] font-mono">
            {safeWaybills.length}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">Registered parcels</div>
        </div>

        <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-amber-600 dark:text-amber-400 text-xs">
            <span>Queued for Pickup</span>
            <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
          </div>
          <div className="text-xl font-bold text-amber-600 dark:text-amber-300 font-mono">
            {queuedCount}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">Pending hub pickup</div>
        </div>

        <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-blue-600 dark:text-blue-400 text-xs">
            <span>In Transit</span>
            <Truck className="w-4 h-4 text-blue-600 dark:text-blue-400" />
          </div>
          <div className="text-xl font-bold text-blue-600 dark:text-blue-300 font-mono">
            {inTransitCount}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">Manifested / Dispatched</div>
        </div>

        <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-indigo-600 dark:text-indigo-400 text-xs">
            <span>Out for Delivery</span>
            <Send className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          </div>
          <div className="text-xl font-bold text-indigo-600 dark:text-indigo-300 font-mono">
            {outForDeliveryCount}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">With courier rider</div>
        </div>

        <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-teal-600 dark:text-teal-400 text-xs">
            <span>Delivered</span>
            <CheckCircle2 className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          </div>
          <div className="text-xl font-bold text-teal-600 dark:text-teal-300 font-mono">
            {deliveredCount}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">Completed deliveries</div>
        </div>

        <div className="p-3.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1 shadow-sm">
          <div className="flex items-center justify-between text-emerald-600 dark:text-emerald-400 text-xs">
            <span>COD Collectible</span>
            <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="text-lg font-bold text-emerald-600 dark:text-emerald-300 font-mono truncate">
            Rs. {totalCodCollection.toLocaleString()}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">Pending cash recovery</div>
        </div>

        <div
          onClick={() => courierApiErrorCount > 0 && setStatusFilter('Failed')}
          className={`p-3.5 rounded-xl border space-y-1 shadow-sm transition-colors ${
            courierApiErrorCount > 0
              ? 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 cursor-pointer hover:border-rose-400'
              : 'bg-[var(--bg-surface)] border-[var(--border-subtle)]'
          }`}
        >
          <div className="flex items-center justify-between text-rose-600 dark:text-rose-400 text-xs">
            <span>Courier API Errors</span>
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
          </div>
          <div className="text-xl font-bold text-rose-600 dark:text-rose-300 font-mono">
            {courierApiErrorCount}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">
            {courierApiErrorCount > 0 ? 'Click to filter Failed' : 'Zero booking errors'}
          </div>
        </div>
      </div>

      {/* Retry Feedback Notice */}
      {retryFeedback && (
        <div
          className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
            retryFeedback.ok
              ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-700/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {retryFeedback.ok ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 flex-shrink-0" />
            )}
            <span>{retryFeedback.message}</span>
          </div>
          <button
            onClick={() => setRetryFeedback(null)}
            className="text-[11px] opacity-75 hover:opacity-100 underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Manual Review Queue (Unknown Shipping Methods) */}
      {manualReviewOrders.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-xs font-bold text-amber-800 dark:text-amber-300">
              <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
              <span>Manual Review Queue — Unknown Shipping Methods ({manualReviewOrders.length})</span>
              <span className="text-[10px] font-normal text-amber-700/85 dark:text-amber-300/80">
                · Not auto-booked to Trans Express; approve manually if courier delivery is required
              </span>
            </div>
          </div>

          <div className="space-y-1.5">
            {manualReviewOrders.map((ord) => {
              const codCollectible = ord.courierCodAmount ?? (ord.paymentGateway === 'cash_cod' ? ord.grossTotal : 0);
              return (
                <div
                  key={`rev-${ord.id}`}
                  className="text-xs bg-[var(--bg-surface)] p-3 rounded-lg border border-amber-200 dark:border-amber-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 font-mono flex-wrap">
                      <span className="font-bold text-[var(--text-primary)]">{ord.invoiceNumber}</span>
                      {ord.wcOrderId && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[10px]">
                          WC #{ord.wcOrderId}
                        </span>
                      )}
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 text-[10px] font-semibold">
                        Method: {ord.shippingMethod || 'unknown'}
                        {ord.shippingInstanceId ? `:${ord.shippingInstanceId}` : ''}
                        {ord.shippingMethodTitle ? ` (${ord.shippingMethodTitle})` : ''}
                      </span>
                      <span className="text-[var(--text-secondary)]">
                        {ord.customerName} · {ord.paymentGatewayName} ·{' '}
                        {codCollectible > 0
                          ? `COD: Rs. ${Number(codCollectible).toLocaleString()}`
                          : 'Prepaid (COD Rs. 0)'}
                      </span>
                    </div>
                    <div className="text-[11px] text-amber-800 dark:text-amber-200/90">
                      {ord.courierDecisionReason || ord.courierSkipReason}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {onRetryWaybill && (
                      <button
                        onClick={() => handleRetryClick(ord, { allowManualReviewBooking: true })}
                        disabled={retryingOrderId === ord.id}
                        className="px-2.5 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded text-[11px] font-semibold flex items-center gap-1.5 transition-all"
                      >
                        <Truck className="w-3.5 h-3.5" />
                        <span>
                          {retryingOrderId === ord.id ? 'Booking...' : 'Approve & Book Courier'}
                        </span>
                      </button>
                    )}
                    <button
                      onClick={() => setSelectedOrderForInvoice(ord)}
                      className="px-2.5 py-1.5 text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-600/20 border border-purple-200 dark:border-purple-500/30 rounded text-[11px] font-medium"
                    >
                      View Order
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Courier API Errors Banner */}
      {failedCourierOrders.length > 0 && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-red-950/40 border border-rose-200 dark:border-red-800/60 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-xs font-bold text-rose-700 dark:text-red-300">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-red-400 flex-shrink-0" />
              <span>Courier API Errors ({failedCourierOrders.length})</span>
              <span className="text-[10px] font-normal text-rose-600/80 dark:text-red-300/80">
                · Eligible WooCommerce orders whose Trans Express booking needs retry
              </span>
            </div>
          </div>

          <div className="space-y-1.5">
            {failedCourierOrders.map((ord) => (
              <div
                key={ord.id}
                className="text-xs bg-[var(--bg-surface)] p-3 rounded-lg border border-rose-200 dark:border-red-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 font-mono flex-wrap">
                    <span className="font-bold text-[var(--text-primary)]">{ord.invoiceNumber}</span>
                    {ord.wcOrderId && (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[10px]">
                        WC #{ord.wcOrderId}
                      </span>
                    )}
                    <span className="text-[var(--text-secondary)]">({ord.customerName})</span>
                    <span className="text-[var(--text-secondary)]">
                      · {ord.deliveryAddress}, {ord.city}
                    </span>
                  </div>
                  <div className="text-[11px] text-rose-700 dark:text-red-300 font-mono flex items-start gap-1.5">
                    <span className="font-semibold text-rose-600 dark:text-red-400 shrink-0">
                      Courier Error:
                    </span>
                    <span className="break-words">{ord.waybillError}</span>
                  </div>
                  <div className="text-[10px] font-mono text-[var(--text-secondary)] flex items-center gap-3 flex-wrap">
                    <span>Attempts: {ord.waybillAttempts || 1}</span>
                    {ord.courierStatus && <span>State: {ord.courierStatus}</span>}
                    {ord.waybillLastRequestRef && (
                      <span className="truncate max-w-md">Ref: {ord.waybillLastRequestRef}</span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {onRetryWaybill && (
                    <button
                      onClick={() => handleRetryClick(ord)}
                      disabled={retryingOrderId === ord.id}
                      className="px-2.5 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded text-[11px] font-semibold flex items-center gap-1.5 transition-all"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${retryingOrderId === ord.id ? 'animate-spin' : ''}`}
                      />
                      <span>{retryingOrderId === ord.id ? 'Retrying...' : 'Retry Booking'}</span>
                    </button>
                  )}
                  <button
                    onClick={() => setSelectedOrderForInvoice(ord)}
                    className="px-2.5 py-1.5 text-purple-700 dark:text-purple-300 hover:text-white bg-purple-50 dark:bg-purple-600/20 hover:bg-purple-600 border border-purple-200 dark:border-purple-500/30 rounded text-[11px] font-medium transition-all"
                  >
                    View Order
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filter and Search Bar */}
      <div className="flex flex-col md:flex-row gap-3 items-center justify-between p-3 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-sm">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 md:pb-0 w-full md:w-auto">
          {[
            'all',
            'Rebooking Queue',
            'Queued',
            'Manifested',
            'Dispatched',
            'Out for Delivery',
            'Delivered',
            'Failed',
          ].map((st) => (
            <button
              key={st}
              onClick={() => setStatusFilter(st)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                statusFilter === st
                  ? st === 'Failed'
                    ? 'bg-rose-600 text-white'
                    : st === 'Rebooking Queue'
                    ? 'bg-purple-600 text-white'
                    : 'bg-[var(--accent-primary)] text-white'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
              }`}
            >
              {st === 'all'
                ? 'All Shipments'
                : st === 'Rebooking Queue'
                ? `Rebooking Queue (${rebookingQueueOrders.length})`
                : st === 'Failed'
                ? `Failed (${courierApiErrorCount})`
                : st}
            </button>
          ))}
        </div>

        <div className="relative w-full md:w-72">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-secondary)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search tracking no, WC ID, customer, district..."
            className="w-full pl-9 pr-3 py-1.5 text-xs bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
      </div>

      {/* Trans Express Rebooking Queue Section */}
      {(statusFilter === 'Rebooking Queue' || hasReadyForRebooking) && (
        <div className="rounded-xl border border-purple-200 dark:border-purple-800/60 bg-[var(--bg-surface)] overflow-hidden shadow-sm">
          <div className="px-4 py-3 bg-purple-50/80 dark:bg-purple-950/30 border-b border-purple-200 dark:border-purple-800/50 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <Truck className="w-4 h-4 text-purple-600 dark:text-purple-400" />
              <span className="text-xs font-bold text-purple-800 dark:text-purple-200">
                Trans Express Rebooking Queue ({filteredRebookingQueueOrders.length})
              </span>
            </div>
            <span className="text-[10px] font-mono text-[var(--text-secondary)]">
              Verified Paid / COD Courier Orders · Duplicate Guard &amp; Automatic SMSlenz Dispatch Active
            </span>
          </div>

          {filteredRebookingQueueOrders.length === 0 ? (
            <div className="p-6 text-center text-xs text-[var(--text-secondary)]">
              No orders currently waiting in the Trans Express Rebooking Queue. Use the ⋯ menu in the Audit Feed to verify payment and move eligible WooCommerce orders here.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[10px] uppercase font-mono">
                    <th className="py-2.5 px-3">WooCommerce Order ID</th>
                    <th className="py-2.5 px-3">Customer &amp; Phone</th>
                    <th className="py-2.5 px-3 text-right">Order Amount</th>
                    <th className="py-2.5 px-3">Payment Status</th>
                    <th className="py-2.5 px-3">Shipping Method</th>
                    <th className="py-2.5 px-3">Previous Booking Error</th>
                    <th className="py-2.5 px-3">Rebooking Status</th>
                    <th className="py-2.5 px-3">Existing Tracking No.</th>
                    <th className="py-2.5 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {filteredRebookingQueueOrders.map((ord) => {
                    const existingTrk = ord.waybillNumber || ord.transExpressTrackingNumber;
                    const eligibleToBook =
                      !ord.waybillGenerated &&
                      !existingTrk &&
                      ord.courierStatus !== 'PENDING_PAYMENT' &&
                      ord.courierStatus !== 'COURIER_NOT_REQUIRED';
                    const rebookStatusLabel =
                      ord.rebookingStatus || ord.courierStatus || 'READY_FOR_REBOOKING';
                    return (
                      <tr key={`rebook-${ord.id}`} className="hover:bg-[var(--bg-subtle)]/40">
                        <td className="py-2.5 px-3 font-mono">
                          <div className="font-bold text-[var(--text-primary)]">{ord.invoiceNumber}</div>
                          {ord.wcOrderId && (
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              WC #{ord.wcOrderId}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-medium text-[var(--text-primary)]">{ord.customerName}</div>
                          <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                            {ord.customerPhone || 'No phone'}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                          Rs. {Number(ord.grossTotal || 0).toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 font-mono">
                          <div>{ord.paymentStatus || (ord.isPaid ? 'Paid' : ord.paymentGatewayName)}</div>
                          {ord.wcStatus && (
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              WC: {ord.wcStatus}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-medium text-[var(--text-primary)]">
                            {ord.shippingMethodTitle || ord.shippingMethod || 'Courier Delivery'}
                          </div>
                          {ord.city && (
                            <div className="text-[10px] text-[var(--text-secondary)]">{ord.city}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 max-w-[200px]">
                          {ord.waybillError ? (
                            <span
                              className="text-[11px] font-mono text-rose-600 dark:text-rose-400 break-words"
                              title={ord.waybillError}
                            >
                              {ord.waybillError}
                            </span>
                          ) : (
                            <span className="text-[var(--text-secondary)] font-mono">—</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-mono">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                              rebookStatusLabel === 'READY_FOR_REBOOKING'
                                ? 'bg-purple-100 text-purple-800 dark:bg-purple-500/20 dark:text-purple-300'
                                : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                            }`}
                          >
                            {rebookStatusLabel}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 font-mono">
                          {existingTrk ? (
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                              {existingTrk}
                            </span>
                          ) : (
                            <span className="text-[var(--text-secondary)]">None</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            {onRetryWaybill && eligibleToBook && (
                              <button
                                type="button"
                                onClick={() => handleRetryClick(ord)}
                                disabled={retryingOrderId === ord.id}
                                className="px-2.5 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-lg text-[11px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                <Truck className="w-3.5 h-3.5" />
                                <span>
                                  {retryingOrderId === ord.id ? 'Creating...' : 'Create Waybill'}
                                </span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setSelectedOrderForInvoice(ord)}
                              className="px-2.5 py-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] border border-[var(--border-subtle)] rounded-lg text-[11px] font-medium cursor-pointer"
                            >
                              View Order
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Failed Filter View (when Failed tab selected and orders have courier errors) */}
      {statusFilter === 'Failed' && filteredFailedOrders.length > 0 && (
        <div className="rounded-xl border border-rose-200 dark:border-red-800/60 bg-[var(--bg-surface)] overflow-hidden shadow-sm">
          <div className="px-4 py-3 bg-rose-50/70 dark:bg-red-950/30 border-b border-rose-200 dark:border-red-800/50 flex items-center justify-between">
            <span className="text-xs font-bold text-rose-700 dark:text-red-300">
              Failed Trans Express Bookings ({filteredFailedOrders.length})
            </span>
            <span className="text-[10px] font-mono text-[var(--text-secondary)]">
              Safe Manual Retry · Duplicate Guard Active
            </span>
          </div>
          <div className="divide-y divide-[var(--border-subtle)]">
            {filteredFailedOrders.map((ord) => (
              <div
                key={`fail-tab-${ord.id}`}
                className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 font-mono flex-wrap">
                    <span className="font-bold text-[var(--text-primary)]">{ord.invoiceNumber}</span>
                    {ord.wcOrderId && (
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        (WC #{ord.wcOrderId})
                      </span>
                    )}
                    <span className="font-medium text-[var(--text-primary)]">{ord.customerName}</span>
                    <span className="text-[var(--text-secondary)]">· {ord.city}</span>
                  </div>
                  <div className="text-[11px] font-mono text-rose-700 dark:text-red-300">
                    {ord.waybillError}
                  </div>
                  <div className="text-[10px] font-mono text-[var(--text-secondary)]">
                    Attempts: {ord.waybillAttempts || 1}
                    {ord.waybillLastRequestRef ? ` · ${ord.waybillLastRequestRef}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {onRetryWaybill && (
                    <button
                      onClick={() => handleRetryClick(ord)}
                      disabled={retryingOrderId === ord.id}
                      className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${retryingOrderId === ord.id ? 'animate-spin' : ''}`}
                      />
                      <span>{retryingOrderId === ord.id ? 'Retrying...' : 'Retry Booking'}</span>
                    </button>
                  )}
                  <button
                    onClick={() => setSelectedOrderForInvoice(ord)}
                    className="px-2.5 py-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] rounded-lg text-xs font-medium"
                  >
                    A4 Invoice
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Waybills Table */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                <th className="py-3 px-4 font-medium">Tracking Number</th>
                <th className="py-3 px-4 font-medium">WooCommerce Order ID</th>
                <th className="py-3 px-4 font-medium">Recipient & Phone</th>
                <th className="py-3 px-4 font-medium">Destination / District</th>
                <th className="py-3 px-4 font-medium text-right">COD Amount</th>
                <th className="py-3 px-4 font-medium text-center">Weight</th>
                <th className="py-3 px-4 font-medium">Customer Tracking SMS</th>
                <th className="py-3 px-4 font-medium">Status Pipeline</th>
                <th className="py-3 px-4 font-medium text-center">Shipping Label</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {filteredWaybills.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-16 text-center">
                    <div className="flex flex-col items-center justify-center gap-2 max-w-sm mx-auto">
                      <Truck className="w-10 h-10 text-[var(--text-secondary)]/50 mb-1" />
                      <p className="font-semibold text-[var(--text-primary)] text-sm">
                        {statusFilter === 'Failed'
                          ? 'No Failed Waybill Records'
                          : 'No Waybills in Courier Queue'}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)]">
                        {statusFilter === 'Failed'
                          ? 'Orders with Trans Express API failures appear in the Failed section above.'
                          : 'Inbound paid processing WooCommerce orders and store courier bookings will appear here automatically for Trans Express barcode waybill generation.'}
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                (filteredWaybills || []).map((wb) => {
                  const matchedOrder = findMatchedOrder(wb);
                  const wcOrderDisplay =
                    matchedOrder?.invoiceNumber ||
                    (wb.wcOrderId ? `WT-WC-${wb.wcOrderId}` : wb.orderId || wb.id);

                  const effectiveSmsStatus =
                    wb.smsStatus ||
                    matchedOrder?.smsStatus ||
                    (matchedOrder?.smsConfirmationSent ? 'SENT' : 'PENDING');
                  const effectiveSmsRecipient =
                    wb.smsRecipient || matchedOrder?.smsRecipient || wb.recipientPhone;
                  const effectiveCampaignId = wb.smsCampaignId || matchedOrder?.smsCampaignId;
                  const effectiveSmsError = wb.smsError || matchedOrder?.smsError;
                  const effectiveSmsSentAt = wb.smsSentAt || matchedOrder?.smsSentAt;
                  const resendRowKey = wb.id || wb.trackingNumber;

                  return (
                    <tr key={wb.id} className="hover:bg-[var(--bg-subtle)]/50 transition-colors">
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono font-semibold text-purple-600 dark:text-purple-400">
                            {wb.trackingNumber}
                          </span>
                          {wb.courierNotes?.includes('Trans Express Live Gateway Verified') && (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border border-teal-200 dark:border-emerald-500/20 text-[9px] font-mono font-medium">
                              API Verified
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                          {wb.bookingDate}
                        </div>
                      </td>

                      <td className="py-3 px-4">
                        <button
                          type="button"
                          onClick={() => openInvoiceForWaybill(wb)}
                          className="font-mono font-semibold text-[var(--accent-primary)] hover:underline text-left"
                        >
                          {wcOrderDisplay}
                        </button>
                        {wb.wcOrderId && (
                          <div className="text-[10px] font-mono text-[var(--text-secondary)] mt-0.5">
                            WC #{wb.wcOrderId}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-4">
                        <div className="font-medium text-[var(--text-primary)]">{wb.recipientName}</div>
                        <div className="font-mono text-[var(--text-secondary)] text-[11px]">
                          {wb.recipientPhone}
                        </div>
                      </td>

                      <td className="py-3 px-4">
                        <div className="text-[var(--text-primary)]">{wb.destination}</div>
                        <div className="text-[11px] text-purple-600 dark:text-purple-300 font-medium">
                          District: {wb.district}
                          {wb.cityId ? ` · City #${wb.cityId}` : ''}
                        </div>
                      </td>

                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        {wb.codAmount > 0 ? (
                          <span className="font-semibold text-[var(--text-primary)]">
                            COD: Rs. {wb.codAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                          </span>
                        ) : (
                          <span className="text-[var(--text-secondary)]">Prepaid · COD Rs. 0</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-center font-mono text-[var(--text-secondary)]">
                        {wb.weightKg} kg
                      </td>

                      <td className="py-3 px-4">
                        <div className="space-y-1 min-w-[175px]">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border ${
                                effectiveSmsStatus === 'SENT'
                                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-700/60'
                                  : effectiveSmsStatus === 'FAILED'
                                  ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-700/60'
                                  : 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-700/60'
                              }`}
                            >
                              <MessageSquare className="w-2.5 h-2.5" />
                              <span>SMS {effectiveSmsStatus}</span>
                            </span>
                            {effectiveCampaignId && (
                              <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                                #{effectiveCampaignId}
                              </span>
                            )}
                          </div>
                          {effectiveSmsRecipient && (
                            <div className="text-[10px] font-mono text-[var(--text-secondary)]">
                              {effectiveSmsRecipient}
                            </div>
                          )}
                          {effectiveSmsSentAt && effectiveSmsStatus === 'SENT' && (
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              {new Date(effectiveSmsSentAt).toLocaleString()}
                            </div>
                          )}
                          {effectiveSmsError && effectiveSmsStatus === 'FAILED' && (
                            <div
                              className="text-[10px] text-rose-600 dark:text-rose-400 truncate max-w-[190px]"
                              title={effectiveSmsError}
                            >
                              {effectiveSmsError}
                            </div>
                          )}
                          {onResendTrackingSms && (
                            <button
                              type="button"
                              onClick={() => handleResendSmsClick(wb, matchedOrder)}
                              disabled={resendingSmsKey === resendRowKey}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] border border-[var(--border-subtle)] text-[10px] font-medium text-[var(--text-primary)] disabled:opacity-50 transition-colors"
                              title="Admin-verified manual resend of tracking SMS via SMSlenz (does not create a new waybill)"
                            >
                              <RefreshCw
                                className={`w-2.5 h-2.5 ${
                                  resendingSmsKey === resendRowKey ? 'animate-spin' : ''
                                }`}
                              />
                              <span>
                                {resendingSmsKey === resendRowKey
                                  ? 'Sending...'
                                  : 'Resend Tracking SMS'}
                              </span>
                            </button>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-4">
                        <select
                          value={wb.status}
                          onChange={(e) =>
                            onUpdateWaybillStatus(wb.id, e.target.value as TransExpressWaybill['status'])
                          }
                          className="bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded px-2 py-1 text-[11px] text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
                        >
                          <option value="Queued">Queued (Pending Manifest)</option>
                          <option value="Manifested">Manifested (Hub Scanned)</option>
                          <option value="Dispatched">Dispatched (Linehaul)</option>
                          <option value="Out for Delivery">Out for Delivery (Rider)</option>
                          <option value="Delivered">Delivered & Closed</option>
                          <option value="Returned">Returned / RTS</option>
                          <option value="Failed">Failed</option>
                        </select>
                      </td>

                      <td className="py-3 px-4 text-center">
                        <div className="flex items-center justify-center gap-1.5 flex-wrap">
                          <button
                            onClick={() => handleDownloadWaybillImage(wb, '4x6')}
                            disabled={downloadingWaybillKey === `${wb.id}-img-4x6`}
                            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-semibold bg-emerald-50 dark:bg-emerald-500/15 hover:bg-emerald-600 hover:text-white border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 disabled:opacity-50 transition-colors cursor-pointer"
                            title="Download 4x6 Trans Express Dispatch Waybill as high-resolution PNG image"
                          >
                            <ImageDown className="w-3.5 h-3.5" />
                            <span>
                              {downloadingWaybillKey === `${wb.id}-img-4x6`
                                ? 'Saving PNG...'
                                : 'Waybill Image'}
                            </span>
                          </button>

                          <button
                            onClick={() => handleDownloadWaybillDocument(wb, '4x6')}
                            disabled={downloadingWaybillKey === `${wb.id}-4x6`}
                            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)] disabled:opacity-50 transition-colors cursor-pointer"
                            title="Download 4x6 WOWTEK Dispatch Waybill (HTML/PDF)"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>4x6 File</span>
                          </button>

                          <button
                            onClick={() => handlePrintLabel(wb)}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                              wb.labelPrinted
                                ? 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--border-subtle)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                                : 'bg-purple-600 text-white hover:bg-purple-500 shadow-sm'
                            }`}
                            title="Print 100mm x 150mm 4x6 Thermal Label"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            <span>{wb.labelPrinted ? 'Reprint 4x6' : 'Print 4x6 Label'}</span>
                          </button>

                          <button
                            onClick={() => handleDownloadWaybillImage(wb, 'a4')}
                            disabled={downloadingWaybillKey === `${wb.id}-img-a4`}
                            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)] disabled:opacity-50 transition-colors cursor-pointer"
                            title="Download A4 Dispatch Waybill PNG Image (separate from A4 Warranty Invoice)"
                          >
                            <ImageDown className="w-3.5 h-3.5" />
                            <span className="hidden xl:inline">A4 Image</span>
                            <span className="xl:hidden">A4 PNG</span>
                          </button>

                          <button
                            onClick={() => openInvoiceForWaybill(wb)}
                            className="px-2 py-1.5 rounded-lg text-purple-700 dark:text-purple-300 hover:text-white bg-purple-50 dark:bg-purple-600/20 hover:bg-purple-600 border border-purple-200 dark:border-purple-500/30 transition-colors flex items-center gap-1 text-xs font-medium"
                            title="View & Print A4 Warranty Invoice"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            <span className="hidden xl:inline">A4 Invoice</span>
                          </button>

                          {onDeleteWaybill && (
                            <button
                              onClick={() => onDeleteWaybill(wb.id)}
                              className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-red-500 dark:hover:text-red-400 hover:bg-red-500/10 transition-colors"
                              title="Delete Waybill permanently"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Excluded Orders (COURIER_NOT_REQUIRED: Store Pickup & Gift / Non-Physical Products) */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-sm">
        <div className="px-4 py-3 bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <ShieldOff className="w-4 h-4 text-[var(--text-secondary)]" />
            <h3 className="text-xs font-bold text-[var(--text-primary)]">
              Excluded Orders — Courier Not Required ({excludedCourierOrders.length})
            </h3>
          </div>
          <span className="text-[10px] font-mono text-[var(--text-secondary)]">
            Store Pickup &amp; Gift / Digital Orders (No Trans Express Booking · No Tracking SMS)
          </span>
        </div>

        {excludedCourierOrders.length === 0 ? (
          <div className="p-4 text-xs text-[var(--text-secondary)]">
            No excluded Store Pickup or Gift / Digital orders recorded yet.
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)]">
            {excludedCourierOrders.map((ord) => {
              const isPickup =
                /pickup|collect|store/i.test(String(ord.courierSkipReason || '')) ||
                /local_pickup|store_pickup/i.test(String(ord.shippingMethod || ''));
              const badgeLabel = isPickup
                ? 'Store Pickup – Courier Not Required'
                : 'Gift Product – Courier Not Required';

              return (
                <div
                  key={`excluded-${ord.id}`}
                  className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 font-mono flex-wrap">
                      <span className="font-bold text-[var(--text-primary)]">{ord.invoiceNumber}</span>
                      {ord.wcOrderId && (
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          (WC #{ord.wcOrderId})
                        </span>
                      )}
                      <span className="px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[10px] font-medium text-[var(--text-secondary)]">
                        {badgeLabel}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {ord.customerName} · {ord.paymentGatewayName} · Rs.{' '}
                      {Number(ord.grossTotal || 0).toLocaleString()}
                      {ord.courierSkipReason ? ` — ${ord.courierSkipReason}` : ''}
                    </div>
                  </div>
                  <button
                    onClick={() => setSelectedOrderForInvoice(ord)}
                    className="px-2.5 py-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] rounded-lg text-xs font-medium shrink-0 self-start sm:self-auto"
                  >
                    View Order
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Dedicated Daraz-Style 100mm x 150mm (4x6) Thermal Waybill Modal */}
      {selectedWaybillForPrint && (
        <ThermalWaybillModal
          waybill={selectedWaybillForPrint}
          orders={orders}
          products={products}
          onClose={() => setSelectedWaybillForPrint(null)}
          onMarkPrinted={(id) => onMarkLabelPrinted(id)}
        />
      )}

      {/* Live WooCommerce Webhook Audit Log & Logistics Dispatch Stream */}
      <WebhookAuditLogSection
        events={(webhookEvents || []).filter((evt) => isWooItem(evt))}
        orders={orders}
        waybills={waybills}
        onRefreshEvents={onRefreshWebhookEvents}
        onClearEvents={onClearWebhookEvents}
        onTriggerTestOrder={onTriggerTestOrder}
        onOrderStatusSync={onOrderStatusSync}
        onOrderUpdated={onOrderUpdated}
        title="Live WooCommerce Webhook Events & Logistics Stream"
        subtitle="Real-time incoming & reconciled WooCommerce orders with automatic Trans Express Waybill booking and SMSlenz confirmations."
      />

      {/* A4 Warranty Invoice Modal */}
      {selectedOrderForInvoice && (
        <A4WarrantyInvoiceModal
          order={selectedOrderForInvoice}
          onClose={() => setSelectedOrderForInvoice(null)}
        />
      )}

      {/* Admin Passcode Verification Modal for Resending Tracking SMS */}
      {adminModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-xl p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-purple-50 dark:bg-purple-500/10 border border-purple-200 dark:border-purple-500/20 flex items-center justify-center text-purple-600 dark:text-purple-400">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-[var(--text-primary)]">
                    Admin Authorization Required
                  </h3>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Verify administrator passcode to resend tracking SMS
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAdminModalOpen(false);
                  setPendingResendTarget(null);
                }}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {pendingResendTarget && (
              <div className="p-2.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-xs font-mono space-y-0.5">
                <div>
                  Waybill: <strong>{pendingResendTarget.wb.trackingNumber}</strong>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Recipient: {pendingResendTarget.wb.smsRecipient || pendingResendTarget.wb.recipientPhone}
                </div>
              </div>
            )}

            <form onSubmit={handleAdminPasscodeSubmit} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
                  {adminPasscodeConfigured === false
                    ? 'Set Initial Admin Passcode (min 4 characters)'
                    : 'Administrator Passcode'}
                </label>
                <input
                  type="password"
                  value={adminPasscodeInput}
                  onChange={(e) => setAdminPasscodeInput(e.target.value)}
                  placeholder="Enter admin passcode..."
                  autoFocus
                  className="w-full px-3 py-2 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-xs text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              {adminAuthError && (
                <div className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-700/60 text-xs text-rose-700 dark:text-rose-300">
                  {adminAuthError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setAdminModalOpen(false);
                    setPendingResendTarget(null);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-[var(--bg-subtle)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={adminAuthLoading || adminPasscodeInput.trim().length < 4}
                  className="px-3.5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{adminAuthLoading ? 'Verifying...' : 'Verify & Resend SMS'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Admin-Only Reconcile WooCommerce Orders Modal */}
      {reconcileOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-3 sm:p-5 overflow-y-auto">
          <div className="w-full max-w-5xl rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex flex-col max-h-[92vh]">
            <div className="p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-purple-50 dark:bg-purple-500/15 border border-purple-200 dark:border-purple-500/30 flex items-center justify-center text-purple-600 dark:text-purple-400">
                  <History className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-[var(--text-primary)]">
                    Admin Reconciliation — Missed &amp; Unparsed WooCommerce Orders
                  </h3>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Preview scan reads authoritative WooCommerce &amp; OMS state without booking. Confirm explicitly to recover waybills, book missed courier shipments, and trigger SMSlenz.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReconcileOpen(false)}
                className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-4 flex-1 text-xs">
              {!adminToken ? (
                <form
                  onSubmit={handleAdminPasscodeSubmit}
                  className="max-w-md mx-auto my-6 p-5 rounded-xl bg-[var(--bg-app)] border border-[var(--border-subtle)] space-y-3"
                >
                  <div className="flex items-center gap-2 font-bold text-[var(--text-primary)]">
                    <Lock className="w-4 h-4 text-purple-600 dark:text-purple-400" />
                    <span>Administrator Passcode Required</span>
                  </div>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {adminPasscodeConfigured === false
                      ? 'Set an initial administrator passcode (min 4 characters) to unlock WooCommerce reconciliation.'
                      : 'Verify your administrator passcode to scan and recover WooCommerce orders.'}
                  </p>
                  <input
                    type="password"
                    value={adminPasscodeInput}
                    onChange={(e) => setAdminPasscodeInput(e.target.value)}
                    placeholder="Enter admin passcode..."
                    autoFocus
                    className="w-full px-3 py-2 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-xs font-mono"
                  />
                  {adminAuthError && (
                    <div className="p-2 rounded bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-700/60 text-rose-700 dark:text-rose-300">
                      {adminAuthError}
                    </div>
                  )}
                  <button
                    type="submit"
                    disabled={adminAuthLoading || adminPasscodeInput.trim().length < 4}
                    className="w-full py-2 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-semibold flex items-center justify-center gap-1.5"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>{adminAuthLoading ? 'Verifying...' : 'Unlock & Run Preview Scan'}</span>
                  </button>
                </form>
              ) : (
                <>
                  {/* Date Range & Preview Scan Controls */}
                  <div className="flex flex-wrap items-end justify-between gap-3 p-3 rounded-xl bg-[var(--bg-app)] border border-[var(--border-subtle)]">
                    <div className="flex flex-wrap items-center gap-3">
                      <div>
                        <label className="block text-[10px] font-mono text-[var(--text-secondary)] mb-1">
                          From Date
                        </label>
                        <input
                          type="date"
                          value={reconcileDateFrom}
                          onChange={(e) => setReconcileDateFrom(e.target.value)}
                          className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-mono text-[var(--text-secondary)] mb-1">
                          To Date
                        </label>
                        <input
                          type="date"
                          value={reconcileDateTo}
                          onChange={(e) => setReconcileDateTo(e.target.value)}
                          className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => runReconcilePreview()}
                        disabled={reconcileLoading || reconcileApplying}
                        className="mt-4 px-3.5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-semibold flex items-center gap-1.5"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${reconcileLoading ? 'animate-spin' : ''}`} />
                        <span>{reconcileLoading ? 'Scanning...' : 'Preview Scan (Read-Only)'}</span>
                      </button>
                    </div>

                    {reconcileMeta && (
                      <div className="text-[11px] font-mono text-[var(--text-secondary)]">
                        WC REST:{' '}
                        <span
                          className={
                            reconcileMeta.wooRestConfigured
                              ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                              : 'text-amber-600 dark:text-amber-400 font-semibold'
                          }
                        >
                          {reconcileMeta.wooRestConfigured
                            ? 'Live API Connected'
                            : 'Not Configured (Scanning Stored OMS & Webhooks)'}
                        </span>
                      </div>
                    )}
                  </div>

                  {reconcileMeta?.wooRestError && (
                    <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-700/60 text-amber-800 dark:text-amber-300 text-[11px]">
                      WooCommerce REST warning: {reconcileMeta.wooRestError}
                    </div>
                  )}

                  {reconcileError && (
                    <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-700/60 text-rose-700 dark:text-rose-300 text-[11px]">
                      {reconcileError}
                    </div>
                  )}

                  {reconcileApplyReport && (
                    <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-200 flex flex-wrap items-center gap-4 font-mono text-[11px]">
                      <span>Scanned: {reconcileApplyReport.scannedCount}</span>
                      <span>New Waybills: {reconcileApplyReport.waybillsCreatedCount}</span>
                      <span>Recovered Waybills: {reconcileApplyReport.waybillsRecoveredCount}</span>
                      <span>SMS Sent: {reconcileApplyReport.smsSentCount}</span>
                      <span>Courier Not Required: {reconcileApplyReport.courierNotRequiredCount}</span>
                      <span>Errors: {reconcileApplyReport.errorsCount}</span>
                    </div>
                  )}

                  {/* Preview Table */}
                  <div className="rounded-xl border border-[var(--border-subtle)] overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] text-[var(--text-secondary)] text-[10px] uppercase font-mono">
                          <th className="py-2.5 px-3">Select</th>
                          <th className="py-2.5 px-3">WooCommerce Order ID</th>
                          <th className="py-2.5 px-3">Current WC Status</th>
                          <th className="py-2.5 px-3">Payment Status</th>
                          <th className="py-2.5 px-3">Shipping Method</th>
                          <th className="py-2.5 px-3">Existing Waybill</th>
                          <th className="py-2.5 px-3">Recovery Decision</th>
                          <th className="py-2.5 px-3">Recovery Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]">
                        {reconcileItems.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="py-8 text-center text-[var(--text-secondary)]">
                              {reconcileLoading
                                ? 'Scanning WooCommerce & OMS order records...'
                                : 'No orders scanned yet. Click Preview Scan above.'}
                            </td>
                          </tr>
                        ) : (
                          reconcileItems.map((it) => {
                            const lockedBooked = it.recoveryDecision === 'ALREADY_BOOKED';
                            const checked = reconcileSelectedIds.includes(it.wcOrderId);
                            return (
                              <tr key={`rec-${it.wcOrderId}`} className="hover:bg-[var(--bg-subtle)]/40">
                                <td className="py-2.5 px-3">
                                  <input
                                    type="checkbox"
                                    disabled={lockedBooked}
                                    checked={!lockedBooked && checked}
                                    onChange={(e) => {
                                      if (e.target.checked) {
                                        setReconcileSelectedIds((prev) =>
                                          Array.from(new Set([...prev, it.wcOrderId]))
                                        );
                                      } else {
                                        setReconcileSelectedIds((prev) =>
                                          prev.filter((id) => id !== it.wcOrderId)
                                        );
                                      }
                                    }}
                                  />
                                </td>
                                <td className="py-2.5 px-3 font-mono">
                                  <div className="font-bold text-[var(--text-primary)]">{it.invoiceNumber}</div>
                                  <div className="text-[10px] text-[var(--text-secondary)]">
                                    WC #{it.wcOrderId} · {it.customerName}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 font-mono">{it.currentWooStatus}</td>
                                <td className="py-2.5 px-3 font-mono">{it.paymentStatus}</td>
                                <td className="py-2.5 px-3 font-mono">
                                  <div>{it.shippingMethodTitle}</div>
                                  <div className="text-[10px] text-[var(--text-secondary)]">
                                    {it.shippingMethod}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 font-mono">
                                  {it.existingWaybill ? (
                                    <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                      {it.existingWaybill}
                                    </span>
                                  ) : it.recoveredWaybillCandidate ? (
                                    <span className="text-purple-600 dark:text-purple-400 font-semibold">
                                      Found: {it.recoveredWaybillCandidate}
                                    </span>
                                  ) : (
                                    <span className="text-[var(--text-secondary)]">None</span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 font-mono">
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                      it.recoveryDecision === 'RECOVER_EXISTING_WAYBILL' ||
                                      it.recoveryDecision === 'BOOK_COURIER_AND_SMS'
                                        ? 'bg-purple-100 text-purple-800 dark:bg-purple-500/20 dark:text-purple-300'
                                        : it.recoveryDecision === 'ALREADY_BOOKED'
                                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                                    }`}
                                  >
                                    {it.recoveryDecision}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-[11px] text-[var(--text-secondary)] max-w-xs">
                                  {it.recoveryReason}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            <div className="p-4 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] flex flex-wrap items-center justify-between gap-3">
              <div className="text-[11px] text-[var(--text-secondary)] font-mono">
                Selected: {reconcileSelectedIds.length} actionable order(s) · Existing booked waybills are strictly protected from re-booking.
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setReconcileOpen(false)}
                  className="px-3.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium"
                >
                  Close
                </button>
                {adminToken && (
                  <button
                    type="button"
                    disabled={reconcileApplying || reconcileSelectedIds.length === 0}
                    onClick={runReconcileApply}
                    className="px-4 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>
                      {reconcileApplying
                        ? 'Recovering Orders...'
                        : `Confirm & Recover (${reconcileSelectedIds.length})`}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
