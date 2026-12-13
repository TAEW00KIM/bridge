/* Bridge service worker: only shows Web Push notifications. No fetch handler, so nothing is cached. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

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
