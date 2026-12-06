import crypto from 'node:crypto';
import {
  computeClientCodeOrdersHash,
  computeOrderTrackingHash,
  computePinAccessId,
  firestoreRestCommit,
  firestoreRestGetDoc,
  firestoreRestRunQuery,
  getFirebaseAdminFull,
  readJsonBody,
  sendJson,
  verifyAnySessionCaller,
} from './_firebase.js';

const ORDER_STATUS_LABELS = {
  pending_payment: 'Pendiente de pago',
  paid: 'Pagado',
  preparing: 'En preparación',
  shipped: 'Enviado',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
};

const VALID_CURRENCIES = new Set(['USD', 'PYG', 'MXN', 'EUR', 'COP', 'ARS']);
const VALID_PAYMENT_METHODS = new Set(['stripe_card', 'whatsapp_transfer', 'cash_on_delivery']);
const VALID_STATUSES = new Set([
  'pending_payment',
  'paid',
  'preparing',
  'shipped',
  'delivered',
  'cancelled',
]);

function sanitizeId(raw, fallback = 'id_item') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return (cleaned || fallback).slice(0, 128);
}

function toIsoString(val) {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') return val;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  return new Date().toISOString();
}

function deriveWrapKey(credHash) {
  return crypto.createHash('sha256').update(`vl-inbox-v1:${String(credHash || '')}`).digest();
}

export function wrapPrivateKeyForCredHash(privateKeyPem, credHash) {
  const key = deriveWrapKey(credHash);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(privateKeyPem), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  });
}

export function unwrapPrivateKeyForCredHash(wrappedJson, credHash) {
  const parsed = typeof wrappedJson === 'string' ? JSON.parse(wrappedJson) : wrappedJson;
  if (!parsed || !parsed.iv || !parsed.tag || !parsed.ct) {
    throw new Error('Llave cifrada inválida');
  }
  const key = deriveWrapKey(credHash);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(String(parsed.iv), 'base64url')
  );
  decipher.setAuthTag(Buffer.from(String(parsed.tag), 'base64url'));
  const pt = Buffer.concat([
    decipher.update(Buffer.from(String(parsed.ct), 'base64url')),
    decipher.final(),
  ]);
  return pt.toString('utf8');
}

function encryptOrderEnvelope(orderObj, inboxPublicKeySpkiB64) {
  const dek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(orderObj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ek = crypto.publicEncrypt(
    {
      key: Buffer.from(String(inboxPublicKeySpkiB64), 'base64'),
      format: 'der',
      type: 'spki',
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    dek
  );
  return {
    id: String(orderObj.id),
    ek: ek.toString('base64url'),
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
    ts: String(orderObj.createdAt || new Date().toISOString()),
  };
}

function decryptOrderEnvelope(envelope, privateKeyPem) {
  if (!envelope || !envelope.ek || !envelope.iv || !envelope.tag || !envelope.ct) {
    return null;
  }
  try {
    const dek = crypto.privateDecrypt(
      {
        key: privateKeyPem,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      Buffer.from(String(envelope.ek), 'base64url')
    );
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      dek,
      Buffer.from(String(envelope.iv), 'base64url')
    );
    decipher.setAuthTag(Buffer.from(String(envelope.tag), 'base64url'));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(String(envelope.ct), 'base64url')),
      decipher.final(),
    ]);
    const parsed = JSON.parse(pt.toString('utf8'));
    return parsed && parsed.id ? parsed : null;
  } catch {
    return null;
  }
}

async function appendEncryptedEnvelopeToInbox(inboxId, inboxPublicKey, orderObj) {
  if (!inboxId || !inboxPublicKey || !/^[a-f0-9]{64}$/.test(String(inboxId))) return;
  try {
    const envelope = encryptOrderEnvelope(orderObj, inboxPublicKey);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const inboxDoc = await firestoreRestGetDoc(`orderInboxes/${inboxId}`);
      if (!inboxDoc) break;
      const prevItems = Array.isArray(inboxDoc.items) ? inboxDoc.items : [];
      if (prevItems.some((item) => item && String(item.id) === String(orderObj.id))) break;
      const nextItems = [...prevItems.slice(-99), envelope];
      const inboxCommit = await firestoreRestCommit([
        {
          path: `orderInboxes/${inboxId}`,
          data: { items: nextItems },
          updateMaskFields: ['items'],
          serverTimeFields: ['updatedAt'],
        },
      ]);
      if (inboxCommit.ok) break;
    }
  } catch {
    // Non-fatal encrypted inbox append
  }
}

function resolveSessionCredHash(caller) {
  if (caller?.credHash && /^[a-f0-9]{64}$/.test(String(caller.credHash))) {
    return String(caller.credHash);
  }
  if (caller?.role === 'super_admin') {
    const expectedUser = (process.env.ADMIN_USER || '').trim();
    const expectedPin = (process.env.ADMIN_PIN || '').trim();
    if (expectedUser && expectedPin) {
      return computePinAccessId('admin', expectedUser, expectedPin);
    }
  }
  return '';
}

function buildPinPermitWrite(permitId, managerCredHash, managerId, targetId, action, expiresAt) {
  return {
    path: `pinWritePermits/${permitId}`,
    data: {
      id: permitId,
      managerCredHash,
      managerId,
      targetId,
      action,
      expiresAt,
    },
    serverTimeFields: ['updatedAt'],
  };
}

function formatMoneySimple(cents, currency) {
  const amount = Math.round(Number(cents || 0)) / 100;
  if (currency === 'PYG') {
    return `Gs. ${Math.round(amount).toLocaleString('es-PY')}`;
  }
  return `${currency || 'USD'} ${amount.toFixed(2)}`;
}

function mapDocToOrder(d, productLookup, fallbackCurrency = 'USD', managerLookup = null) {
  const itemIds = Array.isArray(d.itemIds) ? d.itemIds.map(String) : [];
  const itemQtys = Array.isArray(d.itemQtys) ? d.itemQtys.map(Number) : [];
  const items = itemIds.map((pid, idx) => {
    const matched = productLookup.get(pid);
    const qty = Number.isFinite(itemQtys[idx]) && itemQtys[idx] >= 1 ? Math.round(itemQtys[idx]) : 1;
    const unitPriceCents =
      matched?.priceCents || Math.round(Number(d.totalCents || 0) / Math.max(1, qty));
    return {
      productId: pid,
      name: matched?.name || pid,
      quantity: qty,
      unitPriceCents,
      lineTotalCents: unitPriceCents * qty,
      imageUrl:
        matched?.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg',
    };
  });

  const status = VALID_STATUSES.has(String(d.status)) ? String(d.status) : 'pending_payment';
  const mgr =
    d.managerId && managerLookup ? managerLookup.get(String(d.managerId)) || null : null;

  return {
    id: String(d.id || ''),
    orderCode: String(d.orderCode || d.id || 'PED'),
    clientCode: typeof d.clientCode === 'string' && d.clientCode ? d.clientCode : undefined,
    customerName: String(d.customerName || 'Cliente'),
    customerPhone: String(d.customerPhone || ''),
    ruc: typeof d.ruc === 'string' && d.ruc ? d.ruc : undefined,
    billingDate: typeof d.billingDate === 'string' && d.billingDate ? d.billingDate : undefined,
    managerId: typeof d.managerId === 'string' && d.managerId ? d.managerId : undefined,
    managerUid: typeof d.managerUid === 'string' && d.managerUid ? d.managerUid : undefined,
    managerName: mgr?.managerName || undefined,
    managerCompany: mgr?.companyName || undefined,
    managerWhatsapp: mgr?.whatsappNumber || undefined,
    customerEmail:
      typeof d.customerEmail === 'string' && d.customerEmail ? d.customerEmail : undefined,
    shippingAddress: String(d.shippingAddress || 'A coordinar por WhatsApp'),
    locationUrl: typeof d.locationUrl === 'string' && d.locationUrl ? d.locationUrl : undefined,
    notes: typeof d.notes === 'string' && d.notes ? d.notes : undefined,
    items,
    totalCents: Number(d.totalCents || 0),
    currency: VALID_CURRENCIES.has(String(d.currency)) ? String(d.currency) : fallbackCurrency,
    status,
    paymentMethod: VALID_PAYMENT_METHODS.has(String(d.paymentMethod))
      ? String(d.paymentMethod)
      : 'whatsapp_transfer',
    paymentStatus:
      d.paymentStatus === 'paid' || d.paymentStatus === 'refunded' ? d.paymentStatus : 'unpaid',
    ticketNumber:
      typeof d.ticketNumber === 'string' && d.ticketNumber ? d.ticketNumber : undefined,
    discountCents: typeof d.discountCents === 'number' ? d.discountCents : undefined,
    cashReceivedCents:
      typeof d.cashReceivedCents === 'number' ? d.cashReceivedCents : undefined,
    changeCents: typeof d.changeCents === 'number' ? d.changeCents : undefined,
    whatsappDispatched: false,
    timeline: [
      {
        status,
        label: ORDER_STATUS_LABELS[status] || status,
        timestamp: toIsoString(d.updatedAt || d.createdAt),
        note: 'Sincronizado en tiempo real',
      },
    ],
    createdAt: toIsoString(d.createdAt),
    updatedAt: toIsoString(d.updatedAt || d.createdAt),
  };
}

function applyOverrideToOrder(order, override) {
  if (!override || typeof override !== 'object') return order;
  const nextStatus = VALID_STATUSES.has(String(override.status))
    ? String(override.status)
    : order.status;
  const nextPaymentStatus =
    override.paymentStatus === 'paid' ||
    override.paymentStatus === 'refunded' ||
    override.paymentStatus === 'unpaid'
      ? override.paymentStatus
      : order.paymentStatus;
  const nextUpdatedAt = override.updatedAt ? String(override.updatedAt) : order.updatedAt;
  return {
    ...order,
    status: nextStatus,
    paymentStatus: nextPaymentStatus,
    ...(override.customerName ? { customerName: String(override.customerName) } : {}),
    ...(override.customerPhone ? { customerPhone: String(override.customerPhone) } : {}),
    ...(override.ruc ? { ruc: String(override.ruc) } : {}),
    ...(override.shippingAddress ? { shippingAddress: String(override.shippingAddress) } : {}),
    ...(VALID_PAYMENT_METHODS.has(String(override.paymentMethod))
      ? { paymentMethod: String(override.paymentMethod) }
      : {}),
    ...(typeof override.totalCents === 'number' ? { totalCents: override.totalCents } : {}),
    ...(Array.isArray(override.saleTicket?.items) && override.saleTicket.items.length > 0
      ? { items: override.saleTicket.items }
      : {}),
    ...(override.ticketNumber ? { ticketNumber: String(override.ticketNumber) } : {}),
    ...(typeof override.discountCents === 'number'
      ? { discountCents: override.discountCents }
      : {}),
    ...(typeof override.cashReceivedCents === 'number'
      ? { cashReceivedCents: override.cashReceivedCents }
      : {}),
    ...(typeof override.changeCents === 'number' ? { changeCents: override.changeCents } : {}),
    ...(override.saleTicket ? { saleTicket: override.saleTicket } : {}),
    updatedAt: nextUpdatedAt,
    timeline: Array.isArray(override.timeline)
      ? override.timeline
      : [
          ...(Array.isArray(order.timeline) ? order.timeline : []),
          {
            status: nextStatus,
            label: ORDER_STATUS_LABELS[nextStatus] || nextStatus,
            timestamp: nextUpdatedAt,
            note: override.note ? String(override.note) : 'Actualizado en panel',
          },
        ],
  };
}

function capStatusOverrides(mapObj) {
  const entries = Object.entries(mapObj || {}).filter(
    ([k, v]) => Boolean(k) && v && typeof v === 'object'
  );
  entries.sort((a, b) =>
    String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || ''))
  );
  const out = {};
  for (const [k, v] of entries.slice(0, 95)) {
    out[k] = v;
  }
  return out;
}

function normalizeClientCodeClean(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  return /^CLI-[A-Z0-9]{4,12}$/.test(s) ? s : '';
}

function normalizePhoneDigits(raw) {
  return String(raw || '').replace(/[^\d]/g, '');
}

function matchesClientRecordForPortal(orderData, clientData) {
  if (clientData.managerId && orderData.managerId && clientData.managerId !== orderData.managerId) {
    return false;
  }
  const cCode = normalizeClientCodeClean(clientData.clientCode);
  if (cCode && normalizeClientCodeClean(orderData.clientCode) === cCode) {
    return true;
  }
  const cEmail = String(clientData.email || '').trim().toLowerCase();
  if (cEmail && cEmail.includes('@') && String(orderData.customerEmail || '').trim().toLowerCase() === cEmail) {
    return true;
  }
  const cDigits = normalizePhoneDigits(clientData.whatsappNumber);
  const oDigits = normalizePhoneDigits(orderData.customerPhone);
  if (cDigits.length >= 7 && oDigits.length >= 7 && oDigits.slice(-7) === cDigits.slice(-7)) {
    return true;
  }
  const cRuc = String(clientData.ruc || '').trim().toUpperCase();
  if (cRuc.length >= 4 && String(orderData.ruc || '').trim().toUpperCase() === cRuc) {
    return true;
  }
  return false;
}

function sanitizeSummaryItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 30).map((it) => {
    const rawImg = String(it?.imageUrl || '');
    const safeImg =
      rawImg && rawImg.length <= 512 && !rawImg.startsWith('data:')
        ? rawImg
        : '/src/assets/images/product_espresso_set_1795709295047.jpg';
    return {
      productId: sanitizeId(it?.productId || 'prod'),
      name: String(it?.name || 'Producto').slice(0, 120),
      quantity: Math.max(1, Math.round(Number(it?.quantity || 1))),
      unitPriceCents: Math.max(0, Math.round(Number(it?.unitPriceCents || 0))),
      lineTotalCents: Math.max(0, Math.round(Number(it?.lineTotalCents || 0))),
      imageUrl: safeImg,
    };
  });
}

export function toOrderSummaryForPortal(order) {
  const cleanCode = normalizeClientCodeClean(order.clientCode);
  const compactItems = sanitizeSummaryItems(order.items);
  const summaryText =
    compactItems.map((i) => `${i.quantity}× ${i.name}`).join(', ').slice(0, 240) ||
    String(order.itemsSummary || 'Pedido del catálogo').slice(0, 240);
  const summary = {
    id: String(order.id),
    orderCode: String(order.orderCode || order.id || 'PED').slice(0, 32),
    ...(cleanCode ? { clientCode: cleanCode } : {}),
    ...(order.billingDate ? { billingDate: String(order.billingDate).slice(0, 40) } : {}),
    customerName: String(order.customerName || 'Cliente').slice(0, 120),
    ...(order.customerPhone ? { customerPhone: String(order.customerPhone).slice(0, 24) } : {}),
    ...(order.ruc ? { ruc: String(order.ruc).slice(0, 32) } : {}),
    ...(order.customerEmail ? { customerEmail: String(order.customerEmail).slice(0, 254) } : {}),
    ...(order.shippingAddress ? { shippingAddress: String(order.shippingAddress).slice(0, 300) } : {}),
    totalCents: Math.max(0, Math.round(Number(order.totalCents || 0))),
    ...(typeof order.discountCents === 'number'
      ? { discountCents: Math.max(0, Math.round(order.discountCents)) }
      : {}),
    ...(typeof order.cashReceivedCents === 'number'
      ? { cashReceivedCents: Math.max(0, Math.round(order.cashReceivedCents)) }
      : {}),
    ...(typeof order.changeCents === 'number'
      ? { changeCents: Math.max(0, Math.round(order.changeCents)) }
      : {}),
    currency: VALID_CURRENCIES.has(String(order.currency)) ? String(order.currency) : 'USD',
    status: VALID_STATUSES.has(String(order.status)) ? String(order.status) : 'pending_payment',
    paymentStatus:
      order.paymentStatus === 'paid' || order.paymentStatus === 'refunded'
        ? order.paymentStatus
        : 'unpaid',
    paymentMethod: VALID_PAYMENT_METHODS.has(String(order.paymentMethod))
      ? String(order.paymentMethod)
      : 'whatsapp_transfer',
    ...(order.ticketNumber ? { ticketNumber: String(order.ticketNumber).slice(0, 32) } : {}),
    itemsSummary: summaryText,
    items: compactItems,
    ...(order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
    ...(order.managerCompany ? { managerCompany: String(order.managerCompany).slice(0, 120) } : {}),
    ...(order.managerWhatsapp ? { managerWhatsapp: String(order.managerWhatsapp).slice(0, 24) } : {}),
    trackingToken: `tok_${String(order.id)}`,
    createdAt: toIsoString(order.createdAt),
    updatedAt: toIsoString(order.updatedAt || order.createdAt),
  };
  return summary;
}

function mergeOrderSummaryList(prevList, nextSummary) {
  const safePrev = Array.isArray(prevList) ? prevList.filter((o) => o && o.id) : [];
  const next = [nextSummary, ...safePrev.filter((o) => String(o.id) !== String(nextSummary.id))];
  next.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return next.slice(0, 50);
}

function buildOrderTrackingPayload(order, trackHash) {
  const cleanId = sanitizeId(order.id);
  const rawName = String(order.customerName || 'Cliente').trim();
  const cleanName = (rawName.length >= 2 ? rawName : 'Cliente').slice(0, 120);
  const cleanOrderCode = String(order.orderCode || cleanId || 'PED').trim();
  const safeOrderCode = (cleanOrderCode.length >= 3 ? cleanOrderCode : `PED-${cleanId}`).slice(0, 32);
  const cleanCode = normalizeClientCodeClean(order.clientCode);
  const status = VALID_STATUSES.has(String(order.status)) ? String(order.status) : 'pending_payment';
  const paymentMethod = VALID_PAYMENT_METHODS.has(String(order.paymentMethod))
    ? String(order.paymentMethod)
    : 'whatsapp_transfer';
  const paymentStatus =
    order.paymentStatus === 'paid' || order.paymentStatus === 'refunded'
      ? order.paymentStatus
      : 'unpaid';
  const timeline =
    Array.isArray(order.timeline) && order.timeline.length > 0
      ? order.timeline.slice(-20).map((t) => ({
          status: VALID_STATUSES.has(String(t?.status)) ? String(t.status) : status,
          label: String(t?.label || ORDER_STATUS_LABELS[status] || status).slice(0, 120),
          timestamp: toIsoString(t?.timestamp || order.updatedAt),
          ...(t?.note ? { note: String(t.note).slice(0, 240) } : {}),
        }))
      : [
          {
            status,
            label: ORDER_STATUS_LABELS[status] || status,
            timestamp: toIsoString(order.updatedAt || order.createdAt),
            note: 'Actualizado',
          },
        ];

  return {
    id: trackHash,
    orderId: cleanId,
    orderCode: safeOrderCode,
    ...(cleanCode ? { clientCode: cleanCode } : {}),
    customerName: cleanName,
    totalCents: Math.max(0, Math.min(1000000000, Math.round(Number(order.totalCents || 0)))),
    ...(typeof order.discountCents === 'number'
      ? { discountCents: Math.max(0, Math.min(1000000000, Math.round(order.discountCents))) }
      : {}),
    ...(typeof order.cashReceivedCents === 'number'
      ? { cashReceivedCents: Math.max(0, Math.min(1000000000, Math.round(order.cashReceivedCents))) }
      : {}),
    ...(typeof order.changeCents === 'number'
      ? { changeCents: Math.max(0, Math.min(1000000000, Math.round(order.changeCents))) }
      : {}),
    currency: VALID_CURRENCIES.has(String(order.currency)) ? String(order.currency) : 'USD',
    status,
    paymentMethod,
    paymentStatus,
    ...(order.ticketNumber ? { ticketNumber: String(order.ticketNumber).trim().slice(0, 32) } : {}),
    items: sanitizeSummaryItems(order.items),
    ...(order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
    ...(order.managerCompany ? { managerCompany: String(order.managerCompany).trim().slice(0, 120) } : {}),
    ...(order.managerWhatsapp ? { managerWhatsapp: String(order.managerWhatsapp).trim().slice(0, 24) } : {}),
    timeline,
  };
}

export async function listDecryptedOrdersForStaff(credHash) {
  if (!credHash || !/^[a-f0-9]{64}$/.test(String(credHash))) return [];
  const keyDoc = await firestoreRestGetDoc(`managerOrderKeys/${credHash}`);
  if (!keyDoc || !keyDoc.inboxId || !keyDoc.encryptedPrivateKey) return [];
  let privateKeyPem = '';
  try {
    privateKeyPem = unwrapPrivateKeyForCredHash(keyDoc.encryptedPrivateKey, credHash);
  } catch {
    return [];
  }
  const inboxDoc = await firestoreRestGetDoc(`orderInboxes/${keyDoc.inboxId}`);
  const envelopes = Array.isArray(inboxDoc?.items) ? inboxDoc.items : [];
  const overrides =
    keyDoc.statusOverrides && typeof keyDoc.statusOverrides === 'object'
      ? keyDoc.statusOverrides
      : {};

  const orders = [];
  const seenIds = new Set();
  for (const env of envelopes) {
    const decrypted = decryptOrderEnvelope(env, privateKeyPem);
    if (!decrypted || !decrypted.id || seenIds.has(decrypted.id)) continue;
    seenIds.add(decrypted.id);
    orders.push(applyOverrideToOrder(decrypted, overrides[decrypted.id]));
  }
  orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return orders;
}

async function syncOrderToCustomerDocsAdmin(adminFull, order) {
  if (!adminFull || !order?.id) return;
  const orderId = sanitizeId(order.id);
  const trackToken = `tok_${orderId}`;
  const trackHash = computeOrderTrackingHash(orderId, trackToken);
  const trackingPayload = buildOrderTrackingPayload(order, trackHash);
  const now = new Date();
  const createdDate = order.createdAt ? new Date(order.createdAt) : now;
  const safeCreatedDate = Number.isNaN(createdDate.getTime()) ? now : createdDate;

  try {
    const trackRef = adminFull.db.collection('orderTracking').doc(trackHash);
    const trackSnap = await trackRef.get().catch(() => null);
    await trackRef.set(
      {
        ...trackingPayload,
        createdAt: trackSnap?.exists ? trackSnap.data()?.createdAt || safeCreatedDate : safeCreatedDate,
        updatedAt: now,
      },
      { merge: true }
    );
  } catch {
    // Non-fatal
  }

  const cleanCode = normalizeClientCodeClean(order.clientCode);
  const summary = toOrderSummaryForPortal(order);
  if (cleanCode) {
    try {
      const codeHash = computeClientCodeOrdersHash(cleanCode);
      const coRef = adminFull.db.collection('clientCodeOrders').doc(codeHash);
      const coSnap = await coRef.get().catch(() => null);
      const prevOrders = coSnap?.exists && Array.isArray(coSnap.data()?.orders) ? coSnap.data().orders : [];
      const nextOrders = mergeOrderSummaryList(prevOrders, summary);
      await coRef.set(
        {
          id: codeHash,
          clientCode: cleanCode,
          ...(order.managerId ? { managerId: sanitizeId(order.managerId) } : {}),
          orders: nextOrders,
          updatedAt: now,
        },
        { merge: true }
      );
    } catch {
      // Non-fatal
    }
  }

  try {
    const usersSnap = order.managerId
      ? await adminFull.db
          .collection('usuarios')
          .where('managerId', '==', sanitizeId(order.managerId))
          .get()
      : await adminFull.db.collection('usuarios').where('role', '==', 'cliente').get();
    for (const docSnap of usersSnap.docs) {
      const u = docSnap.data();
      if (!u || u.role !== 'cliente' || !u.username || !u.accessPin || String(u.accessPin).length < 4) {
        continue;
      }
      if (!matchesClientRecordForPortal(order, u)) continue;
      const cHash = computePinAccessId('cliente', String(u.username), String(u.accessPin));
      const snapRef = adminFull.db.collection('clientPortalSnapshots').doc(cHash);
      const snapDoc = await snapRef.get().catch(() => null);
      const prevOrders = snapDoc?.exists && Array.isArray(snapDoc.data()?.orders) ? snapDoc.data().orders : [];
      await snapRef.set(
        {
          id: cHash,
          ...(u.managerId ? { managerId: sanitizeId(u.managerId) } : {}),
          ...(u.managerUid ? { managerUid: String(u.managerUid) } : {}),
          ...(u.managerOwnerEmail ? { managerOwnerEmail: String(u.managerOwnerEmail) } : {}),
          clientName: String(u.nombre || order.customerName || 'Cliente').slice(0, 120),
          ...(u.clientCode ? { clientCode: String(u.clientCode).slice(0, 24) } : {}),
          orders: mergeOrderSummaryList(prevOrders, summary),
          updatedAt: now,
        },
        { merge: true }
      );
    }
  } catch {
    // Non-fatal
  }
}

async function syncPinStaffOrderToCustomerDocs({ caller, order, orderPatchFields, directoryCredHash }) {
  const staffCredHash = resolveSessionCredHash(caller);
  const isSuperAdmin = caller?.role === 'super_admin';
  const permitManagerId = isSuperAdmin ? '__admin__' : caller?.managerId ? sanitizeId(caller.managerId) : '';
  const orderManagerId = order?.managerId
    ? sanitizeId(order.managerId)
    : !isSuperAdmin && caller?.managerId
      ? sanitizeId(caller.managerId)
      : '';
  if (!staffCredHash || !permitManagerId || !order?.id) return;

  const orderId = sanitizeId(order.id);
  const trackToken = `tok_${orderId}`;
  const trackHash = computeOrderTrackingHash(orderId, trackToken);
  const cleanCode = normalizeClientCodeClean(order.clientCode);
  const codeHash = cleanCode ? computeClientCodeOrdersHash(cleanCode) : null;
  const summary = toOrderSummaryForPortal({
    ...order,
    ...(orderManagerId ? { managerId: orderManagerId } : {}),
  });

  let resolvedDirHash =
    caller?.role === 'manager'
      ? staffCredHash
      : directoryCredHash && /^[a-f0-9]{64}$/.test(String(directoryCredHash))
        ? String(directoryCredHash)
        : '';
  if (!resolvedDirHash && caller?.role === 'personal') {
    const pKeyDoc = await firestoreRestGetDoc(`managerOrderKeys/${staffCredHash}`).catch(() => null);
    if (pKeyDoc?.directoryCredHash && /^[a-f0-9]{64}$/.test(String(pKeyDoc.directoryCredHash))) {
      resolvedDirHash = String(pKeyDoc.directoryCredHash);
    }
  }

  const [existingTrack, existingCodeOrders, dirDoc] = await Promise.all([
    firestoreRestGetDoc(`orderTracking/${trackHash}`),
    codeHash ? firestoreRestGetDoc(`clientCodeOrders/${codeHash}`) : Promise.resolve(null),
    resolvedDirHash
      ? firestoreRestGetDoc(`managerClientDirectories/${resolvedDirHash}`)
      : Promise.resolve(null),
  ]);

  const canWriteCodeOrders =
    Boolean(codeHash) &&
    (isSuperAdmin || !existingCodeOrders?.managerId || String(existingCodeOrders.managerId) === orderManagerId);
  const canWriteTracking =
    isSuperAdmin || !existingTrack?.managerId || String(existingTrack.managerId) === orderManagerId;

  const matchingClientSnapshots = [];
  if (dirDoc && Array.isArray(dirDoc.clients)) {
    const matchedCredHashes = new Map();
    for (const c of dirDoc.clients) {
      if (!c || c.role !== 'cliente' || !c.username || !c.accessPin || String(c.accessPin).length < 4) {
        continue;
      }
      if (!matchesClientRecordForPortal({ ...order, ...(orderManagerId ? { managerId: orderManagerId } : {}) }, c)) {
        continue;
      }
      const cHash = computePinAccessId('cliente', String(c.username), String(c.accessPin));
      if (!matchedCredHashes.has(cHash)) {
        matchedCredHashes.set(cHash, c);
      }
    }
    await Promise.all(
      Array.from(matchedCredHashes.entries()).map(async ([cHash, c]) => {
        const snapDoc = await firestoreRestGetDoc(`clientPortalSnapshots/${cHash}`);
        if (!isSuperAdmin && snapDoc?.managerId && orderManagerId && String(snapDoc.managerId) !== orderManagerId) {
          return;
        }
        matchingClientSnapshots.push({ cHash, client: c, existingSnap: snapDoc });
      })
    );
  }

  const permitExp = new Date(Date.now() + 90_000);
  const permitWrites = [];
  if (orderPatchFields && Object.keys(orderPatchFields).length > 0) {
    permitWrites.push(buildPinPermitWrite(`w_o_${orderId}`, staffCredHash, permitManagerId, orderId, 'write', permitExp));
  }
  if (canWriteTracking) {
    permitWrites.push(buildPinPermitWrite(`w_ot_${trackHash}`, staffCredHash, permitManagerId, trackHash, 'write', permitExp));
  }
  if (canWriteCodeOrders && codeHash) {
    permitWrites.push(buildPinPermitWrite(`w_co_${codeHash}`, staffCredHash, permitManagerId, codeHash, 'write', permitExp));
  }
  for (const m of matchingClientSnapshots) {
    permitWrites.push(buildPinPermitWrite(`w_s_${m.cHash}`, staffCredHash, permitManagerId, m.cHash, 'write', permitExp));
  }

  if (permitWrites.length === 0) return;
  const pRes = await firestoreRestCommit(permitWrites);
  if (!pRes.ok) return;

  const customerWrites = [];
  if (canWriteTracking) {
    const trackData = buildOrderTrackingPayload(
      { ...order, ...(orderManagerId ? { managerId: orderManagerId } : {}) },
      trackHash
    );
    if (existingTrack) {
      const { id: _id, orderId: _oid, currency: _cur, ...updatableTrack } = trackData;
      const mask = Object.keys(updatableTrack);
      customerWrites.push({
        path: `orderTracking/${trackHash}`,
        data: updatableTrack,
        updateMaskFields: mask,
        serverTimeFields: ['updatedAt'],
      });
    } else {
      customerWrites.push({
        path: `orderTracking/${trackHash}`,
        data: trackData,
        serverTimeFields: ['createdAt', 'updatedAt'],
      });
    }
  }

  if (canWriteCodeOrders && codeHash && cleanCode) {
    const prevOrders = Array.isArray(existingCodeOrders?.orders) ? existingCodeOrders.orders : [];
    const nextOrders = mergeOrderSummaryList(prevOrders, summary);
    if (existingCodeOrders) {
      const shouldSetMgr = !existingCodeOrders.managerId && Boolean(orderManagerId);
      const mask = shouldSetMgr ? ['managerId', 'orders'] : ['orders'];
      customerWrites.push({
        path: `clientCodeOrders/${codeHash}`,
        data: {
          ...(shouldSetMgr ? { managerId: orderManagerId } : {}),
          orders: nextOrders,
        },
        updateMaskFields: mask,
        serverTimeFields: ['updatedAt'],
      });
    } else {
      customerWrites.push({
        path: `clientCodeOrders/${codeHash}`,
        data: {
          id: codeHash,
          clientCode: cleanCode,
          ...(orderManagerId ? { managerId: orderManagerId } : {}),
          orders: nextOrders,
        },
        serverTimeFields: ['updatedAt'],
      });
    }
  }

  for (const m of matchingClientSnapshots) {
    const prevOrders = Array.isArray(m.existingSnap?.orders) ? m.existingSnap.orders : [];
    const nextOrders = mergeOrderSummaryList(prevOrders, summary);
    const cName = String(m.client.nombre || order.customerName || 'Cliente').trim();
    const safeName = (cName.length >= 2 ? cName : 'Cliente').slice(0, 120);
    const cCode = normalizeClientCodeClean(m.client.clientCode) || cleanCode;
    const snapManagerId = m.existingSnap?.managerId ? String(m.existingSnap.managerId) : orderManagerId;
    if (m.existingSnap) {
      customerWrites.push({
        path: `clientPortalSnapshots/${m.cHash}`,
        data: {
          ...(snapManagerId ? { managerId: snapManagerId } : {}),
          clientName: safeName,
          ...(cCode ? { clientCode: cCode } : {}),
          orders: nextOrders,
        },
        updateMaskFields: [
          ...(snapManagerId ? ['managerId'] : []),
          'clientName',
          ...(cCode ? ['clientCode'] : []),
          'orders',
        ],
        serverTimeFields: ['updatedAt'],
      });
    } else {
      customerWrites.push({
        path: `clientPortalSnapshots/${m.cHash}`,
        data: {
          id: m.cHash,
          ...(snapManagerId ? { managerId: snapManagerId } : {}),
          clientName: safeName,
          ...(cCode ? { clientCode: cCode } : {}),
          orders: nextOrders,
        },
        serverTimeFields: ['updatedAt'],
      });
    }
  }

  if (customerWrites.length > 0) {
    await firestoreRestCommit(customerWrites).catch(() => {});
  }

  if (orderPatchFields && Object.keys(orderPatchFields).length > 0) {
    await firestoreRestCommit([
      {
        path: `orders/${orderId}`,
        data: orderPatchFields,
        updateMaskFields: Object.keys(orderPatchFields),
        serverTimeFields: ['updatedAt'],
      },
    ]).catch(() => {});
  }
}

export default async function handler(req, res) {
  try {
    const urlObj = new URL(req.url || '/api/orders', 'http://localhost');
    const action = urlObj.searchParams.get('action') || '';
    const adminFull = await getFirebaseAdminFull();

    // 1. Initialize Zero-Config RSA Order Inbox for Gerente (and copy keys to Personal staff)
    if (req.method === 'POST' && action === 'init-inbox') {
      const caller = await verifyAnySessionCaller(req.headers?.authorization);
      if (!caller) {
        return sendJson(res, 401, { error: 'Sesión requerida.' });
      }
      if (caller.role !== 'manager' || !caller.managerId) {
        return sendJson(res, 403, { error: 'Solo un Gerente activo puede inicializar su buzón.' });
      }
      if (adminFull) {
        return sendJson(res, 200, { ok: true, skipped: 'admin_sdk_active' });
      }
      if (caller.kind !== 'session_token' || !/^[a-f0-9]{64}$/.test(String(caller.credHash || ''))) {
        return sendJson(res, 200, { ok: true, skipped: 'google_sdk_active' });
      }

      const managerId = sanitizeId(caller.managerId);
      const managerCredHash = String(caller.credHash);
      const pinDoc = await firestoreRestGetDoc(`pinAccess/${managerCredHash}`);
      if (
        !pinDoc ||
        pinDoc.role !== 'gerente' ||
        pinDoc.activa === false ||
        String(pinDoc.managerId || '') !== managerId
      ) {
        return sendJson(res, 403, {
          error: 'Tu cuenta de Gerente está pausada o su clave cambió.',
        });
      }

      const [existingKeyDoc, pubMgr, dirDoc] = await Promise.all([
        firestoreRestGetDoc(`managerOrderKeys/${managerCredHash}`),
        firestoreRestGetDoc(`publicManagers/${managerId}`),
        firestoreRestGetDoc(`managerClientDirectories/${managerCredHash}`),
      ]);

      let inboxId = existingKeyDoc?.inboxId || pubMgr?.inboxId || '';
      let inboxPublicKey = existingKeyDoc?.inboxPublicKey || '';
      let encryptedPrivateKey = existingKeyDoc?.encryptedPrivateKey || '';
      let privateKeyPem = '';

      if (inboxId && inboxPublicKey && encryptedPrivateKey) {
        try {
          privateKeyPem = unwrapPrivateKeyForCredHash(encryptedPrivateKey, managerCredHash);
        } catch {
          privateKeyPem = '';
        }
      }

      if (!inboxId || !inboxPublicKey || !privateKeyPem) {
        inboxId = crypto.randomBytes(32).toString('hex');
        const pair = crypto.generateKeyPairSync('rsa', {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'der' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        inboxPublicKey = Buffer.from(pair.publicKey).toString('base64');
        privateKeyPem = String(pair.privateKey);
        encryptedPrivateKey = wrapPrivateKeyForCredHash(privateKeyPem, managerCredHash);
      }

      const existingInbox = await firestoreRestGetDoc(`orderInboxes/${inboxId}`);
      const staffPersonalEntries = [];
      const dirClients = Array.isArray(dirDoc?.clients) ? dirDoc.clients : [];
      for (const entry of dirClients) {
        if (!entry || entry.role !== 'personal' || !entry.username || !entry.accessPin) continue;
        const cleanUser = String(entry.username).trim().replace(/^@+/, '').toLowerCase();
        const cleanPin = String(entry.accessPin).trim();
        if (!/^[a-z0-9._-]{3,40}$/.test(cleanUser) || cleanPin.length < 4) continue;
        const pHash = crypto
          .createHash('sha256')
          .update(`vidalibre-pin-v1:personal:${cleanUser}:${cleanPin}`)
          .digest('hex');
        staffPersonalEntries.push({
          credHash: pHash,
          encryptedPrivateKey: wrapPrivateKeyForCredHash(privateKeyPem, pHash),
        });
      }

      const needsPublicManagerUpdate =
        !pubMgr || pubMgr.inboxId !== inboxId || pubMgr.inboxPublicKey !== inboxPublicKey;
      const needsInboxCreate = !existingInbox;
      const needsKeyCreateOrUpdate =
        !existingKeyDoc ||
        existingKeyDoc.inboxId !== inboxId ||
        existingKeyDoc.inboxPublicKey !== inboxPublicKey;

      const missingPersonalKeys = [];
      for (const p of staffPersonalEntries) {
        const pKey = await firestoreRestGetDoc(`managerOrderKeys/${p.credHash}`);
        if (!pKey || pKey.inboxId !== inboxId || pKey.directoryCredHash !== managerCredHash) {
          missingPersonalKeys.push({
            ...p,
            statusOverrides:
              pKey?.statusOverrides && typeof pKey.statusOverrides === 'object'
                ? pKey.statusOverrides
                : {},
          });
        }
      }

      if (
        !needsPublicManagerUpdate &&
        !needsInboxCreate &&
        !needsKeyCreateOrUpdate &&
        missingPersonalKeys.length === 0
      ) {
        return sendJson(res, 200, { ok: true, inboxId, alreadyConfigured: true });
      }

      const permitExpiresAt = new Date(Date.now() + 60_000);
      const permitWrites = [];
      if (needsPublicManagerUpdate) {
        permitWrites.push(
          buildPinPermitWrite(`w_m_${managerId}`, managerCredHash, managerId, managerId, 'write', permitExpiresAt)
        );
      }
      if (needsInboxCreate) {
        permitWrites.push(
          buildPinPermitWrite(`w_oi_${inboxId}`, managerCredHash, managerId, inboxId, 'write', permitExpiresAt)
        );
      }
      if (needsKeyCreateOrUpdate) {
        permitWrites.push(
          buildPinPermitWrite(
            `w_ok_${managerCredHash}`,
            managerCredHash,
            managerId,
            managerCredHash,
            'write',
            permitExpiresAt
          )
        );
      }
      for (const p of missingPersonalKeys) {
        permitWrites.push(
          buildPinPermitWrite(
            `w_ok_${p.credHash}`,
            managerCredHash,
            managerId,
            p.credHash,
            'write',
            permitExpiresAt
          )
        );
      }

      const commit1 = await firestoreRestCommit(permitWrites);
      if (!commit1.ok) {
        return sendJson(res, 403, {
          error: `No se pudo autorizar la inicialización del buzón (${commit1.error || 'permiso denegado'}).`,
        });
      }

      const targetWrites = [];
      if (needsPublicManagerUpdate) {
        targetWrites.push(
          pubMgr
            ? {
                path: `publicManagers/${managerId}`,
                data: { id: managerId, inboxId, inboxPublicKey },
                updateMaskFields: ['inboxId', 'inboxPublicKey'],
                serverTimeFields: ['updatedAt'],
              }
            : {
                path: `publicManagers/${managerId}`,
                data: {
                  id: managerId,
                  managerName: String(pinDoc.nombre || caller.nombre || 'Gerente'),
                  companyName: String(pinDoc.empresa || 'Sucursal'),
                  whatsappNumber: String(pinDoc.whatsappNumber || '+595975635770'),
                  active: true,
                  inboxId,
                  inboxPublicKey,
                },
                serverTimeFields: ['updatedAt'],
              }
        );
      }
      if (needsInboxCreate) {
        targetWrites.push({
          path: `orderInboxes/${inboxId}`,
          data: {
            id: inboxId,
            managerId,
            items: [],
          },
          serverTimeFields: ['updatedAt'],
        });
      }
      if (needsKeyCreateOrUpdate) {
        targetWrites.push({
          path: `managerOrderKeys/${managerCredHash}`,
          data: {
            id: managerCredHash,
            managerId,
            inboxId,
            inboxPublicKey,
            encryptedPrivateKey,
            statusOverrides:
              existingKeyDoc?.statusOverrides && typeof existingKeyDoc.statusOverrides === 'object'
                ? existingKeyDoc.statusOverrides
                : {},
          },
          serverTimeFields: ['updatedAt'],
        });
      }
      for (const p of missingPersonalKeys) {
        targetWrites.push({
          path: `managerOrderKeys/${p.credHash}`,
          data: {
            id: p.credHash,
            managerId,
            inboxId,
            inboxPublicKey,
            encryptedPrivateKey: p.encryptedPrivateKey,
            directoryCredHash: managerCredHash,
            statusOverrides:
              p.statusOverrides && typeof p.statusOverrides === 'object' ? p.statusOverrides : {},
          },
          serverTimeFields: ['updatedAt'],
        });
      }

      const commit2 = await firestoreRestCommit(targetWrites);
      if (!commit2.ok) {
        return sendJson(res, 500, {
          error: `No se pudo guardar el buzón de pedidos (${commit2.error || 'error al escribir'}).`,
        });
      }

      return sendJson(res, 200, {
        ok: true,
        inboxId,
        provisionedPersonalCount: missingPersonalKeys.length,
      });
    }

    // 1b. Prepare Option B Super Admin Zero-Config RSA Inbox Metadata (called by Google Admin on sync)
    if (req.method === 'POST' && action === 'prepare-admin-inbox') {
      const caller = await verifyAnySessionCaller(req.headers?.authorization);
      if (!caller || caller.role !== 'super_admin' || caller.kind !== 'firebase') {
        return sendJson(res, 403, { error: 'Solo el Administrador General con sesión Google puede preparar el buzón.' });
      }
      const expectedUser = (process.env.ADMIN_USER || '').trim();
      const expectedPin = (process.env.ADMIN_PIN || '').trim();
      if (!expectedUser || !expectedPin) {
        return sendJson(res, 200, { ok: true, skipped: 'admin_env_not_configured' });
      }
      const adminUsername = expectedUser.replace(/^@+/, '').toLowerCase();
      if (!/^[a-z0-9._-]{3,40}$/.test(adminUsername)) {
        return sendJson(res, 200, { ok: true, skipped: 'invalid_admin_username' });
      }

      const adminCredHash = computePinAccessId('admin', adminUsername, expectedPin);
      const [existingKeyDoc, storeCfg] = await Promise.all([
        firestoreRestGetDoc(`managerOrderKeys/${adminCredHash}`),
        firestoreRestGetDoc('storeConfig/main'),
      ]);

      let inboxId = existingKeyDoc?.inboxId || storeCfg?.adminInboxId || '';
      let inboxPublicKey = existingKeyDoc?.inboxPublicKey || storeCfg?.adminInboxPublicKey || '';
      let encryptedPrivateKey = existingKeyDoc?.encryptedPrivateKey || '';
      let privateKeyPem = '';

      if (inboxId && inboxPublicKey && encryptedPrivateKey) {
        try {
          privateKeyPem = unwrapPrivateKeyForCredHash(encryptedPrivateKey, adminCredHash);
        } catch {
          privateKeyPem = '';
        }
      }

      if (!inboxId || !inboxPublicKey || !privateKeyPem) {
        inboxId = crypto.randomBytes(32).toString('hex');
        const pair = crypto.generateKeyPairSync('rsa', {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'der' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        inboxPublicKey = Buffer.from(pair.publicKey).toString('base64');
        privateKeyPem = String(pair.privateKey);
        encryptedPrivateKey = wrapPrivateKeyForCredHash(privateKeyPem, adminCredHash);
      }

      const existingInbox = await firestoreRestGetDoc(`orderInboxes/${inboxId}`);
      return sendJson(res, 200, {
        ok: true,
        adminCredHash,
        adminUsername,
        inboxId,
        inboxPublicKey,
        encryptedPrivateKey,
        hasExistingInbox: Boolean(existingInbox),
      });
    }

    // 2. Public Order Creation (Catalog & Client Checkout)
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const customerName = String(body.customerName || '').trim().slice(0, 120);
      const customerPhone = String(body.customerPhone || '').trim().slice(0, 24);
      const ruc = String(body.ruc || '').trim().slice(0, 32);
      const customerEmail = String(body.customerEmail || '').trim().toLowerCase().slice(0, 254);
      const rawAddress = String(body.shippingAddress || '').trim().slice(0, 300);
      const shippingAddress = rawAddress.length >= 4 ? rawAddress : 'A coordinar por WhatsApp';
      const rawLocationUrl = String(body.locationUrl || '').trim().slice(0, 500);
      const locationUrl = /^https:\/\/[^\s]+$/.test(rawLocationUrl) ? rawLocationUrl : undefined;
      const notes = String(body.notes || '').trim().slice(0, 400) || undefined;
      const paymentMethod = VALID_PAYMENT_METHODS.has(String(body.paymentMethod))
        ? String(body.paymentMethod)
        : 'whatsapp_transfer';
      const cleanClientCode = String(body.clientCode || '')
        .trim()
        .toUpperCase()
        .slice(0, 20);
      const clientCode = /^CLI-[A-Z0-9]{4,12}$/.test(cleanClientCode)
        ? cleanClientCode
        : `CLI-${crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;
      const managerId = body.managerId ? sanitizeId(body.managerId) : undefined;
      const rawManagerUid = body.managerUid ? sanitizeId(body.managerUid) : undefined;

      if (customerName.length < 2) {
        return sendJson(res, 400, { error: 'Ingresa tu nombre o razón social (mín. 2 caracteres).' });
      }
      if (customerPhone.length < 7) {
        return sendJson(res, 400, { error: 'Ingresa un número de WhatsApp válido.' });
      }
      if (rawItems.length === 0 || rawItems.length > 30) {
        return sendJson(res, 400, { error: 'Selecciona entre 1 y 30 productos para confirmar el pedido.' });
      }

      let storeCfg = null;
      let pubMgr = null;
      let fullMgr = null;
      const productMap = new Map();

      if (adminFull) {
        const [cfgSnap, prodSnap, pubSnap, mgrSnap] = await Promise.all([
          adminFull.db.collection('storeConfig').doc('main').get().catch(() => null),
          adminFull.db.collection('products').get().catch(() => null),
          managerId
            ? adminFull.db.collection('publicManagers').doc(managerId).get().catch(() => null)
            : Promise.resolve(null),
          managerId
            ? adminFull.db.collection('managers').doc(managerId).get().catch(() => null)
            : Promise.resolve(null),
        ]);
        storeCfg = cfgSnap?.exists ? cfgSnap.data() : null;
        pubMgr = pubSnap?.exists ? pubSnap.data() : null;
        fullMgr = mgrSnap?.exists ? mgrSnap.data() : null;
        if (prodSnap) {
          for (const d of prodSnap.docs) {
            const p = d.data();
            if (p) productMap.set(String(p.id || d.id), p);
          }
        }
      } else {
        const uniqueIds = Array.from(
          new Set(rawItems.map((it) => sanitizeId(it?.productId)).filter(Boolean))
        ).slice(0, 30);
        const [cfgDoc, pmDoc, ...prodDocs] = await Promise.all([
          firestoreRestGetDoc('storeConfig/main'),
          managerId ? firestoreRestGetDoc(`publicManagers/${managerId}`) : Promise.resolve(null),
          ...uniqueIds.map((pid) => firestoreRestGetDoc(`products/${pid}`)),
        ]);
        storeCfg = cfgDoc;
        pubMgr = pmDoc;
        prodDocs.forEach((p, idx) => {
          if (p) productMap.set(uniqueIds[idx], p);
        });
      }

      const resolvedCurrency = VALID_CURRENCIES.has(String(body.currency))
        ? String(body.currency)
        : VALID_CURRENCIES.has(String(storeCfg?.currency))
          ? String(storeCfg.currency)
          : 'USD';

      const orderItems = [];
      const itemIds = [];
      const itemQtys = [];
      let computedTotalCents = 0;

      for (const entry of rawItems) {
        const pid = sanitizeId(entry?.productId);
        const qty = Math.max(1, Math.min(999, Math.round(Number(entry?.quantity || 1))));
        const dbProd = productMap.get(pid);
        const unitPriceCents =
          dbProd && Number.isFinite(Number(dbProd.priceCents))
            ? Math.max(0, Math.round(Number(dbProd.priceCents)))
            : Math.max(0, Math.round(Number(entry?.unitPriceCents || 0)));
        const name = dbProd?.name
          ? String(dbProd.name)
          : String(entry?.name || pid).slice(0, 120);
        const imageUrl = dbProd?.imageUrl
          ? String(dbProd.imageUrl)
          : String(
              entry?.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
            );
        const lineTotalCents = unitPriceCents * qty;
        computedTotalCents += lineTotalCents;
        itemIds.push(pid);
        itemQtys.push(qty);
        orderItems.push({
          productId: pid,
          name,
          quantity: qty,
          unitPriceCents,
          lineTotalCents,
          imageUrl,
        });
      }

      const resolvedManagerUid =
        fullMgr?.managerUid || pubMgr?.managerUid || rawManagerUid || undefined;
      const nowIso = new Date().toISOString();
      const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const cleanOrderCode = String(body.orderCode || '')
        .trim()
        .slice(0, 32);
      const orderCode =
        cleanOrderCode.length >= 3
          ? cleanOrderCode
          : `PED-${Math.floor(1000 + Math.random() * 9000)}`;
      const billingDate = String(body.billingDate || nowIso).slice(0, 40);

      const fsOrderPayload = {
        id: orderId,
        orderCode,
        ...(clientCode ? { clientCode } : {}),
        ownerUid: 'public_whatsapp',
        customerName,
        customerPhone,
        ...(ruc && ruc.length >= 4 ? { ruc } : {}),
        ...(billingDate ? { billingDate } : {}),
        ...(managerId ? { managerId } : {}),
        ...(resolvedManagerUid ? { managerUid: String(resolvedManagerUid) } : {}),
        ...(customerEmail && customerEmail.includes('@') ? { customerEmail } : {}),
        shippingAddress,
        ...(locationUrl ? { locationUrl } : {}),
        ...(notes ? { notes } : {}),
        itemIds,
        itemQtys,
        totalCents: Math.max(0, Math.round(computedTotalCents)),
        currency: resolvedCurrency,
        status: 'pending_payment',
        paymentMethod,
        paymentStatus: 'unpaid',
      };

      const orderObj = {
        id: orderId,
        orderCode,
        clientCode,
        customerName,
        customerPhone,
        ...(ruc && ruc.length >= 4 ? { ruc } : {}),
        billingDate,
        ...(managerId ? { managerId } : {}),
        ...(resolvedManagerUid ? { managerUid: String(resolvedManagerUid) } : {}),
        ...(pubMgr?.managerName || fullMgr?.managerName
          ? { managerName: String(pubMgr?.managerName || fullMgr?.managerName) }
          : {}),
        ...(pubMgr?.companyName || fullMgr?.companyName
          ? { managerCompany: String(pubMgr?.companyName || fullMgr?.companyName) }
          : {}),
        ...(pubMgr?.whatsappNumber || fullMgr?.whatsappNumber
          ? { managerWhatsapp: String(pubMgr?.whatsappNumber || fullMgr?.whatsappNumber) }
          : {}),
        ...(customerEmail && customerEmail.includes('@') ? { customerEmail } : {}),
        shippingAddress,
        ...(locationUrl ? { locationUrl } : {}),
        ...(typeof body.locationLat === 'number' ? { locationLat: body.locationLat } : {}),
        ...(typeof body.locationLng === 'number' ? { locationLng: body.locationLng } : {}),
        ...(notes ? { notes } : {}),
        items: orderItems,
        totalCents: Math.max(0, Math.round(computedTotalCents)),
        currency: resolvedCurrency,
        status: 'pending_payment',
        paymentMethod,
        paymentStatus: 'unpaid',
        whatsappDispatched: false,
        timeline: [
          {
            status: 'pending_payment',
            label: 'Pendiente de pago',
            timestamp: nowIso,
            note: 'Pedido registrado desde el catálogo',
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      if (adminFull) {
        const now = new Date();
        await adminFull.db
          .collection('orders')
          .doc(orderId)
          .set({
            ...fsOrderPayload,
            createdAt: now,
            updatedAt: now,
          });
        await syncOrderToCustomerDocsAdmin(adminFull, orderObj).catch(() => {});
      } else {
        const trackHash = computeOrderTrackingHash(orderId, `tok_${orderId}`);
        const codeHash = computeClientCodeOrdersHash(clientCode);
        const existingCodeOrders = await firestoreRestGetDoc(`clientCodeOrders/${codeHash}`);
        const orderSummary = toOrderSummaryForPortal(orderObj);
        const prevCodeOrders = Array.isArray(existingCodeOrders?.orders)
          ? existingCodeOrders.orders
          : [];
        const nextCodeOrders = [
          orderSummary,
          ...prevCodeOrders.filter((o) => o && String(o.id) !== orderId),
        ].slice(0, 50);

        const batchWrites = [
          {
            path: `orders/${orderId}`,
            data: fsOrderPayload,
            serverTimeFields: ['createdAt', 'updatedAt'],
          },
          {
            path: `orderTracking/${trackHash}`,
            data: buildOrderTrackingPayload(orderObj, trackHash),
            serverTimeFields: ['createdAt', 'updatedAt'],
          },
          existingCodeOrders
            ? {
                path: `clientCodeOrders/${codeHash}`,
                data: {
                  orders: nextCodeOrders,
                  ...(!existingCodeOrders.managerId && managerId ? { managerId } : {}),
                },
                updateMaskFields: [
                  ...(!existingCodeOrders.managerId && managerId ? ['managerId'] : []),
                  'orders',
                ],
                serverTimeFields: ['updatedAt'],
              }
            : {
                path: `clientCodeOrders/${codeHash}`,
                data: {
                  id: codeHash,
                  clientCode,
                  ...(managerId ? { managerId } : {}),
                  orders: nextCodeOrders,
                },
                serverTimeFields: ['updatedAt'],
              },
        ];

        const commitRes = await firestoreRestCommit(batchWrites);
        if (!commitRes.ok) {
          // Retry orders + orderTracking atomically if clientCodeOrders collided concurrently
          const trackingRetry = await firestoreRestCommit([batchWrites[0], batchWrites[1]]);
          if (!trackingRetry.ok) {
            const fallbackCommit = await firestoreRestCommit([batchWrites[0]]);
            if (!fallbackCommit.ok) {
              return sendJson(res, 502, {
                error: `No se pudo registrar el pedido en Firestore (${fallbackCommit.error || trackingRetry.error || commitRes.error || 'error al guardar'}).`,
              });
            }
          }
        }

        // Also deliver encrypted envelope to Zero-Config Gerente/Personal & Super Admin Option B inboxes
        if (pubMgr?.inboxId && pubMgr?.inboxPublicKey) {
          await appendEncryptedEnvelopeToInbox(pubMgr.inboxId, pubMgr.inboxPublicKey, orderObj);
        }
        if (
          storeCfg?.adminInboxId &&
          storeCfg?.adminInboxPublicKey &&
          storeCfg.adminInboxId !== pubMgr?.inboxId
        ) {
          await appendEncryptedEnvelopeToInbox(
            storeCfg.adminInboxId,
            storeCfg.adminInboxPublicKey,
            orderObj
          );
        }
      }

      const targetCompany =
        pubMgr?.companyName || fullMgr?.companyName || storeCfg?.storeName || 'Venta Libre Catalogo';
      const targetWa = String(
        pubMgr?.whatsappNumber || fullMgr?.whatsappNumber || storeCfg?.whatsappNumber || '+595975635770'
      ).replace(/[^\d]/g, '');
      const waLines = [
        `Hola *${targetCompany}*, confirmo mi pedido *${orderCode}*:`,
        `• Cliente: ${customerName} (${clientCode})`,
        ruc ? `• RUC / Doc: ${ruc}` : '',
        `• Teléfono: ${customerPhone}`,
        `• Dirección: ${shippingAddress}`,
        locationUrl ? `• Ubicación Google Maps: ${locationUrl}` : '',
        '',
        '*Productos seleccionados:*',
        ...orderItems.map(
          (it) =>
            `- ${it.quantity}× ${it.name} — ${formatMoneySimple(it.lineTotalCents, resolvedCurrency)}`
        ),
        '',
        `*Total: ${formatMoneySimple(orderObj.totalCents, resolvedCurrency)}*`,
        notes ? `Nota: ${notes}` : '',
      ].filter(Boolean);
      const whatsappOrderUrl = `https://wa.me/${targetWa}?text=${encodeURIComponent(
        waLines.join('\n')
      )}`;
      const accessToken = `tok_${orderId}`;

      return sendJson(res, 200, {
        ok: true,
        order: orderObj,
        accessToken,
        trackingUrl: `/?pedido=${encodeURIComponent(orderId)}&token=${encodeURIComponent(accessToken)}`,
        whatsappOrderUrl,
        persistedToFirestore: true,
      });
    }

    // 3a. Public Live Order Tracking Lookup (with tracking token)
    if (req.method === 'GET' && action === 'track') {
      const orderId = sanitizeId(urlObj.searchParams.get('id'));
      const token = String(urlObj.searchParams.get('token') || '').trim();
      if (!orderId || orderId === 'id_item' || !token) {
        return sendJson(res, 400, {
          error: 'Se requiere el identificador del pedido y su token de seguimiento.',
        });
      }
      const expectedTok = `tok_${orderId}`;
      const trackHash = computeOrderTrackingHash(orderId, token);

      if (adminFull) {
        const [orderSnap, trackSnap] = await Promise.all([
          adminFull.db.collection('orders').doc(orderId).get().catch(() => null),
          adminFull.db.collection('orderTracking').doc(trackHash).get().catch(() => null),
        ]);
        if (orderSnap?.exists) {
          const d = orderSnap.data();
          const storedTok = d?.accessToken ? String(d.accessToken) : expectedTok;
          if (token !== expectedTok && token !== storedTok) {
            return sendJson(res, 403, { error: 'Token de seguimiento inválido.' });
          }
          const [prodSnap, mgrSnap] = await Promise.all([
            adminFull.db.collection('products').get().catch(() => null),
            d?.managerId
              ? adminFull.db.collection('publicManagers').doc(sanitizeId(d.managerId)).get().catch(() => null)
              : Promise.resolve(null),
          ]);
          const productLookup = new Map();
          if (prodSnap) {
            for (const pDoc of prodSnap.docs) {
              const p = pDoc.data();
              if (p) productLookup.set(String(p.id || pDoc.id), p);
            }
          }
          const managerLookup = new Map();
          if (mgrSnap?.exists && d?.managerId) {
            managerLookup.set(String(d.managerId), mgrSnap.data());
          }
          const mapped = mapDocToOrder(d, productLookup, String(d?.currency || 'USD'), managerLookup);
          const trackData = trackSnap?.exists ? trackSnap.data() : null;
          if (trackData && Array.isArray(trackData.timeline) && trackData.timeline.length > 0) {
            mapped.timeline = trackData.timeline;
          }
          if (trackData && Array.isArray(trackData.items) && trackData.items.length > 0) {
            mapped.items = trackData.items;
          }
          return sendJson(res, 200, { ok: true, order: mapped, source: 'firestore_admin' });
        }
        if (trackSnap?.exists) {
          const t = trackSnap.data();
          return sendJson(res, 200, {
            ok: true,
            order: {
              ...t,
              id: String(t.orderId || orderId),
              createdAt: toIsoString(t.createdAt),
              updatedAt: toIsoString(t.updatedAt),
            },
            source: 'firestore_admin_tracking',
          });
        }
        return sendJson(res, 404, { error: 'Pedido no encontrado.' });
      }

      if (token !== expectedTok) {
        // Only hash matching exact tracking token can resolve
        const tDoc = await firestoreRestGetDoc(`orderTracking/${trackHash}`);
        if (!tDoc) {
          return sendJson(res, 403, { error: 'Token de seguimiento inválido.' });
        }
        return sendJson(res, 200, {
          ok: true,
          order: {
            ...tDoc,
            id: String(tDoc.orderId || orderId),
            customerPhone: '',
            shippingAddress: 'A coordinar por WhatsApp',
            whatsappDispatched: false,
            createdAt: toIsoString(tDoc.createdAt),
            updatedAt: toIsoString(tDoc.updatedAt),
          },
          source: 'firestore_tracking',
        });
      }

      const trackDoc = await firestoreRestGetDoc(`orderTracking/${trackHash}`);
      if (!trackDoc) {
        return sendJson(res, 404, { error: 'Pedido no encontrado.' });
      }
      return sendJson(res, 200, {
        ok: true,
        order: {
          ...trackDoc,
          id: String(trackDoc.orderId || orderId),
          customerPhone: '',
          shippingAddress: 'A coordinar por WhatsApp',
          whatsappDispatched: false,
          createdAt: toIsoString(trackDoc.createdAt),
          updatedAt: toIsoString(trackDoc.updatedAt),
        },
        source: 'firestore_tracking',
      });
    }

    // 3b. Authenticated Staff Orders Feed (Admin / Gerente / Personal)
    if (req.method === 'GET') {
      const caller = await verifyAnySessionCaller(req.headers?.authorization);
      if (!caller) {
        return sendJson(res, 401, { error: 'Sesión requerida.' });
      }
      if (caller.role !== 'super_admin' && caller.role !== 'manager' && caller.role !== 'personal') {
        return sendJson(res, 403, { error: 'Acceso restringido a personal autorizado.' });
      }

      if (adminFull) {
        const [cfgSnap, prodSnap, mgrSnap, ordersSnap] = await Promise.all([
          adminFull.db.collection('storeConfig').doc('main').get().catch(() => null),
          adminFull.db.collection('products').get().catch(() => null),
          adminFull.db.collection('managers').get().catch(() => null),
          caller.role === 'super_admin'
            ? adminFull.db.collection('orders').get()
            : caller.managerId
              ? adminFull.db.collection('orders').where('managerId', '==', String(caller.managerId)).get()
              : adminFull.db.collection('orders').where('managerUid', '==', String(caller.uid || '')).get(),
        ]);
        const fallbackCurrency = String(cfgSnap?.data()?.currency || 'USD');
        const productLookup = new Map();
        if (prodSnap) {
          for (const d of prodSnap.docs) {
            const p = d.data();
            if (p) productLookup.set(String(p.id || d.id), p);
          }
        }
        const managerLookup = new Map();
        if (mgrSnap) {
          for (const d of mgrSnap.docs) {
            const m = d.data();
            if (m) managerLookup.set(String(m.id || d.id), m);
          }
        }
        const orders = ordersSnap.docs
          .map((d) => mapDocToOrder(d.data(), productLookup, fallbackCurrency, managerLookup))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(res, 200, { ok: true, orders, source: 'firestore_admin' });
      }

      if (caller.kind === 'firebase' && caller.rawToken) {
        const [cfgDoc, prodDocs, mgrDoc] = await Promise.all([
          firestoreRestGetDoc('storeConfig/main'),
          firestoreRestRunQuery(
            'products',
            caller.role === 'super_admin' ? [] : [{ field: 'active', op: 'EQUAL', value: true }],
            caller.rawToken,
            200
          ),
          caller.managerId
            ? firestoreRestGetDoc(`publicManagers/${sanitizeId(caller.managerId)}`)
            : Promise.resolve(null),
        ]);
        const fallbackCurrency = String(cfgDoc?.currency || 'USD');
        const productLookup = new Map(prodDocs.map((p) => [String(p.id), p]));
        const managerLookup = new Map();
        if (mgrDoc && caller.managerId) {
          managerLookup.set(sanitizeId(caller.managerId), mgrDoc);
        }

        const filterUid =
          caller.role === 'super_admin'
            ? null
            : caller.role === 'personal'
              ? mgrDoc?.managerUid || caller.uid
              : caller.uid;
        const cleanMgrId = caller.managerId ? sanitizeId(caller.managerId) : '';
        let orderDocs = [];
        if (caller.role === 'super_admin') {
          orderDocs = await firestoreRestRunQuery('orders', [], caller.rawToken, 250);
        } else {
          const [byUidDocs, byMgrDocs] = await Promise.all([
            filterUid
              ? firestoreRestRunQuery(
                  'orders',
                  [{ field: 'managerUid', op: 'EQUAL', value: String(filterUid) }],
                  caller.rawToken,
                  250
                ).catch(() => [])
              : Promise.resolve([]),
            cleanMgrId
              ? firestoreRestRunQuery(
                  'orders',
                  [{ field: 'managerId', op: 'EQUAL', value: cleanMgrId }],
                  caller.rawToken,
                  250
                ).catch(() => [])
              : Promise.resolve([]),
          ]);
          const byId = new Map();
          for (const d of [...byUidDocs, ...byMgrDocs]) {
            if (d?.id) byId.set(String(d.id), d);
          }
          orderDocs = Array.from(byId.values());
        }
        const orders = orderDocs
          .map((d) => mapDocToOrder(d, productLookup, fallbackCurrency, managerLookup))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(res, 200, { ok: true, orders, source: 'firestore_rest' });
      }

      if (caller.kind === 'session_token') {
        const staffCredHash = resolveSessionCredHash(caller);
        const isStaffInboxRole =
          caller.role === 'super_admin' ||
          ((caller.role === 'manager' || caller.role === 'personal') && Boolean(caller.managerId));
        if (isStaffInboxRole && staffCredHash) {
          const keyDoc = await firestoreRestGetDoc(`managerOrderKeys/${staffCredHash}`);
          if (!keyDoc || !keyDoc.inboxId || !keyDoc.encryptedPrivateKey) {
            return sendJson(res, 200, {
              ok: true,
              orders: [],
              inboxConfigured: false,
              source: 'encrypted_inbox_unconfigured',
            });
          }
          let privateKeyPem = '';
          try {
            privateKeyPem = unwrapPrivateKeyForCredHash(keyDoc.encryptedPrivateKey, staffCredHash);
          } catch {
            return sendJson(res, 200, { ok: true, orders: [], inboxConfigured: false });
          }

          const inboxDoc = await firestoreRestGetDoc(`orderInboxes/${keyDoc.inboxId}`);
          const envelopes = Array.isArray(inboxDoc?.items) ? inboxDoc.items : [];
          const overrides =
            keyDoc.statusOverrides && typeof keyDoc.statusOverrides === 'object'
              ? keyDoc.statusOverrides
              : {};

          const orders = [];
          const seenIds = new Set();
          for (const env of envelopes) {
            const decrypted = decryptOrderEnvelope(env, privateKeyPem);
            if (!decrypted || !decrypted.id || seenIds.has(decrypted.id)) continue;
            seenIds.add(decrypted.id);
            orders.push(applyOverrideToOrder(decrypted, overrides[decrypted.id]));
          }
          orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

          // Self-healing backfill: propagate any paid / updated overrides into customer-readable docs
          const backfillCandidates = orders
            .filter((o) => Boolean(overrides[o.id]) || o.paymentStatus === 'paid' || Boolean(o.ticketNumber))
            .slice(0, 10);
          if (backfillCandidates.length > 0) {
            try {
              const staleOrders = [];
              await Promise.all(
                backfillCandidates.map(async (ord) => {
                  const trackHash = computeOrderTrackingHash(ord.id, `tok_${ord.id}`);
                  const existingTrack = await firestoreRestGetDoc(`orderTracking/${trackHash}`);
                  const trackTime = existingTrack?.updatedAt ? toIsoString(existingTrack.updatedAt) : '';
                  const needsSync =
                    !existingTrack ||
                    existingTrack.status !== ord.status ||
                    existingTrack.paymentStatus !== ord.paymentStatus ||
                    String(existingTrack.ticketNumber || '') !== String(ord.ticketNumber || '') ||
                    (ord.updatedAt && trackTime && trackTime < ord.updatedAt);
                  if (needsSync) {
                    staleOrders.push(ord);
                  }
                })
              );
              for (const staleOrd of staleOrders.slice(0, 6)) {
                const patchFields = {
                  status: staleOrd.status,
                  paymentStatus: staleOrd.paymentStatus,
                  paymentMethod: staleOrd.paymentMethod,
                  totalCents: Math.max(0, Math.round(Number(staleOrd.totalCents || 0))),
                  ...(staleOrd.ticketNumber ? { ticketNumber: String(staleOrd.ticketNumber).slice(0, 32) } : {}),
                  ...(typeof staleOrd.discountCents === 'number'
                    ? { discountCents: Math.max(0, Math.round(staleOrd.discountCents)) }
                    : {}),
                  ...(typeof staleOrd.cashReceivedCents === 'number'
                    ? { cashReceivedCents: Math.max(0, Math.round(staleOrd.cashReceivedCents)) }
                    : {}),
                  ...(typeof staleOrd.changeCents === 'number'
                    ? { changeCents: Math.max(0, Math.round(staleOrd.changeCents)) }
                    : {}),
                };
                await syncPinStaffOrderToCustomerDocs({
                  caller: { ...caller, credHash: staffCredHash },
                  order: staleOrd,
                  orderPatchFields: patchFields,
                  directoryCredHash: keyDoc.directoryCredHash,
                }).catch(() => {});
              }
            } catch {
              // Non-fatal self-heal
            }
          }

          return sendJson(res, 200, {
            ok: true,
            orders,
            inboxConfigured: true,
            source: caller.role === 'super_admin' ? 'encrypted_inbox_admin' : 'encrypted_inbox',
          });
        }
      }

      return sendJson(res, 200, { ok: true, orders: [], source: 'client_sdk_fallback' });
    }

    // 4. Authenticated Order Status / POS Caja Checkout Update
    if (req.method === 'PATCH') {
      const caller = await verifyAnySessionCaller(req.headers?.authorization);
      if (!caller) {
        return sendJson(res, 401, { error: 'Sesión requerida.' });
      }
      if (caller.role !== 'super_admin' && caller.role !== 'manager' && caller.role !== 'personal') {
        return sendJson(res, 403, { error: 'Acceso restringido a personal autorizado.' });
      }

      const body = await readJsonBody(req);
      const orderId = sanitizeId(body.id || urlObj.searchParams.get('id'));
      if (!orderId || orderId === 'id_item') {
        return sendJson(res, 400, { error: 'Falta el id del pedido.' });
      }

      const mode = body.action === 'pos-checkout' ? 'pos-checkout' : 'status';
      const nowIso = new Date().toISOString();

      if (adminFull) {
        const orderRef = adminFull.db.collection('orders').doc(orderId);
        const snap = await orderRef.get();
        if (!snap.exists) {
          return sendJson(res, 404, { error: 'Pedido no encontrado.' });
        }
        const existing = snap.data() || {};
        if (
          caller.role !== 'super_admin' &&
          caller.managerId &&
          existing.managerId &&
          existing.managerId !== caller.managerId
        ) {
          return sendJson(res, 403, { error: 'No tienes permiso sobre pedidos de otra sucursal.' });
        }

        const updates =
          mode === 'pos-checkout'
            ? {
                ...(body.customerName ? { customerName: String(body.customerName).trim().slice(0, 120) } : {}),
                ...(body.customerPhone ? { customerPhone: String(body.customerPhone).trim().slice(0, 24) } : {}),
                ...(body.ruc ? { ruc: String(body.ruc).trim().slice(0, 32) } : {}),
                ...(body.shippingAddress ? { shippingAddress: String(body.shippingAddress).trim().slice(0, 300) } : {}),
                ...(VALID_PAYMENT_METHODS.has(String(body.paymentMethod))
                  ? { paymentMethod: String(body.paymentMethod) }
                  : {}),
                paymentStatus: 'paid',
                status:
                  existing.status === 'delivered' || existing.status === 'shipped'
                    ? existing.status
                    : 'paid',
                ...(body.ticketNumber ? { ticketNumber: String(body.ticketNumber).slice(0, 32) } : {}),
                ...(typeof body.totalCents === 'number'
                  ? { totalCents: Math.max(0, Math.round(body.totalCents)) }
                  : {}),
                ...(typeof body.discountCents === 'number'
                  ? { discountCents: Math.max(0, Math.round(body.discountCents)) }
                  : {}),
                ...(typeof body.cashReceivedCents === 'number'
                  ? { cashReceivedCents: Math.max(0, Math.round(body.cashReceivedCents)) }
                  : {}),
                ...(typeof body.changeCents === 'number'
                  ? { changeCents: Math.max(0, Math.round(body.changeCents)) }
                  : {}),
                updatedAt: new Date(),
              }
            : {
                status: VALID_STATUSES.has(String(body.status))
                  ? String(body.status)
                  : String(existing.status || 'pending_payment'),
                paymentStatus:
                  body.status === 'paid' && existing.paymentStatus === 'unpaid'
                    ? 'paid'
                    : existing.paymentStatus || 'unpaid',
                updatedAt: new Date(),
              };

        await orderRef.set(updates, { merge: true });

        try {
          const [prodSnap, mgrSnap] = await Promise.all([
            adminFull.db.collection('products').get().catch(() => null),
            existing.managerId
              ? adminFull.db.collection('publicManagers').doc(sanitizeId(existing.managerId)).get().catch(() => null)
              : Promise.resolve(null),
          ]);
          const productLookup = new Map();
          if (prodSnap) {
            for (const pDoc of prodSnap.docs) {
              const p = pDoc.data();
              if (p) productLookup.set(String(p.id || pDoc.id), p);
            }
          }
          const managerLookup = new Map();
          if (mgrSnap?.exists && existing.managerId) {
            managerLookup.set(String(existing.managerId), mgrSnap.data());
          }
          const mergedDoc = { ...existing, ...updates, updatedAt: nowIso };
          const mappedOrder = mapDocToOrder(
            mergedDoc,
            productLookup,
            String(mergedDoc.currency || 'USD'),
            managerLookup
          );
          if (Array.isArray(body.saleTicket?.items) && body.saleTicket.items.length > 0) {
            mappedOrder.items = body.saleTicket.items;
          }
          await syncOrderToCustomerDocsAdmin(adminFull, mappedOrder);
        } catch {
          // Non-fatal customer sync
        }

        return sendJson(res, 200, {
          ok: true,
          id: orderId,
          status: updates.status,
          paymentStatus: updates.paymentStatus,
          ...(updates.ticketNumber ? { ticketNumber: updates.ticketNumber } : {}),
          updatedAt: nowIso,
        });
      }

      // Zero-config Option B Admin / PIN Gerente / Personal override persistence + customer-facing docs sync
      const staffCredHash = caller.kind === 'session_token' ? resolveSessionCredHash(caller) : '';
      if (
        caller.kind === 'session_token' &&
        staffCredHash &&
        (caller.role === 'super_admin' ||
          ((caller.role === 'manager' || caller.role === 'personal') && Boolean(caller.managerId)))
      ) {
        const keyDoc = await firestoreRestGetDoc(`managerOrderKeys/${staffCredHash}`);
        if (!keyDoc) {
          return sendJson(res, 404, { error: 'Buzón de pedidos no inicializado todavía.' });
        }
        const prevOverrides =
          keyDoc.statusOverrides && typeof keyDoc.statusOverrides === 'object'
            ? keyDoc.statusOverrides
            : {};
        const prevOrderOverride = prevOverrides[orderId] || {};
        const nextStatus =
          mode === 'pos-checkout'
            ? body.status === 'delivered' || body.status === 'shipped'
              ? body.status
              : 'paid'
            : VALID_STATUSES.has(String(body.status))
              ? String(body.status)
              : String(prevOrderOverride.status || 'pending_payment');
        const nextPaymentStatus =
          mode === 'pos-checkout' || nextStatus === 'paid'
            ? 'paid'
            : prevOrderOverride.paymentStatus || 'unpaid';

        const nextOverride = {
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
          ...(mode === 'pos-checkout' && body.customerName
            ? { customerName: String(body.customerName).trim().slice(0, 120) }
            : {}),
          ...(mode === 'pos-checkout' && body.customerPhone
            ? { customerPhone: String(body.customerPhone).trim().slice(0, 24) }
            : {}),
          ...(mode === 'pos-checkout' && body.ruc
            ? { ruc: String(body.ruc).trim().slice(0, 32) }
            : {}),
          ...(mode === 'pos-checkout' && body.shippingAddress
            ? { shippingAddress: String(body.shippingAddress).trim().slice(0, 300) }
            : {}),
          ...(mode === 'pos-checkout' && VALID_PAYMENT_METHODS.has(String(body.paymentMethod))
            ? { paymentMethod: String(body.paymentMethod) }
            : {}),
          ...(mode === 'pos-checkout' && typeof body.totalCents === 'number'
            ? { totalCents: Math.max(0, Math.round(body.totalCents)) }
            : {}),
          ...(body.note ? { note: String(body.note).slice(0, 240) } : {}),
          ...(body.ticketNumber ? { ticketNumber: String(body.ticketNumber).slice(0, 32) } : {}),
          ...(typeof body.discountCents === 'number'
            ? { discountCents: Math.max(0, Math.round(body.discountCents)) }
            : {}),
          ...(typeof body.cashReceivedCents === 'number'
            ? { cashReceivedCents: Math.max(0, Math.round(body.cashReceivedCents)) }
            : {}),
          ...(typeof body.changeCents === 'number'
            ? { changeCents: Math.max(0, Math.round(body.changeCents)) }
            : {}),
          ...(body.saleTicket ? { saleTicket: body.saleTicket } : {}),
          updatedAt: nowIso,
        };

        const mergedOverrides = capStatusOverrides({
          ...prevOverrides,
          [orderId]: nextOverride,
        });

        const commitRes = await firestoreRestCommit([
          {
            path: `managerOrderKeys/${staffCredHash}`,
            data: { statusOverrides: mergedOverrides },
            updateMaskFields: ['statusOverrides'],
            serverTimeFields: ['updatedAt'],
          },
        ]);
        if (!commitRes.ok) {
          return sendJson(res, 500, {
            error: `No se pudo actualizar el estado del pedido (${commitRes.error || 'error'}).`,
          });
        }

        // Reconstruct updated order from encrypted inbox (plus pubMgr fallback) and sync to customer-facing Firestore collections
        try {
          let baseOrder = null;
          if (keyDoc.inboxId && keyDoc.encryptedPrivateKey) {
            const privateKeyPem = unwrapPrivateKeyForCredHash(keyDoc.encryptedPrivateKey, staffCredHash);
            const inboxDoc = await firestoreRestGetDoc(`orderInboxes/${keyDoc.inboxId}`);
            const envelopes = Array.isArray(inboxDoc?.items) ? inboxDoc.items : [];
            const matchedEnv = envelopes.find((e) => e && String(e.id) === orderId);
            if (matchedEnv) {
              baseOrder = decryptOrderEnvelope(matchedEnv, privateKeyPem);
            }
          }
          if (!baseOrder) {
            const fallbackMgrId =
              caller.role === 'super_admin'
                ? body.managerId
                  ? sanitizeId(body.managerId)
                  : undefined
                : caller.managerId;
            baseOrder = {
              id: orderId,
              orderCode: String(body.orderCode || orderId).slice(0, 32),
              clientCode: normalizeClientCodeClean(body.clientCode) || undefined,
              customerName: String(body.customerName || 'Cliente').trim().slice(0, 120),
              customerPhone: String(body.customerPhone || '').trim().slice(0, 24),
              ruc: body.ruc ? String(body.ruc).trim().slice(0, 32) : undefined,
              shippingAddress: String(body.shippingAddress || 'A coordinar por WhatsApp').slice(0, 300),
              items: Array.isArray(body.saleTicket?.items) ? body.saleTicket.items : [],
              totalCents: typeof body.totalCents === 'number' ? Math.max(0, Math.round(body.totalCents)) : 0,
              currency: VALID_CURRENCIES.has(String(body.currency)) ? String(body.currency) : 'USD',
              status: nextStatus,
              paymentMethod: VALID_PAYMENT_METHODS.has(String(body.paymentMethod))
                ? String(body.paymentMethod)
                : 'whatsapp_transfer',
              paymentStatus: nextPaymentStatus,
              ...(fallbackMgrId ? { managerId: fallbackMgrId } : {}),
              timeline: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            };
          }
          if (!baseOrder.clientCode && body.clientCode) {
            const cleanBodyCode = normalizeClientCodeClean(body.clientCode);
            if (cleanBodyCode) baseOrder.clientCode = cleanBodyCode;
          }
          const updatedOrder = applyOverrideToOrder(baseOrder, nextOverride);
          const lookupMgrId = updatedOrder.managerId || (caller.role !== 'super_admin' ? caller.managerId : '');
          if (lookupMgrId && (!updatedOrder.managerCompany || !updatedOrder.managerWhatsapp)) {
            const pubMgr = await firestoreRestGetDoc(`publicManagers/${sanitizeId(lookupMgrId)}`);
            if (pubMgr) {
              updatedOrder.managerCompany = updatedOrder.managerCompany || pubMgr.companyName;
              updatedOrder.managerWhatsapp = updatedOrder.managerWhatsapp || pubMgr.whatsappNumber;
            }
          }

          const cleanPhone = String(updatedOrder.customerPhone || '').trim();
          const cleanRuc = String(updatedOrder.ruc || '').trim();
          const cleanAddr = String(updatedOrder.shippingAddress || '').trim();
          const cleanCustName = String(updatedOrder.customerName || '').trim();
          const orderPatchFields = {
            status: nextStatus,
            paymentStatus: nextPaymentStatus,
            ...(mode === 'pos-checkout' && cleanCustName.length >= 2
              ? { customerName: cleanCustName.slice(0, 120) }
              : {}),
            ...(mode === 'pos-checkout' && cleanPhone.length >= 7
              ? { customerPhone: cleanPhone.slice(0, 24) }
              : {}),
            ...(mode === 'pos-checkout' && cleanRuc.length >= 4
              ? { ruc: cleanRuc.slice(0, 32) }
              : {}),
            ...(mode === 'pos-checkout' && cleanAddr.length >= 4
              ? { shippingAddress: cleanAddr.slice(0, 300) }
              : {}),
            ...(mode === 'pos-checkout' && VALID_PAYMENT_METHODS.has(String(updatedOrder.paymentMethod))
              ? { paymentMethod: String(updatedOrder.paymentMethod) }
              : {}),
            ...(mode === 'pos-checkout' && typeof updatedOrder.totalCents === 'number'
              ? { totalCents: Math.max(0, Math.round(updatedOrder.totalCents)) }
              : {}),
            ...(nextOverride.ticketNumber
              ? { ticketNumber: String(nextOverride.ticketNumber).slice(0, 32) }
              : {}),
            ...(typeof nextOverride.discountCents === 'number'
              ? { discountCents: Math.max(0, Math.round(nextOverride.discountCents)) }
              : {}),
            ...(typeof nextOverride.cashReceivedCents === 'number'
              ? { cashReceivedCents: Math.max(0, Math.round(nextOverride.cashReceivedCents)) }
              : {}),
            ...(typeof nextOverride.changeCents === 'number'
              ? { changeCents: Math.max(0, Math.round(nextOverride.changeCents)) }
              : {}),
          };

          await syncPinStaffOrderToCustomerDocs({
            caller: { ...caller, credHash: staffCredHash },
            order: updatedOrder,
            orderPatchFields,
            directoryCredHash: keyDoc.directoryCredHash,
          });
        } catch {
          // Non-fatal customer sync
        }

        return sendJson(res, 200, {
          ok: true,
          id: orderId,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
          ...(nextOverride.ticketNumber ? { ticketNumber: nextOverride.ticketNumber } : {}),
          updatedAt: nowIso,
        });
      }

      if (caller.kind === 'firebase' && caller.rawToken) {
        const existing = await firestoreRestGetDoc(`orders/${orderId}`, caller.rawToken);
        if (!existing) {
          return sendJson(res, 404, { error: 'Pedido no encontrado en Firestore.' });
        }
        const nextStatus =
          mode === 'pos-checkout'
            ? existing.status === 'delivered' || existing.status === 'shipped'
              ? existing.status
              : 'paid'
            : VALID_STATUSES.has(String(body.status))
              ? String(body.status)
              : String(existing.status || 'pending_payment');
        const nextPaymentStatus =
          mode === 'pos-checkout' || (nextStatus === 'paid' && existing.paymentStatus === 'unpaid')
            ? 'paid'
            : existing.paymentStatus || 'unpaid';
        const patchFields =
          mode === 'pos-checkout'
            ? {
                ...(body.customerName
                  ? { customerName: String(body.customerName).trim().slice(0, 120) }
                  : {}),
                ...(body.customerPhone
                  ? { customerPhone: String(body.customerPhone).trim().slice(0, 24) }
                  : {}),
                ...(body.ruc ? { ruc: String(body.ruc).trim().slice(0, 32) } : {}),
                ...(body.shippingAddress
                  ? { shippingAddress: String(body.shippingAddress).trim().slice(0, 300) }
                  : {}),
                ...(VALID_PAYMENT_METHODS.has(String(body.paymentMethod))
                  ? { paymentMethod: String(body.paymentMethod) }
                  : {}),
                paymentStatus: nextPaymentStatus,
                status: nextStatus,
                ...(body.ticketNumber
                  ? { ticketNumber: String(body.ticketNumber).slice(0, 32) }
                  : {}),
                ...(typeof body.totalCents === 'number'
                  ? { totalCents: Math.max(0, Math.round(body.totalCents)) }
                  : {}),
                ...(typeof body.discountCents === 'number'
                  ? { discountCents: Math.max(0, Math.round(body.discountCents)) }
                  : {}),
                ...(typeof body.cashReceivedCents === 'number'
                  ? { cashReceivedCents: Math.max(0, Math.round(body.cashReceivedCents)) }
                  : {}),
                ...(typeof body.changeCents === 'number'
                  ? { changeCents: Math.max(0, Math.round(body.changeCents)) }
                  : {}),
              }
            : {
                status: nextStatus,
                paymentStatus: nextPaymentStatus,
              };

        const commitRes = await firestoreRestCommit(
          [
            {
              path: `orders/${orderId}`,
              data: patchFields,
              updateMaskFields: Object.keys(patchFields),
              serverTimeFields: ['updatedAt'],
            },
          ],
          caller.rawToken
        );
        if (!commitRes.ok) {
          return sendJson(res, 403, {
            error: `Firestore rechazó la actualización del pedido (${commitRes.error || 'permiso'}).`,
          });
        }

        // Best-effort sync to clientCodeOrders and orderTracking with caller's Firebase ID token
        try {
          const [prodDocs, pubMgr] = await Promise.all([
            firestoreRestRunQuery('products', [{ field: 'active', op: 'EQUAL', value: true }], caller.rawToken, 200),
            existing.managerId
              ? firestoreRestGetDoc(`publicManagers/${sanitizeId(existing.managerId)}`)
              : Promise.resolve(null),
          ]);
          const productLookup = new Map(prodDocs.map((p) => [String(p.id), p]));
          const managerLookup = new Map();
          if (pubMgr && existing.managerId) {
            managerLookup.set(String(existing.managerId), pubMgr);
          }
          const mergedDoc = { ...existing, ...patchFields, updatedAt: nowIso };
          const mapped = mapDocToOrder(
            mergedDoc,
            productLookup,
            String(mergedDoc.currency || 'USD'),
            managerLookup
          );
          if (Array.isArray(body.saleTicket?.items) && body.saleTicket.items.length > 0) {
            mapped.items = body.saleTicket.items;
          }
          const trackHash = computeOrderTrackingHash(orderId, `tok_${orderId}`);
          const [existingTrack, existingCodeOrders] = await Promise.all([
            firestoreRestGetDoc(`orderTracking/${trackHash}`),
            normalizeClientCodeClean(mapped.clientCode)
              ? firestoreRestGetDoc(
                  `clientCodeOrders/${computeClientCodeOrdersHash(mapped.clientCode)}`
                )
              : Promise.resolve(null),
          ]);
          const extraWrites = [];
          const trackData = buildOrderTrackingPayload(mapped, trackHash);
          if (existingTrack) {
            const { id: _id, orderId: _oid, currency: _cur, ...updatableTrack } = trackData;
            extraWrites.push({
              path: `orderTracking/${trackHash}`,
              data: updatableTrack,
              updateMaskFields: Object.keys(updatableTrack),
              serverTimeFields: ['updatedAt'],
            });
          } else {
            extraWrites.push({
              path: `orderTracking/${trackHash}`,
              data: trackData,
              serverTimeFields: ['createdAt', 'updatedAt'],
            });
          }
          const cleanCode = normalizeClientCodeClean(mapped.clientCode);
          if (cleanCode) {
            const cHash = computeClientCodeOrdersHash(cleanCode);
            const prevOrders = Array.isArray(existingCodeOrders?.orders)
              ? existingCodeOrders.orders
              : [];
            const nextOrders = mergeOrderSummaryList(prevOrders, toOrderSummaryForPortal(mapped));
            if (existingCodeOrders) {
              extraWrites.push({
                path: `clientCodeOrders/${cHash}`,
                data: { orders: nextOrders },
                updateMaskFields: ['orders'],
                serverTimeFields: ['updatedAt'],
              });
            } else {
              extraWrites.push({
                path: `clientCodeOrders/${cHash}`,
                data: {
                  id: cHash,
                  clientCode: cleanCode,
                  ...(mapped.managerId ? { managerId: sanitizeId(mapped.managerId) } : {}),
                  orders: nextOrders,
                },
                serverTimeFields: ['updatedAt'],
              });
            }
          }
          if (extraWrites.length > 0) {
            await firestoreRestCommit(extraWrites, caller.rawToken).catch(() => {});
          }
        } catch {
          // Non-fatal
        }

        return sendJson(res, 200, {
          ok: true,
          id: orderId,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
          ...(patchFields.ticketNumber ? { ticketNumber: patchFields.ticketNumber } : {}),
          updatedAt: nowIso,
        });
      }

      return sendJson(res, 403, { error: 'Sesión no autorizada para actualizar pedidos.' });
    }

    return sendJson(res, 405, { error: 'Método no permitido' });
  } catch (err) {
    return sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Error interno en gestión de pedidos.',
    });
  }
}
