import type { CustomerOrderSummary, CustomerProfile, Order } from '../types.ts';

const CUSTOMERS_STORAGE_KEY = 'vidalibre_customers_v1';
const ORDERS_STORAGE_KEY = 'vidalibre_orders_v1';

interface StoredOrderEntry {
  order: Order;
  trackingToken: string;
}

function safeReadJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined' || !window.localStorage) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key: string, value: unknown): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota / private mode storage errors
  }
}

function readCustomersMap(): Record<string, CustomerProfile> {
  const parsed = safeReadJson<unknown>(CUSTOMERS_STORAGE_KEY, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, CustomerProfile>;
}

function readOrdersList(): StoredOrderEntry[] {
  const parsed = safeReadJson<unknown>(ORDERS_STORAGE_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is StoredOrderEntry =>
      Boolean(
        entry &&
          typeof entry === 'object' &&
          'order' in entry &&
          entry.order &&
          typeof entry.order === 'object' &&
          typeof (entry.order as { id?: unknown }).id === 'string' &&
          Boolean((entry.order as { id: string }).id)
      )
  );
}

export function saveLocalCustomerProfile(profile: CustomerProfile): CustomerProfile {
  if (!profile || typeof profile.clientCode !== 'string') return profile;
  const cleanCode = profile.clientCode.trim().toUpperCase();
  if (!cleanCode) return profile;
  const normalized: CustomerProfile = {
    ...profile,
    clientCode: cleanCode,
    updatedAt: profile.updatedAt || new Date().toISOString(),
  };
  const all = readCustomersMap();
  all[cleanCode] = normalized;
  safeWriteJson(CUSTOMERS_STORAGE_KEY, all);
  return normalized;
}

export function findLocalCustomerProfile(clientCode: string): CustomerProfile | null {
  if (typeof clientCode !== 'string') return null;
  const cleanCode = clientCode.trim().toUpperCase();
  if (!cleanCode) return null;
  const all = readCustomersMap();
  const matched = all[cleanCode];
  return matched && typeof matched === 'object' ? matched : null;
}

export function saveLocalCustomerOrder(order: Order, trackingToken = ''): void {
  if (!order || !order.id) return;
  const list = readOrdersList();
  const token = trackingToken || `tok_${order.id}`;
  const existingIdx = list.findIndex((entry) => entry.order?.id === order.id);
  if (existingIdx >= 0) {
    list[existingIdx] = { order, trackingToken: token };
  } else {
    list.unshift({ order, trackingToken: token });
  }
  safeWriteJson(ORDERS_STORAGE_KEY, list.slice(0, 50));
}

export function getLocalOrdersForCustomer(clientCode: string): CustomerOrderSummary[] {
  if (typeof clientCode !== 'string') return [];
  const cleanCode = clientCode.trim().toUpperCase();
  if (!cleanCode) return [];
  const list = readOrdersList();
  return list
    .filter((entry) => (entry.order?.clientCode || '').toUpperCase() === cleanCode)
    .map((entry) => ({
      ...entry.order,
      trackingToken: entry.trackingToken || `tok_${entry.order.id}`,
      trackingUrl:
        typeof window !== 'undefined'
          ? `${window.location.origin}/?pedido=${encodeURIComponent(entry.order.id)}&token=${encodeURIComponent(entry.trackingToken || `tok_${entry.order.id}`)}`
          : '',
    }));
}

export function getLocalOrdersMatching(criteria: {
  clientCode?: string;
  customerPhone?: string;
  ruc?: string;
  customerEmail?: string;
}): CustomerOrderSummary[] {
  const cleanCode = (criteria.clientCode || '').trim().toUpperCase();
  const cleanEmail = (criteria.customerEmail || '').trim().toLowerCase();
  const cleanRuc = (criteria.ruc || '').trim().toUpperCase();
  const phoneDigits = (criteria.customerPhone || '').replace(/[^\d]/g, '');
  const phoneTail = phoneDigits.length >= 7 ? phoneDigits.slice(-7) : '';

  if (!cleanCode && !cleanEmail && cleanRuc.length < 4 && !phoneTail) {
    return [];
  }

  const list = readOrdersList();
  return list
    .filter((entry) => {
      const o = entry.order;
      if (!o) return false;
      if (cleanCode && (o.clientCode || '').trim().toUpperCase() === cleanCode) return true;
      if (cleanEmail && cleanEmail.includes('@') && (o.customerEmail || '').trim().toLowerCase() === cleanEmail) {
        return true;
      }
      if (cleanRuc.length >= 4 && (o.ruc || '').trim().toUpperCase() === cleanRuc) return true;
      if (phoneTail) {
        const oDigits = (o.customerPhone || '').replace(/[^\d]/g, '');
        if (oDigits.length >= 7 && oDigits.slice(-7) === phoneTail) return true;
      }
      return false;
    })
    .map((entry) => ({
      ...entry.order,
      trackingToken: entry.trackingToken || `tok_${entry.order.id}`,
      trackingUrl:
        typeof window !== 'undefined'
          ? `${window.location.origin}/?pedido=${encodeURIComponent(entry.order.id)}&token=${encodeURIComponent(entry.trackingToken || `tok_${entry.order.id}`)}`
          : '',
    }));
}
