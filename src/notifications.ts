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

/**
 * Registers the service worker on load (not only when push is turned on), so the Home Screen app keeps an offline
 * shell. The Electron window loads from this Mac and needs no shell.
 */
export function registerAppShell(): void {
  const desktop = (window as unknown as { bridgeDesktop?: { isElectron?: boolean } }).bridgeDesktop;
  if (desktop?.isElectron || !window.isSecureContext || !("serviceWorker" in navigator)) return;
  void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

// "1" after this device turned push on, "0" after it turned push off. Missing on devices set up before this existed.
const PUSH_WANTED_KEY = "bridge.push.wanted";

function pushWanted(): string | null {
  try {
    return localStorage.getItem(PUSH_WANTED_KEY);
  } catch {
    return null;
  }
}

function setPushWanted(on: boolean) {
  try {
    localStorage.setItem(PUSH_WANTED_KEY, on ? "1" : "0");
  } catch {
    // private mode: nothing to remember
  }
}

function serverKeyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array<ArrayBuffer>): boolean {
  if (!a) return true; // the browser does not expose it: assume it matches
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

export type PushRepair = "ok" | "skipped" | "re-sent" | "resubscribed";

/**
 * Run when the app opens: notification permission is granted but the server lost this device's subscription (data
 * reset, a dropped endpoint, a new VAPID key), so pushes stopped without anyone noticing. Sends the subscription again,
 * or subscribes again when this device had push on. Never asks for permission and never undoes a turn-off.
 */
export async function repairPushSubscription(): Promise<PushRepair> {
  if (currentPushBlocker() || notificationPermission() !== "granted") return "skipped";
  const wanted = pushWanted();
  if (wanted === "0") return "skipped";
  const reg = await navigator.serviceWorker.getRegistration("/");
  let sub = reg ? await reg.pushManager.getSubscription() : null;
  if (!sub && wanted !== "1") return "skipped";
  const status = await api.pushStatus();
  const key = serverKeyBytes(status.publicKey);
  if (sub && !sameKey(sub.options?.applicationServerKey, key)) {
    // Made for an older server key: pushes signed with the new one would be refused
    await sub.unsubscribe().catch(() => false);
    sub = null;
  }
  if (sub) {
    // Without its device the server cannot tell that the app on the same phone rings already (older versions).
    if (status.subscriptions.some((s) => s.endpoint === sub!.endpoint && s.deviceKnown !== false)) return "ok";
    await api.pushSubscribe(sub.toJSON(), deviceLabel());
    setPushWanted(true);
    return "re-sent";
  }
  const r = reg ?? (await registration());
  sub = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.pushSubscribe(sub.toJSON(), deviceLabel());
  setPushWanted(true);
  return "resubscribed";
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
  const key = serverKeyBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options?.applicationServerKey, key)) {
    await sub.unsubscribe().catch(() => false);
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.pushSubscribe(sub.toJSON(), deviceLabel());
  setPushWanted(true);
  return sub;
}

export async function unsubscribePush(): Promise<void> {
  setPushWanted(false);
  const sub = await currentPushSubscription();
  if (!sub) return;
  await api.pushUnsubscribe(sub.endpoint).catch(() => {});
  await sub.unsubscribe().catch(() => false);
}
