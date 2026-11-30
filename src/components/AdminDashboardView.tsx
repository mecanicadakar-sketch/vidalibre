import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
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
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  AdminRoleInfo,
  CurrencyCode,
  CustomerProfile,
  IntegrationsStatus,
  IpCheckStatus,
  IpSecurityRecord,
  Manager,
  Order,
  OrderStatus,
  Product,
  RealtimeNotification,
  SessionPersistenceMode,
  StaffTabRole,
  StoreConfig,
  UsuarioSistemaRecord,
  WhatsAppCloudCredentialsStatus,
  WhatsAppMessageLog,
} from '../types.ts';
import { apiFetch, apiUrl, getApiBaseUrl, resolveAssetUrl } from '../lib/api.ts';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
  setAuthPersistenceMode,
  signInWithServerCustomToken,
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
  checkManagerAccessInFirestore,
  deleteManagerFromFirestore,
  deleteProductFromFirestore,
  deleteUsuarioAndLicencia,
  loadAdminDashboardFromFirestore,
  loadIpSecurityRecordsFromFirestore,
  loadUsuariosFromFirestore,
  lookupFirestoreManagerByEmail,
  subscribeToFirestoreOrders,
  syncAllCatalogCollectionsToFirestore,
  syncManagerToFirestoreDoc,
  syncOrderToFirestore,
  syncPinAccessRecord,
  syncProductToFirestore,
  syncStoreConfigToFirestore,
  syncUsuarioAndLicencia,
  unlockIpSecurityRecordInFirestore,
  updateOrderStatusInFirestore,
  verifyGoogleLicenseInFirestore,
  type FirestoreSyncCounts,
  type ManagerAccessStatus,
  type ManagerLookupResult,
} from '../lib/firestoreSync.ts';
import {
  compressImageFileToDataUrl,
  isValidSafeImageUrl,
  prepareProductImageBlob,
  sanitizeSafeImageUrl,
} from '../lib/imageUtils.ts';

interface AdminDashboardViewProps {
  user: User | null;
  authReady: boolean;
  backendAvailable?: boolean | null;
  managerToken?: string | null;
  onManagerTokenChange?: (token: string | null, modeOverride?: SessionPersistenceMode) => void;
  sessionPersistence?: SessionPersistenceMode;
  onSessionPersistenceChange?: (mode: SessionPersistenceMode) => void;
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

type AdminTab = 'orders' | 'whatsapp' | 'managers' | 'catalog' | 'settings';

export function AdminDashboardView({
  user,
  authReady,
  backendAvailable = null,
  managerToken,
  onManagerTokenChange,
  sessionPersistence = 'local',
  onSessionPersistenceChange,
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

  const [statusFilter, setStatusFilter] = useState<'all' | OrderStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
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

  // Dual Auth, 3-Role Tabs & IP Security state
  const [loginTabRole, setLoginTabRole] = useState<StaffTabRole>('gerente');
  const [ipStatus, setIpStatus] = useState<IpCheckStatus | null>(null);
  const [loadingIpStatus, setLoadingIpStatus] = useState(false);
  const [ipRecords, setIpRecords] = useState<IpSecurityRecord[]>([]);
  const [unlockingIpId, setUnlockingIpId] = useState<string | null>(null);
  const [staffUsuarios, setStaffUsuarios] = useState<UsuarioSistemaRecord[]>([]);
  const [staffNameInput, setStaffNameInput] = useState('');
  const [staffEmailInput, setStaffEmailInput] = useState('');
  const [staffUserInput, setStaffUserInput] = useState('');
  const [staffPinInput, setStaffPinInput] = useState('');
  const [staffEmpresaInput, setStaffEmpresaInput] = useState('Sucursal Central');
  const [savingStaffUser, setSavingStaffUser] = useState(false);

  // Username/PIN Login state
  const [mgrLoginUser, setMgrLoginUser] = useState('');
  const [mgrLoginPass, setMgrLoginPass] = useState('');
  const [showMgrLoginPass, setShowMgrLoginPass] = useState(false);
  const [mgrLoggingIn, setMgrLoggingIn] = useState(false);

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

  const loadFirestoreDashboard = useCallback(
    async (currentRole: AdminRoleInfo) => {
      const isAdminRole = currentRole.role === 'super_admin';
      const fsData = await loadAdminDashboardFromFirestore({
        isSuperAdmin: isAdminRole,
        userEmail: user?.email || currentRole.email || null,
        fallbackConfig: configRef.current,
        fallbackProducts: productsRef.current,
      });
      setCustomers(fsData.customers);
      onSyncDashboardData({
        orders: fsData.orders,
        products: fsData.products,
        config: fsData.config,
        managers: fsData.managers,
        whatsappLogs: [],
        notifications: [],
      });
      if (isAdminRole && user && auth.currentUser?.emailVerified) {
        void Promise.all([
          loadUsuariosFromFirestore().then((rows) => setStaffUsuarios(rows)),
          loadIpSecurityRecordsFromFirestore().then((rows) => setIpRecords(rows)),
        ]).catch(() => {});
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
          managers: fsData.managers,
          orders: fsData.orders,
          customers: fsData.customers,
        })
          .then((counts) => setFirestoreSyncCounts(counts))
          .catch(() => {
            autoSyncedRef.current = false;
          });
      }
    },
    [user, onSyncDashboardData]
  );

  const refreshIpStatus = useCallback(async () => {
    setLoadingIpStatus(true);
    try {
      const res = await apiFetch('/api/check-ip');
      const ct = res.headers.get('content-type') || '';
      if (res.ok && ct.includes('application/json')) {
        const data = (await res.json()) as IpCheckStatus;
        setIpStatus(data);
      }
    } catch {
      // Keep previous status if offline
    } finally {
      setLoadingIpStatus(false);
    }
  }, []);

  useEffect(() => {
    if (!roleInfo) {
      void refreshIpStatus();
    }
  }, [roleInfo, refreshIpStatus]);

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
        role: 'super_admin' | 'manager';
        manager: Manager | null;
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
              (fm) => !data.managers.some((sm) => sm.id === fm.id)
            ) ||
            fsSnapshot.products.some(
              (fp) => !data.products.some((sp) => sp.id === fp.id)
            ) ||
            fsSnapshot.orders.some(
              (fo) => !data.orders.some((so) => so.id === fo.id)
            ) ||
            fsSnapshot.customers.some(
              (fc) => !(data.customers || []).some((sc) => sc.clientCode === fc.clientCode)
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

      setRoleInfo({
        role: data.role,
        email:
          user?.email ||
          data.manager?.ownerEmail ||
          (data.manager?.username ? `@${data.manager.username}` : 'Gerente'),
        manager: data.manager,
      });
      setCustomers(data.customers || []);
      if (data.role === 'manager' && data.manager) {
        populateManagerForm(data.manager);
      }
      onSyncDashboardData({
        orders: data.orders,
        products: data.products,
        config: data.config,
        managers: data.managers,
        whatsappLogs: data.whatsappLogs,
        notifications: data.notifications,
      });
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

  // Real-time Firestore orders listener (works on static hosting & cross-device WhatsApp orders)
  useEffect(() => {
    if (!user || !roleInfo) return;
    const isAdminUser = roleInfo.role === 'super_admin';
    const unsubscribe = subscribeToFirestoreOrders({
      isSuperAdmin: isAdminUser,
      userUid: user.uid,
      products: productsRef.current,
      fallbackCurrency: configRef.current.currency,
      onOrdersUpdate: (orders, addedOrders) => {
        onMergeRealtimeOrdersRef.current?.(orders, addedOrders);
        if (addedOrders.length > 0) {
          const newest = addedOrders[0];
          setActionBanner(
            `Nuevo pedido recibido: ${newest.orderCode} de ${newest.customerName}.`
          );
        }
      },
    });
    return () => {
      unsubscribe();
    };
  }, [user, roleInfo, products.length]);

  function readStoredStaffMeta(): AdminRoleInfo | null {
    try {
      const raw =
        window.sessionStorage.getItem('vidalibre_staff_session_meta') ||
        window.localStorage.getItem('vidalibre_staff_session_meta');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as AdminRoleInfo;
      if (
        parsed &&
        (parsed.role === 'super_admin' ||
          parsed.role === 'manager' ||
          parsed.role === 'personal')
      ) {
        return parsed;
      }
    } catch {
      // Ignore invalid stored metadata
    }
    return null;
  }

  function writeStoredStaffMeta(meta: AdminRoleInfo | null, mode: SessionPersistenceMode) {
    try {
      window.localStorage.removeItem('vidalibre_staff_session_meta');
      window.sessionStorage.removeItem('vidalibre_staff_session_meta');
      if (!meta) return;
      const raw = JSON.stringify(meta);
      if (mode === 'local') {
        window.localStorage.setItem('vidalibre_staff_session_meta', raw);
      } else {
        window.sessionStorage.setItem('vidalibre_staff_session_meta', raw);
      }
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
      const emailLower = (user.email || '').trim().toLowerCase();
      const isBootstrap = emailLower === ADMIN_EMAIL;
      if (isBootstrap) {
        const adminRef = doc(db, 'admins', user.uid);
        try {
          const snap = await getDoc(adminRef);
          if (!snap.exists()) {
            await setDoc(adminRef, {
              uid: user.uid,
              email: user.email || ADMIN_EMAIL,
              displayName: user.displayName || 'Administrador General',
              createdAt: serverTimestamp(),
            });
          }
        } catch {
          // Non-fatal if rules or offline state prevent write
        }
        return {
          role: 'super_admin',
          email: user.email || ADMIN_EMAIL,
          manager: null,
        };
      }

      try {
        const adminSnap = await getDoc(doc(db, 'admins', user.uid));
        if (adminSnap.exists()) {
          return {
            role: 'super_admin',
            email: user.email || '',
            manager: null,
          };
        }
      } catch {
        // Continue to license & manager checks
      }

      const licenseCheck = await verifyGoogleLicenseInFirestore(emailLower, user.uid);
      if (licenseCheck.authorized && licenseCheck.role === 'super_admin') {
        return {
          role: 'super_admin',
          email: user.email || emailLower,
          manager: null,
        };
      }
      if (licenseCheck.authorized && licenseCheck.role === 'personal') {
        return {
          role: 'personal',
          email: user.email || emailLower,
          manager: null,
          staffName: licenseCheck.nombre || user.displayName || 'Personal autorizado',
          staffEmpresa: licenseCheck.empresa || configRef.current.storeName,
        };
      }
      if (licenseCheck.reason === 'inactive') {
        lastLookupReason = 'inactive';
        return null;
      }

      const lookup = await lookupFirestoreManagerByEmail(emailLower);
      lastLookupReason = lookup.status;
      lastLookupDetail = lookup.detail || null;
      if (lookup.manager) {
        return {
          role: 'manager',
          email: user.email || lookup.manager.ownerEmail || '',
          manager: lookup.manager,
        };
      }

      if (licenseCheck.authorized && licenseCheck.role === 'manager') {
        return {
          role: 'manager',
          email: user.email || emailLower,
          manager: {
            id: licenseCheck.managerId || `mgr-${user.uid.slice(0, 8)}`,
            ownerEmail: emailLower,
            managerName: licenseCheck.nombre || user.displayName || 'Gerente',
            companyName: licenseCheck.empresa || configRef.current.storeName,
            whatsappNumber: configRef.current.whatsappNumber,
            active: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        };
      }

      return null;
    };

    const verifyRole = async () => {
      setCheckingRole(true);
      setRoleDeniedEmail(null);
      setRoleDeniedReason(null);
      setRoleDeniedDetail(null);
      try {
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
  }, [authReady, user, managerToken, roleRetryTick, sessionPersistence]);

  // Keep selectedOrder synced with live WebSocket updates
  useEffect(() => {
    if (!selectedOrder) return;
    const updated = liveOrders.find((o) => o.id === selectedOrder.id);
    if (updated) {
      setSelectedOrder(updated);
    }
  }, [liveOrders, selectedOrder]);

  const isSuperAdmin = roleInfo?.role === 'super_admin';
  const isManager = roleInfo?.role === 'manager';
  const isPersonal = roleInfo?.role === 'personal';

  useEffect(() => {
    if (roleInfo?.role === 'manager' && (activeTab === 'catalog' || activeTab === 'settings')) {
      setActiveTab('orders');
    }
    if (
      roleInfo?.role === 'personal' &&
      (activeTab === 'catalog' || activeTab === 'settings' || activeTab === 'managers')
    ) {
      setActiveTab('orders');
    }
  }, [roleInfo, activeTab]);

  useEffect(() => {
    onActiveStaffManagerChange?.(roleInfo?.role === 'manager' ? roleInfo.manager : null);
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
      managers.map(async (m) => [m.id, await checkManagerAccessInFirestore(m.ownerEmail)] as const)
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

  async function handleGoogleLogin() {
    setAuthError(null);
    writeStoredStaffMeta(null, sessionPersistence);
    onManagerTokenChange?.(null, sessionPersistence);
    try {
      await setAuthPersistenceMode(sessionPersistence);
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred.user.email?.toLowerCase() === ADMIN_EMAIL) {
        const adminRef = doc(db, 'admins', cred.user.uid);
        try {
          const existingSnap = await getDoc(adminRef);
          if (existingSnap.exists()) {
            await updateDoc(adminRef, {
              email: cred.user.email,
              displayName: cred.user.displayName || 'Administrador General',
            });
          } else {
            await setDoc(adminRef, {
              uid: cred.user.uid,
              email: cred.user.email,
              displayName: cred.user.displayName || 'Administrador General',
              createdAt: serverTimestamp(),
            });
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `admins/${cred.user.uid}`);
        }
      }
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'No se pudo iniciar sesión con Google.'
      );
    }
  }

  async function handleManagerCredentialsLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setRoleDeniedEmail(null);

    if (ipStatus?.bloqueado) {
      setAuthError(
        `Tu IP (${ipStatus.ip}) está bloqueada durante ${ipStatus.minutosRestantes} min tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`
      );
      return;
    }

    setMgrLoggingIn(true);
    try {
      const endpoint = loginTabRole === 'admin' ? '/api/auth-admin' : '/api/auth-pin';
      const payload =
        loginTabRole === 'admin'
          ? { username: mgrLoginUser, pin: mgrLoginPass }
          : { role: loginTabRole, username: mgrLoginUser, pin: mgrLoginPass };

      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        setAuthError(
          `El endpoint ${endpoint} devolvió una respuesta no válida (HTTP ${res.status}). Verifica que las funciones /api estén desplegadas en Vercel.`
        );
        return;
      }

      const data = (await res.json()) as {
        ok?: boolean;
        token?: string;
        role?: 'super_admin' | 'manager' | 'personal';
        staffRole?: StaffTabRole;
        email?: string;
        nombre?: string;
        empresa?: string;
        manager?: Manager | null;
        firebaseCustomToken?: string | null;
        ipStatus?: IpCheckStatus;
        ip?: string;
        ipDocId?: string;
        intentos?: number;
        maxIntentos?: number;
        bloqueado?: boolean;
        bloqueadoHasta?: string | null;
        minutosRestantes?: number;
        error?: string;
      };

      if (data.ipStatus) {
        setIpStatus(data.ipStatus);
      } else if (typeof data.intentos === 'number') {
        setIpStatus((prev) => ({
          ip: data.ip || prev?.ip || '—',
          ipDocId: data.ipDocId || prev?.ipDocId,
          intentos: data.intentos ?? 0,
          maxIntentos: data.maxIntentos ?? 3,
          bloqueado: Boolean(data.bloqueado),
          bloqueadoHasta: data.bloqueadoHasta ?? null,
          minutosRestantes: data.minutosRestantes ?? 0,
        }));
      }

      if (!res.ok || !data.token) {
        setAuthError(data.error || 'Usuario o PIN incorrectos.');
        return;
      }

      await setAuthPersistenceMode(sessionPersistence);
      if (data.firebaseCustomToken) {
        await signInWithServerCustomToken(data.firebaseCustomToken).catch(() => false);
      }

      const resolvedRole: AdminRoleInfo['role'] =
        data.role ||
        (loginTabRole === 'admin'
          ? 'super_admin'
          : loginTabRole === 'personal'
            ? 'personal'
            : 'manager');

      const meta: AdminRoleInfo = {
        role: resolvedRole,
        email: data.email || `@${mgrLoginUser.trim().toLowerCase()}`,
        manager: data.manager || null,
        staffName: data.nombre,
        staffEmpresa: data.empresa,
      };

      writeStoredStaffMeta(meta, sessionPersistence);
      setMgrLoginPass('');
      setRoleInfo(meta);
      onRefreshPublicCatalog();
      onManagerTokenChange?.(data.token, sessionPersistence);
    } catch {
      setAuthError('No se pudo conectar con la función de autenticación.');
    } finally {
      setMgrLoggingIn(false);
    }
  }

  async function handleSavePersonalUser(e: React.FormEvent) {
    e.preventDefault();
    if (!isSuperAdmin) return;
    const cleanName = staffNameInput.trim();
    const cleanEmail = staffEmailInput.trim().toLowerCase();
    const cleanUser = staffUserInput.trim().replace(/^@+/, '').toLowerCase();
    const cleanPin = staffPinInput.trim();

    if (cleanName.length < 2) {
      setActionBanner('Ingresa el nombre del Personal / Staff.');
      return;
    }
    if (!cleanEmail && !cleanUser) {
      setActionBanner('Ingresa al menos un correo Google o un Usuario + PIN para el Personal.');
      return;
    }
    if (cleanUser && cleanPin.length < 4) {
      setActionBanner('El PIN / clave del Personal debe tener al menos 4 caracteres.');
      return;
    }

    setSavingStaffUser(true);
    setActionBanner(null);
    try {
      const userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
      const empresa = staffEmpresaInput.trim() || config.storeName;
      await syncUsuarioAndLicencia({
        id: userId,
        role: 'personal',
        username: cleanUser || undefined,
        email: cleanEmail || undefined,
        nombre: cleanName,
        empresa,
        activa: true,
      });
      if (cleanUser && cleanPin.length >= 4) {
        await syncPinAccessRecord({
          role: 'personal',
          username: cleanUser,
          pin: cleanPin,
          nombre: cleanName,
          empresa,
          ownerEmail: cleanEmail || undefined,
          activa: true,
        });
      }
      const updated = await loadUsuariosFromFirestore();
      setStaffUsuarios(updated);
      setStaffNameInput('');
      setStaffEmailInput('');
      setStaffUserInput('');
      setStaffPinInput('');
      setActionBanner(
        `Personal "${cleanName}" habilitado en Firestore (${cleanEmail ? `Google: ${cleanEmail}` : `@${cleanUser}`}).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      setActionBanner(
        msg.includes('Missing or insufficient permissions')
          ? 'Inicia sesión con Google Admin para crear usuarios/licencias en Firestore.'
          : 'No se pudo guardar el usuario de Personal.'
      );
    } finally {
      setSavingStaffUser(false);
    }
  }

  async function handleTogglePersonalUser(u: UsuarioSistemaRecord) {
    if (!isSuperAdmin) return;
    try {
      await syncUsuarioAndLicencia({
        id: u.id,
        role: u.role,
        username: u.username,
        email: u.email,
        nombre: u.nombre,
        empresa: u.empresa,
        whatsappNumber: u.whatsappNumber,
        managerId: u.managerId,
        activa: !u.activa,
      });
      setStaffUsuarios(await loadUsuariosFromFirestore());
      setActionBanner(`Licencia de ${u.nombre} ${!u.activa ? 'activada' : 'pausada'}.`);
    } catch {
      setActionBanner('No se pudo actualizar la licencia.');
    }
  }

  async function handleDeletePersonalUser(u: UsuarioSistemaRecord) {
    if (!isSuperAdmin) return;
    try {
      await deleteUsuarioAndLicencia(u.id, u.email);
      setStaffUsuarios((prev) => prev.filter((item) => item.id !== u.id));
      setActionBanner(`Acceso de ${u.nombre} eliminado.`);
    } catch {
      setActionBanner('No se pudo eliminar el usuario.');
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
      void refreshIpStatus();
      setActionBanner(`IP ${rec.ip} desbloqueada y contador reseteado a 0 de 3.`);
    } finally {
      setUnlockingIpId(null);
    }
  }

  async function handleLogout() {
    autoSyncedRef.current = false;
    setActiveTab('orders');
    writeStoredStaffMeta(null, sessionPersistence);
    onManagerTokenChange?.(null, sessionPersistence);
    setRoleInfo(null);
    setAuthError(null);
    setRoleDeniedEmail(null);
    setRoleDeniedReason(null);
    setRoleDeniedDetail(null);
    populateManagerForm(null);
    if (user) {
      await signOut(auth);
    }
    void refreshIpStatus();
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
          if (!res.ok || !data.order) {
            setActionBanner(data.error || 'Error al actualizar el estado.');
            return;
          }
          setSelectedOrder(data.order);
          setStatusNote('');
          if (user && auth.currentUser?.uid === user.uid && isSuperAdmin) {
            void syncOrderToFirestore(data.order, user.uid).catch(() => {});
          }
          setActionBanner(
            `Pedido ${data.order.orderCode} actualizado a ${ORDER_STATUS_META[nextStatus].label}. Notificación push enviada al cliente.`
          );
          await fetchAdminDashboard();
          return;
        }
        setApiUnavailable(true);
      }

      if (user && auth.currentUser?.uid === user.uid && (isSuperAdmin || roleInfo?.role === 'manager')) {
        const updatedOrder = await updateOrderStatusInFirestore(order, nextStatus);
        setSelectedOrder(updatedOrder);
        setStatusNote('');
        setActionBanner(
          `Pedido ${updatedOrder.orderCode} actualizado a ${ORDER_STATUS_META[nextStatus].label} en Firestore.`
        );
        if (roleInfo) {
          await loadFirestoreDashboard(roleInfo);
        }
      }
    } catch {
      setActionBanner('Error al actualizar el estado del pedido.');
    } finally {
      setUpdatingOrder(false);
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
    if (!user) return;
    if (isSuperAdmin) {
      await syncManagerToFirestoreDoc(mgr);
      return;
    }
    try {
      const docRef = doc(db, 'managers', mgr.id);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const cleanStrictPhone = mgr.whatsappNumber.replace(/[^0-9+\-\s]/g, '').trim().slice(0, 24);
        await updateDoc(docRef, {
          managerName: mgr.managerName.trim().slice(0, 120),
          companyName: mgr.companyName.trim().slice(0, 120),
          whatsappNumber: cleanStrictPhone.length >= 7 ? cleanStrictPhone : '+595975635770',
          ...(mgr.companyRuc !== undefined ? { companyRuc: mgr.companyRuc.trim().slice(0, 32) } : {}),
          logoUrl: sanitizeSafeImageUrl(mgr.logoUrl, ''),
          ...(mgr.paymentAlias !== undefined ? { paymentAlias: mgr.paymentAlias.trim().slice(0, 120) } : {}),
          ...(mgr.bankName !== undefined ? { bankName: mgr.bankName.trim().slice(0, 80) } : {}),
          ...(mgr.bankAccountNumber !== undefined
            ? { bankAccountNumber: mgr.bankAccountNumber.trim().slice(0, 60) }
            : {}),
          ...(mgr.bankAccountHolder !== undefined
            ? { bankAccountHolder: mgr.bankAccountHolder.trim().slice(0, 120) }
            : {}),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `managers/${mgr.id}`);
    }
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

    try {
      const targetId = isManager ? roleInfo?.manager?.id || null : editingManagerId;
      const isEditing = Boolean(targetId);
      const normalizedLogo = mgrLogoUrl.trim();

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

          if (user) {
            await syncManagerToFirestore(data.manager, !isEditing);
          }

          const saved = data.manager;
          if (isSuperAdmin) {
            populateManagerForm(null);
          } else {
            populateManagerForm(saved);
            setRoleInfo((prev) =>
              prev && prev.role === 'manager' ? { ...prev, manager: saved } : prev
            );
            onActiveStaffManagerChange?.(saved);
          }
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
      if (normalizedLogo && !isValidSafeImageUrl(normalizedLogo, true)) {
        setActionBanner('El logo debe ser una imagen cargada desde tu dispositivo o una URL HTTPS válida.');
        return;
      }
      const now = new Date().toISOString();
      const existingMgr = targetId ? managers.find((m) => m.id === targetId) : undefined;
      const savedManager: Manager = {
        id: targetId || `mgr_${crypto.randomUUID().slice(0, 8)}`,
        username: isSuperAdmin ? cleanUsername || undefined : existingMgr?.username,
        hasPassword: Boolean(cleanPin.length >= 4 || existingMgr?.hasPassword),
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
      } else {
        populateManagerForm(savedManager);
        setRoleInfo((prev) =>
          prev && prev.role === 'manager' ? { ...prev, manager: savedManager } : prev
        );
        onActiveStaffManagerChange?.(savedManager);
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
      setActionBanner(
        detail.includes('Missing or insufficient permissions')
          ? 'Firestore rechazó el guardado del gerente (verifica haber iniciado sesión con la cuenta Google de Administrador General).'
          : 'Error al guardar los datos del gerente.'
      );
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

  function handleCopyText(key: string, value: string) {
    void navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  }

  const filteredOrders = useMemo(() => {
    return liveOrders.filter((order) => {
      const matchesStatus = statusFilter === 'all' || order.status === statusFilter;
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
  }, [liveOrders, statusFilter, searchQuery]);

  const kpis = useMemo(() => {
    const totalOrders = liveOrders.length;
    const paidRevenueCents = liveOrders
      .filter((o) => o.paymentStatus === 'paid')
      .reduce((acc, o) => acc + o.totalCents, 0);
    const pendingCount = liveOrders.filter(
      (o) => o.status === 'pending_payment' || o.status === 'paid' || o.status === 'preparing'
    ).length;
    const deliveredCount = liveOrders.filter((o) => o.status === 'delivered').length;
    return { totalOrders, paidRevenueCents, pendingCount, deliveredCount };
  }, [liveOrders]);

  if ((!authReady && !managerToken) || checkingRole) {
    return (
      <section className="max-w-3xl mx-auto px-6 py-20 text-center text-sm text-stone-500">
        Verificando sesión administrativa...
      </section>
    );
  }

  if ((!user && !managerToken) || !roleInfo) {
    const roleMeta: Record<
      StaffTabRole,
      {
        tabLabel: string;
        badge: string;
        googleText: string;
        userLabel: string;
        userPlaceholder: string;
        pinLabel: string;
        submitLabel: string;
      }
    > = {
      gerente: {
        tabLabel: 'GERENTE',
        badge: 'Dueño / Sucursal',
        googleText:
          'Inicia sesión con el correo Google autorizado en tu ficha de Gerente o en la colección licencias.',
        userLabel: 'Usuario de Gerencia',
        userPlaceholder: 'ej. carlos.sur',
        pinLabel: 'PIN / Clave de Gerente',
        submitLabel: 'Ingresar como Gerente',
      },
      personal: {
        tabLabel: 'PERSONAL',
        badge: 'Staff Operativo',
        googleText:
          'Inicia sesión con tu correo Google habilitado como Personal en las colecciones usuarios / licencias.',
        userLabel: 'Usuario de Personal / Staff',
        userPlaceholder: 'ej. laura.ventas',
        pinLabel: 'PIN / Clave de Personal',
        submitLabel: 'Ingresar como Personal',
      },
      admin: {
        tabLabel: 'ADMIN',
        badge: 'Administrador General',
        googleText:
          'Inicia sesión con la cuenta Google del Administrador General o una cuenta con rol admin en licencias.',
        userLabel: 'Usuario Administrador (ADMIN_USER)',
        userPlaceholder: 'admin',
        pinLabel: 'PIN Administrador (ADMIN_PIN)',
        submitLabel: 'Ingresar como Admin',
      },
    };

    const currentRoleMeta = roleMeta[loginTabRole];
    const currentAttempts = ipStatus?.intentos ?? 0;
    const maxAttempts = ipStatus?.maxIntentos ?? 3;
    const isIpBlocked = Boolean(ipStatus?.bloqueado);

    return (
      <section className="max-w-lg mx-auto px-4 sm:px-6 py-10 sm:py-14">
        <div className="bg-white border border-stone-200 rounded-2xl p-6 sm:p-8 space-y-5 shadow-xs">
          {/* Header */}
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-900 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-semibold text-stone-900 tracking-tight">
                Panel de Control y Acceso
              </h1>
              <p className="text-xs text-stone-500 mt-0.5">
                Acceso directo con Firebase Auth + Firestore y funciones Serverless.
              </p>
            </div>
          </div>

          {/* IP Security Card */}
          <div
            className={`rounded-xl border p-3.5 space-y-1.5 ${
              isIpBlocked
                ? 'bg-rose-50 border-rose-200 text-rose-900'
                : 'bg-amber-50/70 border-amber-200 text-stone-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold">
                {isIpBlocked ? (
                  <ShieldAlert className="w-4 h-4 text-rose-700 shrink-0" />
                ) : (
                  <ShieldCheck className="w-4 h-4 text-emerald-800 shrink-0" />
                )}
                <span>{isIpBlocked ? 'IP bloqueada temporalmente' : 'Seguridad por IP activa'}</span>
              </div>
              <span
                className={`text-[11px] font-mono-num font-semibold px-2 py-0.5 rounded-md border ${
                  isIpBlocked
                    ? 'bg-white border-rose-200 text-rose-800'
                    : 'bg-white border-amber-200 text-stone-800'
                }`}
              >
                {currentAttempts} de {maxAttempts} intentos
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-600">
              <span>
                IP detectada:{' '}
                <strong className="font-mono-num text-stone-900">
                  {loadingIpStatus && !ipStatus ? 'Verificando...' : ipStatus?.ip || 'Local'}
                </strong>
              </span>
              <span className="italic">
                {isIpBlocked
                  ? `Bloqueo de ${ipStatus?.minutosRestantes ?? 15} min activo`
                  : 'Tras 3 fallos se bloquea 15 min'}
              </span>
            </div>
            {isIpBlocked && (
              <p className="text-[11px] text-rose-800 pt-1 leading-relaxed">
                Superaste los 3 intentos consecutivos. Solo el{' '}
                <strong>Administrador General</strong> puede desbloquear tu IP desde la pestaña{' '}
                <strong>Configuración</strong> de su panel (o espera {ipStatus?.minutosRestantes ?? 15}{' '}
                minutos).
              </p>
            )}
          </div>

          {/* 3 Role Tabs */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-medium text-stone-500">
              <span>Solapas de acceso</span>
              <span className="font-semibold text-emerald-900">{currentRoleMeta.badge}</span>
            </div>
            <div
              role="tablist"
              aria-label="Seleccionar rol de acceso"
              className="grid grid-cols-3 gap-1.5 p-1 bg-stone-100 rounded-xl"
            >
              {(['gerente', 'personal', 'admin'] as StaffTabRole[]).map((tabKey) => {
                const selected = loginTabRole === tabKey;
                return (
                  <button
                    key={tabKey}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setLoginTabRole(tabKey);
                      setAuthError(null);
                    }}
                    className={`min-h-[42px] px-2 py-2 text-xs font-semibold rounded-lg transition-colors ${
                      selected
                        ? 'bg-emerald-900 text-white shadow-xs'
                        : 'text-stone-700 hover:bg-white/80 hover:text-stone-900'
                    }`}
                  >
                    {roleMeta[tabKey].tabLabel}
                  </button>
                );
              })}
            </div>
          </div>

          {roleDeniedEmail && (
            <div className="text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3.5 space-y-2">
              <p>
                La cuenta actual (<span className="font-mono-num">{roleDeniedEmail}</span>) no tiene
                licencia habilitada en Firestore para este acceso.
              </p>
              <p className="text-[11px] text-rose-700">
                {roleDeniedReason === 'inactive' ? (
                  <>
                    El acceso asociado a{' '}
                    <span className="font-mono-num font-semibold">{roleDeniedEmail}</span> figura
                    como <strong>pausado</strong>. Solicita al Administrador General (
                    <span className="font-mono-num">{ADMIN_EMAIL}</span>) que lo reactive.
                  </>
                ) : roleDeniedReason === 'unverified_email' ? (
                  <>
                    Tu cuenta de Google no reporta el correo como verificado ante Firebase Auth.
                  </>
                ) : (
                  <>
                    No existe una licencia activa en <span className="font-mono-num">licencias</span>{' '}
                    ni perfil asignado para{' '}
                    <span className="font-mono-num font-semibold">{roleDeniedEmail}</span>. El
                    Administrador General debe registrarte desde su panel.
                  </>
                )}
              </p>
              {roleDeniedDetail && (
                <p className="text-[11px] font-mono-num text-rose-700/90 bg-white/70 border border-rose-200 rounded-lg px-2.5 py-1.5 break-all">
                  Detalle Firebase: {roleDeniedDetail}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-3 pt-0.5">
                <button
                  type="button"
                  onClick={() => setRoleRetryTick((prev) => prev + 1)}
                  className="underline font-semibold"
                >
                  Reintentar verificación
                </button>
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="underline font-medium"
                >
                  Cerrar sesión e intentar con otra cuenta
                </button>
              </div>
            </div>
          )}

          {authError && (
            <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3 leading-relaxed">
              {authError}
            </p>
          )}

          {/* Option A: Google Auth */}
          <div className="rounded-xl border border-stone-200 bg-stone-50/60 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-stone-900">
                Opción A · Acceder con Google
              </p>
              <span className="text-[10px] font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                Licencia Firebase
              </span>
            </div>
            <p className="text-xs text-stone-600 leading-relaxed">{currentRoleMeta.googleText}</p>
            <button
              type="button"
              onClick={() => void handleGoogleLogin()}
              className="w-full min-h-[46px] py-2.5 px-4 text-sm font-semibold text-stone-900 bg-white border border-stone-300 rounded-xl hover:bg-stone-100 transition-colors flex items-center justify-center gap-2.5"
            >
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#4285F4"
                  d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                />
                <path
                  fill="#EA4335"
                  d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                />
              </svg>
              <span>Continuar con Google</span>
            </button>
          </div>

          {/* Divider */}
          <div className="relative py-0.5">
            <div className="border-t border-stone-200" />
            <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white px-3 text-[11px] uppercase tracking-wider text-stone-400">
              O ingresar con Usuario y PIN
            </span>
          </div>

          {/* Option B: Username and PIN */}
          <form onSubmit={handleManagerCredentialsLogin} className="space-y-3.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-stone-900">
              <KeyRound className="w-4 h-4 text-emerald-900" />
              <span>Opción B · Usuario y PIN / Clave ({currentRoleMeta.tabLabel})</span>
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">
                {currentRoleMeta.userLabel}
              </label>
              <input
                type="text"
                required
                autoComplete="username"
                disabled={isIpBlocked}
                value={mgrLoginUser}
                onChange={(e) => setMgrLoginUser(e.target.value)}
                placeholder={currentRoleMeta.userPlaceholder}
                className="w-full min-h-[44px] px-3.5 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num disabled:bg-stone-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">
                {currentRoleMeta.pinLabel}
              </label>
              <div className="relative">
                <input
                  type={showMgrLoginPass ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  disabled={isIpBlocked}
                  value={mgrLoginPass}
                  onChange={(e) => setMgrLoginPass(e.target.value)}
                  placeholder="••••••••"
                  className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num disabled:bg-stone-100"
                />
                <button
                  type="button"
                  onClick={() => setShowMgrLoginPass((prev) => !prev)}
                  aria-label={showMgrLoginPass ? 'Ocultar PIN o clave' : 'Mostrar PIN o clave'}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
                >
                  {showMgrLoginPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {/* Session Persistence Visual Selector */}
            <div className="pt-1 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-medium text-stone-600">
                <span>Persistencia de sesión</span>
                <span className="font-mono-num text-stone-400">
                  {sessionPersistence === 'local' ? 'localStorage' : 'sessionStorage'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => onSessionPersistenceChange?.('local')}
                  className={`min-h-[42px] px-3 py-2 rounded-xl border text-xs font-semibold transition-colors text-left ${
                    sessionPersistence === 'local'
                      ? 'bg-emerald-50 border-emerald-800 text-emerald-900'
                      : 'bg-white border-stone-200 text-stone-600 hover:bg-stone-50'
                  }`}
                >
                  <span className="block">Mantener activa</span>
                  <span className="block text-[10px] font-normal opacity-80">
                    Recordar en este equipo
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onSessionPersistenceChange?.('session')}
                  className={`min-h-[42px] px-3 py-2 rounded-xl border text-xs font-semibold transition-colors text-left ${
                    sessionPersistence === 'session'
                      ? 'bg-emerald-50 border-emerald-800 text-emerald-900'
                      : 'bg-white border-stone-200 text-stone-600 hover:bg-stone-50'
                  }`}
                >
                  <span className="block">Cerrar al salir</span>
                  <span className="block text-[10px] font-normal opacity-80">
                    Solo esta pestaña
                  </span>
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={mgrLoggingIn || isIpBlocked}
              className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
            >
              {isIpBlocked
                ? `Bloqueado (${ipStatus?.minutosRestantes ?? 15} min)`
                : mgrLoggingIn
                  ? 'Verificando acceso...'
                  : currentRoleMeta.submitLabel}
            </button>
          </form>
        </div>
      </section>
    );
  }

  const availableTabs: Array<{ key: AdminTab; label: string }> = isSuperAdmin
    ? [
        { key: 'orders', label: 'Pedidos en vivo' },
        { key: 'whatsapp', label: 'Enviar Catálogo WhatsApp' },
        { key: 'managers', label: `Gerentes (${managers.length})` },
        { key: 'catalog', label: 'Productos' },
        { key: 'settings', label: 'Configuración' },
      ]
    : isPersonal
      ? [
          { key: 'orders', label: 'Pedidos en vivo' },
          { key: 'whatsapp', label: 'Enviar Catálogo WhatsApp' },
        ]
      : [
          { key: 'orders', label: 'Mis Pedidos' },
          { key: 'whatsapp', label: 'Enviar Catálogo WhatsApp' },
          { key: 'managers', label: 'Mi Empresa y Cobros' },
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
                : isPersonal
                  ? `Personal / Staff: ${roleInfo.staffName || 'Operador'} · ${roleInfo.staffEmpresa || config.storeName} · ${roleInfo.email}`
                  : `Gerente: ${roleInfo.manager?.managerName} · ${roleInfo.manager?.companyName} · ${roleInfo.email}`}{' '}
              · {liveNotifications.length} eventos
            </p>
            <h1 className="text-xl sm:text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight mt-0.5 truncate">
              {isSuperAdmin
                ? 'Centro de Operaciones y Gerencias'
                : isPersonal
                  ? `Operaciones · ${roleInfo.staffEmpresa || config.storeName}`
                  : roleInfo.manager?.companyName}
            </h1>
          </div>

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

      {/* TAB 1: ORDERS IN REAL TIME */}
      {activeTab === 'orders' && (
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
              <p className="text-xs text-stone-500">Por procesar</p>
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
            <div className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl overflow-hidden">
              <div className="p-4 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar por pedido, N° cliente, nombre..."
                  className="min-h-[40px] px-3.5 py-2 text-sm sm:text-xs border border-stone-200 rounded-xl w-full sm:w-64 focus:outline-none focus:border-emerald-800"
                />
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as 'all' | OrderStatus)}
                  className="min-h-[40px] px-3 py-2 text-sm sm:text-xs border border-stone-200 rounded-xl bg-white text-stone-700"
                >
                  <option value="all">Todos los estados</option>
                  {(Object.keys(ORDER_STATUS_META) as OrderStatus[]).map((st) => (
                    <option key={st} value={st}>
                      {ORDER_STATUS_META[st].label}
                    </option>
                  ))}
                </select>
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
                  {filteredOrders.map((order) => {
                    const meta = ORDER_STATUS_META[order.status];
                    const selected = selectedOrder?.id === order.id;
                    return (
                      <button
                        key={order.id}
                        type="button"
                        onClick={() => {
                          setSelectedOrder(order);
                          if (typeof window !== 'undefined' && window.innerWidth < 1024) {
                            window.setTimeout(() => {
                              orderInspectorRef.current?.scrollIntoView({
                                behavior: 'smooth',
                                block: 'start',
                              });
                            }, 50);
                          }
                        }}
                        className={`w-full text-left px-4 sm:px-5 py-3.5 sm:py-4 flex items-center justify-between gap-3 sm:gap-4 transition-colors ${
                          selected ? 'bg-stone-100/80' : 'hover:bg-stone-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                            <span className="font-mono-num font-semibold text-stone-900">
                              {order.orderCode}
                            </span>
                            {order.clientCode && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-num font-medium text-emerald-900">
                                  {order.clientCode}
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="truncate">{order.customerName}</span>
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

                        <div className="text-right shrink-0">
                          <p className="text-sm font-semibold text-stone-900 font-mono-num">
                            {formatMoney(order.totalCents, order.currency)}
                          </p>
                          <p className={`text-xs font-medium mt-0.5 ${meta.textClass}`}>
                            {meta.label}
                          </p>
                        </div>
                      </button>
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
                  <div className="pb-4 border-b border-stone-200 flex items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-mono-num text-stone-500">
                        {selectedOrder.orderCode}
                        {selectedOrder.clientCode ? ` · Cliente ${selectedOrder.clientCode}` : ''} ·{' '}
                        {formatDateTime(selectedOrder.createdAt)}
                      </p>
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
                      className={`text-xs font-semibold ${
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
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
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
                  : `El catálogo incluirá el nombre de ${roleInfo.manager?.companyName}, tu número (${roleInfo.manager?.whatsappNumber}) y tus datos de cobro.`}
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
                      .filter((m) => m.active)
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
                  {products.map((p) => {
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
          {/* Manager Profile / Registration Form */}
          <div className="lg:col-span-5 bg-white border border-stone-200 rounded-2xl p-6">
            <div className="flex items-center justify-between gap-2 mb-4">
              <div className="flex items-center gap-2">
                {editingManagerId ? (
                  <Building2 className="w-4 h-4 text-emerald-900" />
                ) : (
                  <UserPlus className="w-4 h-4 text-emerald-900" />
                )}
                <h2 className="text-lg font-semibold text-stone-900">
                  {isManager
                    ? 'Mi Empresa, WhatsApp y Cobros'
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

              {isSuperAdmin ? (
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
                        pattern="[a-zA-Z0-9._\-]+"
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
              ) : (
                <div className="pt-3 border-t border-stone-200 space-y-2">
                  <label className="block text-xs font-medium text-stone-700">
                    Cambiar mi PIN / clave de acceso (opcional)
                  </label>
                  <div className="relative">
                    <input
                      type={showMgrFormPass ? 'text' : 'password'}
                      minLength={4}
                      maxLength={128}
                      value={mgrPassword}
                      onChange={(e) => setMgrPassword(e.target.value)}
                      placeholder="Dejar vacío para mantener tu clave actual"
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

              <button
                type="submit"
                disabled={savingManager}
                className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
              >
                {savingManager
                  ? 'Guardando...'
                  : editingManagerId
                    ? 'Guardar cambios de gerencia'
                    : 'Registrar gerente'}
              </button>
            </form>
          </div>

          {/* Managers List / Self Catalog Link */}
          <div className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl p-6 space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-stone-900">
                {isSuperAdmin
                  ? `Gerentes registrados (${managers.length})`
                  : 'Tu enlace de catálogo WhatsApp'}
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
                {managers.map((mgr) => {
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
                            {mgr.username ? ` · Usuario: @${mgr.username}` : ''}
                            {mgr.hasPassword ? ' · Clave asignada' : ''}
                            {mgr.ownerEmail ? ` · ${mgr.ownerEmail}` : ''}
                          </p>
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

          {isSuperAdmin && (
            <div className="lg:col-span-12 bg-white border border-stone-200 rounded-2xl p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-semibold text-stone-900">
                    Personal / Staff y Licencias (<span className="font-mono-num">usuarios</span> /{' '}
                    <span className="font-mono-num">licencias</span>)
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Habilita cuentas de Personal por correo Google o Usuario + PIN para operar pedidos en la solapa <strong>PERSONAL</strong>.
                  </p>
                </div>
                <span className="text-xs font-medium text-stone-600 font-mono-num">
                  {staffUsuarios.length} registros
                </span>
              </div>

              <form onSubmit={handleSavePersonalUser} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end bg-stone-50 border border-stone-200 rounded-xl p-4">
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Nombre *
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    value={staffNameInput}
                    onChange={(e) => setStaffNameInput(e.target.value)}
                    placeholder="Ej. Laura Gómez"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Empresa / Sucursal
                  </label>
                  <input
                    type="text"
                    value={staffEmpresaInput}
                    onChange={(e) => setStaffEmpresaInput(e.target.value)}
                    placeholder="Sucursal Central"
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
                    Usuario (opcional)
                  </label>
                  <input
                    type="text"
                    value={staffUserInput}
                    onChange={(e) => setStaffUserInput(e.target.value.toLowerCase())}
                    placeholder="laura.staff"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    PIN / Clave
                  </label>
                  <input
                    type="text"
                    value={staffPinInput}
                    onChange={(e) => setStaffPinInput(e.target.value)}
                    placeholder="Mín. 4 dígitos"
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-stone-200 rounded-xl font-mono-num bg-white"
                  />
                </div>
                <button
                  type="submit"
                  disabled={savingStaffUser}
                  className="min-h-[42px] px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50"
                >
                  {savingStaffUser ? 'Guardando...' : 'Habilitar Personal'}
                </button>
              </form>

              {staffUsuarios.length > 0 && (
                <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl">
                  {staffUsuarios.map((u) => (
                    <div
                      key={u.id}
                      className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-stone-900">{u.nombre}</span>
                          <span className="uppercase text-[10px] font-semibold px-2 py-0.5 rounded bg-stone-100 text-stone-700">
                            {u.role}
                          </span>
                          <span
                            className={`font-medium ${
                              u.activa ? 'text-emerald-800' : 'text-rose-700'
                            }`}
                          >
                            {u.activa ? 'Licencia activa' : 'Pausada'}
                          </span>
                        </div>
                        <p className="text-stone-500 font-mono-num mt-0.5 truncate">
                          {u.empresa ? `${u.empresa} · ` : ''}
                          {u.username ? `@${u.username}` : ''}
                          {u.username && u.email ? ' · ' : ''}
                          {u.email || ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleTogglePersonalUser(u)}
                          className="min-h-[34px] px-3 py-1 border border-stone-200 rounded-lg font-medium text-stone-700 hover:bg-stone-50"
                        >
                          {u.activa ? 'Pausar' : 'Activar'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeletePersonalUser(u)}
                          aria-label={`Eliminar ${u.nombre}`}
                          className="min-h-[34px] min-w-[34px] flex items-center justify-center text-stone-400 hover:text-rose-700 rounded-lg hover:bg-stone-100"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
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
              {products.map((p) => (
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
                            : 'O pega URL HTTPS del logo (vacío = Vida Libre)'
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
                    void refreshIpStatus();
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
                  {ipRecords.map((rec) => {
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
                    .filter((m) => m.active)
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
