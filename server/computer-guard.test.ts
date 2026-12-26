import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refuseBridgeTarget, isBridgeApp, type ScreenInfo } from "./computer-guard.js";

const bridgeWin = { app: "Bridge", title: "Bridge", x: 100, y: 100, width: 800, height: 600 };
const otherWin = { app: "Safari", title: "web", x: 0, y: 0, width: 50, height: 50 };
const info = (over: Partial<ScreenInfo> = {}): ScreenInfo => ({ frontmostApp: "Safari", windows: [otherWin, bridgeWin], ...over });

describe("screen-control tools and Bridge's own window", () => {
  it("knows the Bridge app, including an isolated test build's name", () => {
    assert.ok(isBridgeApp("Bridge"));
    assert.ok(isBridgeApp("Bridge my2988"));
    assert.ok(!isBridgeApp("Bridgette"));
    assert.ok(!isBridgeApp("Safari"));
    assert.ok(!isBridgeApp(undefined));
  });

  it("refuses a click that lands on a Bridge window", () => {
    assert.ok(refuseBridgeTarget("click", { x: 300, y: 300 }, info()));
    assert.ok(refuseBridgeTarget("scroll", { x: 300, y: 300 }, info()));
  });

  it("allows a click elsewhere", () => {
    assert.equal(refuseBridgeTarget("click", { x: 10, y: 10 }, info()), null);
  });

  it("refuses a click when the window list could not be read", () => {
    assert.ok(refuseBridgeTarget("click", { x: 10, y: 10 }, { frontmostApp: "Safari", windows: [] }));
    assert.ok(refuseBridgeTarget("scroll", { x: 10, y: 10 }, {}));
  });

  it("refuses keys and typing while Bridge is frontmost", () => {
    assert.ok(refuseBridgeTarget("type", {}, info({ frontmostApp: "Bridge" })));
    assert.ok(refuseBridgeTarget("key", {}, info({ frontmostApp: "Bridge" })));
    assert.equal(refuseBridgeTarget("type", {}, info({ frontmostApp: "Safari" })), null);
  });

  it("refuses activating Bridge (which would bring it to the front for the next keystroke)", () => {
    assert.ok(refuseBridgeTarget("activate", { app: "Bridge" }, {}));
    assert.equal(refuseBridgeTarget("activate", { app: "Finder" }, {}), null);
  });
});
