import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 8095;
const ARTIFACT_DIR = 'C:/Users/akhil/.gemini/antigravity/brain/80c9f6d8-6f90-45b8-ad3f-fd5276ec5a8d';

const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  const fp = path.join(process.cwd(), 'frontend', urlPath === '/' ? 'admin.html' : urlPath);
  if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    const ext = path.extname(fp);
    const mimeMap = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.jpg': 'image/jpeg' };
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    res.end(fs.readFileSync(fp));
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  });

  const consoleErrors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await page.addInitScript(() => sessionStorage.setItem('milvanta-admin-token', 'synthetic-test-token'));

  const longOrdersList = Array.from({ length: 24 }, (_, idx) => ({
    order_number: `ORD-90${String(idx + 1).padStart(2, '0')}`,
    customer_name: `Synthetic User ${idx + 1}`,
    customer_phone: `90000000${String(idx + 1).padStart(2, '0')}`,
    created_at: '2026-12-07T04:15:00Z',
    items: [{ name: 'Cow Milk', unit: '1 Litre', quantity: 1, unitPricePaise: 12000, lineTotalPaise: 12000 }],
    address: { house: `Flat ${100 + idx}`, street: 'Miyapur Main Road', city: 'Hyderabad', pincode: '500049', is_complete: true },
    total_paise: 13500,
    payment_status: idx === 1 ? 'failed' : (idx === 2 ? 'expired' : 'paid'),
    order_status: 'confirmed'
  }));

  let paymentScenario = 'verified'; // 'verified' | 'review_required' | 'multiple'

  await page.route('**/api/v1/**', async (route) => {
    const url = route.request().url();
    const method = route.request().method();

    if (url.includes('/auth/me')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ user: { id: 1, full_name: 'Ramesh Dairy Owner', email: 'owner@milvanta.test', is_admin: true } })
      });
    }

    if (url.includes('/admin/stats')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          selectedDate: '2026-12-07',
          totalOrders: 342,
          activeOrders: 16,
          deliveredOrders: 326,
          totalRevenuePaise: 12840000,
          orderRevenuePaise: 8400000,
          collectedSubscriptionRevenuePaise: 4440000,
          netCollectedRevenuePaise: 12690000,
          activeSubscriptions: 28,
          pendingSubscriptions: 2,
          pausedSubscriptions: 3,
          totalDeliveriesForDate: 19,
          scheduledDeliveries: 9,
          packedDeliveries: 4,
          outForDeliveryDeliveries: 3,
          deliveriesCompleted: 12,
          failedDeliveries: 1,
          pendingDispatch: 13,
          pendingRefundsCount: 2,
          pendingRefundsAmountPaise: 42000,
          deliveriesForDate: { date: '2026-12-07', scheduled: 9, packed: 4, outForDelivery: 3, delivered: 12, failed: 1 },
          alerts: [{ type: 'danger', code: 'FAILED_DELIVERIES', message: '1 delivery failure recorded.' }]
        })
      });
    }

    if (url.includes('/admin/milk-capacity/defaults') && method === 'GET') {
      throw new Error('Frontend must NOT call GET /api/v1/admin/milk-capacity/defaults');
    }

    if (url.includes('/admin/milk-capacity')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          capacity: {
            cow: { dailyLimitLitres: 100, defaultLitres: 100, paidOneTimeLitres: 12, activeSubscriptionLitres: 24, activeReservationLitres: 2, remainingLitres: 62, utilizationPercent: 38, isConfirmed: true },
            buffalo: { dailyLimitLitres: 25, defaultLitres: 25, paidOneTimeLitres: 4, activeSubscriptionLitres: 9, activeReservationLitres: 1, remainingLitres: 11, utilizationPercent: 56, isConfirmed: true }
          }
        })
      });
    }

    if (url.includes('/admin/orders/') && url.includes('/details')) {
      const paymentMap = {
        verified: {
          verificationStatus: 'verified_capture',
          orderPaymentStatus: 'paid',
          gateway: 'razorpay',
          paymentId: 'pay_synth_9001',
          gatewayOrderId: 'order_rzp_9001',
          capturedAmountPaise: 13500,
          currency: 'INR',
          evidenceUpdatedAt: '2026-12-07T04:15:30Z',
          attempts: [
            { gatewayOrderId: 'order_rzp_9001', paymentId: 'pay_synth_9001', amountPaise: 13500, currency: 'INR', status: 'captured', createdAt: '2026-12-07T04:15:10Z' },
            { gatewayOrderId: 'order_rzp_old', paymentId: null, amountPaise: 13500, currency: 'INR', status: 'attempted', createdAt: '2026-12-07T04:10:00Z' }
          ]
        },
        review_required: {
          verificationStatus: 'review_required',
          orderPaymentStatus: 'paid',
          gateway: 'razorpay',
          paymentId: null,
          gatewayOrderId: 'order_rzp_missing',
          capturedAmountPaise: null,
          currency: null,
          evidenceUpdatedAt: null,
          attempts: []
        },
        multiple: {
          verificationStatus: 'multiple_captures_review_required',
          orderPaymentStatus: 'paid',
          gateway: 'razorpay',
          paymentId: null,
          gatewayOrderId: 'order_rzp_multi',
          capturedAmountPaise: null,
          currency: 'INR',
          evidenceUpdatedAt: null,
          attempts: [
            { gatewayOrderId: 'order_rzp_m1', paymentId: 'pay_m1', amountPaise: 13500, currency: 'INR', status: 'captured', createdAt: '2026-12-07T04:15:10Z' },
            { gatewayOrderId: 'order_rzp_m2', paymentId: 'pay_m2', amountPaise: 13500, currency: 'INR', status: 'captured', createdAt: '2026-12-07T04:16:10Z' }
          ]
        }
      };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          order: {
            order_number: 'ORD-9001',
            customer_name: 'Synthetic User 1',
            customer_phone: '9000000001',
            payment_status: 'paid',
            order_status: 'confirmed',
            subtotal_paise: 12000,
            delivery_charge_paise: 1500,
            total_paise: 13500,
            created_at: '2026-12-07T04:15:00Z',
            address: { recipient_name: 'Synthetic User 1', phone: '9000000001', house: 'Flat 100', street: 'Miyapur Main Road', city: 'Hyderabad', state: 'Telangana', pincode: '500049', is_complete: true, source: 'checkout' },
            items: [{ name: 'Cow Milk', unit: '1 Litre', quantity: 1, unitPricePaise: 12000, lineTotalPaise: 12000 }]
          },
          payment: paymentMap[paymentScenario],
          history: [{ previous_status: 'pending', new_status: 'confirmed', note: 'Verified capture', created_at: '2026-12-07T04:16:00Z', changed_by_name: 'Admin' }],
          refunds: [{ id: 1, request_number: 'MV-REF-01', status: 'processed', requested_amount_paise: 3000, approved_amount_paise: 3000, created_at: '2026-12-07T05:00:00Z' }]
        })
      });
    }

    if (url.includes('/admin/orders')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ total: longOrdersList.length, orders: longOrdersList })
      });
    }

    if (url.includes('/admin/subscriptions')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total: 2,
          subscriptions: [
            { id: 51, customer_name: 'Synthetic User A', customer_phone: '9000000001', product_name: 'Cow Milk', quantity: '500 ml', quantity_num: 2, frequency: 'daily', time_slot: 'morning', cost_per_day_paise: 12000, effective_paid_through_date: '2026-12-20', remaining_eligible_days: 14, delivery_address: { house: 'Flat 302', street: 'Miyapur Main Road', city: 'Hyderabad', pincode: '500049', is_complete: true }, status: 'active' },
            { id: 52, customer_name: 'Synthetic User B', customer_phone: '9000000002', product_name: 'Buffalo Milk', quantity: '500 ml', quantity_num: 1, frequency: 'daily', time_slot: 'morning', cost_per_day_paise: 7000, effective_paid_through_date: '2026-12-01', remaining_eligible_days: 0, delivery_address: { house: 'Plot 5', is_complete: false }, status: 'active' }
          ]
        })
      });
    }

    if (url.includes('/admin/refunds')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total: 0, limit: 25, offset: 0, requests: [], refunds: [] }) });
    }

    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  try {
    await page.goto(`http://127.0.0.1:${PORT}/admin.html`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(350);

    // 1. Long Orders page: verify fixed sidebar stays pinned to viewport bottom while scrolling!
    await page.click('#navBtnOrders');
    await page.waitForTimeout(300);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(150);
    const sidebarRect = await page.$eval('#adminSidebar', (el) => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight };
    });
    assert.equal(sidebarRect.bottom, sidebarRect.vh, 'Sidebar must fill to viewport bottom while scrolled');
    assert.equal(sidebarRect.top, 58, 'Sidebar must stay fixed below 58px header while scrolled');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_long_orders_scrolled_1440px.png` });

    // 2. Collapsed sidebar adjusts main content width cleanly
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('#btnCollapseSidebarDesktop');
    await page.waitForTimeout(250);
    const collapsedMainLeft = await page.$eval('.admin-main-content', (el) => Math.round(el.getBoundingClientRect().left));
    assert.equal(collapsedMainLeft, 68, 'Main content must shift left to 68px when sidebar is collapsed');
    await page.click('#btnCollapseSidebarDesktop');
    await page.waitForTimeout(250);

    // 3. Payment details: verified_capture, review_required, multiple_captures_review_required, disabled Create Refund Request
    await page.click('#ordersTableBody tr:first-child button:has-text("View Details")');
    await page.waitForTimeout(250);
    let drawerText = await page.textContent('#detailDrawer');
    assert.ok(drawerText.includes('Verified Captured Payment') && drawerText.includes('pay_synth_9001') && drawerText.includes('order_rzp_9001'));
    assert.ok(drawerText.includes('Payment Attempts (2)') && drawerText.includes('Order Refund History (1)'));
    assert.equal(await page.$eval('#btnDrawerCreateRefundRequest', (el) => el.disabled), true, 'Create Refund Request must remain disabled');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_payment_details_1440px.png` });
    await page.click('#btnCloseDrawer');

    paymentScenario = 'review_required';
    await page.click('#ordersTableBody tr:first-child button:has-text("View Details")');
    await page.waitForTimeout(200);
    drawerText = await page.textContent('#detailDrawer');
    assert.ok(drawerText.includes('Payment Review Required'), 'Missing payment evidence must display Payment Review Required');
    await page.click('#btnCloseDrawer');

    paymentScenario = 'multiple';
    await page.click('#ordersTableBody tr:first-child button:has-text("View Details")');
    await page.waitForTimeout(200);
    drawerText = await page.textContent('#detailDrawer');
    assert.ok(drawerText.includes('Multiple Captured Payments · Review Required'));
    await page.click('#btnCloseDrawer');

    // 4. Test all 8 viewports for zero horizontal overflow (320, 360, 390, 430, 768, 1024, 1440, 1920)
    const viewports = [
      { width: 320, height: 640 },
      { width: 360, height: 740 },
      { width: 390, height: 844 },
      { width: 430, height: 932 },
      { width: 768, height: 1024 },
      { width: 1024, height: 768 },
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 }
    ];
    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(overflow, false, `Horizontal overflow detected at ${vp.width}px`);
    }

    // 5. Mobile 390px: mobile order cards, mobile subscription cards, full-screen drawer, Escape closes mobile nav
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const mobileCardsCount = await page.$$eval('#ordersMobileCards .mobile-op-card', (els) => els.length);
    assert.ok(mobileCardsCount >= 1, 'Mobile order cards must render on 390px');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_mobile_orders_390px.png` });

    await page.click('#btnSidebarToggle');
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => document.body.classList.contains('nav-drawer-open')), true, 'Body scroll lock must be active while nav drawer is open');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.body.classList.contains('nav-drawer-open')), false, 'Escape key must close mobile nav drawer');

    // Verify full-screen mobile drawer
    await page.click('#ordersMobileCards .mobile-op-card:first-child button:has-text("View Details")');
    await page.waitForTimeout(200);
    const drawerWidth = await page.$eval('#detailDrawer', (el) => Math.round(el.getBoundingClientRect().width));
    assert.equal(drawerWidth, 390, 'Mobile detail drawer must be full-screen width');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_mobile_drawer_390px.png` });

    const pageText = await page.innerText('body');
    assert.ok(!pageText.includes('[object Object]') && !pageText.includes('NaN') && !pageText.includes('undefined'), 'No [object Object], NaN, or undefined in visible UI');

    assert.equal(consoleErrors.length, 0, 'Zero console errors expected: ' + consoleErrors.join('; '));
    console.log('ALL 8-VIEWPORT + SIDEBAR + PAYMENT + REFUND PLAYWRIGHT CHECKS PASSED');
  } finally {
    await browser.close();
    server.close();
  }
});
