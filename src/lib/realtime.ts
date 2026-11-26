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

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register('/sw.js');
  } catch {
    return null;
  }
}

export async function enablePushNotifications(params: {
  role: 'admin' | 'customer' | 'user';
  bearerToken?: string;
  orderId?: string;
  accessToken?: string;
}): Promise<{ granted: boolean; pushSubscribed: boolean; error?: string }> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return {
      granted: false,
      pushSubscribed: false,
      error: 'Este navegador no soporta notificaciones push.',
    };
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    permission = await Notification.requestPermission();
  }

  if (permission !== 'granted') {
    return {
      granted: false,
      pushSubscribed: false,
      error: 'Permiso de notificaciones denegado en el navegador.',
    };
  }

  const registration = await registerServiceWorker();
  if (!registration || !('pushManager' in registration)) {
    return { granted: true, pushSubscribed: false };
  }

  try {
    const keyRes = await fetch('/api/push/vapid-public-key');
    if (!keyRes.ok) return { granted: true, pushSubscribed: false };
    const { publicKey } = (await keyRes.json()) as { publicKey: string };

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (params.bearerToken) {
      headers.Authorization = `Bearer ${params.bearerToken}`;
    }

    const subRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        role: params.role,
        orderId: params.orderId,
        accessToken: params.accessToken,
        subscription: subscription.toJSON(),
      }),
    });

    return { granted: true, pushSubscribed: subRes.ok };
  } catch {
    return { granted: true, pushSubscribed: false };
  }
}

export function showLocalBrowserNotification(title: string, body: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  void navigator.serviceWorker?.getRegistration().then((reg) => {
    if (reg) {
      void reg.showNotification(title, { body, tag: `mercadia-${Date.now()}` });
    } else {
      new Notification(title, { body });
    }
  });
}
