// Screen-control tools (computer_click/scroll/type/key/activate) must not drive Bridge's own window: a tricked agent
// could otherwise click the Allow button or type into the approval prompt. The owner name macOS reports for Bridge's
// windows is "Bridge" (or "Bridge <profile>" for an isolated test build). This cannot stop osascript or other programs
// outside Bridge; it only closes the path that goes through Bridge's own MCP tools.

export interface ScreenWindow {
  app: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface ScreenInfo {
  frontmostApp?: string;
  windows?: ScreenWindow[];
}

/** True when the owner name is Bridge itself. */
export function isBridgeApp(app: string | undefined): boolean {
  return /^Bridge($|\s)/.test((app ?? "").trim());
}

function onBridgeWindow(x: number, y: number, windows: ScreenWindow[] | undefined): boolean {
  for (const w of windows ?? []) {
    if (!isBridgeApp(w.app)) continue;
    if (x >= w.x && x <= w.x + w.width && y >= w.y && y <= w.y + w.height) return true;
  }
  return false;
}

/**
 * Why a screen action on Bridge's own window is refused, or null. `info` is the live window list for the pointer
 * actions and the frontmost app for the keyboard ones; `activate` needs neither.
 */
export function refuseBridgeTarget(
  action: "click" | "scroll" | "type" | "key" | "activate",
  args: { x?: number; y?: number; app?: string },
  info: ScreenInfo
): string | null {
  const NO = "Bridge 자신의 창은 화면 조작 도구로 다룰 수 없습니다. 승인과 설정은 사용자가 Bridge 창에서 직접 합니다.";
  if (action === "activate") return isBridgeApp(args.app) ? NO : null;
  if (action === "type" || action === "key") return isBridgeApp(info.frontmostApp) ? NO : null;
  // click or scroll: refuse when the point is on a Bridge window. A screen always has windows: an empty list means it
  // could not be read, and then nobody knows what is under the pointer.
  if (!info.windows?.length) return "화면의 창 목록을 읽지 못해 누르지 않았습니다. 잠시 뒤 다시 시도하면 됩니다.";
  if (typeof args.x === "number" && typeof args.y === "number" && onBridgeWindow(args.x, args.y, info.windows)) return NO;
  return null;
}
