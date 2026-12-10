// Kept independent of the Worker global so offline failure cases can be tested.
export function createCacheRuntime({ version, prefix, resources, scope,
  cacheStorage, fetcher }) {
  // CacheStorage is shared by every app on an origin, including Pages projects.
  const scopedPrefix = `${prefix}${encodeURIComponent(new URL(scope).pathname)}-`;
  const name = `${scopedPrefix}${version}`;
  const urls = resources.map(path => new URL(path, scope).href);
  const marker = new URL('./__offline_complete__', scope).href;

  async function complete() {
    if (!await cacheStorage.has(name)) return false;
    const cache = await cacheStorage.open(name);
    const entry = await cache.match(marker);
    if (!entry) return false;
    try {
      const data = await entry.json();
      if (data.version !== version || data.count !== urls.length) return false;
      return (await Promise.all(urls.map(url => cache.match(url)))).every(Boolean);
    } catch { return false; }
  }

  async function install() {
    if (await complete()) return;
    // Never delete a previous version if this candidate cannot install.
    await cacheStorage.delete(name);
    try {
      const responses = await Promise.all(urls.map(async url => {
        const response = await fetcher(new Request(url, { cache: 'reload', credentials: 'same-origin' }));
        if (!response.ok || response.type === 'opaque' ||
            (response.url && new URL(response.url).origin !== new URL(scope).origin)) {
          throw new Error('Required offline resource failed');
        }
        return response;
      }));
      const cache = await cacheStorage.open(name);
      await Promise.all(urls.map((url, i) => cache.put(url, responses[i])));
      await cache.put(marker, new Response(JSON.stringify({ version, count: urls.length }), {
        headers: { 'Content-Type': 'application/json' },
      }));
      if (!await complete()) throw new Error('Incomplete offline cache');
    } catch (error) {
      await cacheStorage.delete(name);
      throw error;
    }
  }

  async function activate() {
    if (!await complete()) throw new Error('Cannot activate an incomplete version');
    const names = await cacheStorage.keys();
    await Promise.all(names.filter(key => key.startsWith(scopedPrefix) && key !== name)
      .map(key => cacheStorage.delete(key)));
  }

  function handles(request) {
    const url = new URL(request.url);
    return request.method === 'GET' && url.origin === new URL(scope).origin &&
      (urls.includes(url.href) || (request.mode === 'navigate' && url.href.startsWith(scope)));
  }

  async function respond(request) {
    const cache = await cacheStorage.open(name);
    const cached = await cache.match(request.mode === 'navigate'
      ? new URL('./index.html', scope).href : request.url);
    return cached || fetcher(request);
  }

  return { install, activate, complete, handles, respond };
}
