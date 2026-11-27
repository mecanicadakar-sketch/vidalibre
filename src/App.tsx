import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Bell,
  History,
  LayoutGrid,
  Package,
  Shield,
  ShoppingBag,
  User as UserIcon,
  X,
} from 'lucide-react';
import type {
  BillingProfile,
  CustomerOrderSummary,
  CustomerProfile,
  IntegrationsStatus,
  Manager,
  Order,
  Product,
  PublicManagerProfile,
  RealtimeNotification,
  StoreConfig,
  WhatsAppMessageLog,
} from './types.ts';
import { auth } from './lib/firebase.ts';
import { loadAuthenticatedCatalogFromFirestore } from './lib/firestoreSync.ts';
import { registerServiceWorker, showLocalBrowserNotification } from './lib/realtime.ts';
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
  storeName: 'Vida Libre Catalogo',
  whatsappNumber: '+595975635770',
  currency: 'USD',
  welcomeMessage:
    'Hola, te compartimos nuestro catálogo actualizado. Selecciona tus productos y confirma tu pedido al instante.',
  updatedAt: new Date().toISOString(),
};

interface ToastAlert {
  id: string;
  title: string;
  body: string;
}

export default function App() {
  const [view, setView] = useState<AppView>('catalog');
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
  const [customerOrder, setCustomerOrder] = useState<Order | null>(null);
  const [customerOrderToken, setCustomerOrderToken] = useState<string | null>(null);
  const [customerWhatsappUrl, setCustomerWhatsappUrl] = useState<string | null>(null);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);

  // Auth & Admin Live State
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [managerToken, setManagerToken] = useState<string | null>(null);
  const [adminOrders, setAdminOrders] = useState<Order[]>([]);
  const [adminManagers, setAdminManagers] = useState<Manager[]>([]);
  const [adminLogs, setAdminLogs] = useState<WhatsAppMessageLog[]>([]);
  const [adminNotifications, setAdminNotifications] = useState<RealtimeNotification[]>([]);

  // Live Toast Queue
  const [toasts, setToasts] = useState<ToastAlert[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  const pushToast = useCallback((title: string, body: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [{ id, title, body }, ...prev].slice(0, 3));
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 6500);
  }, []);

  const loadPublicCatalog = useCallback(async () => {
    try {
      const cfgUrl = activeManagerId
        ? `/api/config?gerente=${encodeURIComponent(activeManagerId)}`
        : '/api/config';
      const [cfgRes, prodRes, intRes] = await Promise.all([
        fetch(cfgUrl),
        fetch('/api/products'),
        fetch('/api/integrations/status'),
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
      if (intRes.ok && (intRes.headers.get('content-type') || '').includes('application/json')) {
        const intData = (await intRes.json()) as IntegrationsStatus;
        setIntegrations(intData);
      }

      if (!loadedFromApi && auth.currentUser) {
        const fsCatalog = await loadAuthenticatedCatalogFromFirestore(DEFAULT_CONFIG);
        setConfig(fsCatalog.config);
        if (fsCatalog.products.length > 0) {
          setProducts(fsCatalog.products);
        }
      }
    } catch {
      if (auth.currentUser) {
        const fsCatalog = await loadAuthenticatedCatalogFromFirestore(DEFAULT_CONFIG).catch(
          () => null
        );
        if (fsCatalog) {
          setConfig(fsCatalog.config);
          if (fsCatalog.products.length > 0) {
            setProducts(fsCatalog.products);
          }
        }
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

    if (vista === 'admin') {
      setView('admin');
    } else if (vista === 'perfil') {
      setView('profile');
    } else if (vista === 'cliente' || clienteParam) {
      if (clienteParam) setActiveClientCode(clienteParam);
      setView('customer');
    } else if (pedidoId && token) {
      setCustomerOrderToken(token);
      setView('tracking');

      const fetchOrder = async () => {
        if (sessionId) {
          const verifyRes = await fetch(
            `/api/payments/verify-session?orderId=${encodeURIComponent(pedidoId)}&token=${encodeURIComponent(token)}&session_id=${encodeURIComponent(sessionId)}`
          );
          if (verifyRes.ok) {
            const verified = (await verifyRes.json()) as { paid?: boolean; order?: Order };
            if (verified.order) {
              setCustomerOrder(verified.order);
              if (verified.paid) {
                pushToast('Pago verificado', `Tu pedido ${verified.order.orderCode} fue confirmado.`);
              }
              return;
            }
          }
        }

        const res = await fetch(
          `/api/orders/${encodeURIComponent(pedidoId)}?token=${encodeURIComponent(token)}`
        );
        if (res.ok) {
          const data = (await res.json()) as { order: Order };
          setCustomerOrder(data.order);
        }
      };

      void fetchOrder();
    }

    let authSettled = false;
    const authFallbackTimer = window.setTimeout(() => {
      if (!authSettled) {
        setAuthReady(true);
      }
    }, 3500);

    const unsub = onAuthStateChanged(
      auth,
      (firebaseUser) => {
        authSettled = true;
        window.clearTimeout(authFallbackTimer);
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
  }, [loadPublicCatalog, pushToast]);

  // Real-time WebSocket Connection
  useEffect(() => {
    let closedByCleanup = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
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
            const newOrder = msg.payload as Order;
            setAdminOrders((prev) =>
              prev.some((o) => o.id === newOrder.id) ? prev : [newOrder, ...prev]
            );
          } else if (msg.event === 'order:updated') {
            const updatedOrder = msg.payload as Order;
            setAdminOrders((prev) =>
              prev.map((o) => (o.id === updatedOrder.id ? updatedOrder : o))
            );
            setCustomerOrder((prev) =>
              prev && prev.id === updatedOrder.id ? updatedOrder : prev
            );
          } else if (msg.event === 'whatsapp:message') {
            const log = msg.payload as WhatsAppMessageLog;
            setAdminLogs((prev) =>
              prev.some((l) => l.id === log.id) ? prev : [log, ...prev]
            );
          } else if (msg.event === 'notification:push') {
            const notif = msg.payload as RealtimeNotification;
            if (notif.role === 'admin') {
              setAdminNotifications((prev) =>
                prev.some((n) => n.id === notif.id) ? prev : [notif, ...prev]
              );
            }
            pushToast(notif.title, notif.body);
            showLocalBrowserNotification(notif.title, notif.body);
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
  }, [user, managerToken, customerOrder?.id, customerOrderToken, pushToast]);

  const cartCount = useMemo(
    () => cart.reduce((sum, entry) => sum + entry.quantity, 0),
    [cart]
  );

  const cartQuantities = useMemo(() => {
    const map: Record<string, number> = {};
    for (const entry of cart) {
      map[entry.product.id] = entry.quantity;
    }
    return map;
  }, [cart]);

  function addItemToCart(product: Product, quantity = 1) {
    setCart((prev) => {
      const existing = prev.find((item) => item.product.id === product.id);
      if (existing) {
        return prev.map((item) =>
          item.product.id === product.id
            ? { ...item, quantity: Math.min(product.stock, item.quantity + quantity) }
            : item
        );
      }
      return [...prev, { product, quantity: Math.min(product.stock, quantity) }];
    });
    pushToast('Producto seleccionado', `${quantity}× ${product.name}`);
  }

  function handleSelectProduct(product: Product, quantity = 1) {
    if (!billingProfile) {
      setPendingProduct({ product, quantity });
      setBillingModalOpen(true);
      return;
    }
    addItemToCart(product, quantity);
  }

  function handleSaveBillingProfile(profile: BillingProfile) {
    setBillingProfile(profile);
    if (profile.clientCode) {
      setActiveClientCode(profile.clientCode);
    }
    setBillingModalOpen(false);
    if (pendingProduct) {
      addItemToCart(pendingProduct.product, pendingProduct.quantity);
      setPendingProduct(null);
      pushToast(
        profile.clientCode
          ? `Cliente ${profile.clientCode} · Pedido ${profile.orderCode}`
          : `Pedido ${profile.orderCode} habilitado`,
        'Ya puedes seguir seleccionando productos.'
      );
    } else {
      pushToast(
        'Datos guardados',
        profile.clientCode
          ? `N° de Cliente asignado: ${profile.clientCode}`
          : `Facturación lista para ${profile.customerName}`
      );
    }
  }

  function handleUpdateCartQty(productId: string, quantity: number) {
    if (quantity <= 0) {
      setCart((prev) => prev.filter((item) => item.product.id !== productId));
      return;
    }
    setCart((prev) =>
      prev.map((item) =>
        item.product.id === productId
          ? { ...item, quantity: Math.min(item.product.stock, quantity) }
          : item
      )
    );
  }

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

    const newUrl = `/?pedido=${encodeURIComponent(payload.order.id)}&token=${encodeURIComponent(payload.accessToken)}`;
    window.history.replaceState({}, '', newUrl);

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
      const res = await fetch('/api/orders/new-code');
      if (res.ok) {
        const meta = (await res.json()) as { orderCode: string; billingDate: string };
        orderCode = meta.orderCode || orderCode;
        billingDate = meta.billingDate || billingDate;
      }
    } catch {
      // Fallback code already initialized
    }
    return {
      clientCode: customer.clientCode,
      orderCode,
      billingDate,
      customerName: customer.customerName,
      customerPhone: customer.customerPhone,
      ruc: customer.ruc,
      shippingAddress: customer.shippingAddress,
      customerEmail: customer.customerEmail,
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
    for (const item of pastOrder.items) {
      const liveProduct = products.find((p) => p.id === item.productId && p.active && p.stock > 0);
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
    setCustomerOrder(order);
    setCustomerOrderToken(order.trackingToken);
    if (order.clientCode) {
      setActiveClientCode(order.clientCode);
    }
    setCustomerWhatsappUrl(null);
    setView('tracking');
    if (openPayment) {
      setPaymentModalOpen(true);
    }
  }

  const handleSyncDashboardData = useCallback(
    (data: {
      orders: Order[];
      products: Product[];
      config: StoreConfig;
      managers?: Manager[];
      whatsappLogs: WhatsAppMessageLog[];
      notifications: RealtimeNotification[];
    }) => {
      setAdminOrders(data.orders);
      setProducts(data.products);
      setConfig(data.config);
      if (data.managers) setAdminManagers(data.managers);
      setAdminLogs(data.whatsappLogs);
      setAdminNotifications(data.notifications);
    },
    []
  );

  const displayedStoreName = activeManager?.companyName || config.storeName;
  const displayedWhatsapp = activeManager?.whatsappNumber || config.whatsappNumber;
  const isVidaLibreBrand = /^vida\s+libre/i.test(displayedStoreName.trim());
  const vidaLibreSubtitle = isVidaLibreBrand
    ? displayedStoreName.trim().replace(/^vida\s+libre\s*/i, '').trim() || 'Catalogo'
    : '';

  return (
    <div className="min-h-screen flex flex-col bg-stone-50 text-stone-900">
      {/* Compact Mobile Top App Bar (< md) & 3-Zone Desktop Top Bar (>= md) */}
      <header className="sticky top-0 z-40 min-h-16 md:min-h-0 bg-white/95 backdrop-blur-md border-b border-stone-200 flex items-center">
        <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 py-2 md:py-3 flex items-center justify-between gap-4 md:gap-8">
          {/* Zone 1: Brand logo + wordmark */}
          <button
            type="button"
            onClick={() => {
              setHighlightedProductIds(undefined);
              setView('catalog');
            }}
            className="inline-flex items-center gap-3 font-display tracking-tight whitespace-nowrap shrink-0 text-left max-w-[64vw] sm:max-w-none"
          >
            <img
              src="/brand-logo.png"
              alt={displayedStoreName}
              className="w-11 h-11 md:w-16 md:h-16 object-contain shrink-0"
            />
            {isVidaLibreBrand ? (
              <span className="flex flex-col leading-none">
                <span className="text-xl md:text-2xl font-bold tracking-tight">
                  <span className="text-emerald-700">Vida</span>{' '}
                  <span className="text-orange-500">Libre</span>
                </span>
                <span className="text-[11px] md:text-xs font-semibold tracking-[0.22em] uppercase text-blue-600 mt-1">
                  {vidaLibreSubtitle}
                </span>
              </span>
            ) : (
              <span className="text-lg md:text-xl font-bold text-stone-900 truncate">
                {displayedStoreName}
              </span>
            )}
          </button>

          {/* Zone 2: Desktop single-line nav links */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-stone-600">
            <button
              type="button"
              onClick={() => setView('catalog')}
              className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                view === 'catalog' ? 'text-stone-900 underline underline-offset-4' : ''
              }`}
            >
              Catálogo
            </button>
            <button
              type="button"
              onClick={() => setView('customer')}
              className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                view === 'customer' ? 'text-stone-900 underline underline-offset-4' : ''
              }`}
            >
              Panel Cliente
            </button>
            <button
              type="button"
              onClick={() => setView('tracking')}
              className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                view === 'tracking' ? 'text-stone-900 underline underline-offset-4' : ''
              }`}
            >
              Mi Pedido
            </button>
            <button
              type="button"
              onClick={() => setView('profile')}
              className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                view === 'profile' ? 'text-stone-900 underline underline-offset-4' : ''
              }`}
            >
              Mi Perfil
            </button>
            <button
              type="button"
              onClick={() => setView('admin')}
              className={`transition-colors whitespace-nowrap shrink-0 hover:text-stone-900 ${
                view === 'admin' ? 'text-stone-900 underline underline-offset-4' : ''
              }`}
            >
              Panel Admin
            </button>
          </nav>

          {/* Zone 3: 1 Primary Action */}
          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="min-h-[40px] inline-flex items-center gap-2 px-3.5 md:px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl md:rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
            >
              <ShoppingBag className="w-4 h-4" />
              <span>Carrito ({cartCount})</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Viewport */}
      <main className="flex-1">
        {view === 'catalog' && (
          <CatalogView
            config={config}
            activeManager={activeManager}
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
            onOpenCustomerPortal={() => setView('customer')}
          />
        )}

        {view === 'customer' && (
          <CustomerPortalView
            initialClientCode={activeClientCode}
            activeSessionOrder={customerOrder}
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
            onOpenCustomerPortal={(code) => {
              if (code) setActiveClientCode(code);
              setView('customer');
            }}
          />
        )}

        {view === 'profile' && (
          <ProfilePreferencesView
            user={user}
            authReady={authReady}
            onNotifyToast={pushToast}
          />
        )}

        {view === 'admin' && (
          <AdminDashboardView
            user={user}
            authReady={authReady}
            managerToken={managerToken}
            onManagerTokenChange={setManagerToken}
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
            onOpenProfilePreferences={() => setView('profile')}
            onSyncDashboardData={handleSyncDashboardData}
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
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-16 bg-white/95 backdrop-blur-md border-t border-stone-200 grid grid-cols-5 items-center"
      >
        <button
          type="button"
          onClick={() => setView('catalog')}
          className={`min-h-[44px] h-full flex flex-col items-center justify-center gap-1 ${
            view === 'catalog' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
          }`}
        >
          <LayoutGrid className="w-5 h-5" />
          <span className="text-[11px] leading-none">Catálogo</span>
        </button>

        <button
          type="button"
          onClick={() => setView('customer')}
          className={`min-h-[44px] h-full flex flex-col items-center justify-center gap-1 ${
            view === 'customer' || view === 'tracking'
              ? 'text-emerald-900 font-semibold'
              : 'text-stone-500'
          }`}
        >
          <History className="w-5 h-5" />
          <span className="text-[11px] leading-none">Mis Pedidos</span>
        </button>

        <button
          type="button"
          onClick={() => setCartOpen(true)}
          className="min-h-[44px] h-full flex flex-col items-center justify-center gap-1 text-stone-700"
        >
          <ShoppingBag className="w-5 h-5 text-emerald-900" />
          <span className="text-[11px] leading-none font-medium font-mono-num">
            Enviar ({cartCount})
          </span>
        </button>

        <button
          type="button"
          onClick={() => setView('profile')}
          className={`min-h-[44px] h-full flex flex-col items-center justify-center gap-1 ${
            view === 'profile' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
          }`}
        >
          <UserIcon className="w-5 h-5" />
          <span className="text-[11px] leading-none">Perfil</span>
        </button>

        <button
          type="button"
          onClick={() => setView('admin')}
          className={`min-h-[44px] h-full flex flex-col items-center justify-center gap-1 ${
            view === 'admin' ? 'text-emerald-900 font-semibold' : 'text-stone-500'
          }`}
        >
          <Shield className="w-5 h-5" />
          <span className="text-[11px] leading-none">Admin</span>
        </button>
      </nav>

      {/* Billing Setup Modal (triggered on first product selection) */}
      <BillingSetupModal
        open={billingModalOpen}
        initialProfile={billingProfile}
        pendingProduct={pendingProduct}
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
        activeManager={activeManager}
        storeConfig={config}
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
                <div>
                  <p className="text-xs font-semibold">{toast.title}</p>
                  <p className="text-xs text-stone-300 mt-0.5">{toast.body}</p>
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
