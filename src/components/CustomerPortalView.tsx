import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  History,
  KeyRound,
  LogOut,
  MessageCircle,
  Package,
  RefreshCw,
  Search,
  ShieldAlert,
  ShoppingBag,
  UserCheck,
} from 'lucide-react';
import type {
  AdminRoleInfo,
  ClientPortalOrderSummary,
  CurrencyCode,
  CustomerOrderSummary,
  CustomerProfile,
  IpCheckStatus,
  Manager,
  Order,
  Product,
  SessionPersistenceMode,
} from '../types.ts';
import { apiFetch, resolveAssetUrl } from '../lib/api.ts';
import {
  auth,
  setAuthPersistenceMode,
  signInWithServerCustomToken,
} from '../lib/firebase.ts';
import {
  loadClientPortalOrdersFromFirestore,
  lookupClientCodeOrdersFromFirestore,
  lookupClientCodeProfileFromFirestore,
} from '../lib/firestoreSync.ts';
import {
  formatDateTime,
  formatMoney,
  ORDER_STATUS_META,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
} from '../lib/format.ts';
import {
  findLocalCustomerProfile,
  getLocalOrdersForCustomer,
  getLocalOrdersMatching,
  saveLocalCustomerOrder,
  saveLocalCustomerProfile,
} from '../lib/localCustomerStore.ts';

interface CustomerPortalViewProps {
  initialClientCode?: string | null;
  initialClientUsername?: string | null;
  externalPortalOnly?: boolean;
  clientSessionMeta?: AdminRoleInfo | null;
  clientToken?: string | null;
  sessionPersistence?: SessionPersistenceMode;
  products?: Product[];
  fallbackCurrency?: CurrencyCode;
  activeSessionOrder?: Order | null;
  onClientAuthenticated?: (
    token: string,
    meta: AdminRoleInfo,
    persistence: SessionPersistenceMode
  ) => void;
  onClientLogout?: () => Promise<void> | void;
  onStartNewOrderWithCustomer: (customer: CustomerProfile) => void;
  onOpenOrderTracking: (order: CustomerOrderSummary, openPayment?: boolean) => void;
  onReorderItems: (customer: CustomerProfile, order: CustomerOrderSummary) => void;
  onOpenCurrentSessionOrder: () => void;
  onGoToCatalog: () => void;
}

interface LookupSummary {
  orderCount: number;
  totalSpentCents: number;
  currency: CurrencyCode;
  lastOrderAt: string | null;
}

interface PortalOrderViewModel extends CustomerOrderSummary {
  itemsSummaryText?: string;
}

function ItemThumb({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed || !src) {
    return (
      <div className="w-12 h-10 rounded-lg bg-stone-100 flex items-center justify-center text-stone-400 shrink-0">
        <Package className="w-4 h-4" />
      </div>
    );
  }
  return (
    <img
      src={resolveAssetUrl(src)}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-12 h-10 object-cover rounded-lg bg-stone-100 shrink-0"
    />
  );
}

function mapPortalSummaryToOrderViewModel(
  summary: ClientPortalOrderSummary,
  fallbackCustomer?: CustomerProfile | null
): PortalOrderViewModel {
  return {
    id: summary.id,
    orderCode: summary.orderCode,
    clientCode: summary.clientCode || fallbackCustomer?.clientCode,
    billingDate: summary.billingDate,
    customerName: summary.customerName || fallbackCustomer?.customerName || 'Cliente',
    customerPhone: summary.customerPhone || fallbackCustomer?.customerPhone || '',
    ruc: summary.ruc || fallbackCustomer?.ruc,
    customerEmail: summary.customerEmail || fallbackCustomer?.customerEmail,
    shippingAddress: summary.shippingAddress || fallbackCustomer?.shippingAddress || '',
    items: Array.isArray(summary.items) ? summary.items : [],
    itemsSummaryText: summary.itemsSummary,
    totalCents: summary.totalCents,
    discountCents: summary.discountCents,
    cashReceivedCents: summary.cashReceivedCents,
    changeCents: summary.changeCents,
    currency: summary.currency,
    status: summary.status,
    paymentMethod: summary.paymentMethod,
    paymentStatus: summary.paymentStatus,
    ticketNumber: summary.ticketNumber,
    managerId: summary.managerId,
    managerCompany: summary.managerCompany,
    managerWhatsapp: summary.managerWhatsapp,
    whatsappDispatched: false,
    timeline: [
      {
        status: summary.status,
        label: ORDER_STATUS_META[summary.status]?.label || summary.status,
        timestamp: summary.updatedAt || summary.createdAt,
      },
    ],
    trackingToken: summary.trackingToken || `tok_${summary.id}`,
    trackingUrl: summary.trackingUrl || '',
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
  };
}

function getOrderPriorityRank(ord: PortalOrderViewModel): number {
  let score = 0;
  if (ord.paymentStatus === 'paid') score += 100;
  if (ord.status && ord.status !== 'pending_payment') score += 40;
  if (ord.status === 'delivered') score += 20;
  if (ord.ticketNumber) score += 15;
  return score;
}

function pickPreferredOrderViewModel(
  existing: PortalOrderViewModel | undefined,
  incoming: PortalOrderViewModel
): PortalOrderViewModel {
  if (!existing) return incoming;
  const exRank = getOrderPriorityRank(existing);
  const inRank = getOrderPriorityRank(incoming);
  const exTs = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
  const inTs = Date.parse(incoming.updatedAt || incoming.createdAt || '') || 0;
  const preferIncoming = inRank > exRank || (inRank === exRank && inTs >= exTs);
  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;
  return {
    ...secondary,
    ...primary,
    items: primary.items.length > 0 ? primary.items : secondary.items,
    itemsSummaryText: primary.itemsSummaryText || secondary.itemsSummaryText,
    ticketNumber: primary.ticketNumber || secondary.ticketNumber,
    discountCents:
      typeof primary.discountCents === 'number' ? primary.discountCents : secondary.discountCents,
    cashReceivedCents:
      typeof primary.cashReceivedCents === 'number'
        ? primary.cashReceivedCents
        : secondary.cashReceivedCents,
    changeCents:
      typeof primary.changeCents === 'number' ? primary.changeCents : secondary.changeCents,
    trackingToken: primary.trackingToken || secondary.trackingToken || `tok_${primary.id}`,
    trackingUrl: primary.trackingUrl || secondary.trackingUrl || '',
    managerWhatsapp: primary.managerWhatsapp || secondary.managerWhatsapp,
    managerCompany: primary.managerCompany || secondary.managerCompany,
  };
}

export function CustomerPortalView({
  initialClientCode,
  initialClientUsername,
  externalPortalOnly = false,
  clientSessionMeta = null,
  clientToken = null,
  sessionPersistence = 'session',
  products = [],
  fallbackCurrency = 'USD',
  activeSessionOrder,
  onClientAuthenticated,
  onClientLogout,
  onStartNewOrderWithCustomer,
  onOpenOrderTracking,
  onReorderItems,
  onOpenCurrentSessionOrder,
  onGoToCatalog,
}: CustomerPortalViewProps) {
  const isAuthenticatedClient = Boolean(
    clientSessionMeta && clientSessionMeta.role === 'cliente'
  );

  const [accessMode, setAccessMode] = useState<'credentials' | 'code'>(() =>
    initialClientCode && !initialClientUsername ? 'code' : 'credentials'
  );

  // Credentials login state
  const [usernameInput, setUsernameInput] = useState(initialClientUsername || '');
  const [pinInput, setPinInput] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [submittingCredentials, setSubmittingCredentials] = useState(false);
  const [ipStatus, setIpStatus] = useState<IpCheckStatus | null>(null);

  // Client code lookup state
  const [codeInput, setCodeInput] = useState(initialClientCode || '');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [customer, setCustomer] = useState<CustomerProfile | null>(null);
  const [orders, setOrders] = useState<PortalOrderViewModel[]>([]);
  const [summary, setSummary] = useState<LookupSummary | null>(null);

  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'delivered'>('all');
  const [orderSearch, setOrderSearch] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    if (initialClientUsername) {
      setUsernameInput(initialClientUsername);
      setAccessMode('credentials');
    }
  }, [initialClientUsername]);

  const refreshIpStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/check-ip');
      const ct = res.headers.get('content-type') || '';
      if (res.ok && ct.includes('application/json')) {
        const data = (await res.json()) as IpCheckStatus;
        setIpStatus(data);
      }
    } catch {
      // Non-fatal if endpoint offline
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticatedClient) {
      void refreshIpStatus();
    }
  }, [isAuthenticatedClient, refreshIpStatus]);

  const lookupCustomer = useCallback(async (rawCode: string) => {
    const clean = rawCode.trim().toUpperCase();
    if (!clean) {
      setErrorMsg('Ingresa tu número de cliente único (ej. CLI-7K9P2M).');
      return;
    }
    if (/^PED-[A-Z0-9-]+$/i.test(clean)) {
      setErrorMsg(
        `El código ${clean} corresponde a un número de pedido. Para ver todos tus pedidos ingresa tu número de cliente (ej. CLI-7K9P2M) o abre la pestaña "Mi Pedido".`
      );
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    try {
      let resolvedCustomer: CustomerProfile | null = null;
      const merged = new Map<string, PortalOrderViewModel>();
      const upsertOrder = (ord: PortalOrderViewModel) => {
        if (!ord?.id) return;
        merged.set(ord.id, pickPreferredOrderViewModel(merged.get(ord.id), ord));
      };

      // 1. Primary Vercel-compatible serverless lookup (?action=lookup-orders)
      try {
        const res = await apiFetch(
          `/api/clients?action=lookup-orders&code=${encodeURIComponent(clean)}`
        );
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('application/json')) {
          const data = (await res.json()) as {
            customer?: CustomerProfile;
            orders?: ClientPortalOrderSummary[];
          };
          if (data.customer) {
            resolvedCustomer = data.customer;
          }
          for (const ord of data.orders || []) {
            if (ord?.id) {
              upsertOrder(mapPortalSummaryToOrderViewModel(ord, resolvedCustomer));
            }
          }
        }
      } catch {
        // Continue to fallback endpoints
      }

      // 2. Local Express fallback (/api/customers/:code)
      if (!resolvedCustomer || merged.size === 0) {
        try {
          const res = await apiFetch(`/api/customers/${encodeURIComponent(clean)}`);
          const ct = res.headers.get('content-type') || '';
          if (res.ok && ct.includes('application/json')) {
            const data = (await res.json()) as {
              customer?: CustomerProfile;
              orders?: CustomerOrderSummary[];
            };
            if (!resolvedCustomer && data.customer) {
              resolvedCustomer = data.customer;
            }
            for (const ord of data.orders || []) {
              if (ord?.id) {
                upsertOrder(ord);
              }
            }
          }
        } catch {
          // Continue to Firestore Web SDK lookup
        }
      }

      // 3. Direct Firestore Web SDK fallback/enrichment (clientCodeProfiles + clientCodeOrders)
      const [fsProfile, fsOrders] = await Promise.all([
        lookupClientCodeProfileFromFirestore(clean).catch(() => null),
        lookupClientCodeOrdersFromFirestore(clean).catch(() => [] as ClientPortalOrderSummary[]),
      ]);
      if (!resolvedCustomer && fsProfile) {
        resolvedCustomer = fsProfile;
      }
      for (const item of fsOrders) {
        if (item?.id) {
          upsertOrder(mapPortalSummaryToOrderViewModel(item, resolvedCustomer));
        }
      }

      // 4. Local device fallback, merged safely so stale local data never downgrades paid cloud state
      const localCustomer = findLocalCustomerProfile(clean);
      if (!resolvedCustomer && localCustomer) {
        resolvedCustomer = localCustomer;
      }
      for (const localOrd of getLocalOrdersForCustomer(clean)) {
        upsertOrder(localOrd);
      }

      if (!resolvedCustomer && merged.size > 0) {
        const latest = Array.from(merged.values()).sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt)
        )[0];
        resolvedCustomer = {
          clientCode: clean,
          customerName: latest.customerName || 'Cliente',
          customerPhone: latest.customerPhone || '',
          ruc: latest.ruc || '',
          shippingAddress: latest.shippingAddress,
          customerEmail: latest.customerEmail,
          createdAt: latest.createdAt,
          updatedAt: latest.updatedAt,
        };
      }

      if (!resolvedCustomer) {
        setCustomer(null);
        setOrders([]);
        setSummary(null);
        setErrorMsg('No encontramos un cliente registrado con ese número único.');
        return;
      }

      const sortedOrders = Array.from(merged.values()).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt)
      );
      saveLocalCustomerProfile(resolvedCustomer);
      for (const ord of sortedOrders) {
        saveLocalCustomerOrder(ord, ord.trackingToken || `tok_${ord.id}`);
      }

      const totalSpentCents = sortedOrders
        .filter((o) => o.status !== 'cancelled')
        .reduce((acc, o) => acc + o.totalCents, 0);

      setCustomer(resolvedCustomer);
      setOrders(sortedOrders);
      setSummary({
        orderCount: sortedOrders.length,
        totalSpentCents,
        currency: sortedOrders[0]?.currency || fallbackCurrency,
        lastOrderAt: sortedOrders[0]?.createdAt || null,
      });
      setCodeInput(resolvedCustomer.clientCode || clean);
    } catch {
      setCustomer(null);
      setOrders([]);
      setSummary(null);
      setErrorMsg('No pudimos encontrar pedidos para ese número de cliente en este dispositivo.');
    } finally {
      setLoading(false);
    }
  }, [fallbackCurrency]);

  const loadAuthenticatedClientOrders = useCallback(
    async (meta: AdminRoleInfo, tokenOverride?: string | null) => {
      setLoading(true);
      setErrorMsg(null);

      const fallbackProfile: CustomerProfile = {
        clientCode: meta.clientCode || '',
        customerName: meta.staffName || 'Cliente',
        customerPhone: meta.customerPhone || '',
        ruc: meta.ruc || '',
        customerEmail:
          meta.email && meta.email.includes('@') && !meta.email.startsWith('@')
            ? meta.email
            : undefined,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      let resolvedProfile: CustomerProfile = fallbackProfile;
      const merged = new Map<string, PortalOrderViewModel>();

      const mergeOrder = (incoming: PortalOrderViewModel) => {
        if (!incoming?.id) return;
        merged.set(incoming.id, pickPreferredOrderViewModel(merged.get(incoming.id), incoming));
      };

      try {
        const effectiveToken =
          tokenOverride ||
          clientToken ||
          (auth.currentUser ? await auth.currentUser.getIdToken().catch(() => null) : null);

        if (effectiveToken) {
          try {
            const res = await apiFetch('/api/clients?action=my-orders', {
              headers: { Authorization: `Bearer ${effectiveToken}` },
            });
            const ct = res.headers.get('content-type') || '';
            if (res.ok && ct.includes('application/json')) {
              const payload = (await res.json()) as { orders?: ClientPortalOrderSummary[] };
              if (Array.isArray(payload.orders)) {
                for (const item of payload.orders) {
                  if (item?.id) {
                    mergeOrder(mapPortalSummaryToOrderViewModel(item, resolvedProfile));
                  }
                }
              }
            }
          } catch {
            // Non-fatal fallback to Firestore / clientCode lookup
          }
        }

        const fsOrders = await loadClientPortalOrdersFromFirestore({
          credHash: meta.credHash,
          clientCode: meta.clientCode,
          email:
            auth.currentUser?.email ||
            (meta.email && meta.email.includes('@') && !meta.email.startsWith('@')
              ? meta.email
              : undefined),
          userUid: auth.currentUser?.uid,
          products,
          fallbackCurrency,
        }).catch(() => [] as ClientPortalOrderSummary[]);

        for (const item of fsOrders) {
          if (item?.id) {
            mergeOrder(mapPortalSummaryToOrderViewModel(item, resolvedProfile));
          }
        }

        if (meta.clientCode) {
          const cleanCode = meta.clientCode.trim().toUpperCase();
          try {
            const codeRes = await apiFetch(
              `/api/clients?action=lookup-orders&code=${encodeURIComponent(cleanCode)}`
            );
            const codeCt = codeRes.headers.get('content-type') || '';
            if (codeRes.ok && codeCt.includes('application/json')) {
              const codeData = (await codeRes.json()) as {
                customer?: CustomerProfile;
                orders?: ClientPortalOrderSummary[];
              };
              if (codeData.customer) {
                resolvedProfile = codeData.customer;
                saveLocalCustomerProfile(codeData.customer);
              }
              for (const ord of codeData.orders || []) {
                if (!ord?.id) continue;
                mergeOrder(mapPortalSummaryToOrderViewModel(ord, resolvedProfile));
              }
            } else {
              const expressRes = await apiFetch(`/api/customers/${encodeURIComponent(cleanCode)}`);
              const expressCt = expressRes.headers.get('content-type') || '';
              if (expressRes.ok && expressCt.includes('application/json')) {
                const expressData = (await expressRes.json()) as {
                  customer?: CustomerProfile;
                  orders?: CustomerOrderSummary[];
                };
                if (expressData.customer) {
                  resolvedProfile = expressData.customer;
                  saveLocalCustomerProfile(expressData.customer);
                }
                for (const ord of expressData.orders || []) {
                  if (ord?.id) mergeOrder(ord);
                }
              }
            }
          } catch {
            // Local/Firestore fallback handled below
          }

          const localProf = findLocalCustomerProfile(cleanCode);
          if (localProf && resolvedProfile === fallbackProfile) {
            resolvedProfile = localProf;
          }
          for (const ord of getLocalOrdersForCustomer(cleanCode)) {
            mergeOrder(ord);
          }
        }

        const localMatches = getLocalOrdersMatching({
          clientCode: resolvedProfile.clientCode || meta.clientCode,
          customerPhone: resolvedProfile.customerPhone || meta.customerPhone,
          ruc: resolvedProfile.ruc || meta.ruc,
          customerEmail:
            resolvedProfile.customerEmail ||
            (meta.email && meta.email.includes('@') && !meta.email.startsWith('@')
              ? meta.email
              : undefined),
        });
        for (const ord of localMatches) {
          mergeOrder(ord);
        }

        const sortedOrders = Array.from(merged.values()).sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt)
        );
        for (const ord of sortedOrders) {
          saveLocalCustomerOrder(ord, ord.trackingToken || `tok_${ord.id}`);
        }
        const totalSpentCents = sortedOrders
          .filter((o) => o.status !== 'cancelled')
          .reduce((acc, o) => acc + o.totalCents, 0);

        setCustomer(resolvedProfile);
        setOrders(sortedOrders);
        setSummary({
          orderCount: sortedOrders.length,
          totalSpentCents,
          currency: sortedOrders[0]?.currency || fallbackCurrency,
          lastOrderAt: sortedOrders[0]?.createdAt || null,
        });
      } finally {
        setLoading(false);
      }
    },
    [clientToken, products, fallbackCurrency]
  );

  useEffect(() => {
    if (isAuthenticatedClient && clientSessionMeta) {
      void loadAuthenticatedClientOrders(clientSessionMeta, clientToken);
      return;
    }
    if (initialClientCode && !initialClientUsername) {
      setCodeInput(initialClientCode);
      setAccessMode('code');
      void lookupCustomer(initialClientCode);
      return;
    }
    if (!initialClientUsername && !customer && !codeInput && activeSessionOrder?.clientCode) {
      setCodeInput(activeSessionOrder.clientCode);
      setAccessMode('code');
      void lookupCustomer(activeSessionOrder.clientCode);
    }
  }, [
    isAuthenticatedClient,
    clientSessionMeta,
    clientToken,
    initialClientCode,
    initialClientUsername,
    activeSessionOrder?.clientCode,
    customer,
    codeInput,
    loadAuthenticatedClientOrders,
    lookupCustomer,
  ]);

  async function handleCredentialsLogin(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);

    if (ipStatus?.bloqueado) {
      setErrorMsg(
        `Tu IP (${ipStatus.ip}) está bloqueada durante ${ipStatus.minutosRestantes} min tras 3 intentos fallidos.`
      );
      return;
    }

    const cleanUsername = usernameInput.trim().replace(/^@+/, '').toLowerCase();
    if (!cleanUsername || !pinInput.trim()) {
      setErrorMsg('Ingresa tu usuario y contraseña para acceder.');
      return;
    }

    setSubmittingCredentials(true);
    try {
      const res = await apiFetch('/api/auth-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'cliente',
          username: cleanUsername,
          pin: pinInput,
        }),
      });

      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) {
        setErrorMsg('No se pudo validar tu acceso de cliente en este momento.');
        return;
      }

      const data = (await res.json()) as {
        ok?: boolean;
        token?: string;
        role?: 'super_admin' | 'manager' | 'cliente' | 'personal';
        email?: string;
        nombre?: string;
        empresa?: string;
        clientCode?: string | null;
        customerPhone?: string | null;
        ruc?: string | null;
        credHash?: string | null;
        manager?: Manager | null;
        firebaseCustomToken?: string | null;
        ipStatus?: IpCheckStatus;
        ip?: string;
        ipDocId?: string;
        intentos?: number;
        maxIntentos?: number;
        bloqueado?: boolean;
        bloqueadoHasta?: string | null;
        minutosRestantes?: number;
        error?: string;
      };

      if (data.ipStatus) {
        setIpStatus(data.ipStatus);
      } else if (typeof data.intentos === 'number') {
        setIpStatus((prev) => ({
          ip: data.ip || prev?.ip || '—',
          ipDocId: data.ipDocId || prev?.ipDocId,
          intentos: data.intentos ?? 0,
          maxIntentos: data.maxIntentos ?? 3,
          bloqueado: Boolean(data.bloqueado),
          bloqueadoHasta: data.bloqueadoHasta ?? null,
          minutosRestantes: data.minutosRestantes ?? 0,
        }));
      }

      if (!res.ok || !data.token) {
        setErrorMsg(data.error || 'Usuario o contraseña incorrectos.');
        return;
      }

      try {
        window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
      } catch {
        // Ignore storage errors
      }
      await setAuthPersistenceMode('session').catch(() => {});
      if (data.firebaseCustomToken) {
        await signInWithServerCustomToken(data.firebaseCustomToken).catch(() => false);
      }

      const meta: AdminRoleInfo = {
        role: 'cliente',
        email: data.email || `@${cleanUsername}`,
        manager: data.manager || null,
        managerId: data.manager?.id,
        staffName: data.nombre || cleanUsername,
        staffEmpresa: data.empresa || data.manager?.companyName,
        clientCode: data.clientCode || undefined,
        customerPhone: data.customerPhone || undefined,
        ruc: data.ruc || undefined,
        credHash: data.credHash || undefined,
      };

      setPinInput('');
      onClientAuthenticated?.(data.token, meta, sessionPersistence);
      await loadAuthenticatedClientOrders(meta, data.token);
    } catch {
      setErrorMsg('No se pudo conectar para validar tus credenciales.');
    } finally {
      setSubmittingCredentials(false);
    }
  }

  function handleCodeSubmit(e: React.FormEvent) {
    e.preventDefault();
    void lookupCustomer(codeInput);
  }

  function handleCopyClientCode() {
    if (!customer?.clientCode) return;
    void navigator.clipboard.writeText(customer.clientCode);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  }

  async function handleLogoutClick() {
    setCustomer(null);
    setOrders([]);
    setSummary(null);
    setErrorMsg(null);
    setPinInput('');
    await onClientLogout?.();
  }

  const filteredOrders = useMemo(() => {
    return orders.filter((order) => {
      if (!order?.id) return false;
      if (
        statusFilter === 'active' &&
        (order.status === 'delivered' || order.status === 'cancelled')
      ) {
        return false;
      }
      if (statusFilter === 'delivered' && order.status !== 'delivered') {
        return false;
      }
      const q = orderSearch.trim().toLowerCase();
      if (!q) return true;
      return (
        order.orderCode.toLowerCase().includes(q) ||
        (order.ticketNumber && order.ticketNumber.toLowerCase().includes(q)) ||
        (order.managerCompany && order.managerCompany.toLowerCase().includes(q)) ||
        (order.itemsSummaryText && order.itemsSummaryText.toLowerCase().includes(q)) ||
        order.items.some((it) => it.name.toLowerCase().includes(q))
      );
    });
  }, [orders, statusFilter, orderSearch]);

  const isIpBlocked = Boolean(ipStatus?.bloqueado);
  const clientCompanyLabel =
    clientSessionMeta?.staffEmpresa || clientSessionMeta?.manager?.companyName || null;
  const fallbackManagerWhatsapp = clientSessionMeta?.manager?.whatsappNumber || '';

  return (
    <section className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-10 pb-24 md:pb-12 space-y-6">
      {/* Login / Search Card when not authenticated */}
      {!isAuthenticatedClient && (
        <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-8 space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <p className="text-xs text-stone-500">
                {externalPortalOnly
                  ? 'Panel exclusivo de clientes · Acceso y seguimiento de pedidos'
                  : 'Portal de Clientes · Acceso y seguimiento de pedidos'}
              </p>
              <h1 className="text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight mt-0.5 [text-wrap:balance]">
                {accessMode === 'credentials'
                  ? 'Ingresa con tu usuario y contraseña'
                  : 'Consulta tus pedidos anteriores'}
              </h1>
              <p className="text-sm text-stone-600 mt-1 max-w-2xl">
                {accessMode === 'credentials' ? (
                  <>
                    Usa el <strong className="font-semibold text-stone-900">usuario y clave</strong>{' '}
                    que te compartió tu comercio para ver el estado de tus compras y volver a pedir.
                  </>
                ) : (
                  <>
                    Ingresa el{' '}
                    <strong className="font-semibold text-stone-900">
                      número de cliente único
                    </strong>{' '}
                    que se asignó al registrar tus datos de facturación para revisar tus compras y
                    comprobantes.
                  </>
                )}
              </p>
            </div>

            {activeSessionOrder && (
              <button
                type="button"
                onClick={onOpenCurrentSessionOrder}
                className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0 self-start md:self-auto"
              >
                <Package className="w-4 h-4" />
                <span>Pedido activo · {activeSessionOrder.orderCode}</span>
              </button>
            )}
          </div>

          {/* Access Mode Switcher */}
          <div
            role="tablist"
            aria-label="Modo de acceso al Portal de Clientes"
            className="inline-grid grid-cols-2 gap-1 p-1 bg-stone-100 rounded-xl w-full sm:w-auto"
          >
            <button
              type="button"
              role="tab"
              aria-selected={accessMode === 'credentials'}
              onClick={() => {
                setAccessMode('credentials');
                setErrorMsg(null);
              }}
              className={`min-h-[42px] px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                accessMode === 'credentials'
                  ? 'bg-emerald-900 text-white shadow-xs'
                  : 'text-stone-700 hover:bg-white/80 hover:text-stone-900'
              }`}
            >
              Usuario y Contraseña
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={accessMode === 'code'}
              onClick={() => {
                setAccessMode('code');
                setErrorMsg(null);
              }}
              className={`min-h-[42px] px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                accessMode === 'code'
                  ? 'bg-emerald-900 text-white shadow-xs'
                  : 'text-stone-700 hover:bg-white/80 hover:text-stone-900'
              }`}
            >
              N° de cliente (CLI)
            </button>
          </div>

          {accessMode === 'credentials' ? (
            <form onSubmit={handleCredentialsLogin} className="space-y-4">
              {isIpBlocked && (
                <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-xs text-rose-900 flex items-start gap-2.5">
                  <ShieldAlert className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <span>
                    Acceso temporalmente bloqueado por seguridad tras 3 intentos fallidos (espera{' '}
                    {ipStatus?.minutosRestantes ?? 15} min o solicita desbloqueo al administrador).
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                <div className="sm:col-span-5">
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Usuario de cliente
                  </label>
                  <div className="relative">
                    <UserCheck className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      required
                      autoComplete="username"
                      disabled={isIpBlocked}
                      value={usernameInput}
                      onChange={(e) => setUsernameInput(e.target.value)}
                      placeholder="ej. maria.cli"
                      className="w-full min-h-[48px] pl-10 pr-4 py-3 text-base sm:text-sm font-mono-num bg-stone-50 border border-stone-200 rounded-xl text-stone-900 placeholder:text-stone-400 focus:outline-none focus:border-emerald-800 disabled:opacity-60"
                    />
                  </div>
                </div>

                <div className="sm:col-span-4">
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Contraseña / PIN
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type={showPin ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      disabled={isIpBlocked}
                      value={pinInput}
                      onChange={(e) => setPinInput(e.target.value)}
                      placeholder="••••••"
                      className="w-full min-h-[48px] pl-10 pr-11 py-3 text-base sm:text-sm font-mono-num bg-stone-50 border border-stone-200 rounded-xl text-stone-900 placeholder:text-stone-400 focus:outline-none focus:border-emerald-800 disabled:opacity-60"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPin((prev) => !prev)}
                      aria-label={showPin ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
                    >
                      {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div className="sm:col-span-3">
                  <button
                    type="submit"
                    disabled={submittingCredentials || isIpBlocked}
                    className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-60 transition-colors whitespace-nowrap"
                  >
                    <UserCheck className="w-4 h-4" />
                    <span>{submittingCredentials ? 'Ingresando...' : 'Ingresar'}</span>
                  </button>
                </div>
              </div>

              {ipStatus && !isIpBlocked && ipStatus.intentos > 0 && (
                <p className="text-[11px] text-stone-500 font-mono-num">
                  Intentos fallidos recientes: {ipStatus.intentos} de {ipStatus.maxIntentos}
                </p>
              )}
            </form>
          ) : (
            <form onSubmit={handleCodeSubmit} className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <UserCheck className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                  placeholder="Ingresa tu N° de cliente (ej. CLI-7K9P2M)"
                  aria-label="Número de cliente único"
                  maxLength={20}
                  className="w-full min-h-[48px] pl-10 pr-4 py-3 text-base sm:text-sm font-mono-num uppercase bg-stone-50 border border-stone-200 rounded-xl text-stone-900 placeholder:text-stone-400 placeholder:normal-case focus:outline-none focus:border-emerald-800"
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                className="min-h-[48px] inline-flex items-center justify-center gap-2 px-6 py-3 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
              >
                <Search className="w-4 h-4" />
                <span>{loading ? 'Buscando...' : 'Ver mis pedidos'}</span>
              </button>
            </form>
          )}

          {errorMsg && (
            <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-xs font-medium text-rose-800">
              {errorMsg}
            </div>
          )}
        </div>
      )}

      {/* Empty / First-time Helper State */}
      {!customer && !loading && !isAuthenticatedClient && (
        <div className="bg-white border border-stone-200 rounded-2xl p-8 sm:p-10 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-stone-100 text-stone-600 flex items-center justify-center mx-auto">
            <History className="w-6 h-6" />
          </div>
          <div className="max-w-md mx-auto space-y-1.5">
            <h2 className="text-lg font-semibold text-stone-900">
              ¿Aún no tienes tu usuario o número de cliente?
            </h2>
            <p className="text-sm text-stone-600 leading-relaxed">
              Solicita tu usuario y contraseña a tu gerente o elige un producto en el catálogo para
              recibir automáticamente tu código único (<span className="font-mono-num font-semibold text-stone-900">CLI-XXXXXX</span>).
            </p>
          </div>
          <button
            type="button"
            onClick={onGoToCatalog}
            className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
          >
            <ShoppingBag className="w-4 h-4" />
            <span>Ir al catálogo</span>
          </button>
        </div>
      )}

      {isAuthenticatedClient && loading && !customer && (
        <div className="bg-white border border-stone-200 rounded-2xl p-10 text-center text-sm text-stone-500">
          Cargando tu historial de pedidos...
        </div>
      )}

      {/* Loaded Customer Profile & Order History */}
      {customer && summary && (
        <div className="space-y-6">
          {/* Customer Identity & 3-Column KPI Strip */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-5">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-5 border-b border-stone-200">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                  {isAuthenticatedClient && clientSessionMeta?.email && (
                    <>
                      <span>Acceso cliente:</span>
                      <span className="font-mono-num font-semibold text-emerald-900">
                        {clientSessionMeta.email}
                      </span>
                    </>
                  )}
                  {customer.clientCode && (
                    <>
                      {isAuthenticatedClient && clientSessionMeta?.email && (
                        <span aria-hidden="true">·</span>
                      )}
                      <span>N° de Cliente Único:</span>
                      <span className="font-mono-num font-semibold text-emerald-900">
                        {customer.clientCode}
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyClientCode}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-stone-700 bg-stone-100 rounded-lg hover:bg-stone-200 transition-colors"
                      >
                        {copiedCode ? (
                          <Check className="w-3 h-3 text-emerald-700" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        {copiedCode ? 'Copiado' : 'Copiar'}
                      </button>
                    </>
                  )}
                  {clientCompanyLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-stone-700 font-medium">{clientCompanyLabel}</span>
                    </>
                  )}
                </div>

                <h2 className="text-xl font-semibold text-stone-900">{customer.customerName}</h2>

                {(customer.ruc || customer.customerPhone || customer.shippingAddress) && (
                  <p className="text-xs text-stone-600 font-mono-num">
                    {customer.ruc ? `RUC / Cédula: ${customer.ruc}` : ''}
                    {customer.ruc && customer.customerPhone ? ' · ' : ''}
                    {customer.customerPhone ? `WhatsApp: ${customer.customerPhone}` : ''}
                    {customer.shippingAddress ? ` · ${customer.shippingAddress}` : ''}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    if (isAuthenticatedClient && clientSessionMeta) {
                      void loadAuthenticatedClientOrders(clientSessionMeta, clientToken);
                    } else if (customer.clientCode) {
                      void lookupCustomer(customer.clientCode);
                    }
                  }}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-stone-700 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  Actualizar
                </button>
                <button
                  type="button"
                  onClick={() => onStartNewOrderWithCustomer(customer)}
                  className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap"
                >
                  <ShoppingBag className="w-4 h-4" />
                  Nuevo pedido con mis datos
                </button>
                {isAuthenticatedClient && onClientLogout && (
                  <button
                    type="button"
                    onClick={() => void handleLogoutClick()}
                    className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-stone-600 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 transition-colors whitespace-nowrap"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Cerrar sesión
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-stone-50 border border-stone-200/80 rounded-xl p-4">
                <p className="text-xs text-stone-500">Pedidos realizados</p>
                <p className="text-2xl font-semibold text-stone-900 font-mono-num mt-1">
                  {summary.orderCount}
                </p>
              </div>
              <div className="bg-stone-50 border border-stone-200/80 rounded-xl p-4">
                <p className="text-xs text-stone-500">Total acumulado</p>
                <p className="text-2xl font-semibold text-emerald-900 font-mono-num mt-1">
                  {formatMoney(summary.totalSpentCents, summary.currency)}
                </p>
              </div>
              <div className="bg-stone-50 border border-stone-200/80 rounded-xl p-4">
                <p className="text-xs text-stone-500">Última actividad</p>
                <p className="text-sm font-semibold text-stone-900 font-mono-num mt-2">
                  {summary.lastOrderAt
                    ? formatDateTime(summary.lastOrderAt)
                    : 'Sin pedidos confirmados aún'}
                </p>
              </div>
            </div>
          </div>

          {/* Orders List Filter & History */}
          <div className="bg-white border border-stone-200 rounded-2xl overflow-hidden">
            <div className="p-5 sm:px-6 border-b border-stone-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-stone-900">
                  Historial de pedidos ({filteredOrders.length})
                </h3>
                <p className="text-xs text-stone-500 mt-0.5">
                  Revisa detalles, abre el seguimiento en tiempo real o repite cualquier compra
                  anterior.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                <div className="flex items-center gap-1 p-1 bg-stone-100 rounded-xl">
                  {(
                    [
                      ['all', 'Todos'],
                      ['active', 'En curso'],
                      ['delivered', 'Entregados'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setStatusFilter(key)}
                      className={`min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                        statusFilter === key
                          ? 'bg-white text-stone-900 shadow-xs'
                          : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="relative sm:w-56">
                  <Search className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                    placeholder="Buscar código o producto..."
                    aria-label="Buscar pedido en historial"
                    className="w-full min-h-[42px] pl-8 pr-3 py-2 text-base sm:text-xs bg-stone-50 border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                  />
                </div>
              </div>
            </div>

            {filteredOrders.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <p className="text-sm font-medium text-stone-900">
                  {orders.length === 0
                    ? 'Tus datos ya están registrados, pero aún no confirmaste tu primer pedido.'
                    : 'No hay pedidos que coincidan con este filtro.'}
                </p>
                <p className="text-xs text-stone-500 max-w-md mx-auto">
                  {orders.length === 0
                    ? 'Selecciona productos en el catálogo usando tus datos cargados para registrar tu primer pedido.'
                    : 'Prueba cambiando la pestaña de estado o borrando el texto de búsqueda.'}
                </p>
                {orders.length === 0 && (
                  <button
                    type="button"
                    onClick={() => onStartNewOrderWithCustomer(customer)}
                    className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
                  >
                    <ShoppingBag className="w-4 h-4" />
                    Explorar catálogo y comprar
                  </button>
                )}
              </div>
            ) : (
              <div className="divide-y divide-stone-200">
                {filteredOrders.map((order) => {
                  const statusMeta =
                    ORDER_STATUS_META[order.status] || ORDER_STATUS_META.pending_payment;
                  const canPayOnline =
                    Boolean(order.trackingToken) &&
                    order.paymentStatus === 'unpaid' &&
                    order.paymentMethod === 'stripe_card' &&
                    order.status !== 'cancelled';

                  const cleanManagerDigits = (
                    order.managerWhatsapp ||
                    fallbackManagerWhatsapp ||
                    ''
                  ).replace(/[^\d]/g, '');
                  const quickWaHref = cleanManagerDigits
                    ? `https://wa.me/${cleanManagerDigits}?text=${encodeURIComponent(
                        `Hola, soy ${customer.customerName}${
                          customer.clientCode ? ` (Cliente ${customer.clientCode})` : ''
                        }. Consulto por mi pedido ${order.orderCode}.`
                      )}`
                    : null;

                  return (
                    <article key={order.id} className="p-5 sm:p-6 space-y-4">
                      {/* Order Header */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                            <span className="font-mono-num font-semibold text-stone-900 text-sm">
                              {order.orderCode}
                            </span>
                            {order.ticketNumber && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-num font-semibold text-emerald-900">
                                  Ticket {order.ticketNumber}
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="font-mono-num">
                              {formatDateTime(order.billingDate || order.createdAt)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className={`font-semibold ${statusMeta.textClass}`}>
                              {statusMeta.label}
                            </span>
                          </div>
                          <p className="text-xs text-stone-500 mt-1">
                            {PAYMENT_METHOD_LABELS[order.paymentMethod]} · Pago:{' '}
                            <span className="font-medium text-stone-800">
                              {PAYMENT_STATUS_LABELS[order.paymentStatus]}
                            </span>
                            {order.discountCents && order.discountCents > 0 ? (
                              <span className="font-mono-num">
                                {' '}
                                · Desc. {formatMoney(order.discountCents, order.currency)}
                              </span>
                            ) : null}
                            {order.managerCompany ? ` · Atendido por ${order.managerCompany}` : ''}
                          </p>
                        </div>

                        <div className="text-left sm:text-right shrink-0">
                          <p className="text-xs text-stone-500">Total</p>
                          <p className="text-lg font-semibold text-stone-900 font-mono-num">
                            {formatMoney(order.totalCents, order.currency)}
                          </p>
                        </div>
                      </div>

                      {/* Order Items or Summary Fallback */}
                      {order.items.length > 0 ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {order.items.map((item) => (
                            <div
                              key={`${order.id}-${item.productId}`}
                              className="flex items-center justify-between gap-3 p-2.5 bg-stone-50 border border-stone-200/80 rounded-xl"
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <ItemThumb src={item.imageUrl} alt={item.name} />
                                <div className="min-w-0">
                                  <p className="text-xs font-semibold text-stone-900 truncate">
                                    {item.name}
                                  </p>
                                  <p className="text-[11px] text-stone-500 font-mono-num">
                                    {item.quantity} ×{' '}
                                    {formatMoney(item.unitPriceCents, order.currency)}
                                  </p>
                                </div>
                              </div>
                              <span className="text-xs font-semibold text-stone-900 font-mono-num shrink-0">
                                {formatMoney(item.lineTotalCents, order.currency)}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        order.itemsSummaryText && (
                          <div className="p-3 bg-stone-50 border border-stone-200/80 rounded-xl text-xs text-stone-700">
                            {order.itemsSummaryText}
                          </div>
                        )
                      )}

                      {/* Order Actions */}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {order.trackingToken && (
                          <button
                            type="button"
                            onClick={() => onOpenOrderTracking(order, false)}
                            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-stone-900 rounded-xl hover:bg-stone-800 transition-colors whitespace-nowrap"
                          >
                            <span>Ver seguimiento</span>
                            <ArrowRight className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {order.items.length > 0 && (
                          <button
                            type="button"
                            onClick={() => onReorderItems(customer, order)}
                            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors whitespace-nowrap"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Volver a pedir</span>
                          </button>
                        )}

                        {canPayOnline && (
                          <button
                            type="button"
                            onClick={() => onOpenOrderTracking(order, true)}
                            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap"
                          >
                            <CreditCard className="w-3.5 h-3.5" />
                            <span>Completar pago</span>
                          </button>
                        )}

                        {quickWaHref && (
                          <a
                            href={quickWaHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-stone-700 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 transition-colors whitespace-nowrap"
                          >
                            <MessageCircle className="w-3.5 h-3.5 text-emerald-800" />
                            <span>Consultar WhatsApp</span>
                          </a>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
