import {
  computePinAccessId,
  getClientIp,
  getFirebaseAdminFull,
  getIpSecurityStatus,
  readJsonBody,
  recordFailedIpAttempt,
  resetIpAttempts,
  safeEqualStrings,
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

    const expectedUser = (process.env.ADMIN_USER || '').trim();
    const expectedPin = (process.env.ADMIN_PIN || '').trim();
    if (!expectedUser || !expectedPin) {
      return sendJson(res, 503, {
        error:
          'Configura las variables ADMIN_USER y ADMIN_PIN en Vercel (sin prefijo VITE_) para habilitar el acceso ADMIN por Usuario y PIN.',
        ...ipStatus,
      });
    }

    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().replace(/^@+/, '');
    const pin = String(body.pin || '').trim();

    if (!username || !pin) {
      return sendJson(res, 400, {
        error: 'Ingresa el usuario y el PIN de administrador.',
        ...ipStatus,
      });
    }

    const userMatches = safeEqualStrings(username.toLowerCase(), expectedUser.toLowerCase());
    const pinMatches = safeEqualStrings(pin, expectedPin);

    if (!userMatches || !pinMatches) {
      const nextStatus = await recordFailedIpAttempt(ip);
      const remaining = Math.max(0, nextStatus.maxIntentos - nextStatus.intentos);
      return sendJson(res, nextStatus.bloqueado ? 423 : 401, {
        error: nextStatus.bloqueado
          ? `IP ${ip} bloqueada por 15 minutos tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`
          : `Credenciales de Administrador incorrectas. Te quedan ${remaining} intento(s) antes del bloqueo.`,
        ...nextStatus,
      });
    }

    await resetIpAttempts(ip);

    let firebaseCustomToken = null;
    const adminFull = await getFirebaseAdminFull();
    if (adminFull) {
      try {
        firebaseCustomToken = await adminFull.auth.createCustomToken('vidalibre_env_admin', {
          role: 'super_admin',
          adminAccess: true,
        });
      } catch {
        firebaseCustomToken = null;
      }
    }

    const adminCredHash = computePinAccessId('admin', expectedUser, expectedPin);

    const token = signSessionToken({
      role: 'super_admin',
      username: expectedUser,
      email: 'mecanicadakar@gmail.com',
      credHash: adminCredHash,
    });

    return sendJson(res, 200, {
      ok: true,
      token,
      role: 'super_admin',
      email: 'mecanicadakar@gmail.com',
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
      error: err instanceof Error ? err.message : 'Error interno en validación de administrador.',
    });
  }
}
