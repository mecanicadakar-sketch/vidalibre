import type {
  Manager,
  Order,
  OrderItem,
  PublicManagerProfile,
  SaleTicket,
  StoreConfig,
} from '../types.ts';
import { formatDateTime, formatMoney, PAYMENT_METHOD_LABELS } from './format.ts';

export function generateTicketNumber(orderCode?: string): string {
  const cleanSuffix = (orderCode || '')
    .replace(/[^A-Z0-9]/gi, '')
    .slice(-4)
    .toUpperCase();
  const rand = Math.floor(100 + Math.random() * 900);
  return `TKT-${cleanSuffix || 'POS'}-${rand}`;
}

export function buildSaleTicketFromOrder(params: {
  order: Order;
  config: StoreConfig;
  manager?: Manager | PublicManagerProfile | null;
  cashierName?: string;
  ticketNumber?: string;
  discountCents?: number;
  cashReceivedCents?: number;
  note?: string;
}): SaleTicket {
  const { order, config, manager } = params;
  const items: OrderItem[] = order.items || [];
  const subtotalCents = items.reduce(
    (sum, item) => sum + Math.max(0, item.lineTotalCents || item.unitPriceCents * item.quantity),
    0
  );
  const discountCents = Math.max(
    0,
    Math.min(
      subtotalCents,
      Math.round(
        typeof params.discountCents === 'number'
          ? params.discountCents
          : order.discountCents || 0
      )
    )
  );
  const totalCents =
    order.totalCents > 0 || subtotalCents === 0
      ? Math.max(0, Math.round(order.totalCents))
      : Math.max(0, subtotalCents - discountCents);

  const cashReceivedCents =
    typeof params.cashReceivedCents === 'number'
      ? Math.max(0, Math.round(params.cashReceivedCents))
      : order.cashReceivedCents;
  const changeCents =
    typeof cashReceivedCents === 'number' && cashReceivedCents >= totalCents
      ? cashReceivedCents - totalCents
      : order.changeCents || 0;

  const companyName =
    order.managerCompany || manager?.companyName || config.storeName || 'Venta Libre Catalogo';
  const companyRuc =
    manager && 'companyRuc' in manager ? manager.companyRuc : undefined;
  const companyLogoUrl =
    (manager && 'logoUrl' in manager ? manager.logoUrl : undefined) || config.logoUrl;
  const companyWhatsapp =
    order.managerWhatsapp || manager?.whatsappNumber || config.whatsappNumber;
  const ticketNumber =
    params.ticketNumber || order.ticketNumber || generateTicketNumber(order.orderCode);

  const baseTicket: SaleTicket = {
    ticketNumber,
    issuedAt: order.updatedAt || order.createdAt || new Date().toISOString(),
    orderId: order.id,
    orderCode: order.orderCode,
    clientCode: order.clientCode,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    ruc: order.ruc,
    customerEmail: order.customerEmail,
    shippingAddress: order.shippingAddress,
    items,
    subtotalCents: subtotalCents || totalCents + discountCents,
    discountCents,
    totalCents,
    currency: order.currency,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    ...(typeof cashReceivedCents === 'number' ? { cashReceivedCents } : {}),
    ...(typeof cashReceivedCents === 'number' || typeof order.changeCents === 'number'
      ? { changeCents }
      : {}),
    cashierName: params.cashierName || order.managerName || manager?.managerName,
    companyName,
    companyRuc,
    companyLogoUrl,
    companyWhatsapp,
    note: params.note ?? order.notes,
  };

  const waUrl = buildTicketWhatsappUrl(baseTicket);
  return {
    ...baseTicket,
    whatsappUrl: waUrl,
  };
}

export function formatSaleTicketText(ticket: SaleTicket): string {
  const itemLines =
    ticket.items.length > 0
      ? ticket.items.map(
          (item) =>
            `• ${item.quantity}x ${item.name} (${formatMoney(item.unitPriceCents, ticket.currency)}) = *${formatMoney(item.lineTotalCents, ticket.currency)}*`
        )
      : [`• Compra de catálogo — *${formatMoney(ticket.totalCents, ticket.currency)}*`];

  const lines = [
    `*TICKET DE VENTA · ${ticket.ticketNumber}*`,
    `*${ticket.companyName}*${ticket.companyRuc ? ` · RUC ${ticket.companyRuc}` : ''}`,
    `Fecha: ${formatDateTime(ticket.issuedAt)}`,
    `Pedido: ${ticket.orderCode}${ticket.clientCode ? ` · Cliente ${ticket.clientCode}` : ''}`,
    `Estado de cobro: *${ticket.paymentStatus === 'paid' ? 'PAGADO' : 'PENDIENTE'}*`,
    '',
    `*Datos del Cliente:*`,
    `Nombre: ${ticket.customerName}`,
    ...(ticket.ruc ? [`RUC / CI: ${ticket.ruc}`] : []),
    ...(ticket.customerPhone ? [`WhatsApp: ${ticket.customerPhone}`] : []),
    ...(ticket.shippingAddress ? [`Dirección: ${ticket.shippingAddress}`] : []),
    '',
    `*Artículos seleccionados:*`,
    ...itemLines,
    '',
    ...(ticket.discountCents > 0
      ? [
          `Subtotal: ${formatMoney(ticket.subtotalCents, ticket.currency)}`,
          `Descuento: -${formatMoney(ticket.discountCents, ticket.currency)}`,
        ]
      : []),
    `*TOTAL COBRADO: ${formatMoney(ticket.totalCents, ticket.currency)}*`,
    `Método de pago: ${PAYMENT_METHOD_LABELS[ticket.paymentMethod]}`,
    ...(ticket.paymentMethod === 'cash_on_delivery' &&
    typeof ticket.cashReceivedCents === 'number' &&
    ticket.cashReceivedCents > 0
      ? [
          `Recibido: ${formatMoney(ticket.cashReceivedCents, ticket.currency)} · Vuelto: ${formatMoney(ticket.changeCents || 0, ticket.currency)}`,
        ]
      : []),
    ...(ticket.note ? [`Nota: ${ticket.note}`] : []),
    ...(ticket.trackingUrl ? ['', `Seguimiento: ${ticket.trackingUrl}`] : []),
    '',
    '¡Gracias por su compra!',
  ];

  return lines.join('\n');
}

export function buildTicketWhatsappUrl(ticket: SaleTicket): string {
  const digits = (ticket.customerPhone || '').replace(/[^\d]/g, '');
  const text = formatSaleTicketText(ticket);
  return digits.length >= 7
    ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
    : `https://wa.me/?text=${encodeURIComponent(text)}`;
}
