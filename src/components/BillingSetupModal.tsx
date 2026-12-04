import { useEffect, useState } from 'react';
import { Calendar, CheckCircle2, FileText, Hash, Phone, Search, UserCheck, X } from 'lucide-react';
import type { BillingProfile, CustomerProfile, Product } from '../types.ts';
import { apiFetch, resolveAssetUrl } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import {
  createPublicCustomerInFirestore,
  lookupClientCodeProfileFromFirestore,
} from '../lib/firestoreSync.ts';
import {
  findLocalCustomerProfile,
  saveLocalCustomerProfile,
} from '../lib/localCustomerStore.ts';
import { CustomerLocationPicker } from './CustomerLocationPicker.tsx';

interface BillingSetupModalProps {
  open: boolean;
  initialProfile: BillingProfile | null;
  pendingProduct: { product: Product; quantity: number } | null;
  mapsQuotaExceeded?: boolean;
  onClose: () => void;
  onSaveProfile: (profile: BillingProfile, openCartAfter?: boolean) => void;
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
  mapsQuotaExceeded = false,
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
  const [locationUrl, setLocationUrl] = useState(initialProfile?.locationUrl || '');
  const [locationLat, setLocationLat] = useState<number | undefined>(
    initialProfile?.locationLat
  );
  const [locationLng, setLocationLng] = useState<number | undefined>(
    initialProfile?.locationLng
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lookupSuccessMessage, setLookupSuccessMessage] = useState<string | null>(null);
  const [loadingCode, setLoadingCode] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);

  // Returning customer lookup by unique clientCode
  const [lookupCodeInput, setLookupCodeInput] = useState(initialProfile?.clientCode || '');
  const [lookingUpClient, setLookingUpClient] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    setLookupSuccessMessage(null);

    if (initialProfile) {
      setClientCode(initialProfile.clientCode || '');
      setLookupCodeInput(initialProfile.clientCode || '');
      setOrderCode(initialProfile.orderCode);
      setBillingDate(initialProfile.billingDate);
      setCustomerName(initialProfile.customerName);
      setCustomerPhone(initialProfile.customerPhone);
      setRuc(initialProfile.ruc);
      setShippingAddress(initialProfile.shippingAddress || '');
      setLocationUrl(initialProfile.locationUrl || '');
      setLocationLat(initialProfile.locationLat);
      setLocationLng(initialProfile.locationLng);
      return;
    }

    setClientCode('');
    setLookupCodeInput('');
    setLocationUrl('');
    setLocationLat(undefined);
    setLocationLng(undefined);
    let cancelled = false;
    async function loadGeneratedMeta() {
      setLoadingCode(true);
      const fallbackCode = `PED-${Math.floor(1000 + Math.random() * 9000)}`;
      const fallbackDate = new Date().toISOString();
      try {
        const res = await apiFetch('/api/orders/new-code');
        const contentType = res.headers.get('content-type') || '';
        if (!res.ok || !contentType.includes('application/json')) {
          throw new Error('fallback');
        }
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
    const clean = lookupCodeInput.trim().toUpperCase().replace(/\s+/g, '');
    if (!clean) {
      setLookupSuccessMessage(null);
      setErrorMessage('Ingresa tu código de cliente (ej. CLI-7K9P2M).');
      return;
    }
    if (!/^CLI-[A-Z0-9]{4,12}$/.test(clean)) {
      setLookupSuccessMessage(null);
      setErrorMessage('Formato de código inválido. Debe comenzar con CLI- seguido de letras o números.');
      return;
    }

    setLookingUpClient(true);
    setErrorMessage(null);
    setLookupSuccessMessage(null);

    const applyCustomer = (customer: CustomerProfile) => {
      saveLocalCustomerProfile(customer);
      setClientCode(customer.clientCode);
      setLookupCodeInput(customer.clientCode);
      setCustomerName(customer.customerName || '');
      setCustomerPhone(customer.customerPhone || '');
      setRuc(customer.ruc || '');
      setShippingAddress(customer.shippingAddress || '');
      setLocationUrl(customer.locationUrl || '');
      setLocationLat(customer.locationLat);
      setLocationLng(customer.locationLng);
      const missingDetails = !customer.customerPhone?.trim() || !customer.ruc?.trim();
      setLookupSuccessMessage(
        missingDetails
          ? `Cliente ${customer.clientCode} cargado. Completa los campos faltantes y guarda.`
          : `Datos cargados para ${customer.clientCode}. Ya puedes guardar o editar si lo deseas.`
      );
    };

    try {
      // 1. Primary cross-device endpoint (Express store + Firestore Admin SDK + Zero-Config clientCodeProfiles)
      try {
        const res = await apiFetch(
          `/api/clients?action=lookup-code&code=${encodeURIComponent(clean)}`
        );
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = (await res.json()) as { customer?: CustomerProfile };
          if (data.customer) {
            applyCustomer(data.customer);
            return;
          }
        }
      } catch {
        // Continue to fallbacks
      }

      // 2. Legacy Express endpoint
      try {
        const res = await apiFetch(`/api/customers/${encodeURIComponent(clean)}`);
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = (await res.json()) as { customer?: CustomerProfile };
          if (data.customer) {
            applyCustomer(data.customer);
            return;
          }
        }
      } catch {
        // Continue to fallbacks
      }

      // 3. Direct Firestore Web SDK lookup (works even if API route is offline)
      const fsCustomer = await lookupClientCodeProfileFromFirestore(clean);
      if (fsCustomer) {
        applyCustomer(fsCustomer);
        return;
      }

      // 4. Local browser storage fallback
      const local = findLocalCustomerProfile(clean);
      if (local) {
        applyCustomer(local);
        return;
      }

      setErrorMessage(
        `No encontramos un cliente con el código ${clean}. Verifica el código o completa tus datos abajo.`
      );
    } finally {
      setLookingUpClient(false);
    }
  }

  async function submitBillingProfile(openCartAfter: boolean) {
    const cleanName = customerName.trim();
    const cleanPhone = customerPhone.trim();
    const cleanRuc = ruc.trim();
    const cleanAddress = shippingAddress.trim();
    const cleanLocationUrl = locationUrl.trim();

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

    const completeLocalFallback = () => {
      const now = new Date().toISOString();
      const localCode =
        clientCode.trim().toUpperCase() ||
        `CLI-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const customerRecord: CustomerProfile = {
        clientCode: localCode,
        customerName: cleanName,
        customerPhone: cleanPhone,
        ruc: cleanRuc,
        shippingAddress: cleanAddress || undefined,
        locationUrl: cleanLocationUrl || undefined,
        locationLat,
        locationLng,
        createdAt: now,
        updatedAt: now,
      };
      saveLocalCustomerProfile(customerRecord);
      void createPublicCustomerInFirestore(customerRecord);
      onSaveProfile(
        {
          clientCode: localCode,
          orderCode: orderCode || `PED-${Math.floor(1000 + Math.random() * 9000)}`,
          billingDate,
          customerName: cleanName,
          customerPhone: cleanPhone,
          ruc: cleanRuc,
          shippingAddress: cleanAddress || undefined,
          locationUrl: cleanLocationUrl || undefined,
          locationLat,
          locationLng,
        },
        openCartAfter
      );
    };

    setSavingProfile(true);
    setErrorMessage(null);
    try {
      const res = await apiFetch('/api/clients?action=register-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientCode: clientCode || undefined,
          customerName: cleanName,
          customerPhone: cleanPhone,
          ruc: cleanRuc,
          shippingAddress: cleanAddress || undefined,
          locationUrl: cleanLocationUrl || undefined,
          locationLat,
          locationLng,
        }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json') || res.status === 404 || res.status >= 500) {
        completeLocalFallback();
        return;
      }

      const data = (await res.json()) as {
        error?: string;
        customer?: CustomerProfile;
        source?: string;
      };
      if (!res.ok || !data.customer) {
        if (res.status >= 400 && res.status < 500 && data.error) {
          setErrorMessage(data.error);
          return;
        }
        completeLocalFallback();
        return;
      }

      saveLocalCustomerProfile(data.customer);
      if (data.source === 'express_store') {
        void createPublicCustomerInFirestore(data.customer);
      }
      onSaveProfile(
        {
          clientCode: data.customer.clientCode,
          orderCode: orderCode || `PED-${Math.floor(1000 + Math.random() * 9000)}`,
          billingDate,
          customerName: data.customer.customerName,
          customerPhone: data.customer.customerPhone,
          ruc: data.customer.ruc,
          shippingAddress: data.customer.shippingAddress,
          locationUrl: data.customer.locationUrl || cleanLocationUrl || undefined,
          locationLat: data.customer.locationLat ?? locationLat,
          locationLng: data.customer.locationLng ?? locationLng,
        },
        openCartAfter
      );
    } catch {
      completeLocalFallback();
    } finally {
      setSavingProfile(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void submitBillingProfile(Boolean(pendingProduct));
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-stone-950/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Datos de facturación del pedido"
    >
      <div className="bg-white border border-stone-200 w-full sm:max-w-lg rounded-t-3xl sm:rounded-xl max-h-[94dvh] flex flex-col overflow-hidden">
        {/* Mobile grab handle */}
        <div className="sm:hidden pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1.5 rounded-full bg-stone-300" />
        </div>

        {/* Header */}
        <div className="px-4 sm:px-6 py-3 sm:py-4 border-b border-stone-200 flex items-start justify-between gap-3 shrink-0">
          <div>
            <h2 className="text-base sm:text-lg font-semibold text-stone-900">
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
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-500 hover:text-stone-900 rounded-lg hover:bg-stone-100 -mr-2 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <form
          id="billing-setup-form"
          onSubmit={handleSubmit}
          className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-5 space-y-4"
        >
          {/* Automatic Order Code, Date & Client Code */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3 bg-stone-50 border border-stone-200 rounded-xl p-3 sm:p-3.5">
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-stone-500">
                <Hash className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                <span>Código pedido</span>
              </div>
              <p className="text-xs sm:text-sm font-semibold text-stone-900 font-mono-num mt-0.5 sm:mt-1 truncate">
                {loadingCode ? 'Generando...' : orderCode}
              </p>
            </div>
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-stone-500">
                <Calendar className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                <span>Fecha</span>
              </div>
              <p className="text-xs sm:text-sm font-semibold text-stone-900 font-mono-num mt-0.5 sm:mt-1 truncate">
                {formatReadableDate(billingDate)}
              </p>
            </div>
            <div className="col-span-2 sm:col-span-1 pt-1 sm:pt-0 border-t sm:border-t-0 border-stone-200/70">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-stone-500">
                <UserCheck className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                <span>N° Cliente único</span>
              </div>
              <p className="text-xs sm:text-sm font-semibold text-emerald-900 font-mono-num mt-0.5 sm:mt-1">
                {clientCode || 'Se asignará al guardar'}
              </p>
            </div>
          </div>

          {/* Always-visible Client Code Autofill Box */}
          <div className="bg-emerald-50/60 border border-emerald-200 rounded-xl p-3 sm:p-3.5 space-y-2">
            <div>
              <label
                htmlFor="billing-client-code-lookup"
                className="flex items-center gap-1.5 text-xs font-semibold text-emerald-950"
              >
                <Search className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                <span>Código de cliente (autocompletar datos)</span>
              </label>
              <p className="text-[11px] text-stone-600 mt-0.5">
                Si ya tienes un código, ingrésalo para rellenar tus datos existentes.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="billing-client-code-lookup"
                type="text"
                value={lookupCodeInput}
                onChange={(e) => {
                  setLookupCodeInput(e.target.value.toUpperCase());
                  if (lookupSuccessMessage) setLookupSuccessMessage(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleLookupReturningClient();
                  }
                }}
                placeholder="Ej. CLI-7K9P2M"
                maxLength={24}
                className="flex-1 min-h-[44px] px-3 py-2 text-base sm:text-sm font-mono-num uppercase bg-white border border-stone-200 rounded-lg focus:outline-none focus:border-emerald-800"
              />
              <button
                type="button"
                disabled={lookingUpClient}
                onClick={() => void handleLookupReturningClient()}
                className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800 disabled:opacity-60 whitespace-nowrap"
              >
                <Search className="w-3.5 h-3.5" />
                {lookingUpClient ? 'Buscando...' : 'Cargar datos'}
              </button>
            </div>
            {lookupSuccessMessage && (
              <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-900 bg-white/90 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                <span>{lookupSuccessMessage}</span>
              </p>
            )}
          </div>

          {pendingProduct && (
            <div className="flex items-center gap-3 p-3 border border-stone-200 rounded-xl bg-white">
              <img
                src={resolveAssetUrl(pendingProduct.product.imageUrl)}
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

          <CustomerLocationPicker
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

          {errorMessage && (
            <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3.5 py-2.5">
              {errorMessage}
            </p>
          )}
        </form>

        {/* Sticky Bottom Action */}
        <div className="px-4 sm:px-6 pt-3 pb-[calc(0.95rem+env(safe-area-inset-bottom))] sm:py-4 border-t border-stone-200 bg-stone-50 shrink-0 space-y-2.5">
          <p className="text-[11px] leading-snug text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            {pendingProduct
              ? 'Al guardar tus datos, el pedido aún falta enviarse por WhatsApp. Si no agregarás otros productos, abre el Carrito directo; si quieres seguir eligiendo, vuelve al catálogo y abre el Carrito al terminar.'
              : 'Al guardar tus datos quedarás listo para elegir productos; recuerda abrir el Carrito al finalizar para enviarlo por WhatsApp.'}
          </p>

          {pendingProduct ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="submit"
                form="billing-setup-form"
                disabled={savingProfile}
                className="w-full min-h-[46px] py-2.5 px-4 text-xs sm:text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 active:scale-[0.99] disabled:opacity-60 transition-all"
              >
                {savingProfile ? 'Guardando...' : 'Guardar y abrir Carrito'}
              </button>
              <button
                type="button"
                disabled={savingProfile}
                onClick={() => void submitBillingProfile(false)}
                className="w-full min-h-[46px] py-2.5 px-4 text-xs sm:text-sm font-semibold text-emerald-950 bg-white border border-stone-300 rounded-xl hover:bg-stone-100 active:scale-[0.99] disabled:opacity-60 transition-all"
              >
                Guardar y seguir eligiendo
              </button>
            </div>
          ) : (
            <button
              type="submit"
              form="billing-setup-form"
              disabled={savingProfile}
              className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 active:scale-[0.99] disabled:opacity-60 transition-all"
            >
              {savingProfile ? 'Asignando número de cliente...' : 'Guardar datos de facturación'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
