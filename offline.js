import { VERSION, RESOURCES } from './cache-config.js';

let pending;
const limit = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Offline preparation timed out')), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); },
    error => { clearTimeout(timer); reject(error); });
});

export function checkController(controller) {
  return limit(new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const cleanup = () => { channel.port1.close(); channel.port2.close(); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('No cache handshake')); }, 3500);
    channel.port1.onmessage = event => {
      clearTimeout(timer);
      cleanup();
      resolve(event.data?.version === VERSION && event.data.complete === true &&
        event.data.resources === RESOURCES.length);
    };
    controller.postMessage({ type: 'OFFLINE_STATUS' }, [channel.port2]);
  }), 4000);
}

export function prepareOffline(onStatus) {
  if (pending) return pending;
  pending = prepare(onStatus).finally(() => { pending = null; });
  return pending;
}

async function prepare(onStatus) {
  if (!isSecureContext || !('serviceWorker' in navigator)) {
    onStatus({ title: '离线包尚未就绪',
      description: '请从可信 HTTPS 地址打开后准备离线资源。' });
    return;
  }
  onStatus({ title: '正在保存离线网页', description: '自动完成，稍候即可保存到手机。' });
  try {
    let verifiedReady = false;
    const registration = await limit(navigator.serviceWorker.register('./sw.js', {
      type: 'module', scope: './', updateViaCache: 'none',
    }), 12000);
    const check = async () => {
      const controller = navigator.serviceWorker.controller;
      const ready = controller && await checkController(controller);
      if (!ready || controller !== navigator.serviceWorker.controller) throw new Error('Not controlled by this complete version');
      verifiedReady = true;
      onStatus({ ready: true, title: '离线包已就绪',
        description: '点“保存到手机”，以后从桌面离线打开。' });
    };
    const update = () => {
      if (registration.waiting) onStatus({
        ready: verifiedReady,
        title: '新版本已准备好', description: '关闭所有此网页，再打开即可更新。',
      });
    };
    if (!registration.__fieldLinkWatched) {
      registration.__fieldLinkWatched = true;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        void check().catch(() => onStatus({ title: '离线包尚未就绪',
          description: '请保持网络连接后重试。', retry: true }));
      });
      registration.addEventListener('updatefound', () => {
        registration.installing?.addEventListener('statechange', update);
      });
    }
    await limit(navigator.serviceWorker.ready, 15000);
    if (!navigator.serviceWorker.controller) {
      await limit(new Promise(resolve => navigator.serviceWorker.addEventListener(
        'controllerchange', resolve, { once: true })), 5000);
    }
    await check();
    update();
  } catch {
    // An already active worker can remain fully useful when update checks fail offline.
    try {
      const controller = navigator.serviceWorker.controller;
      if (controller && await checkController(controller) && controller === navigator.serviceWorker.controller) {
        onStatus({ ready: true, title: '离线包已就绪', description: '当前版本可离线打开。' });
        return;
      }
    } catch { /* No verified complete cache. */ }
    onStatus({ title: '离线包尚未就绪',
      description: '请保持网络连接后重试，或重新打开网页。', retry: true });
  }
}
