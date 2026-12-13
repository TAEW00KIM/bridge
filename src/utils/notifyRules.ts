/** Whether this device should show a desktop notification for a server "notify" event. */
export interface NotifyDecisionInput {
  mode: "off" | "hidden" | "always";
  scope: "current" | "all";
  eventThreadId: string | null;
  selectedThreadId: string | null;
  windowHidden: boolean;
  /** This device already gets the same event as a Web Push */
  pushSubscribed: boolean;
  permission: "default" | "denied" | "granted" | "unsupported";
}

export function shouldShowDesktopNotification(i: NotifyDecisionInput): boolean {
  if (i.mode === "off" || i.permission !== "granted") return false;
  if (i.scope === "current" && i.eventThreadId && i.eventThreadId !== i.selectedThreadId) return false;
  if (i.mode === "hidden" && !i.windowHidden) return false;
  // A hidden page on a subscribed phone gets the push; showing both would double every alert.
  if (i.pushSubscribed && i.windowHidden) return false;
  return true;
}

/** Why Web Push cannot be turned on here, or null when it can. */
export type PushBlocker = "insecure" | "ios-not-installed" | "ios-too-old" | "unsupported" | null;

export function pushBlocker(env: {
  isSecureContext: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  userAgent: string;
  standalone: boolean;
}): PushBlocker {
  // Electron renders over localhost but has no push service behind PushManager
  if (/Electron\//.test(env.userAgent)) return "unsupported";
  if (!env.isSecureContext) return "insecure";
  const ios = /iPhone|iPad|iPod/.test(env.userAgent);
  if (ios) {
    const m = /OS (\d+)_(\d+)/.exec(env.userAgent);
    const ver = m ? Number(m[1]) + Number(m[2]) / 100 : 0;
    if (ver > 0 && ver < 16.04) return "ios-too-old";
    if (!env.standalone) return "ios-not-installed";
  }
  if (!env.hasServiceWorker || !env.hasPushManager) return "unsupported";
  return null;
}
