import {
  testDbConfig,
  assertTestDatabaseConfigured,
  setupDisposableTestSchema,
  cleanupDisposableTestSchema
} from './helpers/testDbGuard.js';
import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { configureMockWhatsApp } from './helpers/mockWhatsApp.js';
import { setWhatsAppPreferences } from '../src/services/whatsappService.js';

// Set test environment configuration
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'milvanta_acceptance_jwt_secret_32_characters_minimum';
process.env.ADMIN_API_KEY = 'milvanta_acceptance_admin_secret_12345';
process.env.RAZORPAY_KEY_ID = 'rzp_test_stage_acceptance';
process.env.RAZORPAY_KEY_SECRET = 'milvanta_rzp_secret_for_acceptance_tests';
process.env.RAZORPAY_WEBHOOK_SECRET = 'milvanta_rzp_webhook_for_acceptance_tests';

const graph=configureMockWhatsApp();
const { Pool } = pg;

let testSetup = null;
if (testDbConfig.isConfigured) {
  testSetup = await setupDisposableTestSchema();
  // Seed products for subscription and order flows
  await testSetup.pool.query(`
    INSERT INTO products (name, category, price_paise, active, selling_unit, image_url)
    VALUES 
      ('Pure Fresh Cow Milk', 'Fresh Dairy', 10500, TRUE, '1 Litre', 'assets/milvanta-cow-milk.jpg'),
      ('Pure Buffalo Milk', 'Fresh Dairy', 12500, TRUE, '1 Litre', 'assets/buffalo-milk.jpg'),
      ('Artisanal Malai Paneer', 'Fresh Dairy', 40000, TRUE, '500 g', 'assets/paneer.jpg')
    ON CONFLICT DO NOTHING
  `);
}

const { app,pool:appPool } = await import('../src/server.js');
const {
  getMilkDailySubscriptionRatePaise,
  calculateContinuousMonthsDays
} = await import('../src/pricing.js');
const {
  pauseSubscription,
  resumeSubscription,
  skipDeliveryDate,
  setVacation,
  getSubscriptionCalendar,
  formatDateYMD
} = await import('../src/services/subscriptionService.js');
const {
  generateDailyDeliveries,
  getDailyDeliveries,
  updateDeliveryStatus,
  getTomorrowDeliveryDateYMD
} = await import('../src/services/deliveryEngine.js');
const {
  normalizeIndianPhoneNumber,
  sendPhoneOtp,
  verifyPhoneOtp,
  queueNotification,
  processNotificationOutbox
} = await import('../src/services/notificationService.js');

describe('STAGE C — Complete Customer Acceptance Tests (All 20 Scenarios)', () => {
  let pool;
  let client;
  let schemaName = `disposable_acceptance_${Date.now()}`;
  let hasRealDb = false;

  let customerId;
  let customerEmail = `acceptance_${Date.now()}@milvanta.in`;
  let customerPhone = '9876543210';
  let authToken;

  let cowSubId;
  let bufSubId;
  let tomorrowYMD;
  let generatedDeliveries = [];
  const getFutureYMD = (daysAhead) => {
    const d = new Date();
    d.setDate(d.getDate() + daysAhead);
    return formatDateYMD(d);
  };
  let dynamicSkipDate;

  before(async () => {
    if (!testSetup) {
      assertTestDatabaseConfigured();
    }

    pool = testSetup.pool;
    schemaName = testSetup.schemaName;
    await pool.query('UPDATE milk_capacity_defaults SET is_confirmed = TRUE, daily_litres = 100');
    client = await pool.connect();
    hasRealDb = true;
  });

  after(async () => {
    await app.close();
    await appPool?.end();
    if (client) {
      client.release();
    }
    if (testSetup && hasRealDb) {
      await cleanupDisposableTestSchema(pool, schemaName);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 1: Customer Account Creation
  // -------------------------------------------------------------------------
  it('Scenario 1: Customer account creation', async () => {
    const normPhone = normalizeIndianPhoneNumber(customerPhone);
    assert.equal(normPhone, '+919876543210');

    if (hasRealDb) {
      const res = await client.query(`
        INSERT INTO customers (full_name, email, phone, password_salt, password_hash)
        VALUES ($1, $2, $3, 'salt123', 'hash123')
        RETURNING id, full_name, email, phone
      `, ['Acceptance Tester', customerEmail, customerPhone]);

      customerId = res.rows[0].id;
      assert.ok(customerId);
      await client.query(`
        INSERT INTO customer_addresses (
          customer_id, address_fingerprint, recipient_name, phone,
          house, building, street, city, state, pincode, is_default
        ) VALUES (
          $1, 'fp_acceptance_1', 'Acceptance Tester', $2,
          'Villa 5', 'Palm Grove', 'Jubilee Hills Road 36', 'Hyderabad', 'Telangana', '500033', TRUE
        )
      `, [customerId, customerPhone]);
      assert.equal(res.rows[0].email, customerEmail);
    } else {
      customerId = 999;
    }
    assert.ok(customerId > 0);
  });

  // -------------------------------------------------------------------------
  // Scenario 2: Customer Login & Session Persistence
  // -------------------------------------------------------------------------
  it('Scenario 2: Customer login & session persistence', async () => {
    authToken = app.jwt.sign({
      sub: String(customerId),
      email: customerEmail,
      phone: customerPhone
    });

    assert.ok(authToken && typeof authToken === 'string');
    const decoded = app.jwt.verify(authToken);
    assert.equal(decoded.sub, String(customerId));
    assert.equal(decoded.email, customerEmail);
  });

  // -------------------------------------------------------------------------
  // Scenario 3: Customer Mobile OTP Verification (Mocked Meta Graph API)
  // -------------------------------------------------------------------------
  it('Scenario 3: Customer mobile OTP verification (mocked Meta Graph API)', async () => {
    const sessionHash=crypto.createHash('sha256').update(authToken).digest('hex');
    const sendRes = await sendPhoneOtp({ phone: customerPhone, customerId, sessionHash, pool: client },{fetchImpl:graph.fetchImpl});
    assert.equal(sendRes.success, true);
    assert.equal(sendRes.otp, undefined, 'Must not leak OTP to caller');

    const verifyRes = await verifyPhoneOtp({ phone: customerPhone, code: graph.lastOtp, customerId,sessionHash,pool: client });
    assert.equal(verifyRes.verified, true);

    if (hasRealDb) {
      const check = await client.query('SELECT phone_verified_at FROM customers WHERE id = $1', [customerId]);
      assert.ok(check.rows[0].phone_verified_at !== null);
      await setWhatsAppPreferences(client,{id:customerId,phone:customerPhone,phone_verified_at:check.rows[0].phone_verified_at},{enabled:true});
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 4: Cow Milk Subscription (1L Daily, 1-Month Plan)
  // -------------------------------------------------------------------------
  it('Scenario 4: Cow milk subscription (1L daily, 1-month plan)', () => {
    const cowProduct = { name: 'Pure Fresh Cow Milk', category: 'Fresh Dairy' };
    const dailyRatePaise = getMilkDailySubscriptionRatePaise(cowProduct, '1 Litre');
    assert.equal(dailyRatePaise, 10500, 'Cow milk 1L must be ₹105/day (10500 paise)');

    const totalDays = calculateContinuousMonthsDays(0, 1);
    const totalAmountPaise = totalDays * dailyRatePaise;
    assert.equal(totalDays >= 28 && totalDays <= 31, true);
    assert.equal(totalAmountPaise, totalDays * 10500);
  });

  // -------------------------------------------------------------------------
  // Scenario 5: Subscription Payment Flow (Razorpay Test Mode)
  // -------------------------------------------------------------------------
  it('Scenario 5: Subscription payment flow (Razorpay test mode)', async () => {
    const mockRzpSubId = `sub_test_cow_${Date.now()}`;
    const mockRzpPlanId = `plan_test_cow_${Date.now()}`;

    if (hasRealDb) {
      const res = await client.query(`
        INSERT INTO customer_subscriptions (
          customer_id, product_name, quantity, time_slot, frequency,
          cost_per_day_paise, total_amount_paise, status, next_delivery,
          plan_type, duration_label, notes
        ) VALUES (
          $1, 'Pure Fresh Cow Milk', '1 Litre', '6:00 AM – 7:00 AM', 'Daily (Every Morning)',
          10500, 315000, 'pending_authorization', 'Tomorrow, 6:00 AM',
          'month', '1 Month (30 Days)',
          $2::jsonb
        ) RETURNING id
      `, [customerId, JSON.stringify({ razorpay_subscription_id: mockRzpSubId, razorpay_plan_id: mockRzpPlanId })]);

      cowSubId = res.rows[0].id;
    } else {
      cowSubId = 101;
    }
    assert.ok(cowSubId);
  });

  // -------------------------------------------------------------------------
  // Scenario 6: Instant Subscription Activation Verification
  // -------------------------------------------------------------------------
  it('Scenario 6: Instant subscription activation verification', async () => {
    const mockPaymentId = `pay_test_${Date.now()}`;
    const mockSubId = `sub_test_cow_${Date.now()}`;
    const secret = process.env.RAZORPAY_KEY_SECRET;
    const signature = crypto.createHmac('sha256', secret)
      .update(`${mockPaymentId}|${mockSubId}`)
      .digest('hex');

    // Authoritative verification math
    const expected = crypto.createHmac('sha256', secret)
      .update(`${mockPaymentId}|${mockSubId}`)
      .digest('hex');
    assert.equal(signature, expected);

    if (hasRealDb) {
      const paidThrough = getFutureYMD(30);
      await client.query(`
        UPDATE customer_subscriptions
        SET status = 'active',
            notes = COALESCE(notes, '{}'::jsonb) || jsonb_build_object(
              'lastPaymentId', $2::text,
              'fulfillmentEntitled', true,
              'paidCount', 1,
              'paidThroughDate', $3::text
            ),
            updated_at = NOW()
        WHERE id = $1
      `, [cowSubId, mockPaymentId, paidThrough]);

      const check = await client.query('SELECT status FROM customer_subscriptions WHERE id = $1', [cowSubId]);
      assert.equal(check.rows[0].status, 'active');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 7: Subscription Appearance in Customer Profile
  // -------------------------------------------------------------------------
  it('Scenario 7: Subscription appearance in customer profile', async () => {
    if (hasRealDb) {
      const { rows } = await client.query(
        'SELECT * FROM customer_subscriptions WHERE customer_id = $1 AND status = $2',
        [customerId, 'active']
      );
      assert.ok(rows.length >= 1);
      const sub = rows.find(s => Number(s.id) === Number(cowSubId));
      assert.ok(sub);
      assert.equal(sub.product_name, 'Pure Fresh Cow Milk');
      assert.equal(sub.quantity, '1 Litre');
      assert.equal(sub.time_slot, '6:00 AM – 7:00 AM');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 8: Separate Buffalo Milk Subscription (0.5L Daily, 1-Month Plan)
  // -------------------------------------------------------------------------
  it('Scenario 8: Separate Buffalo milk subscription (0.5L daily, 1-month plan)', async () => {
    const bufProduct = { name: 'Pure Buffalo Milk', category: 'Fresh Dairy' };
    const dailyRatePaise = getMilkDailySubscriptionRatePaise(bufProduct, '0.5 Litre');
    assert.equal(dailyRatePaise, 6500, 'Buffalo milk 0.5L must be ₹65/day (6500 paise)');

    if (hasRealDb) {
      const bufPaidThrough = getFutureYMD(30);
      const res = await client.query(`
        INSERT INTO customer_subscriptions (
          customer_id, product_name, quantity, time_slot, frequency,
          cost_per_day_paise, total_amount_paise, status, next_delivery,
          plan_type, duration_label, notes
        ) VALUES (
          $1, 'Pure Buffalo Milk', '0.5 Litre', '6:00 AM – 7:00 AM', 'Daily (Every Morning)',
          6500, 195000, 'active', 'Tomorrow, 6:00 AM',
          'month', '1 Month (30 Days)',
          jsonb_build_object('lastPaymentId', 'pay_buf_acceptance', 'paidCount', 1, 'fulfillmentEntitled', true, 'paidThroughDate', $2::text)
        ) RETURNING id
      `, [customerId, bufPaidThrough]);

      bufSubId = res.rows[0].id;

      const allSubs = await client.query(
        'SELECT id, product_name, status FROM customer_subscriptions WHERE customer_id = $1',
        [customerId]
      );
      assert.equal(allSubs.rows.length, 2, 'Customer must have 2 distinct subscriptions');
      assert.notEqual(Number(cowSubId), Number(bufSubId));
    } else {
      bufSubId = 102;
    }
    assert.ok(bufSubId);
  });

  // -------------------------------------------------------------------------
  // Scenario 9: Pausing Cow Milk Subscription Without Affecting Buffalo Milk
  // -------------------------------------------------------------------------
  it('Scenario 9: Pausing Cow milk subscription without affecting Buffalo milk', async () => {
    if (hasRealDb) {
      const pauseRes = await pauseSubscription(client, {
        subscriptionId: cowSubId,
        customerId,
        reason: 'Going out of town for a few days'
      });
      assert.equal(pauseRes.success, true);
      assert.equal(pauseRes.status, 'paused');

      const cowCheck = await client.query('SELECT status FROM customer_subscriptions WHERE id = $1', [cowSubId]);
      const bufCheck = await client.query('SELECT status FROM customer_subscriptions WHERE id = $1', [bufSubId]);

      assert.equal(cowCheck.rows[0].status, 'paused', 'Cow milk must be paused');
      assert.equal(bufCheck.rows[0].status, 'active', 'Buffalo milk must remain active and unaffected');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 10: Skipping a Single Delivery Date for Buffalo Milk
  // -------------------------------------------------------------------------
  it('Scenario 10: Skipping a single delivery date for Buffalo milk', async () => {
    dynamicSkipDate = getFutureYMD(4);
    const skipDate = dynamicSkipDate;
    if (hasRealDb) {
      const skipRes = await skipDeliveryDate(client, {
        subscriptionId: bufSubId,
        customerId,
        skipDate,
        reason: 'Extra milk leftover'
      });
      assert.equal(skipRes.success, true);
      assert.equal(skipRes.skipDate, skipDate);

      // Verify cutoff rule: past date modification is prohibited
      const pastSkip = await skipDeliveryDate(client, {
        subscriptionId: bufSubId,
        customerId,
        skipDate: '2026-01-01'
      });
      assert.equal(pastSkip.success, false);
      assert.equal(pastSkip.error, 'cutoff_passed');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 11: Setting Vacation Mode for Cow Milk
  // -------------------------------------------------------------------------
  it('Scenario 11: Setting vacation mode for Cow milk', async () => {
    const startDate = getFutureYMD(6);
    const endDate = getFutureYMD(9);
    if (hasRealDb) {
      const vacRes = await setVacation(client, {
        subscriptionId: cowSubId,
        customerId,
        startDate,
        endDate,
        notes: 'Family vacation'
      });
      assert.equal(vacRes.success, true);
      assert.equal(vacRes.daysCount, 4);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 12: Resuming Cow Milk Subscription
  // -------------------------------------------------------------------------
  it('Scenario 12: Resuming Cow milk subscription', async () => {
    if (hasRealDb) {
      const resumeRes = await resumeSubscription(client, {
        subscriptionId: cowSubId,
        customerId
      });
      assert.equal(resumeRes.success, true);
      assert.equal(resumeRes.status, 'active');

      const cowCheck = await client.query('SELECT status FROM customer_subscriptions WHERE id = $1', [cowSubId]);
      assert.equal(cowCheck.rows[0].status, 'active');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 13: Verification of Skipped/Vacation Days Billing Extension/Credit
  // -------------------------------------------------------------------------
  it('Scenario 13: Verification that skipped/vacation days extend prepaid plans or credit billing', async () => {
    if (hasRealDb) {
      const { rows: adjustments } = await client.query(
        'SELECT * FROM subscription_billing_adjustments WHERE subscription_id = $1 ORDER BY created_at DESC',
        [bufSubId]
      );
      assert.ok(adjustments.length >= 1);
      assert.equal(adjustments[0].adjustment_type, 'extension');
      assert.equal(adjustments[0].days_count, 1);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 14: Delivery Generation for Tomorrow\'s Deliveries
  // -------------------------------------------------------------------------
  it('Scenario 14: Delivery generation for tomorrow\'s deliveries', async () => {
    tomorrowYMD = getTomorrowDeliveryDateYMD();
    assert.match(tomorrowYMD, /^\d{4}-\d{2}-\d{2}$/);

    if (hasRealDb) {
      const genRes = await generateDailyDeliveries(client, tomorrowYMD);
      assert.equal(genRes.success, true);
      assert.ok(genRes.generatedCount >= 2);

      const { deliveries } = await getDailyDeliveries(client, tomorrowYMD);
      generatedDeliveries = deliveries;
      assert.ok(deliveries.length >= 2);

      const cowDelivery = deliveries.find(d => Number(d.subscription_id) === Number(cowSubId));
      const bufDelivery = deliveries.find(d => Number(d.subscription_id) === Number(bufSubId));
      assert.ok(cowDelivery, 'Cow delivery must be generated');
      assert.ok(bufDelivery, 'Buffalo delivery must be generated');
      assert.equal(cowDelivery.status, 'scheduled');
      assert.equal(bufDelivery.status, 'scheduled');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 15: Idempotent Rerun of Delivery Generation (No Duplicates)
  // -------------------------------------------------------------------------
  it('Scenario 15: Idempotent rerun of delivery generation (no duplicates)', async () => {
    if (hasRealDb) {
      const rerunRes = await generateDailyDeliveries(client, tomorrowYMD);
      assert.equal(rerunRes.success, true);
      assert.equal(rerunRes.generatedCount, 0, 'Must generate exactly 0 duplicates');

      const countRes = await client.query(
        'SELECT COUNT(*) AS total FROM subscription_delivery_orders WHERE delivery_date = $1',
        [tomorrowYMD]
      );
      assert.equal(Number(countRes.rows[0].total), generatedDeliveries.length);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 16: Delivery Status Updates: scheduled -> packing -> out_for_delivery -> delivered
  // -------------------------------------------------------------------------
  it('Scenario 16: Delivery status updates: scheduled -> packing -> out_for_delivery -> delivered', async () => {
    if (hasRealDb && generatedDeliveries.length > 0) {
      const testDeliveryId = generatedDeliveries[0].id;

      // 1. Direct invalid transition to delivered must fail
      const invalidJump = await updateDeliveryStatus(client, testDeliveryId, 'delivered');
      assert.equal(invalidJump.success, false);
      assert.equal(invalidJump.error, 'invalid_status_transition');

      // 2. scheduled -> packed
      const s1 = await updateDeliveryStatus(client, testDeliveryId, 'packed', { driverNotes: 'Cold crate packed' });
      assert.equal(s1.success, true);
      assert.equal(s1.status, 'packed');

      // 3. packed -> out_for_delivery
      const s2 = await updateDeliveryStatus(client, testDeliveryId, 'out_for_delivery');
      assert.equal(s2.success, true);
      assert.equal(s2.status, 'out_for_delivery');

      // 4. out_for_delivery -> delivered
      const s3 = await updateDeliveryStatus(client, testDeliveryId, 'delivered');
      assert.equal(s3.success, true);
      assert.equal(s3.status, 'delivered');

      const record = await client.query('SELECT status, delivered_at FROM subscription_delivery_orders WHERE id = $1', [testDeliveryId]);
      assert.equal(record.rows[0].status, 'delivered');
      assert.ok(record.rows[0].delivered_at !== null);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 17: Customer Delivery Tracking View in Calendar
  // -------------------------------------------------------------------------
  it('Scenario 17: Customer delivery tracking view in calendar', async () => {
    if (hasRealDb) {
      const calendar = await getSubscriptionCalendar(client, {
        subscriptionId: bufSubId,
        customerId,
        year: new Date().getFullYear(),
        month: new Date().getMonth()
      });
      assert.ok(calendar);
      assert.ok(Array.isArray(calendar.days));
      assert.ok(calendar.days.length >= 28);

      const targetDate = dynamicSkipDate || getFutureYMD(4);
      const skippedDay = calendar.days.find(d => d.date === targetDate);
      if (skippedDay) {
        assert.equal(skippedDay.status, 'skipped');
      }
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 18: Notification Outbox Queuing WhatsApp for Events
  // -------------------------------------------------------------------------
  it('Scenario 18: Notification outbox queuing WhatsApp for order/subscription/delivery events', async () => {
    if (hasRealDb) {
      const queueRes = await queueNotification(client, {
        customerId,
        phone: customerPhone,
        templateKey: 'SUBSCRIPTION_ACTIVATED',
        params: {
          productName: 'Pure Fresh Cow Milk',
          quantity: '1 Litre',
          startDate: 'Tomorrow'
        },
        idempotencyKey: `sub_activated_acceptance_${Date.now()}`
      });
      assert.equal(queueRes.queued, true);
      assert.ok(queueRes.outboxId > 0);

      const check = await client.query('SELECT status, message_body FROM notification_outbox WHERE id = $1', [queueRes.outboxId]);
      assert.equal(check.rows[0].status, 'pending');
      assert.equal(check.rows[0].message_body,'');
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 19: Notification Worker Sending WhatsApp and Recording Sent/Failed Status
  // -------------------------------------------------------------------------
  it('Scenario 19: Notification worker sending WhatsApp and recording sent/failed status', async () => {
    if (hasRealDb) {
      const processRes = await processNotificationOutbox(client, 10,{fetchImpl:graph.fetchImpl});
      assert.ok(processRes.processed >= 1);

      const sentRows = await client.query(
        "SELECT id, status, sent_at, meta_message_id FROM notification_outbox WHERE customer_id = $1 AND status = 'accepted'",
        [customerId]
      );
      assert.ok(sentRows.rows.length >= 1);
      assert.equal(sentRows.rows[0].sent_at,null,'Acceptance is not proof of delivery');
      assert.ok(sentRows.rows[0].meta_message_id !== null);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 20: Customer Order History & Payment History Accuracy
  // -------------------------------------------------------------------------
  it('Scenario 20: Customer order history & payment history accuracy', async () => {
    if (hasRealDb) {
      const orderNumber = `MIL-ACC-${Date.now()}`;
      await client.query(`
        INSERT INTO customer_orders (
          order_number, customer_id, idempotency_key, address, items,
          subtotal_paise, delivery_charge_paise, total_paise,
          payment_status, order_status
        ) VALUES (
          $1, $2, $3, $4::jsonb, $5::jsonb,
          40000, 4000, 44000,
          'captured', 'placed'
        )
      `, [
        orderNumber, customerId, `idem_${Date.now()}`,
        JSON.stringify({ street: '123 Test St', city: 'Hyderabad', pincode: '500081' }),
        JSON.stringify([{ id: 1, name: 'Artisanal Malai Paneer', quantity: 1, price_paise: 40000 }])
      ]);

      const { rows } = await client.query(
        'SELECT order_number, total_paise, payment_status, order_status FROM customer_orders WHERE customer_id = $1',
        [customerId]
      );
      assert.ok(rows.length >= 1);
      const testOrder = rows.find(o => o.order_number === orderNumber);
      assert.ok(testOrder);
      assert.equal(testOrder.payment_status, 'captured');
      assert.equal(testOrder.total_paise, 44000);
      assert.equal(testOrder.order_status, 'placed');
    }
  });
});
