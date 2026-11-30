import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  CreditCard,
  History,
  MessageCircle,
  Package,
  RefreshCw,
  Search,
  ShoppingBag,
  UserCheck,
} from 'lucide-react';
import type {
  CurrencyCode,
  CustomerOrderSummary,
  CustomerProfile,
  Order,
} from '../types.ts';
import { apiFetch, resolveAssetUrl } from '../lib/api.ts';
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
  saveLocalCustomerOrder,
  saveLocalCustomerProfile,
} from '../lib/localCustomerStore.ts';

interface CustomerPortalViewProps {
  initialClientCode?: string | null;
  activeSessionOrder?: Order | null;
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

export function CustomerPortalView({
  initialClientCode,
  activeSessionOrder,
  onStartNewOrderWithCustomer,
  onOpenOrderTracking,
  onReorderItems,
  onOpenCurrentSessionOrder,
  onGoToCatalog,
}: CustomerPortalViewProps) {
  const [codeInput, setCodeInput] = useState(initialClientCode || '');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [customer, setCustomer] = useState<CustomerProfile | null>(null);
  const [orders, setOrders] = useState<CustomerOrderSummary[]>([]);
  const [summary, setSummary] = useState<LookupSummary | null>(null);

  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'delivered'>('all');
  const [orderSearch, setOrderSearch] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);

  const lookupCustomer = useCallback(async (rawCode: string) => {
    const clean = rawCode.trim().toUpperCase();
    if (!clean) {
      setErrorMsg('Ingresa tu número de cliente único (ej. CLI-7K9P2M).');
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    const applyLocalFallback = () => {
      const localCustomer = findLocalCustomerProfile(clean);
      const localOrders = getLocalOrdersForCustomer(clean);
      if (localCustomer) {
        setCustomer(localCustomer);
        setOrders(localOrders);
        const totalSpentCents = localOrders
          .filter((o) => o.status !== 'cancelled')
          .reduce((acc, o) => acc + o.totalCents, 0);
        setSummary({
          orderCount: localOrders.length,
          totalSpentCents,
          currency: localOrders[0]?.currency || 'USD',
          lastOrderAt: localOrders[0]?.createdAt || null,
        });
        setCodeInput(localCustomer.clientCode);
        return true;
      }
      return false;
    };

    try {
      const res = await apiFetch(`/api/customers/${encodeURIComponent(clean)}`);
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json') || res.status >= 500) {
        if (applyLocalFallback()) return;
        setCustomer(null);
        setOrders([]);
        setSummary(null);
        setErrorMsg('No encontramos pedidos guardados para ese N° de cliente en este dispositivo.');
        return;
      }

      const data = (await res.json()) as {
        error?: string;
        customer?: CustomerProfile;
        orders?: CustomerOrderSummary[];
        summary?: LookupSummary;
      };

      if (!res.ok || !data.customer) {
        if (applyLocalFallback()) return;
        setCustomer(null);
        setOrders([]);
        setSummary(null);
        setErrorMsg(data.error || 'No pudimos encontrar pedidos para ese número de cliente.');
        return;
      }

      saveLocalCustomerProfile(data.customer);
      for (const ord of data.orders || []) {
        saveLocalCustomerOrder(ord, ord.trackingToken);
      }
      setCustomer(data.customer);
      setOrders(data.orders || []);
      setSummary(data.summary || null);
      setCodeInput(data.customer.clientCode);
    } catch {
      if (applyLocalFallback()) return;
      setCustomer(null);
      setOrders([]);
      setSummary(null);
      setErrorMsg('No pudimos encontrar pedidos para ese número de cliente en este dispositivo.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialClientCode) {
      setCodeInput(initialClientCode);
      void lookupCustomer(initialClientCode);
    }
  }, [initialClientCode, lookupCustomer]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void lookupCustomer(codeInput);
  }

  function handleCopyClientCode() {
    if (!customer) return;
    void navigator.clipboard.writeText(customer.clientCode);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  }

  const filteredOrders = useMemo(() => {
    return orders.filter((order) => {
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
        (order.managerCompany && order.managerCompany.toLowerCase().includes(q)) ||
        order.items.some((it) => it.name.toLowerCase().includes(q))
      );
    });
  }, [orders, statusFilter, orderSearch]);

  return (
    <section className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-10 pb-24 md:pb-12 space-y-6">
      {/* Header & Client Code Search Bar */}
      <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-8 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <p className="text-xs text-stone-500">
              Portal de Clientes · Consulta de historial y seguimiento
            </p>
            <h1 className="text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight mt-0.5 [text-wrap:balance]">
              Consulta tus pedidos anteriores
            </h1>
            <p className="text-sm text-stone-600 mt-1 max-w-2xl">
              Ingresa el <strong className="font-semibold text-stone-900">número de cliente único</strong> que se asignó al registrar tus datos de facturación para revisar tus compras, estados y comprobantes.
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

        <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-3">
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

        {errorMsg && (
          <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-xs font-medium text-rose-800">
            {errorMsg}
          </div>
        )}
      </div>

      {/* Empty / First-time Helper State */}
      {!customer && !loading && (
        <div className="bg-white border border-stone-200 rounded-2xl p-8 sm:p-10 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-stone-100 text-stone-600 flex items-center justify-center mx-auto">
            <History className="w-6 h-6" />
          </div>
          <div className="max-w-md mx-auto space-y-1.5">
            <h2 className="text-lg font-semibold text-stone-900">
              ¿Aún no tienes tu número de cliente?
            </h2>
            <p className="text-sm text-stone-600 leading-relaxed">
              Al elegir tu primer producto en el catálogo y cargar tus datos de facturación, el sistema te asigna automáticamente un código único (<span className="font-mono-num font-semibold text-stone-900">CLI-XXXXXX</span>) para consultar todo tu historial aquí.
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

      {/* Loaded Customer Profile & Order History */}
      {customer && summary && (
        <div className="space-y-6">
          {/* Customer Identity & 3-Column KPI Strip */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-5">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-stone-200">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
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
                </div>
                <h2 className="text-xl font-semibold text-stone-900">{customer.customerName}</h2>
                <p className="text-xs text-stone-600 font-mono-num">
                  RUC / Cédula: {customer.ruc} · WhatsApp: {customer.customerPhone}
                  {customer.shippingAddress ? ` · ${customer.shippingAddress}` : ''}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void lookupCustomer(customer.clientCode)}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-stone-700 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 transition-colors whitespace-nowrap"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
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
                  Revisa detalles, abre el seguimiento en tiempo real o repite cualquier compra anterior.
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
                  const statusMeta = ORDER_STATUS_META[order.status];
                  const canPayOnline =
                    order.paymentStatus === 'unpaid' &&
                    order.paymentMethod === 'stripe_card' &&
                    order.status !== 'cancelled';

                  const cleanManagerDigits = (order.managerWhatsapp || '').replace(/[^\d]/g, '');
                  const quickWaHref = cleanManagerDigits
                    ? `https://wa.me/${cleanManagerDigits}?text=${encodeURIComponent(
                        `Hola, soy ${customer.customerName} (Cliente ${customer.clientCode}). Consulto por mi pedido ${order.orderCode}.`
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

                      {/* Order Items */}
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
                                  {item.quantity} × {formatMoney(item.unitPriceCents, order.currency)}
                                </p>
                              </div>
                            </div>
                            <span className="text-xs font-semibold text-stone-900 font-mono-num shrink-0">
                              {formatMoney(item.lineTotalCents, order.currency)}
                            </span>
                          </div>
                        ))}
                      </div>

                      {/* Order Actions */}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => onOpenOrderTracking(order, false)}
                          className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-stone-900 rounded-xl hover:bg-stone-800 transition-colors whitespace-nowrap"
                        >
                          <span>Ver seguimiento</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => onReorderItems(customer, order)}
                          className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors whitespace-nowrap"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Volver a pedir</span>
                        </button>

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
