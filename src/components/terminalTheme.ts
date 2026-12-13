import type { ITerminalOptions, ITheme } from "@xterm/xterm";

// Every terminal look value lives here so a settings screen can offer other themes later.
export type TerminalAppTheme = "light" | "dark";

// zsh paints pasted text with this 256-color slot instead of reverse video. The slot's color comes from the
// xterm theme, so switching the app theme recolors a paste that is already on screen and later pastes alike.
// 58 is an olive cube color that shells, git and prompt themes rarely use.
export const PASTE_HIGHLIGHT_INDEX = 58;
export const ZLE_PASTE_HIGHLIGHT = `bg=${PASTE_HIGHLIGHT_INDEX}`;

export const TERMINAL_OPTIONS: ITerminalOptions = {
  fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
  fontSize: 12.5,
  lineHeight: 1.5,
  cursorStyle: "bar",
  cursorWidth: 2,
  cursorBlink: true,
  cursorInactiveStyle: "outline",
};

interface TerminalPalette {
  theme: ITheme;
  pasteBackground: string;
}

const PALETTES: Record<TerminalAppTheme, TerminalPalette> = {
  light: {
    theme: {
      background: "#faf9f5",
      foreground: "#2b2a25",
      cursor: "#d97757",
      cursorAccent: "#faf9f5",
      selectionBackground: "rgba(217, 119, 87, 0.2)",
      selectionInactiveBackground: "rgba(45, 40, 30, 0.1)",
      black: "#2b2a25",
      red: "#b54a35",
      green: "#4a7a3a",
      yellow: "#8f6a14",
      blue: "#3a64a8",
      magenta: "#8a5296",
      cyan: "#2f7a7e",
      white: "#8a867c",
      brightBlack: "#8a867c",
      brightRed: "#c95a44",
      brightGreen: "#5a8c48",
      brightYellow: "#a57a1a",
      brightBlue: "#4a74b8",
      brightMagenta: "#9a62a6",
      brightCyan: "#3a8a8e",
      brightWhite: "#2b2a25",
    },
    pasteBackground: "#ece4d6",
  },
  dark: {
    theme: {
      background: "#242320",
      foreground: "#e6e1d8",
      cursor: "#e08262",
      cursorAccent: "#242320",
      selectionBackground: "rgba(224, 130, 98, 0.3)",
      selectionInactiveBackground: "rgba(255, 250, 240, 0.1)",
      black: "#3a3833",
      red: "#e2735e",
      green: "#9cc47f",
      yellow: "#d9b45f",
      blue: "#86a8db",
      magenta: "#c296cf",
      cyan: "#7ec0bd",
      white: "#bdb7ab",
      brightBlack: "#8a857a",
      brightRed: "#ec8a76",
      brightGreen: "#b0d494",
      brightYellow: "#e6c477",
      brightBlue: "#9cb9e6",
      brightMagenta: "#d1aadc",
      brightCyan: "#94d0cd",
      brightWhite: "#f2eee6",
    },
    pasteBackground: "#3c3832",
  },
};

// xterm's stock colors for slots 16-255 (6x6x6 cube, then the gray ramp)
function defaultExtendedAnsi(): string[] {
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  const levels = [0, 95, 135, 175, 215, 255];
  const colors: string[] = [];
  for (let i = 0; i < 216; i++) {
    colors.push(`#${hex(levels[Math.floor(i / 36)])}${hex(levels[Math.floor(i / 6) % 6])}${hex(levels[i % 6])}`);
  }
  for (let i = 0; i < 24; i++) {
    const v = hex(8 + i * 10);
    colors.push(`#${v}${v}${v}`);
  }
  return colors;
}

export type TerminalFont = "jetbrains" | "sfmono" | "menlo";
export type TerminalThemePref = "app" | TerminalAppTheme;

export const TERMINAL_FONTS: Record<TerminalFont, string> = {
  jetbrains: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
  sfmono: '"SF Mono", SFMono-Regular, ui-monospace, Menlo, monospace',
  menlo: "Menlo, Monaco, ui-monospace, monospace",
};

export interface TerminalLook {
  font: TerminalFont;
  fontSize: number;
  lineHeight: number;
  scrollback: number;
  cursorBlink: boolean;
  theme: TerminalThemePref;
}

export const TERMINAL_LOOK_DEFAULTS: TerminalLook = {
  font: "jetbrains",
  fontSize: TERMINAL_OPTIONS.fontSize ?? 12.5,
  lineHeight: TERMINAL_OPTIONS.lineHeight ?? 1.5,
  scrollback: 3000,
  cursorBlink: TERMINAL_OPTIONS.cursorBlink ?? true,
  theme: "app",
};

/** "app" follows the app theme; light or dark pins the terminal regardless of it. */
export function resolveTerminalTheme(pref: TerminalThemePref, appTheme: TerminalAppTheme): TerminalAppTheme {
  return pref === "app" ? appTheme : pref;
}

/** xterm options for the user's terminal settings (Settings, Terminal). */
export function terminalOptionsFor(look: TerminalLook): ITerminalOptions {
  return {
    ...TERMINAL_OPTIONS,
    fontFamily: TERMINAL_FONTS[look.font],
    fontSize: look.fontSize,
    lineHeight: look.lineHeight,
    scrollback: look.scrollback,
    cursorBlink: look.cursorBlink,
  };
}

export function buildTerminalTheme(theme: TerminalAppTheme): ITheme {
  const palette = PALETTES[theme];
  const extendedAnsi = defaultExtendedAnsi();
  extendedAnsi[PASTE_HIGHLIGHT_INDEX - 16] = palette.pasteBackground;
  return { ...palette.theme, extendedAnsi };
}

// Background of the area around the xterm canvas
export function terminalSurface(theme: TerminalAppTheme): string {
  return PALETTES[theme].theme.background ?? "#ffffff";
}
