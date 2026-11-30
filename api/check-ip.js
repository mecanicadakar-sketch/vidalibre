import {
  getClientIp,
  getIpSecurityStatus,
  ipToDocId,
  unlockIpRecord,
  verifyAdminCaller,
} from './_firebase.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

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
    const targetDocId =
      typeof req.query?.ipDocId === 'string' && /^[a-zA-Z0-9_-]{3,90}$/.test(req.query.ipDocId)
        ? req.query.ipDocId
        : typeof req.query?.ip === 'string' && req.query.ip.trim()
          ? ipToDocId(req.query.ip.trim())
          : ipToDocId(getClientIp(req));

    await unlockIpRecord(targetDocId, admin.rawToken);
    res.status(200).json({ ok: true, ipDocId: targetDocId });
    return;
  }

  res.status(405).json({ error: 'Método no permitido' });
}
