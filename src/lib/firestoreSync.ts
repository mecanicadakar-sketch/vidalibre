import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import type {
  AdminRoleInfo,
  CurrencyCode,
  CustomerProfile,
  IpSecurityRecord,
  Manager,
  Order,
  OrderItem,
  Product,
  PublicManagerProfile,
  StaffTabRole,
  StoreConfig,
  UsuarioSistemaRecord,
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

export async function syncPublicManagerToFirestore(manager: Manager): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(manager.id);
  const docRef = doc(db, 'publicManagers', docId);
  const payload: Record<string, unknown> = {
    id: docId,
    managerName: ensureMinLen(manager.managerName, 2, 120, 'Gerente'),
    companyName: ensureMinLen(manager.companyName, 2, 120, 'Sucursal'),
    whatsappNumber: sanitizeStrictPhone(manager.whatsappNumber, '+595975635770'),
    active: Boolean(manager.active),
    updatedAt: serverTimestamp(),
  };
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
  if (manager.managerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(manager.managerUid)) {
    payload.managerUid = manager.managerUid;
  }

  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const existingData = snap.data();
      if (!payload.managerUid && typeof existingData.managerUid === 'string') {
        payload.managerUid = existingData.managerUid;
      }
      await updateDoc(docRef, payload);
    } else {
      await setDoc(docRef, payload);
    }
  } catch (err) {
    console.warn(`No se pudo sincronizar publicManagers/${docId}:`, err);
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
  if (manager.managerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(manager.managerUid)) {
    baseFields.managerUid = manager.managerUid;
  }

  let previousEmail: string | undefined;
  let resolvedManagerUid = manager.managerUid;
  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const existingData = snap.data();
      if (typeof existingData.ownerEmail === 'string') {
        previousEmail = existingData.ownerEmail.trim().toLowerCase();
      }
      if (!resolvedManagerUid && typeof existingData.managerUid === 'string') {
        resolvedManagerUid = existingData.managerUid;
        baseFields.managerUid = resolvedManagerUid;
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
  await syncPublicManagerToFirestore({
    ...manager,
    id: docId,
    managerUid: resolvedManagerUid,
  });
}

function buildOrderFirestoreFields(order: Order): Record<string, unknown> {
  const limitedItems = order.items.slice(0, 30);
  const itemIds = limitedItems.map((item) => sanitizeId(item.productId)).filter(Boolean);
  const itemQtys = limitedItems
    .map((item) => Math.max(1, Math.round(Number(item.quantity || 1))))
    .slice(0, itemIds.length);
  if (itemIds.length === 0) {
    itemIds.push('prod-espresso-ceramica');
    itemQtys.push(1);
  }

  const shippingAddress =
    order.shippingAddress && order.shippingAddress.trim().length >= 4
      ? order.shippingAddress.trim().slice(0, 300)
      : 'A coordinar por WhatsApp';

  const baseFields: Record<string, unknown> = {
    orderCode: order.orderCode.trim().slice(0, 32) || 'PED-0001',
    customerName: ensureMinLen(order.customerName, 2, 120, 'Cliente'),
    customerPhone: sanitizePhone(order.customerPhone, '+595981000000'),
    shippingAddress,
    itemIds,
    itemQtys,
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
  if (order.managerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(order.managerUid)) {
    baseFields.managerUid = order.managerUid;
  }
  if (order.customerEmail) {
    baseFields.customerEmail = order.customerEmail.trim().slice(0, 254);
  }
  if (order.locationUrl && /^https:\/\/[^\s]+$/.test(order.locationUrl.trim())) {
    baseFields.locationUrl = order.locationUrl.trim().slice(0, 500);
  }
  if (order.notes) {
    baseFields.notes = order.notes.trim().slice(0, 400);
  }

  return baseFields;
}

export async function syncOrderToFirestore(
  order: Order,
  fallbackOwnerUid: string
): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(order.id);
  const docRef = doc(db, 'orders', docId);
  const baseFields = buildOrderFirestoreFields(order);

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

export async function createPublicOrderInFirestore(order: Order): Promise<boolean> {
  const docId = sanitizeId(order.id);
  const docRef = doc(db, 'orders', docId);
  const ownerUid = hasVerifiedSession() && auth.currentUser ? sanitizeId(auth.currentUser.uid) : 'public_whatsapp';
  const baseFields = buildOrderFirestoreFields({
    ...order,
    status: 'pending_payment',
    paymentStatus: 'unpaid',
  });

  try {
    await setDoc(docRef, {
      id: docId,
      ownerUid,
      ...baseFields,
      createdAt: serverTimestamp(),
    });
    return true;
  } catch (err) {
    console.warn(`No se pudo guardar el pedido ${docId} en Firestore:`, err);
    return false;
  }
}

export async function createPublicCustomerInFirestore(
  customer: CustomerProfile
): Promise<boolean> {
  const code = customer.clientCode.trim().toUpperCase();
  if (!/^CLI-[A-Z0-9]{4,12}$/.test(code)) return false;

  const ownerUid =
    hasVerifiedSession() && auth.currentUser ? sanitizeId(auth.currentUser.uid) : 'public_whatsapp';
  const docRef = doc(db, 'customers', code);
  const ruc =
    customer.ruc && customer.ruc.trim().length >= 4
      ? customer.ruc.trim().slice(0, 32)
      : '0000-0';

  const payload: Record<string, unknown> = {
    clientCode: code,
    ownerUid,
    customerName: ensureMinLen(customer.customerName, 2, 120, 'Cliente'),
    customerPhone: sanitizePhone(customer.customerPhone, '+595981000000'),
    ruc,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  if (customer.shippingAddress && customer.shippingAddress.trim()) {
    payload.shippingAddress = customer.shippingAddress.trim().slice(0, 300);
  }
  if (customer.customerEmail && customer.customerEmail.trim()) {
    payload.customerEmail = customer.customerEmail.trim().slice(0, 254);
  }

  try {
    await setDoc(docRef, payload);
    return true;
  } catch {
    // Non-fatal if clientCode already exists or client is unauthenticated updating existing code
    return false;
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
    customerName: ensureMinLen(customer.customerName, 2, 120, 'Cliente'),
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
      const currentUid =
        auth.currentUser && auth.currentUser.emailVerified ? auth.currentUser.uid : undefined;
      const resolvedManager: Manager = {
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
        managerUid:
          typeof resolvedData.managerUid === 'string' ? resolvedData.managerUid : currentUid,
        createdAt: timestampToIso(resolvedData.createdAt || resolvedData.updatedAt),
        updatedAt: timestampToIso(resolvedData.updatedAt),
      };

      if (currentUid && resolvedData.managerUid !== currentUid) {
        try {
          await updateDoc(doc(db, 'managers', managerId), {
            managerUid: currentUid,
            updatedAt: serverTimestamp(),
          });
        } catch {
          // Non-fatal if manager doc update is blocked
        }
        await syncPublicManagerToFirestore({ ...resolvedManager, managerUid: currentUid });
      }

      return {
        status: 'found',
        manager: resolvedManager,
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
    await deleteDoc(doc(db, 'publicManagers', docId)).catch(() => {});
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `managers/${docId}`);
  }
}

function mapFirestoreOrderDoc(
  docSnap: QueryDocumentSnapshot,
  productLookup: Map<string, Product>,
  fallbackCurrency: CurrencyCode
): Order {
  const d = docSnap.data();
  const itemIds = Array.isArray(d.itemIds) ? d.itemIds.map(String) : [];
  const itemQtys = Array.isArray(d.itemQtys) ? d.itemQtys.map(Number) : [];
  const items: OrderItem[] = itemIds.map((pid, idx) => {
    const matched = productLookup.get(pid);
    const qty = Number.isFinite(itemQtys[idx]) && itemQtys[idx] >= 1 ? Math.round(itemQtys[idx]) : 1;
    const unitPrice = matched?.priceCents || Math.round(Number(d.totalCents || 0) / Math.max(1, qty));
    return {
      productId: pid,
      name: matched?.name || pid,
      quantity: qty,
      unitPriceCents: unitPrice,
      lineTotalCents: unitPrice * qty,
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
    managerUid: typeof d.managerUid === 'string' ? d.managerUid : undefined,
    customerEmail: typeof d.customerEmail === 'string' ? d.customerEmail : undefined,
    shippingAddress: String(d.shippingAddress || ''),
    locationUrl: typeof d.locationUrl === 'string' ? d.locationUrl : undefined,
    notes: typeof d.notes === 'string' ? d.notes : undefined,
    items,
    totalCents: Number(d.totalCents || 0),
    currency: (d.currency as Order['currency']) || fallbackCurrency,
    status,
    paymentMethod: (d.paymentMethod as Order['paymentMethod']) || 'whatsapp_transfer',
    paymentStatus: (d.paymentStatus as Order['paymentStatus']) || 'unpaid',
    whatsappDispatched: false,
    timeline: [
      {
        status,
        label: ORDER_STATUS_META[status]?.label || status,
        timestamp: timestampToIso(d.updatedAt),
        note: 'Sincronizado en tiempo real',
      },
    ],
    createdAt: timestampToIso(d.createdAt),
    updatedAt: timestampToIso(d.updatedAt),
  };
}

export function subscribeToFirestoreOrders(params: {
  isSuperAdmin: boolean;
  userUid: string | null;
  products: Product[];
  fallbackCurrency: CurrencyCode;
  onOrdersUpdate: (orders: Order[], addedOrders: Order[]) => void;
}): () => void {
  const { isSuperAdmin, userUid, products, fallbackCurrency, onOrdersUpdate } = params;
  if (!isSuperAdmin && !userUid) {
    return () => {};
  }
  const productLookup = new Map<string, Product>(products.map((p) => [p.id, p]));
  const ordersQuery = isSuperAdmin
    ? collection(db, 'orders')
    : query(collection(db, 'orders'), where('managerUid', '==', userUid!));

  let initialized = false;
  const knownIds = new Set<string>();

  return onSnapshot(
    ordersQuery,
    (snapshot) => {
      const mapped = snapshot.docs
        .map((docSnap) => mapFirestoreOrderDoc(docSnap, productLookup, fallbackCurrency))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const addedOrders: Order[] = [];
      if (!initialized) {
        for (const o of mapped) knownIds.add(o.id);
        initialized = true;
      } else {
        for (const change of snapshot.docChanges()) {
          if (change.type === 'added' && !knownIds.has(change.doc.id)) {
            const added = mapped.find((o) => o.id === change.doc.id);
            if (added) addedOrders.push(added);
          }
        }
        for (const o of mapped) knownIds.add(o.id);
      }

      onOrdersUpdate(mapped, addedOrders);
    },
    (err) => {
      console.warn('Error en suscripción en tiempo real a pedidos de Firestore:', err);
    }
  );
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
            managerUid: typeof d.managerUid === 'string' ? d.managerUid : undefined,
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
  try {
    const ordersSnap = isSuperAdmin
      ? await getDocs(collection(db, 'orders'))
      : auth.currentUser?.uid
        ? await getDocs(query(collection(db, 'orders'), where('managerUid', '==', auth.currentUser.uid)))
        : null;
    if (ordersSnap) {
      loadedOrders = ordersSnap.docs
        .map((docSnap) => mapFirestoreOrderDoc(docSnap, productLookup, loadedConfig.currency))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
  } catch {
    loadedOrders = [];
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

export async function loadPublicCatalogFromFirestore(
  fallbackConfig: StoreConfig,
  activeManagerId?: string | null
): Promise<{
  config: StoreConfig;
  products: Product[];
  activeManager: PublicManagerProfile | null;
}> {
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

  let loadedActiveManager: PublicManagerProfile | null = null;
  if (activeManagerId && activeManagerId.trim()) {
    try {
      const mgrSnap = await getDoc(doc(db, 'publicManagers', sanitizeId(activeManagerId.trim())));
      if (mgrSnap.exists()) {
        const d = mgrSnap.data();
        if (d.active !== false) {
          loadedActiveManager = {
            id: String(d.id || mgrSnap.id),
            managerName: String(d.managerName || 'Gerente'),
            companyName: String(d.companyName || 'Sucursal'),
            companyRuc: typeof d.companyRuc === 'string' ? d.companyRuc : undefined,
            logoUrl: typeof d.logoUrl === 'string' && d.logoUrl.trim() ? d.logoUrl.trim() : undefined,
            whatsappNumber: String(d.whatsappNumber || loadedConfig.whatsappNumber),
            paymentAlias: typeof d.paymentAlias === 'string' ? d.paymentAlias : undefined,
            bankName: typeof d.bankName === 'string' ? d.bankName : undefined,
            bankAccountNumber:
              typeof d.bankAccountNumber === 'string' ? d.bankAccountNumber : undefined,
            bankAccountHolder:
              typeof d.bankAccountHolder === 'string' ? d.bankAccountHolder : undefined,
            managerUid: typeof d.managerUid === 'string' ? d.managerUid : undefined,
          };
        }
      }
    } catch {
      loadedActiveManager = null;
    }
  }

  return {
    config: loadedConfig,
    products: loadedProducts,
    activeManager: loadedActiveManager,
  };
}

export async function loadAuthenticatedCatalogFromFirestore(
  fallbackConfig: StoreConfig,
  activeManagerId?: string | null
): Promise<{
  config: StoreConfig;
  products: Product[];
  activeManager: PublicManagerProfile | null;
}> {
  return loadPublicCatalogFromFirestore(fallbackConfig, activeManagerId);
}

export async function computePinAccessHash(
  role: 'gerente' | 'personal',
  username: string,
  pin: string
): Promise<string> {
  const cleanUser = username.trim().replace(/^@+/, '').toLowerCase();
  const payload = `vidalibre-pin-v1:${role}:${cleanUser}:${pin}`;
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function syncPinAccessRecord(params: {
  role: 'gerente' | 'personal';
  username: string;
  pin: string;
  nombre: string;
  empresa?: string;
  managerId?: string;
  ownerEmail?: string;
  activa: boolean;
}): Promise<void> {
  if (!hasVerifiedSession()) return;
  const cleanUser = params.username.trim().replace(/^@+/, '').toLowerCase().slice(0, 40);
  if (!/^[a-z0-9._-]{3,40}$/.test(cleanUser) || !params.pin || params.pin.length < 4) return;

  const credHash = await computePinAccessHash(params.role, cleanUser, params.pin);
  const docRef = doc(db, 'pinAccess', credHash);
  const payload: Record<string, unknown> = {
    id: credHash,
    role: params.role,
    username: cleanUser,
    nombre: ensureMinLen(params.nombre, 2, 120, 'Usuario'),
    activa: Boolean(params.activa),
    updatedAt: serverTimestamp(),
  };
  if (params.empresa) payload.empresa = params.empresa.trim().slice(0, 120);
  if (params.managerId) payload.managerId = sanitizeId(params.managerId);
  if (params.ownerEmail) payload.ownerEmail = params.ownerEmail.trim().toLowerCase().slice(0, 254);

  try {
    await setDoc(docRef, payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `pinAccess/${credHash}`);
  }
}

export async function syncUsuarioAndLicencia(params: {
  id: string;
  role: StaffTabRole;
  username?: string;
  email?: string;
  nombre: string;
  empresa?: string;
  whatsappNumber?: string;
  managerId?: string;
  activa: boolean;
}): Promise<void> {
  if (!hasVerifiedSession()) return;
  const userId = sanitizeId(params.id);
  const userRef = doc(db, 'usuarios', userId);
  const cleanEmail = params.email?.trim().toLowerCase().slice(0, 254) || '';
  const cleanUsername = params.username?.trim().replace(/^@+/, '').toLowerCase().slice(0, 40) || '';

  const userPayload: Record<string, unknown> = {
    id: userId,
    role: params.role,
    nombre: ensureMinLen(params.nombre, 2, 120, 'Usuario'),
    activa: Boolean(params.activa),
    licenciaActiva: Boolean(params.activa),
    updatedAt: serverTimestamp(),
  };
  if (cleanUsername) userPayload.username = cleanUsername;
  if (cleanEmail) userPayload.email = cleanEmail;
  if (params.empresa) userPayload.empresa = params.empresa.trim().slice(0, 120);
  if (params.whatsappNumber) userPayload.whatsappNumber = params.whatsappNumber.trim().slice(0, 24);
  if (params.managerId) userPayload.managerId = sanitizeId(params.managerId);

  try {
    const existingSnap = await getDoc(userRef);
    if (existingSnap.exists()) {
      await updateDoc(userRef, userPayload);
    } else {
      await setDoc(userRef, {
        ...userPayload,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `usuarios/${userId}`);
  }

  if (cleanEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    const emailHash = await hashEmailKey(cleanEmail);
    const licRef = doc(db, 'licencias', emailHash);
    const licPayload: Record<string, unknown> = {
      id: emailHash,
      email: cleanEmail,
      role: params.role,
      activa: Boolean(params.activa),
      nombre: ensureMinLen(params.nombre, 2, 120, 'Usuario'),
      updatedAt: serverTimestamp(),
    };
    if (params.empresa) licPayload.empresa = params.empresa.trim().slice(0, 120);
    if (params.managerId) licPayload.managerId = sanitizeId(params.managerId);
    try {
      await setDoc(licRef, licPayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `licencias/${emailHash}`);
    }
  }
}

export async function deleteUsuarioAndLicencia(userId: string, email?: string): Promise<void> {
  if (!hasVerifiedSession()) return;
  try {
    await deleteDoc(doc(db, 'usuarios', sanitizeId(userId)));
  } catch {
    // Non-fatal if missing
  }
  if (email && email.trim()) {
    try {
      const emailHash = await hashEmailKey(email.trim().toLowerCase());
      await deleteDoc(doc(db, 'licencias', emailHash));
    } catch {
      // Non-fatal if missing
    }
  }
}

export async function loadUsuariosFromFirestore(): Promise<UsuarioSistemaRecord[]> {
  if (!hasVerifiedSession()) return [];
  try {
    const snap = await getDocs(collection(db, 'usuarios'));
    return snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        id: String(d.id || docSnap.id),
        role: (d.role as StaffTabRole) || 'personal',
        username: typeof d.username === 'string' ? d.username : undefined,
        email: typeof d.email === 'string' ? d.email : undefined,
        nombre: String(d.nombre || 'Usuario'),
        empresa: typeof d.empresa === 'string' ? d.empresa : undefined,
        whatsappNumber: typeof d.whatsappNumber === 'string' ? d.whatsappNumber : undefined,
        managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
        activa: d.activa !== false,
        licenciaActiva: d.licenciaActiva !== false,
        uid: typeof d.uid === 'string' ? d.uid : undefined,
        createdAt: timestampToIso(d.createdAt),
        updatedAt: timestampToIso(d.updatedAt),
      };
    });
  } catch {
    return [];
  }
}

export interface GoogleLicenseCheckResult {
  authorized: boolean;
  role?: 'super_admin' | 'manager' | 'personal';
  nombre?: string;
  empresa?: string;
  managerId?: string;
  reason?: 'no_license' | 'inactive' | 'role_mismatch' | 'permission_denied';
}

export async function verifyGoogleLicenseInFirestore(
  email: string,
  uid: string
): Promise<GoogleLicenseCheckResult> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return { authorized: false, reason: 'no_license' };

  try {
    const emailHash = await hashEmailKey(cleanEmail);
    const licSnap = await getDoc(doc(db, 'licencias', emailHash));
    if (licSnap.exists()) {
      const d = licSnap.data();
      if (d.activa === false) {
        return { authorized: false, reason: 'inactive' };
      }
      const licRole = String(d.role || 'gerente');
      return {
        authorized: true,
        role:
          licRole === 'admin'
            ? 'super_admin'
            : licRole === 'personal'
              ? 'personal'
              : 'manager',
        nombre: typeof d.nombre === 'string' ? d.nombre : undefined,
        empresa: typeof d.empresa === 'string' ? d.empresa : undefined,
        managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
      };
    }

    // Fallback: check usuarios by email
    const uSnap = await getDocs(
      query(collection(db, 'usuarios'), where('email', '==', cleanEmail))
    );
    if (!uSnap.empty) {
      const d = uSnap.docs[0].data();
      if (d.activa === false || d.licenciaActiva === false) {
        return { authorized: false, reason: 'inactive' };
      }
      const uRole = String(d.role || 'gerente');
      return {
        authorized: true,
        role:
          uRole === 'admin' ? 'super_admin' : uRole === 'personal' ? 'personal' : 'manager',
        nombre: typeof d.nombre === 'string' ? d.nombre : undefined,
        empresa: typeof d.empresa === 'string' ? d.empresa : undefined,
        managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
      };
    }

    // Also check admins/{uid}
    const adminSnap = await getDoc(doc(db, 'admins', sanitizeId(uid)));
    if (adminSnap.exists()) {
      return { authorized: true, role: 'super_admin' };
    }

    return { authorized: false, reason: 'no_license' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('Missing or insufficient permissions')) {
      return { authorized: false, reason: 'permission_denied' };
    }
    return { authorized: false, reason: 'no_license' };
  }
}

export async function loadIpSecurityRecordsFromFirestore(): Promise<IpSecurityRecord[]> {
  if (!hasVerifiedSession()) return [];
  try {
    const snap = await getDocs(collection(db, 'seguridad_ips'));
    return snap.docs
      .map((docSnap) => {
        const d = docSnap.data();
        return {
          id: String(d.id || docSnap.id),
          ip: String(d.ip || docSnap.id),
          intentos: Number(d.intentos || 0),
          bloqueadoHasta: d.bloqueadoHasta ? timestampToIso(d.bloqueadoHasta) : null,
          ultimoFallo: d.ultimoFallo ? timestampToIso(d.ultimoFallo) : undefined,
          updatedAt: timestampToIso(d.updatedAt),
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

export async function unlockIpSecurityRecordInFirestore(ipDocId: string): Promise<void> {
  if (!hasVerifiedSession()) return;
  const cleanId = sanitizeId(ipDocId);
  try {
    await deleteDoc(doc(db, 'seguridad_ips', cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `seguridad_ips/${cleanId}`);
  }
}

const BOOTSTRAP_ADMIN_EMAIL = 'mecanicadakar@gmail.com';

export interface FirestoreRoleResolution {
  roleInfo: AdminRoleInfo | null;
  deniedReason: ManagerLookupResult['status'] | null;
  deniedDetail: string | null;
}

export async function resolveFirestoreRoleForUser(
  fbUser: User,
  defaults?: { storeName?: string; whatsappNumber?: string }
): Promise<FirestoreRoleResolution> {
  const emailLower = (fbUser.email || '').trim().toLowerCase();
  const fallbackStoreName = defaults?.storeName || 'Vida Libre Catalogo';
  const fallbackWhatsapp = defaults?.whatsappNumber || '+595975635770';

  if (!emailLower) {
    return { roleInfo: null, deniedReason: 'not_found', deniedDetail: null };
  }

  if (emailLower === BOOTSTRAP_ADMIN_EMAIL) {
    const adminRef = doc(db, 'admins', fbUser.uid);
    try {
      const snap = await getDoc(adminRef);
      if (!snap.exists()) {
        await setDoc(adminRef, {
          uid: fbUser.uid,
          email: fbUser.email || BOOTSTRAP_ADMIN_EMAIL,
          displayName: fbUser.displayName || 'Administrador General',
          createdAt: serverTimestamp(),
        });
      }
    } catch {
      // Non-fatal if offline or rules temporarily block bootstrap write
    }
    return {
      roleInfo: {
        role: 'super_admin',
        email: fbUser.email || BOOTSTRAP_ADMIN_EMAIL,
        manager: null,
      },
      deniedReason: null,
      deniedDetail: null,
    };
  }

  try {
    const adminSnap = await getDoc(doc(db, 'admins', fbUser.uid));
    if (adminSnap.exists()) {
      return {
        roleInfo: {
          role: 'super_admin',
          email: fbUser.email || emailLower,
          manager: null,
        },
        deniedReason: null,
        deniedDetail: null,
      };
    }
  } catch {
    // Continue to license & manager checks
  }

  const licenseCheck = await verifyGoogleLicenseInFirestore(emailLower, fbUser.uid);
  if (licenseCheck.authorized && licenseCheck.role === 'super_admin') {
    return {
      roleInfo: {
        role: 'super_admin',
        email: fbUser.email || emailLower,
        manager: null,
      },
      deniedReason: null,
      deniedDetail: null,
    };
  }
  if (licenseCheck.authorized && licenseCheck.role === 'personal') {
    return {
      roleInfo: {
        role: 'personal',
        email: fbUser.email || emailLower,
        manager: null,
        staffName: licenseCheck.nombre || fbUser.displayName || 'Personal autorizado',
        staffEmpresa: licenseCheck.empresa || fallbackStoreName,
      },
      deniedReason: null,
      deniedDetail: null,
    };
  }
  if (licenseCheck.reason === 'inactive') {
    return { roleInfo: null, deniedReason: 'inactive', deniedDetail: null };
  }

  const lookup = await lookupFirestoreManagerByEmail(emailLower);
  if (lookup.manager) {
    return {
      roleInfo: {
        role: 'manager',
        email: fbUser.email || lookup.manager.ownerEmail || '',
        manager: lookup.manager,
      },
      deniedReason: null,
      deniedDetail: null,
    };
  }

  if (licenseCheck.authorized && licenseCheck.role === 'manager') {
    return {
      roleInfo: {
        role: 'manager',
        email: fbUser.email || emailLower,
        manager: {
          id: licenseCheck.managerId || `mgr-${fbUser.uid.slice(0, 8)}`,
          ownerEmail: emailLower,
          managerName: licenseCheck.nombre || fbUser.displayName || 'Gerente',
          companyName: licenseCheck.empresa || fallbackStoreName,
          whatsappNumber: fallbackWhatsapp,
          active: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      deniedReason: null,
      deniedDetail: null,
    };
  }

  return {
    roleInfo: null,
    deniedReason: lookup.status,
    deniedDetail: lookup.detail || null,
  };
}




