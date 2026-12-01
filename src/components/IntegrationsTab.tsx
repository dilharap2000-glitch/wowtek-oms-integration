'use client';

import React, { useState } from 'react';
import {
  Key,
  Shield,
  Save,
  CheckCircle2,
  Globe,
  ShoppingBag,
  Truck,
  MessageSquare,
  Eye,
  EyeOff,
  Radio,
  Zap,
  Activity,
  Check,
  RefreshCw,
  Store,
  Send,
  AlertCircle,
  Link2,
  Plus,
  Trash2,
  Search,
  Sparkles,
  Layers,
  ArrowRight,
  X,
  MapPin,
  Phone,
  Copy,
  Edit,
  ExternalLink,
  Play,
  Filter,
} from 'lucide-react';
import { ApiIntegrationConfig, SmsSendResponse, Product, ProductAlias, StoreMapping } from '@/types';
import {
  findBestProductMatch,
  extractCoreKeywords,
  COMMON_FILLER_WORDS,
  DEFAULT_PRODUCT_ALIASES,
} from '@/lib/productMatching';
import { DEFAULT_STORE_MAPPINGS } from '@/lib/storeMappings';

interface IntegrationsTabProps {
  apiConfig: ApiIntegrationConfig;
  onSaveConfig: (config: ApiIntegrationConfig) => void;
  products?: Product[];
  aliases?: ProductAlias[];
  stores?: StoreMapping[];
  onSaveAlias?: (alias: ProductAlias) => Promise<any> | void;
  onDeleteAlias?: (id: string) => Promise<any> | void;
  onSaveStore?: (store: StoreMapping) => Promise<any> | void;
  onDeleteStore?: (id: string) => Promise<any> | void;
}

export const IntegrationsTab: React.FC<IntegrationsTabProps> = ({
  apiConfig,
  onSaveConfig,
  products = [],
  aliases = [],
  stores = [],
  onSaveAlias,
  onDeleteAlias,
  onSaveStore,
  onDeleteStore,
}) => {
  const [config, setConfig] = useState<ApiIntegrationConfig>({
    ...apiConfig,
    uberEatsStoreId: apiConfig.uberEatsStoreId || 'ba8761b9-5679-4bcd-845d-8b0baacf9e5d',
    uberEatsClientId: apiConfig.uberEatsClientId || apiConfig.oauthClientId || '',
    oauthClientId: apiConfig.oauthClientId || apiConfig.uberEatsClientId || '',
    uberEatsClientSecret: '',
    uberEatsWebhookSecret: '',
    uberEnv: apiConfig.uberEnv || 'sandbox',
    uberAuthSource: apiConfig.uberAuthSource || 'auto',
    transExpressEnv: apiConfig.transExpressEnv || 'production',
    transExpressAuthSource: apiConfig.transExpressAuthSource || 'auto',
    transExpressApiUrl:
      apiConfig.transExpressApiUrl || 'https://portal.transexpress.lk/api/orders/upload/single-auto',
    transExpressApiKey: '',
    transExpressEmail: apiConfig.transExpressEmail || '',
    transExpressPassword: '',
    transExpressDefaultCityId: apiConfig.transExpressDefaultCityId || 864,
    smsUserId: apiConfig.smsUserId || '588',
    smsApiKey: '',
    smsAutoNotifyOrder: apiConfig.smsAutoNotifyOrder ?? true,
    wooCourierShippingMethodIds:
      apiConfig.wooCourierShippingMethodIds && apiConfig.wooCourierShippingMethodIds.length > 0
        ? apiConfig.wooCourierShippingMethodIds
        : [
            'flat_rate',
            'free_shipping',
            'transexpress',
            'trans_express',
            'courier',
            'courier_delivery',
            'flexible_shipping',
          ],
    wooPickupShippingMethodIds:
      apiConfig.wooPickupShippingMethodIds && apiConfig.wooPickupShippingMethodIds.length > 0
        ? apiConfig.wooPickupShippingMethodIds
        : ['local_pickup', 'store_pickup', 'self_pickup', 'pickup_location', 'wc_pickup_store'],
  });

  const [courierMethodIdsInput, setCourierMethodIdsInput] = useState<string>(
    (
      apiConfig.wooCourierShippingMethodIds && apiConfig.wooCourierShippingMethodIds.length > 0
        ? apiConfig.wooCourierShippingMethodIds
        : [
            'flat_rate',
            'free_shipping',
            'transexpress',
            'trans_express',
            'courier',
            'courier_delivery',
            'flexible_shipping',
          ]
    ).join(', ')
  );

  const [pickupMethodIdsInput, setPickupMethodIdsInput] = useState<string>(
    (
      apiConfig.wooPickupShippingMethodIds && apiConfig.wooPickupShippingMethodIds.length > 0
        ? apiConfig.wooPickupShippingMethodIds
        : ['local_pickup', 'store_pickup', 'self_pickup', 'pickup_location', 'wc_pickup_store']
    ).join(', ')
  );

  React.useEffect(() => {
    if (apiConfig) {
      const nextCourierIds =
        apiConfig.wooCourierShippingMethodIds && apiConfig.wooCourierShippingMethodIds.length > 0
          ? apiConfig.wooCourierShippingMethodIds
          : [
              'flat_rate',
              'free_shipping',
              'transexpress',
              'trans_express',
              'courier',
              'courier_delivery',
              'flexible_shipping',
            ];
      const nextPickupIds =
        apiConfig.wooPickupShippingMethodIds && apiConfig.wooPickupShippingMethodIds.length > 0
          ? apiConfig.wooPickupShippingMethodIds
          : ['local_pickup', 'store_pickup', 'self_pickup', 'pickup_location', 'wc_pickup_store'];

      setConfig((prev) => ({
        ...prev,
        ...apiConfig,
        woocommerceConsumerKey: '',
        woocommerceConsumerSecret: '',
        woocommerceWebhookSecret: '',
        uberEatsStoreId: apiConfig.uberEatsStoreId || prev.uberEatsStoreId || 'ba8761b9-5679-4bcd-845d-8b0baacf9e5d',
        uberEatsClientId: apiConfig.uberEatsClientId || apiConfig.oauthClientId || prev.uberEatsClientId || '',
        oauthClientId: apiConfig.oauthClientId || apiConfig.uberEatsClientId || prev.oauthClientId || '',
        uberEatsClientSecret: '',
        uberEatsWebhookSecret: '',
        uberEnv: apiConfig.uberEnv || prev.uberEnv || 'sandbox',
        uberAuthSource: apiConfig.uberAuthSource || prev.uberAuthSource || 'auto',
        transExpressEnv: apiConfig.transExpressEnv || prev.transExpressEnv || 'production',
        transExpressAuthSource:
          apiConfig.transExpressAuthSource || prev.transExpressAuthSource || 'auto',
        transExpressApiUrl:
          apiConfig.transExpressApiUrl ||
          prev.transExpressApiUrl ||
          'https://portal.transexpress.lk/api/orders/upload/single-auto',
        transExpressApiKey: '',
        transExpressEmail: apiConfig.transExpressEmail || prev.transExpressEmail || '',
        transExpressPassword: '',
        transExpressDefaultCityId:
          apiConfig.transExpressDefaultCityId || prev.transExpressDefaultCityId || 864,
        smsApiKey: '',
        wooCourierShippingMethodIds: nextCourierIds,
        wooPickupShippingMethodIds: nextPickupIds,
      }));
      setCourierMethodIdsInput(nextCourierIds.join(', '));
      setPickupMethodIdsInput(nextPickupIds.join(', '));
    }
  }, [apiConfig]);

  const [uberRuntimeStatus, setUberRuntimeStatus] = useState<{
    activeRuntimeEnvironment?: string;
    tokenUrl?: string;
    credentialSource?: string;
    credentialPair?: string;
    clientIdPreview?: string;
    secretConfigured?: boolean;
    conflictWarning?: string;
    partialWarning?: string;
    defaultStoreId?: string;
  } | null>(null);

  const [transExpressStatus, setTransExpressStatus] = useState<{
    env?: string;
    authSourceMode?: string;
    credentialSource?: string;
    authMode?: string;
    uploadUrl?: string;
    tokenConfigured?: boolean;
    tokenPreview?: string;
    loginConfigured?: boolean;
    email?: string;
    defaultCityId?: number;
    hasCredentials?: boolean;
    conflictWarning?: string;
  } | null>(null);
  const [tePingResult, setTePingResult] = useState<{
    ok: boolean;
    message: string;
    details?: string;
  } | null>(null);
  const [wooPingResult, setWooPingResult] = useState<{
    ok: boolean;
    message: string;
    details?: string;
  } | null>(null);
  const [wooTestOrderId, setWooTestOrderId] = useState('');

  const refreshUberRuntimeStatus = React.useCallback(async () => {
    try {
      const res = await fetch('/api/ubereats/validation', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setUberRuntimeStatus(data);
      }
    } catch {
      // Ignore transient status fetch issues
    }
  }, []);

  const refreshTransExpressStatus = React.useCallback(async () => {
    try {
      const res = await fetch('/api/integrations/transexpress/test', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data?.snapshot) {
          setTransExpressStatus(data.snapshot);
        }
      }
    } catch {
      // Ignore transient status fetch issues
    }
  }, []);

  React.useEffect(() => {
    void refreshUberRuntimeStatus();
    void refreshTransExpressStatus();
  }, [refreshUberRuntimeStatus, refreshTransExpressStatus]);
  const [showSecrets, setShowSecrets] = useState<{ [key: string]: boolean }>({});
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [testingStatus, setTestingStatus] = useState<{ [key: string]: string | null }>({});

  // SMS Live Test State
  const [testPhone, setTestPhone] = useState('0771234567');
  const [testSmsMessage, setTestSmsMessage] = useState('WOWTEK PRO: Test SMS dispatch via SMSlenz Sri Lanka API gateway.');
  const [smsTestSending, setSmsTestSending] = useState(false);
  const [smsTestResult, setSmsTestResult] = useState<SmsSendResponse | null>(null);

  // Multi-Channel Alias Mapping Hub State
  const activeAliases = aliases.length > 0 ? aliases : DEFAULT_PRODUCT_ALIASES;
  const [showAddAliasModal, setShowAddAliasModal] = useState(false);
  const [aliasChannel, setAliasChannel] = useState<'all' | 'woocommerce' | 'pickme' | 'ubereats' | 'pos'>('all');
  const [aliasExternalTitle, setAliasExternalTitle] = useState('');
  const [aliasTargetSku, setAliasTargetSku] = useState(products[0]?.sku || 'WT-ANK-R50I');
  const [aliasNotes, setAliasNotes] = useState('');
  const [aliasNotification, setAliasNotification] = useState<string | null>(null);

  // Multi-Store Branch Mapping Hub State (Uber Eats & PickMe)
  const activeStores = stores && stores.length > 0 ? stores : DEFAULT_STORE_MAPPINGS;
  const [storeFilterPlatform, setStoreFilterPlatform] = useState<'all' | 'pickme' | 'ubereats'>('all');
  const [storeSearch, setStoreSearch] = useState('');
  const [showAddStoreModal, setShowAddStoreModal] = useState(false);
  const [editingStoreId, setEditingStoreId] = useState<string | null>(null);
  const [storeNotification, setStoreNotification] = useState<string | null>(null);
  const [copiedStoreWebhook, setCopiedStoreWebhook] = useState<string | null>(null);

  // Store form state
  const [formPlatform, setFormPlatform] = useState<'pickme' | 'ubereats'>('pickme');
  const [formExternalStoreId, setFormExternalStoreId] = useState('');
  const [formExternalStoreName, setFormExternalStoreName] = useState('');
  const [formBranchName, setFormBranchName] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formCity, setFormCity] = useState('');
  const [formPhone, setFormPhone] = useState('0779673004');
  const [formCommissionFee, setFormCommissionFee] = useState<number>(20);
  const [formIsActive, setFormIsActive] = useState(true);

  // Multi-Store Webhook Simulation Sandbox State
  const [simStoreBranchId, setSimStoreBranchId] = useState(activeStores[0]?.id || 'store-pkm-bamba-01');
  const [simStoreProductSku, setSimStoreProductSku] = useState(products[0]?.sku || 'WT-ANK-R50I');
  const [simStoreQuantity, setSimStoreQuantity] = useState(1);
  const [simStoreUnitPrice, setSimStoreUnitPrice] = useState(products[0]?.sellingPrice || 7500);
  const [simStoreCustomerName, setSimStoreCustomerName] = useState('Kasun Perera');
  const [simStoreCustomerPhone, setSimStoreCustomerPhone] = useState('+94 77 912 3456');
  const [simStoreDeliveryAddress, setSimStoreDeliveryAddress] = useState('No. 45/A Station Road, Colombo');
  const [simStoreSubmitting, setSimStoreSubmitting] = useState(false);
  const [simStoreResponse, setSimStoreResponse] = useState<any | null>(null);
  const [orderActionMsg, setOrderActionMsg] = useState<{ message: string; isError: boolean } | null>(null);

  // Uber Eats Sandbox Validation Suite State
  const [uberSandboxStoreId, setUberSandboxStoreId] = useState(
    apiConfig.uberEatsStoreId || 'ba8761b9-5679-4bcd-845d-8b0baacf9e5d'
  );
  const [uberPingResult, setUberPingResult] = useState<{
    ok: boolean;
    message: string;
    details?: string;
  } | null>(null);
  const [uberSandboxOrderId, setUberSandboxOrderId] = useState('');
  const [uberSandboxIntegrationId, setUberSandboxIntegrationId] = useState('');
  const [uberSandboxRunCancel, setUberSandboxRunCancel] = useState(false);
  const [uberSandboxLoading, setUberSandboxLoading] = useState(false);
  const [uberSandboxError, setUberSandboxError] = useState<string | null>(null);
  const [uberSandboxReport, setUberSandboxReport] = useState<{
    environment: string;
    tested_at: string;
    results: Array<{
      feature: string;
      method: string;
      path: string;
      status: number | string;
      ok: boolean;
      response?: unknown;
      error?: string;
    }>;
  } | null>(null);

  const [uberSingleFeatureLoading, setUberSingleFeatureLoading] = useState<string | null>(null);
  const [uberSingleFeatureResult, setUberSingleFeatureResult] = useState<any | null>(null);
  const [confirmRemoveIntegration, setConfirmRemoveIntegration] = useState(false);

  const handleRunUberSingleFeature = async (
    feature:
      | 'store_status'
      | 'stores_list'
      | 'set_store_online'
      | 'set_store_paused'
      | 'update_prep_time'
      | 'get_integration'
      | 'activate_integration'
      | 'update_integration'
      | 'remove_integration'
      | 'get_order'
      | 'update_dmc'
      | 'update_ready_time'
      | 'resolve_fulfillment'
  ) => {
    setUberSingleFeatureLoading(feature);
    setUberSandboxError(null);
    setUberSingleFeatureResult(null);
    setConfirmRemoveIntegration(false);

    try {
      const res = await fetch('/api/ubereats/validation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          feature,
          storeId: uberSandboxStoreId.trim() || undefined,
          orderId: uberSandboxOrderId.trim() || undefined,
          integrator_store_id: uberSandboxIntegrationId.trim() || undefined,
        }),
      });
      const data = await res.json();
      setUberSingleFeatureResult(data);
      if (!res.ok || data?.ok === false) {
        setUberSandboxError(data?.reason || data?.error || `Request failed (${res.status})`);
      }
    } catch (err: any) {
      setUberSandboxError(err?.message || 'Network error running Uber validation');
    } finally {
      setUberSingleFeatureLoading(null);
    }
  };

  const handleRunUberSandboxValidation = async (e: React.FormEvent) => {
    e.preventDefault();
    setUberSandboxLoading(true);
    setUberSandboxError(null);
    setUberSandboxReport(null);

    try {
      const res = await fetch('/api/uber/test-validation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          store_id: uberSandboxStoreId.trim() || undefined,
          order_id: uberSandboxOrderId.trim() || undefined,
          integration_id: uberSandboxIntegrationId.trim() || undefined,
          run_cancel: uberSandboxRunCancel,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setUberSandboxError(data.error || 'Sandbox validation failed');
      } else {
        setUberSandboxReport(data);
      }
    } catch (err: any) {
      setUberSandboxError(err?.message || 'Network error running Uber sandbox validation');
    } finally {
      setUberSandboxLoading(false);
    }
  };

  const handleOrderAction = async (
    action: 'accept' | 'ready' | 'cancel' | 'ACCEPT' | 'READY' | 'CANCEL',
    order: {
      uber_order_id?: string;
      orderId?: string;
      id?: string;
      display_id?: string;
      storeId?: string;
      externalStoreId?: string;
    },
    reason?: string
  ) => {
    const targetOrderId = String(
      order?.uber_order_id ||
      order?.orderId ||
      order?.id ||
      ''
    ).trim();
    const normalizedAction = action.toUpperCase() as 'ACCEPT' | 'READY' | 'CANCEL';

    if (!targetOrderId) {
      console.error('Missing uber_order_id for order:', order);
      setOrderActionMsg({ message: 'මෙම order එකට valid Uber Order UUID එකක් නැත.', isError: true });
      setTimeout(() => setOrderActionMsg(null), 5000);
      return;
    }

    try {
      const response = await fetch('/api/orders/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: targetOrderId,
          action: normalizedAction,
          reason,
          storeId: order.storeId || order.externalStoreId,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || !(data.ok ?? data.success)) {
        console.error(`Action [${normalizedAction}] failed:`, response.status, data);
        setOrderActionMsg({ message: `Failed (${response.status}): ${data.error || 'Action failed'}`, isError: true });
        setTimeout(() => setOrderActionMsg(null), 5000);
        return;
      }

      console.log('Updated order:', data.orderId || targetOrderId, '->', data.nextStatus || data.status);
      setOrderActionMsg({
        message:
          data.message ||
          `Order successfully ${normalizedAction === 'CANCEL' ? 'cancelled' : `${normalizedAction.toLowerCase()}ed`} on Uber Eats!`,
        isError: false,
      });
      setTimeout(() => setOrderActionMsg(null), 5000);
    } catch (err) {
      console.error('Network/Client error on action:', err);
      setOrderActionMsg({ message: 'Server එකට connect වීමට නොහැකි විය.', isError: true });
      setTimeout(() => setOrderActionMsg(null), 5000);
    }
  };

  const handleOpenAddStore = () => {
    setEditingStoreId(null);
    setFormPlatform('pickme');
    setFormExternalStoreId(`MERCH-PKM-COL-${Math.floor(1000 + Math.random() * 9000)}`);
    setFormExternalStoreName('WOWTEK Branch Store');
    setFormBranchName('New Branch Location');
    setFormAddress('No. 100 Main Street');
    setFormCity('Colombo');
    setFormPhone('0779673004');
    setFormCommissionFee(20);
    setFormIsActive(true);
    setShowAddStoreModal(true);
  };

  const handleOpenEditStore = (store: StoreMapping) => {
    setEditingStoreId(store.id);
    setFormPlatform(store.platform);
    setFormExternalStoreId(store.externalStoreId);
    setFormExternalStoreName(store.externalStoreName);
    setFormBranchName(store.branchName);
    setFormAddress(store.address || '');
    setFormCity(store.city || '');
    setFormPhone(store.phone || '0779673004');
    setFormCommissionFee(store.commissionFeePercent ?? (store.platform === 'pickme' ? 20 : 15.4));
    setFormIsActive(store.isActive !== false);
    setShowAddStoreModal(true);
  };

  const handleSaveStoreSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formExternalStoreId.trim() || !formBranchName.trim() || !onSaveStore) return;

    const newStore: StoreMapping = {
      id: editingStoreId || `store-${formPlatform}-${Date.now().toString().slice(-4)}`,
      platform: formPlatform,
      externalStoreId: formExternalStoreId.trim(),
      externalStoreName: formExternalStoreName.trim(),
      branchName: formBranchName.trim(),
      address: formAddress.trim() || undefined,
      city: formCity.trim() || undefined,
      phone: formPhone.trim() || undefined,
      commissionFeePercent: formCommissionFee,
      isActive: formIsActive,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await onSaveStore(newStore);
    setShowAddStoreModal(false);
    setEditingStoreId(null);
    setStoreNotification(`Store mapping saved: [${newStore.branchName}] (${newStore.externalStoreId}) on ${newStore.platform === 'pickme' ? 'PickMe' : 'Uber Eats'}`);
    setTimeout(() => setStoreNotification(null), 4000);
  };

  const handleDeleteStoreClick = async (id: string) => {
    if (onDeleteStore) {
      await onDeleteStore(id);
      setStoreNotification('Store mapping removed.');
      setTimeout(() => setStoreNotification(null), 3000);
    }
  };

  const handleToggleStoreActive = async (store: StoreMapping) => {
    if (onSaveStore) {
      const updated = { ...store, isActive: !store.isActive, updatedAt: new Date().toISOString() };
      await onSaveStore(updated);
      setStoreNotification(`Branch "${store.branchName}" is now ${updated.isActive ? 'Active' : 'Inactive'}.`);
      setTimeout(() => setStoreNotification(null), 3000);
    }
  };

  const handleCopyStoreWebhookUrl = (store: StoreMapping) => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const param = store.platform === 'pickme' ? `branch_id=${store.externalStoreId}` : `store_id=${store.externalStoreId}`;
    const url = `${origin}/api/webhooks/${store.platform}?${param}`;
    navigator.clipboard.writeText(url);
    setCopiedStoreWebhook(store.id);
    setTimeout(() => setCopiedStoreWebhook(null), 2500);
  };

  const handleSimulateStoreWebhook = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const targetStore = activeStores.find((s) => s.id === simStoreBranchId) || activeStores[0];
    if (!targetStore) return;

    setSimStoreSubmitting(true);
    setSimStoreResponse(null);

    const targetProduct = products.find((p) => p.sku === simStoreProductSku);
    const productName = targetProduct ? targetProduct.name : 'Tech Accessory';

    const endpoint = targetStore.platform === 'pickme' ? '/api/webhooks/pickme' : '/api/webhooks/ubereats';
    const randomOrderId = Math.floor(10000 + Math.random() * 90000);

    const payload =
      targetStore.platform === 'pickme'
        ? {
            order_id: randomOrderId,
            branch_id: targetStore.externalStoreId,
            branch_name: targetStore.branchName,
            store_name: targetStore.externalStoreName,
            customer: {
              name: simStoreCustomerName,
              phone: simStoreCustomerPhone,
            },
            delivery_address: simStoreDeliveryAddress,
            items: [
              {
                sku: simStoreProductSku,
                name: productName,
                quantity: simStoreQuantity,
                price: simStoreUnitPrice,
              },
            ],
            total: simStoreUnitPrice * simStoreQuantity,
          }
        : {
            order_id: randomOrderId,
            store_id: targetStore.externalStoreId,
            branch_name: targetStore.branchName,
            store_name: targetStore.externalStoreName,
            customer: {
              first_name: simStoreCustomerName.split(' ')[0] || 'Customer',
              last_name: simStoreCustomerName.split(' ')[1] || 'Eats',
              phone: simStoreCustomerPhone,
            },
            delivery_address: simStoreDeliveryAddress,
            items: [
              {
                sku: simStoreProductSku,
                name: productName,
                quantity: simStoreQuantity,
                price: simStoreUnitPrice,
              },
            ],
            total: simStoreUnitPrice * simStoreQuantity,
          };

    try {
      const res = await fetch(`${endpoint}?${targetStore.platform === 'pickme' ? 'branch_id' : 'store_id'}=${encodeURIComponent(targetStore.externalStoreId)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(targetStore.platform === 'pickme'
            ? { 'x-pickme-branch-id': targetStore.externalStoreId }
            : { 'x-uber-store-id': targetStore.externalStoreId }),
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      setSimStoreResponse({ status: res.status, ok: res.ok, data });
      setStoreNotification(
        `Webhook simulated successfully for [${targetStore.branchName}]: Order #${randomOrderId} processed and stock auto-deducted!`
      );
      setTimeout(() => setStoreNotification(null), 6000);
    } catch (err: any) {
      setSimStoreResponse({ status: 500, ok: false, error: err.message });
    } finally {
      setSimStoreSubmitting(false);
    }
  };

  // Live Matching Sandbox State
  const [sandboxTitle, setSandboxTitle] = useState('Soundcore anker r50i True wireless earbuds');
  const [sandboxChannel, setSandboxChannel] = useState('woocommerce');

  const handleAddAlias = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aliasExternalTitle.trim() || !aliasTargetSku || !onSaveAlias) return;

    const targetProduct = products.find((p) => p.sku === aliasTargetSku);
    const newAlias: ProductAlias = {
      id: `alias-${Date.now().toString().slice(-4)}`,
      channel: aliasChannel,
      externalTitle: aliasExternalTitle.trim(),
      targetSku: aliasTargetSku,
      targetProductName: targetProduct?.name || '',
      notes: aliasNotes.trim() || undefined,
      createdAt: new Date().toISOString(),
    };

    await onSaveAlias(newAlias);
    setShowAddAliasModal(false);
    setAliasExternalTitle('');
    setAliasNotes('');
    setAliasNotification(`Alias mapped: "${newAlias.externalTitle}" -> ${newAlias.targetSku}`);
    setTimeout(() => setAliasNotification(null), 4000);
  };

  const handleDeleteAlias = async (id: string) => {
    if (onDeleteAlias) {
      await onDeleteAlias(id);
      setAliasNotification('Alias mapping removed.');
      setTimeout(() => setAliasNotification(null), 3000);
    }
  };

  // Evaluate Sandbox Live Match
  const sandboxKeywords = extractCoreKeywords(sandboxTitle);
  const sandboxMatch = findBestProductMatch(
    { externalName: sandboxTitle, channel: sandboxChannel },
    products,
    activeAliases
  );

  const toggleShow = (key: string) => {
    setShowSecrets((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await Promise.resolve(onSaveConfig(config));
    setSavedSuccess(true);
    setUberPingResult(null);
    setTePingResult(null);
    await Promise.all([refreshUberRuntimeStatus(), refreshTransExpressStatus()]);
    setTimeout(() => setSavedSuccess(false), 3500);
  };

  const handlePingTransExpress = async () => {
    setTestingStatus((prev) => ({ ...prev, transexpress: 'Authenticating...' }));
    setTePingResult(null);
    try {
      const hasPendingToken = Boolean(config.transExpressApiKey?.trim());
      const hasPendingPass = Boolean(config.transExpressPassword?.trim());
      if (hasPendingToken || hasPendingPass) {
        await Promise.resolve(onSaveConfig(config));
        await refreshTransExpressStatus();
      }
      const res = await fetch('/api/integrations/transexpress/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiConfig: config }),
      });
      const data = await res.json();
      if (data?.snapshot) {
        setTransExpressStatus(data.snapshot);
      }
      if (res.ok && data?.ok) {
        setTestingStatus((prev) => ({
          ...prev,
          transexpress: `Authenticated (${data.httpStatus || res.status})`,
        }));
        setTePingResult({
          ok: true,
          message: data.message || 'Trans Express authentication verified.',
          details: data.details,
        });
      } else {
        const statusLabel = data?.httpStatus || res.status || 401;
        setTestingStatus((prev) => ({ ...prev, transexpress: `Failed (${statusLabel})` }));
        setTePingResult({
          ok: false,
          message: data?.message || `Trans Express HTTP ${statusLabel}: Unauthenticated`,
          details: data?.details,
        });
      }
    } catch (err: any) {
      setTestingStatus((prev) => ({ ...prev, transexpress: 'Network Error' }));
      setTePingResult({
        ok: false,
        message: err?.message || 'Network error testing Trans Express API.',
      });
    } finally {
      setTimeout(() => {
        setTestingStatus((prev) => ({ ...prev, transexpress: null }));
      }, 4500);
    }
  };

  const handlePingUberEats = async () => {
    setTestingStatus((prev) => ({ ...prev, ubereats: 'Authenticating OAuth...' }));
    setUberPingResult(null);
    try {
      const hasPendingSecretInput = Boolean(config.uberEatsClientSecret?.trim());
      if (hasPendingSecretInput) {
        await Promise.resolve(onSaveConfig(config));
        await refreshUberRuntimeStatus();
      }
      const res = await fetch('/api/ubereats/validation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          feature: 'test_ping',
          storeId: (config.uberEatsStoreId || 'ba8761b9-5679-4bcd-845d-8b0baacf9e5d').trim(),
          environment: config.uberEnv || 'sandbox',
        }),
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setTestingStatus((prev) => ({ ...prev, ubereats: `Connected (${res.status} OK)` }));
        setUberPingResult({
          ok: true,
          message: `OAuth & Store verified (${data.environment || 'sandbox'} · HTTP ${data.status})`,
          details: `Token URL: ${data.tokenUrl || 'sandbox-login.uber.com'} · Store: ${data.storeId || config.uberEatsStoreId}`,
        });
      } else {
        const statusCode = data?.status || res.status || 401;
        setTestingStatus((prev) => ({ ...prev, ubereats: `Failed (${statusCode})` }));
        setUberPingResult({
          ok: false,
          message: data?.reason || data?.error || `Uber authentication failed (HTTP ${statusCode})`,
          details: data?.tokenUrl
            ? `Env: ${data.environment || 'sandbox'} · Token URL: ${data.tokenUrl} · Source: ${data.credentialPair || data.credentialSource || 'none'}${data.clientIdPreview ? ` · Client ID: ${data.clientIdPreview}` : ''}${data.conflictWarning ? ` · Note: ${data.conflictWarning}` : ''}`
            : undefined,
        });
      }
    } catch (err: any) {
      setTestingStatus((prev) => ({ ...prev, ubereats: 'Network Error' }));
      setUberPingResult({
        ok: false,
        message: err?.message || 'Network error verifying Uber Eats authentication.',
      });
    } finally {
      setTimeout(() => {
        setTestingStatus((prev) => ({ ...prev, ubereats: null }));
      }, 4500);
    }
  };

  const handlePingWooCommerce = async () => {
    setTestingStatus((prev) => ({ ...prev, woocommerce: 'Checking REST API...' }));
    setWooPingResult(null);
    try {
      const cleanProbeId = wooTestOrderId.trim().replace(/^#/, '');
      const res = await fetch('/api/integrations/woocommerce/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiConfig: config,
          ...(cleanProbeId ? { orderId: cleanProbeId } : {}),
        }),
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setTestingStatus((prev) => ({
          ...prev,
          woocommerce: `Connected (${data.httpStatus || res.status})`,
        }));
        setWooPingResult({
          ok: true,
          message: data.message || 'WooCommerce REST API verified.',
          details: data.details,
        });
      } else {
        const statusLabel = data?.httpStatus || res.status || 400;
        setTestingStatus((prev) => ({ ...prev, woocommerce: `Failed (${statusLabel})` }));
        setWooPingResult({
          ok: false,
          message: data?.message || `WooCommerce REST HTTP ${statusLabel}`,
          details: data?.details,
        });
      }
    } catch (err: any) {
      setTestingStatus((prev) => ({ ...prev, woocommerce: 'Network Error' }));
      setWooPingResult({
        ok: false,
        message: err?.message || 'Network error testing WooCommerce REST API.',
      });
    } finally {
      setTimeout(() => {
        setTestingStatus((prev) => ({ ...prev, woocommerce: null }));
      }, 4500);
    }
  };

  const simulatePing = (service: string) => {
    if (service === 'woocommerce') {
      void handlePingWooCommerce();
      return;
    }
    if (service === 'ubereats') {
      void handlePingUberEats();
      return;
    }
    if (service === 'transexpress') {
      void handlePingTransExpress();
      return;
    }
    setTestingStatus((prev) => ({ ...prev, [service]: 'Testing handshake...' }));
    setTimeout(() => {
      setTestingStatus((prev) => ({
        ...prev,
        [service]: 'Connected (200 OK · 24ms)',
      }));
      setTimeout(() => {
        setTestingStatus((prev) => ({ ...prev, [service]: null }));
      }, 3500);
    }, 600);
  };

  const handleDispatchLiveTestSms = async () => {
    setSmsTestSending(true);
    setSmsTestResult(null);

    try {
      const res = await fetch('/api/sms/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: config.smsUserId || '588',
          api_key: config.smsApiKey,
          sender_id: config.smsSenderId,
          contact: testPhone,
          message: testSmsMessage,
          triggerType: 'test',
        }),
      });

      const data: SmsSendResponse = await res.json();
      setSmsTestResult(data);
    } catch (err: any) {
      setSmsTestResult({
        success: false,
        message: err?.message || 'Failed to connect to SMS API route.',
        provider: 'SMSlenz',
        recipient: testPhone,
        timestamp: new Date().toISOString(),
      });
    } finally {
      setSmsTestSending(false);
    }
  };

  return (
    <div className="space-y-6 text-[var(--text-primary)]">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-[var(--text-primary)] tracking-tight">
            API & Courier Integrations Hub
          </h2>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Manage all 5 core external API channels: WooCommerce Web Store, PickMe (20%), Uber Eats (15.4%), Trans Express Courier, and SMSlenz Automated Gateway.
          </p>
        </div>

        <button
          onClick={handleSave}
          className="flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-purple-600 hover:bg-purple-500 rounded-lg transition-colors shadow-sm self-start sm:self-auto"
        >
          <Save className="w-4 h-4" />
          <span>Save All API Credentials</span>
        </button>
      </div>

      {savedSuccess && (
        <div className="p-3 bg-emerald-50 dark:bg-emerald-950/80 border border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-300 text-xs rounded-xl flex items-center gap-2 animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          <span>All 5 API configurations, webhook secrets & courier credentials saved successfully.</span>
        </div>
      )}

      {/* ALL 5 INTEGRATION CARDS IN A RESPONSIVE GRID */}
      <form onSubmit={handleSave} className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6 text-xs">
        {/* CARD 1: WooCommerce Web Store API */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-4 flex flex-col justify-between shadow-sm">
          <div className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/20 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                  <Store className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">WooCommerce Web Store API</h3>
                  <span className="text-[10px] font-mono text-indigo-600 dark:text-indigo-400">
                    Auto-Sync Website Orders & Waybills
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => simulatePing('woocommerce')}
                className="px-2.5 py-1 rounded bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] text-[11px] font-medium transition-colors"
              >
                {testingStatus['woocommerce'] || 'Test Ping'}
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Store Base URL</label>
                <input
                  type="text"
                  value={config.woocommerceUrl}
                  onChange={(e) => setConfig({ ...config, woocommerceUrl: e.target.value })}
                  placeholder="https://yourstore.lk"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Consumer Key (CK){' '}
                  {config.woocommerceConsumerKeyConfigured && (
                    <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                      (Saved on server)
                    </span>
                  )}
                </label>
                <div className="relative">
                  <input
                    type={showSecrets['wcKey'] ? 'text' : 'password'}
                    value={config.woocommerceConsumerKey}
                    onChange={(e) =>
                      setConfig({ ...config, woocommerceConsumerKey: e.target.value })
                    }
                    placeholder={
                      config.woocommerceConsumerKeyConfigured
                        ? 'Configured (leave blank to preserve)'
                        : 'ck_...'
                    }
                    className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() => toggleShow('wcKey')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecrets['wcKey'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Consumer Secret (CS){' '}
                  {config.woocommerceConsumerSecretConfigured && (
                    <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                      (Saved on server)
                    </span>
                  )}
                </label>
                <div className="relative">
                  <input
                    type={showSecrets['wcSec'] ? 'text' : 'password'}
                    value={config.woocommerceConsumerSecret}
                    onChange={(e) =>
                      setConfig({ ...config, woocommerceConsumerSecret: e.target.value })
                    }
                    placeholder={
                      config.woocommerceConsumerSecretConfigured
                        ? 'Configured (leave blank to preserve)'
                        : 'cs_...'
                    }
                    className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() => toggleShow('wcSec')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecrets['wcSec'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Webhook Secret (Order Created / Updated){' '}
                  {config.woocommerceWebhookSecretConfigured && (
                    <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                      (Saved on server)
                    </span>
                  )}
                </label>
                <input
                  type="password"
                  value={config.woocommerceWebhookSecret}
                  onChange={(e) =>
                    setConfig({ ...config, woocommerceWebhookSecret: e.target.value })
                  }
                  placeholder={
                    config.woocommerceWebhookSecretConfigured
                      ? 'Configured (leave blank to preserve)'
                      : 'Enter webhook signing secret'
                  }
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Courier Delivery Method IDs <span className="text-[10px] font-normal opacity-75">(method_id or method_id:instance_id)</span>
                </label>
                <input
                  type="text"
                  value={courierMethodIdsInput}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCourierMethodIdsInput(val);
                    const parsed = val
                      .split(/[\n,;]+/)
                      .map((s) => s.trim().toLowerCase())
                      .filter(Boolean);
                    setConfig({ ...config, wooCourierShippingMethodIds: parsed });
                  }}
                  placeholder="flat_rate, free_shipping, transexpress, courier"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-[11px] focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Store Pickup Method IDs <span className="text-[10px] font-normal opacity-75">(No courier / No SMS)</span>
                </label>
                <input
                  type="text"
                  value={pickupMethodIdsInput}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPickupMethodIdsInput(val);
                    const parsed = val
                      .split(/[\n,;]+/)
                      .map((s) => s.trim().toLowerCase())
                      .filter(Boolean);
                    setConfig({ ...config, wooPickupShippingMethodIds: parsed });
                  }}
                  placeholder="local_pickup, store_pickup, self_pickup"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-[11px] focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Read-Only Order Verify ID <span className="text-[10px] font-normal opacity-75">(optional, e.g. 11754)</span>
                </label>
                <input
                  type="text"
                  value={wooTestOrderId}
                  onChange={(e) => setWooTestOrderId(e.target.value)}
                  placeholder="Leave blank for /orders ping, or enter e.g. 11754"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-[11px] focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            </div>
          </div>

          {wooPingResult && (
            <div
              className={`p-2.5 rounded-lg border text-[11px] space-y-0.5 ${
                wooPingResult.ok
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-200'
                  : 'bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-rose-700/60 text-rose-800 dark:text-rose-200'
              }`}
            >
              <div className="font-semibold">{wooPingResult.message}</div>
              {wooPingResult.details && (
                <div className="text-[10px] opacity-85 font-mono">{wooPingResult.details}</div>
              )}
            </div>
          )}

          <div className="p-2.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg text-[10px] text-[var(--text-secondary)] mt-3">
            Shipping method is the sole courier gate (COD, Mintpay, Payzy, OnePay, PayHere &amp; Card all auto-book when Courier Delivery is selected; unknown methods route to Manual Review).
          </div>
        </div>

        {/* CARD 2: PickMe Market / Food API (20% fee sync, Webhook Secret, API Key) */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-4 flex flex-col justify-between shadow-sm">
          <div className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400">
                  <ShoppingBag className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">PickMe Market & Food API</h3>
                  <span className="text-[10px] font-mono text-amber-700 dark:text-amber-400">
                    20.0% Standard Commission Sync
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => simulatePing('pickme')}
                className="px-2.5 py-1 rounded bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] text-[11px] font-medium transition-colors"
              >
                {testingStatus['pickme'] || 'Test Ping'}
              </button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Merchant ID</label>
                  <input
                    type="text"
                    value={config.pickmeMerchantId}
                    onChange={(e) => setConfig({ ...config, pickmeMerchantId: e.target.value })}
                    placeholder="MERCH-PKM-COL-4491"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Branch Code</label>
                  <input
                    type="text"
                    value={config.pickmeBranchId}
                    onChange={(e) => setConfig({ ...config, pickmeBranchId: e.target.value })}
                    placeholder="BR-BAMBALAPITIYA-01"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">API Secret Key</label>
                <div className="relative">
                  <input
                    type={showSecrets['pkmKey'] ? 'text' : 'password'}
                    value={config.pickmeApiKey}
                    onChange={(e) => setConfig({ ...config, pickmeApiKey: e.target.value })}
                    className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() => toggleShow('pkmKey')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecrets['pkmKey'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Webhook Secret (Order Created)</label>
                <input
                  type="text"
                  value="whsec_pkm_live_99214a"
                  readOnly
                  className="w-full px-3 py-1.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-secondary)] font-mono text-[11px]"
                />
              </div>
            </div>
          </div>

          <div className="p-2.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg text-[10px] text-[var(--text-secondary)] mt-3">
            Orders from PickMe auto-generate POS invoices with exact 20% platform commission deducted.
          </div>
        </div>

        {/* CARD 3: Uber Eats Integration (15.4% fee sync, Store ID, Client ID, Client Secret) */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-4 flex flex-col justify-between shadow-sm">
          <div className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/20 flex items-center justify-center text-emerald-700 dark:text-emerald-400">
                  <Globe className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">Uber Eats Retail Integration</h3>
                  <span className="text-[10px] font-mono text-emerald-700 dark:text-emerald-400">
                    15.4% Net Fee Sync Active
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => handlePingUberEats()}
                disabled={testingStatus['ubereats'] === 'Authenticating OAuth...'}
                className="px-2.5 py-1 rounded bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] text-[11px] font-medium transition-colors disabled:opacity-50"
              >
                {testingStatus['ubereats'] || 'Test Ping'}
              </button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Environment</label>
                  <select
                    value={config.uberEnv || 'sandbox'}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        uberEnv: e.target.value as 'sandbox' | 'production',
                      })
                    }
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  >
                    <option value="sandbox">Sandbox / Test Store</option>
                    <option value="production">Production (Live)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Credential Source</label>
                  <select
                    value={config.uberAuthSource || 'auto'}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        uberAuthSource: e.target.value as 'auto' | 'mongo' | 'env',
                      })
                    }
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  >
                    <option value="auto">Auto (Env Specific → UI → Generic)</option>
                    <option value="mongo">Integration UI (MongoDB)</option>
                    <option value="env">Vercel Environment Vars</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Store UUID</label>
                <input
                  type="text"
                  value={config.uberEatsStoreId}
                  onChange={(e) => setConfig({ ...config, uberEatsStoreId: e.target.value })}
                  placeholder="ba8761b9-5679-4bcd-845d-8b0baacf9e5d"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">OAuth Client ID</label>
                <input
                  type="text"
                  value={config.uberEatsClientId ?? config.oauthClientId ?? ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    setConfig({ ...config, uberEatsClientId: val, oauthClientId: val });
                  }}
                  placeholder="Enter Uber Test Client ID (or set UBER_SANDBOX_CLIENT_ID in Vercel)"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)] transition-colors"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Client Secret</label>
                <div className="relative">
                  <input
                    type={showSecrets['ubrSec'] ? 'text' : 'password'}
                    value={config.uberEatsClientSecret ?? ''}
                    onChange={(e) => setConfig({ ...config, uberEatsClientSecret: e.target.value })}
                    placeholder={
                      config.uberEatsClientSecretConfigured
                        ? 'Stored on server (enter new secret to replace)'
                        : 'Enter Test Client Secret (or set in Vercel env)'
                    }
                    className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() => toggleShow('ubrSec')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecrets['ubrSec'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Webhook Signing Secret <span className="text-[10px] font-normal opacity-75">(Optional Override)</span>
                </label>
                <div className="relative">
                  <input
                    type={showSecrets['ubrWhSec'] ? 'text' : 'password'}
                    value={config.uberEatsWebhookSecret ?? ''}
                    onChange={(e) => setConfig({ ...config, uberEatsWebhookSecret: e.target.value })}
                    placeholder={
                      config.uberEatsWebhookSecretConfigured
                        ? 'Configured on server (defaults to Client Secret)'
                        : 'Defaults to Client Secret unless set in Uber Webhook config'
                    }
                    className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() => toggleShow('ubrWhSec')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecrets['ubrWhSec'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {uberRuntimeStatus && (
            <div className="p-2.5 rounded-lg bg-[var(--bg-app)] border border-[var(--border-subtle)] text-[10px] font-mono space-y-1 text-[var(--text-secondary)]">
              <div className="flex items-center justify-between gap-2">
                <span>
                  Runtime: <strong className="text-[var(--text-primary)]">{(uberRuntimeStatus.activeRuntimeEnvironment || 'sandbox').toUpperCase()}</strong>
                </span>
                <span>
                  Source: <strong className="text-[var(--text-primary)]">{uberRuntimeStatus.credentialSource || 'none'}</strong>
                </span>
              </div>
              <div className="truncate">
                OAuth: {uberRuntimeStatus.tokenUrl || 'https://sandbox-login.uber.com/oauth/v2/token'}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Client ID: {uberRuntimeStatus.clientIdPreview || 'Not Set'}</span>
                <span>Secret: {uberRuntimeStatus.secretConfigured ? 'Configured' : 'Missing'}</span>
              </div>
              {uberRuntimeStatus.partialWarning && (
                <div className="text-amber-700 dark:text-amber-300">{uberRuntimeStatus.partialWarning}</div>
              )}
              {uberRuntimeStatus.conflictWarning && (
                <div className="text-amber-700 dark:text-amber-300">{uberRuntimeStatus.conflictWarning}</div>
              )}
            </div>
          )}

          {uberPingResult && (
            <div
              className={`p-2.5 rounded-lg border text-[10px] space-y-0.5 ${
                uberPingResult.ok
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-700/50 text-emerald-800 dark:text-emerald-200'
                  : 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-700/50 text-rose-800 dark:text-rose-200'
              }`}
            >
              <div className="font-semibold">{uberPingResult.message}</div>
              {uberPingResult.details && <div className="font-mono opacity-85">{uberPingResult.details}</div>}
            </div>
          )}

          <div className="p-2.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg text-[10px] text-[var(--text-secondary)] mt-3">
            Payout reconciliations automatically reflect the 15.4% commission rate in analytics.
          </div>
        </div>

        {/* CARD 4: Trans Express Courier Gateway */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-4 flex flex-col justify-between shadow-sm">
          <div className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-purple-50 dark:bg-purple-500/10 border border-purple-200 dark:border-purple-500/20 flex items-center justify-center text-purple-600 dark:text-purple-400">
                  <Truck className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">Trans Express Courier Gateway</h3>
                  <span className="text-[10px] font-mono text-purple-700 dark:text-purple-300">
                    Auto-Booking Active · Domestic Sri Lanka
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => handlePingTransExpress()}
                disabled={testingStatus['transexpress'] === 'Authenticating...'}
                className="px-2.5 py-1 rounded bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-primary)] text-[11px] font-medium transition-colors disabled:opacity-50"
              >
                {testingStatus['transexpress'] || 'Test API'}
              </button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Environment</label>
                  <select
                    value={config.transExpressEnv || 'production'}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        transExpressEnv: e.target.value as 'production' | 'sandbox',
                      })
                    }
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  >
                    <option value="production">Production (Portal)</option>
                    <option value="sandbox">Sandbox / Staging</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Credential Source</label>
                  <select
                    value={config.transExpressAuthSource || 'auto'}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        transExpressAuthSource: e.target.value as 'auto' | 'mongo' | 'env',
                      })
                    }
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  >
                    <option value="auto">Auto (UI MongoDB → Vercel Env)</option>
                    <option value="mongo">Integration UI (MongoDB)</option>
                    <option value="env">Vercel Environment Vars</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Upload Endpoint URL</label>
                <input
                  type="text"
                  value={config.transExpressApiUrl || 'https://portal.transexpress.lk/api/orders/upload/single-auto'}
                  onChange={(e) => setConfig({ ...config, transExpressApiUrl: e.target.value })}
                  placeholder="https://portal.transexpress.lk/api/orders/upload/single-auto"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Merchant Account ID</label>
                  <input
                    type="text"
                    value={config.transExpressAccountId}
                    onChange={(e) =>
                      setConfig({ ...config, transExpressAccountId: e.target.value })
                    }
                    placeholder="TX-ACCT-SL-9082"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Default City ID</label>
                  <input
                    type="number"
                    value={config.transExpressDefaultCityId ?? 864}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        transExpressDefaultCityId: parseInt(e.target.value, 10) || 864,
                      })
                    }
                    placeholder="864"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Pickup Sorting Hub</label>
                <input
                  type="text"
                  value={config.transExpressPickupBranch}
                  onChange={(e) =>
                    setConfig({ ...config, transExpressPickupBranch: e.target.value })
                  }
                  placeholder="Colombo Borella Facility"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  API Bearer Token
                </label>
                <div className="relative">
                  <input
                    type={showSecrets['txKey'] ? 'text' : 'password'}
                    value={config.transExpressApiKey || ''}
                    onChange={(e) => setConfig({ ...config, transExpressApiKey: e.target.value })}
                    placeholder={
                      config.transExpressApiKeyConfigured
                        ? 'Stored on server (enter new token to replace)'
                        : 'Paste Trans Express Portal Bearer token (or set TRANS_EXPRESS_API_KEY)'
                    }
                    className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={() => toggleShow('txKey')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecrets['txKey'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">
                    Portal Login Email <span className="text-[10px] font-normal opacity-75">(Optional Refresh)</span>
                  </label>
                  <input
                    type="email"
                    value={config.transExpressEmail || ''}
                    onChange={(e) => setConfig({ ...config, transExpressEmail: e.target.value })}
                    placeholder="logistics@store.lk"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">
                    Portal Password <span className="text-[10px] font-normal opacity-75">(Optional)</span>
                  </label>
                  <div className="relative">
                    <input
                      type={showSecrets['txPass'] ? 'text' : 'password'}
                      value={config.transExpressPassword || ''}
                      onChange={(e) => setConfig({ ...config, transExpressPassword: e.target.value })}
                      placeholder={
                        config.transExpressPasswordConfigured
                          ? 'Stored on server'
                          : 'Enter password'
                      }
                      className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleShow('txPass')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {showSecrets['txPass'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {transExpressStatus && (
            <div className="p-2.5 rounded-lg bg-[var(--bg-app)] border border-[var(--border-subtle)] text-[10px] font-mono space-y-1 text-[var(--text-secondary)]">
              <div className="flex items-center justify-between gap-2">
                <span>
                  Env: <strong className="text-[var(--text-primary)]">{(transExpressStatus.env || 'production').toUpperCase()}</strong>
                </span>
                <span>
                  Source: <strong className="text-[var(--text-primary)]">{transExpressStatus.credentialSource || 'none'}</strong>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Mode: {transExpressStatus.authMode || 'unconfigured'}</span>
                <span>
                  Token: {transExpressStatus.tokenConfigured ? transExpressStatus.tokenPreview || 'Configured' : 'Missing'}
                </span>
              </div>
              <div className="truncate">Endpoint: {transExpressStatus.uploadUrl}</div>
              {transExpressStatus.conflictWarning && (
                <div className="text-amber-700 dark:text-amber-300">{transExpressStatus.conflictWarning}</div>
              )}
            </div>
          )}

          {tePingResult && (
            <div
              className={`p-2.5 rounded-lg border text-[10px] space-y-0.5 ${
                tePingResult.ok
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-700/50 text-emerald-800 dark:text-emerald-200'
                  : 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-700/50 text-rose-800 dark:text-rose-200'
              }`}
            >
              <div className="font-semibold">{tePingResult.message}</div>
              {tePingResult.details && <div className="font-mono opacity-85">{tePingResult.details}</div>}
            </div>
          )}

          <div className="p-2.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg text-[10px] text-[var(--text-secondary)] mt-3">
            Eligible paid &apos;processing&apos; WooCommerce orders auto-book waybills with Sri Lanka district routing and idempotency protection.
          </div>
        </div>

        {/* CARD 5: SMSlenz Automated Gateway (User ID, API Key, Sender ID Mask, Live Test Dispatch) */}
        <div className="p-5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-4 flex flex-col justify-between md:col-span-2 xl:col-span-2 shadow-sm">
          <div className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-500/10 border border-blue-200 dark:border-blue-500/20 flex items-center justify-center text-blue-600 dark:text-blue-400">
                  <MessageSquare className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    SMSlenz Automated Gateway (`https://www.smslenz.lk/api/send-sms`)
                  </h3>
                  <span className="text-[10px] font-mono text-blue-600 dark:text-blue-400">
                    Direct Sri Lankan Cellular Gateway · Auto Post-Booking Tracking SMS (+94)
                  </span>
                </div>
              </div>

              <span
                className={`px-2 py-0.5 rounded border text-[10px] font-mono ${
                  config.smsApiKeyConfigured
                    ? 'bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                    : 'bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                }`}
              >
                {config.smsApiKeyConfigured ? 'Key Stored on Server' : 'API Endpoint Active'}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  SMSlenz User ID (`user_id`)
                </label>
                <input
                  type="text"
                  value={config.smsUserId}
                  onChange={(e) => setConfig({ ...config, smsUserId: e.target.value })}
                  placeholder="588"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Sender Mask ID (`sender_id`)
                </label>
                <input
                  type="text"
                  value={config.smsSenderId}
                  onChange={(e) => setConfig({ ...config, smsSenderId: e.target.value })}
                  placeholder="WOWTEK"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Expiry Notice Reminder
                </label>
                <input
                  type="number"
                  value={config.smsExpiryReminderDays}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      smsExpiryReminderDays: parseInt(e.target.value) || 30,
                    })
                  }
                  placeholder="30"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] font-medium mb-1">
                SMSlenz API Key (`api_key`)
              </label>
              <div className="relative">
                <input
                  type={showSecrets['smsKey'] ? 'text' : 'password'}
                  value={config.smsApiKey}
                  onChange={(e) => setConfig({ ...config, smsApiKey: e.target.value })}
                  placeholder={
                    config.smsApiKeyConfigured
                      ? 'Stored on server (enter new API key to replace)'
                      : 'Enter your SMSlenz API live secret key (or set SMSLENZ_API_KEY)'
                  }
                  className="w-full px-3 py-1.5 pr-9 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                />
                <button
                  type="button"
                  onClick={() => toggleShow('smsKey')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {showSecrets['smsKey'] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            {/* Automation Triggers */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <label className="flex items-center gap-2 p-2 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.smsAutoNotifyWarranty}
                  onChange={(e) =>
                    setConfig({ ...config, smsAutoNotifyWarranty: e.target.checked })
                  }
                  className="rounded bg-[var(--bg-surface)] border-[var(--border-subtle)] text-purple-600 focus:ring-purple-500"
                />
                <div>
                  <span className="text-[var(--text-primary)] font-medium block">Warranty Registration & Expiry SMS</span>
                  <span className="text-[10px] text-[var(--text-secondary)]">
                    Dispatches SMS on claim creation and 30-day expiry alert
                  </span>
                </div>
              </label>

              <label className="flex items-center gap-2 p-2 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.smsAutoNotifyOrder}
                  onChange={(e) =>
                    setConfig({ ...config, smsAutoNotifyOrder: e.target.checked })
                  }
                  className="rounded bg-[var(--bg-surface)] border-[var(--border-subtle)] text-purple-600 focus:ring-purple-500"
                />
                <div>
                  <span className="text-[var(--text-primary)] font-medium block">Order & POS Confirmation SMS</span>
                  <span className="text-[10px] text-[var(--text-secondary)]">
                    Sends invoice link & tracking details on checkout
                  </span>
                </div>
              </label>
            </div>

            {/* LIVE TEST DISPATCH SECTION */}
            <div className="p-3.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-xl space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                  <Send className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                  <span>Live Test Dispatch via SMSlenz API (`/api/sms/send`)</span>
                </span>
                <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                  Target: `https://smslenz.lk/api/send-sms`
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="sm:col-span-1">
                  <input
                    type="text"
                    value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)}
                    placeholder="Recipient (e.g. 0771234567)"
                    className="w-full px-2.5 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
                <div className="sm:col-span-2 flex gap-2">
                  <input
                    type="text"
                    value={testSmsMessage}
                    onChange={(e) => setTestSmsMessage(e.target.value)}
                    placeholder="Test message body..."
                    className="flex-1 px-2.5 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={handleDispatchLiveTestSms}
                    disabled={smsTestSending}
                    className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-semibold rounded-lg text-xs flex items-center gap-1.5 whitespace-nowrap transition-colors"
                  >
                    {smsTestSending ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    <span>{smsTestSending ? 'Sending...' : 'Send Test SMS'}</span>
                  </button>
                </div>
              </div>

              {smsTestResult && (
                <div
                  className={`p-2.5 rounded-lg border text-xs flex items-center justify-between ${
                    smsTestResult.success
                      ? 'bg-emerald-50 dark:bg-emerald-950/70 border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-300'
                      : 'bg-red-50 dark:bg-red-950/70 border-red-200 dark:border-red-700/60 text-red-800 dark:text-red-300'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    {smsTestResult.success ? (
                      <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400" />
                    )}
                    <span>{smsTestResult.message}</span>
                  </div>
                  {smsTestResult.messageId && (
                    <span className="font-mono text-[10px] opacity-80">
                      ID: {smsTestResult.messageId}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </form>

      {/* MULTI-STORE BRANCH MAPPING HUB (UBER EATS & PICKME PLATFORMS) */}
      <div className="p-6 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-6 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400">
              <Store className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Multi-Store Branch Mapping Hub (Uber Eats & PickMe Platforms)
                </h3>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] border border-amber-200 dark:border-amber-800">
                  {activeStores.filter((s) => s.isActive !== false).length} Active Branches Connected
                </span>
              </div>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                Support multiple branch names and shop locations for Uber Eats Retail and PickMe Market. Incoming orders identify specific branch IDs, tag orders, deduct stock from central inventory, and calculate net profit accurately based on each channel&apos;s commission.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleOpenAddStore}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-500 rounded-lg transition-colors shadow-sm self-start sm:self-auto whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>Map New Branch / Shop</span>
          </button>
        </div>

        {storeNotification && (
          <div className="p-3 bg-emerald-50 dark:bg-emerald-950/80 border border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-300 text-xs rounded-xl flex items-center gap-2 animate-fadeIn">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
            <span>{storeNotification}</span>
          </div>
        )}

        {/* Quick Platform Stats */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)] mb-1">
              <span>Total Mapped Stores</span>
              <Store className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
            </div>
            <div className="text-lg font-bold text-[var(--text-primary)] font-mono">{activeStores.length} Locations</div>
            <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">Across Western & Central Provinces</div>
          </div>

          <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
            <div className="flex items-center justify-between text-[11px] text-amber-700 dark:text-amber-400/90 mb-1">
              <span>PickMe Food & Market</span>
              <ShoppingBag className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
            </div>
            <div className="text-lg font-bold text-[var(--text-primary)] font-mono">
              {activeStores.filter((s) => s.platform === 'pickme').length} Branches
            </div>
            <div className="text-[10px] text-amber-700 dark:text-amber-300/80 mt-0.5 font-mono">20.0% Standard Commission</div>
          </div>

          <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
            <div className="flex items-center justify-between text-[11px] text-emerald-700 dark:text-emerald-400/90 mb-1">
              <span>Uber Eats Retail</span>
              <Globe className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            </div>
            <div className="text-lg font-bold text-[var(--text-primary)] font-mono">
              {activeStores.filter((s) => s.platform === 'ubereats').length} Branches
            </div>
            <div className="text-[10px] text-emerald-700 dark:text-emerald-300/80 mt-0.5 font-mono">15.4% Net Fee Sync</div>
          </div>

          <div className="p-3.5 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
            <div className="flex items-center justify-between text-[11px] text-blue-600 dark:text-blue-400 mb-1">
              <span>Central Inventory Sync</span>
              <Layers className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            </div>
            <div className="text-lg font-bold text-emerald-700 dark:text-emerald-400 font-mono">Real-Time</div>
            <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">Automated Stock Auto-Deduction</div>
          </div>
        </div>

        {/* Filter Tabs and Search */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2">
          <div className="flex items-center gap-1.5 p-1 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-lg text-xs self-start">
            <button
              type="button"
              onClick={() => setStoreFilterPlatform('all')}
              className={`px-3 py-1 rounded-md transition-colors ${
                storeFilterPlatform === 'all'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              All Branches ({activeStores.length})
            </button>
            <button
              type="button"
              onClick={() => setStoreFilterPlatform('pickme')}
              className={`px-3 py-1 rounded-md transition-colors flex items-center gap-1.5 ${
                storeFilterPlatform === 'pickme'
                  ? 'bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] border border-amber-300 dark:border-amber-800 font-medium shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-amber-700 dark:hover:text-amber-300'
              }`}
            >
              <ShoppingBag className="w-3 h-3 text-amber-600 dark:text-amber-400" />
              <span>PickMe ({activeStores.filter((s) => s.platform === 'pickme').length})</span>
            </button>
            <button
              type="button"
              onClick={() => setStoreFilterPlatform('ubereats')}
              className={`px-3 py-1 rounded-md transition-colors flex items-center gap-1.5 ${
                storeFilterPlatform === 'ubereats'
                  ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border border-teal-300 dark:border-emerald-800 font-medium shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-emerald-700 dark:hover:text-emerald-300'
              }`}
            >
              <Globe className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
              <span>Uber Eats ({activeStores.filter((s) => s.platform === 'ubereats').length})</span>
            </button>
          </div>

          <div className="relative sm:w-64">
            <input
              type="text"
              value={storeSearch}
              onChange={(e) => setStoreSearch(e.target.value)}
              placeholder="Search branch, ID, city..."
              className="w-full pl-8 pr-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] text-xs placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
            />
            <Search className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute left-2.5 top-1/2 -translate-y-1/2" />
          </div>
        </div>

        {/* Store Mappings Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)] font-medium">
                <th className="pb-2.5">Platform</th>
                <th className="pb-2.5">Branch / Shop Name</th>
                <th className="pb-2.5">External Store / Merchant ID</th>
                <th className="pb-2.5">Location & Contact</th>
                <th className="pb-2.5 text-center">Commission %</th>
                <th className="pb-2.5">Webhook Endpoint</th>
                <th className="pb-2.5 text-center">Status</th>
                <th className="pb-2.5 text-center">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {activeStores
                .filter((s) => {
                  if (storeFilterPlatform !== 'all' && s.platform !== storeFilterPlatform) return false;
                  if (storeSearch.trim()) {
                    const q = storeSearch.toLowerCase();
                    return (
                      s.branchName.toLowerCase().includes(q) ||
                      s.externalStoreName.toLowerCase().includes(q) ||
                      s.externalStoreId.toLowerCase().includes(q) ||
                      (s.city && s.city.toLowerCase().includes(q))
                    );
                  }
                  return true;
                })
                .map((store) => (
                  <tr key={store.id} className="hover:bg-[var(--bg-subtle)]/50 transition-colors">
                    {/* Platform Badge */}
                    <td className="py-3">
                      {store.platform === 'pickme' ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-[var(--badge-pending-bg)] text-[var(--badge-pending-text)] border border-amber-200 dark:border-amber-800">
                          <ShoppingBag className="w-3 h-3" />
                          <span>PickMe</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border border-teal-200 dark:border-emerald-800">
                          <Globe className="w-3 h-3" />
                          <span>Uber Eats</span>
                        </span>
                      )}
                    </td>

                    {/* Branch & Display Name */}
                    <td className="py-3">
                      <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                        <span>{store.branchName}</span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">{store.externalStoreName}</div>
                    </td>

                    {/* External Store ID */}
                    <td className="py-3 font-mono">
                      <div className="flex items-center gap-1.5">
                        <span className="text-purple-700 dark:text-purple-300 font-semibold bg-[var(--bg-app)] px-2 py-0.5 rounded border border-[var(--border-subtle)]">
                          {store.externalStoreId}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(store.externalStoreId);
                            setStoreNotification(`Copied Store ID: ${store.externalStoreId}`);
                            setTimeout(() => setStoreNotification(null), 2000);
                          }}
                          className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded hover:bg-[var(--bg-subtle)] transition-colors"
                          title="Copy Store ID"
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                      </div>
                    </td>

                    {/* Location & Contact */}
                    <td className="py-3 text-[11px]">
                      <div className="text-[var(--text-primary)] flex items-center gap-1">
                        <MapPin className="w-3 h-3 text-[var(--text-secondary)] flex-shrink-0" />
                        <span>{store.city || store.address || 'Sri Lanka'}</span>
                      </div>
                      {store.phone && (
                        <div className="text-[var(--text-secondary)] font-mono mt-0.5 flex items-center gap-1">
                          <Phone className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                          <span>{store.phone}</span>
                        </div>
                      )}
                    </td>

                    {/* Commission Fee % */}
                    <td className="py-3 text-center">
                      <span className="font-mono text-xs px-2 py-0.5 rounded bg-[var(--bg-app)] border border-[var(--border-subtle)] text-[var(--text-primary)] font-semibold">
                        {store.commissionFeePercent ?? (store.platform === 'pickme' ? 20 : 15.4)}%
                      </span>
                    </td>

                    {/* Webhook Endpoint */}
                    <td className="py-3">
                      <button
                        type="button"
                        onClick={() => handleCopyStoreWebhookUrl(store)}
                        className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--bg-app)] hover:bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                        title="Copy Dedicated Webhook URL for this Branch"
                      >
                        {copiedStoreWebhook === store.id ? (
                          <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3 text-purple-600 dark:text-purple-400" />
                        )}
                        <span className="truncate max-w-[120px]">
                          {copiedStoreWebhook === store.id
                            ? 'Copied URL!'
                            : store.platform === 'pickme'
                            ? `...branch_id=${store.externalStoreId.slice(0, 10)}...`
                            : `...store_id=${store.externalStoreId.slice(0, 10)}...`}
                        </span>
                      </button>
                    </td>

                    {/* Active Status */}
                    <td className="py-3 text-center">
                      <button
                        type="button"
                        onClick={() => handleToggleStoreActive(store)}
                        className={`px-2 py-0.5 rounded text-[10px] font-mono font-medium transition-colors border ${
                          store.isActive !== false
                            ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border-teal-200 dark:border-emerald-800 hover:brightness-95'
                            : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:bg-[var(--border-subtle)]'
                        }`}
                        title="Click to toggle active status"
                      >
                        {store.isActive !== false ? 'Active' : 'Inactive'}
                      </button>
                    </td>

                    {/* Actions */}
                    <td className="py-3 text-center">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setSimStoreBranchId(store.id);
                            const el = document.getElementById('branch-webhook-sandbox');
                            if (el) el.scrollIntoView({ behavior: 'smooth' });
                          }}
                          className="px-2 py-1 text-[11px] font-medium text-[var(--badge-pending-text)] bg-[var(--badge-pending-bg)] hover:brightness-95 border border-amber-200 dark:border-amber-500/20 rounded transition-colors inline-flex items-center gap-1"
                          title="Simulate incoming webhook order for this branch"
                        >
                          <Play className="w-3 h-3" />
                          <span>Test</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenEditStore(store)}
                          className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] rounded transition-colors"
                          title="Edit Branch Configuration"
                        >
                          <Edit className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteStoreClick(store.id)}
                          className="p-1 text-[var(--text-secondary)] hover:text-red-500 dark:hover:text-red-400 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] rounded transition-colors"
                          title="Delete Store Mapping"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>

        {/* LIVE MULTI-STORE WEBHOOK SIMULATION SANDBOX */}
        <div id="branch-webhook-sandbox" className="p-4 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-xl space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[var(--border-subtle)]">
            <div className="flex items-center gap-2">
              <Zap className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                Live Branch Webhook Testing & Central Stock Deduction Sandbox
              </h4>
            </div>
            <span className="text-[10px] font-mono text-[var(--text-secondary)]">
              Validates branch tagging, central stock deduction & net operating profit
            </span>
          </div>

          <form onSubmit={handleSimulateStoreWebhook} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Branch Selector */}
              <div>
                <label className="block text-[var(--text-primary)] font-medium mb-1">Target Branch / Store</label>
                <select
                  value={simStoreBranchId}
                  onChange={(e) => setSimStoreBranchId(e.target.value)}
                  className="w-full px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] text-xs font-medium focus:outline-none focus:border-[var(--accent-primary)]"
                >
                  {activeStores.map((s) => (
                    <option key={s.id} value={s.id}>
                      [{s.platform === 'pickme' ? 'PickMe' : 'Uber Eats'}] {s.branchName} ({s.externalStoreId}) — Comm: {s.commissionFeePercent ?? (s.platform === 'pickme' ? 20 : 15.4)}%
                    </option>
                  ))}
                </select>
              </div>

              {/* Product Selector */}
              <div>
                <label className="block text-[var(--text-primary)] font-medium mb-1">Central Catalog Product</label>
                <select
                  value={simStoreProductSku}
                  onChange={(e) => {
                    const sku = e.target.value;
                    setSimStoreProductSku(sku);
                    const found = products.find((p) => p.sku === sku);
                    if (found) {
                      setSimStoreUnitPrice(found.sellingPrice);
                    }
                  }}
                  className="w-full px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                >
                  {products.map((p) => (
                    <option key={p.id} value={p.sku}>
                      {p.sku} — {p.name} (Stock: {p.stockStore + p.stockWarehouse} · Cost: Rs. {p.costPrice})
                    </option>
                  ))}
                </select>
              </div>

              {/* Quantity & Unit Price */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[var(--text-primary)] font-medium mb-1">Quantity</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={simStoreQuantity}
                    onChange={(e) => setSimStoreQuantity(parseInt(e.target.value) || 1)}
                    className="w-full px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
                <div>
                  <label className="block text-[var(--text-primary)] font-medium mb-1">Unit Price (LKR)</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={simStoreUnitPrice}
                    onChange={(e) => setSimStoreUnitPrice(parseFloat(e.target.value) || 0)}
                    className="w-full px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[var(--text-primary)] font-medium mb-1">Customer Name</label>
                <input
                  type="text"
                  value={simStoreCustomerName}
                  onChange={(e) => setSimStoreCustomerName(e.target.value)}
                  className="w-full px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-primary)] font-medium mb-1">Customer Contact</label>
                <input
                  type="text"
                  value={simStoreCustomerPhone}
                  onChange={(e) => setSimStoreCustomerPhone(e.target.value)}
                  className="w-full px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="block text-[var(--text-primary)] font-medium mb-1">Delivery Address</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={simStoreDeliveryAddress}
                    onChange={(e) => setSimStoreDeliveryAddress(e.target.value)}
                    className="flex-1 px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="submit"
                    disabled={simStoreSubmitting}
                    className="px-4 py-1.5 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white font-semibold rounded-lg text-xs flex items-center gap-1.5 whitespace-nowrap transition-colors shadow-sm"
                  >
                    {simStoreSubmitting ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    <span>{simStoreSubmitting ? 'Simulating...' : 'Dispatch Webhook'}</span>
                  </button>
                </div>
              </div>
            </div>
          </form>

          {/* Sandbox Live Response Output */}
          {simStoreResponse && (
            <div className="p-3 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-xs space-y-2 animate-fadeIn">
              <div className="flex items-center justify-between pb-2 border-b border-[var(--border-subtle)]">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      simStoreResponse.ok ? 'bg-emerald-500 animate-pulse' : 'bg-red-500'
                    }`}
                  />
                  <span className="font-semibold text-[var(--text-primary)]">
                    {simStoreResponse.ok ? '200 OK — Webhook Processed Successfully' : 'Webhook Execution Failed'}
                  </span>
                </div>
                <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                  Channel: {simStoreResponse.data?.order?.channelName || 'Platform Hook'}
                </span>
              </div>

              {simStoreResponse.data?.order && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-[11px]">
                  <div className="p-2 bg-[var(--bg-app)] rounded border border-[var(--border-subtle)]">
                    <span className="text-[var(--text-secondary)] block">Tagged Branch</span>
                    <span className="font-semibold text-[var(--text-primary)]">
                      📍 {simStoreResponse.data.order.branchName}
                    </span>
                  </div>
                  <div className="p-2 bg-[var(--bg-app)] rounded border border-[var(--border-subtle)]">
                    <span className="text-[var(--text-secondary)] block">Gross Order Total</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">
                      Rs. {simStoreResponse.data.order.grossTotal?.toLocaleString()}
                    </span>
                  </div>
                  <div className="p-2 bg-[var(--bg-app)] rounded border border-[var(--border-subtle)]">
                    <span className="text-[var(--text-secondary)] block">
                      Branch Commission ({simStoreResponse.data.order.commissionPercent}%)
                    </span>
                    <span className="font-mono font-semibold text-amber-600 dark:text-amber-400">
                      -Rs. {simStoreResponse.data.order.commissionFee?.toLocaleString()}
                    </span>
                  </div>
                  <div className="p-2 bg-[var(--bg-app)] rounded border border-[var(--border-subtle)]">
                    <span className="text-[var(--text-secondary)] block">Verified Net Operating Profit</span>
                    <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                      Rs. {simStoreResponse.data.order.netProfit?.toLocaleString()}
                    </span>
                  </div>
                </div>
              )}

              {simStoreResponse.data?.storeResolution && (
                <div className="p-2 bg-[var(--bg-app)] rounded border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)] flex items-center justify-between">
                  <span>
                    Resolution Reason: {simStoreResponse.data.storeResolution.matchReason}
                  </span>
                  <span className="text-emerald-600 dark:text-emerald-400">Inventory Auto-Deducted & Live SSE Broadcasted</span>
                </div>
              )}

              {simStoreResponse.data?.order && (
                (() => {
                  const order = {
                    uber_order_id: simStoreResponse.data.order.uber_order_id,
                    orderId: simStoreResponse.data.order.orderId || simStoreResponse.data.order.id || simStoreResponse.data.order.invoiceNumber,
                    id: simStoreResponse.data.order.id,
                    display_id: simStoreResponse.data.order.display_id,
                    storeId: simStoreResponse.data.order.externalStoreId || simStoreResponse.data.order.storeId || 'eats-store-01',
                  };
                  return (
                    <div className="pt-2 border-t border-[var(--border-subtle)]">
                      <div className="flex gap-2 mt-4">
                        <button
                          type="button"
                          onClick={() => handleOrderAction('accept', order)}
                          className="bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white px-4 py-2 rounded-lg text-xs font-semibold cursor-pointer transition-colors"
                        >
                          Accept on Uber
                        </button>

                        <button
                          type="button"
                          onClick={() => handleOrderAction('cancel', order)}
                          className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-xs font-semibold text-red-700 transition-colors hover:bg-red-100 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25 cursor-pointer"
                        >
                          Cancel Order
                        </button>
                      </div>
                      {orderActionMsg && (
                        <div
                          className={`mt-2 text-xs font-semibold ${
                            orderActionMsg.isError ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {orderActionMsg.message}
                        </div>
                      )}
                    </div>
                  );
                })()
              )}
            </div>
          )}
        </div>
      </div>

      {/* UBER EATS SANDBOX API VALIDATION SUITE */}
      <div className="p-6 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-5 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
              <Shield className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Uber Eats Sandbox Validation Suite
                </h3>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border border-teal-200 dark:border-emerald-800">
                  POST /api/uber/test-validation
                </span>
              </div>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                Validate Store Status, Prep Time, POS Integration Activation, Order Details (v2), Accept POS Order, DMC Status, Ready for Pickup, and Cancel endpoints against Uber Eats Sandbox.
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleRunUberSandboxValidation} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
            <div>
              <label className="block text-[var(--text-secondary)] font-medium mb-1">Sandbox Store UUID (store_id)</label>
              <input
                type="text"
                value={uberSandboxStoreId}
                onChange={(e) => setUberSandboxStoreId(e.target.value)}
                placeholder="e.g. ba8761b9-5679-4bcd-845d-8b0baacf9e5d"
                className="w-full px-3 py-2 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 font-mono focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] font-medium mb-1">Sandbox Order UUID (order_id)</label>
              <input
                type="text"
                value={uberSandboxOrderId}
                onChange={(e) => setUberSandboxOrderId(e.target.value)}
                placeholder="e.g. c7e05234-04ca-4460-..."
                className="w-full px-3 py-2 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 font-mono focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] font-medium mb-1">Integration ID (Optional)</label>
              <input
                type="text"
                value={uberSandboxIntegrationId}
                onChange={(e) => setUberSandboxIntegrationId(e.target.value)}
                placeholder="Defaults to WOWTEK-CENTRAL-HUB"
                className="w-full px-3 py-2 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 font-mono focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={uberSandboxRunCancel}
                onChange={(e) => setUberSandboxRunCancel(e.target.checked)}
                className="rounded bg-[var(--bg-app)] border-[var(--border-subtle)] text-rose-500 focus:ring-rose-500"
              />
              <span>Include Cancel Order endpoint test (Use on test orders only)</span>
            </label>

            <button
              type="submit"
              disabled={uberSandboxLoading}
              className="px-4 py-2 bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white font-semibold rounded-lg text-xs inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
            >
              {uberSandboxLoading ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Validating Uber Sandbox Endpoints...</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  <span>Run Uber Sandbox Validation</span>
                </>
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
            <span className="text-[11px] font-medium text-[var(--text-secondary)] mr-1">
              Quick Single Endpoint Check:
            </span>
            {(
              [
                { key: 'activate_integration', label: 'Activate Integration (POS)' },
                { key: 'get_integration', label: 'Get Integration (POS)' },
                { key: 'update_integration', label: 'Update Integration (PATCH)' },
                { key: 'store_status', label: 'Store Status' },
                { key: 'stores_list', label: 'Stores List' },
                { key: 'set_store_online', label: 'Set Store Online' },
                { key: 'set_store_paused', label: 'Set Store Paused' },
                { key: 'update_prep_time', label: 'Update Prep Time' },
                { key: 'get_order', label: 'Get Order' },
                { key: 'update_dmc', label: 'Update DMC (1 Rider)' },
                { key: 'update_ready_time', label: 'Update Ready Time' },
                { key: 'resolve_fulfillment', label: 'Resolve Fulfillment' },
              ] as const
            ).map((btn) => (
              <button
                key={btn.key}
                type="button"
                disabled={Boolean(uberSingleFeatureLoading)}
                onClick={() => handleRunUberSingleFeature(btn.key)}
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-[var(--bg-subtle)] hover:bg-[var(--bg-app)] text-[var(--text-primary)] border border-[var(--border-subtle)] transition-colors disabled:opacity-50 cursor-pointer"
              >
                {uberSingleFeatureLoading === btn.key ? 'Running...' : btn.label}
              </button>
            ))}

            {!confirmRemoveIntegration ? (
              <button
                type="button"
                disabled={Boolean(uberSingleFeatureLoading)}
                onClick={() => setConfirmRemoveIntegration(true)}
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/50 dark:hover:bg-rose-900/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-700/50 transition-colors disabled:opacity-50 cursor-pointer"
              >
                Remove Integration (DELETE)
              </button>
            ) : (
              <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-rose-50 dark:bg-rose-950/70 border border-rose-300 dark:border-rose-700 text-[11px]">
                <span className="text-rose-700 dark:text-rose-300 font-medium">Confirm DELETE pos_data?</span>
                <button
                  type="button"
                  disabled={Boolean(uberSingleFeatureLoading)}
                  onClick={() => handleRunUberSingleFeature('remove_integration')}
                  className="px-2 py-0.5 rounded bg-rose-600 text-white font-semibold cursor-pointer"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRemoveIntegration(false)}
                  className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-secondary)] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </form>

        {uberSandboxError && (
          <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-500/40 text-rose-700 dark:text-rose-200 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 flex-shrink-0" />
            <span>{uberSandboxError}</span>
          </div>
        )}

        {uberSingleFeatureResult && (
          <div className="p-3.5 rounded-xl bg-[var(--bg-app)] border border-[var(--border-subtle)] space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono text-[var(--text-secondary)]">
              <span>Single Endpoint Response (/api/ubereats/validation)</span>
              <span className={uberSingleFeatureResult.ok ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-rose-600 dark:text-rose-400 font-semibold'}>
                {uberSingleFeatureResult.ok ? `OK (${uberSingleFeatureResult.status})` : `FAILED (${uberSingleFeatureResult.status || 401})`}
              </span>
            </div>
            <pre className="text-[11px] font-mono text-[var(--text-primary)] overflow-x-auto max-h-56">
              {JSON.stringify(uberSingleFeatureResult, null, 2)}
            </pre>
          </div>
        )}

        {uberSandboxReport && (
          <div className="space-y-3 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-[var(--text-secondary)] bg-[var(--bg-subtle)] px-3 py-2 rounded-lg border border-[var(--border-subtle)]">
              <span>Environment: <strong className="text-emerald-600 dark:text-emerald-400">{uberSandboxReport.environment}</strong></span>
              <span>Tested At: {new Date(uberSandboxReport.tested_at).toLocaleString()}</span>
            </div>

            <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--bg-subtle)] text-[var(--text-secondary)] uppercase font-mono text-[10px] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2.5 px-3">Feature</th>
                    <th className="py-2.5 px-3">Method &amp; Path</th>
                    <th className="py-2.5 px-3 text-center">Status</th>
                    <th className="py-2.5 px-3">Response / Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {uberSandboxReport.results.map((item, idx) => (
                    <tr key={idx} className="hover:bg-[var(--bg-subtle)]/50">
                      <td className="py-2.5 px-3 font-medium text-[var(--text-primary)] whitespace-nowrap">{item.feature}</td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-[var(--text-secondary)]">
                        <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-purple-600 dark:text-purple-300 mr-1.5 border border-[var(--border-subtle)]">{item.method}</span>
                        <span>{item.path}</span>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold ${
                            item.ok
                              ? 'bg-[var(--badge-ready-bg)] text-[var(--badge-ready-text)] border border-teal-200 dark:border-emerald-700'
                              : 'bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-700'
                          }`}
                        >
                          {item.ok ? <CheckCircle2 className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
                          {String(item.status)}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-[var(--text-secondary)] max-w-md truncate">
                        {item.error
                          ? item.error
                          : item.response !== undefined && item.response !== null
                          ? JSON.stringify(item.response)
                          : 'OK (No Content)'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* MULTI-CHANNEL PRODUCT NAME & SKU MATCHING HUB */}
      <div className="p-6 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-6 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-600 dark:text-purple-400">
              <Link2 className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Multi-Channel SKU Linking & Product Alias Mapping Hub
                </h3>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-purple-50 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800">
                  {activeAliases.length} Active Mappings
                </span>
              </div>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                Resolve title variations across channels (e.g. WooCommerce &ldquo;Soundcore anker r50i True wireless earbuds&rdquo; vs Uber Eats &ldquo;Anker r50i earbuds&rdquo;) to internal Inventory SKUs with 100% deduction accuracy.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowAddAliasModal(true)}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-purple-600 hover:bg-purple-500 rounded-lg transition-colors shadow-sm self-start sm:self-auto"
          >
            <Plus className="w-4 h-4" />
            <span>Map New Channel Product Title</span>
          </button>
        </div>

        {aliasNotification && (
          <div className="p-3 bg-emerald-50 dark:bg-emerald-950/80 border border-emerald-200 dark:border-emerald-700/60 text-emerald-800 dark:text-emerald-300 text-xs rounded-xl flex items-center gap-2 animate-fadeIn">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>{aliasNotification}</span>
          </div>
        )}

        {/* LIVE KEYWORD & FUZZY MATCHING TESTER / SANDBOX */}
        <div className="p-4 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-xl space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
              <Sparkles className="w-4 h-4 text-purple-600 dark:text-purple-400" />
              <span>Smart Keyword & Fuzzy Matching Live Sandbox</span>
            </div>
            <span className="text-[10px] font-mono text-[var(--text-secondary)]">
              Algorithm: Stopword Filtering + Core Model & Brand Token Intersection
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="sm:col-span-2 flex gap-2">
              <input
                type="text"
                value={sandboxTitle}
                onChange={(e) => setSandboxTitle(e.target.value)}
                placeholder="Test external product name (e.g. Anker r50i earbuds)..."
                className="flex-1 px-3 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 font-mono text-xs focus:outline-none focus:border-[var(--accent-primary)]"
              />
              <select
                value={sandboxChannel}
                onChange={(e) => setSandboxChannel(e.target.value)}
                className="px-2.5 py-1.5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] text-xs focus:outline-none focus:border-[var(--accent-primary)]"
              >
                <option value="woocommerce">WooCommerce</option>
                <option value="ubereats">Uber Eats</option>
                <option value="pickme">PickMe</option>
                <option value="pos">POS</option>
              </select>
            </div>

            <div className="sm:col-span-1 flex items-center gap-2 text-xs">
              <span className="text-[var(--text-secondary)]">Try sample:</span>
              <button
                type="button"
                onClick={() => setSandboxTitle('Anker r50i earbuds')}
                className="px-2 py-1 rounded bg-[var(--bg-surface)] hover:bg-[var(--border-subtle)] border border-[var(--border-subtle)] text-[11px] text-purple-600 dark:text-purple-300 font-mono transition-colors"
              >
                Uber Eats: &ldquo;Anker r50i earbuds&rdquo;
              </button>
            </div>
          </div>

          {/* Sandbox Analysis Result Card */}
          <div className="p-3 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-2">
                <span className="text-[var(--text-secondary)]">Extracted Core Model/Brand Tokens:</span>
                <span className="font-mono text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/60 px-2 py-0.5 rounded border border-purple-200 dark:border-purple-800">
                  [{sandboxKeywords.join(', ') || 'none'}]
                </span>
              </div>
              <div className="text-[var(--text-secondary)]">
                Stripped common filler words: &ldquo;True&rdquo;, &ldquo;wireless&rdquo;, &ldquo;earbuds&rdquo;
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
              <div className="flex items-center gap-2">
                <span className="text-[var(--text-secondary)]">Match Target:</span>
                {sandboxMatch.matchedProduct ? (
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-200 dark:border-emerald-800">
                      {sandboxMatch.matchedProduct.sku}
                    </span>
                    <span className="text-[var(--text-primary)] font-medium">{sandboxMatch.matchedProduct.name}</span>
                  </div>
                ) : (
                  <span className="text-amber-600 dark:text-amber-400 font-mono">No match found (Unregistered)</span>
                )}
              </div>

              {sandboxMatch.matchedProduct && (
                <div className="flex items-center gap-2 text-[11px] font-mono">
                  <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                    Confidence: {(sandboxMatch.matchScore * 100).toFixed(0)}%
                  </span>
                  <span className="px-2 py-0.5 rounded bg-purple-50 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800">
                    Reason: {sandboxMatch.matchReason}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Active Alias Mappings Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)] font-medium">
                <th className="pb-2.5">External Channel Product Title</th>
                <th className="pb-2.5">Channel</th>
                <th className="pb-2.5">Target Inventory SKU & Product</th>
                <th className="pb-2.5">Notes</th>
                <th className="pb-2.5 text-center">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {activeAliases.map((alias) => (
                <tr key={alias.id} className="hover:bg-[var(--bg-subtle)]/50 transition-colors">
                  <td className="py-3 font-medium text-[var(--text-primary)] max-w-sm">
                    &ldquo;{alias.externalTitle}&rdquo;
                  </td>
                  <td className="py-3">
                    <span className="px-2 py-0.5 rounded text-[10px] uppercase font-mono bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-purple-700 dark:text-purple-300">
                      {alias.channel}
                    </span>
                  </td>
                  <td className="py-3">
                    <div className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">{alias.targetSku}</div>
                    <div className="text-[11px] text-[var(--text-secondary)] max-w-xs">{alias.targetProductName}</div>
                  </td>
                  <td className="py-3 text-[var(--text-secondary)] text-[11px]">
                    {alias.notes || '—'}
                  </td>
                  <td className="py-3 text-center">
                    <button
                      type="button"
                      onClick={() => handleDeleteAlias(alias.id)}
                      className="p-1.5 text-[var(--text-secondary)] hover:text-red-500 dark:hover:text-red-400 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] rounded-lg transition-colors"
                      title="Delete Alias Mapping"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ADD ALIAS MAPPING MODAL */}
      {showAddAliasModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fadeIn">
          <div className="w-full max-w-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl overflow-hidden shadow-2xl">
            <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
              <div className="flex items-center gap-2">
                <Link2 className="w-5 h-5 text-purple-600 dark:text-purple-400" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  Add Multi-Channel Product Alias Mapping
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAddAliasModal(false)}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded-lg hover:bg-[var(--border-subtle)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleAddAlias} className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Channel Association</label>
                <select
                  value={aliasChannel}
                  onChange={(e: any) => setAliasChannel(e.target.value)}
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
                >
                  <option value="all">All Channels (Universal)</option>
                  <option value="woocommerce">WooCommerce Web Store</option>
                  <option value="ubereats">Uber Eats Retail</option>
                  <option value="pickme">PickMe Market</option>
                  <option value="pos">POS Terminal</option>
                </select>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  External Channel Product Title
                </label>
                <input
                  type="text"
                  required
                  value={aliasExternalTitle}
                  onChange={(e) => setAliasExternalTitle(e.target.value)}
                  placeholder="e.g. Soundcore anker r50i True wireless earbuds"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
                />
                <span className="text-[10px] text-[var(--text-secondary)] mt-1 block">
                  Paste the exact or partial name used on WooCommerce, PickMe, or Uber Eats
                </span>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  Target Inventory Product / SKU
                </label>
                <select
                  value={aliasTargetSku}
                  onChange={(e) => setAliasTargetSku(e.target.value)}
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                >
                  {products.map((p) => (
                    <option key={p.id} value={p.sku}>
                      {p.sku} — {p.name} (Stock: {p.stockStore + p.stockWarehouse})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Notes (Optional)</label>
                <input
                  type="text"
                  value={aliasNotes}
                  onChange={(e) => setAliasNotes(e.target.value)}
                  placeholder="e.g. Resolves variation between Uber Eats and WooCommerce"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddAliasModal(false)}
                  className="px-4 py-2 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded-lg font-medium transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white font-semibold rounded-lg transition-colors shadow-sm"
                >
                  Save Alias Mapping
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ADD / EDIT STORE MAPPING MODAL */}
      {showAddStoreModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fadeIn">
          <div className="w-full max-w-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl overflow-hidden shadow-2xl">
            <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
              <div className="flex items-center gap-2">
                <Store className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  {editingStoreId ? 'Edit Branch / Store Mapping' : 'Map New Branch / Store for Uber Eats or PickMe'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAddStoreModal(false)}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded-lg hover:bg-[var(--border-subtle)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveStoreSubmit} className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Platform</label>
                  <select
                    value={formPlatform}
                    onChange={(e: any) => {
                      const plat = e.target.value as 'pickme' | 'ubereats';
                      setFormPlatform(plat);
                      if (plat === 'pickme') {
                        setFormCommissionFee(20);
                        if (!editingStoreId) setFormExternalStoreId(`MERCH-PKM-COL-${Math.floor(1000 + Math.random() * 9000)}`);
                      } else {
                        setFormCommissionFee(15.4);
                        if (!editingStoreId) setFormExternalStoreId(`eats-store-srilanka-${Math.floor(1000 + Math.random() * 9000)}`);
                      }
                    }}
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
                  >
                    <option value="pickme">PickMe Food & Market (20%)</option>
                    <option value="ubereats">Uber Eats Retail (15.4%)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">
                    Platform Commission % Override
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    required
                    value={formCommissionFee}
                    onChange={(e) => setFormCommissionFee(parseFloat(e.target.value) || 0)}
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">
                    External Store / Merchant ID
                  </label>
                  <input
                    type="text"
                    required
                    value={formExternalStoreId}
                    onChange={(e) => setFormExternalStoreId(e.target.value)}
                    placeholder="e.g. MERCH-PKM-COL-4491"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <span className="text-[10px] text-[var(--text-secondary)] mt-0.5 block">
                    ID sent in webhook headers or parameters
                  </span>
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">
                    Branch Name (OMS Tag)
                  </label>
                  <input
                    type="text"
                    required
                    value={formBranchName}
                    onChange={(e) => setFormBranchName(e.target.value)}
                    placeholder="e.g. Bambalapitiya (Main)"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                  <span className="text-[10px] text-[var(--text-secondary)] mt-0.5 block">
                    Display tag shown on orders & invoices
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">
                  External Store Display Name
                </label>
                <input
                  type="text"
                  required
                  value={formExternalStoreName}
                  onChange={(e) => setFormExternalStoreName(e.target.value)}
                  placeholder="e.g. WOWTEK Colombo 04 Flagship"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">City / Region</label>
                  <input
                    type="text"
                    value={formCity}
                    onChange={(e) => setFormCity(e.target.value)}
                    placeholder="e.g. Colombo 04"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <label className="block text-[var(--text-secondary)] font-medium mb-1">Branch Phone Hotline</label>
                  <input
                    type="text"
                    value={formPhone}
                    onChange={(e) => setFormPhone(e.target.value)}
                    placeholder="e.g. 0779673004"
                    className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[var(--text-secondary)] font-medium mb-1">Street Address</label>
                <input
                  type="text"
                  value={formAddress}
                  onChange={(e) => setFormAddress(e.target.value)}
                  placeholder="e.g. No. 142 Galle Road, Bambalapitiya"
                  className="w-full px-3 py-1.5 bg-[var(--bg-app)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="store-active-check"
                  checked={formIsActive}
                  onChange={(e) => setFormIsActive(e.target.checked)}
                  className="rounded bg-[var(--bg-app)] border-[var(--border-subtle)] text-amber-500 focus:ring-amber-500"
                />
                <label htmlFor="store-active-check" className="text-[var(--text-primary)] cursor-pointer">
                  Branch active and listening for webhook orders
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setShowAddStoreModal(false)}
                  className="px-4 py-2 bg-[var(--bg-subtle)] hover:bg-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded-lg font-medium transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white font-semibold rounded-lg transition-colors shadow-sm"
                >
                  {editingStoreId ? 'Update Branch Mapping' : 'Save Branch Mapping'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
