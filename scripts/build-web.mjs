import esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { CENTERS } from '../src/centers.js';
import { rootIndexHtml, rootServiceWorker } from './rootPage.mjs';

// This builds the hosted (GitHub Pages) version — a small set of files instead of the desktop
// build's single self-contained TableC.html, because a Service Worker (needed for offline/PWA
// use, since mobile browsers won't open a local file directly) has to be its own fetchable file,
// not something inlined into the page.
rmSync('site', { recursive: true, force: true });

// Public by design — an OAuth Client ID is not a secret (the client secret is, and this app
// doesn't use one: GIS's token flow doesn't need it).
const GOOGLE_CLIENT_ID = '841383586205-ohr1uhsrii1tg3oevtcacimc4sviekcr.apps.googleusercontent.com';

const css = readFileSync('src/styles.css', 'utf-8');

async function buildCenter(center) {
const result = await esbuild.build({
  entryPoints: ['src/webEntry.js'],
  bundle: true,
  format: 'iife',
  globalName: 'CFormApp',
  write: false,
  // Phones download this on first open and on every update; minified it's well under half the size.
  minify: true,
  target: ['chrome100', 'safari15'],
  define: {
    __CENTER_ID__: JSON.stringify(center.id),
    __CENTER_BADGE__: JSON.stringify(readFileSync(`assets/centers/${center.id}/word-badge.png`).toString('base64')),
  },
});

const js = result.outputFiles[0].text;
// Every rebuild gets a fresh cache name derived from the bundle's own content, so a redeploy
// reliably invalidates old clients' cached copy instead of a cache-first Service Worker serving
// a stale version forever.
const buildHash = createHash('sha256').update(js).digest('hex').slice(0, 12);
const cacheName = `c-form-site-${center.id}-${buildHash}`;

const script = `
${js}
// Created right away: the browser's install offer (beforeinstallprompt) can arrive before the page is ready.
const install = CFormApp.createInstall();
let syncControls;
document.addEventListener('DOMContentLoaded', () => {
  syncControls = CFormApp.wireSyncControls({
    clientId: '${GOOGLE_CLIENT_ID}',
    syncSlot: document.getElementById('sync-slot'),
    // Guest mode is the only mode with backup buttons (see renderSyncHeader) — they're created
    // fresh every time the header repaints as guest, so this has to (re-)wire them each time
    // rather than once at load like the offline build does.
    wireBackup: (exportButton, importInput, options) => CFormApp.wireBackupControls({ exportButton, importInput, ...options }),
    wireInstall: (button, mode) => install.wireButton(button, mode),
  });
  CFormApp.mountApp(document.getElementById('app'), {
    gate: syncControls.gate,
  });
});
if ('serviceWorker' in navigator) {
  // An open popup (e.g. the 安裝到主畫面 one, whose 立即安裝 / 用瀏覽器開啟 send the page to the
  // background) means she's mid-task even on the home screen.
  window.addEventListener('load', () => CFormApp.wireAutoUpdate({
    isSafe: () => CFormApp.isAtHome(document.getElementById('app'))
      && !document.querySelector('dialog[open]')
      && !CFormApp.hasUnsavedInput(document.body)
      && !(syncControls?.isBusy() ?? true),
    beforeReload: () => syncControls.prepareReload(),
  }));
}
`;
// Allow exactly this one inline script by hash instead of 'unsafe-inline', so markup that ever
// slips past escapeHtml can't run script of its own. accounts.google.com stays for Google sign-in.
const scriptHash = `sha256-${createHash('sha256').update(script).digest('base64')}`;

const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#2a78d6">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' '${scriptHash}' https://accounts.google.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://i.ytimg.com; connect-src 'self' https://www.googleapis.com https://oauth2.googleapis.com https://accounts.google.com; frame-src https://accounts.google.com https://www.youtube-nocookie.com; base-uri 'none'; form-action 'none';">
<link rel="manifest" href="manifest.json">
<link rel="icon" href="icons/icon-192.png">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-title" content="${center.shortName}">
<title>${center.title}</title>
<style>
${css}
</style>
</head>
<body>
<header class="app-header">
  <button type="button" class="app-header__brand" id="home-button"><img src="icons/icon-192.png" alt="" class="app-header__brand-icon">${center.title}</button>
  <div class="app-header__actions">
    <div class="sync-header" id="sync-slot"></div>
  </div>
</header>
<main id="app"></main>
<script>${script}</script>
</body>
</html>
`;

const manifest = {
  name: center.title,
  short_name: center.shortName,
  start_url: './index.html',
  scope: './',
  display: 'standalone',
  background_color: '#f4f4f1',
  theme_color: '#2a78d6',
  icons: [
    { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  ],
};

const serviceWorker = `const CACHE_NAME = '${cacheName}';
const ASSETS = ['./', './index.html', './manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', event => {
  // cache: 'reload' skips the HTTP cache (Pages sends max-age=600) so precache never stores a stale copy.
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' })))));
});

// A new version waits until the page says it's a safe moment (src/pwa/updatePrompt.js) instead of
// taking over mid-edit on its own.
self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

// Several centres share this origin's cache storage — clear only this centre's old versions.
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('c-form-site-${center.id}-') && key !== CACHE_NAME).map(key => caches.delete(key))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  // Only same-origin GETs are cacheable. The old handler tried to cache.put() every request,
  // which throws on a POST and on an opaque cross-origin response — and on failure fell back to
  // caches.match(), resolving with undefined and breaking every Drive API call while offline.
  // Anything else goes straight to the network so the sync layer sees real errors.
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(event.request)
      .then(response => {
        // An error page (a 404 mid-deploy) must not replace the good copy, nor be shown while one exists.
        if (!response.ok) return caches.match(event.request).then(cached => cached || response);
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
`;

const dir = `site/${center.id}`;
mkdirSync(`${dir}/icons`, { recursive: true });
writeFileSync(`${dir}/index.html`, html);
writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2));
writeFileSync(`${dir}/sw.js`, serviceWorker);
copyFileSync(`assets/centers/${center.id}/icon-192.png`, `${dir}/icons/icon-192.png`);
copyFileSync(`assets/centers/${center.id}/icon-512.png`, `${dir}/icons/icon-512.png`);
// Square on purpose: iPhone rounds its home-screen icon itself and would fill icon-192/512's
// transparent rounded corners with black.
copyFileSync(`assets/centers/${center.id}/apple-touch-icon.png`, `${dir}/icons/apple-touch-icon.png`);

console.log('Built site/%s/ (cache %s)', center.id, cacheName);
}

for (const center of CENTERS) await buildCenter(center);

// The old URL: 育英 lived at the site root before every centre got its own folder.
const rootHtml = rootIndexHtml('yuying');
const rootCache = `c-form-root-${createHash('sha256').update(rootHtml).digest('hex').slice(0, 12)}`;
writeFileSync('site/index.html', rootHtml);
writeFileSync('site/sw.js', rootServiceWorker(rootCache, 'yuying'));
console.log('Built site/ move notice (cache %s)', rootCache);
