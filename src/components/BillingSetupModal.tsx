import { useEffect, useState } from 'react';
import { Calendar, FileText, Hash, Phone, Search, UserCheck, X } from 'lucide-react';
import type { BillingProfile, CustomerProfile, Product } from '../types.ts';
import { formatMoney } from '../lib/format.ts';

interface BillingSetupModalProps {
  open: boolean;
  initialProfile: BillingProfile | null;
  pendingProduct: { product: Product; quantity: number } | null;
  onClose: () => void;
  onSaveProfile: (profile: BillingProfile) => void;
}

function formatReadableDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('es-PY', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function BillingSetupModal({
  open,
  initialProfile,
  pendingProduct,
  onClose,
  onSaveProfile,
}: BillingSetupModalProps) {
  const [clientCode, setClientCode] = useState(initialProfile?.clientCode || '');
  const [orderCode, setOrderCode] = useState(initialProfile?.orderCode || '');
  const [billingDate, setBillingDate] = useState(
    initialProfile?.billingDate || new Date().toISOString()
  );
  const [customerName, setCustomerName] = useState(initialProfile?.customerName || '');
  const [customerPhone, setCustomerPhone] = useState(initialProfile?.customerPhone || '');
  const [ruc, setRuc] = useState(initialProfile?.ruc || '');
  const [shippingAddress, setShippingAddress] = useState(
    initialProfile?.shippingAddress || ''
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingCode, setLoadingCode] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);

  // Returning customer lookup by unique clientCode
  const [showReturningLookup, setShowReturningLookup] = useState(false);
  const [lookupCodeInput, setLookupCodeInput] = useState('');
  const [lookingUpClient, setLookingUpClient] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    setShowReturningLookup(false);

    if (initialProfile) {
      setClientCode(initialProfile.clientCode || '');
      setOrderCode(initialProfile.orderCode);
      setBillingDate(initialProfile.billingDate);
      setCustomerName(initialProfile.customerName);
      setCustomerPhone(initialProfile.customerPhone);
      setRuc(initialProfile.ruc);
      setShippingAddress(initialProfile.shippingAddress || '');
      return;
    }

    setClientCode('');
    let cancelled = false;
    async function loadGeneratedMeta() {
      setLoadingCode(true);
      const fallbackCode = `PED-${Math.floor(1000 + Math.random() * 9000)}`;
      const fallbackDate = new Date().toISOString();
      try {
        const res = await fetch('/api/orders/new-code');
        if (!res.ok) throw new Error('fallback');
        const data = (await res.json()) as { orderCode: string; billingDate: string };
        if (!cancelled) {
          setOrderCode(data.orderCode || fallbackCode);
          setBillingDate(data.billingDate || fallbackDate);
        }
      } catch {
        if (!cancelled) {
          setOrderCode(fallbackCode);
          setBillingDate(fallbackDate);
        }
      } finally {
        if (!cancelled) setLoadingCode(false);
      }
    }

    void loadGeneratedMeta();
    return () => {
      cancelled = true;
    };
  }, [open, initialProfile]);

  if (!open) return null;

  async function handleLookupReturningClient() {
    const clean = lookupCodeInput.trim().toUpperCase();
    if (!clean) {
      setErrorMessage('Ingresa tu número de cliente único (ej. CLI-7K9P2M).');
      return;
    }
    setLookingUpClient(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/customers/${encodeURIComponent(clean)}`);
      const data = (await res.json()) as { error?: string; customer?: CustomerProfile };
      if (!res.ok || !data.customer) {
        setErrorMessage(data.error || 'No encontramos un cliente con ese número.');
        return;
      }
      setClientCode(data.customer.clientCode);
      setCustomerName(data.customer.customerName);
      setCustomerPhone(data.customer.customerPhone);
      setRuc(data.customer.ruc);
      setShippingAddress(data.customer.shippingAddress || '');
      setShowReturningLookup(false);
    } catch {
      setErrorMessage('Error de conexión al buscar tus datos de cliente.');
    } finally {
      setLookingUpClient(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = customerName.trim();
    const cleanPhone = customerPhone.trim();
    const cleanRuc = ruc.trim();
    const cleanAddress = shippingAddress.trim();

    if (cleanName.length < 2) {
      setErrorMessage('Ingresa tu Nombre o Razón Social.');
      return;
    }
    if (cleanPhone.replace(/[^\d]/g, '').length < 7) {
      setErrorMessage('Ingresa un número de teléfono válido (mínimo 7 dígitos).');
      return;
    }
    if (cleanRuc.length < 4) {
      setErrorMessage('Ingresa tu RUC o número de documento.');
      return;
    }

    setSavingProfile(true);
    setErrorMessage(null);
    try {
      const res = await fetch('/api/customers/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientCode: clientCode || undefined,
          customerName: cleanName,
          customerPhone: cleanPhone,
          ruc: cleanRuc,
          shippingAddress: cleanAddress || undefined,
        }),
      });
      const data = (await res.json()) as { error?: string; customer?: CustomerProfile };
      if (!res.ok || !data.customer) {
        setErrorMessage(data.error || 'No se pudieron registrar tus datos de cliente.');
        return;
      }

      onSaveProfile({
        clientCode: data.customer.clientCode,
        orderCode: orderCode || `PED-${Math.floor(1000 + Math.random() * 9000)}`,
        billingDate,
        customerName: data.customer.customerName,
        customerPhone: data.customer.customerPhone,
        ruc: data.customer.ruc,
        shippingAddress: data.customer.shippingAddress,
      });
    } catch {
      setErrorMessage('Error de conexión al asignar tu número de cliente.');
    } finally {
      setSavingProfile(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-stone-950/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Datos de facturación del pedido"
    >
      <div className="bg-white border border-stone-200 w-full sm:max-w-lg rounded-t-3xl sm:rounded-xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Mobile grab handle */}
        <div className="sm:hidden pt-3 pb-1 flex justify-center">
          <div className="w-10 h-1.5 rounded-full bg-stone-300" />
        </div>

        {/* Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-stone-200 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-stone-900">
              Datos de facturación
            </h2>
            <p className="text-xs text-stone-500 mt-0.5">
              Completa tus datos para habilitar la selección de productos y enviarlo por WhatsApp.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar ventana"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-500 hover:text-stone-900 rounded-lg hover:bg-stone-100 -mr-2"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <form
          id="billing-setup-form"
          onSubmit={handleSubmit}
          className="flex-1 overflow-y-auto px-5 sm:px-6 py-5 space-y-4"
        >
          {/* Automatic Order Code, Date & Client Code */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-stone-50 border border-stone-200 rounded-xl p-3.5">
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-stone-500">
                <Hash className="w-3.5 h-3.5 text-emerald-800" />
                <span>Código de pedido</span>
              </div>
              <p className="text-sm font-semibold text-stone-900 font-mono-num mt-1">
                {loadingCode ? 'Generando...' : orderCode}
              </p>
            </div>
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-stone-500">
                <Calendar className="w-3.5 h-3.5 text-emerald-800" />
                <span>Fecha automática</span>
              </div>
              <p className="text-sm font-semibold text-stone-900 font-mono-num mt-1">
                {formatReadableDate(billingDate)}
              </p>
            </div>
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-stone-500">
                <UserCheck className="w-3.5 h-3.5 text-emerald-800" />
                <span>N° Cliente único</span>
              </div>
              <p className="text-xs sm:text-sm font-semibold text-emerald-900 font-mono-num mt-1">
                {clientCode || 'Se asignará al guardar'}
              </p>
            </div>
          </div>

          {!clientCode && (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setShowReturningLookup((prev) => !prev)}
                className="text-xs font-medium text-emerald-900 hover:underline self-start"
              >
                {showReturningLookup
                  ? 'Ocultar acceso con N° de cliente'
                  : '¿Ya tienes número de cliente? Cargar mis datos'}
              </button>

              {showReturningLookup && (
                <div className="flex flex-col sm:flex-row gap-2 p-3 bg-stone-50 border border-stone-200 rounded-xl">
                  <input
                    type="text"
                    value={lookupCodeInput}
                    onChange={(e) => setLookupCodeInput(e.target.value.toUpperCase())}
                    placeholder="Ej. CLI-7K9P2M"
                    maxLength={20}
                    className="flex-1 min-h-[40px] px-3 py-2 text-sm font-mono-num uppercase bg-white border border-stone-200 rounded-lg focus:outline-none focus:border-emerald-800"
                  />
                  <button
                    type="button"
                    disabled={lookingUpClient}
                    onClick={() => void handleLookupReturningClient()}
                    className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-stone-900 rounded-lg hover:bg-stone-800 disabled:opacity-60 whitespace-nowrap"
                  >
                    <Search className="w-3.5 h-3.5" />
                    {lookingUpClient ? 'Cargando...' : 'Cargar datos'}
                  </button>
                </div>
              )}
            </div>
          )}

          {pendingProduct && (
            <div className="flex items-center gap-3 p-3 border border-stone-200 rounded-xl bg-white">
              <img
                src={pendingProduct.product.imageUrl}
                alt={pendingProduct.product.name}
                referrerPolicy="no-referrer"
                className="w-12 h-10 object-cover rounded-lg bg-stone-100 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs text-stone-500">Primer producto seleccionado</p>
                <p className="text-sm font-medium text-stone-900 truncate">
                  {pendingProduct.product.name}
                </p>
              </div>
              <span className="text-sm font-semibold text-emerald-900 font-mono-num shrink-0">
                {formatMoney(
                  pendingProduct.product.priceCents,
                  pendingProduct.product.currency
                )}
              </span>
            </div>
          )}

          <div>
            <label className="flex items-center gap-1.5 text-xs font-medium text-stone-700 mb-1.5">
              <UserCheck className="w-3.5 h-3.5 text-stone-400" />
              <span>Nombre o Razón Social *</span>
            </label>
            <input
              type="text"
              required
              minLength={2}
              maxLength={120}
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              placeholder="Ej. Comercial Dakar S.A. o Juan Pérez"
              className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="flex items-center gap-1.5 text-xs font-medium text-stone-700 mb-1.5">
                <Phone className="w-3.5 h-3.5 text-stone-400" />
                <span>Teléfono / WhatsApp *</span>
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
              <label className="flex items-center gap-1.5 text-xs font-medium text-stone-700 mb-1.5">
                <FileText className="w-3.5 h-3.5 text-stone-400" />
                <span>RUC / Cédula *</span>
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

          <div>
            <label className="block text-xs font-medium text-stone-700 mb-1.5">
              Dirección de entrega (opcional)
            </label>
            <input
              type="text"
              maxLength={300}
              value={shippingAddress}
              onChange={(e) => setShippingAddress(e.target.value)}
              placeholder="Av. Principal 123, Ciudad (o retiro en local)"
              className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
            />
          </div>

          {errorMessage && (
            <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3.5 py-2.5">
              {errorMessage}
            </p>
          )}
        </form>

        {/* Sticky Bottom Action */}
        <div className="px-5 sm:px-6 py-4 border-t border-stone-200 bg-stone-50">
          <button
            type="submit"
            form="billing-setup-form"
            disabled={savingProfile}
            className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 active:scale-[0.99] disabled:opacity-60 transition-all"
          >
            {savingProfile
              ? 'Asignando número de cliente...'
              : pendingProduct
                ? 'Guardar datos y habilitar selección'
                : 'Guardar datos de facturación'}
          </button>
        </div>
      </div>
    </div>
  );
}
