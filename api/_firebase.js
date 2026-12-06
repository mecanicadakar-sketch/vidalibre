import crypto from 'node:crypto';

const MAX_ATTEMPTS = 3;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const BOOTSTRAP_ADMIN_EMAIL = 'mecanicadakar@gmail.com';
const DEFAULT_FIREBASE_PROJECT_ID = 'project-bca7c627-a682-4fa4-b57';
const DEFAULT_FIRESTORE_DATABASE_ID = 'ai-studio-80102a28-c846-42d3-9b20-1f22cd225c4d';
const GOOGLE_SECURETOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

// In-memory fallback cache per serverless container in addition to Firestore
const memoryIpCache = new Map();
let cachedGoogleCerts = { certs: null, expiresAt: 0 };

export function sendJson(res, statusCode, payload) {
  try {
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    if (typeof res.status === 'function' && typeof res.json === 'function') {
      return res.status(statusCode).json(payload);
    }
    res.statusCode = statusCode;
    if (typeof res.end === 'function') {
      res.end(JSON.stringify(payload));
    }
  } catch {
    // Last-resort fallback
    try {
      res.statusCode = statusCode;
      res.end(JSON.stringify(payload));
    } catch {
      // Ignore closed stream
    }
  }
}

export function loadFirebaseAppletConfig() {
  return {
    projectId: (process.env.FIREBASE_PROJECT_ID || '').trim() || DEFAULT_FIREBASE_PROJECT_ID,
    databaseId: (process.env.FIREBASE_DATABASE_ID || '').trim() || DEFAULT_FIRESTORE_DATABASE_ID,
  };
}

export async function readJsonBody(req) {
  if (req?.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req?.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  if (Buffer.isBuffer(req?.body)) {
    try {
      return JSON.parse(req.body.toString('utf-8'));
    } catch {
      return {};
    }
  }
  if (
    req &&
    req.readableEnded !== true &&
    typeof req[Symbol.asyncIterator] === 'function'
  ) {
    try {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function getServiceAccountCredential() {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    try {
      return JSON.parse(rawJson);
    } catch {
      return null;
    }
  }
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  const cfg = loadFirebaseAppletConfig();
  if (clientEmail && privateKey && cfg.projectId) {
    return {
      project_id: cfg.projectId,
      client_email: clientEmail,
      private_key: privateKey,
    };
  }
  return null;
}

export async function getFirebaseAdminFull() {
  const sa = getServiceAccountCredential();
  if (!sa) return null;
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return null;
  try {
    const [{ initializeApp, getApps, cert }, { getAuth }, { getFirestore }] = await Promise.all([
      import('firebase-admin/app'),
      import('firebase-admin/auth'),
      import('firebase-admin/firestore'),
    ]);
    const appName = 'vidalibre-vercel-admin';
    const existing = getApps().find((a) => a.name === appName);
    const app =
      existing || initializeApp({ credential: cert(sa), projectId: cfg.projectId }, appName);
    return {
      auth: getAuth(app),
      db: getFirestore(app, cfg.databaseId),
      projectId: cfg.projectId,
      databaseId: cfg.databaseId,
    };
  } catch {
    return null;
  }
}

async function fetchGoogleSecureTokenCerts() {
  const now = Date.now();
  if (cachedGoogleCerts.certs && now < cachedGoogleCerts.expiresAt) {
    return cachedGoogleCerts.certs;
  }
  try {
    const res = await fetch(GOOGLE_SECURETOKEN_CERTS_URL, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return cachedGoogleCerts.certs || null;
    const certs = await res.json();
    const cc = res.headers.get('cache-control') || '';
    const match = cc.match(/max-age=(\d+)/i);
    const maxAgeSec = match ? Number(match[1]) : 3600;
    cachedGoogleCerts = {
      certs,
      expiresAt: now + Math.max(60, maxAgeSec) * 1000,
    };
    return certs;
  } catch {
    return cachedGoogleCerts.certs || null;
  }
}

async function verifyFirebaseIdTokenZeroConfig(idToken, expectedProjectId) {
  if (!idToken || typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    if (header?.alg !== 'RS256' || typeof header?.kid !== 'string') return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload?.exp !== 'number' || payload.exp <= nowSec) return null;
    if (typeof payload?.iat !== 'number' || payload.iat > nowSec + 300) return null;
    if (payload?.aud !== expectedProjectId) return null;
    if (payload?.iss !== `https://securetoken.google.com/${expectedProjectId}`) return null;
    if (typeof payload?.sub !== 'string' || !payload.sub.trim()) return null;

    const certs = await fetchGoogleSecureTokenCerts();
    const certPem = certs?.[header.kid];
    if (!certPem) return null;

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const sigBuf = Buffer.from(parts[2], 'base64url');
    if (!verifier.verify(certPem, sigBuf)) return null;

    return {
      uid: payload.sub,
      email: typeof payload.email === 'string' ? payload.email : '',
      email_verified: payload.email_verified === true,
    };
  } catch {
    return null;
  }
}

export function getClientIp(req) {
  const headers = req?.headers || {};
  const fwd = headers['x-forwarded-for'];
  let ip = '';
  if (typeof fwd === 'string' && fwd.trim()) {
    ip = fwd.split(',')[0].trim();
  } else if (Array.isArray(fwd) && fwd.length > 0) {
    ip = String(fwd[0]).split(',')[0].trim();
  } else if (typeof headers['x-real-ip'] === 'string') {
    ip = headers['x-real-ip'].trim();
  } else {
    ip = String(req?.socket?.remoteAddress || '127.0.0.1');
  }
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const clean = ip.slice(0, 64).trim();
  return clean.length >= 3 ? clean : '127.0.0.1';
}

export function ipToDocId(ip) {
  return `ip_${ip.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 80)}`;
}

function parseFirestoreValue(val) {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return String(val.stringValue ?? '');
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return String(val.timestampValue ?? '');
  if ('nullValue' in val) return null;
  if ('arrayValue' in val && val.arrayValue) {
    return Array.isArray(val.arrayValue.values)
      ? val.arrayValue.values.map(parseFirestoreValue)
      : [];
  }
  if ('mapValue' in val && val.mapValue) {
    const out = {};
    for (const [k, fv] of Object.entries(val.mapValue.fields || {})) {
      out[k] = parseFirestoreValue(fv);
    }
    return out;
  }
  return undefined;
}

function toFirestoreValue(v) {
  if (v === undefined) return undefined;
  if (v === null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number' && Number.isInteger(v)) return { integerValue: String(v) };
  if (typeof v === 'number') return { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) {
    const values = [];
    for (const item of v) {
      const fv = toFirestoreValue(item);
      if (fv !== undefined) values.push(fv);
    }
    return { arrayValue: { values } };
  }
  if (typeof v === 'object') {
    return { mapValue: { fields: toFirestoreFields(v) } };
  }
  return undefined;
}

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    const fv = toFirestoreValue(v);
    if (fv !== undefined) {
      fields[k] = fv;
    }
  }
  return fields;
}

export async function firestoreRestGetDoc(docPath, bearerToken) {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return null;
  const cleanPath = docPath.replace(/^\/+/, '');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents/${cleanPath}`;
  try {
    const headers = {};
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.fields) return null;
    const out = {};
    for (const [k, fv] of Object.entries(json.fields)) {
      out[k] = parseFirestoreValue(fv);
    }
    return out;
  } catch {
    return null;
  }
}

export async function firestoreRestRunQuery(collectionId, filters, bearerToken, limitCount = 200) {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return [];
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents:runQuery`;
  const structuredQuery = {
    from: [{ collectionId }],
    limit: Math.max(1, Math.min(500, Number(limitCount) || 200)),
  };
  if (Array.isArray(filters) && filters.length === 1) {
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: filters[0].field },
        op: filters[0].op || 'EQUAL',
        value: toFirestoreValue(filters[0].value),
      },
    };
  } else if (Array.isArray(filters) && filters.length > 1) {
    structuredQuery.where = {
      compositeFilter: {
        op: 'AND',
        filters: filters.map((f) => ({
          fieldFilter: {
            field: { fieldPath: f.field },
            op: f.op || 'EQUAL',
            value: toFirestoreValue(f.value),
          },
        })),
      },
    };
  }
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ structuredQuery }),
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    const docs = [];
    for (const row of rows) {
      if (!row?.document?.fields) continue;
      const docName = String(row.document.name || '');
      const docId = docName.split('/').pop() || '';
      const out = {};
      for (const [k, fv] of Object.entries(row.document.fields)) {
        out[k] = parseFirestoreValue(fv);
      }
      if (!out.id && docId) out.id = docId;
      docs.push(out);
    }
    return docs;
  } catch {
    return [];
  }
}

export async function firestoreRestPatchDoc(docPath, dataObj, bearerToken) {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return false;
  const cleanPath = docPath.replace(/^\/+/, '');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents/${cleanPath}`;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fields: toFirestoreFields(dataObj) }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function firestoreRestDeleteDoc(docPath, bearerToken) {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return false;
  const cleanPath = docPath.replace(/^\/+/, '');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents/${cleanPath}`;
  try {
    const headers = {};
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const res = await fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

export function buildFirestoreDocName(docPath) {
  const cfg = loadFirebaseAppletConfig();
  const cleanPath = docPath.replace(/^\/+/, '');
  return `projects/${cfg.projectId}/databases/${cfg.databaseId}/documents/${cleanPath}`;
}

export async function firestoreRestCommit(writes, bearerToken) {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return { ok: false, error: 'Missing Firebase projectId' };
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents:commit`;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const payloadWrites = (writes || []).map((w) => {
      if (w.deletePath) {
        return { delete: buildFirestoreDocName(w.deletePath) };
      }
      const entry = {
        update: {
          name: buildFirestoreDocName(w.path),
          fields: toFirestoreFields(w.data || {}),
        },
      };
      if (Array.isArray(w.updateMaskFields)) {
        entry.updateMask = { fieldPaths: w.updateMaskFields };
      }
      if (Array.isArray(w.serverTimeFields) && w.serverTimeFields.length > 0) {
        entry.updateTransforms = w.serverTimeFields.map((fieldPath) => ({
          fieldPath,
          setToServerValue: 'REQUEST_TIME',
        }));
      }
      return entry;
    });

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ writes: payloadWrites }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Firestore REST commit failed',
    };
  }
}

function normalizeIpStatus(ip, ipDocId, raw) {
  const now = Date.now();
  let intentos = Number(raw?.intentos || 0);
  let bloqueadoHasta = raw?.bloqueadoHasta ? String(raw.bloqueadoHasta) : null;
  let bloqueadoMs = bloqueadoHasta ? Date.parse(bloqueadoHasta) : 0;

  if (bloqueadoHasta && (!Number.isFinite(bloqueadoMs) || bloqueadoMs <= now)) {
    // 15-minute lock expired
    intentos = 0;
    bloqueadoHasta = null;
    bloqueadoMs = 0;
  }

  const bloqueado = bloqueadoMs > now;
  const minutosRestantes = bloqueado ? Math.max(1, Math.ceil((bloqueadoMs - now) / 60000)) : 0;

  return {
    ip,
    ipDocId,
    intentos: Math.max(0, Math.min(MAX_ATTEMPTS, intentos)),
    maxIntentos: MAX_ATTEMPTS,
    bloqueado,
    bloqueadoHasta: bloqueado ? bloqueadoHasta : null,
    minutosRestantes,
  };
}

export async function getIpSecurityStatus(ip) {
  const ipDocId = ipToDocId(ip);
  const adminFull = await getFirebaseAdminFull();
  let docData = null;

  if (adminFull) {
    try {
      const snap = await adminFull.db.collection('seguridad_ips').doc(ipDocId).get();
      if (snap.exists) {
        const d = snap.data();
        docData = {
          intentos: Number(d?.intentos || 0),
          bloqueadoHasta: d?.bloqueadoHasta?.toDate
            ? d.bloqueadoHasta.toDate().toISOString()
            : d?.bloqueadoHasta || null,
        };
      }
    } catch {
      // Fallback below
    }
  }

  if (!docData) {
    docData = await firestoreRestGetDoc(`seguridad_ips/${ipDocId}`);
  }

  if (!docData && memoryIpCache.has(ipDocId)) {
    docData = memoryIpCache.get(ipDocId);
  }

  const normalized = normalizeIpStatus(ip, ipDocId, docData);
  if (docData && !normalized.bloqueado && docData.bloqueadoHasta) {
    memoryIpCache.set(ipDocId, { intentos: 0, bloqueadoHasta: null });
  }
  return normalized;
}

export async function recordFailedIpAttempt(ip) {
  const current = await getIpSecurityStatus(ip);
  const nextIntentos = Math.min(MAX_ATTEMPTS, current.intentos + 1);
  const now = new Date();
  const lockUntilDate =
    nextIntentos >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCK_DURATION_MS) : null;

  memoryIpCache.set(current.ipDocId, {
    intentos: nextIntentos,
    bloqueadoHasta: lockUntilDate ? lockUntilDate.toISOString() : null,
  });

  const adminFull = await getFirebaseAdminFull();
  let saved = false;
  if (adminFull) {
    try {
      await adminFull.db.collection('seguridad_ips').doc(current.ipDocId).set({
        id: current.ipDocId,
        ip,
        intentos: nextIntentos,
        bloqueadoHasta: lockUntilDate,
        ultimoFallo: now,
        updatedAt: now,
      });
      saved = true;
    } catch {
      saved = false;
    }
  }

  if (!saved) {
    await firestoreRestPatchDoc(`seguridad_ips/${current.ipDocId}`, {
      id: current.ipDocId,
      ip,
      intentos: nextIntentos,
      bloqueadoHasta: lockUntilDate,
      ultimoFallo: now,
      updatedAt: now,
    });
  }

  return {
    ip,
    ipDocId: current.ipDocId,
    intentos: nextIntentos,
    maxIntentos: MAX_ATTEMPTS,
    bloqueado: nextIntentos >= MAX_ATTEMPTS,
    bloqueadoHasta: lockUntilDate ? lockUntilDate.toISOString() : null,
    minutosRestantes: lockUntilDate ? 15 : 0,
  };
}

export async function resetIpAttempts(ip) {
  const ipDocId = ipToDocId(ip);
  memoryIpCache.set(ipDocId, { intentos: 0, bloqueadoHasta: null });
  const adminFull = await getFirebaseAdminFull();
  if (adminFull) {
    try {
      await adminFull.db.collection('seguridad_ips').doc(ipDocId).delete();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function unlockIpRecord(ipDocId, callerBearerToken) {
  memoryIpCache.delete(ipDocId);
  const adminFull = await getFirebaseAdminFull();
  if (adminFull) {
    try {
      await adminFull.db.collection('seguridad_ips').doc(ipDocId).delete();
      return true;
    } catch {
      // Fallback to REST with caller token
    }
  }
  if (callerBearerToken) {
    return firestoreRestDeleteDoc(`seguridad_ips/${ipDocId}`, callerBearerToken);
  }
  return false;
}

function getSigningSecret() {
  const explicit = (process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  const cfg = loadFirebaseAppletConfig();
  return crypto
    .createHash('sha256')
    .update(`vidalibre-session-v1:${process.env.ADMIN_PIN || 'pin'}:${cfg.projectId || 'local'}`)
    .digest('hex');
}

export function computePinAccessId(role, username, pin) {
  const cleanRole =
    role === 'personal'
      ? 'personal'
      : role === 'cliente'
        ? 'cliente'
        : role === 'admin'
          ? 'admin'
          : 'gerente';
  const cleanUser = String(username || '').trim().replace(/^@+/, '').toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`vidalibre-pin-v1:${cleanRole}:${cleanUser}:${String(pin || '')}`)
    .digest('hex');
}

export function computeClientCodeProfileHash(clientCode) {
  const clean = String(clientCode || '').trim().toUpperCase();
  return crypto
    .createHash('sha256')
    .update(`vidalibre-client-profile-v1:${clean}`)
    .digest('hex');
}

export function computeClientCodeOrdersHash(clientCode) {
  const clean = String(clientCode || '').trim().toUpperCase();
  return crypto
    .createHash('sha256')
    .update(`vidalibre-client-orders-v1:${clean}`)
    .digest('hex');
}

export function computeOrderTrackingHash(orderId, trackingToken) {
  const cleanId = String(orderId || '').trim();
  const cleanToken = String(trackingToken || '').trim();
  return crypto
    .createHash('sha256')
    .update(`vidalibre-order-track-v1:${cleanId}:${cleanToken}`)
    .digest('hex');
}

export function signSessionToken(payloadObj) {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      ...payloadObj,
      iat: now,
      exp: now + 12 * 60 * 60 * 1000,
    }),
    'utf-8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');
  return `vl_${payload}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || !token.startsWith('vl_')) return null;
  const body = token.slice(3);
  const dotIdx = body.indexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = body.slice(0, dotIdx);
  const sigB64 = body.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;
  try {
    const expectedSig = crypto
      .createHmac('sha256', getSigningSecret())
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a), 'utf-8');
  const bufB = Buffer.from(String(b), 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyAdminCaller(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const pinSession = verifySessionToken(token);
  if (pinSession && pinSession.role === 'super_admin') {
    return {
      kind: 'pin_admin',
      email: pinSession.email || BOOTSTRAP_ADMIN_EMAIL,
      rawToken: null,
    };
  }

  const cfg = loadFirebaseAppletConfig();
  const decoded = await verifyFirebaseIdTokenZeroConfig(token, cfg.projectId);
  if (!decoded || !decoded.email || decoded.email_verified !== true) return null;

  if (decoded.email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL) {
    return { kind: 'firebase_admin', uid: decoded.uid, email: decoded.email, rawToken: token };
  }
  const adminDoc = await firestoreRestGetDoc(`admins/${decoded.uid}`, token);
  if (adminDoc) {
    return { kind: 'firebase_admin', uid: decoded.uid, email: decoded.email, rawToken: token };
  }
  return null;
}

export function hashEmailSha256(email) {
  return crypto
    .createHash('sha256')
    .update(String(email || '').trim().toLowerCase())
    .digest('hex');
}

export async function verifyAnySessionCaller(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const pinSession = verifySessionToken(token);
  if (pinSession) {
    const normalizedRole = pinSession.role || 'cliente';
    return {
      kind: 'session_token',
      role: normalizedRole,
      staffRole: pinSession.staffRole || normalizedRole,
      uid: pinSession.uid || null,
      email: pinSession.email || '',
      username: pinSession.username || '',
      nombre: pinSession.nombre || '',
      managerId: pinSession.managerId || null,
      managerUid: pinSession.managerUid || null,
      clientCode: pinSession.clientCode || null,
      customerPhone: pinSession.customerPhone || null,
      ruc: pinSession.ruc || null,
      credHash: pinSession.credHash || null,
      rawToken: null,
    };
  }

  const cfg = loadFirebaseAppletConfig();
  const decoded = await verifyFirebaseIdTokenZeroConfig(token, cfg.projectId);
  if (!decoded || !decoded.email || decoded.email_verified !== true) return null;

  const cleanEmail = decoded.email.toLowerCase();
  if (cleanEmail === BOOTSTRAP_ADMIN_EMAIL) {
    return {
      kind: 'firebase',
      role: 'super_admin',
      uid: decoded.uid,
      email: decoded.email,
      rawToken: token,
    };
  }

  const adminDoc = await firestoreRestGetDoc(`admins/${decoded.uid}`, token);
  if (adminDoc) {
    return {
      kind: 'firebase',
      role: 'super_admin',
      uid: decoded.uid,
      email: decoded.email,
      rawToken: token,
    };
  }

  const emailHash = hashEmailSha256(cleanEmail);
  const mgrAccess = await firestoreRestGetDoc(`managerAccess/${emailHash}`, token);
  if (mgrAccess && mgrAccess.active !== false) {
    return {
      kind: 'firebase',
      role: 'manager',
      uid: decoded.uid,
      email: decoded.email,
      managerId: mgrAccess.managerId || null,
      nombre: mgrAccess.managerName || '',
      rawToken: token,
    };
  }

  const licDoc = await firestoreRestGetDoc(`licencias/${emailHash}`, token);
  if (licDoc && licDoc.activa !== false) {
    const rawRole = String(licDoc.role || 'cliente');
    const resolvedRole =
      rawRole === 'admin'
        ? 'super_admin'
        : rawRole === 'gerente'
          ? 'manager'
          : rawRole === 'personal'
            ? 'personal'
            : 'cliente';
    return {
      kind: 'firebase',
      role: resolvedRole,
      uid: decoded.uid,
      email: decoded.email,
      managerId: licDoc.managerId || null,
      nombre: licDoc.nombre || '',
      rawToken: token,
    };
  }

  return {
    kind: 'firebase',
    role: 'cliente',
    uid: decoded.uid,
    email: decoded.email,
    rawToken: token,
  };
}
