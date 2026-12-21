// DR.Education Offline App Shell + Background Sync + FCM High-Priority Closed-App Push Service Worker
const CACHE_NAME = 'dr-edu-shell-v4';
const CORE_SHELL = ['./', './index.html'];
const ALLOWED_CDN_HOSTS = [
  'cdn.tailwindcss.com',
  'cdnjs.cloudflare.com',
  'unpkg.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'www.gstatic.com'
];
const BG_SYNC_DB = 'dr_edu_bg_sync_db';
const BG_SYNC_STORE = 'pending_writes';
const BG_SYNC_TAG = 'dr-edu-offline-sync';
const NOTIF_POLL_TAG = 'dr-edu-notif-poll';
const NOTIF_STATE_DB = 'dr_edu_notif_state_db';
const NOTIF_STATE_STORE = 'kv';
const FIREBASE_BROADCAST_URL = 'https://r-education-b05e0-default-rtdb.firebaseio.com/r_edu_broadcast/latest.json';

function openBgSyncDb() {
  return new Promise(function (resolve, reject) {
    try {
      const req = indexedDB.open(BG_SYNC_DB, 1);
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(BG_SYNC_STORE)) {
          db.createObjectStore(BG_SYNC_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    } catch (e) {
      reject(e);
    }
  });
}

function openNotifStateDb() {
  return new Promise(function (resolve, reject) {
    try {
      const req = indexedDB.open(NOTIF_STATE_DB, 1);
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(NOTIF_STATE_STORE)) {
          db.createObjectStore(NOTIF_STATE_STORE, { keyPath: 'k' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    } catch (e) {
      reject(e);
    }
  });
}

function getNotifKv(key, fallback) {
  return openNotifStateDb().then(function (db) {
    return new Promise(function (resolve) {
      const tx = db.transaction(NOTIF_STATE_STORE, 'readonly');
      const req = tx.objectStore(NOTIF_STATE_STORE).get(key);
      req.onsuccess = function () { resolve(req.result ? req.result.v : fallback); };
      req.onerror = function () { resolve(fallback); };
    });
  }).catch(function () { return fallback; });
}

function setNotifKv(key, val) {
  return openNotifStateDb().then(function (db) {
    return new Promise(function (resolve) {
      const tx = db.transaction(NOTIF_STATE_STORE, 'readwrite');
      tx.objectStore(NOTIF_STATE_STORE).put({ k: key, v: val });
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { resolve(false); };
    });
  }).catch(function () { return false; });
}

function getAllBgWrites() {
  return openBgSyncDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(BG_SYNC_STORE, 'readonly');
      const req = tx.objectStore(BG_SYNC_STORE).getAll();
      req.onsuccess = function () { resolve(Array.isArray(req.result) ? req.result : []); };
      req.onerror = function () { reject(req.error); };
    });
  }).catch(function () { return []; });
}

function deleteBgWrite(id) {
  return openBgSyncDb().then(function (db) {
    return new Promise(function (resolve) {
      const tx = db.transaction(BG_SYNC_STORE, 'readwrite');
      tx.objectStore(BG_SYNC_STORE).delete(id);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { resolve(false); };
    });
  }).catch(function () { return false; });
}

async function flushBgSyncWrites() {
  const items = await getAllBgWrites();
  if (!items.length) return 0;
  let failed = 0;
  let synced = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || !it.url) {
      if (it && it.id) await deleteBgWrite(it.id);
      continue;
    }
    try {
      const r = await fetch(it.url, {
        method: it.method || 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(it.body)
      });
      if (r && r.ok) {
        await deleteBgWrite(it.id);
        synced++;
      } else {
        failed++;
      }
    } catch (e) {
      failed++;
    }
  }
  if (failed > 0) {
    throw new Error('Pending offline writes remain: ' + failed);
  }
  return synced;
}

async function showSwNotification(title, body, tag, targetUrl) {
  try {
    if (!self.registration || typeof self.registration.showNotification !== 'function') return false;
    await self.registration.showNotification(String(title || 'DR.Education'), {
      body: String(body || ''),
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: String(tag || ('dr-edu-' + Date.now())),
      renotify: true,
      vibrate: [200, 90, 200],
      data: { url: String(targetUrl || './') }
    });
    return true;
  } catch (e) {
    return false;
  }
}

async function checkBackgroundNotifications() {
  try {
    const resp = await fetch(FIREBASE_BROADCAST_URL + '?t=' + Date.now(), { cache: 'no-store' });
    if (!resp || !resp.ok) return;
    const bc = await resp.json();
    if (!bc || !bc.body) return;
    const bcTs = Number(bc.ts || bc.createdAt || 0);
    const bcId = String(bc.id || bcTs || '');
    if (!bcTs || (Date.now() - bcTs) > 24 * 60 * 60 * 1000) return;

    const lastSeenTs = Number(await getNotifKv('last_bc_ts', 0)) || 0;
    const lastSeenId = String(await getNotifKv('last_bc_id', '') || '');

    if (lastSeenTs === 0) {
      await setNotifKv('last_bc_ts', bcTs);
      await setNotifKv('last_bc_id', bcId);
      return;
    }

    if (bcTs > lastSeenTs && bcId !== lastSeenId) {
      await setNotifKv('last_bc_ts', bcTs);
      await setNotifKv('last_bc_id', bcId);
      await showSwNotification(
        bc.title || 'DR.Education Alert',
        bc.body,
        'dr-edu-bc-' + bcId,
        './'
      );
    }
  } catch (e) {}
}

self.addEventListener('install', function (event) {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(
        CORE_SHELL.map(function (url) {
          return cache.add(url).catch(function () {});
        })
      );
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (k) {
          if (k !== CACHE_NAME && k.indexOf('dr-edu-shell-') === 0) {
            return caches.delete(k);
          }
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('sync', function (event) {
  if (event && event.tag === BG_SYNC_TAG) {
    event.waitUntil(flushBgSyncWrites());
  }
});

self.addEventListener('periodicsync', function (event) {
  if (event && event.tag === NOTIF_POLL_TAG) {
    event.waitUntil(checkBackgroundNotifications());
  }
});

// FCM HTTP v1 & Web Push Closed-App Notification Handler (Works even when browser/app is closed)
self.addEventListener('push', function (event) {
  let title = 'DR.Education';
  let body = 'New study alert available on DR.Education!';
  let tag = 'dr-edu-push-' + Date.now();
  let bcId = '';
  let bcTs = 0;
  let targetUrl = './';
  try {
    if (event && event.data) {
      const txt = event.data.text();
      try {
        const obj = JSON.parse(txt);
        const notifObj = (obj && typeof obj.notification === 'object' && obj.notification) ? obj.notification : null;
        const dataObj = (obj && typeof obj.data === 'object' && obj.data) ? obj.data : null;
        if (notifObj && notifObj.title) title = notifObj.title;
        else if (dataObj && dataObj.title) title = dataObj.title;
        else if (obj && obj.title) title = obj.title;

        if (notifObj && notifObj.body) body = notifObj.body;
        else if (dataObj && (dataObj.body || dataObj.message)) body = dataObj.body || dataObj.message;
        else if (obj && (obj.body || obj.message)) body = obj.body || obj.message;

        if (dataObj && dataObj.tag) tag = dataObj.tag;
        else if (notifObj && notifObj.tag) tag = notifObj.tag;
        else if (obj && obj.tag) tag = obj.tag;

        if (dataObj && dataObj.bcId) bcId = String(dataObj.bcId);
        if (dataObj && dataObj.bcTs) bcTs = Number(dataObj.bcTs) || 0;
        if (dataObj && dataObj.url) targetUrl = String(dataObj.url);
      } catch (eJson) {
        if (txt) body = txt;
      }
    }
  } catch (e) {}

  event.waitUntil((async function () {
    try {
      if (bcId) {
        const lastSeenId = String(await getNotifKv('last_bc_id', '') || '');
        if (lastSeenId === bcId) return;
        await setNotifKv('last_bc_id', bcId);
        if (bcTs > 0) await setNotifKv('last_bc_ts', bcTs);
      }
    } catch (e) {}
    await showSwNotification(title, body, tag, targetUrl);
  })());
});

self.addEventListener('notificationclick', function (event) {
  if (event && event.notification) event.notification.close();
  const targetUrl = (event && event.notification && event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
      for (let i = 0; i < clientList.length; i++) {
        const client = clientList[i];
        if (client && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});

self.addEventListener('message', function (event) {
  const data = event && event.data ? event.data : null;
  if (!data) return;
  if (data.type === 'FLUSH_BG_SYNC') {
    event.waitUntil(flushBgSyncWrites().catch(function () {}));
  } else if (data.type === 'SHOW_NOTIFICATION') {
    event.waitUntil(showSwNotification(data.title, data.body, data.tag, data.url));
  } else if (data.type === 'CHECK_NOTIFS_NOW') {
    event.waitUntil(checkBackgroundNotifications());
  } else if (data.type === 'SEED_NOTIF_TS') {
    const ts = Number(data.ts || Date.now());
    event.waitUntil(
      getNotifKv('last_bc_ts', 0).then(function (prev) {
        if (!prev || ts > prev) {
          return setNotifKv('last_bc_ts', ts);
        }
      })
    );
  }
});

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedCdn = ALLOWED_CDN_HOSTS.indexOf(url.hostname) !== -1;

  // Never intercept Firebase RTDB, Cloudflare AI Worker, or other live APIs
  if (!isSameOrigin && !isAllowedCdn) return;

  if (isSameOrigin) {
    // Network-First for HTML / navigation / same-origin files so online users always get latest updates
    event.respondWith(
      fetch(req).then(function (networkResp) {
        if (networkResp && networkResp.ok) {
          const copy = networkResp.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(req, copy).catch(function () {});
          });
        }
        return networkResp;
      }).catch(function () {
        return caches.match(req).then(function (cached) {
          if (cached) return cached;
          if (req.mode === 'navigate' || (req.headers.get('accept') || '').indexOf('text/html') !== -1) {
            return caches.match('./index.html').then(function (idx) {
              return idx || caches.match('./');
            });
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        });
      })
    );
    return;
  }

  // Allowed CDN scripts/fonts/CSS: Network-First with Cache Fallback (keeps offline UI + PDF viewer working)
  event.respondWith(
    fetch(req).then(function (networkResp) {
      if (networkResp && (networkResp.ok || networkResp.type === 'opaque')) {
        const copy = networkResp.clone();
        caches.open(CACHE_NAME).then(function (cache) {
          cache.put(req, copy).catch(function () {});
        });
      }
      return networkResp;
    }).catch(function () {
      return caches.match(req);
    })
  );
});
