import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(process.cwd());
const scriptSource = fs.readFileSync(path.join(root, 'frontend/js/script.js'), 'utf8');
const snapshotPath = path.join(root, 'frontend/data/catalog-snapshot.json');

function createHarness({ snapshotPayload = null, productsGate = null, liveProducts = null, failLive = false } = {}) {
  const elements = new Map();
  const makeEl = (id) => {
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      style: {},
      children: [],
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild(c) { this.children.push(c); },
      append(...cs) { this.children.push(...cs); }
    };
    elements.set(id, el);
    return el;
  };

  for (const sel of ['#productCarousel', '#carouselDots', '#carouselWrapper', '#categoryRow', '#catalogControls', '#cartItems', '#cartBadge', '#cartSubtotal', '#cartNotice', '#storeNotice']) {
    makeEl(sel);
  }

  const storage = new Map();
  const localStorage = {
    getItem: k => storage.get(k) || null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k)
  };

  const ctx = {
    window: { MILVANTA_API_URL: 'https://api.test.local', location: { hostname: 'milvanta.in', href: 'https://milvanta.in/' }, addEventListener() {}, innerWidth: 1440 },
    document: {
      querySelector: s => elements.get(s) || null,
      querySelectorAll: () => [],
      getElementById: id => elements.get('#' + id) || makeEl('#' + id),
      createElement: () => makeEl('dyn_' + Math.random()),
      addEventListener() {}
    },
    localStorage,
    sessionStorage: localStorage,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('data/catalog-snapshot.json')) {
        if (!snapshotPayload) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => snapshotPayload };
      }
      if (u.endsWith('/api/v1/products')) {
        if (productsGate) await productsGate;
        if (failLive) throw new Error('Backend timeout');
        return { ok: true, status: 200, json: async () => ({ products: liveProducts || [] }) };
      }
      if (u.includes('/api/v1/milk-capacity/available')) {
        return { ok: true, status: 200, json: async () => ({ success: false }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
    AbortController,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => setTimeout(fn, [1000, 3000].includes(ms) ? 0 : ms),
    clearTimeout,
    URLSearchParams
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(scriptSource, ctx);
  return { ctx, elements };
}

describe('Storefront Instant Catalog Snapshot & Safety Contract', () => {
  it('validates static catalog-snapshot.json contains only public active fields and zero secrets', () => {
    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    assert.ok(snap.snapshotVersion >= 1);
    assert.ok(Date.parse(snap.generatedAt) > 0);
    assert.ok(snap.maxAgeMs > 0);
    assert.ok(Array.isArray(snap.products) && snap.products.length > 0);
    for (const p of snap.products) {
      assert.ok(p.id && p.name && p.category && Number.isFinite(Number(p.price_paise)));
      assert.equal(p.stock_quantity, undefined, 'Snapshot must not expose stock as authoritative');
      assert.equal(p.customer_id, undefined);
      assert.equal(p.password_hash, undefined);
    }
  });

  it('renders fresh snapshot preview during cold start, blocks unverified addToCart, then updates on live catalog', async () => {
    let releaseLive;
    const snap = {
      snapshotVersion: 1,
      generatedAt: new Date().toISOString(),
      maxAgeMs: 86400000,
      products: [
        { id: 1, name: 'Pure Fresh Cow Milk', category: 'Fresh Milk', price_paise: 10500, selling_unit: '1 Litre', image_url: 'assets/milvanta-cow-milk.jpg' },
        { id: 99, name: 'Deactivated Product', category: 'Fresh Milk', price_paise: 5000, selling_unit: '1 Litre', image_url: 'assets/milvanta-buffalo-milk.jpg' }
      ]
    };
    const live = [
      { id: 1, name: 'Pure Fresh Cow Milk', category: 'Fresh Milk', price_paise: 11000, selling_unit: '1 Litre', image_url: 'assets/milvanta-cow-milk.jpg', stock_quantity: 50 }
    ];
    const h = createHarness({
      snapshotPayload: snap,
      productsGate: new Promise(r => { releaseLive = r; }),
      liveProducts: live
    });

    const loadPromise = h.ctx.loadCatalog();
    await new Promise(r => setTimeout(r, 25));

    // Preview rendered immediately while live API is still waking
    assert.equal(vm.runInContext('state.catalogPreview', h.ctx), true);
    assert.equal(vm.runInContext('state.catalogConnected', h.ctx), false);
    assert.equal(h.ctx.window.products.length, 2);

    // Unverified addToCart must be blocked while catalogConnected is false
    h.ctx.addToCart(1, 1);
    assert.equal(vm.runInContext('state.cart.length', h.ctx), 0);

    // Live API resolves -> deactivated product removed, price updated to ₹110, checkout enabled
    releaseLive();
    await loadPromise;
    assert.equal(vm.runInContext('state.catalogConnected', h.ctx), true);
    assert.equal(vm.runInContext('state.catalogPreview', h.ctx), false);
    assert.equal(h.ctx.window.products.length, 1);
    assert.equal(h.ctx.window.products[0].price, 110);
  });

  it('rejects expired catalog snapshot and does not render stale products', async () => {
    let releaseLive;
    const expiredSnap = {
      snapshotVersion: 1,
      generatedAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
      maxAgeMs: 24 * 3600 * 1000,
      products: [{ id: 1, name: 'Stale Milk', category: 'Fresh Milk', price_paise: 100, selling_unit: '1 Litre', image_url: 'assets/milvanta-cow-milk.jpg' }]
    };
    const h = createHarness({
      snapshotPayload: expiredSnap,
      productsGate: new Promise(r => { releaseLive = r; }),
      liveProducts: []
    });
    const loadPromise = h.ctx.loadCatalog();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(vm.runInContext('state.catalogPreview', h.ctx), false);
    assert.equal(h.ctx.window.products.length, 0);
    releaseLive();
    await loadPromise;
  });

  it('keeps canonical and cloudflare-upload snapshot & css/html/js mirrors synchronized', () => {
    for (const rel of ['index.html', 'css/storefront.css', 'js/script.js', 'data/catalog-snapshot.json']) {
      const a = fs.readFileSync(path.join(root, 'frontend', rel), 'utf8');
      const b = fs.readFileSync(path.join(root, 'frontend/cloudflare-upload', rel), 'utf8');
      assert.equal(a, b, `Mirror mismatch for ${rel}`);
    }
  });
});
