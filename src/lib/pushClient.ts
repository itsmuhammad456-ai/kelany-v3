import { ApiError, apiFetch } from './api';

/**
 * Web Push client (notifications track 038) — talks to the push API
 * the backend builds in parallel; the endpoint / field names here
 * follow the shared contract exactly (see the track brief).
 *
 * Device rows on the server (push_subscriptions): id, device_name,
 * device_type ('phone' | 'computer' | 'unknown'), browser, enabled
 * (0/1), last_used_at, created_at. Responses are normalised
 * defensively (snake_case or camelCase) because the backend shapes
 * land in parallel with this file.
 */

export type PushDeviceType = 'phone' | 'computer' | 'unknown';

export interface PushDevice {
  id: number;
  deviceName: string;
  deviceType: PushDeviceType;
  browser: string;
  enabled: boolean;
  lastUsedAt: string | null;
  createdAt: string | null;
  /** Admin list only: whose device this is. */
  userName?: string;
  username?: string;
}

export type RoutingChannel = 'bell' | 'push' | 'both';

export const CHANNEL_LABELS: Record<RoutingChannel, { ar: string; en: string }> = {
  bell: { ar: 'جرس فقط', en: 'Bell only' },
  push: { ar: 'دفع للهاتف', en: 'Phone push' },
  both: { ar: 'كلاهما', en: 'Both' }
};

export interface RoutingRule {
  type: string;
  labelAr: string;
  labelEn: string;
  category: string;
  categoryAr: string;
  roleCode: string;
  channel: RoutingChannel;
}

export interface AdminDevice extends PushDevice {
  userId?: number;
}

type RawDevice = Record<string, unknown>;

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asDevice(raw: RawDevice): PushDevice {
  const deviceType = str(raw.device_type ?? raw.deviceType, 'unknown');
  return {
    id: Number(raw.id ?? 0),
    deviceName: str(raw.device_name ?? raw.deviceName, ''),
    deviceType: (deviceType === 'phone' || deviceType === 'computer' ? deviceType : 'unknown') as PushDeviceType,
    browser: str(raw.browser ?? '', ''),
    enabled: raw.enabled === true || raw.enabled === 1 || raw.enabled === '1',
    lastUsedAt: str(raw.last_used_at ?? raw.lastUsedAt, '') || null,
    createdAt: str(raw.created_at ?? raw.createdAt, '') || null,
    userName: str(raw.user_name ?? raw.userName ?? raw.full_name ?? raw.fullName, '') || undefined,
    username: str(raw.username ?? '', '') || undefined
  };
}

function asAdminDevice(raw: RawDevice): AdminDevice {
  const d = asDevice(raw);
  const userId = raw.user_id ?? raw.userId;
  return { ...d, userId: userId != null ? Number(userId) : undefined };
}

function asRule(raw: RawDevice): RoutingRule {
  const channel = str(raw.channel, 'bell');
  return {
    type: str(raw.type),
    labelAr: str(raw.labelAr ?? raw.label_ar ?? raw.type),
    labelEn: str(raw.labelEn ?? raw.label_en ?? raw.type),
    category: str(raw.category ?? raw.category_key ?? '', ''),
    categoryAr: str(raw.categoryAr ?? raw.category_ar ?? '', ''),
    roleCode: str(raw.roleCode ?? raw.role_code ?? raw.target_role_code ?? ''),
    channel: (channel === 'push' || channel === 'both' ? channel : 'bell') as RoutingChannel
  };
}

/** Push works only where the browser exposes all three APIs. */
export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** Current browser permission: 'granted' | 'denied' | 'default'. */
export function pushPermission(): NotificationPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'denied';
  return Notification.permission;
}

/**
 * iOS (16.4+) delivers web push ONLY to a PWA installed on the home
 * screen — a plain Safari tab can never subscribe. Detect that case
 * so the page can explain it before showing the enable button.
 */
export function isIosNotInstalled(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const standalone =
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  return !standalone;
}

/** Running as the installed PWA (home-screen app), not a browser tab? */
export function isInstalledPwa(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches
  );
}

export function detectDeviceType(): PushDeviceType {
  if (typeof window === 'undefined') return 'unknown';
  return /Mobi|Android|iPhone|iPad|iPod/.test(navigator.userAgent) ? 'phone' : 'computer';
}

export function detectBrowser(): string {
  if (typeof window === 'undefined') return '';
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return '';
}

export function defaultDeviceName(deviceType: PushDeviceType): string {
  return deviceType === 'phone' ? 'تليفوني' : 'كمبيوتر الاستقبال';
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function getVapidPublicKey(): Promise<string> {
  const data = await apiFetch<{ publicKey: string }>('/api/notifications/push/vapid-public-key');
  return data.publicKey;
}

/**
 * Subscribe THIS browser for push. Asks the browser permission first
 * and throws a clear Arabic message when the user refuses (or the
 * browser blocks it) — the caller shows that message, never a raw
 * error. Re-subscribing an already-subscribed browser re-registers
 * the same endpoint (the server upserts on endpoint).
 */
export async function subscribeCurrentDevice(deviceName: string): Promise<PushDevice> {
  if (!isPushSupported()) {
    throw new Error('هذا المتصفح لا يدعم إشعارات الهاتف — جرّب Chrome أو Edge أو Safari حديث على جهاز آخر.');
  }
  if (isIosNotInstalled()) {
    throw new Error('على الآيفون يجب تثبيت التطبيق على الشاشة الرئيسية أولًا (مشاركة ← إضافة إلى الشاشة الرئيسية)، ثم فعّل الإشعارات من التطبيق المثبّت.');
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'رفضتَ إذن الإشعارات من المتصفح — فعّله من إعدادات الموقع (أيقونة القفل بجانب العنوان ← إعدادات الموقع ← الإشعارات ← السماح)، ثم حاول مجددًا.'
        : 'لم تمنح إذن الإشعارات — اضغط «سماح» عندما يسألك المتصفح، ثم حاول مجددًا.'
    );
  }
  let publicKey = '';
  try {
    publicKey = await getVapidPublicKey();
  } catch (e) {
    // Server Arabic config message passes through; anything else
    // (network/offline) becomes a clear Arabic reason, never raw.
    if (e instanceof ApiError && e.code === 'VAPID_CONFIG') throw e;
    throw new Error('تعذر تحميل مفتاح الإشعارات من الخادم — تحقق من الإنترنت وحاول مجددًا.');
  }
  if (!publicKey) throw new Error('تعذر تحميل مفتاح الإشعارات من الخادم — حاول مجددًا بعد قليل.');
  const registration = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_resolve, reject) =>
      setTimeout(
        () => reject(new Error('خدمة الإشعارات في المتصفح لم تجهز بعد — أعد تحميل الصفحة وحاول مجددًا.')),
        10000
      )
    )
  ]);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    // Stale subscription created under an OLD VAPID key pair can
    // never receive pushes signed with the current key — replace it
    // instead of re-registering a dead endpoint as "enabled".
    const existingKey = subscription.options?.applicationServerKey;
    const existingB64 = existingKey ? arrayBufferToBase64(existingKey as ArrayBuffer) : '';
    if (existingB64 && existingB64 !== publicKey.replace(/=+$/, '')) {
      await subscription.unsubscribe().catch(() => false);
      subscription = null;
    }
  }
  if (!subscription) {
    try {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    } catch (e) {
      console.error('[push] subscribe failed', e);
      throw new Error(
        'رفض المتصفح إنشاء اشتراك الإشعارات — تأكد أن إذن الإشعارات «سماح» لهذا الموقع، وأن الهاتف متصل بالإنترنت، ثم حاول مجددًا.'
      );
    }
  }
  const key = subscription.getKey('p256dh');
  const auth = subscription.getKey('auth');
  const deviceType = detectDeviceType();
  const body = {
    endpoint: subscription.endpoint,
    keys: { p256dh: arrayBufferToBase64(key), auth: arrayBufferToBase64(auth) },
    deviceName: deviceName.trim() || defaultDeviceName(deviceType),
    deviceType,
    browser: detectBrowser()
  };
  const data = await apiFetch<{ subscription?: RawDevice; device?: RawDevice } | RawDevice>('/api/notifications/push/subscribe', {
    method: 'POST',
    body: JSON.stringify(body)
  });
  const raw = (data as { subscription?: RawDevice; device?: RawDevice }).subscription
    ?? (data as { device?: RawDevice }).device
    ?? (data as RawDevice);
  const device = asDevice(raw);
  // Remember which row is THIS browser, so the list can badge it.
  try {
    if (device.id) localStorage.setItem('kelany_push_device_id', String(device.id));
  } catch {
    // ignore
  }
  return device;
}

/** This browser's stored device row id (from the last subscribe). */
export function currentDeviceId(): number | null {
  try {
    const raw = localStorage.getItem('kelany_push_device_id');
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export async function listDevices(): Promise<PushDevice[]> {
  const data = await apiFetch<{ devices?: RawDevice[] } | RawDevice[]>('/api/notifications/push/devices');
  const list = Array.isArray(data) ? data : data.devices || [];
  return list.map(asDevice);
}

export async function updateDevice(
  id: number,
  patch: { deviceName?: string; enabled?: boolean }
): Promise<PushDevice> {
  const body: Record<string, unknown> = {};
  if (patch.deviceName !== undefined) body.deviceName = patch.deviceName;
  if (patch.enabled !== undefined) body.enabled = patch.enabled;
  const data = await apiFetch<{ subscription?: RawDevice; device?: RawDevice } | RawDevice>(`/api/notifications/push/devices/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body)
  });
  const raw = (data as { subscription?: RawDevice; device?: RawDevice }).subscription
    ?? (data as { device?: RawDevice }).device
    ?? (data as RawDevice);
  // An update that returns no row (empty 200) still succeeded.
  if (!raw || typeof raw !== 'object' || raw.id == null) {
    const devices = await listDevices();
    const found = devices.find((d) => d.id === id);
    if (!found) throw new Error('تعذر تحديث الجهاز');
    return found;
  }
  return asDevice(raw);
}

export async function deleteDevice(id: number): Promise<void> {
  await apiFetch(`/api/notifications/push/devices/${id}`, { method: 'DELETE' });
  try {
    if (currentDeviceId() === id) localStorage.removeItem('kelany_push_device_id');
  } catch {
    // ignore
  }
}

export async function testDevice(id: number): Promise<void> {
  try {
    await apiFetch(`/api/notifications/push/devices/${id}/test`, { method: 'POST', body: '{}' });
  } catch (e) {
    console.error('[push] test notification failed for device', id, e);
    // The server's Arabic reasons (device off / subscription expired
    // and removed / push-service failure) reach the user as-is —
    // an expired device must never read as "sent successfully".
    if (
      e instanceof ApiError &&
      (e.code === 'DEVICE_DISABLED' || e.code === 'DEVICE_GONE' || e.code === 'PUSH_FAILED')
    ) {
      throw e;
    }
    throw new Error('تعذّر إرسال الإشعار التجريبي — تحقق من اتصال الجهاز بالإنترنت وحاول مجددًا');
  }
}

/**
 * Self-heal on app open: if this browser already granted permission
 * and holds a subscription, quietly re-register it (syncOnly) so a
 * rotated endpoint / user switch on a shared reception browser never
 * leaves the server pointing at a dead endpoint. No permission
 * prompt, no UI, never flips a device the user switched off.
 * Returns true when a sync was sent.
 */
export async function syncCurrentSubscription(): Promise<boolean> {
  try {
    if (!isPushSupported() || pushPermission() !== 'granted') return false;
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return false;
    const deviceType = detectDeviceType();
    const data = await apiFetch<{ subscription?: RawDevice }>(
      '/api/notifications/push/subscribe',
      {
        method: 'POST',
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          keys: {
            p256dh: arrayBufferToBase64(subscription.getKey('p256dh')),
            auth: arrayBufferToBase64(subscription.getKey('auth'))
          },
          deviceName: '',
          deviceType,
          browser: detectBrowser(),
          syncOnly: true
        })
      }
    );
    const device = data.subscription ? asDevice(data.subscription) : null;
    if (device?.id) {
      try {
        localStorage.setItem('kelany_push_device_id', String(device.id));
      } catch {
        // ignore
      }
    }
    return true;
  } catch (e) {
    // Background heal must never break app open; next open retries.
    console.error('[push] subscription sync failed', e);
    return false;
  }
}

export async function getRoutingRules(): Promise<RoutingRule[]> {
  const data = await apiFetch<{ rules?: RawDevice[] } | RawDevice[]>('/api/notifications/routing');
  const list = Array.isArray(data) ? data : data.rules || [];
  return list.map(asRule);
}

export async function saveRoutingRules(rules: Array<{ type: string; roleCode: string; channel: RoutingChannel }>): Promise<void> {
  await apiFetch('/api/notifications/routing', {
    method: 'PUT',
    body: JSON.stringify({ rules })
  });
}

export async function listAdminDevices(): Promise<AdminDevice[]> {
  const data = await apiFetch<{ devices?: RawDevice[] } | RawDevice[]>('/api/notifications/push/admin-devices');
  const list = Array.isArray(data) ? data : data.devices || [];
  return list.map(asAdminDevice);
}
