// chalo store app bridge.
// Built into public/app/native.js (npm run bridge) and loaded by /app only inside the
// App Store / Play Store app. It gives the web app the phone's native features as
// window.ChaloNative:
//   signIn("google" | "apple")  native sign-in sheets (Google blocks its web sign-in inside apps)
//   push.state/enable/sync/unlink  native notifications (APNs on iPhone, FCM on Android)
//   share  native share sheet (also replaces navigator.share, so existing code just works)
// and wires up: app links, Android back button, splash screen, status bar, external links.
import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { PushNotifications } from "@capacitor/push-notifications";
import { Share } from "@capacitor/share";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { SplashScreen } from "@capacitor/splash-screen";
import { StatusBar, Style } from "@capacitor/status-bar";
import { SocialLogin } from "@capgo/capacitor-social-login";

const platform = Capacitor.getPlatform(); // "ios" | "android"
const SITE_HOSTS = ["getchalo.pk", "www.getchalo.pk"];
const TOKEN_KEY = "chalo_native_push_token";

function post(url, body) {
  return fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  }).then((r) => r.json().catch(() => ({})).then((d) => {
    if (!r.ok) { const e = new Error(d.error || "Kuch gadbad ho gayi"); e.status = r.status; throw e; }
    return d;
  }));
}
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
};
const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

// Open a getchalo.pk link inside the app (same page origin), anything else outside
function openPath(url) {
  try {
    const u = new URL(url, location.origin);
    if (SITE_HOSTS.includes(u.hostname) || u.origin === location.origin) {
      const path = u.pathname + u.search + u.hash;
      if (path !== location.pathname + location.search) location.href = path;
      return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

// ---------- sign in ----------
let socialReady = null;
function initSocial() {
  if (socialReady) return socialReady;
  socialReady = fetch("/api/app/config", { credentials: "same-origin" })
    .then((r) => r.json())
    .then((cfg) => {
      const opts = {};
      if (cfg.googleClientId) {
        opts.google = { webClientId: cfg.googleClientId, mode: "online" };
        if (platform === "ios" && cfg.googleIosClientId) {
          opts.google.iOSClientId = cfg.googleIosClientId;
          opts.google.iOSServerClientId = cfg.googleClientId;
        }
      }
      if (platform === "ios") opts.apple = { clientId: "pk.getchalo.app" };
      return SocialLogin.initialize(opts).then(() => cfg);
    })
    .catch((e) => { socialReady = null; throw e; });
  return socialReady;
}

function cancelled(e) {
  const m = String((e && (e.code || e.message)) || "").toLowerCase();
  return /cancel|1001|12501|user_cancel|dismiss/.test(m);
}

// Returns { provider, idToken, givenName, familyName } or throws (err.cancelled = true if the person closed the sheet)
async function signIn(provider) {
  await initSocial();
  try {
    if (provider === "apple") {
      const res = await SocialLogin.login({ provider: "apple", options: { scopes: ["email", "name"] } });
      const r = res.result || {};
      const p = r.profile || {};
      if (!r.idToken) throw new Error("Apple se token nahi mila");
      return { provider, idToken: r.idToken, givenName: p.givenName || "", familyName: p.familyName || "" };
    }
    const res = await SocialLogin.login({ provider: "google", options: {} });
    const r = res.result || {};
    if (!r.idToken) throw new Error("Google se token nahi mila");
    return { provider: "google", idToken: r.idToken };
  } catch (e) {
    if (cancelled(e)) { const c = new Error("cancelled"); c.cancelled = true; throw c; }
    throw e;
  }
}
async function signOut() {
  try { await initSocial(); await SocialLogin.logout({ provider: "google" }); } catch (e) { /* not signed in with Google */ }
}

// ---------- notifications ----------
let tokenWaiters = [];
function saveToken(token) {
  store.set(TOKEN_KEY, token);
  return post("/api/push/native", { platform, token }).catch(() => { /* not signed in / not inside yet */ });
}
function waitForToken(ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Notifications on nahi ho sake, dobara try karo")), ms);
    tokenWaiters.push((tok, err) => { clearTimeout(t); err ? reject(err) : resolve(tok); });
  });
}
async function pushPermission() {
  try { return (await PushNotifications.checkPermissions()).receive; } catch (e) { return "denied"; }
}
const push = {
  // "on" | "off" | "blocked"
  async state() {
    const p = await pushPermission();
    if (p === "granted") return store.get(TOKEN_KEY) ? "on" : "off";
    return p === "denied" ? "blocked" : "off";
  },
  async enable() {
    let p = await pushPermission();
    if (p !== "granted") p = (await PushNotifications.requestPermissions()).receive;
    if (p !== "granted") throw new Error(p === "denied" ? "Notifications band hain. Phone Settings → chalo → Notifications allow karo." : "Theek hai, baad mein 🙂");
    const got = waitForToken(20000);
    await PushNotifications.register();
    const token = await got;
    await post("/api/push/native", { platform, token });
    return true;
  },
  // Keep this phone linked to whoever is signed in (call after sign-in / on start)
  async sync() {
    if ((await pushPermission()) !== "granted") return;
    const tok = store.get(TOKEN_KEY);
    if (tok) post("/api/push/native", { platform, token: tok }).catch(() => {});
    PushNotifications.register().catch(() => {}); // fresh token comes through the "registration" event
  },
  async unlink() {
    const tok = store.get(TOKEN_KEY);
    if (tok) await post("/api/push/native/remove", { token: tok }).catch(() => {});
  },
};

function setupPush() {
  PushNotifications.addListener("registration", (t) => {
    const waiters = tokenWaiters; tokenWaiters = [];
    saveToken(t.value);
    waiters.forEach((w) => w(t.value));
  });
  PushNotifications.addListener("registrationError", (e) => {
    const waiters = tokenWaiters; tokenWaiters = [];
    waiters.forEach((w) => w(null, new Error((e && e.error) || "Notifications on nahi ho sake")));
  });
  // Tapped a notification → open that plan
  PushNotifications.addListener("pushNotificationActionPerformed", (a) => {
    const d = (a && a.notification && a.notification.data) || {};
    const url = typeof d.url === "string" && d.url.charAt(0) === "/" ? d.url : "/app/";
    openPath(url);
  });
  // Arrived while chalo is open: let the page refresh / show a toast
  PushNotifications.addListener("pushNotificationReceived", (n) => {
    emit("chalo:notification", { title: n.title || "", body: n.body || "", url: (n.data && n.data.url) || "" });
  });
  if (platform === "android") {
    PushNotifications.createChannel({
      id: "chalo", name: "Plans aur nudges", description: "Nudges, plan pakka alerts, reminders aur PlanChat",
      importance: 4, visibility: 1, lights: true, lightColor: "#7C3AED", vibration: true,
    }).catch(() => {});
  }
}

// ---------- share ----------
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
async function share(data) {
  data = data || {};
  const files = [];
  for (const f of data.files || []) {
    const name = (f.name || "chalo.png").replace(/[^\w.\-]/g, "_");
    const w = await Filesystem.writeFile({ path: "share-" + Date.now() + "-" + name, data: await blobToBase64(f), directory: Directory.Cache });
    files.push(w.uri);
  }
  const opts = { dialogTitle: data.title || "Share karo" };
  if (data.title) opts.title = data.title;
  if (data.text) opts.text = data.text;
  if (data.url) opts.url = data.url;
  if (files.length) opts.files = files;
  try {
    await Share.share(opts);
  } catch (e) {
    const err = new Error("Share cancel ho gaya"); err.name = "AbortError"; throw err;
  }
}

// ---------- start ----------
function setup() {
  document.documentElement.classList.add("native", "native-" + platform);
  setupPush();

  // getchalo.pk/app/... and /i/... links tapped in WhatsApp etc. open here
  App.addListener("appUrlOpen", (e) => { if (e && e.url) openPath(e.url); });
  App.addListener("resume", () => emit("chalo:resume"));

  // Android back button: close open sheets first, then go back, then leave the app
  App.addListener("backButton", ({ canGoBack }) => {
    const ev = new CustomEvent("chalo:back", { cancelable: true });
    if (!window.dispatchEvent(ev)) return; // the page handled it
    const atHome = /^\/app\/?$/.test(location.pathname);
    if (!atHome && canGoBack) history.back();
    else if (!atHome) location.href = "/app/";
    else App.minimizeApp().catch(() => App.exitApp());
  });

  // Links to other sites (WhatsApp, Instagram, maps…) open in their own app / the browser
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a || a.hasAttribute("download")) return;
    let u;
    try { u = new URL(a.getAttribute("href"), location.href); } catch (err) { return; }
    if (!/^https?:$/.test(u.protocol) || SITE_HOSTS.includes(u.hostname) || u.origin === location.origin) return;
    e.preventDefault();
    window.location.href = u.href; // the app hands non-chalo links to the phone
  }, true);

  // Existing share code (Pakka ticket image etc.) uses the native sheet
  try {
    Object.defineProperty(navigator, "share", { value: share, configurable: true, writable: true });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true, writable: true });
  } catch (e) { /* leave the browser's own */ }

  StatusBar.setStyle({ style: Style.Light }).catch(() => {});
  const hide = () => SplashScreen.hide({ fadeOutDuration: 200 }).catch(() => {});
  if (document.readyState === "complete") hide(); else window.addEventListener("load", hide);
}

window.ChaloNative = { platform, signIn, signOut, push, share, openPath };
setup();
