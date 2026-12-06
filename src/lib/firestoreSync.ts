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
  writeBatch,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import type {
  AdminRoleInfo,
  ClientPortalOrderSummary,
  CurrencyCode,
  CustomerProfile,
  IpSecurityRecord,
  LegacyStaffRole,
  Manager,
  Order,
  OrderItem,
  Product,
  PublicManagerProfile,
  StaffTabRole,
  StoreConfig,
  UsuarioSistemaRecord,
} from '../types.ts';
import { apiFetch } from './api.ts';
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
    storeName: ensureMinLen(config.storeName, 2, 80, 'Venta Libre Catalogo'),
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
    const existingSnap = await getDoc(docRef).catch(() => null);
    if (existingSnap && existingSnap.exists()) {
      const existingData = existingSnap.data();
      if (typeof existingData.adminInboxId === 'string' && /^[a-f0-9]{64}$/.test(existingData.adminInboxId)) {
        payload.adminInboxId = existingData.adminInboxId;
      }
      if (
        typeof existingData.adminInboxPublicKey === 'string' &&
        existingData.adminInboxPublicKey.trim().length >= 64
      ) {
        payload.adminInboxPublicKey = existingData.adminInboxPublicKey.trim();
      }
      await updateDoc(docRef, payload);
    } else {
      await setDoc(docRef, payload);
    }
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
      try {
        await updateDoc(docRef, payload);
      } catch (fullErr) {
        if (payload.managerUid && existingData.managerUid !== payload.managerUid) {
          await updateDoc(docRef, {
            managerUid: payload.managerUid,
            updatedAt: serverTimestamp(),
          });
        } else {
          throw fullErr;
        }
      }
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
  const cleanAccessPin = manager.accessPin?.trim().slice(0, 64);
  if (cleanAccessPin && cleanAccessPin.length >= 4) {
    baseFields.accessPin = cleanAccessPin;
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

export async function syncManagerSelfProfileToFirestore(params: {
  managerId: string;
  ownerEmail?: string;
  logoUrl?: string;
  paymentAlias?: string;
  bankName?: string;
  bankAccountNumber?: string;
  bankAccountHolder?: string;
  newPin?: string;
  previousPin?: string;
  username?: string;
  managerName?: string;
  companyName?: string;
  whatsappNumber?: string;
}): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(params.managerId);
  const safeLogo = sanitizeSafeImageUrl(params.logoUrl, '');
  const cleanAlias = (params.paymentAlias || '').trim().slice(0, 120);
  const cleanBank = (params.bankName || '').trim().slice(0, 80);
  const cleanAccount = (params.bankAccountNumber || '').trim().slice(0, 60);
  const cleanHolder = (params.bankAccountHolder || '').trim().slice(0, 120);
  const cleanNewPin = (params.newPin || '').trim().slice(0, 64);

  const allowedUpdates: Record<string, unknown> = {
    logoUrl: safeLogo,
    paymentAlias: cleanAlias,
    bankName: cleanBank,
    bankAccountNumber: cleanAccount,
    bankAccountHolder: cleanHolder,
    updatedAt: serverTimestamp(),
  };

  const mgrUpdate: Record<string, unknown> = {
    ...allowedUpdates,
    ...(cleanNewPin.length >= 4 ? { accessPin: cleanNewPin } : {}),
  };

  try {
    await updateDoc(doc(db, 'managers', docId), mgrUpdate);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `managers/${docId}`);
  }

  try {
    await updateDoc(doc(db, 'publicManagers', docId), allowedUpdates);
  } catch (err) {
    console.warn(`No se pudo actualizar publicManagers/${docId}:`, err);
  }

  const cleanEmail = params.ownerEmail?.trim().toLowerCase();
  if (cleanEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    try {
      const emailHash = await hashEmailKey(cleanEmail);
      await updateDoc(doc(db, 'managerAccess', emailHash), allowedUpdates);
    } catch {
      // Non-fatal if managerAccess update is skipped
    }
  }

  const cleanUsername = params.username?.trim().toLowerCase();
  if (cleanNewPin.length >= 4 && cleanUsername) {
    const newCredHash = await computePinAccessHash('gerente', cleanUsername, cleanNewPin);
    await setDoc(doc(db, 'pinAccess', newCredHash), {
      id: newCredHash,
      role: 'gerente',
      username: cleanUsername,
      nombre: ensureMinLen(params.managerName || 'Gerente', 2, 120, 'Gerente'),
      empresa: ensureMinLen(params.companyName || 'Sucursal', 2, 120, 'Sucursal'),
      managerId: docId,
      ...(cleanEmail ? { ownerEmail: cleanEmail } : {}),
      ...(params.whatsappNumber
        ? { whatsappNumber: sanitizeStrictPhone(params.whatsappNumber, '+595975635770') }
        : {}),
      activa: true,
      updatedAt: serverTimestamp(),
    });
    if (params.previousPin && params.previousPin.trim().length >= 4 && params.previousPin.trim() !== cleanNewPin) {
      const oldCredHash = await computePinAccessHash('gerente', cleanUsername, params.previousPin.trim());
      if (oldCredHash !== newCredHash) {
        await deleteDoc(doc(db, 'pinAccess', oldCredHash)).catch(() => {});
      }
    }
  }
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
    baseFields.customerEmail = order.customerEmail.trim().toLowerCase().slice(0, 254);
  }
  if (order.locationUrl && /^https:\/\/[^\s]+$/.test(order.locationUrl.trim())) {
    baseFields.locationUrl = order.locationUrl.trim().slice(0, 500);
  }
  if (order.notes) {
    baseFields.notes = order.notes.trim().slice(0, 400);
  }
  if (order.ticketNumber) {
    baseFields.ticketNumber = order.ticketNumber.trim().slice(0, 32);
  }
  if (typeof order.discountCents === 'number' && Number.isFinite(order.discountCents)) {
    baseFields.discountCents = Math.max(0, Math.round(order.discountCents));
  }
  if (typeof order.cashReceivedCents === 'number' && Number.isFinite(order.cashReceivedCents)) {
    baseFields.cashReceivedCents = Math.max(0, Math.round(order.cashReceivedCents));
  }
  if (typeof order.changeCents === 'number' && Number.isFinite(order.changeCents)) {
    baseFields.changeCents = Math.max(0, Math.round(order.changeCents));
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
    await syncOrderToCustomerTrackingDocs({ ...order, id: docId }).catch(() => {});
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `orders/${docId}`);
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64ToBytes(b64: string): Uint8Array {
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function encryptOrderEnvelopeBrowser(
  orderObj: Order,
  inboxPublicKeySpkiB64: string
): Promise<{ id: string; ek: string; iv: string; tag: string; ct: string; ts: string } | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle) return null;
  try {
    const dek = window.crypto.getRandomValues(new Uint8Array(32));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const aesKey = await window.crypto.subtle.importKey('raw', dek, 'AES-GCM', false, ['encrypt']);
    const plaintext = new TextEncoder().encode(JSON.stringify(orderObj));
    const encryptedBuffer = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      aesKey,
      plaintext
    );
    const encryptedBytes = new Uint8Array(encryptedBuffer);
    if (encryptedBytes.length < 16) return null;
    const ct = encryptedBytes.slice(0, encryptedBytes.length - 16);
    const tag = encryptedBytes.slice(encryptedBytes.length - 16);

    const spkiBytes = base64ToBytes(inboxPublicKeySpkiB64);
    const rsaKey = await window.crypto.subtle.importKey(
      'spki',
      spkiBytes.buffer as ArrayBuffer,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt']
    );
    const ekBuffer = await window.crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsaKey, dek);

    return {
      id: String(orderObj.id),
      ek: bytesToBase64Url(new Uint8Array(ekBuffer)),
      iv: bytesToBase64Url(iv),
      tag: bytesToBase64Url(tag),
      ct: bytesToBase64Url(ct),
      ts: String(orderObj.createdAt || new Date().toISOString()),
    };
  } catch {
    return null;
  }
}

async function deliverOrderEnvelopeToInbox(
  orderObj: Order,
  inboxId: string,
  inboxPublicKey: string
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(inboxId) || !inboxPublicKey.trim()) return;
  const envelope = await encryptOrderEnvelopeBrowser(orderObj, inboxPublicKey.trim());
  if (!envelope) return;
  const inboxRef = doc(db, 'orderInboxes', inboxId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const snap = await getDocFromServer(inboxRef).catch(() => getDoc(inboxRef));
      if (!snap.exists()) return;
      const prevItems = Array.isArray(snap.data().items) ? snap.data().items : [];
      const nextItems = [...prevItems.slice(-99), envelope];
      await updateDoc(inboxRef, {
        items: nextItems,
        updatedAt: serverTimestamp(),
      });
      return;
    } catch {
      // Retry once on concurrent write conflict
    }
  }
}

export async function createPublicOrderInFirestore(order: Order): Promise<boolean> {
  const docId = sanitizeId(order.id);
  const docRef = doc(db, 'orders', docId);
  const ownerUid =
    hasVerifiedSession() && auth.currentUser ? sanitizeId(auth.currentUser.uid) : 'public_whatsapp';
  let resolvedManagerUid = order.managerUid;
  let resolvedManagerCompany = order.managerCompany;
  let resolvedManagerWhatsapp = order.managerWhatsapp;
  let inboxId = '';
  let inboxPublicKey = '';
  let adminInboxId = '';
  let adminInboxPublicKey = '';

  const [pmSnapRes, cfgSnapRes] = await Promise.all([
    order.managerId
      ? getDoc(doc(db, 'publicManagers', sanitizeId(order.managerId))).catch(() => null)
      : Promise.resolve(null),
    getDoc(doc(db, 'storeConfig', 'main')).catch(() => null),
  ]);

  if (cfgSnapRes && cfgSnapRes.exists()) {
    const cfgData = cfgSnapRes.data();
    if (typeof cfgData.adminInboxId === 'string' && /^[a-f0-9]{64}$/.test(cfgData.adminInboxId)) {
      adminInboxId = cfgData.adminInboxId;
    }
    if (typeof cfgData.adminInboxPublicKey === 'string' && cfgData.adminInboxPublicKey.trim().length >= 64) {
      adminInboxPublicKey = cfgData.adminInboxPublicKey.trim();
    }
  }

  if (pmSnapRes && pmSnapRes.exists()) {
    const pmData = pmSnapRes.data();
    const pmUid = pmData.managerUid;
    if (!resolvedManagerUid && typeof pmUid === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(pmUid)) {
      resolvedManagerUid = pmUid;
    }
    if (!resolvedManagerCompany && typeof pmData.companyName === 'string') {
      resolvedManagerCompany = pmData.companyName;
    }
    if (!resolvedManagerWhatsapp && typeof pmData.whatsappNumber === 'string') {
      resolvedManagerWhatsapp = pmData.whatsappNumber;
    }
    if (typeof pmData.inboxId === 'string' && /^[a-f0-9]{64}$/.test(pmData.inboxId)) {
      inboxId = pmData.inboxId;
    }
    if (typeof pmData.inboxPublicKey === 'string' && pmData.inboxPublicKey.trim().length >= 64) {
      inboxPublicKey = pmData.inboxPublicKey.trim();
    }
  }
  const normalizedOrder: Order = {
    ...order,
    id: docId,
    managerUid: resolvedManagerUid,
    managerCompany: resolvedManagerCompany,
    managerWhatsapp: resolvedManagerWhatsapp,
    status: 'pending_payment',
    paymentStatus: 'unpaid',
  };
  const baseFields = buildOrderFirestoreFields(normalizedOrder);

  const cleanCode = normalizeClientCodeClean(normalizedOrder.clientCode);
  const trackingToken = `tok_${docId}`;
  const trackHash = await computeOrderTrackingHash(docId, trackingToken);
  const trackingRef = doc(db, 'orderTracking', trackHash);
  const trackingPayload = buildOrderTrackingFirestoreFields(normalizedOrder, trackHash, true);

  let codeOrdersRef: ReturnType<typeof doc> | null = null;
  let codeOrdersPayload: Record<string, unknown> | null = null;
  let existingCodeOrdersExists = false;
  let existingCodeOrdersData: Record<string, unknown> | null = null;
  if (cleanCode) {
    try {
      const codeHash = await computeClientCodeOrdersHash(cleanCode);
      codeOrdersRef = doc(db, 'clientCodeOrders', codeHash);
      const existingCodeOrdersSnap = await getDoc(codeOrdersRef).catch(() => null);
      existingCodeOrdersExists = Boolean(existingCodeOrdersSnap && existingCodeOrdersSnap.exists());
      existingCodeOrdersData = existingCodeOrdersExists
        ? (existingCodeOrdersSnap!.data() as Record<string, unknown>)
        : null;
      const prevList =
        existingCodeOrdersData && Array.isArray(existingCodeOrdersData.orders)
          ? (existingCodeOrdersData.orders as ClientPortalOrderSummary[])
          : [];
      const portalSummary = toPortalOrderSummaryFromOrder(normalizedOrder);
      const mergedList = [
        portalSummary,
        ...prevList.filter((o) => o && o.id !== docId),
      ].slice(0, 50);
      codeOrdersPayload = {
        id: codeHash,
        clientCode: cleanCode,
        ...(normalizedOrder.managerId ? { managerId: sanitizeId(normalizedOrder.managerId) } : {}),
        orders: mergedList,
        updatedAt: serverTimestamp(),
      };
    } catch {
      codeOrdersRef = null;
      codeOrdersPayload = null;
    }
  }

  const deliverToConfiguredInboxes = async () => {
    if (inboxId && inboxPublicKey) {
      await deliverOrderEnvelopeToInbox(normalizedOrder, inboxId, inboxPublicKey).catch(() => {});
    }
    if (adminInboxId && adminInboxPublicKey && adminInboxId !== inboxId) {
      await deliverOrderEnvelopeToInbox(normalizedOrder, adminInboxId, adminInboxPublicKey).catch(() => {});
    }
  };

  try {
    const batch = writeBatch(db);
    batch.set(docRef, {
      id: docId,
      ownerUid,
      ...baseFields,
      createdAt: serverTimestamp(),
    });
    batch.set(trackingRef, trackingPayload);
    if (codeOrdersRef && codeOrdersPayload) {
      if (existingCodeOrdersExists) {
        batch.update(codeOrdersRef, {
          ...(codeOrdersPayload.managerId && !existingCodeOrdersData?.managerId
            ? { managerId: codeOrdersPayload.managerId }
            : {}),
          orders: codeOrdersPayload.orders,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(codeOrdersRef, codeOrdersPayload);
      }
    }
    await batch.commit();
    await deliverToConfiguredInboxes();
    return true;
  } catch (batchErr) {
    try {
      const trackingBatch = writeBatch(db);
      trackingBatch.set(docRef, {
        id: docId,
        ownerUid,
        ...baseFields,
        createdAt: serverTimestamp(),
      });
      trackingBatch.set(trackingRef, trackingPayload);
      await trackingBatch.commit();
      await deliverToConfiguredInboxes();
      return true;
    } catch {
      try {
        await setDoc(docRef, {
          id: docId,
          ownerUid,
          ...baseFields,
          createdAt: serverTimestamp(),
        });
        await deliverToConfiguredInboxes();
        return true;
      } catch {
        console.warn(`No se pudo guardar el pedido ${docId} en Firestore:`, batchErr);
        return false;
      }
    }
  }
}

function normalizeClientCodeClean(raw?: string): string {
  const clean = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  return /^CLI-[A-Z0-9]{4,12}$/.test(clean) ? clean : '';
}

function compactSummaryItemsForDoc(items: OrderItem[]): OrderItem[] {
  return (items || []).slice(0, 30).map((it) => {
    const rawImg = String(it.imageUrl || '');
    const safeImg =
      rawImg && rawImg.length <= 512 && !rawImg.startsWith('data:')
        ? rawImg
        : '/src/assets/images/product_espresso_set_1795709295047.jpg';
    return {
      productId: sanitizeId(it.productId || 'prod'),
      name: String(it.name || 'Producto').slice(0, 120),
      quantity: Math.max(1, Math.round(Number(it.quantity || 1))),
      unitPriceCents: Math.max(0, Math.round(Number(it.unitPriceCents || 0))),
      lineTotalCents: Math.max(0, Math.round(Number(it.lineTotalCents || 0))),
      imageUrl: safeImg,
    };
  });
}

function toPortalOrderSummaryFromOrder(order: Order): ClientPortalOrderSummary {
  const cleanCode = normalizeClientCodeClean(order.clientCode);
  const compactItems = compactSummaryItemsForDoc(order.items);
  return {
    id: sanitizeId(order.id),
    orderCode: order.orderCode.trim().slice(0, 32) || 'PED-0001',
    ...(cleanCode ? { clientCode: cleanCode } : {}),
    ...(order.billingDate ? { billingDate: order.billingDate.trim().slice(0, 40) } : {}),
    customerName: ensureMinLen(order.customerName, 2, 120, 'Cliente'),
    ...(order.customerPhone ? { customerPhone: order.customerPhone.trim().slice(0, 24) } : {}),
    ...(order.ruc ? { ruc: order.ruc.trim().slice(0, 32) } : {}),
    ...(order.customerEmail ? { customerEmail: order.customerEmail.trim().toLowerCase().slice(0, 254) } : {}),
    ...(order.shippingAddress ? { shippingAddress: order.shippingAddress.trim().slice(0, 300) } : {}),
    totalCents: Math.max(0, Math.round(order.totalCents)),
    ...(typeof order.discountCents === 'number'
      ? { discountCents: Math.max(0, Math.round(order.discountCents)) }
      : {}),
    ...(typeof order.cashReceivedCents === 'number'
      ? { cashReceivedCents: Math.max(0, Math.round(order.cashReceivedCents)) }
      : {}),
    ...(typeof order.changeCents === 'number'
      ? { changeCents: Math.max(0, Math.round(order.changeCents)) }
      : {}),
    currency: order.currency,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    ...(order.ticketNumber ? { ticketNumber: order.ticketNumber.trim().slice(0, 32) } : {}),
    itemsSummary:
      compactItems.map((i) => `${i.quantity}× ${i.name}`).join(', ').slice(0, 240) ||
      'Pedido del catálogo',
    items: compactItems,
    ...(order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
    ...(order.managerCompany ? { managerCompany: order.managerCompany.trim().slice(0, 120) } : {}),
    ...(order.managerWhatsapp ? { managerWhatsapp: order.managerWhatsapp.trim().slice(0, 24) } : {}),
    trackingToken: `tok_${sanitizeId(order.id)}`,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt || order.createdAt,
  };
}

function buildOrderTrackingFirestoreFields(
  order: Order,
  trackHash: string,
  includeCreatedAt: boolean
): Record<string, unknown> {
  const docId = sanitizeId(order.id);
  const cleanCode = normalizeClientCodeClean(order.clientCode);
  const rawOrderCode = order.orderCode.trim().slice(0, 32);
  const safeOrderCode = rawOrderCode.length >= 3 ? rawOrderCode : `PED-${docId}`.slice(0, 32);
  const timeline =
    Array.isArray(order.timeline) && order.timeline.length > 0
      ? order.timeline.slice(-20).map((t) => ({
          status: t.status,
          label: String(t.label || ORDER_STATUS_META[t.status]?.label || t.status).slice(0, 120),
          timestamp: String(t.timestamp || order.updatedAt || new Date().toISOString()),
          ...(t.note ? { note: String(t.note).slice(0, 240) } : {}),
        }))
      : [
          {
            status: order.status,
            label: ORDER_STATUS_META[order.status]?.label || order.status,
            timestamp: order.updatedAt || order.createdAt || new Date().toISOString(),
            note: 'Actualizado',
          },
        ];

  const payload: Record<string, unknown> = {
    id: trackHash,
    orderId: docId,
    orderCode: safeOrderCode,
    ...(cleanCode ? { clientCode: cleanCode } : {}),
    customerName: ensureMinLen(order.customerName, 2, 120, 'Cliente'),
    totalCents: Math.max(0, Math.min(1000000000, Math.round(order.totalCents))),
    ...(typeof order.discountCents === 'number'
      ? { discountCents: Math.max(0, Math.min(1000000000, Math.round(order.discountCents))) }
      : {}),
    ...(typeof order.cashReceivedCents === 'number'
      ? { cashReceivedCents: Math.max(0, Math.min(1000000000, Math.round(order.cashReceivedCents))) }
      : {}),
    ...(typeof order.changeCents === 'number'
      ? { changeCents: Math.max(0, Math.min(1000000000, Math.round(order.changeCents))) }
      : {}),
    currency: order.currency,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    ...(order.ticketNumber ? { ticketNumber: order.ticketNumber.trim().slice(0, 32) } : {}),
    items: compactSummaryItemsForDoc(order.items),
    ...(order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
    ...(order.managerCompany ? { managerCompany: order.managerCompany.trim().slice(0, 120) } : {}),
    ...(order.managerWhatsapp ? { managerWhatsapp: order.managerWhatsapp.trim().slice(0, 24) } : {}),
    timeline,
    updatedAt: serverTimestamp(),
  };

  if (includeCreatedAt) {
    payload.createdAt = serverTimestamp();
  }
  return payload;
}

export async function computeClientCodeOrdersHash(clientCode: string): Promise<string> {
  const clean = clientCode.trim().toUpperCase().replace(/\s+/g, '');
  const bytes = new TextEncoder().encode(`vidalibre-client-orders-v1:${clean}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeOrderTrackingHash(
  orderId: string,
  trackingToken: string
): Promise<string> {
  const cleanId = sanitizeId(orderId);
  const cleanToken = trackingToken.trim();
  const bytes = new TextEncoder().encode(`vidalibre-order-track-v1:${cleanId}:${cleanToken}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function syncOrderToCustomerTrackingDocs(order: Order): Promise<void> {
  if (!hasVerifiedSession()) return;
  const docId = sanitizeId(order.id);
  const trackHash = await computeOrderTrackingHash(docId, `tok_${docId}`);
  const trackRef = doc(db, 'orderTracking', trackHash);

  try {
    const existingTrack = await getDoc(trackRef).catch(() => null);
    if (existingTrack && existingTrack.exists()) {
      const exData = existingTrack.data();
      const fields = buildOrderTrackingFirestoreFields(order, trackHash, false);
      delete fields.id;
      delete fields.orderId;
      delete fields.orderCode;
      delete fields.currency;
      if (exData.managerId && fields.managerId !== exData.managerId) {
        fields.managerId = exData.managerId;
      }
      await updateDoc(trackRef, fields);
    } else {
      await setDoc(trackRef, buildOrderTrackingFirestoreFields(order, trackHash, true));
    }
  } catch {
    // Non-fatal if tracking snapshot sync fails
  }

  const cleanCode = normalizeClientCodeClean(order.clientCode);
  if (cleanCode) {
    try {
      const codeHash = await computeClientCodeOrdersHash(cleanCode);
      const codeOrdersRef = doc(db, 'clientCodeOrders', codeHash);
      const existingSnap = await getDoc(codeOrdersRef).catch(() => null);
      const prevList =
        existingSnap && existingSnap.exists() && Array.isArray(existingSnap.data().orders)
          ? (existingSnap.data().orders as ClientPortalOrderSummary[])
          : [];
      const summary = toPortalOrderSummaryFromOrder(order);
      const nextList = [summary, ...prevList.filter((o) => o && o.id !== docId)]
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, 50);

      if (existingSnap && existingSnap.exists()) {
        const exData = existingSnap.data();
        await updateDoc(codeOrdersRef, {
          ...(!exData.managerId && order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
          orders: nextList,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(codeOrdersRef, {
          id: codeHash,
          clientCode: cleanCode,
          ...(order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
          orders: nextList,
          updatedAt: serverTimestamp(),
        });
      }
    } catch {
      // Non-fatal if clientCodeOrders sync fails
    }
  }
}

export async function lookupClientCodeOrdersFromFirestore(
  clientCode: string
): Promise<ClientPortalOrderSummary[]> {
  const cleanCode = normalizeClientCodeClean(clientCode);
  if (!cleanCode) return [];
  try {
    const codeHash = await computeClientCodeOrdersHash(cleanCode);
    const snap = await getDocFromServer(doc(db, 'clientCodeOrders', codeHash)).catch(() =>
      getDoc(doc(db, 'clientCodeOrders', codeHash))
    );
    if (!snap.exists()) return [];
    const data = snap.data();
    return Array.isArray(data.orders) ? (data.orders as ClientPortalOrderSummary[]) : [];
  } catch {
    return [];
  }
}

export async function lookupOrderTrackingFromFirestore(
  orderId: string,
  trackingToken: string
): Promise<Order | null> {
  const cleanId = sanitizeId(orderId);
  const cleanToken = trackingToken.trim() || `tok_${cleanId}`;
  if (!cleanId) return null;
  try {
    const trackHash = await computeOrderTrackingHash(cleanId, cleanToken);
    const snap = await getDocFromServer(doc(db, 'orderTracking', trackHash)).catch(() =>
      getDoc(doc(db, 'orderTracking', trackHash))
    );
    if (!snap.exists()) return null;
    const d = snap.data();
    const createdAt = timestampToIso(d.createdAt);
    const updatedAt = timestampToIso(d.updatedAt || d.createdAt);
    return {
      id: String(d.orderId || cleanId),
      orderCode: String(d.orderCode || cleanId),
      clientCode: typeof d.clientCode === 'string' ? d.clientCode : undefined,
      customerName: String(d.customerName || 'Cliente'),
      customerPhone: '',
      shippingAddress: 'A coordinar por WhatsApp',
      items: Array.isArray(d.items) ? (d.items as OrderItem[]) : [],
      totalCents: Number(d.totalCents || 0),
      discountCents: typeof d.discountCents === 'number' ? d.discountCents : undefined,
      cashReceivedCents: typeof d.cashReceivedCents === 'number' ? d.cashReceivedCents : undefined,
      changeCents: typeof d.changeCents === 'number' ? d.changeCents : undefined,
      currency: (d.currency as CurrencyCode) || 'USD',
      status: (d.status as Order['status']) || 'pending_payment',
      paymentMethod: (d.paymentMethod as Order['paymentMethod']) || 'whatsapp_transfer',
      paymentStatus: (d.paymentStatus as Order['paymentStatus']) || 'unpaid',
      ticketNumber: typeof d.ticketNumber === 'string' ? d.ticketNumber : undefined,
      managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
      managerCompany: typeof d.managerCompany === 'string' ? d.managerCompany : undefined,
      managerWhatsapp: typeof d.managerWhatsapp === 'string' ? d.managerWhatsapp : undefined,
      whatsappDispatched: false,
      timeline: Array.isArray(d.timeline)
        ? (d.timeline as Order['timeline'])
        : [
            {
              status: (d.status as Order['status']) || 'pending_payment',
              label:
                ORDER_STATUS_META[(d.status as Order['status']) || 'pending_payment']?.label ||
                String(d.status || 'Pendiente'),
              timestamp: updatedAt,
            },
          ],
      createdAt,
      updatedAt,
    };
  } catch {
    return null;
  }
}

export async function computeClientCodeProfileHash(clientCode: string): Promise<string> {
  const clean = clientCode.trim().toUpperCase();
  const bytes = new TextEncoder().encode(`vidalibre-client-profile-v1:${clean}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sanitizeOptionalCodeProfilePhone(raw?: string): string {
  const clean = String(raw || '').trim().slice(0, 24);
  if (!clean || clean.length < 7 || !/^[0-9+\-\s()]+$/.test(clean)) return '';
  return clean;
}

function sanitizeOptionalCodeProfileRuc(raw?: string): string {
  const clean = String(raw || '').trim().slice(0, 32);
  return clean.length >= 4 ? clean : '';
}

export async function lookupClientCodeProfileFromFirestore(
  clientCode: string
): Promise<CustomerProfile | null> {
  const cleanCode = clientCode.trim().toUpperCase().replace(/\s+/g, '');
  if (!/^CLI-[A-Z0-9]{4,12}$/.test(cleanCode)) return null;
  try {
    const codeHash = await computeClientCodeProfileHash(cleanCode);
    const snap = await getDoc(doc(db, 'clientCodeProfiles', codeHash));
    if (!snap.exists()) return null;
    const d = snap.data();
    return {
      clientCode: String(d.clientCode || cleanCode),
      customerName: String(d.customerName || 'Cliente'),
      customerPhone: String(d.customerPhone || ''),
      ruc: String(d.ruc || ''),
      shippingAddress: typeof d.shippingAddress === 'string' && d.shippingAddress ? d.shippingAddress : undefined,
      customerEmail: typeof d.customerEmail === 'string' && d.customerEmail ? d.customerEmail : undefined,
      locationUrl: typeof d.locationUrl === 'string' && d.locationUrl ? d.locationUrl : undefined,
      locationLat: typeof d.locationLat === 'number' && Number.isFinite(d.locationLat) ? d.locationLat : undefined,
      locationLng: typeof d.locationLng === 'number' && Number.isFinite(d.locationLng) ? d.locationLng : undefined,
      createdAt: timestampToIso(d.updatedAt),
      updatedAt: timestampToIso(d.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function syncClientCodeProfileToFirestore(params: {
  clientCode: string;
  customerName: string;
  customerPhone?: string;
  ruc?: string;
  shippingAddress?: string;
  customerEmail?: string;
  locationUrl?: string;
  locationLat?: number;
  locationLng?: number;
  managerId?: string;
  managerUid?: string;
  managerOwnerEmail?: string;
}): Promise<boolean> {
  const code = params.clientCode.trim().toUpperCase().replace(/\s+/g, '');
  if (!/^CLI-[A-Z0-9]{4,12}$/.test(code)) return false;

  try {
    const codeHash = await computeClientCodeProfileHash(code);
    const docRef = doc(db, 'clientCodeProfiles', codeHash);
    const existingSnap = await getDoc(docRef).catch(() => null);
    const existing = existingSnap && existingSnap.exists() ? existingSnap.data() : null;

    const cleanName = ensureMinLen(params.customerName, 2, 120, 'Cliente');
    const cleanPhone = sanitizeOptionalCodeProfilePhone(params.customerPhone);
    const cleanRuc = sanitizeOptionalCodeProfileRuc(params.ruc);
    const cleanAddress = (params.shippingAddress || existing?.shippingAddress || '')
      .toString()
      .trim()
      .slice(0, 300);
    const cleanEmail = (params.customerEmail || existing?.customerEmail || '')
      .toString()
      .trim()
      .slice(0, 254);
    const rawLocationUrl = (params.locationUrl || existing?.locationUrl || '').toString().trim().slice(0, 500);
    const cleanLocationUrl = /^https?:\/\/[^\s]+$/i.test(rawLocationUrl) ? rawLocationUrl : '';
    const lat =
      typeof params.locationLat === 'number' && Number.isFinite(params.locationLat)
        ? Number(params.locationLat.toFixed(6))
        : typeof existing?.locationLat === 'number'
          ? existing.locationLat
          : undefined;
    const lng =
      typeof params.locationLng === 'number' && Number.isFinite(params.locationLng)
        ? Number(params.locationLng.toFixed(6))
        : typeof existing?.locationLng === 'number'
          ? existing.locationLng
          : undefined;

    if (existing) {
      const updatePayload: Record<string, unknown> = {
        customerName: cleanName,
        customerPhone: cleanPhone || (typeof existing.customerPhone === 'string' ? existing.customerPhone : ''),
        ruc: cleanRuc || (typeof existing.ruc === 'string' ? existing.ruc : ''),
        updatedAt: serverTimestamp(),
      };
      if (cleanAddress) updatePayload.shippingAddress = cleanAddress;
      if (cleanEmail) updatePayload.customerEmail = cleanEmail;
      if (cleanLocationUrl) updatePayload.locationUrl = cleanLocationUrl;
      if (lat !== undefined && lat >= -90 && lat <= 90) updatePayload.locationLat = lat;
      if (lng !== undefined && lng >= -180 && lng <= 180) updatePayload.locationLng = lng;
      await updateDoc(docRef, updatePayload);
      return true;
    }

    const ownerUid =
      !params.managerId && hasVerifiedSession() && auth.currentUser
        ? sanitizeId(auth.currentUser.uid)
        : 'public_whatsapp';
    const payload: Record<string, unknown> = {
      id: codeHash,
      clientCode: code,
      customerName: cleanName,
      customerPhone: cleanPhone,
      ruc: cleanRuc,
      ownerUid,
      updatedAt: serverTimestamp(),
    };
    if (cleanAddress) payload.shippingAddress = cleanAddress;
    if (cleanEmail) payload.customerEmail = cleanEmail;
    if (cleanLocationUrl) payload.locationUrl = cleanLocationUrl;
    if (lat !== undefined && lat >= -90 && lat <= 90) payload.locationLat = lat;
    if (lng !== undefined && lng >= -180 && lng <= 180) payload.locationLng = lng;
    if (params.managerId) payload.managerId = sanitizeId(params.managerId);
    if (params.managerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(params.managerUid)) {
      payload.managerUid = params.managerUid;
    }
    if (params.managerOwnerEmail) {
      payload.managerOwnerEmail = params.managerOwnerEmail.trim().toLowerCase().slice(0, 254);
    }
    await setDoc(docRef, payload);
    return true;
  } catch {
    return false;
  }
}

export async function backfillClientCodeProfilesInFirestore(
  clients: UsuarioSistemaRecord[]
): Promise<void> {
  if (!hasVerifiedSession()) return;
  const candidates = clients
    .filter(
      (c) =>
        c.role === 'cliente' &&
        c.clientCode &&
        /^CLI-[A-Z0-9]{4,12}$/.test(c.clientCode.trim().toUpperCase())
    )
    .slice(0, 15);
  if (candidates.length === 0) return;

  await Promise.all(
    candidates.map(async (c) => {
      try {
        const cleanCode = c.clientCode!.trim().toUpperCase();
        const codeHash = await computeClientCodeProfileHash(cleanCode);
        const snap = await getDoc(doc(db, 'clientCodeProfiles', codeHash));
        if (snap.exists()) return;
        await syncClientCodeProfileToFirestore({
          clientCode: cleanCode,
          customerName: c.nombre,
          customerPhone: c.whatsappNumber,
          ruc: c.ruc,
          customerEmail: c.email,
          managerId: c.managerId,
          managerUid: c.managerUid,
          managerOwnerEmail: c.managerOwnerEmail,
        });
      } catch {
        // Non-fatal backfill
      }
    })
  );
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

  let savedProfile = false;
  try {
    savedProfile = await syncClientCodeProfileToFirestore({
      clientCode: code,
      customerName: customer.customerName,
      customerPhone: customer.customerPhone,
      ruc: customer.ruc,
      shippingAddress: customer.shippingAddress,
      customerEmail: customer.customerEmail,
      locationUrl: customer.locationUrl,
      locationLat: customer.locationLat,
      locationLng: customer.locationLng,
    });
  } catch {
    savedProfile = false;
  }

  try {
    await setDoc(docRef, payload);
    return true;
  } catch {
    // Non-fatal if clientCode already exists or client is unauthenticated updating existing code
    return savedProfile;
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
        companyName: config.storeName || 'Venta Libre Catalogo',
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

  // Provision Option B Super Admin encrypted inbox & backfill historical orders to encrypted inboxes
  if (isSameActiveAdmin()) {
    try {
      const idToken = await auth.currentUser?.getIdToken().catch(() => null);
      if (idToken) {
        const prepRes = await apiFetch('/api/orders?action=prepare-admin-inbox', {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        });
        const prepCt = prepRes.headers.get('content-type') || '';
        if (prepRes.ok && prepCt.includes('application/json')) {
          const prep = (await prepRes.json()) as {
            ok?: boolean;
            adminCredHash?: string;
            adminUsername?: string;
            inboxId?: string;
            inboxPublicKey?: string;
            encryptedPrivateKey?: string;
          };
          if (
            prep.ok &&
            prep.adminCredHash &&
            prep.adminUsername &&
            prep.inboxId &&
            prep.inboxPublicKey &&
            prep.encryptedPrivateKey
          ) {
            await updateDoc(doc(db, 'storeConfig', 'main'), {
              adminInboxId: prep.inboxId,
              adminInboxPublicKey: prep.inboxPublicKey,
              updatedAt: serverTimestamp(),
            }).catch(() => {});

            await setDoc(doc(db, 'pinAccess', prep.adminCredHash), {
              id: prep.adminCredHash,
              role: 'admin',
              username: prep.adminUsername,
              nombre: 'Administrador General',
              managerId: '__admin__',
              ownerEmail: 'mecanicadakar@gmail.com',
              activa: true,
              updatedAt: serverTimestamp(),
            }).catch(() => {});

            const existingKeySnap = await getDoc(doc(db, 'managerOrderKeys', prep.adminCredHash)).catch(
              () => null
            );
            const existingOverrides =
              existingKeySnap?.exists() &&
              existingKeySnap.data().statusOverrides &&
              typeof existingKeySnap.data().statusOverrides === 'object'
                ? existingKeySnap.data().statusOverrides
                : {};
            await setDoc(doc(db, 'managerOrderKeys', prep.adminCredHash), {
              id: prep.adminCredHash,
              managerId: '__admin__',
              inboxId: prep.inboxId,
              inboxPublicKey: prep.inboxPublicKey,
              encryptedPrivateKey: prep.encryptedPrivateKey,
              statusOverrides: existingOverrides,
              updatedAt: serverTimestamp(),
            }).catch(() => {});

            const adminInboxRef = doc(db, 'orderInboxes', prep.inboxId);
            const adminInboxSnap = await getDoc(adminInboxRef).catch(() => null);
            const existingInboxItems =
              adminInboxSnap?.exists() && Array.isArray(adminInboxSnap.data().items)
                ? (adminInboxSnap.data().items as Array<{ id?: string }>)
                : [];
            const seenAdminOrderIds = new Set(
              existingInboxItems.map((it) => String(it?.id || '')).filter(Boolean)
            );
            const missingAdminOrders = [...orders]
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              .slice(-100)
              .filter((o) => o?.id && !seenAdminOrderIds.has(o.id));
            if (!adminInboxSnap || !adminInboxSnap.exists() || missingAdminOrders.length > 0) {
              const newEnvelopes: Record<string, unknown>[] = [];
              for (const ord of missingAdminOrders) {
                const env = await encryptOrderEnvelopeBrowser(ord, prep.inboxPublicKey);
                if (env) newEnvelopes.push(env);
              }
              const mergedInboxItems = [...existingInboxItems, ...newEnvelopes].slice(-100);
              await setDoc(adminInboxRef, {
                id: prep.inboxId,
                managerId: '__admin__',
                items: mergedInboxItems,
                updatedAt: serverTimestamp(),
              }).catch(() => {});
            }
          }
        }
      }
    } catch {
      // Non-fatal Option B admin inbox provisioning
    }

    for (const mgr of managers) {
      if (!isSameActiveAdmin() || !mgr?.id) break;
      await backfillBranchInboxOrdersForManager(mgr.id, orders).catch(() => {});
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

export async function backfillBranchInboxOrdersForManager(
  managerId: string,
  orders: Order[]
): Promise<void> {
  if (!hasVerifiedSession() || !managerId) return;
  const cleanMgrId = sanitizeId(managerId);
  try {
    const pmSnap = await getDoc(doc(db, 'publicManagers', cleanMgrId)).catch(() => null);
    if (!pmSnap || !pmSnap.exists()) return;
    const pmData = pmSnap.data();
    const inboxId = typeof pmData.inboxId === 'string' ? pmData.inboxId : '';
    const inboxPubKey = typeof pmData.inboxPublicKey === 'string' ? pmData.inboxPublicKey.trim() : '';
    if (!/^[a-f0-9]{64}$/.test(inboxId) || inboxPubKey.length < 64) return;

    const branchOrders = orders
      .filter((o) => o?.id && o.managerId && sanitizeId(o.managerId) === cleanMgrId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-100);
    if (branchOrders.length === 0) return;

    const inboxRef = doc(db, 'orderInboxes', inboxId);
    const inboxSnap = await getDoc(inboxRef).catch(() => null);
    const prevItems =
      inboxSnap?.exists() && Array.isArray(inboxSnap.data().items)
        ? (inboxSnap.data().items as Array<{ id?: string }>)
        : [];
    const seenIds = new Set(prevItems.map((it) => String(it?.id || '')).filter(Boolean));
    const missing = branchOrders.filter((o) => !seenIds.has(o.id));
    if (missing.length === 0 && inboxSnap?.exists()) return;

    const envelopes: Record<string, unknown>[] = [];
    for (const ord of missing) {
      const env = await encryptOrderEnvelopeBrowser(ord, inboxPubKey);
      if (env) envelopes.push(env);
    }
    if (envelopes.length === 0 && inboxSnap?.exists()) return;
    const mergedItems = [...prevItems, ...envelopes].slice(-100);
    if (inboxSnap && inboxSnap.exists()) {
      await updateDoc(inboxRef, {
        items: mergedItems,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(inboxRef, {
        id: inboxId,
        managerId: cleanMgrId,
        items: mergedItems,
        updatedAt: serverTimestamp(),
      });
    }
  } catch {
    // Non-fatal branch inbox backfill
  }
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

      if (currentUid) {
        if (resolvedData.managerUid !== currentUid) {
          try {
            await updateDoc(doc(db, 'managers', managerId), {
              managerUid: currentUid,
              updatedAt: serverTimestamp(),
            });
          } catch {
            // Non-fatal if manager doc update is blocked
          }
          await syncPublicManagerToFirestore({ ...resolvedManager, managerUid: currentUid });
        } else {
          try {
            const pmSnap = await getDoc(doc(db, 'publicManagers', sanitizeId(managerId)));
            if (!pmSnap.exists() || pmSnap.data().managerUid !== currentUid) {
              await syncPublicManagerToFirestore({ ...resolvedManager, managerUid: currentUid });
            }
          } catch {
            // Non-fatal if publicManagers check fails
          }
        }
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
    const currentUid =
      auth.currentUser && auth.currentUser.emailVerified ? auth.currentUser.uid : undefined;
    for (const docSnap of snap.docs) {
      const d = docSnap.data();
      if (d.active === false) {
        return { manager: null, status: 'inactive' };
      }
      const fallbackManagerId = String(d.id || docSnap.id);
      const fallbackMgr: Manager = {
        id: fallbackManagerId,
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
        managerUid: typeof d.managerUid === 'string' ? d.managerUid : currentUid,
        createdAt: timestampToIso(d.createdAt),
        updatedAt: timestampToIso(d.updatedAt),
      };
      if (currentUid) {
        if (d.managerUid !== currentUid) {
          try {
            await updateDoc(doc(db, 'managers', fallbackManagerId), {
              managerUid: currentUid,
              updatedAt: serverTimestamp(),
            });
          } catch {
            // Non-fatal
          }
          await syncPublicManagerToFirestore({ ...fallbackMgr, managerUid: currentUid });
        } else {
          try {
            const pmSnap = await getDoc(doc(db, 'publicManagers', sanitizeId(fallbackManagerId)));
            if (!pmSnap.exists() || pmSnap.data().managerUid !== currentUid) {
              await syncPublicManagerToFirestore({ ...fallbackMgr, managerUid: currentUid });
            }
          } catch {
            // Non-fatal
          }
        }
      }
      return {
        status: 'found',
        manager: fallbackMgr,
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
    const updatedOrder: Order = {
      ...order,
      status: nextStatus,
      paymentStatus: nextPaymentStatus,
      updatedAt: new Date().toISOString(),
    };
    await syncOrderToCustomerTrackingDocs(updatedOrder).catch(() => {});
    return updatedOrder;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `orders/${docId}`);
  }
}

export async function checkoutOrderInCajaFirestore(
  order: Order,
  fallbackOwnerUid: string
): Promise<Order> {
  if (!hasVerifiedSession()) return order;
  const docId = sanitizeId(order.id);
  const docRef = doc(db, 'orders', docId);
  const baseFields = buildOrderFirestoreFields(order);
  const nextStatus =
    order.status === 'delivered' || order.status === 'shipped' ? order.status : 'paid';
  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const existingData = snap.data();
      const resolvedStatus =
        existingData.status === 'delivered' || existingData.status === 'shipped'
          ? existingData.status
          : 'paid';
      await updateDoc(docRef, {
        customerName: baseFields.customerName,
        customerPhone: baseFields.customerPhone,
        ...(baseFields.ruc ? { ruc: baseFields.ruc } : {}),
        shippingAddress: baseFields.shippingAddress,
        ...(baseFields.notes ? { notes: baseFields.notes } : {}),
        itemIds: baseFields.itemIds,
        itemQtys: baseFields.itemQtys,
        totalCents: baseFields.totalCents,
        paymentMethod: baseFields.paymentMethod,
        paymentStatus: 'paid',
        status: resolvedStatus,
        ...(baseFields.ticketNumber ? { ticketNumber: baseFields.ticketNumber } : {}),
        ...(typeof baseFields.discountCents === 'number' ? { discountCents: baseFields.discountCents } : {}),
        ...(typeof baseFields.cashReceivedCents === 'number'
          ? { cashReceivedCents: baseFields.cashReceivedCents }
          : {}),
        ...(typeof baseFields.changeCents === 'number' ? { changeCents: baseFields.changeCents } : {}),
        updatedAt: serverTimestamp(),
      });
    } else {
      await syncOrderToFirestore(
        {
          ...order,
          status: nextStatus,
          paymentStatus: 'paid',
        },
        auth.currentUser?.uid || fallbackOwnerUid || 'admin'
      );
    }
    const updatedOrder: Order = {
      ...order,
      status: nextStatus,
      paymentStatus: 'paid',
      updatedAt: new Date().toISOString(),
    };
    await syncOrderToCustomerTrackingDocs(updatedOrder).catch(() => {});
    return updatedOrder;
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
    ticketNumber: typeof d.ticketNumber === 'string' ? d.ticketNumber : undefined,
    discountCents: typeof d.discountCents === 'number' ? d.discountCents : undefined,
    cashReceivedCents: typeof d.cashReceivedCents === 'number' ? d.cashReceivedCents : undefined,
    changeCents: typeof d.changeCents === 'number' ? d.changeCents : undefined,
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
  managerId?: string | null;
  products?: Product[];
  getProducts?: () => Product[];
  fallbackCurrency: CurrencyCode;
  onOrdersUpdate: (orders: Order[], addedOrders: Order[]) => void;
}): () => void {
  const {
    isSuperAdmin,
    userUid,
    managerId,
    products = [],
    getProducts,
    fallbackCurrency,
    onOrdersUpdate,
  } = params;
  const cleanManagerId = managerId ? sanitizeId(managerId) : '';
  if (!isSuperAdmin && !userUid && !cleanManagerId) {
    return () => {};
  }

  const queriesToWatch: { key: string; q: Query<DocumentData> }[] =
    isSuperAdmin
      ? [{ key: 'all', q: collection(db, 'orders') }]
      : [
          ...(userUid
            ? [{ key: 'uid', q: query(collection(db, 'orders'), where('managerUid', '==', userUid)) }]
            : []),
          ...(cleanManagerId
            ? [
                {
                  key: 'mgr',
                  q: query(collection(db, 'orders'), where('managerId', '==', cleanManagerId)),
                },
              ]
            : []),
        ];

  const sourceBuckets = new Map<string, Map<string, Order>>();
  const initializedBuckets = new Set<string>();
  const knownIds = new Set<string>();

  const emitMerged = (bucketKey: string, docsAddedIds: string[]) => {
    const merged = new Map<string, Order>();
    for (const bucket of sourceBuckets.values()) {
      for (const [oid, ord] of bucket.entries()) {
        if (!merged.has(oid)) {
          merged.set(oid, ord);
        }
      }
    }
    const sorted = Array.from(merged.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
    const addedOrders: Order[] = [];
    if (!initializedBuckets.has(bucketKey)) {
      for (const o of sorted) knownIds.add(o.id);
      initializedBuckets.add(bucketKey);
    } else {
      for (const addedId of docsAddedIds) {
        if (!knownIds.has(addedId)) {
          const added = merged.get(addedId);
          if (added) addedOrders.push(added);
        }
      }
      for (const o of sorted) knownIds.add(o.id);
    }
    onOrdersUpdate(sorted, addedOrders);
  };

  const unsubs = queriesToWatch.map(({ key, q }) =>
    onSnapshot(
      q,
      (snapshot) => {
        const currentProducts = getProducts ? getProducts() : products;
        const productLookup = new Map<string, Product>(
          (currentProducts || []).filter((p) => Boolean(p?.id)).map((p) => [p.id, p])
        );
        const bucket = new Map<string, Order>();
        for (const docSnap of snapshot.docs) {
          const mapped = mapFirestoreOrderDoc(docSnap, productLookup, fallbackCurrency);
          bucket.set(mapped.id, mapped);
        }
        sourceBuckets.set(key, bucket);

        const docsAddedIds: string[] = [];
        for (const change of snapshot.docChanges()) {
          if (change.type === 'added') {
            docsAddedIds.push(change.doc.id);
          }
        }
        emitMerged(key, docsAddedIds);
      },
      (err) => {
        console.warn(`Error en suscripción en tiempo real a pedidos (${key}):`, err);
      }
    )
  );

  return () => {
    for (const unsub of unsubs) {
      unsub();
    }
  };
}

export async function loadAdminDashboardFromFirestore(params: {
  isSuperAdmin: boolean;
  userEmail: string | null;
  managerUid?: string | null;
  managerId?: string | null;
  fallbackConfig: StoreConfig;
  fallbackProducts: Product[];
}): Promise<{
  config: StoreConfig;
  products: Product[];
  managers: Manager[];
  orders: Order[];
  customers: CustomerProfile[];
}> {
  const { isSuperAdmin, userEmail, managerUid, managerId, fallbackConfig, fallbackProducts } = params;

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
            hasPassword: Boolean(typeof d.accessPin === 'string' && d.accessPin.length >= 4),
            accessPin: typeof d.accessPin === 'string' ? d.accessPin : undefined,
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

  const productLookup = new Map<string, Product>(
    loadedProducts.filter((p) => Boolean(p?.id)).map((p) => [p.id, p])
  );

  let loadedOrders: Order[] = [];
  const targetOrderUid = managerUid || auth.currentUser?.uid || null;
  const targetManagerId =
    managerId && managerId.trim()
      ? sanitizeId(managerId.trim())
      : loadedManagers[0]?.id
        ? sanitizeId(loadedManagers[0].id)
        : null;
  try {
    if (isSuperAdmin) {
      const ordersSnap = await getDocs(collection(db, 'orders'));
      loadedOrders = ordersSnap.docs
        .map((docSnap) => mapFirestoreOrderDoc(docSnap, productLookup, loadedConfig.currency))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } else {
      const [byUidSnap, byMgrSnap] = await Promise.all([
        targetOrderUid
          ? getDocs(query(collection(db, 'orders'), where('managerUid', '==', targetOrderUid))).catch(
              () => null
            )
          : Promise.resolve(null),
        targetManagerId
          ? getDocs(query(collection(db, 'orders'), where('managerId', '==', targetManagerId))).catch(
              () => null
            )
          : Promise.resolve(null),
      ]);
      const orderById = new Map<string, Order>();
      for (const snap of [byUidSnap, byMgrSnap]) {
        if (!snap) continue;
        for (const docSnap of snap.docs) {
          const mapped = mapFirestoreOrderDoc(docSnap, productLookup, loadedConfig.currency);
          orderById.set(mapped.id, mapped);
        }
      }
      loadedOrders = Array.from(orderById.values()).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt)
      );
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

export async function loadBranchClientCodeOrdersFromFirestore(params: {
  clientCodes: string[];
  managerId?: string | null;
  managerName?: string;
  managerCompany?: string;
  managerWhatsapp?: string;
  isSuperAdmin?: boolean;
  products?: Product[];
  fallbackCurrency?: CurrencyCode;
}): Promise<Order[]> {
  const uniqueCodes = Array.from(
    new Set(
      (params.clientCodes || [])
        .map((c) => String(c || '').trim().toUpperCase().replace(/\s+/g, ''))
        .filter((c) => /^CLI-[A-Z0-9]{4,12}$/.test(c))
    )
  ).slice(0, 40);
  if (uniqueCodes.length === 0) return [];

  const targetMgrId = params.managerId ? sanitizeId(params.managerId) : '';
  const productLookup = new Map<string, Product>(
    (params.products || []).filter((p) => Boolean(p?.id)).map((p) => [p.id, p])
  );
  const fallbackCurrency = params.fallbackCurrency || 'USD';
  const recoveredMap = new Map<string, Order>();

  const snapshots = await Promise.all(
    uniqueCodes.map(async (code) => {
      try {
        const codeHash = await computeClientCodeOrdersHash(code);
        const snap = await getDoc(doc(db, 'clientCodeOrders', codeHash));
        return snap.exists() ? snap.data() : null;
      } catch {
        return null;
      }
    })
  );

  const summaryById = new Map<string, ClientPortalOrderSummary>();
  for (const data of snapshots) {
    if (!data || !Array.isArray(data.orders)) continue;
    for (const raw of data.orders as ClientPortalOrderSummary[]) {
      if (!raw?.id) continue;
      if (
        !params.isSuperAdmin &&
        targetMgrId &&
        raw.managerId &&
        sanitizeId(raw.managerId) !== targetMgrId
      ) {
        continue;
      }
      summaryById.set(raw.id, raw);
    }
  }

  await Promise.all(
    Array.from(summaryById.values())
      .slice(0, 50)
      .map(async (sum) => {
        const cleanOrderId = sanitizeId(sum.id);
        let directOrder: Order | null = null;
        if (hasVerifiedSession()) {
          try {
            const ordSnap = await getDoc(doc(db, 'orders', cleanOrderId));
            if (ordSnap.exists()) {
              directOrder = mapFirestoreOrderDoc(ordSnap, productLookup, fallbackCurrency);
            }
          } catch {
            // Fall back to summary below when rules restrict direct order read
          }
        }
        if (directOrder) {
          recoveredMap.set(directOrder.id, directOrder);
          return;
        }
        const items: OrderItem[] =
          Array.isArray(sum.items) && sum.items.length > 0
            ? sum.items
            : [
                {
                  productId: 'catalogo',
                  name: sum.itemsSummary || 'Pedido del catálogo',
                  quantity: 1,
                  unitPriceCents: Math.max(0, Number(sum.totalCents || 0)),
                  lineTotalCents: Math.max(0, Number(sum.totalCents || 0)),
                  imageUrl: '/src/assets/images/product_espresso_set_1795709295047.jpg',
                },
              ];
        const createdIso = sum.createdAt || new Date().toISOString();
        recoveredMap.set(cleanOrderId, {
          id: cleanOrderId,
          orderCode: sum.orderCode || cleanOrderId,
          clientCode: sum.clientCode,
          customerName: sum.customerName || 'Cliente',
          customerPhone: sum.customerPhone || '',
          ruc: sum.ruc,
          billingDate: sum.billingDate || createdIso,
          managerId: sum.managerId || (targetMgrId || undefined),
          managerName: params.managerName,
          managerCompany: sum.managerCompany || params.managerCompany,
          managerWhatsapp: sum.managerWhatsapp || params.managerWhatsapp,
          customerEmail: sum.customerEmail,
          shippingAddress: sum.shippingAddress || 'A coordinar por WhatsApp',
          items,
          totalCents: Math.max(0, Number(sum.totalCents || 0)),
          discountCents: sum.discountCents,
          cashReceivedCents: sum.cashReceivedCents,
          changeCents: sum.changeCents,
          currency: sum.currency || fallbackCurrency,
          status: sum.status || 'pending_payment',
          paymentMethod: sum.paymentMethod || 'whatsapp_transfer',
          paymentStatus: sum.paymentStatus || 'unpaid',
          ticketNumber: sum.ticketNumber,
          whatsappDispatched: false,
          timeline: [
            {
              status: sum.status || 'pending_payment',
              label: sum.status === 'paid' ? 'Pago confirmado' : 'Pendiente de pago',
              timestamp: createdIso,
              note: 'Recuperado del historial del cliente',
            },
          ],
          createdAt: createdIso,
          updatedAt: sum.updatedAt || createdIso,
        });
      })
  );

  return Array.from(recoveredMap.values()).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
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
  role: 'gerente' | 'cliente' | 'personal',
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
  role: 'gerente' | 'cliente' | 'personal';
  username: string;
  pin: string;
  nombre: string;
  empresa?: string;
  managerId?: string;
  ownerEmail?: string;
  clientCode?: string;
  whatsappNumber?: string;
  ruc?: string;
  activa: boolean;
}): Promise<string | null> {
  if (!hasVerifiedSession()) return null;
  const cleanUser = params.username.trim().replace(/^@+/, '').toLowerCase().slice(0, 40);
  if (!/^[a-z0-9._-]{3,40}$/.test(cleanUser) || !params.pin || params.pin.length < 4) return null;

  const normalizedRole = params.role;
  const credHash = await computePinAccessHash(normalizedRole, cleanUser, params.pin);
  const docRef = doc(db, 'pinAccess', credHash);
  const payload: Record<string, unknown> = {
    id: credHash,
    role: normalizedRole,
    username: cleanUser,
    nombre: ensureMinLen(params.nombre, 2, 120, 'Usuario'),
    activa: Boolean(params.activa),
    updatedAt: serverTimestamp(),
  };
  if (params.empresa) payload.empresa = params.empresa.trim().slice(0, 120);
  if (params.managerId) payload.managerId = sanitizeId(params.managerId);
  if (params.ownerEmail) payload.ownerEmail = params.ownerEmail.trim().toLowerCase().slice(0, 254);
  if (params.clientCode) payload.clientCode = params.clientCode.trim().toUpperCase().slice(0, 24);
  if (params.whatsappNumber) payload.whatsappNumber = params.whatsappNumber.trim().slice(0, 24);
  if (params.ruc) payload.ruc = params.ruc.trim().slice(0, 32);

  try {
    await setDoc(docRef, payload);
    return credHash;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `pinAccess/${credHash}`);
    return null;
  }
}

export async function syncUsuarioAndLicencia(params: {
  id: string;
  role: StaffTabRole | LegacyStaffRole;
  username?: string;
  accessPin?: string;
  email?: string;
  nombre: string;
  empresa?: string;
  whatsappNumber?: string;
  ruc?: string;
  clientCode?: string;
  managerId?: string;
  managerUid?: string;
  managerOwnerEmail?: string;
  activa: boolean;
  isNew?: boolean;
}): Promise<void> {
  if (!hasVerifiedSession()) return;
  const userId = sanitizeId(params.id);
  const userRef = doc(db, 'usuarios', userId);
  const cleanEmail = params.email?.trim().toLowerCase().slice(0, 254) || '';
  const cleanUsername = params.username?.trim().replace(/^@+/, '').toLowerCase().slice(0, 40) || '';
  const cleanPin = params.accessPin?.trim().slice(0, 64) || '';
  const normalizedRole: LegacyStaffRole = params.role as LegacyStaffRole;
  const resolvedManagerUid =
    params.managerUid ||
    (normalizedRole === 'cliente' || normalizedRole === 'personal'
      ? auth.currentUser?.uid
      : undefined);
  const resolvedManagerOwnerEmail = (
    params.managerOwnerEmail ||
    (normalizedRole === 'cliente' || normalizedRole === 'personal'
      ? auth.currentUser?.email || undefined
      : undefined)
  )
    ?.trim()
    .toLowerCase()
    .slice(0, 254);

  const userPayload: Record<string, unknown> = {
    id: userId,
    role: normalizedRole,
    nombre: ensureMinLen(params.nombre, 2, 120, 'Usuario'),
    activa: Boolean(params.activa),
    licenciaActiva: Boolean(params.activa),
    updatedAt: serverTimestamp(),
  };
  if (cleanUsername) userPayload.username = cleanUsername;
  if (cleanPin.length >= 4) userPayload.accessPin = cleanPin;
  if (cleanEmail) userPayload.email = cleanEmail;
  if (params.empresa) userPayload.empresa = params.empresa.trim().slice(0, 120);
  if (params.whatsappNumber) userPayload.whatsappNumber = params.whatsappNumber.trim().slice(0, 24);
  if (params.ruc) userPayload.ruc = params.ruc.trim().slice(0, 32);
  if (params.clientCode) userPayload.clientCode = params.clientCode.trim().toUpperCase().slice(0, 24);
  if (params.managerId) userPayload.managerId = sanitizeId(params.managerId);
  if (resolvedManagerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(resolvedManagerUid)) {
    userPayload.managerUid = resolvedManagerUid;
  }
  if (resolvedManagerOwnerEmail) {
    userPayload.managerOwnerEmail = resolvedManagerOwnerEmail;
  }

  try {
    let exists = false;
    if (!params.isNew) {
      try {
        const existingSnap = await getDoc(userRef);
        exists = existingSnap.exists();
      } catch {
        exists = false;
      }
    }

    if (exists) {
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
      role: normalizedRole,
      activa: Boolean(params.activa),
      nombre: ensureMinLen(params.nombre, 2, 120, 'Usuario'),
      updatedAt: serverTimestamp(),
    };
    if (params.empresa) licPayload.empresa = params.empresa.trim().slice(0, 120);
    if (params.managerId) licPayload.managerId = sanitizeId(params.managerId);
    if (resolvedManagerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(resolvedManagerUid)) {
      licPayload.managerUid = resolvedManagerUid;
    }
    if (resolvedManagerOwnerEmail) {
      licPayload.managerOwnerEmail = resolvedManagerOwnerEmail;
    }
    try {
      await setDoc(licRef, licPayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `licencias/${emailHash}`);
    }
  }

  if (
    normalizedRole === 'cliente' &&
    params.clientCode &&
    /^CLI-[A-Z0-9]{4,12}$/.test(params.clientCode.trim().toUpperCase())
  ) {
    await syncClientCodeProfileToFirestore({
      clientCode: params.clientCode.trim().toUpperCase(),
      customerName: params.nombre,
      customerPhone: params.whatsappNumber,
      ruc: params.ruc,
      customerEmail: cleanEmail || undefined,
      managerId: params.managerId,
      managerUid: resolvedManagerUid,
      managerOwnerEmail: resolvedManagerOwnerEmail,
    }).catch(() => {});
  }
}

export async function deleteUsuarioAndLicencia(
  userId: string,
  email?: string,
  pinCredentials?: {
    role?: StaffTabRole | LegacyStaffRole;
    username?: string;
    accessPin?: string;
    clientCode?: string;
  }
): Promise<void> {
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
  if (
    pinCredentials?.role === 'cliente' &&
    pinCredentials?.clientCode &&
    /^CLI-[A-Z0-9]{4,12}$/.test(pinCredentials.clientCode.trim().toUpperCase())
  ) {
    try {
      const codeHash = await computeClientCodeProfileHash(
        pinCredentials.clientCode.trim().toUpperCase()
      );
      await deleteDoc(doc(db, 'clientCodeProfiles', codeHash));
    } catch {
      // Non-fatal if missing
    }
  }
  if (pinCredentials?.username && pinCredentials?.accessPin && pinCredentials.accessPin.length >= 4) {
    const rawRole =
      pinCredentials.role === 'gerente'
        ? 'gerente'
        : pinCredentials.role === 'personal'
          ? 'personal'
          : 'cliente';
    const hashesToDelete = [
      await computePinAccessHash(rawRole, pinCredentials.username, pinCredentials.accessPin),
    ];
    for (const credHash of hashesToDelete) {
      await deleteDoc(doc(db, 'pinAccess', credHash)).catch(() => {});
      if (rawRole === 'cliente') {
        await deleteDoc(doc(db, 'clientPortalSnapshots', credHash)).catch(() => {});
      }
    }
  }
}

function mapUsuarioDoc(docSnap: QueryDocumentSnapshot): UsuarioSistemaRecord {
  const d = docSnap.data();
  const rawRole = String(d.role || 'cliente');
  return {
    id: String(d.id || docSnap.id),
    role: rawRole as LegacyStaffRole,
    username: typeof d.username === 'string' ? d.username : undefined,
    accessPin: typeof d.accessPin === 'string' ? d.accessPin : undefined,
    email: typeof d.email === 'string' ? d.email : undefined,
    nombre: String(d.nombre || 'Cliente'),
    empresa: typeof d.empresa === 'string' ? d.empresa : undefined,
    whatsappNumber: typeof d.whatsappNumber === 'string' ? d.whatsappNumber : undefined,
    ruc: typeof d.ruc === 'string' ? d.ruc : undefined,
    clientCode: typeof d.clientCode === 'string' ? d.clientCode : undefined,
    managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
    managerUid: typeof d.managerUid === 'string' ? d.managerUid : undefined,
    managerOwnerEmail: typeof d.managerOwnerEmail === 'string' ? d.managerOwnerEmail : undefined,
    activa: d.activa !== false,
    licenciaActiva: d.licenciaActiva !== false,
    uid: typeof d.uid === 'string' ? d.uid : undefined,
    createdAt: timestampToIso(d.createdAt),
    updatedAt: timestampToIso(d.updatedAt),
  };
}

export async function loadUsuariosFromFirestore(options?: {
  isSuperAdmin?: boolean;
  managerUid?: string;
  managerOwnerEmail?: string;
}): Promise<UsuarioSistemaRecord[]> {
  if (!hasVerifiedSession()) return [];
  try {
    if (options?.isSuperAdmin !== false && !options?.managerUid && !options?.managerOwnerEmail) {
      const snap = await getDocs(collection(db, 'usuarios'));
      return snap.docs.map(mapUsuarioDoc);
    }

    if (options?.isSuperAdmin) {
      const snap = await getDocs(collection(db, 'usuarios'));
      return snap.docs.map(mapUsuarioDoc);
    }

    const byId = new Map<string, UsuarioSistemaRecord>();
    if (options?.managerUid) {
      try {
        const uidSnap = await getDocs(
          query(collection(db, 'usuarios'), where('managerUid', '==', options.managerUid))
        );
        for (const docSnap of uidSnap.docs) {
          const item = mapUsuarioDoc(docSnap);
          byId.set(item.id, item);
        }
      } catch {
        // Continue with ownerEmail query
      }
    }
    if (options?.managerOwnerEmail) {
      try {
        const cleanOwner = options.managerOwnerEmail.trim().toLowerCase();
        const emailSnap = await getDocs(
          query(collection(db, 'usuarios'), where('managerOwnerEmail', '==', cleanOwner))
        );
        for (const docSnap of emailSnap.docs) {
          const item = mapUsuarioDoc(docSnap);
          byId.set(item.id, item);
        }
      } catch {
        // Non-fatal
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

function normalizePhoneDigits(raw?: string): string {
  return String(raw || '').replace(/[^\d]/g, '');
}

function doesOrderBelongToClientRecord(order: Order, client: UsuarioSistemaRecord): boolean {
  if (client.managerId && order.managerId && order.managerId !== client.managerId) {
    return false;
  }
  const clientCode = (client.clientCode || '').trim().toUpperCase();
  if (clientCode && (order.clientCode || '').trim().toUpperCase() === clientCode) {
    return true;
  }
  const clientEmail = (client.email || '').trim().toLowerCase();
  if (
    clientEmail &&
    clientEmail.includes('@') &&
    (order.customerEmail || '').trim().toLowerCase() === clientEmail
  ) {
    return true;
  }
  const clientDigits = normalizePhoneDigits(client.whatsappNumber);
  const orderDigits = normalizePhoneDigits(order.customerPhone);
  if (clientDigits.length >= 7 && orderDigits.length >= 7) {
    if (orderDigits.slice(-7) === clientDigits.slice(-7)) {
      return true;
    }
  }
  const clientRuc = (client.ruc || '').trim().toUpperCase();
  if (clientRuc && clientRuc.length >= 4 && (order.ruc || '').trim().toUpperCase() === clientRuc) {
    return true;
  }
  return false;
}

export async function syncClientPortalSnapshotForClient(params: {
  client: UsuarioSistemaRecord;
  orders: Order[];
  managerUid?: string;
  managerOwnerEmail?: string;
}): Promise<void> {
  if (!hasVerifiedSession()) return;
  const { client, orders } = params;
  if (!client.username || !client.accessPin || client.accessPin.length < 4) return;

  const credHash = await computePinAccessHash('cliente', client.username, client.accessPin);
  const matchedOrders: ClientPortalOrderSummary[] = orders
    .filter((o) => doesOrderBelongToClientRecord(o, client))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 50)
    .map((o) => ({
      id: o.id,
      orderCode: o.orderCode,
      ...(o.clientCode ? { clientCode: o.clientCode } : {}),
      customerName: o.customerName,
      totalCents: Math.max(0, Math.round(o.totalCents)),
      currency: o.currency,
      status: o.status,
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod,
      ...(o.ticketNumber ? { ticketNumber: o.ticketNumber } : {}),
      ...(typeof o.discountCents === 'number' ? { discountCents: o.discountCents } : {}),
      ...(typeof o.cashReceivedCents === 'number' ? { cashReceivedCents: o.cashReceivedCents } : {}),
      ...(typeof o.changeCents === 'number' ? { changeCents: o.changeCents } : {}),
      itemsSummary:
        o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ').slice(0, 240) ||
        'Pedido del catálogo',
      ...(o.managerId ? { managerId: o.managerId } : {}),
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
    }));

  const resolvedManagerUid =
    params.managerUid || client.managerUid || auth.currentUser?.uid || undefined;
  const resolvedOwnerEmail = (
    params.managerOwnerEmail ||
    client.managerOwnerEmail ||
    auth.currentUser?.email ||
    undefined
  )
    ?.trim()
    .toLowerCase()
    .slice(0, 254);

  const payload: Record<string, unknown> = {
    id: credHash,
    clientName: ensureMinLen(client.nombre, 2, 120, 'Cliente'),
    orders: matchedOrders,
    updatedAt: serverTimestamp(),
  };
  if (client.managerId) payload.managerId = sanitizeId(client.managerId);
  if (resolvedManagerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(resolvedManagerUid)) {
    payload.managerUid = resolvedManagerUid;
  }
  if (resolvedOwnerEmail) payload.managerOwnerEmail = resolvedOwnerEmail;
  if (client.clientCode) payload.clientCode = client.clientCode.trim().toUpperCase().slice(0, 24);

  try {
    await setDoc(doc(db, 'clientPortalSnapshots', credHash), payload);
  } catch (err) {
    console.warn(`No se pudo actualizar clientPortalSnapshots/${credHash}:`, err);
  }
}

export async function syncClientPortalSnapshotsForClients(params: {
  clients: UsuarioSistemaRecord[];
  orders: Order[];
  managerUid?: string;
  managerOwnerEmail?: string;
}): Promise<void> {
  if (!hasVerifiedSession()) return;
  for (const client of params.clients) {
    if (client.role !== 'cliente') continue;
    await syncClientPortalSnapshotForClient({
      client,
      orders: params.orders,
      managerUid: params.managerUid,
      managerOwnerEmail: params.managerOwnerEmail,
    });
  }
}

export function pickPreferredPortalSummary(
  existing: ClientPortalOrderSummary | undefined,
  incoming: ClientPortalOrderSummary
): ClientPortalOrderSummary {
  if (!existing) return incoming;
  const rank = (o: ClientPortalOrderSummary) =>
    (o.paymentStatus === 'paid' ? 100 : 0) +
    (o.status !== 'pending_payment' ? 40 : 0) +
    (o.status === 'delivered' ? 20 : 0) +
    (o.ticketNumber ? 15 : 0);
  const exRank = rank(existing);
  const inRank = rank(incoming);
  const exTs = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
  const inTs = Date.parse(incoming.updatedAt || incoming.createdAt || '') || 0;
  const preferIncoming = inRank > exRank || (inRank === exRank && inTs >= exTs);
  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;
  return {
    ...secondary,
    ...primary,
    items:
      Array.isArray(primary.items) && primary.items.length > 0
        ? primary.items
        : secondary.items,
    itemsSummary: primary.itemsSummary || secondary.itemsSummary || 'Pedido del catálogo',
    ticketNumber: primary.ticketNumber || secondary.ticketNumber,
    discountCents:
      typeof primary.discountCents === 'number' ? primary.discountCents : secondary.discountCents,
    cashReceivedCents:
      typeof primary.cashReceivedCents === 'number'
        ? primary.cashReceivedCents
        : secondary.cashReceivedCents,
    changeCents:
      typeof primary.changeCents === 'number' ? primary.changeCents : secondary.changeCents,
    trackingToken: primary.trackingToken || secondary.trackingToken || `tok_${primary.id}`,
    managerId: primary.managerId || secondary.managerId,
    managerCompany: primary.managerCompany || secondary.managerCompany,
    managerWhatsapp: primary.managerWhatsapp || secondary.managerWhatsapp,
  };
}

export async function loadClientPortalOrdersFromFirestore(params: {
  credHash?: string;
  clientCode?: string;
  email?: string;
  userUid?: string;
  products: Product[];
  fallbackCurrency: CurrencyCode;
}): Promise<ClientPortalOrderSummary[]> {
  const results = new Map<string, ClientPortalOrderSummary>();
  const upsert = (item: ClientPortalOrderSummary) => {
    if (!item?.id) return;
    results.set(item.id, pickPreferredPortalSummary(results.get(item.id), item));
  };

  if (params.credHash && /^[a-f0-9]{64}$/.test(params.credHash)) {
    try {
      const snap = await getDocFromServer(doc(db, 'clientPortalSnapshots', params.credHash)).catch(() =>
        getDoc(doc(db, 'clientPortalSnapshots', params.credHash!))
      );
      if (snap.exists()) {
        const d = snap.data();
        const list = Array.isArray(d.orders) ? (d.orders as ClientPortalOrderSummary[]) : [];
        for (const item of list) {
          upsert(item);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  const cleanCode = normalizeClientCodeClean(params.clientCode);
  if (cleanCode) {
    const codeOrders = await lookupClientCodeOrdersFromFirestore(cleanCode).catch(
      () => [] as ClientPortalOrderSummary[]
    );
    for (const item of codeOrders) {
      upsert(item);
    }
  }

  if (hasVerifiedSession() && auth.currentUser) {
    const productLookup = new Map<string, Product>(
      (params.products || []).filter((p) => Boolean(p?.id)).map((p) => [p.id, p])
    );
    const cleanEmail = (params.email || auth.currentUser.email || '').trim().toLowerCase();
    const uid = params.userUid || auth.currentUser.uid;

    if (cleanEmail && cleanEmail.includes('@')) {
      try {
        const q = query(collection(db, 'orders'), where('customerEmail', '==', cleanEmail));
        const snap = await getDocs(q);
        for (const docSnap of snap.docs) {
          const o = mapFirestoreOrderDoc(docSnap, productLookup, params.fallbackCurrency);
          upsert(toPortalOrderSummaryFromOrder(o));
        }
      } catch {
        // Non-fatal
      }
    }

    if (uid) {
      try {
        const q = query(collection(db, 'orders'), where('ownerUid', '==', uid));
        const snap = await getDocs(q);
        for (const docSnap of snap.docs) {
          const o = mapFirestoreOrderDoc(docSnap, productLookup, params.fallbackCurrency);
          upsert(toPortalOrderSummaryFromOrder(o));
        }
      } catch {
        // Non-fatal
      }
    }
  }

  return Array.from(results.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface GoogleLicenseCheckResult {
  authorized: boolean;
  role?: 'super_admin' | 'manager' | 'personal' | 'cliente';
  nombre?: string;
  empresa?: string;
  managerId?: string;
  clientCode?: string;
  customerPhone?: string;
  ruc?: string;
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
              : licRole === 'cliente'
                ? 'cliente'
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
          uRole === 'admin'
            ? 'super_admin'
            : uRole === 'personal'
              ? 'personal'
              : uRole === 'cliente'
                ? 'cliente'
                : 'manager',
        nombre: typeof d.nombre === 'string' ? d.nombre : undefined,
        empresa: typeof d.empresa === 'string' ? d.empresa : undefined,
        managerId: typeof d.managerId === 'string' ? d.managerId : undefined,
        clientCode: typeof d.clientCode === 'string' ? d.clientCode : undefined,
        customerPhone: typeof d.whatsappNumber === 'string' ? d.whatsappNumber : undefined,
        ruc: typeof d.ruc === 'string' ? d.ruc : undefined,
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
  const fallbackStoreName = defaults?.storeName || 'Venta Libre Catalogo';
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
  if (
    licenseCheck.authorized &&
    (licenseCheck.role === 'cliente' || licenseCheck.role === 'personal')
  ) {
    let clientManager: Manager | null = null;
    if (licenseCheck.managerId) {
      try {
        const pubSnap = await getDoc(doc(db, 'publicManagers', sanitizeId(licenseCheck.managerId)));
        if (pubSnap.exists()) {
          const pm = pubSnap.data();
          clientManager = {
            id: String(pm.id || licenseCheck.managerId),
            managerName: String(pm.managerName || 'Gerente'),
            companyName: String(pm.companyName || licenseCheck.empresa || fallbackStoreName),
            companyRuc: typeof pm.companyRuc === 'string' ? pm.companyRuc : undefined,
            logoUrl: typeof pm.logoUrl === 'string' && pm.logoUrl.trim() ? pm.logoUrl.trim() : undefined,
            whatsappNumber: String(pm.whatsappNumber || fallbackWhatsapp),
            paymentAlias: typeof pm.paymentAlias === 'string' ? pm.paymentAlias : undefined,
            bankName: typeof pm.bankName === 'string' ? pm.bankName : undefined,
            bankAccountNumber:
              typeof pm.bankAccountNumber === 'string' ? pm.bankAccountNumber : undefined,
            bankAccountHolder:
              typeof pm.bankAccountHolder === 'string' ? pm.bankAccountHolder : undefined,
            active: pm.active !== false,
            managerUid: typeof pm.managerUid === 'string' ? pm.managerUid : undefined,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        }
      } catch {
        clientManager = null;
      }
    }
    return {
      roleInfo: {
        role: licenseCheck.role,
        email: fbUser.email || emailLower,
        manager: clientManager,
        managerId: licenseCheck.managerId || clientManager?.id,
        staffName:
          licenseCheck.nombre ||
          fbUser.displayName ||
          (licenseCheck.role === 'personal' ? 'Personal autorizado' : 'Cliente autorizado'),
        staffEmpresa:
          licenseCheck.empresa || clientManager?.companyName || fallbackStoreName,
        clientCode: licenseCheck.clientCode,
        customerPhone: licenseCheck.customerPhone,
        ruc: licenseCheck.ruc,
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
          managerUid: fbUser.uid,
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




