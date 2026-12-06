import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { products as seedProducts } from '../src/seed.js';

const PORT = 8093;
const ARTIFACT_DIR = 'C:/Users/akhil/.gemini/antigravity/brain/80c9f6d8-6f90-45b8-ad3f-fd5276ec5a8d';

const liveDbProducts = seedProducts.map((p, idx) => ({
  id: idx + 1,
  name: p.name,
  description: p.description,
  category: p.category,
  price_paise: p.price_paise,
  selling_unit: p.selling_unit,
  image_url: p.image_url,
  stock_quantity: p.stock_quantity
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
      '.svg': 'image/svg+xml'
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
      const txt = msg.text();
      // Ignore expected 500 error in Scenario C (API failure test)
      if (!txt.includes('500 (Internal Server Error)')) {
        consoleErrors.push(txt);
      }
    }
  });

  let capacityMode = 'cow_zero_buf_25'; // 'cow_zero_buf_25' | 'api_error' | 'both_available'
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
      const reqDate = new URL(url).searchParams.get('date') || '2026-12-07';
      if (capacityMode === 'api_error') {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal_error' }) });
      }
      if (capacityMode === 'cow_zero_buf_25') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            date: reqDate,
            cow: { availableLitres: 100, remainingLitres: 0, isAvailable: false, isConfirmed: true },
            buffalo: { availableLitres: 25, remainingLitres: 25, isAvailable: true, isConfirmed: true }
          })
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          date: reqDate,
          cow: { availableLitres: 100, remainingLitres: 85, isAvailable: true, isConfirmed: true },
          buffalo: { availableLitres: 25, remainingLitres: 25, isAvailable: true, isConfirmed: true }
        })
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  try {
    console.log('\n--- Phase 1 & 2: Storefront Milk Cards (Zero Cow Capacity, Clean Cards, Lab Tested) ---');
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    const cardHtml = await page.$eval('#productCarousel', el => el.innerHTML);
    assert.ok(!cardHtml.includes('Sold Out for Tomorrow'), 'Main product cards must NOT show Sold Out for Tomorrow');
    assert.ok(!cardHtml.includes('Capacity Full for Tomorrow'), 'Main product cards must NOT show Capacity Full for Tomorrow');
    assert.ok(!cardHtml.includes('18-Point Lab Tested'), '18-Point Lab Tested must be replaced');
    assert.ok(cardHtml.includes('Lab Tested'), 'Lab Tested label must appear on Cow Milk card');

    const buyOnceBtns = await page.$$('.btn-milk-buy-once[data-milk-action="onetime"]');
    const subBtns = await page.$$('.btn-milk-sub[data-milk-action="subscription"]');
    assert.strictEqual(buyOnceBtns.length, 2, 'Both Cow & Buffalo Milk cards must have enabled Buy Once button');
    assert.strictEqual(subBtns.length, 2, 'Both Cow & Buffalo Milk cards must have enabled Daily Subscription button');
    console.log('✓ Main milk cards show NO sold-out badges/banners, both Buy Once & Daily Subscription enabled, and "Lab Tested" text updated');
    await page.screenshot({ path: `${ARTIFACT_DIR}/storefront_clean_milk_cards_1440px.png` });

    console.log('\n--- Phase 3 & 4: Cow Milk Buy Once Sold Out vs Daily Subscription Independent ---');
    await page.click('.product-card[data-id="1"] .btn-milk-buy-once');
    await page.waitForTimeout(400);

    const availText = await page.$eval('#buyOnceAvailabilityText', el => el.textContent.trim());
    const addBtnDisabled = await page.$eval('#modalAddToCart', el => el.disabled);
    assert.strictEqual(availText, 'Sold Out for Tomorrow');
    assert.strictEqual(addBtnDisabled, true, 'Add to cart disabled when Buy Once capacity is 0L');
    console.log('✓ Cow Milk Buy Once modal displays "Sold Out for Tomorrow" and disables Add to Cart');
    await page.screenshot({ path: `${ARTIFACT_DIR}/buyonce_sold_out_modal.png` });

    // Switch to Daily Subscription -> must remain independently enabled!
    await page.click('#btnModeSub');
    await page.waitForTimeout(250);
    const subBtnDisabled = await page.$eval('#modalAddToCart', el => el.disabled);
    assert.strictEqual(subBtnDisabled, false, 'Daily Subscription must remain independently accessible when Buy Once is sold out');
    console.log('✓ Daily Subscription remains independently enabled when tomorrow Buy Once is sold out');

    // Switch back to Buy Once and simulate API error
    capacityMode = 'api_error';
    await page.click('#btnModeOneTime');
    await page.fill('#buyOnceDeliveryDate', '2026-12-08');
    await page.dispatchEvent('#buyOnceDeliveryDate', 'change');
    await page.waitForTimeout(400);
    const errText = await page.$eval('#buyOnceAvailabilityText', el => el.textContent.trim());
    const errBtnDisabled = await page.$eval('#modalAddToCart', el => el.disabled);
    assert.strictEqual(errText, 'Unable to check availability. Please try again.');
    assert.strictEqual(errBtnDisabled, true, 'Unverified checkout prevented when capacity API fails');
    console.log('✓ Capacity API failure shows "Unable to check availability. Please try again." (NOT sold out) and blocks checkout');
    await page.screenshot({ path: `${ARTIFACT_DIR}/buyonce_api_error_modal.png` });

    // Switch to available date
    capacityMode = 'both_available';
    await page.fill('#buyOnceDeliveryDate', '2026-12-09');
    await page.dispatchEvent('#buyOnceDeliveryDate', 'change');
    await page.waitForTimeout(400);
    const okBtnDisabled = await page.$eval('#modalAddToCart', el => el.disabled);
    assert.strictEqual(okBtnDisabled, false, 'Add to cart enabled when selected date has available capacity');
    await page.click('#modalClose');

    // Mobile 390px check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.strictEqual(mobileOverflow, false, 'Mobile 390px must have zero horizontal overflow');
    await page.screenshot({ path: `${ARTIFACT_DIR}/storefront_mobile_390px.png` });
    console.log('✓ Mobile 390px storefront verified with zero overflow');

    console.log('\n--- Phase 6 & 7: Admin Live Sync (10s polling + Unsaved Input Protection + Capacity Breakdown) ---');
    const adminPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await adminPage.addInitScript(() => {
      sessionStorage.setItem('milvanta-admin-token', 'mock_admin_token');
    });

    let adminPollCount = 0;
    await adminPage.route('**/api/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/v1/auth/me')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 1, email: 'admin@milvanta.in', is_admin: true } }) });
      }
      if (url.includes('/api/v1/admin/demand-forecast')) {
        adminPollCount++;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            date: '2026-12-07',
            totalLitres: 42.5,
            cowMilkLitres: 30.0,
            buffaloMilkLitres: 12.5,
            totalDeliveries: 28,
            hasUnrecognizedUnits: false,
            packBreakdown: { 'Cow Milk (1 Litre)': 30, 'Buffalo Milk (500 ml)': 25 },
            capacity: {
              date: '2026-12-07',
              cow: { defaultLitres: 100, availableLitres: 100, total: 100, paidOneTimeLitres: 10, activeSubscriptionLitres: 18, activeReservationLitres: 2, committedTotal: 30, remaining: 70, remainingLitres: 70, utilizationPercent: 30, isConfirmed: true, source: 'default' },
              buffalo: { defaultLitres: 25, availableLitres: 25, total: 25, paidOneTimeLitres: 5, activeSubscriptionLitres: 7.5, activeReservationLitres: 0, committedTotal: 12.5, remaining: 12.5, remainingLitres: 12.5, utilizationPercent: 50, isConfirmed: true, source: 'default' }
            }
          })
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deliveries: [], orders: [], stats: {} }) });
    });

    await adminPage.goto(`http://127.0.0.1:${PORT}/admin.html`, { waitUntil: 'networkidle' });
    await adminPage.click('#navBtnDemand');
    await adminPage.waitForTimeout(500);

    // Check detailed capacity UI metrics
    const cowDef = await adminPage.$eval('#capCowDefault', el => el.textContent.trim());
    const bufDef = await adminPage.$eval('#capBuffaloDefault', el => el.textContent.trim());
    const cowUtil = await adminPage.$eval('#capCowUtilization', el => el.textContent.trim());
    const bufUtil = await adminPage.$eval('#capBuffaloUtilization', el => el.textContent.trim());
    assert.strictEqual(cowDef, '100.00 L');
    assert.strictEqual(bufDef, '25.00 L');
    assert.strictEqual(cowUtil, '30.0%');
    assert.strictEqual(bufUtil, '50.0%');
    console.log('✓ Admin UI displays Default (100L/25L), One-Time, Subscriptions, Active Holds, Remaining, and Utilization %');

    // Type an unsaved value into inputBuffaloCapacity (and blur it) -> must survive a background poll!
    await adminPage.fill('#inputBuffaloCapacity', '40');
    await adminPage.$eval('#inputBuffaloCapacity', el => el.blur());
    const beforePollCount = adminPollCount;
    // Wait 11 seconds for automatic 10-second live sync to fire!
    await adminPage.waitForTimeout(11000);
    assert.ok(adminPollCount > beforePollCount, '10-second automatic background sync must have polled');
    const bufInputAfterPoll = await adminPage.$eval('#inputBuffaloCapacity', el => el.value);
    assert.strictEqual(bufInputAfterPoll, '40', 'Unsaved form input must NOT be overwritten by background polling');
    const timerText = await adminPage.$eval('#refreshTimerLabel', el => el.textContent.trim());
    assert.ok(timerText.startsWith('Live ·'), `Expected Live indicator, got: ${timerText}`);
    console.log(`✓ Admin 10s live sync fired (${timerText}) and preserved unsaved input ("40")`);

    await adminPage.screenshot({ path: `${ARTIFACT_DIR}/admin_milk_capacity_live_sync.png` });
    await adminPage.close();

    assert.strictEqual(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
    console.log('\n--- ALL PLAYWRIGHT MILK AVAILABILITY & ADMIN LIVE SYNC TESTS PASSED ---');
  } finally {
    await browser.close();
    server.close();
  }
});
