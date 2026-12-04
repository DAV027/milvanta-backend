import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { products as seedProducts } from '../src/seed.js';

const PORT = 8091;
const ARTIFACT_DIR = 'C:/Users/akhil/.gemini/antigravity/brain/80c9f6d8-6f90-45b8-ad3f-fd5276ec5a8d';

// Build mock live DB product rows from src/seed.js (marking one item out-of-stock to verify OOS guard)
const liveDbProducts = seedProducts.map((p, idx) => ({
  id: idx + 1,
  name: p.name,
  description: p.description,
  category: p.category,
  price_paise: p.price_paise,
  selling_unit: p.selling_unit,
  image_url: p.image_url,
  // Mark 'Kowa Cake' (Baking Essentials) as 0 stock to test out-of-stock blocking
  stock_quantity: p.name === 'Kowa Cake' ? 0 : p.stock_quantity
}));

const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  let filePath = path.join(process.cwd(), 'frontend', urlPath === '/' ? 'index.html' : urlPath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const mimeMap = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp'
    };
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    res.end(fs.readFileSync(filePath));
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, async () => {
  console.log(`Verification server running on http://127.0.0.1:${PORT}`);
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  });

  const consoleErrors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    consoleErrors.push(err.message);
  });

  // Mock backend API endpoints cleanly
  await page.route('**/api/v1/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/v1/products')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ products: liveDbProducts })
      });
    }
    if (url.includes('/api/v1/milk-capacity/available')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          cow: { isAvailable: true, remainingLitres: 90, isConfirmed: true },
          buffalo: { isAvailable: true, remainingLitres: 70, isConfirmed: true }
        })
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true })
    });
  });

  try {
    console.log('\n1. Verifying Desktop 1440px Multi-Category Storefront...');
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // Check Shop by Category strip has all 6 categories
    const catLabels = await page.$$eval('#categoryRow .category-card span:last-child', els => els.map(e => e.textContent.trim()));
    console.log('✓ Shop by Category cards:', catLabels);
    for (const expected of ['All Products', 'Pure Fresh Milk', 'Dairy Products', 'Baking Essentials', 'Healthy Living', 'Indian Pickles']) {
      assert.ok(catLabels.includes(expected), `Missing category card: ${expected}`);
    }

    // Check desktop header strip links
    const navCats = await page.$$eval('.header-category-strip [data-category-nav]', els => els.map(e => e.dataset.categoryNav));
    assert.deepStrictEqual(navCats, ['All', 'Fresh Milk', 'Dairy Products', 'Baking Essentials', 'Healthy Living', 'Indian Pickles']);
    console.log('✓ Desktop header category links verified');

    // Initial load: Fresh Milk two-product showcase
    const initialCards = await page.$$eval('#productCarousel .product-card .product-name', els => els.map(e => e.textContent.trim()));
    assert.deepStrictEqual(initialCards, ['Cow Milk', 'Buffalo Milk']);
    assert.ok(await page.$('.btn-milk-buy-once'), 'Buy Once button present on Fresh Milk');
    assert.ok(await page.$('.btn-milk-sub'), 'Daily Subscription button present on Fresh Milk');
    console.log('✓ Fresh Milk showcase renders Cow Milk & Buffalo Milk with Buy Once & Daily Subscription');

    await page.screenshot({ path: `${ARTIFACT_DIR}/catalog_desktop_1440px_milk.png` });

    // 2. Click "All Products" category card -> Grid view with all 22 products
    console.log('\n2. Verifying All Products Grid View...');
    await page.click('#categoryRow .category-card:first-child');
    await page.waitForTimeout(300);
    const allCardNames = await page.$$eval('#productCarousel .product-card .product-name', els => els.map(e => e.textContent.trim()));
    console.log(`✓ All Products rendered ${allCardNames.length} products`);
    assert.strictEqual(allCardNames.length, liveDbProducts.length, 'All eligible live products must appear');
    assert.ok(await page.$('#productCarousel.is-grid-view'), 'All Products uses grid view');
    await page.screenshot({ path: `${ARTIFACT_DIR}/catalog_desktop_1440px_all_grid.png` });

    // 3. Click "Indian Pickles" -> 3D Carousel with arrows and dots
    console.log('\n3. Verifying Indian Pickles 3D Carousel...');
    await page.click('.header-category-strip [data-category-nav="Indian Pickles"]');
    await page.waitForTimeout(400);
    const pickleNames = await page.$$eval('#productCarousel .product-card .product-name', els => els.map(e => e.textContent.trim()));
    console.log(`✓ Indian Pickles rendered ${pickleNames.length} products in 3D carousel`);
    assert.ok(pickleNames.length >= 10, 'Indian Pickles should show all veg & non-veg pickles');
    const centerCard = await page.$('#productCarousel .product-card.is-center');
    assert.ok(centerCard, '3D carousel has .is-center active card');
    const prevVisible = await page.$eval('#prevBtn', el => getComputedStyle(el).display !== 'none');
    const dotsCount = await page.$$eval('#carouselDots .carousel-dot', els => els.length);
    assert.ok(prevVisible && dotsCount === pickleNames.length, 'Carousel arrows and pagination dots visible');
    await page.screenshot({ path: `${ARTIFACT_DIR}/catalog_desktop_1440px_pickles_carousel.png` });

    // 4. Verify Out-of-Stock blocking on Baking Essentials ("Kowa Cake" has stock 0)
    console.log('\n4. Verifying Out-of-Stock Protection on Packaged Product (Kowa Cake)...');
    await page.click('.header-category-strip [data-category-nav="Baking Essentials"]');
    await page.waitForTimeout(300);
    const kowaCard = await page.$('#productCarousel .product-card[data-id="9"]');
    assert.ok(kowaCard, 'Kowa Cake card found');
    const kowaBadge = await kowaCard.$eval('.product-card-badge', el => el.textContent.trim());
    const kowaBtnDisabled = await kowaCard.$eval('.card-round-cart-btn', el => el.disabled);
    assert.strictEqual(kowaBadge, 'Out of Stock');
    assert.strictEqual(kowaBtnDisabled, true, 'Out-of-stock packaged item cart button must be disabled');
    console.log('✓ Kowa Cake (0 stock) shows Out of Stock badge and disabled Add to Cart button');

    // Verify non-milk modal does NOT show subscription toggle (click once to center in carousel, second click opens modal)
    await page.click('#productCarousel .product-card[data-id="7"]');
    await page.waitForTimeout(250);
    await page.click('#productCarousel .product-card[data-id="7"]');
    await page.waitForTimeout(250);
    const subWrapHidden = await page.$eval('#modalPurchaseModeWrap', el => el.classList.contains('hidden'));
    assert.strictEqual(subWrapHidden, true, 'Non-milk product modal must NOT show Daily Subscription mode');
    await page.click('#modalClose');
    console.log('✓ Non-milk product modal hides subscription planner');

    // 5. Verify Search finds non-milk products across categories and Add to Cart works
    console.log('\n5. Verifying Search & Add to Cart for Non-Milk Product...');
    await page.fill('#searchInput', 'Cow Ghee');
    await page.waitForTimeout(300);
    const searchResults = await page.$$eval('#productCarousel .product-card .product-name', els => els.map(e => e.textContent.trim()));
    assert.ok(searchResults.includes('Pure Cow Ghee'), 'Search must find Pure Cow Ghee');
    await page.click('#productCarousel .product-card .card-round-cart-btn');
    await page.waitForTimeout(300);
    const cartCount = await page.$eval('#cartCount', el => el.textContent.trim());
    assert.strictEqual(cartCount, '1', 'Cart badge should increment to 1 after adding Pure Cow Ghee');
    console.log('✓ Search found Pure Cow Ghee and Add to Cart added it to cart');
    await page.fill('#searchInput', '');
    await page.waitForTimeout(200);

    // 6. Verify Responsive Viewports: 1024px, 768px, 390px, 360px
    for (const vp of [
      { name: '1024px', width: 1024, height: 800 },
      { name: '768px', width: 768, height: 900 },
      { name: '390px', width: 390, height: 844 },
      { name: '360px', width: 360, height: 780 }
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.click('#categoryRow .category-card:first-child');
      await page.waitForTimeout(300);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.strictEqual(overflow, false, `Horizontal overflow detected at ${vp.name}`);
      await page.screenshot({ path: `${ARTIFACT_DIR}/catalog_${vp.name}_all_grid.png` });
      console.log(`✓ Viewport ${vp.name}: zero horizontal overflow, screenshot captured`);
    }

    assert.strictEqual(consoleErrors.length, 0, `Console errors encountered: ${consoleErrors.join('; ')}`);
    console.log('\n✓ Zero browser console/page errors across all tests');
    console.log('--- ALL FULL-CATALOG RESTORATION VERIFICATIONS PASSED ---');
  } finally {
    await browser.close();
    server.close();
  }
});
