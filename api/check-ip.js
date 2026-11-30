import {
  getClientIp,
  getIpSecurityStatus,
  ipToDocId,
  unlockIpRecord,
  verifyAdminCaller,
} from './_firebase.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  try {
    if (req.method === 'GET') {
      const ip = getClientIp(req);
      const status = await getIpSecurityStatus(ip);
      res.status(200).json(status);
      return;
    }

    if (req.method === 'DELETE') {
      const admin = await verifyAdminCaller(req.headers.authorization);
      if (!admin) {
        res.status(403).json({ error: 'Solo el Administrador General puede desbloquear una IP.' });
        return;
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
      res.status(200).json({ ok: true, ipDocId: targetDocId });
      return;
    }

    res.status(405).json({ error: 'Método no permitido' });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Error interno al verificar la IP.',
    });
  }
}
