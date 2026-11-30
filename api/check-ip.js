import {
  getClientIp,
  getIpSecurityStatus,
  ipToDocId,
  sendJson,
  unlockIpRecord,
  verifyAdminCaller,
} from './_firebase.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const ip = getClientIp(req);
      const status = await getIpSecurityStatus(ip);
      return sendJson(res, 200, status);
    }

    if (req.method === 'DELETE') {
      const admin = await verifyAdminCaller(req.headers?.authorization);
      if (!admin) {
        return sendJson(res, 403, {
          error: 'Solo el Administrador General puede desbloquear una IP.',
        });
      }

      const urlObj = new URL(req.url || '/', 'http://localhost');
      const qIpDocId =
        typeof req.query?.ipDocId === 'string'
          ? req.query.ipDocId
          : urlObj.searchParams.get('ipDocId');
      const qIp =
        typeof req.query?.ip === 'string' ? req.query.ip : urlObj.searchParams.get('ip');

      const targetDocId =
        typeof qIpDocId === 'string' && /^[a-zA-Z0-9_-]{3,90}$/.test(qIpDocId)
          ? qIpDocId
          : typeof qIp === 'string' && qIp.trim()
            ? ipToDocId(qIp.trim())
            : ipToDocId(getClientIp(req));

      await unlockIpRecord(targetDocId, admin.rawToken);
      return sendJson(res, 200, { ok: true, ipDocId: targetDocId });
    }

    return sendJson(res, 405, { error: 'Método no permitido' });
  } catch (err) {
    return sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Error interno al verificar la IP.',
    });
  }
}
