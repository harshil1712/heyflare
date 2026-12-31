/* heyflare service worker — installable PWA + Web Push (desktop, Android, iOS Home Screen). */

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

async function setBadge(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  try {
    if (n > 0 && self.navigator?.setAppBadge) await self.navigator.setAppBadge(n);
    else if (n <= 0 && self.navigator?.clearAppBadge) await self.navigator.clearAppBadge();
  } catch {
    /* Badging API unavailable or permission missing */
  }
}

/** Relay a mail push to every open tab so a focused page refetches instantly. */
async function broadcastNewMail(badge) {
  try {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) w.postMessage({ type: "heyflare:new-mail", badge });
  } catch {
    /* no open windows to message */
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      // The worker sends exactly one flat shape: { title, body, badge, url }.
      let title = "New mail";
      let body = "New mail arrived";
      let url = "/";
      let badge = 0;
      try {
        const raw = event.data?.json();
        title = raw.title;
        body = raw.body;
        badge = raw.badge;
        url = raw.url;
      } catch {
        /* keep defaults */
      }
      const data = { url };
      await setBadge(badge);
      await broadcastNewMail(badge);
      await self.registration.showNotification(title, {
        body,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data,
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    (async () => {
      // Opening the app — leave the badge; the page will sync the real unread count.
      // Signal every open tab too: the focused one refetches, the rest get the hint.
      await broadcastNewMail(event.notification.data?.badge);
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of clients) {
        if ("focus" in c) {
          c.navigate?.(url);
          return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })()
  );
});
