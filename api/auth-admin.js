import {
  getClientIp,
  getFirebaseAdminFull,
  getIpSecurityStatus,
  readJsonBody,
  recordFailedIpAttempt,
  resetIpAttempts,
  safeEqualStrings,
  signSessionToken,
} from './_firebase.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  try {
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'Método no permitido' });
      return;
    }

    const ip = getClientIp(req);
    const ipStatus = await getIpSecurityStatus(ip);

    if (ipStatus.bloqueado) {
      res.status(423).json({
        error: `Acceso bloqueado para la IP ${ip} durante ${ipStatus.minutosRestantes} min tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`,
        ...ipStatus,
      });
      return;
    }

    const expectedUser = (process.env.ADMIN_USER || '').trim();
    const expectedPin = (process.env.ADMIN_PIN || '').trim();
    if (!expectedUser || !expectedPin) {
      res.status(503).json({
        error:
          'Configura las variables ADMIN_USER y ADMIN_PIN en Vercel (sin prefijo VITE_) para habilitar el acceso ADMIN por Usuario y PIN.',
        ...ipStatus,
      });
      return;
    }

    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().replace(/^@+/, '');
    const pin = String(body.pin || '').trim();

    if (!username || !pin) {
      res.status(400).json({ error: 'Ingresa el usuario y el PIN de administrador.', ...ipStatus });
      return;
    }

    const userMatches = safeEqualStrings(username.toLowerCase(), expectedUser.toLowerCase());
    const pinMatches = safeEqualStrings(pin, expectedPin);

    if (!userMatches || !pinMatches) {
      const nextStatus = await recordFailedIpAttempt(ip);
      const remaining = Math.max(0, nextStatus.maxIntentos - nextStatus.intentos);
      res.status(nextStatus.bloqueado ? 423 : 401).json({
        error: nextStatus.bloqueado
          ? `IP ${ip} bloqueada por 15 minutos tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`
          : `Credenciales de Administrador incorrectas. Te quedan ${remaining} intento(s) antes del bloqueo.`,
        ...nextStatus,
      });
      return;
    }

    await resetIpAttempts(ip);

    let firebaseCustomToken = null;
    const adminFull = getFirebaseAdminFull();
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

    const token = signSessionToken({
      role: 'super_admin',
      username: expectedUser,
      email: 'mecanicadakar@gmail.com',
    });

    res.status(200).json({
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
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Error interno en validación de administrador.',
    });
  }
}
