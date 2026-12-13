import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEVICE_DEFAULTS, applyDeviceSettings, mergeDeep, parseDeviceSettings } from "../settingsStore.js";

describe("device settings", () => {
  it("falls back to defaults for missing or invalid values", () => {
    assert.deepEqual(parseDeviceSettings(null), DEVICE_DEFAULTS);
    assert.deepEqual(parseDeviceSettings("not json"), DEVICE_DEFAULTS);
    const p = parseDeviceSettings(JSON.stringify({ chatSize: 99, chatFont: "comic", notifyDesktop: "always", notifySound: true }));
    assert.equal(p.chatSize, 14);
    assert.equal(p.chatFont, "system");
    assert.equal(p.notifyDesktop, "always");
    assert.equal(p.notifySound, true);
  });

  it("turns the values into the CSS variables the chat reads", () => {
    const props = new Map<string, string>();
    const root = { style: { setProperty: (k: string, v: string) => props.set(k, v) } } as unknown as HTMLElement;
    applyDeviceSettings({ ...DEVICE_DEFAULTS, chatSize: 16, chatLineHeight: 1.9, chatFont: "serif", codeFont: "menlo", codeSize: 13 }, root);
    assert.equal(props.get("--chat-font-size"), "16px");
    assert.equal(props.get("--chat-line-height"), "30px");
    assert.match(props.get("--chat-font-family") ?? "", /Myeongjo|serif/);
    assert.match(props.get("--code-font-family") ?? "", /^Menlo/);
    assert.equal(props.get("--code-font-size"), "13px");
  });

  it("merges a partial server patch for optimistic updates", () => {
    const base = { general: { a: 1, b: 2 }, list: [1, 2] };
    assert.deepEqual(mergeDeep(base, { general: { b: 3 }, list: [9] }), { general: { a: 1, b: 3 }, list: [9] });
  });
});

import { resolveTerminalTheme, terminalOptionsFor, TERMINAL_LOOK_DEFAULTS } from "../components/terminalTheme.js";

describe("terminal look", () => {
  it("maps the terminal settings onto xterm options and pins the theme when asked", () => {
    const o = terminalOptionsFor({ ...TERMINAL_LOOK_DEFAULTS, font: "menlo", fontSize: 14, lineHeight: 1.2, scrollback: 10000, cursorBlink: false });
    assert.match(String(o.fontFamily), /^Menlo/);
    assert.equal(o.fontSize, 14);
    assert.equal(o.lineHeight, 1.2);
    assert.equal(o.scrollback, 10000);
    assert.equal(o.cursorBlink, false);
    assert.equal(o.cursorStyle, "bar");
    assert.equal(resolveTerminalTheme("app", "dark"), "dark");
    assert.equal(resolveTerminalTheme("light", "dark"), "light");
    const parsed = parseDeviceSettings(JSON.stringify({ terminal: { fontSize: 99, theme: "dark" } }));
    assert.equal(parsed.terminal.fontSize, TERMINAL_LOOK_DEFAULTS.fontSize);
    assert.equal(parsed.terminal.theme, "dark");
  });
});
