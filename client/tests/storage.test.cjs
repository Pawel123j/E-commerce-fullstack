// Real React providers and Axios interceptor, with controlled browser storage and
// a synthetic HTTP adapter. This is a component regression suite, not browser E2E.
const assert = require('node:assert/strict');
const { beforeEach, afterEach, test } = require('node:test');
const { createRequire } = require('node:module');
const path = require('node:path');
const { JSDOM } = require('jsdom');
// react-dom checks for a DOM once, when it is first loaded. Without one it
// treats the 'input' event as unsupported, so typed values never reached
// component state. Each test still gets its own fresh JSDOM in beforeEach.
{
  const bootstrap = new JSDOM('<!doctype html><html><body></body></html>');
  for (const key of ['window', 'document', 'navigator']) {
    Object.defineProperty(globalThis, key, { value: bootstrap.window[key], configurable: true });
  }
}
const React = require('react');
const { createRoot } = require('react-dom/client');
const { MemoryRouter } = require('react-router-dom');
const viteRequire = createRequire(require.resolve('vite/package.json'));
const { buildSync } = viteRequire('esbuild');
const clientRoot = path.resolve(__dirname, '..');
const result = buildSync({
  stdin: {
    contents: `export { CartProvider, useCart } from './src/state/CartContext';
      export { AuthProvider, useAuth } from './src/state/AuthContext';
      export { api, setApiToken } from './src/lib/api';
      export { default as App } from './src/App';
      export { checkoutIdempotencyKey } from './src/lib/checkoutAttempt';`,
    resolveDir: clientRoot,
    loader: 'tsx',
  },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  jsx: 'automatic', define: { 'import.meta.env.VITE_API_URL': JSON.stringify('http://shopflow.test/api') },
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(
  createRequire(path.join(clientRoot, 'package.json')), compiled, compiled.exports,
);
const { CartProvider, useCart, AuthProvider, useAuth, api, setApiToken, App } = compiled.exports;

const product = {
  id: 1, name: 'Example', slug: 'example', description: 'Product for tests', price: 12.5,
  imageUrl: '/example.png', featured: false, stock: 10, categoryId: 1,
  category: { id: 1, name: 'Examples', slug: 'examples' },
};
const item = { product, quantity: 2 };
const oldToken = 'oldHeader.oldPayload.oldSignature';
const newToken = 'newHeader.newPayload.newSignature';
const user = { id: 1, name: 'Test User', email: 'user@example.test', role: 'USER' };
let dom, storage, roots, cart, auth, requests;

function createStorage(values = {}) {
  return {
    values: new Map(Object.entries(values)), reads: [], writes: [], removes: [],
    readError: false, writeError: false, removeError: false,
    getItem(key) {
      this.reads.push(key);
      if (this.readError) throw new DOMException('Access denied', 'SecurityError');
      return this.values.get(key) ?? null;
    },
    setItem(key, value) {
      this.writes.push([key, value]);
      if (this.writeError) throw new DOMException('No storage space', 'QuotaExceededError');
      this.values.set(key, String(value));
    },
    removeItem(key) {
      this.removes.push(key);
      if (this.removeError) throw new DOMException('Access denied', 'SecurityError');
      this.values.delete(key);
    },
  };
}

function response(config, data) {
  return { config, data, status: 200, statusText: 'OK', headers: {} };
}

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://shopflow.test/' });
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node']) {
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
  }
  storage = createStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  Object.defineProperty(dom.window, 'localStorage', { value: storage, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  roots = [];
  requests = [];
  setApiToken(null);
  api.defaults.adapter = async (config) => {
    requests.push(config);
    return response(config, config.url === '/auth/me' ? { user } : { token: newToken, user });
  };
});

afterEach(async () => {
  await React.act(async () => { for (const root of roots) root.unmount(); });
  dom.window.close();
  setApiToken(null);
});

async function mount({ showApp = false, withAuth = true, path = '/cart' } = {}) {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  roots.push(root);
  function Probe() {
    cart = useCart();
    if (withAuth) auth = useAuth();
    return showApp ? React.createElement(App) : null;
  }
  let tree = React.createElement(CartProvider, null, React.createElement(Probe));
  if (withAuth) tree = React.createElement(AuthProvider, null, tree);
  tree = React.createElement(MemoryRouter, { initialEntries: [path] }, tree);
  await React.act(async () => {
    root.render(React.createElement(React.StrictMode, null, tree));
  });
  return root;
}

for (const [label, raw] of [
  ['null', 'null'], ['object', '{}'], ['text', '"text"'], ['broken JSON', '{invalid'], ['empty JSON', ''],
  ['missing product', '[{"quantity":1}]'],
  ['string price', JSON.stringify([{ ...item, product: { ...product, price: '12.5' } }])],
  ['negative price', JSON.stringify([{ ...item, product: { ...product, price: -1 } }])],
  ['nonfinite price', JSON.stringify([{ ...item, product: { ...product, price: Infinity } }])],
  ['missing category', JSON.stringify([{ ...item, product: { ...product, category: null } }])],
  ['zero quantity', JSON.stringify([{ ...item, quantity: 0 }])],
  ['fractional quantity', JSON.stringify([{ ...item, quantity: 1.5 }])],
  ['excess quantity', JSON.stringify([{ ...item, quantity: 11 }])],
  ['duplicate product', JSON.stringify([item, item])],
  ['unsafe total', JSON.stringify([{ product: { ...product, price: 1e13, stock: 1000 }, quantity: 1000 }])],
]) {
  test(`cart preserves ${label} instead of crashing or replacing saved data`, async () => {
    storage.values.set('shopflow_cart', raw);
    await mount({ withAuth: false });
    assert.deepEqual(cart.items, []);
    assert.equal(cart.count, 0);
    assert.equal(cart.subtotal, 0);
    assert.match(cart.persistenceWarning, /original saved data has been left unchanged/);
    await React.act(() => cart.addItem(product));
    assert.equal(cart.count, 1);
    assert.equal(storage.values.get('shopflow_cart'), raw);
    assert.deepEqual(storage.writes, []);
  });
}

test('valid saved cart survives StrictMode mount, edits, reload and checkout clear', async () => {
  const raw = JSON.stringify([item]);
  storage.values.set('shopflow_cart', raw);
  const root = await mount({ withAuth: false });
  assert.equal(cart.count, 2);
  assert.equal(cart.subtotal, 25);
  assert.equal(cart.persistenceWarning, null);
  assert.deepEqual(storage.writes, [], 'mount must not write an empty initial cart');
  await React.act(() => cart.addItem(product, 3));
  assert.equal(cart.count, 5);
  assert.equal(JSON.parse(storage.values.get('shopflow_cart')).items[0].quantity, 5);
  await React.act(() => root.unmount());
  roots.splice(roots.indexOf(root), 1);
  await mount({ withAuth: false });
  assert.equal(cart.count, 5);
  await React.act(() => cart.clear());
  assert.equal(cart.count, 0);
  assert.deepEqual(JSON.parse(storage.values.get('shopflow_cart')), { version: 1, items: [] });
});

test('denied storage read keeps cart usable in memory without trying to overwrite unknown data', async () => {
  storage.values.set('shopflow_cart', JSON.stringify([item]));
  storage.readError = true;
  await mount({ withAuth: false });
  assert.match(cart.persistenceWarning, /storage is unavailable/);
  await React.act(() => cart.addItem(product, 2));
  assert.equal(cart.count, 2);
  assert.deepEqual(storage.writes, []);
});

test('quota failure retains previous saved cart and warns on the actual app', async () => {
  const raw = JSON.stringify([item]);
  storage.values.set('shopflow_cart', raw);
  await mount({ showApp: true });
  storage.writeError = true;
  await React.act(() => cart.addItem(product));
  assert.equal(cart.count, 3);
  assert.equal(storage.values.get('shopflow_cart'), raw);
  assert.match(document.querySelector('[role="status"]').textContent, /could not be saved/);
  await React.act(() => cart.clear());
  assert.deepEqual(cart.items, []);
  assert.equal(storage.writes.length, 1, 'do not repeatedly attempt automatic writes after failure');
  assert.equal(storage.values.get('shopflow_cart'), raw);
});

test('cart rejects invalid mutations and clamps safe integer quantities to stock', async () => {
  await mount({ withAuth: false });
  for (const quantity of [NaN, Infinity, -1, 0, 1.5]) {
    await React.act(() => cart.addItem(product, quantity));
  }
  await React.act(() => cart.addItem({ ...product, price: NaN }));
  await React.act(() => cart.addItem({ ...product, stock: 0 }));
  assert.equal(cart.count, 0);
  await React.act(() => cart.addItem(product, 99));
  assert.equal(cart.count, 10);
  for (const quantity of [NaN, Infinity, -1, 0, 1.5]) {
    await React.act(() => cart.updateQuantity(product.id, quantity));
  }
  assert.equal(cart.count, 10);
  await React.act(() => cart.updateQuantity(product.id, 3));
  assert.equal(cart.subtotal, 37.5);
  await React.act(() => cart.removeItem(product.id));
  assert.equal(cart.count, 0);
});

test('invalid saved token never authenticates or becomes an Authorization header', async () => {
  storage.values.set('shopflow_token', 'not-a-token');
  await mount();
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.equal(requests.length, 0);
  await api.get('/products');
  assert.equal(requests.at(-1).headers.Authorization, undefined);
});

test('denied storage does not block in-memory sign-in or subsequent authenticated API calls', async () => {
  storage.readError = true;
  storage.writeError = true;
  storage.removeError = true;
  await mount({ showApp: true });
  await React.act(() => auth.login('user@example.test', 'test-password'));
  assert.deepEqual(auth.user, user);
  assert.equal(auth.token, newToken);
  assert.match(document.querySelector('[role="status"]').textContent, /Signed in for this tab only/);
  await api.get('/orders/my');
  assert.equal(requests.at(-1).headers.Authorization, `Bearer ${newToken}`);
});

test('failed persistent logout never reuses the old saved token and warns about reload', async () => {
  storage.values.set('shopflow_token', oldToken);
  await mount({ showApp: true });
  assert.deepEqual(auth.user, user);
  storage.removeError = true;
  await React.act(() => auth.logout());
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.equal(storage.values.get('shopflow_token'), oldToken);
  assert.match(document.querySelector('[role="status"]').textContent, /may return after reload/);
  await api.get('/orders/my');
  assert.equal(requests.at(-1).headers.Authorization, undefined);
});

test('failed saving a new sign-in clears a previous saved token when removal is allowed', async () => {
  storage.values.set('shopflow_token', oldToken);
  await mount();
  storage.writeError = true;
  await React.act(() => auth.login('user@example.test', 'test-password'));
  assert.equal(auth.token, newToken);
  assert.equal(storage.values.has('shopflow_token'), false);
  assert.match(auth.persistenceWarning, /will be lost on reload/);
});

test('invalid API identity never creates a session or persists a token', async () => {
  api.defaults.adapter = async (config) => response(config, { token: newToken, user: { role: 'ADMIN' } });
  await mount();
  await React.act(async () => {
    await assert.rejects(auth.login('user@example.test', 'test-password'), /invalid sign-in response/);
  });
  assert.equal(auth.token, null);
  assert.equal(auth.user, null);
  assert.equal(storage.values.has('shopflow_token'), false);
});

test('invalid restored API identity is rejected even when token removal fails', async () => {
  storage.values.set('shopflow_token', oldToken);
  storage.removeError = true;
  api.defaults.adapter = async (config) => response(config, { user: { id: 1, role: 'ADMIN' } });
  await mount();
  assert.equal(auth.token, null);
  assert.equal(auth.user, null);
  assert.match(auth.persistenceWarning, /saved sign-in could not be removed/);
  let header;
  api.defaults.adapter = async (config) => { header = config.headers.Authorization; return response(config, {}); };
  await api.get('/orders/my');
  assert.equal(header, undefined);
});

test('late restored identity cannot sign a user back in after logout', async () => {
  storage.values.set('shopflow_token', oldToken);
  const pending = [];
  api.defaults.adapter = (config) => new Promise((resolve) => pending.push(() => resolve(response(config, { user }))));
  await mount();
  assert.ok(pending.length > 0);
  await React.act(() => auth.logout());
  await React.act(async () => { pending.forEach((resolve) => resolve()); });
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.equal(auth.loading, false);
});

test('logout during pending login prevents that response from recreating a session', async () => {
  await mount();
  let release;
  api.defaults.adapter = (config) => new Promise((resolve) => { release = () => resolve(response(config, { token: newToken, user })); });
  let outcome;
  await React.act(async () => {
    outcome = auth.login('user@example.test', 'test-password').then(() => null, (error) => error);
    await new Promise((resolve) => setImmediate(resolve));
  });
  await React.act(() => auth.logout());
  await React.act(async () => { release(); });
  assert.match((await outcome).message, /cancelled/);
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.equal(storage.values.has('shopflow_token'), false);
});

test('failed login during restoration ends loading and cannot revive the previous identity', async () => {
  storage.values.set('shopflow_token', oldToken);
  const pending = [];
  api.defaults.adapter = (config) => {
    if (config.url === '/auth/login') return Promise.reject(new Error('Invalid credentials'));
    return new Promise((resolve) => pending.push(() => resolve(response(config, { user }))));
  };
  await mount();
  await React.act(async () => {
    await assert.rejects(auth.login('user@example.test', 'bad-password'), /Invalid credentials/);
  });
  await React.act(async () => { pending.forEach((resolve) => resolve()); });
  assert.equal(auth.loading, false);
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.equal(storage.values.has('shopflow_token'), false);
});

test('sign-out in another tab ends the memory session without adopting another identity', async () => {
  storage.values.set('shopflow_token', oldToken);
  await mount();
  assert.deepEqual(auth.user, user);
  await React.act(() => window.dispatchEvent(new dom.window.StorageEvent('storage', {
    key: 'shopflow_cart', newValue: '[]',
  })));
  assert.deepEqual(auth.user, user, 'cart updates do not affect authentication');
  storage.values.delete('shopflow_token');
  await React.act(() => window.dispatchEvent(new dom.window.StorageEvent('storage', {
    key: 'shopflow_token', newValue: null,
  })));
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.match(auth.persistenceWarning, /another tab/);
  await api.get('/orders/my');
  assert.equal(requests.at(-1).headers.Authorization, undefined);
});

test('versioned cart from the newer app loads and keeps cent totals through persistence', async () => {
  const versionedItem = { product: { ...product, price: 0.1 }, quantity: 3 };
  const raw = JSON.stringify({ version: 1, items: [versionedItem] });
  storage.values.set('shopflow_cart', raw);
  await mount({ withAuth: false });
  assert.equal(cart.count, 3);
  assert.equal(cart.subtotal, 0.3);
  assert.deepEqual(storage.writes, []);
  await React.act(() => cart.addItem(versionedItem.product, 2));
  assert.equal(cart.subtotal, 0.5);
  assert.deepEqual(JSON.parse(storage.values.get('shopflow_cart')), {
    version: 1, items: [{ ...versionedItem, quantity: 5 }],
  });
});

for (const raw of [
  JSON.stringify({ version: 2, items: [item] }),
  JSON.stringify({ version: 1, items: [item, { ...item, quantity: 0 }] }),
  JSON.stringify([{ ...item, product: { ...product, price: 1000000.01 } }]),
  JSON.stringify([{ product: { ...product, stock: 20000 }, quantity: 10001 }]),
]) {
  test(`preserves unsupported or partly invalid versioned cart: ${raw}`, async () => {
    storage.values.set('shopflow_cart', raw);
    await mount({ withAuth: false });
    assert.deepEqual(cart.items, []);
    await React.act(() => cart.addItem(product));
    assert.equal(storage.values.get('shopflow_cart'), raw);
    assert.deepEqual(storage.writes, []);
  });
}

test('retains the per-line quantity cap even when stock exceeds it', async () => {
  await mount({ withAuth: false });
  const largeStock = { ...product, stock: 20000 };
  await React.act(() => cart.addItem(largeStock, 15000));
  assert.equal(cart.count, 10000);
  await React.act(() => cart.updateQuantity(product.id, 15000));
  assert.equal(cart.count, 10000);
});

test('temporary session failure preserves the token and retries through the actual provider', async () => {
  storage.values.set('shopflow_token', oldToken);
  api.defaults.adapter = async () => { throw new Error('Temporary network outage'); };
  await mount({ showApp: true });
  assert.equal(auth.user, null);
  assert.equal(auth.token, oldToken);
  assert.equal(auth.loading, false);
  assert.equal(storage.values.get('shopflow_token'), oldToken);
  assert.match(document.querySelector('[role="alert"]').textContent, /Retry session/);
  api.defaults.adapter = async config => response(config, { user });
  await React.act(() => auth.retrySession());
  assert.equal(auth.sessionError, '');
  assert.deepEqual(auth.user, user);
  assert.equal(auth.token, oldToken);
});

for (const status of [401, 403, 404]) {
  test(`rejected restored session (${status}) clears the in-memory Authorization header`, async () => {
    storage.values.set('shopflow_token', oldToken);
    api.defaults.adapter = async config => {
      const error = new Error('Unauthorized');
      error.isAxiosError = true;
      error.response = { ...response(config, {}), status };
      throw error;
    };
    await mount();
    assert.equal(auth.token, null);
    assert.equal(auth.user, null);
    assert.equal(auth.sessionError, '');
    assert.equal(storage.values.has('shopflow_token'), false);
    let header;
    api.defaults.adapter = async config => { header = config.headers.Authorization; return response(config, {}); };
    await api.get('/orders/my');
    assert.equal(header, undefined);
  });
}

test('logout cancels a pending retry and clears the temporary session error', async () => {
  storage.values.set('shopflow_token', oldToken);
  api.defaults.adapter = async () => { throw new Error('Temporary outage'); };
  await mount();
  let release;
  api.defaults.adapter = config => new Promise(resolve => { release = () => resolve(response(config, { user })); });
  await React.act(() => auth.retrySession());
  await React.act(() => auth.logout());
  await React.act(() => release());
  assert.equal(auth.user, null);
  assert.equal(auth.token, null);
  assert.equal(auth.sessionError, '');
  assert.equal(auth.loading, false);
});


test('null restored identity is invalid data, not a retryable transport failure', async () => {
  storage.values.set('shopflow_token', oldToken);
  api.defaults.adapter = async config => response(config, null);
  await mount();
  assert.equal(auth.token, null);
  assert.equal(auth.user, null);
  assert.equal(auth.sessionError, '');
  assert.equal(storage.values.has('shopflow_token'), false);
});

function typeInto(selector, value) {
  const input = document.querySelector(selector);
  const prototype = input.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

async function submitCheckout() {
  await React.act(async () => {
    document.querySelector('form.checkout-layout').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
}

test('checkout retry after a lost response reuses the Idempotency-Key, a new order gets a new key', async () => {
  storage.values.set('shopflow_token', oldToken);
  storage.values.set('shopflow_cart', JSON.stringify([item]));
  let orderCalls = 0;
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url === '/orders/my') return response(config, { orders: [] });
    if (config.url === '/orders' && config.method === 'post') {
      orderCalls += 1;
      if (orderCalls === 1) {
        const error = new Error('timeout of 15000ms exceeded');
        error.code = 'ECONNABORTED';
        error.config = config;
        error.isAxiosError = true;
        throw error;
      }
      return { ...response(config, { order: { id: 41 } }), status: 201 };
    }
    return response(config, {});
  };
  await mount({ showApp: true });
  await React.act(async () => {
    typeInto('#shipping-name', 'Test User');
    typeInto('#shipping-email', 'user@example.test');
    typeInto('#shipping-address', 'ul. Testowa 1, 00-001 Warszawa');
  });

  await submitCheckout();
  const orderRequests = () => requests.filter((config) => config.url === '/orders');
  assert.equal(orderRequests().length, 1);
  assert.match(document.querySelector('[role="alert"]').textContent, /Could not create order/);
  const firstKey = orderRequests()[0].headers['Idempotency-Key'];
  assert.match(firstKey, /^[A-Za-z0-9._:-]{8,128}$/);
  assert.equal(cart.count, 2, 'the cart stays until the server confirms the order');
  assert.equal(JSON.parse(storage.values.get('shopflow_checkout_attempt')).key, firstKey,
    'the key survives a reload while the order is unconfirmed');

  await submitCheckout();
  assert.equal(orderRequests().length, 2);
  assert.equal(orderRequests()[1].headers['Idempotency-Key'], firstKey);
  assert.equal(orderRequests()[1].data, orderRequests()[0].data);
  assert.equal(cart.count, 0);
  assert.equal(storage.values.has('shopflow_checkout_attempt'), false);
  assert.match(document.body.textContent, /My orders|Account|orders/i, 'success navigates to the account page');

  // A later, separate purchase must not be mistaken for a retry of the first one.
  const { checkoutIdempotencyKey } = compiled.exports;
  assert.equal(typeof checkoutIdempotencyKey, 'function');
  const payload = { items: [{ productId: 1, quantity: 2 }] };
  const nextKey = checkoutIdempotencyKey(user.id, payload);
  assert.notEqual(nextKey, firstKey);
  assert.equal(checkoutIdempotencyKey(user.id, payload), nextKey);
  assert.notEqual(checkoutIdempotencyKey(user.id, { items: [{ productId: 1, quantity: 3 }] }), nextKey,
    'a changed order starts a new attempt');
});

// --- checkout errors and order history ------------------------------------

function apiError(config, status, data) {
  const error = new Error(`Request failed with status code ${status}`);
  error.config = config;
  error.isAxiosError = true;
  error.response = { ...response(config, data), status };
  return error;
}

async function fillShipping() {
  await React.act(async () => {
    typeInto('#shipping-name', 'Test User');
    typeInto('#shipping-email', 'user@example.test');
    typeInto('#shipping-address', 'ul. Testowa 1, 00-001 Warszawa');
  });
}

const orderPosts = () => requests.filter((config) => config.url === '/orders' && config.method === 'post');

test('changed price: cart takes the current price, shows it, and the next attempt sends the new total', async () => {
  storage.values.set('shopflow_token', oldToken);
  storage.values.set('shopflow_cart', JSON.stringify([item]));
  const repriced = { ...product, price: 15 };
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url === '/products') return response(config, { products: [repriced] });
    if (config.url === '/orders' && config.method === 'post') {
      const body = JSON.parse(config.data);
      if (body.expectedTotal !== 30) {
        throw apiError(config, 409, { code: 'PRICE_CHANGED', message: 'Prices changed since the cart was loaded.', total: 30 });
      }
      return { ...response(config, { order: { id: 7 } }), status: 201 };
    }
    return response(config, { orders: [] });
  };
  await mount({ showApp: true });
  await fillShipping();

  await submitCheckout();
  assert.equal(JSON.parse(orderPosts()[0].data).expectedTotal, 25);
  assert.match(document.querySelector('[role="alert"]').textContent, /Prices changed.*current prices and stock/);
  assert.equal(cart.subtotal, 30);
  assert.match(document.body.textContent, /15\.00 zł each/);
  assert.equal(JSON.parse(storage.values.get('shopflow_cart')).items[0].product.price, 15);

  await submitCheckout();
  assert.equal(orderPosts().length, 2);
  assert.equal(JSON.parse(orderPosts()[1].data).expectedTotal, 30);
  assert.notEqual(orderPosts()[1].headers['Idempotency-Key'], orderPosts()[0].headers['Idempotency-Key'],
    'a changed total is a new checkout attempt');
  assert.equal(cart.count, 0);
});

test('stock shortage names the product, keeps the cart and clamps it to what is left', async () => {
  storage.values.set('shopflow_token', oldToken);
  storage.values.set('shopflow_cart', JSON.stringify([{ product, quantity: 3 }]));
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url === '/products') return response(config, { products: [{ ...product, stock: 1 }] });
    if (config.url === '/orders' && config.method === 'post') {
      throw apiError(config, 400, { code: 'INSUFFICIENT_STOCK', message: 'One or more products do not have enough stock',
        items: [{ productId: 1, name: 'Example', requested: 3, available: 1 }] });
    }
    return response(config, {});
  };
  await mount({ showApp: true });
  await fillShipping();
  await submitCheckout();

  assert.match(document.querySelector('[role="alert"]').textContent, /Example: you asked for 3, only 1 left/);
  assert.equal(cart.count, 1);
  assert.equal(document.querySelector('[aria-label="Quantity for Example"]').value, '1');
  assert.equal(storage.values.has('shopflow_checkout_attempt'), true, 'no order was confirmed');
});

test('sold-out product is removed from the cart after a stock conflict', async () => {
  storage.values.set('shopflow_token', oldToken);
  storage.values.set('shopflow_cart', JSON.stringify([item]));
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url === '/products') return response(config, { products: [{ ...product, stock: 0 }] });
    if (config.url === '/orders') throw apiError(config, 409, { code: 'STOCK_CHANGED', message: 'Stock changed. Please review your cart and try again.' });
    return response(config, {});
  };
  await mount({ showApp: true });
  await fillShipping();
  await submitCheckout();
  assert.match(document.querySelector('[role="alert"]').textContent, /Stock changed/);
  assert.equal(cart.count, 0);
  assert.match(document.body.textContent, /Cart is empty/);
});

test('a coupon the server no longer accepts is cleared, and a coupon below its minimum is not sent', async () => {
  storage.values.set('shopflow_token', oldToken);
  storage.values.set('shopflow_cart', JSON.stringify([item]));
  let couponMinimum = 0;
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url.startsWith('/coupons/')) {
      return response(config, { coupon: { code: 'SAVE5', type: 'FIXED', value: 5, minTotal: couponMinimum, active: true } });
    }
    if (config.url === '/orders') {
      if (JSON.parse(config.data).couponCode) throw apiError(config, 409, { code: 'COUPON_NOT_APPLICABLE', message: 'This coupon is no longer available.' });
      return { ...response(config, { order: { id: 8 } }), status: 201 };
    }
    return response(config, {});
  };
  await mount({ showApp: true });
  await fillShipping();
  const checkCoupon = async () => {
    await React.act(async () => { typeInto('[aria-label="Coupon code"]', 'save5'); });
    await React.act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent === 'Check').click(); });
  };
  await checkCoupon();
  assert.match(document.body.textContent, /SAVE5: 5 zł off/);
  assert.match(document.body.textContent, /Total20\.00 zł/);

  await submitCheckout();
  assert.equal(JSON.parse(orderPosts()[0].data).couponCode, 'SAVE5');
  assert.match(document.querySelector('[role="alert"]').textContent, /no longer available/);
  assert.doesNotMatch(document.body.textContent, /SAVE5: 5 zł off/);
  assert.match(document.body.textContent, /Total25\.00 zł/, 'the summary no longer shows the discount');
  assert.equal(cart.count, 2);

  couponMinimum = 100;
  await checkCoupon();
  assert.match(document.body.textContent, /Minimum subtotal: 100\.00 zł/);
  await submitCheckout();
  assert.equal(JSON.parse(orderPosts()[1].data).couponCode, undefined);
  assert.equal(JSON.parse(orderPosts()[1].data).expectedTotal, 25);
  assert.equal(cart.count, 0);
});

test('order history failure is not shown as "no orders" and the retry loads the saved order', async () => {
  storage.values.set('shopflow_token', oldToken);
  let historyAvailable = false;
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url === '/orders/my') {
      if (!historyAvailable) throw apiError(config, 500, { message: 'Internal server error' });
      return response(config, { orders: [{ id: 3, status: 'DEMO_SIMULATED', subtotal: 25, discount: 2.5, total: 22.5,
        couponCode: 'WELCOME10', shippingName: 'Test User', shippingEmail: 'user@example.test', shippingAddress: 'ul. Testowa 1',
        createdAt: '2026-12-14T10:00:00.000Z', items: [{ id: 1, productName: 'Example', unitPrice: 12.5, quantity: 2, total: 25 }] }] });
    }
    return response(config, {});
  };
  await mount({ showApp: true, path: '/account' });
  assert.match(document.querySelector('[role="alert"]').textContent, /could not be loaded/);
  assert.doesNotMatch(document.body.textContent, /No orders yet/);
  assert.match(document.body.textContent, /Order history is unavailable/);

  historyAvailable = true;
  await React.act(async () => {
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Retry loading orders').click();
  });
  assert.match(document.body.textContent, /Order #3/);
  assert.match(document.body.textContent, /Discount \(WELCOME10\)-2\.50 zł/);
  assert.match(document.body.textContent, /You have 1 order\(s\)/);
  assert.equal(document.querySelector('[role="alert"]'), null);
});

test('unknown product link shows "does not exist" instead of loading forever', async () => {
  api.defaults.adapter = async (config) => {
    requests.push(config);
    if (config.url === '/auth/me') return response(config, { user });
    if (config.url.startsWith('/products/')) throw apiError(config, 404, { message: 'Product not found' });
    return response(config, {});
  };
  await mount({ showApp: true, path: '/products/no-such-item' });
  assert.match(document.querySelector('[role="alert"]').textContent, /does not exist/);
  assert.doesNotMatch(document.body.textContent, /Loading product/);
});
