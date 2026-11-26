import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import type {
  CustomerProfile,
  Manager,
  Order,
  Product,
  StoreConfig,
} from '../types.ts';
import { db, handleFirestoreError, OperationType } from './firebase.ts';

export interface FirestoreSyncCounts {
  orders: number;
  products: number;
  managers: number;
  customers: number;
  syncedAt: string;
}

function sanitizePhone(raw: string, fallback = '+595975635770'): string {
  const cleaned = raw.replace(/[^0-9+\-\s()]/g, '').trim().slice(0, 24);
  return cleaned.length >= 7 ? cleaned : fallback;
}

function sanitizeStrictPhone(raw: string, fallback = '+595975635770'): string {
  const cleaned = raw.replace(/[^0-9+\-\s]/g, '').trim().slice(0, 24);
  return cleaned.length >= 7 ? cleaned : fallback;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

export async function syncStoreConfigToFirestore(config: StoreConfig): Promise<void> {
  const docRef = doc(db, 'storeConfig', 'main');
  const payload: Record<string, unknown> = {
    storeName: config.storeName.trim().slice(0, 80) || 'Mercadía Studio',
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
  const docId = sanitizeId(product.id);
  const docRef = doc(db, 'products', docId);
  const baseFields: Record<string, unknown> = {
    name: product.name.trim().slice(0, 120),
    description: product.description.trim().slice(0, 600) || 'Producto del catálogo',
    category: product.category.trim().slice(0, 60) || 'General',
    priceCents: Math.max(0, Math.round(product.priceCents)),
    currency: product.currency,
    imageUrl: product.imageUrl.trim().slice(0, 500) || '/src/assets/images/product_espresso_set_1795709295047.jpg',
    stock: Math.max(0, Math.round(product.stock)),
    active: Boolean(product.active),
    updatedAt: serverTimestamp(),
  };
  if (product.sku) {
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

export async function syncManagerToFirestoreDoc(manager: Manager): Promise<void> {
  const docId = sanitizeId(manager.id);
  const docRef = doc(db, 'managers', docId);
  const baseFields: Record<string, unknown> = {
    managerName: manager.managerName.trim().slice(0, 120) || 'Gerente',
    companyName: manager.companyName.trim().slice(0, 120) || 'Sucursal',
    whatsappNumber: sanitizeStrictPhone(manager.whatsappNumber, '+595975635770'),
    active: Boolean(manager.active),
    updatedAt: serverTimestamp(),
  };
  if (manager.username) baseFields.username = manager.username.trim().toLowerCase().slice(0, 40);
  if (manager.ownerEmail) baseFields.ownerEmail = manager.ownerEmail.trim().slice(0, 254);
  if (manager.companyRuc) baseFields.companyRuc = manager.companyRuc.trim().slice(0, 32);
  if (manager.paymentAlias) baseFields.paymentAlias = manager.paymentAlias.trim().slice(0, 120);
  if (manager.bankName) baseFields.bankName = manager.bankName.trim().slice(0, 80);
  if (manager.bankAccountNumber) baseFields.bankAccountNumber = manager.bankAccountNumber.trim().slice(0, 60);
  if (manager.bankAccountHolder) baseFields.bankAccountHolder = manager.bankAccountHolder.trim().slice(0, 120);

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
    handleFirestoreError(err, OperationType.WRITE, `managers/${docId}`);
  }
}

export async function syncOrderToFirestore(
  order: Order,
  fallbackOwnerUid: string
): Promise<void> {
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

  await syncStoreConfigToFirestore(config);

  for (const product of products) {
    await syncProductToFirestore(product);
  }

  let syncedManagers = 0;
  if (managers.length > 0) {
    for (const mgr of managers) {
      await syncManagerToFirestoreDoc(mgr);
      syncedManagers += 1;
    }
  } else {
    // Ensure 'managers' collection exists in Firestore with the primary head-office profile
    await syncManagerToFirestoreDoc({
      id: 'mgr-casa-central',
      ownerEmail: 'mecanicadakar@gmail.com',
      managerName: 'Administrador General',
      companyName: config.storeName || 'Mercadía Studio',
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

  for (const order of orders) {
    await syncOrderToFirestore(order, adminUid);
  }

  for (const customer of customers) {
    await syncCustomerToFirestore(customer, adminUid);
  }

  return {
    orders: orders.length,
    products: products.length,
    managers: syncedManagers,
    customers: customers.length,
    syncedAt: new Date().toISOString(),
  };
}
