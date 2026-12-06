import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut, type User } from 'firebase/auth';
import {
  Bell,
  Check,
  Copy,
  ExternalLink,
  History,
  LayoutGrid,
  MessageCircle,
  Send,
  Shield,
  ShoppingBag,
  User as UserIcon,
  X,
} from 'lucide-react';
import type {
  AdminRoleInfo,
  BillingProfile,
  CustomerOrderSummary,
  CustomerProfile,
  IntegrationsStatus,
  Manager,
  Order,
  Product,
  PublicManagerProfile,
  RealtimeNotification,
  SessionPersistenceMode,
  StoreConfig,
  WhatsAppMessageLog,
} from './types.ts';
import { apiFetch, getWebSocketUrl, resolveAssetUrl } from './lib/api.ts';
import { auth, setAuthPersistenceMode } from './lib/firebase.ts';
import { formatMoney } from './lib/format.ts';
import {
  loadPublicCatalogFromFirestore,
  lookupOrderTrackingFromFirestore,
  resolveFirestoreRoleForUser,
  subscribeToFirestoreOrders,
} from './lib/firestoreSync.ts';
import {
  playOrderNotificationSound,
  registerServiceWorker,
  showLocalBrowserNotification,
} from './lib/realtime.ts';
import { CatalogView } from './components/CatalogView.tsx';
import { BillingSetupModal } from './components/BillingSetupModal.tsx';
import { CartCheckoutDrawer, type CartEntry } from './components/CartCheckoutDrawer.tsx';
import { PaymentModal } from './components/PaymentModal.tsx';
import { OrderTrackingView } from './components/OrderTrackingView.tsx';
import { AdminDashboardView } from './components/AdminDashboardView.tsx';
import { ProfilePreferencesView } from './components/ProfilePreferencesView.tsx';
import { CustomerPortalView } from './components/CustomerPortalView.tsx';

type AppView = 'catalog' | 'customer' | 'tracking' | 'profile' | 'admin';

const DEFAULT_CONFIG: StoreConfig = {
  storeName: 'Venta Libre Catalogo',
  whatsappNumber: '+595975635770',
  currency: 'USD',
  welcomeMessage:
    'Hola, te compartimos nuestro catálogo actualizado. Selecciona tus productos y confirma tu pedido al instante.',
  updatedAt: new Date().toISOString(),
};

const DEFAULT_FALLBACK_PRODUCTS: Product[] = [
  {
    id: 'prod-espresso-ceramica',
    name: 'Set Pour-Over Cerámica Negra',
    description:
      'Dripper artesanal de gres mate y taza espresso torneada a mano con base de travertino natural.',
    category: 'Mesa y Café',
    priceCents: 6800,
    currency: 'USD',
    imageUrl: '/src/assets/images/product_espresso_set_1795709295047.jpg',
    stock: 18,
    active: true,
    sku: 'MRC-CAF-01',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'prod-tote-piel-conac',
    name: 'Bolso Tote Piel Coñac',
    description:
      'Cuero vacuno de grano completo curtido al vegetal, costuras reforzadas y herrajes en latón cepillado.',
    category: 'Marroquinería',
    priceCents: 18500,
    currency: 'USD',
    imageUrl: '/src/assets/images/product_leather_tote_1795709295600.jpg',
    stock: 9,
    active: true,
    sku: 'MRC-MAR-02',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'prod-altavoz-acustico',
    name: 'Altavoz Acústico Inalámbrico',
    description:
      'Tejido acústico gris carbón, dial rotativo en aluminio mecanizado y batería de 24 horas.',
    category: 'Audio y Objeto',
    priceCents: 24900,
    currency: 'USD',
    imageUrl: '/src/assets/images/product_acoustic_speaker_1795709296335.jpg',
    stock: 12,
    active: true,
    sku: 'MRC-AUD-03',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'prod-serum-botanico',
    name: 'Sérum Facial Botánico Ámbar',
    description:
      'Aceite prensado en frío de rosa mosqueta y espino amarillo en frasco gotero de vidrio ámbar 30 ml.',
    category: 'Cuidado Personal',
    priceCents: 5400,
    currency: 'USD',
    imageUrl: '/src/assets/images/product_botanical_serum_1795709296491.jpg',
    stock: 25,
    active: true,
    sku: 'MRC-BOT-04',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'prod-manta-lino-belga',
    name: 'Manta Lino Belga Avena',
    description:
      'Tejido lavado a la piedra 100 % lino europeo de alto gramaje con flecos naturales.',
    category: 'Textil Hogar',
    priceCents: 11200,
    currency: 'USD',
    imageUrl: '/src/assets/images/product_linen_throw_1795709297255.jpg',
    stock: 14,
    active: true,
    sku: 'MRC-TEX-05',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

interface ToastAlert {
  id: string;
  title: string;
  body: string;
  actionLabel?: string;
  onAction?: () => void;
}

function readStoredClientSessionMeta(): AdminRoleInfo | null {
  try {
    if (window.sessionStorage.getItem('vidalibre_tab_session_ok') !== '1') {
      return null;
    }
    const raw = window.sessionStorage.getItem('vidalibre_staff_session_meta');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AdminRoleInfo;
    if (parsed && parsed.role === 'cliente') {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export default function App() {
  const [clientPortalOnlyMode] = useState<boolean>(() => {
    const params = new URLSearchParams(window.location.search);
    const vista = params.get('vista');
    const modo = params.get('modo');
    const solo = params.get('solo');
    const u = params.get('u');
    const cliente = params.get('cliente');
    return (
      modo === 'cliente' ||
      (vista === 'cliente' && (solo === '1' || Boolean(u) || Boolean(cliente)))
    );
  });
  const [catalogOnlyMode] = useState<boolean>(() => {
    const params = new URLSearchParams(window.location.search);
    const vista = params.get('vista');
    const modo = params.get('modo');
    const solo = params.get('solo');
    const u = params.get('u');
    const cliente = params.get('cliente');
    const isClientPortalOnly =
      modo === 'cliente' ||
      (vista === 'cliente' && (solo === '1' || Boolean(u) || Boolean(cliente)));
    return (
      !isClientPortalOnly &&
      (params.get('catalogo') === '1' || solo === '1' || modo === 'catalogo')
    );
  });
  const isExternalClientApp = catalogOnlyMode || clientPortalOnlyMode;
  const [view, setView] = useState<AppView>(() =>
    clientPortalOnlyMode ? 'customer' : 'catalog'
  );
  const [quickShareOpen, setQuickShareOpen] = useState(false);
  const [quickShareCopied, setQuickShareCopied] = useState(false);
  const [quickPortalCopied, setQuickPortalCopied] = useState(false);
  const [config, setConfig] = useState<StoreConfig>(DEFAULT_CONFIG);
  const [activeManagerId, setActiveManagerId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('gerente')?.trim() || null;
  });
  const [activeManager, setActiveManager] = useState<PublicManagerProfile | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [integrations, setIntegrations] = useState<IntegrationsStatus>({
    whatsappCloudConfigured: false,
    stripeConfigured: false,
    webPushReady: true,
  });

  const [highlightedProductIds, setHighlightedProductIds] = useState<string[] | undefined>(
    undefined
  );

  // Billing Profile Gate (triggered on first product selection)
  const [billingProfile, setBillingProfile] = useState<BillingProfile | null>(null);
  const [billingModalOpen, setBillingModalOpen] = useState(false);
  const [pendingProduct, setPendingProduct] = useState<{
    product: Product;
    quantity: number;
  } | null>(null);

  // Cart & Checkout State
  const [cart, setCart] = useState<CartEntry[]>([]);
  const [cartOpen, setCartOpen] = useState(false);

  // Active Customer Order State
  const [activeClientCode, setActiveClientCode] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('cliente')?.trim().toUpperCase();
    return code || null;
  });
  const [initialClientUsername] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('u')?.trim().replace(/^@+/, '').toLowerCase();
    return raw || null;
  });
  const [customerOrder, setCustomerOrder] = useState<Order | null>(null);
  const [customerOrderToken, setCustomerOrderToken] = useState<string | null>(null);
  const [customerWhatsappUrl, setCustomerWhatsappUrl] = useState<string | null>(null);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);

  // Auth & Admin Live State
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const sessionPersistence: SessionPersistenceMode = 'session';
  const [managerToken, setManagerTokenState] = useState<string | null>(() => {
    try {
      window.localStorage.removeItem('vidalibre_staff_token');
      window.localStorage.removeItem('vidalibre_staff_session_meta');
      window.localStorage.removeItem('vidalibre_session_persistence');
      if (window.sessionStorage.getItem('vidalibre_tab_session_ok') !== '1') {
        window.sessionStorage.removeItem('vidalibre_staff_token');
        window.sessionStorage.removeItem('vidalibre_staff_session_meta');
        return null;
      }
      return window.sessionStorage.getItem('vidalibre_staff_token') || null;
    } catch {
      return null;
    }
  });
  const [clientSessionMeta, setClientSessionMeta] = useState<AdminRoleInfo | null>(() =>
    readStoredClientSessionMeta()
  );

  const setManagerToken = useCallback(
    (nextToken: string | null, _modeOverride?: SessionPersistenceMode) => {
      setManagerTokenState(nextToken);
      try {
        window.localStorage.removeItem('vidalibre_staff_token');
        window.localStorage.removeItem('vidalibre_staff_session_meta');
        window.localStorage.removeItem('vidalibre_session_persistence');
        window.sessionStorage.removeItem('vidalibre_staff_token');
        if (!nextToken) {
          window.sessionStorage.removeItem('vidalibre_staff_session_meta');
          window.sessionStorage.removeItem('vidalibre_tab_session_ok');
          setClientSessionMeta(null);
          return;
        }
        window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
        window.sessionStorage.setItem('vidalibre_staff_token', nextToken);
        setClientSessionMeta(readStoredClientSessionMeta());
      } catch {
        // Ignore storage errors
      }
    },
    []
  );

  const [staffManager, setStaffManager] = useState<Manager | null>(() => {
    try {
      const meta = readStoredClientSessionMeta();
      return meta?.manager || null;
    } catch {
      return null;
    }
  });
  const [adminOrders, setAdminOrders] = useState<Order[]>([]);
  const [adminManagers, setAdminManagers] = useState<Manager[]>([]);
  const [adminLogs, setAdminLogs] = useState<WhatsAppMessageLog[]>([]);
  const [adminNotifications, setAdminNotifications] = useState<RealtimeNotification[]>([]);

  // Live Toast Queue
  const [toasts, setToasts] = useState<ToastAlert[]>([]);
  const [mapsQuotaExceeded, setMapsQuotaExceeded] = useState(false);
  const [backendAvailable, setBackendAvailable] = useState<boolean | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const handleQuotaExceeded = () => setMapsQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuotaExceeded);
    return () => {
      window.removeEventListener('gmp-quota-exceeded', handleQuotaExceeded);
    };
  }, []);

  useEffect(() => {
    if (!user && !managerToken) {
      setStaffManager(null);
      setClientSessionMeta(null);
    }
  }, [user, managerToken]);

  const pushToast = useCallback(
    (title: string, body: string, action?: { label: string; onClick: () => void }) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) =>
        [
          { id, title, body, actionLabel: action?.label, onAction: action?.onClick },
          ...prev,
        ].slice(0, 3)
      );
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, action ? 9500 : 6500);
    },
    []
  );

  const handleClientAuthenticated = useCallback(
    (token: string, meta: AdminRoleInfo, _persistence: SessionPersistenceMode) => {
      try {
        window.localStorage.removeItem('vidalibre_staff_session_meta');
        window.localStorage.removeItem('vidalibre_staff_token');
        window.localStorage.removeItem('vidalibre_session_persistence');
        window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
        window.sessionStorage.setItem('vidalibre_staff_session_meta', JSON.stringify(meta));
      } catch {
        // Ignore storage errors
      }
      setClientSessionMeta(meta);
      if (meta.manager) {
        setStaffManager(meta.manager);
      }
      setManagerToken(token, 'session');
      pushToast(
        `Bienvenido, ${meta.staffName || 'Cliente'}`,
        meta.staffEmpresa ? `Portal de ${meta.staffEmpresa}` : 'Acceso de cliente iniciado.'
      );
    },
    [setManagerToken, pushToast]
  );

  const handleClientLogout = useCallback(async () => {
    try {
      window.sessionStorage.removeItem('vidalibre_tab_session_ok');
      window.sessionStorage.removeItem('vidalibre_staff_token');
      window.sessionStorage.removeItem('vidalibre_staff_session_meta');
      window.localStorage.removeItem('vidalibre_staff_token');
      window.localStorage.removeItem('vidalibre_staff_session_meta');
      window.localStorage.removeItem('vidalibre_session_persistence');
    } catch {
      // Ignore storage errors
    }
    setClientSessionMeta(null);
    setStaffManager(null);
    setManagerToken(null);
    try {
      await signOut(auth);
    } catch {
      // Ignore signOut error
    }
  }, [setManagerToken]);

  const loadPublicCatalog = useCallback(async () => {
    try {
      const cfgUrl = activeManagerId
        ? `/api/config?gerente=${encodeURIComponent(activeManagerId)}`
        : '/api/config';
      const [cfgRes, prodRes, intRes] = await Promise.all([
        apiFetch(cfgUrl),
        apiFetch('/api/products'),
        apiFetch('/api/integrations/status'),
      ]);

      let loadedFromApi = false;
      if (cfgRes.ok && (cfgRes.headers.get('content-type') || '').includes('application/json')) {
        const cfgData = (await cfgRes.json()) as {
          config: StoreConfig;
          activeManager?: PublicManagerProfile | null;
        };
        setConfig(cfgData.config);
        setActiveManager(cfgData.activeManager || null);
      }
      if (prodRes.ok && (prodRes.headers.get('content-type') || '').includes('application/json')) {
        const prodData = (await prodRes.json()) as { products: Product[] };
        setProducts(prodData.products);
        loadedFromApi = true;
      }
      setBackendAvailable(loadedFromApi);
      if (intRes.ok && (intRes.headers.get('content-type') || '').includes('application/json')) {
        const intData = (await intRes.json()) as IntegrationsStatus;
        setIntegrations(intData);
      }

      let loadedCatalogCount = 0;
      if (!loadedFromApi) {
        const fsCatalog = await loadPublicCatalogFromFirestore(
          DEFAULT_CONFIG,
          activeManagerId
        );
        setConfig(fsCatalog.config);
        if (fsCatalog.activeManager) {
          setActiveManager(fsCatalog.activeManager);
        }
        if (fsCatalog.products.length > 0) {
          setProducts(fsCatalog.products);
          loadedCatalogCount = fsCatalog.products.length;
        }
      }
      if (!loadedFromApi && loadedCatalogCount === 0) {
        setProducts((prev) => (prev.length > 0 ? prev : DEFAULT_FALLBACK_PRODUCTS));
      }
    } catch {
      setBackendAvailable(false);
      let recovered = false;
      const fsCatalog = await loadPublicCatalogFromFirestore(
        DEFAULT_CONFIG,
        activeManagerId
      ).catch(() => null);
      if (fsCatalog) {
        setConfig(fsCatalog.config);
        if (fsCatalog.activeManager) {
          setActiveManager(fsCatalog.activeManager);
        }
        if (fsCatalog.products.length > 0) {
          setProducts(fsCatalog.products);
          recovered = true;
        }
      }
      if (!recovered) {
        setProducts((prev) => (prev.length > 0 ? prev : DEFAULT_FALLBACK_PRODUCTS));
      }
    } finally {
      setLoadingCatalog(false);
    }
  }, [activeManagerId]);

  // Initial URL Routing, Service Worker & Auth Listener
  useEffect(() => {
    void registerServiceWorker();
    void loadPublicCatalog();

    const params = new URLSearchParams(window.location.search);
    const vista = params.get('vista');
    const clienteParam = params.get('cliente')?.trim().toUpperCase();
    const uParam = params.get('u')?.trim().replace(/^@+/, '').toLowerCase();
    const pedidoId = params.get('pedido');
    const token = params.get('token');
    const sessionId = params.get('session_id');
    const productosParam = params.get('productos');

    if (productosParam) {
      setHighlightedProductIds(
        productosParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }

    const fetchTrackingOrder = async (
      orderId: string,
      trackingToken: string,
      stripeSessionId: string | null
    ) => {
      try {
        if (stripeSessionId) {
          const verifyRes = await apiFetch(
            `/api/payments/verify-session?orderId=${encodeURIComponent(orderId)}&token=${encodeURIComponent(trackingToken)}&session_id=${encodeURIComponent(stripeSessionId)}`
          );
          const verifyType = verifyRes.headers.get('content-type') || '';
          if (verifyRes.ok && verifyType.includes('application/json')) {
            const verified = (await verifyRes.json()) as { paid?: boolean; order?: Order };
            if (verified.order) {
              setCustomerOrder(verified.order);
              if (verified.paid) {
                pushToast(
                  'Pago verificado',
                  `Tu pedido ${verified.order.orderCode} fue confirmado.`
                );
              }
              return;
            }
          }
        }

        const trackRes = await apiFetch(
          `/api/orders?action=track&id=${encodeURIComponent(orderId)}&token=${encodeURIComponent(trackingToken)}`
        );
        const trackType = trackRes.headers.get('content-type') || '';
        if (trackRes.ok && trackType.includes('application/json')) {
          const data = (await trackRes.json()) as { order?: Order };
          if (data.order) {
            setCustomerOrder(data.order);
            return;
          }
        }

        const res = await apiFetch(
          `/api/orders/${encodeURIComponent(orderId)}?token=${encodeURIComponent(trackingToken)}`
        );
        const orderType = res.headers.get('content-type') || '';
        if (res.ok && orderType.includes('application/json')) {
          const data = (await res.json()) as { order?: Order };
          if (data.order) {
            setCustomerOrder(data.order);
            return;
          }
        }

        const fsOrder = await lookupOrderTrackingFromFirestore(orderId, trackingToken);
        if (fsOrder) {
          setCustomerOrder(fsOrder);
        }
      } catch {
        // Ignore tracking fetch error on offline/static host
      }
    };

    if (!isExternalClientApp && vista === 'admin') {
      setView('admin');
    } else if (!isExternalClientApp && vista === 'perfil') {
      setView('profile');
    } else if (clientPortalOnlyMode) {
      if (clienteParam) setActiveClientCode(clienteParam);
      if (pedidoId && token) {
        setCustomerOrderToken(token);
        setView('tracking');
        void fetchTrackingOrder(pedidoId, token, sessionId);
      } else {
        setView('customer');
      }
    } else if (!catalogOnlyMode && (vista === 'cliente' || clienteParam || uParam)) {
      if (clienteParam) setActiveClientCode(clienteParam);
      setView('customer');
    } else if (pedidoId && token) {
      setCustomerOrderToken(token);
      setView('tracking');
      void fetchTrackingOrder(pedidoId, token, sessionId);
    }

    let authSettled = false;
    const authFallbackTimer = window.setTimeout(() => {
      if (!authSettled) {
        setAuthReady(true);
      }
    }, 3500);

    void setAuthPersistenceMode('session').catch(() => {});

    const unsub = onAuthStateChanged(
      auth,
      (firebaseUser) => {
        authSettled = true;
        window.clearTimeout(authFallbackTimer);
        let tabSessionOk = false;
        try {
          tabSessionOk = window.sessionStorage.getItem('vidalibre_tab_session_ok') === '1';
        } catch {
          tabSessionOk = false;
        }
        if (firebaseUser && !tabSessionOk) {
          void signOut(auth).catch(() => {});
          setUser(null);
          setAuthReady(true);
          return;
        }
        setUser(firebaseUser);
        setAuthReady(true);
        if (firebaseUser) {
          void loadPublicCatalog();
        }
      },
      () => {
        authSettled = true;
        window.clearTimeout(authFallbackTimer);
        setAuthReady(true);
      }
    );

    return () => {
      window.clearTimeout(authFallbackTimer);
      unsub();
    };
  }, [loadPublicCatalog, pushToast, catalogOnlyMode, clientPortalOnlyMode, isExternalClientApp]);

  // Real-time WebSocket Connection (only when Express backend API is available)
  useEffect(() => {
    if (backendAvailable !== true) return;
    let closedByCleanup = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      const ws = new WebSocket(getWebSocketUrl('/ws'));
      wsRef.current = ws;

      ws.onopen = async () => {
        if (managerToken) {
          ws.send(JSON.stringify({ type: 'subscribe', role: 'admin', token: managerToken }));
        } else if (user) {
          const idToken = await user.getIdToken();
          ws.send(JSON.stringify({ type: 'subscribe', role: 'admin', token: idToken }));
        }
        if (customerOrder?.id && customerOrderToken) {
          ws.send(
            JSON.stringify({
              type: 'subscribe',
              role: 'customer',
              orderId: customerOrder.id,
              accessToken: customerOrderToken,
            })
          );
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            event: string;
            payload: unknown;
          };

          if (msg.event === 'order:created') {
            const newOrder = msg.payload as Order | null;
            if (!newOrder?.id) return;
            setAdminOrders((prev) =>
              prev.some((o) => o?.id === newOrder.id) ? prev : [newOrder, ...prev]
            );
          } else if (msg.event === 'order:updated') {
            const updatedOrder = msg.payload as Order | null;
            if (!updatedOrder?.id) return;
            setAdminOrders((prev) =>
              prev.map((o) => (o?.id === updatedOrder.id ? updatedOrder : o))
            );
            setCustomerOrder((prev) =>
              prev && prev.id === updatedOrder.id ? updatedOrder : prev
            );
          } else if (msg.event === 'whatsapp:message') {
            const log = msg.payload as WhatsAppMessageLog | null;
            if (!log?.id) return;
            setAdminLogs((prev) =>
              prev.some((l) => l?.id === log.id) ? prev : [log, ...prev]
            );
          } else if (msg.event === 'notification:push') {
            const notif = msg.payload as RealtimeNotification | null;
            if (!notif?.id) return;
            if (notif.role === 'admin') {
              setAdminNotifications((prev) =>
                prev.some((n) => n?.id === notif.id) ? prev : [notif, ...prev]
              );
              playOrderNotificationSound();
            }
            pushToast(notif.title, notif.body);
            showLocalBrowserNotification(
              notif.title,
              notif.body,
              '/?vista=admin',
              notif.orderId ? `order-${notif.orderId}` : undefined
            );
          }
        } catch {
          // Ignore invalid WS frames
        }
      };

      ws.onclose = () => {
        if (!closedByCleanup) {
          reconnectTimer = setTimeout(() => void connect(), 3000);
        }
      };
    };

    void connect();

    return () => {
      closedByCleanup = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [backendAvailable, user, managerToken, customerOrder?.id, customerOrderToken, pushToast]);

  const cartCount = useMemo(
    () => cart.reduce((sum, entry) => sum + entry.quantity, 0),
    [cart]
  );

  const cartQuantities = useMemo(() => {
    const map: Record<string, number> = {};
    for (const entry of cart) {
      if (entry?.product?.id) {
        map[entry.product.id] = entry.quantity;
      }
    }
    return map;
  }, [cart]);

  function addItemToCart(product: Product, quantity = 1, silentToast = false) {
    if (!product?.id) return;
    setCart((prev) => {
      const existing = prev.find((item) => item?.product?.id === product.id);
      if (existing) {
        return prev.map((item) =>
          item?.product?.id === product.id
            ? { ...item, quantity: Math.min(product.stock, item.quantity + quantity) }
            : item
        );
      }
      return [...prev, { product, quantity: Math.min(product.stock, quantity) }];
    });
    if (!silentToast) {
      pushToast(
        `Agregado: ${quantity}× ${product.name}`,
        'Aún falta enviar por WhatsApp. Abre el Carrito si ya no vas a seguir eligiendo otros productos.',
        { label: 'Abrir carrito', onClick: () => setCartOpen(true) }
      );
    }
  }

  function handleSelectProduct(product: Product, quantity = 1) {
    if (!billingProfile) {
      setPendingProduct({ product, quantity });
      setBillingModalOpen(true);
      return;
    }
    addItemToCart(product, quantity);
  }

  function handleSaveBillingProfile(profile: BillingProfile, openCartAfter = false) {
    setBillingProfile(profile);
    if (profile.clientCode) {
      setActiveClientCode(profile.clientCode);
    }
    setBillingModalOpen(false);
    const hadPending = Boolean(pendingProduct);
    if (pendingProduct) {
      addItemToCart(pendingProduct.product, pendingProduct.quantity, true);
      setPendingProduct(null);
    }

    if (openCartAfter) {
      setCartOpen(true);
      pushToast(
        'Producto agregado al Carrito',
        'Aún falta enviar por WhatsApp: confirma tu pedido para enviarlo a la empresa.'
      );
    } else if (hadPending || cart.length > 0) {
      pushToast(
        'Datos guardados · Falta enviar por WhatsApp',
        'Tu selección aún no se envió. Abre el Carrito si ya no vas a seguir seleccionando otros productos.',
        { label: 'Abrir carrito', onClick: () => setCartOpen(true) }
      );
    } else {
      pushToast(
        'Datos guardados',
        'Elige tus productos y recuerda abrir el Carrito al terminar para enviar el pedido por WhatsApp.'
      );
    }
  }

  function handleUpdateCartQty(productId: string, quantity: number) {
    if (!productId) return;
    if (quantity <= 0) {
      setCart((prev) => prev.filter((item) => item?.product?.id !== productId));
      return;
    }
    setCart((prev) =>
      prev.map((item) =>
        item?.product?.id === productId
          ? { ...item, quantity: Math.min(item.product.stock, quantity) }
          : item
      )
    );
  }

  const SEEN_ORDERS_STORAGE_KEY = 'vidalibre_seen_order_ids';

  const readSeenOrderIds = useCallback((): Set<string> => {
    try {
      const raw = window.sessionStorage.getItem(SEEN_ORDERS_STORAGE_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw) as unknown;
      return Array.isArray(arr) ? new Set(arr.map(String)) : new Set();
    } catch {
      return new Set();
    }
  }, []);

  const writeSeenOrderIds = useCallback((ids: Set<string>) => {
    try {
      window.sessionStorage.setItem(
        SEEN_ORDERS_STORAGE_KEY,
        JSON.stringify(Array.from(ids).slice(-200))
      );
    } catch {
      // Ignore storage errors
    }
  }, []);

  const notifyForUnseenOrders = useCallback(
    (ordersList: Order[], explicitAdded: Order[] = []) => {
      const validOrders = (ordersList || []).filter((o): o is Order => Boolean(o?.id));
      const seen = readSeenOrderIds();
      const cutoffMs = Date.now() - 48 * 60 * 60 * 1000;
      const toNotifyMap = new Map<string, Order>();

      for (const ord of explicitAdded) {
        if (ord?.id && !seen.has(ord.id)) {
          toNotifyMap.set(ord.id, ord);
        }
      }
      for (const ord of validOrders) {
        if (!ord?.id || seen.has(ord.id)) continue;
        const createdMs = Date.parse(ord.createdAt || '');
        if (
          ord.status === 'pending_payment' &&
          (!Number.isFinite(createdMs) || createdMs >= cutoffMs)
        ) {
          toNotifyMap.set(ord.id, ord);
        } else {
          seen.add(ord.id);
        }
      }

      for (const ord of toNotifyMap.values()) {
        seen.add(ord.id);
      }
      writeSeenOrderIds(seen);

      const notifyList = Array.from(toNotifyMap.values());
      if (notifyList.length === 0) return;

      const newNotifs: RealtimeNotification[] = notifyList.map((order) => ({
        id: `fs_order_${order.id}`,
        title: `Nuevo pedido · ${order.orderCode}`,
        body: `${order.customerName} — ${formatMoney(order.totalCents, order.currency)}`,
        orderId: order.id,
        orderCode: order.orderCode,
        managerId: order.managerId,
        role: 'admin',
        timestamp: order.createdAt || new Date().toISOString(),
        read: false,
      }));

      setAdminNotifications((prev) => {
        const existingIds = new Set(prev.filter((n) => Boolean(n?.id)).map((n) => n.id));
        const uniqueNew = newNotifs.filter((n) => !existingIds.has(n.id));
        return uniqueNew.length > 0 ? [...uniqueNew, ...prev].slice(0, 50) : prev;
      });

      for (const order of notifyList.slice(0, 3)) {
        const title = `Nuevo pedido · ${order.orderCode}`;
        const body = `${order.customerName} — ${formatMoney(order.totalCents, order.currency)}`;
        pushToast(
          title,
          body,
          !isExternalClientApp
            ? { label: 'Ir al pedido nuevo', onClick: () => setView('admin') }
            : undefined
        );
        showLocalBrowserNotification(title, body, '/?vista=admin', `order-${order.id}`);
      }
      playOrderNotificationSound();
    },
    [pushToast, readSeenOrderIds, writeSeenOrderIds, isExternalClientApp]
  );

  function handleOrderCreated(payload: {
    order: Order;
    accessToken: string;
    trackingUrl: string;
    whatsappOrderUrl: string;
  }) {
    setCart([]);
    setBillingProfile(null);
    setCartOpen(false);
    if (payload.order.clientCode) {
      setActiveClientCode(payload.order.clientCode);
    }
    setCustomerOrder(payload.order);
    setCustomerOrderToken(payload.accessToken);
    setCustomerWhatsappUrl(payload.whatsappOrderUrl);
    setView('tracking');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    const preservedManagerId = activeManagerId || staffManager?.id || clientSessionMeta?.manager?.id || payload.order.managerId;
    const urlParams = new URLSearchParams({
      pedido: payload.order.id,
      token: payload.accessToken,
    });
    if (preservedManagerId) {
      urlParams.set('gerente', preservedManagerId);
    }
    if (clientPortalOnlyMode) {
      urlParams.set('vista', 'cliente');
      urlParams.set('solo', '1');
    } else if (catalogOnlyMode) {
      urlParams.set('catalogo', '1');
      urlParams.set('solo', '1');
    }
    const newUrl = `/?${urlParams.toString()}`;
    window.history.replaceState({}, '', newUrl);

    if (user || managerToken) {
      const sameManager =
        !payload.order.managerId ||
        !staffManager?.id ||
        payload.order.managerId === staffManager.id;
      if (sameManager) {
        setAdminOrders((prev) =>
          prev.some((o) => o?.id === payload.order.id) ? prev : [payload.order, ...prev]
        );
        notifyForUnseenOrders([payload.order], [payload.order]);
      }
    }

    void loadPublicCatalog();

    if (payload.order.paymentMethod === 'stripe_card') {
      setPaymentModalOpen(true);
    } else if (payload.whatsappOrderUrl) {
      pushToast(
        `Pedido ${payload.order.orderCode} confirmado`,
        payload.order.clientCode
          ? `Tu N° de cliente es ${payload.order.clientCode}. Toca "Enviar pedido por WhatsApp".`
          : 'Toca "Enviar pedido por WhatsApp" para remitirlo al administrador.'
      );
    }
  }

  async function buildBillingFromCustomer(customer: CustomerProfile): Promise<BillingProfile> {
    let orderCode = `PED-${Math.floor(1000 + Math.random() * 9000)}`;
    let billingDate = new Date().toISOString();
    try {
      const res = await apiFetch('/api/orders/new-code');
      if (res.ok) {
        const meta = (await res.json()) as { orderCode: string; billingDate: string };
        orderCode = meta.orderCode || orderCode;
        billingDate = meta.billingDate || billingDate;
      }
    } catch {
      // Fallback code already initialized
    }
    return {
      clientCode: customer.clientCode || undefined,
      orderCode,
      billingDate,
      customerName: customer.customerName,
      customerPhone: customer.customerPhone,
      ruc: customer.ruc,
      shippingAddress: customer.shippingAddress,
      customerEmail: customer.customerEmail,
      locationUrl: customer.locationUrl,
      locationLat: customer.locationLat,
      locationLng: customer.locationLng,
    };
  }

  async function handleStartNewOrderWithCustomer(customer: CustomerProfile) {
    const profile = await buildBillingFromCustomer(customer);
    setBillingProfile(profile);
    setActiveClientCode(customer.clientCode);
    setView('catalog');
    pushToast(
      `Datos cargados · ${customer.clientCode}`,
      'Ya puedes elegir productos para tu nuevo pedido.'
    );
  }

  async function handleReorderItems(customer: CustomerProfile, pastOrder: CustomerOrderSummary) {
    const profile = await buildBillingFromCustomer(customer);
    setBillingProfile(profile);
    setActiveClientCode(customer.clientCode);

    const nextCart: CartEntry[] = [];
    for (const item of pastOrder.items || []) {
      const liveProduct = products.find(
        (p) => p?.id === item?.productId && p.active && p.stock > 0
      );
      if (liveProduct) {
        nextCart.push({
          product: liveProduct,
          quantity: Math.min(liveProduct.stock, item.quantity),
        });
      }
    }

    if (nextCart.length === 0) {
      setView('catalog');
      pushToast(
        'Productos sin stock actual',
        'Tus datos de cliente ya quedaron listos para elegir otros productos.'
      );
      return;
    }

    setCart(nextCart);
    setView('catalog');
    setCartOpen(true);
    pushToast(
      `Pedido ${pastOrder.orderCode} cargado`,
      `${nextCart.length} producto(s) listo(s) para confirmar.`
    );
  }

  function handleOpenOrderFromPortal(order: CustomerOrderSummary, openPayment = false) {
    const token = order.trackingToken || `tok_${order.id}`;
    setCustomerOrder(order);
    setCustomerOrderToken(token);
    if (order.clientCode) {
      setActiveClientCode(order.clientCode);
    }
    setCustomerWhatsappUrl(null);
    setView('tracking');
    if (openPayment) {
      setPaymentModalOpen(true);
    }
    void (async () => {
      try {
        const res = await apiFetch(
          `/api/orders?action=track&id=${encodeURIComponent(order.id)}&token=${encodeURIComponent(token)}`
        );
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('application/json')) {
          const data = (await res.json()) as { order?: Order };
          if (data.order) {
            setCustomerOrder((prev) =>
              prev && prev.id === data.order!.id ? { ...prev, ...data.order! } : data.order!
            );
            return;
          }
        }
        const fsOrder = await lookupOrderTrackingFromFirestore(order.id, token);
        if (fsOrder) {
          setCustomerOrder((prev) =>
            prev && prev.id === fsOrder.id ? { ...prev, ...fsOrder } : fsOrder
          );
        }
      } catch {
        // Non-fatal background refresh
      }
    })();
  }

  const handleResetAdminSession = useCallback(() => {
    setAdminOrders([]);
    setAdminManagers([]);
    setAdminLogs([]);
    setAdminNotifications([]);
    try {
      window.sessionStorage.removeItem(SEEN_ORDERS_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleMarkNotificationsRead = useCallback(() => {
    setAdminNotifications((prev) => prev.map((n) => (n ? { ...n, read: true } : n)));
  }, []);

  const handleSyncDashboardData = useCallback(
    (data: {
      orders: Order[];
      products: Product[];
      config: StoreConfig;
      managers?: Manager[];
      whatsappLogs: WhatsAppMessageLog[];
      notifications: RealtimeNotification[];
    }) => {
      const incomingOrders = (data.orders || []).filter((o): o is Order => Boolean(o?.id));
      if (incomingOrders.length > 0) {
        setAdminOrders((prev) => {
          const incomingMap = new Map(incomingOrders.map((o) => [o.id, o]));
          const preserved = prev.filter((o) => o?.id && !incomingMap.has(o.id));
          return [...incomingOrders, ...preserved].sort((a, b) =>
            b.createdAt.localeCompare(a.createdAt)
          );
        });
        notifyForUnseenOrders(incomingOrders, []);
      }
      setProducts((data.products || []).filter((p): p is Product => Boolean(p?.id)));
      setConfig(data.config);
      if (data.managers) {
        setAdminManagers(data.managers.filter((m): m is Manager => Boolean(m?.id)));
      }
      if ((data.whatsappLogs || []).length > 0) {
        setAdminLogs(data.whatsappLogs.filter((l): l is WhatsAppMessageLog => Boolean(l?.id)));
      }
      if ((data.notifications || []).length > 0) {
        setAdminNotifications((prev) => {
          const map = new Map<string, RealtimeNotification>();
          for (const n of data.notifications) if (n?.id) map.set(n.id, n);
          for (const n of prev) if (n?.id && !map.has(n.id)) map.set(n.id, n);
          return Array.from(map.values()).slice(0, 50);
        });
      }
    },
    [notifyForUnseenOrders]
  );

  const handleRealtimeFirestoreOrders = useCallback(
    (fsOrders: Order[], addedOrders: Order[]) => {
      const validFsOrders = (fsOrders || []).filter((o): o is Order => Boolean(o?.id));
      const validAddedOrders = (addedOrders || []).filter((o): o is Order => Boolean(o?.id));
      setAdminOrders((prev) => {
        const fsMap = new Map(validFsOrders.map((o) => [o.id, o]));
        const localOnly = prev.filter((o) => o?.id && !fsMap.has(o.id));
        return [...validFsOrders, ...localOnly].sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt)
        );
      });

      notifyForUnseenOrders(validFsOrders, validAddedOrders);
    },
    [notifyForUnseenOrders]
  );

  const isStaffAuthenticated =
    !isExternalClientApp &&
    (Boolean(user) || Boolean(managerToken)) &&
    clientSessionMeta?.role !== 'cliente';
  const unattendedNewOrders = useMemo(
    () =>
      isStaffAuthenticated
        ? adminOrders.filter((o) => o && o.status === 'pending_payment')
        : [],
    [isStaffAuthenticated, adminOrders]
  );
  const newestUnattendedOrder = unattendedNewOrders[0] || null;
  const productsBgRef = useRef(products);
  productsBgRef.current = products;
  const handleRealtimeOrdersBgRef = useRef(handleRealtimeFirestoreOrders);
  handleRealtimeOrdersBgRef.current = handleRealtimeFirestoreOrders;

  useEffect(() => {
    if (!isStaffAuthenticated || view === 'admin') return;
    let cancelled = false;
    let unsubFirestore: (() => void) | null = null;
    let pollTimer: number | null = null;

    if (managerToken?.startsWith('vl_')) {
      const pollInbox = async () => {
        if (cancelled) return;
        try {
          const res = await apiFetch('/api/orders', {
            headers: { Authorization: `Bearer ${managerToken}` },
          });
          const ct = res.headers.get('content-type') || '';
          if (!res.ok || !ct.includes('application/json') || cancelled) return;
          const payload = (await res.json()) as { orders?: Order[] };
          if (Array.isArray(payload.orders) && payload.orders.length > 0 && !cancelled) {
            handleRealtimeOrdersBgRef.current(payload.orders, []);
          }
        } catch {
          // Non-fatal background poll
        }
      };
      void pollInbox();
      pollTimer = window.setInterval(() => {
        void pollInbox();
      }, 15000);
    } else if (user && user.emailVerified) {
      void resolveFirestoreRoleForUser(user, {
        storeName: config.storeName,
        whatsappNumber: config.whatsappNumber,
      })
        .then((res) => {
          if (cancelled || !res.roleInfo || res.roleInfo.role === 'cliente') return;
          const isSuperAdminRole = res.roleInfo.role === 'super_admin';
          const mgrId = res.roleInfo.manager?.id || staffManager?.id || null;
          const targetUid =
            res.roleInfo.role === 'personal'
              ? res.roleInfo.manager?.managerUid || user.uid
              : user.uid;
          unsubFirestore = subscribeToFirestoreOrders({
            isSuperAdmin: isSuperAdminRole,
            userUid: targetUid,
            managerId: mgrId,
            getProducts: () => productsBgRef.current,
            fallbackCurrency: config.currency,
            onOrdersUpdate: (orders, added) => {
              if (!cancelled) {
                handleRealtimeOrdersBgRef.current(orders, added);
              }
            },
          });
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      unsubFirestore?.();
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }, [
    isStaffAuthenticated,
    view,
    managerToken,
    user,
    staffManager?.id,
    config.storeName,
    config.whatsappNumber,
    config.currency,
  ]);

  const brandingManager: PublicManagerProfile | null =
    activeManager || staffManager || clientSessionMeta?.manager || null;
  const effectiveManagerId =
    activeManagerId || staffManager?.id || clientSessionMeta?.manager?.id || null;
  const displayedStoreName = brandingManager?.companyName || config.storeName;
  const displayedWhatsapp = brandingManager?.whatsappNumber || config.whatsappNumber;
  const displayedLogoUrl =
    resolveAssetUrl(brandingManager?.logoUrl || config.logoUrl) || '/brand-logo.png';
  const isVentaLibreBrand = /^(vida|venta)\s+libre/i.test(displayedStoreName.trim());
  const ventaLibreSubtitle = isVentaLibreBrand
    ? displayedStoreName.trim().replace(/^(vida|venta)\s+libre\s*/i, '').trim() || 'Catalogo'
    : '';
  const clientOnlyCatalogUrl = (() => {
    const shareParams = new URLSearchParams({ catalogo: '1', solo: '1' });
    if (effectiveManagerId) shareParams.set('gerente', effectiveManagerId);
    return `${window.location.origin}/?${shareParams.toString()}`;
  })();
  const externalClientPortalUrl = (() => {
    const portalParams = new URLSearchParams({ vista: 'cliente', solo: '1' });
    if (effectiveManagerId) portalParams.set('gerente', effectiveManagerId);
    return `${window.location.origin}/?${portalParams.toString()}`;
  })();
  const clientOnlyShareWhatsappUrl = `https://wa.me/?text=${encodeURIComponent(
    `Hola, te compartimos el catálogo de *${displayedStoreName}*. Ingresa para ver los productos y seleccionar tu pedido:\n${clientOnlyCatalogUrl}`
  )}`;

  return (
    <div className="min-h-screen flex flex-col bg-stone-50 text-stone-900">
      {mapsQuotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      {/* Compact Mobile Top App Bar (< md) & 3-Zone Desktop Top Bar (>= md) */}
      <header className="sticky top-0 z-40 min-h-16 md:min-h-0 bg-white/95 backdrop-blur-md border-b border-stone-200 flex items-center">
        <div className="w-full max-w-7xl mx-auto px-3 sm:px-6 py-2 md:py-2.5 flex items-center justify-between gap-2 sm:gap-3 md:gap-6">
          {/* Zone 1: Brand logo + wordmark */}
          <button
            type="button"
            onClick={() => {
              setHighlightedProductIds(undefined);
              setView(clientPortalOnlyMode ? 'customer' : 'catalog');
            }}
            className="inline-flex items-center gap-2 sm:gap-3 md:gap-4 font-display tracking-tight min-w-0 flex-1 md:flex-initial text-left"
          >
            <img
              src={displayedLogoUrl}
              alt={displayedStoreName}
              referrerPolicy="no-referrer"
              onError={(e) => {
                e.currentTarget.src = '/brand-logo.png';
              }}
              className="w-11 h-11 sm:w-16 sm:h-16 md:w-24 md:h-24 lg:w-28 lg:h-28 object-contain shrink-0 rounded-xl"
            />
            {isVentaLibreBrand ? (
              <span className="flex flex-col leading-none min-w-0">
                <span className="text-lg sm:text-2xl md:text-3xl font-bold tracking-tight whitespace-nowrap">
                  <span className="text-emerald-700">Venta</span>{' '}
                  <span className="text-orange-500">Libre</span>
                </span>
                <span className="text-[9px] sm:text-[11px] md:text-xs font-semibold tracking-[0.16em] sm:tracking-[0.22em] uppercase text-blue-600 mt-0.5 sm:mt-1 truncate">
                  {ventaLibreSubtitle}
                </span>
              </span>
            ) : (
              <span className="text-base sm:text-lg md:text-xl font-bold text-stone-900 truncate">
                {displayedStoreName}
              </span>
            )}
          </button>

          {/* Zone 2: Desktop single-line nav links */}
          <nav className="hidden md:flex items-center gap-4 lg:gap-6 text-sm font-medium text-stone-600">
            <button
              type="button"
              onClick={() => setView('catalog')}
              className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                view === 'catalog' ? 'text-stone-900 underline underline-offset-4' : ''
              }`}
            >
              Catálogo
            </button>
            {!catalogOnlyMode && (
              <button
                type="button"
                onClick={() => setView('customer')}
                className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                  view === 'customer' ? 'text-stone-900 underline underline-offset-4' : ''
                }`}
              >
                Panel Cliente
              </button>
            )}
            {(!isExternalClientApp || Boolean(customerOrder)) && (
              <button
                type="button"
                onClick={() => setView('tracking')}
                className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                  view === 'tracking' ? 'text-stone-900 underline underline-offset-4' : ''
                }`}
              >
                Mi Pedido
              </button>
            )}
            {!isExternalClientApp && (
              <button
                type="button"
                onClick={() => setView('profile')}
                className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                  view === 'profile' ? 'text-stone-900 underline underline-offset-4' : ''
                }`}
              >
                Mi Perfil
              </button>
            )}
            {!isExternalClientApp && (
              <button
                type="button"
                onClick={() => setView('admin')}
                className={`inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                  view === 'admin' ? 'text-stone-900 underline underline-offset-4' : ''
                }`}
              >
                <span>Panel Admin</span>
                {unattendedNewOrders.length > 0 && (
                  <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-emerald-900 text-white font-mono-num text-[11px] font-semibold">
                    {unattendedNewOrders.length}
                  </span>
                )}
              </button>
            )}
          </nav>

          {/* Zone 3: Primary Actions */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {!isExternalClientApp && (
              <button
                type="button"
                onClick={() => {
                  setQuickShareCopied(false);
                  setQuickPortalCopied(false);
                  setQuickShareOpen(true);
                }}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl md:rounded-lg hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Enviar catálogo</span>
                <span className="sm:hidden">Enviar</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="min-h-[40px] inline-flex items-center gap-1.5 sm:gap-2 px-3 md:px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl md:rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
            >
              <ShoppingBag className="w-4 h-4" />
              <span className="hidden xs:inline sm:inline">Carrito ({cartCount})</span>
              <span className="xs:hidden sm:hidden font-mono-num">({cartCount})</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Viewport */}
      <main className="flex-1 pb-20 md:pb-0">
        {view !== 'admin' && !isExternalClientApp && newestUnattendedOrder && (
          <div className="bg-emerald-900 text-white px-4 sm:px-6 py-2.5">
            <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Bell className="w-4 h-4 text-emerald-300 shrink-0" />
                <span className="truncate">
                  <strong>
                    {unattendedNewOrders.length === 1
                      ? '¡Llegó un pedido nuevo!'
                      : `${unattendedNewOrders.length} pedidos nuevos por procesar:`}
                  </strong>{' '}
                  {newestUnattendedOrder.orderCode} · {newestUnattendedOrder.customerName} (
                  {formatMoney(newestUnattendedOrder.totalCents, newestUnattendedOrder.currency)})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setView('admin')}
                className="px-3 py-1 rounded-lg bg-white text-emerald-950 font-semibold hover:bg-emerald-100 transition-colors shrink-0"
              >
                Ir a Mis Pedidos
              </button>
            </div>
          </div>
        )}
        {(view === 'catalog' || (catalogOnlyMode && view !== 'tracking')) && (
          <CatalogView
            config={config}
            activeManager={brandingManager}
            products={products}
            loading={loadingCatalog}
            highlightedIds={highlightedProductIds}
            billingProfile={billingProfile}
            cartQuantities={cartQuantities}
            onSelectProduct={handleSelectProduct}
            onUpdateCartQty={handleUpdateCartQty}
            onEditBilling={() => {
              setPendingProduct(null);
              setBillingModalOpen(true);
            }}
            onOpenCart={() => setCartOpen(true)}
            onOpenCustomerPortal={catalogOnlyMode ? undefined : () => setView('customer')}
            catalogOnlyMode={catalogOnlyMode}
            canShareCatalog={!isExternalClientApp}
            onSendCatalog={() => {
              setQuickShareCopied(false);
              setQuickPortalCopied(false);
              setQuickShareOpen(true);
            }}
          />
        )}

        {!catalogOnlyMode && view === 'customer' && (
          <CustomerPortalView
            initialClientCode={activeClientCode}
            initialClientUsername={initialClientUsername}
            externalPortalOnly={clientPortalOnlyMode}
            clientSessionMeta={clientSessionMeta}
            clientToken={managerToken}
            sessionPersistence={sessionPersistence}
            products={products}
            fallbackCurrency={config.currency}
            activeSessionOrder={customerOrder}
            onClientAuthenticated={handleClientAuthenticated}
            onClientLogout={handleClientLogout}
            onStartNewOrderWithCustomer={(customer) => void handleStartNewOrderWithCustomer(customer)}
            onOpenOrderTracking={handleOpenOrderFromPortal}
            onReorderItems={(customer, pastOrder) => void handleReorderItems(customer, pastOrder)}
            onOpenCurrentSessionOrder={() => setView('tracking')}
            onGoToCatalog={() => setView('catalog')}
          />
        )}

        {view === 'tracking' && (
          <OrderTrackingView
            order={customerOrder}
            accessToken={customerOrderToken}
            whatsappOrderUrl={customerWhatsappUrl}
            onBackToCatalog={() => setView('catalog')}
            onOpenPayment={() => setPaymentModalOpen(true)}
            onOpenCustomerPortal={
              catalogOnlyMode
                ? undefined
                : (code) => {
                    if (code) setActiveClientCode(code);
                    setView('customer');
                  }
            }
          />
        )}

        {!isExternalClientApp && view === 'profile' && (
          <ProfilePreferencesView
            user={user}
            authReady={authReady}
            onNotifyToast={pushToast}
          />
        )}

        {!isExternalClientApp && view === 'admin' && (
          <AdminDashboardView
            user={user}
            authReady={authReady}
            backendAvailable={backendAvailable}
            managerToken={managerToken}
            onManagerTokenChange={setManagerToken}
            sessionPersistence={sessionPersistence}
            products={products}
            config={config}
            managers={adminManagers}
            integrations={integrations}
            liveOrders={adminOrders}
            liveLogs={adminLogs}
            liveNotifications={adminNotifications}
            onRefreshPublicCatalog={() => void loadPublicCatalog()}
            onSelectManagerPreview={(managerId) => {
              setActiveManagerId(managerId);
              setView('catalog');
            }}
            onActiveStaffManagerChange={setStaffManager}
            onOpenProfilePreferences={() => setView('profile')}
            onSyncDashboardData={handleSyncDashboardData}
            onMergeRealtimeOrders={handleRealtimeFirestoreOrders}
            onNotifyToast={pushToast}
            onResetAdminSession={handleResetAdminSession}
            onMarkNotificationsRead={handleMarkNotificationsRead}
          />
        )}
      </main>

      {/* Quiet Footer (hidden behind bottom bar on small mobile, visible on desktop) */}
      <footer className="hidden md:block border-t border-stone-200 bg-white">
        <div className="max-w-7xl mx-auto px-6 py-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-stone-500">
          <span>
            {displayedStoreName} · Automatización de pedidos WhatsApp y pagos seguros
          </span>
          <span className="font-mono-num">WhatsApp: {displayedWhatsapp}</span>
        </div>
      </footer>

      {/* Mobile Fixed Thumb-Zone Bottom Tab Bar */}
      <nav
        aria-label="Navegación móvil"
        className={`md:hidden fixed bottom-0 left-0 right-0 z-40 min-h-16 pb-[env(safe-area-inset-bottom)] bg-white/95 backdrop-blur-md border-t border-stone-200 grid items-center ${
          clientPortalOnlyMode
            ? customerOrder
              ? 'grid-cols-4'
              : 'grid-cols-3'
            : catalogOnlyMode
              ? customerOrder
                ? 'grid-cols-3'
                : 'grid-cols-2'
              : 'grid-cols-5'
        }`}
      >
        <button
          type="button"
          onClick={() => setView('catalog')}
          className={`min-h-[56px] px-1 flex flex-col items-center justify-center gap-1 ${
            view === 'catalog' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
          }`}
        >
          <LayoutGrid className="w-5 h-5" />
          <span className="text-[10px] leading-none truncate max-w-full">Catálogo</span>
        </button>

        {!catalogOnlyMode && (
          <button
            type="button"
            onClick={() => setView('customer')}
            className={`min-h-[56px] px-1 flex flex-col items-center justify-center gap-1 ${
              view === 'customer' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
            }`}
          >
            <History className="w-5 h-5" />
            <span className="text-[10px] leading-none truncate max-w-full">
              {clientPortalOnlyMode ? 'Panel Cliente' : 'Pedidos'}
            </span>
          </button>
        )}

        {(catalogOnlyMode || clientPortalOnlyMode) && Boolean(customerOrder) && (
          <button
            type="button"
            onClick={() => setView('tracking')}
            className={`min-h-[56px] px-1 flex flex-col items-center justify-center gap-1 ${
              view === 'tracking' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
            }`}
          >
            <History className="w-5 h-5" />
            <span className="text-[10px] leading-none truncate max-w-full">Mi Pedido</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setCartOpen(true)}
          className="min-h-[56px] px-1 flex flex-col items-center justify-center gap-1 text-stone-700"
        >
          <ShoppingBag className="w-5 h-5 text-emerald-900" />
          <span className="text-[10px] leading-none font-medium font-mono-num truncate max-w-full">
            Enviar ({cartCount})
          </span>
        </button>

        {!isExternalClientApp && (
          <button
            type="button"
            onClick={() => setView('profile')}
            className={`min-h-[56px] px-1 flex flex-col items-center justify-center gap-1 ${
              view === 'profile' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
            }`}
          >
            <UserIcon className="w-5 h-5" />
            <span className="text-[10px] leading-none truncate max-w-full">Perfil</span>
          </button>
        )}

        {!isExternalClientApp && (
          <button
            type="button"
            onClick={() => setView('admin')}
            className={`relative min-h-[56px] px-1 flex flex-col items-center justify-center gap-1 ${
              view === 'admin' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
            }`}
          >
            <Shield className="w-5 h-5" />
            <span className="text-[10px] leading-none truncate max-w-full">
              {unattendedNewOrders.length > 0 ? `Admin (${unattendedNewOrders.length})` : 'Admin'}
            </span>
          </button>
        )}
      </nav>

      {/* Billing Setup Modal (triggered on first product selection) */}
      <BillingSetupModal
        open={billingModalOpen}
        initialProfile={billingProfile}
        pendingProduct={pendingProduct}
        mapsQuotaExceeded={mapsQuotaExceeded}
        onClose={() => {
          setBillingModalOpen(false);
          setPendingProduct(null);
        }}
        onSaveProfile={handleSaveBillingProfile}
      />

      {/* Cart & Order Confirmation Drawer */}
      <CartCheckoutDrawer
        open={cartOpen}
        currency={config.currency}
        items={cart}
        billingProfile={billingProfile}
        activeManager={brandingManager}
        storeConfig={config}
        mapsQuotaExceeded={mapsQuotaExceeded}
        onClose={() => setCartOpen(false)}
        onUpdateQty={handleUpdateCartQty}
        onRemoveItem={(productId) =>
          setCart((prev) => prev.filter((item) => item.product.id !== productId))
        }
        onOrderCreated={handleOrderCreated}
      />

      {/* Secure Payment Gateway Modal */}
      {customerOrder && customerOrderToken && (
        <PaymentModal
          open={paymentModalOpen}
          order={customerOrder}
          accessToken={customerOrderToken}
          onClose={() => setPaymentModalOpen(false)}
          onPaymentSuccess={(updatedOrder) => {
            setCustomerOrder(updatedOrder);
            setPaymentModalOpen(false);
            pushToast(
              `Pago confirmado · ${updatedOrder.orderCode}`,
              'Tu pedido ya está en manos del equipo.'
            );
          }}
        />
      )}

      {quickShareOpen && !isExternalClientApp && (
        <div
          className="fixed inset-0 z-50 bg-stone-950/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Enviar enlaces externos para clientes"
        >
          <div className="bg-white border border-stone-200 w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl max-h-[92dvh] overflow-y-auto p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 space-y-4">
            <div className="sm:hidden flex justify-center -mt-1 pb-1">
              <div className="w-10 h-1.5 rounded-full bg-stone-300" />
            </div>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-stone-900">
                  Enviar enlaces externos (Solo cliente)
                </h2>
                <p className="text-xs text-stone-600 mt-1">
                  El cliente accede en una app aislada sin acceso al Panel Admin ni a Mi Perfil.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQuickShareOpen(false)}
                aria-label="Cerrar ventana"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center text-stone-400 hover:text-stone-800 rounded-xl hover:bg-stone-100 -mr-1 -mt-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-1.5">
              <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">
                Solo Catálogo (para explorar y pedir)
              </p>
              <p className="text-xs font-mono-num text-stone-800 break-all select-all">
                {clientOnlyCatalogUrl}
              </p>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <a
                href={clientOnlyShareWhatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
              >
                <MessageCircle className="w-4 h-4" />
                Enviar por WhatsApp
              </a>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(clientOnlyCatalogUrl);
                  setQuickShareCopied(true);
                  setTimeout(() => setQuickShareCopied(false), 2000);
                }}
                className="min-h-[46px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-stone-800 bg-white border border-stone-300 rounded-xl hover:bg-stone-50 transition-colors"
              >
                {quickShareCopied ? (
                  <Check className="w-4 h-4 text-emerald-800" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
                {quickShareCopied ? 'Copiado' : 'Copiar catálogo'}
              </button>
            </div>

            <a
              href={clientOnlyCatalogUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Probar vista solo catálogo
            </a>

            <div className="pt-2 border-t border-stone-200 space-y-2.5">
              <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-1.5">
                <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">
                  Panel Cliente externo (aislado para pedidos y tickets)
                </p>
                <p className="text-xs font-mono-num text-stone-800 break-all select-all">
                  {externalClientPortalUrl}
                </p>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(externalClientPortalUrl);
                    setQuickPortalCopied(true);
                    setTimeout(() => setQuickPortalCopied(false), 2000);
                  }}
                  className="flex-1 min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-stone-800 bg-white border border-stone-300 rounded-xl hover:bg-stone-50 transition-colors"
                >
                  {quickPortalCopied ? (
                    <Check className="w-4 h-4 text-emerald-800" />
                  ) : (
                    <Copy className="w-4 h-4" />
                  )}
                  {quickPortalCopied ? 'Copiado' : 'Copiar Panel Cliente'}
                </button>
                <a
                  href={externalClientPortalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Abrir Panel Cliente
                </a>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Real-time Push Toast Alerts */}
      {toasts.length > 0 && (
        <div className="fixed bottom-20 md:bottom-5 right-4 sm:right-5 z-50 space-y-2 max-w-sm w-[calc(100%-2rem)] sm:w-full pointer-events-none">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className="pointer-events-auto bg-stone-900 text-white rounded-xl p-4 shadow-lg border border-stone-800 flex items-start justify-between gap-3"
            >
              <div className="flex items-start gap-3">
                <Bell className="w-4 h-4 text-emerald-400 mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold">{toast.title}</p>
                  <p className="text-xs text-stone-300 mt-0.5 leading-relaxed">{toast.body}</p>
                  {toast.actionLabel && toast.onAction && (
                    <button
                      type="button"
                      onClick={() => {
                        toast.onAction?.();
                        setToasts((prev) => prev.filter((t) => t.id !== toast.id));
                      }}
                      className="mt-2 inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-stone-950 bg-emerald-400 rounded-lg hover:bg-emerald-300 transition-colors"
                    >
                      {toast.actionLabel}
                    </button>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
                aria-label="Cerrar notificación"
                className="min-h-[32px] min-w-[32px] flex items-center justify-center text-stone-400 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
