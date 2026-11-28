import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import type {
  CustomerProfile,
  Manager,
  Order,
  OrderItem,
  Product,
  StoreConfig,
} from '../types.ts';
import { auth, db, handleFirestoreError, OperationType } from './firebase.ts';
import { ORDER_STATUS_META } from './format.ts';
import { sanitizeSafeImageUrl } from './imageUtils.ts';

export interface FirestoreSyncCounts {
  orders: number;
  products: number;
  managers: number;
  customers: number;
  syncedAt: string;
}

function hasVerifiedSession(): boolean {
  return Boolean(auth.currentUser && auth.currentUser.uid && auth.currentUser.emailVerified);
}

function timestampToIso(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value;
  if (
    value &&
    typeof value === 'object' &&
    'toDate' in value &&
    typeof (value as { toDate: () => Date }).toDate === 'function'
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  return new Date().toISOString();
}

function sanitizePhone(raw: string, fallback = '+595975635770'): string {
  const cleaned = raw.replace(/[^0-9+\-\s()]/g, '').trim().slice(0, 24);
  return cleaned.length >= 7 ? cleaned : fallback;
}

function sanitizeStrictPhone(raw: string, fallback = '+595975635770'): string {
  const cleaned = raw.replace(/[^0-9+\-\s]/g, '').trim().slice(0, 24);
  return cleaned.length >= 7 ? cleaned : fallback;
}

function ensureMinLen(raw: string, minLen: number, maxLen: number, fallback: string): string {
  const trimmed = raw.trim().slice(0, maxLen);
  return trimmed.length >= minLen ? trimmed : fallback;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

export async function syncStoreConfigToFirestore(config: StoreConfig): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docRef = doc(db, 'storeConfig', 'main');
  const payload: Record<string, unknown> = {
    storeName: ensureMinLen(config.storeName, 2, 80, 'Vida Libre Catalogo'),
    logoUrl: sanitizeSafeImageUrl(config.logoUrl, ''),
    whatsappNumber: sanitizeStrictPhone(config.whatsappNumber, '+595975635770').slice(0, 20),
    currency: config.currency,
    updatedAt: serverTimestamp(),
  };
  if (config.welcomeMessage) payload.welcomeMessage = config.welcomeMessage.slice(0, 400);
  if (config.paymentAlias) payload.paymentAlias = config.paymentAlias.slice(0, 120);
  if (config.bankName) payload.bankName = config.bankName.slice(0, 80);
  if (config.bankAccountNumber) payload.bankAccountNumber = config.bankAccountNumber.slice(0, 60);
  if (config.bankAccountHolder) payload.bankAccountHolder = config.bankAccountHolder.slice(0, 120);

  try {
    await setDoc(docRef, payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'storeConfig/main');
  }
}

export async function syncProductToFirestore(product: Product): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(product.id);
  const docRef = doc(db, 'products', docId);
  const baseFields: Record<string, unknown> = {
    name: ensureMinLen(product.name, 2, 120, 'Producto'),
    description: ensureMinLen(product.description, 2, 600, 'Producto del catálogo'),
    category: ensureMinLen(product.category, 2, 60, 'General'),
    priceCents: Math.max(0, Math.round(product.priceCents)),
    currency: product.currency,
    imageUrl: sanitizeSafeImageUrl(
      product.imageUrl,
      '/src/assets/images/product_espresso_set_1795709295047.jpg'
    ),
    stock: Math.max(0, Math.round(product.stock)),
    active: Boolean(product.active),
    updatedAt: serverTimestamp(),
  };
  if (product.sku && product.sku.trim()) {
    baseFields.sku = product.sku.trim().slice(0, 40);
  }

  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      await updateDoc(docRef, baseFields);
    } else {
      await setDoc(docRef, {
        id: docId,
        ...baseFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `products/${docId}`);
  }
}

export async function hashEmailKey(email: string): Promise<string> {
  const clean = email.trim().toLowerCase();
  const bytes = new TextEncoder().encode(clean);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function syncManagerAccessRecord(manager: Manager): Promise<void> {
  if (!hasVerifiedSession()) return;
  const cleanEmail = manager.ownerEmail?.trim().toLowerCase().slice(0, 254);
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return;

  const emailHash = await hashEmailKey(cleanEmail);
  const docRef = doc(db, 'managerAccess', emailHash);
  const payload: Record<string, unknown> = {
    id: emailHash,
    managerId: sanitizeId(manager.id),
    ownerEmail: cleanEmail,
    managerName: ensureMinLen(manager.managerName, 2, 120, 'Gerente'),
    companyName: ensureMinLen(manager.companyName, 2, 120, 'Sucursal'),
    whatsappNumber: sanitizeStrictPhone(manager.whatsappNumber, '+595975635770'),
    active: Boolean(manager.active),
    updatedAt: serverTimestamp(),
  };
  const cleanUsername = manager.username?.trim().toLowerCase().slice(0, 40);
  if (cleanUsername && /^[a-z0-9._-]{3,40}$/.test(cleanUsername)) {
    payload.username = cleanUsername;
  }
  if (manager.companyRuc) payload.companyRuc = manager.companyRuc.trim().slice(0, 32);
  if (manager.logoUrl !== undefined) {
    payload.logoUrl = sanitizeSafeImageUrl(manager.logoUrl, '');
  }
  if (manager.paymentAlias) payload.paymentAlias = manager.paymentAlias.trim().slice(0, 120);
  if (manager.bankName) payload.bankName = manager.bankName.trim().slice(0, 80);
  if (manager.bankAccountNumber) {
    payload.bankAccountNumber = manager.bankAccountNumber.trim().slice(0, 60);
  }
  if (manager.bankAccountHolder) {
    payload.bankAccountHolder = manager.bankAccountHolder.trim().slice(0, 120);
  }

  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      await updateDoc(docRef, payload);
    } else {
      await setDoc(docRef, payload);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `managerAccess/${emailHash}`);
  }
}

export async function deleteManagerAccessRecord(email: string): Promise<void> {
  if (!hasVerifiedSession()) return;
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return;
  try {
    const emailHash = await hashEmailKey(cleanEmail);
    await deleteDoc(doc(db, 'managerAccess', emailHash));
  } catch {
    // Non-fatal if record does not exist
  }
}

export async function syncManagerToFirestoreDoc(manager: Manager): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(manager.id);
  const docRef = doc(db, 'managers', docId);
  const baseFields: Record<string, unknown> = {
    managerName: ensureMinLen(manager.managerName, 2, 120, 'Gerente'),
    companyName: ensureMinLen(manager.companyName, 2, 120, 'Sucursal'),
    whatsappNumber: sanitizeStrictPhone(manager.whatsappNumber, '+595975635770'),
    active: Boolean(manager.active),
    updatedAt: serverTimestamp(),
  };
  const cleanUsername = manager.username?.trim().toLowerCase().slice(0, 40);
  if (cleanUsername && /^[a-z0-9._-]{3,40}$/.test(cleanUsername)) {
    baseFields.username = cleanUsername;
  }
  const cleanOwnerEmail = manager.ownerEmail?.trim().toLowerCase().slice(0, 254);
  if (cleanOwnerEmail) {
    baseFields.ownerEmail = cleanOwnerEmail;
  }
  if (manager.companyRuc) baseFields.companyRuc = manager.companyRuc.trim().slice(0, 32);
  if (manager.logoUrl !== undefined) {
    baseFields.logoUrl = sanitizeSafeImageUrl(manager.logoUrl, '');
  }
  if (manager.paymentAlias) baseFields.paymentAlias = manager.paymentAlias.trim().slice(0, 120);
  if (manager.bankName) baseFields.bankName = manager.bankName.trim().slice(0, 80);
  if (manager.bankAccountNumber) baseFields.bankAccountNumber = manager.bankAccountNumber.trim().slice(0, 60);
  if (manager.bankAccountHolder) baseFields.bankAccountHolder = manager.bankAccountHolder.trim().slice(0, 120);

  let previousEmail: string | undefined;
  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const existingData = snap.data();
      if (typeof existingData.ownerEmail === 'string') {
        previousEmail = existingData.ownerEmail.trim().toLowerCase();
      }
      await updateDoc(docRef, baseFields);
    } else {
      await setDoc(docRef, {
        id: docId,
        ...baseFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `managers/${docId}`);
  }

  if (previousEmail && previousEmail !== cleanOwnerEmail) {
    await deleteManagerAccessRecord(previousEmail);
  }
  if (cleanOwnerEmail) {
    await syncManagerAccessRecord({
      ...manager,
      id: docId,
      ownerEmail: cleanOwnerEmail,
    });
  }
}

export async function syncOrderToFirestore(
  order: Order,
  fallbackOwnerUid: string
): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(order.id);
  const docRef = doc(db, 'orders', docId);
  const itemIds = order.items
    .map((item) => sanitizeId(item.productId))
    .filter(Boolean)
    .slice(0, 30);
  if (itemIds.length === 0) {
    itemIds.push('prod-espresso-ceramica');
  }

  const shippingAddress =
    order.shippingAddress && order.shippingAddress.trim().length >= 4
      ? order.shippingAddress.trim().slice(0, 300)
      : 'A coordinar por WhatsApp';

  const baseFields: Record<string, unknown> = {
    orderCode: order.orderCode.trim().slice(0, 32) || 'PED-0001',
    customerName: order.customerName.trim().slice(0, 120) || 'Cliente',
    customerPhone: sanitizePhone(order.customerPhone, '+595981000000'),
    shippingAddress,
    itemIds,
    totalCents: Math.max(0, Math.round(order.totalCents)),
    currency: order.currency,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    updatedAt: serverTimestamp(),
  };

  if (order.clientCode && /^CLI-[A-Z0-9]{4,12}$/.test(order.clientCode)) {
    baseFields.clientCode = order.clientCode;
  }
  if (order.ruc && order.ruc.trim().length >= 4) {
    baseFields.ruc = order.ruc.trim().slice(0, 32);
  }
  if (order.billingDate) {
    baseFields.billingDate = order.billingDate.trim().slice(0, 40);
  }
  if (order.managerId) {
    baseFields.managerId = sanitizeId(order.managerId);
  }
  if (order.customerEmail) {
    baseFields.customerEmail = order.customerEmail.trim().slice(0, 254);
  }
  if (order.notes) {
    baseFields.notes = order.notes.trim().slice(0, 400);
  }

  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const existingData = snap.data();
      await updateDoc(docRef, {
        ...baseFields,
        id: existingData.id || docId,
        ownerUid: existingData.ownerUid || sanitizeId(fallbackOwnerUid),
        createdAt: existingData.createdAt,
      });
    } else {
      await setDoc(docRef, {
        id: docId,
        ownerUid: sanitizeId(fallbackOwnerUid),
        ...baseFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `orders/${docId}`);
  }
}

export async function syncCustomerToFirestore(
  customer: CustomerProfile,
  fallbackOwnerUid: string
): Promise<void> {
  if (!hasVerifiedSession()) return;
  const code = customer.clientCode.trim().toUpperCase();
  if (!/^CLI-[A-Z0-9]{4,12}$/.test(code)) return;

  const docRef = doc(db, 'customers', code);
  const ruc =
    customer.ruc && customer.ruc.trim().length >= 4
      ? customer.ruc.trim().slice(0, 32)
      : '0000-0';

  const baseFields: Record<string, unknown> = {
    customerName: customer.customerName.trim().slice(0, 120) || 'Cliente',
    customerPhone: sanitizePhone(customer.customerPhone, '+595981000000'),
    ruc,
    updatedAt: serverTimestamp(),
  };

  if (customer.shippingAddress) {
    baseFields.shippingAddress = customer.shippingAddress.trim().slice(0, 300);
  }
  if (customer.customerEmail) {
    baseFields.customerEmail = customer.customerEmail.trim().slice(0, 254);
  }

  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const existingData = snap.data();
      await updateDoc(docRef, {
        ...baseFields,
        clientCode: existingData.clientCode || code,
        ownerUid: existingData.ownerUid || sanitizeId(fallbackOwnerUid),
        createdAt: existingData.createdAt,
      });
    } else {
      await setDoc(docRef, {
        clientCode: code,
        ownerUid: sanitizeId(fallbackOwnerUid),
        ...baseFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `customers/${code}`);
  }
}

export async function syncAllCatalogCollectionsToFirestore(params: {
  adminUid: string;
  config: StoreConfig;
  products: Product[];
  managers: Manager[];
  orders: Order[];
  customers: CustomerProfile[];
}): Promise<FirestoreSyncCounts> {
  const { adminUid, config, products, managers, orders, customers } = params;
  const isSameActiveAdmin = () =>
    Boolean(auth.currentUser && auth.currentUser.uid === adminUid && auth.currentUser.emailVerified);

  if (!isSameActiveAdmin()) {
    return {
      orders: 0,
      products: 0,
      managers: 0,
      customers: 0,
      syncedAt: new Date().toISOString(),
    };
  }

  let syncedManagers = 0;
  if (isSameActiveAdmin()) {
    if (managers.length > 0) {
      for (const mgr of managers) {
        if (!isSameActiveAdmin()) break;
        await syncManagerToFirestoreDoc(mgr);
        syncedManagers += 1;
      }
    } else {
      // Ensure 'managers' collection exists in Firestore with the primary head-office profile
      await syncManagerToFirestoreDoc({
        id: 'mgr-casa-central',
        ownerEmail: 'mecanicadakar@gmail.com',
        managerName: 'Administrador General',
        companyName: config.storeName || 'Vida Libre Catalogo',
        logoUrl: config.logoUrl,
        whatsappNumber: config.whatsappNumber || '+595975635770',
        paymentAlias: config.paymentAlias,
        bankName: config.bankName,
        bankAccountNumber: config.bankAccountNumber,
        bankAccountHolder: config.bankAccountHolder,
        active: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      syncedManagers = 1;
    }
  }

  try {
    await syncStoreConfigToFirestore(config);
  } catch (err) {
    console.warn('No se pudo sincronizar storeConfig:', err);
  }

  let syncedProducts = 0;
  for (const product of products) {
    if (!isSameActiveAdmin()) break;
    try {
      await syncProductToFirestore(product);
      syncedProducts += 1;
    } catch (err) {
      console.warn(`No se pudo sincronizar producto ${product.id}:`, err);
    }
  }

  let syncedOrders = 0;
  for (const order of orders) {
    if (!isSameActiveAdmin()) break;
    try {
      await syncOrderToFirestore(order, adminUid);
      syncedOrders += 1;
    } catch (err) {
      console.warn(`No se pudo sincronizar pedido ${order.id}:`, err);
    }
  }

  let syncedCustomers = 0;
  for (const customer of customers) {
    if (!isSameActiveAdmin()) break;
    try {
      await syncCustomerToFirestore(customer, adminUid);
      syncedCustomers += 1;
    } catch (err) {
      console.warn(`No se pudo sincronizar cliente ${customer.clientCode}:`, err);
    }
  }

  return {
    orders: syncedOrders,
    products: syncedProducts,
    managers: syncedManagers,
    customers: syncedCustomers,
    syncedAt: new Date().toISOString(),
  };
}

export interface ManagerLookupResult {
  manager: Manager | null;
  status: 'found' | 'inactive' | 'not_found' | 'unverified_email' | 'error';
  detail?: string;
}

export async function lookupFirestoreManagerByEmail(email: string): Promise<ManagerLookupResult> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return { manager: null, status: 'not_found' };
  if (auth.currentUser && auth.currentUser.emailVerified === false) {
    return { manager: null, status: 'unverified_email' };
  }

  let nonPermissionError: string | undefined;

  // 1. Direct single-document lookup from server by SHA-256 email hash (works without list indexes)
  try {
    const emailHash = await hashEmailKey(cleanEmail);
    const accessRef = doc(db, 'managerAccess', emailHash);
    let accessSnap;
    try {
      accessSnap = await getDocFromServer(accessRef);
    } catch (serverErr) {
      const serverMsg = serverErr instanceof Error ? serverErr.message : String(serverErr);
      if (serverMsg.includes('offline') || serverMsg.includes('unavailable')) {
        accessSnap = await getDoc(accessRef);
      } else {
        throw serverErr;
      }
    }
    if (accessSnap.exists()) {
      const d = accessSnap.data();
      if (d.active === false) {
        return { manager: null, status: 'inactive' };
      }
      const managerId = String(d.managerId || d.id);
      let resolvedData: Record<string, unknown> = d;
      try {
        const fullMgrSnap = await getDoc(doc(db, 'managers', managerId));
        if (fullMgrSnap.exists()) {
          const full = fullMgrSnap.data();
          if (full.active === false) {
            return { manager: null, status: 'inactive' };
          }
          resolvedData = { ...d, ...full };
        }
      } catch {
        // Fallback to managerAccess payload if /managers/{managerId} is unreachable
      }
      return {
        status: 'found',
        manager: {
          id: managerId,
          username: typeof resolvedData.username === 'string' ? resolvedData.username : undefined,
          ownerEmail:
            typeof resolvedData.ownerEmail === 'string' ? resolvedData.ownerEmail : cleanEmail,
          managerName: String(resolvedData.managerName || 'Gerente'),
          companyName: String(resolvedData.companyName || 'Sucursal'),
          companyRuc:
            typeof resolvedData.companyRuc === 'string' ? resolvedData.companyRuc : undefined,
          logoUrl:
            typeof resolvedData.logoUrl === 'string' && resolvedData.logoUrl.trim()
              ? resolvedData.logoUrl.trim()
              : undefined,
          whatsappNumber: String(resolvedData.whatsappNumber || '+595975635770'),
          paymentAlias:
            typeof resolvedData.paymentAlias === 'string' ? resolvedData.paymentAlias : undefined,
          bankName: typeof resolvedData.bankName === 'string' ? resolvedData.bankName : undefined,
          bankAccountNumber:
            typeof resolvedData.bankAccountNumber === 'string'
              ? resolvedData.bankAccountNumber
              : undefined,
          bankAccountHolder:
            typeof resolvedData.bankAccountHolder === 'string'
              ? resolvedData.bankAccountHolder
              : undefined,
          active: Boolean(resolvedData.active),
          createdAt: timestampToIso(resolvedData.createdAt || resolvedData.updatedAt),
          updatedAt: timestampToIso(resolvedData.updatedAt),
        },
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('Missing or insufficient permissions') && !msg.includes('permission-denied')) {
      nonPermissionError = msg;
    }
  }

  // 2. Legacy /managers query fallback
  try {
    const q = query(collection(db, 'managers'), where('ownerEmail', '==', cleanEmail));
    const snap = await getDocs(q);
    for (const docSnap of snap.docs) {
      const d = docSnap.data();
      if (d.active === false) {
        return { manager: null, status: 'inactive' };
      }
      return {
        status: 'found',
        manager: {
          id: String(d.id || docSnap.id),
          username: typeof d.username === 'string' ? d.username : undefined,
          ownerEmail: typeof d.ownerEmail === 'string' ? d.ownerEmail : cleanEmail,
          managerName: String(d.managerName || 'Gerente'),
          companyName: String(d.companyName || 'Sucursal'),
          companyRuc: typeof d.companyRuc === 'string' ? d.companyRuc : undefined,
          logoUrl: typeof d.logoUrl === 'string' && d.logoUrl.trim() ? d.logoUrl.trim() : undefined,
          whatsappNumber: String(d.whatsappNumber || '+595975635770'),
          paymentAlias: typeof d.paymentAlias === 'string' ? d.paymentAlias : undefined,
          bankName: typeof d.bankName === 'string' ? d.bankName : undefined,
          bankAccountNumber: typeof d.bankAccountNumber === 'string' ? d.bankAccountNumber : undefined,
          bankAccountHolder: typeof d.bankAccountHolder === 'string' ? d.bankAccountHolder : undefined,
          active: Boolean(d.active),
          createdAt: timestampToIso(d.createdAt),
          updatedAt: timestampToIso(d.updatedAt),
        },
      };
    }
    return { manager: null, status: nonPermissionError ? 'error' : 'not_found', detail: nonPermissionError };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      manager: null,
      status: nonPermissionError ? 'error' : 'not_found',
      detail: nonPermissionError || msg,
    };
  }
}

export async function findFirestoreManagerByEmail(email: string): Promise<Manager | null> {
  const result = await lookupFirestoreManagerByEmail(email);
  return result.manager;
}

export type ManagerAccessStatus = 'active' | 'inactive' | 'missing' | 'no_email' | 'error';

export async function checkManagerAccessInFirestore(
  ownerEmail?: string
): Promise<ManagerAccessStatus> {
  const cleanEmail = ownerEmail?.trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return 'no_email';
  }
  try {
    const emailHash = await hashEmailKey(cleanEmail);
    const snap = await getDocFromServer(doc(db, 'managerAccess', emailHash));
    if (!snap.exists()) return 'missing';
    return snap.data().active === false ? 'inactive' : 'active';
  } catch {
    return 'error';
  }
}

export async function updateOrderStatusInFirestore(
  order: Order,
  nextStatus: Order['status']
): Promise<Order> {
  if (!hasVerifiedSession()) return order;
  const docId = sanitizeId(order.id);
  const docRef = doc(db, 'orders', docId);
  try {
    const snap = await getDoc(docRef);
    const nextPaymentStatus =
      nextStatus === 'paid' && order.paymentStatus === 'unpaid' ? 'paid' : order.paymentStatus;
    if (snap.exists()) {
      await updateDoc(docRef, {
        status: nextStatus,
        paymentStatus: nextPaymentStatus,
        updatedAt: serverTimestamp(),
      });
    } else {
      await syncOrderToFirestore(
        {
          ...order,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
        },
        auth.currentUser?.uid || 'admin'
      );
    }
    return {
      ...order,
      status: nextStatus,
      paymentStatus: nextPaymentStatus,
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `orders/${docId}`);
  }
}

export async function deleteProductFromFirestore(productId: string): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(productId);
  try {
    await deleteDoc(doc(db, 'products', docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `products/${docId}`);
  }
}

export async function deleteManagerFromFirestore(
  managerId: string,
  ownerEmail?: string
): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(managerId);
  try {
    if (ownerEmail) {
      await deleteManagerAccessRecord(ownerEmail);
    } else {
      const snap = await getDoc(doc(db, 'managers', docId));
      const existingEmail = snap.exists() ? snap.data().ownerEmail : undefined;
      if (typeof existingEmail === 'string' && existingEmail.trim()) {
        await deleteManagerAccessRecord(existingEmail);
      }
    }
    await deleteDoc(doc(db, 'managers', docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `managers/${docId}`);
  }
}

export async function loadAdminDashboardFromFirestore(params: {
  isSuperAdmin: boolean;
  userEmail: string | null;
  fallbackConfig: StoreConfig;
  fallbackProducts: Product[];
}): Promise<{
  config: StoreConfig;
  products: Product[];
  managers: Manager[];
  orders: Order[];
  customers: CustomerProfile[];
}> {
  const { isSuperAdmin, userEmail, fallbackConfig, fallbackProducts } = params;

  let loadedConfig: StoreConfig = fallbackConfig;
  try {
    const cfgSnap = await getDoc(doc(db, 'storeConfig', 'main'));
    if (cfgSnap.exists()) {
      const d = cfgSnap.data();
      loadedConfig = {
        storeName: String(d.storeName || fallbackConfig.storeName),
        logoUrl: typeof d.logoUrl === 'string' && d.logoUrl.trim() ? d.logoUrl.trim() : undefined,
        whatsappNumber: String(d.whatsappNumber || fallbackConfig.whatsappNumber),
        currency: (d.currency as StoreConfig['currency']) || fallbackConfig.currency,
        welcomeMessage: String(d.welcomeMessage || fallbackConfig.welcomeMessage),
        paymentAlias: typeof d.paymentAlias === 'string' ? d.paymentAlias : undefined,
        bankName: typeof d.bankName === 'string' ? d.bankName : undefined,
        bankAccountNumber: typeof d.bankAccountNumber === 'string' ? d.bankAccountNumber : undefined,
        bankAccountHolder: typeof d.bankAccountHolder === 'string' ? d.bankAccountHolder : undefined,
        updatedAt: timestampToIso(d.updatedAt),
      };
    }
  } catch {
    // Keep fallback config if not seeded yet
  }

  let loadedProducts: Product[] = fallbackProducts;
  try {
    const prodSnap = await getDocs(
      isSuperAdmin
        ? collection(db, 'products')
        : query(collection(db, 'products'), where('active', '==', true))
    );
    if (!prodSnap.empty) {
      loadedProducts = prodSnap.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: String(d.id || docSnap.id),
          name: String(d.name || 'Producto'),
          description: String(d.description || ''),
          category: String(d.category || 'Catálogo'),
          priceCents: Number(d.priceCents || 0),
          currency: (d.currency as Product['currency']) || loadedConfig.currency,
          imageUrl: String(
            d.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
          ),
          stock: Number(d.stock || 0),
          active: d.active !== false,
          sku: typeof d.sku === 'string' ? d.sku : undefined,
          createdAt: timestampToIso(d.createdAt),
          updatedAt: timestampToIso(d.updatedAt),
        };
      });
    }
  } catch {
    // Keep fallback products
  }

  let loadedManagers: Manager[] = [];
  if (isSuperAdmin) {
    try {
      const mgrSnap = await getDocs(collection(db, 'managers'));
      if (!mgrSnap.empty) {
        loadedManagers = mgrSnap.docs.map((docSnap) => {
          const d = docSnap.data();
          return {
            id: String(d.id || docSnap.id),
            username: typeof d.username === 'string' ? d.username : undefined,
            ownerEmail: typeof d.ownerEmail === 'string' ? d.ownerEmail : undefined,
            managerName: String(d.managerName || 'Gerente'),
            companyName: String(d.companyName || 'Sucursal'),
            companyRuc: typeof d.companyRuc === 'string' ? d.companyRuc : undefined,
            logoUrl: typeof d.logoUrl === 'string' && d.logoUrl.trim() ? d.logoUrl.trim() : undefined,
            whatsappNumber: String(d.whatsappNumber || '+595975635770'),
            paymentAlias: typeof d.paymentAlias === 'string' ? d.paymentAlias : undefined,
            bankName: typeof d.bankName === 'string' ? d.bankName : undefined,
            bankAccountNumber: typeof d.bankAccountNumber === 'string' ? d.bankAccountNumber : undefined,
            bankAccountHolder: typeof d.bankAccountHolder === 'string' ? d.bankAccountHolder : undefined,
            active: d.active !== false,
            createdAt: timestampToIso(d.createdAt),
            updatedAt: timestampToIso(d.updatedAt),
          };
        });
      }
    } catch {
      loadedManagers = [];
    }
  } else if (userEmail) {
    const directMgr = await findFirestoreManagerByEmail(userEmail);
    if (directMgr) {
      loadedManagers = [directMgr];
    }
  }

  const productLookup = new Map<string, Product>(loadedProducts.map((p) => [p.id, p]));

  let loadedOrders: Order[] = [];
  if (isSuperAdmin) {
    try {
      const ordersSnap = await getDocs(collection(db, 'orders'));
      loadedOrders = ordersSnap.docs
        .map((docSnap) => {
          const d = docSnap.data();
          const itemIds = Array.isArray(d.itemIds) ? d.itemIds.map(String) : [];
          const items: OrderItem[] = itemIds.map((pid) => {
            const matched = productLookup.get(pid);
            const unitPrice = matched?.priceCents || Number(d.totalCents || 0);
            return {
              productId: pid,
              name: matched?.name || pid,
              quantity: 1,
              unitPriceCents: unitPrice,
              lineTotalCents: unitPrice,
              imageUrl:
                matched?.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg',
            };
          });
          const status = (d.status as Order['status']) || 'pending_payment';
          return {
            id: String(d.id || docSnap.id),
            orderCode: String(d.orderCode || docSnap.id),
            clientCode: typeof d.clientCode === 'string' ? d.clientCode : undefined,
            customerName: String(d.customerName || 'Cliente'),
            customerPhone: String(d.customerPhone || ''),
            ruc: typeof d.ruc === 'string' ? d.ruc : undefined,
            billingDate: typeof d.billingDate === 'string' ? d.billingDate : undefined,
            managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
            customerEmail: typeof d.customerEmail === 'string' ? d.customerEmail : undefined,
            shippingAddress: String(d.shippingAddress || ''),
            notes: typeof d.notes === 'string' ? d.notes : undefined,
            items,
            totalCents: Number(d.totalCents || 0),
            currency: (d.currency as Order['currency']) || loadedConfig.currency,
            status,
            paymentMethod: (d.paymentMethod as Order['paymentMethod']) || 'whatsapp_transfer',
            paymentStatus: (d.paymentStatus as Order['paymentStatus']) || 'unpaid',
            whatsappDispatched: false,
            timeline: [
              {
                status,
                label: ORDER_STATUS_META[status]?.label || status,
                timestamp: timestampToIso(d.updatedAt),
                note: 'Sincronizado desde Firestore',
              },
            ],
            createdAt: timestampToIso(d.createdAt),
            updatedAt: timestampToIso(d.updatedAt),
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      loadedOrders = [];
    }
  }

  let loadedCustomers: CustomerProfile[] = [];
  if (isSuperAdmin) {
    try {
      const custSnap = await getDocs(collection(db, 'customers'));
      loadedCustomers = custSnap.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          clientCode: String(d.clientCode || docSnap.id),
          customerName: String(d.customerName || 'Cliente'),
          customerPhone: String(d.customerPhone || ''),
          ruc: String(d.ruc || ''),
          shippingAddress: typeof d.shippingAddress === 'string' ? d.shippingAddress : undefined,
          customerEmail: typeof d.customerEmail === 'string' ? d.customerEmail : undefined,
          createdAt: timestampToIso(d.createdAt),
          updatedAt: timestampToIso(d.updatedAt),
        };
      });
    } catch {
      loadedCustomers = [];
    }
  }

  return {
    config: loadedConfig,
    products: loadedProducts,
    managers: loadedManagers,
    orders: loadedOrders,
    customers: loadedCustomers,
  };
}

export async function loadAuthenticatedCatalogFromFirestore(
  fallbackConfig: StoreConfig
): Promise<{ config: StoreConfig; products: Product[] }> {
  let loadedConfig: StoreConfig = fallbackConfig;
  try {
    const cfgSnap = await getDoc(doc(db, 'storeConfig', 'main'));
    if (cfgSnap.exists()) {
      const d = cfgSnap.data();
      loadedConfig = {
        storeName: String(d.storeName || fallbackConfig.storeName),
        logoUrl: typeof d.logoUrl === 'string' && d.logoUrl.trim() ? d.logoUrl.trim() : undefined,
        whatsappNumber: String(d.whatsappNumber || fallbackConfig.whatsappNumber),
        currency: (d.currency as StoreConfig['currency']) || fallbackConfig.currency,
        welcomeMessage: String(d.welcomeMessage || fallbackConfig.welcomeMessage),
        paymentAlias: typeof d.paymentAlias === 'string' ? d.paymentAlias : undefined,
        bankName: typeof d.bankName === 'string' ? d.bankName : undefined,
        bankAccountNumber: typeof d.bankAccountNumber === 'string' ? d.bankAccountNumber : undefined,
        bankAccountHolder: typeof d.bankAccountHolder === 'string' ? d.bankAccountHolder : undefined,
        updatedAt: timestampToIso(d.updatedAt),
      };
    }
  } catch {
    // Keep fallback config
  }

  let loadedProducts: Product[] = [];
  try {
    const prodSnap = await getDocs(
      query(collection(db, 'products'), where('active', '==', true))
    );
    loadedProducts = prodSnap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        id: String(d.id || docSnap.id),
        name: String(d.name || 'Producto'),
        description: String(d.description || ''),
        category: String(d.category || 'Catálogo'),
        priceCents: Number(d.priceCents || 0),
        currency: (d.currency as Product['currency']) || loadedConfig.currency,
        imageUrl: String(
          d.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
        ),
        stock: Number(d.stock || 0),
        active: d.active !== false,
        sku: typeof d.sku === 'string' ? d.sku : undefined,
        createdAt: timestampToIso(d.createdAt),
        updatedAt: timestampToIso(d.updatedAt),
      };
    });
  } catch {
    loadedProducts = [];
  }

  return { config: loadedConfig, products: loadedProducts };
}


