import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// No production network or credentials: run the actual storefront script in a
// minimal DOM environment with simulated active catalog and milk capacity APIs.
const storefront = fs.readFileSync(new URL('../frontend/js/script.js', import.meta.url), 'utf8');
const mirror = fs.readFileSync(new URL('../frontend/cloudflare-upload/js/script.js', import.meta.url), 'utf8');

class FakeElement {
  constructor() {
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.textContent = '';
    this.className = '';
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  set innerHTML(value) {
    this._html = value;
    this.children = [];
  }
  get innerHTML() { return this._html || ''; }
  append(child) { this.children.push(child); }
  querySelectorAll() { return []; }
  setAttribute() {}
  addEventListener() {}
}

const items = [
  { id: 101, name: 'Cow Milk', category: 'Fresh Milk', price_paise: 6000, selling_unit: '500 ml', image_url: 'assets/cow-live.jpg', stock_quantity: 8 },
  { id: 506, name: 'Paneer', category: 'Dairy Products', price_paise: 40000, selling_unit: '500 g pack', image_url: 'assets/paneer-live.jpg', stock_quantity: 9 },
  { id: 507, name: 'Pot Curd', category: 'Dairy Products', price_paise: 4900, selling_unit: '200 g pot', image_url: 'assets/curd-live.jpg', stock_quantity: 0 }
];

function harness({ offline = false, capacityOk = true, savedCart = [], catalogFailures = [], capacityGate = null } = {}) {
  const state = { offline, capacityOk, catalogFailures: [...catalogFailures], catalogCalls: 0 };
  const storage = new Map([['milvanta-cart', JSON.stringify(savedCart)]]);
  const localStorage = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key)
  };
  const elements = new Map();
  for (const name of ['#categoryRow', '#productCarousel', '#carouselWrapper', '#sectionTitle', '#sectionSubtitle']) {
    elements.set(name, new FakeElement());
  }
  const navigation = ['All', 'Fresh Milk', 'Dairy Products', 'Baking Essentials', 'Healthy Living', 'Indian Pickles']
    .map(categoryNav => {
      const node = new FakeElement();
      node.dataset.categoryNav = categoryNav;
      return node;
    });

  const document = {
    querySelector: selector => elements.get(selector) || null,
    querySelectorAll: selector => selector === '[data-category-nav]' ? navigation : [],
    createElement: () => new FakeElement(),
    addEventListener() {}
  };
  const context = vm.createContext({
    document,
    window: { MILVANTA_API_URL: 'http://127.0.0.1:10000', innerWidth: 1024 },
    localStorage,
    sessionStorage: localStorage,
    fetch: async url => {
      const path = String(url);
      if (path.endsWith('/api/v1/products')) {
        state.catalogCalls++;
        if (state.offline) throw new Error('Failed to fetch');
        const failure = state.catalogFailures.shift();
        if (failure === 'network') throw new Error('Failed to fetch');
        if (failure === 'html') return {ok:true,status:200,json:async()=>{throw new SyntaxError('HTML startup page');}};
        if (failure) return {ok:false,status:failure,json:async()=>({})};
        return { ok: true, status: 200, json: async () => ({ products: items }) };
      }
      if (path.includes('/api/v1/milk-capacity/available')) {
        if (capacityGate) await capacityGate;
        if (state.offline || !state.capacityOk) throw new Error('Failed to fetch');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            cow: { isAvailable: true, isConfirmed: true, remainingLitres: 40 },
            buffalo: { isAvailable: false, isConfirmed: true, remainingLitres: 0 }
          })
        };
      }
      throw new Error('Unexpected test URL: ' + path);
    },
    AbortController,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => setTimeout(fn, [1000,3000].includes(ms) ? 0 : ms), clearTimeout,
    URLSearchParams
  });

  vm.runInContext(storefront, context, { filename: 'frontend/js/script.js' });
  return { context, state, navigation, elements, storage, load: () => vm.runInContext('loadCatalog()', context) };
}

describe('active-catalog storefront contract', () => {
  it('Cloudflare and canonical JavaScript remain byte-identical', () => {
    assert.equal(mirror, storefront);
  });

  it('never exposes local fallback products while the live API is unresolved', () => {
    const h = harness();
    assert.equal(h.context.window.products.length, 0);
    assert.equal(vm.runInContext('state.catalogConnected', h.context), false);
  });

  it('shows only API-published products, with admin image updates, categories and stock rules', async () => {
    const h = harness();
    await h.load();
    assert.deepEqual(Array.from(h.context.window.products.map(p => p.id)), [101, 506, 507]);
    const paneer = h.context.window.products.find(p => p.id === 506);
    assert.equal(paneer.image, 'assets/paneer-live.jpg');
    assert.equal(paneer.isAvailable, undefined, 'Non-milk products are not subject to milk capacity');
    assert.equal(vm.runInContext('state.catalogConnected', h.context), true);

    const cats = h.elements.get('#categoryRow').children;
    assert.deepEqual(cats.map(x => x.textContent).filter(Boolean), [], 'Buttons use content markup');
    assert.equal(cats.length, 3, 'All Products, Milk, and Dairy are available');
    assert.equal(h.navigation.find(x => x.dataset.categoryNav === 'Indian Pickles').hidden, true);
    assert.equal(h.navigation.find(x => x.dataset.categoryNav === 'Dairy Products').hidden, false);

    const defaultCards = h.elements.get('#productCarousel').children;
    assert.equal(defaultCards.length, 1, 'Default view shows Pure Fresh Milk');
    assert.match(defaultCards[0].innerHTML, /Daily Subscription/);

    vm.runInContext("state.selectedCategory = 'All'; state.viewMode = 'grid'; renderCatalog();", h.context);
    const cards = h.elements.get('#productCarousel').children;
    assert.equal(cards.length, 3);
    assert.match(cards[1].innerHTML, /card-round-cart-btn/);
    assert.match(cards[1].innerHTML, /assets\/paneer-live\.jpg/);
    assert.match(cards[2].innerHTML, /Out of Stock/);
    assert.match(cards[0].innerHTML, /Daily Subscription/);
  });

  it('recovers from cold-start network and non-JSON failures without a page reload', async () => {
    const h = harness({catalogFailures:['network','html']});
    await h.load();
    assert.equal(h.state.catalogCalls,3);
    assert.equal(vm.runInContext('state.catalogConnected',h.context),true);
    assert.equal(h.context.window.products.length,3);
  });

  it('recovers from transient 503 and coalesces duplicate catalog loads', async () => {
    const h = harness({catalogFailures:[503]});
    await Promise.all([h.load(),h.load(),h.load()]);
    assert.equal(h.state.catalogCalls,2);
    assert.equal(h.context.window.products.length,3);
  });

  it('does not retry permanent HTTP errors and allows a manual retry', async () => {
    const h = harness({catalogFailures:[403]});
    await h.load();
    assert.equal(h.state.catalogCalls,1);
    assert.match(h.elements.get('#productCarousel').innerHTML,/data-retry-catalog/);
    await h.load();
    assert.equal(h.context.window.products.length,3);
  });

  it('renders published products before optional capacity completes', async () => {
    let release;
    const h = harness({capacityGate:new Promise(resolve=>{release=resolve;})});
    const loading = h.load();
    await new Promise(resolve=>setImmediate(resolve));
    try {
      assert.equal(h.context.window.products.length,3);
      assert.equal(vm.runInContext('state.catalogConnected',h.context),true);
      assert.equal(h.elements.get('#productCarousel').children.length,1);
    } finally { release(); await loading; }
  });

  it('preserves the cart across an API outage, and prevents offline orders', async () => {
    const h = harness({ savedCart: [{ id: 506, quantity: 2 }] });
    assert.equal(vm.runInContext('state.cart.length', h.context), 1);
    await h.load();
    assert.equal(vm.runInContext('state.cart.length', h.context), 1);
    h.state.offline = true;
    await h.load();
    assert.equal(h.context.window.products.length, 0);
    assert.equal(vm.runInContext('state.cart.length', h.context), 1, 'Do not delete cart while offline');
    assert.equal(JSON.parse(h.storage.get('milvanta-cart')).length, 1);
    vm.runInContext('addToCart(506, 1)', h.context);
    assert.equal(vm.runInContext('state.cart.length', h.context), 1);
    assert.equal(h.elements.get('#productCarousel').children.length, 0);
    assert.match(h.elements.get('#productCarousel').innerHTML, /Products temporarily unavailable/);
    assert.match(h.elements.get('#productCarousel').innerHTML, /data-retry-catalog/);
    assert.equal(h.state.catalogCalls,4,'Initial success plus three bounded outage attempts');
  });

  it('keeps milk cards visible without sold-out badges when capacity endpoint is unavailable while blocking Buy Once checkout', async () => {
    const h = harness({ capacityOk: false });
    await h.load();
    const milk = h.context.window.products.find(p => p.id === 101);
    const paneer = h.context.window.products.find(p => p.id === 506);
    assert.equal(milk.isAvailable, false);
    assert.equal(paneer.isAvailable, undefined);
    vm.runInContext("state.selectedCategory = 'All'; state.viewMode = 'grid'; renderCatalog();", h.context);
    const cards = h.elements.get('#productCarousel').children;
    assert.doesNotMatch(cards[0].innerHTML, /Capacity Full for Tomorrow|Sold Out for Tomorrow/);
    assert.match(cards[0].innerHTML, /Buy Once/);
    assert.match(cards[0].innerHTML, /Daily Subscription/);
    assert.match(cards[1].innerHTML, /card-round-cart-btn/);
    // Attempting Buy Once addToCart for milk when capacity API is unavailable must fail closed, while non-milk succeeds
    h.context.window.addToCart(101, 1);
    assert.equal(h.context.window.state.cart.length, 0);
    h.context.window.addToCart(506, 1);
    assert.equal(h.context.window.state.cart.length, 1);
  });

  it('identifies milk by category, not a coincidental SKU ID', () => {
    const h = harness();
    assert.equal(vm.runInContext("isFreshMilkProduct({id:101,category:'Indian Pickles',name:'Cow Milk Pickle'})", h.context), false);
    assert.equal(vm.runInContext("isFreshMilkProduct({id:101,category:'Fresh Milk',name:'Cow Milk'})", h.context), true);
  });
});


describe('catalog navigation on secondary pages', () => {
  const navScript = fs.readFileSync(new URL('../frontend/js/catalog-nav.js', import.meta.url), 'utf8');
  it('profile and checkout pages link to all categories, hiding unpublished ones until verified', () => {
    for (const file of ['profile.html', 'checkout.html']) {
      const html = fs.readFileSync(new URL('../frontend/' + file, import.meta.url), 'utf8');
      const mirrorHtml = fs.readFileSync(new URL('../frontend/cloudflare-upload/' + file, import.meta.url), 'utf8');
      assert.equal(html, mirrorHtml);
      assert.match(html, /js\/catalog-nav\.js/);
      for (const cat of ['All', 'Fresh Milk', 'Dairy Products', 'Baking Essentials', 'Healthy Living', 'Indian Pickles']) {
        assert.match(html, new RegExp('data-category-nav="' + cat + '"'));
      }
      assert.match(html, /data-category-nav="Dairy Products" hidden/);
    }
    const mirroredScript = fs.readFileSync(new URL('../frontend/cloudflare-upload/js/catalog-nav.js', import.meta.url), 'utf8');
    assert.equal(mirroredScript, navScript);
  });

  it('unhides only backend-published category links, leaving other links hidden', async () => {
    const names = ['All', 'Fresh Milk', 'Dairy Products', 'Baking Essentials', 'Healthy Living', 'Indian Pickles'];
    const links = names.map(categoryNav => ({
      dataset: { categoryNav },
      hidden: categoryNav !== 'All'
    }));
    let onReady = null;
    const ctx = vm.createContext({
      document: {
        readyState: 'loading',
        querySelectorAll: () => links,
        addEventListener: (name, fn) => { if (name === 'DOMContentLoaded') onReady = fn; }
      },
      window: { MILVANTA_API_URL: 'http://127.0.0.1:10000' },
      fetch: async () => ({ ok: true, json: async () => ({
        products: [{ category: 'Dairy Products' }, { category: 'Healthy Living' }]
      }) })
    });
    vm.runInContext(navScript, ctx);
    assert.equal(typeof onReady, 'function');
    await onReady();
    assert.equal(links.find(l => l.dataset.categoryNav === 'All').hidden, false);
    assert.equal(links.find(l => l.dataset.categoryNav === 'Dairy Products').hidden, false);
    assert.equal(links.find(l => l.dataset.categoryNav === 'Healthy Living').hidden, false);
    assert.equal(links.find(l => l.dataset.categoryNav === 'Fresh Milk').hidden, true);
    assert.equal(links.find(l => l.dataset.categoryNav === 'Indian Pickles').hidden, true);
  });

  it('does not expose unverified category links when the API fails', async () => {
    const links = [
      { dataset: { categoryNav: 'All' }, hidden: false },
      { dataset: { categoryNav: 'Indian Pickles' }, hidden: true }
    ];
    let onReady = null;
    const ctx = vm.createContext({
      document: {
        readyState: 'loading',
        querySelectorAll: () => links,
        addEventListener: (name, fn) => { if (name === 'DOMContentLoaded') onReady = fn; }
      },
      window: { MILVANTA_API_URL: 'http://127.0.0.1:10000' },
      fetch: async () => { throw new Error('Service unavailable'); }
    });
    vm.runInContext(navScript, ctx);
    await onReady();
    assert.equal(links[0].hidden, false);
    assert.equal(links[1].hidden, true);
  });
});
