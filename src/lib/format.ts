import type { CurrencyCode, OrderStatus, PaymentMethod, PaymentStatus } from '../types.ts';

export function formatMoney(cents: number, currency: CurrencyCode = 'USD'): string {
  const isZeroDecimal = currency === 'PYG';
  return new Intl.NumberFormat(isZeroDecimal ? 'es-PY' : 'es-MX', {
    style: 'currency',
    currency,
    minimumFractionDigits: isZeroDecimal ? 0 : 2,
    maximumFractionDigits: isZeroDecimal ? 0 : 2,
  }).format(cents / 100);
}

export function formatDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('es-MX', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export const ORDER_STATUS_META: Record<
  OrderStatus,
  { label: string; textClass: string; bgClass: string }
> = {
  pending_payment: {
    label: 'Pendiente de pago',
    textClass: 'text-amber-800',
    bgClass: 'bg-amber-50',
  },
  paid: {
    label: 'Pago confirmado',
    textClass: 'text-emerald-800',
    bgClass: 'bg-emerald-50',
  },
  preparing: {
    label: 'En preparación',
    textClass: 'text-sky-800',
    bgClass: 'bg-sky-50',
  },
  shipped: {
    label: 'En camino',
    textClass: 'text-indigo-800',
    bgClass: 'bg-indigo-50',
  },
  delivered: {
    label: 'Entregado',
    textClass: 'text-stone-800',
    bgClass: 'bg-stone-100',
  },
  cancelled: {
    label: 'Cancelado',
    textClass: 'text-rose-800',
    bgClass: 'bg-rose-50',
  },
};

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  stripe_card: 'Tarjeta en línea',
  whatsapp_transfer: 'Transferencia vía WhatsApp',
  cash_on_delivery: 'Pago contra entrega',
};

export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  unpaid: 'Pendiente',
  paid: 'Pagado',
  refunded: 'Reembolsado',
};
