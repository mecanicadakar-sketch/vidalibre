import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  deleteDoc,
  doc,
} from 'firebase/firestore';
import {
  Bell,
  BellOff,
  BellRing,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Landmark,
  LogOut,
  MessageCircle,
  PackagePlus,
  Receipt,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  AdminRoleInfo,
  ClientPortalOrderSummary,
  CurrencyCode,
  CustomerProfile,
  IntegrationsStatus,
  IpSecurityRecord,
  Manager,
  Order,
  OrderItem,
  OrderStatus,
  PaymentMethod,
  Product,
  RealtimeNotification,
  SaleTicket,
  SessionPersistenceMode,
  StoreConfig,
  UsuarioSistemaRecord,
  WhatsAppCloudCredentialsStatus,
  WhatsAppMessageLog,
} from '../types.ts';
import { apiFetch, apiUrl, getApiBaseUrl, resolveAssetUrl } from '../lib/api.ts';
import {
  auth,
  db,
  formatFirebaseGoogleAuthError,
  googleProvider,
} from '../lib/firebase.ts';
import {
  formatDateTime,
  formatMoney,
  ORDER_STATUS_META,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
} from '../lib/format.ts';
import {
  disablePushNotifications,
  enablePushNotifications,
  getPushSubscriptionStatus,
  sendAdminTestPush,
  syncExistingAdminPushSubscription,
  type PushSystemStatus,
} from '../lib/realtime.ts';
import {
  backfillBranchInboxOrdersForManager,
  backfillClientCodeProfilesInFirestore,
  checkManagerAccessInFirestore,
  checkoutOrderInCajaFirestore,
  deleteManagerFromFirestore,
  deleteProductFromFirestore,
  deleteUsuarioAndLicencia,
  loadAdminDashboardFromFirestore,
  loadBranchClientCodeOrdersFromFirestore,
  loadClientPortalOrdersFromFirestore,
  loadIpSecurityRecordsFromFirestore,
  loadUsuariosFromFirestore,
  pickPreferredPortalSummary,
  resolveFirestoreRoleForUser,
  subscribeToFirestoreOrders,
  syncAllCatalogCollectionsToFirestore,
  syncClientPortalSnapshotsForClients,
  syncManagerSelfProfileToFirestore,
  syncManagerToFirestoreDoc,
  syncOrderToFirestore,
  syncPinAccessRecord,
  syncProductToFirestore,
  syncStoreConfigToFirestore,
  syncUsuarioAndLicencia,
  unlockIpSecurityRecordInFirestore,
  updateOrderStatusInFirestore,
  type FirestoreSyncCounts,
  type ManagerAccessStatus,
  type ManagerLookupResult,
} from '../lib/firestoreSync.ts';
import { getLocalOrdersMatching } from '../lib/localCustomerStore.ts';
import {
  compressImageFileToDataUrl,
  isValidSafeImageUrl,
  prepareProductImageBlob,
  sanitizeSafeImageUrl,
} from '../lib/imageUtils.ts';
import {
  buildSaleTicketFromOrder,
  buildTicketWhatsappUrl,
  generateTicketNumber,
} from '../lib/saleTicket.ts';
import { LoginForm } from './LoginForm.tsx';
import { PosCashierTicketView } from './PosCashierTicketView.tsx';

interface AdminDashboardViewProps {
  user: User | null;
  authReady: boolean;
  backendAvailable?: boolean | null;
  managerToken?: string | null;
  onManagerTokenChange?: (token: string | null, modeOverride?: SessionPersistenceMode) => void;
  sessionPersistence?: SessionPersistenceMode;
  products: Product[];
  config: StoreConfig;
  managers: Manager[];
  integrations: IntegrationsStatus;
  liveOrders: Order[];
  liveLogs: WhatsAppMessageLog[];
  liveNotifications: RealtimeNotification[];
  onRefreshPublicCatalog: () => void;
  onSelectManagerPreview: (managerId: string | null) => void;
  onActiveStaffManagerChange?: (manager: Manager | null) => void;
  onOpenProfilePreferences?: () => void;
  onSyncDashboardData: (data: {
    orders: Order[];
    products: Product[];
    config: StoreConfig;
    managers?: Manager[];
    whatsappLogs: WhatsAppMessageLog[];
    notifications: RealtimeNotification[];
  }) => void;
  onMergeRealtimeOrders?: (orders: Order[], addedOrders: Order[]) => void;
  onNotifyToast?: (title: string, body: string) => void;
  onResetAdminSession?: () => void;
  onMarkNotificationsRead?: () => void;
}

const ADMIN_EMAIL = 'mecanicadakar@gmail.com';
const IMAGE_PRESETS = [
  {
    label: 'Set Espresso Cerámica',
    url: '/src/assets/images/product_espresso_set_1795709295047.jpg',
  },
  {
    label: 'Bolso Tote Piel Coñac',
    url: '/src/assets/images/product_leather_tote_1795709295600.jpg',
  },
  {
    label: 'Altavoz Acústico',
    url: '/src/assets/images/product_acoustic_speaker_1795709296335.jpg',
  },
  {
    label: 'Sérum Botánico Ámbar',
    url: '/src/assets/images/product_botanical_serum_1795709296491.jpg',
  },
  {
    label: 'Manta Lino Belga',
    url: '/src/assets/images/product_linen_throw_1795709297255.jpg',
  },
];

type AdminTab = 'orders' | 'cashier' | 'whatsapp' | 'managers' | 'catalog' | 'settings';

interface CatalogCustomerSummary {
  key: string;
  clientCode?: string;
  customerName: string;
  customerPhone: string;
  ruc: string;
  customerEmail?: string;
  shippingAddress?: string;
  orderCount: number;
  lastOrderCode: string;
  lastOrderAt: string;
  totalSpentCents: number;
  currency: CurrencyCode;
}

export function AdminDashboardView({
  user,
  authReady,
  backendAvailable = null,
  managerToken,
  onManagerTokenChange,
  sessionPersistence = 'session',
  products,
  config,
  managers,
  integrations,
  liveOrders,
  liveLogs,
  liveNotifications,
  onRefreshPublicCatalog,
  onSelectManagerPreview,
  onActiveStaffManagerChange,
  onOpenProfilePreferences,
  onSyncDashboardData,
  onMergeRealtimeOrders,
  onNotifyToast,
  onResetAdminSession,
  onMarkNotificationsRead,
}: AdminDashboardViewProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>('orders');
  const [roleInfo, setRoleInfo] = useState<AdminRoleInfo | null>(null);
  const [checkingRole, setCheckingRole] = useState(false);
  const [roleDeniedEmail, setRoleDeniedEmail] = useState<string | null>(null);
  const [roleDeniedReason, setRoleDeniedReason] = useState<ManagerLookupResult['status'] | null>(
    null
  );
  const [roleDeniedDetail, setRoleDeniedDetail] = useState<string | null>(null);
  const [roleRetryTick, setRoleRetryTick] = useState(0);
  const [managerAccessMap, setManagerAccessMap] = useState<Record<string, ManagerAccessStatus>>(
    {}
  );
  const [syncingManagerAccessId, setSyncingManagerAccessId] = useState<string | null>(null);
  const [customers, setCustomers] = useState<CustomerProfile[]>([]);
  const [firestoreSyncCounts, setFirestoreSyncCounts] = useState<FirestoreSyncCounts | null>(null);
  const [syncingFirestore, setSyncingFirestore] = useState(false);
  const [apiUnavailable, setApiUnavailable] = useState(backendAvailable === false);
  const autoSyncedRef = useRef(false);

  useEffect(() => {
    if (backendAvailable === false) {
      setApiUnavailable(true);
    } else if (backendAvailable === true) {
      setApiUnavailable(false);
    }
  }, [backendAvailable]);

  const [statusFilter, setStatusFilter] = useState<'all' | 'new' | OrderStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [cajaOrder, setCajaOrder] = useState<Order | null>(null);
  const [cajaLoadTick, setCajaLoadTick] = useState(0);
  const ordersListRef = useRef<HTMLDivElement>(null);
  const orderInspectorRef = useRef<HTMLDivElement>(null);
  const [statusNote, setStatusNote] = useState('');
  const [updatingOrder, setUpdatingOrder] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushSystemStatus | null>(null);
  const [pushModalOpen, setPushModalOpen] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<{
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
  } | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);
  const [notificationsPanelOpen, setNotificationsPanelOpen] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // WhatsApp Catalog Sender state
  const [waCustomerName, setWaCustomerName] = useState('');
  const [waCustomerPhone, setWaCustomerPhone] = useState('');
  const [waManagerId, setWaManagerId] = useState<string>('');
  const [waSelectedProductIds, setWaSelectedProductIds] = useState<string[]>([]);
  const [waSendResult, setWaSendResult] = useState<{
    whatsappUrl: string;
    catalogUrl: string;
    dispatchedViaCloudApi: boolean;
    senderCompany?: string;
    senderWhatsapp?: string;
  } | null>(null);
  const [shareCatalogModalOpen, setShareCatalogModalOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // IP Security & Clients Management state (Super Admin + Gerente)
  const [ipRecords, setIpRecords] = useState<IpSecurityRecord[]>([]);
  const [unlockingIpId, setUnlockingIpId] = useState<string | null>(null);
  const [staffUsuarios, setStaffUsuarios] = useState<UsuarioSistemaRecord[]>([]);
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const [staffNameInput, setStaffNameInput] = useState('');
  const [clientPhoneInput, setClientPhoneInput] = useState('');
  const [clientRucInput, setClientRucInput] = useState('');
  const [clientCodeInput, setClientCodeInput] = useState('');
  const [staffEmailInput, setStaffEmailInput] = useState('');
  const [staffUserInput, setStaffUserInput] = useState('');
  const [staffPinInput, setStaffPinInput] = useState('');
  const [clientManagerIdInput, setClientManagerIdInput] = useState('');
  const [showClientFormPin, setShowClientFormPin] = useState(false);
  const [revealedClientPins, setRevealedClientPins] = useState<Record<string, boolean>>({});
  const [lastSavedClientShare, setLastSavedClientShare] = useState<UsuarioSistemaRecord | null>(
    null
  );
  const [savingStaffUser, setSavingStaffUser] = useState(false);
  const [clientFormFeedback, setClientFormFeedback] = useState<{
    type: 'error' | 'success';
    text: string;
    needsGoogleAuth?: boolean;
  } | null>(null);
  const [connectingGoogleForClient, setConnectingGoogleForClient] = useState(false);

  // Client Portal State (when logged in via CLIENTES tab)
  const [clientPortalOrders, setClientPortalOrders] = useState<ClientPortalOrderSummary[]>([]);
  const [loadingClientOrders, setLoadingClientOrders] = useState(false);
  const [clientOrderSearch, setClientOrderSearch] = useState('');
  const [clientOrderStatusFilter, setClientOrderStatusFilter] = useState<'all' | OrderStatus>('all');

  // Manager Form state (Super Admin CRUD + Manager Self-Service)
  const [editingManagerId, setEditingManagerId] = useState<string | null>(null);
  const [mgrName, setMgrName] = useState('');
  const [mgrUsername, setMgrUsername] = useState('');
  const [mgrPassword, setMgrPassword] = useState('');
  const [mgrHasPassword, setMgrHasPassword] = useState(false);
  const [showMgrFormPass, setShowMgrFormPass] = useState(false);
  const [mgrEmail, setMgrEmail] = useState('');
  const [mgrCompany, setMgrCompany] = useState('');
  const [mgrRuc, setMgrRuc] = useState('');
  const [mgrLogoUrl, setMgrLogoUrl] = useState('');
  const [uploadingMgrLogo, setUploadingMgrLogo] = useState(false);
  const [mgrLogoError, setMgrLogoError] = useState<string | null>(null);
  const mgrLogoFileInputRef = useRef<HTMLInputElement>(null);
  const [mgrPhone, setMgrPhone] = useState('');
  const [mgrAlias, setMgrAlias] = useState('');
  const [mgrBankName, setMgrBankName] = useState('');
  const [mgrBankAccount, setMgrBankAccount] = useState('');
  const [mgrBankHolder, setMgrBankHolder] = useState('');
  const [mgrActive, setMgrActive] = useState(true);
  const [savingManager, setSavingManager] = useState(false);
  const [showManagerChangePin, setShowManagerChangePin] = useState(false);
  const [managerProfileFeedback, setManagerProfileFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [managerStaffTabRole, setManagerStaffTabRole] = useState<'cliente' | 'personal'>('cliente');
  const [revealedManagerPins, setRevealedManagerPins] = useState<Record<string, boolean>>({});
  const clientFormRef = useRef<HTMLFormElement>(null);

  // New Product Form state
  const [newProdName, setNewProdName] = useState('');
  const [newProdCategory, setNewProdCategory] = useState('Mesa y Café');
  const [newProdPrice, setNewProdPrice] = useState('');
  const [newProdStock, setNewProdStock] = useState('15');
  const [newProdDesc, setNewProdDesc] = useState('');
  const [newProdImg, setNewProdImg] = useState(IMAGE_PRESETS[0].url);
  const [uploadingProdImg, setUploadingProdImg] = useState(false);
  const [prodImgError, setProdImgError] = useState<string | null>(null);
  const prodImgFileInputRef = useRef<HTMLInputElement>(null);
  const [savingProduct, setSavingProduct] = useState(false);

  // Store Config Form state (Super Admin)
  const [cfgName, setCfgName] = useState(config.storeName);
  const [cfgLogoUrl, setCfgLogoUrl] = useState(config.logoUrl || '');
  const [uploadingCfgLogo, setUploadingCfgLogo] = useState(false);
  const [cfgLogoError, setCfgLogoError] = useState<string | null>(null);
  const cfgLogoFileInputRef = useRef<HTMLInputElement>(null);
  const [cfgPhone, setCfgPhone] = useState(config.whatsappNumber);
  const [cfgCurrency, setCfgCurrency] = useState<CurrencyCode>(config.currency);
  const [cfgWelcome, setCfgWelcome] = useState(config.welcomeMessage);
  const [cfgAlias, setCfgAlias] = useState(config.paymentAlias || '');
  const [cfgBankName, setCfgBankName] = useState(config.bankName || '');
  const [cfgBankAccount, setCfgBankAccount] = useState(config.bankAccountNumber || '');
  const [cfgBankHolder, setCfgBankHolder] = useState(config.bankAccountHolder || '');
  const [savingConfig, setSavingConfig] = useState(false);

  // WhatsApp Cloud API Credentials state (Super Admin only, stored server-side)
  const [waCloudStatus, setWaCloudStatus] = useState<WhatsAppCloudCredentialsStatus | null>(null);
  const [waCloudToken, setWaCloudToken] = useState('');
  const [showWaCloudToken, setShowWaCloudToken] = useState(false);
  const [waCloudPhoneId, setWaCloudPhoneId] = useState('');
  const [waCloudAccountId, setWaCloudAccountId] = useState('');
  const [waCloudVerifyToken, setWaCloudVerifyToken] = useState('');
  const [showWaCloudVerifyToken, setShowWaCloudVerifyToken] = useState(false);
  const [savingWaCloud, setSavingWaCloud] = useState(false);
  const [testingWaCloud, setTestingWaCloud] = useState(false);
  const [deletingWaCloud, setDeletingWaCloud] = useState(false);
  const [waCloudFeedback, setWaCloudFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    setCfgName(config.storeName);
    setCfgLogoUrl(config.logoUrl || '');
    setCfgPhone(config.whatsappNumber);
    setCfgCurrency(config.currency);
    setCfgWelcome(config.welcomeMessage);
    setCfgAlias(config.paymentAlias || '');
    setCfgBankName(config.bankName || '');
    setCfgBankAccount(config.bankAccountNumber || '');
    setCfgBankHolder(config.bankAccountHolder || '');
  }, [config]);

  const populateManagerForm = useCallback((mgr: Manager | null) => {
    setShowManagerChangePin(false);
    setManagerProfileFeedback(null);
    if (!mgr) {
      setEditingManagerId(null);
      setMgrName('');
      setMgrUsername('');
      setMgrPassword('');
      setMgrHasPassword(false);
      setShowMgrFormPass(false);
      setMgrEmail('');
      setMgrCompany('');
      setMgrRuc('');
      setMgrLogoUrl('');
      setMgrLogoError(null);
      if (mgrLogoFileInputRef.current) mgrLogoFileInputRef.current.value = '';
      setMgrPhone('');
      setMgrAlias('');
      setMgrBankName('');
      setMgrBankAccount('');
      setMgrBankHolder('');
      setMgrActive(true);
      return;
    }
    setEditingManagerId(mgr.id);
    setMgrName(mgr.managerName);
    setMgrUsername(mgr.username || '');
    setMgrPassword('');
    setMgrHasPassword(Boolean(mgr.hasPassword));
    setShowMgrFormPass(false);
    setMgrEmail(mgr.ownerEmail || '');
    setMgrCompany(mgr.companyName);
    setMgrRuc(mgr.companyRuc || '');
    setMgrLogoUrl(mgr.logoUrl || '');
    setMgrLogoError(null);
    if (mgrLogoFileInputRef.current) mgrLogoFileInputRef.current.value = '';
    setMgrPhone(mgr.whatsappNumber);
    setMgrAlias(mgr.paymentAlias || '');
    setMgrBankName(mgr.bankName || '');
    setMgrBankAccount(mgr.bankAccountNumber || '');
    setMgrBankHolder(mgr.bankAccountHolder || '');
    setMgrActive(mgr.active);
  }, []);

  const configRef = useRef(config);
  configRef.current = config;
  const productsRef = useRef(products);
  productsRef.current = products;
  const roleInfoRef = useRef(roleInfo);
  roleInfoRef.current = roleInfo;

  const getAuthBearerToken = useCallback(async (): Promise<string | null> => {
    if (managerToken) return managerToken;
    if (user) return user.getIdToken();
    return null;
  }, [managerToken, user]);

  const loadClientsDirectory = useCallback(
    async (currentRole: AdminRoleInfo, overrideUser?: User | null, overrideToken?: string) => {
      if (currentRole.role === 'cliente' || currentRole.role === 'personal') {
        setStaffUsuarios([]);
        return;
      }
      const isAdminRole = currentRole.role === 'super_admin';
      const byId = new Map<string, UsuarioSistemaRecord>();

      try {
        const token =
          overrideToken ||
          (overrideUser ? await overrideUser.getIdToken() : await getAuthBearerToken());
        if (token) {
          const res = await apiFetch('/api/clients', {
            headers: { Authorization: `Bearer ${token}` },
          });
          const ct = res.headers.get('content-type') || '';
          if (res.ok && ct.includes('application/json')) {
            const payload = (await res.json()) as {
              clients?: UsuarioSistemaRecord[];
              requiresClientSdk?: boolean;
            };
            if (Array.isArray(payload.clients)) {
              for (const row of payload.clients) {
                if (!row?.id) continue;
                byId.set(row.id, row);
              }
            }
          }
        }
      } catch {
        // Fallback to Firestore client SDK below
      }

      const activeFbUser =
        overrideUser ||
        (user && auth.currentUser?.emailVerified
          ? user
          : auth.currentUser?.emailVerified
            ? auth.currentUser
            : null);

      if (activeFbUser && activeFbUser.emailVerified) {
        const fsRows = await loadUsuariosFromFirestore({
          isSuperAdmin: isAdminRole,
          managerUid: activeFbUser.uid,
          managerOwnerEmail: activeFbUser.email || undefined,
        }).catch(() => [] as UsuarioSistemaRecord[]);
        for (const row of fsRows) {
          if (!row?.id) continue;
          if (
            !isAdminRole &&
            currentRole.manager?.id &&
            row.managerId &&
            row.managerId !== currentRole.manager.id
          ) {
            continue;
          }
          byId.set(row.id, row);
        }
      }

      if (byId.size > 0) {
        const sortedClients = Array.from(byId.values()).sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt)
        );
        setStaffUsuarios(sortedClients);
        if (activeFbUser && activeFbUser.emailVerified) {
          void backfillClientCodeProfilesInFirestore(sortedClients);
        }
        const clientCodes = sortedClients
          .filter((u) => u.role === 'cliente' && Boolean(u.clientCode))
          .map((u) => String(u.clientCode));
        if (clientCodes.length > 0) {
          void loadBranchClientCodeOrdersFromFirestore({
            clientCodes,
            managerId: currentRole.manager?.id || null,
            managerName: currentRole.manager?.managerName,
            managerCompany: currentRole.manager?.companyName,
            managerWhatsapp: currentRole.manager?.whatsappNumber,
            isSuperAdmin: isAdminRole,
            products: productsRef.current,
            fallbackCurrency: configRef.current.currency,
          })
            .then((recoveredOrders) => {
              if (recoveredOrders.length > 0) {
                onMergeRealtimeOrdersRef.current?.(recoveredOrders, []);
              }
            })
            .catch(() => {});
        }
      } else if (activeFbUser || !apiUnavailable) {
        setStaffUsuarios([]);
      }
    },
    [getAuthBearerToken, user, apiUnavailable]
  );

  const loadClientPortalOrders = useCallback(
    async (currentRole: AdminRoleInfo) => {
      setLoadingClientOrders(true);
      try {
        const merged = new Map<string, ClientPortalOrderSummary>();
        const upsertSummary = (item: ClientPortalOrderSummary) => {
          if (!item?.id) return;
          merged.set(item.id, pickPreferredPortalSummary(merged.get(item.id), item));
        };

        const token = await getAuthBearerToken();
        if (token) {
          try {
            const res = await apiFetch('/api/clients?action=my-orders', {
              headers: { Authorization: `Bearer ${token}` },
            });
            const ct = res.headers.get('content-type') || '';
            if (res.ok && ct.includes('application/json')) {
              const payload = (await res.json()) as { orders?: ClientPortalOrderSummary[] };
              if (Array.isArray(payload.orders)) {
                for (const item of payload.orders) {
                  if (item?.id) upsertSummary(item);
                }
              }
            }
          } catch {
            // Non-fatal
          }
        }

        const cleanCode = currentRole.clientCode ? currentRole.clientCode.trim().toUpperCase() : '';
        if (cleanCode) {
          try {
            const codeRes = await apiFetch(
              `/api/clients?action=lookup-orders&code=${encodeURIComponent(cleanCode)}`
            );
            const codeCt = codeRes.headers.get('content-type') || '';
            if (codeRes.ok && codeCt.includes('application/json')) {
              const codeData = (await codeRes.json()) as { orders?: ClientPortalOrderSummary[] };
              for (const item of codeData.orders || []) {
                if (item?.id) upsertSummary(item);
              }
            } else {
              const expressRes = await apiFetch(`/api/customers/${encodeURIComponent(cleanCode)}`);
              const expressCt = expressRes.headers.get('content-type') || '';
              if (expressRes.ok && expressCt.includes('application/json')) {
                const expressData = (await expressRes.json()) as { orders?: Order[] };
                for (const ord of expressData.orders || []) {
                  if (!ord?.id) continue;
                  upsertSummary({
                    id: ord.id,
                    orderCode: ord.orderCode,
                    clientCode: ord.clientCode,
                    customerName: ord.customerName,
                    totalCents: ord.totalCents,
                    discountCents: ord.discountCents,
                    cashReceivedCents: ord.cashReceivedCents,
                    changeCents: ord.changeCents,
                    currency: ord.currency,
                    status: ord.status,
                    paymentStatus: ord.paymentStatus,
                    paymentMethod: ord.paymentMethod,
                    ticketNumber: ord.ticketNumber,
                    itemsSummary: ord.items.map((i) => `${i.quantity}× ${i.name}`).join(', '),
                    items: ord.items,
                    managerId: ord.managerId,
                    managerCompany: ord.managerCompany,
                    managerWhatsapp: ord.managerWhatsapp,
                    trackingToken: `tok_${ord.id}`,
                    createdAt: ord.createdAt,
                    updatedAt: ord.updatedAt,
                  });
                }
              }
            }
          } catch {
            // Non-fatal
          }
        }

        const fsOrders = await loadClientPortalOrdersFromFirestore({
          credHash: currentRole.credHash,
          clientCode: cleanCode || undefined,
          email: user?.email || currentRole.email,
          userUid: user?.uid,
          products: productsRef.current,
          fallbackCurrency: configRef.current.currency,
        }).catch(() => [] as ClientPortalOrderSummary[]);
        for (const item of fsOrders) {
          if (item?.id) {
            upsertSummary(item);
          }
        }

        const localMatches = getLocalOrdersMatching({
          clientCode: cleanCode || undefined,
          customerPhone: currentRole.customerPhone,
          ruc: currentRole.ruc,
          customerEmail: user?.email || currentRole.email,
        });
        for (const ord of localMatches) {
          upsertSummary({
            id: ord.id,
            orderCode: ord.orderCode,
            clientCode: ord.clientCode,
            customerName: ord.customerName,
            totalCents: ord.totalCents,
            discountCents: ord.discountCents,
            cashReceivedCents: ord.cashReceivedCents,
            changeCents: ord.changeCents,
            currency: ord.currency,
            status: ord.status,
            paymentStatus: ord.paymentStatus,
            paymentMethod: ord.paymentMethod,
            ticketNumber: ord.ticketNumber,
            itemsSummary: ord.items.map((i) => `${i.quantity}× ${i.name}`).join(', '),
            items: ord.items,
            managerId: ord.managerId,
            managerCompany: ord.managerCompany,
            managerWhatsapp: ord.managerWhatsapp,
            trackingToken: ord.trackingToken || `tok_${ord.id}`,
            createdAt: ord.createdAt,
            updatedAt: ord.updatedAt,
          });
        }

        setClientPortalOrders(
          Array.from(merged.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        );
      } finally {
        setLoadingClientOrders(false);
      }
    },
    [getAuthBearerToken, user]
  );

  const loadFirestoreDashboard = useCallback(
    async (currentRole: AdminRoleInfo, overrideToken?: string) => {
      if (currentRole.role === 'cliente') {
        await loadClientPortalOrders(currentRole);
        return;
      }

      const isAdminRole = currentRole.role === 'super_admin';
      const targetManagerUid =
        currentRole.role === 'personal'
          ? currentRole.manager?.managerUid || user?.uid || null
          : user?.uid || null;
      const fsData = await loadAdminDashboardFromFirestore({
        isSuperAdmin: isAdminRole,
        userEmail: user?.email || currentRole.manager?.ownerEmail || currentRole.email || null,
        managerUid: targetManagerUid,
        managerId: currentRole.manager?.id || null,
        fallbackConfig: configRef.current,
        fallbackProducts: productsRef.current,
      });

      const resolvedManagers =
        !isAdminRole && fsData.managers.length === 0 && currentRole.manager
          ? [currentRole.manager]
          : fsData.managers;

      setCustomers(fsData.customers);
      onSyncDashboardData({
        orders: fsData.orders,
        products: fsData.products,
        config: fsData.config,
        managers: resolvedManagers,
        whatsappLogs: [],
        notifications: [],
      });

      if (isAdminRole || currentRole.role === 'manager') {
        await loadClientsDirectory(currentRole, undefined, overrideToken).catch(() => {});
      } else {
        setStaffUsuarios([]);
      }

      if (isAdminRole && user && auth.currentUser?.emailVerified) {
        void loadIpSecurityRecordsFromFirestore()
          .then((rows) => setIpRecords(rows))
          .catch(() => {});
      }
      if (
        user &&
        auth.currentUser &&
        auth.currentUser.uid === user.uid &&
        auth.currentUser.emailVerified &&
        isAdminRole &&
        !autoSyncedRef.current
      ) {
        autoSyncedRef.current = true;
        void syncAllCatalogCollectionsToFirestore({
          adminUid: user.uid,
          config: fsData.config,
          products: fsData.products,
          managers: resolvedManagers,
          orders: fsData.orders,
          customers: fsData.customers,
        })
          .then((counts) => setFirestoreSyncCounts(counts))
          .catch(() => {
            autoSyncedRef.current = false;
          });
      }
      if (
        user &&
        auth.currentUser &&
        auth.currentUser.uid === user.uid &&
        auth.currentUser.emailVerified &&
        currentRole.role === 'manager' &&
        currentRole.manager?.id &&
        fsData.orders.length > 0
      ) {
        void backfillBranchInboxOrdersForManager(currentRole.manager.id, fsData.orders).catch(
          () => {}
        );
      }
    },
    [user, onSyncDashboardData, loadClientsDirectory, loadClientPortalOrders]
  );

  const fetchAdminDashboard = useCallback(async () => {
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    try {
      const res = await apiFetch('/api/admin/dashboard', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        if (user && roleInfoRef.current) {
          setApiUnavailable(true);
          await loadFirestoreDashboard(roleInfoRef.current);
        }
        return;
      }
      setApiUnavailable(false);
      let data = (await res.json()) as {
        role: 'super_admin' | 'manager' | 'personal';
        manager: Manager | null;
        staffName?: string;
        staffEmpresa?: string;
        orders: Order[];
        products: Product[];
        config: StoreConfig;
        managers: Manager[];
        customers?: CustomerProfile[];
        whatsappLogs: WhatsAppMessageLog[];
        notifications: RealtimeNotification[];
      };

      if (
        user &&
        auth.currentUser &&
        auth.currentUser.uid === user.uid &&
        auth.currentUser.emailVerified &&
        data.role === 'super_admin' &&
        !autoSyncedRef.current
      ) {
        autoSyncedRef.current = true;
        try {
          const fsSnapshot = await loadAdminDashboardFromFirestore({
            isSuperAdmin: true,
            userEmail: user.email,
            fallbackConfig: data.config,
            fallbackProducts: data.products,
          });
          const needsServerHydration =
            fsSnapshot.managers.some(
              (fm) => Boolean(fm?.id) && !data.managers.some((sm) => sm?.id === fm.id)
            ) ||
            fsSnapshot.products.some(
              (fp) => Boolean(fp?.id) && !data.products.some((sp) => sp?.id === fp.id)
            ) ||
            fsSnapshot.orders.some(
              (fo) => Boolean(fo?.id) && !data.orders.some((so) => so?.id === fo.id)
            ) ||
            fsSnapshot.customers.some(
              (fc) => Boolean(fc?.clientCode) && !(data.customers || []).some((sc) => sc?.clientCode === fc.clientCode)
            );

          if (needsServerHydration) {
            const syncRes = await apiFetch('/api/admin/bootstrap-sync', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
              },
              body: JSON.stringify({
                config: data.managers.length === 0 && data.orders.length === 0 ? fsSnapshot.config : undefined,
                products: fsSnapshot.products,
                managers: fsSnapshot.managers,
                orders: fsSnapshot.orders,
                customers: fsSnapshot.customers,
              }),
            });
            if (syncRes.ok) {
              const refreshedRes = await apiFetch('/api/admin/dashboard', {
                headers: { Authorization: `Bearer ${idToken}` },
              });
              if (
                refreshedRes.ok &&
                (refreshedRes.headers.get('content-type') || '').includes('application/json')
              ) {
                data = (await refreshedRes.json()) as typeof data;
              }
            }
          }

          const counts = await syncAllCatalogCollectionsToFirestore({
            adminUid: user.uid,
            config: data.config,
            products: data.products,
            managers: data.managers,
            orders: data.orders,
            customers: data.customers || [],
          });
          setFirestoreSyncCounts(counts);
        } catch {
          autoSyncedRef.current = false;
        }
      }

      const resolvedEmail =
        user?.email ||
        data.manager?.ownerEmail ||
        roleInfoRef.current?.email ||
        (data.manager?.username
          ? `@${data.manager.username}`
          : data.role === 'personal'
            ? 'Personal'
            : 'Gerente');
      setRoleInfo({
        role: data.role,
        email: resolvedEmail,
        manager: data.manager,
        staffName: data.staffName || roleInfoRef.current?.staffName,
        staffEmpresa: data.staffEmpresa || roleInfoRef.current?.staffEmpresa,
      });
      setCustomers(data.customers || []);
      if (data.role === 'manager' && data.manager) {
        populateManagerForm(data.manager);
      }
      onSyncDashboardData({
        orders: data.orders,
        products: data.products,
        config: data.config,
        managers:
          (data.role === 'manager' || data.role === 'personal') &&
          data.managers.length === 0 &&
          data.manager
            ? [data.manager]
            : data.managers,
        whatsappLogs: data.whatsappLogs,
        notifications: data.notifications,
      });
      if (data.role === 'super_admin' || data.role === 'manager') {
        void loadClientsDirectory({
          role: data.role,
          email: resolvedEmail,
          manager: data.manager,
        }).catch(() => {});
      }
    } catch {
      if (user && roleInfoRef.current) {
        setApiUnavailable(true);
        await loadFirestoreDashboard(roleInfoRef.current).catch(() => {});
      }
    }
  }, [
    getAuthBearerToken,
    user,
    loadFirestoreDashboard,
    loadClientsDirectory,
    onSyncDashboardData,
    populateManagerForm,
  ]);

  const fetchAdminDashboardRef = useRef(fetchAdminDashboard);
  fetchAdminDashboardRef.current = fetchAdminDashboard;
  const loadFirestoreDashboardRef = useRef(loadFirestoreDashboard);
  loadFirestoreDashboardRef.current = loadFirestoreDashboard;
  const onManagerTokenChangeRef = useRef(onManagerTokenChange);
  onManagerTokenChangeRef.current = onManagerTokenChange;
  const populateManagerFormRef = useRef(populateManagerForm);
  populateManagerFormRef.current = populateManagerForm;
  const onMergeRealtimeOrdersRef = useRef(onMergeRealtimeOrders);
  onMergeRealtimeOrdersRef.current = onMergeRealtimeOrders;
  const onNotifyToastRef = useRef(onNotifyToast);
  onNotifyToastRef.current = onNotifyToast;

  const loadClientPortalOrdersRef = useRef(loadClientPortalOrders);
  loadClientPortalOrdersRef.current = loadClientPortalOrders;

  const knownPolledIdsRef = useRef<Set<string>>(new Set());
  const pollInitializedRef = useRef(false);

  // Real-time Firestore orders listener (works on static hosting & cross-device WhatsApp orders)
  useEffect(() => {
    if (!user || !roleInfo) return;
    if (roleInfo.role === 'cliente') return;
    const isAdminUser = roleInfo.role === 'super_admin';
    const targetManagerUid =
      roleInfo.role === 'personal'
        ? roleInfo.manager?.managerUid || user.uid
        : user.uid;
    const unsubscribe = subscribeToFirestoreOrders({
      isSuperAdmin: isAdminUser,
      userUid: targetManagerUid,
      managerId: roleInfo.manager?.id || null,
      getProducts: () => productsRef.current,
      fallbackCurrency: configRef.current.currency,
      onOrdersUpdate: (orders, addedOrders) => {
        onMergeRealtimeOrdersRef.current?.(orders, addedOrders);
        if (addedOrders.length > 0) {
          const newest = addedOrders[0];
          setActionBanner(
            `Nuevo pedido recibido: ${newest.orderCode} de ${newest.customerName}.`
          );
          onNotifyToastRef.current?.(
            `Nuevo pedido · ${newest.orderCode}`,
            `${newest.customerName} — ${formatMoney(newest.totalCents, newest.currency)}`
          );
        }
      },
    });
    return () => {
      unsubscribe();
    };
  }, [user, roleInfo]);

  // Serverless / PIN-authenticated Gerente & Personal orders inbox sync + 10s live polling
  useEffect(() => {
    if (!roleInfo || roleInfo.role === 'cliente') return;
    const isPinStaff = Boolean(managerToken?.startsWith('vl_'));
    if (!apiUnavailable && !isPinStaff) return;

    let cancelled = false;
    let intervalId: number | null = null;
    knownPolledIdsRef.current = new Set();
    pollInitializedRef.current = false;

    const resolveToken = async (): Promise<string | null> => {
      if (managerToken) return managerToken;
      if (user) {
        try {
          return await user.getIdToken();
        } catch {
          return null;
        }
      }
      return null;
    };

    let didInitInbox = false;

    const pollOrders = async () => {
      if (cancelled) return;
      const activeToken = await resolveToken();
      if (!activeToken || cancelled) return;
      try {
        const res = await apiFetch('/api/orders', {
          headers: { Authorization: `Bearer ${activeToken}` },
        });
        const ct = res.headers.get('content-type') || '';
        if (!res.ok || !ct.includes('application/json') || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          orders?: Order[];
          inboxConfigured?: boolean;
        };

        if (
          data.inboxConfigured === false &&
          !didInitInbox &&
          isPinStaff
        ) {
          didInitInbox = true;
          if (roleInfo.role === 'manager') {
            try {
              const initRes = await apiFetch('/api/orders?action=init-inbox', {
                method: 'POST',
                headers: { Authorization: `Bearer ${activeToken}` },
              });
              if (initRes.ok && !cancelled) {
                await pollOrders();
                return;
              }
            } catch {
              // Non-fatal
            }
          } else if (roleInfo.role === 'super_admin') {
            setActionBanner(
              'Para cargar pedidos desde Usuario y PIN de Administrador, inicia sesión una vez con Google Administrador para activar el buzón cifrado.'
            );
          }
        }

        if (!Array.isArray(data.orders) || cancelled) return;

        const validOrders = data.orders.filter((o): o is Order => Boolean(o?.id));
        const newlyArrived = pollInitializedRef.current
          ? validOrders.filter((o) => !knownPolledIdsRef.current.has(o.id))
          : [];

        for (const o of validOrders) {
          knownPolledIdsRef.current.add(o.id);
        }
        pollInitializedRef.current = true;

        onMergeRealtimeOrdersRef.current?.(validOrders, newlyArrived);
        if (newlyArrived.length > 0) {
          const newest = newlyArrived[0];
          setActionBanner(
            `Nuevo pedido recibido: ${newest.orderCode} de ${newest.customerName}.`
          );
        }
      } catch {
        // Non-fatal polling error; retries on next 10s tick
      }
    };

    const startPolling = async () => {
      await pollOrders();
      if (cancelled) return;

      intervalId = window.setInterval(() => {
        void pollOrders();
      }, 10000);
    };

    void startPolling();

    return () => {
      cancelled = true;
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
    };
  }, [roleInfo, managerToken, user, apiUnavailable]);

  function readStoredStaffMeta(): AdminRoleInfo | null {
    try {
      try {
        window.localStorage.removeItem('vidalibre_staff_session_meta');
      } catch {
        // Ignore storage errors
      }
      if (window.sessionStorage.getItem('vidalibre_tab_session_ok') !== '1') {
        return null;
      }
      const raw = window.sessionStorage.getItem('vidalibre_staff_session_meta');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as AdminRoleInfo;
      if (
        parsed &&
        (parsed.role === 'super_admin' ||
          parsed.role === 'manager' ||
          parsed.role === 'cliente' ||
          parsed.role === 'personal')
      ) {
        return parsed;
      }
    } catch {
      // Ignore invalid stored metadata
    }
    return null;
  }

  function writeStoredStaffMeta(meta: AdminRoleInfo | null, _mode?: SessionPersistenceMode) {
    try {
      window.localStorage.removeItem('vidalibre_staff_session_meta');
      window.localStorage.removeItem('vidalibre_staff_token');
      window.localStorage.removeItem('vidalibre_session_persistence');
      window.sessionStorage.removeItem('vidalibre_staff_session_meta');
      if (!meta) return;
      window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
      window.sessionStorage.setItem('vidalibre_staff_session_meta', JSON.stringify(meta));
    } catch {
      // Ignore storage errors
    }
  }

  // Verify user role against /api/admin/me, with Vercel Serverless + Firebase/Firestore support
  useEffect(() => {
    if (!authReady && !managerToken) return;
    if (!managerToken && !user) {
      autoSyncedRef.current = false;
      setRoleInfo(null);
      setRoleDeniedEmail(null);
      setRoleDeniedReason(null);
      setRoleDeniedDetail(null);
      setCheckingRole(false);
      return;
    }

    let cancelled = false;
    let lastLookupReason: ManagerLookupResult['status'] | null = null;
    let lastLookupDetail: string | null = null;

    const resolveViaFirestore = async (): Promise<AdminRoleInfo | null> => {
      if (!user) return null;
      const resolution = await resolveFirestoreRoleForUser(user, {
        storeName: configRef.current.storeName,
        whatsappNumber: configRef.current.whatsappNumber,
      });
      lastLookupReason = resolution.deniedReason;
      lastLookupDetail = resolution.deniedDetail;
      return resolution.roleInfo;
    };

    const verifyRole = async () => {
      setCheckingRole(true);
      setRoleDeniedEmail(null);
      setRoleDeniedReason(null);
      setRoleDeniedDetail(null);
      try {
        if (managerToken && managerToken.startsWith('vl_')) {
          const storedMeta = readStoredStaffMeta();
          if (storedMeta && storedMeta.role === 'cliente') {
            setAuthError(null);
            setRoleInfo(storedMeta);
            await loadClientPortalOrdersRef.current(storedMeta);
            return;
          }
        }

        const idToken = managerToken
          ? managerToken
          : user
            ? await user.getIdToken()
            : null;
        if (!idToken) {
          setRoleInfo(null);
          return;
        }
        const res = await apiFetch('/api/admin/me', {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (cancelled) return;
        const contentType = res.headers.get('content-type') || '';
        if (!res.ok || !contentType.includes('application/json')) {
          if (res.status === 401 || res.status === 403) {
            if (managerToken && managerToken.startsWith('vl_')) {
              const storedMeta = readStoredStaffMeta();
              if (storedMeta && storedMeta.role === 'cliente') {
                setAuthError(null);
                setRoleInfo(storedMeta);
                await loadClientPortalOrdersRef.current(storedMeta);
                return;
              }
            }
            if (user && !managerToken) {
              const fsRole = await resolveViaFirestore();
              if (cancelled) return;
              if (fsRole) {
                setApiUnavailable(true);
                setAuthError(null);
                setRoleInfo(fsRole);
                if (fsRole.role === 'manager' && fsRole.manager) {
                  populateManagerFormRef.current(fsRole.manager);
                }
                await loadFirestoreDashboardRef.current(fsRole);
                return;
              }
            }
            setRoleInfo(null);
            if (managerToken) {
              onManagerTokenChangeRef.current?.(null);
              writeStoredStaffMeta(null, sessionPersistence);
              setAuthError('Tu sesión expiró o fue desactivada. Inicia sesión nuevamente.');
            } else {
              setRoleDeniedEmail(user?.email || 'Cuenta actual');
              setRoleDeniedReason(lastLookupReason);
              setRoleDeniedDetail(lastLookupDetail);
            }
            return;
          }

          // Vercel serverless / static deployment fallback:
          // 1) Restore signed Vercel /api/auth-admin or /api/auth-pin session metadata
          if (managerToken && managerToken.startsWith('vl_')) {
            const storedMeta = readStoredStaffMeta();
            if (storedMeta) {
              setApiUnavailable(true);
              setAuthError(null);
              setRoleInfo(storedMeta);
              if (storedMeta.role === 'manager' && storedMeta.manager) {
                populateManagerFormRef.current(storedMeta.manager);
              }
              await loadFirestoreDashboardRef.current(storedMeta).catch(() => {});
              return;
            }
          }

          // 2) Verify Google session against Firebase Auth + Firestore collections
          if (user && !managerToken) {
            const fsRole = await resolveViaFirestore();
            if (cancelled) return;
            if (fsRole) {
              setApiUnavailable(true);
              setAuthError(null);
              setRoleInfo(fsRole);
              if (fsRole.role === 'manager' && fsRole.manager) {
                populateManagerFormRef.current(fsRole.manager);
              }
              await loadFirestoreDashboardRef.current(fsRole);
              return;
            }
            setRoleInfo(null);
            setRoleDeniedEmail(user.email || 'Cuenta actual');
            setRoleDeniedReason(lastLookupReason);
            setRoleDeniedDetail(lastLookupDetail);
            return;
          }

          setRoleInfo(null);
          if (managerToken) {
            onManagerTokenChangeRef.current?.(null);
            writeStoredStaffMeta(null, sessionPersistence);
          }
          setAuthError('Tu sesión de PIN ya no es válida. Vuelve a iniciar sesión.');
          return;
        }

        setApiUnavailable(false);
        const info = (await res.json()) as AdminRoleInfo;
        setAuthError(null);
        setRoleInfo(info);
        if (info.role === 'manager' && info.manager) {
          populateManagerFormRef.current(info.manager);
        }
        await fetchAdminDashboardRef.current();
      } catch {
        if (!cancelled) {
          if (managerToken && managerToken.startsWith('vl_')) {
            const storedMeta = readStoredStaffMeta();
            if (storedMeta) {
              setApiUnavailable(true);
              setAuthError(null);
              setRoleInfo(storedMeta);
              if (storedMeta.role === 'manager' && storedMeta.manager) {
                populateManagerFormRef.current(storedMeta.manager);
              }
              await loadFirestoreDashboardRef.current(storedMeta).catch(() => {});
              return;
            }
          }
          if (user && !managerToken) {
            const fsRole = await resolveViaFirestore();
            if (!cancelled && fsRole) {
              setApiUnavailable(true);
              setAuthError(null);
              setRoleInfo(fsRole);
              if (fsRole.role === 'manager' && fsRole.manager) {
                populateManagerFormRef.current(fsRole.manager);
              }
              await loadFirestoreDashboardRef.current(fsRole).catch(() => {});
              return;
            }
          }
          setRoleInfo(null);
          setAuthError('No se pudo verificar la sesión actual.');
        }
      } finally {
        if (!cancelled) {
          setCheckingRole(false);
        }
      }
    };

    void verifyRole();
    return () => {
      cancelled = true;
    };
  }, [authReady, user, managerToken, roleRetryTick]);

  // Keep selectedOrder synced with live updates and auto-focus the newest new order when none selected
  useEffect(() => {
    if (selectedOrder?.id) {
      const updated = liveOrders.find((o) => o?.id === selectedOrder.id);
      if (updated) {
        setSelectedOrder(updated);
      }
      return;
    }
    if (activeTab === 'orders' && liveOrders.length > 0) {
      const firstNew = liveOrders.find((o) => o && o.status === 'pending_payment');
      if (firstNew) {
        setSelectedOrder(firstNew);
      }
    }
  }, [liveOrders, selectedOrder, activeTab]);

  const isSuperAdmin = roleInfo?.role === 'super_admin';
  const isManager = roleInfo?.role === 'manager';
  const isPersonal = roleInfo?.role === 'personal';
  const isCliente = roleInfo?.role === 'cliente';

  useEffect(() => {
    if (roleInfo?.role === 'manager' && (activeTab === 'catalog' || activeTab === 'settings')) {
      setActiveTab('orders');
    }
    if (
      roleInfo?.role === 'personal' &&
      (activeTab === 'managers' || activeTab === 'catalog' || activeTab === 'settings')
    ) {
      setActiveTab('orders');
    }
    if (roleInfo?.role === 'cliente' && activeTab !== 'orders') {
      setActiveTab('orders');
    }
  }, [roleInfo, activeTab]);

  useEffect(() => {
    onActiveStaffManagerChange?.(
      roleInfo?.role === 'manager' ||
        roleInfo?.role === 'personal' ||
        roleInfo?.role === 'cliente'
        ? roleInfo.manager
        : null
    );
  }, [roleInfo, onActiveStaffManagerChange]);

  const loadWhatsAppCloudStatus = useCallback(async () => {
    if (!user || !isSuperAdmin || apiUnavailable) return;
    try {
      const idToken = await user.getIdToken();
      const res = await apiFetch('/api/admin/whatsapp-cloud', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) return;
      const data = (await res.json()) as { status?: WhatsAppCloudCredentialsStatus };
      if (data.status) {
        setWaCloudStatus(data.status);
        setWaCloudPhoneId(data.status.phoneNumberId || '');
        setWaCloudAccountId(data.status.businessAccountId || '');
      }
    } catch {
      // Non-fatal if server unavailable
    }
  }, [user, isSuperAdmin, apiUnavailable]);

  useEffect(() => {
    if (isSuperAdmin && !apiUnavailable) {
      void loadWhatsAppCloudStatus();
    }
  }, [isSuperAdmin, apiUnavailable, loadWhatsAppCloudStatus]);

  const refreshManagersFirebaseAccess = useCallback(async () => {
    if (!user || !isSuperAdmin || managers.length === 0) return;
    const entries = await Promise.all(
      managers
        .filter((m) => Boolean(m?.id))
        .map(async (m) => [m.id, await checkManagerAccessInFirestore(m.ownerEmail)] as const)
    );
    setManagerAccessMap(Object.fromEntries(entries));
  }, [user, isSuperAdmin, managers]);

  useEffect(() => {
    if (isSuperAdmin && activeTab === 'managers' && managers.length > 0) {
      void refreshManagersFirebaseAccess();
    }
  }, [isSuperAdmin, activeTab, managers, refreshManagersFirebaseAccess]);

  async function handleSyncSingleManagerAccess(mgr: Manager) {
    if (!user || !isSuperAdmin) return;
    setSyncingManagerAccessId(mgr.id);
    setActionBanner(null);
    try {
      await syncManagerToFirestoreDoc(mgr);
      const status = await checkManagerAccessInFirestore(mgr.ownerEmail);
      setManagerAccessMap((prev) => ({ ...prev, [mgr.id]: status }));
      setActionBanner(
        status === 'active'
          ? `Acceso en Firebase verificado y activo para ${mgr.ownerEmail}.`
          : status === 'inactive'
            ? `Perfil sincronizado en Firebase (actualmente pausado para ${mgr.ownerEmail}).`
            : `Asigna un correo Google válido a "${mgr.managerName}" para habilitar su acceso.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      setActionBanner(
        msg.includes('Missing or insufficient permissions')
          ? 'Firebase rechazó la sincronización. Verifica estar conectado como Administrador General.'
          : 'No se pudo sincronizar el acceso del gerente en Firebase.'
      );
    } finally {
      setSyncingManagerAccessId(null);
    }
  }

  function populateClientForm(client: UsuarioSistemaRecord | null, preserveShare = false) {
    if (!preserveShare) {
      setLastSavedClientShare(null);
      setClientFormFeedback(null);
    }
    if (!client) {
      setEditingClientId(null);
      setStaffNameInput('');
      setClientPhoneInput('');
      setClientRucInput('');
      setClientCodeInput('');
      setStaffEmailInput('');
      setStaffUserInput('');
      setStaffPinInput('');
      setClientManagerIdInput('');
      setShowClientFormPin(false);
      return;
    }
    setManagerStaffTabRole(client.role === 'personal' ? 'personal' : 'cliente');
    setEditingClientId(client.id);
    setStaffNameInput(client.nombre || '');
    setClientPhoneInput(client.whatsappNumber || '');
    setClientRucInput(client.ruc || '');
    setClientCodeInput(client.clientCode || '');
    setStaffEmailInput(client.email || '');
    setStaffUserInput(client.username || '');
    setStaffPinInput(client.accessPin || '');
    setClientManagerIdInput(client.managerId || '');
    setShowClientFormPin(false);
  }

  function handleCreateAccessFromCatalogCustomer(cust: CatalogCustomerSummary) {
    setManagerStaffTabRole('cliente');
    setEditingClientId(null);
    setLastSavedClientShare(null);
    setStaffNameInput(cust.customerName || '');
    setClientPhoneInput(cust.customerPhone || '');
    setClientRucInput(cust.ruc || '');
    setClientCodeInput(cust.clientCode || '');
    setStaffEmailInput(cust.customerEmail || '');

    const rawUser = (cust.customerName || 'cliente')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '')
      .slice(0, 20);
    const codeSuffix = (cust.clientCode || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(-4);
    const suggestedUser =
      rawUser.length >= 3 ? rawUser : `cli${codeSuffix || Math.floor(100 + Math.random() * 900)}`;
    setStaffUserInput(suggestedUser);
    handleGenerateSuggestedClientPin();
    setClientFormFeedback({
      type: 'success',
      text: `Datos de ${cust.customerName}${cust.clientCode ? ` (${cust.clientCode})` : ''} cargados desde el catálogo. Revisa el usuario y clave sugeridos y toca «Crear Cliente con acceso».`,
    });
    clientFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function handleGenerateSuggestedClientPin() {
    const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(8);
    window.crypto.getRandomValues(bytes);
    let generated = '';
    for (let i = 0; i < bytes.length; i += 1) {
      generated += alphabet[bytes[i] % alphabet.length];
    }
    setStaffPinInput(generated);
    setShowClientFormPin(true);
  }

  function handleGenerateClientCode() {
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const bytes = new Uint8Array(6);
    window.crypto.getRandomValues(bytes);
    let suffix = '';
    for (let i = 0; i < bytes.length; i += 1) {
      suffix += chars[bytes[i] % chars.length];
    }
    setClientCodeInput(`CLI-${suffix}`);
  }

  async function saveClientUserWithContext(
    activeRole: AdminRoleInfo | null = roleInfo,
    activeFbUser: User | null = user || auth.currentUser
  ) {
    const roleIsSuperAdmin = activeRole?.role === 'super_admin';
    const roleIsManager = activeRole?.role === 'manager';
    if (!roleIsSuperAdmin && !roleIsManager) return;
    const targetRole: 'personal' | 'cliente' = roleIsSuperAdmin
      ? 'personal'
      : managerStaffTabRole;
    const roleLabel = targetRole === 'personal' ? 'personal' : 'cliente';
    const roleTitle = targetRole === 'personal' ? 'Personal' : 'Cliente';

    const cleanName = staffNameInput.trim();
    const cleanPhone = clientPhoneInput.trim();
    const cleanRuc = clientRucInput.trim();
    const cleanCode = targetRole === 'cliente' ? clientCodeInput.trim().toUpperCase() : '';
    const cleanEmail = staffEmailInput.trim().toLowerCase();
    const cleanUser = staffUserInput.trim().replace(/^@+/, '').toLowerCase();
    const cleanPin = staffPinInput.trim();

    if (cleanName.length < 2) {
      const msg = `Ingresa el nombre completo del ${roleLabel}.`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
      return;
    }
    if (!cleanEmail && !cleanUser) {
      const msg = `Asigna un Usuario y Contraseña / PIN (o un correo Google) para el ${roleLabel}.`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
      return;
    }
    if (cleanUser && !/^[a-z0-9._-]{3,40}$/.test(cleanUser)) {
      const msg = `El usuario del ${roleLabel} debe tener entre 3 y 40 caracteres (letras minúsculas, números, punto o guion).`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
      return;
    }
    if (cleanUser && cleanPin.length < 4 && !editingClientId) {
      const msg = `La contraseña o PIN del ${roleLabel} debe tener al menos 4 caracteres.`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
      return;
    }
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      const msg = `El correo electrónico del ${roleLabel} no tiene un formato válido.`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
      return;
    }

    const fallbackMgr = activeRole?.manager || (managers.length === 1 ? managers[0] : null);
    const targetManagerId = roleIsManager
      ? fallbackMgr?.id || undefined
      : clientManagerIdInput.trim() || undefined;
    if (roleIsManager && !targetManagerId) {
      const msg =
        'No se encontró el identificador de tu empresa/gerencia. Recarga la página o vuelve a ingresar.';
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
      return;
    }
    const targetManager = targetManagerId
      ? managers.find((m) => m.id === targetManagerId) || fallbackMgr || null
      : null;
    const empresa =
      targetManager?.companyName ||
      activeRole?.staffEmpresa ||
      activeRole?.manager?.companyName ||
      config.storeName;

    setSavingStaffUser(true);
    setActionBanner(null);
    setClientFormFeedback(null);
    try {
      const idPrefix = targetRole === 'personal' ? 'per_' : 'cli_';
      const userId = editingClientId || `${idPrefix}${crypto.randomUUID().slice(0, 8)}`;
      const existingRecord = editingClientId
        ? staffUsuarios.find((u) => u.id === editingClientId)
        : undefined;
      const effectivePin = cleanPin || existingRecord?.accessPin || '';
      if (cleanUser && effectivePin.length < 4) {
        const msg = `La contraseña o PIN del ${roleLabel} debe tener al menos 4 caracteres.`;
        setActionBanner(msg);
        setClientFormFeedback({ type: 'error', text: msg });
        return;
      }

      const verifiedUser =
        activeFbUser && activeFbUser.emailVerified
          ? activeFbUser
          : auth.currentUser && auth.currentUser.emailVerified
            ? auth.currentUser
            : null;
      const canWriteFirestore = Boolean(verifiedUser);

      let savedViaApi = false;
      let serverRequiresGoogle = false;

      const token = verifiedUser ? await verifiedUser.getIdToken() : await getAuthBearerToken();
      if (token) {
        try {
          const res = await apiFetch('/api/clients', {
            method: editingClientId ? 'PUT' : 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              id: userId,
              role: targetRole,
              nombre: cleanName,
              username: cleanUser || undefined,
              pin: effectivePin || undefined,
              email: cleanEmail || undefined,
              whatsappNumber: cleanPhone || undefined,
              ruc: cleanRuc || undefined,
              clientCode: cleanCode || undefined,
              managerId: targetManagerId,
              empresa,
              activa: existingRecord?.activa ?? true,
            }),
          });
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const data = (await res.json()) as {
              ok?: boolean;
              error?: string;
              requiresGoogleSession?: boolean;
            };
            if (res.ok && data.ok) {
              savedViaApi = true;
            } else if (data.requiresGoogleSession) {
              serverRequiresGoogle = true;
            } else if (res.status === 400) {
              const msg = data.error || `No se pudo guardar el ${roleLabel}.`;
              setActionBanner(msg);
              setClientFormFeedback({ type: 'error', text: msg });
              return;
            } else if (!canWriteFirestore) {
              const msg = data.error || `No se pudo guardar el ${roleLabel}.`;
              setActionBanner(msg);
              setClientFormFeedback({ type: 'error', text: msg });
              return;
            }
          }
        } catch {
          // Continue to Firestore direct client SDK sync if signed in via Google
        }
      }

      if (!savedViaApi && !canWriteFirestore) {
        const msg =
          serverRequiresGoogle || roleIsManager
            ? `Iniciaste sesión solo con Usuario y PIN. Para guardar ${roleLabel} en Firestore desde la web, conecta tu cuenta Google de Gerente aquí abajo (no perderás los datos cargados).`
            : `Inicia sesión con Google Admin para crear o editar ${roleLabel} en Firestore.`;
        setActionBanner(msg);
        setClientFormFeedback({
          type: 'error',
          text: msg,
          needsGoogleAuth: true,
        });
        return;
      }

      const savedShareRecord: UsuarioSistemaRecord = {
        id: userId,
        role: targetRole,
        username: cleanUser || undefined,
        accessPin: effectivePin || undefined,
        email: cleanEmail || undefined,
        nombre: cleanName,
        empresa,
        whatsappNumber: cleanPhone || undefined,
        ruc: cleanRuc || undefined,
        clientCode: cleanCode || undefined,
        managerId: targetManagerId,
        managerUid: roleIsManager ? verifiedUser?.uid : targetManager?.managerUid || verifiedUser?.uid,
        managerOwnerEmail: roleIsManager
          ? verifiedUser?.email?.toLowerCase() || undefined
          : targetManager?.ownerEmail?.toLowerCase() ||
            verifiedUser?.email?.toLowerCase() ||
            undefined,
        activa: existingRecord?.activa ?? true,
        licenciaActiva: existingRecord?.activa ?? true,
        createdAt: existingRecord?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (canWriteFirestore && verifiedUser) {
        await syncUsuarioAndLicencia({
          id: userId,
          role: targetRole,
          username: cleanUser || undefined,
          accessPin: effectivePin || undefined,
          email: cleanEmail || undefined,
          nombre: cleanName,
          empresa,
          whatsappNumber: cleanPhone || undefined,
          ruc: cleanRuc || undefined,
          clientCode: cleanCode || undefined,
          managerId: targetManagerId,
          managerUid: roleIsManager
            ? verifiedUser.uid
            : targetManager?.managerUid || existingRecord?.managerUid || verifiedUser.uid,
          managerOwnerEmail: roleIsManager
            ? verifiedUser.email || undefined
            : targetManager?.ownerEmail || existingRecord?.managerOwnerEmail || verifiedUser.email || undefined,
          activa: existingRecord?.activa ?? true,
          isNew: !editingClientId,
        });

        if (cleanUser && effectivePin.length >= 4) {
          await syncPinAccessRecord({
            role: targetRole,
            username: cleanUser,
            pin: effectivePin,
            nombre: cleanName,
            empresa,
            managerId: targetManagerId,
            ownerEmail: cleanEmail || undefined,
            clientCode: cleanCode || undefined,
            whatsappNumber: cleanPhone || undefined,
            ruc: cleanRuc || undefined,
            activa: existingRecord?.activa ?? true,
          });
        }

        if (targetRole === 'cliente') {
          await syncClientPortalSnapshotsForClients({
            clients: [savedShareRecord],
            orders: liveOrders,
            managerUid: savedShareRecord.managerUid,
            managerOwnerEmail: savedShareRecord.managerOwnerEmail,
          }).catch(() => {});
        }
      }

      setStaffUsuarios((prev) => {
        const others = prev.filter((item) => item.id !== savedShareRecord.id);
        return [savedShareRecord, ...others];
      });
      if (activeRole) {
        await loadClientsDirectory(activeRole, verifiedUser).catch(() => {});
        setStaffUsuarios((prev) => {
          if (prev.some((item) => item.id === savedShareRecord.id)) return prev;
          return [savedShareRecord, ...prev];
        });
      }
      setLastSavedClientShare(savedShareRecord);
      populateClientForm(null, true);
      const okMsg =
        targetRole === 'personal'
          ? `Personal "${cleanName}" guardado correctamente${cleanUser ? ` · Usuario: @${cleanUser}` : ''}. Ya puede ingresar en la solapa PERSONAL del Panel Admin.`
          : `${roleTitle} "${cleanName}" guardado correctamente${cleanUser ? ` · Usuario: @${cleanUser}` : ''}${cleanCode ? ` · ${cleanCode}` : ''}. Ya puedes enviarle sus datos por WhatsApp o compartirle el Panel Cliente.`;
      setActionBanner(okMsg);
      setClientFormFeedback({ type: 'success', text: okMsg });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      const errText = msg.includes('Missing or insufficient permissions')
        ? `Firestore rechazó el guardado de ${roleLabel}. Verifica que tu correo Google autorizado esté vinculado a esta gerencia.`
        : `No se pudo guardar el ${roleLabel}. Intenta nuevamente.`;
      setActionBanner(errText);
      setClientFormFeedback({
        type: 'error',
        text: errText,
        needsGoogleAuth: msg.includes('Missing or insufficient permissions'),
      });
    } finally {
      setSavingStaffUser(false);
    }
  }

  async function handleSaveClientUser(e: React.FormEvent) {
    e.preventDefault();
    await saveClientUserWithContext(roleInfo, user || auth.currentUser);
  }

  async function handleConnectGoogleForClientSave() {
    setConnectingGoogleForClient(true);
    setClientFormFeedback(null);
    setActionBanner(null);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      const resolution = await resolveFirestoreRoleForUser(cred.user, {
        storeName: config.storeName,
        whatsappNumber: config.whatsappNumber,
      });
      const resolved = resolution.roleInfo;
      if (!resolved || (resolved.role !== 'manager' && resolved.role !== 'super_admin')) {
        const expectedOwner = effectiveManager?.ownerEmail;
        const errText = expectedOwner
          ? `La cuenta Google ${cred.user.email || ''} no coincide con el correo de esta gerencia (${expectedOwner}). Inicia sesión con ese Gmail o pide al Administrador General que actualice tu correo.`
          : `La cuenta Google ${cred.user.email || ''} no tiene perfil de Gerente en Firebase. Pide al Administrador General que agregue tu Gmail en Gerentes.`;
        setClientFormFeedback({
          type: 'error',
          text: errText,
          needsGoogleAuth: true,
        });
        setActionBanner(errText);
        await signOut(auth).catch(() => {});
        return;
      }

      onManagerTokenChange?.(null, sessionPersistence);
      writeStoredStaffMeta(null, sessionPersistence);
      setRoleInfo(resolved);

      const hasDraft = Boolean(
        staffNameInput.trim().length >= 2 && (staffUserInput.trim() || staffEmailInput.trim())
      );
      if (hasDraft) {
        await saveClientUserWithContext(resolved, cred.user);
      } else {
        await loadClientsDirectory(resolved, cred.user).catch(() => {});
        const readyMsg = `Cuenta Google conectada (${cred.user.email}). Ahora ya puedes crear y gestionar clientes.`;
        setClientFormFeedback({ type: 'success', text: readyMsg });
        setActionBanner(readyMsg);
      }
    } catch (err) {
      const errText = formatFirebaseGoogleAuthError(err);
      setClientFormFeedback({
        type: 'error',
        text: errText,
        needsGoogleAuth: true,
      });
      setActionBanner(errText);
    } finally {
      setConnectingGoogleForClient(false);
    }
  }

  async function handleToggleClientUser(u: UsuarioSistemaRecord) {
    if (!isSuperAdmin && !isManager) return;
    const recordRole: 'personal' | 'cliente' = u.role === 'personal' ? 'personal' : 'cliente';
    const nextActive = !u.activa;
    try {
      let toggledViaApi = false;
      const token = await getAuthBearerToken();
      if (token) {
        try {
          const res = await apiFetch('/api/clients', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              id: u.id,
              role: recordRole,
              nombre: u.nombre,
              username: u.username,
              pin: u.accessPin,
              email: u.email,
              whatsappNumber: u.whatsappNumber,
              ruc: u.ruc,
              clientCode: u.clientCode,
              managerId: u.managerId,
              empresa: u.empresa,
              activa: nextActive,
            }),
          });
          if (res.ok) toggledViaApi = true;
        } catch {
          // Fallback below
        }
      }

      if (user && auth.currentUser?.emailVerified) {
        await syncUsuarioAndLicencia({
          id: u.id,
          role: recordRole,
          username: u.username,
          accessPin: u.accessPin,
          email: u.email,
          nombre: u.nombre,
          empresa: u.empresa,
          whatsappNumber: u.whatsappNumber,
          ruc: u.ruc,
          clientCode: u.clientCode,
          managerId: u.managerId,
          managerUid: u.managerUid || user.uid,
          managerOwnerEmail: u.managerOwnerEmail || user.email || undefined,
          activa: nextActive,
        });
        if (u.username && u.accessPin && u.accessPin.length >= 4) {
          await syncPinAccessRecord({
            role: recordRole,
            username: u.username,
            pin: u.accessPin,
            nombre: u.nombre,
            empresa: u.empresa,
            managerId: u.managerId,
            ownerEmail: u.email,
            clientCode: u.clientCode,
            whatsappNumber: u.whatsappNumber,
            ruc: u.ruc,
            activa: nextActive,
          });
        }
      } else if (!toggledViaApi) {
        const msg = 'Conecta tu cuenta Google de Gerente para cambiar el estado en Firestore.';
        setActionBanner(msg);
        setClientFormFeedback({ type: 'error', text: msg, needsGoogleAuth: true });
        return;
      }

      setStaffUsuarios((prev) =>
        prev.map((item) => (item.id === u.id ? { ...item, activa: nextActive } : item))
      );
      if (roleInfo) {
        await loadClientsDirectory(roleInfo);
      }
      setActionBanner(`Acceso de ${u.nombre} ${nextActive ? 'activado' : 'pausado'}.`);
    } catch {
      const msg = `No se pudo actualizar el acceso del ${recordRole}.`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
    }
  }

  async function handleDeleteClientUser(u: UsuarioSistemaRecord) {
    if (!isSuperAdmin && !isManager) return;
    const recordRole = u.role === 'personal' ? 'personal' : 'cliente';
    try {
      let deletedViaApi = false;
      const token = await getAuthBearerToken();
      if (token) {
        try {
          const res = await apiFetch(`/api/clients?id=${encodeURIComponent(u.id)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) deletedViaApi = true;
        } catch {
          // Fallback below
        }
      }

      if (user && auth.currentUser?.emailVerified) {
        await deleteUsuarioAndLicencia(u.id, u.email, {
          role: recordRole,
          username: u.username,
          accessPin: u.accessPin,
          clientCode: u.clientCode,
        });
      } else if (!deletedViaApi) {
        const msg = 'Conecta tu cuenta Google de Gerente para eliminar registros en Firestore.';
        setActionBanner(msg);
        setClientFormFeedback({ type: 'error', text: msg, needsGoogleAuth: true });
        return;
      }

      if (editingClientId === u.id) {
        populateClientForm(null);
      }
      setStaffUsuarios((prev) => prev.filter((item) => item.id !== u.id));
      setActionBanner(
        `${recordRole === 'personal' ? 'Personal' : 'Cliente'} ${u.nombre} eliminado.`
      );
    } catch {
      const msg = `No se pudo eliminar el ${recordRole}.`;
      setActionBanner(msg);
      setClientFormFeedback({ type: 'error', text: msg });
    }
  }

  async function handleUnlockIpRecord(rec: IpSecurityRecord) {
    if (!isSuperAdmin) return;
    setUnlockingIpId(rec.id);
    setActionBanner(null);
    try {
      if (user) {
        await unlockIpSecurityRecordInFirestore(rec.id).catch(() => {});
      }
      const token = await getAuthBearerToken();
      await apiFetch(`/api/check-ip?ipDocId=${encodeURIComponent(rec.id)}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }).catch(() => {});
      setIpRecords((prev) => prev.filter((item) => item.id !== rec.id));
      setActionBanner(`IP ${rec.ip} desbloqueada y contador reseteado a 0 de 3.`);
    } finally {
      setUnlockingIpId(null);
    }
  }

  async function handleLogout() {
    autoSyncedRef.current = false;
    knownPolledIdsRef.current = new Set();
    pollInitializedRef.current = false;
    setNotificationsPanelOpen(false);
    setActiveTab('orders');
    try {
      window.sessionStorage.removeItem('vidalibre_tab_session_ok');
      window.sessionStorage.removeItem('vidalibre_staff_token');
      window.sessionStorage.removeItem('vidalibre_staff_session_meta');
      window.sessionStorage.removeItem('vidalibre_session_persistence');
      window.localStorage.removeItem('vidalibre_staff_token');
      window.localStorage.removeItem('vidalibre_staff_session_meta');
      window.localStorage.removeItem('vidalibre_session_persistence');
    } catch {
      // Ignore storage errors
    }
    writeStoredStaffMeta(null);
    onManagerTokenChange?.(null, 'session');
    onActiveStaffManagerChange?.(null);
    onResetAdminSession?.();
    setRoleInfo(null);
    setStaffUsuarios([]);
    setClientPortalOrders([]);
    setSelectedOrder(null);
    setCajaOrder(null);
    setLastSavedClientShare(null);
    setCustomers([]);
    setAuthError(null);
    setRoleDeniedEmail(null);
    setRoleDeniedReason(null);
    setRoleDeniedDetail(null);
    populateManagerForm(null);
    await signOut(auth).catch(() => {});
  }

  const computeIsPushActive = useCallback((status: PushSystemStatus): boolean => {
    if (status.permission !== 'granted' || !status.swRegistered) return false;
    if (status.backendAvailable) {
      return status.hasBrowserSubscription && status.serverSubscribed !== false;
    }
    return true;
  }, []);

  const refreshAdminPushStatus = useCallback(async () => {
    const token = await getAuthBearerToken();
    const status = await getPushSubscriptionStatus({ bearerToken: token });
    setPushStatus(status);
    setPushEnabled(computeIsPushActive(status));
    return status;
  }, [getAuthBearerToken, computeIsPushActive]);

  useEffect(() => {
    if (!roleInfo) {
      setPushStatus(null);
      setPushEnabled(false);
      return;
    }
    let cancelled = false;
    const initPushState = async () => {
      const token = await getAuthBearerToken();
      if (!token || cancelled) return;
      const status = await syncExistingAdminPushSubscription(token);
      if (!cancelled) {
        setPushStatus(status);
        setPushEnabled(computeIsPushActive(status));
      }
    };
    void initPushState();
    return () => {
      cancelled = true;
    };
  }, [roleInfo, apiUnavailable, getAuthBearerToken, computeIsPushActive]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(
        e as unknown as {
          prompt: () => Promise<void>;
          userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
        }
      );
    };
    const handleAppInstalled = () => setDeferredInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleAppInstalled);

    const swContainer = 'serviceWorker' in navigator ? navigator.serviceWorker : null;
    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | undefined;
      if (data?.type === 'VIDALIBRE_PUSH_SUBSCRIPTION_CHANGED') {
        void (async () => {
          const token = await getAuthBearerToken();
          if (token) {
            await enablePushNotifications({ role: 'admin', bearerToken: token });
            await refreshAdminPushStatus();
          }
        })();
      } else if (data?.type === 'VIDALIBRE_PUSH_RECEIVED' || data?.type === 'VIDALIBRE_NOTIFICATION_CLICK') {
        void fetchAdminDashboardRef.current();
      }
    };
    swContainer?.addEventListener('message', handleSwMessage);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleAppInstalled);
      swContainer?.removeEventListener('message', handleSwMessage);
    };
  }, [getAuthBearerToken, refreshAdminPushStatus]);

  async function handleEnableAdminPush() {
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      const res = await enablePushNotifications({
        role: 'admin',
        bearerToken: idToken,
      });
      const status = await refreshAdminPushStatus();

      if (res.granted && res.swRegistered && res.pushSubscribed) {
        const msg =
          'Service Worker registrado y notificaciones push del sistema activadas para este panel.';
        setPushEnabled(true);
        setPushFeedback({ type: 'ok', text: msg });
        setActionBanner(msg);
      } else if (res.granted && res.swRegistered && res.backendUnavailable) {
        const msg =
          'Service Worker registrado y permiso concedido para alertas locales. Para notificaciones push en segundo plano se requiere el servidor Node/Express activo.';
        setPushEnabled(computeIsPushActive(status));
        setPushFeedback({ type: 'ok', text: msg });
        setActionBanner(msg);
      } else {
        const errMsg =
          res.error || 'No se pudo completar la suscripción push en este navegador.';
        setPushFeedback({ type: 'error', text: errMsg });
        setActionBanner(errMsg);
        setPushModalOpen(true);
      }
    } finally {
      setPushBusy(false);
    }
  }

  async function handleDisableAdminPush() {
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      const res = await disablePushNotifications({
        role: 'admin',
        bearerToken: idToken,
      });
      await refreshAdminPushStatus();
      if (res.ok) {
        const msg = 'Notificaciones push desactivadas en este dispositivo.';
        setPushEnabled(false);
        setPushFeedback({ type: 'ok', text: msg });
        setActionBanner(msg);
      } else {
        setPushFeedback({
          type: 'error',
          text: res.error || 'No se pudo desactivar la suscripción.',
        });
      }
    } finally {
      setPushBusy(false);
    }
  }

  async function handleTestAdminPush() {
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      const res = await sendAdminTestPush(idToken);
      setPushFeedback({
        type: res.ok ? 'ok' : 'error',
        text: res.message,
      });
      setActionBanner(res.message);
    } finally {
      setPushBusy(false);
    }
  }

  async function handleInstallAdminPwa() {
    if (!deferredInstallPrompt) return;
    await deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      setDeferredInstallPrompt(null);
    }
  }

  async function handleUpdateOrderStatus(order: Order, nextStatus: OrderStatus) {
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    setUpdatingOrder(true);
    setActionBanner(null);
    try {
      if (!apiUnavailable) {
        const res = await apiFetch(`/api/admin/orders/${order.id}/status`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            status: nextStatus,
            note: statusNote || undefined,
            notifyWhatsapp: true,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as {
            order?: Order;
            whatsappUrl?: string;
            error?: string;
          };
          if (res.status === 404) {
            // Order exists in Firestore / encrypted inbox rather than local Express memory; fall through
          } else if (!res.ok || !data.order) {
            setActionBanner(data.error || 'Error al actualizar el estado.');
            return;
          } else {
            setSelectedOrder(data.order);
            setStatusNote('');
            if (user && auth.currentUser?.uid === user.uid && (isSuperAdmin || isManager)) {
              if (isSuperAdmin) {
                void syncOrderToFirestore(data.order, user.uid).catch(() => {});
              }
              const clientRecords = staffUsuarios.filter((u) => u.role === 'cliente');
              if (clientRecords.length > 0) {
                const updatedOrdersList = liveOrders.map((o) =>
                  o?.id === data.order!.id ? data.order! : o
                );
                void syncClientPortalSnapshotsForClients({
                  clients: clientRecords,
                  orders: updatedOrdersList,
                  managerUid: user.uid,
                  managerOwnerEmail: user.email || undefined,
                }).catch(() => {});
              }
            }
            setActionBanner(
              `Pedido ${data.order.orderCode} actualizado a ${ORDER_STATUS_META[nextStatus].label}. Notificación push enviada al cliente.`
            );
            await fetchAdminDashboard();
            return;
          }
        } else {
          setApiUnavailable(true);
        }
      }

      if (user && auth.currentUser?.uid === user.uid && (isSuperAdmin || roleInfo?.role === 'manager')) {
        const updatedOrder = await updateOrderStatusInFirestore(order, nextStatus);
        setSelectedOrder(updatedOrder);
        setStatusNote('');
        const clientRecords = staffUsuarios.filter((u) => u.role === 'cliente');
        if (clientRecords.length > 0) {
          const updatedOrdersList = liveOrders.map((o) =>
            o?.id === updatedOrder.id ? updatedOrder : o
          );
          void syncClientPortalSnapshotsForClients({
            clients: clientRecords,
            orders: updatedOrdersList,
            managerUid: user.uid,
            managerOwnerEmail: user.email || undefined,
          }).catch(() => {});
        }
        setActionBanner(
          `Pedido ${updatedOrder.orderCode} actualizado a ${ORDER_STATUS_META[nextStatus].label} en Firestore.`
        );
        if (roleInfo) {
          await loadFirestoreDashboard(roleInfo);
        }
        return;
      }

      if (idToken) {
        const patchRes = await apiFetch('/api/orders', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            id: order.id,
            orderCode: order.orderCode,
            clientCode: order.clientCode,
            customerName: order.customerName,
            customerPhone: order.customerPhone,
            totalCents: order.totalCents,
            currency: order.currency,
            status: nextStatus,
            note: statusNote || undefined,
          }),
        });
        const patchCt = patchRes.headers.get('content-type') || '';
        if (patchCt.includes('application/json')) {
          const patchData = (await patchRes.json()) as {
            ok?: boolean;
            status?: OrderStatus;
            paymentStatus?: Order['paymentStatus'];
            updatedAt?: string;
            error?: string;
          };
          if (!patchRes.ok || !patchData.ok) {
            setActionBanner(patchData.error || 'No se pudo actualizar el estado del pedido.');
            return;
          }
          const nowIso = patchData.updatedAt || new Date().toISOString();
          const finalStatus = patchData.status || nextStatus;
          const updatedOrder: Order = {
            ...order,
            status: finalStatus,
            paymentStatus:
              patchData.paymentStatus ||
              (finalStatus === 'paid' && order.paymentStatus === 'unpaid'
                ? 'paid'
                : order.paymentStatus),
            updatedAt: nowIso,
            timeline: [
              ...(Array.isArray(order.timeline) ? order.timeline : []),
              {
                status: finalStatus,
                label: ORDER_STATUS_META[finalStatus].label,
                timestamp: nowIso,
                note: statusNote || 'Actualizado desde el panel',
              },
            ],
          };
          setSelectedOrder(updatedOrder);
          setStatusNote('');
          const updatedOrdersList = liveOrders.map((o) =>
            o?.id === updatedOrder.id ? updatedOrder : o
          );
          onMergeRealtimeOrdersRef.current?.(updatedOrdersList, []);
          setActionBanner(
            `Pedido ${updatedOrder.orderCode} actualizado a ${ORDER_STATUS_META[finalStatus].label}.`
          );
          return;
        }
      }
      setActionBanner('No se pudo actualizar el estado del pedido con la sesión actual.');
    } catch {
      setActionBanner('Error al actualizar el estado del pedido.');
    } finally {
      setUpdatingOrder(false);
    }
  }

  function handleLoadOrderInCaja(order: Order) {
    setSelectedOrder(order);
    setCajaOrder(order);
    setCajaLoadTick((prev) => prev + 1);
    setActiveTab('cashier');
  }

  async function handleConfirmCajaCheckout(params: {
    order: Order;
    items: OrderItem[];
    customerName: string;
    customerPhone: string;
    ruc: string;
    shippingAddress: string;
    paymentMethod: PaymentMethod;
    discountCents: number;
    cashReceivedCents?: number;
    note?: string;
    notifyWhatsapp: boolean;
  }): Promise<{ order: Order; ticket: SaleTicket; whatsappUrl?: string } | null> {
    const {
      order,
      items,
      customerName,
      customerPhone,
      ruc,
      shippingAddress,
      paymentMethod,
      discountCents,
      cashReceivedCents,
      note,
      notifyWhatsapp,
    } = params;
    const idToken = await getAuthBearerToken();
    setActionBanner(null);

    try {
      if (!apiUnavailable && idToken) {
        const res = await apiFetch(`/api/admin/orders/${order.id}/pos-checkout`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            items: items.map((it) => ({ productId: it.productId, quantity: it.quantity })),
            customerName,
            customerPhone,
            ruc,
            shippingAddress,
            paymentMethod,
            discountCents,
            cashReceivedCents,
            note,
            notifyWhatsapp,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as {
            order?: Order;
            ticket?: SaleTicket;
            whatsappUrl?: string;
            error?: string;
          };
          if (res.status === 404) {
            // Order came from Firestore / encrypted inbox rather than local Express memory; fall through
          } else if (!res.ok || !data.order || !data.ticket) {
            setActionBanner(data.error || 'Error al registrar el cobro en Caja.');
            return null;
          } else {
          setSelectedOrder(data.order);
          setCajaOrder(data.order);
          const nextOrdersList = liveOrders.map((o) =>
            o?.id === data.order!.id ? data.order! : o
          );
          onSyncDashboardData({
            orders: nextOrdersList,
            products,
            config,
            managers,
            whatsappLogs: liveLogs,
            notifications: liveNotifications,
          });
          if (user && auth.currentUser?.uid === user.uid && (isSuperAdmin || isManager)) {
            void checkoutOrderInCajaFirestore(data.order, user.uid).catch(() => {});
            const clientRecords = staffUsuarios.filter((u) => u.role === 'cliente');
            if (clientRecords.length > 0) {
              void syncClientPortalSnapshotsForClients({
                clients: clientRecords,
                orders: nextOrdersList,
                managerUid: user.uid,
                managerOwnerEmail: user.email || undefined,
              }).catch(() => {});
            }
          }
          setActionBanner(
            `Ticket ${data.ticket.ticketNumber} emitido para ${data.order.customerName} (${formatMoney(data.ticket.totalCents, data.ticket.currency)}). Ya puedes reenviarlo por WhatsApp o imprimirlo.`
          );
          await fetchAdminDashboard();
          return {
            order: data.order,
            ticket: data.ticket,
            whatsappUrl: data.whatsappUrl,
          };
          }
        } else {
          setApiUnavailable(true);
        }
      }

      // Serverless / Firestore-direct POS checkout fallback
      const subtotalCents = items.reduce(
        (sum, it) => sum + Math.max(0, it.unitPriceCents * it.quantity),
        0
      );
      const safeDiscount = Math.max(0, Math.min(subtotalCents, Math.round(discountCents)));
      const totalCents = Math.max(0, subtotalCents - safeDiscount);
      const changeCents =
        paymentMethod === 'cash_on_delivery' &&
        typeof cashReceivedCents === 'number' &&
        cashReceivedCents >= totalCents
          ? cashReceivedCents - totalCents
          : 0;
      const ticketNumber = order.ticketNumber || generateTicketNumber(order.orderCode);
      const now = new Date().toISOString();
      const orderMgr =
        (order.managerId && managers.find((m) => m?.id === order.managerId)) || effectiveManager;

      const updatedLocalOrder: Order = {
        ...order,
        customerName,
        customerPhone,
        ruc: ruc || undefined,
        shippingAddress,
        notes: note || order.notes,
        items: items.map((it) => ({
          ...it,
          lineTotalCents: it.unitPriceCents * it.quantity,
        })),
        totalCents,
        paymentMethod,
        paymentStatus: 'paid',
        status:
          order.status === 'delivered' || order.status === 'shipped'
            ? order.status
            : 'paid',
        ticketNumber,
        discountCents: safeDiscount,
        ...(typeof cashReceivedCents === 'number' ? { cashReceivedCents } : {}),
        changeCents,
        updatedAt: now,
        timeline: [
          ...order.timeline,
          {
            status:
              order.status === 'delivered' || order.status === 'shipped'
                ? order.status
                : 'paid',
            label: `Cobrado en Caja · ${ticketNumber}`,
            timestamp: now,
            note: note || `Ticket ${ticketNumber} emitido`,
          },
        ],
      };

      const builtTicket = buildSaleTicketFromOrder({
        order: updatedLocalOrder,
        config,
        manager: orderMgr,
        cashierName: roleInfo?.email || orderMgr?.managerName,
        ticketNumber,
        discountCents: safeDiscount,
        cashReceivedCents,
        note,
      });
      updatedLocalOrder.saleTicket = builtTicket;

      const compactTicketForOverride: SaleTicket = {
        ...builtTicket,
        companyLogoUrl:
          builtTicket.companyLogoUrl && builtTicket.companyLogoUrl.startsWith('data:')
            ? undefined
            : builtTicket.companyLogoUrl,
      };

      let persistedOrder = updatedLocalOrder;
      if (user && auth.currentUser?.uid === user.uid && (isSuperAdmin || isManager)) {
        persistedOrder = await checkoutOrderInCajaFirestore(updatedLocalOrder, user.uid);
        persistedOrder.saleTicket = builtTicket;
      } else if (idToken) {
        const patchRes = await apiFetch('/api/orders', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            id: order.id,
            action: 'pos-checkout',
            orderCode: order.orderCode,
            clientCode: order.clientCode,
            currency: order.currency,
            customerName,
            customerPhone,
            ruc,
            shippingAddress,
            paymentMethod,
            totalCents,
            discountCents: safeDiscount,
            cashReceivedCents,
            changeCents,
            ticketNumber,
            note,
            saleTicket: compactTicketForOverride,
          }),
        });
        const patchCt = patchRes.headers.get('content-type') || '';
        if (patchCt.includes('application/json')) {
          const patchData = (await patchRes.json()) as { ok?: boolean; error?: string };
          if (!patchRes.ok || !patchData.ok) {
            setActionBanner(patchData.error || 'No se pudo guardar el cobro en Caja.');
            return null;
          }
        }
      }

      setSelectedOrder(persistedOrder);
      setCajaOrder(persistedOrder);
      const nextOrdersList = liveOrders.map((o) =>
        o?.id === persistedOrder.id ? persistedOrder : o
      );
      onSyncDashboardData({
        orders: nextOrdersList,
        products,
        config,
        managers,
        whatsappLogs: liveLogs,
        notifications: liveNotifications,
      });
      const clientRecords = staffUsuarios.filter((u) => u.role === 'cliente');
      if (user && auth.currentUser?.uid === user.uid && clientRecords.length > 0) {
        void syncClientPortalSnapshotsForClients({
          clients: clientRecords,
          orders: nextOrdersList,
          managerUid: user.uid,
          managerOwnerEmail: user.email || undefined,
        }).catch(() => {});
      }
      setActionBanner(
        `Cobro confirmado en Caja · Ticket ${builtTicket.ticketNumber} listo para imprimir o reenviar por WhatsApp.`
      );
      return {
        order: persistedOrder,
        ticket: builtTicket,
        whatsappUrl: builtTicket.whatsappUrl,
      };
    } catch {
      setActionBanner('No se pudo completar el cobro en Caja. Intenta nuevamente.');
      return null;
    }
  }

  async function handleManualFirestoreSync() {
    if (!user || !auth.currentUser || auth.currentUser.uid !== user.uid || !isSuperAdmin) return;
    setSyncingFirestore(true);
    setActionBanner(null);
    try {
      const counts = await syncAllCatalogCollectionsToFirestore({
        adminUid: user.uid,
        config,
        products,
        managers,
        orders: liveOrders,
        customers,
      });
      setFirestoreSyncCounts(counts);
      setActionBanner(
        `Colecciones sincronizadas en Firestore: ${counts.orders} pedidos, ${counts.products} productos, ${counts.managers} gerentes y ${counts.customers} clientes.`
      );
    } catch (err) {
      setActionBanner(
        err instanceof Error
          ? err.message
          : 'No se pudo sincronizar la estructura en Firestore.'
      );
    } finally {
      setSyncingFirestore(false);
    }
  }

  function buildCustomerOnlyCatalogUrl(targetManagerId?: string, selectedIds?: string[]): string {
    const queryParams = new URLSearchParams({ catalogo: '1', solo: '1' });
    if (targetManagerId) queryParams.set('gerente', targetManagerId);
    if (selectedIds && selectedIds.length > 0) {
      queryParams.set('productos', selectedIds.join(','));
    }
    return `${window.location.origin}/?${queryParams.toString()}`;
  }

  function buildCustomerOnlyWhatsappData(params: {
    customerName?: string;
    customerPhone?: string;
    managerId?: string;
    selectedIds?: string[];
  }) {
    const targetManagerId = isSuperAdmin ? params.managerId || undefined : roleInfo?.manager?.id;
    const selectedMgr = targetManagerId
      ? managers.find((m) => m.id === targetManagerId) ||
        (roleInfo?.manager?.id === targetManagerId ? roleInfo.manager : undefined)
      : undefined;
    const ids = params.selectedIds || [];
    const selectedProds =
      ids.length > 0
        ? products.filter((p) => ids.includes(p.id) && p.active)
        : products.filter((p) => p.active && p.stock > 0);
    const catalogUrl = buildCustomerOnlyCatalogUrl(targetManagerId, ids);
    const brandTitle = selectedMgr
      ? `${selectedMgr.companyName} (${selectedMgr.managerName})`
      : config.storeName;
    const greetingName = params.customerName?.trim() ? ` ${params.customerName.trim()}` : '';
    const msgLines = [
      `Hola${greetingName}, te compartimos el catálogo de *${brandTitle}*:`,
      ...selectedProds
        .slice(0, 12)
        .map((p, idx) => `${idx + 1}. *${p.name}* — ${formatMoney(p.priceCents, p.currency)}`),
      '',
      `Explora y selecciona tus productos aquí:\n${catalogUrl}`,
    ];
    const phoneDigits = (params.customerPhone || '').replace(/[^\d]/g, '');
    const whatsappUrl =
      phoneDigits.length >= 7
        ? `https://wa.me/${phoneDigits}?text=${encodeURIComponent(msgLines.join('\n'))}`
        : `https://wa.me/?text=${encodeURIComponent(msgLines.join('\n'))}`;
    return {
      whatsappUrl,
      catalogUrl,
      senderCompany: selectedMgr?.companyName || config.storeName,
      senderWhatsapp: selectedMgr?.whatsappNumber || config.whatsappNumber,
    };
  }

  async function handleSendWhatsAppCatalog(e: React.FormEvent) {
    e.preventDefault();
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    setActionBanner(null);
    const cleanDigits = waCustomerPhone.replace(/[^\d]/g, '');
    try {
      if (!apiUnavailable && cleanDigits.length >= 7) {
        const res = await apiFetch('/api/admin/whatsapp/send-catalog', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            customerName: waCustomerName,
            customerPhone: waCustomerPhone,
            productIds: waSelectedProductIds,
            managerId: isSuperAdmin ? waManagerId || undefined : roleInfo?.manager?.id,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as {
            whatsappUrl?: string;
            catalogUrl?: string;
            dispatchedViaCloudApi?: boolean;
            senderCompany?: string;
            senderWhatsapp?: string;
            error?: string;
          };
          if (!res.ok || !data.whatsappUrl) {
            setActionBanner(data.error || 'No se pudo generar el envío por WhatsApp.');
            return;
          }
          setWaSendResult({
            whatsappUrl: data.whatsappUrl,
            catalogUrl: data.catalogUrl || '',
            dispatchedViaCloudApi: Boolean(data.dispatchedViaCloudApi),
            senderCompany: data.senderCompany,
            senderWhatsapp: data.senderWhatsapp,
          });
          await fetchAdminDashboard();
          return;
        }
        setApiUnavailable(true);
      }

      const localResult = buildCustomerOnlyWhatsappData({
        customerName: waCustomerName,
        customerPhone: waCustomerPhone,
        managerId: waManagerId,
        selectedIds: waSelectedProductIds,
      });
      setWaSendResult({
        whatsappUrl: localResult.whatsappUrl,
        catalogUrl: localResult.catalogUrl,
        dispatchedViaCloudApi: false,
        senderCompany: localResult.senderCompany,
        senderWhatsapp: localResult.senderWhatsapp,
      });
    } catch {
      setActionBanner('Error al preparar el catálogo para WhatsApp.');
    }
  }

  async function syncManagerToFirestore(mgr: Manager, _isNew: boolean) {
    if (!user || !mgr?.id) return;
    if (isSuperAdmin) {
      await syncManagerToFirestoreDoc(mgr);
      return;
    }
    await syncManagerSelfProfileToFirestore({
      managerId: mgr.id,
      ownerEmail: mgr.ownerEmail,
      logoUrl: mgr.logoUrl,
      paymentAlias: mgr.paymentAlias,
      bankName: mgr.bankName,
      bankAccountNumber: mgr.bankAccountNumber,
      bankAccountHolder: mgr.bankAccountHolder,
      username: mgr.username,
      managerName: mgr.managerName,
      companyName: mgr.companyName,
      whatsappNumber: mgr.whatsappNumber,
    });
  }

  function handleGenerateSuggestedPassword() {
    const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(10);
    window.crypto.getRandomValues(bytes);
    let generated = '';
    for (let i = 0; i < bytes.length; i += 1) {
      generated += alphabet[bytes[i] % alphabet.length];
    }
    setMgrPassword(generated);
    setShowMgrFormPass(true);
  }

  async function handleSaveManager(e: React.FormEvent) {
    e.preventDefault();
    const idToken = await getAuthBearerToken();
    if (!idToken) return;
    setSavingManager(true);
    setActionBanner(null);
    setManagerProfileFeedback(null);

    try {
      const normalizedLogo = mgrLogoUrl.trim();
      if (normalizedLogo && !isValidSafeImageUrl(normalizedLogo, true)) {
        const msg = 'El logo debe ser una imagen cargada desde tu dispositivo o una URL HTTPS válida.';
        setActionBanner(msg);
        setManagerProfileFeedback({ type: 'error', text: msg });
        return;
      }

      if (isManager) {
        const selfMgr = roleInfo?.manager || (managers.length === 1 ? managers[0] : null);
        if (!selfMgr?.id) {
          const msg =
            'No se encontró el perfil de tu empresa asignado por Administración. Vuelve a iniciar sesión.';
          setActionBanner(msg);
          setManagerProfileFeedback({ type: 'error', text: msg });
          return;
        }

        const cleanNewPin = showManagerChangePin ? mgrPassword.trim() : '';
        if (cleanNewPin && (cleanNewPin.length < 4 || cleanNewPin.length > 64)) {
          const msg = 'La nueva clave / PIN debe tener entre 4 y 64 caracteres.';
          setActionBanner(msg);
          setManagerProfileFeedback({ type: 'error', text: msg });
          return;
        }

        let savedViaApi = false;
        try {
          const res = await apiFetch('/api/clients?action=manager-profile', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              logoUrl: normalizedLogo,
              paymentAlias: mgrAlias.trim(),
              bankName: mgrBankName.trim(),
              bankAccountNumber: mgrBankAccount.trim(),
              bankAccountHolder: mgrBankHolder.trim(),
              ...(cleanNewPin ? { newPin: cleanNewPin } : {}),
            }),
          });
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const data = (await res.json()) as {
              ok?: boolean;
              manager?: Manager;
              token?: string;
              credHash?: string;
              source?: string;
              error?: string;
            };
            if (!res.ok || !data.manager) {
              const msg = data.error || 'No se pudieron guardar tus datos de cobro, imagen o clave.';
              setActionBanner(msg);
              setManagerProfileFeedback({ type: 'error', text: msg });
              return;
            }
            savedViaApi = true;

            if (data.source === 'express_store' && user && auth.currentUser?.emailVerified) {
              await syncManagerSelfProfileToFirestore({
                managerId: selfMgr.id,
                ownerEmail: selfMgr.ownerEmail,
                logoUrl: normalizedLogo,
                paymentAlias: mgrAlias.trim(),
                bankName: mgrBankName.trim(),
                bankAccountNumber: mgrBankAccount.trim(),
                bankAccountHolder: mgrBankHolder.trim(),
                newPin: cleanNewPin || undefined,
                username: selfMgr.username,
                managerName: selfMgr.managerName,
                companyName: selfMgr.companyName,
                whatsappNumber: selfMgr.whatsappNumber,
              }).catch(() => {});
            }

            const updatedManager: Manager = {
              ...selfMgr,
              ...data.manager,
              hasPassword: Boolean(cleanNewPin || data.manager.hasPassword || selfMgr.hasPassword),
            };
            const nextRoleInfo: AdminRoleInfo | null = roleInfo
              ? {
                  ...roleInfo,
                  manager: updatedManager,
                  ...(data.credHash ? { credHash: data.credHash } : {}),
                }
              : null;
            if (nextRoleInfo) {
              setRoleInfo(nextRoleInfo);
              if (data.token || managerToken?.startsWith('vl_')) {
                writeStoredStaffMeta(nextRoleInfo, sessionPersistence);
              }
            }
            if (data.token) {
              onManagerTokenChange?.(data.token, sessionPersistence);
            }
            populateManagerForm(updatedManager);
            onActiveStaffManagerChange?.(updatedManager);
            onSyncDashboardData({
              orders: liveOrders,
              products,
              config,
              managers: [updatedManager],
              whatsappLogs: liveLogs,
              notifications: liveNotifications,
            });
            onRefreshPublicCatalog();

            const okMsg = cleanNewPin
              ? 'Imagen, datos de cobro y nueva clave actualizados correctamente.'
              : 'Imagen y datos de cobro actualizados correctamente.';
            setActionBanner(okMsg);
            setManagerProfileFeedback({ type: 'success', text: okMsg });
            return;
          }
        } catch {
          // Fall through to Google Client SDK fallback if authenticated with Firebase Auth
        }

        if (!savedViaApi) {
          if (!user || !auth.currentUser?.emailVerified) {
            const msg =
              'No se pudo conectar con el servidor para guardar tu perfil de gerencia. Intenta nuevamente.';
            setActionBanner(msg);
            setManagerProfileFeedback({ type: 'error', text: msg });
            return;
          }

          await syncManagerSelfProfileToFirestore({
            managerId: selfMgr.id,
            ownerEmail: selfMgr.ownerEmail,
            logoUrl: normalizedLogo,
            paymentAlias: mgrAlias.trim(),
            bankName: mgrBankName.trim(),
            bankAccountNumber: mgrBankAccount.trim(),
            bankAccountHolder: mgrBankHolder.trim(),
            newPin: cleanNewPin || undefined,
            username: selfMgr.username,
            managerName: selfMgr.managerName,
            companyName: selfMgr.companyName,
            whatsappNumber: selfMgr.whatsappNumber,
          });

          const updatedManager: Manager = {
            ...selfMgr,
            logoUrl: normalizedLogo || undefined,
            paymentAlias: mgrAlias.trim() || undefined,
            bankName: mgrBankName.trim() || undefined,
            bankAccountNumber: mgrBankAccount.trim() || undefined,
            bankAccountHolder: mgrBankHolder.trim() || undefined,
            hasPassword: Boolean(cleanNewPin || selfMgr.hasPassword),
            updatedAt: new Date().toISOString(),
          };
          populateManagerForm(updatedManager);
          setRoleInfo((prev) =>
            prev && prev.role === 'manager' ? { ...prev, manager: updatedManager } : prev
          );
          onActiveStaffManagerChange?.(updatedManager);
          onSyncDashboardData({
            orders: liveOrders,
            products,
            config,
            managers: [updatedManager],
            whatsappLogs: liveLogs,
            notifications: liveNotifications,
          });
          onRefreshPublicCatalog();

          const okMsg = cleanNewPin
            ? 'Imagen, datos de cobro y nueva clave actualizados en Firestore.'
            : 'Imagen y datos de cobro actualizados en Firestore.';
          setActionBanner(okMsg);
          setManagerProfileFeedback({ type: 'success', text: okMsg });
        }
        return;
      }

      const targetId = editingManagerId;
      const isEditing = Boolean(targetId);

      if (!apiUnavailable) {
        const url = isEditing ? `/api/admin/managers/${targetId}` : '/api/admin/managers';
        const method = isEditing ? 'PUT' : 'POST';

        const res = await apiFetch(url, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            managerName: mgrName,
            username: isSuperAdmin ? mgrUsername.trim().toLowerCase() : undefined,
            password: mgrPassword || undefined,
            ownerEmail: isSuperAdmin ? mgrEmail.trim().toLowerCase() : undefined,
            companyName: mgrCompany,
            companyRuc: mgrRuc || undefined,
            logoUrl: normalizedLogo,
            whatsappNumber: mgrPhone,
            paymentAlias: mgrAlias || undefined,
            bankName: mgrBankName || undefined,
            bankAccountNumber: mgrBankAccount || undefined,
            bankAccountHolder: mgrBankHolder || undefined,
            active: isSuperAdmin ? mgrActive : undefined,
          }),
        });

        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as { manager?: Manager; error?: string };
          if (!res.ok || !data.manager) {
            setActionBanner(data.error || 'No se pudieron guardar los datos del gerente.');
            return;
          }

          const cleanPin = mgrPassword.trim();
          const managerWithPin: Manager = {
            ...data.manager,
            accessPin: cleanPin.length >= 4 ? cleanPin : data.manager.accessPin,
          };

          if (user) {
            await syncManagerToFirestore(managerWithPin, !isEditing);
            if (isSuperAdmin) {
              await syncUsuarioAndLicencia({
                id: managerWithPin.id,
                role: 'gerente',
                username: managerWithPin.username,
                email: managerWithPin.ownerEmail,
                nombre: managerWithPin.managerName,
                empresa: managerWithPin.companyName,
                whatsappNumber: managerWithPin.whatsappNumber,
                managerId: managerWithPin.id,
                activa: managerWithPin.active,
              }).catch(() => {});
              if (managerWithPin.username && managerWithPin.accessPin) {
                await syncPinAccessRecord({
                  role: 'gerente',
                  username: managerWithPin.username,
                  pin: managerWithPin.accessPin,
                  nombre: managerWithPin.managerName,
                  empresa: managerWithPin.companyName,
                  managerId: managerWithPin.id,
                  ownerEmail: managerWithPin.ownerEmail,
                  activa: managerWithPin.active,
                }).catch(() => {});
              }
            }
          }

          populateManagerForm(null);
          setActionBanner(
            isEditing
              ? `Datos y marca de "${data.manager.companyName}" actualizados.`
              : `Gerente "${data.manager.managerName}" (${data.manager.companyName}) registrado${data.manager.username ? ` · Usuario: @${data.manager.username}` : ''}.`
          );
          onRefreshPublicCatalog();
          await fetchAdminDashboard();
          return;
        }
        setApiUnavailable(true);
      }

      if (!user) return;
      const cleanOwnerEmail = mgrEmail.trim().toLowerCase();
      const cleanUsername = mgrUsername.trim().replace(/^@+/, '').toLowerCase();
      const cleanPin = mgrPassword.trim();

      if (isSuperAdmin && !cleanOwnerEmail && !cleanUsername) {
        setActionBanner(
          'Ingresa un Email Google válido y/o un Usuario + PIN para habilitar el acceso del gerente.'
        );
        return;
      }
      if (isSuperAdmin && cleanOwnerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanOwnerEmail)) {
        setActionBanner('El Email Google del gerente no tiene un formato válido.');
        return;
      }
      if (isSuperAdmin && cleanUsername && !isEditing && cleanPin.length < 4) {
        setActionBanner('Ingresa un PIN / clave de al menos 4 caracteres para el usuario asignado.');
        return;
      }
      const now = new Date().toISOString();
      const existingMgr = targetId ? managers.find((m) => m.id === targetId) : undefined;
      const savedManager: Manager = {
        id: targetId || `mgr_${crypto.randomUUID().slice(0, 8)}`,
        username: isSuperAdmin ? cleanUsername || undefined : existingMgr?.username,
        hasPassword: Boolean(cleanPin.length >= 4 || existingMgr?.hasPassword || existingMgr?.accessPin),
        accessPin: isSuperAdmin
          ? cleanPin.length >= 4
            ? cleanPin.slice(0, 64)
            : existingMgr?.accessPin
          : existingMgr?.accessPin,
        ownerEmail: isSuperAdmin ? cleanOwnerEmail || undefined : existingMgr?.ownerEmail,
        managerName: mgrName.trim(),
        companyName: mgrCompany.trim(),
        companyRuc: mgrRuc.trim() || undefined,
        logoUrl: normalizedLogo || undefined,
        whatsappNumber: mgrPhone.trim(),
        paymentAlias: mgrAlias.trim() || undefined,
        bankName: mgrBankName.trim() || undefined,
        bankAccountNumber: mgrBankAccount.trim() || undefined,
        bankAccountHolder: mgrBankHolder.trim() || undefined,
        active: isSuperAdmin ? mgrActive : existingMgr?.active ?? true,
        createdAt: existingMgr?.createdAt || now,
        updatedAt: now,
      };
      await syncManagerToFirestore(savedManager, !isEditing);

      if (isSuperAdmin) {
        await syncUsuarioAndLicencia({
          id: savedManager.id,
          role: 'gerente',
          username: savedManager.username,
          email: savedManager.ownerEmail,
          nombre: savedManager.managerName,
          empresa: savedManager.companyName,
          whatsappNumber: savedManager.whatsappNumber,
          managerId: savedManager.id,
          activa: savedManager.active,
        }).catch(() => {});

        if (savedManager.username && cleanPin.length >= 4) {
          await syncPinAccessRecord({
            role: 'gerente',
            username: savedManager.username,
            pin: cleanPin,
            nombre: savedManager.managerName,
            empresa: savedManager.companyName,
            managerId: savedManager.id,
            ownerEmail: savedManager.ownerEmail,
            activa: savedManager.active,
          }).catch(() => {});
        }
        setStaffUsuarios(await loadUsuariosFromFirestore().catch(() => []));
        populateManagerForm(null);
      }

      setActionBanner(
        savedManager.username && cleanPin.length >= 4
          ? `Gerente "${savedManager.managerName}" guardado en Firestore con acceso Google y Usuario (@${savedManager.username}) + PIN.`
          : `Gerente "${savedManager.managerName}" guardado en Firestore y habilitado para acceso.`
      );
      if (roleInfo) {
        await loadFirestoreDashboard(roleInfo);
      }
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : '';
      const errText = detail.includes('Missing or insufficient permissions')
        ? 'Firestore rechazó el guardado del gerente. Verifica los permisos de tu cuenta.'
        : 'Error al guardar los cambios.';
      setActionBanner(errText);
      if (isManager) {
        setManagerProfileFeedback({ type: 'error', text: errText });
      }
    } finally {
      setSavingManager(false);
    }
  }

  async function handleToggleManagerActive(mgr: Manager) {
    const idToken = await getAuthBearerToken();
    if (!idToken || !isSuperAdmin) return;
    if (!apiUnavailable) {
      const res = await apiFetch(`/api/admin/managers/${mgr.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ active: !mgr.active }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        if (res.ok) {
          const data = (await res.json()) as { manager: Manager };
          if (user) {
            await syncManagerToFirestore(data.manager, false);
          }
          setActionBanner(
            `Gerente ${data.manager.managerName} ${data.manager.active ? 'activado' : 'pausado'}.`
          );
          await fetchAdminDashboard();
        }
        return;
      }
      setApiUnavailable(true);
    }

    if (!user) return;
    const updatedMgr: Manager = {
      ...mgr,
      active: !mgr.active,
      updatedAt: new Date().toISOString(),
    };
    await syncManagerToFirestoreDoc(updatedMgr);
    setActionBanner(
      `Gerente ${updatedMgr.managerName} ${updatedMgr.active ? 'activado' : 'pausado'} en Firestore.`
    );
    if (roleInfo) {
      await loadFirestoreDashboard(roleInfo);
    }
  }

  async function handleDeleteManager(mgr: Manager) {
    const idToken = await getAuthBearerToken();
    if (!idToken || !isSuperAdmin) return;
    if (!apiUnavailable) {
      const res = await apiFetch(`/api/admin/managers/${mgr.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        if (res.ok) {
          if (user) {
            try {
              await deleteManagerFromFirestore(mgr.id, mgr.ownerEmail);
            } catch {
              // Ignore if doc wasn't in Firestore
            }
          }
          if (editingManagerId === mgr.id) {
            populateManagerForm(null);
          }
          setActionBanner(`Gerente "${mgr.managerName}" eliminado.`);
          await fetchAdminDashboard();
        }
        return;
      }
      setApiUnavailable(true);
    }

    if (!user) return;
    await deleteManagerFromFirestore(mgr.id, mgr.ownerEmail);
    if (editingManagerId === mgr.id) {
      populateManagerForm(null);
    }
    setActionBanner(`Gerente "${mgr.managerName}" eliminado de Firestore.`);
    if (roleInfo) {
      await loadFirestoreDashboard(roleInfo);
    }
  }

  async function handleCreateProduct(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !isSuperAdmin) return;
    const priceCents = Math.round(Number(newProdPrice) * 100);
    if (!Number.isFinite(priceCents) || priceCents <= 0) {
      setActionBanner('Ingresa un precio válido mayor a cero.');
      return;
    }

    setSavingProduct(true);
    setActionBanner(null);
    try {
      let createdProduct: Product | null = null;
      if (!apiUnavailable) {
        const idToken = await user.getIdToken();
        const res = await apiFetch('/api/admin/products', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            name: newProdName,
            category: newProdCategory,
            priceCents,
            stock: Number(newProdStock) || 0,
            description: newProdDesc,
            imageUrl: newProdImg,
            active: true,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as { product?: Product; error?: string };
          if (!res.ok || !data.product) {
            setActionBanner(data.error || 'No se pudo guardar el producto.');
            return;
          }
          createdProduct = data.product;
        } else {
          setApiUnavailable(true);
        }
      }

      if (!createdProduct) {
        const trimmedImg = newProdImg.trim();
        if (trimmedImg && !isValidSafeImageUrl(trimmedImg, true)) {
          setActionBanner('La imagen debe ser un archivo cargado, una URL HTTPS válida o una fotografía del catálogo.');
          return;
        }
        const now = new Date().toISOString();
        createdProduct = {
          id: `prod-${crypto.randomUUID().slice(0, 8)}`,
          name: newProdName.trim(),
          description: newProdDesc.trim() || 'Producto disponible en catálogo WhatsApp.',
          category: newProdCategory.trim() || 'Catálogo',
          priceCents,
          currency: config.currency,
          imageUrl: trimmedImg || IMAGE_PRESETS[0].url,
          stock: Math.max(0, Math.floor(Number(newProdStock) || 0)),
          active: true,
          createdAt: now,
          updatedAt: now,
        };
      }

      await syncProductToFirestore(createdProduct);

      setNewProdName('');
      setNewProdPrice('');
      setNewProdDesc('');
      setNewProdImg(IMAGE_PRESETS[0].url);
      setProdImgError(null);
      if (prodImgFileInputRef.current) {
        prodImgFileInputRef.current.value = '';
      }
      setActionBanner(`Producto "${createdProduct.name}" publicado en el catálogo.`);
      if (apiUnavailable && roleInfo) {
        await loadFirestoreDashboard(roleInfo);
      } else {
        onRefreshPublicCatalog();
        await fetchAdminDashboard();
      }
    } finally {
      setSavingProduct(false);
    }
  }

  async function handleProductImageFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !user || !isSuperAdmin) return;
    setProdImgError(null);
    setUploadingProdImg(true);
    try {
      if (!apiUnavailable) {
        try {
          const { blob, contentType } = await prepareProductImageBlob(file);
          const idToken = await user.getIdToken();
          const res = await apiFetch('/api/admin/upload-image', {
            method: 'POST',
            headers: {
              'Content-Type': contentType,
              Authorization: `Bearer ${idToken}`,
            },
            body: blob,
          });
          const respType = res.headers.get('content-type') || '';
          if (respType.includes('application/json')) {
            const data = (await res.json()) as { imageUrl?: string; error?: string };
            if (!res.ok || !data.imageUrl) {
              setProdImgError(data.error || 'No se pudo subir la imagen al servidor.');
              return;
            }
            setNewProdImg(data.imageUrl);
            return;
          }
          setApiUnavailable(true);
        } catch (err) {
          if (err instanceof Error && err.message.includes('Formato no compatible')) {
            throw err;
          }
          setApiUnavailable(true);
        }
      }

      const compressedDataUrl = await compressImageFileToDataUrl(file, {
        maxSide: 560,
        maxDataUrlLength: 65000,
      });
      setNewProdImg(compressedDataUrl);
    } catch (err) {
      setProdImgError(
        err instanceof Error ? err.message : 'No se pudo cargar el archivo de imagen.'
      );
    } finally {
      setUploadingProdImg(false);
    }
  }

  async function handleDeleteProduct(productId: string) {
    if (!user || !isSuperAdmin) return;
    if (!apiUnavailable) {
      const idToken = await user.getIdToken();
      const res = await apiFetch(`/api/admin/products/${productId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        if (res.ok) {
          try {
            await deleteDoc(doc(db, 'products', productId));
          } catch {
            // Ignore if not seeded in Firestore yet
          }
          onRefreshPublicCatalog();
          await fetchAdminDashboard();
          setActionBanner('Producto eliminado del catálogo.');
        }
        return;
      }
      setApiUnavailable(true);
    }

    await deleteProductFromFirestore(productId);
    setActionBanner('Producto eliminado de Firestore.');
    if (roleInfo) {
      await loadFirestoreDashboard(roleInfo);
    }
  }

  async function handleLogoFileUpload(params: {
    file: File | undefined;
    onSuccess: (url: string) => void;
    onError: (msg: string | null) => void;
    setLoading: (loading: boolean) => void;
  }) {
    const { file, onSuccess, onError, setLoading } = params;
    if (!file) return;
    onError(null);
    setLoading(true);
    try {
      const idToken = await getAuthBearerToken();
      if (!apiUnavailable && idToken) {
        try {
          const { blob, contentType } = await prepareProductImageBlob(file);
          const res = await apiFetch('/api/admin/upload-image', {
            method: 'POST',
            headers: {
              'Content-Type': contentType,
              Authorization: `Bearer ${idToken}`,
            },
            body: blob,
          });
          const respType = res.headers.get('content-type') || '';
          if (respType.includes('application/json')) {
            const data = (await res.json()) as { imageUrl?: string; error?: string };
            if (!res.ok || !data.imageUrl) {
              onError(data.error || 'No se pudo subir el logo al servidor.');
              return;
            }
            onSuccess(data.imageUrl);
            return;
          }
          setApiUnavailable(true);
        } catch (err) {
          if (err instanceof Error && err.message.includes('Formato no compatible')) {
            throw err;
          }
          setApiUnavailable(true);
        }
      }

      const compressedDataUrl = await compressImageFileToDataUrl(file, {
        maxSide: 280,
        maxDataUrlLength: 65000,
      });
      onSuccess(compressedDataUrl);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'No se pudo procesar el archivo de logo.');
    } finally {
      setLoading(false);
    }
  }

  async function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !isSuperAdmin) return;
    setSavingConfig(true);
    setActionBanner(null);
    try {
      const normalizedLogoUrl = cfgLogoUrl.trim();
      const nextCfg: StoreConfig = {
        storeName: cfgName,
        logoUrl: normalizedLogoUrl || undefined,
        whatsappNumber: cfgPhone,
        currency: cfgCurrency,
        welcomeMessage: cfgWelcome,
        paymentAlias: cfgAlias,
        bankName: cfgBankName,
        bankAccountNumber: cfgBankAccount,
        bankAccountHolder: cfgBankHolder,
        updatedAt: new Date().toISOString(),
      };

      if (!apiUnavailable) {
        const idToken = await user.getIdToken();
        const res = await apiFetch('/api/admin/config', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            storeName: cfgName,
            logoUrl: normalizedLogoUrl,
            whatsappNumber: cfgPhone,
            currency: cfgCurrency,
            welcomeMessage: cfgWelcome,
            paymentAlias: cfgAlias,
            bankName: cfgBankName,
            bankAccountNumber: cfgBankAccount,
            bankAccountHolder: cfgBankHolder,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          if (res.ok) {
            await syncStoreConfigToFirestore(nextCfg);
            onRefreshPublicCatalog();
            await fetchAdminDashboard();
            setActionBanner('Configuración general, logo, WhatsApp y datos de cobro guardados.');
          } else {
            const errData = (await res.json().catch(() => ({}))) as { error?: string };
            setActionBanner(errData.error || 'No se pudo guardar la configuración.');
          }
          return;
        }
        setApiUnavailable(true);
      }

      if (normalizedLogoUrl && !isValidSafeImageUrl(normalizedLogoUrl, true)) {
        setActionBanner('El logo debe ser una imagen cargada desde tu dispositivo o una URL HTTPS válida.');
        return;
      }
      await syncStoreConfigToFirestore(nextCfg);
      setActionBanner('Configuración general y logo guardados en Firestore.');
      if (roleInfo) {
        await loadFirestoreDashboard(roleInfo);
      }
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleSaveWhatsAppCloud(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !isSuperAdmin) return;
    setWaCloudFeedback(null);

    const trimmedToken = waCloudToken.trim();
    const trimmedPhoneId = waCloudPhoneId.trim();
    const trimmedAccountId = waCloudAccountId.trim();
    const trimmedVerify = waCloudVerifyToken.trim();

    if (!trimmedToken && !waCloudStatus?.hasAccessToken) {
      setWaCloudFeedback({
        type: 'error',
        message: 'Ingresa el Token de acceso (Access Token) de WhatsApp Cloud API.',
      });
      return;
    }
    if (!/^\d{5,40}$/.test(trimmedPhoneId)) {
      setWaCloudFeedback({
        type: 'error',
        message: 'El ID de número de teléfono debe contener solo dígitos (entre 5 y 40 números).',
      });
      return;
    }
    if (!/^\d{5,40}$/.test(trimmedAccountId)) {
      setWaCloudFeedback({
        type: 'error',
        message:
          'El ID de cuenta de WhatsApp Business debe contener solo dígitos (entre 5 y 40 números).',
      });
      return;
    }

    setSavingWaCloud(true);
    try {
      const idToken = await user.getIdToken();
      const res = await apiFetch('/api/admin/whatsapp-cloud', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          ...(trimmedToken ? { accessToken: trimmedToken } : {}),
          phoneNumberId: trimmedPhoneId,
          businessAccountId: trimmedAccountId,
          ...(trimmedVerify ? { verifyToken: trimmedVerify } : {}),
        }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        setApiUnavailable(true);
        setWaCloudFeedback({
          type: 'error',
          message:
            'El guardado de credenciales API requiere el servidor Node/Express activo (no disponible en hosting estático).',
        });
        return;
      }
      const data = (await res.json()) as {
        status?: WhatsAppCloudCredentialsStatus;
        error?: string;
      };
      if (!res.ok || !data.status) {
        setWaCloudFeedback({
          type: 'error',
          message: data.error || 'No se pudieron guardar las credenciales de WhatsApp Cloud.',
        });
        return;
      }
      setWaCloudStatus(data.status);
      setWaCloudPhoneId(data.status.phoneNumberId);
      setWaCloudAccountId(data.status.businessAccountId);
      setWaCloudToken('');
      setWaCloudVerifyToken('');
      setShowWaCloudToken(false);
      setShowWaCloudVerifyToken(false);
      setWaCloudFeedback({
        type: 'success',
        message:
          'Credenciales de WhatsApp Cloud API guardadas de forma segura en el servidor. El envío automatizado de pedidos está activo.',
      });
      setActionBanner('Credenciales de WhatsApp Cloud API actualizadas.');
      onRefreshPublicCatalog();
    } catch {
      setWaCloudFeedback({
        type: 'error',
        message: 'Error de conexión al guardar las credenciales en el servidor.',
      });
    } finally {
      setSavingWaCloud(false);
    }
  }

  async function handleTestWhatsAppCloud() {
    if (!user || !isSuperAdmin) return;
    setWaCloudFeedback(null);
    setTestingWaCloud(true);
    try {
      const idToken = await user.getIdToken();
      const res = await apiFetch('/api/admin/whatsapp-cloud/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          ...(waCloudToken.trim() ? { accessToken: waCloudToken.trim() } : {}),
          ...(waCloudPhoneId.trim() ? { phoneNumberId: waCloudPhoneId.trim() } : {}),
          ...(waCloudAccountId.trim() ? { businessAccountId: waCloudAccountId.trim() } : {}),
        }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        setApiUnavailable(true);
        setWaCloudFeedback({
          type: 'error',
          message: 'La verificación de conexión requiere el servidor Node/Express activo.',
        });
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        verifiedName?: string | null;
        displayPhoneNumber?: string | null;
        accountName?: string | null;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setWaCloudFeedback({
          type: 'error',
          message: data.error || 'Meta rechazó las credenciales ingresadas.',
        });
        return;
      }
      const details = [
        data.verifiedName ? `Nombre: ${data.verifiedName}` : null,
        data.displayPhoneNumber ? `Número: ${data.displayPhoneNumber}` : null,
        data.accountName ? `Cuenta: ${data.accountName}` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      setWaCloudFeedback({
        type: 'success',
        message: details
          ? `Conexión verificada con Meta Graph API (${details}).`
          : 'Conexión verificada con Meta Graph API.',
      });
    } catch {
      setWaCloudFeedback({
        type: 'error',
        message: 'No se pudo completar la prueba de conexión con Meta.',
      });
    } finally {
      setTestingWaCloud(false);
    }
  }

  async function handleDeleteWhatsAppCloud() {
    if (!user || !isSuperAdmin) return;
    setWaCloudFeedback(null);
    setDeletingWaCloud(true);
    try {
      const idToken = await user.getIdToken();
      const res = await apiFetch('/api/admin/whatsapp-cloud', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) return;
      const data = (await res.json()) as { status?: WhatsAppCloudCredentialsStatus };
      if (res.ok && data.status) {
        setWaCloudStatus(data.status);
        setWaCloudPhoneId(data.status.phoneNumberId || '');
        setWaCloudAccountId(data.status.businessAccountId || '');
        setWaCloudToken('');
        setWaCloudVerifyToken('');
        setWaCloudFeedback({
          type: 'success',
          message: data.status.configured
            ? 'Credenciales del panel eliminadas. Siguen activas las variables de entorno.'
            : 'Credenciales eliminadas del servidor. Los envíos vuelven al modo enlace directo (wa.me).',
        });
        onRefreshPublicCatalog();
      }
    } finally {
      setDeletingWaCloud(false);
    }
  }

  function buildManagerCatalogUrl(managerId: string): string {
    return `${window.location.origin}/?catalogo=1&solo=1&gerente=${encodeURIComponent(managerId)}`;
  }

  function buildManagerClientPortalUrl(managerId?: string): string {
    const params = new URLSearchParams({ vista: 'cliente', solo: '1' });
    if (managerId && managerId.trim()) {
      params.set('gerente', managerId.trim());
    }
    return `${window.location.origin}/?${params.toString()}`;
  }

  function buildClientWhatsappShareData(client: {
    nombre?: string;
    username?: string;
    accessPin?: string;
    whatsappNumber?: string;
    clientCode?: string;
    email?: string;
    empresa?: string;
    managerId?: string;
  }): { panelUrl: string; message: string; whatsappUrl: string } {
    const cleanUser = (client.username || '').trim().replace(/^@+/, '').toLowerCase();
    const cleanCode = (client.clientCode || '').trim().toUpperCase();
    const cleanManagerId = (client.managerId || '').trim();
    const params = new URLSearchParams({ vista: 'cliente', solo: '1' });
    if (cleanUser) params.set('u', cleanUser);
    if (cleanCode && !cleanUser) params.set('cliente', cleanCode);
    if (cleanManagerId) params.set('gerente', cleanManagerId);

    const panelUrl = `${window.location.origin}/?${params.toString()}`;
    const companyLabel = client.empresa || config.storeName;
    const lines = [
      `Hola${client.nombre ? ` ${client.nombre.trim()}` : ''}, ya tienes habilitado tu acceso al *Panel Cliente* de *${companyLabel}* para verificar tus pedidos realizados:`,
      '',
      `Link de acceso al Panel Cliente: ${panelUrl}`,
      ...(cleanUser ? [`Usuario: ${cleanUser}`] : []),
      ...(client.accessPin ? [`Contraseña / PIN: ${client.accessPin}`] : []),
      ...(cleanCode ? [`N° de Cliente: ${cleanCode}`] : []),
      ...(client.email ? [`Correo Google: ${client.email}`] : []),
      '',
      'Ingresa al enlace y coloca tu usuario y contraseña en Panel Cliente para consultar tus compras y estados.',
    ];
    const message = lines.join('\n');
    const digits = (client.whatsappNumber || '').replace(/[^\d]/g, '');
    const whatsappUrl =
      digits.length >= 7
        ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}`
        : `https://wa.me/?text=${encodeURIComponent(message)}`;
    return { panelUrl, message, whatsappUrl };
  }

  function buildPersonalWhatsappShareData(staff: {
    nombre?: string;
    username?: string;
    accessPin?: string;
    whatsappNumber?: string;
    email?: string;
    empresa?: string;
  }): { panelUrl: string; message: string; whatsappUrl: string } {
    const cleanUser = (staff.username || '').trim().replace(/^@+/, '').toLowerCase();
    const params = new URLSearchParams({ vista: 'admin', rol: 'personal' });
    if (cleanUser) params.set('u', cleanUser);

    const panelUrl = `${window.location.origin}/?${params.toString()}`;
    const companyLabel = staff.empresa || config.storeName;
    const lines = [
      `Hola${staff.nombre ? ` ${staff.nombre.trim()}` : ''}, ya tienes habilitado tu acceso de *Personal* en *${companyLabel}*:`,
      '',
      `Link de acceso (Panel Admin · solapa PERSONAL): ${panelUrl}`,
      ...(cleanUser ? [`Usuario: ${cleanUser}`] : []),
      ...(staff.accessPin ? [`Contraseña / PIN: ${staff.accessPin}`] : []),
      ...(staff.email ? [`Correo Google: ${staff.email}`] : []),
      '',
      'Ingresa en la solapa PERSONAL para gestionar pedidos en vivo, Caja y envíos por WhatsApp.',
    ];
    const message = lines.join('\n');
    const digits = (staff.whatsappNumber || '').replace(/[^\d]/g, '');
    const whatsappUrl =
      digits.length >= 7
        ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}`
        : `https://wa.me/?text=${encodeURIComponent(message)}`;
    return { panelUrl, message, whatsappUrl };
  }

  function handleCopyText(key: string, value: string) {
    void navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  }

  const isNewOrderRecord = useCallback(
    (order: Order | null | undefined) =>
      Boolean(
        order &&
          order.status === 'pending_payment' &&
          order.paymentStatus === 'unpaid' &&
          !order.ticketNumber
      ),
    []
  );

  const filteredOrders = useMemo(() => {
    return liveOrders.filter((order) => {
      const matchesStatus =
        statusFilter === 'all'
          ? true
          : statusFilter === 'new'
            ? isNewOrderRecord(order)
            : order.status === statusFilter;
      const q = searchQuery.trim().toLowerCase();
      const matchesQuery =
        !q ||
        order.orderCode.toLowerCase().includes(q) ||
        (order.clientCode && order.clientCode.toLowerCase().includes(q)) ||
        order.customerName.toLowerCase().includes(q) ||
        order.customerPhone.toLowerCase().includes(q) ||
        (order.managerCompany && order.managerCompany.toLowerCase().includes(q));
      return matchesStatus && matchesQuery;
    });
  }, [liveOrders, statusFilter, searchQuery, isNewOrderRecord]);

  const kpis = useMemo(() => {
    const totalOrders = liveOrders.length;
    const paidRevenueCents = liveOrders
      .filter((o) => o.paymentStatus === 'paid')
      .reduce((acc, o) => acc + o.totalCents, 0);
    const pendingCount = liveOrders.filter(
      (o) => o.status === 'pending_payment' || o.status === 'paid' || o.status === 'preparing'
    ).length;
    const newOrdersCount = liveOrders.filter((o) => isNewOrderRecord(o)).length;
    const deliveredCount = liveOrders.filter((o) => o.status === 'delivered').length;
    return { totalOrders, paidRevenueCents, pendingCount, newOrdersCount, deliveredCount };
  }, [liveOrders, isNewOrderRecord]);

  const unreadNotifications = useMemo(
    () => liveNotifications.filter((n) => n && !n.read),
    [liveNotifications]
  );

  const newestPendingOrder = useMemo(
    () => liveOrders.find((o) => o && isNewOrderRecord(o)) || null,
    [liveOrders, isNewOrderRecord]
  );

  const handleJumpToNewOrder = useCallback(
    (targetOrder: Order) => {
      setActiveTab('orders');
      setStatusFilter('all');
      setSearchQuery('');
      setSelectedOrder(targetOrder);
      onMarkNotificationsRead?.();
      setNotificationsPanelOpen(false);
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          const targetEl =
            window.innerWidth < 1024 ? orderInspectorRef.current : ordersListRef.current;
          targetEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      }
    },
    [onMarkNotificationsRead]
  );

  const unreadOrderIds = useMemo(() => {
    const set = new Set<string>();
    for (const notif of unreadNotifications) {
      if (notif?.orderId) set.add(notif.orderId);
    }
    return set;
  }, [unreadNotifications]);

  if ((!authReady && !managerToken) || checkingRole) {
    return (
      <section className="max-w-3xl mx-auto px-6 py-20 text-center text-sm text-stone-500">
        Verificando sesión administrativa...
      </section>
    );
  }

  if ((!user && !managerToken) || !roleInfo) {
    return (
      <LoginForm
        sessionPersistence={sessionPersistence}
        onGoogleAuthenticated={(_authedUser, resolvedRole) => {
          writeStoredStaffMeta(null);
          onManagerTokenChange?.(null, 'session');
          setAuthError(null);
          setRoleDeniedEmail(null);
          setRoleDeniedReason(null);
          setRoleDeniedDetail(null);
          setRoleInfo(resolvedRole);
          if (resolvedRole.role === 'manager' && resolvedRole.manager) {
            populateManagerFormRef.current(resolvedRole.manager);
          }
          void loadFirestoreDashboardRef.current(resolvedRole);
        }}
        onPinAuthenticated={(token, meta, persistence) => {
          writeStoredStaffMeta(meta, persistence);
          setAuthError(null);
          setRoleDeniedEmail(null);
          setRoleDeniedReason(null);
          setRoleDeniedDetail(null);
          setRoleInfo(meta);
          onRefreshPublicCatalog();
          onManagerTokenChange?.(token, persistence);
          if (meta.role === 'manager') {
            if (meta.manager) {
              populateManagerFormRef.current(meta.manager);
            }
            void loadFirestoreDashboardRef.current(meta, token);
          } else if (meta.role === 'super_admin' || meta.role === 'personal') {
            void loadFirestoreDashboardRef.current(meta, token);
          } else if (meta.role === 'cliente') {
            void loadClientPortalOrders(meta);
          }
        }}
        onLogout={handleLogout}
        onRetryRoleCheck={() => setRoleRetryTick((prev) => prev + 1)}
        roleDeniedEmail={roleDeniedEmail}
        roleDeniedReason={roleDeniedReason}
        roleDeniedDetail={roleDeniedDetail}
        externalError={authError}
        defaultStoreName={config.storeName}
        defaultWhatsappNumber={config.whatsappNumber}
      />
    );
  }

  const effectiveManager =
    roleInfo.manager || (managers.length === 1 && managers[0] ? managers[0] : null);
  const managerClients = staffUsuarios.filter((u) => {
    if (!u?.id) return false;
    if (u.role !== 'cliente') return false;
    if (isManager && effectiveManager?.id && u.managerId) {
      return u.managerId === effectiveManager.id;
    }
    return true;
  });
  const personalStaffList = staffUsuarios.filter((u) => {
    if (!u?.id) return false;
    if (u.role !== 'personal') return false;
    if (isManager && effectiveManager?.id && u.managerId) {
      return u.managerId === effectiveManager.id;
    }
    return true;
  });

  const normDigits = (v?: string) => String(v || '').replace(/[^\d]/g, '');
  const matchesRegisteredManagerClient = (candidate: {
    clientCode?: string;
    customerEmail?: string;
    customerPhone?: string;
    ruc?: string;
  }) => {
    const cCode = (candidate.clientCode || '').trim().toUpperCase();
    const cEmail = (candidate.customerEmail || '').trim().toLowerCase();
    const cDigits = normDigits(candidate.customerPhone);
    const cRuc = (candidate.ruc || '').trim().toUpperCase();
    return managerClients.some((u) => {
      const uCode = (u.clientCode || '').trim().toUpperCase();
      if (cCode && uCode && cCode === uCode) return true;
      const uEmail = (u.email || '').trim().toLowerCase();
      if (cEmail && uEmail && cEmail === uEmail) return true;
      const uDigits = normDigits(u.whatsappNumber);
      if (cDigits.length >= 7 && uDigits.length >= 7 && cDigits.slice(-7) === uDigits.slice(-7)) {
        return true;
      }
      const uRuc = (u.ruc || '').trim().toUpperCase();
      if (cRuc.length >= 4 && uRuc.length >= 4 && cRuc === uRuc) return true;
      return false;
    });
  };

  const catalogCustomerMap = new Map<string, CatalogCustomerSummary>();
  for (const ord of liveOrders) {
    if (!ord?.id) continue;
    if (isManager && effectiveManager?.id && ord.managerId && ord.managerId !== effectiveManager.id) {
      continue;
    }
    const cCode = (ord.clientCode || '').trim().toUpperCase();
    const cPhone = (ord.customerPhone || '').trim();
    const cDigits = normDigits(cPhone);
    const cRuc = (ord.ruc || '').trim();
    const cName = (ord.customerName || 'Cliente').trim();
    const cEmail = (ord.customerEmail || '').trim().toLowerCase();
    const dedupKey = cCode
      ? `code:${cCode}`
      : cDigits.length >= 7
        ? `phone:${cDigits.slice(-7)}`
        : cRuc.length >= 4
          ? `ruc:${cRuc.toUpperCase()}`
          : `name:${cName.toLowerCase()}`;
    const existing = catalogCustomerMap.get(dedupKey);
    const ordCreatedAt = ord.createdAt || ord.billingDate || '';
    if (!existing) {
      catalogCustomerMap.set(dedupKey, {
        key: dedupKey,
        clientCode: cCode || undefined,
        customerName: cName,
        customerPhone: cPhone,
        ruc: cRuc,
        customerEmail: cEmail || undefined,
        shippingAddress: ord.shippingAddress || undefined,
        orderCount: 1,
        lastOrderCode: ord.orderCode,
        lastOrderAt: ordCreatedAt,
        totalSpentCents: Math.max(0, Math.round(ord.totalCents || 0)),
        currency: ord.currency || config.currency,
      });
    } else {
      const isNewer = ordCreatedAt.localeCompare(existing.lastOrderAt) > 0;
      existing.orderCount += 1;
      existing.totalSpentCents += Math.max(0, Math.round(ord.totalCents || 0));
      if (isNewer) {
        existing.lastOrderCode = ord.orderCode;
        existing.lastOrderAt = ordCreatedAt;
        if (cName) existing.customerName = cName;
      }
      if (!existing.clientCode && cCode) existing.clientCode = cCode;
      if (!existing.customerPhone && cPhone) existing.customerPhone = cPhone;
      if (!existing.ruc && cRuc) existing.ruc = cRuc;
      if (!existing.customerEmail && cEmail) existing.customerEmail = cEmail;
      if (!existing.shippingAddress && ord.shippingAddress) existing.shippingAddress = ord.shippingAddress;
    }
  }

  const catalogCustomersForManager = Array.from(catalogCustomerMap.values())
    .filter((c) => !matchesRegisteredManagerClient(c))
    .sort((a, b) => b.lastOrderAt.localeCompare(a.lastOrderAt));
  const totalManagerClientsCount = managerClients.length + catalogCustomersForManager.length;

  const filteredClientPortalOrders = clientPortalOrders.filter((ord) => {
    const matchesStatus =
      clientOrderStatusFilter === 'all' || ord.status === clientOrderStatusFilter;
    const q = clientOrderSearch.trim().toLowerCase();
    const matchesQuery =
      !q ||
      ord.orderCode.toLowerCase().includes(q) ||
      (ord.clientCode && ord.clientCode.toLowerCase().includes(q)) ||
      ord.itemsSummary.toLowerCase().includes(q);
    return matchesStatus && matchesQuery;
  });

  const availableTabs: Array<{ key: AdminTab; label: string }> = isSuperAdmin
    ? [
        { key: 'orders', label: 'Pedidos en vivo' },
        { key: 'cashier', label: 'Caja y Tickets' },
        { key: 'whatsapp', label: 'Enviar Catálogo WhatsApp' },
        { key: 'managers', label: `Gerentes y Personal (${managers.length})` },
        { key: 'catalog', label: 'Productos' },
        { key: 'settings', label: 'Configuración' },
      ]
    : isCliente
      ? [{ key: 'orders', label: `Mis Pedidos (${clientPortalOrders.length})` }]
      : isPersonal
        ? [
            { key: 'orders', label: 'Pedidos en vivo' },
            { key: 'cashier', label: 'Caja y Tickets' },
            { key: 'whatsapp', label: 'Enviar Catálogo WhatsApp' },
          ]
        : [
            { key: 'orders', label: 'Mis Pedidos' },
            { key: 'cashier', label: 'Caja y Tickets' },
            { key: 'whatsapp', label: 'Enviar Catálogo WhatsApp' },
            {
              key: 'managers',
              label: `Mi Empresa, Clientes y Personal (${totalManagerClientsCount + personalStaffList.length})`,
            },
          ];

  return (
    <section className="max-w-7xl mx-auto px-4 sm:px-6 py-5 sm:py-8 pb-24 md:pb-8 space-y-5 sm:space-y-6">
      {/* Workspace Header & Tab Switcher */}
      <div className="flex flex-col gap-4 pb-5 sm:pb-6 border-b border-stone-200">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs text-stone-500 break-words">
              {isSuperAdmin
                ? `Administrador General · ${roleInfo.email} · WhatsApp ${config.whatsappNumber}`
                : isCliente
                  ? `Cliente: ${roleInfo.staffName || 'Cliente'} · ${roleInfo.staffEmpresa || effectiveManager?.companyName || config.storeName}${roleInfo.clientCode ? ` · ${roleInfo.clientCode}` : ''} · ${roleInfo.email}`
                  : isPersonal
                    ? `Personal: ${roleInfo.staffName || 'Personal'} · ${roleInfo.staffEmpresa || effectiveManager?.companyName || config.storeName} · ${roleInfo.email}`
                    : `Gerente: ${effectiveManager?.managerName || roleInfo.staffName || 'Titular'} · ${effectiveManager?.companyName || roleInfo.staffEmpresa || config.storeName} · ${roleInfo.email}`}{' '}
              {!isCliente && (
                <>
                  {' · '}
                  <button
                    type="button"
                    onClick={() => setNotificationsPanelOpen((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border transition-colors align-middle ${
                      unreadNotifications.length > 0 || kpis.newOrdersCount > 0
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-900 font-semibold hover:bg-emerald-100'
                        : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-50'
                    }`}
                  >
                    {unreadNotifications.length > 0 || kpis.newOrdersCount > 0 ? (
                      <BellRing className="w-3 h-3 text-emerald-700 shrink-0" />
                    ) : (
                      <Bell className="w-3 h-3 text-stone-500 shrink-0" />
                    )}
                    <span>
                      {kpis.newOrdersCount > 0
                        ? `${kpis.newOrdersCount} pedido${kpis.newOrdersCount === 1 ? '' : 's'} nuevo${kpis.newOrdersCount === 1 ? '' : 's'}`
                        : unreadNotifications.length > 0
                          ? `${unreadNotifications.length} nuevo${unreadNotifications.length === 1 ? '' : 's'} (${liveNotifications.length} eventos)`
                          : `${liveNotifications.length} eventos`}
                    </span>
                  </button>
                </>
              )}
            </p>
            <h1 className="text-xl sm:text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight mt-0.5 truncate">
              {isSuperAdmin
                ? 'Centro de Operaciones y Gerencias'
                : isCliente
                  ? `Mis Pedidos · ${roleInfo.staffEmpresa || effectiveManager?.companyName || config.storeName}`
                  : roleInfo.staffEmpresa || effectiveManager?.companyName || config.storeName}
            </h1>
          </div>

          {isCliente ? (
            <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onSelectManagerPreview(roleInfo.manager?.id || null)}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span>Ver catálogo</span>
              </button>
              <button
                type="button"
                disabled={loadingClientOrders}
                onClick={() => void loadClientPortalOrders(roleInfo)}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 whitespace-nowrap disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 shrink-0 ${loadingClientOrders ? 'animate-spin' : ''}`}
                />
                <span>{loadingClientOrders ? 'Actualizando...' : 'Actualizar pedidos'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleLogout()}
                aria-label="Cerrar sesión"
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-stone-600 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 whitespace-nowrap col-span-2 sm:col-span-1"
              >
                <LogOut className="w-3.5 h-3.5 shrink-0" />
                <span>Salir</span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShareCatalogModalOpen(true)}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap"
              >
                <Send className="w-3.5 h-3.5 shrink-0" />
                <span>Enviar catálogo</span>
              </button>

              <button
                type="button"
                disabled={pushBusy}
                onClick={() => {
                  if (pushEnabled) {
                    setPushModalOpen(true);
                    void refreshAdminPushStatus();
                  } else {
                    void handleEnableAdminPush();
                  }
                }}
                className={`min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap disabled:opacity-60 ${
                  pushEnabled
                    ? 'border-emerald-800 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                    : 'border-stone-200 bg-white text-stone-800 hover:bg-stone-50'
                }`}
              >
                {pushEnabled ? (
                  <BellRing className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <Bell className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>
                  {pushBusy
                    ? 'Configurando...'
                    : pushEnabled
                      ? 'Push activo'
                      : 'Activar Push'}
                </span>
              </button>

              {onOpenProfilePreferences && user && (
                <button
                  type="button"
                  onClick={onOpenProfilePreferences}
                  className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 whitespace-nowrap"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
                  <span>Preferencias</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleLogout()}
                aria-label="Cerrar sesión"
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-stone-600 bg-white border border-stone-200 rounded-xl hover:bg-stone-50 whitespace-nowrap"
              >
                <LogOut className="w-3.5 h-3.5 shrink-0" />
                <span>Salir</span>
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 p-1 bg-stone-100 rounded-xl overflow-x-auto max-w-full self-start w-full lg:w-auto">
          {availableTabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className={`min-h-[40px] px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 flex-1 sm:flex-initial text-center ${
                activeTab === tab.key
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {!isCliente && newestPendingOrder && kpis.newOrdersCount > 0 && (
        <div className="bg-emerald-50 border border-emerald-300 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-900 text-white flex items-center justify-center shrink-0 mt-0.5">
              <BellRing className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-900 text-white text-[10px] font-semibold">
                  {kpis.newOrdersCount === 1
                    ? '¡Llegó un pedido nuevo!'
                    : `${kpis.newOrdersCount} pedidos nuevos por procesar`}
                </span>
                <span className="font-mono-num text-xs font-semibold text-emerald-950">
                  {newestPendingOrder.orderCode} ·{' '}
                  {formatMoney(newestPendingOrder.totalCents, newestPendingOrder.currency)}
                </span>
              </div>
              <p className="text-xs text-emerald-950 mt-1">
                <strong>{newestPendingOrder.customerName}</strong>
                {newestPendingOrder.clientCode ? ` (${newestPendingOrder.clientCode})` : ''} ·{' '}
                {newestPendingOrder.items.length} producto
                {newestPendingOrder.items.length === 1 ? '' : 's'} ·{' '}
                {formatDateTime(newestPendingOrder.createdAt)}. Selecciona{' '}
                <strong>Ir al pedido nuevo</strong> para revisarlo o{' '}
                <strong>Facturar y generar ticket</strong> para cobrarlo en Caja.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleJumpToNewOrder(newestPendingOrder)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-emerald-950 bg-white border border-emerald-300 rounded-xl hover:bg-emerald-100 transition-colors"
            >
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
              <span>Ir al pedido nuevo</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onMarkNotificationsRead?.();
                handleLoadOrderInCaja(newestPendingOrder);
              }}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
            >
              <Receipt className="w-3.5 h-3.5 shrink-0" />
              <span>Facturar y generar ticket</span>
            </button>
          </div>
        </div>
      )}

      {actionBanner && (
        <div className="bg-white border border-stone-200 rounded-xl px-4 py-3 text-xs font-medium text-stone-800 flex items-center justify-between gap-4">
          <span>{actionBanner}</span>
          <button
            type="button"
            onClick={() => setActionBanner(null)}
            className="text-stone-400 hover:text-stone-700 shrink-0"
          >
            Cerrar
          </button>
        </div>
      )}

      {!isCliente && (notificationsPanelOpen || unreadNotifications.length > 0) && (
        <div className="bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <BellRing className="w-4 h-4 text-emerald-800 shrink-0" />
              <h2 className="text-xs font-semibold text-emerald-950">
                Avisos de pedidos ({unreadNotifications.length} sin leer · {liveNotifications.length} total)
              </h2>
            </div>
            <div className="flex items-center gap-2">
              {unreadNotifications.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    onMarkNotificationsRead?.();
                  }}
                  className="px-2.5 py-1 text-[11px] font-medium text-emerald-900 bg-white border border-emerald-200 rounded-lg hover:bg-emerald-100 transition-colors"
                >
                  Marcar leídos
                </button>
              )}
              {notificationsPanelOpen && (
                <button
                  type="button"
                  onClick={() => setNotificationsPanelOpen(false)}
                  className="px-2 py-1 text-[11px] font-medium text-stone-600 hover:text-stone-900"
                >
                  Ocultar
                </button>
              )}
            </div>
          </div>

          {liveNotifications.length === 0 ? (
            <p className="text-xs text-stone-600">
              No hay eventos registrados todavía. Cuando un cliente confirme un pedido aparecerá aquí al instante.
            </p>
          ) : (
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {(notificationsPanelOpen ? liveNotifications : unreadNotifications)
                .slice(0, 8)
                .map((notif) => {
                  const matchedOrder = liveOrders.find(
                    (o) =>
                      (notif.orderId && o?.id === notif.orderId) ||
                      (notif.orderCode && o?.orderCode === notif.orderCode)
                  );
                  const matchedIsNew = isNewOrderRecord(matchedOrder);
                  return (
                    <div
                      key={notif.id}
                      className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 rounded-xl border ${
                        notif.read
                          ? 'bg-white/80 border-stone-200 text-stone-700'
                          : 'bg-white border-emerald-300 text-stone-900 shadow-2xs'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {matchedIsNew && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-300 text-[10px] font-semibold">
                              Pedido nuevo
                            </span>
                          )}
                          <p className="text-xs font-semibold truncate">{notif.title}</p>
                        </div>
                        <p className="text-[11px] text-stone-600 truncate">
                          {notif.body} · {formatDateTime(notif.timestamp)}
                        </p>
                      </div>
                      {matchedOrder && (
                        <div className="flex flex-wrap items-center gap-1.5 self-start sm:self-center shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTab('orders');
                              setSelectedOrder(matchedOrder);
                              onMarkNotificationsRead?.();
                              setNotificationsPanelOpen(false);
                            }}
                            className="px-2.5 py-1.5 text-[11px] font-semibold text-stone-800 bg-white border border-stone-200 rounded-lg hover:bg-stone-50 transition-colors"
                          >
                            Ver pedido
                          </button>
                          {matchedOrder.status !== 'cancelled' && (
                            <button
                              type="button"
                              onClick={() => {
                                onMarkNotificationsRead?.();
                                setNotificationsPanelOpen(false);
                                handleLoadOrderInCaja(matchedOrder);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800 transition-colors"
                            >
                              <Receipt className="w-3 h-3 shrink-0" />
                              <span>
                                {matchedOrder.ticketNumber
                                  ? 'Ver ticket'
                                  : 'Facturar y generar ticket'}
                              </span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          )}
        </div>
      )}

      {/* CLIENT PORTAL VIEW (solapa CLIENTES) */}
      {isCliente && activeTab === 'orders' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-white border border-stone-200 rounded-2xl p-5">
              <p className="text-xs text-stone-500">Pedidos realizados</p>
              <p className="text-2xl font-semibold text-stone-900 font-mono-num mt-1">
                {clientPortalOrders.length}
              </p>
            </div>
            <div className="bg-white border border-stone-200 rounded-2xl p-5">
              <p className="text-xs text-stone-500">Pagos confirmados</p>
              <p className="text-2xl font-semibold text-emerald-900 font-mono-num mt-1">
                {clientPortalOrders.filter((o) => o.paymentStatus === 'paid').length}
              </p>
            </div>
            <div className="bg-white border border-stone-200 rounded-2xl p-5">
              <p className="text-xs text-stone-500">En proceso / envío</p>
              <p className="text-2xl font-semibold text-stone-900 font-mono-num mt-1">
                {
                  clientPortalOrders.filter(
                    (o) =>
                      o.status === 'pending_payment' ||
                      o.status === 'paid' ||
                      o.status === 'preparing' ||
                      o.status === 'shipped'
                  ).length
                }
              </p>
            </div>
          </div>

          <div className="bg-white border border-stone-200 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-stone-900">
                  Ficha de Cliente y Pedidos Realizados
                </h2>
                <p className="text-xs text-stone-500 mt-0.5">
                  {roleInfo.staffName || 'Cliente'}
                  {roleInfo.clientCode ? ` · Código ${roleInfo.clientCode}` : ''}
                  {roleInfo.ruc ? ` · RUC ${roleInfo.ruc}` : ''}
                  {roleInfo.customerPhone ? ` · WhatsApp ${roleInfo.customerPhone}` : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                <input
                  type="search"
                  value={clientOrderSearch}
                  onChange={(e) => setClientOrderSearch(e.target.value)}
                  placeholder="Buscar N° pedido o producto..."
                  className="min-h-[40px] px-3.5 py-2 text-xs border border-stone-200 rounded-xl w-full sm:w-56"
                />
                <select
                  value={clientOrderStatusFilter}
                  onChange={(e) =>
                    setClientOrderStatusFilter(e.target.value as 'all' | OrderStatus)
                  }
                  className="min-h-[40px] px-3 py-2 text-xs border border-stone-200 rounded-xl bg-white"
                >
                  <option value="all">Todos los estados</option>
                  {(Object.keys(ORDER_STATUS_META) as OrderStatus[]).map((st) => (
                    <option key={st} value={st}>
                      {ORDER_STATUS_META[st].label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {loadingClientOrders ? (
              <div className="py-10 text-center text-xs text-stone-500">
                Consultando tus pedidos realizados...
              </div>
            ) : filteredClientPortalOrders.length === 0 ? (
              <div className="py-12 text-center border border-dashed border-stone-200 rounded-xl space-y-3 px-4">
                <ShoppingBag className="w-8 h-8 text-stone-300 mx-auto" />
                <div>
                  <p className="text-sm font-medium text-stone-900">
                    Aún no hay pedidos vinculados a tu usuario
                  </p>
                  <p className="text-xs text-stone-500 mt-1 max-w-md mx-auto">
                    Cuando realices un pedido en el catálogo usando tu WhatsApp, correo o código{' '}
                    {roleInfo.clientCode ? `(${roleInfo.clientCode})` : 'de cliente'}, aparecerá aquí
                    con su estado actualizado.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectManagerPreview(roleInfo.manager?.id || null)}
                  className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Ir al catálogo para hacer un pedido
                </button>
              </div>
            ) : (
              <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl">
                {filteredClientPortalOrders.map((ord) => {
                  const statusMeta =
                    ORDER_STATUS_META[ord.status] || ORDER_STATUS_META.pending_payment;
                  const waPhone = (
                    effectiveManager?.whatsappNumber ||
                    config.whatsappNumber ||
                    ''
                  ).replace(/[^\d]/g, '');
                  const waHref = waPhone
                    ? `https://wa.me/${waPhone}?text=${encodeURIComponent(
                        `Hola, consulto sobre mi pedido ${ord.orderCode} (${formatMoney(
                          ord.totalCents,
                          ord.currency
                        )}).`
                      )}`
                    : null;

                  return (
                    <div
                      key={ord.id}
                      className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num text-sm font-semibold text-stone-900">
                            {ord.orderCode}
                          </span>
                          <span
                            className={`text-[11px] font-semibold px-2 py-0.5 rounded-md ${statusMeta.bgClass} ${statusMeta.textClass}`}
                          >
                            {statusMeta.label}
                          </span>
                          <span className="text-[11px] font-medium text-stone-600 bg-stone-100 px-2 py-0.5 rounded-md">
                            {PAYMENT_STATUS_LABELS[ord.paymentStatus]}
                          </span>
                        </div>
                        <p className="text-xs text-stone-700 truncate">{ord.itemsSummary}</p>
                        <p className="text-[11px] text-stone-500 font-mono-num">
                          {formatDateTime(ord.createdAt)} · {PAYMENT_METHOD_LABELS[ord.paymentMethod]}
                        </p>
                      </div>
                      <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                        <span className="font-mono-num text-sm font-semibold text-stone-900">
                          {formatMoney(ord.totalCents, ord.currency)}
                        </span>
                        {waHref && (
                          <a
                            href={waHref}
                            target="_blank"
                            rel="noreferrer"
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100"
                          >
                            <MessageCircle className="w-3.5 h-3.5" />
                            Consultar
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 1: ORDERS IN REAL TIME (ADMIN / GERENTE) */}
      {!isCliente && activeTab === 'orders' && (
        <div className="space-y-6">
          {/* 4-column KPI strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <div className="bg-white border border-stone-200 rounded-2xl p-4 sm:p-5">
              <p className="text-xs text-stone-500">Pedidos recibidos</p>
              <p className="text-xl sm:text-2xl font-semibold text-stone-900 font-mono-num mt-1 truncate">
                {kpis.totalOrders}
              </p>
            </div>
            <div className="bg-white border border-stone-200 rounded-2xl p-4 sm:p-5">
              <p className="text-xs text-stone-500">Ingresos confirmados</p>
              <p className="text-xl sm:text-2xl font-semibold text-emerald-900 font-mono-num mt-1 truncate">
                {formatMoney(kpis.paidRevenueCents, config.currency)}
              </p>
            </div>
            <div className="bg-white border border-stone-200 rounded-2xl p-4 sm:p-5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-stone-500">Por procesar</p>
                {kpis.newOrdersCount > 0 && (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-300 text-[10px] font-semibold whitespace-nowrap">
                    {kpis.newOrdersCount} {kpis.newOrdersCount === 1 ? 'nuevo' : 'nuevos'}
                  </span>
                )}
              </div>
              <p className="text-xl sm:text-2xl font-semibold text-stone-900 font-mono-num mt-1 truncate">
                {kpis.pendingCount}
              </p>
            </div>
            <div className="bg-white border border-stone-200 rounded-2xl p-4 sm:p-5">
              <p className="text-xs text-stone-500">Entregados</p>
              <p className="text-xl sm:text-2xl font-semibold text-stone-900 font-mono-num mt-1 truncate">
                {kpis.deliveredCount}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Orders Table */}
            <div
              ref={ordersListRef}
              className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl overflow-hidden scroll-mt-20"
            >
              <div className="p-4 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar por pedido, N° cliente, nombre..."
                  className="min-h-[40px] px-3.5 py-2 text-sm sm:text-xs border border-stone-200 rounded-xl w-full sm:w-64 focus:outline-none focus:border-emerald-800"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value as 'all' | 'new' | OrderStatus)}
                    className="min-h-[40px] px-3 py-2 text-sm sm:text-xs border border-stone-200 rounded-xl bg-white text-stone-700"
                  >
                    <option value="all">Todos los estados</option>
                    <option value="new">
                      Pedidos nuevos ({kpis.newOrdersCount})
                    </option>
                    {(Object.keys(ORDER_STATUS_META) as OrderStatus[]).map((st) => (
                      <option key={st} value={st}>
                        {ORDER_STATUS_META[st].label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      if (roleInfo) {
                        if (apiUnavailable || managerToken?.startsWith('vl_')) {
                          void loadFirestoreDashboardRef.current(roleInfo, managerToken || undefined);
                        } else {
                          void fetchAdminDashboardRef.current();
                        }
                      }
                    }}
                    title="Actualizar lista de pedidos"
                    className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-stone-700 bg-stone-50 border border-stone-200 rounded-xl hover:bg-stone-100 transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span>Actualizar</span>
                  </button>
                </div>
              </div>

              {filteredOrders.length === 0 ? (
                <div className="p-10 text-center">
                  <p className="text-sm font-medium text-stone-900">
                    Aún no hay pedidos con este filtro
                  </p>
                  <p className="text-xs text-stone-500 mt-1">
                    Cuando un cliente confirme un pedido en el catálogo aparecerá aquí al instante.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-stone-100">
                  {filteredOrders
                    .filter((order) => Boolean(order?.id))
                    .map((order) => {
                      const meta = ORDER_STATUS_META[order.status];
                      const selected = selectedOrder?.id === order.id;
                      const isNew = isNewOrderRecord(order);
                      const isUnread = unreadOrderIds.has(order.id);
                      const selectOrderForInspector = () => {
                        setSelectedOrder(order);
                        if (typeof window !== 'undefined' && window.innerWidth < 1024) {
                          window.setTimeout(() => {
                            orderInspectorRef.current?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'start',
                            });
                          }, 50);
                        }
                      };
                      return (
                        <div
                          key={order.id}
                          className={`w-full px-4 sm:px-5 py-3.5 sm:py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                            selected
                              ? 'bg-stone-100/80'
                              : isNew || isUnread
                                ? 'bg-emerald-50/45 hover:bg-emerald-50/75 border-l-2 border-l-emerald-700'
                                : 'hover:bg-stone-50'
                          }`}
                        >
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={selectOrderForInspector}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                selectOrderForInspector();
                              }
                            }}
                            className="min-w-0 flex-1 text-left cursor-pointer focus:outline-none"
                          >
                            <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                              <span className="font-mono-num font-semibold text-stone-900">
                                {order.orderCode}
                              </span>
                              {isNew && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-300 text-[10px] font-semibold">
                                  Pedido nuevo
                                </span>
                              )}
                              {order.ticketNumber && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-stone-100 text-stone-700 border border-stone-200 font-mono-num text-[10px] font-semibold">
                                  {order.ticketNumber}
                                </span>
                              )}
                              {order.clientCode && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono-num font-medium text-emerald-900">
                                    {order.clientCode}
                                  </span>
                                </>
                              )}
                              <span aria-hidden="true">·</span>
                              <span className="truncate font-medium text-stone-800">
                                {order.customerName}
                              </span>
                            </div>
                            <p className="text-xs text-stone-500 mt-1 font-mono-num">
                              {order.customerPhone} · {order.items.length} prod. ·{' '}
                              {formatDateTime(order.createdAt)}
                            </p>
                            {order.managerCompany && (
                              <p className="text-[11px] text-emerald-900 mt-0.5 truncate">
                                Gerente: {order.managerCompany} ({order.managerName})
                              </p>
                            )}
                          </div>

                          <div className="flex items-center justify-between sm:flex-col sm:items-end gap-2 shrink-0">
                            <div className="sm:text-right">
                              <p className="text-sm font-semibold text-stone-900 font-mono-num">
                                {formatMoney(order.totalCents, order.currency)}
                              </p>
                              <p className={`text-xs font-medium mt-0.5 ${meta.textClass}`}>
                                {meta.label}
                              </p>
                            </div>
                            {order.status !== 'cancelled' && (
                              <button
                                type="button"
                                onClick={() => handleLoadOrderInCaja(order)}
                                className={`min-h-[34px] inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg transition-colors whitespace-nowrap ${
                                  order.ticketNumber
                                    ? 'bg-white text-stone-800 border border-stone-200 hover:bg-stone-100'
                                    : 'bg-emerald-900 text-white hover:bg-emerald-800'
                                }`}
                              >
                                <Receipt className="w-3.5 h-3.5 shrink-0" />
                                <span>
                                  {order.ticketNumber ? 'Ver ticket' : 'Facturar y generar ticket'}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>

            {/* Order Processing Inspector */}
            <div
              ref={orderInspectorRef}
              className="lg:col-span-5 bg-white border border-stone-200 rounded-2xl p-4 sm:p-6 scroll-mt-20"
            >
              {!selectedOrder ? (
                <div className="py-12 text-center">
                  <p className="text-sm font-medium text-stone-900">
                    Selecciona un pedido para procesarlo
                  </p>
                  <p className="text-xs text-stone-500 mt-1">
                    Podrás revisar los productos, validar el pago y enviar actualizaciones en vivo
                    por push y WhatsApp.
                  </p>
                </div>
              ) : (
                <div className="space-y-5">
                  {isNewOrderRecord(selectedOrder) && (
                    <div className="rounded-xl bg-emerald-50/80 border border-emerald-200 px-3.5 py-2.5 text-xs text-emerald-950">
                      <p className="font-semibold">Pedido nuevo listo para atender</p>
                      <p className="text-[11px] text-emerald-900 mt-0.5">
                        1) Verifica los productos y datos del cliente · 2) Pulsa{' '}
                        <strong>Facturar y generar ticket</strong> para cobrar en Caja · 3) Reenvía
                        el ticket confirmado por WhatsApp.
                      </p>
                    </div>
                  )}
                  <div className="pb-4 border-b border-stone-200 flex items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-xs font-mono-num text-stone-500">
                        <span>
                          {selectedOrder.orderCode}
                          {selectedOrder.clientCode ? ` · Cliente ${selectedOrder.clientCode}` : ''} ·{' '}
                          {formatDateTime(selectedOrder.createdAt)}
                        </span>
                        {isNewOrderRecord(selectedOrder) && (
                          <span className="font-sans inline-flex items-center px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-300 text-[11px] font-semibold">
                            Pedido nuevo
                          </span>
                        )}
                        {selectedOrder.ticketNumber && (
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-stone-100 text-stone-800 border border-stone-200 text-[11px] font-semibold">
                            Ticket {selectedOrder.ticketNumber}
                          </span>
                        )}
                      </div>
                      <h2 className="text-lg font-semibold text-stone-900 mt-0.5">
                        {selectedOrder.customerName}
                      </h2>
                      <p className="text-xs text-stone-600 font-mono-num mt-0.5">
                        WhatsApp: {selectedOrder.customerPhone}
                        {selectedOrder.ruc ? ` · RUC: ${selectedOrder.ruc}` : ''}
                      </p>
                      <p className="text-xs text-stone-600 mt-1">
                        Entrega: {selectedOrder.shippingAddress}
                      </p>
                      {selectedOrder.managerCompany && (
                        <p className="text-xs text-emerald-900 mt-1">
                          Atendido por: {selectedOrder.managerCompany} (
                          {selectedOrder.managerName})
                        </p>
                      )}
                    </div>
                    <span
                      className={`text-xs font-semibold shrink-0 ${
                        ORDER_STATUS_META[selectedOrder.status].textClass
                      }`}
                    >
                      {ORDER_STATUS_META[selectedOrder.status].label}
                    </span>
                  </div>

                  <div className="space-y-2 text-xs">
                    {selectedOrder.items.map((item) => (
                      <div
                        key={item.productId}
                        className="flex items-center justify-between text-stone-700"
                      >
                        <span>
                          {item.quantity}× {item.name}
                        </span>
                        <span className="font-mono-num font-medium">
                          {formatMoney(item.lineTotalCents, selectedOrder.currency)}
                        </span>
                      </div>
                    ))}
                    <div className="pt-2 border-t border-stone-100 flex items-center justify-between text-sm font-semibold text-stone-900">
                      <span>
                        {PAYMENT_METHOD_LABELS[selectedOrder.paymentMethod]} (
                        {PAYMENT_STATUS_LABELS[selectedOrder.paymentStatus]})
                      </span>
                      <span className="font-mono-num">
                        {formatMoney(selectedOrder.totalCents, selectedOrder.currency)}
                      </span>
                    </div>
                  </div>

                  <div className="pt-4 border-t border-stone-200 space-y-3">
                    <label className="block text-xs font-medium text-stone-700">
                      Nota para el cliente (se enviará por notificación push y WhatsApp)
                    </label>
                    <input
                      type="text"
                      value={statusNote}
                      onChange={(e) => setStatusNote(e.target.value)}
                      placeholder="Ej. Guía de envío #9042 o horario estimado"
                      className="w-full min-h-[42px] px-3 py-2 text-base sm:text-xs border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                    />

                    <div className="grid grid-cols-2 gap-2">
                      {(
                        [
                          ['paid', 'Confirmar pago'],
                          ['preparing', 'En preparación'],
                          ['shipped', 'Marcar enviado'],
                          ['delivered', 'Marcar entregado'],
                          ['cancelled', 'Cancelar pedido'],
                        ] as const
                      ).map(([targetStatus, label]) => (
                        <button
                          key={targetStatus}
                          type="button"
                          disabled={updatingOrder || selectedOrder.status === targetStatus}
                          onClick={() => void handleUpdateOrderStatus(selectedOrder, targetStatus)}
                          className={`min-h-[42px] px-3 py-2 text-xs font-medium rounded-xl border transition-colors disabled:opacity-40 ${
                            targetStatus === 'cancelled'
                              ? 'col-span-2 border-rose-200 text-rose-700 hover:bg-rose-50'
                              : 'border-stone-200 text-stone-800 hover:bg-stone-100'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {selectedOrder.status !== 'cancelled' && (
                      <div className="space-y-2">
                        <button
                          type="button"
                          onClick={() => handleLoadOrderInCaja(selectedOrder)}
                          className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
                        >
                          <Receipt className="w-4 h-4 shrink-0" />
                          <span>
                            {selectedOrder.ticketNumber
                              ? `Ver / Reemitir ticket (${selectedOrder.ticketNumber})`
                              : 'Facturar y generar ticket'}
                          </span>
                        </button>
                        {selectedOrder.ticketNumber && (
                          <a
                            href={buildTicketWhatsappUrl(
                              selectedOrder.saleTicket ||
                                buildSaleTicketFromOrder({
                                  order: selectedOrder,
                                  config,
                                  manager:
                                    (selectedOrder.managerId &&
                                      managers.find((m) => m?.id === selectedOrder.managerId)) ||
                                    effectiveManager,
                                  cashierName:
                                    roleInfo.staffName ||
                                    roleInfo.email ||
                                    effectiveManager?.managerName,
                                })
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors"
                          >
                            <MessageCircle className="w-4 h-4 shrink-0" />
                            <span>Reenviar ticket por WhatsApp</span>
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 1b: POS CAJA & SALE TICKET EMISSION */}
      {!isCliente && activeTab === 'cashier' && (
        <PosCashierTicketView
          orders={liveOrders}
          products={products}
          config={config}
          effectiveManager={effectiveManager}
          managers={managers}
          selectedOrderForCaja={cajaOrder}
          preloadNonce={cajaLoadTick}
          whatsappCloudConfigured={integrations.whatsappCloudConfigured}
          cashierName={roleInfo.staffName || roleInfo.email || effectiveManager?.managerName}
          onSelectOrderForCaja={(order) => {
            setCajaOrder(order);
            setCajaLoadTick((prev) => prev + 1);
          }}
          onConfirmCajaCheckout={handleConfirmCajaCheckout}
        />
      )}

      {/* TAB 2: WHATSAPP CATALOG DISPATCHER */}
      {activeTab === 'whatsapp' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-6 bg-white border border-stone-200 rounded-2xl p-6 space-y-5">
            <div>
              <h2 className="text-lg font-semibold text-stone-900">
                Enviar Catálogo Interactivo por WhatsApp
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isSuperAdmin
                  ? 'Elige si envías el catálogo con el número del Administrador General o el de un Gerente para que reciba los pedidos y muestre sus datos de cobro.'
                  : effectiveManager
                    ? `El catálogo incluirá el nombre de ${effectiveManager.companyName}, el número (${effectiveManager.whatsappNumber}) y sus datos de cobro.`
                    : `El catálogo incluirá el nombre de ${config.storeName} y el número (${config.whatsappNumber}).`}
              </p>
            </div>

            <div
              className={`rounded-xl px-3.5 py-2.5 border text-xs flex flex-wrap items-center justify-between gap-2 ${
                integrations.whatsappCloudConfigured
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-stone-50 border-stone-200 text-stone-700'
              }`}
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <MessageCircle className="w-3.5 h-3.5 shrink-0" />
                {integrations.whatsappCloudConfigured
                  ? 'WhatsApp Cloud API activo: los pedidos y catálogos con teléfono se envían automáticamente.'
                  : 'Modo enlace directo (wa.me): configura la API de WhatsApp Cloud para envíos automáticos.'}
              </span>
              {isSuperAdmin && (
                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className="text-xs font-semibold underline hover:opacity-80"
                >
                  {integrations.whatsappCloudConfigured
                    ? 'Ver credenciales'
                    : 'Configurar API'}
                </button>
              )}
            </div>

            <form onSubmit={handleSendWhatsAppCatalog} className="space-y-4">
              {isSuperAdmin && (
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Enviar catálogo en nombre de
                  </label>
                  <select
                    value={waManagerId}
                    onChange={(e) => setWaManagerId(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl bg-white"
                  >
                    <option value="">
                      Administrador General · {config.storeName} ({config.whatsappNumber})
                    </option>
                    {managers
                      .filter((m) => Boolean(m?.id && m.active))
                      .map((mgr) => (
                        <option key={mgr.id} value={mgr.id}>
                          {mgr.companyName} · {mgr.managerName} ({mgr.whatsappNumber})
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Nombre del cliente
                  </label>
                  <input
                    type="text"
                    value={waCustomerName}
                    onChange={(e) => setWaCustomerName(e.target.value)}
                    placeholder="Ej. Carlos Ruiz"
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    WhatsApp del cliente (opcional)
                  </label>
                  <input
                    type="tel"
                    inputMode="tel"
                    value={waCustomerPhone}
                    onChange={(e) => setWaCustomerPhone(e.target.value)}
                    placeholder="+595 981 123 456 (opcional)"
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                  />
                </div>
              </div>

              <div>
                <p className="text-xs font-medium text-stone-700 mb-2">
                  Filtrar productos a destacar (vacío = catálogo completo)
                </p>
                <div className="max-h-52 overflow-y-auto border border-stone-200 rounded-xl divide-y divide-stone-100">
                  {products
                    .filter((p) => Boolean(p?.id))
                    .map((p) => {
                    const checked = waSelectedProductIds.includes(p.id);
                    return (
                      <label
                        key={p.id}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 cursor-pointer hover:bg-stone-50"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              setWaSelectedProductIds((prev) =>
                                e.target.checked
                                  ? [...prev, p.id]
                                  : prev.filter((id) => id !== p.id)
                              );
                            }}
                            className="accent-emerald-900"
                          />
                          <span className="text-xs font-medium text-stone-900 truncate">
                            {p.name}
                          </span>
                        </div>
                        <span className="text-xs font-mono-num text-stone-600 shrink-0">
                          {formatMoney(p.priceCents, p.currency)}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="submit"
                  className="flex-1 inline-flex items-center justify-center gap-2 min-h-[48px] py-2.5 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
                >
                  <Send className="w-4 h-4" />
                  Enviar catálogo
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleCopyText(
                      'wa-direct-catalog-link',
                      buildCustomerOnlyCatalogUrl(
                        isSuperAdmin ? waManagerId || undefined : roleInfo?.manager?.id,
                        waSelectedProductIds
                      )
                    )
                  }
                  className="min-h-[48px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-stone-800 bg-stone-100 border border-stone-200 rounded-xl hover:bg-stone-200 transition-colors whitespace-nowrap"
                >
                  {copiedKey === 'wa-direct-catalog-link' ? (
                    <Check className="w-4 h-4 text-emerald-800" />
                  ) : (
                    <Copy className="w-4 h-4" />
                  )}
                  {copiedKey === 'wa-direct-catalog-link'
                    ? 'Enlace copiado'
                    : 'Copiar enlace solo cliente'}
                </button>
              </div>
              <p className="text-[11px] text-stone-500">
                El enlace enviado abre únicamente el catálogo para clientes (sin acceso a Panel Administrador ni de Gerencia).
              </p>
            </form>

            {waSendResult && (
              <div className="bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-3">
                <p className="text-xs font-medium text-stone-900">
                  {waSendResult.dispatchedViaCloudApi
                    ? 'Mensaje enviado automáticamente vía WhatsApp Cloud API.'
                    : `Mensaje listo (${waSendResult.senderCompany || config.storeName} · ${waSendResult.senderWhatsapp || config.whatsappNumber}). Ábrelo en WhatsApp o copia el enlace:`}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={waSendResult.whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    Abrir en WhatsApp
                  </a>
                  <button
                    type="button"
                    onClick={() => handleCopyText('wa-catalog-link', waSendResult.catalogUrl)}
                    className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-100"
                  >
                    {copiedKey === 'wa-catalog-link' ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedKey === 'wa-catalog-link'
                      ? 'Enlace copiado'
                      : 'Copiar enlace de catálogo'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* WhatsApp Automation Log */}
          <div className="lg:col-span-6 bg-white border border-stone-200 rounded-2xl p-6">
            <h2 className="text-lg font-semibold text-stone-900 mb-1">
              Registro de Automatización WhatsApp
            </h2>
            <p className="text-xs text-stone-500 mb-4">
              Historial en tiempo real de catálogos enviados, confirmaciones y webhooks entrantes.
            </p>
            {liveLogs.length === 0 ? (
              <p className="text-xs text-stone-500 py-10 text-center">
                Aún no hay mensajes registrados en esta sesión.
              </p>
            ) : (
              <div className="divide-y divide-stone-100 max-h-[460px] overflow-y-auto">
                {liveLogs.map((log) => (
                  <div key={log.id} className="py-3.5">
                    <div className="flex items-center justify-between text-xs text-stone-500">
                      <span className="font-medium text-stone-900">
                        {log.direction === 'inbound' ? 'Entrante' : 'Enviado'} ·{' '}
                        {log.customerName || log.phone}
                      </span>
                      <span className="font-mono-num">{formatDateTime(log.timestamp)}</span>
                    </div>
                    <p className="text-xs text-stone-700 mt-1">{log.message}</p>
                    <p className="text-[11px] text-stone-400 mt-0.5 font-mono-num">
                      {log.phone} · Canal: {log.deliveryMode}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: MANAGERS PANEL (SUPER ADMIN CRUD + MANAGER SELF-SERVICE) */}
      {activeTab === 'managers' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Manager Profile (Gerente read-only + imagen/cobros/clave) OR Registration Form (Super Admin) */}
          <div className="lg:col-span-5 bg-white border border-stone-200 rounded-2xl p-6">
            <div className="flex items-center justify-between gap-2 mb-4">
              <div className="flex items-center gap-2">
                {isManager || editingManagerId ? (
                  <Building2 className="w-4 h-4 text-emerald-900" />
                ) : (
                  <UserPlus className="w-4 h-4 text-emerald-900" />
                )}
                <h2 className="text-lg font-semibold text-stone-900">
                  {isManager
                    ? 'Mi Perfil de Empresa y Cobros'
                    : editingManagerId
                      ? 'Editar Gerente'
                      : 'Registrar Nuevo Gerente'}
                </h2>
              </div>
              {isSuperAdmin && editingManagerId && (
                <button
                  type="button"
                  onClick={() => populateManagerForm(null)}
                  className="text-xs font-medium text-stone-500 hover:text-stone-900 underline"
                >
                  Nuevo
                </button>
              )}
            </div>

            <form onSubmit={handleSaveManager} className="space-y-4">
              {isManager ? (
                <>
                  <div className="bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-stone-900">
                        Datos asignados por Administración General
                      </span>
                      <span className="text-[11px] font-mono-num font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-md px-2 py-0.5">
                        N° {effectiveManager?.id || editingManagerId || '—'}
                      </span>
                    </div>

                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      <div className="bg-white border border-stone-200 rounded-lg px-3 py-2">
                        <dt className="text-[11px] text-stone-500">Empresa / Marca</dt>
                        <dd className="font-semibold text-stone-900 mt-0.5 break-words">
                          {effectiveManager?.companyName || mgrCompany || config.storeName}
                        </dd>
                      </div>
                      <div className="bg-white border border-stone-200 rounded-lg px-3 py-2">
                        <dt className="text-[11px] text-stone-500">Gerente titular</dt>
                        <dd className="font-semibold text-stone-900 mt-0.5 break-words">
                          {effectiveManager?.managerName || mgrName || '—'}
                        </dd>
                      </div>
                      <div className="bg-white border border-stone-200 rounded-lg px-3 py-2">
                        <dt className="text-[11px] text-stone-500">WhatsApp de envíos</dt>
                        <dd className="font-mono-num font-semibold text-stone-900 mt-0.5">
                          {effectiveManager?.whatsappNumber || mgrPhone || '—'}
                        </dd>
                      </div>
                      <div className="bg-white border border-stone-200 rounded-lg px-3 py-2">
                        <dt className="text-[11px] text-stone-500">Usuario de acceso</dt>
                        <dd className="font-mono-num font-semibold text-stone-900 mt-0.5">
                          {effectiveManager?.username || mgrUsername
                            ? `@${effectiveManager?.username || mgrUsername}`
                            : 'Acceso Google'}
                        </dd>
                      </div>
                      {(effectiveManager?.companyRuc || mgrRuc) && (
                        <div className="bg-white border border-stone-200 rounded-lg px-3 py-2">
                          <dt className="text-[11px] text-stone-500">RUC de la empresa</dt>
                          <dd className="font-mono-num font-semibold text-stone-900 mt-0.5">
                            {effectiveManager?.companyRuc || mgrRuc}
                          </dd>
                        </div>
                      )}
                      {(effectiveManager?.ownerEmail || mgrEmail) && (
                        <div className="bg-white border border-stone-200 rounded-lg px-3 py-2 sm:col-span-2">
                          <dt className="text-[11px] text-stone-500">Correo Google autorizado</dt>
                          <dd className="font-mono-num font-medium text-stone-900 mt-0.5 break-all">
                            {effectiveManager?.ownerEmail || mgrEmail}
                          </dd>
                        </div>
                      )}
                    </dl>

                    <p className="text-[11px] text-stone-600 leading-relaxed">
                      Para modificar empresa, número de empresa, nombre, RUC, WhatsApp o usuario,
                      comunícate con Administración General.
                    </p>
                  </div>

                  {/* Cambiar imagen */}
                  <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="block text-xs font-semibold text-stone-800">
                        Imagen / Logo de mi empresa
                      </label>
                      {mgrLogoUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            setMgrLogoUrl('');
                            setMgrLogoError(null);
                            if (mgrLogoFileInputRef.current) mgrLogoFileInputRef.current.value = '';
                          }}
                          className="text-[11px] font-medium text-stone-600 hover:text-stone-900 underline"
                        >
                          Usar logo predeterminado
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-3">
                      <img
                        src={
                          resolveAssetUrl(mgrLogoUrl || effectiveManager?.logoUrl || config.logoUrl) ||
                          '/brand-logo.png'
                        }
                        alt={effectiveManager?.companyName || 'Logo de la empresa'}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.src = '/brand-logo.png';
                        }}
                        className="w-14 h-14 object-contain rounded-xl bg-white border border-stone-200 p-1 shrink-0"
                      />
                      <div className="flex-1 min-w-0 space-y-2">
                        <input
                          ref={mgrLogoFileInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          onChange={(e) =>
                            void handleLogoFileUpload({
                              file: e.target.files?.[0],
                              onSuccess: (url) => setMgrLogoUrl(url),
                              onError: (msg) => setMgrLogoError(msg),
                              setLoading: setUploadingMgrLogo,
                            })
                          }
                          className="sr-only"
                        />
                        <button
                          type="button"
                          disabled={uploadingMgrLogo}
                          onClick={() => mgrLogoFileInputRef.current?.click()}
                          className="w-full min-h-[40px] inline-flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-semibold text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-100 disabled:opacity-50"
                        >
                          <Upload className="w-3.5 h-3.5 text-emerald-900 shrink-0" />
                          <span>
                            {uploadingMgrLogo ? 'Subiendo imagen...' : 'Cambiar imagen'}
                          </span>
                        </button>
                        <input
                          type="text"
                          value={mgrLogoUrl.startsWith('data:image/') ? '' : mgrLogoUrl}
                          onChange={(e) => {
                            setMgrLogoError(null);
                            setMgrLogoUrl(e.target.value);
                          }}
                          placeholder={
                            mgrLogoUrl.startsWith('data:image/')
                              ? 'Imagen cargada desde dispositivo (lista para guardar)'
                              : 'O pega URL HTTPS de tu imagen'
                          }
                          className="w-full min-h-[38px] px-3 py-1.5 text-xs bg-white border border-stone-200 rounded-lg font-mono-num"
                        />
                      </div>
                    </div>
                    {mgrLogoUrl.startsWith('data:image/') && (
                      <p className="text-[11px] font-medium text-emerald-800">
                        Imagen optimizada y lista para guardar.
                      </p>
                    )}
                    {mgrLogoError && <p className="text-xs text-rose-700">{mgrLogoError}</p>}
                  </div>

                  {/* Cambiar clave */}
                  <div className="pt-3 border-t border-stone-200 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-stone-900">
                        <KeyRound className="w-4 h-4 text-emerald-900" />
                        <span>Clave / PIN de acceso</span>
                      </div>
                      {effectiveManager?.username && !showManagerChangePin && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowManagerChangePin(true);
                            setMgrPassword('');
                          }}
                          className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          Cambiar clave
                        </button>
                      )}
                    </div>

                    {!effectiveManager?.username ? (
                      <p className="text-[11px] text-stone-500">
                        Tu acceso actual es por Google. Para habilitar ingreso por usuario y clave,
                        solicita un usuario a Administración General.
                      </p>
                    ) : showManagerChangePin ? (
                      <div className="space-y-2 bg-stone-50 border border-stone-200 rounded-xl p-3">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-medium text-stone-700">
                            Nueva clave / PIN (mín. 4 caracteres)
                          </label>
                          <button
                            type="button"
                            onClick={() => {
                              setShowManagerChangePin(false);
                              setMgrPassword('');
                            }}
                            className="text-[11px] font-medium text-stone-500 hover:text-stone-900 underline"
                          >
                            Cancelar
                          </button>
                        </div>
                        <div className="relative">
                          <input
                            type={showMgrFormPass ? 'text' : 'password'}
                            minLength={4}
                            maxLength={64}
                            value={mgrPassword}
                            onChange={(e) => setMgrPassword(e.target.value)}
                            placeholder="Ingresa tu nueva clave / PIN"
                            className="w-full min-h-[42px] pl-3.5 pr-11 py-2 text-sm bg-white border border-stone-200 rounded-xl font-mono-num"
                          />
                          <button
                            type="button"
                            onClick={() => setShowMgrFormPass((prev) => !prev)}
                            aria-label={showMgrFormPass ? 'Ocultar clave' : 'Mostrar clave'}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
                          >
                            {showMgrFormPass ? (
                              <EyeOff className="w-4 h-4" />
                            ) : (
                              <Eye className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-[11px] text-stone-500">
                        Usuario asignado:{' '}
                        <span className="font-mono-num font-semibold text-stone-700">
                          @{effectiveManager.username}
                        </span>
                        . Presiona <strong>Cambiar clave</strong> si deseas actualizar tu PIN.
                      </p>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Nombre del gerente *
                      </label>
                      <input
                        type="text"
                        required
                        minLength={2}
                        maxLength={120}
                        value={mgrName}
                        onChange={(e) => setMgrName(e.target.value)}
                        placeholder="Ej. Carlos Mendoza"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Teléfono WhatsApp de envíos *
                      </label>
                      <input
                        type="tel"
                        inputMode="tel"
                        required
                        minLength={7}
                        maxLength={24}
                        value={mgrPhone}
                        onChange={(e) => setMgrPhone(e.target.value)}
                        placeholder="+595981234567"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Nombre de la empresa / marca *
                      </label>
                      <input
                        type="text"
                        required
                        minLength={2}
                        maxLength={120}
                        value={mgrCompany}
                        onChange={(e) => setMgrCompany(e.target.value)}
                        placeholder="Ej. Dakar Repuestos Sur"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                      />
                      <p className="text-[11px] text-stone-500 mt-1">
                        Reemplaza a «{config.storeName}» en el encabezado y catálogo del gerente.
                      </p>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        RUC de la empresa
                      </label>
                      <input
                        type="text"
                        maxLength={32}
                        value={mgrRuc}
                        onChange={(e) => setMgrRuc(e.target.value)}
                        placeholder="Ej. 80098765-4"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                      />
                    </div>
                  </div>

                  <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="block text-xs font-medium text-stone-700">
                        Logo de la empresa (opcional)
                      </label>
                      {mgrLogoUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            setMgrLogoUrl('');
                            setMgrLogoError(null);
                            if (mgrLogoFileInputRef.current) mgrLogoFileInputRef.current.value = '';
                          }}
                          className="text-[11px] font-medium text-stone-600 hover:text-stone-900 underline"
                        >
                          Usar logo predeterminado
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-3">
                      <img
                        src={resolveAssetUrl(mgrLogoUrl || config.logoUrl) || '/brand-logo.png'}
                        alt={mgrCompany || 'Logo de la empresa'}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.src = '/brand-logo.png';
                        }}
                        className="w-14 h-14 object-contain rounded-xl bg-white border border-stone-200 p-1 shrink-0"
                      />
                      <div className="flex-1 min-w-0 space-y-2">
                        <input
                          ref={mgrLogoFileInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          onChange={(e) =>
                            void handleLogoFileUpload({
                              file: e.target.files?.[0],
                              onSuccess: (url) => setMgrLogoUrl(url),
                              onError: (msg) => setMgrLogoError(msg),
                              setLoading: setUploadingMgrLogo,
                            })
                          }
                          className="sr-only"
                        />
                        <button
                          type="button"
                          disabled={uploadingMgrLogo}
                          onClick={() => mgrLogoFileInputRef.current?.click()}
                          className="w-full min-h-[40px] inline-flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-100 disabled:opacity-50"
                        >
                          <Upload className="w-3.5 h-3.5 text-emerald-900 shrink-0" />
                          <span>
                            {uploadingMgrLogo
                              ? 'Subiendo logo...'
                              : 'Subir logo desde dispositivo (JPG, PNG, WebP)'}
                          </span>
                        </button>
                        <input
                          type="text"
                          value={mgrLogoUrl.startsWith('data:image/') ? '' : mgrLogoUrl}
                          onChange={(e) => {
                            setMgrLogoError(null);
                            setMgrLogoUrl(e.target.value);
                          }}
                          placeholder={
                            mgrLogoUrl.startsWith('data:image/')
                              ? 'Logo cargado desde dispositivo (listo para guardar)'
                              : 'O pega URL HTTPS del logo (vacío = predeterminado)'
                          }
                          className="w-full min-h-[38px] px-3 py-1.5 text-xs bg-white border border-stone-200 rounded-lg font-mono-num"
                        />
                      </div>
                    </div>
                    {mgrLogoUrl.startsWith('data:image/') && (
                      <p className="text-[11px] font-medium text-emerald-800">
                        Imagen optimizada y lista para guardarse con este gerente.
                      </p>
                    )}
                    {mgrLogoError && <p className="text-xs text-rose-700">{mgrLogoError}</p>}
                  </div>

                  <div className="pt-3 border-t border-stone-200 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-stone-900">
                        <KeyRound className="w-4 h-4 text-emerald-900" />
                        <span>Acceso del Gerente (Google y Usuario / PIN)</span>
                      </div>
                      {mgrHasPassword && (
                        <span className="text-[11px] font-medium text-emerald-800">
                          PIN / Clave configurada
                        </span>
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Email Google del gerente {!mgrUsername.trim() ? '*' : '(opcional)'}
                      </label>
                      <input
                        type="email"
                        name="mgr-google-email"
                        autoComplete="off"
                        required={!mgrUsername.trim()}
                        maxLength={254}
                        value={mgrEmail}
                        onChange={(e) => setMgrEmail(e.target.value)}
                        placeholder="gerente@gmail.com"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                      />
                      <p className="text-[11px] text-stone-500 mt-1">
                        Se guarda en <span className="font-mono-num">licencias</span> y{' '}
                        <span className="font-mono-num">managerAccess</span> para iniciar sesión con «Continuar con Google».
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-stone-700 mb-1">
                          Usuario de acceso {!mgrEmail.trim() ? '*' : '(opcional)'}
                        </label>
                        <input
                          type="text"
                          name="mgr-access-username"
                          autoComplete="off"
                          required={!mgrEmail.trim()}
                          minLength={3}
                          maxLength={40}
                          pattern="[a-zA-Z0-9._-]+"
                          value={mgrUsername}
                          onChange={(e) => setMgrUsername(e.target.value.toLowerCase())}
                          placeholder="ej. carlos.sur"
                          className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                        />
                      </div>
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="block text-xs font-medium text-stone-700">
                            {editingManagerId && mgrHasPassword
                              ? 'Nuevo PIN / clave (opcional)'
                              : Boolean(mgrUsername.trim())
                                ? 'PIN / clave de acceso *'
                                : 'PIN / clave (opcional)'}
                          </label>
                          <button
                            type="button"
                            onClick={handleGenerateSuggestedPassword}
                            className="text-[11px] font-medium text-emerald-900 hover:underline"
                          >
                            Sugerir PIN/clave
                          </button>
                        </div>
                        <div className="relative">
                          <input
                            type={showMgrFormPass ? 'text' : 'password'}
                            name="mgr-access-password"
                            autoComplete="new-password"
                            required={
                              Boolean(mgrUsername.trim()) && (!editingManagerId || !mgrHasPassword)
                            }
                            minLength={4}
                            maxLength={128}
                            value={mgrPassword}
                            onChange={(e) => setMgrPassword(e.target.value)}
                            placeholder={
                              editingManagerId && mgrHasPassword
                                ? 'Dejar vacío para mantener'
                                : 'Mín. 4 caracteres'
                            }
                            className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                          />
                          <button
                            type="button"
                            onClick={() => setShowMgrFormPass((prev) => !prev)}
                            aria-label={showMgrFormPass ? 'Ocultar PIN' : 'Mostrar PIN'}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
                          >
                            {showMgrFormPass ? (
                              <EyeOff className="w-4 h-4" />
                            ) : (
                              <Eye className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {/* Datos de cobro */}
              <div className="pt-3 border-t border-stone-200 space-y-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-stone-900">
                  <Landmark className="w-4 h-4 text-emerald-900" />
                  <span>Datos de cobro (Alias y Cuenta Bancaria)</span>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Alias de transferencia (SIPAP / Billetera / Celular)
                  </label>
                  <input
                    type="text"
                    maxLength={120}
                    value={mgrAlias}
                    onChange={(e) => setMgrAlias(e.target.value)}
                    placeholder="Ej. 0981234567 o dakar.sur"
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Banco o financiera
                    </label>
                    <input
                      type="text"
                      maxLength={80}
                      value={mgrBankName}
                      onChange={(e) => setMgrBankName(e.target.value)}
                      placeholder="Ej. Banco Itaú / ueno"
                      className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Número de cuenta bancaria
                    </label>
                    <input
                      type="text"
                      maxLength={60}
                      value={mgrBankAccount}
                      onChange={(e) => setMgrBankAccount(e.target.value)}
                      placeholder="Ej. 700123456"
                      className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Titular de la cuenta
                  </label>
                  <input
                    type="text"
                    maxLength={120}
                    value={mgrBankHolder}
                    onChange={(e) => setMgrBankHolder(e.target.value)}
                    placeholder="Nombre o Razón Social del titular"
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                  />
                </div>
              </div>

              {isSuperAdmin && (
                <label className="flex items-center gap-2.5 text-xs text-stone-700 pt-1">
                  <input
                    type="checkbox"
                    checked={mgrActive}
                    onChange={(e) => setMgrActive(e.target.checked)}
                    className="accent-emerald-900"
                  />
                  <span>Gerente activo para enviar catálogos y recibir pedidos</span>
                </label>
              )}

              {isManager && managerProfileFeedback && (
                <div
                  className={`rounded-xl border px-3.5 py-2.5 text-xs font-medium ${
                    managerProfileFeedback.type === 'success'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                      : 'border-rose-200 bg-rose-50 text-rose-900'
                  }`}
                >
                  {managerProfileFeedback.text}
                </div>
              )}

              <button
                type="submit"
                disabled={savingManager}
                className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
              >
                {savingManager
                  ? 'Guardando...'
                  : isManager
                    ? 'Guardar cambios'
                    : editingManagerId
                      ? 'Guardar cambios de gerencia'
                      : 'Registrar gerente'}
              </button>
            </form>
          </div>

          {/* Right Column: Managers List (Super Admin) OR Catalog Link + Client Management (Gerente) */}
          {isManager ? (
            <div className="lg:col-span-7 space-y-6">
              {/* Gerente's Own WhatsApp Catalog Link (always visible for Gerente, never shows "no hay gerentes") */}
              {effectiveManager?.id && (
                <div className="bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={
                          resolveAssetUrl(effectiveManager.logoUrl || config.logoUrl) ||
                          '/brand-logo.png'
                        }
                        alt={effectiveManager.companyName}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.src = '/brand-logo.png';
                        }}
                        className="w-12 h-12 object-contain rounded-xl bg-stone-50 border border-stone-200 p-1 shrink-0"
                      />
                      <div className="min-w-0">
                        <h2 className="text-lg font-semibold text-stone-900 truncate">
                          Tu enlace de catálogo WhatsApp
                        </h2>
                        <p className="text-xs text-stone-500 font-mono-num truncate">
                          {effectiveManager.companyName} · {effectiveManager.whatsappNumber}
                          {effectiveManager.companyRuc ? ` · RUC ${effectiveManager.companyRuc}` : ''}
                        </p>
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg self-start sm:self-center">
                      Titular activo
                    </span>
                  </div>

                  <div className="space-y-2">
                    <div>
                      <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider mb-1">
                        Enlace externo: Solo Catálogo
                      </p>
                      <div className="bg-stone-50 border border-stone-200 rounded-xl p-3 text-xs font-mono-num text-stone-700 break-all select-all">
                        {buildManagerCatalogUrl(effectiveManager.id)}
                      </div>
                    </div>
                    <div>
                      <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider mb-1">
                        Enlace externo: Solo Panel Cliente
                      </p>
                      <div className="bg-stone-50 border border-stone-200 rounded-xl p-3 text-xs font-mono-num text-stone-700 break-all select-all">
                        {buildManagerClientPortalUrl(effectiveManager.id)}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyText(
                          `mgr-self-link-${effectiveManager.id}`,
                          buildManagerCatalogUrl(effectiveManager.id)
                        )
                      }
                      className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100"
                    >
                      {copiedKey === `mgr-self-link-${effectiveManager.id}` ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedKey === `mgr-self-link-${effectiveManager.id}`
                        ? 'Catálogo copiado'
                        : 'Copiar Solo Catálogo'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyText(
                          `mgr-self-client-portal-${effectiveManager.id}`,
                          buildManagerClientPortalUrl(effectiveManager.id)
                        )
                      }
                      className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-50"
                    >
                      {copiedKey === `mgr-self-client-portal-${effectiveManager.id}` ? (
                        <Check className="w-3.5 h-3.5 text-emerald-800" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedKey === `mgr-self-client-portal-${effectiveManager.id}`
                        ? 'Panel Cliente copiado'
                        : 'Copiar Panel Cliente'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectManagerPreview(effectiveManager.id)}
                      className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-stone-700 border border-stone-200 rounded-xl hover:bg-stone-50"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Ver mi catálogo como cliente
                    </button>
                  </div>
                </div>
              )}

              {/* Gerente Clientes & Personal Management */}
              <div className="bg-white border border-stone-200 rounded-2xl p-6 space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold text-stone-900">
                      {managerStaffTabRole === 'personal'
                        ? editingClientId
                          ? 'Editar Personal'
                          : 'Crear Personal (Usuario y Contraseña)'
                        : editingClientId
                          ? 'Editar Cliente'
                          : 'Crear Cliente (Usuario y Contraseña)'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-0.5">
                      {managerStaffTabRole === 'personal'
                        ? 'Registra a tu personal de sucursal. Podrá ingresar en la solapa PERSONAL del Panel Admin para gestionar pedidos, Caja y WhatsApp.'
                        : 'Crea usuarios y contraseñas para tus clientes. Podrán ingresar en el Panel Cliente externo y verificar el estado de sus pedidos realizados.'}
                    </p>
                  </div>
                  <div className="inline-flex items-center gap-1 p-1 bg-stone-100 border border-stone-200 rounded-xl self-start">
                    <button
                      type="button"
                      onClick={() => {
                        setManagerStaffTabRole('cliente');
                        populateClientForm(null);
                      }}
                      className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                        managerStaffTabRole === 'cliente'
                          ? 'bg-emerald-900 text-white'
                          : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      Clientes ({totalManagerClientsCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setManagerStaffTabRole('personal');
                        populateClientForm(null);
                      }}
                      className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                        managerStaffTabRole === 'personal'
                          ? 'bg-emerald-900 text-white'
                          : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      Personal ({personalStaffList.length})
                    </button>
                  </div>
                </div>

                {editingClientId && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => populateClientForm(null)}
                      className="text-xs font-medium text-stone-500 hover:text-stone-900 underline"
                    >
                      {managerStaffTabRole === 'personal' ? 'Nuevo integrante' : 'Nuevo cliente'}
                    </button>
                  </div>
                )}

                <form
                  ref={clientFormRef}
                  onSubmit={handleSaveClientUser}
                  autoComplete="off"
                  className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-stone-50 border border-stone-200 rounded-xl p-4"
                >
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      {managerStaffTabRole === 'personal'
                        ? 'Nombre del personal *'
                        : 'Nombre del cliente *'}
                    </label>
                    <input
                      type="text"
                      required
                      minLength={2}
                      value={staffNameInput}
                      onChange={(e) => setStaffNameInput(e.target.value)}
                      placeholder={
                        managerStaffTabRole === 'personal'
                          ? 'Ej. Lucas Benítez'
                          : 'Ej. María González'
                      }
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      {managerStaffTabRole === 'personal'
                        ? 'WhatsApp del personal'
                        : 'WhatsApp del cliente'}
                    </label>
                    <input
                      type="tel"
                      inputMode="tel"
                      value={clientPhoneInput}
                      onChange={(e) => setClientPhoneInput(e.target.value)}
                      placeholder="+595981234567"
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                    />
                  </div>
                  <div className={managerStaffTabRole === 'personal' ? 'sm:col-span-2' : ''}>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      {managerStaffTabRole === 'personal'
                        ? 'CI / Cargo (opcional)'
                        : 'RUC / CI (para cruzar pedidos)'}
                    </label>
                    <input
                      type="text"
                      value={clientRucInput}
                      onChange={(e) => setClientRucInput(e.target.value)}
                      placeholder={
                        managerStaffTabRole === 'personal'
                          ? 'Ej. Cajero / Ventas'
                          : 'Ej. 4512345-0'
                      }
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                    />
                  </div>
                  {managerStaffTabRole === 'cliente' && (
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-xs font-medium text-stone-700">
                          N° Cliente (opcional)
                        </label>
                        <button
                          type="button"
                          onClick={handleGenerateClientCode}
                          className="text-[11px] font-medium text-emerald-900 hover:underline"
                        >
                          Generar N° CLI
                        </button>
                      </div>
                      <input
                        type="text"
                        value={clientCodeInput}
                        onChange={(e) => setClientCodeInput(e.target.value.toUpperCase())}
                        placeholder="CLI-ABC123"
                        className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                      />
                    </div>
                  )}
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Usuario de acceso {!staffEmailInput.trim() ? '*' : '(opcional)'}
                    </label>
                    <input
                      id={`mgr-staff-${managerStaffTabRole}-user`}
                      name={`mgr_staff_${managerStaffTabRole}_user`}
                      type="text"
                      required={!staffEmailInput.trim()}
                      minLength={3}
                      maxLength={40}
                      pattern="[a-zA-Z0-9._-]+"
                      autoComplete="off"
                      value={staffUserInput}
                      onChange={(e) => setStaffUserInput(e.target.value.toLowerCase())}
                      placeholder={
                        managerStaffTabRole === 'personal' ? 'ej. lucas.caja' : 'ej. maria.cli'
                      }
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-medium text-stone-700">
                        Contraseña / PIN {staffUserInput.trim() ? '*' : ''}
                      </label>
                      <button
                        type="button"
                        onClick={handleGenerateSuggestedClientPin}
                        className="text-[11px] font-medium text-emerald-900 hover:underline"
                      >
                        Sugerir clave
                      </button>
                    </div>
                    <div className="relative">
                      <input
                        id={`mgr-staff-${managerStaffTabRole}-pin`}
                        name={`mgr_staff_${managerStaffTabRole}_pin`}
                        type={showClientFormPin ? 'text' : 'password'}
                        required={Boolean(staffUserInput.trim()) && !editingClientId}
                        minLength={4}
                        maxLength={64}
                        autoComplete="new-password"
                        value={staffPinInput}
                        onChange={(e) => setStaffPinInput(e.target.value)}
                        placeholder={editingClientId ? 'Dejar vacío o cambiar' : 'Mín. 4 caracteres'}
                        className="w-full min-h-[42px] pl-3 pr-10 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                      />
                      <button
                        type="button"
                        onClick={() => setShowClientFormPin((prev) => !prev)}
                        aria-label={showClientFormPin ? 'Ocultar clave' : 'Mostrar clave'}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-stone-700"
                      >
                        {showClientFormPin ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      {managerStaffTabRole === 'personal'
                        ? 'Correo Google del personal (opcional)'
                        : 'Correo Google del cliente (opcional)'}
                    </label>
                    <input
                      type="email"
                      value={staffEmailInput}
                      onChange={(e) => setStaffEmailInput(e.target.value)}
                      placeholder={
                        managerStaffTabRole === 'personal'
                          ? 'personal@gmail.com'
                          : 'cliente@gmail.com'
                      }
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                    />
                  </div>
                  {clientFormFeedback && (
                    <div
                      className={`sm:col-span-2 rounded-xl border px-3.5 py-3 text-xs space-y-2 ${
                        clientFormFeedback.type === 'success'
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                          : 'border-rose-200 bg-rose-50 text-rose-900'
                      }`}
                    >
                      <p className="font-medium leading-relaxed">{clientFormFeedback.text}</p>
                      {clientFormFeedback.needsGoogleAuth && (
                        <button
                          type="button"
                          disabled={connectingGoogleForClient}
                          onClick={() => void handleConnectGoogleForClientSave()}
                          className="min-h-[38px] inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-semibold text-white bg-stone-900 rounded-lg hover:bg-stone-800 disabled:opacity-50"
                        >
                          <ShieldCheck className="w-4 h-4 shrink-0" />
                          <span>
                            {connectingGoogleForClient
                              ? 'Conectando Google...'
                              : `Conectar Google de Gerente y guardar ${managerStaffTabRole}`}
                          </span>
                        </button>
                      )}
                    </div>
                  )}

                  <div className="sm:col-span-2 flex flex-col sm:flex-row gap-2.5">
                    <button
                      type="submit"
                      disabled={savingStaffUser}
                      className="flex-1 min-h-[44px] px-4 py-2.5 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
                    >
                      {savingStaffUser
                        ? 'Guardando...'
                        : managerStaffTabRole === 'personal'
                          ? editingClientId
                            ? 'Guardar cambios del personal'
                            : 'Registrar Personal'
                          : editingClientId
                            ? 'Guardar cambios del cliente'
                            : 'Crear Cliente con acceso'}
                    </button>
                    {(() => {
                      const hasFormDraft = Boolean(
                        staffNameInput.trim() &&
                          (staffUserInput.trim() ||
                            staffEmailInput.trim() ||
                            (managerStaffTabRole === 'cliente' && clientCodeInput.trim()))
                      );
                      const matchingSaved =
                        lastSavedClientShare && lastSavedClientShare.role === managerStaffTabRole
                          ? lastSavedClientShare
                          : null;
                      const shareSource = hasFormDraft
                        ? {
                            nombre: staffNameInput.trim(),
                            username: staffUserInput.trim().replace(/^@+/, '').toLowerCase(),
                            accessPin: staffPinInput.trim(),
                            whatsappNumber: clientPhoneInput.trim(),
                            clientCode: clientCodeInput.trim().toUpperCase(),
                            email: staffEmailInput.trim().toLowerCase(),
                            empresa:
                              effectiveManager?.companyName ||
                              roleInfo?.staffEmpresa ||
                              config.storeName,
                            managerId: effectiveManager?.id,
                          }
                        : matchingSaved;

                      if (!shareSource) {
                        return (
                          <button
                            type="button"
                            onClick={() => {
                              const msg =
                                managerStaffTabRole === 'personal'
                                  ? 'Completa el nombre, usuario y contraseña del personal para enviar sus datos por WhatsApp.'
                                  : 'Completa el nombre, usuario y contraseña del cliente (o crea el cliente) para enviar sus datos por WhatsApp.';
                              setActionBanner(msg);
                              setClientFormFeedback({ type: 'error', text: msg });
                            }}
                            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 whitespace-nowrap"
                          >
                            <MessageCircle className="w-4 h-4 shrink-0" />
                            <span>Enviar datos por WhatsApp</span>
                          </button>
                        );
                      }

                      const shareData =
                        managerStaffTabRole === 'personal'
                          ? buildPersonalWhatsappShareData(shareSource)
                          : buildClientWhatsappShareData(shareSource);
                      return (
                        <a
                          href={shareData.whatsappUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 whitespace-nowrap"
                        >
                          <MessageCircle className="w-4 h-4 shrink-0" />
                          <span>Enviar datos por WhatsApp</span>
                        </a>
                      );
                    })()}
                  </div>
                </form>

                {lastSavedClientShare && lastSavedClientShare.role === managerStaffTabRole && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-3">
                    {(() => {
                      const isPersonalShare = lastSavedClientShare.role === 'personal';
                      const share = isPersonalShare
                        ? buildPersonalWhatsappShareData(lastSavedClientShare)
                        : buildClientWhatsappShareData(lastSavedClientShare);
                      return (
                        <>
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <p className="text-xs font-semibold text-emerald-950">
                                {isPersonalShare ? 'Personal listo' : 'Cliente listo'}:{' '}
                                {lastSavedClientShare.nombre}
                              </p>
                              <p className="text-[11px] text-emerald-900/80 mt-0.5">
                                {isPersonalShare
                                  ? 'Envía por WhatsApp sus credenciales para ingresar en la solapa PERSONAL del Panel Admin.'
                                  : 'Envía por WhatsApp sus credenciales y el enlace directo al Panel Cliente.'}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => setLastSavedClientShare(null)}
                              aria-label="Cerrar resumen de envío"
                              className="text-emerald-800/70 hover:text-emerald-950 p-1"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>

                          <div className="bg-white border border-emerald-200/80 rounded-lg px-3 py-2 text-[11px] font-mono-num text-stone-700 break-all space-y-1">
                            <div>
                              <span className="text-stone-500">
                                {isPersonalShare ? 'Panel Admin:' : 'Panel Cliente:'}
                              </span>{' '}
                              {share.panelUrl}
                            </div>
                            {lastSavedClientShare.username && (
                              <div>
                                <span className="text-stone-500">Usuario:</span> @
                                {lastSavedClientShare.username}
                                {lastSavedClientShare.accessPin
                                  ? ` · Clave: ${lastSavedClientShare.accessPin}`
                                  : ''}
                              </div>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={share.whatsappUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800"
                            >
                              <MessageCircle className="w-3.5 h-3.5" />
                              Enviar datos de {lastSavedClientShare.nombre} por WhatsApp
                            </a>
                            <button
                              type="button"
                              onClick={() =>
                                handleCopyText('last-saved-cli-share', share.message)
                              }
                              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-emerald-950 bg-white border border-emerald-200 rounded-xl hover:bg-emerald-50"
                            >
                              {copiedKey === 'last-saved-cli-share' ? (
                                <Check className="w-3.5 h-3.5" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              {copiedKey === 'last-saved-cli-share'
                                ? 'Datos y link copiados'
                                : 'Copiar datos y link'}
                            </button>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                )}

                {managerStaffTabRole === 'cliente' ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between text-xs">
                      <h3 className="font-semibold text-stone-900">
                        Clientes registrados ({totalManagerClientsCount})
                      </h3>
                      <span className="text-stone-500">Acceso externo Panel Cliente y Catálogo</span>
                    </div>

                    {totalManagerClientsCount === 0 ? (
                      <div className="py-8 text-center border border-dashed border-stone-200 rounded-xl px-4">
                        <p className="text-xs font-medium text-stone-800">
                          Aún no hay clientes registrados
                        </p>
                        <p className="text-[11px] text-stone-500 mt-1">
                          Cuando un cliente envíe un pedido desde el catálogo o cuando lo crees
                          arriba con usuario y contraseña, aparecerá aquí.
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {managerClients.length > 0 && (
                          <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl">
                            {managerClients.map((u) => {
                              const clientShare = buildClientWhatsappShareData({
                                ...u,
                                empresa:
                                  u.empresa ||
                                  effectiveManager?.companyName ||
                                  roleInfo?.staffEmpresa ||
                                  config.storeName,
                                managerId: u.managerId || effectiveManager?.id,
                              });
                              return (
                                <div key={u.id} className="p-3.5 space-y-2 text-xs">
                                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                    <div className="min-w-0">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-semibold text-stone-900">{u.nombre}</span>
                                        {u.clientCode && (
                                          <span className="font-mono-num text-[10px] font-semibold px-2 py-0.5 rounded bg-stone-100 text-stone-700">
                                            {u.clientCode}
                                          </span>
                                        )}
                                        <span
                                          className={`font-medium ${
                                            u.activa ? 'text-emerald-800' : 'text-rose-700'
                                          }`}
                                        >
                                          {u.activa ? 'Activo' : 'Pausado'}
                                        </span>
                                      </div>
                                      <p className="text-stone-500 font-mono-num mt-0.5">
                                        {u.whatsappNumber ? `WhatsApp: ${u.whatsappNumber}` : ''}
                                        {u.whatsappNumber && u.ruc ? ' · ' : ''}
                                        {u.ruc ? `RUC ${u.ruc}` : ''}
                                        {(u.whatsappNumber || u.ruc) && u.email ? ' · ' : ''}
                                        {u.email || ''}
                                      </p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                      <a
                                        href={clientShare.whatsappUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-lg font-semibold hover:bg-emerald-100"
                                      >
                                        <MessageCircle className="w-3.5 h-3.5" />
                                        Enviar por WhatsApp
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => populateClientForm(u)}
                                        className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 bg-stone-100 text-stone-700 rounded-lg font-medium hover:bg-stone-200"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                        Editar
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleToggleClientUser(u)}
                                        className="min-h-[34px] px-2.5 py-1 border border-stone-200 rounded-lg font-medium text-stone-700 hover:bg-stone-50"
                                      >
                                        {u.activa ? 'Pausar' : 'Activar'}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleDeleteClientUser(u)}
                                        aria-label={`Eliminar ${u.nombre}`}
                                        className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-stone-100"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                      </button>
                                    </div>
                                  </div>

                                  {(u.username || u.accessPin) && (
                                    <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5">
                                      <span className="inline-flex items-center gap-1 text-stone-700">
                                        <KeyRound className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                                        Usuario:{' '}
                                        <strong className="font-mono-num text-stone-900">
                                          @{u.username}
                                        </strong>
                                      </span>
                                      <span className="text-stone-300">·</span>
                                      <span className="inline-flex items-center gap-1 text-stone-700">
                                        Clave:{' '}
                                        {u.accessPin ? (
                                          <span className="font-mono-num font-semibold text-stone-900 bg-white border border-stone-200 rounded px-1.5 py-0.5">
                                            {revealedClientPins[u.id] ? u.accessPin : '••••••'}
                                          </span>
                                        ) : (
                                          <span className="text-stone-400 italic">Oculta</span>
                                        )}
                                      </span>
                                      {u.accessPin && (
                                        <>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setRevealedClientPins((prev) => ({
                                                ...prev,
                                                [u.id]: !prev[u.id],
                                              }))
                                            }
                                            className="inline-flex items-center gap-1 text-[11px] font-medium text-stone-600 hover:text-stone-900 px-1.5 py-0.5 rounded hover:bg-stone-200/70"
                                          >
                                            {revealedClientPins[u.id] ? (
                                              <>
                                                <EyeOff className="w-3.5 h-3.5" />
                                                Ocultar
                                              </>
                                            ) : (
                                              <>
                                                <Eye className="w-3.5 h-3.5" />
                                                Ver
                                              </>
                                            )}
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              handleCopyText(`cli-creds-${u.id}`, clientShare.message)
                                            }
                                            className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-900 hover:underline px-1.5 py-0.5"
                                          >
                                            {copiedKey === `cli-creds-${u.id}` ? (
                                              <>
                                                <Check className="w-3 h-3" />
                                                Copiado
                                              </>
                                            ) : (
                                              <>
                                                <Copy className="w-3 h-3" />
                                                Copiar acceso y link
                                              </>
                                            )}
                                          </button>
                                        </>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {catalogCustomersForManager.length > 0 && (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-600">
                              <span className="font-semibold text-stone-800">
                                Clientes desde pedidos del catálogo ({catalogCustomersForManager.length})
                              </span>
                              <span>Toca «Crear acceso» para darles usuario y clave</span>
                            </div>
                            <div className="divide-y divide-stone-100 border border-emerald-200/80 bg-emerald-50/20 rounded-xl">
                              {catalogCustomersForManager.map((cust) => {
                                const cleanCustWa = cust.customerPhone.replace(/[^\d]/g, '');
                                const companyName =
                                  effectiveManager?.companyName ||
                                  roleInfo?.staffEmpresa ||
                                  config.storeName;
                                const waText = [
                                  `Hola *${cust.customerName}*, te saludamos de *${companyName}*.`,
                                  cust.clientCode
                                    ? `Tu código de cliente es *${cust.clientCode}* (puedes usarlo en el catálogo para autocompletar tus datos).`
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ');
                                const custWaUrl =
                                  cleanCustWa.length >= 7
                                    ? `https://wa.me/${cleanCustWa}?text=${encodeURIComponent(waText)}`
                                    : null;
                                return (
                                  <div key={cust.key} className="p-3.5 space-y-2 text-xs">
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                      <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-2">
                                          <span className="font-semibold text-stone-900">
                                            {cust.customerName}
                                          </span>
                                          {cust.clientCode && (
                                            <span className="font-mono-num text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-950">
                                              {cust.clientCode}
                                            </span>
                                          )}
                                          <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-amber-100 text-amber-950">
                                            Catálogo · {cust.orderCount} pedido{cust.orderCount === 1 ? '' : 's'} ({cust.lastOrderCode})
                                          </span>
                                        </div>
                                        <p className="text-stone-600 font-mono-num mt-0.5">
                                          {cust.customerPhone ? `WhatsApp: ${cust.customerPhone}` : ''}
                                          {cust.customerPhone && cust.ruc ? ' · ' : ''}
                                          {cust.ruc ? `RUC ${cust.ruc}` : ''}
                                          {(cust.customerPhone || cust.ruc) && cust.customerEmail ? ' · ' : ''}
                                          {cust.customerEmail || ''}
                                        </p>
                                        {cust.shippingAddress && (
                                          <p className="text-[11px] text-stone-500 mt-0.5">
                                            Dir.: {cust.shippingAddress} · Total acumulado:{' '}
                                            <span className="font-mono-num font-semibold text-stone-700">
                                              {formatMoney(cust.totalSpentCents, cust.currency)}
                                            </span>
                                          </p>
                                        )}
                                      </div>

                                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                        <button
                                          type="button"
                                          onClick={() => handleCreateAccessFromCatalogCustomer(cust)}
                                          className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-900 text-white rounded-lg font-semibold hover:bg-emerald-800"
                                        >
                                          <UserPlus className="w-3.5 h-3.5" />
                                          Crear acceso Panel Cliente
                                        </button>
                                        {custWaUrl && (
                                          <a
                                            href={custWaUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-emerald-200 text-emerald-900 rounded-lg font-semibold hover:bg-emerald-50"
                                          >
                                            <MessageCircle className="w-3.5 h-3.5" />
                                            WhatsApp
                                          </a>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <h3 className="font-semibold text-stone-900">
                        Personal registrado ({personalStaffList.length})
                      </h3>
                      <span className="text-stone-500">Acceso solapa PERSONAL</span>
                    </div>

                    {personalStaffList.length === 0 ? (
                      <div className="py-8 text-center border border-dashed border-stone-200 rounded-xl px-4">
                        <p className="text-xs font-medium text-stone-800">
                          Aún no registraste integrantes de Personal
                        </p>
                        <p className="text-[11px] text-stone-500 mt-1">
                          Crea un usuario y contraseña arriba para que el personal de tu empresa
                          pueda gestionar pedidos, Caja y WhatsApp.
                        </p>
                      </div>
                    ) : (
                      <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl">
                        {personalStaffList.map((u) => {
                          const personalShare = buildPersonalWhatsappShareData({
                            ...u,
                            empresa:
                              u.empresa ||
                              effectiveManager?.companyName ||
                              roleInfo?.staffEmpresa ||
                              config.storeName,
                          });
                          return (
                            <div key={u.id} className="p-3.5 space-y-2 text-xs">
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold text-stone-900">{u.nombre}</span>
                                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-stone-100 text-stone-700 uppercase">
                                      Personal
                                    </span>
                                    <span
                                      className={`font-medium ${
                                        u.activa ? 'text-emerald-800' : 'text-rose-700'
                                      }`}
                                    >
                                      {u.activa ? 'Activo' : 'Pausado'}
                                    </span>
                                  </div>
                                  <p className="text-stone-500 font-mono-num mt-0.5">
                                    {u.whatsappNumber ? `WhatsApp: ${u.whatsappNumber}` : ''}
                                    {u.whatsappNumber && u.ruc ? ' · ' : ''}
                                    {u.ruc ? u.ruc : ''}
                                    {(u.whatsappNumber || u.ruc) && u.email ? ' · ' : ''}
                                    {u.email || ''}
                                  </p>
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                  <a
                                    href={personalShare.whatsappUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-lg font-semibold hover:bg-emerald-100"
                                  >
                                    <MessageCircle className="w-3.5 h-3.5" />
                                    Enviar por WhatsApp
                                  </a>
                                  <button
                                    type="button"
                                    onClick={() => populateClientForm(u)}
                                    className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 bg-stone-100 text-stone-700 rounded-lg font-medium hover:bg-stone-200"
                                  >
                                    <Edit3 className="w-3.5 h-3.5" />
                                    Editar
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleToggleClientUser(u)}
                                    className="min-h-[34px] px-2.5 py-1 border border-stone-200 rounded-lg font-medium text-stone-700 hover:bg-stone-50"
                                  >
                                    {u.activa ? 'Pausar' : 'Activar'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteClientUser(u)}
                                    aria-label={`Eliminar ${u.nombre}`}
                                    className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-stone-100"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              </div>

                              {(u.username || u.accessPin) && (
                                <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5">
                                  <span className="inline-flex items-center gap-1 text-stone-700">
                                    <KeyRound className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                                    Usuario:{' '}
                                    <strong className="font-mono-num text-stone-900">
                                      @{u.username}
                                    </strong>
                                  </span>
                                  <span className="text-stone-300">·</span>
                                  <span className="inline-flex items-center gap-1 text-stone-700">
                                    Clave:{' '}
                                    {u.accessPin ? (
                                      <span className="font-mono-num font-semibold text-stone-900 bg-white border border-stone-200 rounded px-1.5 py-0.5">
                                        {revealedClientPins[u.id] ? u.accessPin : '••••••'}
                                      </span>
                                    ) : (
                                      <span className="text-stone-400 italic">Oculta</span>
                                    )}
                                  </span>
                                  {u.accessPin && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setRevealedClientPins((prev) => ({
                                            ...prev,
                                            [u.id]: !prev[u.id],
                                          }))
                                        }
                                        className="inline-flex items-center gap-1 text-[11px] font-medium text-stone-600 hover:text-stone-900 px-1.5 py-0.5 rounded hover:bg-stone-200/70"
                                      >
                                        {revealedClientPins[u.id] ? (
                                          <>
                                            <EyeOff className="w-3.5 h-3.5" />
                                            Ocultar
                                          </>
                                        ) : (
                                          <>
                                            <Eye className="w-3.5 h-3.5" />
                                            Ver
                                          </>
                                        )}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleCopyText(`mgr-per-creds-${u.id}`, personalShare.message)
                                        }
                                        className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-900 hover:underline px-1.5 py-0.5"
                                      >
                                        {copiedKey === `mgr-per-creds-${u.id}` ? (
                                          <>
                                            <Check className="w-3 h-3" />
                                            Copiado
                                          </>
                                        ) : (
                                          <>
                                            <Copy className="w-3 h-3" />
                                            Copiar acceso y link
                                          </>
                                        )}
                                      </button>
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
              <div>
                <h2 className="text-lg font-semibold text-stone-900">
                  Gerentes registrados ({managers.length})
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  Cada gerente cuenta con su propio enlace personalizado: los pedidos se envían a su
                  número de WhatsApp y muestran sus datos de cobro al cliente.
                </p>
              </div>

              {managers.length === 0 ? (
                <div className="py-12 text-center border border-dashed border-stone-200 rounded-xl">
                  <p className="text-sm font-medium text-stone-900">
                    Aún no hay gerentes registrados
                  </p>
                  <p className="text-xs text-stone-500 mt-1 max-w-sm mx-auto">
                    Carga el primer gerente con su empresa, número de WhatsApp y alias o cuenta
                    bancaria para que envíe el catálogo a sus clientes.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-stone-100">
                  {managers
                    .filter((mgr) => Boolean(mgr?.id))
                    .map((mgr) => {
                    const catalogLink = buildManagerCatalogUrl(mgr.id);
                    const copyId = `mgr-link-${mgr.id}`;
                    return (
                      <div key={mgr.id} className="py-4 space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                          <div className="flex items-start gap-3 min-w-0">
                            <img
                              src={resolveAssetUrl(mgr.logoUrl || config.logoUrl) || '/brand-logo.png'}
                              alt={mgr.companyName}
                              referrerPolicy="no-referrer"
                              onError={(e) => {
                                e.currentTarget.src = '/brand-logo.png';
                              }}
                              className="w-11 h-11 object-contain rounded-xl bg-stone-50 border border-stone-200 p-1 shrink-0 mt-0.5"
                            />
                            <div className="space-y-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-semibold text-stone-900">
                                  {mgr.companyName}
                                </span>
                                <span aria-hidden="true" className="text-stone-300">
                                  ·
                                </span>
                                <span className="text-xs text-stone-700">{mgr.managerName}</span>
                                <span aria-hidden="true" className="text-stone-300">
                                  ·
                                </span>
                                <span
                                  className={`text-xs font-medium ${
                                    mgr.active ? 'text-emerald-800' : 'text-stone-400'
                                  }`}
                                >
                                  {mgr.active ? 'Activo' : 'Pausado'}
                                </span>
                              </div>
                            <p className="text-xs text-stone-600 font-mono-num">
                              WhatsApp: {mgr.whatsappNumber}
                              {mgr.companyRuc ? ` · RUC ${mgr.companyRuc}` : ''}
                              {mgr.ownerEmail ? ` · ${mgr.ownerEmail}` : ''}
                            </p>

                            {isSuperAdmin && (mgr.username || mgr.accessPin || mgr.hasPassword) && (
                              <div className="mt-1.5 inline-flex flex-wrap items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 px-3 py-1.5 text-xs">
                                <span className="inline-flex items-center gap-1 text-stone-700 font-medium">
                                  <KeyRound className="w-3.5 h-3.5 text-emerald-800 shrink-0" />
                                  Usuario:{' '}
                                  <span className="font-mono-num font-semibold text-stone-900">
                                    {mgr.username ? `@${mgr.username}` : 'Sin usuario'}
                                  </span>
                                </span>
                                <span aria-hidden="true" className="text-stone-300">
                                  ·
                                </span>
                                <span className="inline-flex items-center gap-1 text-stone-700 font-medium">
                                  Clave:{' '}
                                  {mgr.accessPin ? (
                                    <span className="font-mono-num font-semibold text-stone-900 bg-white border border-stone-200 rounded px-1.5 py-0.5">
                                      {revealedManagerPins[mgr.id] ? mgr.accessPin : '••••••'}
                                    </span>
                                  ) : (
                                    <span className="text-stone-500 italic">
                                      No visible aún (pulsa Editar y guarda la clave)
                                    </span>
                                  )}
                                </span>
                                {mgr.accessPin && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setRevealedManagerPins((prev) => ({
                                          ...prev,
                                          [mgr.id]: !prev[mgr.id],
                                        }))
                                      }
                                      aria-label={
                                        revealedManagerPins[mgr.id]
                                          ? 'Ocultar clave del gerente'
                                          : 'Mostrar clave del gerente'
                                      }
                                      className="inline-flex items-center gap-1 text-[11px] font-medium text-stone-600 hover:text-stone-900 px-1.5 py-0.5 rounded hover:bg-stone-200/70"
                                    >
                                      {revealedManagerPins[mgr.id] ? (
                                        <>
                                          <EyeOff className="w-3.5 h-3.5" />
                                          Ocultar
                                        </>
                                      ) : (
                                        <>
                                          <Eye className="w-3.5 h-3.5" />
                                          Ver
                                        </>
                                      )}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleCopyText(
                                          `mgr-creds-${mgr.id}`,
                                          `Usuario: ${mgr.username || ''} | Clave: ${mgr.accessPin || ''}`
                                        )
                                      }
                                      className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-900 hover:underline px-1.5 py-0.5 rounded"
                                    >
                                      {copiedKey === `mgr-creds-${mgr.id}` ? (
                                        <>
                                          <Check className="w-3 h-3" />
                                          Copiado
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="w-3 h-3" />
                                          Copiar acceso
                                        </>
                                      )}
                                    </button>
                                  </>
                                )}
                              </div>
                            )}

                            {(mgr.paymentAlias || mgr.bankName || mgr.bankAccountNumber) && (
                              <p className="text-xs text-stone-500">
                                Cobro:{' '}
                                {mgr.paymentAlias ? `Alias ${mgr.paymentAlias}` : ''}
                                {mgr.paymentAlias && mgr.bankAccountNumber ? ' · ' : ''}
                                {mgr.bankName ? `${mgr.bankName} ` : ''}
                                {mgr.bankAccountNumber ? (
                                  <span className="font-mono-num">{mgr.bankAccountNumber}</span>
                                ) : null}
                              </p>
                            )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {isSuperAdmin && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => populateManagerForm(mgr)}
                                  className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-stone-700 bg-stone-100 rounded-lg hover:bg-stone-200"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                  Editar
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleToggleManagerActive(mgr)}
                                  className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-stone-700 border border-stone-200 rounded-lg hover:bg-stone-50"
                                >
                                  {mgr.active ? 'Pausar' : 'Activar'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteManager(mgr)}
                                  aria-label={`Eliminar ${mgr.managerName}`}
                                  className="min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-stone-100"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => handleCopyText(copyId, catalogLink)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-900 bg-emerald-50 rounded-lg hover:bg-emerald-100"
                          >
                            {copiedKey === copyId ? (
                              <Check className="w-3.5 h-3.5" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                            {copiedKey === copyId
                              ? 'Enlace de catálogo copiado'
                              : 'Copiar enlace de catálogo del gerente'}
                          </button>
                          <button
                            type="button"
                            onClick={() => onSelectManagerPreview(mgr.id)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-stone-700 border border-stone-200 rounded-lg hover:bg-stone-50"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            Ver catálogo como cliente
                          </button>
                          {isSuperAdmin && (
                            <>
                              {managerAccessMap[mgr.id] === 'active' ? (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg">
                                  <ShieldCheck className="w-3.5 h-3.5" />
                                  Acceso Google activo en Firebase
                                </span>
                              ) : managerAccessMap[mgr.id] === 'missing' ||
                                managerAccessMap[mgr.id] === 'inactive' ||
                                managerAccessMap[mgr.id] === 'error' ? (
                                <button
                                  type="button"
                                  disabled={syncingManagerAccessId === mgr.id}
                                  onClick={() => void handleSyncSingleManagerAccess(mgr)}
                                  className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-900 bg-amber-50 border border-amber-200 rounded-lg hover:bg-amber-100 disabled:opacity-50"
                                >
                                  <RefreshCw
                                    className={`w-3.5 h-3.5 ${syncingManagerAccessId === mgr.id ? 'animate-spin' : ''}`}
                                  />
                                  {syncingManagerAccessId === mgr.id
                                    ? 'Sincronizando...'
                                    : managerAccessMap[mgr.id] === 'inactive'
                                      ? 'Pausado en Firebase · Resincronizar'
                                      : 'Sincronizar acceso en Firebase'}
                                </button>
                              ) : !mgr.ownerEmail ? (
                                <span className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-lg">
                                  Sin correo Google asignado
                                </span>
                              ) : null}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {isSuperAdmin && (
            <div className="lg:col-span-12 bg-white border border-stone-200 rounded-2xl p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-semibold text-stone-900">
                    Personal registrado y Licencias (<span className="font-mono-num">usuarios</span> /{' '}
                    <span className="font-mono-num">licencias</span>)
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Crea o administra cuentas de Personal (Usuario + Contraseña o correo Google) para que ingresen en la solapa <strong>PERSONAL</strong> del Panel Admin y gestionen pedidos, Caja y WhatsApp.
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  {editingClientId && (
                    <button
                      type="button"
                      onClick={() => populateClientForm(null)}
                      className="text-xs font-medium text-stone-600 hover:text-stone-900 underline"
                    >
                      Nuevo integrante
                    </button>
                  )}
                  <span className="text-xs font-medium text-stone-600 font-mono-num">
                    {personalStaffList.length} integrantes
                  </span>
                </div>
              </div>

              <form
                onSubmit={handleSaveClientUser}
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end bg-stone-50 border border-stone-200 rounded-xl p-4"
              >
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Nombre del personal *
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    value={staffNameInput}
                    onChange={(e) => setStaffNameInput(e.target.value)}
                    placeholder="Ej. Lucas Benítez"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Comercio / Gerente asignado
                  </label>
                  <select
                    value={clientManagerIdInput}
                    onChange={(e) => setClientManagerIdInput(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                  >
                    <option value="">Catálogo General ({config.storeName})</option>
                    {managers
                      .filter((m) => Boolean(m?.id))
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.companyName} · {m.managerName}
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    WhatsApp
                  </label>
                  <input
                    type="tel"
                    inputMode="tel"
                    value={clientPhoneInput}
                    onChange={(e) => setClientPhoneInput(e.target.value)}
                    placeholder="+595981234567"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    CI / Cargo (opcional)
                  </label>
                  <input
                    type="text"
                    value={clientRucInput}
                    onChange={(e) => setClientRucInput(e.target.value)}
                    placeholder="Ej. Cajero / Ventas"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Email Google (opcional)
                  </label>
                  <input
                    type="email"
                    value={staffEmailInput}
                    onChange={(e) => setStaffEmailInput(e.target.value)}
                    placeholder="personal@gmail.com"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Usuario {!staffEmailInput.trim() ? '*' : '(opcional)'}
                  </label>
                  <input
                    type="text"
                    required={!staffEmailInput.trim()}
                    value={staffUserInput}
                    onChange={(e) => setStaffUserInput(e.target.value.toLowerCase())}
                    placeholder="lucas.personal"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-medium text-stone-700">
                      Contraseña / PIN
                    </label>
                    <button
                      type="button"
                      onClick={handleGenerateSuggestedClientPin}
                      className="text-[11px] font-medium text-emerald-900 hover:underline"
                    >
                      Sugerir clave
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      type={showClientFormPin ? 'text' : 'password'}
                      value={staffPinInput}
                      onChange={(e) => setStaffPinInput(e.target.value)}
                      placeholder="Mín. 4 dígitos"
                      className="w-full min-h-[42px] pl-3 pr-10 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowClientFormPin((prev) => !prev)}
                      aria-label={showClientFormPin ? 'Ocultar clave' : 'Mostrar clave'}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-stone-700"
                    >
                      {showClientFormPin ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>
                {clientFormFeedback && (
                  <div
                    className={`sm:col-span-2 lg:col-span-4 rounded-xl border px-3.5 py-2.5 text-xs space-y-2 ${
                      clientFormFeedback.type === 'success'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                        : 'border-rose-200 bg-rose-50 text-rose-900'
                    }`}
                  >
                    <p className="font-medium leading-relaxed">{clientFormFeedback.text}</p>
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  <button
                    type="submit"
                    disabled={savingStaffUser}
                    className="flex-1 min-h-[42px] px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
                  >
                    {savingStaffUser
                      ? 'Guardando...'
                      : editingClientId
                        ? 'Guardar cambios'
                        : 'Registrar Personal'}
                  </button>
                  {(() => {
                    const hasDraft = Boolean(
                      staffNameInput.trim() && (staffUserInput.trim() || staffEmailInput.trim())
                    );
                    const targetMgr = clientManagerIdInput
                      ? managers.find((m) => m.id === clientManagerIdInput)
                      : null;
                    const src = hasDraft
                      ? {
                          nombre: staffNameInput.trim(),
                          username: staffUserInput.trim().replace(/^@+/, '').toLowerCase(),
                          accessPin: staffPinInput.trim(),
                          whatsappNumber: clientPhoneInput.trim(),
                          email: staffEmailInput.trim().toLowerCase(),
                          empresa: targetMgr?.companyName || config.storeName,
                        }
                      : lastSavedClientShare && lastSavedClientShare.role === 'personal'
                        ? lastSavedClientShare
                        : null;
                    if (!src) return null;
                    const share = buildPersonalWhatsappShareData(src);
                    return (
                      <a
                        href={share.whatsappUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 whitespace-nowrap"
                      >
                        <MessageCircle className="w-3.5 h-3.5" />
                        WhatsApp
                      </a>
                    );
                  })()}
                </div>
              </form>

              {personalStaffList.length === 0 ? (
                <div className="py-8 text-center border border-dashed border-stone-200 rounded-xl px-4">
                  <p className="text-xs font-medium text-stone-800">
                    Aún no registraste integrantes de Personal
                  </p>
                  <p className="text-[11px] text-stone-500 mt-1">
                    Crea un usuario y contraseña arriba para que el personal pueda ingresar en la solapa{' '}
                    <strong>PERSONAL</strong> del Panel Admin.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl">
                  {personalStaffList.map((u) => {
                    const personalShare = buildPersonalWhatsappShareData({
                      ...u,
                      empresa: u.empresa || config.storeName,
                    });
                    return (
                      <div
                        key={u.id}
                        className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-stone-900">{u.nombre}</span>
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-stone-100 text-stone-700 uppercase">
                              Personal
                            </span>
                            <span
                              className={`font-medium ${
                                u.activa ? 'text-emerald-800' : 'text-rose-700'
                              }`}
                            >
                              {u.activa ? 'Acceso activo' : 'Pausado'}
                            </span>
                          </div>
                          <p className="text-stone-500 font-mono-num truncate">
                            {u.empresa ? `${u.empresa} · ` : ''}
                            {u.whatsappNumber ? `${u.whatsappNumber} · ` : ''}
                            {u.ruc ? `${u.ruc} · ` : ''}
                            {u.email || ''}
                          </p>
                          {(u.username || u.accessPin) && (
                            <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1">
                              <span className="text-stone-700">
                                Usuario: <strong className="font-mono-num">@{u.username}</strong>
                              </span>
                              {u.accessPin && (
                                <>
                                  <span className="text-stone-300">·</span>
                                  <span className="text-stone-700">
                                    Clave:{' '}
                                    <span className="font-mono-num font-semibold bg-white border border-stone-200 rounded px-1.5 py-0.5">
                                      {revealedClientPins[u.id] ? u.accessPin : '••••••'}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setRevealedClientPins((prev) => ({
                                        ...prev,
                                        [u.id]: !prev[u.id],
                                      }))
                                    }
                                    className="inline-flex items-center gap-1 text-[11px] font-medium text-stone-600 hover:text-stone-900"
                                  >
                                    {revealedClientPins[u.id] ? (
                                      <>
                                        <EyeOff className="w-3.5 h-3.5" />
                                        Ocultar
                                      </>
                                    ) : (
                                      <>
                                        <Eye className="w-3.5 h-3.5" />
                                        Ver
                                      </>
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleCopyText(
                                        `admin-per-creds-${u.id}`,
                                        personalShare.message
                                      )
                                    }
                                    className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-900 hover:underline"
                                  >
                                    {copiedKey === `admin-per-creds-${u.id}` ? (
                                      <>
                                        <Check className="w-3 h-3" />
                                        Copiado
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="w-3 h-3" />
                                        Copiar acceso y link
                                      </>
                                    )}
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <a
                            href={personalShare.whatsappUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-lg font-semibold hover:bg-emerald-100"
                          >
                            <MessageCircle className="w-3.5 h-3.5" />
                            Enviar por WhatsApp
                          </a>
                          <button
                            type="button"
                            onClick={() => populateClientForm(u)}
                            className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 bg-stone-100 rounded-lg font-medium text-stone-700 hover:bg-stone-200"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            Editar
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleClientUser(u)}
                            className="min-h-[34px] px-3 py-1 border border-stone-200 rounded-lg font-medium text-stone-700 hover:bg-stone-50"
                          >
                            {u.activa ? 'Pausar' : 'Activar'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteClientUser(u)}
                            aria-label={`Eliminar ${u.nombre}`}
                            className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-stone-100"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: CATALOG MANAGEMENT (SUPER ADMIN) */}
      {activeTab === 'catalog' && isSuperAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 bg-white border border-stone-200 rounded-2xl p-6">
            <div className="flex items-center gap-2 mb-4">
              <PackagePlus className="w-4 h-4 text-emerald-900" />
              <h2 className="text-lg font-semibold text-stone-900">Agregar producto</h2>
            </div>

            <form onSubmit={handleCreateProduct} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Nombre del producto *
                </label>
                <input
                  type="text"
                  required
                  value={newProdName}
                  onChange={(e) => setNewProdName(e.target.value)}
                  placeholder="Ej. Juego de Tazas Gres"
                  className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Categoría
                  </label>
                  <input
                    type="text"
                    required
                    value={newProdCategory}
                    onChange={(e) => setNewProdCategory(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Precio ({config.currency}) *
                  </label>
                  <input
                    type="number"
                    step={config.currency === 'PYG' ? '1' : '0.01'}
                    min="0.50"
                    required
                    value={newProdPrice}
                    onChange={(e) => setNewProdPrice(e.target.value)}
                    placeholder={config.currency === 'PYG' ? '150000' : '49.00'}
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Stock disponible
                </label>
                <input
                  type="number"
                  min="0"
                  required
                  value={newProdStock}
                  onChange={(e) => setNewProdStock(e.target.value)}
                  className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                />
              </div>

              <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <label className="block text-xs font-medium text-stone-700">
                    Imagen del producto *
                  </label>
                  {(newProdImg.startsWith('/uploads/') || newProdImg.startsWith('data:image/')) && (
                    <span className="text-[11px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                      Archivo cargado
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  <img
                    src={resolveAssetUrl(newProdImg)}
                    alt={newProdName || 'Vista previa del producto'}
                    referrerPolicy="no-referrer"
                    className="w-20 h-16 object-cover rounded-xl border border-stone-200 bg-white shrink-0"
                  />
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <input
                      ref={prodImgFileInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={(e) => void handleProductImageFileChange(e)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      disabled={uploadingProdImg}
                      onClick={() => prodImgFileInputRef.current?.click()}
                      className="w-full min-h-[40px] px-3 py-2 text-xs font-semibold text-emerald-950 bg-white border border-emerald-800/30 rounded-xl hover:bg-emerald-50 flex items-center justify-center gap-2 disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5 shrink-0" />
                      {uploadingProdImg ? 'Procesando imagen...' : 'Cargar archivo de imagen'}
                    </button>
                    <p className="text-[11px] text-stone-500">
                      JPG, PNG o WebP desde tu equipo o celular.
                    </p>
                  </div>
                </div>

                {prodImgError && (
                  <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                    {prodImgError}
                  </p>
                )}

                <div>
                  <label className="block text-[11px] font-medium text-stone-600 mb-1">
                    O elegir fotografía sugerida del catálogo
                  </label>
                  <select
                    value={newProdImg.startsWith('https://') ? '' : newProdImg}
                    onChange={(e) => {
                      if (!e.target.value) return;
                      setNewProdImg(e.target.value);
                      setProdImgError(null);
                      if (prodImgFileInputRef.current) {
                        prodImgFileInputRef.current.value = '';
                      }
                    }}
                    className="w-full min-h-[40px] px-3 py-1.5 text-sm border border-stone-200 rounded-xl bg-white"
                  >
                    {(newProdImg.startsWith('/uploads/') ||
                      newProdImg.startsWith('data:image/')) && (
                      <option value={newProdImg}>Imagen cargada desde tu dispositivo</option>
                    )}
                    {newProdImg.startsWith('https://') && (
                      <option value="">Usando enlace HTTPS personalizado</option>
                    )}
                    {IMAGE_PRESETS.map((preset) => (
                      <option key={preset.url} value={preset.url}>
                        {preset.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-stone-600 mb-1">
                    O pegar enlace HTTPS de imagen
                  </label>
                  <input
                    type="url"
                    value={newProdImg.startsWith('https://') ? newProdImg : ''}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      setNewProdImg(val || IMAGE_PRESETS[0].url);
                      setProdImgError(null);
                    }}
                    placeholder="https://ejemplo.com/producto.jpg"
                    className="w-full min-h-[40px] px-3 py-1.5 text-sm border border-stone-200 rounded-xl bg-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Descripción
                </label>
                <textarea
                  rows={3}
                  required
                  value={newProdDesc}
                  onChange={(e) => setNewProdDesc(e.target.value)}
                  placeholder="Materiales, dimensiones y detalles clave..."
                  className="w-full px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                />
              </div>

              <button
                type="submit"
                disabled={savingProduct || uploadingProdImg}
                className="w-full min-h-[48px] py-2.5 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
              >
                {savingProduct
                  ? 'Publicando...'
                  : uploadingProdImg
                    ? 'Esperando imagen...'
                    : 'Publicar producto'}
              </button>
            </form>
          </div>

          <div className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl p-6">
            <h2 className="text-lg font-semibold text-stone-900 mb-4">
              Inventario activo ({products.length})
            </h2>
            <div className="divide-y divide-stone-100">
              {products
                .filter((p) => Boolean(p?.id))
                .map((p) => (
                <div key={p.id} className="py-3.5 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={resolveAssetUrl(p.imageUrl)}
                      alt={p.name}
                      referrerPolicy="no-referrer"
                      className="w-14 h-11 object-cover rounded-lg bg-stone-100 shrink-0"
                    />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-stone-900 truncate">{p.name}</p>
                      <p className="text-xs text-stone-500">
                        {p.category} · Stock:{' '}
                        <span className="font-mono-num">{p.stock}</span>
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="text-sm font-semibold text-stone-900 font-mono-num">
                      {formatMoney(p.priceCents, p.currency)}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleDeleteProduct(p.id)}
                      aria-label={`Eliminar ${p.name}`}
                      className="min-h-[40px] min-w-[40px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-stone-100"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: CONFIGURATION & INTEGRATIONS (SUPER ADMIN) */}
      {activeTab === 'settings' && isSuperAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 space-y-6">
            <div className="bg-white border border-stone-200 rounded-2xl p-6">
              <div className="flex items-center gap-2 mb-4">
                <Settings className="w-4 h-4 text-emerald-900" />
                <h2 className="text-lg font-semibold text-stone-900">
                  Configuración del Administrador General
                </h2>
              </div>

              <form onSubmit={handleSaveConfig} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Nombre de la tienda / empresa principal
                    </label>
                    <input
                      type="text"
                      required
                      value={cfgName}
                      onChange={(e) => setCfgName(e.target.value)}
                      className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      WhatsApp Administrador General
                    </label>
                    <input
                      type="tel"
                      inputMode="tel"
                      required
                      value={cfgPhone}
                      onChange={(e) => setCfgPhone(e.target.value)}
                      className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                    />
                  </div>
                </div>

                <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-stone-700">
                      Logo principal de la tienda (opcional)
                    </label>
                    {cfgLogoUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          setCfgLogoUrl('');
                          setCfgLogoError(null);
                          if (cfgLogoFileInputRef.current) cfgLogoFileInputRef.current.value = '';
                        }}
                        className="text-[11px] font-medium text-stone-600 hover:text-stone-900 underline"
                      >
                        Restaurar logo original
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <img
                      src={resolveAssetUrl(cfgLogoUrl) || '/brand-logo.png'}
                      alt={cfgName}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.src = '/brand-logo.png';
                      }}
                      className="w-14 h-14 object-contain rounded-xl bg-white border border-stone-200 p-1 shrink-0"
                    />
                    <div className="flex-1 min-w-0 space-y-2">
                      <input
                        ref={cfgLogoFileInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        onChange={(e) =>
                          void handleLogoFileUpload({
                            file: e.target.files?.[0],
                            onSuccess: (url) => setCfgLogoUrl(url),
                            onError: (msg) => setCfgLogoError(msg),
                            setLoading: setUploadingCfgLogo,
                          })
                        }
                        className="sr-only"
                      />
                      <button
                        type="button"
                        disabled={uploadingCfgLogo}
                        onClick={() => cfgLogoFileInputRef.current?.click()}
                        className="w-full min-h-[40px] inline-flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-100 disabled:opacity-50"
                      >
                        <Upload className="w-3.5 h-3.5 text-emerald-900 shrink-0" />
                        <span>
                          {uploadingCfgLogo
                            ? 'Subiendo logo...'
                            : 'Subir nuevo logo (JPG, PNG, WebP)'}
                        </span>
                      </button>
                      <input
                        type="text"
                        value={cfgLogoUrl.startsWith('data:image/') ? '' : cfgLogoUrl}
                        onChange={(e) => {
                          setCfgLogoError(null);
                          setCfgLogoUrl(e.target.value);
                        }}
                        placeholder={
                          cfgLogoUrl.startsWith('data:image/')
                            ? 'Logo cargado desde dispositivo (listo para guardar)'
                            : 'O pega URL HTTPS del logo (vacío = Venta Libre)'
                        }
                        className="w-full min-h-[38px] px-3 py-1.5 text-xs bg-white border border-stone-200 rounded-lg font-mono-num"
                      />
                    </div>
                  </div>
                  {cfgLogoUrl.startsWith('data:image/') && (
                    <p className="text-[11px] font-medium text-emerald-800">
                      Logo optimizado y listo para guardarse en la configuración.
                    </p>
                  )}
                  {cfgLogoError && <p className="text-xs text-rose-700">{cfgLogoError}</p>}
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Moneda del catálogo
                  </label>
                  <select
                    value={cfgCurrency}
                    onChange={(e) => setCfgCurrency(e.target.value as CurrencyCode)}
                    className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl bg-white"
                  >
                    <option value="USD">USD — Dólar estadounidense</option>
                    <option value="PYG">PYG — Guaraní paraguayo</option>
                    <option value="MXN">MXN — Peso mexicano</option>
                    <option value="EUR">EUR — Euro</option>
                    <option value="COP">COP — Peso colombiano</option>
                    <option value="ARS">ARS — Peso argentino</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Mensaje de bienvenida en catálogo WhatsApp
                  </label>
                  <textarea
                    rows={3}
                    value={cfgWelcome}
                    onChange={(e) => setCfgWelcome(e.target.value)}
                    className="w-full px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                  />
                </div>

                <div className="pt-3 border-t border-stone-200 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-stone-900">
                    <Landmark className="w-4 h-4 text-emerald-900" />
                    <span>Datos de cobro del Administrador General (opcional)</span>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Alias de transferencia
                    </label>
                    <input
                      type="text"
                      maxLength={120}
                      value={cfgAlias}
                      onChange={(e) => setCfgAlias(e.target.value)}
                      placeholder="Ej. +595975635770"
                      className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        Banco
                      </label>
                      <input
                        type="text"
                        maxLength={80}
                        value={cfgBankName}
                        onChange={(e) => setCfgBankName(e.target.value)}
                        placeholder="Ej. Banco Familiar / Itaú"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        N° de cuenta bancaria
                      </label>
                      <input
                        type="text"
                        maxLength={60}
                        value={cfgBankAccount}
                        onChange={(e) => setCfgBankAccount(e.target.value)}
                        placeholder="Ej. 001-234567"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-stone-700 mb-1">
                      Titular de la cuenta
                    </label>
                    <input
                      type="text"
                      maxLength={120}
                      value={cfgBankHolder}
                      onChange={(e) => setCfgBankHolder(e.target.value)}
                      placeholder="Nombre o Razón Social"
                      className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={savingConfig}
                  className="min-h-[48px] px-5 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
                >
                  {savingConfig ? 'Guardando...' : 'Guardar configuración'}
                </button>
              </form>
            </div>

            {/* WHATSAPP CLOUD API CREDENTIALS FORM */}
            <div className="bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <MessageCircle className="w-4 h-4 text-emerald-900" />
                    <h2 className="text-lg font-semibold text-stone-900">
                      Credenciales API WhatsApp Cloud (Meta)
                    </h2>
                  </div>
                  <p className="text-xs text-stone-500 mt-1">
                    Conecta Meta for Developers para enviar pedidos confirmados, actualizaciones de estado y catálogos automáticamente desde el servidor.
                  </p>
                </div>

                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border shrink-0 ${
                    waCloudStatus?.configured || integrations.whatsappCloudConfigured
                      ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                      : 'bg-stone-100 text-stone-600 border-stone-200'
                  }`}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  {waCloudStatus?.configured
                    ? waCloudStatus.source === 'admin_panel'
                      ? 'Activo (Panel Admin)'
                      : 'Activo (Variables entorno)'
                    : integrations.whatsappCloudConfigured
                      ? 'Conectado'
                      : 'Sin configurar'}
                </span>
              </div>

              {apiUnavailable ? (
                <div className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-3.5 leading-relaxed">
                  Las credenciales privadas de WhatsApp Cloud API solo se almacenan en el servidor Node/Express y nunca en el navegador ni en la base pública. Inicia el servidor backend para configurar o probar estas credenciales.
                </div>
              ) : (
                <form onSubmit={handleSaveWhatsAppCloud} className="space-y-4">
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label className="block text-xs font-medium text-stone-700">
                        Token de acceso permanente / temporal (Access Token){' '}
                        {waCloudStatus?.hasAccessToken ? '' : '*'}
                      </label>
                      {waCloudStatus?.hasAccessToken && waCloudStatus.maskedToken && (
                        <span className="text-[11px] font-mono-num text-emerald-800">
                          Guardado: {waCloudStatus.maskedToken}
                        </span>
                      )}
                    </div>
                    <div className="relative">
                      <input
                        type={showWaCloudToken ? 'text' : 'password'}
                        autoComplete="off"
                        value={waCloudToken}
                        onChange={(e) => setWaCloudToken(e.target.value)}
                        placeholder={
                          waCloudStatus?.hasAccessToken
                            ? 'Deja vacío para conservar el token actual o pega uno nuevo'
                            : 'EAAG...'
                        }
                        required={!waCloudStatus?.hasAccessToken}
                        className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                      />
                      <button
                        type="button"
                        onClick={() => setShowWaCloudToken((prev) => !prev)}
                        aria-label={showWaCloudToken ? 'Ocultar token' : 'Mostrar token'}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
                      >
                        {showWaCloudToken ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        ID de número de teléfono (Phone Number ID) *
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="\d{5,40}"
                        required
                        value={waCloudPhoneId}
                        onChange={(e) => setWaCloudPhoneId(e.target.value.replace(/[^\d]/g, ''))}
                        placeholder="Ej. 104598234512345"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-stone-700 mb-1">
                        ID de cuenta de WhatsApp Business (Account ID) *
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="\d{5,40}"
                        required
                        value={waCloudAccountId}
                        onChange={(e) => setWaCloudAccountId(e.target.value.replace(/[^\d]/g, ''))}
                        placeholder="Ej. 109823451234567"
                        className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label className="block text-xs font-medium text-stone-700">
                        Token de verificación de Webhook (opcional)
                      </label>
                      {waCloudStatus?.verifyTokenConfigured && (
                        <span className="text-[11px] text-emerald-800">Configurado</span>
                      )}
                    </div>
                    <div className="relative">
                      <input
                        type={showWaCloudVerifyToken ? 'text' : 'password'}
                        autoComplete="off"
                        value={waCloudVerifyToken}
                        onChange={(e) => setWaCloudVerifyToken(e.target.value)}
                        placeholder={
                          waCloudStatus?.verifyTokenConfigured
                            ? 'Deja vacío para conservar el actual'
                            : 'Ej. vidalibre_webhook_2026'
                        }
                        className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num focus:outline-none focus:border-emerald-800"
                      />
                      <button
                        type="button"
                        onClick={() => setShowWaCloudVerifyToken((prev) => !prev)}
                        aria-label={
                          showWaCloudVerifyToken
                            ? 'Ocultar token de verificación'
                            : 'Mostrar token de verificación'
                        }
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
                      >
                        {showWaCloudVerifyToken ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500 bg-stone-50 border border-stone-200 rounded-lg px-3 py-2">
                      <span className="truncate font-mono-num">
                        URL Webhook:{' '}
                        {getApiBaseUrl()
                          ? apiUrl('/api/whatsapp/webhook')
                          : `${window.location.origin}/api/whatsapp/webhook`}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            'wa-webhook-url',
                            getApiBaseUrl()
                              ? apiUrl('/api/whatsapp/webhook')
                              : `${window.location.origin}/api/whatsapp/webhook`
                          )
                        }
                        className="inline-flex items-center gap-1 font-medium text-stone-700 hover:text-stone-900 shrink-0"
                      >
                        {copiedKey === 'wa-webhook-url' ? (
                          <Check className="w-3 h-3 text-emerald-800" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        {copiedKey === 'wa-webhook-url' ? 'Copiada' : 'Copiar URL'}
                      </button>
                    </div>
                  </div>

                  {waCloudFeedback && (
                    <div
                      className={`text-xs rounded-xl px-3.5 py-2.5 border flex items-start gap-2 ${
                        waCloudFeedback.type === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                          : 'bg-rose-50 border-rose-200 text-rose-800'
                      }`}
                    >
                      {waCloudFeedback.type === 'success' ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-800" />
                      ) : (
                        <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-700" />
                      )}
                      <span>{waCloudFeedback.message}</span>
                    </div>
                  )}

                  {waCloudStatus?.updatedAt && (
                    <p className="text-[11px] text-stone-500">
                      Última actualización: {formatDateTime(waCloudStatus.updatedAt)}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <button
                      type="submit"
                      disabled={savingWaCloud}
                      className="min-h-[44px] px-5 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
                    >
                      {savingWaCloud ? 'Guardando credenciales...' : 'Guardar credenciales'}
                    </button>

                    <button
                      type="button"
                      disabled={testingWaCloud || (!waCloudToken.trim() && !waCloudStatus?.hasAccessToken)}
                      onClick={() => void handleTestWhatsAppCloud()}
                      className="min-h-[44px] px-4 py-2.5 text-sm font-medium text-emerald-900 border border-emerald-900 rounded-xl hover:bg-emerald-50 disabled:opacity-50"
                    >
                      {testingWaCloud ? 'Verificando...' : 'Probar conexión'}
                    </button>

                    {waCloudStatus?.source === 'admin_panel' && (
                      <button
                        type="button"
                        disabled={deletingWaCloud}
                        onClick={() => void handleDeleteWhatsAppCloud()}
                        className="min-h-[44px] px-3.5 py-2.5 text-xs font-medium text-rose-700 border border-rose-200 rounded-xl hover:bg-rose-50 disabled:opacity-50 inline-flex items-center gap-1.5 ml-auto"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {deletingWaCloud ? 'Eliminando...' : 'Eliminar credenciales'}
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          </div>

          <div className="lg:col-span-5 space-y-6">
            <div className="bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
              <h2 className="text-lg font-semibold text-stone-900">
                Conectores y Acceso General
              </h2>
              <div className="divide-y divide-stone-100 text-sm">
                <div className="py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="font-medium text-stone-900">Email Administrador General</p>
                    <p className="text-xs text-stone-500 font-mono-num">{ADMIN_EMAIL}</p>
                  </div>
                  <span className="text-xs font-medium text-emerald-800">Principal</span>
                </div>

                <div className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-stone-900">Arquitectura de Autenticación</p>
                    <p className="text-xs text-stone-500 font-mono-num truncate">
                      Firebase Auth + Firestore + /api/* Serverless
                    </p>
                  </div>
                  <span className="text-xs font-medium text-emerald-800 shrink-0">
                    Activo (100% Vercel)
                  </span>
                </div>

                <div className="py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="font-medium text-stone-900">WhatsApp Cloud API</p>
                    <p className="text-xs text-stone-500">
                      {waCloudStatus?.configured && waCloudStatus.phoneNumberId
                        ? `ID Teléfono: ${waCloudStatus.phoneNumberId}`
                        : 'Webhook activo en '}
                      {!(waCloudStatus?.configured && waCloudStatus.phoneNumberId) && (
                        <span className="font-mono-num">/api/whatsapp/webhook</span>
                      )}
                    </p>
                  </div>
                  <span
                    className={`text-xs font-medium ${
                      integrations.whatsappCloudConfigured ? 'text-emerald-800' : 'text-stone-700'
                    }`}
                  >
                    {integrations.whatsappCloudConfigured
                      ? 'Conectado'
                      : 'Modo enlace directo (wa.me)'}
                  </span>
                </div>

                <div className="py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="font-medium text-stone-900">Pasarela de pago Stripe</p>
                    <p className="text-xs text-stone-500">
                      Webhook en <span className="font-mono-num">/api/webhooks/stripe</span>
                    </p>
                  </div>
                  <span className="text-xs font-medium text-stone-700">
                    {integrations.stripeConfigured ? 'Stripe en vivo' : 'Sandbox verificado'}
                  </span>
                </div>

                <div className="py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="font-medium text-stone-900">Notificaciones Push Web</p>
                    <p className="text-xs text-stone-500">
                      {pushStatus?.hasBrowserSubscription
                        ? `Service Worker activo (${pushStatus.activeSubscriptionsCount || 1} dispositivo suscrito)`
                        : pushStatus?.swRegistered
                          ? 'Service Worker registrado · Pendiente de suscripción'
                          : 'WebSocket + Service Worker VAPID'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setPushModalOpen(true);
                      void refreshAdminPushStatus();
                    }}
                    className={`text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${
                      pushEnabled
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                        : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                    }`}
                  >
                    {pushEnabled ? 'Activo · Gestionar' : 'Configurar'}
                  </button>
                </div>
              </div>
            </div>

            {/* IP Security & Unblock Panel */}
            <div className="bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-emerald-900" />
                  <h2 className="text-lg font-semibold text-stone-900">
                    Seguridad por IP (<span className="font-mono-num">seguridad_ips</span>)
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (user) {
                      void loadIpSecurityRecordsFromFirestore().then((rows) => setIpRecords(rows));
                    }
                  }}
                  className="text-xs font-medium text-emerald-900 hover:underline inline-flex items-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Actualizar
                </button>
              </div>

              <p className="text-xs text-stone-500">
                Las IPs que acumulan 3 fallos quedan bloqueadas por 15 minutos. Solo el Administrador puede desbloquearlas aquí antes de tiempo.
              </p>

              {ipRecords.length === 0 ? (
                <div className="border border-dashed border-stone-200 rounded-xl p-4 text-xs text-stone-500 text-center">
                  No hay IPs con intentos fallidos o bloqueos activos en <span className="font-mono-num">seguridad_ips</span>.
                </div>
              ) : (
                <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl">
                  {ipRecords
                    .filter((rec) => Boolean(rec?.id))
                    .map((rec) => {
                    const lockedUntilMs = rec.bloqueadoHasta ? Date.parse(rec.bloqueadoHasta) : 0;
                    const isLocked = lockedUntilMs > Date.now();
                    return (
                      <div key={rec.id} className="p-3.5 flex items-center justify-between gap-3 text-xs">
                        <div className="min-w-0">
                          <p className="font-mono-num font-semibold text-stone-900">{rec.ip}</p>
                          <p className={`mt-0.5 ${isLocked ? 'text-rose-700 font-medium' : 'text-stone-500'}`}>
                            {rec.intentos} de 3 intentos ·{' '}
                            {isLocked
                              ? `Bloqueada hasta ${formatDateTime(rec.bloqueadoHasta!)}`
                              : 'Sin bloqueo activo'}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={unlockingIpId === rec.id}
                          onClick={() => void handleUnlockIpRecord(rec)}
                          className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 disabled:opacity-50 shrink-0"
                        >
                          {unlockingIpId === rec.id ? 'Desbloqueando...' : 'Desbloquear IP'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Database className="w-4 h-4 text-emerald-900" />
                  <h2 className="text-lg font-semibold text-stone-900">
                    Colecciones en Firestore
                  </h2>
                </div>
                <span className="text-xs text-stone-500">Solo usuarios autenticados</span>
              </div>

              <div className="grid grid-cols-2 gap-3 text-sm">
                <div className="border border-stone-200 rounded-xl p-3">
                  <p className="text-xs text-stone-500 font-mono-num">orders</p>
                  <p className="text-base font-semibold text-stone-900 font-mono-num mt-0.5">
                    {firestoreSyncCounts?.orders ?? liveOrders.length} docs
                  </p>
                </div>
                <div className="border border-stone-200 rounded-xl p-3">
                  <p className="text-xs text-stone-500 font-mono-num">products</p>
                  <p className="text-base font-semibold text-stone-900 font-mono-num mt-0.5">
                    {firestoreSyncCounts?.products ?? products.length} docs
                  </p>
                </div>
                <div className="border border-stone-200 rounded-xl p-3">
                  <p className="text-xs text-stone-500 font-mono-num">managers</p>
                  <p className="text-base font-semibold text-stone-900 font-mono-num mt-0.5">
                    {firestoreSyncCounts?.managers ?? managers.length} docs
                  </p>
                </div>
                <div className="border border-stone-200 rounded-xl p-3">
                  <p className="text-xs text-stone-500 font-mono-num">customers</p>
                  <p className="text-base font-semibold text-stone-900 font-mono-num mt-0.5">
                    {firestoreSyncCounts?.customers ?? customers.length} docs
                  </p>
                </div>
              </div>

              {firestoreSyncCounts && (
                <p className="text-xs text-stone-500">
                  Última sincronización: {formatDateTime(firestoreSyncCounts.syncedAt)}
                </p>
              )}

              <button
                type="button"
                disabled={syncingFirestore}
                onClick={() => void handleManualFirestoreSync()}
                className="w-full min-h-[44px] px-4 py-2.5 text-sm font-medium text-emerald-900 border border-emerald-900 rounded-xl hover:bg-emerald-50 disabled:opacity-50 inline-flex items-center justify-center gap-2 transition-colors"
              >
                <RefreshCw className={`w-4 h-4 ${syncingFirestore ? 'animate-spin' : ''}`} />
                {syncingFirestore
                  ? 'Sincronizando colecciones...'
                  : 'Sincronizar colecciones ahora'}
              </button>
            </div>
          </div>
        </div>
      )}

      {shareCatalogModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-stone-950/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Enviar catálogo exclusivo para clientes"
        >
          <div className="bg-white border border-stone-200 w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl max-h-[94dvh] overflow-y-auto p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:p-6 space-y-5">
            <div className="sm:hidden flex justify-center -mt-1 pb-1">
              <div className="w-10 h-1.5 rounded-full bg-stone-300" />
            </div>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-stone-900">
                  Enviar catálogo (Solo cliente)
                </h2>
                <p className="text-xs text-stone-600 mt-1">
                  El cliente solo podrá ver el catálogo y seleccionar productos para su pedido, sin acceso al Panel Administrador ni de Gerencia.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShareCatalogModalOpen(false)}
                aria-label="Cerrar ventana"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-400 hover:text-stone-800 rounded-xl hover:bg-stone-100 -mr-1 -mt-1 shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {isSuperAdmin && (
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Catálogo de
                </label>
                <select
                  value={waManagerId}
                  onChange={(e) => setWaManagerId(e.target.value)}
                  className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl bg-white"
                >
                  <option value="">
                    Catálogo General · {config.storeName}
                  </option>
                  {managers
                    .filter((m) => Boolean(m?.id && m.active))
                    .map((mgr) => (
                      <option key={mgr.id} value={mgr.id}>
                        {mgr.companyName} · {mgr.managerName}
                      </option>
                    ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Nombre del cliente (opcional)
                </label>
                <input
                  type="text"
                  value={waCustomerName}
                  onChange={(e) => setWaCustomerName(e.target.value)}
                  placeholder="Ej. María López"
                  className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  WhatsApp del cliente (opcional)
                </label>
                <input
                  type="tel"
                  inputMode="tel"
                  value={waCustomerPhone}
                  onChange={(e) => setWaCustomerPhone(e.target.value)}
                  placeholder="+595 981 123 456"
                  className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num"
                />
              </div>
            </div>

            {(() => {
              const shareData = buildCustomerOnlyWhatsappData({
                customerName: waCustomerName,
                customerPhone: waCustomerPhone,
                managerId: waManagerId,
                selectedIds: waSelectedProductIds,
              });
              return (
                <div className="space-y-3">
                  <div className="bg-stone-50 border border-stone-200 rounded-xl p-3.5 space-y-2">
                    <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">
                      Enlace exclusivo para clientes
                    </p>
                    <p className="text-xs font-mono-num text-stone-800 break-all select-all">
                      {shareData.catalogUrl}
                    </p>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2.5">
                    <a
                      href={shareData.whatsappUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex-1 min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
                    >
                      <MessageCircle className="w-4 h-4" />
                      Enviar por WhatsApp
                    </a>
                    <button
                      type="button"
                      onClick={() => handleCopyText('modal-catalog-link', shareData.catalogUrl)}
                      className="min-h-[46px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-stone-800 bg-white border border-stone-300 rounded-xl hover:bg-stone-50 transition-colors"
                    >
                      {copiedKey === 'modal-catalog-link' ? (
                        <Check className="w-4 h-4 text-emerald-800" />
                      ) : (
                        <Copy className="w-4 h-4" />
                      )}
                      {copiedKey === 'modal-catalog-link' ? 'Copiado' : 'Copiar enlace'}
                    </button>
                  </div>

                  <a
                    href={shareData.catalogUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Probar vista solo catálogo (sin Admin ni Gerencia)
                  </a>

                  <div className="pt-2 border-t border-stone-200 space-y-2">
                    <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">
                      Enlace externo: Panel Cliente aislado
                    </p>
                    <p className="text-xs font-mono-num text-stone-700 break-all select-all bg-stone-50 border border-stone-200 rounded-xl p-2.5">
                      {buildManagerClientPortalUrl(waManagerId || (!isSuperAdmin ? effectiveManager?.id : undefined))}
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            'modal-client-portal-link',
                            buildManagerClientPortalUrl(
                              waManagerId || (!isSuperAdmin ? effectiveManager?.id : undefined)
                            )
                          )
                        }
                        className="flex-1 min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-stone-800 bg-white border border-stone-200 rounded-xl hover:bg-stone-50"
                      >
                        {copiedKey === 'modal-client-portal-link' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-800" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        {copiedKey === 'modal-client-portal-link'
                          ? 'Panel Cliente copiado'
                          : 'Copiar Panel Cliente'}
                      </button>
                      <a
                        href={buildManagerClientPortalUrl(
                          waManagerId || (!isSuperAdmin ? effectiveManager?.id : undefined)
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Abrir Panel Cliente
                      </a>
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* System Push Notifications & Service Worker Modal */}
      {pushModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/45 p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-push-modal-title"
        >
          <div className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl border border-stone-200 shadow-xl p-5 sm:p-6 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
                  <BellRing className="w-5 h-5 text-emerald-900" />
                </div>
                <div>
                  <h3 id="admin-push-modal-title" className="text-base font-semibold text-stone-900">
                    Notificaciones Push del Sistema
                  </h3>
                  <p className="text-xs text-stone-500">
                    Recibe alertas de nuevos pedidos y pagos mediante Service Worker.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPushModalOpen(false)}
                aria-label="Cerrar panel de notificaciones"
                className="p-2 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-stone-50 border border-stone-200 rounded-xl divide-y divide-stone-200 text-xs">
              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <span className="text-stone-600">Service Worker (/sw.js)</span>
                <span
                  className={`font-semibold ${
                    pushStatus?.swRegistered ? 'text-emerald-800' : 'text-amber-700'
                  }`}
                >
                  {pushStatus?.swRegistered ? 'Registrado y listo' : 'Sin registrar'}
                </span>
              </div>

              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <span className="text-stone-600">Permiso del navegador</span>
                <span
                  className={`font-semibold ${
                    pushStatus?.permission === 'granted'
                      ? 'text-emerald-800'
                      : pushStatus?.permission === 'denied'
                        ? 'text-rose-700'
                        : 'text-amber-700'
                  }`}
                >
                  {pushStatus?.permission === 'granted'
                    ? 'Concedido'
                    : pushStatus?.permission === 'denied'
                      ? 'Bloqueado'
                      : pushStatus?.permission === 'unsupported'
                        ? 'No compatible'
                        : 'Pendiente'}
                </span>
              </div>

              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <span className="text-stone-600">Suscripción en este dispositivo</span>
                <span
                  className={`font-semibold ${
                    pushStatus?.hasBrowserSubscription && pushStatus?.serverSubscribed !== false
                      ? 'text-emerald-800'
                      : 'text-stone-700'
                  }`}
                >
                  {pushStatus?.hasBrowserSubscription && pushStatus?.serverSubscribed
                    ? `Activa (${pushStatus.activeSubscriptionsCount} dispositivo${pushStatus.activeSubscriptionsCount === 1 ? '' : 's'})`
                    : pushStatus?.hasBrowserSubscription
                      ? 'Activa en navegador'
                      : pushStatus?.permission === 'granted' && !pushStatus?.backendAvailable
                        ? 'Solo alertas locales'
                        : 'No suscrito'}
                </span>
              </div>
            </div>

            {pushStatus?.needsStandaloneOnIOS && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 text-xs text-amber-900 flex items-start gap-2.5">
                <Smartphone className="w-4 h-4 shrink-0 mt-0.5 text-amber-800" />
                <p>
                  En iPhone o iPad, Safari requiere instalar la app primero: pulsa{' '}
                  <strong>Compartir</strong> y elige <strong>Agregar a pantalla de inicio</strong>{' '}
                  para activar notificaciones push del sistema.
                </p>
              </div>
            )}

            {pushStatus?.permission === 'denied' && (
              <div className="bg-rose-50 border border-rose-200 rounded-xl p-3.5 text-xs text-rose-800">
                Las notificaciones están bloqueadas para este sitio. Haz clic en el ícono de
                candado o ajustes en la barra de direcciones, cambia <strong>Notificaciones</strong>{' '}
                a <strong>Permitir</strong> y vuelve a intentarlo.
              </div>
            )}

            {pushFeedback && (
              <div
                className={`text-xs rounded-xl px-3.5 py-2.5 border flex items-start gap-2 ${
                  pushFeedback.type === 'ok'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {pushFeedback.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-800" />
                ) : (
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-700" />
                )}
                <span>{pushFeedback.text}</span>
              </div>
            )}

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                disabled={pushBusy}
                onClick={() => void handleEnableAdminPush()}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
              >
                <BellRing className="w-4 h-4" />
                {pushBusy
                  ? 'Procesando suscripción...'
                  : pushStatus?.hasBrowserSubscription
                    ? 'Re-sincronizar suscripción push'
                    : 'Activar notificaciones push'}
              </button>

              {pushStatus?.permission === 'granted' && (
                <button
                  type="button"
                  disabled={pushBusy}
                  onClick={() => void handleTestAdminPush()}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                  Enviar notificación de prueba
                </button>
              )}

              {deferredInstallPrompt && (
                <button
                  type="button"
                  onClick={() => void handleInstallAdminPwa()}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-stone-800 bg-white border border-stone-300 rounded-xl hover:bg-stone-50"
                >
                  <Smartphone className="w-4 h-4" />
                  Instalar app en este dispositivo
                </button>
              )}

              {(pushStatus?.hasBrowserSubscription || pushStatus?.serverSubscribed) && (
                <button
                  type="button"
                  disabled={pushBusy}
                  onClick={() => void handleDisableAdminPush()}
                  className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-rose-700 bg-white border border-rose-200 rounded-xl hover:bg-rose-50 disabled:opacity-50"
                >
                  <BellOff className="w-3.5 h-3.5" />
                  Desactivar push en este dispositivo
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
