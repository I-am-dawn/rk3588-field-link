import { VERSION, CACHE_PREFIX, RESOURCES } from './cache-config.js';
import { createCacheRuntime } from './cache-runtime.js';

const runtime = createCacheRuntime({ version: VERSION, prefix: CACHE_PREFIX,
  resources: RESOURCES, scope: self.registration.scope,
  cacheStorage: caches, fetcher: request => fetch(request) });

self.addEventListener('install', event => {
  event.waitUntil(runtime.install());
  // Updates wait until existing pages close. No automatic skipWaiting/reload.
});
self.addEventListener('activate', event => {
  event.waitUntil(runtime.activate().then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  if (runtime.handles(event.request)) event.respondWith(runtime.respond(event.request));
});
self.addEventListener('message', event => {
  if (event.data?.type !== 'OFFLINE_STATUS' || !event.ports[0]) return;
  event.waitUntil(runtime.complete().then(complete => event.ports[0].postMessage({
    version: VERSION, complete, resources: RESOURCES.length,
  })));
});
