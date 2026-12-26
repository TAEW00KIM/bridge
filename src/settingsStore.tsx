import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api } from "./api";
import type { AppSettings, AppSettingsPatch } from "./types";
import { TERMINAL_LOOK_DEFAULTS, type TerminalLook } from "./components/terminalTheme";

/**
 * Two kinds of settings:
 * - server settings (AppSettings): one value for every device, stored in the Bridge database
 * - device settings: how this screen looks and whether this device shows desktop notifications (localStorage)
 */

export type ChatFont = "system" | "serif";
export type CodeFont = "ui-mono" | "jetbrains" | "menlo";
export type DesktopNotifyMode = "off" | "hidden" | "always";

export interface DeviceSettings {
  chatSize: number;
  chatLineHeight: number;
  chatFont: ChatFont;
  codeFont: CodeFont;
  codeSize: number;
  notifyDesktop: DesktopNotifyMode;
  notifyScope: "current" | "all";
  notifySound: boolean;
  terminal: TerminalLook;
}

export const DEVICE_DEFAULTS: DeviceSettings = {
  chatSize: 14,
  chatLineHeight: 24 / 14,
  chatFont: "system",
  codeFont: "ui-mono",
  codeSize: 12,
  notifyDesktop: "hidden",
  notifyScope: "current",
  notifySound: false,
  terminal: TERMINAL_LOOK_DEFAULTS,
};

const DEVICE_KEY = "bridge-device-settings";

export function parseDeviceSettings(raw: string | null): DeviceSettings {
  if (!raw) return DEVICE_DEFAULTS;
  try {
    const p = JSON.parse(raw) as Partial<DeviceSettings>;
    const inRange = (v: unknown, min: number, max: number, d: number) =>
      typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : d;
    const pick = <T extends string>(v: unknown, list: readonly T[], d: T): T =>
      typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : d;
    return {
      chatSize: inRange(p.chatSize, 12, 20, DEVICE_DEFAULTS.chatSize),
      chatLineHeight: inRange(p.chatLineHeight, 1.3, 2.2, DEVICE_DEFAULTS.chatLineHeight),
      chatFont: pick(p.chatFont, ["system", "serif"] as const, DEVICE_DEFAULTS.chatFont),
      codeFont: pick(p.codeFont, ["ui-mono", "jetbrains", "menlo"] as const, DEVICE_DEFAULTS.codeFont),
      codeSize: inRange(p.codeSize, 10, 18, DEVICE_DEFAULTS.codeSize),
      notifyDesktop: pick(p.notifyDesktop, ["off", "hidden", "always"] as const, DEVICE_DEFAULTS.notifyDesktop),
      notifyScope: pick(p.notifyScope, ["current", "all"] as const, DEVICE_DEFAULTS.notifyScope),
      notifySound: typeof p.notifySound === "boolean" ? p.notifySound : DEVICE_DEFAULTS.notifySound,
      terminal: parseTerminalLook(p.terminal),
    };
  } catch {
    return DEVICE_DEFAULTS;
  }
}

function parseTerminalLook(raw: unknown): TerminalLook {
  const d = TERMINAL_LOOK_DEFAULTS;
  if (!raw || typeof raw !== "object") return d;
  const p = raw as Partial<TerminalLook>;
  const inRange = (v: unknown, min: number, max: number, dv: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : dv;
  return {
    font: p.font === "sfmono" || p.font === "menlo" || p.font === "jetbrains" ? p.font : d.font,
    fontSize: inRange(p.fontSize, 9, 24, d.fontSize),
    lineHeight: inRange(p.lineHeight, 1, 2.2, d.lineHeight),
    scrollback: Math.round(inRange(p.scrollback, 500, 100000, d.scrollback)),
    cursorBlink: typeof p.cursorBlink === "boolean" ? p.cursorBlink : d.cursorBlink,
    theme: p.theme === "light" || p.theme === "dark" || p.theme === "app" ? p.theme : d.theme,
  };
}

export const CHAT_FONT_STACK: Record<ChatFont, string> = {
  system: '-apple-system, BlinkMacSystemFont, system-ui, sans-serif',
  serif: '"New York", "AppleMyungjo", "Nanum Myeongjo", ui-serif, Georgia, serif',
};

export const CODE_FONT_STACK: Record<CodeFont, string> = {
  "ui-mono": 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace',
  jetbrains: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace',
  menlo: 'Menlo, Monaco, ui-monospace, monospace',
};

/** The text sizes as CSS variables. A zoomed document sets them again on itself, larger. */
export function textSizeVars(d: DeviceSettings, scale = 1): Record<string, string> {
  return {
    "--chat-font-size": `${d.chatSize * scale}px`,
    "--chat-line-height": `${Math.round(d.chatSize * d.chatLineHeight * scale)}px`,
    "--code-font-size": `${d.codeSize * scale}px`,
  };
}

/** CSS variables read by .md-body, code blocks and tool rows. */
export function applyDeviceSettings(d: DeviceSettings, root: HTMLElement = document.documentElement) {
  for (const [name, value] of Object.entries(textSizeVars(d))) root.style.setProperty(name, value);
  root.style.setProperty("--chat-font-family", CHAT_FONT_STACK[d.chatFont]);
  root.style.setProperty("--code-font-family", CODE_FONT_STACK[d.codeFont]);
}

export type DevicePatch = Partial<Omit<DeviceSettings, "terminal">> & { terminal?: Partial<TerminalLook> };

interface SettingsContextValue {
  server: AppSettings | null;
  updateServer: (patch: AppSettingsPatch) => Promise<void>;
  reloadServer: () => void;
  device: DeviceSettings;
  updateDevice: (patch: DevicePatch) => void;
  saveError: string;
}

const SettingsCtx = createContext<SettingsContextValue | null>(null);

export function AppSettingsProvider({ children }: { children: React.ReactNode }) {
  const [server, setServer] = useState<AppSettings | null>(null);
  const [saveError, setSaveError] = useState("");
  const [device, setDevice] = useState<DeviceSettings>(() => parseDeviceSettings(localStorage.getItem(DEVICE_KEY)));

  const reloadServer = useCallback(() => {
    api
      .getSettings()
      .then((r) => setServer(r.settings))
      .catch(() => {});
  }, []);

  useEffect(() => {
    reloadServer();
    // Another device (or the settings window on the phone) changed a value
    const onChanged = () => reloadServer();
    window.addEventListener("bridge:settings-changed", onChanged);
    return () => window.removeEventListener("bridge:settings-changed", onChanged);
  }, [reloadServer]);

  useEffect(() => applyDeviceSettings(device), [device]);

  const updateServer = useCallback(async (patch: AppSettingsPatch) => {
    // Optimistic: merge locally first so controls respond at once
    setServer((prev) => (prev ? mergeDeep(prev, patch) : prev));
    try {
      const res = await api.updateSettings(patch);
      setServer(res.settings);
      setSaveError("");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      reloadServer();
    }
  }, [reloadServer]);

  const updateDevice = useCallback((patch: DevicePatch) => {
    setDevice((prev) => {
      // Merge into the latest state so quick successive changes (font, then size) all stick
      const next: DeviceSettings = {
        ...prev,
        ...patch,
        terminal: patch.terminal ? { ...prev.terminal, ...patch.terminal } : prev.terminal,
      };
      try {
        localStorage.setItem(DEVICE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const value = useMemo(
    () => ({ server, updateServer, reloadServer, device, updateDevice, saveError }),
    [server, updateServer, reloadServer, device, updateDevice, saveError]
  );
  return <SettingsCtx.Provider value={value}>{children}</SettingsCtx.Provider>;
}

export function useAppSettings(): SettingsContextValue {
  const ctx = useContext(SettingsCtx);
  if (!ctx) throw new Error("useAppSettings outside AppSettingsProvider");
  return ctx;
}

/** Same value as the server default, used before /api/settings answers. */
export function useConcurrentRunLimit(): number {
  return useAppSettings().server?.general.concurrentRunLimit ?? 5;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function mergeDeep<T>(base: T, patch: unknown): T {
  if (!isObj(base) || !isObj(patch)) return patch === undefined ? base : (patch as T);
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isObj(out[k]) && isObj(v) ? mergeDeep(out[k], v) : v;
  }
  return out as T;
}
