import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  CreditCard,
  MessageCircle,
  Minus,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BillingProfile,
  CurrencyCode,
  Order,
  PaymentMethod,
  Product,
  PublicManagerProfile,
  StoreConfig,
} from '../types.ts';
import { apiFetch, resolveAssetUrl } from '../lib/api.ts';
import { formatDateTime, formatMoney } from '../lib/format.ts';
import {
  createPublicCustomerInFirestore,
  createPublicOrderInFirestore,
} from '../lib/firestoreSync.ts';
import {
  saveLocalCustomerOrder,
  saveLocalCustomerProfile,
} from '../lib/localCustomerStore.ts';
import { CustomerLocationPicker } from './CustomerLocationPicker.tsx';

export interface CartEntry {
  product: Product;
  quantity: number;
}

interface CartCheckoutDrawerProps {
  open: boolean;
  currency: CurrencyCode;
  items: CartEntry[];
  billingProfile: BillingProfile | null;
  activeManager?: PublicManagerProfile | null;
  storeConfig?: StoreConfig;
  mapsQuotaExceeded?: boolean;
  onClose: () => void;
  onUpdateQty: (productId: string, quantity: number) => void;
  onRemoveItem: (productId: string) => void;
  onOrderCreated: (payload: {
    order: Order;
    accessToken: string;
    trackingUrl: string;
    whatsappOrderUrl: string;
  }) => void;
}

export function CartCheckoutDrawer({
  open,
  currency,
  items,
  billingProfile,
  activeManager,
  storeConfig,
  mapsQuotaExceeded = false,
  onClose,
  onUpdateQty,
  onRemoveItem,
  onOrderCreated,
}: CartCheckoutDrawerProps) {
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [ruc, setRuc] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [shippingAddress, setShippingAddress] = useState('');
  const [locationUrl, setLocationUrl] = useState('');
  const [locationLat, setLocationLat] = useState<number | undefined>(undefined);
  const [locationLng, setLocationLng] = useState<number | undefined>(undefined);
  const [notes, setNotes] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('whatsapp_transfer');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [showCustomerFields, setShowCustomerFields] = useState(!billingProfile);

  useEffect(() => {
    if (!billingProfile) return;
    setCustomerName(billingProfile.customerName);
    setCustomerPhone(billingProfile.customerPhone);
    setRuc(billingProfile.ruc);
    if (billingProfile.shippingAddress) {
      setShippingAddress(billingProfile.shippingAddress);
    }
    if (billingProfile.customerEmail) {
      setCustomerEmail(billingProfile.customerEmail);
    }
    setLocationUrl(billingProfile.locationUrl || '');
    setLocationLat(billingProfile.locationLat);
    setLocationLng(billingProfile.locationLng);
    setShowCustomerFields(false);
  }, [billingProfile, open]);

  if (!open) return null;

  const subtotalCents = items.reduce(
    (sum, item) => sum + item.product.priceCents * item.quantity,
    0
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (items.length === 0) return;

    setSubmitting(true);
    setErrorMessage(null);
    const cleanLocationUrl = locationUrl.trim() || undefined;
    const completeFallbackOrder = async () => {
      const now = new Date().toISOString();
      const orderId = `ord_${Math.random().toString(36).slice(2, 10)}`;
      const orderCode =
        billingProfile?.orderCode || `PED-${Math.floor(1000 + Math.random() * 9000)}`;
      const clientCode =
        billingProfile?.clientCode ||
        `CLI-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const orderItems = items.map((entry) => ({
        productId: entry.product.id,
        name: entry.product.name,
        quantity: entry.quantity,
        unitPriceCents: entry.product.priceCents,
        lineTotalCents: entry.product.priceCents * entry.quantity,
        imageUrl: entry.product.imageUrl,
      }));
      const fallbackOrder: Order = {
        id: orderId,
        orderCode,
        clientCode,
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        ruc: ruc.trim() || undefined,
        billingDate: billingProfile?.billingDate || now,
        managerId: activeManager?.id,
        managerUid: activeManager?.managerUid,
        managerName: activeManager?.managerName,
        managerCompany: activeManager?.companyName,
        managerWhatsapp: activeManager?.whatsappNumber,
        customerEmail: customerEmail.trim() || undefined,
        shippingAddress: shippingAddress.trim() || 'A coordinar por WhatsApp',
        locationUrl: cleanLocationUrl,
        locationLat,
        locationLng,
        notes: notes.trim() || undefined,
        items: orderItems,
        totalCents: subtotalCents,
        currency,
        status: 'pending_payment',
        paymentMethod,
        paymentStatus: 'unpaid',
        whatsappDispatched: false,
        timeline: [
          {
            status: 'pending_payment',
            label: 'Pendiente de pago',
            timestamp: now,
            note: 'Pedido registrado desde el catálogo',
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      const customerProfile = {
        clientCode,
        customerName: fallbackOrder.customerName,
        customerPhone: fallbackOrder.customerPhone,
        ruc: fallbackOrder.ruc || '',
        shippingAddress: fallbackOrder.shippingAddress,
        customerEmail: fallbackOrder.customerEmail,
        locationUrl: cleanLocationUrl,
        locationLat,
        locationLng,
        createdAt: now,
        updatedAt: now,
      };
      saveLocalCustomerProfile(customerProfile);
      const persistedInCloud = await createPublicOrderInFirestore(fallbackOrder);
      if (!persistedInCloud) {
        setErrorMessage(
          'No se pudo registrar el pedido en la base de datos. Verifica tu conexión e inténtalo nuevamente.'
        );
        return;
      }
      saveLocalCustomerOrder(fallbackOrder, `tok_${orderId}`);
      void createPublicCustomerInFirestore(customerProfile);

      const targetWa = (
        activeManager?.whatsappNumber ||
        storeConfig?.whatsappNumber ||
        '+595975635770'
      ).replace(/[^\d]/g, '');
      const lines = [
        `Hola *${activeManager?.companyName || storeConfig?.storeName || 'Venta Libre Catalogo'}*, confirmo mi pedido *${orderCode}*:`,
        `• Cliente: ${fallbackOrder.customerName} (${clientCode})`,
        fallbackOrder.ruc ? `• RUC / Doc: ${fallbackOrder.ruc}` : '',
        `• Teléfono: ${fallbackOrder.customerPhone}`,
        `• Dirección: ${fallbackOrder.shippingAddress}`,
        cleanLocationUrl ? `• Ubicación Google Maps: ${cleanLocationUrl}` : '',
        '',
        '*Productos seleccionados:*',
        ...orderItems.map(
          (it) =>
            `- ${it.quantity}× ${it.name} — ${formatMoney(it.lineTotalCents, currency)}`
        ),
        '',
        `*Total: ${formatMoney(subtotalCents, currency)}*`,
        fallbackOrder.notes ? `Nota: ${fallbackOrder.notes}` : '',
      ].filter(Boolean);
      const whatsappOrderUrl = `https://wa.me/${targetWa}?text=${encodeURIComponent(
        lines.join('\n')
      )}`;
      onOrderCreated({
        order: fallbackOrder,
        accessToken: `tok_${orderId}`,
        trackingUrl: `/?pedido=${encodeURIComponent(orderId)}&token=${encodeURIComponent(`tok_${orderId}`)}`,
        whatsappOrderUrl,
      });
    };

    try {
      const response = await apiFetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientCode: billingProfile?.clientCode || undefined,
          orderCode: billingProfile?.orderCode,
          billingDate: billingProfile?.billingDate,
          managerId: activeManager?.id || undefined,
          managerUid: activeManager?.managerUid || undefined,
          currency,
          customerName,
          customerPhone,
          ruc: ruc || undefined,
          customerEmail: customerEmail || undefined,
          shippingAddress: shippingAddress || undefined,
          locationUrl: cleanLocationUrl,
          locationLat,
          locationLng,
          notes: notes || undefined,
          paymentMethod,
          items: items.map((entry) => ({
            productId: entry.product.id,
            quantity: entry.quantity,
            name: entry.product.name,
            unitPriceCents: entry.product.priceCents,
            imageUrl: entry.product.imageUrl,
          })),
        }),
      });

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json') || response.status === 404 || response.status >= 500) {
        await completeFallbackOrder();
        return;
      }

      const data = (await response.json()) as {
        error?: string;
        order?: Order;
        accessToken?: string;
        trackingUrl?: string;
        whatsappOrderUrl?: string;
        persistedToFirestore?: boolean;
      };

      if (!response.ok || !data.order || !data.accessToken) {
        if (response.status >= 400 && response.status < 500 && data.error) {
          setErrorMessage(data.error);
          return;
        }
        await completeFallbackOrder();
        return;
      }

      if (data.order.clientCode) {
        const syncedCustomer = {
          clientCode: data.order.clientCode,
          customerName: data.order.customerName,
          customerPhone: data.order.customerPhone,
          ruc: data.order.ruc || '',
          shippingAddress: data.order.shippingAddress,
          customerEmail: data.order.customerEmail,
          locationUrl: data.order.locationUrl,
          locationLat: data.order.locationLat,
          locationLng: data.order.locationLng,
          createdAt: data.order.createdAt,
          updatedAt: data.order.updatedAt,
        };
        saveLocalCustomerProfile(syncedCustomer);
        void createPublicCustomerInFirestore(syncedCustomer);
      }
      saveLocalCustomerOrder(data.order, data.accessToken);
      if (!data.persistedToFirestore) {
        await createPublicOrderInFirestore({
          ...data.order,
          managerUid: data.order.managerUid || activeManager?.managerUid,
        }).catch(() => false);
      }
      onOrderCreated({
        order: data.order,
        accessToken: data.accessToken,
        trackingUrl: data.trackingUrl || '',
        whatsappOrderUrl: data.whatsappOrderUrl || '',
      });
    } catch {
      await completeFallbackOrder();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-stretch justify-end bg-stone-950/50 backdrop-blur-xs">
      <div className="w-full md:max-w-lg bg-white rounded-t-3xl md:rounded-none max-h-[94dvh] md:max-h-full md:h-full flex flex-col border-t md:border-t-0 md:border-l border-stone-200 overflow-hidden">
        {/* Mobile grab handle */}
        <div className="md:hidden pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1.5 rounded-full bg-stone-300" />
        </div>

        <div className="px-4 sm:px-6 py-3 sm:py-4 border-b border-stone-200 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base sm:text-lg font-semibold text-stone-900 truncate">
              Resumen del pedido {billingProfile ? `· ${billingProfile.orderCode}` : ''}
            </h2>
            <p className="text-xs text-stone-500 mt-0.5 truncate">
              {billingProfile
                ? `${billingProfile.clientCode ? `Cliente ${billingProfile.clientCode} · ` : ''}${formatDateTime(billingProfile.billingDate)}`
                : 'Envío inmediato al panel administrativo y WhatsApp'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar carrito"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-500 hover:text-stone-900 rounded-xl hover:bg-stone-100 -mr-2 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-5 space-y-5 sm:space-y-6">
          {items.length === 0 ? (
            <div className="py-16 text-center">
              <p className="text-sm font-medium text-stone-900">Tu selección está vacía</p>
              <p className="text-xs text-stone-500 mt-1">
                Elige productos del catálogo para iniciar tu pedido.
              </p>
            </div>
          ) : (
            <>
              {/* Selected Items */}
              <div className="divide-y divide-stone-100 border border-stone-200 rounded-2xl">
                {items.map(({ product, quantity }) => (
                  <div
                    key={product.id}
                    className="p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={resolveAssetUrl(product.imageUrl)}
                        alt={product.name}
                        referrerPolicy="no-referrer"
                        className="w-14 h-12 object-cover rounded-lg bg-stone-100 shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-stone-900 truncate">
                          {product.name}
                        </p>
                        <p className="text-xs text-stone-500 font-mono-num mt-0.5">
                          {formatMoney(product.priceCents, product.currency)} c/u
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-2 shrink-0 pl-17 sm:pl-0">
                      <span className="sm:hidden text-xs font-semibold text-stone-900 font-mono-num">
                        {formatMoney(product.priceCents * quantity, product.currency)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onUpdateQty(product.id, quantity - 1)}
                          aria-label="Reducir cantidad"
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center border border-stone-200 rounded-lg text-stone-700 hover:bg-stone-100"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <span className="w-7 text-center text-xs font-mono-num font-semibold">
                          {quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => onUpdateQty(product.id, quantity + 1)}
                          aria-label="Aumentar cantidad"
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center border border-stone-200 rounded-lg text-stone-700 hover:bg-stone-100"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemoveItem(product.id)}
                          aria-label="Eliminar producto"
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center text-stone-400 hover:text-rose-700"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Customer Billing Form */}
              <form id="checkout-order-form" onSubmit={handleSubmit} className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-stone-900">
                    Datos de facturación y entrega
                  </h3>
                  {billingProfile && (
                    <button
                      type="button"
                      onClick={() => setShowCustomerFields((prev) => !prev)}
                      className="text-xs font-semibold text-emerald-900 hover:underline px-2 py-1 rounded-lg hover:bg-emerald-50"
                    >
                      {showCustomerFields ? 'Ocultar edición' : 'Modificar datos'}
                    </button>
                  )}
                </div>

                {billingProfile && !showCustomerFields ? (
                  <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-1 text-xs text-stone-600">
                    <p className="text-sm font-semibold text-stone-900">
                      {customerName}
                      {billingProfile.clientCode ? (
                        <span className="ml-2 text-xs font-mono-num text-emerald-900">
                          · {billingProfile.clientCode}
                        </span>
                      ) : null}
                    </p>
                    <p className="font-mono-num">
                      WhatsApp: {customerPhone} · RUC/CI: {ruc}
                    </p>
                    <p>
                      Entrega: {shippingAddress.trim() || 'A coordinar por WhatsApp'}
                      {locationUrl.trim() ? ' · Ubicación GPS adjunta' : ''}
                    </p>
                  </div>
                ) : (
                  <>
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Nombre o Razón Social *
                      </label>
                      <input
                        type="text"
                        required
                        minLength={2}
                        maxLength={120}
                        value={customerName}
                        onChange={(e) => setCustomerName(e.target.value)}
                        placeholder="Ej. Comercial Dakar S.A."
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-stone-700 mb-1">
                          Teléfono WhatsApp *
                        </label>
                        <input
                          type="tel"
                          inputMode="tel"
                          required
                          minLength={7}
                          maxLength={24}
                          value={customerPhone}
                          onChange={(e) => setCustomerPhone(e.target.value)}
                          placeholder="+595 981 123 456"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-stone-700 mb-1">
                          RUC / Cédula *
                        </label>
                        <input
                          type="text"
                          required
                          minLength={4}
                          maxLength={32}
                          value={ruc}
                          onChange={(e) => setRuc(e.target.value)}
                          placeholder="Ej. 80012345-6"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-stone-700 mb-1">
                          Dirección de envío (opcional)
                        </label>
                        <input
                          type="text"
                          maxLength={300}
                          value={shippingAddress}
                          onChange={(e) => setShippingAddress(e.target.value)}
                          placeholder="A coordinar por WhatsApp"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-stone-700 mb-1">
                          Correo electrónico (opcional)
                        </label>
                        <input
                          type="email"
                          value={customerEmail}
                          onChange={(e) => setCustomerEmail(e.target.value)}
                          placeholder="cliente@correo.com"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                        />
                      </div>
                    </div>

                    <CustomerLocationPicker
                      compact
                      locationUrl={locationUrl}
                      locationLat={locationLat}
                      locationLng={locationLng}
                      quotaExceeded={mapsQuotaExceeded}
                      onChange={(next) => {
                        setLocationUrl(next.locationUrl);
                        setLocationLat(next.locationLat);
                        setLocationLng(next.locationLng);
                      }}
                    />
                  </>
                )}

                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Notas del pedido (opcional)
                  </label>
                  <input
                    type="text"
                    maxLength={400}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Horario de entrega, referencias..."
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                  />
                </div>

                {/* Payment Method Selector */}
                <div className="pt-2">
                  <span className="block text-xs font-medium text-stone-700 mb-2">
                    Cómo confirmar y pagar
                  </span>
                  <div className="space-y-2">
                    <label
                      className={`flex items-start gap-3 p-3.5 border rounded-xl cursor-pointer transition-colors ${
                        paymentMethod === 'whatsapp_transfer'
                          ? 'border-emerald-800 bg-emerald-50/40'
                          : 'border-stone-200 hover:bg-stone-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="paymentMethod"
                        checked={paymentMethod === 'whatsapp_transfer'}
                        onChange={() => setPaymentMethod('whatsapp_transfer')}
                        className="mt-0.5 accent-emerald-900"
                      />
                      <div className="flex-1">
                        <div className="flex items-center gap-2 text-sm font-medium text-stone-900">
                          <MessageCircle className="w-4 h-4 text-emerald-800" />
                          <span>
                            Enviar por WhatsApp{' '}
                            {activeManager
                              ? `a ${activeManager.companyName}`
                              : 'al administrador'}
                          </span>
                        </div>
                        <p className="text-xs text-stone-500 mt-0.5">
                          Registra tu pedido al instante y abre WhatsApp hacia{' '}
                          <span className="font-mono-num">
                            {activeManager?.whatsappNumber || storeConfig?.whatsappNumber || '+595975635770'}
                          </span>
                          .
                        </p>
                      </div>
                    </label>

                    {paymentMethod === 'whatsapp_transfer' &&
                      (() => {
                        const pd = activeManager || storeConfig;
                        const hasBank =
                          pd &&
                          (pd.paymentAlias ||
                            pd.bankName ||
                            pd.bankAccountNumber ||
                            pd.bankAccountHolder);
                        if (!hasBank || !pd) return null;
                        return (
                          <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-2 text-xs">
                            <p className="font-semibold text-stone-900">
                              Datos de cobro para transferencia (
                              {activeManager?.companyName || storeConfig?.storeName})
                            </p>
                            {pd.paymentAlias && (
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-stone-600">
                                  Alias:{' '}
                                  <strong className="text-stone-900 font-mono-num">
                                    {pd.paymentAlias}
                                  </strong>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void navigator.clipboard.writeText(pd.paymentAlias!);
                                    setCopiedField('alias');
                                    setTimeout(() => setCopiedField(null), 1800);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-white border border-stone-200 rounded-lg text-stone-700 hover:bg-stone-100"
                                >
                                  {copiedField === 'alias' ? (
                                    <Check className="w-3 h-3 text-emerald-700" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                  {copiedField === 'alias' ? 'Copiado' : 'Copiar'}
                                </button>
                              </div>
                            )}
                            {pd.bankName && (
                              <p className="text-stone-600">
                                Banco: <strong className="text-stone-900">{pd.bankName}</strong>
                              </p>
                            )}
                            {pd.bankAccountNumber && (
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-stone-600">
                                  N° Cuenta:{' '}
                                  <strong className="text-stone-900 font-mono-num">
                                    {pd.bankAccountNumber}
                                  </strong>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void navigator.clipboard.writeText(pd.bankAccountNumber!);
                                    setCopiedField('account');
                                    setTimeout(() => setCopiedField(null), 1800);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-white border border-stone-200 rounded-lg text-stone-700 hover:bg-stone-100"
                                >
                                  {copiedField === 'account' ? (
                                    <Check className="w-3 h-3 text-emerald-700" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                  {copiedField === 'account' ? 'Copiado' : 'Copiar'}
                                </button>
                              </div>
                            )}
                            {pd.bankAccountHolder && (
                              <p className="text-stone-600">
                                Titular:{' '}
                                <strong className="text-stone-900">{pd.bankAccountHolder}</strong>
                              </p>
                            )}
                          </div>
                        );
                      })()}

                    <label
                      className={`flex items-start gap-3 p-3.5 border rounded-xl cursor-pointer transition-colors ${
                        paymentMethod === 'stripe_card'
                          ? 'border-emerald-800 bg-emerald-50/40'
                          : 'border-stone-200 hover:bg-stone-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="paymentMethod"
                        checked={paymentMethod === 'stripe_card'}
                        onChange={() => setPaymentMethod('stripe_card')}
                        className="mt-0.5 accent-emerald-900"
                      />
                      <div className="flex-1">
                        <div className="flex items-center gap-2 text-sm font-medium text-stone-900">
                          <CreditCard className="w-4 h-4 text-emerald-800" />
                          <span>Pasarela de pago seguro con tarjeta</span>
                        </div>
                        <p className="text-xs text-stone-500 mt-0.5">
                          Confirmación instantánea con cifrado y recibo automático.
                        </p>
                      </div>
                    </label>

                    <label
                      className={`flex items-start gap-3 p-3.5 border rounded-xl cursor-pointer transition-colors ${
                        paymentMethod === 'cash_on_delivery'
                          ? 'border-emerald-800 bg-emerald-50/40'
                          : 'border-stone-200 hover:bg-stone-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="paymentMethod"
                        checked={paymentMethod === 'cash_on_delivery'}
                        onChange={() => setPaymentMethod('cash_on_delivery')}
                        className="mt-0.5 accent-emerald-900"
                      />
                      <div className="flex-1">
                        <div className="text-sm font-medium text-stone-900">
                          Pago contra entrega
                        </div>
                        <p className="text-xs text-stone-500 mt-0.5">
                          Paga en efectivo o terminal al recibir tu pedido.
                        </p>
                      </div>
                    </label>
                  </div>
                </div>

                {errorMessage && (
                  <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3.5 py-2.5">
                    {errorMessage}
                  </p>
                )}
              </form>
            </>
          )}
        </div>

        {items.length > 0 && (
          <div className="px-4 sm:px-6 pt-3.5 pb-[calc(0.95rem+env(safe-area-inset-bottom))] sm:py-4 border-t border-stone-200 bg-stone-50 space-y-3 shrink-0">
            <div className="flex items-center justify-between text-sm">
              <span className="text-stone-600">Total del pedido</span>
              <span className="text-xl font-semibold text-stone-900 font-mono-num">
                {formatMoney(subtotalCents, currency)}
              </span>
            </div>

            <button
              type="submit"
              form="checkout-order-form"
              disabled={submitting}
              className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
            >
              {submitting
                ? 'Confirmando pedido...'
                : paymentMethod === 'stripe_card'
                  ? 'Confirmar y pagar con tarjeta'
                  : 'Confirmar y enviar por WhatsApp'}
            </button>

            <div className="flex items-center justify-center gap-1.5 text-xs text-stone-500">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-800" />
              <span>Precios verificados en servidor · Notificación en tiempo real</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
