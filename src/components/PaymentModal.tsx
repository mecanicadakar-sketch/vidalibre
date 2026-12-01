import { useEffect, useState } from 'react';
import { CreditCard, Lock, ShieldCheck, X } from 'lucide-react';
import type { Order } from '../types.ts';
import { apiFetch } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';

interface PaymentModalProps {
  open: boolean;
  order: Order | null;
  accessToken: string;
  onClose: () => void;
  onPaymentSuccess: (updatedOrder: Order) => void;
}

function formatCardNumber(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 16);
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function formatExpiry(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 4);
  if (digits.length >= 3) {
    return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  }
  return digits;
}

export function PaymentModal({
  open,
  order,
  accessToken,
  onClose,
  onPaymentSuccess,
}: PaymentModalProps) {
  const [checkoutMode, setCheckoutMode] = useState<'loading' | 'stripe' | 'sandbox'>('loading');
  const [stripeUrl, setStripeUrl] = useState<string | null>(null);
  const [cardHolder, setCardHolder] = useState(order?.customerName || '');
  const [cardNumber, setCardNumber] = useState('');
  const [expiry, setExpiry] = useState('');
  const [cvc, setCvc] = useState('');
  const [processing, setProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (order?.customerName) {
      setCardHolder((prev) => prev || order.customerName);
    }
  }, [order?.customerName, open]);

  useEffect(() => {
    if (!open || !order?.id) return;
    const orderId = order.id;
    let active = true;

    async function initCheckout() {
      setCheckoutMode('loading');
      setErrorMsg(null);
      try {
        const res = await apiFetch('/api/payments/create-checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId, accessToken }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
          if (active) setCheckoutMode('sandbox');
          return;
        }
        const data = (await res.json()) as {
          mode?: 'stripe' | 'sandbox';
          checkoutUrl?: string;
          error?: string;
        };
        if (!active) return;

        if (!res.ok) {
          setErrorMsg(data.error || 'No fue posible iniciar la pasarela de pago.');
          setCheckoutMode('sandbox');
          return;
        }

        if (data.mode === 'stripe' && data.checkoutUrl) {
          setStripeUrl(data.checkoutUrl);
          setCheckoutMode('stripe');
        } else {
          setCheckoutMode('sandbox');
        }
      } catch {
        if (active) {
          setErrorMsg('Error de red al conectar con la pasarela.');
          setCheckoutMode('sandbox');
        }
      }
    }

    void initCheckout();
    return () => {
      active = false;
    };
  }, [open, order?.id, accessToken]);

  if (!open || !order) return null;

  async function handleSandboxPay(e: React.FormEvent) {
    e.preventDefault();
    if (!order?.id) return;
    const digits = cardNumber.replace(/\D/g, '');
    if (digits.length < 13) {
      setErrorMsg('Ingresa un número de tarjeta válido.');
      return;
    }
    if (!/^\d{2}\/\d{2}$/.test(expiry)) {
      setErrorMsg('Ingresa la fecha de vencimiento en formato MM/AA.');
      return;
    }
    if (cvc.replace(/\D/g, '').length < 3) {
      setErrorMsg('Ingresa el código de seguridad CVC.');
      return;
    }

    setProcessing(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/payments/sandbox-confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: order.id,
          accessToken,
          cardHolder,
          last4: digits.slice(-4),
        }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        setErrorMsg('El pago en línea requiere el servidor Node/Express activo.');
        return;
      }
      const data = (await res.json()) as { order?: Order; error?: string };
      if (!res.ok || !data.order) {
        setErrorMsg(data.error || 'Pago rechazado.');
        return;
      }
      onPaymentSuccess(data.order);
    } catch {
      setErrorMsg('No se pudo procesar el pago.');
    } finally {
      setProcessing(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-stone-950/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Pasarela de pago seguro"
    >
      <div className="bg-white border border-stone-200 rounded-t-3xl sm:rounded-xl max-w-md w-full max-h-[94dvh] flex flex-col overflow-hidden">
        <div className="sm:hidden pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1.5 rounded-full bg-stone-300" />
        </div>
        <div className="px-5 sm:px-6 py-4 sm:py-5 border-b border-stone-200 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <Lock className="w-4 h-4 text-emerald-800" />
            <h3 className="text-base font-semibold text-stone-900">
              Pasarela de Pago Seguro
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar pago"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-500 hover:text-stone-900 rounded-lg hover:bg-stone-100 -mr-2"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 sm:p-6 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-6 space-y-5 overflow-y-auto">
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-stone-500">Pedido {order.orderCode}</p>
              <p className="text-sm font-medium text-stone-900 mt-0.5">
                {order.items.length} artículo(s) · {order.customerName}
              </p>
            </div>
            <span className="text-lg font-semibold text-stone-900 font-mono-num">
              {formatMoney(order.totalCents, order.currency)}
            </span>
          </div>

          {checkoutMode === 'loading' && (
            <div className="py-8 text-center text-sm text-stone-500">
              Conectando sesión cifrada de pago...
            </div>
          )}

          {checkoutMode === 'stripe' && stripeUrl && (
            <div className="space-y-4">
              <p className="text-sm text-stone-600 leading-relaxed">
                Tu sesión de pago en Stripe Checkout está lista. Haz clic abajo para completar el pago de forma segura y regresar automáticamente al seguimiento en vivo.
              </p>
              <a
                href={stripeUrl}
                className="block w-full text-center py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800 transition-colors"
              >
                Ir a Stripe Checkout ({formatMoney(order.totalCents, order.currency)})
              </a>
            </div>
          )}

          {checkoutMode === 'sandbox' && (
            <form onSubmit={handleSandboxPay} className="space-y-4">
              <p className="text-xs text-stone-500 bg-stone-50 border border-stone-200 rounded-lg px-3 py-2">
                Pasarela de prueba verificada en servidor. Configura <span className="font-mono-num">STRIPE_SECRET_KEY</span> en secretos para cobros reales con Stripe.
              </p>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Titular de la tarjeta
                </label>
                <input
                  type="text"
                  required
                  value={cardHolder}
                  onChange={(e) => setCardHolder(e.target.value)}
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-lg focus:outline-none focus:border-emerald-800"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Número de tarjeta
                </label>
                <div className="relative">
                  <CreditCard className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    inputMode="numeric"
                    required
                    placeholder="4242 4242 4242 4242"
                    value={cardNumber}
                    onChange={(e) => setCardNumber(formatCardNumber(e.target.value))}
                    className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-lg font-mono-num focus:outline-none focus:border-emerald-800"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Vencimiento
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    required
                    placeholder="MM/AA"
                    value={expiry}
                    onChange={(e) => setExpiry(formatExpiry(e.target.value))}
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-lg font-mono-num focus:outline-none focus:border-emerald-800"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    CVC
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    required
                    placeholder="123"
                    value={cvc}
                    onChange={(e) => setCvc(e.target.value.replace(/\D/g, '').slice(0, 4))}
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm border border-stone-200 rounded-lg font-mono-num focus:outline-none focus:border-emerald-800"
                  />
                </div>
              </div>

              {errorMsg && (
                <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                  {errorMsg}
                </p>
              )}

              <button
                type="submit"
                disabled={processing}
                className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800 disabled:opacity-50 transition-colors"
              >
                {processing
                  ? 'Procesando autorización...'
                  : `Pagar ${formatMoney(order.totalCents, order.currency)}`}
              </button>

              <div className="flex items-center justify-center gap-1.5 text-xs text-stone-500">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-800" />
                <span>Transacción tokenizada · Sin almacenamiento de tarjeta</span>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
