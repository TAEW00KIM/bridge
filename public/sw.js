/*
 * Bridge service worker: Web Push notifications and an offline app shell.
 *
 * Shell: when the Mac cannot be reached (asleep, Tailscale off) the Home Screen app still opens from cache and shows
 * the "cannot reach your Mac" banner instead of a blank screen. Only the shell is cached: index.html (network first,
 * so a new build shows up as soon as the Mac answers), the hashed /assets/ files and the icons. /api/ (including the
 * event streams) and anything that is not a GET never go through the cache. A real answer from the server, a 403
 * included, is always passed through; the cache is used only when the network fails or does not answer in time.
 */
const SHELL_CACHE = "bridge-shell-v1";
const SHELL_KEY = "/";
const STATIC_FILES = new Set(["/manifest.json", "/apple-touch-icon.png", "/icon-512.png"]);
// An asleep Mac drops packets instead of refusing them, so a navigation would hang without a deadline.
// When a cached shell already exists, fall back quickly; on a cold first visit over DERP relay, allow longer.
const NAV_TIMEOUT_MS = 3500;
const COLD_NAV_TIMEOUT_MS = 9000;
// A file that is not cached yet gets longer (a first load on a slow link), but never hangs the page for good
const FILE_TIMEOUT_MS = 15000;

function assetPaths(html) {
  const out = new Set();
  for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) out.add(m[1]);
  return out;
}

/**
 * Store a fresh index.html with the assets it names, then drop assets of older builds. The index goes in last and only
 * when all its scripts and styles are cached, so an offline open never gets a page whose files are missing.
 */
async function storeShell(response) {
  const cache = await caches.open(SHELL_CACHE);
  const html = await response.clone().text();
  const wanted = assetPaths(html);
  await Promise.all(
    [...wanted].map(async (p) => {
      if (await cache.match(p, { ignoreVary: true })) return;
      const res = await fetch(p, { cache: "no-cache" });
      if (!res.ok) throw new Error(`${p}: ${res.status}`);
      await cache.put(p, res);
    })
  );
  await cache.put(SHELL_KEY, response.clone());
  // Icons and the manifest are nice to have offline, never a reason to keep the old shell
  await Promise.all(
    [...STATIC_FILES].map((p) =>
      fetch(p, { cache: "no-cache" })
        .then((res) => (res.ok ? cache.put(p, res) : undefined))
        .catch(() => {})
    )
  );
  for (const req of await cache.keys()) {
    const p = new URL(req.url).pathname;
    if (p.startsWith("/assets/") && !wanted.has(p)) await cache.delete(req);
  }
}

async function refreshShell() {
  const res = await fetch(SHELL_KEY, { cache: "no-cache" });
  if (res.ok && (res.headers.get("content-type") || "").includes("text/html")) await storeShell(res);
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Best effort: the first visit already has the shell on screen, this makes the next offline open work too
  event.waitUntil(refreshShell().catch(() => {}));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("bridge-shell-") && name !== SHELL_CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })()
  );
});

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

async function navigate(event) {
  // ignoreVary: the stored answer may carry Vary: Accept-Encoding, which a bare key request would not match
  const cached = await caches.match(SHELL_KEY, { ignoreVary: true });
  const network = fetch(event.request);
  try {
    const res = await withTimeout(network, cached ? NAV_TIMEOUT_MS : COLD_NAV_TIMEOUT_MS);
    if (res.ok && (res.headers.get("content-type") || "").includes("text/html")) {
      event.waitUntil(storeShell(res.clone()).catch(() => {}));
    }
    return res;
  } catch {
    // A late answer must still not surface as an unhandled rejection
    network.catch(() => {});
    if (cached) return cached;
    return new Response(
      "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Bridge</title>" +
        "<body style='font:16px -apple-system,sans-serif;padding:48px 24px;color:#3d3929;background:#faf9f5'>" +
        "<p>Mac에 연결할 수 없습니다. 잠자기 중이거나 Tailscale이 꺼져 있을 수 있습니다.</p>" +
        "<p>Cannot reach your Mac. It may be asleep, or Tailscale may be off.</p></body>",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
  if (hit) return hit;
  const res = await withTimeout(fetch(request), FILE_TIMEOUT_MS);
  if (res.ok) await cache.put(new URL(request.url).pathname, res.clone());
  return res;
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(SHELL_CACHE);
  const path = new URL(event.request.url).pathname;
  const hit = await cache.match(path, { ignoreVary: true });
  const update = withTimeout(fetch(event.request), FILE_TIMEOUT_MS).then(async (res) => {
    if (res.ok) await cache.put(path, res.clone());
    return res;
  });
  if (hit) {
    event.waitUntil(update.catch(() => {}));
    return hit;
  }
  return update;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    event.respondWith(navigate(event));
  } else if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(req));
  } else if (STATIC_FILES.has(url.pathname)) {
    event.respondWith(staleWhileRevalidate(event));
  }
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Bridge", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Bridge";
  // iOS revokes push permission when a push does not show a notification, so always show one.
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.tag || undefined,
      icon: "/apple-touch-icon.png",
      badge: "/apple-touch-icon.png",
      data: { url: data.url || "/", threadId: data.threadId || null },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of all) {
        if ("focus" in client) {
          client.postMessage({ type: "bridge:open-thread", threadId: event.notification.data?.threadId || null });
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })()
  );
});
