import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pushBlocker, shouldShowDesktopNotification, type NotifyDecisionInput } from "./notifyRules.js";

const base: NotifyDecisionInput = {
  mode: "hidden",
  scope: "current",
  eventThreadId: "a",
  selectedThreadId: "a",
  windowHidden: true,
  pushSubscribed: false,
  permission: "granted",
};

describe("desktop notification rules", () => {
  it("follows mode, scope, permission and push", () => {
    assert.equal(shouldShowDesktopNotification(base), true);
    assert.equal(shouldShowDesktopNotification({ ...base, windowHidden: false }), false);
    assert.equal(shouldShowDesktopNotification({ ...base, mode: "always", windowHidden: false }), true);
    assert.equal(shouldShowDesktopNotification({ ...base, eventThreadId: "b" }), false);
    assert.equal(shouldShowDesktopNotification({ ...base, eventThreadId: "b", scope: "all" }), true);
    assert.equal(shouldShowDesktopNotification({ ...base, mode: "off" }), false);
    assert.equal(shouldShowDesktopNotification({ ...base, permission: "default" }), false);
    assert.equal(shouldShowDesktopNotification({ ...base, pushSubscribed: true }), false);
    assert.equal(shouldShowDesktopNotification({ ...base, mode: "always", pushSubscribed: true, windowHidden: false }), true);
  });

  it("explains why push is unavailable", () => {
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15";
    const env = { isSecureContext: true, hasServiceWorker: true, hasPushManager: true, userAgent: iphone, standalone: true };
    assert.equal(pushBlocker(env), null);
    assert.equal(pushBlocker({ ...env, isSecureContext: false }), "insecure");
    assert.equal(pushBlocker({ ...env, standalone: false }), "ios-not-installed");
    assert.equal(pushBlocker({ ...env, userAgent: iphone.replace("18_2", "16_3") }), "ios-too-old");
    assert.equal(pushBlocker({ ...env, userAgent: "Electron/33 Chrome", hasPushManager: false }), "unsupported");
    // Electron exposes PushManager but cannot subscribe, so it must still say unsupported
    assert.equal(pushBlocker({ ...env, userAgent: "Mozilla/5.0 (Macintosh) Chrome/130 Electron/33.0.0 Safari/537.36" }), "unsupported");
  });
});
