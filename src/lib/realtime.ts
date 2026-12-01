import { apiFetch } from './api.ts';

export interface PushSystemStatus {
  supported: boolean;
  serviceWorkerSupported: boolean;
  pushManagerSupported: boolean;
  notificationSupported: boolean;
  isSecureContext: boolean;
  permission: NotificationPermission | 'unsupported';
  swRegistered: boolean;
  swScope: string | null;
  hasBrowserSubscription: boolean;
  subscriptionEndpoint: string | null;
  serverSubscribed: boolean | null;
  activeSubscriptionsCount: number;
  backendAvailable: boolean;
  needsStandaloneOnIOS: boolean;
}

export interface EnablePushResult {
  granted: boolean;
  swRegistered: boolean;
  pushSubscribed: boolean;
  endpoint?: string | null;
  activeSubscriptionsCount?: number;
  backendUnavailable?: boolean;
  error?: string;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function applicationServerKeysMatch(
  existingKey: ArrayBuffer | null | undefined,
  expectedBytes: Uint8Array
): boolean {
  if (!existingKey) return false;
  const existingBytes = new Uint8Array(existingKey);
  if (existingBytes.length !== expectedBytes.length) return false;
  for (let i = 0; i < existingBytes.length; i += 1) {
    if (existingBytes[i] !== expectedBytes[i]) return false;
  }
  return true;
}

export function isIOSSafariRequiringInstall(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);
  if (!isIOS) return false;
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;
  return !isStandalone;
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  if (!window.isSecureContext) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', {
      scope: '/',
      updateViaCache: 'none',
    });

    if (registration.waiting) {
      registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    }
    void registration.update().catch(() => {});

    const readyOrTimeout = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<ServiceWorkerRegistration>((resolve) => {
        window.setTimeout(() => resolve(registration), 3000);
      }),
    ]);

    return readyOrTimeout || registration;
  } catch {
    return null;
  }
}

export async function getPushSubscriptionStatus(params?: {
  bearerToken?: string | null;
}): Promise<PushSystemStatus> {
  const isBrowser = typeof window !== 'undefined';
  const isSecureContext = isBrowser ? Boolean(window.isSecureContext) : false;
  const serviceWorkerSupported = isBrowser && 'serviceWorker' in navigator;
  const notificationSupported = isBrowser && 'Notification' in window;
  const needsStandaloneOnIOS = isIOSSafariRequiringInstall();
  const permission: NotificationPermission | 'unsupported' = notificationSupported
    ? Notification.permission
    : 'unsupported';

  let registration: ServiceWorkerRegistration | null = null;
  if (serviceWorkerSupported && isSecureContext) {
    try {
      registration = (await navigator.serviceWorker.getRegistration('/')) || null;
      if (!registration) {
        registration = await registerServiceWorker();
      }
    } catch {
      registration = null;
    }
  }

  const pushManagerSupported = Boolean(
    isBrowser && ('PushManager' in window || (registration && 'pushManager' in registration))
  );

  let subscription: PushSubscription | null = null;
  if (registration && 'pushManager' in registration) {
    try {
      subscription = await registration.pushManager.getSubscription();
    } catch {
      subscription = null;
    }
  }

  let serverSubscribed: boolean | null = null;
  let activeSubscriptionsCount = 0;
  let backendAvailable = false;

  if (params?.bearerToken) {
    try {
      const qs = subscription?.endpoint
        ? `?endpoint=${encodeURIComponent(subscription.endpoint)}`
        : '';
      const res = await apiFetch(`/api/admin/push/status${qs}`, {
        headers: { Authorization: `Bearer ${params.bearerToken}` },
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = (await res.json()) as {
          vapidConfigured?: boolean;
          activeSubscriptionsCount?: number;
          currentEndpointSubscribed?: boolean;
        };
        backendAvailable = Boolean(data.vapidConfigured);
        activeSubscriptionsCount = Number(data.activeSubscriptionsCount || 0);
        serverSubscribed = Boolean(data.currentEndpointSubscribed);
      }
    } catch {
      backendAvailable = false;
    }
  }

  return {
    supported: serviceWorkerSupported && notificationSupported && pushManagerSupported && isSecureContext,
    serviceWorkerSupported,
    pushManagerSupported,
    notificationSupported,
    isSecureContext,
    permission,
    swRegistered: Boolean(registration),
    swScope: registration?.scope || null,
    hasBrowserSubscription: Boolean(subscription),
    subscriptionEndpoint: subscription?.endpoint || null,
    serverSubscribed,
    activeSubscriptionsCount,
    backendAvailable,
    needsStandaloneOnIOS,
  };
}

export async function enablePushNotifications(params: {
  role: 'admin' | 'customer' | 'user';
  bearerToken?: string;
  orderId?: string;
  accessToken?: string;
}): Promise<EnablePushResult> {
  if (typeof window === 'undefined') {
    return {
      granted: false,
      swRegistered: false,
      pushSubscribed: false,
      error: 'Entorno sin navegador disponible.',
    };
  }

  if (!window.isSecureContext) {
    return {
      granted: false,
      swRegistered: false,
      pushSubscribed: false,
      error: 'Las notificaciones push requieren HTTPS o localhost seguro.',
    };
  }

  if (isIOSSafariRequiringInstall()) {
    return {
      granted: false,
      swRegistered: false,
      pushSubscribed: false,
      error:
        'En iPhone/iPad debes agregar la app a la pantalla de inicio (Compartir → Agregar a inicio) para activar notificaciones push del sistema.',
    };
  }

  if (!('Notification' in window)) {
    return {
      granted: false,
      swRegistered: false,
      pushSubscribed: false,
      error: 'Este navegador no soporta notificaciones del sistema.',
    };
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    permission = await Notification.requestPermission();
  }

  if (permission !== 'granted') {
    return {
      granted: false,
      swRegistered: false,
      pushSubscribed: false,
      error:
        permission === 'denied'
          ? 'Permiso bloqueado en el navegador. Habilita las notificaciones en el candado de la barra de direcciones.'
          : 'Permiso de notificaciones no concedido.',
    };
  }

  const registration = await registerServiceWorker();
  if (!registration) {
    return {
      granted: true,
      swRegistered: false,
      pushSubscribed: false,
      error: 'No se pudo registrar el Service Worker (/sw.js).',
    };
  }

  if (!('pushManager' in registration)) {
    return {
      granted: true,
      swRegistered: true,
      pushSubscribed: false,
      error: 'El Service Worker está activo, pero PushManager no está disponible en este navegador.',
    };
  }

  try {
    const keyRes = await apiFetch('/api/push/vapid-public-key');
    const keyType = keyRes.headers.get('content-type') || '';
    if (!keyRes.ok || !keyType.includes('application/json')) {
      return {
        granted: true,
        swRegistered: true,
        pushSubscribed: false,
        backendUnavailable: true,
        error:
          'Service Worker registrado para alertas locales. Para notificaciones push en segundo plano se requiere el servidor Node/Express activo.',
      };
    }

    const { publicKey } = (await keyRes.json()) as { publicKey?: string };
    if (!publicKey) {
      return {
        granted: true,
        swRegistered: true,
        pushSubscribed: false,
        error: 'No se recibió una clave pública VAPID válida del servidor.',
      };
    }

    const expectedKeyBytes = urlBase64ToUint8Array(publicKey);
    let subscription = await registration.pushManager.getSubscription();
    if (
      subscription &&
      !applicationServerKeysMatch(subscription.options?.applicationServerKey, expectedKeyBytes)
    ) {
      await subscription.unsubscribe().catch(() => false);
      subscription = null;
    }

    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedKeyBytes,
      });
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (params.bearerToken) {
      headers.Authorization = `Bearer ${params.bearerToken}`;
    }

    const subRes = await apiFetch('/api/push/subscribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        role: params.role,
        orderId: params.orderId,
        accessToken: params.accessToken,
        subscription: subscription.toJSON(),
      }),
    });
    const subType = subRes.headers.get('content-type') || '';
    if (!subRes.ok || !subType.includes('application/json')) {
      let serverErr = 'No se pudo guardar la suscripción push en el servidor.';
      if (subType.includes('application/json')) {
        const errBody = (await subRes.json().catch(() => ({}))) as { error?: string };
        if (errBody.error) serverErr = errBody.error;
      }
      return {
        granted: true,
        swRegistered: true,
        pushSubscribed: false,
        endpoint: subscription.endpoint,
        error: serverErr,
      };
    }

    const subData = (await subRes.json()) as {
      ok?: boolean;
      activeSubscriptionsCount?: number;
    };

    return {
      granted: true,
      swRegistered: true,
      pushSubscribed: Boolean(subData.ok),
      endpoint: subscription.endpoint,
      activeSubscriptionsCount: subData.activeSubscriptionsCount,
    };
  } catch (err) {
    return {
      granted: true,
      swRegistered: true,
      pushSubscribed: false,
      error:
        err instanceof Error
          ? err.message
          : 'Error al suscribir este navegador al servicio push.',
    };
  }
}

export async function syncExistingAdminPushSubscription(
  bearerToken: string
): Promise<PushSystemStatus> {
  const status = await getPushSubscriptionStatus({ bearerToken });
  if (
    status.permission === 'granted' &&
    status.swRegistered &&
    status.hasBrowserSubscription &&
    status.backendAvailable &&
    status.serverSubscribed === false
  ) {
    await enablePushNotifications({
      role: 'admin',
      bearerToken,
    });
    return getPushSubscriptionStatus({ bearerToken });
  }
  return status;
}

export async function disablePushNotifications(params: {
  role: 'admin' | 'customer' | 'user';
  bearerToken?: string;
  orderId?: string;
  accessToken?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return { ok: false, error: 'Service Worker no disponible.' };
  }

  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = registration
      ? await registration.pushManager.getSubscription()
      : null;
    const endpoint = subscription?.endpoint;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (params.bearerToken) {
      headers.Authorization = `Bearer ${params.bearerToken}`;
    }

    await apiFetch('/api/push/unsubscribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        role: params.role,
        endpoint,
        orderId: params.orderId,
        accessToken: params.accessToken,
      }),
    }).catch(() => {});

    if (subscription) {
      await subscription.unsubscribe();
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'No se pudo desactivar la suscripción.',
    };
  }
}

export async function sendAdminTestPush(bearerToken: string): Promise<{
  ok: boolean;
  sentCount: number;
  localFallback?: boolean;
  message: string;
}> {
  const registration = await registerServiceWorker();
  const subscription = registration
    ? await registration.pushManager.getSubscription().catch(() => null)
    : null;

  try {
    const res = await apiFetch('/api/admin/push/test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        endpoint: subscription?.endpoint,
      }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const data = (await res.json()) as {
        ok?: boolean;
        sentCount?: number;
        registeredTargets?: number;
      };
      if ((data.sentCount || 0) > 0) {
        return {
          ok: true,
          sentCount: data.sentCount || 0,
          message: 'Notificación push del sistema enviada mediante Service Worker.',
        };
      }
      if (registration && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        await registration.showNotification('Notificación de prueba · Venta Libre', {
          body: 'Service Worker activo para alertas del panel administrativo.',
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          tag: 'vidalibre-admin-local-test',
          data: { url: '/?vista=admin' },
        });
        return {
          ok: true,
          sentCount: 0,
          localFallback: true,
          message:
            'Alerta local mostrada por Service Worker. Activa la suscripción VAPID para recibirla también con la pestaña cerrada.',
        };
      }
    }
  } catch {
    // Fall through to local Service Worker notification when static hosting has no API
  }

  if (registration && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    await registration.showNotification('Notificación de prueba · Venta Libre', {
      body: 'Alertas del sistema activas mediante Service Worker en este navegador.',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: 'vidalibre-admin-local-test',
      data: { url: '/?vista=admin' },
    });
    return {
      ok: true,
      sentCount: 0,
      localFallback: true,
      message: 'Notificación de prueba mostrada vía Service Worker.',
    };
  }

  return {
    ok: false,
    sentCount: 0,
    message: 'Activa primero el permiso de notificaciones en este dispositivo.',
  };
}

export function showLocalBrowserNotification(
  title: string,
  body: string,
  url: string = '/?vista=admin',
  tag?: string
) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  const resolvedTag = tag || `vidalibre-${Date.now()}`;
  void navigator.serviceWorker?.getRegistration('/').then((reg) => {
    if (reg) {
      void reg.showNotification(title, {
        body,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: resolvedTag,
        renotify: true,
        vibrate: [150, 75, 150],
        data: { url },
      } as NotificationOptions);
    } else {
      new Notification(title, { body, icon: '/icon-192.png', tag: resolvedTag });
    }
  });
}

export function playOrderNotificationSound() {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const playTone = (freq: number, startOffset: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.14, now + startOffset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.02);
    };

    playTone(880, 0, 0.14);
    playTone(1174.66, 0.15, 0.22);
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 600);
  } catch {
    // Ignore autoplay/WebAudio restrictions
  }
}
