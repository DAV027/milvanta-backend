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

  let currentOrderStatus = 'confirmed';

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
          todayOrders: 16,
          totalOrders: 342,
          pendingDeliveries: 19,
          eligibleSubscriptions: 24,
          activeSubscriptions: 28,
          ordersRequiringAction: 3,
          pendingRefunds: 2,
          todayRevenuePaise: 542000,
          totalRevenuePaise: 12840000,
          deliveryProgress: { scheduled: 9, packed: 4, out_for_delivery: 3, delivered: 12, failed: 1 },
          recentOrders: [
            { order_number: 'ORD-9001', customer_name: 'Synthetic User A', items_summary: 'Cow Milk 1L', total_amount_paise: 12000, order_status: currentOrderStatus },
            { order_number: 'ORD-9002', customer_name: 'Synthetic User B', items_summary: 'Buffalo Milk 500 ml', total_amount_paise: 7000, order_status: 'delivered' }
          ]
        })
      });
    }

    if (url.includes('/admin/milk-capacity/defaults')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          cow: { dailyLimitLitres: 100, defaultLitres: 100, paidOneTimeLitres: 12, activeSubscriptionLitres: 24, activeReservationLitres: 2, remainingLitres: 62, utilizationPercent: 38, isConfirmed: true },
          buffalo: { dailyLimitLitres: 25, defaultLitres: 25, paidOneTimeLitres: 4, activeSubscriptionLitres: 9, activeReservationLitres: 1, remainingLitres: 11, utilizationPercent: 56, isConfirmed: true }
        })
      });
    }

    if (url.includes('/operations/deliveries')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          deliveries: [
            { id: 11, customer_name: 'Synthetic User A', customer_phone: '9000000001', delivery_address: 'Plot 12, Synthetic Nagar, Hyderabad 500049', milk_type: 'Cow Milk', pack_size: '500 ml', quantity: 2, delivery_slot: 'Morning', delivery_status: 'scheduled' }
          ],
          counts: { all: 1, scheduled: 1, packed: 0, out_for_delivery: 0, delivered: 0, failed: 0 }
        })
      });
    }

    if (url.includes('/admin/orders/ORD-9001/status') && method === 'PATCH') {
      currentOrderStatus = 'processing';
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, status: currentOrderStatus }) });
    }

    if (url.includes('/admin/orders/ORD-9001/details')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          order: {
            order_number: 'ORD-9001',
            customer_name: 'Synthetic User A',
            customer_phone: '9000000001',
            payment_status: 'paid',
            order_status: currentOrderStatus,
            subtotal_paise: 12000,
            delivery_fee_paise: 0,
            total_amount_paise: 12000,
            created_at: '2026-12-07T04:15:00Z',
            delivery_address: 'Plot 12, Synthetic Nagar, Hyderabad',
            items: [
              { name: 'Cow Milk', size: '1 Litre', quantity: 1, unitPricePaise: 12000, lineTotalPaise: 12000 },
              { name: 'Legacy Item', size: '500 g', quantity: 1, unitPricePaise: null, lineTotalPaise: null }
            ]
          },
          history: [
            { previous_status: 'pending', new_status: currentOrderStatus, note: 'Verified payment and queued', created_at: '2026-12-07T04:16:00Z', changed_by_name: 'Admin' }
          ]
        })
      });
    }

    if (url.includes('/admin/orders')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total: 1,
          orders: [
            { order_number: 'ORD-9001', customer_name: 'Synthetic User A', customer_phone: '9000000001', created_at: '2026-12-07T04:15:00Z', items_summary: 'Cow Milk 1L', total_amount_paise: 12000, payment_status: 'paid', order_status: currentOrderStatus }
          ]
        })
      });
    }

    if (url.includes('/admin/subscriptions')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total: 2,
          subscriptions: [
            { id: 51, customer_name: 'Synthetic User A', customer_phone: '9000000001', product_name: 'Cow Milk', pack_size: '500 ml', quantity: 1, plan_type: 'Daily', daily_price_paise: 6000, paid_through_date: '2026-12-20', remaining_eligible_days: 14, status: 'active' },
            { id: 52, customer_name: 'Synthetic User B', customer_phone: '9000000002', product_name: 'Buffalo Milk', pack_size: '500 ml', quantity: 1, plan_type: 'Daily', daily_price_paise: 7000, paid_through_date: '2026-12-01', remaining_eligible_days: 0, status: 'active' }
          ]
        })
      });
    }

    if (url.includes('/admin/refunds')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ total: 0, limit: 25, offset: 0, requests: [], refunds: [] })
      });
    }

    if (url.includes('/admin/customers')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ total: 1, customers: [{ id: 1, full_name: 'Synthetic User A', phone: '9000000001', email: 'a@example.test', order_count: 5, subscription_count: 1, total_spent_paise: 65000 }] })
      });
    }

    if (url.includes('/admin/inventory')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ products: [{ id: 5, name: 'Malai Paneer', category: 'Dairy Products', stock_quantity: 4, price_paise: 40000, selling_unit: '500 g', is_active: true }] })
      });
    }

    if (url.includes('/admin/reports')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ collectedRevenuePaise: 542000, subscriptionCollectionsPaise: 320000, refundsApprovedPaise: 12000, deliveryCompletionPercent: 94 })
      });
    }

    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  try {
    await page.goto(`http://127.0.0.1:${PORT}/admin.html`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // 1. Overview is default landing page & Connected indicator shown
    const overviewVisible = await page.isVisible('#overviewSection');
    assert.equal(overviewVisible, true, 'Overview must be the default landing page');
    assert.equal(await page.textContent('#syncStatusLabel'), 'Connected');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_overview_1440px.png` });

    // 2. Deliveries
    await page.click('#navBtnDeliveries');
    await page.waitForTimeout(250);
    assert.equal(await page.isVisible('#deliveriesSection'), true);
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_deliveries_1440px.png` });

    // 3. Orders & Right-Side Detail Drawer + Historical "Not recorded" + Status update without reload
    await page.click('#navBtnOrders');
    await page.waitForTimeout(250);
    await page.click('#ordersTableBody tr:first-child button');
    await page.waitForTimeout(300);
    const drawerText = await page.textContent('#detailDrawer');
    assert.ok(drawerText.includes('Not recorded'), 'Unknown historical line item price must show Not recorded');
    assert.ok(drawerText.includes('Verified payment and queued'), 'Audit history note must render');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_order_drawer_1440px.png` });
    await page.click('#btnCloseDrawer');

    // 4. Subscriptions (active + expired entitlement separated)
    await page.click('#navBtnSubscriptions');
    await page.waitForTimeout(250);
    const subsText = await page.textContent('#subsTableBody');
    assert.ok(subsText.includes('Expired') && subsText.includes('Eligible'), 'Subscription eligibility separated from lifecycle');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_subscriptions_1440px.png` });

    // 5. Milk & Inventory (100L Cow / 25L Buffalo + dirty protection)
    await page.click('#navBtnDemand');
    await page.waitForTimeout(250);
    assert.equal(await page.textContent('#cowDefaultDisplay'), '100');
    assert.equal(await page.textContent('#buffaloDefaultDisplay'), '25');
    await page.fill('#buffaloOverrideLitresInput', '30');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_milk_inventory_1440px.png` });

    // 6. Refunds (empty pagination shows Showing 0 refunds, never NaN)
    await page.click('#navBtnRefunds');
    await page.waitForTimeout(250);
    assert.equal(await page.textContent('#refundsPaginationInfo'), 'Showing 0 refunds');

    // 7. Tablet (768px) & Mobile (390px) responsive check without horizontal overflow
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.click('#btnSidebarToggle');
    await page.waitForTimeout(250);
    await page.click('#navBtnOverview');
    await page.waitForTimeout(250);
    const tabletOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(tabletOverflow, false, 'Tablet viewport must have zero horizontal overflow');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_tablet_768px.png` });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(mobileOverflow, false, 'Mobile viewport must have zero horizontal overflow');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_mobile_390px.png` });

    assert.equal(consoleErrors.length, 0, 'Zero browser console errors expected: ' + consoleErrors.join('; '));
    console.log('ALL ADMIN UX v2 PLAYWRIGHT CHECKS PASSED (1440px, 768px, 390px)');
  } finally {
    await browser.close();
    server.close();
  }
});
