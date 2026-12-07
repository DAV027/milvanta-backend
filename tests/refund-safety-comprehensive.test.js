import {
  assertTestDatabaseConfigured,
  setupDisposableTestSchema,
  cleanupDisposableTestSchema
} from './helpers/testDbGuard.js';
import 'dotenv/config';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'milvanta_refund_safety_verify_jwt_secret_32_chars';
process.env.ADMIN_API_KEY = 'test_refund_safety_admin_key_12345';
process.env.RAZORPAY_KEY_ID = 'rzp_test_refund_safety';
process.env.RAZORPAY_KEY_SECRET = 'test_razorpay_secret_refund_safety_32';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test_razorpay_webhook_secret_refund_safety';

assertTestDatabaseConfigured();

const setup = await setupDisposableTestSchema();
const pool = setup.pool;

const { app, pool: serverPool, razorpay } = await import('../src/server.js');
const {
  normalizeRefundItems,
  calculateSelectedRefund,
  calculateOrderRefundEligibility,
  createOrderRefundRequest,
  approveRefundRequest,
  reconcileRefundRequest
} = await import('../src/services/refundService.js');
const {
  addDaysToYMD,
  formatDateYMD,
  derivePaidThroughDate,
  getSubscriptionCalendar
} = await import('../src/services/subscriptionService.js');

const digest = (v) => crypto.createHash('sha256').update(v).digest('hex');

function signWebhook(bodyObj, secret = process.env.RAZORPAY_WEBHOOK_SECRET) {
  const raw = JSON.stringify(bodyObj);
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, sig };
}

async function createUser({ fullName, phone, email, isAdmin = false }) {
  const { rows: [user] } = await pool.query(
    `INSERT INTO customers (full_name, phone, email, password_salt, password_hash, is_admin, email_verified, phone_verified_at)
     VALUES ($1, $2, $3, 'salt', 'hash', $4, TRUE, NOW())
     RETURNING id, email, is_admin`,
    [fullName, phone, email, isAdmin]
  );
  const token = app.jwt.sign({ sub: String(user.id), email: user.email, jti: crypto.randomUUID() });
  await pool.query(
    `INSERT INTO customer_sessions (token_hash, customer_id, csrf_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '30 days')`,
    [digest(token), user.id, digest(crypto.randomBytes(32).toString('hex'))]
  );
  return { user, token };
}

async function createOrderWithPayment({
  customerId,
  orderNumber,
  totalPaise = 100000,
  paymentStatus = 'paid',
  orderStatus = 'confirmed',
  items = [
    { productId: 101, name: 'Pure Cow Ghee 500ml', quantity: 1, packSize: '500ml', unitPricePaise: 60000, lineTotalPaise: 60000 },
    { productId: 102, name: 'Malai Paneer 400g', quantity: 2, packSize: '400g', unitPricePaise: 20000, lineTotalPaise: 40000 }
  ],
  captures = [{ razorpayOrderId: `order_${orderNumber}`, paymentId: `pay_${orderNumber}`, amountPaise: totalPaise, status: 'captured', currency: 'INR' }]
}) {
  const { rows: [order] } = await pool.query(
    `INSERT INTO customer_orders (
      order_number, customer_id, idempotency_key, address, items, subtotal_paise, delivery_charge_paise, total_paise, order_status, payment_status
    ) VALUES ($1, $2, $3,
      '{"recipient_name":"Test Customer","phone":"+919876543210","street":"123 Dairy Lane","city":"Hyderabad","pincode":"500001"}'::jsonb,
      $4::jsonb, $5, 0, $5, $6, $7)
    RETURNING id, order_number`,
    [orderNumber, customerId, `idem_${orderNumber}`, JSON.stringify(items), totalPaise, orderStatus, paymentStatus]
  );

  for (const cap of captures) {
    await pool.query(
      `INSERT INTO payment_orders (razorpay_order_id, razorpay_payment_id, amount_paise, currency, status, customer_order_id, items)
       VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb)`,
      [cap.razorpayOrderId, cap.paymentId, cap.amountPaise, cap.currency || 'INR', cap.status, order.id]
    );
  }
  return order;
}

describe('Milvanta Comprehensive Refund, Reconciliation & Date Boundary Verification', () => {
  let admin;
  let customerA;
  let customerB;
  let originalPaymentsFetch;
  let originalPaymentsRefund;
  let originalPaymentsFetchRefund;

  before(async () => {
    await app.ready();
    originalPaymentsFetch = razorpay?.payments?.fetch;
    originalPaymentsRefund = razorpay?.payments?.refund;
    originalPaymentsFetchRefund = razorpay?.payments?.fetchRefund;
    admin = await createUser({ fullName: 'Admin Operator', phone: '+919000000001', email: 'refund.admin@milvanta.in', isAdmin: true });
    customerA = await createUser({ fullName: 'Customer A', phone: '+919000000002', email: 'refund.a@milvanta.in', isAdmin: false });
    customerB = await createUser({ fullName: 'Customer B', phone: '+919000000003', email: 'refund.b@milvanta.in', isAdmin: false });
  });

  beforeEach(() => {
    delete process.env.ADMIN_REFUND_CREATE_ENABLED;
    delete process.env.ADMIN_REFUND_EXECUTION_ENABLED;
    if (razorpay?.payments) {
      razorpay.payments.fetch = originalPaymentsFetch;
      razorpay.payments.refund = originalPaymentsRefund;
      razorpay.payments.fetchRefund = originalPaymentsFetchRefund;
    }
  });

  after(async () => {
    if (razorpay?.payments) {
      razorpay.payments.fetch = originalPaymentsFetch;
      razorpay.payments.refund = originalPaymentsRefund;
      razorpay.payments.fetchRefund = originalPaymentsFetchRefund;
    }
    await app.close();
    await serverPool?.end().catch(() => {});
    await cleanupDisposableTestSchema(setup);
  });

  it('Phase 2 Date Math: Dec->Jan, Jan->Feb, leap years, month-end, IST midnight, and paid-through derivation', () => {
    assert.equal(addDaysToYMD('2026-12-31', 1), '2027-01-01');
    assert.equal(addDaysToYMD('2026-01-31', 1), '2026-02-01');
    assert.equal(addDaysToYMD('2024-02-28', 1), '2024-02-29'); // leap year
    assert.equal(addDaysToYMD('2024-02-29', 1), '2024-03-01');
    assert.equal(addDaysToYMD('2026-02-28', 1), '2026-03-01'); // non-leap year
    assert.equal(addDaysToYMD('2028-02-28', 1), '2028-02-29'); // leap year

    // IST midnight: 2026-12-31T18:30:00Z is 2027-01-01 00:00:00 IST
    assert.equal(formatDateYMD(new Date('2026-12-31T18:29:59Z')), '2026-12-31');
    assert.equal(formatDateYMD(new Date('2026-12-31T18:30:00Z')), '2027-01-01');

    assert.equal(
      derivePaidThroughDate({ startDate: '2026-12-15', cost_per_day_paise: 10000, total_amount_paise: 300000, paidCount: 1 }),
      '2027-01-13'
    );
  });

  it('Phase 5: Customer route forwards requestKey, replays idempotently, and preserves backward compatibility without requestKey', async () => {
    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_CUST_IDEM', totalPaise: 100000 });

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/orders/ORD_CUST_IDEM/refund-request',
      headers: { Authorization: `Bearer ${customerA.token}` },
      payload: { reasonCategory: 'damaged_item', selectedItems: [{ index: 1, quantity: 1 }], requestKey: 'cust_idem_key_001' }
    });
    assert.equal(first.statusCode, 201);
    const rfId = first.json().refundRequest.id;

    // Replay with identical requestKey -> 200 replayed, no duplicate row
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/orders/ORD_CUST_IDEM/refund-request',
      headers: { Authorization: `Bearer ${customerA.token}` },
      payload: { reasonCategory: 'damaged_item', selectedItems: [{ index: 1, quantity: 1 }], requestKey: 'cust_idem_key_001' }
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().refundRequest.id, rfId);

    const { rows: [cntRow] } = await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM refund_requests WHERE order_id = (SELECT id FROM customer_orders WHERE order_number = 'ORD_CUST_IDEM')"
    );
    assert.equal(cntRow.cnt, 1);

    // Backward compatibility without requestKey
    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_CUST_NOKEY', totalPaise: 60000 });
    const legacyCall = await app.inject({
      method: 'POST',
      url: '/api/v1/orders/ORD_CUST_NOKEY/refund-request',
      headers: { Authorization: `Bearer ${customerA.token}` },
      payload: { reasonCategory: 'other' }
    });
    assert.equal(legacyCall.statusCode, 201);
  });

  it('Phase 4: Approval-time live payment fetch, external amount_refunded check, lookup failure, and serialized multi-approvals', async () => {
    process.env.ADMIN_REFUND_EXECUTION_ENABLED = 'true';

    // 1. Gateway lookup failure blocks execution (502 payment_balance_unavailable)
    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_APPR_FETCHFAIL', totalPaise: 50000 });
    const rfFail = await createOrderRefundRequest(pool, {
      orderNumber: 'ORD_APPR_FETCHFAIL', customerId: customerA.user.id, reasonCategory: 'other', requestKey: 'k_fetchfail_1'
    });
    let refundCalled = false;
    razorpay.payments.fetch = async () => { throw new Error('Razorpay fetch down'); };
    razorpay.payments.refund = async () => { refundCalled = true; return {}; };
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${rfFail.refundRequest.id}/approve`,
      headers: { Authorization: `Bearer ${admin.token}` },
      payload: { approvedAmountPaise: 50000, adminNotes: 'Fetch fail check' }
    });
    assert.equal(failRes.statusCode, 502);
    assert.equal(failRes.json().error, 'payment_balance_unavailable');
    assert.equal(refundCalled, false);

    // 2. External refund on Razorpay (amount_refunded = 30000 on 50000 payment) blocks approving 50000
    razorpay.payments.fetch = async (pid) => ({
      id: pid, amount: 50000, amount_refunded: 30000, currency: 'INR', status: 'captured'
    });
    const overExtRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${rfFail.refundRequest.id}/approve`,
      headers: { Authorization: `Bearer ${admin.token}` },
      payload: { approvedAmountPaise: 50000, adminNotes: 'Exceeds remaining after external refund' }
    });
    assert.equal(overExtRes.statusCode, 409);
    assert.equal(overExtRes.json().error, 'refund_amount_exceeds_current_balance');
    assert.equal(refundCalled, false);

    // 3. Approving <= remaining live balance (20000) succeeds
    razorpay.payments.refund = async (pid, p) => ({
      id: 'rfnd_ext_bal_ok', payment_id: pid, amount: p.amount, currency: 'INR', status: 'processed'
    });
    const okExtRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${rfFail.refundRequest.id}/approve`,
      headers: { Authorization: `Bearer ${admin.token}` },
      payload: { approvedAmountPaise: 20000, adminNotes: 'Approve remaining 20000' }
    });
    assert.equal(okExtRes.statusCode, 200);
    assert.equal(okExtRes.json().status, 'processed');

    // 4. Ambiguous captured payments in DB block approval (409)
    await createOrderWithPayment({
      customerId: customerA.user.id,
      orderNumber: 'ORD_APPR_AMBIG',
      totalPaise: 50000,
      captures: [
        { razorpayOrderId: 'order_a1', paymentId: 'pay_a1', amountPaise: 50000, status: 'captured' },
        { razorpayOrderId: 'order_a2', paymentId: 'pay_a2', amountPaise: 50000, status: 'captured' }
      ]
    });
    const { rows: [ambigRf] } = await pool.query(
      `INSERT INTO refund_requests (
         request_number, request_type, customer_id, order_id, payment_id, idempotency_key,
         requested_amount_paise, calculated_eligible_amount_paise, currency, reason_category, status
       ) SELECT 'RF_AMBIG_APPR', 'order', customer_id, id, 'pay_a1', 'idem_ambig_appr', 50000, 50000, 'INR', 'other', 'pending'
         FROM customer_orders WHERE order_number = 'ORD_APPR_AMBIG'
       RETURNING id`
    );
    razorpay.payments.fetch = async (pid) => ({ id: pid, amount: 50000, amount_refunded: 0, currency: 'INR', status: 'captured' });
    const ambigRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${ambigRf.id}/approve`,
      headers: { Authorization: `Bearer ${admin.token}` },
      payload: { approvedAmountPaise: 50000, adminNotes: 'Must block ambiguous capture' }
    });
    assert.equal(ambigRes.statusCode, 409);

    // 5. Concurrent approvals serialized against one payment_id cannot over-refund
    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_SERIAL_PAY', totalPaise: 50000 });
    const { rows: serialRfs } = await pool.query(
      `INSERT INTO refund_requests (
         request_number, request_type, customer_id, order_id, payment_id, idempotency_key,
         requested_amount_paise, calculated_eligible_amount_paise, currency, reason_category, status
       )
       SELECT 'RF_SER_1', 'order', customer_id, id, 'pay_ORD_SERIAL_PAY', 'idem_ser_1', 25000, 50000, 'INR', 'other', 'pending' FROM customer_orders WHERE order_number = 'ORD_SERIAL_PAY'
       UNION ALL
       SELECT 'RF_SER_2', 'order', customer_id, id, 'pay_ORD_SERIAL_PAY', 'idem_ser_2', 25000, 50000, 'INR', 'other', 'pending' FROM customer_orders WHERE order_number = 'ORD_SERIAL_PAY'
       RETURNING id`
    );
    let rzpSerialRefunded = 0;
    let serialCounter = 0;
    razorpay.payments.fetch = async (pid) => ({
      id: pid, amount: 50000, amount_refunded: rzpSerialRefunded, currency: 'INR', status: 'captured'
    });
    razorpay.payments.refund = async (pid, p) => {
      serialCounter++;
      // Simulate this refund + external 10000 refund on gateway before next serialized check
      rzpSerialRefunded += p.amount + 10000;
      return { id: `rfnd_ser_${serialCounter}`, payment_id: pid, amount: p.amount, currency: 'INR', status: 'processed' };
    };
    const [s1, s2] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${serialRfs[0].id}/approve`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { approvedAmountPaise: 25000, adminNotes: 'S1' } }),
      app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${serialRfs[1].id}/approve`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { approvedAmountPaise: 25000, adminNotes: 'S2' } })
    ]);
    assert.deepEqual([s1.statusCode, s2.statusCode].sort(), [200, 409]);
    assert.equal(serialCounter, 1);
  });

  it('Phase 3 (1-18): Comprehensive operator-assisted refund reconciliation safety', async () => {
    process.env.ADMIN_REFUND_EXECUTION_ENABLED = 'true';
    let refundApiCalls = 0;
    razorpay.payments.refund = async () => {
      refundApiCalls++;
      throw new Error('Reconcile must NEVER call payments.refund');
    };

    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_RECON_1', totalPaise: 80000 });
    const req1 = await createOrderRefundRequest(pool, {
      orderNumber: 'ORD_RECON_1', customerId: customerA.user.id, reasonCategory: 'other', requestKey: 'k_recon_1'
    });
    const rfId = req1.refundRequest.id;
    const reqNum = req1.refundRequest.requestNumber;

    // 17. Unauthorized users cannot reconcile refunds (401 unauthenticated, 403 customer)
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, payload: { gatewayRefundId: 'rfnd_x' } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${customerA.token}` }, payload: { gatewayRefundId: 'rfnd_x' } })).statusCode, 403);

    // 15. In-progress protection: processing without failure_reason & < 5m blocks reconciliation (409 refund_execution_in_progress)
    await pool.query(
      "UPDATE refund_requests SET status = 'processing', approved_amount_paise = 80000, gateway_refund_id = NULL, failure_reason = NULL, reviewed_at = NOW() WHERE id = $1",
      [rfId]
    );
    const inProgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${rfId}/reconcile`,
      headers: { Authorization: `Bearer ${admin.token}` },
      payload: { gatewayRefundId: 'rfnd_uncertain_001' }
    });
    assert.equal(inProgRes.statusCode, 409);
    assert.equal(inProgRes.json().error, 'refund_execution_in_progress');

    // Mark uncertain with failure_reason (e.g. after timeout / DB error)
    await pool.query("UPDATE refund_requests SET failure_reason = 'Gateway result uncertain' WHERE id = $1", [rfId]);

    // 8. Invalid gatewayRefundId rejected (400)
    assert.equal((await app.inject({
      method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`,
      headers: { Authorization: `Bearer ${admin.token}` },
      payload: { gatewayRefundId: 'bad_id' }
    })).statusCode, 400);

    // 9. Payment ID mismatch rejected
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_uncertain_001', payment_id: 'pay_WRONG', amount: 80000, currency: 'INR', status: 'processed', receipt: reqNum });
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } })).json().error, 'gateway_refund_evidence_mismatch');

    // 10. Amount mismatch rejected
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_uncertain_001', payment_id: 'pay_ORD_RECON_1', amount: 79999, currency: 'INR', status: 'processed', receipt: reqNum });
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } })).json().error, 'gateway_refund_evidence_mismatch');

    // 11. Currency mismatch rejected
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_uncertain_001', payment_id: 'pay_ORD_RECON_1', amount: 80000, currency: 'USD', status: 'processed', receipt: reqNum });
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } })).json().error, 'gateway_refund_evidence_mismatch');

    // 12. Receipt mismatch rejected when linking previously unknown refund ID
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_uncertain_001', payment_id: 'pay_ORD_RECON_1', amount: 80000, currency: 'INR', status: 'processed', receipt: 'WRONG_RECEIPT' });
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } })).json().error, 'gateway_refund_evidence_mismatch');

    // 13. Gateway refund already linked to another request rejected
    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_RECON_OTHER', totalPaise: 40000 });
    await pool.query(
      `INSERT INTO refund_requests (
         request_number, request_type, customer_id, order_id, payment_id, idempotency_key,
         requested_amount_paise, calculated_eligible_amount_paise, approved_amount_paise,
         currency, reason_category, status, gateway_refund_id
       ) SELECT 'RF_OTHER_LINK', 'order', customer_id, id, 'pay_ORD_RECON_OTHER', 'idem_other_link', 40000, 40000, 40000, 'INR', 'other', 'processed', 'rfnd_already_used'
         FROM customer_orders WHERE order_number = 'ORD_RECON_OTHER'`
    );
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_already_used', payment_id: 'pay_ORD_RECON_1', amount: 80000, currency: 'INR', status: 'processed', receipt: reqNum });
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_already_used' } })).json().error, 'gateway_refund_already_linked');

    // 2. Gateway returns pending -> keeps processing, links gatewayRefundId
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_uncertain_001', payment_id: 'pay_ORD_RECON_1', amount: 80000, currency: 'INR', status: 'pending', receipt: reqNum });
    const pendRes = await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } });
    assert.equal(pendRes.statusCode, 200);
    assert.equal(pendRes.json().status, 'processing');

    // 8b. Incorrect gatewayRefundId when one is already linked -> gateway_refund_id_mismatch
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_different_999' } })).json().error, 'gateway_refund_id_mismatch');

    // 1 & 7. Gateway returns processed -> recovers uncertain request to processed & marks order refunded
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_uncertain_001', payment_id: 'pay_ORD_RECON_1', amount: 80000, currency: 'INR', status: 'processed', receipt: reqNum });
    const recRes = await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } });
    assert.equal(recRes.statusCode, 200);
    assert.equal(recRes.json().status, 'processed');
    const { rows: [ordRow] } = await pool.query("SELECT payment_status FROM customer_orders WHERE order_number = 'ORD_RECON_1'");
    assert.equal(ordRow.payment_status, 'refunded');

    // 14. Repeated reconciliation is idempotent
    const repRes = await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${rfId}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_uncertain_001' } });
    assert.equal(repRes.statusCode, 200);
    assert.equal(repRes.json().replayed, true);

    // 3. Gateway returns failed -> marks failed with failure_reason
    await createOrderWithPayment({ customerId: customerA.user.id, orderNumber: 'ORD_RECON_FAIL', totalPaise: 30000 });
    const reqFail = await createOrderRefundRequest(pool, { orderNumber: 'ORD_RECON_FAIL', customerId: customerA.user.id, reasonCategory: 'other', requestKey: 'k_recon_fail' });
    await pool.query("UPDATE refund_requests SET status = 'processing', approved_amount_paise = 30000, failure_reason = 'Uncertain' WHERE id = $1", [reqFail.refundRequest.id]);
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_fail_001', payment_id: 'pay_ORD_RECON_FAIL', amount: 30000, currency: 'INR', status: 'failed', receipt: reqFail.refundRequest.requestNumber });
    const failRec = await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${reqFail.refundRequest.id}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_fail_001' } });
    assert.equal(failRec.statusCode, 200);
    assert.equal(failRec.json().status, 'failed');

    // 18. Subscription reconciliation preserves paid delivery entitlement (days_delta = 0)
    const { rows: [sub] } = await pool.query(
      `INSERT INTO customer_subscriptions (
        customer_id, product_name, frequency, time_slot, quantity, quantity_num,
        cost_per_day_paise, status, next_delivery, plan_type, duration_label, total_amount_paise,
        razorpay_subscription_id, razorpay_plan_id, notes
      ) VALUES ($1, 'Pure Cow Milk', 'daily', 'morning', '500ml', 1, 10500, 'cancelled', 'Cancelled', 'prepaid', '1 Month', 315000, 'sub_recon_ent', 'plan_recon_ent', '{}'::jsonb)
      RETURNING id`,
      [customerA.user.id]
    );
    const { rows: [subRf] } = await pool.query(
      `INSERT INTO refund_requests (
        request_number, request_type, customer_id, subscription_id, payment_id, idempotency_key,
        requested_amount_paise, calculated_eligible_amount_paise, approved_amount_paise,
        currency, reason_category, status, failure_reason
      ) VALUES ('RF_SUB_REC_1', 'subscription', $1, $2, 'pay_sub_rec_1', 'idem_sub_rec_1', 210000, 210000, 210000, 'INR', 'other', 'processing', 'DB drop after refund')
      RETURNING id`,
      [customerA.user.id, sub.id]
    );
    razorpay.payments.fetchRefund = async () => ({ id: 'rfnd_sub_rec_1', payment_id: 'pay_sub_rec_1', amount: 210000, currency: 'INR', status: 'processed', receipt: 'RF_SUB_REC_1' });
    const subRec = await app.inject({ method: 'POST', url: `/api/v1/admin/refunds/${subRf.id}/reconcile`, headers: { Authorization: `Bearer ${admin.token}` }, payload: { gatewayRefundId: 'rfnd_sub_rec_1' } });
    assert.equal(subRec.statusCode, 200);
    assert.equal(subRec.json().status, 'processed');
    const { rows: ledgerRows } = await pool.query(
      "SELECT entry_type, days_delta, amount_paise FROM subscription_entitlement_ledger WHERE refund_request_id = $1 AND entry_type = 'refund_settled'",
      [subRf.id]
    );
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].days_delta, 0);
    assert.equal(ledgerRows[0].amount_paise, 210000);

    // 16. Reconciliation never called payments.refund()
    assert.equal(refundApiCalls, 0);
  });
});
