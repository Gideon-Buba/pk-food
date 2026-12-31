import { create } from 'zustand';
import { api, clearToken, getToken } from '../api/client';

/**
 * Web push for this device. Permission is only ever requested from a tap
 * (iPhones refuse otherwise, and people block prompts they didn't ask for);
 * loading the app just keeps an existing subscription up to date.
 */

const OFF_KEY = 'pk-push-off';

export type PushStatus =
  | 'checking'
  | 'on'
  | 'off'
  /** iPhone or iPad in a browser tab: Apple allows push only from the Home Screen app. */
  | 'needs-install'
  /** Turned down in the browser; only the browser's own settings can undo it. */
  | 'blocked'
  | 'unsupported';

interface PushState {
  status: PushStatus;
}

export const usePush = create<PushState>()(() => ({ status: 'checking' }));
const setStatus = (status: PushStatus): void => usePush.setState({ status });

export function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function isApplePhone(): boolean {
  // iPads report themselves as Macs, but Macs have no touch screen.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

const pushSupported = (): boolean =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function decodeKey(base64Url: string): ArrayBuffer {
  const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) view[i] = raw.charCodeAt(i);
  return buffer;
}

function sameKey(a: ArrayBuffer | null, b: ArrayBuffer): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  return x.every((byte, i) => byte === y[i]);
}

export async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js');
  } catch (err) {
    console.warn('[push] Service worker registration failed:', err);
  }
}

/** Subscribe this device and tell the server. Assumes permission is already granted. */
async function subscribe(): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const { data } = await api.get<{ data: { publicKey: string } }>('/push/public-key');
  const key = decodeKey(data.data.publicKey);

  let subscription = await registration.pushManager.getSubscription();
  // A subscription made with an older server key can't receive anything any more.
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });

  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.['p256dh'] || !keys['auth']) throw new Error('Incomplete push subscription');
  await api.post('/push/subscribe', { endpoint, p256dh: keys['p256dh'], auth: keys['auth'] });
}

/** Work out where this device stands, refreshing its subscription if it has one. Never prompts. */
export async function syncPush(): Promise<void> {
  if (!pushSupported()) return setStatus(isApplePhone() && !isStandalone() ? 'needs-install' : 'unsupported');
  if (Notification.permission === 'denied') return setStatus('blocked');
  if (Notification.permission !== 'granted' || localStorage.getItem(OFF_KEY) || !getToken()) return setStatus('off');
  try {
    await subscribe();
    setStatus('on');
  } catch (err) {
    console.warn('[push] Could not refresh the subscription:', err);
    // Offline or the server is down: a subscription that was working still is.
    const registration = await navigator.serviceWorker.getRegistration();
    setStatus((await registration?.pushManager.getSubscription()) ? 'on' : 'off');
  }
}

/** Ask for permission and subscribe. Call straight from a tap. Throws if the subscription fails. */
export async function turnOnPush(): Promise<PushStatus> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    const status = permission === 'denied' ? 'blocked' : 'off';
    setStatus(status);
    return status;
  }
  await subscribe();
  localStorage.removeItem(OFF_KEY);
  setStatus('on');
  return 'on';
}

/** Why turning on failed, in words the person can act on. */
export function pushFailureMessage(err: unknown): string {
  // The browser throws this when it can't reach its own push service. Ours never does.
  if (err instanceof DOMException && err.name === 'AbortError') {
    return 'brave' in navigator
      ? 'Brave blocks notifications by default. Open brave://settings/privacy, turn on "Use Google services for push messaging", restart Brave and try again.'
      : "This browser couldn't reach its notification service. Try again, or use Chrome, Edge or Safari.";
  }
  return "Couldn't turn notifications on. Check your connection and try again.";
}

async function dropSubscription(): Promise<void> {
  if (!pushSupported()) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await api.post('/push/unsubscribe', { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}

export async function turnOffPush(): Promise<void> {
  await dropSubscription();
  localStorage.setItem(OFF_KEY, '1');
  setStatus('off');
}

/** Sign out, first detaching this device so the next person doesn't get the last one's updates. */
export async function signOut(): Promise<void> {
  const giveUp = new Promise<void>((resolve) => setTimeout(resolve, 2500));
  await Promise.race([dropSubscription().catch(() => undefined), giveUp]);
  clearToken();
  setStatus('checking');
}
