// Service worker: lets the site open without internet (and be installed as an app).
// - Site files: always the newest from the network; the stored copy is used only when offline.
// - Libraries and fonts from CDNs: stored once (their addresses include the version).
// - Photos of saved articles: put in "ce-img" by app.js.
// Database requests are never stored here, so nobody's private data ends up in the cache.
const SHELL = "ce-shell-v1", IMAGES = "ce-img";
const FILES = ["./", "app.js", "styles.css", "theme.js", "config.js", "favicon.svg", "manifest.webmanifest", "icons/icon-192.png"];
const CDN = /^https:\/\/(cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

self.addEventListener("install", (e) => e.waitUntil((async () => {
  const c = await caches.open(SHELL);
  await c.addAll(FILES.map((f) => new Request(f, { cache: "no-cache" })));
  const html = await (await c.match("./")).text();
  const libs = [...html.matchAll(/(?:src|href)="(https:\/\/(?:cdn\.jsdelivr\.net|fonts\.googleapis\.com)\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
  await Promise.all(libs.map(async (u) => { const r = await fetch(u, { mode: "cors" }); if (r.ok) await c.put(u, r); }));
  self.skipWaiting();
})()));

self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("ce-shell-") && k !== SHELL) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url), root = new URL("./", self.location).href;
  if (req.method !== "GET") return;

  if (req.mode === "navigate") {
    e.respondWith((async () => {
      const home = url.href.split(/[?#]/)[0] === root;
      try {
        const r = await fetch(req);
        if (home && r.ok && !r.redirected) { const copy = r.clone(); e.waitUntil(caches.open(SHELL).then((c) => c.put("./", copy))); }
        return r;
      } catch (err) {
        if (!home) return Response.redirect(root + "#/saved", 302); // other pages aren't stored: open the app instead
        return (await caches.match("./")) || Promise.reject(err);
      }
    })());
    return;
  }

  if (url.origin === self.location.origin && !url.search && FILES.includes(url.href.slice(root.length))) {
    e.respondWith((async () => {
      try {
        const r = await fetch(req);
        if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(SHELL).then((c) => c.put(url.href, copy))); }
        return r;
      } catch (err) {
        return (await caches.match(url.href)) || Promise.reject(err);
      }
    })());
    return;
  }

  if (CDN.test(url.href)) {
    e.respondWith((async () => {
      const hit = await caches.match(url.href);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok && r.type === "cors") { const copy = r.clone(); e.waitUntil(caches.open(SHELL).then((c) => c.put(url.href, copy))); }
      return r;
    })());
    return;
  }

  if (req.destination === "image" && url.origin !== self.location.origin)
    e.respondWith(caches.open(IMAGES).then((c) => c.match(url.href)).then((hit) => hit || fetch(req)));
});
