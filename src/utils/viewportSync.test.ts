import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { followVisualViewport } from "./viewportSync.js";

/** A phone page with no layout engine: the test sets the values iOS would report and runs frames and timers by hand. */
function phone({ width = 402, height = 812, coarse = true } = {}) {
  const vars = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const vv = Object.assign(new EventTarget(), { width, height, offsetTop: 0, offsetLeft: 0, scale: 1 });
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    activeElement: { tagName: "BODY" },
    documentElement: {
      dataset,
      scrollWidth: width,
      clientHeight: height,
      style: { setProperty: (k: string, v: string) => vars.set(k, v), removeProperty: (k: string) => vars.delete(k) },
    },
  });
  let id = 0;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, () => void>();
  const win = Object.assign(new EventTarget(), {
    visualViewport: vv,
    document: doc,
    navigator: { standalone: true },
    innerWidth: width,
    innerHeight: height,
    matchMedia: (q: string) => ({ matches: coarse && (!q.includes("max-height") || height <= 500) }),
    scrollX: 0,
    scrollY: 0,
    requestAnimationFrame: (fn: () => void) => (frames.set(++id, fn), id),
    cancelAnimationFrame: (n: number) => frames.delete(n),
    setInterval: (fn: () => void) => (timers.set(++id, fn), id),
    clearInterval: (n: number) => timers.delete(n),
  });
  const run = (m: Map<number, () => void>) => [...m.values()].forEach((fn) => fn());
  return {
    stop: followVisualViewport(win as unknown as Window),
    frame: () => { const f = [...frames.values()]; frames.clear(); f.forEach((fn) => fn()); },
    tick: (n = 1) => { for (let i = 0; i < n; i++) run(timers); },
    timers,
    shell: () => [vars.get("--app-vvh") ?? "", vars.get("--app-vv-top") ?? "", dataset.kbOpen ?? ""],
    report: (h: number, top: number) => Object.assign(vv, { height: h, offsetTop: top }),
    turn: (w: number, h: number) => {
      Object.assign(win, { innerWidth: w, innerHeight: h });
      Object.assign(vv, { width: w });
      doc.documentElement.clientHeight = h;
      height = h;
    },
    resized: () => vv.dispatchEvent(new Event("resize")),
    focus: (tagName: string) => {
      doc.activeElement = { tagName };
      doc.dispatchEvent(new Event(tagName === "BODY" ? "focusout" : "focusin"));
    },
    hide: (hidden: boolean) => {
      doc.hidden = hidden;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

describe("followVisualViewport", () => {
  it("lifts the composer when the keyboard changes the height without any event", () => {
    const p = phone();
    p.hide(true);
    p.hide(false);
    p.focus("TEXTAREA");
    p.report(416, 0);
    p.tick();
    assert.deepEqual(p.shell(), ["416px", "", "1"]);
  });

  it("still does so long after the focus, and when a frame asked for earlier never ran", () => {
    const p = phone();
    p.focus("TEXTAREA");
    p.resized();
    p.tick(40);
    p.report(416, 396);
    p.tick();
    assert.deepEqual(p.shell(), ["416px", "396px", "1"]);
  });

  it("goes back to the full height when the keyboard closes without an event, then stops checking", () => {
    const p = phone();
    p.focus("TEXTAREA");
    p.report(416, 396);
    p.tick();
    p.focus("BODY");
    p.report(812, 0);
    p.tick(10);
    assert.deepEqual(p.shell(), ["812px", "", ""]);
    assert.equal(p.timers.size, 0);
  });

  it("uses the full height when iOS reports a keyboard that belongs to another app", () => {
    const p = phone({ height: 714 });
    p.report(484, 0);
    p.resized();
    p.frame();
    assert.deepEqual(p.shell(), ["714px", "", ""]);
    p.hide(true);
    p.hide(false);
    assert.deepEqual(p.shell(), ["714px", "", ""]);
  });

  it("follows a closing keyboard down instead of jumping ahead of it", () => {
    const p = phone();
    p.focus("TEXTAREA");
    p.report(416, 396);
    p.tick();
    p.focus("BODY");
    p.tick();
    assert.deepEqual(p.shell(), ["416px", "396px", "1"]);
  });

  it("follows events as before", () => {
    const p = phone();
    p.focus("TEXTAREA");
    p.report(416, 396);
    p.resized();
    p.frame();
    assert.deepEqual(p.shell(), ["416px", "396px", "1"]);
  });

  it("lifts the composer on a phone held sideways, which is wider than 768", () => {
    const p = phone({ width: 874, height: 402 });
    p.focus("TEXTAREA");
    p.report(110, 0);
    p.tick();
    assert.deepEqual(p.shell(), ["110px", "", "1"]);
  });

  it("knows the keyboard is still open after the phone was turned", () => {
    const p = phone();
    p.focus("TEXTAREA");
    p.report(416, 396);
    p.tick();
    p.turn(874, 402);
    p.report(110, 0);
    p.tick();
    assert.deepEqual(p.shell(), ["110px", "", "1"]);
  });

  it("does nothing on a Mac window, however low", () => {
    const p = phone({ width: 1200, height: 400, coarse: false });
    p.focus("TEXTAREA");
    assert.deepEqual(p.shell(), ["", "", ""]);
    assert.equal(p.timers.size, 0);
  });

  it("follows a narrow Mac window that is made lower, without a keyboard and without a timer", () => {
    const p = phone({ width: 700, height: 900, coarse: false });
    p.focus("TEXTAREA");
    p.focus("BODY");
    p.tick(10);
    p.turn(700, 600);
    p.report(600, 0);
    p.resized();
    p.frame();
    assert.deepEqual(p.shell(), ["600px", "", ""]);
    p.focus("TEXTAREA");
    assert.deepEqual(p.shell(), ["600px", "", ""]);
    assert.equal(p.timers.size, 0);
  });

  it("leaves no timer behind", () => {
    const p = phone();
    p.focus("TEXTAREA");
    assert.equal(p.timers.size, 1);
    p.stop();
    assert.equal(p.timers.size, 0);
  });
});
