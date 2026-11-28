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

export function saveLocalCustomerProfile(profile: CustomerProfile): CustomerProfile {
  const cleanCode = profile.clientCode.trim().toUpperCase();
  const normalized: CustomerProfile = {
    ...profile,
    clientCode: cleanCode,
    updatedAt: profile.updatedAt || new Date().toISOString(),
  };
  const all = safeReadJson<Record<string, CustomerProfile>>(CUSTOMERS_STORAGE_KEY, {});
  all[cleanCode] = normalized;
  safeWriteJson(CUSTOMERS_STORAGE_KEY, all);
  return normalized;
}

export function findLocalCustomerProfile(clientCode: string): CustomerProfile | null {
  const cleanCode = clientCode.trim().toUpperCase();
  if (!cleanCode) return null;
  const all = safeReadJson<Record<string, CustomerProfile>>(CUSTOMERS_STORAGE_KEY, {});
  return all[cleanCode] || null;
}

export function saveLocalCustomerOrder(order: Order, trackingToken = ''): void {
  const list = safeReadJson<StoredOrderEntry[]>(ORDERS_STORAGE_KEY, []);
  const token = trackingToken || `local_${order.id}`;
  const existingIdx = list.findIndex((entry) => entry.order.id === order.id);
  if (existingIdx >= 0) {
    list[existingIdx] = { order, trackingToken: token };
  } else {
    list.unshift({ order, trackingToken: token });
  }
  safeWriteJson(ORDERS_STORAGE_KEY, list.slice(0, 50));
}

export function getLocalOrdersForCustomer(clientCode: string): CustomerOrderSummary[] {
  const cleanCode = clientCode.trim().toUpperCase();
  if (!cleanCode) return [];
  const list = safeReadJson<StoredOrderEntry[]>(ORDERS_STORAGE_KEY, []);
  return list
    .filter((entry) => (entry.order.clientCode || '').toUpperCase() === cleanCode)
    .map((entry) => ({
      ...entry.order,
      trackingToken: entry.trackingToken,
      trackingUrl:
        typeof window !== 'undefined'
          ? `${window.location.origin}/?pedido=${encodeURIComponent(entry.order.id)}&token=${encodeURIComponent(entry.trackingToken)}`
          : '',
    }));
}
