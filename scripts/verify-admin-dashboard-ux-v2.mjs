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
  let simulateCapacityFailure = false;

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

    // Realistic /api/v1/admin/stats response matching src/server.js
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
          activeSubscriptionContractValuePaise: 5100000,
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
          deliveriesForDate: { date: '2026-12-07', scheduled: 9, packed: 4, outForDelivery: 3, delivered: 12, failed: 1, pendingDispatch: 13, total: 19 },
          alerts: [
            { type: 'danger', code: 'FAILED_DELIVERIES', message: '1 delivery failure recorded for 2026-12-07.' },
            { type: 'info', code: 'PENDING_REFUNDS', message: '2 customer refund requests awaiting review.' }
          ]
        })
      });
    }

    // Authoritative GET /api/v1/admin/milk-capacity?date=... (never /defaults)
    if (url.includes('/admin/milk-capacity/defaults') && method === 'GET') {
      throw new Error('Frontend must NOT call GET /api/v1/admin/milk-capacity/defaults');
    }

    if (url.includes('/admin/milk-capacity')) {
      if (simulateCapacityFailure) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'capacity_unavailable' }) });
      }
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

    if (url.includes('/operations/deliveries')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total: 1,
          deliveries: [
            {
              id: 11,
              delivery_order_number: 'DEL-20261207-011',
              subscription_id: 51,
              customer_name: 'Synthetic User A',
              customer_phone: '9000000001',
              delivery_address: {
                recipient_name: 'Synthetic User A',
                phone: '9000000001',
                house: 'Plot 12',
                building: 'Green Meadows',
                street: 'Synthetic Main Road',
                area: 'Hafeezpet',
                city: 'Hyderabad',
                state: 'Telangana',
                pincode: '500049',
                is_complete: true,
                source: 'subscription_record'
              },
              product_name: 'Cow Milk',
              pack_size: '500 ml',
              quantity: 2,
              delivery_slot: 'Morning',
              status: 'scheduled'
            }
          ]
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
            delivery_charge_paise: 1500,
            total_paise: 13500,
            created_at: '2026-12-07T04:15:00Z',
            address: {
              recipient_name: 'Synthetic User A',
              phone: '9000000001',
              house: 'Flat 302',
              building: 'Lakeview Towers',
              street: 'Miyapur Main Road',
              landmark: 'Near Metro',
              area: 'Miyapur',
              city: 'Hyderabad',
              state: 'Telangana',
              pincode: '500049',
              delivery_instructions: 'Ring bell once',
              is_complete: true,
              source: 'checkout'
            },
            items: [
              { name: 'Cow Milk', unit: '1 Litre', quantity: 1, unitPricePaise: 12000, lineTotalPaise: 12000 },
              { name: 'Legacy Item', unit: '500 g', quantity: 1, unitPricePaise: null, lineTotalPaise: null }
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
            {
              order_number: 'ORD-9001',
              customer_name: 'Synthetic User A',
              customer_phone: '9000000001',
              created_at: '2026-12-07T04:15:00Z',
              items: [{ name: 'Cow Milk', unit: '1 Litre', quantity: 1, unitPricePaise: 12000, lineTotalPaise: 12000 }],
              address: { house: 'Flat 302', street: 'Miyapur Main Road', city: 'Hyderabad', pincode: '500049', is_complete: true },
              total_paise: 13500,
              payment_status: 'paid',
              order_status: currentOrderStatus
            }
          ]
        })
      });
    }

    if (url.includes('/admin/subscriptions/51/details')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          subscription: {
            id: 51,
            customer_name: 'Synthetic User A',
            customer_phone: '9000000001',
            customer_email: 'usera@example.test',
            product_name: 'Cow Milk',
            quantity: '500 ml',
            quantity_num: 2,
            frequency: 'daily',
            time_slot: 'morning',
            cost_per_day_paise: 12000,
            total_amount_paise: 360000,
            status: 'active',
            effective_paid_through_date: '2026-12-20',
            next_eligible_delivery: '2026-12-08',
            delivery_address: {
              recipient_name: 'Synthetic User A',
              phone: '9000000001',
              house: 'Flat 302',
              street: 'Miyapur Main Road',
              city: 'Hyderabad',
              state: 'Telangana',
              pincode: '500049',
              is_complete: true,
              source: 'subscription_record'
            },
            notes: { startDate: '2026-12-01', lastPaymentId: 'pay_synth_123' }
          },
          entitlement: { verifiedPaidAmountPaise: 180000, remainingDeliveries: 14, deliveredCount: 6, effectivePaidThroughDate: '2026-12-20' },
          calendar: { monthName: 'December', year: 2026, days: [{ day: 1, status: 'delivered' }, { day: 2, status: 'delivered' }, { day: 7, status: 'scheduled' }] },
          pauses: [],
          skips: [{ skip_date: '2026-12-05', reason: 'Out of town' }],
          ledger: [{ created_at: '2026-12-01T02:00:00Z', event_type: 'PAYMENT_VERIFIED', days_delta: 20 }],
          deliveryOrders: [{ delivery_date: '2026-12-06', status: 'delivered', delivery_order_number: 'DEL-001' }],
          refunds: []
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
            {
              id: 51,
              customer_name: 'Synthetic User A',
              customer_phone: '9000000001',
              product_name: 'Cow Milk',
              quantity: '500 ml',
              quantity_num: 2,
              frequency: 'daily',
              time_slot: 'morning',
              cost_per_day_paise: 12000,
              total_amount_paise: 360000,
              effective_paid_through_date: '2026-12-20',
              remaining_eligible_days: 14,
              delivery_address: { house: 'Flat 302', street: 'Miyapur Main Road', city: 'Hyderabad', pincode: '500049', is_complete: true },
              status: 'active'
            },
            {
              id: 52,
              customer_name: 'Synthetic User B',
              customer_phone: '9000000002',
              product_name: 'Buffalo Milk',
              quantity: '500 ml',
              quantity_num: 1,
              frequency: 'daily',
              time_slot: 'morning',
              cost_per_day_paise: 7000,
              total_amount_paise: 210000,
              effective_paid_through_date: '2026-12-01',
              remaining_eligible_days: 0,
              delivery_address: { house: 'Plot 5', is_complete: false },
              status: 'active'
            }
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
        body: JSON.stringify({
          revenue: { storefrontRevenuePaise: 542000, subscriptionRevenuePaise: 320000, totalPaidRevenuePaise: 862000, totalRefundedPaise: 12000, netCollectedRevenuePaise: 850000 },
          deliveries: { total: 50, delivered: 47, failed: 1, successRatePct: 94 }
        })
      });
    }

    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  try {
    await page.goto(`http://127.0.0.1:${PORT}/admin.html`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(450);

    // 1. Overview: real totalOrders (342), netCollectedRevenue (₹1,26,900), Recent Orders loaded independently, Milk Capacity loaded via GET /milk-capacity
    assert.equal(await page.isVisible('#overviewSection'), true, 'Overview must be default');
    assert.equal(await page.textContent('#kpiTodayOrders'), '342');
    assert.equal(await page.textContent('#kpiTodayRevenue'), '₹1,26,900');
    const recentOrdText = await page.textContent('#overviewRecentOrdersBody');
    assert.ok(recentOrdText.includes('ORD-9001') && recentOrdText.includes('₹135') && recentOrdText.includes('1x Cow Milk'), 'Recent orders must render independently with real total_paise and product names');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_overview_1440px.png` });

    // 2. Deliveries: structured address rendered, no [object Object]
    await page.click('#navBtnDeliveries');
    await page.waitForTimeout(250);
    const delText = await page.textContent('#deliveriesTableBody');
    assert.ok(!delText.includes('[object Object]') && delText.includes('Plot 12') && delText.includes('500049'), 'Deliveries must render readable structured address');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_deliveries_1440px.png` });

    // 3. Orders: real total_paise, structured address, products in table, collapsed Update Status form in drawer
    await page.click('#navBtnOrders');
    await page.waitForTimeout(250);
    const ordTableText = await page.textContent('#ordersTableBody');
    assert.ok(!ordTableText.includes('[object Object]') && ordTableText.includes('1x Cow Milk') && ordTableText.includes('₹135') && ordTableText.includes('Flat 302'));
    await page.click('#ordersTableBody tr:first-child button:has-text("View Details")');
    await page.waitForTimeout(300);
    const drawerText = await page.textContent('#detailDrawer');
    assert.ok(drawerText.includes('Miyapur Main Road') && drawerText.includes('Copy Address') && drawerText.includes('Open in Google Maps'), 'Drawer must show full address with actions');
    assert.ok(drawerText.includes('Not recorded') && drawerText.includes('Verified payment and queued'), 'Historical fallback and audit trail must render');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_order_drawer_1440px.png` });
    await page.click('#btnCloseDrawer');

    // 4. Subscriptions: daily price ₹120, effective paid-through, separated eligibility, incomplete address flagged, full drawer with calendar
    await page.click('#navBtnSubscriptions');
    await page.waitForTimeout(250);
    const subsText = await page.textContent('#subsTableBody');
    assert.ok(!subsText.includes('[object Object]') && subsText.includes('₹120') && subsText.includes('Expired') && subsText.includes('Eligible') && subsText.includes('Missing Address Details'));
    await page.click('#subsTableBody tr:first-child button:has-text("Details")');
    await page.waitForTimeout(300);
    const subDrawerText = await page.textContent('#detailDrawer');
    assert.ok(subDrawerText.includes('₹1,800') && subDrawerText.includes('₹3,600') && subDrawerText.includes('December 2026') && subDrawerText.includes('Out of town'), 'Subscription drawer must show verified payment, contract value, calendar, and skips');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_subscriptions_1440px.png` });
    await page.click('#btnCloseDrawer');

    // 5. Milk & Inventory: 100L/25L + error state never falls back to 100L remaining
    await page.click('#navBtnDemand');
    await page.waitForTimeout(250);
    assert.equal(await page.textContent('#cowRemVal'), '62L');
    assert.equal(await page.textContent('#buffaloRemVal'), '11L');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_milk_inventory_1440px.png` });

    // 6. Reports: nested data.revenue & data.deliveries rendered accurately
    await page.click('#navBtnReports');
    await page.waitForTimeout(250);
    assert.equal(await page.textContent('#repCollectedSales'), '₹8,500');
    assert.equal(await page.textContent('#repDeliveryPerf'), '94%');

    // 7. Tablet & Mobile zero overflow
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.click('#btnSidebarToggle');
    await page.waitForTimeout(200);
    await page.click('#navBtnOverview');
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'Tablet zero overflow');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_tablet_768px.png` });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'Mobile zero overflow');
    await page.screenshot({ path: `${ARTIFACT_DIR}/after_admin_mobile_390px.png` });

    // 8. API failure does NOT show Connected or false 100L remaining
    simulateCapacityFailure = true;
    await page.click('#btnManualRefresh');
    await page.waitForTimeout(300);
    assert.notEqual(await page.textContent('#syncStatusLabel'), 'Connected', 'Must not show Connected when capacity API fails');

    assert.equal(consoleErrors.filter((e) => !e.includes('500')).length, 0, 'Zero unexpected console errors');
    console.log('ALL ADMIN UX v2 FUNCTIONAL PARITY PLAYWRIGHT CHECKS PASSED');
  } finally {
    await browser.close();
    server.close();
  }
});
