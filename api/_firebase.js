import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { initializeApp, getApps, getApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const require = createRequire(import.meta.url);
let bundledAppletConfig = null;
try {
  bundledAppletConfig = require('../firebase-applet-config.json');
} catch {
  bundledAppletConfig = null;
}

const MAX_ATTEMPTS = 3;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const BOOTSTRAP_ADMIN_EMAIL = 'mecanicadakar@gmail.com';

// In-memory fallback cache per serverless container in addition to Firestore
const memoryIpCache = new Map();

export function loadFirebaseAppletConfig() {
  if (bundledAppletConfig) {
    return {
      projectId: process.env.FIREBASE_PROJECT_ID || bundledAppletConfig.projectId || '',
      databaseId: process.env.FIREBASE_DATABASE_ID || bundledAppletConfig.firestoreDatabaseId || '(default)',
    };
  }
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      return {
        projectId: process.env.FIREBASE_PROJECT_ID || parsed.projectId || '',
        databaseId: process.env.FIREBASE_DATABASE_ID || parsed.firestoreDatabaseId || '(default)',
      };
    }
  } catch {
    // Fallback to env vars
  }
  return {
    projectId: process.env.FIREBASE_PROJECT_ID || '',
    databaseId: process.env.FIREBASE_DATABASE_ID || '(default)',
  };
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  if (Buffer.isBuffer(req.body)) {
    try {
      return JSON.parse(req.body.toString('utf-8'));
    } catch {
      return {};
    }
  }
  if (typeof req.on === 'function' && !req.readableEnded) {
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

export function getFirebaseAdminFull() {
  const cfg = loadFirebaseAppletConfig();
  const sa = getServiceAccountCredential();
  if (!sa || !cfg.projectId) return null;
  try {
    const appName = 'vidalibre-vercel-admin';
    const existing = getApps().find((a) => a.name === appName);
    const app = existing || initializeApp({ credential: cert(sa), projectId: cfg.projectId }, appName);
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

export function getFirebaseTokenVerifier() {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId) return null;
  try {
    const app = getApps().length ? getApp() : initializeApp({ projectId: cfg.projectId });
    return getAuth(app);
  } catch {
    return null;
  }
}

export function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  let ip = '';
  if (typeof fwd === 'string' && fwd.trim()) {
    ip = fwd.split(',')[0].trim();
  } else if (Array.isArray(fwd) && fwd.length > 0) {
    ip = String(fwd[0]).split(',')[0].trim();
  } else if (typeof req.headers['x-real-ip'] === 'string') {
    ip = req.headers['x-real-ip'].trim();
  } else {
    ip = String(req.socket?.remoteAddress || '127.0.0.1');
  }
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  return ip.slice(0, 64) || '127.0.0.1';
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

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v === null) {
      fields[k] = { nullValue: null };
    } else if (typeof v === 'boolean') {
      fields[k] = { booleanValue: v };
    } else if (typeof v === 'number' && Number.isInteger(v)) {
      fields[k] = { integerValue: String(v) };
    } else if (typeof v === 'number') {
      fields[k] = { doubleValue: v };
    } else if (v instanceof Date) {
      fields[k] = { timestampValue: v.toISOString() };
    } else if (typeof v === 'string') {
      fields[k] = { stringValue: v };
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
  const adminFull = getFirebaseAdminFull();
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
    // Clean expired lock in cache
    memoryIpCache.set(ipDocId, { intentos: 0, bloqueadoHasta: null });
  }
  return normalized;
}

export async function recordFailedIpAttempt(ip) {
  const current = await getIpSecurityStatus(ip);
  const nextIntentos = Math.min(MAX_ATTEMPTS, current.intentos + 1);
  const now = new Date();
  const lockUntilDate = nextIntentos >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCK_DURATION_MS) : null;

  memoryIpCache.set(current.ipDocId, {
    intentos: nextIntentos,
    bloqueadoHasta: lockUntilDate ? lockUntilDate.toISOString() : null,
  });

  const adminFull = getFirebaseAdminFull();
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
  const adminFull = getFirebaseAdminFull();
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
  const adminFull = getFirebaseAdminFull();
  if (adminFull) {
    await adminFull.db.collection('seguridad_ips').doc(ipDocId).delete();
    return true;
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
  const cleanRole = role === 'personal' ? 'personal' : 'gerente';
  const cleanUser = String(username || '').trim().replace(/^@+/, '').toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`vidalibre-pin-v1:${cleanRole}:${cleanUser}:${String(pin || '')}`)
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
    return { kind: 'pin_admin', email: pinSession.email || 'admin@vidalibre.local', rawToken: null };
  }

  const verifier = getFirebaseTokenVerifier();
  if (!verifier) return null;
  try {
    const decoded = await verifier.verifyIdToken(token);
    if (!decoded.email || decoded.email_verified !== true) return null;
    if (decoded.email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL) {
      return { kind: 'firebase_admin', uid: decoded.uid, email: decoded.email, rawToken: token };
    }
    const adminDoc = await firestoreRestGetDoc(`admins/${decoded.uid}`, token);
    if (adminDoc) {
      return { kind: 'firebase_admin', uid: decoded.uid, email: decoded.email, rawToken: token };
    }
    return null;
  } catch {
    return null;
  }
}
