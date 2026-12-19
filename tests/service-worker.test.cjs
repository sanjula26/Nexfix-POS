const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const serviceWorkerSource = fs.readFileSync(path.join(process.cwd(), 'public/sw.js'), 'utf8');
const origin = 'https://example.test';
const basePath = '/Nexfix-POS-Public/';
const indexUrl = `${origin}${basePath}index.html`;

function basicResponse(body, status = 200) {
  const response = new Response(body, { status });
  Object.defineProperty(response, 'type', { value: 'basic' });
  return response;
}

function createWorker(fetchImpl = async () => basicResponse('network')) {
  const listeners = new Map();
  const cacheNames = new Set();
  const entries = new Map();
  let skipWaitingCalls = 0;
  let claimCalls = 0;

  const keyFor = (request) => typeof request === 'string' ? request : request.url;
  const caches = {
    async open(name) {
      cacheNames.add(name);
      return {
        async addAll(urls) {
          for (const url of urls) {
            const response = await fetchImpl(url);
            if (!response.ok) throw new Error(`Failed to precache ${url}`);
            entries.set(`${name}::${url}`, response.clone());
          }
        },
        async match(request) {
          const response = entries.get(`${name}::${keyFor(request)}`);
          return response ? response.clone() : undefined;
        },
        async put(request, response) {
          entries.set(`${name}::${keyFor(request)}`, response.clone());
        },
      };
    },
    async keys() {
      return [...cacheNames];
    },
    async delete(name) {
      cacheNames.delete(name);
      for (const key of entries.keys()) {
        if (key.startsWith(`${name}::`)) entries.delete(key);
      }
      return true;
    },
  };

  const self = {
    registration: { scope: `${origin}${basePath}` },
    location: { origin },
    clients: { claim: async () => { claimCalls += 1; } },
    skipWaiting: () => { skipWaitingCalls += 1; },
    addEventListener(type, handler) {
      const handlers = listeners.get(type) || [];
      handlers.push(handler);
      listeners.set(type, handlers);
    },
  };

  vm.runInNewContext(serviceWorkerSource, { self, caches, URL, Response, fetch: fetchImpl });
  return {
    listeners,
    caches,
    cacheNames,
    entries,
    get skipWaitingCalls() { return skipWaitingCalls; },
    get claimCalls() { return claimCalls; },
  };
}

function dispatch(worker, type, event) {
  const handler = worker.listeners.get(type)?.[0];
  assert.ok(handler, `expected ${type} listener`);
  handler(event);
}

test('only an explicit user update message activates the waiting worker', () => {
  const worker = createWorker();
  dispatch(worker, 'message', { data: { type: 'SKIP_WAITING' } });
  assert.equal(worker.skipWaitingCalls, 0);
  dispatch(worker, 'message', { data: { type: 'USER_ACCEPTED_UPDATE' } });
  assert.equal(worker.skipWaitingCalls, 1);
});

test('new worker precaches the app shell but waits for user approval', async () => {
  const worker = createWorker();
  let installPromise;
  dispatch(worker, 'install', { waitUntil(promise) { installPromise = promise; } });
  await installPromise;

  assert.ok(worker.cacheNames.has('nexfix-pos-v12-pwa'));
  assert.ok(worker.entries.has(`nexfix-pos-v12-pwa::${origin}${basePath}`));
  assert.ok(worker.entries.has(`nexfix-pos-v12-pwa::${indexUrl}`));
  assert.equal(worker.skipWaitingCalls, 0);
});

test('activation removes only older Nexfix caches and claims clients', async () => {
  const worker = createWorker();
  await worker.caches.open('nexfix-pos-v12-pwa');
  worker.cacheNames.add('nexfix-pos-v11-security');
  worker.cacheNames.add('another-app-cache');
  let activationPromise;
  dispatch(worker, 'activate', { waitUntil(promise) { activationPromise = promise; } });
  await activationPromise;

  assert.deepEqual([...worker.cacheNames].sort(), ['another-app-cache', 'nexfix-pos-v12-pwa']);
  assert.equal(worker.claimCalls, 1);
});

test('navigation bypasses stale HTTP cache and stores the fresh app shell', async () => {
  let fetchCacheMode;
  const worker = createWorker(async (_request, options) => {
    fetchCacheMode = options?.cache;
    return basicResponse('fresh html');
  });
  let responsePromise;
  dispatch(worker, 'fetch', {
    request: { method: 'GET', mode: 'navigate', url: `${origin}${basePath}` },
    respondWith(promise) { responsePromise = promise; },
  });
  const response = await responsePromise;

  assert.equal(await response.text(), 'fresh html');
  assert.equal(fetchCacheMode, 'no-cache');
  const cache = await worker.caches.open('nexfix-pos-v12-pwa');
  const cached = await cache.match(indexUrl);
  assert.equal(await cached.text(), 'fresh html');
});

test('navigation falls back to the cached app shell when offline', async () => {
  const worker = createWorker(async () => { throw new Error('offline'); });
  const cache = await worker.caches.open('nexfix-pos-v12-pwa');
  await cache.put(indexUrl, basicResponse('cached html'));
  let responsePromise;
  dispatch(worker, 'fetch', {
    request: { method: 'GET', mode: 'navigate', url: `${origin}${basePath}` },
    respondWith(promise) { responsePromise = promise; },
  });

  assert.equal(await (await responsePromise).text(), 'cached html');
});

test('content-hashed assets reuse their exact cached version', async () => {
  let networkCalls = 0;
  const worker = createWorker(async () => {
    networkCalls += 1;
    return basicResponse('new chunk');
  });
  const assetUrl = `${origin}${basePath}assets/app-AbCdEfGh.js`;
  const cache = await worker.caches.open('nexfix-pos-v12-pwa');
  await cache.put(assetUrl, basicResponse('matching cached chunk'));
  let responsePromise;
  dispatch(worker, 'fetch', {
    request: { method: 'GET', mode: 'cors', url: assetUrl },
    respondWith(promise) { responsePromise = promise; },
  });

  assert.equal(await (await responsePromise).text(), 'matching cached chunk');
  assert.equal(networkCalls, 0);
});

test('owner web and cross-origin API requests bypass the POS cache', () => {
  const worker = createWorker();
  for (const url of [
    `${origin}${basePath}owner/index.html`,
    'https://project.supabase.co/rest/v1/sales',
  ]) {
    let intercepted = false;
    dispatch(worker, 'fetch', {
      request: { method: 'GET', mode: 'cors', url },
      respondWith() { intercepted = true; },
    });
    assert.equal(intercepted, false);
  }
});
