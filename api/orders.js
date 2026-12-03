import crypto from 'node:crypto';
import {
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
        if (!pKey || pKey.inboxId !== inboxId) {
          missingPersonalKeys.push(p);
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
            statusOverrides: {},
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
      } else {
        const commitRes = await firestoreRestCommit([
          {
            path: `orders/${orderId}`,
            data: fsOrderPayload,
            serverTimeFields: ['createdAt', 'updatedAt'],
          },
        ]);
        if (!commitRes.ok) {
          return sendJson(res, 502, {
            error: `No se pudo registrar el pedido en Firestore (${commitRes.error || 'error al guardar'}).`,
          });
        }

        // Also deliver encrypted envelope to Zero-Config Gerente & Personal inbox if configured
        if (pubMgr?.inboxId && pubMgr?.inboxPublicKey) {
          const envelope = encryptOrderEnvelope(orderObj, pubMgr.inboxPublicKey);
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const inboxDoc = await firestoreRestGetDoc(`orderInboxes/${pubMgr.inboxId}`);
            if (!inboxDoc) break;
            const prevItems = Array.isArray(inboxDoc.items) ? inboxDoc.items : [];
            const nextItems = [...prevItems.slice(-99), envelope];
            const inboxCommit = await firestoreRestCommit([
              {
                path: `orderInboxes/${pubMgr.inboxId}`,
                data: { items: nextItems },
                updateMaskFields: ['items'],
                serverTimeFields: ['updatedAt'],
              },
            ]);
            if (inboxCommit.ok) break;
          }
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

    // 3. Authenticated Staff Orders Feed (Admin / Gerente / Personal)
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
        const orderDocs = await firestoreRestRunQuery(
          'orders',
          filterUid ? [{ field: 'managerUid', op: 'EQUAL', value: String(filterUid) }] : [],
          caller.rawToken,
          250
        );
        const orders = orderDocs
          .map((d) => mapDocToOrder(d, productLookup, fallbackCurrency, managerLookup))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(res, 200, { ok: true, orders, source: 'firestore_rest' });
      }

      if (
        caller.kind === 'session_token' &&
        (caller.role === 'manager' || caller.role === 'personal') &&
        caller.credHash &&
        caller.managerId
      ) {
        const keyDoc = await firestoreRestGetDoc(`managerOrderKeys/${caller.credHash}`);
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
          privateKeyPem = unwrapPrivateKeyForCredHash(keyDoc.encryptedPrivateKey, caller.credHash);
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
        return sendJson(res, 200, {
          ok: true,
          orders,
          inboxConfigured: true,
          source: 'encrypted_inbox',
        });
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
        return sendJson(res, 200, {
          ok: true,
          id: orderId,
          status: updates.status,
          paymentStatus: updates.paymentStatus,
          updatedAt: nowIso,
        });
      }

      // Zero-config PIN Gerente / Personal override persistence
      if (
        caller.kind === 'session_token' &&
        (caller.role === 'manager' || caller.role === 'personal') &&
        caller.credHash &&
        caller.managerId
      ) {
        const keyDoc = await firestoreRestGetDoc(`managerOrderKeys/${caller.credHash}`);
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
            path: `managerOrderKeys/${caller.credHash}`,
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
        return sendJson(res, 200, {
          ok: true,
          id: orderId,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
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
        return sendJson(res, 200, {
          ok: true,
          id: orderId,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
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
