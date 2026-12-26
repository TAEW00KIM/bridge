import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

// A browser with push support, as the Home Screen app on a phone sees it (desktop UA: no standalone rule)
const serverKey = new Uint8Array(65).fill(7);
const b64url = (u: Uint8Array) => Buffer.from(u).toString("base64url");
let store: Record<string, string>;
let browserSub: { endpoint: string; options: { applicationServerKey: ArrayBuffer }; unsubscribe: () => Promise<boolean>; toJSON: () => unknown } | null;
let serverSubs: string[];
let calls: string[];
let deviceKnown: boolean;
let permission: string;

function makeSub(endpoint: string, key: Uint8Array) {
  return {
    endpoint,
    options: { applicationServerKey: key.slice().buffer },
    unsubscribe: async () => {
      calls.push(`unsubscribe ${endpoint}`);
      browserSub = null;
      return true;
    },
    toJSON: () => ({ endpoint, keys: { p256dh: "x", auth: "y" } }),
  };
}

const reg = {
  pushManager: {
    getSubscription: async () => browserSub,
    subscribe: async () => {
      calls.push("subscribe");
      browserSub = makeSub("https://push.example/new", serverKey);
      return browserSub;
    },
  },
};

Object.assign(globalThis, {
  window: { isSecureContext: true, PushManager: function PushManager() {}, matchMedia: () => ({ matches: false }) },
  localStorage: {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => (store[k] = v),
    removeItem: (k: string) => delete store[k],
  },
  Notification: {
    get permission() {
      return permission;
    },
    requestPermission: async () => {
      calls.push("requestPermission");
      return permission;
    },
  },
  fetch: async (url: string, init?: { method?: string; body?: string }) => {
    if (url === "/api/push/status") {
      return new Response(
        JSON.stringify({ publicKey: b64url(serverKey), subscriptions: serverSubs.map((endpoint) => ({ endpoint, label: "", createdAt: "", deviceKnown })) })
      );
    }
    if (url === "/api/push/subscribe") {
      const { subscription } = JSON.parse(init?.body ?? "{}");
      calls.push(`server-subscribe ${subscription.endpoint}`);
      serverSubs.push(subscription.endpoint);
      return new Response(JSON.stringify({ ok: true, count: serverSubs.length }));
    }
    return new Response("{}", { status: 404 });
  },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
    serviceWorker: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg) },
  },
});

const { repairPushSubscription, unsubscribePush } = await import("../notifications.js");

describe("repairPushSubscription", () => {
  beforeEach(() => {
    store = {};
    browserSub = makeSub("https://push.example/a", serverKey);
    serverSubs = [];
    calls = [];
    deviceKnown = true;
    permission = "granted";
  });

  it("sends the subscription again when the server lost it", async () => {
    assert.equal(await repairPushSubscription(), "re-sent");
    assert.deepEqual(calls, ["server-subscribe https://push.example/a"]);
    assert.equal(store["bridge.push.wanted"], "1");
  });

  it("does nothing when the server already has it", async () => {
    serverSubs = ["https://push.example/a"];
    assert.equal(await repairPushSubscription(), "ok");
    assert.deepEqual(calls, []);
  });

  it("hands it in again when the server does not know which device it is from", async () => {
    serverSubs = ["https://push.example/a"];
    deviceKnown = false;
    assert.equal(await repairPushSubscription(), "re-sent");
  });

  it("never undoes a turn-off, even if the browser kept its subscription", async () => {
    store["bridge.push.wanted"] = "0";
    assert.equal(await repairPushSubscription(), "skipped");
    assert.deepEqual(calls, []);
  });

  it("subscribes again only when this device had push on", async () => {
    browserSub = null;
    assert.equal(await repairPushSubscription(), "skipped");
    store["bridge.push.wanted"] = "1";
    assert.equal(await repairPushSubscription(), "resubscribed");
    assert.deepEqual(calls, ["subscribe", "server-subscribe https://push.example/new"]);
  });

  it("replaces a subscription made for an older server key", async () => {
    browserSub = makeSub("https://push.example/old", new Uint8Array(65).fill(1));
    serverSubs = ["https://push.example/old"];
    assert.equal(await repairPushSubscription(), "resubscribed");
    assert.deepEqual(calls, ["unsubscribe https://push.example/old", "subscribe", "server-subscribe https://push.example/new"]);
  });

  it("never asks for permission", async () => {
    permission = "default";
    assert.equal(await repairPushSubscription(), "skipped");
    permission = "denied";
    assert.equal(await repairPushSubscription(), "skipped");
    assert.deepEqual(calls, []);
  });

  it("turning push off is remembered", async () => {
    serverSubs = ["https://push.example/a"];
    await unsubscribePush();
    assert.equal(store["bridge.push.wanted"], "0");
  });
});
