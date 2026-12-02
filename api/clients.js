import crypto from 'node:crypto';
import {
  computePinAccessId,
  firestoreRestGetDoc,
  getFirebaseAdminFull,
  hashEmailSha256,
  readJsonBody,
  sendJson,
  verifyAnySessionCaller,
} from './_firebase.js';

function normalizeDigits(raw) {
  return String(raw || '').replace(/[^\d]/g, '');
}

function toIsoString(val) {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') return val;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  return new Date().toISOString();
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

export default async function handler(req, res) {
  try {
    const caller = await verifyAnySessionCaller(req.headers?.authorization);
    if (!caller) {
      return sendJson(res, 401, { error: 'Sesión requerida para consultar clientes o pedidos.' });
    }

    const urlObj = new URL(req.url || '/api/clients', 'http://localhost');
    const action = urlObj.searchParams.get('action') || '';
    const adminFull = await getFirebaseAdminFull();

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
                imageUrl:
                  prod?.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg',
                unitPriceCents,
                quantity: qty,
                lineTotalCents: unitPriceCents * qty,
              });
              return `${qty}× ${name}`;
            });
            matched.push({
              id: String(d.id || docSnap.id),
              orderCode: String(d.orderCode || docSnap.id),
              clientCode: d.clientCode || undefined,
              customerName: String(d.customerName || caller.nombre || 'Cliente'),
              customerPhone: d.customerPhone || caller.customerPhone || undefined,
              ruc: d.ruc || caller.ruc || undefined,
              customerEmail: d.customerEmail || undefined,
              shippingAddress: d.shippingAddress || undefined,
              totalCents: Number(d.totalCents || 0),
              currency: String(d.currency || 'USD'),
              status: String(d.status || 'pending_payment'),
              paymentStatus: String(d.paymentStatus || 'unpaid'),
              paymentMethod: String(d.paymentMethod || 'whatsapp_transfer'),
              itemsSummary: summaryParts.join(', ') || 'Pedido del catálogo',
              items,
              managerId: d.managerId || undefined,
              managerCompany: managerMeta?.companyName || caller.empresa || undefined,
              managerWhatsapp: managerMeta?.whatsappNumber || undefined,
              createdAt: toIsoString(d.createdAt),
              updatedAt: toIsoString(d.updatedAt),
            });
          }

          matched.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          return sendJson(res, 200, { ok: true, orders: matched.slice(0, 50), source: 'firestore_admin' });
        } catch {
          // Fall through to snapshot lookup
        }
      }

      if (caller.credHash && /^[a-f0-9]{64}$/.test(caller.credHash)) {
        const snapDoc = await firestoreRestGetDoc(`clientPortalSnapshots/${caller.credHash}`);
        const orders = Array.isArray(snapDoc?.orders) ? snapDoc.orders : [];
        return sendJson(res, 200, { ok: true, orders, source: 'snapshot' });
      }

      return sendJson(res, 200, { ok: true, orders: [], source: 'client_sdk_fallback' });
    }

    // Only Super Admin or Gerente can list/create/update/delete client records
    if (
      caller.role === 'personal' ||
      (caller.kind === 'session_token' && caller.role !== 'super_admin' && caller.role !== 'manager')
    ) {
      return sendJson(res, 403, { error: 'Solo un Gerente o Administrador puede gestionar clientes.' });
    }

    if (!adminFull) {
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, clients: [], requiresClientSdk: true });
      }
      return sendJson(res, 403, {
        error:
          'Inicia sesión con Google como Gerente o Administrador para guardar clientes directamente en Firestore.',
        requiresGoogleSession: true,
      });
    }

    if (caller.role !== 'super_admin' && caller.role !== 'manager') {
      return sendJson(res, 403, { error: 'Solo un Gerente o Administrador puede gestionar clientes.' });
    }

    // 2. List clients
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
              if (u.role !== 'cliente') return false;
              if (caller.managerId) return u.managerId === caller.managerId;
            }
            return true;
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

        return sendJson(res, 200, { ok: true, clients });
      } catch (err) {
        return sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'No se pudieron cargar los clientes.',
        });
      }
    }

    // 3. Create or update client
    if (req.method === 'POST' || req.method === 'PUT') {

      const body = await readJsonBody(req);
      const targetRole =
        caller.role === 'super_admin' && body.role === 'personal' ? 'personal' : 'cliente';
      const clientId = String(
        body.id || `${targetRole === 'personal' ? 'per' : 'cli'}_${crypto.randomUUID().slice(0, 8)}`
      ).replace(/[^a-zA-Z0-9_-]/g, '_');
      const nombre = String(body.nombre || '').trim().slice(0, 120);
      const username = String(body.username || '').trim().replace(/^@+/, '').toLowerCase().slice(0, 40);
      const pin = String(body.pin || body.accessPin || '').trim().slice(0, 64);
      const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
      const whatsappNumber = String(body.whatsappNumber || '').trim().slice(0, 24);
      const ruc = String(body.ruc || '').trim().slice(0, 32);
      const clientCode = String(body.clientCode || '').trim().toUpperCase().slice(0, 24);
      const targetManagerId =
        caller.role === 'manager' ? caller.managerId : String(body.managerId || '').trim() || undefined;
      const activa = body.activa !== false;

      if (nombre.length < 2) {
        return sendJson(res, 400, { error: 'Ingresa el nombre del cliente (mín. 2 caracteres).' });
      }
      if (!username && !email) {
        return sendJson(res, 400, {
          error: 'Ingresa un Usuario + Contraseña/PIN o un correo Google para el cliente.',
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
        caller.managerId &&
        existingData.managerId &&
        existingData.managerId !== caller.managerId
      ) {
        return sendJson(res, 403, { error: 'No tienes permiso para modificar clientes de otra sucursal.' });
      }

      const effectivePin = pin || existingData?.accessPin || '';
      if (username && effectivePin.length < 4) {
        return sendJson(res, 400, {
          error: 'La contraseña o PIN del cliente debe tener al menos 4 caracteres.',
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
          await adminFull.db
            .collection('clientPortalSnapshots')
            .doc(credHash)
            .set(
              {
                id: credHash,
                ...(targetManagerId ? { managerId: targetManagerId } : {}),
                ...(caller.uid ? { managerUid: caller.uid } : {}),
                ...(caller.email && caller.email.includes('@')
                  ? { managerOwnerEmail: caller.email.toLowerCase() }
                  : {}),
                clientName: nombre,
                ...(clientCode ? { clientCode } : {}),
                orders: [],
                updatedAt: now,
              },
              { merge: true }
            );
        }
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

    // 4. Delete client
    if (req.method === 'DELETE') {
      if (!adminFull) {
        return sendJson(res, 403, {
          error: 'Inicia sesión con Google para eliminar clientes en Firestore.',
          requiresGoogleSession: true,
        });
      }
      const clientId = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!clientId) {
        return sendJson(res, 400, { error: 'Falta el id del cliente.' });
      }
      const snap = await adminFull.db.collection('usuarios').doc(clientId).get();
      if (snap.exists) {
        const d = snap.data();
        if (caller.role === 'manager' && caller.managerId && d?.managerId !== caller.managerId) {
          return sendJson(res, 403, { error: 'No puedes eliminar clientes de otro comercio.' });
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
