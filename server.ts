import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import * as webpush from 'web-push';
import Stripe from 'stripe';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import checkIpHandler from './api/check-ip.js';
import authAdminHandler from './api/auth-admin.js';
import authPinHandler from './api/auth-pin.js';
import clientsHandler from './api/clients.js';
import ordersHandler from './api/orders.js';
import {
  computeClientCodeOrdersHash,
  computeClientCodeProfileHash,
  computeOrderTrackingHash,
  computePinAccessId,
  firestoreRestCommit,
  firestoreRestGetDoc,
  resetIpAttempts,
  signSessionToken,
  verifyAnySessionCaller,
  verifySessionToken,
} from './api/_firebase.js';
import { toOrderSummaryForPortal } from './api/orders.js';
import type {
  ChannelToggles,
  CurrencyCode,
  CustomerOrderSummary,
  CustomerProfile,
  Manager,
  NotificationChannel,
  NotificationDispatchLog,
  NotificationTopic,
  Order,
  OrderItem,
  OrderStatus,
  PaymentCollectionDetails,
  PaymentMethod,
  Product,
  PublicManagerProfile,
  RealtimeNotification,
  StoreConfig,
  UserNotificationPreferences,
  UsuarioSistemaRecord,
  WhatsAppCloudCredentialsStatus,
  WhatsAppMessageLog,
} from './src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const ADMIN_BOOTSTRAP_EMAIL = 'mecanicadakar@gmail.com';
const DEFAULT_ADMIN_WHATSAPP = '+595975635770';
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, '.data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

interface StoredOrder extends Order {
  accessToken: string;
}

interface StoredManager extends Manager {
  passwordHash?: string;
}

interface StoredPushSubscription {
  id: string;
  role: 'admin' | 'customer' | 'user';
  uid?: string;
  managerId?: string;
  orderId?: string;
  subscription: webpush.PushSubscription;
  createdAt: string;
  updatedAt?: string;
}

interface StoredWhatsAppCloudCredentials {
  accessToken?: string;
  phoneNumberId?: string;
  businessAccountId?: string;
  verifyToken?: string;
  updatedAt?: string;
}

interface PersistedStore {
  config: StoreConfig;
  whatsappCloud?: StoredWhatsAppCloudCredentials;
  vapidKeys?: { publicKey: string; privateKey: string };
  managers: StoredManager[];
  usuarios: UsuarioSistemaRecord[];
  products: Product[];
  orders: StoredOrder[];
  customers: CustomerProfile[];
  whatsappLogs: WhatsAppMessageLog[];
  notifications: RealtimeNotification[];
  pushSubscriptions: StoredPushSubscription[];
  userPreferences: Record<string, UserNotificationPreferences>;
  notificationLogs: NotificationDispatchLog[];
}

interface FirebaseServerTarget {
  projectId: string;
  firestoreDatabaseId: string;
}

function loadFirebaseServerTarget(): FirebaseServerTarget | null {
  try {
    const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(raw) as {
      projectId?: string;
      firestoreDatabaseId?: string;
    };
    if (!parsed.projectId || parsed.projectId === 'remixed-project-id') return null;
    return {
      projectId: parsed.projectId,
      firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
    };
  } catch {
    return null;
  }
}

const firebaseTarget = loadFirebaseServerTarget();

// Initialize Firebase Admin ONLY for verifyIdToken (requires zero IAM permissions)
function initFirebaseAdminAuth() {
  try {
    if (!firebaseTarget) return null;
    const app = getApps().length
      ? getApp()
      : initializeApp({ projectId: firebaseTarget.projectId });
    return getAuth(app);
  } catch {
    return null;
  }
}

const adminAuth = initFirebaseAdminAuth();

function parseFirestoreRestValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return undefined;
  const v = val as Record<string, unknown>;
  if ('stringValue' in v) return String(v.stringValue ?? '');
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return String(v.timestampValue ?? '');
  if ('nullValue' in v) return null;
  if ('arrayValue' in v && v.arrayValue && typeof v.arrayValue === 'object') {
    const arr = (v.arrayValue as { values?: unknown[] }).values;
    return Array.isArray(arr) ? arr.map(parseFirestoreRestValue) : [];
  }
  if ('mapValue' in v && v.mapValue && typeof v.mapValue === 'object') {
    const fields = (v.mapValue as { fields?: Record<string, unknown> }).fields || {};
    const out: Record<string, unknown> = {};
    for (const [k, fv] of Object.entries(fields)) {
      out[k] = parseFirestoreRestValue(fv);
    }
    return out;
  }
  return undefined;
}

async function fetchFirestoreDocRest(
  docPath: string,
  bearerIdToken?: string
): Promise<Record<string, unknown> | null> {
  if (!firebaseTarget) return null;
  const cleanPath = docPath.replace(/^\/+/, '');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseTarget.projectId)}/databases/${encodeURIComponent(firebaseTarget.firestoreDatabaseId)}/documents/${cleanPath}`;
  try {
    const headers: Record<string, string> = {};
    if (bearerIdToken) {
      headers.Authorization = `Bearer ${bearerIdToken}`;
    }
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { fields?: Record<string, unknown> };
    if (!json.fields) return null;
    const out: Record<string, unknown> = {};
    for (const [k, fv] of Object.entries(json.fields)) {
      out[k] = parseFirestoreRestValue(fv);
    }
    return out;
  } catch {
    return null;
  }
}

function encryptOrderEnvelopeServer(orderObj: Order, inboxPublicKeySpkiB64: string) {
  const dek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(orderObj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const publicKeyObj = crypto.createPublicKey({
    key: Buffer.from(String(inboxPublicKeySpkiB64), 'base64'),
    format: 'der',
    type: 'spki',
  });
  const ek = crypto.publicEncrypt(
    {
      key: publicKeyObj,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    dek
  );
  return {
    id: String(orderObj.id),
    ek: ek.toString('base64url'),
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
    ts: String(orderObj.createdAt || new Date().toISOString()),
  };
}

async function runFirestoreActiveProductsQueryRest(): Promise<Product[]> {
  if (!firebaseTarget) return [];
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseTarget.projectId)}/databases/${encodeURIComponent(firebaseTarget.firestoreDatabaseId)}/documents:runQuery`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'products' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'active' },
              op: 'EQUAL',
              value: { booleanValue: true },
            },
          },
          limit: 100,
        },
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{
      document?: { name?: string; fields?: Record<string, unknown> };
    }>;
    const products: Product[] = [];
    for (const row of rows) {
      const fields = row.document?.fields;
      if (!fields) continue;
      const d: Record<string, unknown> = {};
      for (const [k, fv] of Object.entries(fields)) {
        d[k] = parseFirestoreRestValue(fv);
      }
      const docId = row.document?.name?.split('/').pop() || '';
      const id = String(d.id || docId);
      if (!id) continue;
      products.push({
        id,
        name: String(d.name || 'Producto'),
        description: String(d.description || ''),
        category: String(d.category || 'Catálogo'),
        priceCents: Number(d.priceCents || 0),
        currency: (d.currency as CurrencyCode) || store.config.currency,
        imageUrl: String(
          d.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
        ),
        stock: Number(d.stock || 0),
        active: d.active !== false,
        sku: typeof d.sku === 'string' ? d.sku : undefined,
        createdAt:
          typeof d.createdAt === 'string' && d.createdAt
            ? d.createdAt
            : new Date().toISOString(),
        updatedAt:
          typeof d.updatedAt === 'string' && d.updatedAt
            ? d.updatedAt
            : new Date().toISOString(),
      });
    }
    return products;
  } catch {
    return [];
  }
}

// Stripe client (active when STRIPE_SECRET_KEY is configured)
const stripeSecretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
const stripeClient = stripeSecretKey ? new Stripe(stripeSecretKey) : null;

// VAPID keys are resolved after loading persisted store so subscriptions survive restarts
const envVapidPublic = (process.env.VAPID_PUBLIC_KEY || '').trim();
const envVapidPrivate = (process.env.VAPID_PRIVATE_KEY || '').trim();

const STATUS_LABELS: Record<OrderStatus, string> = {
  pending_payment: 'Pendiente de pago',
  paid: 'Pago confirmado',
  preparing: 'En preparación',
  shipped: 'En camino',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
};

function createInitialStore(): PersistedStore {
  const now = new Date().toISOString();
  const initialProducts: Product[] = [
    {
      id: 'prod-espresso-ceramica',
      name: 'Set Pour-Over Cerámica Negra',
      description:
        'Dripper artesanal de gres mate y taza espresso torneada a mano con base de travertino natural.',
      category: 'Mesa y Café',
      priceCents: 6800,
      currency: 'USD',
      imageUrl: '/src/assets/images/product_espresso_set_1795709295047.jpg',
      stock: 18,
      active: true,
      sku: 'MRC-CAF-01',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod-tote-piel-conac',
      name: 'Bolso Tote Piel Coñac',
      description:
        'Cuero vacuno de grano completo curtido al vegetal, costuras reforzadas y herrajes en latón cepillado.',
      category: 'Marroquinería',
      priceCents: 18500,
      currency: 'USD',
      imageUrl: '/src/assets/images/product_leather_tote_1795709295600.jpg',
      stock: 9,
      active: true,
      sku: 'MRC-MAR-02',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod-altavoz-acustico',
      name: 'Altavoz Acústico Inalámbrico',
      description:
        'Tejido acústico gris carbón, dial rotativo en aluminio mecanizado y batería de 24 horas.',
      category: 'Audio y Objeto',
      priceCents: 24900,
      currency: 'USD',
      imageUrl: '/src/assets/images/product_acoustic_speaker_1795709296335.jpg',
      stock: 12,
      active: true,
      sku: 'MRC-AUD-03',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod-serum-botanico',
      name: 'Sérum Facial Botánico Ámbar',
      description:
        'Aceite prensado en frío de rosa mosqueta y espino amarillo en frasco gotero de vidrio ámbar 30 ml.',
      category: 'Cuidado Personal',
      priceCents: 5400,
      currency: 'USD',
      imageUrl: '/src/assets/images/product_botanical_serum_1795709296491.jpg',
      stock: 25,
      active: true,
      sku: 'MRC-BOT-04',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod-manta-lino-belga',
      name: 'Manta Lino Belga Avena',
      description:
        'Tejido lavado a la piedra 100 % lino europeo de alto gramaje con flecos naturales.',
      category: 'Textil Hogar',
      priceCents: 11200,
      currency: 'USD',
      imageUrl: '/src/assets/images/product_linen_throw_1795709297255.jpg',
      stock: 14,
      active: true,
      sku: 'MRC-TEX-05',
      createdAt: now,
      updatedAt: now,
    },
  ];

  return {
    config: {
      storeName: 'Venta Libre Catalogo',
      whatsappNumber: process.env.WHATSAPP_BUSINESS_NUMBER || DEFAULT_ADMIN_WHATSAPP,
      currency: 'USD',
      welcomeMessage:
        'Hola, te compartimos nuestro catálogo actualizado. Selecciona tus productos y confirma tu pedido al instante.',
      paymentAlias: '',
      bankName: '',
      bankAccountNumber: '',
      bankAccountHolder: '',
      updatedAt: now,
    },
    managers: [],
    usuarios: [],
    products: initialProducts,
    orders: [],
    customers: [],
    whatsappLogs: [],
    notifications: [],
    pushSubscriptions: [],
    userPreferences: {},
    notificationLogs: [],
  };
}

const CLIENT_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function makeRandomClientCode(existingCodes: Set<string>): string {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let suffix = '';
    for (let i = 0; i < 6; i += 1) {
      suffix += CLIENT_CODE_ALPHABET[crypto.randomInt(CLIENT_CODE_ALPHABET.length)];
    }
    const candidate = `CLI-${suffix}`;
    if (!existingCodes.has(candidate)) {
      existingCodes.add(candidate);
      return candidate;
    }
  }
  return `CLI-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function loadStore(): PersistedStore {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(STORE_FILE)) {
      const initial = createInitialStore();
      fs.writeFileSync(STORE_FILE, JSON.stringify(initial, null, 2), 'utf-8');
      return initial;
    }
    const raw = fs.readFileSync(STORE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PersistedStore>;
    const fallback = createInitialStore();
    const loadedConfig: StoreConfig = {
      ...fallback.config,
      ...(parsed.config || {}),
    };
    let migrated = false;
    if (loadedConfig.whatsappNumber === '+15550192834') {
      loadedConfig.whatsappNumber = DEFAULT_ADMIN_WHATSAPP;
      loadedConfig.updatedAt = new Date().toISOString();
      migrated = true;
    }
    if (
      loadedConfig.storeName === 'Mercadía Studio' ||
      loadedConfig.storeName === 'Mercadía WhatsApp Commerce' ||
      loadedConfig.storeName === 'Vida Libre Catalogo'
    ) {
      loadedConfig.storeName = 'Venta Libre Catalogo';
      loadedConfig.updatedAt = new Date().toISOString();
      migrated = true;
    }
    const loadedCustomers: CustomerProfile[] = Array.isArray(parsed.customers)
      ? parsed.customers
      : [];
    const loadedOrders: StoredOrder[] = Array.isArray(parsed.orders) ? parsed.orders : [];

    // Backfill legacy orders that were created before unique clientCode assignment
    const usedCodes = new Set<string>(loadedCustomers.map((c) => c.clientCode));
    const keyToCode = new Map<string, string>();
    for (const c of loadedCustomers) {
      keyToCode.set(`${(c.ruc || '').trim().toUpperCase()}|${c.customerPhone.replace(/[^\d]/g, '')}`, c.clientCode);
    }
    for (const order of loadedOrders) {
      if (order.clientCode) {
        usedCodes.add(order.clientCode);
        continue;
      }
      const dedupeKey = `${(order.ruc || '').trim().toUpperCase()}|${order.customerPhone.replace(/[^\d]/g, '')}`;
      let assigned = keyToCode.get(dedupeKey);
      if (!assigned) {
        assigned = makeRandomClientCode(usedCodes);
        keyToCode.set(dedupeKey, assigned);
        loadedCustomers.push({
          clientCode: assigned,
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          ruc: order.ruc || 'Sin especificar',
          shippingAddress: order.shippingAddress,
          customerEmail: order.customerEmail,
          createdAt: order.createdAt,
          updatedAt: order.updatedAt,
        });
      }
      order.clientCode = assigned;
      migrated = true;
    }

    const loadedWhatsappCloud: StoredWhatsAppCloudCredentials | undefined =
      parsed.whatsappCloud && typeof parsed.whatsappCloud === 'object'
        ? {
            accessToken:
              typeof parsed.whatsappCloud.accessToken === 'string'
                ? parsed.whatsappCloud.accessToken.trim()
                : undefined,
            phoneNumberId:
              typeof parsed.whatsappCloud.phoneNumberId === 'string'
                ? parsed.whatsappCloud.phoneNumberId.trim()
                : undefined,
            businessAccountId:
              typeof parsed.whatsappCloud.businessAccountId === 'string'
                ? parsed.whatsappCloud.businessAccountId.trim()
                : undefined,
            verifyToken:
              typeof parsed.whatsappCloud.verifyToken === 'string'
                ? parsed.whatsappCloud.verifyToken.trim()
                : undefined,
            updatedAt:
              typeof parsed.whatsappCloud.updatedAt === 'string'
                ? parsed.whatsappCloud.updatedAt
                : undefined,
          }
        : undefined;

    const loadedVapid =
      parsed.vapidKeys &&
      typeof parsed.vapidKeys.publicKey === 'string' &&
      typeof parsed.vapidKeys.privateKey === 'string' &&
      parsed.vapidKeys.publicKey.trim() &&
      parsed.vapidKeys.privateKey.trim()
        ? {
            publicKey: parsed.vapidKeys.publicKey.trim(),
            privateKey: parsed.vapidKeys.privateKey.trim(),
          }
        : undefined;

    const loaded: PersistedStore = {
      config: loadedConfig,
      whatsappCloud: loadedWhatsappCloud,
      vapidKeys: loadedVapid,
      managers: Array.isArray(parsed.managers) ? parsed.managers : [],
      usuarios: Array.isArray(parsed.usuarios) ? parsed.usuarios : [],
      products:
        Array.isArray(parsed.products) && parsed.products.length > 0
          ? parsed.products
          : fallback.products,
      orders: loadedOrders,
      customers: loadedCustomers,
      whatsappLogs: Array.isArray(parsed.whatsappLogs) ? parsed.whatsappLogs : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      pushSubscriptions: Array.isArray(parsed.pushSubscriptions) ? parsed.pushSubscriptions : [],
      userPreferences:
        parsed.userPreferences && typeof parsed.userPreferences === 'object'
          ? parsed.userPreferences
          : {},
      notificationLogs: Array.isArray(parsed.notificationLogs) ? parsed.notificationLogs : [],
    };
    if (migrated) {
      fs.writeFileSync(STORE_FILE, JSON.stringify(loaded, null, 2), 'utf-8');
    }
    return loaded;
  } catch {
    return createInitialStore();
  }
}

let store: PersistedStore = loadStore();

function saveStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error saving store:', err);
  }
}

function resolveVapidKeys(): { publicKey: string; privateKey: string } {
  if (envVapidPublic && envVapidPrivate) {
    return { publicKey: envVapidPublic, privateKey: envVapidPrivate };
  }
  if (store.vapidKeys?.publicKey && store.vapidKeys?.privateKey) {
    return store.vapidKeys;
  }
  const generated = webpush.generateVAPIDKeys();
  store.vapidKeys = generated;
  saveStore();
  return generated;
}

const vapidKeys = resolveVapidKeys();
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || `mailto:${ADMIN_BOOTSTRAP_EMAIL}`,
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

function sanitizeOrderForClient(order: StoredOrder): Order {
  const { accessToken: _omit, ...publicFields } = order;
  return publicFields;
}

function sanitizeManagerForAdmin(manager: StoredManager, includeAccessPin = false): Manager {
  const { passwordHash, accessPin, ...rest } = manager;
  return {
    ...rest,
    hasPassword: Boolean(passwordHash || accessPin),
    ...(includeAccessPin && accessPin ? { accessPin } : {}),
  };
}

function sanitizeManagerPublic(manager: Manager): PublicManagerProfile {
  return {
    id: manager.id,
    managerName: manager.managerName,
    companyName: manager.companyName,
    companyRuc: manager.companyRuc,
    logoUrl: manager.logoUrl,
    whatsappNumber: manager.whatsappNumber,
    paymentAlias: manager.paymentAlias,
    bankName: manager.bankName,
    bankAccountNumber: manager.bankAccountNumber,
    bankAccountHolder: manager.bankAccountHolder,
  };
}

const MANAGER_SESSION_SECRET =
  (process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');
const MANAGER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function normalizeManagerUsername(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function isValidManagerUsername(username: string): boolean {
  return /^[a-z0-9._-]{3,40}$/.test(username);
}

function hashManagerPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyManagerPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function signManagerSessionToken(manager: StoredManager): string {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      typ: 'manager',
      managerId: manager.id,
      username: manager.username || '',
      iat: now,
      exp: now + MANAGER_SESSION_TTL_MS,
    }),
    'utf-8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', MANAGER_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `mgr_${payload}.${sig}`;
}

function verifyManagerSessionToken(token: string): StoredManager | null {
  if (!token.startsWith('mgr_')) return null;
  const body = token.slice(4);
  const dotIdx = body.indexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = body.slice(0, dotIdx);
  const sigB64 = body.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', MANAGER_SESSION_SECRET)
      .update(payloadB64)
      .digest('base64url');
    const sigBuf = Buffer.from(sigB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')) as {
      typ?: string;
      managerId?: string;
      username?: string;
      exp?: number;
    };
    if (
      parsed.typ !== 'manager' ||
      !parsed.managerId ||
      !parsed.username ||
      !parsed.exp ||
      Date.now() > parsed.exp
    ) {
      return null;
    }

    const manager = store.managers.find(
      (m) =>
        m.id === parsed.managerId &&
        m.active &&
        m.username &&
        m.username === parsed.username &&
        Boolean(m.passwordHash)
    );
    return manager || null;
  } catch {
    return null;
  }
}

const managerLoginHits = new Map<string, { count: number; resetAt: number }>();

function checkManagerLoginRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = managerLoginHits.get(ip);
  if (!entry || now > entry.resetAt) {
    managerLoginHits.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
    return true;
  }
  if (entry.count >= 12) {
    return false;
  }
  entry.count += 1;
  return true;
}

function extractPaymentDetails(source: {
  paymentAlias?: string;
  bankName?: string;
  bankAccountNumber?: string;
  bankAccountHolder?: string;
}): PaymentCollectionDetails | undefined {
  const paymentAlias = source.paymentAlias?.trim() || undefined;
  const bankName = source.bankName?.trim() || undefined;
  const bankAccountNumber = source.bankAccountNumber?.trim() || undefined;
  const bankAccountHolder = source.bankAccountHolder?.trim() || undefined;
  if (!paymentAlias && !bankName && !bankAccountNumber && !bankAccountHolder) {
    return undefined;
  }
  return { paymentAlias, bankName, bankAccountNumber, bankAccountHolder };
}

function formatMoney(cents: number, currency: CurrencyCode): string {
  const isZeroDecimal = currency === 'PYG';
  return new Intl.NumberFormat(isZeroDecimal ? 'es-PY' : 'es-MX', {
    style: 'currency',
    currency,
    minimumFractionDigits: isZeroDecimal ? 0 : 2,
    maximumFractionDigits: isZeroDecimal ? 0 : 2,
  }).format(cents / 100);
}

function normalizePhone(phone: string): string {
  return phone.replace(/[^\d]/g, '');
}

function buildWhatsAppCatalogText(
  config: StoreConfig,
  products: Product[],
  catalogUrl: string,
  manager?: Manager | null
): string {
  const brandTitle = manager ? `${manager.companyName} (${manager.managerName})` : config.storeName;
  const paymentDetails = extractPaymentDetails(manager || config);
  const paymentLines: string[] = [];
  if (paymentDetails) {
    paymentLines.push('', '*Datos de cobro disponibles:*');
    if (paymentDetails.paymentAlias) paymentLines.push(`• Alias: ${paymentDetails.paymentAlias}`);
    if (paymentDetails.bankName) paymentLines.push(`• Banco: ${paymentDetails.bankName}`);
    if (paymentDetails.bankAccountNumber)
      paymentLines.push(`• Cuenta: ${paymentDetails.bankAccountNumber}`);
    if (paymentDetails.bankAccountHolder)
      paymentLines.push(`• Titular: ${paymentDetails.bankAccountHolder}`);
  }

  const lines = [
    `*${brandTitle}*`,
    config.welcomeMessage,
    '',
    '*Catálogo disponible:*',
    ...products
      .filter((p) => p.active && p.stock > 0)
      .map(
        (p, idx) =>
          `${idx + 1}. *${p.name}* — ${formatMoney(p.priceCents, p.currency)} (Stock: ${p.stock})`
      ),
    ...paymentLines,
    '',
    `Selecciona tus productos y confirma tu pedido aquí:\n${catalogUrl}`,
  ];
  return lines.join('\n');
}

function buildWhatsAppOrderText(order: Order, trackingUrl: string): string {
  const itemLines = order.items.map(
    (item) =>
      `• ${item.quantity}x ${item.name} (${formatMoney(item.lineTotalCents, order.currency)})`
  );
  const formattedDate = new Intl.DateTimeFormat('es-PY', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(order.billingDate || order.createdAt));

  const targetTitle = order.managerCompany || store.config.storeName;
  const paymentLines: string[] = [];
  if (order.paymentMethod === 'whatsapp_transfer' && order.paymentDetails) {
    const pd = order.paymentDetails;
    if (pd.paymentAlias || pd.bankName || pd.bankAccountNumber) {
      paymentLines.push('', '*Datos para transferencia / cobro:*');
      if (pd.paymentAlias) paymentLines.push(`• Alias: ${pd.paymentAlias}`);
      if (pd.bankName) paymentLines.push(`• Banco: ${pd.bankName}`);
      if (pd.bankAccountNumber) paymentLines.push(`• N° de cuenta: ${pd.bankAccountNumber}`);
      if (pd.bankAccountHolder) paymentLines.push(`• Titular: ${pd.bankAccountHolder}`);
    }
  }

  return [
    `Hola *${targetTitle}*, envío mi pedido confirmado:`,
    ...(order.managerName ? [`*Gerente / Asesor:* ${order.managerName}`] : []),
    '',
    ...(order.clientCode ? [`*N° de Cliente:* ${order.clientCode}`] : []),
    `*Código de pedido:* ${order.orderCode}`,
    `*Fecha:* ${formattedDate}`,
    `*Nombre / Razón Social:* ${order.customerName}`,
    ...(order.ruc ? [`*RUC / Cédula:* ${order.ruc}`] : []),
    `*Teléfono:* ${order.customerPhone}`,
    `*Entrega:* ${order.shippingAddress}`,
    ...(order.locationUrl ? [`*Ubicación Google Maps:* ${order.locationUrl}`] : []),
    '',
    '*Productos seleccionados:*',
    ...itemLines,
    '',
    `*Total:* ${formatMoney(order.totalCents, order.currency)}`,
    `*Método de pago:* ${
      order.paymentMethod === 'stripe_card'
        ? 'Tarjeta en línea'
        : order.paymentMethod === 'whatsapp_transfer'
          ? 'Transferencia vía WhatsApp'
          : 'Contra entrega'
    }`,
    ...paymentLines,
    '',
    `Seguimiento en tiempo real:\n${trackingUrl}`,
  ].join('\n');
}

const META_GRAPH_ID_RE = /^\d{5,40}$/;

function getActiveWhatsAppCloudConfig(): {
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
  verifyToken: string;
  source: 'admin_panel' | 'env' | 'none';
  updatedAt?: string;
} {
  const panel = store.whatsappCloud || {};
  const hasPanelValues = Boolean(
    panel.accessToken || panel.phoneNumberId || panel.businessAccountId || panel.verifyToken
  );
  const accessToken = (panel.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = (panel.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const businessAccountId = (
    panel.businessAccountId ||
    process.env.WHATSAPP_BUSINESS_ACCOUNT_ID ||
    ''
  ).trim();
  const verifyToken = (panel.verifyToken || process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
  const hasEnvValues = Boolean(
    (process.env.WHATSAPP_ACCESS_TOKEN || '').trim() ||
      (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim() ||
      (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim()
  );

  return {
    accessToken,
    phoneNumberId,
    businessAccountId,
    verifyToken,
    source: hasPanelValues ? 'admin_panel' : hasEnvValues ? 'env' : 'none',
    updatedAt: panel.updatedAt,
  };
}

function maskWhatsAppSecret(secret: string): string | null {
  if (!secret) return null;
  if (secret.length <= 6) return '••••';
  return `••••${secret.slice(-4)}`;
}

function getSanitizedWhatsAppCloudStatus(): WhatsAppCloudCredentialsStatus {
  const active = getActiveWhatsAppCloudConfig();
  return {
    configured: Boolean(active.accessToken && META_GRAPH_ID_RE.test(active.phoneNumberId)),
    hasAccessToken: Boolean(active.accessToken),
    maskedToken: maskWhatsAppSecret(active.accessToken),
    phoneNumberId: active.phoneNumberId,
    businessAccountId: active.businessAccountId,
    verifyTokenConfigured: Boolean(active.verifyToken),
    source: active.source,
    updatedAt: active.updatedAt,
  };
}

async function sendWhatsAppCloudMessage(
  recipientPhone: string,
  textBody: string
): Promise<{ sent: boolean; mode: 'cloud_api' | 'deep_link'; error?: string }> {
  const active = getActiveWhatsAppCloudConfig();
  const token = active.accessToken;
  const phoneId = active.phoneNumberId;
  const cleanPhone = normalizePhone(recipientPhone);

  if (!token || !META_GRAPH_ID_RE.test(phoneId) || !cleanPhone) {
    return { sent: false, mode: 'deep_link' };
  }

  try {
    const response = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: cleanPhone,
          type: 'text',
          text: { preview_url: true, body: textBody },
        }),
        signal: AbortSignal.timeout(12000),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      return { sent: false, mode: 'deep_link', error: errText.slice(0, 200) };
    }
    return { sent: true, mode: 'cloud_api' };
  } catch (err) {
    return {
      sent: false,
      mode: 'deep_link',
      error: err instanceof Error ? err.message : 'Network error',
    };
  }
}

function normalizeOriginUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'MY_APP_URL') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function getAllowedCorsOrigins(req?: Request): Set<string> {
  const allowed = new Set<string>([
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
  ]);
  const singleEnvCandidates = [
    process.env.FRONTEND_URL || '',
    process.env.APP_URL || '',
    ...(process.env.CORS_ORIGINS || '').split(','),
  ];
  for (const item of singleEnvCandidates) {
    const normalized = normalizeOriginUrl(item);
    if (normalized) allowed.add(normalized);
  }
  if (req) {
    const host = req.headers['x-forwarded-host'] || req.get('host');
    if (typeof host === 'string' && host.trim()) {
      const proto =
        (typeof req.headers['x-forwarded-proto'] === 'string'
          ? req.headers['x-forwarded-proto'].split(',')[0].trim()
          : req.protocol) || 'https';
      allowed.add(`${proto}://${host.trim()}`);
      allowed.add(`https://${host.trim()}`);
      allowed.add(`http://${host.trim()}`);
    }
  }
  return allowed;
}

function getBaseUrl(req?: Request): string {
  const frontendEnv = normalizeOriginUrl(process.env.FRONTEND_URL || '');
  if (frontendEnv) return frontendEnv;
  const appEnv = normalizeOriginUrl(process.env.APP_URL || '');
  if (appEnv) return appEnv;
  if (req) {
    const reqOrigin =
      typeof req.headers.origin === 'string' ? normalizeOriginUrl(req.headers.origin) : null;
    if (reqOrigin && getAllowedCorsOrigins(req).has(reqOrigin)) {
      return reqOrigin;
    }
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
    return `${proto}://${host}`;
  }
  return `http://localhost:${PORT}`;
}

function generateUniqueClientCode(): string {
  const used = new Set<string>(store.customers.map((c) => c.clientCode));
  for (const o of store.orders) {
    if (o.clientCode) used.add(o.clientCode);
  }
  return makeRandomClientCode(used);
}

function normalizeClientCode(raw: string): string {
  return raw.trim().toUpperCase();
}

function isValidClientCode(code: string): boolean {
  return /^CLI-[A-Z0-9]{4,12}$/.test(code);
}

const customerLookupHits = new Map<string, { count: number; resetAt: number }>();

function checkCustomerLookupRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = customerLookupHits.get(ip);
  if (!entry || now > entry.resetAt) {
    customerLookupHits.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 30) {
    return false;
  }
  entry.count += 1;
  return true;
}

const NOTIFICATION_TOPICS: NotificationTopic[] = [
  'newOrders',
  'statusUpdates',
  'paymentAlerts',
  'catalogPromos',
];

function buildDefaultChannels(): Record<NotificationTopic, ChannelToggles> {
  return {
    newOrders: { whatsapp: true, browser: true, email: true },
    statusUpdates: { whatsapp: true, browser: true, email: true },
    paymentAlerts: { whatsapp: true, browser: true, email: true },
    catalogPromos: { whatsapp: true, browser: false, email: false },
  };
}

function getDefaultPreferences(
  uid: string,
  email: string,
  displayName?: string
): UserNotificationPreferences {
  const emailLower = email.toLowerCase();
  const matchedManager = store.managers.find(
    (m) => m.active && m.ownerEmail && m.ownerEmail.toLowerCase() === emailLower
  );
  const defaultWhatsapp =
    emailLower === ADMIN_BOOTSTRAP_EMAIL.toLowerCase()
      ? store.config.whatsappNumber
      : matchedManager?.whatsappNumber || '';

  return {
    uid,
    email,
    displayName: displayName || matchedManager?.managerName || '',
    whatsappNumber: defaultWhatsapp,
    channels: buildDefaultChannels(),
    updatedAt: new Date().toISOString(),
  };
}

function findPreferencesForRecipient(params: {
  uid?: string;
  email?: string;
  phone?: string;
}): UserNotificationPreferences | null {
  if (params.uid && store.userPreferences[params.uid]) {
    return store.userPreferences[params.uid];
  }
  const allPrefs = Object.values(store.userPreferences);
  if (params.email) {
    const emailLower = params.email.trim().toLowerCase();
    const byEmail = allPrefs.find((p) => p.email.toLowerCase() === emailLower);
    if (byEmail) return byEmail;
  }
  if (params.phone) {
    const targetDigits = normalizePhone(params.phone);
    if (targetDigits.length >= 7) {
      const byPhone = allPrefs.find(
        (p) => p.whatsappNumber && normalizePhone(p.whatsappNumber) === targetDigits
      );
      if (byPhone) return byPhone;
    }
  }
  return null;
}

function isChannelEnabled(
  prefs: UserNotificationPreferences | null,
  topic: NotificationTopic,
  channel: NotificationChannel
): boolean {
  if (!prefs) {
    return topic === 'catalogPromos' ? channel === 'whatsapp' : true;
  }
  return Boolean(prefs.channels?.[topic]?.[channel]);
}

function appendDispatchLog(entry: Omit<NotificationDispatchLog, 'id' | 'timestamp'>) {
  const full: NotificationDispatchLog = {
    id: `nlog_${crypto.randomUUID()}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  store.notificationLogs = [full, ...store.notificationLogs].slice(0, 150);
  saveStore();
  return full;
}

interface VerifiedUser {
  uid: string;
  email: string;
  displayName?: string;
}

async function verifyAnyUserBearer(authHeader: string | undefined): Promise<VerifiedUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  if (token.startsWith('mgr_')) {
    const mgr = verifyManagerSessionToken(token);
    if (!mgr) return null;
    return {
      uid: mgr.id,
      email: mgr.ownerEmail || `${mgr.username || mgr.id}@gerencia.local`,
      displayName: mgr.managerName,
    };
  }

  if (!adminAuth) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded.email || decoded.email_verified !== true) return null;
    return {
      uid: decoded.uid,
      email: decoded.email,
      displayName: typeof decoded.name === 'string' ? decoded.name : undefined,
    };
  } catch {
    return null;
  }
}

interface StaffUser {
  uid: string;
  email: string;
  role: 'super_admin' | 'manager' | 'personal' | 'cliente' | 'unauthorized';
  manager: Manager | null;
  clientMeta?: {
    nombre?: string;
    empresa?: string;
    clientCode?: string;
    customerPhone?: string;
    ruc?: string;
    credHash?: string;
  };
}

function upsertServerManagerFromRecord(mgr: Manager) {
  const idx = store.managers.findIndex((m) => m.id === mgr.id);
  if (idx >= 0) {
    store.managers[idx] = {
      ...store.managers[idx],
      ...mgr,
      passwordHash: store.managers[idx].passwordHash,
    };
  } else {
    store.managers = [mgr, ...store.managers];
  }
  saveStore();
}

async function resolveStaffFromFirestoreWithCallerToken(params: {
  uid: string;
  emailLower: string;
  idToken: string;
}): Promise<{
  role: 'super_admin' | 'manager' | 'personal';
  manager: StoredManager | null;
  staffName?: string;
  staffEmpresa?: string;
} | null> {
  if (!firebaseTarget) return null;

  const adminDoc = await fetchFirestoreDocRest(`admins/${params.uid}`, params.idToken);
  if (adminDoc) {
    return { role: 'super_admin', manager: null };
  }

  const emailHash = crypto.createHash('sha256').update(params.emailLower).digest('hex');
  const accessDoc = await fetchFirestoreDocRest(`managerAccess/${emailHash}`, params.idToken);
  if (accessDoc && accessDoc.active !== false) {
    const managerId = typeof accessDoc.managerId === 'string' ? accessDoc.managerId.trim() : '';
    const mgrDoc = managerId
      ? await fetchFirestoreDocRest(`managers/${managerId}`, params.idToken)
      : null;
    const source = mgrDoc || accessDoc;
    if (source.active !== false) {
      const now = new Date().toISOString();
      const resolvedManager: StoredManager = {
        id: String(source.id || managerId || `mgr_${emailHash.slice(0, 8)}`),
        username: typeof source.username === 'string' ? source.username : undefined,
        ownerEmail: typeof source.ownerEmail === 'string' ? source.ownerEmail : params.emailLower,
        managerName: String(source.managerName || 'Gerente'),
        companyName: String(source.companyName || 'Sucursal'),
        companyRuc: typeof source.companyRuc === 'string' ? source.companyRuc : undefined,
        logoUrl:
          typeof source.logoUrl === 'string' && source.logoUrl.trim()
            ? source.logoUrl.trim()
            : undefined,
        whatsappNumber: String(source.whatsappNumber || DEFAULT_ADMIN_WHATSAPP),
        paymentAlias: typeof source.paymentAlias === 'string' ? source.paymentAlias : undefined,
        bankName: typeof source.bankName === 'string' ? source.bankName : undefined,
        bankAccountNumber:
          typeof source.bankAccountNumber === 'string' ? source.bankAccountNumber : undefined,
        bankAccountHolder:
          typeof source.bankAccountHolder === 'string' ? source.bankAccountHolder : undefined,
        active: source.active !== false,
        managerUid: params.uid,
        createdAt: typeof source.createdAt === 'string' && source.createdAt ? source.createdAt : now,
        updatedAt: typeof source.updatedAt === 'string' && source.updatedAt ? source.updatedAt : now,
      };

      upsertServerManagerFromRecord(resolvedManager);
      return { role: 'manager', manager: resolvedManager };
    }
  }

  const licDoc = await fetchFirestoreDocRest(`licencias/${emailHash}`, params.idToken);
  if (licDoc && licDoc.activa !== false && licDoc.role === 'personal') {
    const managerId = typeof licDoc.managerId === 'string' ? licDoc.managerId.trim() : '';
    const matchedLocalMgr = managerId ? store.managers.find((m) => m.id === managerId) || null : null;
    return {
      role: 'personal',
      manager: matchedLocalMgr,
      staffName: typeof licDoc.nombre === 'string' ? licDoc.nombre : undefined,
      staffEmpresa: typeof licDoc.empresa === 'string' ? licDoc.empresa : undefined,
    };
  }

  return null;
}

async function verifyStaffBearer(authHeader: string | undefined): Promise<StaffUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  if (token.startsWith('vl_')) {
    const sess = verifySessionToken(token);
    if (!sess) return null;
    if (sess.role === 'super_admin') {
      return {
        uid: 'vidalibre_env_admin',
        email: String(sess.email || ADMIN_BOOTSTRAP_EMAIL),
        role: 'super_admin',
        manager: null,
      };
    }
    let matchedMgr = sess.managerId
      ? store.managers.find((m) => m.id === sess.managerId)
      : sess.role === 'manager'
        ? store.managers.find((m) => m.username && m.username === sess.username)
        : undefined;
    if (!matchedMgr && typeof sess.managerId === 'string' && sess.managerId.trim()) {
      const cleanMgrId = sess.managerId.trim();
      const pubMgr = (await firestoreRestGetDoc(`publicManagers/${cleanMgrId}`).catch(
        () => null
      )) as Record<string, unknown> | null;
      const nowIso = new Date().toISOString();
      matchedMgr = {
        id: cleanMgrId,
        username: typeof sess.username === 'string' ? sess.username : undefined,
        ownerEmail:
          typeof sess.email === 'string' && sess.email.includes('@') ? sess.email : undefined,
        managerName: String(pubMgr?.managerName || sess.nombre || 'Gerente'),
        companyName: String(pubMgr?.companyName || sess.empresa || store.config.storeName),
        companyRuc: typeof pubMgr?.companyRuc === 'string' ? pubMgr.companyRuc : undefined,
        logoUrl:
          typeof pubMgr?.logoUrl === 'string' && pubMgr.logoUrl.trim()
            ? pubMgr.logoUrl.trim()
            : undefined,
        whatsappNumber: String(pubMgr?.whatsappNumber || store.config.whatsappNumber),
        paymentAlias: typeof pubMgr?.paymentAlias === 'string' ? pubMgr.paymentAlias : undefined,
        bankName: typeof pubMgr?.bankName === 'string' ? pubMgr.bankName : undefined,
        bankAccountNumber:
          typeof pubMgr?.bankAccountNumber === 'string' ? pubMgr.bankAccountNumber : undefined,
        bankAccountHolder:
          typeof pubMgr?.bankAccountHolder === 'string' ? pubMgr.bankAccountHolder : undefined,
        active: pubMgr ? pubMgr.active !== false : true,
        managerUid:
          typeof pubMgr?.managerUid === 'string'
            ? pubMgr.managerUid
            : typeof sess.managerUid === 'string'
              ? sess.managerUid
              : undefined,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (pubMgr && pubMgr.active !== false) {
        upsertServerManagerFromRecord(matchedMgr);
      }
    }
    if (sess.role === 'cliente') {
      return {
        uid: String(sess.uid || sess.username || 'cliente'),
        email: String(sess.email || `@${sess.username || 'cliente'}`),
        role: 'cliente',
        manager: matchedMgr ? sanitizeManagerForAdmin(matchedMgr) : null,
        clientMeta: {
          nombre: typeof sess.nombre === 'string' ? sess.nombre : undefined,
          empresa: typeof sess.empresa === 'string' ? sess.empresa : undefined,
          clientCode: typeof sess.clientCode === 'string' ? sess.clientCode : undefined,
          customerPhone: typeof sess.customerPhone === 'string' ? sess.customerPhone : undefined,
          ruc: typeof sess.ruc === 'string' ? sess.ruc : undefined,
          credHash: typeof sess.credHash === 'string' ? sess.credHash : undefined,
        },
      };
    }
    if (sess.role === 'personal') {
      return {
        uid: String(sess.uid || sess.username || 'personal'),
        email: String(sess.email || `@${sess.username || 'personal'}`),
        role: 'personal',
        manager: matchedMgr ? sanitizeManagerForAdmin(matchedMgr) : null,
        clientMeta: {
          nombre: typeof sess.nombre === 'string' ? sess.nombre : undefined,
          empresa: typeof sess.empresa === 'string' ? sess.empresa : undefined,
          customerPhone: typeof sess.customerPhone === 'string' ? sess.customerPhone : undefined,
          ruc: typeof sess.ruc === 'string' ? sess.ruc : undefined,
          credHash: typeof sess.credHash === 'string' ? sess.credHash : undefined,
        },
      };
    }
    return {
      uid: String(sess.uid || matchedMgr?.id || sess.username || 'staff'),
      email: String(sess.email || `@${sess.username || 'staff'}`),
      role: 'manager',
      manager: matchedMgr ? sanitizeManagerForAdmin(matchedMgr) : null,
      clientMeta: {
        nombre: typeof sess.nombre === 'string' ? sess.nombre : undefined,
        empresa: typeof sess.empresa === 'string' ? sess.empresa : undefined,
        credHash: typeof sess.credHash === 'string' ? sess.credHash : undefined,
      },
    };
  }

  if (token.startsWith('mgr_')) {
    const mgr = verifyManagerSessionToken(token);
    if (!mgr) return null;
    return {
      uid: mgr.id,
      email: mgr.ownerEmail || `@${mgr.username || mgr.id}`,
      role: 'manager',
      manager: sanitizeManagerForAdmin(mgr),
    };
  }

  if (!adminAuth) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded.email || decoded.email_verified !== true) return null;
    const emailLower = decoded.email.toLowerCase();
    if (emailLower === ADMIN_BOOTSTRAP_EMAIL.toLowerCase()) {
      return {
        uid: decoded.uid,
        email: decoded.email,
        role: 'super_admin',
        manager: null,
      };
    }

    const matchedManager = store.managers.find(
      (m) => m.active && m.ownerEmail && m.ownerEmail.toLowerCase() === emailLower
    );
    if (matchedManager) {
      if (matchedManager.managerUid !== decoded.uid) {
        matchedManager.managerUid = decoded.uid;
        saveStore();
      }
      return {
        uid: decoded.uid,
        email: decoded.email,
        role: 'manager',
        manager: sanitizeManagerForAdmin(matchedManager),
      };
    }

    // Fallback: verify directly against Firestore security-ruled docs using the user's own ID token
    const fsResolved = await resolveStaffFromFirestoreWithCallerToken({
      uid: decoded.uid,
      emailLower,
      idToken: token,
    });
    if (fsResolved?.role === 'super_admin') {
      return {
        uid: decoded.uid,
        email: decoded.email,
        role: 'super_admin',
        manager: null,
      };
    }
    if (fsResolved?.role === 'manager' && fsResolved.manager) {
      return {
        uid: decoded.uid,
        email: decoded.email,
        role: 'manager',
        manager: sanitizeManagerForAdmin(fsResolved.manager),
      };
    }
    if (fsResolved?.role === 'personal') {
      return {
        uid: decoded.uid,
        email: decoded.email,
        role: 'personal',
        manager: fsResolved.manager ? sanitizeManagerForAdmin(fsResolved.manager) : null,
        clientMeta: {
          nombre: fsResolved.staffName,
          empresa: fsResolved.staffEmpresa,
        },
      };
    }

    return {
      uid: decoded.uid,
      email: decoded.email,
      role: 'unauthorized',
      manager: null,
    };
  } catch {
    return null;
  }
}

interface AuthedRequest extends Request {
  staffUser?: StaffUser;
  verifiedUser?: VerifiedUser;
}

async function requireVerifiedUser(req: AuthedRequest, res: Response, next: NextFunction) {
  const user = await verifyAnyUserBearer(req.headers.authorization);
  if (!user) {
    res.status(401).json({ error: 'Se requiere iniciar sesión con una cuenta verificada.' });
    return;
  }
  req.verifiedUser = user;
  next();
}

async function requireStaff(req: AuthedRequest, res: Response, next: NextFunction) {
  const staff = await verifyStaffBearer(req.headers.authorization);
  if (!staff) {
    res.status(401).json({ error: 'Se requiere iniciar sesión con una cuenta verificada.' });
    return;
  }
  if (staff.role === 'unauthorized' || staff.role === 'cliente') {
    res.status(403).json({
      error: 'Esta cuenta no está habilitada como Administrador General ni como Gerente activo.',
    });
    return;
  }
  req.staffUser = staff;
  next();
}

async function requireSuperAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  const staff = await verifyStaffBearer(req.headers.authorization);
  if (!staff) {
    res.status(401).json({ error: 'Se requiere sesión de administrador general.' });
    return;
  }
  if (staff.role !== 'super_admin') {
    res.status(403).json({
      error: 'Esta acción está reservada al Administrador General.',
    });
    return;
  }
  req.staffUser = staff;
  next();
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// WebSocket room tracking
interface SocketClientMeta {
  ws: WebSocket;
  role: 'admin' | 'customer' | 'public';
  staffRole?: 'super_admin' | 'manager' | 'personal';
  uid?: string;
  email?: string;
  managerId?: string;
  orderId?: string;
}

const wsClients = new Set<SocketClientMeta>();

function broadcastEvent(
  target: { role: 'admin'; managerId?: string } | { role: 'customer'; orderId: string },
  eventName: string,
  payload: unknown
) {
  const frame = JSON.stringify({ event: eventName, payload });
  for (const client of wsClients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (target.role === 'admin' && client.role === 'admin') {
      if (
        client.staffRole === 'super_admin' ||
        (client.staffRole === 'personal' && !client.managerId) ||
        (target.managerId && client.managerId === target.managerId)
      ) {
        client.ws.send(frame);
      }
    } else if (
      target.role === 'customer' &&
      client.role === 'customer' &&
      client.orderId === target.orderId
    ) {
      client.ws.send(frame);
    }
  }
}

function broadcastToUserUid(uid: string, eventName: string, payload: unknown): number {
  const frame = JSON.stringify({ event: eventName, payload });
  let delivered = 0;
  for (const client of wsClients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (client.uid === uid) {
      client.ws.send(frame);
      delivered += 1;
    }
  }
  return delivered;
}

async function dispatchPushNotification(params: {
  role: 'admin' | 'customer';
  topic?: NotificationTopic;
  recipientEmail?: string;
  recipientPhone?: string;
  managerId?: string;
  orderId?: string;
  orderCode?: string;
  title: string;
  body: string;
  url: string;
}) {
  const topic: NotificationTopic = params.topic || 'statusUpdates';

  // Resolve target email for preference lookup
  const targetEmail =
    params.recipientEmail ||
    (params.role === 'admin'
      ? params.managerId
        ? store.managers.find((m) => m.id === params.managerId)?.ownerEmail || ADMIN_BOOTSTRAP_EMAIL
        : ADMIN_BOOTSTRAP_EMAIL
      : undefined);

  const prefs = findPreferencesForRecipient({
    email: targetEmail,
    phone: params.recipientPhone,
  });

  // Record Email channel dispatch if user has email notifications enabled
  if (targetEmail) {
    const emailAllowed = isChannelEnabled(prefs, topic, 'email');
    appendDispatchLog({
      recipientEmail: targetEmail,
      channel: 'email',
      topic,
      title: params.title,
      body: params.body,
      status: emailAllowed ? 'logged' : 'skipped_by_preference',
    });
  }

  const browserAllowed = isChannelEnabled(prefs, topic, 'browser');
  if (!browserAllowed) {
    appendDispatchLog({
      recipientEmail: targetEmail,
      recipientPhone: params.recipientPhone,
      channel: 'browser',
      topic,
      title: params.title,
      body: params.body,
      status: 'skipped_by_preference',
    });
    return;
  }

  const notification: RealtimeNotification = {
    id: `notif_${crypto.randomUUID()}`,
    title: params.title,
    body: params.body,
    orderId: params.orderId,
    orderCode: params.orderCode,
    managerId: params.managerId,
    role: params.role,
    timestamp: new Date().toISOString(),
    read: false,
  };

  store.notifications = [notification, ...store.notifications].slice(0, 100);
  saveStore();

  // 1. Live WebSocket notification for open tabs
  if (params.role === 'admin') {
    broadcastEvent({ role: 'admin', managerId: params.managerId }, 'notification:push', notification);
  } else if (params.orderId) {
    broadcastEvent(
      { role: 'customer', orderId: params.orderId },
      'notification:push',
      notification
    );
  }

  // 2. Web Push (Service Worker) for backgrounded tabs / desktop OS notifications
  const rawMatchingSubs = store.pushSubscriptions.filter((sub) => {
    if (params.role === 'admin') {
      return (
        (sub.role === 'admin' && (!sub.managerId || sub.managerId === params.managerId)) ||
        (sub.role === 'user' && prefs?.uid && sub.uid === prefs.uid)
      );
    }
    return (
      (sub.role === 'customer' && sub.orderId === params.orderId) ||
      (sub.role === 'user' && prefs?.uid && sub.uid === prefs.uid)
    );
  });

  const seenEndpoints = new Set<string>();
  const matchingSubs = rawMatchingSubs.filter((sub) => {
    const ep = sub.subscription?.endpoint;
    if (!ep || seenEndpoints.has(ep)) return false;
    seenEndpoints.add(ep);
    return true;
  });

  const staleIds: string[] = [];
  await Promise.all(
    matchingSubs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          sub.subscription,
          JSON.stringify({
            title: params.title,
            body: params.body,
            url: params.url,
            tag: params.orderId || 'vidalibre-admin',
          })
        );
      } catch (err: unknown) {
        const statusCode =
          typeof err === 'object' && err !== null && 'statusCode' in err
            ? (err as { statusCode?: number }).statusCode
            : undefined;
        if (statusCode === 404 || statusCode === 410) {
          staleIds.push(sub.id);
        }
      }
    })
  );

  if (staleIds.length > 0) {
    store.pushSubscriptions = store.pushSubscriptions.filter(
      (sub) => !staleIds.includes(sub.id)
    );
    saveStore();
  }
}

function transitionOrderStatus(
  order: StoredOrder,
  nextStatus: OrderStatus,
  note?: string
): StoredOrder {
  const now = new Date().toISOString();
  order.status = nextStatus;
  if (nextStatus === 'paid' && order.paymentStatus === 'unpaid') {
    order.paymentStatus = 'paid';
  }
  order.updatedAt = now;
  order.timeline.push({
    status: nextStatus,
    label: STATUS_LABELS[nextStatus],
    timestamp: now,
    note,
  });
  return order;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // Explicit CORS allowlist for split frontend/backend hosting (never wildcard '*' on auth routes)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim()) {
      const normalizedOrigin = normalizeOriginUrl(originHeader);
      const allowedOrigins = getAllowedCorsOrigins(req);
      if (normalizedOrigin && allowedOrigins.has(normalizedOrigin)) {
        res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, X-Requested-With'
        );
        res.setHeader('Access-Control-Max-Age', '86400');
      }
      if (req.method === 'OPTIONS') {
        res.status(normalizedOrigin && allowedOrigins.has(normalizedOrigin) ? 204 : 403).end();
        return;
      }
    }
    next();
  });

  // Healthcheck for Render, Railway, Fly.io, and VPS monitors
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'vidalibre-api',
      firebaseAuthConfigured: Boolean(adminAuth),
      vapidConfigured: Boolean(vapidKeys.publicKey && vapidKeys.privateKey),
      managersCount: store.managers.length,
      productsCount: store.products.length,
      ordersCount: store.orders.length,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // Ensure Service Worker script is never aggressively cached by browser/proxies
  app.use('/sw.js', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Service-Worker-Allowed', '/');
    next();
  });

  // Stripe Webhook requires raw body BEFORE express.json()
  app.post(
    '/api/webhooks/stripe',
    express.raw({ type: 'application/json' }),
    async (req: Request, res: Response) => {
      const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
      if (!stripeClient || !webhookSecret) {
        res.status(400).json({ error: 'Stripe webhook not configured' });
        return;
      }

      const sig = req.headers['stripe-signature'];
      if (typeof sig !== 'string') {
        res.status(400).json({ error: 'Missing stripe-signature' });
        return;
      }

      try {
        const event = stripeClient.webhooks.constructEvent(req.body, sig, webhookSecret);
        if (event.type === 'checkout.session.completed') {
          const session = event.data.object as Stripe.Checkout.Session;
          const orderId = session.metadata?.orderId;
          if (orderId) {
            const order = store.orders.find((o) => o.id === orderId);
            if (order && order.paymentStatus !== 'paid') {
              order.paymentStatus = 'paid';
              order.paymentReference = session.id;
              transitionOrderStatus(order, 'paid', 'Pago confirmado vía Stripe');
              saveStore();

              const publicOrder = sanitizeOrderForClient(order);
              broadcastEvent(
                { role: 'admin', managerId: order.managerId },
                'order:updated',
                publicOrder
              );
              broadcastEvent(
                { role: 'customer', orderId: order.id },
                'order:updated',
                publicOrder
              );

              await dispatchPushNotification({
                role: 'admin',
                topic: 'paymentAlerts',
                managerId: order.managerId,
                orderId: order.id,
                orderCode: order.orderCode,
                title: `Pago recibido · ${order.orderCode}`,
                body: `${order.customerName} completó el pago de ${formatMoney(order.totalCents, order.currency)}.`,
                url: '/?vista=admin',
              });
              await dispatchPushNotification({
                role: 'customer',
                topic: 'paymentAlerts',
                recipientEmail: order.customerEmail,
                recipientPhone: order.customerPhone,
                orderId: order.id,
                orderCode: order.orderCode,
                title: `Pago confirmado · ${order.orderCode}`,
                body: 'Tu pago fue verificado. Ya estamos preparando tu pedido.',
                url: `/?pedido=${order.id}`,
              });
            }
          }
        }
        res.json({ received: true });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Webhook signature verification failed',
        });
      }
    }
  );

  app.use(express.json({ limit: '1mb' }));

  const UPLOADED_IMAGE_FILENAME_RE = /^prod_[a-f0-9]{16}\.(jpg|png|webp)$/;

  function detectImageExtensionFromBytes(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'jpg';
    }
    if (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'png';
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'webp';
    }
    return null;
  }

  function isSafeProductImageUrl(rawUrl: string): boolean {
    if (!rawUrl || rawUrl.length > 80000 || /\s/.test(rawUrl)) return false;
    if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(rawUrl)) {
      return true;
    }
    if (rawUrl.length > 500) return false;
    if (rawUrl === '/brand-logo.png') return true;
    if (rawUrl.startsWith('/uploads/')) {
      return UPLOADED_IMAGE_FILENAME_RE.test(rawUrl.slice('/uploads/'.length));
    }
    if (
      (rawUrl.startsWith('/src/assets/') || rawUrl.startsWith('/assets/')) &&
      !rawUrl.includes('..')
    ) {
      return /^\/(?:src\/)?assets\/[a-zA-Z0-9_./-]+$/.test(rawUrl);
    }
    try {
      const parsed = new URL(rawUrl);
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  // Serve uploaded product images safely before Vite / static catch-all
  app.get('/uploads/:filename', (req: Request, res: Response) => {
    const filename = String(req.params.filename || '');
    if (!UPLOADED_IMAGE_FILENAME_RE.test(filename)) {
      res.status(404).end();
      return;
    }
    const resolvedPath = path.resolve(UPLOADS_DIR, filename);
    if (!resolvedPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(resolvedPath)) {
      res.status(404).end();
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    const contentType =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(resolvedPath);
  });

  app.post(
    '/api/admin/upload-image',
    requireStaff,
    express.raw({
      type: ['image/jpeg', 'image/png', 'image/webp'],
      limit: '4mb',
    }),
    (req: AuthedRequest, res: Response) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({
          error: 'Envía una imagen válida en formato JPG, PNG o WebP (máx. 4 MB).',
        });
        return;
      }
      if (req.body.length > 4 * 1024 * 1024) {
        res.status(413).json({ error: 'La imagen supera el límite máximo de 4 MB.' });
        return;
      }
      const ext = detectImageExtensionFromBytes(req.body);
      if (!ext) {
        res.status(400).json({
          error: 'Formato de archivo no válido. Solo se permiten imágenes JPG, PNG o WebP.',
        });
        return;
      }

      if (!fs.existsSync(UPLOADS_DIR)) {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      }
      const filename = `prod_${crypto.randomBytes(8).toString('hex')}.${ext}`;
      const targetPath = path.resolve(UPLOADS_DIR, filename);
      if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({ error: 'Ruta de archivo inválida.' });
        return;
      }

      fs.writeFileSync(targetPath, req.body);
      res.status(201).json({ imageUrl: `/uploads/${filename}` });
    }
  );

  // Public integration capabilities (no secrets exposed)
  app.get('/api/integrations/status', (_req: Request, res: Response) => {
    res.json({
      whatsappCloudConfigured: getSanitizedWhatsAppCloudStatus().configured,
      stripeConfigured: Boolean(stripeClient),
      webPushReady: true,
    });
  });

  // Public VAPID key for browser push subscription
  app.get('/api/push/vapid-public-key', (_req: Request, res: Response) => {
    res.json({ publicKey: vapidKeys.publicKey });
  });

  // Subscribe browser to Web Push (verified Admin/Manager, verified User, OR verified Order Access Token)
  app.post('/api/push/subscribe', async (req: Request, res: Response) => {
    const body = req.body as {
      role?: 'admin' | 'customer' | 'user';
      orderId?: string;
      accessToken?: string;
      subscription?: webpush.PushSubscription;
    };

    const rawSub = body.subscription;
    if (
      !rawSub ||
      typeof rawSub.endpoint !== 'string' ||
      !rawSub.keys ||
      typeof rawSub.keys.p256dh !== 'string' ||
      typeof rawSub.keys.auth !== 'string'
    ) {
      res.status(400).json({ error: 'Suscripción push inválida o incompleta.' });
      return;
    }

    let endpointUrl: URL;
    try {
      endpointUrl = new URL(rawSub.endpoint.trim());
    } catch {
      res.status(400).json({ error: 'Endpoint de suscripción push inválido.' });
      return;
    }
    if (endpointUrl.protocol !== 'https:') {
      res.status(400).json({ error: 'El endpoint de suscripción push debe usar HTTPS.' });
      return;
    }

    const cleanSubscription: webpush.PushSubscription = {
      endpoint: endpointUrl.toString(),
      expirationTime:
        typeof rawSub.expirationTime === 'number' ? rawSub.expirationTime : null,
      keys: {
        p256dh: rawSub.keys.p256dh.trim(),
        auth: rawSub.keys.auth.trim(),
      },
    };

    let subManagerId: string | undefined;
    let subUid: string | undefined;
    if (body.role === 'admin') {
      const staff = await verifyStaffBearer(req.headers.authorization);
      if (!staff || staff.role === 'unauthorized') {
        res.status(401).json({ error: 'No autorizado para suscripción administrativa.' });
        return;
      }
      subManagerId = staff.manager?.id;
      subUid = staff.uid;
    } else if (body.role === 'user') {
      const verified = await verifyAnyUserBearer(req.headers.authorization);
      if (!verified) {
        res.status(401).json({ error: 'Inicia sesión para suscribir este navegador.' });
        return;
      }
      subUid = verified.uid;
    } else if (body.role === 'customer') {
      const order = store.orders.find((o) => o.id === body.orderId);
      if (!order || !body.accessToken || !safeTokenEquals(order.accessToken, body.accessToken)) {
        res.status(403).json({ error: 'Token de pedido inválido para notificaciones.' });
        return;
      }
    } else {
      res.status(400).json({ error: 'Rol inválido.' });
      return;
    }

    const now = new Date().toISOString();
    const existingIndex = store.pushSubscriptions.findIndex(
      (s) =>
        s.subscription.endpoint === cleanSubscription.endpoint &&
        s.role === body.role &&
        s.uid === subUid &&
        s.managerId === subManagerId &&
        s.orderId === body.orderId
    );
    if (existingIndex >= 0) {
      store.pushSubscriptions[existingIndex] = {
        ...store.pushSubscriptions[existingIndex],
        subscription: cleanSubscription,
        updatedAt: now,
      };
    } else {
      store.pushSubscriptions.push({
        id: `push_${crypto.randomUUID()}`,
        role: body.role,
        uid: subUid,
        managerId: subManagerId,
        orderId: body.orderId,
        subscription: cleanSubscription,
        createdAt: now,
        updatedAt: now,
      });
    }
    saveStore();

    const activeCount =
      body.role === 'admin'
        ? store.pushSubscriptions.filter(
            (s) =>
              s.role === 'admin' &&
              (subManagerId ? s.managerId === subManagerId : !s.managerId)
          ).length
        : 1;

    res.json({ ok: true, activeSubscriptionsCount: activeCount });
  });

  // Unsubscribe browser from Web Push (scoped strictly to authenticated caller)
  app.post('/api/push/unsubscribe', async (req: Request, res: Response) => {
    const body = req.body as {
      role?: 'admin' | 'customer' | 'user';
      endpoint?: string;
      orderId?: string;
      accessToken?: string;
    };
    const targetEndpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';

    if (body.role === 'admin') {
      const staff = await verifyStaffBearer(req.headers.authorization);
      if (!staff || staff.role === 'unauthorized') {
        res.status(401).json({ error: 'No autorizado.' });
        return;
      }
      const before = store.pushSubscriptions.length;
      store.pushSubscriptions = store.pushSubscriptions.filter((s) => {
        if (s.role !== 'admin') return true;
        const belongsToStaff = staff.manager?.id
          ? s.managerId === staff.manager.id
          : !s.managerId && (s.uid === staff.uid || !s.uid);
        if (!belongsToStaff) return true;
        if (targetEndpoint && s.subscription.endpoint !== targetEndpoint) return true;
        return false;
      });
      if (store.pushSubscriptions.length !== before) {
        saveStore();
      }
      res.json({ ok: true, removed: before - store.pushSubscriptions.length });
      return;
    }

    if (body.role === 'user') {
      const verified = await verifyAnyUserBearer(req.headers.authorization);
      if (!verified) {
        res.status(401).json({ error: 'No autorizado.' });
        return;
      }
      const before = store.pushSubscriptions.length;
      store.pushSubscriptions = store.pushSubscriptions.filter((s) => {
        if (s.role !== 'user' || s.uid !== verified.uid) return true;
        if (targetEndpoint && s.subscription.endpoint !== targetEndpoint) return true;
        return false;
      });
      if (store.pushSubscriptions.length !== before) {
        saveStore();
      }
      res.json({ ok: true, removed: before - store.pushSubscriptions.length });
      return;
    }

    if (body.role === 'customer') {
      const order = store.orders.find((o) => o.id === body.orderId);
      if (!order || !body.accessToken || !safeTokenEquals(order.accessToken, body.accessToken)) {
        res.status(403).json({ error: 'Token de pedido inválido.' });
        return;
      }
      const before = store.pushSubscriptions.length;
      store.pushSubscriptions = store.pushSubscriptions.filter((s) => {
        if (s.role !== 'customer' || s.orderId !== order.id) return true;
        if (targetEndpoint && s.subscription.endpoint !== targetEndpoint) return true;
        return false;
      });
      if (store.pushSubscriptions.length !== before) {
        saveStore();
      }
      res.json({ ok: true, removed: before - store.pushSubscriptions.length });
      return;
    }

    res.status(400).json({ error: 'Rol inválido.' });
  });

  // Admin/Manager push subscription diagnostics for the current staff account
  app.get('/api/admin/push/status', requireStaff, (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    const endpoint = typeof req.query.endpoint === 'string' ? req.query.endpoint.trim() : '';
    const staffSubs = store.pushSubscriptions.filter((s) => {
      if (s.role !== 'admin') return false;
      return staff.manager?.id ? s.managerId === staff.manager.id : !s.managerId;
    });
    const currentEndpointSubscribed = endpoint
      ? staffSubs.some((s) => s.subscription.endpoint === endpoint)
      : false;

    res.json({
      vapidConfigured: Boolean(vapidKeys.publicKey && vapidKeys.privateKey),
      activeSubscriptionsCount: staffSubs.length,
      currentEndpointSubscribed,
    });
  });

  // Send a test system push notification to the authenticated admin/manager devices
  app.post('/api/admin/push/test', requireStaff, async (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    const body = req.body as { endpoint?: string };
    const preferredEndpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : '';

    const staffSubs = store.pushSubscriptions.filter((s) => {
      if (s.role !== 'admin') return false;
      return staff.manager?.id ? s.managerId === staff.manager.id : !s.managerId;
    });

    const targets = preferredEndpoint
      ? staffSubs.filter((s) => s.subscription.endpoint === preferredEndpoint)
      : staffSubs;

    const effectiveTargets = targets.length > 0 ? targets : staffSubs;
    const seenEndpoints = new Set<string>();
    const uniqueTargets = effectiveTargets.filter((sub) => {
      const ep = sub.subscription?.endpoint;
      if (!ep || seenEndpoints.has(ep)) return false;
      seenEndpoints.add(ep);
      return true;
    });

    const title = `Notificación de prueba · ${store.config.storeName}`;
    const messageBody = staff.manager
      ? `Alertas push del sistema activas para ${staff.manager.companyName}.`
      : 'Las notificaciones push del sistema están operativas en este dispositivo.';

    const notification: RealtimeNotification = {
      id: `notif_${crypto.randomUUID()}`,
      title,
      body: messageBody,
      managerId: staff.manager?.id,
      role: 'admin',
      timestamp: new Date().toISOString(),
      read: false,
    };

    broadcastEvent(
      { role: 'admin', managerId: staff.manager?.id },
      'notification:push',
      notification
    );

    let sentCount = 0;
    let failedCount = 0;
    const staleIds: string[] = [];

    await Promise.all(
      uniqueTargets.map(async (sub) => {
        try {
          await webpush.sendNotification(
            sub.subscription,
            JSON.stringify({
              title,
              body: messageBody,
              url: '/?vista=admin',
              tag: 'vidalibre-admin-test',
            })
          );
          sentCount += 1;
        } catch (err: unknown) {
          failedCount += 1;
          const statusCode =
            typeof err === 'object' && err !== null && 'statusCode' in err
              ? (err as { statusCode?: number }).statusCode
              : undefined;
          if (statusCode === 404 || statusCode === 410) {
            staleIds.push(sub.id);
          }
        }
      })
    );

    if (staleIds.length > 0) {
      store.pushSubscriptions = store.pushSubscriptions.filter(
        (sub) => !staleIds.includes(sub.id)
      );
      saveStore();
    }

    res.json({
      ok: sentCount > 0 || uniqueTargets.length === 0,
      sentCount,
      failedCount,
      staleRemoved: staleIds.length,
      registeredTargets: uniqueTargets.length,
    });
  });

  // Public store config (with optional ?gerente=<managerId> attribution) & product catalog
  app.get('/api/config', async (req: Request, res: Response) => {
    const managerIdParam = typeof req.query.gerente === 'string' ? req.query.gerente.trim() : '';
    let activeManager = managerIdParam
      ? store.managers.find((m) => m.id === managerIdParam && m.active) || null
      : null;

    if (managerIdParam && !activeManager && /^[a-zA-Z0-9_-]{3,80}$/.test(managerIdParam)) {
      const publicMgrDoc = await fetchFirestoreDocRest(`publicManagers/${managerIdParam}`);
      if (publicMgrDoc && publicMgrDoc.active !== false) {
        const hydratedMgr: StoredManager = {
          id: String(publicMgrDoc.id || managerIdParam),
          managerName: String(publicMgrDoc.managerName || 'Gerente'),
          companyName: String(publicMgrDoc.companyName || 'Sucursal'),
          companyRuc:
            typeof publicMgrDoc.companyRuc === 'string' ? publicMgrDoc.companyRuc : undefined,
          logoUrl:
            typeof publicMgrDoc.logoUrl === 'string' && publicMgrDoc.logoUrl.trim()
              ? publicMgrDoc.logoUrl.trim()
              : undefined,
          whatsappNumber: String(publicMgrDoc.whatsappNumber || store.config.whatsappNumber),
          paymentAlias:
            typeof publicMgrDoc.paymentAlias === 'string' ? publicMgrDoc.paymentAlias : undefined,
          bankName: typeof publicMgrDoc.bankName === 'string' ? publicMgrDoc.bankName : undefined,
          bankAccountNumber:
            typeof publicMgrDoc.bankAccountNumber === 'string'
              ? publicMgrDoc.bankAccountNumber
              : undefined,
          bankAccountHolder:
            typeof publicMgrDoc.bankAccountHolder === 'string'
              ? publicMgrDoc.bankAccountHolder
              : undefined,
          active: true,
          managerUid:
            typeof publicMgrDoc.managerUid === 'string' ? publicMgrDoc.managerUid : undefined,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        upsertServerManagerFromRecord(hydratedMgr);
        activeManager = hydratedMgr;
      }
    }

    res.json({
      config: store.config,
      activeManager: activeManager ? sanitizeManagerPublic(activeManager) : null,
    });
  });

  app.get('/api/products', async (_req: Request, res: Response) => {
    let activeProducts = store.products.filter((p) => p.active);
    if (firebaseTarget && store.managers.length === 0 && store.orders.length === 0) {
      const fsProducts = await runFirestoreActiveProductsQueryRest();
      if (fsProducts.length > 0) {
        const mergedMap = new Map<string, Product>(
          store.products.filter((p) => Boolean(p?.id)).map((p) => [p.id, p])
        );
        for (const fp of fsProducts) {
          if (fp?.id && !mergedMap.has(fp.id)) {
            mergedMap.set(fp.id, fp);
          }
        }
        store.products = Array.from(mergedMap.values());
        saveStore();
        activeProducts = store.products.filter((p) => p.active);
      }
    }
    res.json({ products: activeProducts });
  });

  app.get('/api/orders/new-code', (_req: Request, res: Response) => {
    let candidate = `PED-${Math.floor(1000 + crypto.randomInt(9000))}`;
    while (store.orders.some((o) => o.orderCode === candidate)) {
      candidate = `PED-${Math.floor(1000 + crypto.randomInt(9000))}`;
    }
    res.json({
      orderCode: candidate,
      billingDate: new Date().toISOString(),
    });
  });

  // Register or update a customer profile and assign a unique clientCode
  app.post('/api/customers/register', (req: Request, res: Response) => {
    const body = req.body as {
      clientCode?: string;
      customerName?: string;
      customerPhone?: string;
      ruc?: string;
      shippingAddress?: string;
      customerEmail?: string;
      locationUrl?: string;
      locationLat?: number;
      locationLng?: number;
    };

    const customerName = String(body.customerName || '').trim().slice(0, 120);
    const customerPhone = String(body.customerPhone || '').trim().slice(0, 24);
    const ruc = String(body.ruc || '').trim().slice(0, 32);
    const shippingAddress = body.shippingAddress
      ? String(body.shippingAddress).trim().slice(0, 300)
      : undefined;
    const customerEmail = body.customerEmail
      ? String(body.customerEmail).trim().slice(0, 254)
      : undefined;
    const rawLocationUrl = body.locationUrl ? String(body.locationUrl).trim().slice(0, 350) : '';
    const locationUrl = /^https?:\/\//i.test(rawLocationUrl) ? rawLocationUrl : undefined;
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
      res.status(400).json({ error: 'Ingresa un Nombre o Razón Social válido.' });
      return;
    }
    if (normalizePhone(customerPhone).length < 7) {
      res.status(400).json({ error: 'Ingresa un número de teléfono válido (mínimo 7 dígitos).' });
      return;
    }
    if (ruc.length < 4) {
      res.status(400).json({ error: 'Ingresa un RUC o número de documento válido.' });
      return;
    }

    const now = new Date().toISOString();
    const requestedClientCode = body.clientCode ? normalizeClientCode(String(body.clientCode)) : '';

    if (requestedClientCode) {
      if (!isValidClientCode(requestedClientCode)) {
        res.status(400).json({ error: 'Formato de número de cliente inválido (ej. CLI-7K9P2M).' });
        return;
      }
      const existingIdx = store.customers.findIndex((c) => c.clientCode === requestedClientCode);
      const updated: CustomerProfile =
        existingIdx >= 0
          ? {
              ...store.customers[existingIdx],
              customerName,
              customerPhone,
              ruc,
              shippingAddress: shippingAddress || store.customers[existingIdx].shippingAddress,
              customerEmail: customerEmail || store.customers[existingIdx].customerEmail,
              locationUrl: locationUrl || store.customers[existingIdx].locationUrl,
              locationLat: locationLat ?? store.customers[existingIdx].locationLat,
              locationLng: locationLng ?? store.customers[existingIdx].locationLng,
              updatedAt: now,
            }
          : {
              clientCode: requestedClientCode,
              customerName,
              customerPhone,
              ruc,
              shippingAddress,
              customerEmail,
              locationUrl,
              locationLat,
              locationLng,
              createdAt: now,
              updatedAt: now,
            };
      if (existingIdx >= 0) {
        store.customers[existingIdx] = updated;
      } else {
        store.customers = [updated, ...store.customers];
      }
      saveStore();
      res.json({ customer: updated, isReturning: existingIdx >= 0 });
      return;
    }

    const clientCode = generateUniqueClientCode();
    const created: CustomerProfile = {
      clientCode,
      customerName,
      customerPhone,
      ruc,
      shippingAddress,
      customerEmail,
      locationUrl,
      locationLat,
      locationLng,
      createdAt: now,
      updatedAt: now,
    };
    store.customers = [created, ...store.customers];
    saveStore();
    res.status(201).json({ customer: created, isReturning: false });
  });

  // Lookup customer profile and all previous orders by unique clientCode
  app.get('/api/customers/:clientCode', async (req: Request, res: Response) => {
    const requesterIp = req.ip || 'unknown';
    if (!checkCustomerLookupRateLimit(requesterIp)) {
      res.status(429).json({
        error: 'Demasiadas consultas seguidas. Espera unos segundos e intenta de nuevo.',
      });
      return;
    }

    const code = normalizeClientCode(String(req.params.clientCode || ''));
    if (!isValidClientCode(code)) {
      res.status(400).json({
        error: 'Ingresa un número de cliente válido (formato CLI-XXXXXX).',
      });
      return;
    }

    let customer: CustomerProfile | undefined = store.customers.find((c) => c.clientCode === code);
    if (!customer) {
      const matchedUser = store.usuarios.find(
        (u) => u.role === 'cliente' && normalizeClientCode(u.clientCode || '') === code
      );
      if (matchedUser) {
        customer = {
          clientCode: code,
          customerName: matchedUser.nombre,
          customerPhone: matchedUser.whatsappNumber || '',
          ruc: matchedUser.ruc || '',
          customerEmail: matchedUser.email || undefined,
          createdAt: matchedUser.createdAt,
          updatedAt: matchedUser.updatedAt,
        };
      }
    }
    if (!customer) {
      const matchingOrder = store.orders
        .filter((o) => normalizeClientCode(o.clientCode || '') === code)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
      if (matchingOrder) {
        customer = {
          clientCode: code,
          customerName: matchingOrder.customerName,
          customerPhone: matchingOrder.customerPhone || '',
          ruc: matchingOrder.ruc || '',
          shippingAddress: matchingOrder.shippingAddress || undefined,
          customerEmail: matchingOrder.customerEmail || undefined,
          locationUrl: matchingOrder.locationUrl || undefined,
          locationLat: matchingOrder.locationLat,
          locationLng: matchingOrder.locationLng,
          createdAt: matchingOrder.createdAt,
          updatedAt: matchingOrder.updatedAt,
        };
      }
    }
    if (!customer) {
      const codeHash = computeClientCodeProfileHash(code);
      const fsProfile = (await firestoreRestGetDoc(`clientCodeProfiles/${codeHash}`).catch(
        () => null
      )) as Record<string, unknown> | null;
      if (fsProfile && fsProfile.customerName) {
        customer = {
          clientCode: code,
          customerName: String(fsProfile.customerName),
          customerPhone: String(fsProfile.customerPhone || ''),
          ruc: String(fsProfile.ruc || ''),
          shippingAddress: fsProfile.shippingAddress ? String(fsProfile.shippingAddress) : undefined,
          customerEmail: fsProfile.customerEmail ? String(fsProfile.customerEmail) : undefined,
          locationUrl: fsProfile.locationUrl ? String(fsProfile.locationUrl) : undefined,
          locationLat: typeof fsProfile.locationLat === 'number' ? fsProfile.locationLat : undefined,
          locationLng: typeof fsProfile.locationLng === 'number' ? fsProfile.locationLng : undefined,
          createdAt: String(fsProfile.updatedAt || new Date().toISOString()),
          updatedAt: String(fsProfile.updatedAt || new Date().toISOString()),
        };
      }
    }

    if (!customer) {
      const restCodeOrders = (await firestoreRestGetDoc(
        `clientCodeOrders/${computeClientCodeOrdersHash(code)}`
      ).catch(() => null)) as { orders?: CustomerOrderSummary[] } | null;
      const fsOrders = Array.isArray(restCodeOrders?.orders) ? restCodeOrders.orders : [];
      if (fsOrders.length > 0) {
        const latest = fsOrders[0];
        const fallbackCustomer: CustomerProfile = {
          clientCode: code,
          customerName: latest.customerName || 'Cliente',
          customerPhone: latest.customerPhone || '',
          ruc: latest.ruc || '',
          shippingAddress: latest.shippingAddress,
          customerEmail: latest.customerEmail,
          createdAt: latest.createdAt,
          updatedAt: latest.updatedAt,
        };
        const totalSpentFs = fsOrders
          .filter((o) => o.status !== 'cancelled')
          .reduce((sum, o) => sum + Number(o.totalCents || 0), 0);
        res.json({
          customer: fallbackCustomer,
          orders: fsOrders,
          summary: {
            orderCount: fsOrders.length,
            totalSpentCents: totalSpentFs,
            currency: fsOrders[0]?.currency || store.config.currency,
            lastOrderAt: fsOrders[0]?.createdAt || null,
          },
        });
        return;
      }
      res.status(404).json({
        error: 'No encontramos un cliente registrado con ese número único.',
      });
      return;
    }

    const baseUrl = getBaseUrl(req);
    const matchingOrders = store.orders
      .filter((o) => o.clientCode === customer.clientCode)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    let orders: CustomerOrderSummary[] = matchingOrders.map((o) => ({
      ...sanitizeOrderForClient(o),
      trackingToken: o.accessToken,
      trackingUrl: `${baseUrl}/?pedido=${encodeURIComponent(o.id)}&token=${encodeURIComponent(o.accessToken)}`,
    }));

    if (orders.length === 0) {
      const restCodeOrders = (await firestoreRestGetDoc(
        `clientCodeOrders/${computeClientCodeOrdersHash(code)}`
      ).catch(() => null)) as { orders?: CustomerOrderSummary[] } | null;
      if (Array.isArray(restCodeOrders?.orders) && restCodeOrders.orders.length > 0) {
        orders = restCodeOrders.orders.map((ord) => ({
          ...ord,
          trackingToken: ord.trackingToken || `tok_${ord.id}`,
        }));
      }
    }

    const totalSpentCents = orders
      .filter((o) => o.status !== 'cancelled')
      .reduce((sum, o) => sum + o.totalCents, 0);

    res.json({
      customer,
      orders,
      summary: {
        orderCount: orders.length,
        totalSpentCents,
        currency: orders[0]?.currency || store.config.currency,
        lastOrderAt: orders[0]?.createdAt || null,
      },
    });
  });

  // Zero-Config encrypted inbox & Firestore orders feed/status handlers for staff & PIN managers
  app.get('/api/orders', (req: Request, res: Response) => {
    void ordersHandler(req, res);
  });
  app.patch('/api/orders', (req: Request, res: Response) => {
    void ordersHandler(req, res);
  });

  // Create customer order (server-authoritative pricing + manager routing + instant admin/manager notification)
  app.post('/api/orders', async (req: Request, res: Response) => {
    const postAction = String(req.query.action || '');
    if (postAction === 'init-inbox' || postAction === 'prepare-admin-inbox') {
      void ordersHandler(req, res);
      return;
    }
    const body = req.body as {
      clientCode?: string;
      orderCode?: string;
      billingDate?: string;
      managerId?: string;
      managerUid?: string;
      customerName?: string;
      customerPhone?: string;
      ruc?: string;
      customerEmail?: string;
      shippingAddress?: string;
      locationUrl?: string;
      locationLat?: number;
      locationLng?: number;
      notes?: string;
      paymentMethod?: PaymentMethod;
      items?: { productId: string; quantity: number }[];
    };

    const customerName = String(body.customerName || '').trim();
    const customerPhone = String(body.customerPhone || '').trim();
    const ruc = body.ruc ? String(body.ruc).trim().slice(0, 32) : undefined;
    const customerEmail = body.customerEmail ? String(body.customerEmail).trim() : undefined;
    const rawAddress = String(body.shippingAddress || '').trim();
    const shippingAddress = rawAddress.length >= 4 ? rawAddress.slice(0, 300) : 'A coordinar por WhatsApp';
    const rawLocationUrl = body.locationUrl ? String(body.locationUrl).trim().slice(0, 350) : '';
    const locationUrl = /^https?:\/\//i.test(rawLocationUrl) ? rawLocationUrl : undefined;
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
    const notes = body.notes ? String(body.notes).trim().slice(0, 400) : undefined;
    const paymentMethod: PaymentMethod =
      body.paymentMethod === 'stripe_card' ||
      body.paymentMethod === 'whatsapp_transfer' ||
      body.paymentMethod === 'cash_on_delivery'
        ? body.paymentMethod
        : 'whatsapp_transfer';

    if (customerName.length < 2 || customerName.length > 120) {
      res.status(400).json({ error: 'Ingresa un nombre o razón social válido.' });
      return;
    }
    if (normalizePhone(customerPhone).length < 7 || customerPhone.length > 24) {
      res.status(400).json({ error: 'Ingresa un número de WhatsApp válido.' });
      return;
    }
    if (ruc !== undefined && ruc.length > 0 && ruc.length < 4) {
      res.status(400).json({ error: 'Ingresa un RUC o cédula válido.' });
      return;
    }
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 30) {
      res.status(400).json({ error: 'Selecciona al menos un producto para continuar.' });
      return;
    }

    const requestedManagerId = body.managerId ? String(body.managerId).trim() : '';
    let assignedManager = requestedManagerId
      ? store.managers.find((m) => m.id === requestedManagerId && m.active) || null
      : null;

    let managerInboxId = '';
    let managerInboxPublicKey = '';
    let adminInboxId = '';
    let adminInboxPublicKey = '';
    const lookupManagerId = assignedManager?.id || requestedManagerId;

    const [publicMgrDoc, storeCfgDoc] = await Promise.all([
      lookupManagerId && /^[a-zA-Z0-9_-]{3,80}$/.test(lookupManagerId)
        ? fetchFirestoreDocRest(`publicManagers/${lookupManagerId}`)
        : Promise.resolve(null),
      fetchFirestoreDocRest('storeConfig/main'),
    ]);

    if (storeCfgDoc) {
      if (typeof storeCfgDoc.adminInboxId === 'string' && /^[a-f0-9]{64}$/.test(storeCfgDoc.adminInboxId)) {
        adminInboxId = storeCfgDoc.adminInboxId;
      }
      if (
        typeof storeCfgDoc.adminInboxPublicKey === 'string' &&
        storeCfgDoc.adminInboxPublicKey.trim().length >= 64
      ) {
        adminInboxPublicKey = storeCfgDoc.adminInboxPublicKey.trim();
      }
    }

    if (publicMgrDoc && publicMgrDoc.active !== false) {
        if (typeof publicMgrDoc.inboxId === 'string' && /^[a-f0-9]{64}$/.test(publicMgrDoc.inboxId)) {
          managerInboxId = publicMgrDoc.inboxId;
        }
        if (
          typeof publicMgrDoc.inboxPublicKey === 'string' &&
          publicMgrDoc.inboxPublicKey.trim().length >= 64
        ) {
          managerInboxPublicKey = publicMgrDoc.inboxPublicKey.trim();
        }
        if (!assignedManager) {
          const hydratedMgr: StoredManager = {
            id: String(publicMgrDoc.id || lookupManagerId),
            managerName: String(publicMgrDoc.managerName || 'Gerente'),
            companyName: String(publicMgrDoc.companyName || 'Sucursal'),
            companyRuc:
              typeof publicMgrDoc.companyRuc === 'string' ? publicMgrDoc.companyRuc : undefined,
            logoUrl:
              typeof publicMgrDoc.logoUrl === 'string' && publicMgrDoc.logoUrl.trim()
                ? publicMgrDoc.logoUrl.trim()
                : undefined,
            whatsappNumber: String(publicMgrDoc.whatsappNumber || store.config.whatsappNumber),
            paymentAlias:
              typeof publicMgrDoc.paymentAlias === 'string' ? publicMgrDoc.paymentAlias : undefined,
            bankName: typeof publicMgrDoc.bankName === 'string' ? publicMgrDoc.bankName : undefined,
            bankAccountNumber:
              typeof publicMgrDoc.bankAccountNumber === 'string'
                ? publicMgrDoc.bankAccountNumber
                : undefined,
            bankAccountHolder:
              typeof publicMgrDoc.bankAccountHolder === 'string'
                ? publicMgrDoc.bankAccountHolder
                : undefined,
            active: true,
            managerUid:
              typeof publicMgrDoc.managerUid === 'string' ? publicMgrDoc.managerUid : undefined,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          upsertServerManagerFromRecord(hydratedMgr);
          assignedManager = hydratedMgr;
        } else if (
          typeof publicMgrDoc.managerUid === 'string' &&
          !assignedManager.managerUid
        ) {
          assignedManager.managerUid = publicMgrDoc.managerUid;
          upsertServerManagerFromRecord(assignedManager);
        }
      }

    const verifiedItems: OrderItem[] = [];
    let totalCents = 0;

    for (const rawItem of body.items) {
      const qty = Math.floor(Number(rawItem.quantity));
      if (!rawItem.productId || !Number.isFinite(qty) || qty < 1 || qty > 50) {
        res.status(400).json({ error: 'Cantidad de producto inválida.' });
        return;
      }
      let product = store.products.find((p) => p.id === rawItem.productId && p.active);
      if (!product && /^[a-zA-Z0-9_-]{2,80}$/.test(String(rawItem.productId))) {
        const fsProdDoc = await fetchFirestoreDocRest(`products/${rawItem.productId}`);
        if (fsProdDoc && fsProdDoc.active !== false && Number(fsProdDoc.priceCents) > 0) {
          const hydratedProd: Product = {
            id: String(fsProdDoc.id || rawItem.productId),
            name: String(fsProdDoc.name || 'Producto'),
            description: String(fsProdDoc.description || ''),
            category: String(fsProdDoc.category || 'Catálogo'),
            priceCents: Number(fsProdDoc.priceCents || 0),
            currency: (fsProdDoc.currency as CurrencyCode) || store.config.currency,
            imageUrl: String(
              fsProdDoc.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
            ),
            stock: Math.max(0, Number(fsProdDoc.stock || 0)),
            active: true,
            sku: typeof fsProdDoc.sku === 'string' ? fsProdDoc.sku : undefined,
            createdAt:
              typeof fsProdDoc.createdAt === 'string' && fsProdDoc.createdAt
                ? fsProdDoc.createdAt
                : new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          store.products = [hydratedProd, ...store.products.filter((p) => p.id !== hydratedProd.id)];
          saveStore();
          product = hydratedProd;
        }
      }
      if (!product) {
        res.status(404).json({ error: 'Uno de los productos seleccionados ya no está disponible.' });
        return;
      }
      if (product.stock < qty) {
        res.status(400).json({
          error: `Stock insuficiente para ${product.name} (disponible: ${product.stock}).`,
        });
        return;
      }
      const lineTotalCents = product.priceCents * qty;
      totalCents += lineTotalCents;
      verifiedItems.push({
        productId: product.id,
        name: product.name,
        imageUrl: product.imageUrl,
        unitPriceCents: product.priceCents,
        quantity: qty,
        lineTotalCents,
      });
    }

    // Reserve stock
    for (const item of verifiedItems) {
      const product = store.products.find((p) => p.id === item.productId);
      if (product) {
        product.stock = Math.max(0, product.stock - item.quantity);
        product.updatedAt = new Date().toISOString();
      }
    }

    const now = new Date().toISOString();
    const orderId = `ord_${crypto.randomUUID().slice(0, 12)}`;
    const requestedCode = body.orderCode ? String(body.orderCode).trim().toUpperCase() : '';
    const isValidRequestedCode =
      /^PED-[0-9A-Z]{4,10}$/.test(requestedCode) &&
      !store.orders.some((o) => o.orderCode === requestedCode);
    const orderCode = isValidRequestedCode
      ? requestedCode
      : `PED-${Math.floor(1000 + crypto.randomInt(9000))}`;
    const billingDate =
      body.billingDate && !Number.isNaN(Date.parse(body.billingDate))
        ? new Date(body.billingDate).toISOString()
        : now;
    const accessToken = crypto.randomBytes(18).toString('hex');

    const initialStatus: OrderStatus =
      paymentMethod === 'cash_on_delivery' ? 'preparing' : 'pending_payment';

    const targetWhatsapp = assignedManager?.whatsappNumber || store.config.whatsappNumber;
    const paymentDetails = extractPaymentDetails(assignedManager || store.config);

    // Resolve or assign unique clientCode
    const incomingClientCode = body.clientCode ? normalizeClientCode(String(body.clientCode)) : '';
    let resolvedClientCode: string;
    const existingCustomer =
      incomingClientCode && isValidClientCode(incomingClientCode)
        ? store.customers.find((c) => c.clientCode === incomingClientCode)
        : undefined;

    if (existingCustomer) {
      resolvedClientCode = existingCustomer.clientCode;
      existingCustomer.customerName = customerName;
      existingCustomer.customerPhone = customerPhone;
      if (ruc) existingCustomer.ruc = ruc;
      existingCustomer.shippingAddress = shippingAddress;
      if (customerEmail) existingCustomer.customerEmail = customerEmail;
      if (locationUrl) existingCustomer.locationUrl = locationUrl;
      if (locationLat !== undefined) existingCustomer.locationLat = locationLat;
      if (locationLng !== undefined) existingCustomer.locationLng = locationLng;
      existingCustomer.updatedAt = now;
    } else {
      resolvedClientCode = generateUniqueClientCode();
      store.customers = [
        {
          clientCode: resolvedClientCode,
          customerName,
          customerPhone,
          ruc: ruc || 'Sin especificar',
          shippingAddress,
          customerEmail,
          locationUrl,
          locationLat,
          locationLng,
          createdAt: now,
          updatedAt: now,
        },
        ...store.customers,
      ];
    }

    const newOrder: StoredOrder = {
      id: orderId,
      orderCode,
      clientCode: resolvedClientCode,
      billingDate,
      accessToken,
      customerName,
      customerPhone,
      ruc,
      customerEmail,
      shippingAddress,
      locationUrl,
      locationLat,
      locationLng,
      notes,
      items: verifiedItems,
      totalCents,
      currency: store.config.currency,
      status: initialStatus,
      paymentMethod,
      paymentStatus: 'unpaid',
      managerId: assignedManager?.id,
      managerUid: assignedManager?.managerUid,
      managerName: assignedManager?.managerName,
      managerCompany: assignedManager?.companyName,
      managerWhatsapp: targetWhatsapp,
      paymentDetails,
      whatsappDispatched: false,
      timeline: [
        {
          status: initialStatus,
          label: STATUS_LABELS[initialStatus],
          timestamp: now,
          note:
            paymentMethod === 'cash_on_delivery'
              ? 'Pedido confirmado contra entrega desde catálogo WhatsApp'
              : 'Pedido registrado desde catálogo interactivo',
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    const baseUrl = getBaseUrl(req);
    const trackingUrl = `${baseUrl}/?pedido=${encodeURIComponent(orderId)}&token=${encodeURIComponent(accessToken)}`;
    const whatsappMessage = buildWhatsAppOrderText(newOrder, trackingUrl);
    const businessDigits = normalizePhone(targetWhatsapp);
    const whatsappOrderUrl = `https://wa.me/${businessDigits}?text=${encodeURIComponent(whatsappMessage)}`;

    const brandName = assignedManager?.companyName || store.config.storeName;
    const customerPrefs = findPreferencesForRecipient({
      email: customerEmail,
      phone: customerPhone,
    });
    const customerWaAllowed = isChannelEnabled(customerPrefs, 'newOrders', 'whatsapp');

    // Attempt automated WhatsApp Cloud API confirmation if configured and allowed by customer preference
    const cloudResult = customerWaAllowed
      ? await sendWhatsAppCloudMessage(
          customerPhone,
          `Confirmación automática *${orderCode}* en *${brandName}*.\nTotal: ${formatMoney(totalCents, newOrder.currency)}\nSigue tu pedido en tiempo real aquí: ${trackingUrl}`
        )
      : { sent: false, mode: 'deep_link' as const };
    if (cloudResult.sent) {
      newOrder.whatsappDispatched = true;
    }

    if (!customerWaAllowed) {
      appendDispatchLog({
        recipientEmail: customerEmail,
        recipientPhone: customerPhone,
        channel: 'whatsapp',
        topic: 'newOrders',
        title: `Confirmación ${orderCode}`,
        body: 'Confirmación automática omitida según preferencia del cliente.',
        status: 'skipped_by_preference',
      });
    }

    store.whatsappLogs = [
      {
        id: `wa_${crypto.randomUUID()}`,
        direction: 'outbound' as const,
        phone: customerPhone,
        customerName,
        message: `Confirmación de pedido ${orderCode} (${verifiedItems.length} producto/s · ${formatMoney(totalCents, newOrder.currency)})`,
        deliveryMode: cloudResult.sent ? ('cloud_api' as const) : ('deep_link' as const),
        orderId,
        managerId: assignedManager?.id,
        timestamp: now,
      },
      ...store.whatsappLogs,
    ].slice(0, 100);

    store.orders = [newOrder, ...store.orders];
    saveStore();

    const publicOrder = sanitizeOrderForClient(newOrder);

    let persistedToFirestore = false;
    if (firebaseTarget) {
      const resolvedMgrUid =
        assignedManager?.managerUid ||
        (body.managerUid && /^[a-zA-Z0-9_-]{1,128}$/.test(String(body.managerUid).trim())
          ? String(body.managerUid).trim()
          : undefined);
      const fsOrderPayload: Record<string, unknown> = {
        id: orderId,
        orderCode,
        ...(resolvedClientCode ? { clientCode: resolvedClientCode } : {}),
        ownerUid: 'public_whatsapp',
        customerName,
        customerPhone,
        ...(ruc && ruc.length >= 4 ? { ruc } : {}),
        ...(billingDate ? { billingDate } : {}),
        ...(assignedManager?.id ? { managerId: assignedManager.id } : {}),
        ...(resolvedMgrUid ? { managerUid: resolvedMgrUid } : {}),
        ...(customerEmail && customerEmail.includes('@') ? { customerEmail } : {}),
        shippingAddress,
        ...(locationUrl && /^https:\/\/[^\s]+$/.test(locationUrl) ? { locationUrl } : {}),
        ...(notes ? { notes } : {}),
        itemIds: verifiedItems.map((i) => i.productId),
        itemQtys: verifiedItems.map((i) => Math.max(1, Math.round(i.quantity))),
        totalCents: Math.max(0, Math.round(totalCents)),
        currency: newOrder.currency,
        status: 'pending_payment',
        paymentMethod,
        paymentStatus: 'unpaid',
      };
      const fsWrites: Array<Record<string, unknown>> = [
        {
          path: `orders/${orderId}`,
          data: fsOrderPayload,
          serverTimeFields: ['createdAt', 'updatedAt'],
        },
        {
          path: `orderTracking/${computeOrderTrackingHash(orderId, accessToken)}`,
          data: {
            id: computeOrderTrackingHash(orderId, accessToken),
            orderId,
            orderCode,
            ...(resolvedClientCode ? { clientCode: resolvedClientCode } : {}),
            customerName,
            totalCents: Math.max(0, Math.round(totalCents)),
            currency: newOrder.currency,
            status: 'pending_payment',
            paymentMethod,
            paymentStatus: 'unpaid',
            items: verifiedItems,
            ...(assignedManager?.id ? { managerId: assignedManager.id } : {}),
            ...(assignedManager?.companyName ? { managerCompany: assignedManager.companyName } : {}),
            ...(targetWhatsapp ? { managerWhatsapp: targetWhatsapp } : {}),
            timeline: newOrder.timeline,
          },
          serverTimeFields: ['createdAt', 'updatedAt'],
        },
      ];
      if (resolvedClientCode) {
        const codeOrdersHash = computeClientCodeOrdersHash(resolvedClientCode);
        const existingCodeOrders = (await firestoreRestGetDoc(
          `clientCodeOrders/${codeOrdersHash}`
        ).catch(() => null)) as { orders?: unknown[]; managerId?: string } | null;
        const prevList = Array.isArray(existingCodeOrders?.orders) ? existingCodeOrders.orders : [];
        const portalSummary = {
          ...toOrderSummaryForPortal(publicOrder),
          trackingToken: accessToken,
        };
        const nextList = [
          portalSummary,
          ...prevList.filter((o) => o && typeof o === 'object' && (o as { id?: string }).id !== orderId),
        ].slice(0, 50);
        fsWrites.push({
          path: `clientCodeOrders/${codeOrdersHash}`,
          data: {
            id: codeOrdersHash,
            clientCode: resolvedClientCode,
            ...(!existingCodeOrders?.managerId && assignedManager?.id
              ? { managerId: assignedManager.id }
              : {}),
            orders: nextList,
          },
          ...(existingCodeOrders
            ? {
                updateMaskFields: [
                  ...(!existingCodeOrders.managerId && assignedManager?.id ? ['managerId'] : []),
                  'orders',
                ],
              }
            : {}),
          serverTimeFields: ['updatedAt'],
        });
      }
      let fsCommit = await firestoreRestCommit(fsWrites).catch(() => ({ ok: false }));
      if (!fsCommit.ok && fsWrites.length > 2) {
        fsCommit = await firestoreRestCommit([fsWrites[0], fsWrites[1]]).catch(() => ({ ok: false }));
      }
      if (!fsCommit.ok) {
        fsCommit = await firestoreRestCommit([fsWrites[0]]).catch(() => ({ ok: false }));
      }
      persistedToFirestore = Boolean(fsCommit.ok);

      const deliverInbox = async (targetInboxId: string, targetPubKey: string) => {
        if (!targetInboxId || !targetPubKey) return;
        try {
          const envelope = encryptOrderEnvelopeServer(publicOrder, targetPubKey);
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const inboxDoc = (await firestoreRestGetDoc(`orderInboxes/${targetInboxId}`)) as Record<
              string,
              unknown
            > | null;
            if (!inboxDoc) break;
            const prevItems = Array.isArray(inboxDoc.items) ? inboxDoc.items : [];
            if (prevItems.some((it) => it && typeof it === 'object' && (it as { id?: string }).id === publicOrder.id)) {
              break;
            }
            const nextItems = [...prevItems.slice(-99), envelope];
            const inboxCommit = await firestoreRestCommit([
              {
                path: `orderInboxes/${targetInboxId}`,
                data: { items: nextItems },
                updateMaskFields: ['items'],
                serverTimeFields: ['updatedAt'],
              },
            ]);
            if (inboxCommit.ok) break;
          }
        } catch {
          // Non-fatal if encrypted inbox append fails
        }
      };

      if (managerInboxId && managerInboxPublicKey) {
        await deliverInbox(managerInboxId, managerInboxPublicKey);
      }
      if (adminInboxId && adminInboxPublicKey && adminInboxId !== managerInboxId) {
        await deliverInbox(adminInboxId, adminInboxPublicKey);
      }
    }

    broadcastEvent({ role: 'admin', managerId: assignedManager?.id }, 'order:created', publicOrder);

    await dispatchPushNotification({
      role: 'admin',
      topic: 'newOrders',
      managerId: assignedManager?.id,
      orderId,
      orderCode,
      title: `Nuevo pedido ${orderCode}`,
      body: `${customerName} · ${formatMoney(totalCents, newOrder.currency)} (${verifiedItems.length} artículo/s)`,
      url: '/?vista=admin',
    });

    res.status(201).json({
      order: publicOrder,
      accessToken,
      trackingUrl,
      whatsappOrderUrl,
      persistedToFirestore,
    });
  });

  // Get specific customer order with access token (or authorized staff token)
  app.get('/api/orders/:id', async (req: Request, res: Response) => {
    const orderId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const order = store.orders.find((o) => o.id === orderId);
    if (!order) {
      if (tokenParam.trim()) {
        const trackDoc = (await firestoreRestGetDoc(
          `orderTracking/${computeOrderTrackingHash(orderId, tokenParam.trim())}`
        ).catch(() => null)) as Record<string, unknown> | null;
        if (trackDoc && trackDoc.orderId) {
          res.json({
            order: {
              id: String(trackDoc.orderId || orderId),
              orderCode: String(trackDoc.orderCode || orderId),
              clientCode: trackDoc.clientCode || undefined,
              customerName: String(trackDoc.customerName || 'Cliente'),
              customerPhone: '',
              shippingAddress: 'A coordinar por WhatsApp',
              items: Array.isArray(trackDoc.items) ? trackDoc.items : [],
              totalCents: Number(trackDoc.totalCents || 0),
              discountCents:
                typeof trackDoc.discountCents === 'number' ? trackDoc.discountCents : undefined,
              cashReceivedCents:
                typeof trackDoc.cashReceivedCents === 'number'
                  ? trackDoc.cashReceivedCents
                  : undefined,
              changeCents:
                typeof trackDoc.changeCents === 'number' ? trackDoc.changeCents : undefined,
              currency: trackDoc.currency || store.config.currency,
              status: trackDoc.status || 'pending_payment',
              paymentMethod: trackDoc.paymentMethod || 'whatsapp_transfer',
              paymentStatus: trackDoc.paymentStatus || 'unpaid',
              ticketNumber: trackDoc.ticketNumber || undefined,
              managerId: trackDoc.managerId || undefined,
              managerCompany: trackDoc.managerCompany || undefined,
              managerWhatsapp: trackDoc.managerWhatsapp || undefined,
              whatsappDispatched: false,
              timeline: Array.isArray(trackDoc.timeline) ? trackDoc.timeline : [],
              createdAt: String(trackDoc.createdAt || new Date().toISOString()),
              updatedAt: String(trackDoc.updatedAt || trackDoc.createdAt || new Date().toISOString()),
            },
          });
          return;
        }
      }
      res.status(404).json({ error: 'Pedido no encontrado.' });
      return;
    }

    const staff = await verifyStaffBearer(req.headers.authorization);
    const isStaffAllowed =
      Boolean(staff) &&
      (staff!.role === 'super_admin' ||
        (staff!.role === 'manager' && order.managerId === staff!.manager?.id));
    const authorized =
      isStaffAllowed || (tokenParam.length > 0 && safeTokenEquals(order.accessToken, tokenParam));

    if (!authorized) {
      res.status(403).json({ error: 'Acceso denegado. Se requiere el enlace de seguimiento del pedido.' });
      return;
    }

    res.json({ order: sanitizeOrderForClient(order) });
  });

  // Create secure payment checkout session (Stripe live OR server-verified sandbox checkout)
  app.post('/api/payments/create-checkout', async (req: Request, res: Response) => {
    const body = req.body as { orderId?: string; accessToken?: string };
    const order = store.orders.find((o) => o.id === body.orderId);
    if (!order || !body.accessToken || !safeTokenEquals(order.accessToken, body.accessToken)) {
      res.status(403).json({ error: 'No autorizado para iniciar el pago de este pedido.' });
      return;
    }
    if (order.paymentStatus === 'paid') {
      res.status(400).json({ error: 'Este pedido ya fue pagado.' });
      return;
    }

    const baseUrl = getBaseUrl(req);
    if (stripeClient) {
      try {
        const session = await stripeClient.checkout.sessions.create({
          mode: 'payment',
          customer_email: order.customerEmail || undefined,
          metadata: { orderId: order.id, orderCode: order.orderCode },
          line_items: order.items.map((item) => ({
            quantity: item.quantity,
            price_data: {
              currency: order.currency.toLowerCase(),
              unit_amount: item.unitPriceCents,
              product_data: {
                name: item.name,
              },
            },
          })),
          success_url: `${baseUrl}/?pedido=${encodeURIComponent(order.id)}&token=${encodeURIComponent(order.accessToken)}&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${baseUrl}/?pedido=${encodeURIComponent(order.id)}&token=${encodeURIComponent(order.accessToken)}&pago=cancelado`,
        });

        res.json({
          mode: 'stripe',
          checkoutUrl: session.url,
          sessionId: session.id,
        });
        return;
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Error al conectar con Stripe.',
        });
        return;
      }
    }

    // Server-verified Sandbox Checkout mode when STRIPE_SECRET_KEY is not configured
    res.json({
      mode: 'sandbox',
      orderId: order.id,
      amountCents: order.totalCents,
      currency: order.currency,
    });
  });

  // Verify live Stripe checkout session on redirect return
  app.get('/api/payments/verify-session', async (req: Request, res: Response) => {
    const orderId = typeof req.query.orderId === 'string' ? req.query.orderId : '';
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const sessionId = typeof req.query.session_id === 'string' ? req.query.session_id : '';

    const order = store.orders.find((o) => o.id === orderId);
    if (!order || !token || !safeTokenEquals(order.accessToken, token)) {
      res.status(403).json({ error: 'Token de pedido inválido.' });
      return;
    }
    if (!stripeClient || !sessionId) {
      res.status(400).json({ error: 'Sesión de pago inválida.' });
      return;
    }

    try {
      const session = await stripeClient.checkout.sessions.retrieve(sessionId);
      if (session.payment_status === 'paid' && session.metadata?.orderId === order.id) {
        if (order.paymentStatus !== 'paid') {
          order.paymentStatus = 'paid';
          order.paymentReference = session.id;
          transitionOrderStatus(order, 'paid', 'Pago verificado con Stripe');
          saveStore();

          const publicOrder = sanitizeOrderForClient(order);
          broadcastEvent({ role: 'admin', managerId: order.managerId }, 'order:updated', publicOrder);
          broadcastEvent({ role: 'customer', orderId: order.id }, 'order:updated', publicOrder);

          await dispatchPushNotification({
            role: 'admin',
            topic: 'paymentAlerts',
            managerId: order.managerId,
            orderId: order.id,
            orderCode: order.orderCode,
            title: `Pago recibido · ${order.orderCode}`,
            body: `${order.customerName} completó el pago en línea.`,
            url: '/?vista=admin',
          });
        }
        res.json({ paid: true, order: sanitizeOrderForClient(order) });
        return;
      }
      res.json({ paid: false, order: sanitizeOrderForClient(order) });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'No se pudo verificar el pago.',
      });
    }
  });

  // Confirm sandbox card payment (tokenized server-side, never stores raw card numbers)
  app.post('/api/payments/sandbox-confirm', async (req: Request, res: Response) => {
    if (stripeClient) {
      res.status(400).json({ error: 'Stripe está activo; usa el checkout de Stripe.' });
      return;
    }

    const body = req.body as {
      orderId?: string;
      accessToken?: string;
      cardHolder?: string;
      last4?: string;
    };

    const order = store.orders.find((o) => o.id === body.orderId);
    if (!order || !body.accessToken || !safeTokenEquals(order.accessToken, body.accessToken)) {
      res.status(403).json({ error: 'No autorizado para confirmar el pago.' });
      return;
    }
    if (order.paymentStatus === 'paid') {
      res.json({ order: sanitizeOrderForClient(order) });
      return;
    }

    const last4 = String(body.last4 || '4242').replace(/\D/g, '').slice(-4) || '4242';
    const holder = String(body.cardHolder || order.customerName).trim().slice(0, 80);
    const ref = `PAY-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    order.paymentStatus = 'paid';
    order.paymentReference = `${ref} (•••• ${last4})`;
    transitionOrderStatus(
      order,
      'paid',
      `Pago aprobado (${holder} · •••• ${last4})`
    );
    saveStore();

    const publicOrder = sanitizeOrderForClient(order);
    broadcastEvent({ role: 'admin', managerId: order.managerId }, 'order:updated', publicOrder);
    broadcastEvent({ role: 'customer', orderId: order.id }, 'order:updated', publicOrder);

    await dispatchPushNotification({
      role: 'admin',
      topic: 'paymentAlerts',
      managerId: order.managerId,
      orderId: order.id,
      orderCode: order.orderCode,
      title: `Pago confirmado · ${order.orderCode}`,
      body: `${order.customerName} pagó ${formatMoney(order.totalCents, order.currency)} con tarjeta •••• ${last4}.`,
      url: '/?vista=admin',
    });

    await dispatchPushNotification({
      role: 'customer',
      topic: 'paymentAlerts',
      recipientEmail: order.customerEmail,
      recipientPhone: order.customerPhone,
      orderId: order.id,
      orderCode: order.orderCode,
      title: `Pago aprobado · ${order.orderCode}`,
      body: 'Recibimos tu pago correctamente. Estamos preparando tu pedido.',
      url: `/?pedido=${order.id}&token=${order.accessToken}`,
    });

    res.json({ order: publicOrder });
  });

  // Meta WhatsApp Cloud API Webhook Verification
  app.get('/api/whatsapp/webhook', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = typeof req.query['hub.verify_token'] === 'string' ? req.query['hub.verify_token'] : '';
    const challenge = req.query['hub.challenge'];
    const expected = getActiveWhatsAppCloudConfig().verifyToken;

    if (mode === 'subscribe' && expected && token && safeTokenEquals(token, expected)) {
      res.status(200).send(challenge);
      return;
    }
    res.sendStatus(403);
  });

  // Meta WhatsApp Cloud API Incoming Messages Webhook
  app.post('/api/whatsapp/webhook', async (req: Request, res: Response) => {
    const payload = req.body as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
            messages?: Array<{
              from?: string;
              text?: { body?: string };
              interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
            }>;
          };
        }>;
      }>;
    };

    const value = payload.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (msg?.from) {
      const contactName = value?.contacts?.[0]?.profile?.name || 'Cliente WhatsApp';
      const incomingText =
        msg.text?.body ||
        msg.interactive?.list_reply?.title ||
        msg.interactive?.button_reply?.title ||
        'Mensaje entrante';

      const now = new Date().toISOString();
      const logEntry: WhatsAppMessageLog = {
        id: `wa_${crypto.randomUUID()}`,
        direction: 'inbound',
        phone: msg.from,
        customerName: contactName,
        message: incomingText.slice(0, 400),
        deliveryMode: 'webhook',
        timestamp: now,
      };
      store.whatsappLogs = [logEntry, ...store.whatsappLogs].slice(0, 100);
      saveStore();

      broadcastEvent({ role: 'admin' }, 'whatsapp:message', logEntry);

      // Auto-reply with interactive catalog link if customer asks for catalog or prices
      const normalized = incomingText.toLowerCase();
      if (
        normalized.includes('catalogo') ||
        normalized.includes('catálogo') ||
        normalized.includes('precio') ||
        normalized.includes('comprar') ||
        normalized.includes('hola')
      ) {
        const baseUrl = getBaseUrl(req);
        const catalogUrl = `${baseUrl}/?catalogo=1&solo=1`;
        const replyText = buildWhatsAppCatalogText(store.config, store.products, catalogUrl);
        await sendWhatsAppCloudMessage(msg.from, replyText);
      }

      await dispatchPushNotification({
        role: 'admin',
        topic: 'newOrders',
        title: `Mensaje WhatsApp de ${contactName}`,
        body: incomingText.slice(0, 160),
        url: '/?vista=admin',
      });
    }

    res.sendStatus(200);
  });

  // --- MANAGER USERNAME + PASSWORD LOGIN ---

  app.post('/api/admin/manager-login', (req: Request, res: Response) => {
    const requesterIp = req.ip || 'unknown';
    if (!checkManagerLoginRateLimit(requesterIp)) {
      res.status(429).json({
        error: 'Demasiados intentos de acceso. Espera unos minutos e intenta de nuevo.',
      });
      return;
    }

    const body = req.body as { username?: string; password?: string };
    const username = normalizeManagerUsername(String(body.username || ''));
    const password = String(body.password || '');

    if (!isValidManagerUsername(username) || password.length < 1) {
      res.status(400).json({ error: 'Ingresa un usuario y clave válidos.' });
      return;
    }

    const manager = store.managers.find((m) => m.username && m.username === username);
    if (!manager) {
      res.status(401).json({ error: 'Usuario o clave de gerente incorrectos.' });
      return;
    }
    if (!manager.passwordHash) {
      res.status(401).json({
        error:
          'Este gerente aún no tiene clave guardada en el servidor Node/Express. Pide al Administrador General que edite la ficha y guarde una clave.',
      });
      return;
    }
    if (!verifyManagerPassword(password, manager.passwordHash)) {
      res.status(401).json({ error: 'Usuario o clave de gerente incorrectos.' });
      return;
    }
    if (!manager.active) {
      res.status(403).json({
        error: 'Esta cuenta de gerente está pausada. Contacta al Administrador General.',
      });
      return;
    }

    const token = signManagerSessionToken(manager);
    res.json({
      token,
      role: 'manager',
      email: manager.ownerEmail || `@${manager.username}`,
      manager: sanitizeManagerForAdmin(manager),
    });
  });

  // Vercel Serverless Function parity routes for local dev/preview
  app.all(['/api/check-ip', '/api/check-ip.js'], (req: Request, res: Response) => {
    void checkIpHandler(req, res);
  });
  app.all(['/api/auth-admin', '/api/auth-admin.js'], (req: Request, res: Response) => {
    void authAdminHandler(req, res);
  });
  app.all(['/api/auth-pin', '/api/auth-pin.js'], async (req: Request, res: Response) => {
    if (req.method === 'POST') {
      const body = (req.body || {}) as { role?: string; username?: string; pin?: string };
      const requestedRole =
        body.role === 'cliente'
          ? 'cliente'
          : body.role === 'personal'
            ? 'personal'
            : 'gerente';
      const cleanUser = normalizeManagerUsername(String(body.username || ''));
      const cleanPin = String(body.pin || '').trim();

      if (cleanUser && cleanPin.length >= 4) {
        if (requestedRole === 'gerente') {
          const localMgr = store.managers.find((m) => m.username && m.username === cleanUser);
          const pinOk =
            localMgr &&
            ((localMgr.passwordHash && verifyManagerPassword(cleanPin, localMgr.passwordHash)) ||
              (localMgr.accessPin && localMgr.accessPin === cleanPin));
          if (localMgr && pinOk) {
            if (!localMgr.active) {
              res.status(403).json({
                error: 'Esta cuenta de gerente está pausada. Contacta al Administrador General.',
              });
              return;
            }
            const credHash = computePinAccessId('gerente', cleanUser, cleanPin);
            const uid = `pin_gerente_${cleanUser}`;
            const token = signSessionToken({
              role: 'manager',
              staffRole: 'gerente',
              username: cleanUser,
              uid,
              nombre: localMgr.managerName,
              empresa: localMgr.companyName,
              managerId: localMgr.id,
              email: localMgr.ownerEmail || `@${cleanUser}`,
              credHash,
            });
            await resetIpAttempts(req.ip || '127.0.0.1').catch(() => {});
            res.json({
              ok: true,
              token,
              role: 'manager',
              staffRole: 'gerente',
              email: localMgr.ownerEmail || `@${cleanUser}`,
              nombre: localMgr.managerName,
              empresa: localMgr.companyName,
              managerId: localMgr.id,
              credHash,
              manager: sanitizeManagerForAdmin(localMgr),
              ipStatus: {
                ip: req.ip || 'Local',
                intentos: 0,
                maxIntentos: 3,
                bloqueado: false,
                bloqueadoHasta: null,
                minutosRestantes: 0,
              },
            });
            return;
          }
        } else {
          const localUser = store.usuarios.find(
            (u) =>
              u.role === requestedRole &&
              u.username &&
              u.username.toLowerCase() === cleanUser &&
              u.accessPin &&
              u.accessPin === cleanPin
          );
          if (localUser) {
            if (!localUser.activa || !localUser.licenciaActiva) {
              res.status(403).json({
                error:
                  requestedRole === 'personal'
                    ? 'Esta cuenta de personal está pausada. Contacta al Administrador.'
                    : 'Esta cuenta de cliente está pausada. Contacta al comercio o al Administrador.',
              });
              return;
            }
            const credHash = computePinAccessId(requestedRole, cleanUser, cleanPin);
            const matchedMgr = localUser.managerId
              ? store.managers.find((m) => m.id === localUser.managerId)
              : undefined;
            const uid = `pin_${requestedRole}_${cleanUser}`;
            const token = signSessionToken({
              role: requestedRole,
              staffRole: requestedRole,
              username: cleanUser,
              uid,
              nombre: localUser.nombre,
              empresa: localUser.empresa || matchedMgr?.companyName || store.config.storeName,
              managerId: localUser.managerId || undefined,
              email: localUser.email || `@${cleanUser}`,
              clientCode: localUser.clientCode || undefined,
              customerPhone: localUser.whatsappNumber || undefined,
              ruc: localUser.ruc || undefined,
              credHash,
            });
            await resetIpAttempts(req.ip || '127.0.0.1').catch(() => {});
            res.json({
              ok: true,
              token,
              role: requestedRole,
              staffRole: requestedRole,
              email: localUser.email || `@${cleanUser}`,
              nombre: localUser.nombre,
              empresa: localUser.empresa || matchedMgr?.companyName || store.config.storeName,
              managerId: localUser.managerId || null,
              clientCode: localUser.clientCode || null,
              customerPhone: localUser.whatsappNumber || null,
              ruc: localUser.ruc || null,
              credHash,
              manager: matchedMgr ? sanitizeManagerForAdmin(matchedMgr) : null,
              ipStatus: {
                ip: req.ip || 'Local',
                intentos: 0,
                maxIntentos: 3,
                bloqueado: false,
                bloqueadoHasta: null,
                minutosRestantes: 0,
              },
            });
            return;
          }
        }
      }
    }
    void authPinHandler(req, res);
  });

  app.all(['/api/clients', '/api/clients.js'], async (req: Request, res: Response) => {
    const urlObj = new URL(req.url || '/api/clients', 'http://localhost');
    const action = urlObj.searchParams.get('action') || '';

    if (req.method === 'GET' && action === 'lookup-code') {
      const code = normalizeClientCode(urlObj.searchParams.get('code') || '');
      if (!isValidClientCode(code)) {
        res.status(400).json({ error: 'Ingresa un código de cliente válido (formato CLI-XXXXXX).' });
        return;
      }
      let localCustomer: CustomerProfile | undefined = store.customers.find(
        (c) => c.clientCode === code
      );
      if (!localCustomer) {
        const matchedUser = store.usuarios.find(
          (u) => u.role === 'cliente' && normalizeClientCode(u.clientCode || '') === code
        );
        if (matchedUser) {
          localCustomer = {
            clientCode: code,
            customerName: matchedUser.nombre,
            customerPhone: matchedUser.whatsappNumber || '',
            ruc: matchedUser.ruc || '',
            customerEmail: matchedUser.email || undefined,
            createdAt: matchedUser.createdAt,
            updatedAt: matchedUser.updatedAt,
          };
        }
      }
      if (!localCustomer) {
        const matchedOrder = store.orders
          .filter((o) => normalizeClientCode(o.clientCode || '') === code)
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
        if (matchedOrder) {
          localCustomer = {
            clientCode: code,
            customerName: matchedOrder.customerName,
            customerPhone: matchedOrder.customerPhone || '',
            ruc: matchedOrder.ruc || '',
            shippingAddress: matchedOrder.shippingAddress || undefined,
            customerEmail: matchedOrder.customerEmail || undefined,
            locationUrl: matchedOrder.locationUrl || undefined,
            locationLat: matchedOrder.locationLat,
            locationLng: matchedOrder.locationLng,
            createdAt: matchedOrder.createdAt,
            updatedAt: matchedOrder.updatedAt,
          };
        }
      }
      if (localCustomer) {
        res.json({ ok: true, customer: localCustomer, source: 'express_store' });
        return;
      }
      void clientsHandler(req, res);
      return;
    }

    if (req.method === 'GET' && action === 'lookup-orders') {
      const code = normalizeClientCode(urlObj.searchParams.get('code') || '');
      if (!isValidClientCode(code)) {
        res.status(400).json({ error: 'Ingresa un código de cliente válido (formato CLI-XXXXXX).' });
        return;
      }

      let localCustomer: CustomerProfile | undefined = store.customers.find(
        (c) => c.clientCode === code
      );
      if (!localCustomer) {
        const matchedUser = store.usuarios.find(
          (u) => u.role === 'cliente' && normalizeClientCode(u.clientCode || '') === code
        );
        if (matchedUser) {
          localCustomer = {
            clientCode: code,
            customerName: matchedUser.nombre,
            customerPhone: matchedUser.whatsappNumber || '',
            ruc: matchedUser.ruc || '',
            customerEmail: matchedUser.email || undefined,
            createdAt: matchedUser.createdAt,
            updatedAt: matchedUser.updatedAt,
          };
        }
      }

      const baseUrl = getBaseUrl(req);
      const localOrders: CustomerOrderSummary[] = store.orders
        .filter((o) => normalizeClientCode(o.clientCode || '') === code)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .map((o) => ({
          ...sanitizeOrderForClient(o),
          trackingToken: o.accessToken,
          trackingUrl: `${baseUrl}/?pedido=${encodeURIComponent(o.id)}&token=${encodeURIComponent(o.accessToken)}`,
        }));

      if (localCustomer || localOrders.length > 0) {
        const customerPayload: CustomerProfile = localCustomer || {
          clientCode: code,
          customerName: localOrders[0].customerName,
          customerPhone: localOrders[0].customerPhone || '',
          ruc: localOrders[0].ruc || '',
          shippingAddress: localOrders[0].shippingAddress || undefined,
          customerEmail: localOrders[0].customerEmail || undefined,
          createdAt: localOrders[0].createdAt,
          updatedAt: localOrders[0].updatedAt,
        };
        const totalSpentCents = localOrders
          .filter((o) => o.status !== 'cancelled')
          .reduce((sum, o) => sum + o.totalCents, 0);
        res.json({
          ok: true,
          customer: customerPayload,
          orders: localOrders,
          summary: {
            orderCount: localOrders.length,
            totalSpentCents,
            currency: localOrders[0]?.currency || store.config.currency,
            lastOrderAt: localOrders[0]?.createdAt || null,
          },
          source: 'express_store',
        });
        return;
      }

      void clientsHandler(req, res);
      return;
    }

    if (req.method === 'POST' && action === 'register-code') {
      const body = (req.body || {}) as {
        clientCode?: string;
        customerName?: string;
        customerPhone?: string;
        ruc?: string;
        shippingAddress?: string;
        customerEmail?: string;
        locationUrl?: string;
        locationLat?: number;
        locationLng?: number;
      };
      const customerName = String(body.customerName || '').trim().slice(0, 120);
      const customerPhone = String(body.customerPhone || '').trim().slice(0, 24);
      const ruc = String(body.ruc || '').trim().slice(0, 32);
      const shippingAddress = body.shippingAddress
        ? String(body.shippingAddress).trim().slice(0, 300)
        : undefined;
      const customerEmail = body.customerEmail
        ? String(body.customerEmail).trim().slice(0, 254)
        : undefined;
      const rawLocationUrl = body.locationUrl ? String(body.locationUrl).trim().slice(0, 500) : '';
      const locationUrl = /^https?:\/\//i.test(rawLocationUrl) ? rawLocationUrl : undefined;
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
        res.status(400).json({ error: 'Ingresa tu Nombre o Razón Social.' });
        return;
      }
      if (normalizePhone(customerPhone).length < 7) {
        res.status(400).json({ error: 'Ingresa un número de teléfono válido (mínimo 7 dígitos).' });
        return;
      }
      if (ruc.length < 4) {
        res.status(400).json({ error: 'Ingresa tu RUC o número de documento.' });
        return;
      }

      const requestedCode = body.clientCode ? normalizeClientCode(String(body.clientCode)) : '';
      if (requestedCode && !isValidClientCode(requestedCode)) {
        res.status(400).json({ error: 'Formato de código de cliente inválido (ej. CLI-7K9P2M).' });
        return;
      }

      const finalCode = requestedCode || generateUniqueClientCode();
      const now = new Date().toISOString();
      const existingIdx = store.customers.findIndex((c) => c.clientCode === finalCode);
      const savedCustomer: CustomerProfile =
        existingIdx >= 0
          ? {
              ...store.customers[existingIdx],
              customerName,
              customerPhone,
              ruc,
              shippingAddress: shippingAddress || store.customers[existingIdx].shippingAddress,
              customerEmail: customerEmail || store.customers[existingIdx].customerEmail,
              locationUrl: locationUrl || store.customers[existingIdx].locationUrl,
              locationLat: locationLat ?? store.customers[existingIdx].locationLat,
              locationLng: locationLng ?? store.customers[existingIdx].locationLng,
              updatedAt: now,
            }
          : {
              clientCode: finalCode,
              customerName,
              customerPhone,
              ruc,
              shippingAddress,
              customerEmail,
              locationUrl,
              locationLat,
              locationLng,
              createdAt: now,
              updatedAt: now,
            };
      if (existingIdx >= 0) {
        store.customers[existingIdx] = savedCustomer;
      } else {
        store.customers = [savedCustomer, ...store.customers];
      }
      saveStore();
      res.status(existingIdx >= 0 ? 200 : 201).json({
        ok: true,
        isReturning: existingIdx >= 0,
        customer: savedCustomer,
        source: 'express_store',
      });
      return;
    }

    const caller = await verifyAnySessionCaller(req.headers.authorization);

    if (!caller) {
      res.status(401).json({ error: 'Sesión requerida para consultar clientes o pedidos.' });
      return;
    }

    if (req.method === 'GET' && action === 'my-orders') {
      const cleanCode = String(caller.clientCode || '').trim().toUpperCase();
      const cleanEmail = String(caller.email || '').trim().toLowerCase();
      const cleanPhoneDigits = String(caller.customerPhone || '').replace(/[^\d]/g, '');
      const cleanRuc = String(caller.ruc || '').trim().toUpperCase();

      const baseUrl = getBaseUrl(req);
      const localMatches = store.orders
        .filter((o) => {
          if (caller.managerId && o.managerId && o.managerId !== caller.managerId) return false;
          if (cleanCode && (o.clientCode || '').trim().toUpperCase() === cleanCode) return true;
          if (
            cleanEmail &&
            cleanEmail.includes('@') &&
            (o.customerEmail || '').trim().toLowerCase() === cleanEmail
          ) {
            return true;
          }
          const orderDigits = (o.customerPhone || '').replace(/[^\d]/g, '');
          if (cleanPhoneDigits.length >= 7 && orderDigits.length >= 7) {
            if (orderDigits.slice(-7) === cleanPhoneDigits.slice(-7)) return true;
          }
          if (cleanRuc && cleanRuc.length >= 4 && (o.ruc || '').trim().toUpperCase() === cleanRuc) {
            return true;
          }
          return false;
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 50)
        .map((o) => ({
          id: o.id,
          orderCode: o.orderCode,
          clientCode: o.clientCode,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          ruc: o.ruc,
          customerEmail: o.customerEmail,
          shippingAddress: o.shippingAddress,
          billingDate: o.billingDate,
          totalCents: o.totalCents,
          discountCents: o.discountCents,
          cashReceivedCents: o.cashReceivedCents,
          changeCents: o.changeCents,
          currency: o.currency,
          status: o.status,
          paymentStatus: o.paymentStatus,
          paymentMethod: o.paymentMethod,
          ticketNumber: o.ticketNumber,
          itemsSummary:
            o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ') || 'Pedido del catálogo',
          items: o.items,
          managerId: o.managerId,
          managerCompany: o.managerCompany,
          managerWhatsapp: o.managerWhatsapp,
          trackingToken: o.accessToken,
          trackingUrl: `${baseUrl}/?pedido=${encodeURIComponent(o.id)}&token=${encodeURIComponent(o.accessToken)}`,
          createdAt: o.createdAt,
          updatedAt: o.updatedAt,
        }));

      if (localMatches.length > 0) {
        res.json({ ok: true, orders: localMatches, source: 'express_store' });
        return;
      }
      void clientsHandler(req, res);
      return;
    }

    if ((req.method === 'PUT' || req.method === 'PATCH') && action === 'manager-profile') {
      if (caller.role !== 'manager' || !caller.managerId) {
        res.status(403).json({
          error: 'Solo un Gerente activo puede actualizar su perfil de cobros y clave.',
        });
        return;
      }

      const hasAdminSaForMgr = Boolean(
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
          (process.env.FIREBASE_CLIENT_EMAIL?.trim() && process.env.FIREBASE_PRIVATE_KEY?.trim())
      );
      const mgrIdx = store.managers.findIndex((m) => m.id === caller.managerId);
      if (hasAdminSaForMgr || mgrIdx < 0) {
        void clientsHandler(req, res);
        return;
      }

      const current = store.managers[mgrIdx];
      if (!current.active) {
        res.status(403).json({
          error: 'Esta cuenta de gerencia está pausada. Comunícate con administración.',
        });
        return;
      }

      const body = (req.body || {}) as {
        logoUrl?: string;
        paymentAlias?: string;
        bankName?: string;
        bankAccountNumber?: string;
        bankAccountHolder?: string;
        newPin?: string;
        pin?: string;
        password?: string;
      };

      let nextLogoUrl = current.logoUrl;
      if (body.logoUrl !== undefined) {
        const trimmedLogo = String(body.logoUrl).trim();
        if (trimmedLogo && !isSafeProductImageUrl(trimmedLogo)) {
          res.status(400).json({
            error: 'URL o archivo de logo inválido (usa HTTPS o sube una imagen).',
          });
          return;
        }
        nextLogoUrl = trimmedLogo || undefined;
      }

      const incomingPin = String(body.newPin ?? body.pin ?? body.password ?? '').trim();
      if (incomingPin && (incomingPin.length < 4 || incomingPin.length > 64)) {
        res.status(400).json({ error: 'La clave o PIN debe tener entre 4 y 64 caracteres.' });
        return;
      }

      const updated: StoredManager = {
        ...current,
        logoUrl: nextLogoUrl,
        paymentAlias:
          body.paymentAlias !== undefined
            ? String(body.paymentAlias).trim().slice(0, 120) || undefined
            : current.paymentAlias,
        bankName:
          body.bankName !== undefined
            ? String(body.bankName).trim().slice(0, 80) || undefined
            : current.bankName,
        bankAccountNumber:
          body.bankAccountNumber !== undefined
            ? String(body.bankAccountNumber).trim().slice(0, 60) || undefined
            : current.bankAccountNumber,
        bankAccountHolder:
          body.bankAccountHolder !== undefined
            ? String(body.bankAccountHolder).trim().slice(0, 120) || undefined
            : current.bankAccountHolder,
        passwordHash: incomingPin ? hashManagerPassword(incomingPin) : current.passwordHash,
        accessPin: incomingPin ? incomingPin.slice(0, 64) : current.accessPin,
        updatedAt: new Date().toISOString(),
      };

      store.managers[mgrIdx] = updated;
      saveStore();

      let newToken: string | undefined;
      let newCredHash: string | undefined;
      if (incomingPin && updated.username && caller.kind === 'session_token') {
        newCredHash = computePinAccessId('gerente', updated.username, incomingPin);
        newToken = signSessionToken({
          role: 'manager',
          staffRole: 'gerente',
          username: updated.username,
          uid: caller.uid || `pin_gerente_${updated.username}`,
          nombre: updated.managerName,
          empresa: updated.companyName,
          managerId: updated.id,
          email: updated.ownerEmail || `@${updated.username}`,
          credHash: newCredHash,
        });
      }

      res.json({
        ok: true,
        ...(newToken ? { token: newToken, credHash: newCredHash } : {}),
        manager: sanitizeManagerForAdmin(updated, false),
        source: 'express_store',
      });
      return;
    }

    if (caller.role !== 'super_admin' && caller.role !== 'manager') {
      res.status(403).json({
        error: 'Solo un Gerente o Administrador puede gestionar clientes y personal.',
      });
      return;
    }

    // In local Express mode, store clients and personal in store.usuarios if Firebase Admin SDK is not configured
    const hasAdminSa = Boolean(
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
        (process.env.FIREBASE_CLIENT_EMAIL?.trim() && process.env.FIREBASE_PRIVATE_KEY?.trim())
    );
    if (hasAdminSa) {
      void clientsHandler(req, res);
      return;
    }

    if (req.method === 'GET') {
      const scoped = store.usuarios
        .filter((u) => {
          if (u.role !== 'cliente' && u.role !== 'personal') return false;
          if (caller.role === 'manager') {
            if (caller.managerId) return u.managerId === caller.managerId;
          }
          return true;
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      res.json({ ok: true, clients: scoped, source: 'express_store' });
      return;
    }

    if (req.method === 'POST' || req.method === 'PUT') {
      const body = (req.body || {}) as {
        id?: string;
        role?: string;
        nombre?: string;
        username?: string;
        pin?: string;
        accessPin?: string;
        email?: string;
        whatsappNumber?: string;
        ruc?: string;
        clientCode?: string;
        empresa?: string;
        managerId?: string;
        activa?: boolean;
      };
      const targetRole = body.role === 'personal' ? 'personal' : 'cliente';
      const clientId = String(
        body.id || `${targetRole === 'personal' ? 'per' : 'cli'}_${crypto.randomUUID().slice(0, 8)}`
      ).replace(/[^a-zA-Z0-9_-]/g, '_');
      const nombre = String(body.nombre || '').trim().slice(0, 120);
      const username = body.username ? normalizeManagerUsername(String(body.username)) : '';
      const rawPin = String(body.pin || body.accessPin || '').trim().slice(0, 64);
      const email = body.email ? String(body.email).trim().toLowerCase().slice(0, 254) : '';
      const whatsappNumber = body.whatsappNumber
        ? String(body.whatsappNumber).trim().slice(0, 24)
        : '';
      const ruc = body.ruc ? String(body.ruc).trim().slice(0, 32) : '';
      const clientCode = body.clientCode ? String(body.clientCode).trim().toUpperCase().slice(0, 24) : '';
      const targetManagerId =
        caller.role === 'manager' ? caller.managerId : String(body.managerId || '').trim() || undefined;
      const activa = body.activa !== false;

      if (nombre.length < 2) {
        res.status(400).json({ error: 'Ingresa el nombre completo (mín. 2 caracteres).' });
        return;
      }
      if (!username && !email) {
        res.status(400).json({
          error: 'Ingresa un Usuario + Contraseña/PIN o un correo Google.',
        });
        return;
      }
      if (username && !isValidManagerUsername(username)) {
        res.status(400).json({
          error: 'El usuario debe tener entre 3 y 40 caracteres (letras, números, ".", "_" o "-").',
        });
        return;
      }

      const existingIdx = store.usuarios.findIndex((u) => u.id === clientId);
      const existing = existingIdx >= 0 ? store.usuarios[existingIdx] : undefined;
      if (
        existing &&
        caller.role === 'manager' &&
        caller.managerId &&
        existing.managerId &&
        existing.managerId !== caller.managerId
      ) {
        res.status(403).json({ error: 'No tienes permiso para modificar clientes de otra sucursal.' });
        return;
      }

      const effectivePin = rawPin || existing?.accessPin || '';
      if (username && effectivePin.length < 4) {
        res.status(400).json({
          error: 'La contraseña o PIN debe tener al menos 4 caracteres.',
        });
        return;
      }

      const duplicateUser = username
        ? store.usuarios.find(
            (u) =>
              u.id !== clientId &&
              u.role === targetRole &&
              u.username?.toLowerCase() === username
          )
        : undefined;
      if (duplicateUser) {
        res.status(400).json({
          error: `Ya existe un ${targetRole === 'personal' ? 'personal' : 'cliente'} registrado con el usuario @${username}.`,
        });
        return;
      }

      const matchedMgr = targetManagerId
        ? store.managers.find((m) => m.id === targetManagerId)
        : undefined;
      const empresa =
        String(body.empresa || '').trim().slice(0, 120) ||
        matchedMgr?.companyName ||
        store.config.storeName;

      const now = new Date().toISOString();
      const record: UsuarioSistemaRecord = {
        id: clientId,
        role: targetRole,
        username: username || undefined,
        accessPin: effectivePin || undefined,
        email: email || undefined,
        nombre,
        empresa,
        whatsappNumber: whatsappNumber || undefined,
        ruc: ruc || undefined,
        clientCode: clientCode || undefined,
        managerId: targetManagerId || undefined,
        managerUid: caller.uid || undefined,
        managerOwnerEmail:
          caller.email && caller.email.includes('@') ? caller.email.toLowerCase() : undefined,
        activa,
        licenciaActiva: activa,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };

      if (existingIdx >= 0) {
        store.usuarios[existingIdx] = record;
      } else {
        store.usuarios = [record, ...store.usuarios];
      }

      if (
        targetRole === 'cliente' &&
        clientCode &&
        /^CLI-[A-Z0-9]{4,12}$/.test(clientCode)
      ) {
        const custIdx = store.customers.findIndex((c) => c.clientCode === clientCode);
        const custProfile: CustomerProfile = {
          clientCode,
          customerName: nombre,
          customerPhone: whatsappNumber || '',
          ruc: ruc || '',
          customerEmail: email || undefined,
          createdAt: custIdx >= 0 ? store.customers[custIdx].createdAt : now,
          updatedAt: now,
        };
        if (custIdx >= 0) {
          store.customers[custIdx] = { ...store.customers[custIdx], ...custProfile };
        } else {
          store.customers = [custProfile, ...store.customers];
        }
      }

      saveStore();
      res.json({ ok: true, client: record, source: 'express_store' });
      return;
    }

    if (req.method === 'DELETE') {
      const clientId = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '_');
      const existing = store.usuarios.find((u) => u.id === clientId);
      if (
        existing &&
        caller.role === 'manager' &&
        caller.managerId &&
        existing.managerId &&
        existing.managerId !== caller.managerId
      ) {
        res.status(403).json({ error: 'No puedes eliminar registros de otro comercio.' });
        return;
      }
      store.usuarios = store.usuarios.filter((u) => u.id !== clientId);
      saveStore();
      res.json({ ok: true, id: clientId });
      return;
    }

    res.status(405).json({ error: 'Método no permitido' });
  });

  // --- PROTECTED STAFF & ADMIN ENDPOINTS ---

  app.get('/api/admin/me', requireStaff, (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    res.json({
      role: staff.role,
      email: staff.email,
      manager: staff.manager,
      staffName: staff.clientMeta?.nombre,
      staffEmpresa: staff.clientMeta?.empresa,
    });
  });

  app.get('/api/admin/dashboard', requireStaff, (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    if (staff.role === 'super_admin') {
      res.json({
        role: staff.role,
        manager: null,
        orders: store.orders.map(sanitizeOrderForClient),
        products: store.products,
        config: store.config,
        managers: store.managers.map((m) => sanitizeManagerForAdmin(m, true)),
        customers: store.customers,
        whatsappLogs: store.whatsappLogs,
        notifications: store.notifications.filter((n) => n.role === 'admin'),
      });
      return;
    }

    if (staff.role === 'personal') {
      const assignedMgrId = staff.manager?.id;
      const scopedOrders = assignedMgrId
        ? store.orders.filter((o) => o.managerId === assignedMgrId)
        : store.orders;
      res.json({
        role: staff.role,
        manager: staff.manager || null,
        staffName: staff.clientMeta?.nombre,
        staffEmpresa: staff.clientMeta?.empresa,
        orders: scopedOrders.map(sanitizeOrderForClient),
        products: store.products,
        config: store.config,
        managers: staff.manager
          ? [staff.manager]
          : store.managers.map((m) => sanitizeManagerForAdmin(m, false)),
        customers: [],
        whatsappLogs: assignedMgrId
          ? store.whatsappLogs.filter((l) => l.managerId === assignedMgrId)
          : store.whatsappLogs,
        notifications: store.notifications.filter(
          (n) => n.role === 'admin' && (!assignedMgrId || n.managerId === assignedMgrId)
        ),
      });
      return;
    }

    if (!staff.manager?.id) {
      res.status(403).json({
        error: 'No se encontró una gerencia activa asociada a esta sesión.',
      });
      return;
    }
    const managerId = staff.manager.id;
    const managerOrders = store.orders.filter((o) => o.managerId === managerId);
    const managerClientCodes = new Set(
      managerOrders.map((o) => o.clientCode).filter((c): c is string => Boolean(c))
    );
    res.json({
      role: staff.role,
      manager: staff.manager,
      orders: managerOrders.map(sanitizeOrderForClient),
      products: store.products,
      config: store.config,
      managers: [staff.manager],
      customers: store.customers.filter((c) => managerClientCodes.has(c.clientCode)),
      whatsappLogs: store.whatsappLogs.filter((l) => l.managerId === managerId),
      notifications: store.notifications.filter(
        (n) => n.role === 'admin' && n.managerId === managerId
      ),
    });
  });

  // Hydrate / merge Firestore state into Node/Express backend (Super Admin only)
  app.post('/api/admin/bootstrap-sync', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const body = (req.body || {}) as {
      config?: Partial<StoreConfig>;
      products?: Product[];
      managers?: Manager[];
      orders?: Order[];
      customers?: CustomerProfile[];
    };

    if (body.config && typeof body.config === 'object') {
      const allowedCurrencies: CurrencyCode[] = ['USD', 'PYG', 'MXN', 'EUR', 'COP', 'ARS'];
      const currency =
        body.config.currency && allowedCurrencies.includes(body.config.currency)
          ? body.config.currency
          : store.config.currency;
      const logoCandidate =
        typeof body.config.logoUrl === 'string' ? body.config.logoUrl.trim() : '';
      store.config = {
        storeName: body.config.storeName
          ? String(body.config.storeName).trim().slice(0, 80)
          : store.config.storeName,
        logoUrl:
          logoCandidate && isSafeProductImageUrl(logoCandidate)
            ? logoCandidate
            : store.config.logoUrl,
        whatsappNumber: body.config.whatsappNumber
          ? String(body.config.whatsappNumber).trim().slice(0, 20)
          : store.config.whatsappNumber,
        currency,
        welcomeMessage: body.config.welcomeMessage
          ? String(body.config.welcomeMessage).trim().slice(0, 400)
          : store.config.welcomeMessage,
        paymentAlias:
          typeof body.config.paymentAlias === 'string'
            ? body.config.paymentAlias.trim().slice(0, 120) || undefined
            : store.config.paymentAlias,
        bankName:
          typeof body.config.bankName === 'string'
            ? body.config.bankName.trim().slice(0, 80) || undefined
            : store.config.bankName,
        bankAccountNumber:
          typeof body.config.bankAccountNumber === 'string'
            ? body.config.bankAccountNumber.trim().slice(0, 60) || undefined
            : store.config.bankAccountNumber,
        bankAccountHolder:
          typeof body.config.bankAccountHolder === 'string'
            ? body.config.bankAccountHolder.trim().slice(0, 120) || undefined
            : store.config.bankAccountHolder,
        updatedAt: new Date().toISOString(),
      };
    }

    if (Array.isArray(body.products)) {
      const existingProducts = new Map<string, Product>(
        store.products.filter((p) => Boolean(p?.id)).map((p) => [p.id, p])
      );
      for (const incoming of body.products.slice(0, 200)) {
        if (!incoming || !incoming.id || !incoming.name) continue;
        const safeImg = isSafeProductImageUrl(String(incoming.imageUrl || ''))
          ? String(incoming.imageUrl)
          : '/src/assets/images/product_espresso_set_1795709295047.jpg';
        if (!existingProducts.has(incoming.id)) {
          existingProducts.set(incoming.id, {
            id: String(incoming.id).slice(0, 64),
            name: String(incoming.name).trim().slice(0, 120),
            description: String(incoming.description || '').trim().slice(0, 600),
            category: String(incoming.category || 'Catálogo').trim().slice(0, 60),
            priceCents: Math.max(1, Math.round(Number(incoming.priceCents) || 100)),
            currency: store.config.currency,
            imageUrl: safeImg,
            stock: Math.max(0, Math.floor(Number(incoming.stock) || 0)),
            active: incoming.active !== false,
            sku: incoming.sku ? String(incoming.sku).trim().slice(0, 40) : undefined,
            createdAt: incoming.createdAt || new Date().toISOString(),
            updatedAt: incoming.updatedAt || new Date().toISOString(),
          });
        }
      }
      store.products = Array.from(existingProducts.values());
    }

    if (Array.isArray(body.managers)) {
      const existingById = new Map<string, StoredManager>(
        store.managers.filter((m) => Boolean(m?.id)).map((m) => [m.id, m])
      );
      for (const incoming of body.managers.slice(0, 100)) {
        if (!incoming || !incoming.id || !incoming.managerName) continue;
        const prev = existingById.get(incoming.id);
        const safeLogo =
          incoming.logoUrl && isSafeProductImageUrl(String(incoming.logoUrl))
            ? String(incoming.logoUrl)
            : prev?.logoUrl;
        if (!prev) {
          existingById.set(incoming.id, {
            id: String(incoming.id).slice(0, 64),
            username: incoming.username ? normalizeManagerUsername(incoming.username) : undefined,
            ownerEmail: incoming.ownerEmail
              ? String(incoming.ownerEmail).trim().toLowerCase().slice(0, 254)
              : undefined,
            managerName: String(incoming.managerName).trim().slice(0, 120),
            companyName: String(incoming.companyName || 'Sucursal').trim().slice(0, 120),
            companyRuc: incoming.companyRuc ? String(incoming.companyRuc).trim().slice(0, 32) : undefined,
            logoUrl: safeLogo,
            whatsappNumber: String(incoming.whatsappNumber || store.config.whatsappNumber).trim().slice(0, 24),
            paymentAlias: incoming.paymentAlias ? String(incoming.paymentAlias).trim().slice(0, 120) : undefined,
            bankName: incoming.bankName ? String(incoming.bankName).trim().slice(0, 80) : undefined,
            bankAccountNumber: incoming.bankAccountNumber
              ? String(incoming.bankAccountNumber).trim().slice(0, 60)
              : undefined,
            bankAccountHolder: incoming.bankAccountHolder
              ? String(incoming.bankAccountHolder).trim().slice(0, 120)
              : undefined,
            active: incoming.active !== false,
            managerUid: incoming.managerUid ? String(incoming.managerUid).trim().slice(0, 128) : undefined,
            createdAt: incoming.createdAt || new Date().toISOString(),
            updatedAt: incoming.updatedAt || new Date().toISOString(),
          });
        } else {
          existingById.set(incoming.id, {
            ...prev,
            ownerEmail: prev.ownerEmail || incoming.ownerEmail?.trim().toLowerCase(),
            managerUid: prev.managerUid || incoming.managerUid,
            logoUrl: prev.logoUrl || safeLogo,
          });
        }
      }
      store.managers = Array.from(existingById.values());
    }

    if (Array.isArray(body.customers)) {
      const existingByCode = new Map<string, CustomerProfile>(
        store.customers.map((c) => [c.clientCode, c])
      );
      for (const incoming of body.customers.slice(0, 500)) {
        if (!incoming?.clientCode || !isValidClientCode(normalizeClientCode(incoming.clientCode))) {
          continue;
        }
        const code = normalizeClientCode(incoming.clientCode);
        if (!existingByCode.has(code)) {
          existingByCode.set(code, {
            ...incoming,
            clientCode: code,
          });
        }
      }
      store.customers = Array.from(existingByCode.values());
    }

    if (Array.isArray(body.orders)) {
      const existingOrderIds = new Set(store.orders.map((o) => o.id));
      for (const incoming of body.orders.slice(0, 500)) {
        if (!incoming?.id || existingOrderIds.has(incoming.id)) continue;
        const safeCreatedAt =
          typeof incoming.createdAt === 'string' && incoming.createdAt
            ? incoming.createdAt
            : new Date().toISOString();
        const safeUpdatedAt =
          typeof incoming.updatedAt === 'string' && incoming.updatedAt
            ? incoming.updatedAt
            : safeCreatedAt;
        store.orders.push({
          ...incoming,
          createdAt: safeCreatedAt,
          updatedAt: safeUpdatedAt,
          accessToken: crypto.randomBytes(18).toString('hex'),
        });
        existingOrderIds.add(incoming.id);
      }
      store.orders.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    }

    saveStore();
    res.json({
      ok: true,
      counts: {
        products: store.products.length,
        managers: store.managers.length,
        orders: store.orders.length,
        customers: store.customers.length,
      },
    });
  });

  // Managers CRUD (Super Admin full CRUD + Manager self-profile management)
  app.get('/api/admin/managers', requireStaff, (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    if (staff.role === 'super_admin') {
      res.json({ managers: store.managers.map((m) => sanitizeManagerForAdmin(m, true)) });
      return;
    }
    res.json({ managers: staff.manager ? [staff.manager] : [] });
  });

  app.post('/api/admin/managers', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const body = req.body as Partial<Manager> & { password?: string };
    const managerName = String(body.managerName || '').trim().slice(0, 120);
    const companyName = String(body.companyName || '').trim().slice(0, 120);
    const companyRuc = body.companyRuc ? String(body.companyRuc).trim().slice(0, 32) : undefined;
    const rawLogoUrl = body.logoUrl !== undefined ? String(body.logoUrl).trim() : '';
    if (rawLogoUrl && !isSafeProductImageUrl(rawLogoUrl)) {
      res.status(400).json({ error: 'URL o archivo de logo inválido (usa HTTPS o sube una imagen).' });
      return;
    }
    const logoUrl = rawLogoUrl || undefined;
    const usernameRaw = body.username ? normalizeManagerUsername(String(body.username)) : '';
    const username = usernameRaw || undefined;
    const password = body.password ? String(body.password) : '';
    const ownerEmail = body.ownerEmail
      ? String(body.ownerEmail).trim().toLowerCase().slice(0, 254)
      : undefined;
    const whatsappNumber = String(body.whatsappNumber || '').trim().slice(0, 24);
    const paymentAlias = body.paymentAlias ? String(body.paymentAlias).trim().slice(0, 120) : undefined;
    const bankName = body.bankName ? String(body.bankName).trim().slice(0, 80) : undefined;
    const bankAccountNumber = body.bankAccountNumber
      ? String(body.bankAccountNumber).trim().slice(0, 60)
      : undefined;
    const bankAccountHolder = body.bankAccountHolder
      ? String(body.bankAccountHolder).trim().slice(0, 120)
      : undefined;

    if (managerName.length < 2) {
      res.status(400).json({ error: 'Ingresa el nombre del gerente (mín. 2 caracteres).' });
      return;
    }
    if (companyName.length < 2) {
      res.status(400).json({ error: 'Ingresa el nombre de la empresa (mín. 2 caracteres).' });
      return;
    }
    if (normalizePhone(whatsappNumber).length < 7) {
      res.status(400).json({ error: 'Ingresa un número de WhatsApp válido para el gerente.' });
      return;
    }
    if (!username && !ownerEmail) {
      res.status(400).json({
        error: 'Asigna un usuario de acceso (y clave) o un correo electrónico para el gerente.',
      });
      return;
    }
    if (username && !isValidManagerUsername(username)) {
      res.status(400).json({
        error:
          'El usuario debe tener entre 3 y 40 caracteres (letras minúsculas, números, ".", "_" o "-").',
      });
      return;
    }
    if (username && store.managers.some((m) => m.username && m.username === username)) {
      res.status(400).json({ error: 'Ya existe un gerente registrado con ese usuario.' });
      return;
    }
    if (password && (password.length < 4 || password.length > 64)) {
      res.status(400).json({ error: 'La clave o PIN del gerente debe tener entre 4 y 64 caracteres.' });
      return;
    }
    if (username && !password) {
      res.status(400).json({
        error: 'Ingresa una clave o PIN de al menos 4 caracteres para el usuario del gerente.',
      });
      return;
    }
    if (ownerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
      res.status(400).json({ error: 'El correo electrónico del gerente no es válido.' });
      return;
    }
    if (
      ownerEmail &&
      store.managers.some((m) => m.ownerEmail && m.ownerEmail.toLowerCase() === ownerEmail)
    ) {
      res.status(400).json({ error: 'Ya existe un gerente registrado con ese correo electrónico.' });
      return;
    }

    const now = new Date().toISOString();
    const id = `mgr_${crypto.randomUUID().slice(0, 8)}`;
    const newManager: StoredManager = {
      id,
      username,
      passwordHash: password ? hashManagerPassword(password) : undefined,
      accessPin: password ? password.slice(0, 64) : undefined,
      ownerEmail,
      managerName,
      companyName,
      companyRuc,
      logoUrl,
      whatsappNumber,
      paymentAlias,
      bankName,
      bankAccountNumber,
      bankAccountHolder,
      active: body.active !== false,
      createdAt: now,
      updatedAt: now,
    };

    store.managers = [newManager, ...store.managers];
    saveStore();
    res.status(201).json({ manager: sanitizeManagerForAdmin(newManager, true) });
  });

  app.put('/api/admin/managers/:id', requireStaff, (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    const idx = store.managers.findIndex((m) => m.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Gerente no encontrado.' });
      return;
    }
    if (staff.role === 'manager' && staff.manager?.id !== req.params.id) {
      res.status(403).json({ error: 'Solo puedes editar tu propio perfil de gerente.' });
      return;
    }

    const current = store.managers[idx];
    const body = req.body as Partial<Manager> & { password?: string };
    const isAdminCaller = staff.role === 'super_admin';

    const managerName =
      isAdminCaller && body.managerName !== undefined
        ? String(body.managerName).trim().slice(0, 120)
        : current.managerName;
    const companyName =
      isAdminCaller && body.companyName !== undefined
        ? String(body.companyName).trim().slice(0, 120)
        : current.companyName;
    const whatsappNumber =
      isAdminCaller && body.whatsappNumber !== undefined
        ? String(body.whatsappNumber).trim().slice(0, 24)
        : current.whatsappNumber;

    if (managerName.length < 2 || companyName.length < 2 || normalizePhone(whatsappNumber).length < 7) {
      res.status(400).json({
        error: 'Verifica que nombre, empresa y número de WhatsApp sean válidos.',
      });
      return;
    }

    const nextUsername =
      isAdminCaller && body.username !== undefined
        ? body.username
          ? normalizeManagerUsername(String(body.username))
          : undefined
        : current.username;

    if (nextUsername && !isValidManagerUsername(nextUsername)) {
      res.status(400).json({
        error:
          'El usuario debe tener entre 3 y 40 caracteres (letras minúsculas, números, ".", "_" o "-").',
      });
      return;
    }
    if (
      isAdminCaller &&
      nextUsername &&
      store.managers.some((m) => m.id !== current.id && m.username === nextUsername)
    ) {
      res.status(400).json({ error: 'Ese usuario ya está asignado a otro gerente.' });
      return;
    }

    const incomingPassword = body.password !== undefined ? String(body.password) : '';
    if (incomingPassword && (incomingPassword.length < 4 || incomingPassword.length > 64)) {
      res.status(400).json({ error: 'La clave o PIN debe tener entre 4 y 64 caracteres.' });
      return;
    }
    if (nextUsername && !current.passwordHash && !current.accessPin && !incomingPassword) {
      res.status(400).json({
        error: 'Debes asignar una clave o PIN de al menos 4 caracteres para habilitar este usuario.',
      });
      return;
    }

    const nextOwnerEmail =
      isAdminCaller && body.ownerEmail !== undefined
        ? body.ownerEmail
          ? String(body.ownerEmail).trim().toLowerCase().slice(0, 254)
          : undefined
        : current.ownerEmail;

    if (nextOwnerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextOwnerEmail)) {
      res.status(400).json({ error: 'El correo electrónico del gerente no es válido.' });
      return;
    }
    if (
      isAdminCaller &&
      nextOwnerEmail &&
      store.managers.some(
        (m) => m.id !== current.id && m.ownerEmail?.toLowerCase() === nextOwnerEmail
      )
    ) {
      res.status(400).json({ error: 'Ese correo ya está asignado a otro gerente.' });
      return;
    }
    if (!nextUsername && !nextOwnerEmail) {
      res.status(400).json({
        error: 'El gerente debe conservar al menos un usuario de acceso o un correo electrónico.',
      });
      return;
    }

    let nextLogoUrl = current.logoUrl;
    if (body.logoUrl !== undefined) {
      const trimmedLogo = String(body.logoUrl).trim();
      if (trimmedLogo && !isSafeProductImageUrl(trimmedLogo)) {
        res.status(400).json({ error: 'URL o archivo de logo inválido (usa HTTPS o sube una imagen).' });
        return;
      }
      nextLogoUrl = trimmedLogo || undefined;
    }

    const updated: StoredManager = {
      ...current,
      username: nextUsername,
      passwordHash: incomingPassword ? hashManagerPassword(incomingPassword) : current.passwordHash,
      accessPin: incomingPassword ? incomingPassword.slice(0, 64) : current.accessPin,
      ownerEmail: nextOwnerEmail,
      managerName,
      companyName,
      companyRuc:
        isAdminCaller && body.companyRuc !== undefined
          ? String(body.companyRuc).trim().slice(0, 32) || undefined
          : current.companyRuc,
      logoUrl: nextLogoUrl,
      whatsappNumber,
      paymentAlias:
        body.paymentAlias !== undefined
          ? String(body.paymentAlias).trim().slice(0, 120) || undefined
          : current.paymentAlias,
      bankName:
        body.bankName !== undefined
          ? String(body.bankName).trim().slice(0, 80) || undefined
          : current.bankName,
      bankAccountNumber:
        body.bankAccountNumber !== undefined
          ? String(body.bankAccountNumber).trim().slice(0, 60) || undefined
          : current.bankAccountNumber,
      bankAccountHolder:
        body.bankAccountHolder !== undefined
          ? String(body.bankAccountHolder).trim().slice(0, 120) || undefined
          : current.bankAccountHolder,
      active:
        isAdminCaller && body.active !== undefined
          ? Boolean(body.active)
          : current.active,
      updatedAt: new Date().toISOString(),
    };

    store.managers[idx] = updated;
    saveStore();
    res.json({ manager: sanitizeManagerForAdmin(updated, isAdminCaller) });
  });

  app.delete('/api/admin/managers/:id', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const before = store.managers.length;
    store.managers = store.managers.filter((m) => m.id !== req.params.id);
    if (store.managers.length === before) {
      res.status(404).json({ error: 'Gerente no encontrado.' });
      return;
    }
    saveStore();
    res.json({ ok: true });
  });

  app.patch('/api/admin/orders/:id/status', requireStaff, async (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    const order = store.orders.find((o) => o.id === req.params.id);
    if (!order) {
      res.status(404).json({ error: 'Pedido no encontrado.' });
      return;
    }
    if (
      (staff.role === 'manager' || (staff.role === 'personal' && staff.manager?.id)) &&
      order.managerId !== staff.manager?.id
    ) {
      res.status(403).json({ error: 'Solo puedes procesar pedidos asignados a tu sucursal.' });
      return;
    }

    const body = req.body as { status?: OrderStatus; note?: string; notifyWhatsapp?: boolean };
    const nextStatus = body.status;
    if (!nextStatus || !(nextStatus in STATUS_LABELS)) {
      res.status(400).json({ error: 'Estado de pedido inválido.' });
      return;
    }

    const note = body.note ? String(body.note).trim().slice(0, 200) : undefined;
    transitionOrderStatus(order, nextStatus, note);
    saveStore();

    const publicOrder = sanitizeOrderForClient(order);
    broadcastEvent({ role: 'admin', managerId: order.managerId }, 'order:updated', publicOrder);
    broadcastEvent({ role: 'customer', orderId: order.id }, 'order:updated', publicOrder);

    const statusLabel = STATUS_LABELS[nextStatus];
    const baseUrl = getBaseUrl(req);
    const trackingUrl = `${baseUrl}/?pedido=${encodeURIComponent(order.id)}&token=${encodeURIComponent(order.accessToken)}`;

    // Customer push notification (respects customer browser & email preferences)
    await dispatchPushNotification({
      role: 'customer',
      topic: 'statusUpdates',
      recipientEmail: order.customerEmail,
      recipientPhone: order.customerPhone,
      orderId: order.id,
      orderCode: order.orderCode,
      title: `${order.orderCode} · ${statusLabel}`,
      body: note || `Tu pedido ahora se encuentra en estado: ${statusLabel}.`,
      url: `/?pedido=${order.id}&token=${order.accessToken}`,
    });

    // Admin / Manager push notification (respects admin/manager browser & email preferences)
    await dispatchPushNotification({
      role: 'admin',
      topic: 'statusUpdates',
      managerId: order.managerId,
      orderId: order.id,
      orderCode: order.orderCode,
      title: `Estado actualizado · ${order.orderCode}`,
      body: `${order.customerName} -> ${statusLabel}`,
      url: '/?vista=admin',
    });

    const senderCompany = order.managerCompany || store.config.storeName;
    const waText = `Hola ${order.customerName}, tu pedido *${order.orderCode}* de *${senderCompany}* pasó a estado: *${statusLabel}*.${note ? `\nNota: ${note}` : ''}\nSeguimiento en vivo: ${trackingUrl}`;
    let whatsappUrl = `https://wa.me/${normalizePhone(order.customerPhone)}?text=${encodeURIComponent(waText)}`;

    if (body.notifyWhatsapp !== false) {
      const customerPrefs = findPreferencesForRecipient({
        email: order.customerEmail,
        phone: order.customerPhone,
      });
      const waAllowed = isChannelEnabled(customerPrefs, 'statusUpdates', 'whatsapp');
      if (waAllowed) {
        const cloudRes = await sendWhatsAppCloudMessage(order.customerPhone, waText);
        const logEntry: WhatsAppMessageLog = {
          id: `wa_${crypto.randomUUID()}`,
          direction: 'outbound',
          phone: order.customerPhone,
          customerName: order.customerName,
          message: `Actualización ${order.orderCode}: ${statusLabel}`,
          deliveryMode: cloudRes.sent ? 'cloud_api' : 'deep_link',
          orderId: order.id,
          managerId: order.managerId,
          timestamp: new Date().toISOString(),
        };
        store.whatsappLogs = [logEntry, ...store.whatsappLogs].slice(0, 100);
        saveStore();
        broadcastEvent({ role: 'admin', managerId: order.managerId }, 'whatsapp:message', logEntry);
      } else {
        appendDispatchLog({
          recipientEmail: order.customerEmail,
          recipientPhone: order.customerPhone,
          channel: 'whatsapp',
          topic: 'statusUpdates',
          title: `Actualización ${order.orderCode}: ${statusLabel}`,
          body: 'Envío automático por WhatsApp omitido por preferencia del usuario.',
          status: 'skipped_by_preference',
        });
      }
    }

    res.json({ order: publicOrder, whatsappUrl });
  });

  app.post('/api/admin/orders/:id/pos-checkout', requireStaff, async (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    const order = store.orders.find((o) => o.id === req.params.id);
    if (!order) {
      res.status(404).json({ error: 'Pedido no encontrado.' });
      return;
    }
    if (
      (staff.role === 'manager' || (staff.role === 'personal' && staff.manager?.id)) &&
      order.managerId !== staff.manager?.id
    ) {
      res.status(403).json({ error: 'Solo puedes cobrar pedidos asignados a tu sucursal.' });
      return;
    }
    if (order.status === 'cancelled') {
      res.status(400).json({ error: 'No se puede cobrar en caja un pedido cancelado.' });
      return;
    }

    const body = req.body as {
      items?: Array<{ productId: string; quantity: number }>;
      customerName?: string;
      customerPhone?: string;
      ruc?: string;
      shippingAddress?: string;
      paymentMethod?: PaymentMethod;
      discountCents?: number;
      cashReceivedCents?: number;
      note?: string;
      notifyWhatsapp?: boolean;
    };

    const nextItems: OrderItem[] = [];
    if (Array.isArray(body.items) && body.items.length > 0) {
      for (const entry of body.items.slice(0, 30)) {
        const pid = String(entry.productId || '').trim();
        const qty = Math.max(1, Math.min(999, Math.round(Number(entry.quantity || 1))));
        if (!pid) continue;
        const catalogProd = store.products.find((p) => p.id === pid);
        const existingItem = order.items.find((it) => it.productId === pid);
        const unitPriceCents =
          catalogProd?.priceCents ?? existingItem?.unitPriceCents ?? 0;
        const name = catalogProd?.name || existingItem?.name || pid;
        const imageUrl =
          catalogProd?.imageUrl ||
          existingItem?.imageUrl ||
          '/src/assets/images/product_espresso_set_1795709295047.jpg';
        nextItems.push({
          productId: pid,
          name,
          imageUrl,
          unitPriceCents,
          quantity: qty,
          lineTotalCents: unitPriceCents * qty,
        });
      }
    }

    const finalItems = nextItems.length > 0 ? nextItems : order.items;
    const subtotalCents = finalItems.reduce((sum, item) => sum + item.lineTotalCents, 0);
    const discountCents = Math.max(
      0,
      Math.min(subtotalCents, Math.round(Number(body.discountCents || 0)))
    );
    const totalCents = Math.max(0, subtotalCents - discountCents);

    const paymentMethod: PaymentMethod =
      body.paymentMethod === 'stripe_card' ||
      body.paymentMethod === 'whatsapp_transfer' ||
      body.paymentMethod === 'cash_on_delivery'
        ? body.paymentMethod
        : order.paymentMethod;

    const cashReceivedCents =
      typeof body.cashReceivedCents === 'number' && Number.isFinite(body.cashReceivedCents)
        ? Math.max(0, Math.round(body.cashReceivedCents))
        : paymentMethod === 'cash_on_delivery'
          ? totalCents
          : undefined;
    const changeCents =
      paymentMethod === 'cash_on_delivery' &&
      typeof cashReceivedCents === 'number' &&
      cashReceivedCents >= totalCents
        ? cashReceivedCents - totalCents
        : 0;

    if (body.customerName && body.customerName.trim().length >= 2) {
      order.customerName = body.customerName.trim().slice(0, 120);
    }
    if (body.customerPhone && body.customerPhone.trim().length >= 7) {
      order.customerPhone = body.customerPhone.trim().slice(0, 24);
    }
    if (typeof body.ruc === 'string') {
      order.ruc = body.ruc.trim().slice(0, 32) || undefined;
    }
    if (body.shippingAddress && body.shippingAddress.trim().length >= 4) {
      order.shippingAddress = body.shippingAddress.trim().slice(0, 300);
    }
    const note = body.note ? String(body.note).trim().slice(0, 200) : undefined;
    if (note) {
      order.notes = note;
    }

    const ticketNumber =
      order.ticketNumber ||
      `TKT-${order.orderCode.replace(/[^A-Z0-9]/gi, '').slice(-4).toUpperCase() || 'POS'}-${Math.floor(100 + Math.random() * 900)}`;

    order.items = finalItems;
    order.totalCents = totalCents;
    order.paymentMethod = paymentMethod;
    order.paymentStatus = 'paid';
    order.ticketNumber = ticketNumber;
    order.discountCents = discountCents;
    if (typeof cashReceivedCents === 'number') {
      order.cashReceivedCents = cashReceivedCents;
    }
    order.changeCents = changeCents;

    const now = new Date().toISOString();
    if (order.status === 'pending_payment') {
      order.status = 'paid';
    }
    order.updatedAt = now;
    order.timeline.push({
      status: order.status,
      label: `Cobrado en Caja · ${ticketNumber}`,
      timestamp: now,
      note:
        note ||
        `Ticket ${ticketNumber} emitido (${formatMoney(totalCents, order.currency)})`,
    });

    const mgr = order.managerId
      ? store.managers.find((m) => m.id === order.managerId)
      : staff.manager || null;
    const companyName = order.managerCompany || mgr?.companyName || store.config.storeName;
    const companyRuc = mgr?.companyRuc;
    const baseUrl = getBaseUrl(req);
    const trackingUrl = `${baseUrl}/?pedido=${encodeURIComponent(order.id)}&token=${encodeURIComponent(order.accessToken)}`;

    const ticketItemLines = finalItems.map(
      (it) =>
        `• ${it.quantity}x ${it.name} (${formatMoney(it.unitPriceCents, order.currency)}) = *${formatMoney(it.lineTotalCents, order.currency)}*`
    );
    const methodLabel =
      paymentMethod === 'cash_on_delivery'
        ? 'Efectivo'
        : paymentMethod === 'whatsapp_transfer'
          ? 'Transferencia bancaria'
          : 'Tarjeta / POS';

    const waLines = [
      `*TICKET DE VENTA · ${ticketNumber}*`,
      `*${companyName}*${companyRuc ? ` · RUC ${companyRuc}` : ''}`,
      `Pedido: ${order.orderCode}${order.clientCode ? ` · Cliente ${order.clientCode}` : ''}`,
      `Estado: *PAGADO*`,
      '',
      `*Cliente:* ${order.customerName}`,
      ...(order.ruc ? [`RUC / CI: ${order.ruc}`] : []),
      ...(order.customerPhone ? [`WhatsApp: ${order.customerPhone}`] : []),
      ...(order.shippingAddress ? [`Dirección: ${order.shippingAddress}`] : []),
      '',
      `*Artículos:*`,
      ...ticketItemLines,
      '',
      ...(discountCents > 0
        ? [
            `Subtotal: ${formatMoney(subtotalCents, order.currency)}`,
            `Descuento: -${formatMoney(discountCents, order.currency)}`,
          ]
        : []),
      `*TOTAL COBRADO: ${formatMoney(totalCents, order.currency)}*`,
      `Método de pago: ${methodLabel}`,
      ...(paymentMethod === 'cash_on_delivery' &&
      typeof cashReceivedCents === 'number' &&
      cashReceivedCents > 0
        ? [
            `Recibido: ${formatMoney(cashReceivedCents, order.currency)} · Vuelto: ${formatMoney(changeCents, order.currency)}`,
          ]
        : []),
      ...(note ? [`Nota: ${note}`] : []),
      '',
      `Seguimiento en vivo: ${trackingUrl}`,
    ];
    const waText = waLines.join('\n');
    const whatsappUrl = `https://wa.me/${normalizePhone(order.customerPhone)}?text=${encodeURIComponent(waText)}`;

    const ticket = {
      ticketNumber,
      issuedAt: now,
      orderId: order.id,
      orderCode: order.orderCode,
      clientCode: order.clientCode,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      ruc: order.ruc,
      customerEmail: order.customerEmail,
      shippingAddress: order.shippingAddress,
      items: finalItems,
      subtotalCents,
      discountCents,
      totalCents,
      currency: order.currency,
      paymentMethod,
      paymentStatus: order.paymentStatus,
      ...(typeof cashReceivedCents === 'number' ? { cashReceivedCents } : {}),
      changeCents,
      cashierName: staff.email || mgr?.managerName || 'Caja',
      companyName,
      companyRuc,
      companyLogoUrl: mgr?.logoUrl || store.config.logoUrl,
      companyWhatsapp: order.managerWhatsapp || mgr?.whatsappNumber || store.config.whatsappNumber,
      note,
      whatsappUrl,
      trackingUrl,
    };
    order.saleTicket = ticket;
    saveStore();

    const publicOrder = sanitizeOrderForClient(order);
    broadcastEvent({ role: 'admin', managerId: order.managerId }, 'order:updated', publicOrder);
    broadcastEvent({ role: 'customer', orderId: order.id }, 'order:updated', publicOrder);

    await dispatchPushNotification({
      role: 'customer',
      topic: 'paymentAlerts',
      recipientEmail: order.customerEmail,
      recipientPhone: order.customerPhone,
      orderId: order.id,
      orderCode: order.orderCode,
      title: `Ticket emitido · ${ticketNumber}`,
      body: `Cobro confirmado por ${formatMoney(totalCents, order.currency)} (${order.orderCode}).`,
      url: `/?pedido=${order.id}&token=${order.accessToken}`,
    });

    if (body.notifyWhatsapp) {
      const cloudRes = await sendWhatsAppCloudMessage(order.customerPhone, waText);
      const logEntry: WhatsAppMessageLog = {
        id: `wa_${crypto.randomUUID()}`,
        direction: 'outbound',
        phone: order.customerPhone,
        customerName: order.customerName,
        message: `Ticket ${ticketNumber} (${order.orderCode}): ${formatMoney(totalCents, order.currency)}`,
        deliveryMode: cloudRes.sent ? 'cloud_api' : 'deep_link',
        orderId: order.id,
        managerId: order.managerId,
        timestamp: now,
      };
      store.whatsappLogs = [logEntry, ...store.whatsappLogs].slice(0, 100);
      saveStore();
      broadcastEvent({ role: 'admin', managerId: order.managerId }, 'whatsapp:message', logEntry);
    }

    res.json({ ok: true, order: publicOrder, ticket, whatsappUrl });
  });

  app.post('/api/admin/whatsapp/send-catalog', requireStaff, async (req: AuthedRequest, res: Response) => {
    const staff = req.staffUser!;
    const body = req.body as {
      customerPhone?: string;
      customerName?: string;
      productIds?: string[];
      managerId?: string;
    };
    const customerPhone = String(body.customerPhone || '').trim();
    const cleanPhone = normalizePhone(customerPhone);
    if (cleanPhone.length < 7) {
      res.status(400).json({ error: 'Ingresa un número de WhatsApp válido.' });
      return;
    }

    const selectedManager: Manager | null =
      staff.role === 'manager' || (staff.role === 'personal' && staff.manager)
        ? staff.manager
        : body.managerId
          ? store.managers.find((m) => m.id === String(body.managerId).trim() && m.active) || null
          : null;

    const selectedProducts =
      Array.isArray(body.productIds) && body.productIds.length > 0
        ? store.products.filter((p) => body.productIds!.includes(p.id) && p.active)
        : store.products.filter((p) => p.active);

    const baseUrl = getBaseUrl(req);
    const catalogParams = new URLSearchParams({ catalogo: '1', solo: '1' });
    if (selectedManager) {
      catalogParams.set('gerente', selectedManager.id);
    }
    if (Array.isArray(body.productIds) && body.productIds.length > 0) {
      catalogParams.set('productos', body.productIds.join(','));
    }
    const catalogUrl = `${baseUrl}/?${catalogParams.toString()}`;

    const messageText = buildWhatsAppCatalogText(
      store.config,
      selectedProducts,
      catalogUrl,
      selectedManager
    );
    const recipientPrefs = findPreferencesForRecipient({ phone: customerPhone });
    const catalogWaAllowed = isChannelEnabled(recipientPrefs, 'catalogPromos', 'whatsapp');
    const cloudResult = catalogWaAllowed
      ? await sendWhatsAppCloudMessage(customerPhone, messageText)
      : { sent: false, mode: 'deep_link' as const };
    if (!catalogWaAllowed) {
      appendDispatchLog({
        recipientPhone: customerPhone,
        channel: 'whatsapp',
        topic: 'catalogPromos',
        title: 'Envío de catálogo',
        body: 'Envío automático omitido según preferencias de promociones del destinatario.',
        status: 'skipped_by_preference',
      });
    }
    const whatsappUrl = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(messageText)}`;

    const logEntry: WhatsAppMessageLog = {
      id: `wa_${crypto.randomUUID()}`,
      direction: 'outbound',
      phone: customerPhone,
      customerName: body.customerName ? String(body.customerName).trim().slice(0, 80) : undefined,
      message: `Catálogo enviado${selectedManager ? ` (${selectedManager.companyName})` : ''} · ${selectedProducts.length} producto/s`,
      deliveryMode: cloudResult.sent ? 'cloud_api' : 'deep_link',
      managerId: selectedManager?.id,
      timestamp: new Date().toISOString(),
    };
    store.whatsappLogs = [logEntry, ...store.whatsappLogs].slice(0, 100);
    saveStore();
    broadcastEvent({ role: 'admin', managerId: selectedManager?.id }, 'whatsapp:message', logEntry);

    res.json({
      dispatchedViaCloudApi: cloudResult.sent,
      whatsappUrl,
      catalogUrl,
      previewText: messageText,
      senderWhatsapp: selectedManager?.whatsappNumber || store.config.whatsappNumber,
      senderCompany: selectedManager?.companyName || store.config.storeName,
      log: logEntry,
    });
  });

  app.post('/api/admin/products', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const body = req.body as Partial<Product>;
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim();
    const category = String(body.category || 'Catálogo').trim();
    const priceCents = Math.round(Number(body.priceCents));
    const stock = Math.max(0, Math.floor(Number(body.stock ?? 10)));
    const imageUrl = String(
      body.imageUrl || '/src/assets/images/product_espresso_set_1795709295047.jpg'
    ).trim();

    if (name.length < 2 || name.length > 120) {
      res.status(400).json({ error: 'Nombre de producto inválido.' });
      return;
    }
    if (!Number.isFinite(priceCents) || priceCents < 1) {
      res.status(400).json({ error: 'Precio inválido.' });
      return;
    }
    if (!isSafeProductImageUrl(imageUrl)) {
      res.status(400).json({ error: 'URL o archivo de imagen inválido.' });
      return;
    }

    const now = new Date().toISOString();
    const id =
      body.id && /^[a-zA-Z0-9_-]{2,64}$/.test(body.id)
        ? body.id
        : `prod-${crypto.randomUUID().slice(0, 8)}`;

    const product: Product = {
      id,
      name,
      description: description || 'Producto disponible en catálogo WhatsApp.',
      category,
      priceCents,
      currency: store.config.currency,
      imageUrl,
      stock,
      active: body.active !== false,
      sku: body.sku ? String(body.sku).trim().slice(0, 40) : undefined,
      createdAt: now,
      updatedAt: now,
    };

    const existingIdx = store.products.findIndex((p) => p.id === id);
    if (existingIdx >= 0) {
      product.createdAt = store.products[existingIdx].createdAt;
      store.products[existingIdx] = product;
    } else {
      store.products = [product, ...store.products];
    }
    saveStore();
    res.status(201).json({ product });
  });

  app.put('/api/admin/products/:id', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const idx = store.products.findIndex((p) => p.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Producto no encontrado.' });
      return;
    }

    const current = store.products[idx];
    const body = req.body as Partial<Product>;
    const nextImageUrl =
      body.imageUrl !== undefined ? String(body.imageUrl).trim() : current.imageUrl;
    if (!isSafeProductImageUrl(nextImageUrl)) {
      res.status(400).json({ error: 'URL o archivo de imagen inválido.' });
      return;
    }

    const updated: Product = {
      ...current,
      name: body.name !== undefined ? String(body.name).trim().slice(0, 120) : current.name,
      description:
        body.description !== undefined
          ? String(body.description).trim().slice(0, 600)
          : current.description,
      category:
        body.category !== undefined ? String(body.category).trim().slice(0, 60) : current.category,
      priceCents:
        body.priceCents !== undefined && Number.isFinite(Number(body.priceCents))
          ? Math.max(1, Math.round(Number(body.priceCents)))
          : current.priceCents,
      imageUrl: nextImageUrl,
      stock:
        body.stock !== undefined && Number.isFinite(Number(body.stock))
          ? Math.max(0, Math.floor(Number(body.stock)))
          : current.stock,
      active: body.active !== undefined ? Boolean(body.active) : current.active,
      updatedAt: new Date().toISOString(),
    };

    store.products[idx] = updated;
    saveStore();
    res.json({ product: updated });
  });

  app.delete('/api/admin/products/:id', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const removed = store.products.find((p) => p.id === req.params.id);
    const before = store.products.length;
    store.products = store.products.filter((p) => p.id !== req.params.id);
    if (store.products.length === before) {
      res.status(404).json({ error: 'Producto no encontrado.' });
      return;
    }
    saveStore();

    if (
      removed &&
      removed.imageUrl.startsWith('/uploads/') &&
      !store.products.some((p) => p.imageUrl === removed.imageUrl)
    ) {
      const filename = removed.imageUrl.slice('/uploads/'.length);
      if (UPLOADED_IMAGE_FILENAME_RE.test(filename)) {
        const targetPath = path.resolve(UPLOADS_DIR, filename);
        if (targetPath.startsWith(UPLOADS_DIR + path.sep) && fs.existsSync(targetPath)) {
          try {
            fs.unlinkSync(targetPath);
          } catch {
            // Ignore non-fatal cleanup errors
          }
        }
      }
    }

    res.json({ ok: true });
  });

  app.put('/api/admin/config', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const body = req.body as Partial<StoreConfig>;
    const allowedCurrencies: CurrencyCode[] = ['USD', 'PYG', 'MXN', 'EUR', 'COP', 'ARS'];
    const currency =
      body.currency && allowedCurrencies.includes(body.currency)
        ? body.currency
        : store.config.currency;

    let nextStoreLogoUrl = store.config.logoUrl;
    if (body.logoUrl !== undefined) {
      const trimmedLogo = String(body.logoUrl).trim();
      if (trimmedLogo && !isSafeProductImageUrl(trimmedLogo)) {
        res.status(400).json({ error: 'URL o archivo de logo inválido (usa HTTPS o sube una imagen).' });
        return;
      }
      nextStoreLogoUrl = trimmedLogo || undefined;
    }

    store.config = {
      storeName: body.storeName ? String(body.storeName).trim().slice(0, 80) : store.config.storeName,
      logoUrl: nextStoreLogoUrl,
      whatsappNumber: body.whatsappNumber
        ? String(body.whatsappNumber).trim().slice(0, 20)
        : store.config.whatsappNumber,
      currency,
      welcomeMessage: body.welcomeMessage
        ? String(body.welcomeMessage).trim().slice(0, 400)
        : store.config.welcomeMessage,
      paymentAlias:
        body.paymentAlias !== undefined
          ? String(body.paymentAlias).trim().slice(0, 120)
          : store.config.paymentAlias,
      bankName:
        body.bankName !== undefined
          ? String(body.bankName).trim().slice(0, 80)
          : store.config.bankName,
      bankAccountNumber:
        body.bankAccountNumber !== undefined
          ? String(body.bankAccountNumber).trim().slice(0, 60)
          : store.config.bankAccountNumber,
      bankAccountHolder:
        body.bankAccountHolder !== undefined
          ? String(body.bankAccountHolder).trim().slice(0, 120)
          : store.config.bankAccountHolder,
      updatedAt: new Date().toISOString(),
    };

    // Sync product currency label if currency changed
    store.products = store.products.map((p) => ({ ...p, currency }));
    saveStore();
    res.json({ config: store.config });
  });

  // --- WHATSAPP CLOUD API CREDENTIALS (SUPER ADMIN ONLY, SERVER-SIDE STORAGE) ---
  app.get('/api/admin/whatsapp-cloud', requireSuperAdmin, (_req: AuthedRequest, res: Response) => {
    res.json({ status: getSanitizedWhatsAppCloudStatus() });
  });

  app.put('/api/admin/whatsapp-cloud', requireSuperAdmin, (req: AuthedRequest, res: Response) => {
    const body = req.body as {
      accessToken?: string;
      phoneNumberId?: string;
      businessAccountId?: string;
      verifyToken?: string;
    };

    const current = getActiveWhatsAppCloudConfig();
    const rawToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
    const rawPhoneId = typeof body.phoneNumberId === 'string' ? body.phoneNumberId.trim() : '';
    const rawAccountId =
      typeof body.businessAccountId === 'string' ? body.businessAccountId.trim() : '';
    const rawVerifyToken = typeof body.verifyToken === 'string' ? body.verifyToken.trim() : '';

    if (rawToken) {
      if (rawToken.length < 10 || rawToken.length > 512 || /[\s\r\n]/.test(rawToken)) {
        res.status(400).json({
          error: 'El Token de acceso debe tener entre 10 y 512 caracteres sin espacios.',
        });
        return;
      }
    }

    const nextAccessToken = rawToken || store.whatsappCloud?.accessToken || current.accessToken;
    if (!nextAccessToken) {
      res.status(400).json({
        error: 'Ingresa el Token de acceso (Access Token) de Meta WhatsApp Cloud.',
      });
      return;
    }

    if (!META_GRAPH_ID_RE.test(rawPhoneId)) {
      res.status(400).json({
        error: 'Ingresa un ID de número de teléfono válido (solo dígitos, 5 a 40 números).',
      });
      return;
    }

    if (!META_GRAPH_ID_RE.test(rawAccountId)) {
      res.status(400).json({
        error: 'Ingresa un ID de cuenta de WhatsApp Business válido (solo dígitos, 5 a 40 números).',
      });
      return;
    }

    if (rawVerifyToken) {
      if (rawVerifyToken.length < 4 || rawVerifyToken.length > 120 || /[\s\r\n]/.test(rawVerifyToken)) {
        res.status(400).json({
          error: 'El Token de verificación de Webhook debe tener entre 4 y 120 caracteres sin espacios.',
        });
        return;
      }
    }

    const nextVerifyToken =
      rawVerifyToken || store.whatsappCloud?.verifyToken || current.verifyToken || undefined;

    store.whatsappCloud = {
      accessToken: nextAccessToken,
      phoneNumberId: rawPhoneId,
      businessAccountId: rawAccountId,
      ...(nextVerifyToken ? { verifyToken: nextVerifyToken } : {}),
      updatedAt: new Date().toISOString(),
    };
    saveStore();

    res.json({ status: getSanitizedWhatsAppCloudStatus() });
  });

  app.post(
    '/api/admin/whatsapp-cloud/test',
    requireSuperAdmin,
    async (req: AuthedRequest, res: Response) => {
      const body = (req.body || {}) as {
        accessToken?: string;
        phoneNumberId?: string;
        businessAccountId?: string;
      };
      const current = getActiveWhatsAppCloudConfig();
      const token =
        (typeof body.accessToken === 'string' && body.accessToken.trim()) || current.accessToken;
      const phoneId =
        (typeof body.phoneNumberId === 'string' && body.phoneNumberId.trim()) ||
        current.phoneNumberId;
      const accountId =
        (typeof body.businessAccountId === 'string' && body.businessAccountId.trim()) ||
        current.businessAccountId;

      if (!token || token.length < 10 || token.length > 512 || /[\s\r\n]/.test(token)) {
        res.status(400).json({ error: 'Token de acceso faltante o con formato inválido.' });
        return;
      }
      if (!META_GRAPH_ID_RE.test(phoneId)) {
        res.status(400).json({ error: 'ID de número de teléfono inválido (solo dígitos).' });
        return;
      }
      if (accountId && !META_GRAPH_ID_RE.test(accountId)) {
        res.status(400).json({ error: 'ID de cuenta de WhatsApp Business inválido (solo dígitos).' });
        return;
      }

      try {
        const phoneRes = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}?fields=verified_name,display_phone_number,quality_rating`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(10000),
          }
        );

        const phoneData = (await phoneRes.json().catch(() => ({}))) as {
          verified_name?: string;
          display_phone_number?: string;
          quality_rating?: string;
          error?: { message?: string };
        };

        if (!phoneRes.ok) {
          res.status(400).json({
            error:
              phoneData.error?.message ||
              'Meta rechazó el Token o el ID de número de teléfono.',
          });
          return;
        }

        let accountName: string | undefined;
        if (accountId) {
          const accRes = await fetch(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(accountId)}?fields=id,name`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(10000),
            }
          );
          const accData = (await accRes.json().catch(() => ({}))) as {
            name?: string;
            error?: { message?: string };
          };
          if (!accRes.ok) {
            res.status(400).json({
              error:
                accData.error?.message ||
                'El ID de número es válido, pero Meta rechazó el ID de cuenta (WABA ID).',
            });
            return;
          }
          accountName = accData.name;
        }

        res.json({
          ok: true,
          verifiedName: phoneData.verified_name || null,
          displayPhoneNumber: phoneData.display_phone_number || null,
          qualityRating: phoneData.quality_rating || null,
          accountName: accountName || null,
        });
      } catch {
        res.status(502).json({
          error: 'No se pudo conectar con graph.facebook.com para verificar las credenciales.',
        });
      }
    }
  );

  app.delete('/api/admin/whatsapp-cloud', requireSuperAdmin, (_req: AuthedRequest, res: Response) => {
    delete store.whatsappCloud;
    saveStore();
    res.json({ status: getSanitizedWhatsAppCloudStatus() });
  });

  // --- USER PROFILE & NOTIFICATION PREFERENCES ENDPOINTS ---

  app.get('/api/profile/preferences', requireVerifiedUser, (req: AuthedRequest, res: Response) => {
    const user = req.verifiedUser!;
    const existing = store.userPreferences[user.uid];
    const preferences = existing || getDefaultPreferences(user.uid, user.email, user.displayName);

    if (!existing) {
      store.userPreferences[user.uid] = preferences;
      saveStore();
    }

    const emailLower = user.email.toLowerCase();
    const phoneDigits = preferences.whatsappNumber ? normalizePhone(preferences.whatsappNumber) : '';
    const logs = store.notificationLogs
      .filter(
        (l) =>
          (l.recipientEmail && l.recipientEmail.toLowerCase() === emailLower) ||
          (phoneDigits.length >= 7 &&
            l.recipientPhone &&
            normalizePhone(l.recipientPhone) === phoneDigits)
      )
      .slice(0, 25);

    const isSuperAdmin = emailLower === ADMIN_BOOTSTRAP_EMAIL.toLowerCase();
    const matchedManager = store.managers.find(
      (m) => m.active && m.ownerEmail && m.ownerEmail.toLowerCase() === emailLower
    );
    const roleLabel = isSuperAdmin
      ? 'Administrador General'
      : matchedManager
        ? `Gerente · ${matchedManager.companyName}`
        : 'Cliente verificado';

    res.json({ preferences, logs, roleLabel });
  });

  app.put('/api/profile/preferences', requireVerifiedUser, (req: AuthedRequest, res: Response) => {
    const user = req.verifiedUser!;
    const body = req.body as Partial<UserNotificationPreferences>;

    const displayName =
      body.displayName !== undefined ? String(body.displayName).trim().slice(0, 120) : '';
    const whatsappNumber =
      body.whatsappNumber !== undefined ? String(body.whatsappNumber).trim().slice(0, 24) : '';

    if (whatsappNumber && !/^[0-9+\-\s()]{7,24}$/.test(whatsappNumber)) {
      res.status(400).json({ error: 'Ingresa un número de WhatsApp válido (mínimo 7 dígitos).' });
      return;
    }

    const rawChannels = body.channels;
    if (!rawChannels || typeof rawChannels !== 'object') {
      res.status(400).json({ error: 'Debes enviar el mapa completo de canales de notificación.' });
      return;
    }

    const nextChannels = buildDefaultChannels();
    for (const topic of NOTIFICATION_TOPICS) {
      const entry = rawChannels[topic];
      if (
        !entry ||
        typeof entry.whatsapp !== 'boolean' ||
        typeof entry.browser !== 'boolean' ||
        typeof entry.email !== 'boolean'
      ) {
        res.status(400).json({ error: `Configuración inválida para la categoría ${topic}.` });
        return;
      }
      nextChannels[topic] = {
        whatsapp: entry.whatsapp,
        browser: entry.browser,
        email: entry.email,
      };
    }

    const updated: UserNotificationPreferences = {
      uid: user.uid,
      email: user.email,
      displayName,
      whatsappNumber,
      channels: nextChannels,
      updatedAt: new Date().toISOString(),
    };

    store.userPreferences[user.uid] = updated;
    saveStore();
    res.json({ preferences: updated });
  });

  app.post(
    '/api/profile/preferences/test',
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      const user = req.verifiedUser!;
      const body = req.body as { topic?: NotificationTopic };
      const topic: NotificationTopic =
        body.topic && NOTIFICATION_TOPICS.includes(body.topic) ? body.topic : 'statusUpdates';

      const prefs =
        store.userPreferences[user.uid] ||
        getDefaultPreferences(user.uid, user.email, user.displayName);

      const topicLabels: Record<NotificationTopic, string> = {
        newOrders: 'Nuevos pedidos',
        statusUpdates: 'Actualizaciones de estado',
        paymentAlerts: 'Confirmaciones de pago',
        catalogPromos: 'Catálogo y novedades',
      };

      const title = `Prueba · ${topicLabels[topic]}`;
      const bodyText = `Alerta de verificación para ${prefs.displayName || user.email} en ${store.config.storeName}.`;

      const results: Record<NotificationChannel, 'sent' | 'logged' | 'skipped_by_preference'> = {
        whatsapp: 'skipped_by_preference',
        browser: 'skipped_by_preference',
        email: 'skipped_by_preference',
      };

      // 1. Browser channel
      if (isChannelEnabled(prefs, topic, 'browser')) {
        const testNotif: RealtimeNotification = {
          id: `notif_${crypto.randomUUID()}`,
          title,
          body: bodyText,
          role: 'customer',
          timestamp: new Date().toISOString(),
          read: false,
        };
        broadcastToUserUid(user.uid, 'notification:push', testNotif);
        appendDispatchLog({
          recipientEmail: user.email,
          channel: 'browser',
          topic,
          title,
          body: bodyText,
          status: 'sent',
        });
        results.browser = 'sent';
      } else {
        appendDispatchLog({
          recipientEmail: user.email,
          channel: 'browser',
          topic,
          title,
          body: 'Canal navegador desactivado por el usuario.',
          status: 'skipped_by_preference',
        });
      }

      // 2. WhatsApp channel
      if (isChannelEnabled(prefs, topic, 'whatsapp')) {
        if (prefs.whatsappNumber && normalizePhone(prefs.whatsappNumber).length >= 7) {
          const waRes = await sendWhatsAppCloudMessage(
            prefs.whatsappNumber,
            `*${store.config.storeName}* — ${title}\n${bodyText}`
          );
          const status = waRes.sent ? 'sent' : 'logged';
          appendDispatchLog({
            recipientEmail: user.email,
            recipientPhone: prefs.whatsappNumber,
            channel: 'whatsapp',
            topic,
            title,
            body: waRes.sent
              ? `Enviado vía WhatsApp Cloud API a ${prefs.whatsappNumber}`
              : `WhatsApp habilitado para ${prefs.whatsappNumber} (modo enlace directo)`,
            status,
          });
          results.whatsapp = status;
        } else {
          appendDispatchLog({
            recipientEmail: user.email,
            channel: 'whatsapp',
            topic,
            title,
            body: 'WhatsApp activo, falta registrar número en el perfil.',
            status: 'logged',
          });
          results.whatsapp = 'logged';
        }
      } else {
        appendDispatchLog({
          recipientEmail: user.email,
          recipientPhone: prefs.whatsappNumber || undefined,
          channel: 'whatsapp',
          topic,
          title,
          body: 'Canal WhatsApp desactivado por el usuario.',
          status: 'skipped_by_preference',
        });
      }

      // 3. Email channel
      if (isChannelEnabled(prefs, topic, 'email')) {
        appendDispatchLog({
          recipientEmail: user.email,
          channel: 'email',
          topic,
          title,
          body: `Notificación por correo preparada para ${user.email}: ${bodyText}`,
          status: 'logged',
        });
        results.email = 'logged';
      } else {
        appendDispatchLog({
          recipientEmail: user.email,
          channel: 'email',
          topic,
          title,
          body: 'Canal Email desactivado por el usuario.',
          status: 'skipped_by_preference',
        });
      }

      const emailLower = user.email.toLowerCase();
      const phoneDigits = prefs.whatsappNumber ? normalizePhone(prefs.whatsappNumber) : '';
      const logs = store.notificationLogs
        .filter(
          (l) =>
            (l.recipientEmail && l.recipientEmail.toLowerCase() === emailLower) ||
            (phoneDigits.length >= 7 &&
              l.recipientPhone &&
              normalizePhone(l.recipientPhone) === phoneDigits)
        )
        .slice(0, 25);

      res.json({ results, logs });
    }
  );

  // Attach Vite in development, static dist when built, or clean API JSON root when deployed backend-only
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const indexHtmlPath = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtmlPath)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(indexHtmlPath);
      });
    } else {
      app.get('/', (_req: Request, res: Response) => {
        res.json({
          ok: true,
          service: 'Venta Libre API',
          health: '/api/health',
        });
      });
    }
  }

  const server = http.createServer(app);

  // Real-time WebSocket server attached on /ws
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    const clientMeta: SocketClientMeta = { ws, role: 'public' };
    wsClients.add(clientMeta);

    ws.on('message', async (rawData) => {
      try {
        const msg = JSON.parse(rawData.toString()) as {
          type?: string;
          role?: 'admin' | 'customer';
          token?: string;
          orderId?: string;
          accessToken?: string;
        };

        if (msg.type === 'subscribe') {
          if (msg.token) {
            const verifiedUser = await verifyAnyUserBearer(`Bearer ${msg.token}`);
            if (verifiedUser) {
              clientMeta.uid = verifiedUser.uid;
              clientMeta.email = verifiedUser.email;
            }
          }

          if (msg.role === 'admin' && msg.token) {
            const staff = await verifyStaffBearer(`Bearer ${msg.token}`);
            if (staff && staff.role !== 'unauthorized' && staff.role !== 'cliente') {
              clientMeta.role = 'admin';
              clientMeta.staffRole = staff.role;
              clientMeta.uid = staff.uid;
              clientMeta.email = staff.email;
              clientMeta.managerId = staff.manager?.id;
              clientMeta.orderId = undefined;
              ws.send(
                JSON.stringify({
                  event: 'subscribed',
                  payload: { role: 'admin', staffRole: staff.role },
                })
              );
            }
          } else if (msg.role === 'customer' && msg.orderId && msg.accessToken) {
            const order = store.orders.find((o) => o.id === msg.orderId);
            if (order && safeTokenEquals(order.accessToken, msg.accessToken)) {
              clientMeta.role = 'customer';
              clientMeta.orderId = order.id;
              ws.send(
                JSON.stringify({
                  event: 'subscribed',
                  payload: { role: 'customer', orderId: order.id },
                })
              );
            }
          }
        }
      } catch {
        // Ignore malformed WS payloads
      }
    });

    ws.on('close', () => {
      wsClients.delete(clientMeta);
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
