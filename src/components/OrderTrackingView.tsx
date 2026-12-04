import { useEffect, useState } from 'react';
import {
  Bell,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  MapPin,
  MessageCircle,
  Package,
  Truck,
  XCircle,
} from 'lucide-react';
import type { Order, OrderStatus } from '../types.ts';
import {
  formatDateTime,
  formatMoney,
  ORDER_STATUS_META,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
} from '../lib/format.ts';
import { resolveAssetUrl } from '../lib/api.ts';
import { enablePushNotifications } from '../lib/realtime.ts';

interface OrderTrackingViewProps {
  order: Order | null;
  accessToken: string | null;
  whatsappOrderUrl: string | null;
  onBackToCatalog: () => void;
  onOpenPayment: () => void;
  onOpenCustomerPortal?: (clientCode?: string) => void;
}

const ORDERED_STEPS: OrderStatus[] = ['pending_payment', 'paid', 'preparing', 'shipped', 'delivered'];

function getStepIcon(status: OrderStatus) {
  switch (status) {
    case 'pending_payment':
      return Clock;
    case 'paid':
      return CreditCard;
    case 'preparing':
      return Package;
    case 'shipped':
      return Truck;
    case 'delivered':
      return CheckCircle2;
    case 'cancelled':
      return XCircle;
  }
}

export function OrderTrackingView({
  order,
  accessToken,
  whatsappOrderUrl,
  onBackToCatalog,
  onOpenPayment,
  onOpenCustomerPortal,
}: OrderTrackingViewProps) {
  const [pushState, setPushState] = useState<'idle' | 'active' | 'denied'>('idle');
  const [pushInfo, setPushInfo] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [whatsappClicked, setWhatsappClicked] = useState(false);

  useEffect(() => {
    setWhatsappClicked(false);
  }, [order?.id]);

  if (!order) {
    return (
      <section className="max-w-3xl mx-auto px-6 py-16 pb-24 md:pb-16">
        <div className="bg-white border border-stone-200 rounded-2xl p-8 sm:p-10 text-center space-y-5">
          <div>
            <h2 className="text-2xl font-semibold text-stone-900 mb-2">
              No tienes un pedido activo en esta sesión
            </h2>
            <p className="text-sm text-stone-600 max-w-md mx-auto">
              Selecciona productos en el catálogo para generar tu pedido automático o consulta tu historial con tu número de cliente único.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            {onOpenCustomerPortal && (
              <button
                type="button"
                onClick={() => onOpenCustomerPortal()}
                className="min-h-[44px] px-5 py-2.5 text-sm font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors"
              >
                Consultar por N° de cliente
              </button>
            )}
            <button
              type="button"
              onClick={onBackToCatalog}
              className="min-h-[44px] px-5 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
            >
              Ir al catálogo
            </button>
          </div>
        </div>
      </section>
    );
  }

  const statusMeta = ORDER_STATUS_META[order.status];
  const currentStepIndex = ORDERED_STEPS.indexOf(order.status);

  async function handleEnableCustomerPush() {
    if (!order || !accessToken) return;
    const result = await enablePushNotifications({
      role: 'customer',
      orderId: order.id,
      accessToken,
    });
    if (result.granted) {
      setPushState('active');
      setPushInfo('Notificaciones push activadas para este pedido.');
    } else {
      setPushState('denied');
      setPushInfo(result.error || 'No se pudieron activar las notificaciones.');
    }
  }

  return (
    <section className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-10 pb-24 md:pb-12 space-y-6 sm:space-y-8">
      {whatsappOrderUrl && order.status === 'pending_payment' && (
        <div
          className={`rounded-2xl p-5 sm:p-6 border flex flex-col md:flex-row md:items-center justify-between gap-4 ${
            whatsappClicked
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : 'bg-emerald-900 border-emerald-950 text-white shadow-sm'
          }`}
        >
          <div className="space-y-1">
            <p className="text-sm sm:text-base font-semibold">
              {whatsappClicked
                ? 'WhatsApp abierto para enviar tu pedido'
                : '¡Pedido registrado! Último paso: envíalo por WhatsApp'}
            </p>
            <p className={`text-xs sm:text-sm ${whatsappClicked ? 'text-emerald-800' : 'text-emerald-100'}`}>
              {whatsappClicked
                ? `Si no se completó el envío, puedes volver a abrir el mensaje con tu pedido ${order.orderCode}.`
                : `Tu pedido ${order.orderCode} quedó guardado, pero aún debes tocar el botón para enviarlo por WhatsApp a ${order.managerCompany || 'la empresa'}.`}
            </p>
          </div>
          <a
            href={whatsappOrderUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setWhatsappClicked(true)}
            className={`min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl transition-colors whitespace-nowrap shrink-0 ${
              whatsappClicked
                ? 'bg-emerald-900 text-white hover:bg-emerald-800'
                : 'bg-white text-emerald-950 hover:bg-stone-100'
            }`}
          >
            <MessageCircle className="w-4 h-4 text-emerald-700" />
            {whatsappClicked ? 'Reenviar por WhatsApp' : 'Enviar pedido por WhatsApp ahora'}
          </a>
        </div>
      )}

      {/* Header Summary */}
      <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-8 flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500 mb-2">
            <span className="font-mono-num font-semibold text-stone-900">{order.orderCode}</span>
            {order.ticketNumber && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono-num font-semibold text-emerald-900">
                  Ticket {order.ticketNumber}
                </span>
              </>
            )}
            {order.clientCode && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono-num font-semibold text-emerald-900">
                  Cliente {order.clientCode}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(order.clientCode!);
                    setCopiedField('clientCode');
                    setTimeout(() => setCopiedField(null), 1800);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-stone-100 rounded-md text-stone-700 hover:bg-stone-200"
                >
                  {copiedField === 'clientCode' ? (
                    <Check className="w-3 h-3 text-emerald-700" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  {copiedField === 'clientCode' ? 'Copiado' : 'Copiar N°'}
                </button>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono-num">
              {formatDateTime(order.billingDate || order.createdAt)}
            </span>
            <span aria-hidden="true">·</span>
            <span className={`font-semibold ${statusMeta.textClass}`}>{statusMeta.label}</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight">
            Seguimiento en tiempo real
          </h1>
          <p className="text-sm text-stone-600 mt-1">
            {order.customerName}
            {order.ruc ? ` · RUC ${order.ruc}` : ''} · {order.shippingAddress}
          </p>
          {order.locationUrl && (
            <a
              href={order.locationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-emerald-900 hover:underline"
            >
              <MapPin className="w-3.5 h-3.5" />
              Ver ubicación en Google Maps
            </a>
          )}
          {order.managerCompany && (
            <p className="text-xs text-stone-500 mt-1">
              Atendido por: <span className="font-medium text-stone-800">{order.managerCompany}</span>
              {order.managerName ? ` (${order.managerName})` : ''}
              {order.managerWhatsapp ? (
                <span className="font-mono-num"> · {order.managerWhatsapp}</span>
              ) : null}
            </p>
          )}
          {onOpenCustomerPortal && order.clientCode && (
            <button
              type="button"
              onClick={() => onOpenCustomerPortal(order.clientCode)}
              className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-900 hover:underline"
            >
              Ver todos los pedidos del cliente {order.clientCode}
            </button>
          )}
        </div>

        <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-3 shrink-0">
          {whatsappOrderUrl && (
            <a
              href={whatsappOrderUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
            >
              <MessageCircle className="w-4 h-4" />
              Enviar pedido por WhatsApp
            </a>
          )}

          {order.paymentStatus === 'unpaid' &&
            order.paymentMethod === 'stripe_card' &&
            order.status !== 'cancelled' && (
              <button
                type="button"
                onClick={onOpenPayment}
                className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-stone-900 rounded-xl hover:bg-stone-800 transition-colors whitespace-nowrap shrink-0"
              >
                <CreditCard className="w-4 h-4" />
                Completar pago seguro
              </button>
            )}

          <button
            type="button"
            onClick={handleEnableCustomerPush}
            className={`min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 ${
              pushState === 'active'
                ? 'border-emerald-800 bg-emerald-50 text-emerald-900'
                : 'border-stone-200 bg-white text-stone-800 hover:bg-stone-50'
            }`}
          >
            <Bell className="w-4 h-4" />
            {pushState === 'active' ? 'Alertas activas' : 'Activar alertas push'}
          </button>
        </div>
      </div>

      {pushInfo && (
        <p className="text-xs font-medium text-stone-700 bg-white border border-stone-200 rounded-lg px-4 py-3">
          {pushInfo}
        </p>
      )}

      {order.paymentDetails &&
        (order.paymentDetails.paymentAlias ||
          order.paymentDetails.bankName ||
          order.paymentDetails.bankAccountNumber) && (
          <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-3">
            <h2 className="text-sm font-semibold text-stone-900">
              Datos de cobro para transferencia ({order.managerCompany || 'Tienda'})
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              {order.paymentDetails.paymentAlias && (
                <div className="flex items-center justify-between gap-2 p-3 rounded-xl bg-stone-50 border border-stone-200 min-w-0">
                  <div className="min-w-0">
                    <p className="text-stone-500">Alias</p>
                    <p className="font-mono-num font-semibold text-stone-900 text-sm break-all">
                      {order.paymentDetails.paymentAlias}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(order.paymentDetails!.paymentAlias!);
                      setCopiedField('alias');
                      setTimeout(() => setCopiedField(null), 1800);
                    }}
                    className="min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 font-medium bg-white border border-stone-200 rounded-lg text-stone-700 hover:bg-stone-100 shrink-0"
                  >
                    {copiedField === 'alias' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-700" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedField === 'alias' ? 'Copiado' : 'Copiar'}
                  </button>
                </div>
              )}

              {order.paymentDetails.bankAccountNumber && (
                <div className="flex items-center justify-between gap-2 p-3 rounded-xl bg-stone-50 border border-stone-200 min-w-0">
                  <div className="min-w-0">
                    <p className="text-stone-500">
                      N° de Cuenta {order.paymentDetails.bankName ? `(${order.paymentDetails.bankName})` : ''}
                    </p>
                    <p className="font-mono-num font-semibold text-stone-900 text-sm break-all">
                      {order.paymentDetails.bankAccountNumber}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(order.paymentDetails!.bankAccountNumber!);
                      setCopiedField('account');
                      setTimeout(() => setCopiedField(null), 1800);
                    }}
                    className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1.5 font-medium bg-white border border-stone-200 rounded-lg text-stone-700 hover:bg-stone-100"
                  >
                    {copiedField === 'account' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-700" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedField === 'account' ? 'Copiado' : 'Copiar'}
                  </button>
                </div>
              )}
            </div>
            {order.paymentDetails.bankAccountHolder && (
              <p className="text-xs text-stone-600">
                Titular de cuenta:{' '}
                <strong className="text-stone-900">{order.paymentDetails.bankAccountHolder}</strong>
              </p>
            )}
          </div>
        )}

      {/* Progress Stepper */}
      {order.status !== 'cancelled' && (
        <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 md:p-8">
          <h2 className="text-sm font-semibold text-stone-900 mb-4 sm:mb-6">
            Progreso del pedido
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 sm:gap-4">
            {ORDERED_STEPS.map((step, index) => {
              const meta = ORDER_STATUS_META[step];
              const Icon = getStepIcon(step);
              const reached = currentStepIndex >= index;
              return (
                <div
                  key={step}
                  className={`p-3.5 sm:p-4 rounded-xl border ${
                    index === ORDERED_STEPS.length - 1 ? 'col-span-2 sm:col-span-1' : ''
                  } ${
                    reached
                      ? 'border-emerald-800/30 bg-emerald-50/40'
                      : 'border-stone-200 bg-stone-50/60'
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 mb-2 ${
                      reached ? 'text-emerald-900' : 'text-stone-400'
                    }`}
                  />
                  <p
                    className={`text-xs font-semibold ${
                      reached ? 'text-stone-900' : 'text-stone-500'
                    }`}
                  >
                    {meta.label}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Receipt & Timeline Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-6">
          <h2 className="text-sm font-semibold text-stone-900 pb-4 border-b border-stone-100">
            Artículos confirmados
          </h2>
          <div className="divide-y divide-stone-100">
            {order.items.map((item) => (
              <div key={item.productId} className="py-4 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                  <img
                    src={resolveAssetUrl(item.imageUrl)}
                    alt={item.name}
                    referrerPolicy="no-referrer"
                    className="w-12 h-10 object-cover rounded-md bg-stone-100 shrink-0"
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-stone-900 truncate">{item.name}</p>
                    <p className="text-xs text-stone-500 font-mono-num">
                      {item.quantity} × {formatMoney(item.unitPriceCents, order.currency)}
                    </p>
                  </div>
                </div>
                <span className="text-sm font-semibold text-stone-900 font-mono-num shrink-0">
                  {formatMoney(item.lineTotalCents, order.currency)}
                </span>
              </div>
            ))}
          </div>

          <div className="pt-4 mt-2 border-t border-stone-200 space-y-2 text-sm">
            {order.ticketNumber && (
              <div className="flex items-center justify-between text-stone-600">
                <span>Ticket de venta</span>
                <span className="font-mono-num font-semibold text-emerald-900">
                  {order.ticketNumber}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between text-stone-600">
              <span>Método de pago</span>
              <span>{PAYMENT_METHOD_LABELS[order.paymentMethod]}</span>
            </div>
            <div className="flex items-center justify-between text-stone-600">
              <span>Estado de pago</span>
              <span className="font-medium text-stone-900">
                {PAYMENT_STATUS_LABELS[order.paymentStatus]}
                {order.paymentReference ? ` · ${order.paymentReference}` : ''}
              </span>
            </div>
            {order.discountCents !== undefined && order.discountCents > 0 && (
              <div className="flex items-center justify-between text-stone-600">
                <span>Descuento aplicado</span>
                <span className="font-mono-num text-emerald-900">
                  -{formatMoney(order.discountCents, order.currency)}
                </span>
              </div>
            )}
            {order.cashReceivedCents !== undefined && order.cashReceivedCents > 0 && (
              <>
                <div className="flex items-center justify-between text-stone-600">
                  <span>Efectivo recibido</span>
                  <span className="font-mono-num">
                    {formatMoney(order.cashReceivedCents, order.currency)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-stone-600">
                  <span>Vuelto</span>
                  <span className="font-mono-num">
                    {formatMoney(order.changeCents ?? 0, order.currency)}
                  </span>
                </div>
              </>
            )}
            <div className="flex items-center justify-between pt-2 border-t border-stone-100">
              <span className="font-semibold text-stone-900">Total</span>
              <span className="text-lg font-semibold text-stone-900 font-mono-num">
                {formatMoney(order.totalCents, order.currency)}
              </span>
            </div>
          </div>
        </div>

        <div className="lg:col-span-5 bg-white border border-stone-200 rounded-xl p-6">
          <h2 className="text-sm font-semibold text-stone-900 pb-4 border-b border-stone-100">
            Historial de eventos
          </h2>
          <div className="pt-4 space-y-4">
            {[...order.timeline].reverse().map((event, idx) => (
              <div key={`${event.timestamp}-${idx}`} className="pb-4 border-b border-stone-100 last:border-b-0 last:pb-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-stone-900">{event.label}</span>
                  <span className="text-xs text-stone-400 font-mono-num">
                    {formatDateTime(event.timestamp)}
                  </span>
                </div>
                {event.note && (
                  <p className="text-xs text-stone-600 mt-1">{event.note}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
