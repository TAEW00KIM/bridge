import { api } from "./api";
import { pushBlocker, type PushBlocker } from "./utils/notifyRules";

export type NotifyPermission = "default" | "denied" | "granted" | "unsupported";

export function notificationPermission(): NotifyPermission {
  return typeof Notification === "undefined" ? "unsupported" : (Notification.permission as NotifyPermission);
}

/** Must be called from a click handler: browsers (and iOS always) only ask in response to a user gesture. */
export async function requestNotificationPermission(): Promise<NotifyPermission> {
  if (typeof Notification === "undefined") return "unsupported";
  try {
    return (await Notification.requestPermission()) as NotifyPermission;
  } catch {
    return notificationPermission();
  }
}

export function showDesktopNotification(title: string, body: string, onClick?: () => void): boolean {
  if (notificationPermission() !== "granted") return false;
  try {
    const n = new Notification(title, { body, icon: "/apple-touch-icon.png" });
    n.onclick = () => {
      window.focus();
      onClick?.();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

let audioCtx: AudioContext | null = null;

/** Short two-note chime made with WebAudio, so no sound file ships with the app. */
export function playChime(level: string = "ok") {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    audioCtx = audioCtx ?? new Ctx();
    const ctx = audioCtx;
    void ctx.resume();
    const notes = level === "fail" ? [440, 330] : level === "warn" ? [660, 660] : [660, 880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = ctx.currentTime + i * 0.16;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.24);
    });
  } catch {
    // ignore
  }
}

export function currentPushBlocker(): PushBlocker {
  const nav = navigator as Navigator & { standalone?: boolean };
  return pushBlocker({
    isSecureContext: window.isSecureContext,
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    userAgent: navigator.userAgent,
    standalone: Boolean(nav.standalone) || window.matchMedia?.("(display-mode: standalone)").matches === true,
  });
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : "기기";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${device} ${browser}` : device;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (existing) return existing;
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (currentPushBlocker()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch {
    return null;
  }
}

/** Subscribe this browser and hand the subscription to the server. Call from a click handler. */
export async function subscribePush(publicKey: string): Promise<PushSubscription> {
  const blocker = currentPushBlocker();
  if (blocker) throw new Error(blocker);
  const permission = await requestNotificationPermission();
  if (permission !== "granted") throw new Error("permission-denied");
  const reg = await registration();
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.pushSubscribe(sub.toJSON(), deviceLabel());
  return sub;
}

export async function unsubscribePush(): Promise<void> {
  const sub = await currentPushSubscription();
  if (!sub) return;
  await api.pushUnsubscribe(sub.endpoint).catch(() => {});
  await sub.unsubscribe().catch(() => false);
}
