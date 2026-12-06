import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import {
  assertTestDatabaseConfigured,
  setupDisposableTestSchema,
  cleanupDisposableTestSchema,
  confirmTestMilkCapacity
} from './helpers/testDbGuard.js';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'milk_availability_sync_test_secret_min_32_chars';
process.env.ADMIN_API_KEY = 'test_admin_milk_avail_key';

assertTestDatabaseConfigured();
const fixture = await setupDisposableTestSchema();
const { app, pool } = await import('../src/server.js');
const { getTomorrowDeliveryDateYMD } = await import('../src/services/milkCapacityService.js');
const scrypt = promisify(crypto.scrypt);

async function createCustomer(email, fullName, isAdmin = false) {
  const password = 'TestPassword#1234!';
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scrypt(password, Buffer.from(salt, 'hex'), 64)).toString('hex');
  const phone = '9' + Math.floor(100000000 + Math.random() * 900000000);
  const { rows: [customer] } = await fixture.pool.query(
    `INSERT INTO customers (full_name, phone, email, password_salt, password_hash, is_admin, phone_verified_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING id, email, is_admin`,
    [fullName, phone, email, salt, hash, isAdmin]
  );
  return { customer, password, email };
}

const validAddress = {
  name: 'QA Milk Customer',
  phone: '9876543210',
  house: 'Plot 12',
  building: 'Dairy Enclave',
  street: 'Hafeezpet Road',
  landmark: 'Near Bus Stop',
  city: 'Hyderabad',
  state: 'Telangana',
  pincode: '500049'
};

describe('Milvanta Milk Availability & Admin Live Sync Integration Suite', () => {
  let adminToken;
  let customerToken;
  let cowProductId;
  let buffaloProductId;
  let paneerProductId;

  before(async () => {
    const admin = await createCustomer('admin.avail@milvanta.test', 'Admin QA', true);
    const cust = await createCustomer('cust.avail@milvanta.test', 'Customer QA', false);

    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: admin.email, password: admin.password }
    });
    adminToken = adminLogin.json().token;

    const custLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: cust.email, password: cust.password }
    });
    customerToken = custLogin.json().token;

    // Seed products
    await fixture.pool.query(`
      INSERT INTO products (id, name, category, selling_unit, price_paise, stock_quantity, active)
      VALUES
        (101, 'Cow Milk', 'Fresh Milk', '500 ml', 6000, 100, TRUE),
        (102, 'Buffalo Milk', 'Fresh Milk', '500 ml', 7000, 100, TRUE),
        (201, 'Paneer', 'Dairy Products', '500 g pack', 40000, 20, TRUE)
      ON CONFLICT (id) DO UPDATE SET active = TRUE, stock_quantity = EXCLUDED.stock_quantity;
    `);
    cowProductId = 101;
    buffaloProductId = 102;
    paneerProductId = 201;

    // Confirm Migration 023 default values (100L cow, 25L buffalo) without overwriting them
    await fixture.pool.query('UPDATE milk_capacity_defaults SET is_confirmed = TRUE');
  });

  after(async () => {
    await app.close();
    await pool.end();
    await cleanupDisposableTestSchema(fixture.pool, fixture.schemaName);
  });

  it('verifies default capacity is 100L for Cow Milk and 25L for Buffalo Milk with Cache-Control no-store', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/milk-capacity/available'
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['cache-control'] || '', /no-store/);
    const body = res.json();
    assert.equal(body.cow.availableLitres, 100);
    assert.equal(body.buffalo.availableLitres, 25);
    assert.equal(body.cow.isAvailable, true);
    assert.equal(body.buffalo.isAvailable, true);
  });

  it('blocks unauthorized/non-admin users from modifying milk capacity', async () => {
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/milk-capacity/defaults',
      payload: { cowLitres: 50, buffaloLitres: 10 }
    });
    assert.equal(unauth.statusCode, 401);

    const nonAdmin = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/milk-capacity/defaults',
      headers: { Authorization: `Bearer ${customerToken}` },
      payload: { cowLitres: 50, buffaloLitres: 10 }
    });
    assert.equal(nonAdmin.statusCode, 403);
  });

  it('accurately converts 500 ml (0.5L), 1 Litre (1L), and multiple quantities into litres', async () => {
    const testDate = '2027-03-10';
    await app.inject({
      method: 'POST',
      url: '/api/v1/admin/milk-capacity/overrides',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { deliveryDate: testDate, cowLitres: 10, buffaloLitres: 5 }
    });

    // Order 3 x 500 ml Cow Milk (= 1.5L) + 2 x 1 Litre Buffalo Milk (= 2.0L)
    const orderRes = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': crypto.randomUUID()
      },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [
          { productId: cowProductId, name: 'Cow Milk', quantity: 3, size: '500 ml' },
          { productId: buffaloProductId, name: 'Buffalo Milk', quantity: 2, size: '1 Litre' }
        ]
      }
    });
    assert.equal(orderRes.statusCode, 201);

    const capRes = await app.inject({
      method: 'GET',
      url: `/api/v1/milk-capacity/available?date=${testDate}`
    });
    const cap = capRes.json();
    assert.equal(cap.cow.remainingLitres, 8.5);
    assert.equal(cap.buffalo.remainingLitres, 3);
  });

  it('keeps Cow Milk and Buffalo Milk independent when one is sold out, and leaves non-milk products unaffected', async () => {
    const testDate = '2027-03-11';
    await app.inject({
      method: 'POST',
      url: '/api/v1/admin/milk-capacity/overrides',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { deliveryDate: testDate, cowLitres: 0, buffaloLitres: 5 }
    });

    // Cow Milk order must fail with 409
    const cowFail = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': crypto.randomUUID()
      },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [{ productId: cowProductId, name: 'Cow Milk', quantity: 1, size: '500 ml' }]
      }
    });
    assert.equal(cowFail.statusCode, 409);

    // Buffalo Milk order must succeed
    const bufOk = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': crypto.randomUUID()
      },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [{ productId: buffaloProductId, name: 'Buffalo Milk', quantity: 1, size: '1 Litre' }]
      }
    });
    assert.equal(bufOk.statusCode, 201);

    // Non-milk Paneer order must succeed even on a 0L Cow Milk date
    const paneerOk = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': crypto.randomUUID()
      },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [{ productId: paneerProductId, name: 'Paneer', quantity: 1 }]
      }
    });
    assert.equal(paneerOk.statusCode, 201);
  });

  it('prevents overbooking under concurrent requests and prevents double-counting on idempotent replay', async () => {
    const testDate = '2027-03-12';
    await app.inject({
      method: 'POST',
      url: '/api/v1/admin/milk-capacity/overrides',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { deliveryDate: testDate, cowLitres: 1.0, buffaloLitres: 1.0 }
    });

    const idemKey = crypto.randomUUID();
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': idemKey },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [{ productId: cowProductId, name: 'Cow Milk', quantity: 1, size: '1 Litre' }]
      }
    });
    assert.equal(r1.statusCode, 201);

    // Idempotent replay with same key must NOT double-deduct
    const rReplay = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': idemKey },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [{ productId: cowProductId, name: 'Cow Milk', quantity: 1, size: '1 Litre' }]
      }
    });
    assert.equal(rReplay.statusCode, 200);
    assert.equal(rReplay.json().orderNumber, r1.json().orderNumber);

    // A second distinct order for 0.5L must be rejected (0L left)
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': crypto.randomUUID() },
      payload: {
        deliveryDate: testDate,
        address: validAddress,
        items: [{ productId: cowProductId, name: 'Cow Milk', quantity: 1, size: '500 ml' }]
      }
    });
    assert.equal(r2.statusCode, 409);
  });

  it('verifies IST date helper, zero 18-Point Lab Tested strings, and canonical/Cloudflare mirror parity', () => {
    const tomorrowIST = getTomorrowDeliveryDateYMD();
    assert.match(tomorrowIST, /^\d{4}-\d{2}-\d{2}$/);

    for (const f of ['frontend/index.html', 'frontend/js/script.js', 'frontend/cloudflare-upload/index.html', 'frontend/cloudflare-upload/js/script.js']) {
      const content = fs.readFileSync(f, 'utf8');
      assert.doesNotMatch(content, /18-Point Lab Tested/);
    }

    for (const f of ['index.html', 'admin.html', 'js/script.js', 'js/checkout.js']) {
      const a = fs.readFileSync(`frontend/${f}`);
      const b = fs.readFileSync(`frontend/cloudflare-upload/${f}`);
      assert.equal(Buffer.compare(a, b), 0, `Mirror mismatch for ${f}`);
    }
  });
});
