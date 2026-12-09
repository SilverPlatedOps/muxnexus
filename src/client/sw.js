// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

// The service worker: it only shows the notifications the server pushes and opens the tab one names when tapped.
// It caches nothing: the page is always the server's current one.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let m = {};
  try {
    m = e.data ? e.data.json() : {};
  } catch {
    m = { title: "muxnexus", body: e.data ? e.data.text() : "" };
  }
  e.waitUntil(self.registration.showNotification(m.title || "muxnexus", {
    body: m.body || "",
    // One per tab: a newer note for it replaces the one still showing (and buzzes again, which needs a tag).
    tag: m.tag || "muxnexus",
    renotify: true,
    icon: "/icon-180.png",
    badge: "/icon-180.png",
    data: { url: m.url || "/" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin).href;
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of open) {
      if (new URL(c.url).origin !== self.location.origin) continue;
      // The page open already loads the tab named: reloaded to it, as a tab picked from the sidebar on another view is.
      try {
        await c.focus();
        if ("navigate" in c) return void (await c.navigate(url));
      } catch { /* not ours to steer: open a page instead */ }
      c.postMessage({ open: url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
