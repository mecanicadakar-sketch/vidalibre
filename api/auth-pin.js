import {
  computePinAccessId,
  firestoreRestGetDoc,
  getClientIp,
  getFirebaseAdminFull,
  getIpSecurityStatus,
  readJsonBody,
  recordFailedIpAttempt,
  resetIpAttempts,
  sendJson,
  signSessionToken,
} from './_firebase.js';

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Método no permitido' });
    }

    const ip = getClientIp(req);
    const ipStatus = await getIpSecurityStatus(ip);

    if (ipStatus.bloqueado) {
      return sendJson(res, 423, {
        error: `Acceso bloqueado para la IP ${ip} durante ${ipStatus.minutosRestantes} min tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`,
        ...ipStatus,
      });
    }

    const body = await readJsonBody(req);
    const role = body.role === 'personal' ? 'personal' : 'gerente';
    const username = String(body.username || '').trim().replace(/^@+/, '').toLowerCase();
    const pin = String(body.pin || '').trim();

    if (!/^[a-z0-9._-]{3,40}$/.test(username) || pin.length < 4 || pin.length > 128) {
      return sendJson(res, 400, {
        error:
          'Ingresa un usuario válido (mín. 3 caracteres) y un PIN/clave válido (mín. 4 caracteres).',
        ...ipStatus,
      });
    }

    const credHash = computePinAccessId(role, username, pin);
    let matched = null;

    // 1. Try Firebase Admin SDK (only if service account env vars are configured in Vercel)
    const adminFull = await getFirebaseAdminFull();
    if (adminFull) {
      try {
        const pinSnap = await adminFull.db.collection('pinAccess').doc(credHash).get();
        if (pinSnap.exists) {
          matched = pinSnap.data();
        } else if (role === 'gerente') {
          const mgrQuery = await adminFull.db
            .collection('managers')
            .where('username', '==', username)
            .limit(1)
            .get();
          if (!mgrQuery.empty) {
            const mgr = mgrQuery.docs[0].data();
            if (mgr?.pinHash && mgr.pinHash === credHash) {
              matched = {
                role: 'gerente',
                username,
                managerId: mgr.id,
                nombre: mgr.managerName,
                empresa: mgr.companyName,
                ownerEmail: mgr.ownerEmail || '',
                activa: mgr.active !== false,
              };
            }
          }
        }
      } catch {
        matched = null;
      }
    }

    // 2. Zero-config Starter Tier fallback via keyed single-doc Firestore REST lookup
    if (!matched) {
      matched = await firestoreRestGetDoc(`pinAccess/${credHash}`);
    }

    if (!matched) {
      const nextStatus = await recordFailedIpAttempt(ip);
      const remaining = Math.max(0, nextStatus.maxIntentos - nextStatus.intentos);
      return sendJson(res, nextStatus.bloqueado ? 423 : 401, {
        error: nextStatus.bloqueado
          ? `IP ${ip} bloqueada por 15 minutos tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`
          : `Usuario o PIN incorrectos para ${role === 'personal' ? 'Personal' : 'Gerente'}. Te quedan ${remaining} intento(s).`,
        ...nextStatus,
      });
    }

    if (matched.activa === false) {
      return sendJson(res, 403, {
        error: 'Esta licencia/cuenta está pausada. Contacta al Administrador General.',
        ...ipStatus,
      });
    }

    await resetIpAttempts(ip);

    // Hydrate manager details if managerId exists
    let managerProfile = null;
    if (matched.managerId) {
      if (adminFull) {
        try {
          const mSnap = await adminFull.db
            .collection('managers')
            .doc(String(matched.managerId))
            .get();
          if (mSnap.exists) managerProfile = mSnap.data();
        } catch {
          // Fallback to publicManagers
        }
      }
      if (!managerProfile) {
        managerProfile = await firestoreRestGetDoc(`publicManagers/${String(matched.managerId)}`);
      }
    }

    let firebaseCustomToken = null;
    const uid = `pin_${role}_${username}`;
    if (adminFull) {
      try {
        firebaseCustomToken = await adminFull.auth.createCustomToken(uid, {
          role,
          managerId: matched.managerId || null,
        });
      } catch {
        firebaseCustomToken = null;
      }
    }

    const mappedRole = role === 'personal' ? 'personal' : 'manager';
    const token = signSessionToken({
      role: mappedRole,
      staffRole: role,
      username,
      uid,
      nombre: matched.nombre || username,
      empresa: matched.empresa || managerProfile?.companyName || 'Vida Libre',
      managerId: matched.managerId || undefined,
      email: matched.ownerEmail || `@${username}`,
    });

    return sendJson(res, 200, {
      ok: true,
      token,
      role: mappedRole,
      staffRole: role,
      email: matched.ownerEmail || `@${username}`,
      nombre: matched.nombre || username,
      empresa: matched.empresa || managerProfile?.companyName || 'Vida Libre',
      managerId: matched.managerId || null,
      manager: managerProfile
        ? {
            id: String(managerProfile.id || matched.managerId),
            username,
            ownerEmail: matched.ownerEmail || undefined,
            managerName: String(managerProfile.managerName || matched.nombre || username),
            companyName: String(managerProfile.companyName || matched.empresa || 'Sucursal'),
            companyRuc: managerProfile.companyRuc || undefined,
            logoUrl: managerProfile.logoUrl || undefined,
            whatsappNumber: String(managerProfile.whatsappNumber || '+595975635770'),
            paymentAlias: managerProfile.paymentAlias || undefined,
            bankName: managerProfile.bankName || undefined,
            bankAccountNumber: managerProfile.bankAccountNumber || undefined,
            bankAccountHolder: managerProfile.bankAccountHolder || undefined,
            active: managerProfile.active !== false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
        : null,
      firebaseCustomToken,
      ipStatus: {
        ip,
        intentos: 0,
        maxIntentos: 3,
        bloqueado: false,
        bloqueadoHasta: null,
        minutosRestantes: 0,
      },
    });
  } catch (err) {
    return sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Error interno al validar Usuario y PIN.',
    });
  }
}
