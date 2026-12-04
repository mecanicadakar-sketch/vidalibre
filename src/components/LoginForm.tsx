import { useCallback, useEffect, useState } from 'react';
import { signInWithPopup, signOut, type User } from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { Check, Copy, ExternalLink, Eye, EyeOff, KeyRound, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  AdminRoleInfo,
  IpCheckStatus,
  Manager,
  SessionPersistenceMode,
  StaffTabRole,
} from '../types.ts';
import { apiFetch } from '../lib/api.ts';
import {
  auth,
  db,
  FIREBASE_AUTH_SETTINGS_URL,
  formatFirebaseGoogleAuthError,
  googleProvider,
  handleFirestoreError,
  isUnauthorizedDomainError,
  OperationType,
  setAuthPersistenceMode,
  signInWithServerCustomToken,
} from '../lib/firebase.ts';
import {
  resolveFirestoreRoleForUser,
  type ManagerLookupResult,
} from '../lib/firestoreSync.ts';

const ADMIN_EMAIL = 'mecanicadakar@gmail.com';

export interface LoginFormProps {
  sessionPersistence?: SessionPersistenceMode;
  onSessionPersistenceChange?: (mode: SessionPersistenceMode) => void;
  onGoogleAuthenticated?: (user: User, roleInfo: AdminRoleInfo) => void;
  onPinAuthenticated?: (
    token: string,
    roleInfo: AdminRoleInfo,
    persistence: SessionPersistenceMode
  ) => void;
  onLogout?: () => Promise<void> | void;
  onRetryRoleCheck?: () => void;
  roleDeniedEmail?: string | null;
  roleDeniedReason?: ManagerLookupResult['status'] | null;
  roleDeniedDetail?: string | null;
  externalError?: string | null;
  defaultStoreName?: string;
  defaultWhatsappNumber?: string;
}

const ROLE_META: Record<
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
    tabLabel: 'GERENTES',
    badge: 'Titular / Comercio',
    googleText:
      'Inicia sesión con el correo Google autorizado en tu ficha de Gerente o en la colección licencias.',
    userLabel: 'Usuario de Gerente',
    userPlaceholder: 'ej. mabel',
    pinLabel: 'PIN / Clave de Gerente',
    submitLabel: 'Ingresar como Gerente',
  },
  personal: {
    tabLabel: 'PERSONAL',
    badge: 'Personal / Pedidos y Caja',
    googleText:
      'Inicia sesión con tu correo Google habilitado como Personal autorizado para gestionar pedidos, caja y WhatsApp.',
    userLabel: 'Usuario de Personal',
    userPlaceholder: 'ej. juan.caja',
    pinLabel: 'Contraseña / PIN de Personal',
    submitLabel: 'Ingresar como Personal',
  },
  admin: {
    tabLabel: 'ADMINISTRADOR',
    badge: 'Administrador General',
    googleText:
      'Inicia sesión con la cuenta Google del Administrador General o una cuenta con rol admin en licencias.',
    userLabel: 'Usuario Administrador (ADMIN_USER)',
    userPlaceholder: 'admin',
    pinLabel: 'PIN Administrador (ADMIN_PIN)',
    submitLabel: 'Ingresar como Administrador',
  },
};

export function LoginForm({
  sessionPersistence = 'session',
  onGoogleAuthenticated,
  onPinAuthenticated,
  onLogout,
  onRetryRoleCheck,
  roleDeniedEmail = null,
  roleDeniedReason = null,
  roleDeniedDetail = null,
  externalError = null,
  defaultStoreName = 'Venta Libre Catalogo',
  defaultWhatsappNumber = '+595975635770',
}: LoginFormProps) {
  const [loginTabRole, setLoginTabRole] = useState<StaffTabRole>('gerente');
  const [ipStatus, setIpStatus] = useState<IpCheckStatus | null>(null);
  const [loadingIpStatus, setLoadingIpStatus] = useState(false);

  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [submittingPin, setSubmittingPin] = useState(false);
  const [submittingGoogle, setSubmittingGoogle] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [unauthorizedDomain, setUnauthorizedDomain] = useState<string | null>(null);
  const [copiedDomain, setCopiedDomain] = useState(false);
  const [localDenied, setLocalDenied] = useState<{
    email: string;
    reason: ManagerLookupResult['status'] | null;
    detail: string | null;
  } | null>(null);

  const activePersistence: SessionPersistenceMode =
    sessionPersistence === 'session' ? 'session' : 'session';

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
    void refreshIpStatus();
  }, [refreshIpStatus]);

  async function handleGoogleLogin() {
    setAuthError(null);
    setUnauthorizedDomain(null);
    setLocalDenied(null);
    setSubmittingGoogle(true);
    try {
      try {
        window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
      } catch {
        // Ignore storage errors
      }
      await setAuthPersistenceMode(activePersistence);
      const cred = await signInWithPopup(auth, googleProvider);
      const fbUser = cred.user;

      if (fbUser.email?.toLowerCase() === ADMIN_EMAIL) {
        const adminRef = doc(db, 'admins', fbUser.uid);
        try {
          const existingSnap = await getDoc(adminRef);
          if (existingSnap.exists()) {
            await updateDoc(adminRef, {
              email: fbUser.email,
              displayName: fbUser.displayName || 'Administrador General',
            });
          } else {
            await setDoc(adminRef, {
              uid: fbUser.uid,
              email: fbUser.email,
              displayName: fbUser.displayName || 'Administrador General',
              createdAt: serverTimestamp(),
            });
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `admins/${fbUser.uid}`);
        }
      }

      const resolution = await resolveFirestoreRoleForUser(fbUser, {
        storeName: defaultStoreName,
        whatsappNumber: defaultWhatsappNumber,
      });

      if (!resolution.roleInfo) {
        setLocalDenied({
          email: fbUser.email || 'Cuenta actual',
          reason: resolution.deniedReason,
          detail: resolution.deniedDetail,
        });
        return;
      }

      const resolvedRole = resolution.roleInfo.role;
      if (resolvedRole === 'cliente') {
        await signOut(auth).catch(() => {});
        setAuthError(
          'Esta cuenta corresponde a un Cliente. Por favor ingresa desde el Panel Cliente externo con tu usuario y contraseña.'
        );
        return;
      }

      const tabMatches =
        resolvedRole === 'super_admin' ||
        (loginTabRole === 'gerente' && resolvedRole === 'manager') ||
        (loginTabRole === 'personal' && resolvedRole === 'personal');

      if (!tabMatches) {
        const expectedTabLabel =
          resolvedRole === 'manager'
            ? 'GERENTES'
            : resolvedRole === 'personal'
              ? 'PERSONAL'
              : 'ADMINISTRADOR';
        await signOut(auth).catch(() => {});
        setAuthError(
          `Esta cuenta tiene rol ${expectedTabLabel} en Firestore, pero seleccionaste la solapa ${ROLE_META[loginTabRole].tabLabel}. Cambia a la solapa ${expectedTabLabel} para ingresar.`
        );
        return;
      }

      onGoogleAuthenticated?.(fbUser, resolution.roleInfo);
    } catch (err) {
      if (isUnauthorizedDomainError(err)) {
        const host = typeof window !== 'undefined' ? window.location.hostname : '';
        setUnauthorizedDomain(host || 'este dominio');
      }
      setAuthError(formatFirebaseGoogleAuthError(err));
    } finally {
      setSubmittingGoogle(false);
    }
  }

  async function handlePinSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setUnauthorizedDomain(null);
    setLocalDenied(null);

    if (ipStatus?.bloqueado) {
      setAuthError(
        `Tu IP (${ipStatus.ip}) está bloqueada durante ${ipStatus.minutosRestantes} min tras 3 intentos fallidos. Solo el Administrador puede desbloquearla desde su panel.`
      );
      return;
    }

    setSubmittingPin(true);
    try {
      const endpoint = loginTabRole === 'admin' ? '/api/auth-admin' : '/api/auth-pin';
      const payload =
        loginTabRole === 'admin'
          ? { username, pin }
          : { role: loginTabRole, username, pin };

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
        role?: 'super_admin' | 'manager' | 'cliente' | 'personal';
        staffRole?: StaffTabRole;
        email?: string;
        nombre?: string;
        empresa?: string;
        managerId?: string | null;
        clientCode?: string | null;
        customerPhone?: string | null;
        ruc?: string | null;
        credHash?: string | null;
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

      try {
        window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
      } catch {
        // Ignore storage errors
      }
      await setAuthPersistenceMode(activePersistence);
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
        email: data.email || `@${username.trim().toLowerCase()}`,
        manager: data.manager || null,
        staffName: data.nombre,
        staffEmpresa: data.empresa,
        clientCode: data.clientCode || undefined,
        customerPhone: data.customerPhone || undefined,
        ruc: data.ruc || undefined,
        credHash: data.credHash || undefined,
      };

      setPin('');
      onPinAuthenticated?.(data.token, meta, activePersistence);
    } catch {
      setAuthError('No se pudo conectar con la función de autenticación.');
    } finally {
      setSubmittingPin(false);
    }
  }

  const currentRoleMeta = ROLE_META[loginTabRole];
  const currentAttempts = ipStatus?.intentos ?? 0;
  const maxAttempts = ipStatus?.maxIntentos ?? 3;
  const isIpBlocked = Boolean(ipStatus?.bloqueado);
  const shownDeniedEmail = roleDeniedEmail || localDenied?.email || null;
  const shownDeniedReason = roleDeniedEmail ? roleDeniedReason : localDenied?.reason || null;
  const shownDeniedDetail = roleDeniedEmail ? roleDeniedDetail : localDenied?.detail || null;
  const displayedError = authError || externalError;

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
                    setUnauthorizedDomain(null);
                    setLocalDenied(null);
                    setUsername('');
                    setPin('');
                  }}
                  className={`min-h-[42px] px-2 py-2 text-xs font-semibold rounded-lg transition-colors ${
                    selected
                      ? 'bg-emerald-900 text-white shadow-xs'
                      : 'text-stone-700 hover:bg-white/80 hover:text-stone-900'
                  }`}
                >
                  {ROLE_META[tabKey].tabLabel}
                </button>
              );
            })}
          </div>
        </div>

        {shownDeniedEmail && (
          <div className="text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3.5 space-y-2">
            <p>
              La cuenta actual (<span className="font-mono-num">{shownDeniedEmail}</span>) no tiene
              licencia habilitada en Firestore para este acceso.
            </p>
            <p className="text-[11px] text-rose-700">
              {shownDeniedReason === 'inactive' ? (
                <>
                  El acceso asociado a{' '}
                  <span className="font-mono-num font-semibold">{shownDeniedEmail}</span> figura como{' '}
                  <strong>pausado</strong>. Solicita al Administrador General (
                  <span className="font-mono-num">{ADMIN_EMAIL}</span>) que lo reactive.
                </>
              ) : shownDeniedReason === 'unverified_email' ? (
                <>Tu cuenta de Google no reporta el correo como verificado ante Firebase Auth.</>
              ) : (
                <>
                  No existe una licencia activa en <span className="font-mono-num">licencias</span> ni
                  perfil asignado para{' '}
                  <span className="font-mono-num font-semibold">{shownDeniedEmail}</span>. El
                  Administrador General debe registrarte desde su panel.
                </>
              )}
            </p>
            {shownDeniedDetail && (
              <p className="text-[11px] font-mono-num text-rose-700/90 bg-white/70 border border-rose-200 rounded-lg px-2.5 py-1.5 break-all">
                Detalle Firebase: {shownDeniedDetail}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3 pt-0.5">
              {onRetryRoleCheck && (
                <button
                  type="button"
                  onClick={onRetryRoleCheck}
                  className="underline font-semibold"
                >
                  Reintentar verificación
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setLocalDenied(null);
                  if (onLogout) {
                    void onLogout();
                  } else {
                    void signOut(auth).catch(() => {});
                  }
                }}
                className="underline font-medium"
              >
                Cerrar sesión e intentar con otra cuenta
              </button>
            </div>
          </div>
        )}

        {unauthorizedDomain ? (
          <div className="text-xs bg-amber-50 border border-amber-300 text-amber-950 rounded-xl p-4 space-y-2.5">
            <p className="font-semibold text-rose-900">
              Dominio aún no autorizado en Firebase Auth ({unauthorizedDomain})
            </p>
            <p className="leading-relaxed text-amber-950">
              Para usar <strong>Continuar con Google</strong> en{' '}
              <span className="font-mono-num font-semibold">{unauthorizedDomain}</span>, autoriza este dominio una sola vez en tu proyecto Firebase:
            </p>
            <ol className="list-decimal list-inside space-y-1 text-[11px] text-amber-950 leading-relaxed">
              <li>Copia el dominio exacto de abajo.</li>
              <li>Abre <strong>Firebase Console → Authentication → Settings → Authorized domains</strong>.</li>
              <li>Toca <strong>Add domain</strong>, pega el dominio y luego recarga esta página.</li>
            </ol>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(unauthorizedDomain);
                  setCopiedDomain(true);
                  setTimeout(() => setCopiedDomain(false), 2000);
                }}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-stone-900 bg-white border border-amber-300 rounded-lg hover:bg-amber-100/60"
              >
                {copiedDomain ? (
                  <Check className="w-3.5 h-3.5 text-emerald-700" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedDomain ? 'Dominio copiado' : `Copiar "${unauthorizedDomain}"`}
              </button>
              <a
                href={FIREBASE_AUTH_SETTINGS_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Abrir Firebase Console
              </a>
            </div>
            <p className="text-[11px] text-amber-900 pt-0.5 leading-relaxed">
              También puedes iniciar sesión con Google desde el enlace de vista previa de AI Studio o usar <strong>Opción B (Usuario y PIN)</strong> abajo si configuraste <span className="font-mono-num">ADMIN_USER</span> y <span className="font-mono-num">ADMIN_PIN</span> en Vercel.
            </p>
          </div>
        ) : (
          displayedError && (
            <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3 leading-relaxed">
              {displayedError}
            </p>
          )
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
            disabled={submittingGoogle}
            onClick={() => void handleGoogleLogin()}
            className="w-full min-h-[46px] py-2.5 px-4 text-sm font-semibold text-stone-900 bg-white border border-stone-300 rounded-xl hover:bg-stone-100 disabled:opacity-60 transition-colors flex items-center justify-center gap-2.5"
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
            <span>{submittingGoogle ? 'Validando en Firebase...' : 'Continuar con Google'}</span>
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
        <form onSubmit={handlePinSubmit} className="space-y-3.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-stone-900">
            <KeyRound className="w-4 h-4 text-emerald-900" />
            <span>Opción B · Usuario y PIN / Clave ({currentRoleMeta.tabLabel})</span>
          </div>

          <div>
            <label className="block text-xs font-medium text-stone-700 mb-1">
              {currentRoleMeta.userLabel}
            </label>
            <input
              id={`login-${loginTabRole}-user`}
              name={`login_${loginTabRole}_user`}
              type="text"
              required
              autoComplete={loginTabRole === 'admin' ? 'off' : 'username'}
              disabled={isIpBlocked}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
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
                id={`login-${loginTabRole}-pin`}
                name={`login_${loginTabRole}_pin`}
                type={showPin ? 'text' : 'password'}
                required
                autoComplete={loginTabRole === 'admin' ? 'off' : 'current-password'}
                disabled={isIpBlocked}
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="••••••••"
                className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-base sm:text-sm border border-stone-200 rounded-xl font-mono-num disabled:bg-stone-100"
              />
              <button
                type="button"
                onClick={() => setShowPin((prev) => !prev)}
                aria-label={showPin ? 'Ocultar PIN o clave' : 'Mostrar PIN o clave'}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg"
              >
                {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={submittingPin || isIpBlocked}
            className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
          >
            {isIpBlocked
              ? `Bloqueado (${ipStatus?.minutosRestantes ?? 15} min)`
              : submittingPin
                ? 'Verificando acceso...'
                : currentRoleMeta.submitLabel}
          </button>
        </form>
      </div>
    </section>
  );
}
