// chalo? helper that lives on the phone: shows notifications even when chalo is closed.
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener("push", function (event) {
  var icon = "/app/icon-192.png", badge = "/app/badge-96.png";
  event.waitUntil(
    fetch("/api/notifications/latest", { credentials: "include", cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var list = (d && d.notifications) || [];
        if (!list.length) {
          return self.registration.showNotification("chalo?", { body: "Tumhare plan mein kuch naya hai 👀", icon: icon, badge: badge, tag: "chalo", data: { url: "/app/" } });
        }
        return Promise.all(list.map(function (n) {
          return self.registration.showNotification(n.title, { body: n.body, icon: icon, badge: badge, tag: "n" + n.id, data: { url: n.url || "/app/" } });
        }));
      })
      .catch(function () {
        return self.registration.showNotification("chalo?", { body: "Tumhare plan mein kuch naya hai 👀", icon: icon, badge: badge, tag: "chalo", data: { url: "/app/" } });
      })
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || "/app/";
  if (url.charAt(0) !== "/") url = "/app/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c.url.indexOf(self.location.origin + "/app") === 0 && "focus" in c) {
          return c.focus().then(function (w) { return w && w.navigate ? w.navigate(url) : null; });
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
