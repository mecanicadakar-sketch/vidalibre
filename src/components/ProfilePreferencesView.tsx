import { useCallback, useEffect, useMemo, useState } from 'react';
import { signInWithPopup, signOut, type User } from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  Bell,
  BellOff,
  CheckCircle2,
  ExternalLink,
  LogOut,
  Mail,
  MessageCircle,
  Monitor,
  Save,
  Send,
  UserCheck,
} from 'lucide-react';
import type {
  ChannelToggles,
  NotificationChannel,
  NotificationDispatchLog,
  NotificationTopic,
  UserNotificationPreferences,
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
} from '../lib/firebase.ts';
import { formatDateTime } from '../lib/format.ts';
import { enablePushNotifications } from '../lib/realtime.ts';

interface ProfilePreferencesViewProps {
  user: User | null;
  authReady: boolean;
  onNotifyToast: (title: string, body: string) => void;
}

const DEFAULT_CHANNELS: Record<NotificationTopic, ChannelToggles> = {
  newOrders: { whatsapp: true, browser: true, email: true },
  statusUpdates: { whatsapp: true, browser: true, email: true },
  paymentAlerts: { whatsapp: true, browser: true, email: true },
  catalogPromos: { whatsapp: true, browser: false, email: false },
};

const TOPIC_ROWS: Array<{
  key: NotificationTopic;
  title: string;
  description: string;
}> = [
  {
    key: 'newOrders',
    title: 'Nuevos pedidos confirmados',
    description: 'Alertas inmediatas cuando se registra o confirma una compra en el catálogo.',
  },
  {
    key: 'statusUpdates',
    title: 'Actualizaciones de estado del pedido',
    description: 'Notificaciones cuando el pedido pasa a pagado, en preparación, enviado o entregado.',
  },
  {
    key: 'paymentAlerts',
    title: 'Confirmaciones de pago y cobros',
    description: 'Avisos de acreditación por tarjeta en línea o validación de transferencias.',
  },
  {
    key: 'catalogPromos',
    title: 'Envíos de catálogo y novedades',
    description: 'Recepción de enlaces de catálogo actualizado, stock y promociones.',
  },
];

const CHANNEL_META: Array<{
  key: NotificationChannel;
  label: string;
  hint: string;
}> = [
  { key: 'whatsapp', label: 'WhatsApp', hint: 'Mensajes directos al número registrado' },
  { key: 'browser', label: 'Navegador', hint: 'Alertas en vivo y notificaciones Push' },
  { key: 'email', label: 'Email', hint: 'Resúmenes al correo verificado' },
];

const LOG_STATUS_LABELS: Record<NotificationDispatchLog['status'], string> = {
  sent: 'Enviado',
  logged: 'Registrado',
  skipped_by_preference: 'Omitido por preferencia',
};

function renderChannelIcon(channel: NotificationChannel) {
  if (channel === 'whatsapp') return <MessageCircle className="w-4 h-4 text-emerald-800 shrink-0" />;
  if (channel === 'browser') return <Monitor className="w-4 h-4 text-stone-700 shrink-0" />;
  return <Mail className="w-4 h-4 text-stone-700 shrink-0" />;
}

export function ProfilePreferencesView({
  user,
  authReady,
  onNotifyToast,
}: ProfilePreferencesViewProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [unauthorizedDomain, setUnauthorizedDomain] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);

  const [roleLabel, setRoleLabel] = useState<string>('Usuario verificado');
  const [displayName, setDisplayName] = useState('');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [channels, setChannels] = useState<Record<NotificationTopic, ChannelToggles>>(DEFAULT_CHANNELS);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [logs, setLogs] = useState<NotificationDispatchLog[]>([]);
  const [testTopic, setTestTopic] = useState<NotificationTopic>('statusUpdates');

  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | 'unsupported'>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });

  const loadPreferences = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setBanner(null);

    try {
      let serverPrefs: UserNotificationPreferences | null = null;
      try {
        const idToken = await user.getIdToken();
        const res = await apiFetch('/api/profile/preferences', {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = (await res.json()) as {
            preferences: UserNotificationPreferences;
            logs: NotificationDispatchLog[];
            roleLabel?: string;
          };
          serverPrefs = data.preferences;
          setLogs(data.logs || []);
          if (data.roleLabel) setRoleLabel(data.roleLabel);
        }
      } catch {
        // Static hosting fallback: load from Firestore userProfiles
      }

      // Also check Firestore userProfiles/{uid} for cross-session persistence
      let fsPrefs: Partial<UserNotificationPreferences> | null = null;
      if (auth.currentUser?.uid === user.uid) {
        try {
          const snap = await getDoc(doc(db, 'userProfiles', user.uid));
          if (snap.exists()) {
            fsPrefs = snap.data() as Partial<UserNotificationPreferences>;
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.GET, `userProfiles/${user.uid}`);
        }
      }

      const resolved = serverPrefs;
      const mergedDisplayName =
        (fsPrefs?.displayName ?? resolved?.displayName ?? user.displayName) || '';
      const mergedPhone = (fsPrefs?.whatsappNumber ?? resolved?.whatsappNumber) || '';
      const mergedChannels = fsPrefs?.channels || resolved?.channels || DEFAULT_CHANNELS;

      setDisplayName(mergedDisplayName);
      setWhatsappNumber(mergedPhone);
      setChannels({
        newOrders: { ...DEFAULT_CHANNELS.newOrders, ...mergedChannels.newOrders },
        statusUpdates: { ...DEFAULT_CHANNELS.statusUpdates, ...mergedChannels.statusUpdates },
        paymentAlerts: { ...DEFAULT_CHANNELS.paymentAlerts, ...mergedChannels.paymentAlerts },
        catalogPromos: { ...DEFAULT_CHANNELS.catalogPromos, ...mergedChannels.catalogPromos },
      });
      setUpdatedAt(resolved?.updatedAt || null);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (authReady && user) {
      void loadPreferences();
    }
  }, [authReady, user, loadPreferences]);

  async function handleGoogleLogin() {
    setAuthError(null);
    setUnauthorizedDomain(false);
    try {
      try {
        window.sessionStorage.setItem('vidalibre_tab_session_ok', '1');
      } catch {
        // Ignore storage errors
      }
      await setAuthPersistenceMode('session').catch(() => {});
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setUnauthorizedDomain(isUnauthorizedDomainError(err));
      setAuthError(formatFirebaseGoogleAuthError(err));
    }
  }

  function handleToggleSingle(topic: NotificationTopic, channel: NotificationChannel) {
    setChannels((prev) => ({
      ...prev,
      [topic]: {
        ...prev[topic],
        [channel]: !prev[topic][channel],
      },
    }));
  }

  function handleToggleEntireChannel(channel: NotificationChannel) {
    const allEnabled = TOPIC_ROWS.every((row) => channels[row.key][channel]);
    const nextValue = !allEnabled;
    setChannels((prev) => {
      const updated = { ...prev };
      for (const row of TOPIC_ROWS) {
        updated[row.key] = {
          ...prev[row.key],
          [channel]: nextValue,
        };
      }
      return updated;
    });
  }

  async function handleEnableBrowserPush() {
    if (!user) return;
    const idToken = await user.getIdToken();
    const res = await enablePushNotifications({
      role: 'user',
      bearerToken: idToken,
    });
    if (typeof window !== 'undefined' && 'Notification' in window) {
      setBrowserPermission(Notification.permission);
    }
    if (res.granted) {
      setBanner({
        type: 'ok',
        text: res.pushSubscribed
          ? 'Notificaciones del navegador activadas y suscritas en segundo plano.'
          : 'Permiso concedido para alertas del navegador en esta sesión.',
      });
    } else {
      setBanner({
        type: 'error',
        text: res.error || 'No se concedió permiso de notificaciones en el navegador.',
      });
    }
  }

  async function handleSavePreferences(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !user.email) return;

    const trimmedPhone = whatsappNumber.trim();
    if (trimmedPhone && !/^[0-9+\-\s()]{7,24}$/.test(trimmedPhone)) {
      setBanner({
        type: 'error',
        text: 'Ingresa un número de WhatsApp válido (ej. +595975635770).',
      });
      return;
    }

    setSaving(true);
    setBanner(null);

    try {
      const payload = {
        displayName: displayName.trim().slice(0, 120),
        whatsappNumber: trimmedPhone.slice(0, 24),
        channels,
      };
      let serverUpdatedAt: string | null = null;
      try {
        const idToken = await user.getIdToken();
        const res = await apiFetch('/api/profile/preferences', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify(payload),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as {
            preferences?: UserNotificationPreferences;
            error?: string;
          };
          if (!res.ok || !data.preferences) {
            setBanner({
              type: 'error',
              text: data.error || 'No se pudieron guardar las preferencias en el servidor.',
            });
            return;
          }
          serverUpdatedAt = data.preferences.updatedAt;
        }
      } catch {
        // Static hosting fallback: persist directly in Firestore
      }

      // Sync to Firestore /userProfiles/{uid}
      if (auth.currentUser?.uid === user.uid) {
        try {
          await setDoc(doc(db, 'userProfiles', user.uid), {
            uid: user.uid,
            email: user.email,
            displayName: payload.displayName,
            whatsappNumber: payload.whatsappNumber,
            channels: payload.channels,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `userProfiles/${user.uid}`);
        }
      }

      setUpdatedAt(serverUpdatedAt || new Date().toISOString());
      setBanner({
        type: 'ok',
        text: 'Preferencias de notificación guardadas y aplicadas en todos los canales.',
      });
      onNotifyToast('Preferencias actualizadas', 'Tus canales de notificación fueron guardados.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSendTestNotification() {
    if (!user) return;
    setTesting(true);
    setBanner(null);
    try {
      const idToken = await user.getIdToken();
      const res = await apiFetch('/api/profile/preferences/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ topic: testTopic }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = (await res.json()) as {
          results: Record<NotificationChannel, 'sent' | 'logged' | 'skipped_by_preference'>;
          logs: NotificationDispatchLog[];
        };
        setLogs(data.logs || []);
        const activeList = (Object.keys(data.results) as NotificationChannel[])
          .filter((ch) => data.results[ch] !== 'skipped_by_preference')
          .map((ch) => (ch === 'whatsapp' ? 'WhatsApp' : ch === 'browser' ? 'Navegador' : 'Email'));

        setBanner({
          type: 'ok',
          text:
            activeList.length > 0
              ? `Prueba ejecutada según tus preferencias en: ${activeList.join(', ')}.`
              : 'Todos los canales están desactivados para esa categoría; no se enviaron alertas.',
        });
      } else {
        setBanner({
          type: 'error',
          text: 'El envío de prueba requiere el servidor Node/Express activo.',
        });
      }
    } catch {
      setBanner({
        type: 'error',
        text: 'No se pudo conectar con el servidor para la alerta de prueba.',
      });
    } finally {
      setTesting(false);
    }
  }

  const activeChannelsSummary = useMemo(() => {
    let totalEnabled = 0;
    for (const row of TOPIC_ROWS) {
      if (channels[row.key].whatsapp) totalEnabled += 1;
      if (channels[row.key].browser) totalEnabled += 1;
      if (channels[row.key].email) totalEnabled += 1;
    }
    return totalEnabled;
  }, [channels]);

  if (!authReady) {
    return (
      <section className="max-w-3xl mx-auto px-6 py-20 text-center text-sm text-stone-500">
        Cargando perfil de usuario...
      </section>
    );
  }

  if (!user) {
    return (
      <section className="max-w-lg mx-auto px-4 sm:px-6 py-16 sm:py-20 pb-24 md:pb-20">
        <div className="bg-white border border-stone-200 rounded-2xl p-6 sm:p-8 space-y-5">
          <div className="flex items-center gap-3">
            <UserCheck className="w-5 h-5 text-emerald-900 shrink-0" />
            <h1 className="text-xl font-semibold text-stone-900">
              Mi Perfil y Preferencias de Notificación
            </h1>
          </div>
          <p className="text-sm text-stone-600 leading-relaxed">
            Inicia sesión para configurar qué alertas deseas recibir por{' '}
            <strong className="font-semibold text-stone-900">WhatsApp</strong>,{' '}
            <strong className="font-semibold text-stone-900">Navegador</strong> o{' '}
            <strong className="font-semibold text-stone-900">Email</strong> sobre pedidos y
            actualizaciones en tiempo real.
          </p>
          {authError && (
            <div className="text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3.5 space-y-2">
              <p className="leading-relaxed">{authError}</p>
              {unauthorizedDomain && (
                <a
                  href={FIREBASE_AUTH_SETTINGS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Autorizar dominio en Firebase Console
                </a>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={handleGoogleLogin}
            className="w-full min-h-[48px] py-3 px-4 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors"
          >
            Continuar con Google
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-10 pb-24 md:pb-12 space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-stone-200">
        <div>
          <p className="text-xs text-stone-500">
            {roleLabel} · <span className="font-mono-num">{user.email}</span>
          </p>
          <h1 className="text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight mt-0.5">
            Perfil y Preferencias de Notificación
          </h1>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleEnableBrowserPush()}
            className={`min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-xl border transition-colors ${
              browserPermission === 'granted'
                ? 'border-emerald-800 bg-emerald-50 text-emerald-900'
                : 'border-stone-200 bg-white text-stone-800 hover:bg-stone-50'
            }`}
          >
            {browserPermission === 'granted' ? (
              <Bell className="w-4 h-4 shrink-0" />
            ) : (
              <BellOff className="w-4 h-4 shrink-0" />
            )}
            <span>
              {browserPermission === 'granted'
                ? 'Navegador habilitado'
                : 'Activar alertas en navegador'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              try {
                window.sessionStorage.removeItem('vidalibre_tab_session_ok');
                window.sessionStorage.removeItem('vidalibre_staff_token');
                window.sessionStorage.removeItem('vidalibre_staff_session_meta');
                window.localStorage.removeItem('vidalibre_staff_token');
                window.localStorage.removeItem('vidalibre_staff_session_meta');
                window.localStorage.removeItem('vidalibre_session_persistence');
              } catch {
                // Ignore storage errors
              }
              void signOut(auth);
            }}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-stone-600 bg-white border border-stone-200 rounded-xl hover:bg-stone-50"
          >
            <LogOut className="w-3.5 h-3.5" />
            Salir
          </button>
        </div>
      </div>

      {banner && (
        <div
          role="status"
          className={`rounded-xl px-4 py-3 text-xs font-medium flex items-center justify-between gap-3 border ${
            banner.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          <span className="flex items-center gap-2">
            {banner.type === 'ok' && <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-800" />}
            {banner.text}
          </span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-stone-500 hover:text-stone-900 shrink-0"
          >
            Cerrar
          </button>
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-stone-200 rounded-2xl p-8 text-center text-sm text-stone-500">
          Sincronizando configuración de notificaciones...
        </div>
      ) : (
        <form onSubmit={handleSavePreferences} className="space-y-6">
          {/* Card 1: Contact Identity */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-stone-900">
                  Datos de contacto para notificaciones
                </h2>
                <p className="text-xs text-stone-500 mt-0.5">
                  El sistema utiliza estos datos para enviar mensajes de WhatsApp y avisos por correo.
                </p>
              </div>
              <span className="text-xs font-mono-num text-stone-500">
                {activeChannelsSummary} de 12 canales activos
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1.5">
                  Nombre o alias del perfil
                </label>
                <input
                  type="text"
                  maxLength={120}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Tu nombre completo"
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-stone-50 border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1.5">
                  WhatsApp para alertas
                </label>
                <input
                  type="tel"
                  maxLength={24}
                  value={whatsappNumber}
                  onChange={(e) => setWhatsappNumber(e.target.value)}
                  placeholder="+595975635770"
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-mono-num bg-stone-50 border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1.5">
                  Correo electrónico (verificado)
                </label>
                <input
                  type="email"
                  readOnly
                  value={user.email || ''}
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-mono-num text-stone-500 bg-stone-100 border border-stone-200 rounded-xl cursor-not-allowed"
                />
              </div>
            </div>
          </div>

          {/* Card 2: Channel Matrix */}
          <div className="bg-white border border-stone-200 rounded-2xl overflow-hidden">
            <div className="px-5 sm:px-6 py-5 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-stone-900">
                  Canales por tipo de evento
                </h2>
                <p className="text-xs text-stone-500 mt-0.5">
                  Activa o desactiva cada canal de forma independiente para pedidos y actualizaciones.
                </p>
              </div>
              {updatedAt && (
                <span className="text-xs font-mono-num text-stone-400">
                  Guardado: {formatDateTime(updatedAt)}
                </span>
              )}
            </div>

            {/* Desktop Matrix Table */}
            <div className="hidden md:block">
              <div className="grid grid-cols-12 gap-4 px-6 py-3.5 bg-stone-50 border-b border-stone-200 items-center">
                <div className="col-span-6 text-xs font-semibold text-stone-600 uppercase tracking-wider">
                  Evento / Categoría
                </div>
                {CHANNEL_META.map((ch) => {
                  const allOn = TOPIC_ROWS.every((row) => channels[row.key][ch.key]);
                  return (
                    <div key={ch.key} className="col-span-2 flex flex-col items-center gap-1">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
                        {renderChannelIcon(ch.key)}
                        <span>{ch.label}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleToggleEntireChannel(ch.key)}
                        className="text-[11px] font-medium text-emerald-900 hover:underline"
                      >
                        {allOn ? 'Desactivar todo' : 'Activar todo'}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="divide-y divide-stone-100">
                {TOPIC_ROWS.map((topic) => (
                  <div
                    key={topic.key}
                    className="grid grid-cols-12 gap-4 px-6 py-5 items-center hover:bg-stone-50/60 transition-colors"
                  >
                    <div className="col-span-6 pr-4">
                      <p className="text-sm font-semibold text-stone-900">{topic.title}</p>
                      <p className="text-xs text-stone-500 mt-0.5 leading-relaxed">
                        {topic.description}
                      </p>
                    </div>

                    {CHANNEL_META.map((ch) => {
                      const enabled = channels[topic.key][ch.key];
                      return (
                        <div key={ch.key} className="col-span-2 flex justify-center">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`${topic.title} por ${ch.label}`}
                            onClick={() => handleToggleSingle(topic.key, ch.key)}
                            className={`relative inline-flex h-7 w-12 min-w-[48px] shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:ring-offset-2 ${
                              enabled ? 'bg-emerald-900' : 'bg-stone-300'
                            }`}
                          >
                            <span
                              className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-xs transition-transform ${
                                enabled ? 'translate-x-5' : 'translate-x-0.5'
                              }`}
                            />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* Mobile Cards (< md) */}
            <div className="md:hidden divide-y divide-stone-200">
              <div className="p-4 bg-stone-50 flex flex-wrap gap-2">
                {CHANNEL_META.map((ch) => {
                  const allOn = TOPIC_ROWS.every((row) => channels[row.key][ch.key]);
                  return (
                    <button
                      key={ch.key}
                      type="button"
                      onClick={() => handleToggleEntireChannel(ch.key)}
                      className="min-h-[40px] flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-stone-200 rounded-xl text-stone-800"
                    >
                      {renderChannelIcon(ch.key)}
                      <span>{allOn ? `Quitar ${ch.label}` : `Todo ${ch.label}`}</span>
                    </button>
                  );
                })}
              </div>

              {TOPIC_ROWS.map((topic) => (
                <div key={topic.key} className="p-4 space-y-3">
                  <div>
                    <p className="text-sm font-semibold text-stone-900">{topic.title}</p>
                    <p className="text-xs text-stone-500 mt-0.5">{topic.description}</p>
                  </div>

                  <div className="space-y-2">
                    {CHANNEL_META.map((ch) => {
                      const enabled = channels[topic.key][ch.key];
                      return (
                        <div
                          key={ch.key}
                          className="min-h-[48px] flex items-center justify-between gap-3 px-3.5 py-2.5 bg-stone-50 rounded-xl border border-stone-200/80"
                        >
                          <div className="flex items-center gap-2.5">
                            {renderChannelIcon(ch.key)}
                            <div>
                              <p className="text-xs font-semibold text-stone-900">{ch.label}</p>
                              <p className="text-[11px] text-stone-500">{ch.hint}</p>
                            </div>
                          </div>

                          <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`${topic.title} por ${ch.label}`}
                            onClick={() => handleToggleSingle(topic.key, ch.key)}
                            className={`relative inline-flex h-7 w-12 min-w-[48px] shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors ${
                              enabled ? 'bg-emerald-900' : 'bg-stone-300'
                            }`}
                          >
                            <span
                              className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-xs transition-transform ${
                                enabled ? 'translate-x-5' : 'translate-x-0.5'
                              }`}
                            />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            {/* Footer Save Bar */}
            <div className="px-5 sm:px-6 py-4 bg-stone-50 border-t border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <p className="text-xs text-stone-500">
                Los cambios se aplican de inmediato a los pedidos entrantes y alertas de estado.
              </p>
              <button
                type="submit"
                disabled={saving}
                className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-60 transition-colors"
              >
                <Save className="w-4 h-4" />
                {saving ? 'Guardando...' : 'Guardar preferencias'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Card 3: Channel Verification & Recent Dispatch History */}
      {!loading && (
        <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-stone-900">
                Verificación y registro de envíos
              </h2>
              <p className="text-xs text-stone-500 mt-0.5">
                Envía una alerta de prueba respetando la configuración guardada para comprobar qué
                canales responden.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <select
                value={testTopic}
                onChange={(e) => setTestTopic(e.target.value as NotificationTopic)}
                aria-label="Categoría de prueba"
                className="min-h-[44px] px-3 py-2 text-xs font-medium bg-stone-50 border border-stone-200 rounded-xl focus:outline-none focus:border-emerald-800"
              >
                {TOPIC_ROWS.map((row) => (
                  <option key={row.key} value={row.key}>
                    {row.title}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={handleSendTestNotification}
                disabled={testing}
                className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                <Send className="w-3.5 h-3.5" />
                {testing ? 'Probando...' : 'Probar canales activos'}
              </button>
            </div>
          </div>

          {logs.length === 0 ? (
            <p className="text-xs text-stone-500 py-4 border-t border-stone-100">
              Aún no hay notificaciones registradas para esta cuenta. Guarda tus preferencias y usa
              &ldquo;Probar canales activos&rdquo; para verificar el envío.
            </p>
          ) : (
            <div className="divide-y divide-stone-100 border-t border-stone-100">
              {logs.slice(0, 10).map((entry) => (
                <div
                  key={entry.id}
                  className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="mt-0.5">{renderChannelIcon(entry.channel)}</div>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-stone-900 truncate">
                        {entry.title}
                      </p>
                      <p className="text-xs text-stone-500 mt-0.5">{entry.body}</p>
                    </div>
                  </div>
                  <div className="flex sm:flex-col items-center sm:items-end justify-between gap-1 shrink-0 pl-6 sm:pl-0">
                    <span
                      className={`text-[11px] font-medium ${
                        entry.status === 'skipped_by_preference'
                          ? 'text-stone-400'
                          : 'text-emerald-800'
                      }`}
                    >
                      {LOG_STATUS_LABELS[entry.status]}
                    </span>
                    <span className="text-[11px] font-mono-num text-stone-400">
                      {formatDateTime(entry.timestamp)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
