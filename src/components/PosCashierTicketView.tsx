import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Banknote,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  MessageCircle,
  Minus,
  Package,
  Plus,
  Printer,
  Receipt,
  Search,
  ShoppingBag,
  Trash2,
  UserCheck,
  Wallet,
} from 'lucide-react';
import type {
  Manager,
  Order,
  OrderItem,
  PaymentMethod,
  Product,
  PublicManagerProfile,
  SaleTicket,
  StoreConfig,
} from '../types.ts';
import { resolveAssetUrl } from '../lib/api.ts';
import { formatDateTime, formatMoney, ORDER_STATUS_META, PAYMENT_METHOD_LABELS } from '../lib/format.ts';
import {
  buildSaleTicketFromOrder,
  buildTicketWhatsappUrl,
  formatSaleTicketText,
  generateTicketNumber,
} from '../lib/saleTicket.ts';

interface PosCashierTicketViewProps {
  orders: Order[];
  products: Product[];
  config: StoreConfig;
  effectiveManager?: Manager | PublicManagerProfile | null;
  managers: Manager[];
  selectedOrderForCaja: Order | null;
  preloadNonce?: number;
  whatsappCloudConfigured: boolean;
  cashierName?: string;
  onSelectOrderForCaja: (order: Order) => void;
  onConfirmCajaCheckout: (params: {
    order: Order;
    items: OrderItem[];
    customerName: string;
    customerPhone: string;
    ruc: string;
    shippingAddress: string;
    paymentMethod: PaymentMethod;
    discountCents: number;
    cashReceivedCents?: number;
    note?: string;
    notifyWhatsapp: boolean;
  }) => Promise<{ order: Order; ticket: SaleTicket; whatsappUrl?: string } | null>;
}

function parseAmountInputToCents(raw: string): number {
  const normalized = raw.replace(',', '.').replace(/[^\d.]/g, '');
  const num = Number(normalized);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

function formatCentsForInput(cents: number, isZeroDecimal: boolean): string {
  if (!cents || cents <= 0) return '';
  const unit = cents / 100;
  return isZeroDecimal ? String(Math.round(unit)) : unit.toFixed(2);
}

export function PosCashierTicketView({
  orders,
  products,
  config,
  effectiveManager,
  managers,
  selectedOrderForCaja,
  preloadNonce = 0,
  whatsappCloudConfigured,
  cashierName,
  onSelectOrderForCaja,
  onConfirmCajaCheckout,
}: PosCashierTicketViewProps) {
  const [orderSearch, setOrderSearch] = useState('');
  const [queueFilter, setQueueFilter] = useState<'pending' | 'all' | 'ticketed'>('pending');

  // Editable POS Register State for the currently loaded order
  const [loadedOrderId, setLoadedOrderId] = useState<string | null>(null);
  const loadedNonceRef = useRef<number>(preloadNonce);
  const registerFormRef = useRef<HTMLFormElement>(null);
  const ticketPanelRef = useRef<HTMLDivElement>(null);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerRuc, setCustomerRuc] = useState('');
  const [shippingAddress, setShippingAddress] = useState('');
  const [editingCustomerInfo, setEditingCustomerInfo] = useState(false);

  const [posItems, setPosItems] = useState<OrderItem[]>([]);
  const [addProductId, setAddProductId] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash_on_delivery');
  const [discountInput, setDiscountInput] = useState('');
  const [cashReceivedInput, setCashReceivedInput] = useState('');
  const [ticketNote, setTicketNote] = useState('');
  const [notifyWhatsappOnSave, setNotifyWhatsappOnSave] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [emittedTicket, setEmittedTicket] = useState<SaleTicket | null>(null);
  const [copiedTicket, setCopiedTicket] = useState(false);

  const activeOrder = useMemo(() => {
    if (selectedOrderForCaja?.id) {
      return orders.find((o) => o?.id === selectedOrderForCaja.id) || selectedOrderForCaja;
    }
    return (
      orders.find((o) => o?.id && o.status !== 'cancelled' && o.paymentStatus !== 'paid') ||
      orders.find((o) => o?.id && o.status !== 'cancelled') ||
      null
    );
  }, [orders, selectedOrderForCaja]);

  // Populate POS register whenever a different order is loaded or preloadNonce advances
  useEffect(() => {
    if (!activeOrder) {
      setLoadedOrderId(null);
      setPosItems([]);
      setEmittedTicket(null);
      return;
    }
    const nonceChanged = loadedNonceRef.current !== preloadNonce;
    if (loadedOrderId === activeOrder.id && !nonceChanged) {
      if (activeOrder.ticketNumber && !emittedTicket) {
        const orderMgr =
          (activeOrder.managerId && managers.find((m) => m?.id === activeOrder.managerId)) ||
          effectiveManager;
        setEmittedTicket(
          activeOrder.saleTicket ||
            buildSaleTicketFromOrder({
              order: activeOrder,
              config,
              manager: orderMgr,
              cashierName,
            })
        );
      }
      return;
    }

    loadedNonceRef.current = preloadNonce;
    const isZeroDecimal = activeOrder.currency === 'PYG';
    setLoadedOrderId(activeOrder.id);
    setCustomerName(activeOrder.customerName || '');
    setCustomerPhone(activeOrder.customerPhone || '');
    setCustomerRuc(activeOrder.ruc || '');
    setShippingAddress(activeOrder.shippingAddress || '');
    setEditingCustomerInfo(false);
    setPosItems((activeOrder.items || []).map((it) => ({ ...it })));
    setPaymentMethod(activeOrder.paymentMethod || 'cash_on_delivery');
    setDiscountInput(formatCentsForInput(activeOrder.discountCents || 0, isZeroDecimal));
    setCashReceivedInput(formatCentsForInput(activeOrder.cashReceivedCents || 0, isZeroDecimal));
    setTicketNote(activeOrder.notes || '');
    setErrorMsg(null);
    setAddProductId(products.find((p) => p?.active && p?.id)?.id || '');

    const orderMgr =
      (activeOrder.managerId && managers.find((m) => m?.id === activeOrder.managerId)) ||
      effectiveManager;
    if (activeOrder.ticketNumber || activeOrder.paymentStatus === 'paid') {
      setEmittedTicket(
        activeOrder.saleTicket ||
          buildSaleTicketFromOrder({
            order: activeOrder,
            config,
            manager: orderMgr,
            cashierName,
          })
      );
    } else {
      setEmittedTicket(null);
    }
    if (nonceChanged && typeof window !== 'undefined') {
      window.setTimeout(() => {
        registerFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    }
  }, [
    activeOrder,
    loadedOrderId,
    preloadNonce,
    products,
    managers,
    effectiveManager,
    config,
    cashierName,
    emittedTicket,
  ]);

  const queueOrders = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    return orders.filter((ord) => {
      if (!ord?.id || ord.status === 'cancelled') return false;
      if (queueFilter === 'pending' && ord.paymentStatus === 'paid') return false;
      if (queueFilter === 'ticketed' && !ord.ticketNumber && ord.paymentStatus !== 'paid') {
        return false;
      }
      if (!q) return true;
      return (
        ord.orderCode.toLowerCase().includes(q) ||
        (ord.clientCode && ord.clientCode.toLowerCase().includes(q)) ||
        (ord.ticketNumber && ord.ticketNumber.toLowerCase().includes(q)) ||
        ord.customerName.toLowerCase().includes(q) ||
        ord.customerPhone.toLowerCase().includes(q)
      );
    });
  }, [orders, orderSearch, queueFilter]);

  const subtotalCents = useMemo(
    () =>
      posItems.reduce(
        (sum, item) => sum + Math.max(0, item.unitPriceCents * item.quantity),
        0
      ),
    [posItems]
  );

  const discountCents = useMemo(() => {
    const parsed = parseAmountInputToCents(discountInput);
    return Math.max(0, Math.min(subtotalCents, parsed));
  }, [discountInput, subtotalCents]);

  const totalCents = Math.max(0, subtotalCents - discountCents);

  const cashReceivedCents = useMemo(() => {
    if (paymentMethod !== 'cash_on_delivery') return undefined;
    const parsed = parseAmountInputToCents(cashReceivedInput);
    return parsed > 0 ? parsed : totalCents;
  }, [paymentMethod, cashReceivedInput, totalCents]);

  const changeCents = useMemo(() => {
    if (paymentMethod !== 'cash_on_delivery' || typeof cashReceivedCents !== 'number') return 0;
    return cashReceivedCents >= totalCents ? cashReceivedCents - totalCents : 0;
  }, [paymentMethod, cashReceivedCents, totalCents]);

  const previewTicket: SaleTicket | null = useMemo(() => {
    if (!activeOrder) return null;
    if (
      emittedTicket &&
      emittedTicket.orderId === activeOrder.id &&
      emittedTicket.totalCents === totalCents &&
      emittedTicket.items.length === posItems.length &&
      emittedTicket.paymentMethod === paymentMethod &&
      emittedTicket.customerName === (customerName.trim() || activeOrder.customerName) &&
      emittedTicket.customerPhone === (customerPhone.trim() || activeOrder.customerPhone) &&
      (emittedTicket.ruc || '') === customerRuc.trim() &&
      (emittedTicket.shippingAddress || '') ===
        (shippingAddress.trim() || activeOrder.shippingAddress)
    ) {
      return emittedTicket;
    }

    const orderMgr =
      (activeOrder.managerId && managers.find((m) => m?.id === activeOrder.managerId)) ||
      effectiveManager;

    const draftOrder: Order = {
      ...activeOrder,
      customerName: customerName.trim() || activeOrder.customerName,
      customerPhone: customerPhone.trim() || activeOrder.customerPhone,
      ruc: customerRuc.trim() || undefined,
      shippingAddress: shippingAddress.trim() || activeOrder.shippingAddress,
      items: posItems,
      totalCents,
      paymentMethod,
      discountCents,
      cashReceivedCents,
      changeCents,
      notes: ticketNote.trim() || undefined,
    };

    return buildSaleTicketFromOrder({
      order: draftOrder,
      config,
      manager: orderMgr,
      cashierName,
      ticketNumber:
        emittedTicket?.ticketNumber ||
        activeOrder.ticketNumber ||
        generateTicketNumber(activeOrder.orderCode),
      discountCents,
      cashReceivedCents,
      note: ticketNote.trim() || undefined,
    });
  }, [
    activeOrder,
    emittedTicket,
    totalCents,
    posItems,
    paymentMethod,
    managers,
    effectiveManager,
    customerName,
    customerPhone,
    customerRuc,
    shippingAddress,
    discountCents,
    cashReceivedCents,
    changeCents,
    ticketNote,
    config,
    cashierName,
  ]);

  function handleUpdateQty(productId: string, delta: number) {
    setPosItems((prev) =>
      prev.map((item) => {
        if (item.productId !== productId) return item;
        const nextQty = Math.max(1, Math.min(999, item.quantity + delta));
        return {
          ...item,
          quantity: nextQty,
          lineTotalCents: item.unitPriceCents * nextQty,
        };
      })
    );
  }

  function handleRemoveItem(productId: string) {
    if (posItems.length <= 1) {
      setErrorMsg('El ticket debe mantener al menos 1 artículo seleccionado.');
      return;
    }
    setErrorMsg(null);
    setPosItems((prev) => prev.filter((it) => it.productId !== productId));
  }

  function handleAddCatalogProduct() {
    const product = products.find((p) => p.id === addProductId);
    if (!product) return;
    setErrorMsg(null);
    setPosItems((prev) => {
      const existing = prev.find((it) => it.productId === product.id);
      if (existing) {
        return prev.map((it) =>
          it.productId === product.id
            ? {
                ...it,
                quantity: it.quantity + 1,
                lineTotalCents: it.unitPriceCents * (it.quantity + 1),
              }
            : it
        );
      }
      return [
        ...prev,
        {
          productId: product.id,
          name: product.name,
          imageUrl: product.imageUrl,
          unitPriceCents: product.priceCents,
          quantity: 1,
          lineTotalCents: product.priceCents,
        },
      ];
    });
  }

  async function handleCheckoutAndEmitTicket(e: React.FormEvent) {
    e.preventDefault();
    if (!activeOrder) return;
    if (posItems.length === 0) {
      setErrorMsg('Agrega al menos un artículo para emitir el ticket.');
      return;
    }
    if (customerName.trim().length < 2) {
      setErrorMsg('El nombre del cliente debe tener al menos 2 caracteres.');
      return;
    }
    if (customerPhone.trim().length < 7) {
      setErrorMsg('Ingresa un WhatsApp válido para poder reenviar el ticket al cliente.');
      return;
    }

    setErrorMsg(null);
    setSubmitting(true);
    try {
      const result = await onConfirmCajaCheckout({
        order: activeOrder,
        items: posItems,
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        ruc: customerRuc.trim(),
        shippingAddress: shippingAddress.trim() || activeOrder.shippingAddress || 'Retiro / WhatsApp',
        paymentMethod,
        discountCents,
        cashReceivedCents,
        note: ticketNote.trim() || undefined,
        notifyWhatsapp: notifyWhatsappOnSave,
      });
      if (result) {
        setEmittedTicket(result.ticket);
        if (typeof window !== 'undefined' && window.innerWidth < 1024) {
          window.setTimeout(() => {
            ticketPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
        }
      }
    } finally {
      setSubmitting(false);
    }
  }

  const isNewOrder = (ord: Order | null | undefined) =>
    Boolean(
      ord &&
        ord.status === 'pending_payment' &&
        ord.paymentStatus === 'unpaid' &&
        !ord.ticketNumber
    );

  const activeCurrency = activeOrder?.currency || config.currency;
  const isZeroDecimal = activeCurrency === 'PYG';
  const waTicketUrl = previewTicket
    ? previewTicket.whatsappUrl || buildTicketWhatsappUrl(previewTicket)
    : '#';
  const ticketLogoUrl =
    previewTicket?.companyLogoUrl || effectiveManager?.logoUrl || config.logoUrl;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN: Order Queue + POS Checkout Register */}
        <div className="lg:col-span-7 space-y-6 no-print">
          {/* 1. Received Orders Queue */}
          <div className="bg-white border border-stone-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base sm:text-lg font-semibold text-stone-900">
                  Cargar pedido recibido en Caja
                </h2>
                <p className="text-xs text-stone-500 mt-0.5">
                  Selecciona un pedido recibido para cobrar sus artículos y emitir el ticket al cliente.
                </p>
              </div>
              <div className="inline-flex items-center gap-1 p-1 bg-stone-100 rounded-xl self-start">
                {(
                  [
                    ['pending', 'Por cobrar'],
                    ['all', 'Todos'],
                    ['ticketed', 'Cobrados'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setQueueFilter(key)}
                    className={`min-h-[34px] px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                      queueFilter === key
                        ? 'bg-white text-stone-900 shadow-xs'
                        : 'text-stone-600 hover:text-stone-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={orderSearch}
                onChange={(e) => setOrderSearch(e.target.value)}
                placeholder="Buscar por pedido (PED-), ticket (TKT-), cliente o nombre..."
                className="w-full min-h-[42px] pl-10 pr-3 py-2 text-sm sm:text-xs bg-stone-50 border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
              />
            </div>

            {queueOrders.length === 0 ? (
              <div className="py-6 text-center border border-dashed border-stone-200 rounded-xl text-xs text-stone-500">
                No hay pedidos en esta vista.
              </div>
            ) : (
              <div className="max-h-60 overflow-y-auto divide-y divide-stone-100 border border-stone-200 rounded-xl">
                {queueOrders.map((ord) => {
                  const isActive = activeOrder?.id === ord.id;
                  const meta = ORDER_STATUS_META[ord.status];
                  return (
                    <button
                      key={ord.id}
                      type="button"
                      onClick={() => {
                        setLoadedOrderId(null);
                        onSelectOrderForCaja(ord);
                      }}
                      className={`w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 transition-colors ${
                        isActive ? 'bg-emerald-50/80' : 'hover:bg-stone-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span className="font-mono-num font-semibold text-stone-900">
                            {ord.orderCode}
                          </span>
                          {isNewOrder(ord) && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-300 text-[10px] font-semibold">
                              Pedido nuevo
                            </span>
                          )}
                          {ord.ticketNumber && (
                            <span className="font-mono-num text-[11px] font-medium text-emerald-900 bg-emerald-100/80 px-1.5 py-0.5 rounded">
                              {ord.ticketNumber}
                            </span>
                          )}
                          <span className="text-stone-400">·</span>
                          <span className="font-medium text-stone-800 truncate">
                            {ord.customerName}
                          </span>
                        </div>
                        <p className="text-[11px] text-stone-500 font-mono-num mt-0.5 truncate">
                          {ord.items.length} art. · {ord.customerPhone}
                          {ord.clientCode ? ` · ${ord.clientCode}` : ''}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-xs font-semibold font-mono-num text-stone-900">
                          {formatMoney(ord.totalCents, ord.currency)}
                        </p>
                        <p
                          className={`text-[11px] font-medium ${
                            ord.paymentStatus === 'paid' ? 'text-emerald-800' : meta.textClass
                          }`}
                        >
                          {ord.paymentStatus === 'paid' ? 'Cobrado' : 'Pendiente'}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 2. Loaded Order POS Register */}
          {!activeOrder ? (
            <div className="bg-white border border-stone-200 rounded-2xl p-10 text-center space-y-2">
              <ShoppingBag className="w-8 h-8 text-stone-400 mx-auto" />
              <p className="text-sm font-medium text-stone-900">
                No hay pedidos recibidos cargados en Caja
              </p>
              <p className="text-xs text-stone-500">
                Cuando recibas un pedido desde el catálogo, aparecerá arriba o podrás enviarlo directo con el botón «Facturar y generar ticket».
              </p>
            </div>
          ) : (
            <form
              ref={registerFormRef}
              onSubmit={handleCheckoutAndEmitTicket}
              className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-5 scroll-mt-20"
            >
              {/* Preloaded summary banner */}
              <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-950">
                <span>
                  Datos del cliente y {posItems.length}{' '}
                  {posItems.length === 1 ? 'producto precargado' : 'productos precargados'} listos
                  para facturar y reenviar por WhatsApp.
                </span>
                {isNewOrder(activeOrder) ? (
                  <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-300 text-[11px] font-semibold">
                    Pedido nuevo
                  </span>
                ) : activeOrder.ticketNumber ? (
                  <span className="font-mono-num inline-flex items-center px-2 py-0.5 rounded bg-white text-emerald-900 border border-emerald-300 text-[11px] font-semibold">
                    {activeOrder.ticketNumber} · PAGADO
                  </span>
                ) : null}
              </div>

              {/* Customer Header Block */}
              <div className="pb-4 border-b border-stone-200 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500 font-mono-num">
                      <span className="font-semibold text-stone-900">{activeOrder.orderCode}</span>
                      {activeOrder.clientCode && (
                        <>
                          <span>·</span>
                          <span className="text-emerald-900 font-semibold">
                            {activeOrder.clientCode}
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span>{formatDateTime(activeOrder.createdAt)}</span>
                    </div>
                    <h3 className="text-lg font-semibold text-stone-900 mt-1">
                      {customerName || activeOrder.customerName}
                    </h3>
                    <p className="text-xs text-stone-600 font-mono-num">
                      WhatsApp: {customerPhone || activeOrder.customerPhone}
                      {customerRuc ? ` · RUC/CI: ${customerRuc}` : ''}
                    </p>
                    <p className="text-xs text-stone-500 mt-0.5">{shippingAddress}</p>
                  </div>

                  <button
                    type="button"
                    onClick={() => setEditingCustomerInfo((prev) => !prev)}
                    className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-stone-700 bg-stone-100 rounded-lg hover:bg-stone-200 whitespace-nowrap"
                  >
                    <UserCheck className="w-3.5 h-3.5" />
                    {editingCustomerInfo ? 'Listo' : 'Editar datos cliente'}
                  </button>
                </div>

                {editingCustomerInfo && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 bg-stone-50 border border-stone-200 rounded-xl p-3.5">
                    <div>
                      <label className="block text-[11px] font-medium text-stone-700 mb-1">
                        Nombre / Razón social *
                      </label>
                      <input
                        type="text"
                        required
                        value={customerName}
                        onChange={(e) => setCustomerName(e.target.value)}
                        className="w-full min-h-[40px] px-3 py-1.5 text-xs border border-stone-200 rounded-lg bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-stone-700 mb-1">
                        RUC / Cédula
                      </label>
                      <input
                        type="text"
                        value={customerRuc}
                        onChange={(e) => setCustomerRuc(e.target.value)}
                        placeholder="Ej. 80098765-4"
                        className="w-full min-h-[40px] px-3 py-1.5 text-xs font-mono-num border border-stone-200 rounded-lg bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-stone-700 mb-1">
                        WhatsApp para reenviar ticket *
                      </label>
                      <input
                        type="tel"
                        required
                        value={customerPhone}
                        onChange={(e) => setCustomerPhone(e.target.value)}
                        className="w-full min-h-[40px] px-3 py-1.5 text-xs font-mono-num border border-stone-200 rounded-lg bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-stone-700 mb-1">
                        Dirección / Retiro
                      </label>
                      <input
                        type="text"
                        value={shippingAddress}
                        onChange={(e) => setShippingAddress(e.target.value)}
                        className="w-full min-h-[40px] px-3 py-1.5 text-xs border border-stone-200 rounded-lg bg-white"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Selected Articles Table */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-stone-500">
                    Artículos seleccionados ({posItems.length})
                  </h4>
                  <span className="text-xs font-mono-num text-stone-600">
                    Subtotal: {formatMoney(subtotalCents, activeCurrency)}
                  </span>
                </div>

                <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl overflow-hidden">
                  {posItems.map((item) => (
                    <div
                      key={item.productId}
                      className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {item.imageUrl ? (
                          <img
                            src={resolveAssetUrl(item.imageUrl)}
                            alt={item.name}
                            referrerPolicy="no-referrer"
                            className="w-10 h-10 rounded-lg object-cover bg-stone-100 shrink-0"
                          />
                        ) : (
                          <div className="w-10 h-10 rounded-lg bg-stone-100 flex items-center justify-center text-stone-400 shrink-0">
                            <Package className="w-4 h-4" />
                          </div>
                        )}
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-stone-900 truncate">
                            {item.name}
                          </p>
                          <p className="text-[11px] text-stone-500 font-mono-num">
                            {formatMoney(item.unitPriceCents, activeCurrency)} c/u
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0">
                        <div className="inline-flex items-center border border-stone-200 rounded-lg bg-stone-50">
                          <button
                            type="button"
                            onClick={() => handleUpdateQty(item.productId, -1)}
                            aria-label={`Restar cantidad de ${item.name}`}
                            className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-700 hover:bg-stone-200/70 rounded-l-lg"
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <span className="px-2.5 text-xs font-semibold font-mono-num text-stone-900">
                            {item.quantity}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleUpdateQty(item.productId, 1)}
                            aria-label={`Sumar cantidad de ${item.name}`}
                            className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-700 hover:bg-stone-200/70 rounded-r-lg"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <span className="min-w-[82px] text-right text-xs font-semibold font-mono-num text-stone-900">
                          {formatMoney(item.unitPriceCents * item.quantity, activeCurrency)}
                        </span>

                        <button
                          type="button"
                          onClick={() => handleRemoveItem(item.productId)}
                          aria-label={`Quitar ${item.name}`}
                          className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-rose-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Add Extra Product to Register */}
                {products.length > 0 && (
                  <div className="flex flex-col sm:flex-row gap-2">
                    <select
                      value={addProductId}
                      onChange={(e) => setAddProductId(e.target.value)}
                      className="flex-1 min-h-[40px] px-3 py-2 text-xs border border-stone-200 rounded-xl bg-stone-50"
                    >
                      {products
                        .filter((p) => p?.active && p?.id)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} — {formatMoney(p.priceCents, p.currency)}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      onClick={handleAddCatalogProduct}
                      className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Agregar artículo
                    </button>
                  </div>
                )}
              </div>

              {/* Payment Method, Discount & Cash Tendered */}
              <div className="pt-4 border-t border-stone-200 space-y-4">
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-2">
                    Forma de cobro en Caja
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {(
                      [
                        ['cash_on_delivery', 'Efectivo', Banknote],
                        ['whatsapp_transfer', 'Transferencia', Wallet],
                        ['stripe_card', 'Tarjeta / POS', CreditCard],
                      ] as const
                    ).map(([method, label, Icon]) => (
                      <button
                        key={method}
                        type="button"
                        onClick={() => setPaymentMethod(method)}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${
                          paymentMethod === method
                            ? 'bg-emerald-900 text-white border-emerald-900'
                            : 'bg-white text-stone-700 border-stone-200 hover:bg-stone-50'
                        }`}
                      >
                        <Icon className="w-4 h-4 shrink-0" />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Descuento ({activeCurrency})
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={discountInput}
                      onChange={(e) => setDiscountInput(e.target.value)}
                      placeholder={isZeroDecimal ? '0' : '0.00'}
                      className="w-full min-h-[42px] px-3.5 py-2 text-sm font-mono-num border border-stone-200 rounded-xl bg-stone-50 focus:outline-none focus:border-emerald-800"
                    />
                  </div>

                  {paymentMethod === 'cash_on_delivery' ? (
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-xs font-medium text-stone-700">
                          Efectivo recibido ({activeCurrency})
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            setCashReceivedInput(formatCentsForInput(totalCents, isZeroDecimal))
                          }
                          className="text-[11px] font-medium text-emerald-900 hover:underline"
                        >
                          Monto exacto
                        </button>
                      </div>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={cashReceivedInput}
                        onChange={(e) => setCashReceivedInput(e.target.value)}
                        placeholder={formatCentsForInput(totalCents, isZeroDecimal) || '0'}
                        className="w-full min-h-[42px] px-3.5 py-2 text-sm font-mono-num border border-stone-200 rounded-xl bg-stone-50 focus:outline-none focus:border-emerald-800"
                      />
                    </div>
                  ) : (
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Nota / Referencia del comprobante
                      </label>
                      <input
                        type="text"
                        value={ticketNote}
                        onChange={(e) => setTicketNote(e.target.value)}
                        placeholder="Ej. Comprobante #4821"
                        className="w-full min-h-[42px] px-3.5 py-2 text-sm border border-stone-200 rounded-xl bg-stone-50 focus:outline-none focus:border-emerald-800"
                      />
                    </div>
                  )}
                </div>

                {paymentMethod === 'cash_on_delivery' && (
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Nota del comprobante (opcional)
                    </label>
                    <input
                      type="text"
                      value={ticketNote}
                      onChange={(e) => setTicketNote(e.target.value)}
                      placeholder="Ej. Retiro en mostrador / Entrega con ticket"
                      className="w-full min-h-[40px] px-3.5 py-2 text-xs border border-stone-200 rounded-xl bg-stone-50 focus:outline-none focus:border-emerald-800"
                    />
                  </div>
                )}

                {/* Totals Bar */}
                <div className="bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-2 text-xs">
                  <div className="flex items-center justify-between text-stone-600">
                    <span>Subtotal artículos</span>
                    <span className="font-mono-num">
                      {formatMoney(subtotalCents, activeCurrency)}
                    </span>
                  </div>
                  {discountCents > 0 && (
                    <div className="flex items-center justify-between text-emerald-800">
                      <span>Descuento aplicado</span>
                      <span className="font-mono-num">
                        -{formatMoney(discountCents, activeCurrency)}
                      </span>
                    </div>
                  )}
                  <div className="pt-2 border-t border-stone-200 flex items-center justify-between text-base font-semibold text-stone-900">
                    <span>Total a cobrar</span>
                    <span className="font-mono-num text-emerald-900">
                      {formatMoney(totalCents, activeCurrency)}
                    </span>
                  </div>
                  {paymentMethod === 'cash_on_delivery' &&
                    typeof cashReceivedCents === 'number' &&
                    cashReceivedCents > totalCents && (
                      <div className="flex items-center justify-between text-xs font-semibold text-stone-700">
                        <span>Vuelto al cliente</span>
                        <span className="font-mono-num">
                          {formatMoney(changeCents, activeCurrency)}
                        </span>
                      </div>
                    )}
                </div>

                {whatsappCloudConfigured && (
                  <label className="flex items-center gap-2 text-xs text-stone-700">
                    <input
                      type="checkbox"
                      checked={notifyWhatsappOnSave}
                      onChange={(e) => setNotifyWhatsappOnSave(e.target.checked)}
                      className="accent-emerald-900"
                    />
                    <span>Enviar también el ticket automáticamente por WhatsApp Cloud API</span>
                  </label>
                )}

                {errorMsg && (
                  <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-2.5 text-xs font-medium text-rose-800">
                    {errorMsg}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
                >
                  <Receipt className="w-4 h-4" />
                  <span>
                    {submitting
                      ? 'Generando factura y ticket...'
                      : activeOrder.paymentStatus === 'paid' && activeOrder.ticketNumber
                        ? 'Actualizar factura y reemitir ticket'
                        : 'Facturar y generar ticket'}
                  </span>
                </button>
              </div>
            </form>
          )}
        </div>

        {/* RIGHT COLUMN: Printable Sale Ticket + WhatsApp Client Dispatch */}
        <div ref={ticketPanelRef} className="lg:col-span-5 space-y-4 scroll-mt-20">
          {!previewTicket ? (
            <div className="bg-white border border-stone-200 rounded-2xl p-8 text-center space-y-2 no-print">
              <Receipt className="w-8 h-8 text-stone-400 mx-auto" />
              <p className="text-sm font-medium text-stone-900">Vista previa del Ticket de Venta</p>
              <p className="text-xs text-stone-500">
                Carga un pedido en Caja para revisar el ticket con los datos del cliente y los artículos seleccionados.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Printable Receipt Card */}
              <div
                id="printable-sale-ticket"
                className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-4 shadow-2xs"
              >
                {/* Ticket Brand Header */}
                <div className="text-center border-b border-dashed border-stone-300 pb-4 space-y-1.5">
                  {ticketLogoUrl && (
                    <img
                      src={resolveAssetUrl(ticketLogoUrl)}
                      alt={previewTicket.companyName}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                      className="w-12 h-12 object-contain mx-auto rounded-lg"
                    />
                  )}
                  <h3 className="text-base font-bold text-stone-900 tracking-tight">
                    {previewTicket.companyName}
                  </h3>
                  {(previewTicket.companyRuc || previewTicket.companyWhatsapp) && (
                    <p className="text-[11px] font-mono-num text-stone-500">
                      {previewTicket.companyRuc ? `RUC: ${previewTicket.companyRuc}` : ''}
                      {previewTicket.companyRuc && previewTicket.companyWhatsapp ? ' · ' : ''}
                      {previewTicket.companyWhatsapp ? `Tel: ${previewTicket.companyWhatsapp}` : ''}
                    </p>
                  )}
                  <div className="pt-1 flex items-center justify-center gap-2 text-xs font-mono-num">
                    <span className="font-bold text-stone-900 uppercase">
                      Ticket {previewTicket.ticketNumber}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={`font-semibold ${
                        previewTicket.paymentStatus === 'paid'
                          ? 'text-emerald-800'
                          : 'text-amber-800'
                      }`}
                    >
                      {previewTicket.paymentStatus === 'paid' ? 'PAGADO' : 'BORRADOR'}
                    </span>
                  </div>
                  <p className="text-[11px] font-mono-num text-stone-500">
                    {formatDateTime(previewTicket.issuedAt)} · Pedido {previewTicket.orderCode}
                  </p>
                </div>

                {/* Customer Details */}
                <div className="text-xs space-y-1 border-b border-dashed border-stone-300 pb-3.5">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">
                    Datos del cliente
                  </p>
                  <p className="font-semibold text-stone-900">{previewTicket.customerName}</p>
                  <div className="text-stone-600 font-mono-num space-y-0.5">
                    {previewTicket.ruc && <p>RUC / CI: {previewTicket.ruc}</p>}
                    {previewTicket.clientCode && <p>N° Cliente: {previewTicket.clientCode}</p>}
                    {previewTicket.customerPhone && <p>WhatsApp: {previewTicket.customerPhone}</p>}
                  </div>
                  {previewTicket.shippingAddress && (
                    <p className="text-stone-600">Dir.: {previewTicket.shippingAddress}</p>
                  )}
                </div>

                {/* Line Items */}
                <div className="space-y-2 border-b border-dashed border-stone-300 pb-3.5">
                  <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-stone-500">
                    <span>Detalle de artículos</span>
                    <span>Importe</span>
                  </div>
                  <div className="space-y-2 text-xs">
                    {previewTicket.items.map((item) => (
                      <div key={item.productId} className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-medium text-stone-900">
                            {item.quantity}× {item.name}
                          </p>
                          <p className="text-[11px] font-mono-num text-stone-500">
                            {formatMoney(item.unitPriceCents, previewTicket.currency)} c/u
                          </p>
                        </div>
                        <span className="font-mono-num font-semibold text-stone-900 shrink-0">
                          {formatMoney(item.unitPriceCents * item.quantity, previewTicket.currency)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Totals */}
                <div className="space-y-1.5 text-xs">
                  {previewTicket.discountCents > 0 && (
                    <>
                      <div className="flex items-center justify-between text-stone-600">
                        <span>Subtotal</span>
                        <span className="font-mono-num">
                          {formatMoney(previewTicket.subtotalCents, previewTicket.currency)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-emerald-800">
                        <span>Descuento</span>
                        <span className="font-mono-num">
                          -{formatMoney(previewTicket.discountCents, previewTicket.currency)}
                        </span>
                      </div>
                    </>
                  )}
                  <div className="flex items-center justify-between text-base font-bold text-stone-900 pt-1">
                    <span>TOTAL</span>
                    <span className="font-mono-num">
                      {formatMoney(previewTicket.totalCents, previewTicket.currency)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-stone-600 pt-1">
                    <span>Método de pago</span>
                    <span className="font-medium">
                      {PAYMENT_METHOD_LABELS[previewTicket.paymentMethod]}
                    </span>
                  </div>
                  {previewTicket.paymentMethod === 'cash_on_delivery' &&
                    typeof previewTicket.cashReceivedCents === 'number' &&
                    previewTicket.cashReceivedCents > 0 && (
                      <>
                        <div className="flex items-center justify-between text-[11px] text-stone-600 font-mono-num">
                          <span>Recibido</span>
                          <span>
                            {formatMoney(previewTicket.cashReceivedCents, previewTicket.currency)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-stone-800 font-semibold font-mono-num">
                          <span>Vuelto</span>
                          <span>
                            {formatMoney(previewTicket.changeCents || 0, previewTicket.currency)}
                          </span>
                        </div>
                      </>
                    )}
                  {previewTicket.note && (
                    <p className="text-[11px] text-stone-500 pt-1">Nota: {previewTicket.note}</p>
                  )}
                </div>

                <div className="pt-3 border-t border-dashed border-stone-300 text-center text-[11px] text-stone-500">
                  ¡Gracias por su compra en {previewTicket.companyName}!
                </div>
              </div>

              {/* Ticket Dispatch & Print Actions */}
              <div className="bg-white border border-stone-200 rounded-2xl p-4 space-y-2.5 no-print">
                {previewTicket.paymentStatus === 'paid' && (
                  <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 text-[11px] font-medium text-emerald-950 flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                    <span>
                      Ticket <strong>{previewTicket.ticketNumber}</strong> generado con cliente y
                      productos precargados. Listo para reenviar por WhatsApp.
                    </span>
                  </div>
                )}

                <a
                  href={waTicketUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
                >
                  <MessageCircle className="w-4 h-4 shrink-0" />
                  <span>
                    {previewTicket.customerPhone
                      ? `Reenviar ticket por WhatsApp (${previewTicket.customerPhone})`
                      : 'Reenviar ticket por WhatsApp'}
                  </span>
                </a>

                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 transition-colors"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Imprimir ticket</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(formatSaleTicketText(previewTicket));
                      setCopiedTicket(true);
                      setTimeout(() => setCopiedTicket(false), 2000);
                    }}
                    className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 transition-colors"
                  >
                    {copiedTicket ? (
                      <Check className="w-3.5 h-3.5 text-emerald-700" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedTicket ? 'Ticket copiado' : 'Copiar ticket'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
