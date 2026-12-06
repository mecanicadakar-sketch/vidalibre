import crypto from 'node:crypto';
import {
  computeClientCodeOrdersHash,
  computeClientCodeProfileHash,
  computePinAccessId,
  firestoreRestCommit,
  firestoreRestGetDoc,
  getFirebaseAdminFull,
  hashEmailSha256,
  readJsonBody,
  sendJson,
  signSessionToken,
  verifyAnySessionCaller,
} from './_firebase.js';
import {
  listDecryptedOrdersForStaff,
  toOrderSummaryForPortal,
  unwrapPrivateKeyForCredHash,
  wrapPrivateKeyForCredHash,
} from './orders.js';

const CLIENT_CODE_REGEX = /^CLI-[A-Z0-9]{4,12}$/;
const CLIENT_CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function normalizeClientCodeInput(raw) {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

function isValidClientCodeFormat(code) {
  return CLIENT_CODE_REGEX.test(code);
}

function generateClientCodeCandidate() {
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += CLIENT_CODE_CHARS[crypto.randomInt(0, CLIENT_CODE_CHARS.length)];
  }
  return `CLI-${suffix}`;
}

function sanitizeOptionalPhone(raw) {
  const clean = String(raw || '').trim().slice(0, 24);
  if (!clean) return '';
  if (clean.length < 7 || !/^[0-9+\-\s()]+$/.test(clean)) return '';
  return clean;
}

function sanitizeOptionalRuc(raw) {
  const clean = String(raw || '').trim().slice(0, 32);
  return clean.length >= 4 ? clean : '';
}

function normalizeLocationUrl(raw) {
  const clean = String(raw || '').trim().slice(0, 500);
  return /^https?:\/\/[^\s]+$/i.test(clean) ? clean : undefined;
}

function formatCustomerProfileResponse(raw, fallbackCode) {
  const code = normalizeClientCodeInput(raw?.clientCode || fallbackCode || '');
  return {
    clientCode: code,
    customerName: String(raw?.customerName || raw?.nombre || 'Cliente').trim(),
    customerPhone: String(raw?.customerPhone || raw?.whatsappNumber || '').trim(),
    ruc: String(raw?.ruc || '').trim(),
    shippingAddress: raw?.shippingAddress ? String(raw.shippingAddress).trim() : undefined,
    customerEmail: raw?.customerEmail || raw?.email ? String(raw.customerEmail || raw.email).trim() : undefined,
    locationUrl: raw?.locationUrl ? String(raw.locationUrl).trim() : undefined,
    locationLat: typeof raw?.locationLat === 'number' && Number.isFinite(raw.locationLat) ? raw.locationLat : undefined,
    locationLng: typeof raw?.locationLng === 'number' && Number.isFinite(raw.locationLng) ? raw.locationLng : undefined,
    createdAt: toIsoString(raw?.createdAt || raw?.updatedAt),
    updatedAt: toIsoString(raw?.updatedAt || raw?.createdAt),
  };
}

function buildClientCodeProfileData(params) {
  const clientCode = normalizeClientCodeInput(params.clientCode);
  const codeHash = computeClientCodeProfileHash(clientCode);
  const nombre = String(params.customerName || '').trim().slice(0, 120);
  const cleanName = nombre.length >= 2 ? nombre : 'Cliente';
  const cleanPhone = sanitizeOptionalPhone(params.customerPhone);
  const cleanRuc = sanitizeOptionalRuc(params.ruc);
  const cleanAddress = params.shippingAddress ? String(params.shippingAddress).trim().slice(0, 300) : '';
  const cleanEmail = params.customerEmail ? String(params.customerEmail).trim().slice(0, 254) : '';
  const cleanLocationUrl = normalizeLocationUrl(params.locationUrl);
  const lat =
    typeof params.locationLat === 'number' && Number.isFinite(params.locationLat) && params.locationLat >= -90 && params.locationLat <= 90
      ? Number(params.locationLat.toFixed(6))
      : undefined;
  const lng =
    typeof params.locationLng === 'number' && Number.isFinite(params.locationLng) && params.locationLng >= -180 && params.locationLng <= 180
      ? Number(params.locationLng.toFixed(6))
      : undefined;

  return {
    id: codeHash,
    clientCode,
    customerName: cleanName,
    customerPhone: cleanPhone,
    ruc: cleanRuc,
    ...(cleanAddress ? { shippingAddress: cleanAddress } : {}),
    ...(cleanEmail ? { customerEmail: cleanEmail } : {}),
    ...(cleanLocationUrl ? { locationUrl: cleanLocationUrl } : {}),
    ...(lat !== undefined ? { locationLat: lat } : {}),
    ...(lng !== undefined ? { locationLng: lng } : {}),
    ownerUid: params.ownerUid || 'public_whatsapp',
    ...(params.managerId ? { managerId: String(params.managerId).replace(/[^a-zA-Z0-9_-]/g, '_') } : {}),
    ...(params.managerUid ? { managerUid: String(params.managerUid).replace(/[^a-zA-Z0-9_-]/g, '_') } : {}),
    ...(params.managerOwnerEmail ? { managerOwnerEmail: String(params.managerOwnerEmail).trim().toLowerCase().slice(0, 254) } : {}),
  };
}

function normalizeDigits(raw) {
  return String(raw || '').replace(/[^\d]/g, '');
}

function toIsoString(val) {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') return val;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  return new Date().toISOString();
}

function isSafeImageUrlValue(url) {
  const clean = String(url || '').trim();
  if (clean === '') return true;
  if (clean.length > 80000) return false;
  return /^(https:\/\/[^\s]+|\/[^\s]+|data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+)$/.test(clean);
}

function matchesClientOrder(orderData, criteria) {
  if (criteria.managerId && orderData.managerId && orderData.managerId !== criteria.managerId) {
    return false;
  }
  const cleanCode = String(criteria.clientCode || '').trim().toUpperCase();
  if (cleanCode && String(orderData.clientCode || '').trim().toUpperCase() === cleanCode) {
    return true;
  }
  const cleanEmail = String(criteria.email || '').trim().toLowerCase();
  if (
    cleanEmail &&
    cleanEmail.includes('@') &&
    String(orderData.customerEmail || '').trim().toLowerCase() === cleanEmail
  ) {
    return true;
  }
  const targetDigits = normalizeDigits(criteria.customerPhone);
  const orderDigits = normalizeDigits(orderData.customerPhone);
  if (targetDigits.length >= 7 && orderDigits.length >= 7) {
    if (orderDigits.slice(-7) === targetDigits.slice(-7)) {
      return true;
    }
  }
  const cleanRuc = String(criteria.ruc || '').trim().toUpperCase();
  if (cleanRuc && cleanRuc.length >= 4 && String(orderData.ruc || '').trim().toUpperCase() === cleanRuc) {
    return true;
  }
  return false;
}

function normalizeClientCodeClean(raw) {
  const clean = normalizeClientCodeInput(raw);
  return isValidClientCodeFormat(clean) ? clean : '';
}

function getOrderPaymentRank(ord) {
  if (!ord || typeof ord !== 'object') return 0;
  let score = 0;
  if (ord.paymentStatus === 'paid') score += 100;
  if (ord.status && ord.status !== 'pending_payment') score += 40;
  if (ord.status === 'delivered') score += 20;
  if (ord.ticketNumber) score += 15;
  return score;
}

function pickPreferredPortalOrder(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const exRank = getOrderPaymentRank(existing);
  const inRank = getOrderPaymentRank(incoming);
  const exTs = Date.parse(String(existing.updatedAt || existing.createdAt || '')) || 0;
  const inTs = Date.parse(String(incoming.updatedAt || incoming.createdAt || '')) || 0;
  const preferIncoming = inRank > exRank || (inRank === exRank && inTs >= exTs);
  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;
  return {
    ...secondary,
    ...primary,
    items:
      Array.isArray(primary.items) && primary.items.length > 0
        ? primary.items
        : Array.isArray(secondary.items)
          ? secondary.items
          : [],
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
    trackingToken: primary.trackingToken || secondary.trackingToken || `tok_${String(primary.id)}`,
    managerId: primary.managerId || secondary.managerId,
    managerCompany: primary.managerCompany || secondary.managerCompany,
    managerWhatsapp: primary.managerWhatsapp || secondary.managerWhatsapp,
  };
}

function mergePortalOrderLists(...lists) {
  const byId = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.id) continue;
      const key = String(item.id);
      byId.set(key, pickPreferredPortalOrder(byId.get(key), item));
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, 50);
}

function buildAdminPortalOrderSummary(d, docId, productsMap, managerMeta, fallbackCaller) {
  const orderId = String(d.id || docId);
  const itemIds = Array.isArray(d.itemIds) ? d.itemIds : [];
  const itemQtys = Array.isArray(d.itemQtys) ? d.itemQtys : [];
  const items = [];
  const summaryParts = itemIds.map((pid, idx) => {
    const qty = Math.max(1, Number(itemQtys[idx] || 1));
    const prod = productsMap.get(String(pid));
    const name = prod?.name || String(pid);
    const unitPriceCents =
      prod?.priceCents || Math.round(Number(d.totalCents || 0) / Math.max(1, qty));
    items.push({
      productId: String(pid),
      name,
      imageUrl: prod?.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg',
      unitPriceCents,
      quantity: qty,
      lineTotalCents: unitPriceCents * qty,
    });
    return `${qty}× ${name}`;
  });
  return {
    id: orderId,
    orderCode: String(d.orderCode || docId),
    clientCode: d.clientCode || undefined,
    billingDate: d.billingDate ? String(d.billingDate) : undefined,
    customerName: String(d.customerName || fallbackCaller?.nombre || 'Cliente'),
    customerPhone: d.customerPhone || fallbackCaller?.customerPhone || undefined,
    ruc: d.ruc || fallbackCaller?.ruc || undefined,
    customerEmail: d.customerEmail || undefined,
    shippingAddress: d.shippingAddress || undefined,
    totalCents: Number(d.totalCents || 0),
    ...(typeof d.discountCents === 'number' ? { discountCents: d.discountCents } : {}),
    ...(typeof d.cashReceivedCents === 'number'
      ? { cashReceivedCents: d.cashReceivedCents }
      : {}),
    ...(typeof d.changeCents === 'number' ? { changeCents: d.changeCents } : {}),
    currency: String(d.currency || 'USD'),
    status: String(d.status || 'pending_payment'),
    paymentStatus: String(d.paymentStatus || 'unpaid'),
    paymentMethod: String(d.paymentMethod || 'whatsapp_transfer'),
    ...(d.ticketNumber ? { ticketNumber: String(d.ticketNumber) } : {}),
    itemsSummary: summaryParts.join(', ') || 'Pedido del catálogo',
    items,
    managerId: d.managerId || undefined,
    managerCompany: managerMeta?.companyName || fallbackCaller?.empresa || undefined,
    managerWhatsapp: managerMeta?.whatsappNumber || undefined,
    trackingToken: `tok_${orderId}`,
    createdAt: toIsoString(d.createdAt),
    updatedAt: toIsoString(d.updatedAt || d.createdAt),
  };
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

export default async function handler(req, res) {
  try {
    const urlObj = new URL(req.url || '/api/clients', 'http://localhost');
    const action = urlObj.searchParams.get('action') || '';
    const adminFull = await getFirebaseAdminFull();

    // 0a. Public client-code lookup for catalog checkout autofill (hash-keyed, zero enumeration)
    if (req.method === 'GET' && action === 'lookup-code') {
      const code = normalizeClientCodeInput(urlObj.searchParams.get('code') || '');
      if (!isValidClientCodeFormat(code)) {
        return sendJson(res, 400, {
          error: 'Ingresa un código de cliente válido (formato CLI-XXXXXX).',
        });
      }

      const codeHash = computeClientCodeProfileHash(code);

      if (adminFull) {
        try {
          const profileSnap = await adminFull.db.collection('clientCodeProfiles').doc(codeHash).get();
          if (profileSnap.exists) {
            return sendJson(res, 200, {
              ok: true,
              customer: formatCustomerProfileResponse(profileSnap.data(), code),
              source: 'firestore_admin_profile',
            });
          }

          const customerSnap = await adminFull.db.collection('customers').doc(code).get();
          if (customerSnap.exists) {
            return sendJson(res, 200, {
              ok: true,
              customer: formatCustomerProfileResponse(customerSnap.data(), code),
              source: 'firestore_admin_customer',
            });
          }

          const usersSnap = await adminFull.db
            .collection('usuarios')
            .where('clientCode', '==', code)
            .limit(1)
            .get();
          if (!usersSnap.empty) {
            const u = usersSnap.docs[0].data();
            return sendJson(res, 200, {
              ok: true,
              customer: formatCustomerProfileResponse(u, code),
              source: 'firestore_admin_usuario',
            });
          }

          const ordersSnap = await adminFull.db
            .collection('orders')
            .where('clientCode', '==', code)
            .limit(5)
            .get();
          if (!ordersSnap.empty) {
            const sortedOrders = ordersSnap.docs
              .map((d) => d.data())
              .sort((a, b) => toIsoString(b.createdAt).localeCompare(toIsoString(a.createdAt)));
            if (sortedOrders[0]) {
              return sendJson(res, 200, {
                ok: true,
                customer: formatCustomerProfileResponse(sortedOrders[0], code),
                source: 'firestore_admin_order',
              });
            }
          }
        } catch {
          // Fall through to REST lookup
        }
      }

      const restProfile = await firestoreRestGetDoc(`clientCodeProfiles/${codeHash}`);
      if (restProfile && restProfile.customerName) {
        return sendJson(res, 200, {
          ok: true,
          customer: formatCustomerProfileResponse(restProfile, code),
          source: 'firestore_code_profile',
        });
      }

      return sendJson(res, 404, {
        error: 'No encontramos un cliente registrado con ese código.',
      });
    }

    // 0a-2. Public client-code orders + profile lookup for Panel Cliente (hash-keyed, zero enumeration)
    if (req.method === 'GET' && action === 'lookup-orders') {
      const code = normalizeClientCodeInput(urlObj.searchParams.get('code') || '');
      if (!isValidClientCodeFormat(code)) {
        return sendJson(res, 400, {
          error: 'Ingresa un código de cliente válido (formato CLI-XXXXXX).',
        });
      }

      const codeHash = computeClientCodeProfileHash(code);
      const ordersHash = computeClientCodeOrdersHash(code);

      if (adminFull) {
        try {
          const [profileSnap, codeOrdersSnap, ordersSnap] = await Promise.all([
            adminFull.db.collection('clientCodeProfiles').doc(codeHash).get(),
            adminFull.db.collection('clientCodeOrders').doc(ordersHash).get(),
            adminFull.db.collection('orders').where('clientCode', '==', code).limit(50).get(),
          ]);

          let customer = profileSnap.exists
            ? formatCustomerProfileResponse(profileSnap.data(), code)
            : null;

          if (!customer) {
            const custSnap = await adminFull.db.collection('customers').doc(code).get();
            if (custSnap.exists) {
              customer = formatCustomerProfileResponse(custSnap.data(), code);
            }
          }
          if (!customer) {
            const usersSnap = await adminFull.db
              .collection('usuarios')
              .where('clientCode', '==', code)
              .limit(1)
              .get();
            if (!usersSnap.empty) {
              customer = formatCustomerProfileResponse(usersSnap.docs[0].data(), code);
            }
          }

          let directOrders = [];
          if (!ordersSnap.empty) {
            const productsSnap = await adminFull.db.collection('products').get();
            const productsMap = new Map();
            for (const pDoc of productsSnap.docs) {
              const p = pDoc.data();
              productsMap.set(String(p.id || pDoc.id), {
                name: String(p.name || pDoc.id),
                imageUrl: String(
                  p.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
                ),
                priceCents: Number(p.priceCents || 0),
              });
            }

            const managerCache = new Map();
            for (const oDoc of ordersSnap.docs) {
              const d = oDoc.data();
              let mgrMeta = null;
              if (d.managerId) {
                const mgrId = String(d.managerId);
                if (!managerCache.has(mgrId)) {
                  const mgrSnap = await adminFull.db
                    .collection('publicManagers')
                    .doc(mgrId)
                    .get()
                    .catch(() => null);
                  managerCache.set(mgrId, mgrSnap && mgrSnap.exists ? mgrSnap.data() : null);
                }
                mgrMeta = managerCache.get(mgrId);
              }
              directOrders.push(buildAdminPortalOrderSummary(d, oDoc.id, productsMap, mgrMeta, null));
            }
          }

          const codeOrdersList =
            codeOrdersSnap.exists && Array.isArray(codeOrdersSnap.data()?.orders)
              ? codeOrdersSnap.data().orders
              : [];

          const orders = mergePortalOrderLists(directOrders, codeOrdersList).map((ord) => ({
            ...ord,
            trackingToken: ord.trackingToken || `tok_${String(ord.id)}`,
          }));

          if (!customer && orders.length > 0) {
            customer = formatCustomerProfileResponse(orders[0], code);
          }

          if (customer) {
            const totalSpentCents = orders
              .filter((o) => o.status !== 'cancelled')
              .reduce((acc, o) => acc + Number(o.totalCents || 0), 0);
            return sendJson(res, 200, {
              ok: true,
              customer,
              orders,
              summary: {
                orderCount: orders.length,
                totalSpentCents,
                currency: orders[0]?.currency || 'USD',
                lastOrderAt: orders[0]?.createdAt || null,
              },
              source: 'firestore_admin_lookup_orders',
            });
          }
        } catch {
          // Fall through to REST lookup
        }
      }

      const [restProfile, restCodeOrders] = await Promise.all([
        firestoreRestGetDoc(`clientCodeProfiles/${codeHash}`),
        firestoreRestGetDoc(`clientCodeOrders/${ordersHash}`),
      ]);

      const orders = mergePortalOrderLists(
        Array.isArray(restCodeOrders?.orders) ? restCodeOrders.orders : []
      ).map((ord) => ({
        ...ord,
        trackingToken: ord.trackingToken || `tok_${String(ord.id)}`,
      }));

      let customer =
        restProfile && restProfile.customerName
          ? formatCustomerProfileResponse(restProfile, code)
          : null;
      if (!customer && orders.length > 0) {
        customer = formatCustomerProfileResponse(orders[0], code);
      }

      if (!customer) {
        return sendJson(res, 404, {
          error: 'No encontramos un cliente registrado con ese código.',
        });
      }

      const totalSpentCents = orders
        .filter((o) => o.status !== 'cancelled')
        .reduce((acc, o) => acc + Number(o.totalCents || 0), 0);

      return sendJson(res, 200, {
        ok: true,
        customer,
        orders,
        summary: {
          orderCount: orders.length,
          totalSpentCents,
          currency: orders[0]?.currency || 'USD',
          lastOrderAt: orders[0]?.createdAt || null,
        },
        source: 'firestore_code_orders',
      });
    }

    // 0b. Public client-code registration / update for catalog checkout autofill
    if (req.method === 'POST' && action === 'register-code') {
      const body = await readJsonBody(req);
      const customerName = String(body.customerName || '').trim().slice(0, 120);
      const customerPhone = String(body.customerPhone || '').trim().slice(0, 24);
      const ruc = String(body.ruc || '').trim().slice(0, 32);
      const shippingAddress = body.shippingAddress
        ? String(body.shippingAddress).trim().slice(0, 300)
        : undefined;
      const customerEmail = body.customerEmail
        ? String(body.customerEmail).trim().slice(0, 254)
        : undefined;
      const locationUrl = normalizeLocationUrl(body.locationUrl);
      const locationLat =
        typeof body.locationLat === 'number' &&
        Number.isFinite(body.locationLat) &&
        body.locationLat >= -90 &&
        body.locationLat <= 90
          ? Number(body.locationLat.toFixed(6))
          : undefined;
      const locationLng =
        typeof body.locationLng === 'number' &&
        Number.isFinite(body.locationLng) &&
        body.locationLng >= -180 &&
        body.locationLng <= 180
          ? Number(body.locationLng.toFixed(6))
          : undefined;

      if (customerName.length < 2) {
        return sendJson(res, 400, { error: 'Ingresa tu Nombre o Razón Social.' });
      }
      if (normalizeDigits(customerPhone).length < 7 || !/^[0-9+\-\s()]+$/.test(customerPhone)) {
        return sendJson(res, 400, { error: 'Ingresa un número de teléfono válido (mínimo 7 dígitos).' });
      }
      if (ruc.length < 4) {
        return sendJson(res, 400, { error: 'Ingresa tu RUC o número de documento.' });
      }

      const requestedCode = body.clientCode ? normalizeClientCodeInput(body.clientCode) : '';
      if (requestedCode && !isValidClientCodeFormat(requestedCode)) {
        return sendJson(res, 400, { error: 'Formato de código de cliente inválido (ej. CLI-7K9P2M).' });
      }
      const clientCode = requestedCode || generateClientCodeCandidate();
      const codeHash = computeClientCodeProfileHash(clientCode);
      const now = new Date();
      const nowIso = now.toISOString();

      if (adminFull) {
        try {
          const profileRef = adminFull.db.collection('clientCodeProfiles').doc(codeHash);
          const existingProfileSnap = await profileRef.get();
          const existingProfile = existingProfileSnap.exists ? existingProfileSnap.data() : null;
          const profileDoc = {
            ...buildClientCodeProfileData({
              clientCode,
              customerName,
              customerPhone,
              ruc,
              shippingAddress: shippingAddress || existingProfile?.shippingAddress,
              customerEmail: customerEmail || existingProfile?.customerEmail,
              locationUrl: locationUrl || existingProfile?.locationUrl,
              locationLat: locationLat ?? existingProfile?.locationLat,
              locationLng: locationLng ?? existingProfile?.locationLng,
              ownerUid: existingProfile?.ownerUid || 'public_whatsapp',
              managerId: existingProfile?.managerId,
              managerUid: existingProfile?.managerUid,
              managerOwnerEmail: existingProfile?.managerOwnerEmail,
            }),
            updatedAt: now,
          };
          await profileRef.set(profileDoc, { merge: true });

          const customerRef = adminFull.db.collection('customers').doc(clientCode);
          const existingCustSnap = await customerRef.get();
          const existingCust = existingCustSnap.exists ? existingCustSnap.data() : null;
          await customerRef.set(
            {
              clientCode,
              ownerUid: existingCust?.ownerUid || 'public_whatsapp',
              customerName,
              customerPhone,
              ruc,
              ...(shippingAddress || existingCust?.shippingAddress
                ? { shippingAddress: shippingAddress || existingCust?.shippingAddress }
                : {}),
              ...(customerEmail || existingCust?.customerEmail
                ? { customerEmail: customerEmail || existingCust?.customerEmail }
                : {}),
              createdAt: existingCust?.createdAt || now,
              updatedAt: now,
            },
            { merge: true }
          );

          return sendJson(res, existingProfile ? 200 : 201, {
            ok: true,
            isReturning: Boolean(existingProfile),
            customer: formatCustomerProfileResponse(
              {
                ...profileDoc,
                createdAt: existingCust?.createdAt || nowIso,
                updatedAt: nowIso,
              },
              clientCode
            ),
            source: 'firestore_admin',
          });
        } catch {
          // Fall through to REST commit
        }
      }

      const existingProfile = await firestoreRestGetDoc(`clientCodeProfiles/${codeHash}`);
      const mergedProfile = {
        clientCode,
        customerName,
        customerPhone,
        ruc,
        shippingAddress: shippingAddress || existingProfile?.shippingAddress || undefined,
        customerEmail: customerEmail || existingProfile?.customerEmail || undefined,
        locationUrl: locationUrl || existingProfile?.locationUrl || undefined,
        locationLat: locationLat ?? existingProfile?.locationLat,
        locationLng: locationLng ?? existingProfile?.locationLng,
      };

      const writes = [];
      if (existingProfile) {
        if (existingProfile.ownerUid === 'public_whatsapp') {
          const updateFields = ['customerName', 'customerPhone', 'ruc'];
          const updateData = {
            customerName,
            customerPhone,
            ruc,
          };
          if (mergedProfile.shippingAddress) {
            updateData.shippingAddress = mergedProfile.shippingAddress;
            updateFields.push('shippingAddress');
          }
          if (mergedProfile.customerEmail) {
            updateData.customerEmail = mergedProfile.customerEmail;
            updateFields.push('customerEmail');
          }
          if (mergedProfile.locationUrl) {
            updateData.locationUrl = mergedProfile.locationUrl;
            updateFields.push('locationUrl');
          }
          if (mergedProfile.locationLat !== undefined) {
            updateData.locationLat = mergedProfile.locationLat;
            updateFields.push('locationLat');
          }
          if (mergedProfile.locationLng !== undefined) {
            updateData.locationLng = mergedProfile.locationLng;
            updateFields.push('locationLng');
          }
          writes.push({
            path: `clientCodeProfiles/${codeHash}`,
            data: updateData,
            updateMaskFields: updateFields,
            serverTimeFields: ['updatedAt'],
          });
        }
      } else {
        writes.push({
          path: `clientCodeProfiles/${codeHash}`,
          data: buildClientCodeProfileData({
            ...mergedProfile,
            ownerUid: 'public_whatsapp',
          }),
          serverTimeFields: ['updatedAt'],
        });
        writes.push({
          path: `customers/${clientCode}`,
          data: {
            clientCode,
            ownerUid: 'public_whatsapp',
            customerName,
            customerPhone,
            ruc,
            ...(mergedProfile.shippingAddress ? { shippingAddress: mergedProfile.shippingAddress } : {}),
            ...(mergedProfile.customerEmail ? { customerEmail: mergedProfile.customerEmail } : {}),
          },
          serverTimeFields: ['createdAt', 'updatedAt'],
        });
      }

      if (writes.length > 0) {
        await firestoreRestCommit(writes).catch(() => {});
      }

      return sendJson(res, existingProfile ? 200 : 201, {
        ok: true,
        isReturning: Boolean(existingProfile),
        customer: formatCustomerProfileResponse(
          {
            ...mergedProfile,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          clientCode
        ),
        source: 'firestore_code_profile',
      });
    }

    const caller = await verifyAnySessionCaller(req.headers?.authorization);
    if (!caller) {
      return sendJson(res, 401, { error: 'Sesión requerida para consultar clientes o pedidos.' });
    }

    // 1. Client order verification endpoint
    if (req.method === 'GET' && action === 'my-orders') {
      if (adminFull) {
        try {
          let ordersSnap;
          if (caller.managerId) {
            ordersSnap = await adminFull.db
              .collection('orders')
              .where('managerId', '==', String(caller.managerId))
              .get();
          } else {
            ordersSnap = await adminFull.db.collection('orders').limit(200).get();
          }

          const productsSnap = await adminFull.db.collection('products').get();
          const productsMap = new Map();
          for (const pDoc of productsSnap.docs) {
            const p = pDoc.data();
            productsMap.set(String(p.id || pDoc.id), {
              name: String(p.name || pDoc.id),
              imageUrl: String(
                p.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
              ),
              priceCents: Number(p.priceCents || 0),
            });
          }

          let managerMeta = null;
          if (caller.managerId) {
            const mgrSnap = await adminFull.db
              .collection('publicManagers')
              .doc(String(caller.managerId))
              .get()
              .catch(() => null);
            if (mgrSnap && mgrSnap.exists) {
              managerMeta = mgrSnap.data();
            }
          }

          const matched = [];
          for (const docSnap of ordersSnap.docs) {
            const d = docSnap.data();
            if (!matchesClientOrder(d, caller)) continue;
            matched.push(buildAdminPortalOrderSummary(d, docSnap.id, productsMap, managerMeta, caller));
          }

          const cleanCallerCode = normalizeClientCodeClean(caller.clientCode);
          let extraCodeOrders = [];
          if (cleanCallerCode) {
            const codeSnap = await adminFull.db
              .collection('clientCodeOrders')
              .doc(computeClientCodeOrdersHash(cleanCallerCode))
              .get()
              .catch(() => null);
            if (codeSnap && codeSnap.exists && Array.isArray(codeSnap.data()?.orders)) {
              extraCodeOrders = codeSnap.data().orders;
            }
          }

          const mergedOrders = mergePortalOrderLists(matched, extraCodeOrders);
          return sendJson(res, 200, { ok: true, orders: mergedOrders, source: 'firestore_admin' });
        } catch {
          // Fall through to snapshot lookup
        }
      }

      if (caller.credHash && /^[a-f0-9]{64}$/.test(caller.credHash)) {
        const [snapDoc, pinDoc] = await Promise.all([
          firestoreRestGetDoc(`clientPortalSnapshots/${caller.credHash}`),
          firestoreRestGetDoc(`pinAccess/${caller.credHash}`),
        ]);
        const cleanCode = normalizeClientCodeClean(
          caller.clientCode || pinDoc?.clientCode || snapDoc?.clientCode
        );
        const codeOrdersDoc = cleanCode
          ? await firestoreRestGetDoc(`clientCodeOrders/${computeClientCodeOrdersHash(cleanCode)}`)
          : null;
        const orders = mergePortalOrderLists(
          Array.isArray(snapDoc?.orders) ? snapDoc.orders : [],
          Array.isArray(codeOrdersDoc?.orders) ? codeOrdersDoc.orders : []
        );
        return sendJson(res, 200, { ok: true, orders, source: 'snapshot' });
      }

      return sendJson(res, 200, { ok: true, orders: [], source: 'client_sdk_fallback' });
    }

    // 1b. Gerente self-profile update ONLY (logo, payment details, and optional PIN rotation)
    if ((req.method === 'PUT' || req.method === 'PATCH') && action === 'manager-profile') {
      if (caller.role !== 'manager' || !caller.managerId) {
        return sendJson(res, 403, { error: 'Solo un Gerente activo puede actualizar su perfil de cobros y clave.' });
      }

      const managerId = String(caller.managerId).replace(/[^a-zA-Z0-9_-]/g, '_');
      const body = await readJsonBody(req);
      const rawLogo = body.logoUrl !== undefined ? String(body.logoUrl).trim() : undefined;
      if (rawLogo !== undefined && !isSafeImageUrlValue(rawLogo)) {
        return sendJson(res, 400, {
          error: 'Imagen o URL de logo inválida (usa HTTPS o carga una imagen desde tu dispositivo).',
        });
      }
      const newPin = String(body.newPin ?? body.pin ?? body.password ?? '').trim();
      if (newPin && (newPin.length < 4 || newPin.length > 64)) {
        return sendJson(res, 400, {
          error: 'La nueva clave / PIN debe tener entre 4 y 64 caracteres.',
        });
      }

      const nextPaymentFields = {
        ...(rawLogo !== undefined ? { logoUrl: rawLogo } : {}),
        ...(body.paymentAlias !== undefined
          ? { paymentAlias: String(body.paymentAlias).trim().slice(0, 120) }
          : {}),
        ...(body.bankName !== undefined ? { bankName: String(body.bankName).trim().slice(0, 80) } : {}),
        ...(body.bankAccountNumber !== undefined
          ? { bankAccountNumber: String(body.bankAccountNumber).trim().slice(0, 60) }
          : {}),
        ...(body.bankAccountHolder !== undefined
          ? { bankAccountHolder: String(body.bankAccountHolder).trim().slice(0, 120) }
          : {}),
      };

      // Full Admin SDK mode
      if (adminFull) {
        const mgrRef = adminFull.db.collection('managers').doc(managerId);
        const mgrSnap = await mgrRef.get();
        if (!mgrSnap.exists) {
          return sendJson(res, 404, { error: 'Gerencia no encontrada en Firestore.' });
        }
        const current = mgrSnap.data() || {};
        if (current.active === false) {
          return sendJson(res, 403, {
            error: 'Esta cuenta de gerencia está pausada. Comunícate con administración.',
          });
        }

        const now = new Date();
        const mgrUpdate = {
          ...nextPaymentFields,
          ...(newPin ? { accessPin: newPin } : {}),
          updatedAt: now,
        };
        await mgrRef.set(mgrUpdate, { merge: true });

        await adminFull.db
          .collection('publicManagers')
          .doc(managerId)
          .set(
            {
              id: managerId,
              managerName: String(current.managerName || 'Gerente'),
              companyName: String(current.companyName || 'Sucursal'),
              ...(current.companyRuc ? { companyRuc: String(current.companyRuc) } : {}),
              whatsappNumber: String(current.whatsappNumber || '+595975635770'),
              active: current.active !== false,
              ...nextPaymentFields,
              updatedAt: now,
            },
            { merge: true }
          );

        if (current.ownerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(current.ownerEmail))) {
          const emailHash = hashEmailSha256(String(current.ownerEmail));
          await adminFull.db
            .collection('managerAccess')
            .doc(emailHash)
            .set(
              {
                ...nextPaymentFields,
                updatedAt: now,
              },
              { merge: true }
            )
            .catch(() => {});
        }

        let newToken = null;
        let newCredHash = caller.credHash || null;
        if (newPin && current.username) {
          const cleanUser = String(current.username).trim().toLowerCase();
          const oldCredHash =
            caller.credHash ||
            (current.accessPin ? computePinAccessId('gerente', cleanUser, String(current.accessPin)) : null);
          newCredHash = computePinAccessId('gerente', cleanUser, newPin);

          await adminFull.db
            .collection('pinAccess')
            .doc(newCredHash)
            .set({
              id: newCredHash,
              role: 'gerente',
              username: cleanUser,
              nombre: String(current.managerName || 'Gerente'),
              empresa: String(current.companyName || 'Sucursal'),
              managerId,
              ...(current.ownerEmail ? { ownerEmail: String(current.ownerEmail).toLowerCase() } : {}),
              ...(current.whatsappNumber ? { whatsappNumber: String(current.whatsappNumber) } : {}),
              activa: current.active !== false,
              updatedAt: now,
            });

          if (oldCredHash && oldCredHash !== newCredHash) {
            const oldDirSnap = await adminFull.db
              .collection('managerClientDirectories')
              .doc(oldCredHash)
              .get()
              .catch(() => null);
            if (oldDirSnap && oldDirSnap.exists) {
              const oldDir = oldDirSnap.data() || {};
              await adminFull.db
                .collection('managerClientDirectories')
                .doc(newCredHash)
                .set({
                  id: newCredHash,
                  managerId,
                  clients: Array.isArray(oldDir.clients) ? oldDir.clients : [],
                  updatedAt: now,
                });
              await adminFull.db
                .collection('managerClientDirectories')
                .doc(oldCredHash)
                .delete()
                .catch(() => {});
            }
            await adminFull.db.collection('pinAccess').doc(oldCredHash).delete().catch(() => {});
          }

          if (caller.kind === 'session_token') {
            newToken = signSessionToken({
              role: 'manager',
              staffRole: 'gerente',
              username: cleanUser,
              uid: caller.uid || `pin_gerente_${cleanUser}`,
              nombre: String(current.managerName || caller.nombre || cleanUser),
              empresa: String(current.companyName || 'Sucursal'),
              managerId,
              email: current.ownerEmail || caller.email || `@${cleanUser}`,
              credHash: newCredHash,
            });
          }
        }

        const merged = { ...current, ...nextPaymentFields };
        return sendJson(res, 200, {
          ok: true,
          ...(newToken ? { token: newToken, credHash: newCredHash } : {}),
          manager: {
            id: managerId,
            username: merged.username || undefined,
            hasPassword: Boolean(newPin || merged.accessPin),
            ownerEmail: merged.ownerEmail || undefined,
            managerName: String(merged.managerName || 'Gerente'),
            companyName: String(merged.companyName || 'Sucursal'),
            companyRuc: merged.companyRuc || undefined,
            logoUrl: merged.logoUrl || undefined,
            whatsappNumber: String(merged.whatsappNumber || '+595975635770'),
            paymentAlias: merged.paymentAlias || undefined,
            bankName: merged.bankName || undefined,
            bankAccountNumber: merged.bankAccountNumber || undefined,
            bankAccountHolder: merged.bankAccountHolder || undefined,
            active: merged.active !== false,
            createdAt: toIsoString(merged.createdAt),
            updatedAt: now.toISOString(),
          },
          source: 'firestore_admin',
        });
      }

      // Starter Tier PIN-authenticated Gerente via cryptographic permits
      if (caller.kind === 'session_token') {
        const oldCredHash = String(caller.credHash || '');
        if (!/^[a-f0-9]{64}$/.test(oldCredHash)) {
          return sendJson(res, 403, { error: 'Sesión inválida para actualizar el perfil.' });
        }

        const pinDoc = await firestoreRestGetDoc(`pinAccess/${oldCredHash}`);
        if (
          !pinDoc ||
          pinDoc.role !== 'gerente' ||
          pinDoc.activa === false ||
          String(pinDoc.managerId || '') !== managerId
        ) {
          return sendJson(res, 403, {
            error: 'Tu cuenta de Gerente está pausada o su clave cambió. Vuelve a iniciar sesión.',
          });
        }

        const cleanUser = String(pinDoc.username || caller.username || '').trim().toLowerCase();
        const newCredHash =
          newPin && cleanUser ? computePinAccessId('gerente', cleanUser, newPin) : oldCredHash;
        const isRotatingPin = Boolean(newPin && cleanUser && newCredHash !== oldCredHash);

        const pubMgr = await firestoreRestGetDoc(`publicManagers/${managerId}`);
        const oldDirDoc = isRotatingPin
          ? await firestoreRestGetDoc(`managerClientDirectories/${oldCredHash}`)
          : null;
        const oldOrderKeyDoc = isRotatingPin
          ? await firestoreRestGetDoc(`managerOrderKeys/${oldCredHash}`)
          : null;
        let rotatedEncryptedPrivateKey = null;
        if (isRotatingPin && oldOrderKeyDoc?.encryptedPrivateKey) {
          try {
            const pem = unwrapPrivateKeyForCredHash(oldOrderKeyDoc.encryptedPrivateKey, oldCredHash);
            rotatedEncryptedPrivateKey = wrapPrivateKeyForCredHash(pem, newCredHash);
          } catch {
            rotatedEncryptedPrivateKey = null;
          }
        }

        const permitExpiresAt = new Date(Date.now() + 60_000);
        const permitWrites = [
          buildPinPermitWrite(`w_m_${managerId}`, oldCredHash, managerId, managerId, 'write', permitExpiresAt),
        ];
        const emailHash =
          pinDoc.ownerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(pinDoc.ownerEmail))
            ? hashEmailSha256(String(pinDoc.ownerEmail))
            : null;
        if (emailHash) {
          permitWrites.push(
            buildPinPermitWrite(`w_ma_${emailHash}`, oldCredHash, managerId, emailHash, 'write', permitExpiresAt)
          );
        }
        if (isRotatingPin) {
          permitWrites.push(
            buildPinPermitWrite(`w_mp_${newCredHash}`, oldCredHash, managerId, newCredHash, 'write', permitExpiresAt),
            buildPinPermitWrite(`del_mp_${oldCredHash}`, oldCredHash, managerId, oldCredHash, 'delete', permitExpiresAt)
          );
          if (oldDirDoc) {
            permitWrites.push(
              buildPinPermitWrite(`w_md_${newCredHash}`, oldCredHash, managerId, newCredHash, 'write', permitExpiresAt),
              buildPinPermitWrite(`del_md_${oldCredHash}`, oldCredHash, managerId, oldCredHash, 'delete', permitExpiresAt)
            );
          }
          if (oldOrderKeyDoc && rotatedEncryptedPrivateKey) {
            permitWrites.push(
              buildPinPermitWrite(`w_ok_${newCredHash}`, oldCredHash, managerId, newCredHash, 'write', permitExpiresAt),
              buildPinPermitWrite(`del_ok_${oldCredHash}`, oldCredHash, managerId, oldCredHash, 'delete', permitExpiresAt)
            );
          }
        }

        const commit1 = await firestoreRestCommit(permitWrites);
        if (!commit1.ok) {
          return sendJson(res, 403, {
            error: `No se pudo autorizar el guardado del perfil (${commit1.error || 'permiso denegado'}).`,
          });
        }

        const resolvedManagerName = String(pubMgr?.managerName || pinDoc.nombre || caller.nombre || 'Gerente');
        const resolvedCompanyName = String(pubMgr?.companyName || pinDoc.empresa || 'Sucursal');
        const resolvedWhatsapp = String(pubMgr?.whatsappNumber || pinDoc.whatsappNumber || '+595975635770');
        const resolvedRuc = pubMgr?.companyRuc ? String(pubMgr.companyRuc) : undefined;
        const resolvedActive = pubMgr ? pubMgr.active !== false : true;
        const paymentFieldKeys = Object.keys(nextPaymentFields);

        const targetWrites = [
          pubMgr
            ? {
                path: `publicManagers/${managerId}`,
                data: {
                  id: managerId,
                  managerName: resolvedManagerName,
                  companyName: resolvedCompanyName,
                  ...(resolvedRuc ? { companyRuc: resolvedRuc } : {}),
                  whatsappNumber: resolvedWhatsapp,
                  active: resolvedActive,
                  ...nextPaymentFields,
                },
                updateMaskFields: paymentFieldKeys,
                serverTimeFields: ['updatedAt'],
              }
            : {
                path: `publicManagers/${managerId}`,
                data: {
                  id: managerId,
                  managerName: resolvedManagerName,
                  companyName: resolvedCompanyName,
                  ...(resolvedRuc ? { companyRuc: resolvedRuc } : {}),
                  whatsappNumber: resolvedWhatsapp,
                  active: resolvedActive,
                  ...nextPaymentFields,
                },
                serverTimeFields: ['updatedAt'],
              },
        ];

        if (isRotatingPin) {
          targetWrites.push(
            {
              path: `pinAccess/${newCredHash}`,
              data: {
                id: newCredHash,
                role: 'gerente',
                username: cleanUser,
                nombre: String(pinDoc.nombre || resolvedManagerName),
                ...(pinDoc.empresa || resolvedCompanyName
                  ? { empresa: String(pinDoc.empresa || resolvedCompanyName) }
                  : {}),
                managerId,
                ...(pinDoc.ownerEmail ? { ownerEmail: String(pinDoc.ownerEmail).toLowerCase() } : {}),
                ...(pinDoc.whatsappNumber || resolvedWhatsapp
                  ? { whatsappNumber: String(pinDoc.whatsappNumber || resolvedWhatsapp) }
                  : {}),
                activa: true,
              },
              serverTimeFields: ['updatedAt'],
            },
            { deletePath: `pinAccess/${oldCredHash}` }
          );
          if (oldDirDoc) {
            targetWrites.push(
              {
                path: `managerClientDirectories/${newCredHash}`,
                data: {
                  id: newCredHash,
                  managerId,
                  clients: Array.isArray(oldDirDoc.clients) ? oldDirDoc.clients : [],
                },
                serverTimeFields: ['updatedAt'],
              },
              { deletePath: `managerClientDirectories/${oldCredHash}` }
            );
          }
          if (oldOrderKeyDoc && rotatedEncryptedPrivateKey) {
            targetWrites.push(
              {
                path: `managerOrderKeys/${newCredHash}`,
                data: {
                  id: newCredHash,
                  managerId,
                  inboxId: String(oldOrderKeyDoc.inboxId),
                  inboxPublicKey: String(oldOrderKeyDoc.inboxPublicKey),
                  encryptedPrivateKey: rotatedEncryptedPrivateKey,
                  statusOverrides:
                    oldOrderKeyDoc.statusOverrides && typeof oldOrderKeyDoc.statusOverrides === 'object'
                      ? oldOrderKeyDoc.statusOverrides
                      : {},
                },
                serverTimeFields: ['updatedAt'],
              },
              { deletePath: `managerOrderKeys/${oldCredHash}` }
            );
          }
        }

        const commit2 = await firestoreRestCommit(targetWrites);
        if (!commit2.ok) {
          return sendJson(res, 500, {
            error: `No se pudo guardar los cambios en Firestore (${commit2.error || 'error al escribir'}).`,
          });
        }

        // Best-effort sync to managers/{managerId} and managerAccess/{emailHash}
        const mgrMask = [...paymentFieldKeys, ...(newPin ? ['accessPin'] : [])];
        if (mgrMask.length > 0) {
          await firestoreRestCommit([
            {
              path: `managers/${managerId}`,
              data: {
                ...nextPaymentFields,
                ...(newPin ? { accessPin: newPin } : {}),
              },
              updateMaskFields: mgrMask,
              serverTimeFields: ['updatedAt'],
            },
          ]).catch(() => {});
        }
        if (emailHash && paymentFieldKeys.length > 0) {
          await firestoreRestCommit([
            {
              path: `managerAccess/${emailHash}`,
              data: { ...nextPaymentFields },
              updateMaskFields: paymentFieldKeys,
              serverTimeFields: ['updatedAt'],
            },
          ]).catch(() => {});
        }

        const newToken = isRotatingPin
          ? signSessionToken({
              role: 'manager',
              staffRole: 'gerente',
              username: cleanUser,
              uid: caller.uid || `pin_gerente_${cleanUser}`,
              nombre: resolvedManagerName,
              empresa: resolvedCompanyName,
              managerId,
              email: pinDoc.ownerEmail || caller.email || `@${cleanUser}`,
              credHash: newCredHash,
            })
          : null;

        const nowIso = new Date().toISOString();
        return sendJson(res, 200, {
          ok: true,
          ...(newToken ? { token: newToken, credHash: newCredHash } : {}),
          manager: {
            id: managerId,
            username: cleanUser || undefined,
            hasPassword: true,
            ownerEmail: pinDoc.ownerEmail || undefined,
            managerName: resolvedManagerName,
            companyName: resolvedCompanyName,
            companyRuc: resolvedRuc,
            logoUrl:
              nextPaymentFields.logoUrl !== undefined
                ? nextPaymentFields.logoUrl || undefined
                : pubMgr?.logoUrl || undefined,
            whatsappNumber: resolvedWhatsapp,
            paymentAlias:
              nextPaymentFields.paymentAlias !== undefined
                ? nextPaymentFields.paymentAlias || undefined
                : pubMgr?.paymentAlias || undefined,
            bankName:
              nextPaymentFields.bankName !== undefined
                ? nextPaymentFields.bankName || undefined
                : pubMgr?.bankName || undefined,
            bankAccountNumber:
              nextPaymentFields.bankAccountNumber !== undefined
                ? nextPaymentFields.bankAccountNumber || undefined
                : pubMgr?.bankAccountNumber || undefined,
            bankAccountHolder:
              nextPaymentFields.bankAccountHolder !== undefined
                ? nextPaymentFields.bankAccountHolder || undefined
                : pubMgr?.bankAccountHolder || undefined,
            active: resolvedActive,
            managerUid: pubMgr?.managerUid || caller.managerUid || undefined,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          source: 'firestore_pin_manager',
        });
      }

      // Starter Tier Google-authenticated Gerente via Firebase ID token
      if (caller.kind === 'firebase' && caller.rawToken) {
        const mgrDoc = await firestoreRestGetDoc(`managers/${managerId}`, caller.rawToken);
        const pubMgr = await firestoreRestGetDoc(`publicManagers/${managerId}`, caller.rawToken);
        const baseMgr = mgrDoc || pubMgr;
        if (!baseMgr) {
          return sendJson(res, 404, { error: 'No se encontró tu perfil de gerencia en Firestore.' });
        }

        const resolvedName = String(baseMgr.managerName || caller.nombre || 'Gerente');
        const resolvedCompany = String(baseMgr.companyName || 'Sucursal');
        const resolvedWhatsapp = String(baseMgr.whatsappNumber || '+595975635770');
        const resolvedRuc = baseMgr.companyRuc ? String(baseMgr.companyRuc) : undefined;
        const resolvedActive = baseMgr.active !== false;
        const paymentFieldKeys = Object.keys(nextPaymentFields);
        const writes = [];

        if (mgrDoc && (paymentFieldKeys.length > 0 || newPin)) {
          writes.push({
            path: `managers/${managerId}`,
            data: {
              ...mgrDoc,
              ...nextPaymentFields,
              ...(newPin ? { accessPin: newPin } : {}),
            },
            updateMaskFields: [...paymentFieldKeys, ...(newPin ? ['accessPin'] : [])],
            serverTimeFields: ['updatedAt'],
          });
        }

        if (pubMgr) {
          if (paymentFieldKeys.length > 0) {
            writes.push({
              path: `publicManagers/${managerId}`,
              data: {
                ...pubMgr,
                ...nextPaymentFields,
              },
              updateMaskFields: paymentFieldKeys,
              serverTimeFields: ['updatedAt'],
            });
          }
        } else {
          writes.push({
            path: `publicManagers/${managerId}`,
            data: {
              id: managerId,
              managerName: resolvedName,
              companyName: resolvedCompany,
              ...(resolvedRuc ? { companyRuc: resolvedRuc } : {}),
              whatsappNumber: resolvedWhatsapp,
              active: resolvedActive,
              ...nextPaymentFields,
            },
            serverTimeFields: ['updatedAt'],
          });
        }

        if (caller.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(caller.email) && paymentFieldKeys.length > 0) {
          const emailHash = hashEmailSha256(caller.email);
          const maDoc = await firestoreRestGetDoc(`managerAccess/${emailHash}`, caller.rawToken);
          if (maDoc) {
            writes.push({
              path: `managerAccess/${emailHash}`,
              data: {
                ...maDoc,
                ...nextPaymentFields,
              },
              updateMaskFields: paymentFieldKeys,
              serverTimeFields: ['updatedAt'],
            });
          }
        }

        const cleanUser = String(mgrDoc?.username || caller.username || '').trim().toLowerCase();
        if (newPin && cleanUser) {
          const newCredHash = computePinAccessId('gerente', cleanUser, newPin);
          const oldCredHash = mgrDoc?.accessPin
            ? computePinAccessId('gerente', cleanUser, String(mgrDoc.accessPin))
            : null;
          writes.push({
            path: `pinAccess/${newCredHash}`,
            data: {
              id: newCredHash,
              role: 'gerente',
              username: cleanUser,
              nombre: resolvedName,
              empresa: resolvedCompany,
              managerId,
              ...(mgrDoc?.ownerEmail || caller.email
                ? { ownerEmail: String(mgrDoc?.ownerEmail || caller.email).toLowerCase() }
                : {}),
              whatsappNumber: resolvedWhatsapp,
              activa: resolvedActive,
            },
            serverTimeFields: ['updatedAt'],
          });
          if (oldCredHash && oldCredHash !== newCredHash) {
            writes.push({ deletePath: `pinAccess/${oldCredHash}` });
          }
        }

        if (writes.length > 0) {
          const commitRes = await firestoreRestCommit(writes, caller.rawToken);
          if (!commitRes.ok) {
            return sendJson(res, 403, {
              error: `Firestore rechazó la actualización del perfil (${commitRes.error || 'permiso denegado'}).`,
            });
          }
        }

        const nowIso = new Date().toISOString();
        return sendJson(res, 200, {
          ok: true,
          manager: {
            id: managerId,
            username: cleanUser || undefined,
            hasPassword: Boolean(newPin || mgrDoc?.accessPin),
            ownerEmail: mgrDoc?.ownerEmail || caller.email || undefined,
            managerName: resolvedName,
            companyName: resolvedCompany,
            companyRuc: resolvedRuc,
            logoUrl:
              nextPaymentFields.logoUrl !== undefined
                ? nextPaymentFields.logoUrl || undefined
                : baseMgr.logoUrl || undefined,
            whatsappNumber: resolvedWhatsapp,
            paymentAlias:
              nextPaymentFields.paymentAlias !== undefined
                ? nextPaymentFields.paymentAlias || undefined
                : baseMgr.paymentAlias || undefined,
            bankName:
              nextPaymentFields.bankName !== undefined
                ? nextPaymentFields.bankName || undefined
                : baseMgr.bankName || undefined,
            bankAccountNumber:
              nextPaymentFields.bankAccountNumber !== undefined
                ? nextPaymentFields.bankAccountNumber || undefined
                : baseMgr.bankAccountNumber || undefined,
            bankAccountHolder:
              nextPaymentFields.bankAccountHolder !== undefined
                ? nextPaymentFields.bankAccountHolder || undefined
                : baseMgr.bankAccountHolder || undefined,
            active: resolvedActive,
            createdAt: toIsoString(baseMgr.createdAt),
            updatedAt: nowIso,
          },
          source: 'firestore_google_manager',
        });
      }

      return sendJson(res, 403, { error: 'Sesión no autorizada para editar esta gerencia.' });
    }

    // Only Super Admin or Gerente can list/create/update/delete client & personal records
    if (
      caller.role === 'personal' ||
      (caller.kind === 'session_token' && caller.role !== 'super_admin' && caller.role !== 'manager')
    ) {
      return sendJson(res, 403, { error: 'Solo un Gerente o Administrador puede gestionar clientes y personal.' });
    }

    // 2. Serverless Starter Tier (no Admin SDK): handle PIN-authenticated Gerente via cryptographic permits
    if (!adminFull) {
      const isPinManager =
        caller.kind === 'session_token' &&
        caller.role === 'manager' &&
        Boolean(caller.managerId) &&
        Boolean(caller.credHash) &&
        /^[a-f0-9]{64}$/.test(String(caller.credHash));

      if (!isPinManager) {
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, clients: [], requiresClientSdk: true });
        }
        return sendJson(res, 403, {
          error:
            'Inicia sesión con Google como Gerente o Administrador para guardar registros directamente en Firestore.',
          requiresGoogleSession: true,
        });
      }

      const managerCredHash = String(caller.credHash);
      const managerId = String(caller.managerId).replace(/[^a-zA-Z0-9_-]/g, '_');

      if (req.method === 'GET') {
        const dirDoc = await firestoreRestGetDoc(`managerClientDirectories/${managerCredHash}`);
        const rawList = Array.isArray(dirDoc?.clients) ? dirDoc.clients : [];
        const clients = rawList
          .filter((c) => c && c.id && (c.role === 'cliente' || c.role === 'personal'))
          .map((c) => {
            const mappedRole = c.role === 'personal' ? 'personal' : 'cliente';
            return {
              id: String(c.id),
              role: mappedRole,
              username: c.username || undefined,
              accessPin: c.accessPin || undefined,
              email: c.email || undefined,
              nombre: String(c.nombre || (mappedRole === 'personal' ? 'Personal' : 'Cliente')),
              empresa: c.empresa || undefined,
              whatsappNumber: c.whatsappNumber || undefined,
              ruc: c.ruc || undefined,
              clientCode: mappedRole === 'cliente' ? c.clientCode || undefined : undefined,
              managerId: c.managerId || managerId,
              activa: c.activa !== false,
              licenciaActiva: c.licenciaActiva !== false,
              createdAt: toIsoString(c.createdAt),
              updatedAt: toIsoString(c.updatedAt),
            };
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

        // Backfill missing clientCodeProfiles entries so Gerente-created codes work immediately in catalog autofill
        const clientsWithCode = clients
          .filter((c) => c.role === 'cliente' && c.clientCode && isValidClientCodeFormat(normalizeClientCodeInput(c.clientCode)))
          .slice(0, 15);
        if (clientsWithCode.length > 0) {
          try {
            const missingProfiles = [];
            await Promise.all(
              clientsWithCode.map(async (c) => {
                const normalizedCode = normalizeClientCodeInput(c.clientCode);
                const codeHash = computeClientCodeProfileHash(normalizedCode);
                const existingCp = await firestoreRestGetDoc(`clientCodeProfiles/${codeHash}`);
                if (!existingCp) {
                  missingProfiles.push({ c, normalizedCode, codeHash });
                }
              })
            );
            if (missingProfiles.length > 0) {
              const pinDocForBackfill = await firestoreRestGetDoc(`pinAccess/${managerCredHash}`);
              if (
                pinDocForBackfill &&
                pinDocForBackfill.role === 'gerente' &&
                pinDocForBackfill.activa !== false &&
                String(pinDocForBackfill.managerId || '') === managerId
              ) {
                const permitExp = new Date(Date.now() + 60_000);
                const permits = missingProfiles.map((m) =>
                  buildPinPermitWrite(`w_cp_${m.codeHash}`, managerCredHash, managerId, m.codeHash, 'write', permitExp)
                );
                const cpPermitCommit = await firestoreRestCommit(permits);
                if (cpPermitCommit.ok) {
                  const cpWrites = missingProfiles.map((m) => ({
                    path: `clientCodeProfiles/${m.codeHash}`,
                    data: buildClientCodeProfileData({
                      clientCode: m.normalizedCode,
                      customerName: m.c.nombre,
                      customerPhone: m.c.whatsappNumber,
                      ruc: m.c.ruc,
                      customerEmail: m.c.email,
                      ownerUid: 'public_whatsapp',
                      managerId,
                      managerOwnerEmail: pinDocForBackfill.ownerEmail,
                    }),
                    serverTimeFields: ['updatedAt'],
                  }));
                  await firestoreRestCommit(cpWrites).catch(() => {});
                }
              }
            }
          } catch {
            // Non-fatal backfill
          }
        }

        return sendJson(res, 200, { ok: true, clients, source: 'manager_directory' });
      }

      // Verify Gerente PIN record is still active in Firestore before issuing permits
      const pinDoc = await firestoreRestGetDoc(`pinAccess/${managerCredHash}`);
      if (
        !pinDoc ||
        pinDoc.role !== 'gerente' ||
        pinDoc.activa === false ||
        String(pinDoc.managerId || '') !== managerId
      ) {
        return sendJson(res, 403, {
          error: 'Tu cuenta de Gerente está pausada o su clave cambió. Vuelve a iniciar sesión.',
        });
      }

      const dirDoc = await firestoreRestGetDoc(`managerClientDirectories/${managerCredHash}`);
      const existingDirClients = Array.isArray(dirDoc?.clients) ? dirDoc.clients : [];

      if (req.method === 'POST' || req.method === 'PUT') {
        const body = await readJsonBody(req);
        const targetRole = body.role === 'personal' ? 'personal' : 'cliente';
        const roleLabel = targetRole === 'personal' ? 'personal' : 'cliente';
        const clientId = String(
          body.id || `${targetRole === 'personal' ? 'per' : 'cli'}_${crypto.randomUUID().slice(0, 8)}`
        ).replace(/[^a-zA-Z0-9_-]/g, '_');
        const nombre = String(body.nombre || '').trim().slice(0, 120);
        const username = String(body.username || '')
          .trim()
          .replace(/^@+/, '')
          .toLowerCase()
          .slice(0, 40);
        const pin = String(body.pin || body.accessPin || '').trim().slice(0, 64);
        const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
        const whatsappNumber = String(body.whatsappNumber || '').trim().slice(0, 24);
        const ruc = String(body.ruc || '').trim().slice(0, 32);
        const clientCode =
          targetRole === 'cliente'
            ? String(body.clientCode || '').trim().toUpperCase().slice(0, 24)
            : '';
        const activa = body.activa !== false;

        if (nombre.length < 2) {
          return sendJson(res, 400, { error: `Ingresa el nombre del ${roleLabel} (mín. 2 caracteres).` });
        }
        if (!username && !email) {
          return sendJson(res, 400, {
            error: `Ingresa un Usuario + Contraseña/PIN o un correo Google para el ${roleLabel}.`,
          });
        }
        if (username && !/^[a-z0-9._-]{3,40}$/.test(username)) {
          return sendJson(res, 400, {
            error: 'El usuario debe tener entre 3 y 40 caracteres (letras, números, punto o guion).',
          });
        }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { error: `El correo del ${roleLabel} no tiene un formato válido.` });
        }

        const existingClient = existingDirClients.find((c) => c && String(c.id) === clientId) || null;
        const effectivePin = pin || String(existingClient?.accessPin || '');
        if (username && effectivePin.length < 4) {
          return sendJson(res, 400, {
            error: `La contraseña o PIN del ${roleLabel} debe tener al menos 4 caracteres.`,
          });
        }

        let managerCompany = String(body.empresa || pinDoc.empresa || '').trim().slice(0, 120);
        if (!managerCompany) {
          const pubMgr = await firestoreRestGetDoc(`publicManagers/${managerId}`);
          if (pubMgr?.companyName) {
            managerCompany = String(pubMgr.companyName).trim().slice(0, 120);
          }
        }

        const hasValidEmail = Boolean(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
        const emailHash = hasValidEmail ? hashEmailSha256(email) : null;
        const oldEmailHash =
          existingClient?.email && existingClient.email !== email
            ? hashEmailSha256(String(existingClient.email).trim().toLowerCase())
            : null;

        const hasPinCreds = Boolean(username && effectivePin.length >= 4);
        const newCredHash = hasPinCreds ? computePinAccessId(targetRole, username, effectivePin) : null;
        const oldRole = existingClient?.role === 'personal' ? 'personal' : 'cliente';
        const oldCredHash =
          existingClient?.username && existingClient?.accessPin
            ? computePinAccessId(
                oldRole,
                String(existingClient.username),
                String(existingClient.accessPin)
              )
            : null;

        let personalWrappedOrderKey = null;
        let gerenteOrderKeyDoc = null;
        if (targetRole === 'personal' && newCredHash) {
          gerenteOrderKeyDoc = await firestoreRestGetDoc(`managerOrderKeys/${managerCredHash}`);
          if (gerenteOrderKeyDoc?.encryptedPrivateKey) {
            try {
              const pem = unwrapPrivateKeyForCredHash(
                gerenteOrderKeyDoc.encryptedPrivateKey,
                managerCredHash
              );
              personalWrappedOrderKey = wrapPrivateKeyForCredHash(pem, newCredHash);
            } catch {
              personalWrappedOrderKey = null;
            }
          }
        }

        const cleanClientCode =
          targetRole === 'cliente' && isValidClientCodeFormat(clientCode)
            ? normalizeClientCodeInput(clientCode)
            : '';
        const newCodeHash = cleanClientCode ? computeClientCodeProfileHash(cleanClientCode) : null;
        const oldRawCode =
          oldRole === 'cliente' && existingClient?.clientCode
            ? normalizeClientCodeInput(existingClient.clientCode)
            : '';
        const oldCodeHash =
          oldRawCode && isValidClientCodeFormat(oldRawCode)
            ? computeClientCodeProfileHash(oldRawCode)
            : null;

        const permitExpiresAt = new Date(Date.now() + 60_000);
        const permitWrites = [
          buildPinPermitWrite(`w_u_${clientId}`, managerCredHash, managerId, clientId, 'write', permitExpiresAt),
        ];
        if (newCodeHash) {
          permitWrites.push(
            buildPinPermitWrite(`w_cp_${newCodeHash}`, managerCredHash, managerId, newCodeHash, 'write', permitExpiresAt)
          );
        }
        if (oldCodeHash && oldCodeHash !== newCodeHash) {
          permitWrites.push(
            buildPinPermitWrite(`del_cp_${oldCodeHash}`, managerCredHash, managerId, oldCodeHash, 'delete', permitExpiresAt)
          );
        }
        if (newCredHash) {
          permitWrites.push(
            buildPinPermitWrite(`w_p_${newCredHash}`, managerCredHash, managerId, newCredHash, 'write', permitExpiresAt)
          );
          if (targetRole === 'cliente') {
            permitWrites.push(
              buildPinPermitWrite(`w_s_${newCredHash}`, managerCredHash, managerId, newCredHash, 'write', permitExpiresAt)
            );
          }
          if (targetRole === 'personal' && personalWrappedOrderKey && gerenteOrderKeyDoc?.inboxId) {
            permitWrites.push(
              buildPinPermitWrite(`w_ok_${newCredHash}`, managerCredHash, managerId, newCredHash, 'write', permitExpiresAt)
            );
          }
        }
        if (emailHash) {
          permitWrites.push(
            buildPinPermitWrite(`w_l_${emailHash}`, managerCredHash, managerId, emailHash, 'write', permitExpiresAt)
          );
        }
        if (oldCredHash && oldCredHash !== newCredHash) {
          permitWrites.push(
            buildPinPermitWrite(`del_p_${oldCredHash}`, managerCredHash, managerId, oldCredHash, 'delete', permitExpiresAt)
          );
          if (oldRole === 'cliente') {
            permitWrites.push(
              buildPinPermitWrite(`del_s_${oldCredHash}`, managerCredHash, managerId, oldCredHash, 'delete', permitExpiresAt)
            );
          } else if (oldRole === 'personal') {
            permitWrites.push(
              buildPinPermitWrite(`del_ok_${oldCredHash}`, managerCredHash, managerId, oldCredHash, 'delete', permitExpiresAt)
            );
          }
        }
        if (oldEmailHash && oldEmailHash !== emailHash) {
          permitWrites.push(
            buildPinPermitWrite(`del_l_${oldEmailHash}`, managerCredHash, managerId, oldEmailHash, 'delete', permitExpiresAt)
          );
        }

        const commit1 = await firestoreRestCommit(permitWrites);
        if (!commit1.ok) {
          return sendJson(res, 403, {
            error: `No se pudo autorizar el guardado de ${roleLabel} en Firestore (${commit1.error || 'permiso denegado'}).`,
          });
        }

        const pinManagerEmail =
          caller.email && caller.email.includes('@')
            ? caller.email.toLowerCase()
            : pinDoc.ownerEmail && String(pinDoc.ownerEmail).includes('@')
              ? String(pinDoc.ownerEmail).trim().toLowerCase()
              : '';

        const nowIso = new Date().toISOString();
        const createdAtIso = existingClient?.createdAt ? toIsoString(existingClient.createdAt) : nowIso;
        const usuarioData = {
          id: clientId,
          role: targetRole,
          ...(username ? { username } : {}),
          ...(effectivePin ? { accessPin: effectivePin } : {}),
          ...(hasValidEmail ? { email } : {}),
          nombre,
          ...(managerCompany ? { empresa: managerCompany } : {}),
          ...(whatsappNumber ? { whatsappNumber } : {}),
          ...(ruc ? { ruc } : {}),
          ...(clientCode ? { clientCode } : {}),
          managerId,
          ...(pinManagerEmail ? { managerOwnerEmail: pinManagerEmail } : {}),
          activa,
          licenciaActiva: activa,
        };

        const directoryClientEntry = {
          ...usuarioData,
          createdAt: createdAtIso,
          updatedAt: nowIso,
        };

        const nextDirClients = [
          directoryClientEntry,
          ...existingDirClients.filter((c) => c && String(c.id) !== clientId),
        ].slice(0, 500);

        const isEdit = Boolean(existingClient);
        const existingSnapDoc =
          newCredHash && targetRole === 'cliente'
            ? await firestoreRestGetDoc(`clientPortalSnapshots/${newCredHash}`)
            : null;
        const existingCodeProfile = newCodeHash
          ? await firestoreRestGetDoc(`clientCodeProfiles/${newCodeHash}`)
          : null;

        let preservedSnapshotOrders = Array.isArray(existingSnapDoc?.orders)
          ? existingSnapDoc.orders
          : [];
        if (newCredHash && targetRole === 'cliente') {
          const [codeOrdersDoc, decryptedOrders] = await Promise.all([
            cleanClientCode
              ? firestoreRestGetDoc(
                  `clientCodeOrders/${computeClientCodeOrdersHash(cleanClientCode)}`
                ).catch(() => null)
              : Promise.resolve(null),
            listDecryptedOrdersForStaff(managerCredHash).catch(() => []),
          ]);
          const matchedFromStaff = (Array.isArray(decryptedOrders) ? decryptedOrders : [])
            .filter((o) =>
              matchesClientOrder(o, {
                managerId,
                clientCode: cleanClientCode,
                email: hasValidEmail ? email : '',
                customerPhone: whatsappNumber,
                ruc,
              })
            )
            .map((o) => toOrderSummaryForPortal(o));
          preservedSnapshotOrders = mergePortalOrderLists(
            preservedSnapshotOrders,
            Array.isArray(codeOrdersDoc?.orders) ? codeOrdersDoc.orders : [],
            matchedFromStaff
          );
        }

        const buildTargetWrites = (treatUsuarioAsNew) => {
          const writes = [
            {
              path: `usuarios/${clientId}`,
              data: usuarioData,
              ...(treatUsuarioAsNew
                ? { serverTimeFields: ['createdAt', 'updatedAt'] }
                : {
                    updateMaskFields: [
                      'role',
                      'username',
                      'accessPin',
                      'email',
                      'nombre',
                      'empresa',
                      'whatsappNumber',
                      'ruc',
                      'clientCode',
                      'activa',
                      'licenciaActiva',
                    ],
                    serverTimeFields: ['updatedAt'],
                  }),
            },
            {
              path: `managerClientDirectories/${managerCredHash}`,
              data: {
                id: managerCredHash,
                managerId,
                clients: nextDirClients,
              },
              ...(dirDoc ? { updateMaskFields: ['clients'] } : {}),
              serverTimeFields: ['updatedAt'],
            },
          ];

          if (newCredHash) {
            writes.push({
              path: `pinAccess/${newCredHash}`,
              data: {
                id: newCredHash,
                role: targetRole,
                username,
                nombre,
                ...(managerCompany ? { empresa: managerCompany } : {}),
                managerId,
                ...(hasValidEmail ? { ownerEmail: email } : {}),
                ...(clientCode ? { clientCode } : {}),
                ...(whatsappNumber ? { whatsappNumber } : {}),
                ...(ruc ? { ruc } : {}),
                activa,
              },
              serverTimeFields: ['updatedAt'],
            });

            if (targetRole === 'cliente') {
              writes.push({
                path: `clientPortalSnapshots/${newCredHash}`,
                data: {
                  id: newCredHash,
                  managerId,
                  clientName: nombre,
                  ...(cleanClientCode ? { clientCode: cleanClientCode } : {}),
                  orders: preservedSnapshotOrders,
                },
                ...(existingSnapDoc
                  ? {
                      updateMaskFields: [
                        'managerId',
                        'clientName',
                        ...(cleanClientCode ? ['clientCode'] : []),
                        'orders',
                      ],
                    }
                  : {}),
                serverTimeFields: ['updatedAt'],
              });
            }

            if (targetRole === 'personal' && personalWrappedOrderKey && gerenteOrderKeyDoc?.inboxId) {
              writes.push({
                path: `managerOrderKeys/${newCredHash}`,
                data: {
                  id: newCredHash,
                  managerId,
                  inboxId: String(gerenteOrderKeyDoc.inboxId),
                  inboxPublicKey: String(gerenteOrderKeyDoc.inboxPublicKey),
                  encryptedPrivateKey: personalWrappedOrderKey,
                  directoryCredHash: managerCredHash,
                  statusOverrides:
                    gerenteOrderKeyDoc.statusOverrides &&
                    typeof gerenteOrderKeyDoc.statusOverrides === 'object'
                      ? gerenteOrderKeyDoc.statusOverrides
                      : {},
                },
                serverTimeFields: ['updatedAt'],
              });
            }
          }

          if (emailHash) {
            writes.push({
              path: `licencias/${emailHash}`,
              data: {
                id: emailHash,
                email,
                role: targetRole,
                activa,
                nombre,
                ...(managerCompany ? { empresa: managerCompany } : {}),
                managerId,
              },
              serverTimeFields: ['updatedAt'],
            });
          }

          if (oldCredHash && oldCredHash !== newCredHash) {
            writes.push({ deletePath: `pinAccess/${oldCredHash}` });
            if (oldRole === 'cliente') {
              writes.push({ deletePath: `clientPortalSnapshots/${oldCredHash}` });
            } else if (oldRole === 'personal') {
              writes.push({ deletePath: `managerOrderKeys/${oldCredHash}` });
            }
          }
          if (oldEmailHash && oldEmailHash !== emailHash) {
            writes.push({ deletePath: `licencias/${oldEmailHash}` });
          }

          if (newCodeHash && cleanClientCode) {
            const cpPayload = buildClientCodeProfileData({
              clientCode: cleanClientCode,
              customerName: nombre,
              customerPhone: whatsappNumber || existingCodeProfile?.customerPhone || '',
              ruc: ruc || existingCodeProfile?.ruc || '',
              customerEmail: hasValidEmail ? email : existingCodeProfile?.customerEmail,
              shippingAddress: existingCodeProfile?.shippingAddress,
              locationUrl: existingCodeProfile?.locationUrl,
              locationLat: existingCodeProfile?.locationLat,
              locationLng: existingCodeProfile?.locationLng,
              ownerUid: existingCodeProfile?.ownerUid || 'public_whatsapp',
              managerId: existingCodeProfile?.managerId || managerId,
              managerOwnerEmail: existingCodeProfile?.managerOwnerEmail || pinManagerEmail || undefined,
            });
            writes.push({
              path: `clientCodeProfiles/${newCodeHash}`,
              data: cpPayload,
              ...(existingCodeProfile
                ? {
                    updateMaskFields: [
                      'customerName',
                      'customerPhone',
                      'ruc',
                      ...(cpPayload.customerEmail ? ['customerEmail'] : []),
                      ...(cpPayload.shippingAddress ? ['shippingAddress'] : []),
                      ...(cpPayload.locationUrl ? ['locationUrl'] : []),
                      ...(cpPayload.locationLat !== undefined ? ['locationLat'] : []),
                      ...(cpPayload.locationLng !== undefined ? ['locationLng'] : []),
                      ...(existingCodeProfile.managerId && cpPayload.managerOwnerEmail
                        ? ['managerOwnerEmail']
                        : []),
                    ],
                  }
                : {}),
              serverTimeFields: ['updatedAt'],
            });
          }
          if (oldCodeHash && oldCodeHash !== newCodeHash) {
            writes.push({ deletePath: `clientCodeProfiles/${oldCodeHash}` });
          }

          return writes;
        };

        let commit2 = await firestoreRestCommit(buildTargetWrites(!isEdit));
        if (!commit2.ok && isEdit) {
          commit2 = await firestoreRestCommit(buildTargetWrites(true));
        }
        if (!commit2.ok) {
          return sendJson(res, 500, {
            error: `No se pudo guardar el ${roleLabel} en Firestore (${commit2.error || 'error al escribir'}).`,
          });
        }

        return sendJson(res, 200, {
          ok: true,
          client: directoryClientEntry,
          source: 'firestore_pin_manager',
        });
      }

      if (req.method === 'DELETE') {
        const clientId = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '_');
        if (!clientId) {
          return sendJson(res, 400, { error: 'Falta el id del registro.' });
        }
        const existingClient = existingDirClients.find((c) => c && String(c.id) === clientId) || null;
        const oldRole = existingClient?.role === 'personal' ? 'personal' : 'cliente';
        const permitExpiresAt = new Date(Date.now() + 60_000);
        const permitWrites = [
          buildPinPermitWrite(`del_u_${clientId}`, managerCredHash, managerId, clientId, 'delete', permitExpiresAt),
        ];

        const credHash =
          existingClient?.username && existingClient?.accessPin
            ? computePinAccessId(oldRole, String(existingClient.username), String(existingClient.accessPin))
            : null;
        const emailHash = existingClient?.email
          ? hashEmailSha256(String(existingClient.email).trim().toLowerCase())
          : null;

        const deleteCodeRaw =
          oldRole === 'cliente' && existingClient?.clientCode
            ? normalizeClientCodeInput(existingClient.clientCode)
            : '';
        const deleteCodeHash =
          deleteCodeRaw && isValidClientCodeFormat(deleteCodeRaw)
            ? computeClientCodeProfileHash(deleteCodeRaw)
            : null;

        if (credHash) {
          permitWrites.push(
            buildPinPermitWrite(`del_p_${credHash}`, managerCredHash, managerId, credHash, 'delete', permitExpiresAt)
          );
          if (oldRole === 'cliente') {
            permitWrites.push(
              buildPinPermitWrite(`del_s_${credHash}`, managerCredHash, managerId, credHash, 'delete', permitExpiresAt)
            );
          } else if (oldRole === 'personal') {
            permitWrites.push(
              buildPinPermitWrite(`del_ok_${credHash}`, managerCredHash, managerId, credHash, 'delete', permitExpiresAt)
            );
          }
        }
        if (emailHash) {
          permitWrites.push(
            buildPinPermitWrite(`del_l_${emailHash}`, managerCredHash, managerId, emailHash, 'delete', permitExpiresAt)
          );
        }
        if (deleteCodeHash) {
          permitWrites.push(
            buildPinPermitWrite(`del_cp_${deleteCodeHash}`, managerCredHash, managerId, deleteCodeHash, 'delete', permitExpiresAt)
          );
        }

        const commit1 = await firestoreRestCommit(permitWrites);
        if (!commit1.ok) {
          return sendJson(res, 403, {
            error: 'No se pudo autorizar la eliminación del registro en Firestore.',
          });
        }

        const nextDirClients = existingDirClients.filter((c) => c && String(c.id) !== clientId);
        const deleteWrites = [
          { deletePath: `usuarios/${clientId}` },
          {
            path: `managerClientDirectories/${managerCredHash}`,
            data: {
              id: managerCredHash,
              managerId,
              clients: nextDirClients,
            },
            ...(dirDoc ? { updateMaskFields: ['clients'] } : {}),
            serverTimeFields: ['updatedAt'],
          },
        ];
        if (credHash) {
          deleteWrites.push({ deletePath: `pinAccess/${credHash}` });
          if (oldRole === 'cliente') {
            deleteWrites.push({ deletePath: `clientPortalSnapshots/${credHash}` });
          } else if (oldRole === 'personal') {
            deleteWrites.push({ deletePath: `managerOrderKeys/${credHash}` });
          }
        }
        if (emailHash) {
          deleteWrites.push({ deletePath: `licencias/${emailHash}` });
        }
        if (deleteCodeHash) {
          deleteWrites.push({ deletePath: `clientCodeProfiles/${deleteCodeHash}` });
        }

        await firestoreRestCommit(deleteWrites);
        return sendJson(res, 200, { ok: true, id: clientId });
      }

      return sendJson(res, 405, { error: 'Método no permitido' });
    }

    // 3. Full Admin SDK path (Local Node or Vercel with Service Account configured)
    if (caller.role !== 'super_admin' && caller.role !== 'manager') {
      return sendJson(res, 403, { error: 'Solo un Gerente o Administrador puede gestionar clientes y personal.' });
    }

    // List clients and personal
    if (req.method === 'GET') {
      try {
        const snap = await adminFull.db.collection('usuarios').get();
        const clients = snap.docs
          .map((d) => {
            const data = d.data();
            const rawRole = String(data.role || 'cliente');
            return {
              id: String(data.id || d.id),
              role: rawRole === 'personal' ? 'personal' : rawRole === 'gerente' ? 'gerente' : 'cliente',
              username: data.username || undefined,
              accessPin: data.accessPin || undefined,
              email: data.email || undefined,
              nombre: String(data.nombre || (rawRole === 'personal' ? 'Personal' : 'Cliente')),
              empresa: data.empresa || undefined,
              whatsappNumber: data.whatsappNumber || undefined,
              ruc: data.ruc || undefined,
              clientCode: data.clientCode || undefined,
              managerId: data.managerId || undefined,
              managerUid: data.managerUid || undefined,
              managerOwnerEmail: data.managerOwnerEmail || undefined,
              activa: data.activa !== false,
              licenciaActiva: data.licenciaActiva !== false,
              createdAt: toIsoString(data.createdAt),
              updatedAt: toIsoString(data.updatedAt),
            };
          })
          .filter((u) => {
            if (u.role !== 'cliente' && u.role !== 'personal') return false;
            if (caller.role === 'manager') {
              if (caller.managerId) return u.managerId === caller.managerId;
            }
            return true;
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

        return sendJson(res, 200, { ok: true, clients });
      } catch (err) {
        return sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'No se pudieron cargar los registros.',
        });
      }
    }

    // Create or update client or personal
    if (req.method === 'POST' || req.method === 'PUT') {
      const body = await readJsonBody(req);
      const targetRole =
        (caller.role === 'super_admin' || caller.role === 'manager') && body.role === 'personal'
          ? 'personal'
          : 'cliente';
      const roleLabel = targetRole === 'personal' ? 'personal' : 'cliente';
      const clientId = String(
        body.id || `${targetRole === 'personal' ? 'per' : 'cli'}_${crypto.randomUUID().slice(0, 8)}`
      ).replace(/[^a-zA-Z0-9_-]/g, '_');
      const nombre = String(body.nombre || '').trim().slice(0, 120);
      const username = String(body.username || '').trim().replace(/^@+/, '').toLowerCase().slice(0, 40);
      const pin = String(body.pin || body.accessPin || '').trim().slice(0, 64);
      const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
      const whatsappNumber = String(body.whatsappNumber || '').trim().slice(0, 24);
      const ruc = String(body.ruc || '').trim().slice(0, 32);
      const clientCode =
        targetRole === 'cliente'
          ? String(body.clientCode || '').trim().toUpperCase().slice(0, 24)
          : '';
      const targetManagerId =
        caller.role === 'manager' ? caller.managerId : String(body.managerId || '').trim() || undefined;
      const activa = body.activa !== false;

      if (nombre.length < 2) {
        return sendJson(res, 400, { error: `Ingresa el nombre del ${roleLabel} (mín. 2 caracteres).` });
      }
      if (!username && !email) {
        return sendJson(res, 400, {
          error: `Ingresa un Usuario + Contraseña/PIN o un correo Google para el ${roleLabel}.`,
        });
      }
      if (username && !/^[a-z0-9._-]{3,40}$/.test(username)) {
        return sendJson(res, 400, {
          error: 'El usuario debe tener entre 3 y 40 caracteres (letras, números, punto o guion).',
        });
      }

      const userRef = adminFull.db.collection('usuarios').doc(clientId);
      const existingSnap = await userRef.get();
      const existingData = existingSnap.exists ? existingSnap.data() : null;
      if (
        existingData &&
        caller.role === 'manager' &&
        ((existingData.role !== 'cliente' && existingData.role !== 'personal') ||
          (caller.managerId && existingData.managerId && existingData.managerId !== caller.managerId))
      ) {
        return sendJson(res, 403, { error: 'No tienes permiso para modificar registros de otra sucursal.' });
      }

      const effectivePin = pin || existingData?.accessPin || '';
      if (username && effectivePin.length < 4) {
        return sendJson(res, 400, {
          error: `La contraseña o PIN del ${roleLabel} debe tener al menos 4 caracteres.`,
        });
      }

      const now = new Date();
      let managerCompany = String(body.empresa || '').trim().slice(0, 120);
      if (!managerCompany && targetManagerId) {
        const mgrDoc = await adminFull.db.collection('managers').doc(targetManagerId).get();
        if (mgrDoc.exists) {
          managerCompany = String(mgrDoc.data()?.companyName || '');
        }
      }

      const usuarioDoc = {
        id: clientId,
        role: targetRole,
        ...(username ? { username } : {}),
        ...(effectivePin ? { accessPin: effectivePin } : {}),
        ...(email ? { email } : {}),
        nombre,
        ...(managerCompany ? { empresa: managerCompany } : {}),
        ...(whatsappNumber ? { whatsappNumber } : {}),
        ...(ruc ? { ruc } : {}),
        ...(clientCode ? { clientCode } : {}),
        ...(targetManagerId ? { managerId: targetManagerId } : {}),
        ...(caller.uid ? { managerUid: caller.uid } : {}),
        ...(caller.email && caller.email.includes('@') ? { managerOwnerEmail: caller.email.toLowerCase() } : {}),
        activa,
        licenciaActiva: activa,
        createdAt: existingData?.createdAt || now,
        updatedAt: now,
      };
      await userRef.set(usuarioDoc, { merge: true });

      if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        const emailHash = hashEmailSha256(email);
        await adminFull.db.collection('licencias').doc(emailHash).set({
          id: emailHash,
          email,
          role: targetRole,
          activa,
          nombre,
          ...(managerCompany ? { empresa: managerCompany } : {}),
          ...(targetManagerId ? { managerId: targetManagerId } : {}),
          ...(caller.uid ? { managerUid: caller.uid } : {}),
          ...(caller.email && caller.email.includes('@')
            ? { managerOwnerEmail: caller.email.toLowerCase() }
            : {}),
          updatedAt: now,
        });
      }

      const oldRole = existingData?.role === 'personal' ? 'personal' : 'cliente';
      const oldCredHash =
        existingData?.username && existingData?.accessPin
          ? computePinAccessId(oldRole, String(existingData.username), String(existingData.accessPin))
          : null;

      if (username && effectivePin.length >= 4) {
        const credHash = computePinAccessId(targetRole, username, effectivePin);
        await adminFull.db.collection('pinAccess').doc(credHash).set({
          id: credHash,
          role: targetRole,
          username,
          nombre,
          ...(managerCompany ? { empresa: managerCompany } : {}),
          ...(targetManagerId ? { managerId: targetManagerId } : {}),
          ...(email ? { ownerEmail: email } : {}),
          ...(clientCode ? { clientCode } : {}),
          ...(whatsappNumber ? { whatsappNumber } : {}),
          ...(ruc ? { ruc } : {}),
          activa,
          updatedAt: now,
        });

        if (targetRole === 'cliente') {
          const snapRef = adminFull.db.collection('clientPortalSnapshots').doc(credHash);
          const cleanCode = normalizeClientCodeClean(clientCode);
          const [existingPortalSnap, codeOrdersSnap, candidateOrdersSnap] = await Promise.all([
            snapRef.get().catch(() => null),
            cleanCode
              ? adminFull.db
                  .collection('clientCodeOrders')
                  .doc(computeClientCodeOrdersHash(cleanCode))
                  .get()
                  .catch(() => null)
              : Promise.resolve(null),
            targetManagerId
              ? adminFull.db
                  .collection('orders')
                  .where('managerId', '==', String(targetManagerId))
                  .get()
                  .catch(() => null)
              : adminFull.db.collection('orders').limit(200).get().catch(() => null),
          ]);

          const matchedRawDocs = [];
          if (candidateOrdersSnap && !candidateOrdersSnap.empty) {
            for (const oDoc of candidateOrdersSnap.docs) {
              const d = oDoc.data();
              if (
                matchesClientOrder(d, {
                  managerId: targetManagerId,
                  clientCode: cleanCode,
                  email,
                  customerPhone: whatsappNumber,
                  ruc,
                })
              ) {
                matchedRawDocs.push({ id: oDoc.id, data: d });
              }
            }
          }

          let matchedSummaries = [];
          if (matchedRawDocs.length > 0) {
            const productsSnap = await adminFull.db.collection('products').get().catch(() => null);
            const productsMap = new Map();
            if (productsSnap) {
              for (const pDoc of productsSnap.docs) {
                const p = pDoc.data();
                productsMap.set(String(p.id || pDoc.id), {
                  name: String(p.name || pDoc.id),
                  imageUrl: String(
                    p.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
                  ),
                  priceCents: Number(p.priceCents || 0),
                });
              }
            }
            let mgrMeta = null;
            if (targetManagerId) {
              const mSnap = await adminFull.db
                .collection('publicManagers')
                .doc(String(targetManagerId))
                .get()
                .catch(() => null);
              if (mSnap && mSnap.exists) mgrMeta = mSnap.data();
            }
            matchedSummaries = matchedRawDocs.map((entry) =>
              toOrderSummaryForPortal(
                buildAdminPortalOrderSummary(entry.data, entry.id, productsMap, mgrMeta, null)
              )
            );
          }

          const existingOrders =
            existingPortalSnap && existingPortalSnap.exists && Array.isArray(existingPortalSnap.data()?.orders)
              ? existingPortalSnap.data().orders
              : [];
          const codeOrders =
            codeOrdersSnap && codeOrdersSnap.exists && Array.isArray(codeOrdersSnap.data()?.orders)
              ? codeOrdersSnap.data().orders
              : [];
          const mergedPortalOrders = mergePortalOrderLists(
            existingOrders,
            codeOrders,
            matchedSummaries
          );

          await snapRef.set(
            {
              id: credHash,
              ...(targetManagerId ? { managerId: targetManagerId } : {}),
              ...(caller.uid ? { managerUid: caller.uid } : {}),
              ...(caller.email && caller.email.includes('@')
                ? { managerOwnerEmail: caller.email.toLowerCase() }
                : {}),
              clientName: nombre,
              ...(cleanCode ? { clientCode: cleanCode } : {}),
              orders: mergedPortalOrders,
              updatedAt: now,
            },
            { merge: true }
          );
        }

        if (oldCredHash && oldCredHash !== credHash) {
          await adminFull.db.collection('pinAccess').doc(oldCredHash).delete().catch(() => {});
          if (oldRole === 'cliente') {
            await adminFull.db.collection('clientPortalSnapshots').doc(oldCredHash).delete().catch(() => {});
          }
        }
      }

      if (targetRole === 'cliente' && clientCode && isValidClientCodeFormat(normalizeClientCodeInput(clientCode))) {
        const cleanCode = normalizeClientCodeInput(clientCode);
        const codeHash = computeClientCodeProfileHash(cleanCode);
        const cpRef = adminFull.db.collection('clientCodeProfiles').doc(codeHash);
        const cpSnap = await cpRef.get().catch(() => null);
        const existingCp = cpSnap && cpSnap.exists ? cpSnap.data() : null;
        await cpRef
          .set(
            {
              ...buildClientCodeProfileData({
                clientCode: cleanCode,
                customerName: nombre,
                customerPhone: whatsappNumber,
                ruc,
                customerEmail: email || existingCp?.customerEmail,
                shippingAddress: existingCp?.shippingAddress,
                locationUrl: existingCp?.locationUrl,
                locationLat: existingCp?.locationLat,
                locationLng: existingCp?.locationLng,
                ownerUid: existingCp?.ownerUid || 'public_whatsapp',
                managerId: existingCp?.managerId || targetManagerId,
                managerUid: existingCp?.managerUid || caller.uid,
                managerOwnerEmail:
                  existingCp?.managerOwnerEmail ||
                  (caller.email && caller.email.includes('@') ? caller.email.toLowerCase() : undefined),
              }),
              updatedAt: now,
            },
            { merge: true }
          )
          .catch(() => {});
      }

      return sendJson(res, 200, {
        ok: true,
        client: {
          ...usuarioDoc,
          createdAt: toIsoString(usuarioDoc.createdAt),
          updatedAt: now.toISOString(),
        },
      });
    }

    // Delete client or personal
    if (req.method === 'DELETE') {
      const clientId = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!clientId) {
        return sendJson(res, 400, { error: 'Falta el id del registro.' });
      }
      const snap = await adminFull.db.collection('usuarios').doc(clientId).get();
      if (snap.exists) {
        const d = snap.data();
        if (
          caller.role === 'manager' &&
          ((d?.role !== 'cliente' && d?.role !== 'personal') ||
            (caller.managerId && d?.managerId !== caller.managerId))
        ) {
          return sendJson(res, 403, { error: 'No puedes eliminar registros de otro comercio.' });
        }
        if (d?.email) {
          await adminFull.db
            .collection('licencias')
            .doc(hashEmailSha256(String(d.email)))
            .delete()
            .catch(() => {});
        }
        if (d?.username && d?.accessPin) {
          const deleteRole = d?.role === 'personal' ? 'personal' : 'cliente';
          const credHash = computePinAccessId(deleteRole, String(d.username), String(d.accessPin));
          await adminFull.db.collection('pinAccess').doc(credHash).delete().catch(() => {});
          if (deleteRole === 'cliente') {
            await adminFull.db
              .collection('clientPortalSnapshots')
              .doc(credHash)
              .delete()
              .catch(() => {});
          }
        }
        if (d?.role === 'cliente' && d?.clientCode && isValidClientCodeFormat(normalizeClientCodeInput(d.clientCode))) {
          const deleteCodeHash = computeClientCodeProfileHash(normalizeClientCodeInput(d.clientCode));
          await adminFull.db.collection('clientCodeProfiles').doc(deleteCodeHash).delete().catch(() => {});
        }
        await adminFull.db.collection('usuarios').doc(clientId).delete();
      }
      return sendJson(res, 200, { ok: true, id: clientId });
    }

    return sendJson(res, 405, { error: 'Método no permitido' });
  } catch (err) {
    return sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Error interno en gestión de clientes.',
    });
  }
}

