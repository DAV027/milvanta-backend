/**
 * Milvanta Refund Management & Audit Service
 * Server-authoritative refund lifecycle for customer orders and subscriptions
 */

import crypto from 'node:crypto';
import { acquireClient } from './subscriptionService.js';

export const VALID_REFUND_REASONS = [
  'cancellation',
  'damaged_item',
  'wrong_item',
  'missing_item',
  'non_delivery',
  'quality_issue',
  'other'
];

/**
 * Generate unique human-readable refund request reference
 */
export function generateRefundRequestNumber(type = 'ord') {
  const prefix = type === 'sub' ? 'REF-SUB' : 'REF-ORD';
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${timestamp}-${random}`;
}

export function normalizeRefundItems(raw) {
  if (!Array.isArray(raw)) return [];
  const integer = v => v != null && v !== '' && typeof v !== 'boolean' && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null;
  return raw.map((entry,index) => {
    const item = entry && typeof entry === 'object' ? entry : {};
    const quantity=integer(item.quantity);
    const explicitLine=integer(item.lineTotalPaise ?? item.line_total_paise);
    const legacyRupees=typeof item.price === 'number' && Number.isFinite(item.price) ? integer(Math.round(item.price*100)) : null;
    const unit=integer(item.unitPricePaise ?? item.unit_price_paise ?? item.pricePaise) ?? legacyRupees ?? (quantity>0 && explicitLine!==null && explicitLine%quantity===0 ? explicitLine/quantity : null);
    const computed=unit!==null && quantity>0 ? integer(unit*quantity) : null;
    const valid=computed!==null && (explicitLine===null || explicitLine===computed);
    return {index,productId:item.productId ?? item.product_id ?? item.id ?? null,name:item.name ?? item.productName ?? item.product_name ?? 'Item',quantity,packSize:item.unit ?? item.packSize ?? item.pack_size ?? item.size ?? null,pricePaise:valid?unit:null,totalPaise:valid?computed:null};
  });
}

export function calculateSelectedRefund(items, selected, maximum) {
  if (selected == null) return {amount:maximum,items};
  if (!Array.isArray(selected) || selected.length===0) return {error:'invalid_refund_items'};
  const used=new Set(); const picked=[]; let sum=0;
  for(const sel of selected){
    if(!sel || typeof sel!=='object') return {error:'invalid_refund_items'};
    const product=sel.productId ?? sel.product_id;
    let candidates=sel.index!=null ? items.filter(i=>String(i.index)===String(sel.index)) : product!=null ? items.filter(i=>String(i.productId)===String(product)) : [];
    if(candidates.length!==1) return {error:'invalid_refund_items'};
    const i=candidates[0], q=Number(sel.quantity);
    if ((product!=null && String(product)!==String(i.productId)) || used.has(i.index) || !Number.isSafeInteger(q) || q<=0 || q>i.quantity || i.pricePaise===null || i.pricePaise<=0) return {error:'invalid_refund_items'};
    used.add(i.index);
    const amount=i.pricePaise*q;
    if(!Number.isSafeInteger(amount) || !Number.isSafeInteger(sum+amount)) return {error:'invalid_refund_amount'};
    sum+=amount; picked.push({...i,quantity:q,totalPaise:amount});
  }
  return sum>0 && sum<=maximum ? {amount:sum,items:picked} : {error:'refund_amount_exceeds_available'};
}

/**
 * Calculate refund eligibility for a customer order
 */
export async function calculateOrderRefundEligibility(poolOrClient, { orderNumber, customerId }) {
  const { client, release } = await acquireClient(poolOrClient);
  try {
    const { rows: orderRows } = await client.query(
      `SELECT co.*
       FROM customer_orders co
       WHERE co.order_number = $1 AND co.customer_id = $2`,
      [orderNumber, customerId]
    );

    if (orderRows.length === 0) {
      return { eligible: false, error: 'order_not_found', statusCode: 404 };
    }

    const order = orderRows[0];
    const totalPaise = Number(order.total_paise) || 0;

    // Check payment status
    if (order.payment_status !== 'paid') {
      return {
        eligible: false,
        orderNumber: order.order_number,
        error: 'order_not_paid',
        message: 'Only successfully paid orders are eligible for refunds.',
        statusCode: 400
      };
    }

    const { rows: captures } = await client.query(
      `SELECT razorpay_payment_id, amount_paise FROM payment_orders
       WHERE (customer_order_id = $1 OR (customer_order_id IS NULL AND razorpay_order_id = $2))
       AND status = 'captured' AND currency = 'INR' AND amount_paise = $3
       AND razorpay_payment_id IS NOT NULL`,
      [order.id, order.razorpay_order_id ?? null, totalPaise]
    );
    if (captures.length !== 1 || !captures[0].razorpay_payment_id.startsWith('pay_')) {
      return { eligible: false, error: 'payment_evidence_review_required', statusCode: 409,
        message: 'A unique matching captured payment is required.' };
    }
    const paymentId = captures[0].razorpay_payment_id;

    // Previous refunds on this order
    const { rows: refundStats } = await client.query(
      `SELECT 
         COALESCE(SUM(approved_amount_paise) FILTER (WHERE status = 'processed'), 0)::int as refunded_amount_paise,
         COALESCE(SUM(CASE WHEN status = 'pending' THEN requested_amount_paise
                           ELSE COALESCE(approved_amount_paise, requested_amount_paise) END)
                  FILTER (WHERE status IN ('pending', 'approved', 'processing')), 0)::int as pending_refund_paise
       FROM refund_requests
       WHERE order_id = $1 OR payment_id = $2`,
      [order.id, paymentId]
    );

    const refundedPaise = refundStats[0]?.refunded_amount_paise || 0;
    const pendingPaise = refundStats[0]?.pending_refund_paise || 0;
    const maxRefundablePaise = Math.max(0, totalPaise - refundedPaise - pendingPaise);

    // Normalize order items
    let rawItems = [];
    if (Array.isArray(order.items)) {
      rawItems = order.items;
    } else if (typeof order.items === 'string') {
      try { rawItems = JSON.parse(order.items); } catch {}
    }

    const items = normalizeRefundItems(rawItems);

    return {
      eligible: maxRefundablePaise > 0,
      orderId: order.id,
      orderNumber: order.order_number,
      orderStatus: order.order_status,
      paymentStatus: order.payment_status,
      paymentId,
      totalPaise,
      totalAmount: totalPaise / 100,
      refundedPaise,
      refundedAmount: refundedPaise / 100,
      pendingPaise,
      pendingAmount: pendingPaise / 100,
      maxRefundablePaise,
      maxRefundableAmount: maxRefundablePaise / 100,
      items,
      createdAt: order.created_at
    };
  } finally {
    release();
  }
}

/**
 * Submit an order refund request with optional line-item selection
 */
export async function createOrderRefundRequest(poolOrClient, {
  orderNumber,
  customerId,
  reasonCategory,
  reasonDetail = null,
  customerNotes = null,
  selectedItems = null,
  adminId = null,
  adminNotes = null,
  requestKey = null
}) {
  if (!VALID_REFUND_REASONS.includes(reasonCategory)) {
    return {
      success: false,
      error: 'invalid_reason_category',
      message: `Valid reasons: ${VALID_REFUND_REASONS.join(', ')}`,
      statusCode: 400
    };
  }

  const { client, release } = await acquireClient(poolOrClient);
  try {
    await client.query('BEGIN');

    // Serialize all request creation for the same order before computing the balance.
    const { rows: lockedOrders } = await client.query(
      'SELECT id FROM customer_orders WHERE order_number = $1 AND customer_id = $2 FOR UPDATE',
      [orderNumber, customerId]
    );
    if (!lockedOrders.length) {
      await client.query('ROLLBACK');
      return { success:false, error:'order_not_found', statusCode:404 };
    }
    if (requestKey != null && (typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestKey))) {
      await client.query('ROLLBACK');
      return { success:false, error:'invalid_request_key', statusCode:400 };
    }
    const idempotencyKey = requestKey
      ? 'ord_ref_' + crypto.createHash('sha256').update(JSON.stringify([lockedOrders[0].id, adminId ?? 'customer', requestKey])).digest('hex')
      : 'ord_ref_' + crypto.randomUUID();
    if (requestKey) {
      const { rows: existing } = await client.query('SELECT id, request_number, order_number, requested_amount_paise, status, reason_category, created_at FROM refund_requests WHERE idempotency_key = $1', [idempotencyKey]);
      if (existing.length) {
        const r = existing[0];
        await client.query('COMMIT');
        return { success:true, replayed:true, refundRequest:{ id:r.id, requestNumber:r.request_number, orderNumber:r.order_number, requestedAmount:r.requested_amount_paise/100, requestedAmountPaise:r.requested_amount_paise, status:r.status, reasonCategory:r.reason_category, createdAt:r.created_at } };
      }
    }
    const eligibility = await calculateOrderRefundEligibility(client, { orderNumber, customerId });
    if (!eligibility.eligible) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: eligibility.error || 'not_eligible_for_refund',
        message: eligibility.message || 'This order has no refundable balance.',
        statusCode: eligibility.statusCode || 400
      };
    }

    if (eligibility.pendingPaise > 0) {
      await client.query('ROLLBACK');
      return { success:false, error:'refund_already_pending', statusCode:409, message:'Resolve the existing refund request first.' };
    }
    // Conservative: after an earlier settled refund, item-level history needs review
    // before a second partial item refund. A full remaining-balance request is still bounded.
    if (selectedItems != null && eligibility.refundedPaise > 0) {
      await client.query('ROLLBACK');
      return { success:false, error:'partial_refund_review_required', statusCode:409 };
    }
    const selection = calculateSelectedRefund(eligibility.items, selectedItems, eligibility.maxRefundablePaise);
    if (selection.error || !Number.isSafeInteger(selection.amount) || selection.amount <= 0) {
      await client.query('ROLLBACK');
      return { success:false, error:selection.error || 'invalid_refund_amount', statusCode:400 };
    }
    const requestedAmountPaise = selection.amount;
    const itemsPayload = selection.items;
    const requestNumber = generateRefundRequestNumber('ord');

    const { rows: refundRows } = await client.query(
      `INSERT INTO refund_requests (
        request_number, request_type, customer_id, order_id, order_number,
        payment_id, requested_amount_paise, calculated_eligible_amount_paise,
        currency, reason_category, reason_detail, customer_notes,
        items_payload, status, idempotency_key
      ) VALUES ($1, 'order', $2, $3, $4, $5, $6, $7, 'INR', $8, $9, $10, $11::jsonb, 'pending', $12)
      RETURNING *`,
      [
        requestNumber, customerId, eligibility.orderId, eligibility.orderNumber,
        eligibility.paymentId, requestedAmountPaise, eligibility.maxRefundablePaise,
        reasonCategory, reasonDetail, customerNotes, JSON.stringify(itemsPayload), idempotencyKey
      ]
    );

    const refund = refundRows[0];
    if (adminId != null) {
      await client.query('UPDATE refund_requests SET admin_notes = $2 WHERE id = $1', [refund.id, adminNotes]);
    }

    // Record audit trail
    await client.query(
      `INSERT INTO refund_request_history (refund_request_id, previous_status, new_status, actor_type, actor_id, note)
       VALUES ($1, NULL, 'pending', $2, $3, $4)`,
      [refund.id, adminId == null ? 'customer' : 'admin', adminId ?? customerId,
        adminId == null ? 'Order refund request submitted by customer' : 'Order refund request submitted by administrator']
    );

    await client.query('COMMIT');

    return {
      success: true,
      refundRequest: {
        id: refund.id,
        requestNumber: refund.request_number,
        orderNumber: eligibility.orderNumber,
        requestedAmount: refund.requested_amount_paise / 100,
        requestedAmountPaise: refund.requested_amount_paise,
        status: refund.status,
        reasonCategory: refund.reason_category,
        createdAt: refund.created_at
      },
      message: `Refund request #${refund.request_number} for ₹${refund.requested_amount_paise / 100} has been submitted for admin approval.`
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    release();
  }
}

/**
 * List refund requests for admin dashboard
 */
export async function listAdminRefundRequests(poolOrClient, { status = null, requestType = null, limit = 50, offset = 0 } = {}) {
  const { client, release } = await acquireClient(poolOrClient);
  try {
    const params = [];
    const conditions = [];

    if (status && status !== 'all') {
      params.push(status);
      conditions.push(`rr.status = $${params.length}`);
    }

    if (requestType && requestType !== 'all') {
      params.push(requestType);
      conditions.push(`rr.request_type = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const parsedLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 50)));
    const parsedOffset = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Number(offset) || 0)));
    params.push(parsedLimit);
    const limitParam = `$${params.length}`;
    params.push(parsedOffset);
    const offsetParam = `$${params.length}`;

    const { rows } = await client.query(
      `SELECT 
         rr.*,
         c.full_name as customer_name,
         c.phone as customer_phone,
         c.email as customer_email,
         reviewer.full_name as reviewer_name
       FROM refund_requests rr
       JOIN customers c ON c.id = rr.customer_id
       LEFT JOIN customers reviewer ON reviewer.id = rr.reviewed_by
       ${whereClause}
       ORDER BY rr.created_at DESC, rr.id DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      params
    );

    const { rows: countRows } = await client.query(
      `SELECT 
         COUNT(*)::int as total_count,
         COUNT(*) FILTER (WHERE status = 'pending')::int as pending_count,
         COUNT(*) FILTER (WHERE status IN ('approved', 'processed'))::int as processed_count,
         COUNT(*) FILTER (WHERE status = 'rejected')::int as rejected_count,
         COALESCE(SUM(approved_amount_paise) FILTER (WHERE status IN ('approved', 'processed')), 0)::bigint as total_refunded_paise
       FROM refund_requests`
    );

    const { rows: filteredCount } = await client.query(
      `SELECT COUNT(*)::int AS total
       FROM refund_requests rr JOIN customers c ON c.id = rr.customer_id
       ${whereClause}`,
      params.slice(0, -2)
    );
    return {
      total: Number(filteredCount[0].total),
      limit: parsedLimit,
      offset: parsedOffset,
      requests: rows.map(r => ({
        id: r.id,
        requestNumber: r.request_number,
        requestType: r.request_type,
        customerId: r.customer_id,
        customerName: r.customer_name,
        customerPhone: r.customer_phone,
        customerEmail: r.customer_email,
        subscriptionId: r.subscription_id,
        orderId: r.order_id,
        orderNumber: r.order_number,
        paymentId: r.payment_id,
        gatewaySubscriptionId: r.gateway_subscription_id,
        requestedAmountPaise: r.requested_amount_paise,
        requestedAmount: r.requested_amount_paise / 100,
        approvedAmountPaise: r.approved_amount_paise,
        approvedAmount: r.approved_amount_paise ? r.approved_amount_paise / 100 : null,
        calculatedEligiblePaise: r.calculated_eligible_amount_paise,
        currency: r.currency,
        reasonCategory: r.reason_category,
        reasonDetail: r.reason_detail,
        customerNotes: r.customer_notes,
        itemsPayload: r.items_payload,
        status: r.status,
        adminNotes: r.admin_notes,
        reviewedBy: r.reviewed_by,
        reviewerName: r.reviewer_name,
        reviewedAt: r.reviewed_at,
        gatewayRefundId: r.gateway_refund_id,
        failureReason: r.failure_reason,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      })),
      stats: countRows[0] || {}
    };
  } finally {
    release();
  }
}

/**
 * Admin approves a refund request and initiates gateway refund
 */
export async function approveRefundRequest(poolOrClient, {
  refundRequestId,
  adminId,
  approvedAmountPaise = null,
  adminNotes = null,
  razorpayClient = null
}) {
  const { client, release } = await acquireClient(poolOrClient);
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT * FROM refund_requests WHERE id = $1 FOR UPDATE`,
      [refundRequestId]
    );

    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'refund_request_not_found', statusCode: 404 };
    }

    const req = rows[0];

    if (req.status !== 'pending') {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'already_reviewed',
        message: `Refund request is already in '${req.status}' state.`,
        statusCode: 400
      };
    }

    const effectiveApprovedPaise = approvedAmountPaise == null ? req.requested_amount_paise : Number(approvedAmountPaise);
    if (!Number.isSafeInteger(effectiveApprovedPaise) || effectiveApprovedPaise <= 0 ||
        effectiveApprovedPaise > req.requested_amount_paise || effectiveApprovedPaise > req.calculated_eligible_amount_paise) {
      await client.query('ROLLBACK');
      return { success:false, error:'invalid_approved_amount', statusCode:400 };
    }
    if (!razorpayClient || !req.payment_id?.startsWith('pay_')) {
      await client.query('ROLLBACK');
      return { success:false, error:'verified_gateway_required', statusCode:409 };
    }
    // Serialize approvals sharing a payment, even when the requests have different IDs.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['refund:' + req.payment_id]);
    // Verify the live gateway balance, not just the historical request snapshot.
    let gatewayPayment;
    try {
      gatewayPayment = await razorpayClient.payments.fetch(req.payment_id);
    } catch {
      await client.query('ROLLBACK');
      return { success:false, error:'payment_balance_unavailable', statusCode:502 };
    }
    const amount = gatewayPayment?.amount;
    const gatewayRefunded = gatewayPayment?.amount_refunded;
    if (gatewayPayment?.id !== req.payment_id || gatewayPayment.currency !== req.currency ||
        gatewayPayment.status !== 'captured' || !Number.isSafeInteger(amount) || amount <= 0 ||
        !Number.isSafeInteger(gatewayRefunded) || gatewayRefunded < 0 || gatewayRefunded > amount) {
      await client.query('ROLLBACK');
      return { success:false, error:'payment_balance_review_required', statusCode:409 };
    }
    if (req.order_id) {
      const { rows: orders } = await client.query(
        `SELECT co.total_paise,po.razorpay_payment_id FROM customer_orders co
           JOIN payment_orders po ON (po.customer_order_id=co.id OR
             (po.customer_order_id IS NULL AND po.razorpay_order_id=co.razorpay_order_id))
          WHERE co.id=$1 AND co.customer_id=$2 AND co.payment_status='paid'
            AND po.razorpay_payment_id IS NOT NULL AND po.status='captured' AND po.currency=$3
            AND po.amount_paise=co.total_paise`,
        [req.order_id, req.customer_id, req.currency]
      );
      if (orders.length !== 1 || orders[0].razorpay_payment_id !== req.payment_id || Number(orders[0].total_paise) !== amount) {
        await client.query('ROLLBACK');
        return { success:false, error:'payment_balance_review_required', statusCode:409 };
      }
    }
    const { rows: [balance] } = await client.query(
      `SELECT COALESCE(SUM(approved_amount_paise) FILTER (WHERE status='processed'),0) AS settled,
              COALESCE(SUM(CASE WHEN status='pending' THEN requested_amount_paise
                 ELSE COALESCE(approved_amount_paise,requested_amount_paise) END)
                 FILTER (WHERE status IN ('pending','approved','processing')),0) AS reserved
         FROM refund_requests WHERE payment_id=$1 AND id<>$2`,
      [req.payment_id, req.id]
    );
    const localSettled = Number(balance.settled);
    const localReserved = Number(balance.reserved);
    // Conservative if an external refund has not yet been imported; do not release reservations.
    const available = amount - gatewayRefunded - localReserved;
    if (!Number.isSafeInteger(localSettled) || localSettled > gatewayRefunded ||
        !Number.isSafeInteger(localReserved) || !Number.isSafeInteger(available) || effectiveApprovedPaise > available) {
      await client.query('ROLLBACK');
      return { success:false, error:'refund_amount_exceeds_current_balance', statusCode:409 };
    }
    // Commit the intent before invoking the external gateway. A crash or uncertain
    // gateway response leaves a processing request, which must be reconciled manually.
    await client.query(
      `UPDATE refund_requests SET status='processing', approved_amount_paise=$2, admin_notes=$3,
        reviewed_by=$4, reviewed_at=NOW(), updated_at=NOW() WHERE id=$1`,
      [refundRequestId, effectiveApprovedPaise, adminNotes, adminId]
    );
    await client.query(
      `INSERT INTO refund_request_history (refund_request_id,previous_status,new_status,actor_type,actor_id,note)
        VALUES ($1,'pending','processing','admin',$2,'Refund execution reserved')`,
      [refundRequestId,adminId]
    );
    await client.query('COMMIT');

    let gatewayRefundId = null;
    let gatewayResponse = null;

    // Execute Razorpay refund if live payment id exists and client supplied
    if (razorpayClient && req.payment_id && typeof req.payment_id === 'string' && req.payment_id.startsWith('pay_')) {
      try {
        const refundRes = await razorpayClient.payments.refund(req.payment_id, {
          amount: effectiveApprovedPaise,
          notes: {
            requestNumber: req.request_number,
            adminId: String(adminId),
            reason: req.reason_category
          },
          receipt: req.request_number
        });
        if (!refundRes?.id || refundRes.payment_id !== req.payment_id ||
            refundRes.amount !== effectiveApprovedPaise || refundRes.currency !== 'INR') {
          throw new Error('Unexpected gateway refund response; reconciliation required');
        }
        gatewayRefundId = refundRes.id;
        gatewayResponse = refundRes;
      } catch (gwErr) {
        const errorMsg = 'Gateway result uncertain; verify in Razorpay before taking further action.';
        await client.query('BEGIN');
        await client.query(
          `UPDATE refund_requests SET failure_reason=$2,updated_at=NOW()
            WHERE id=$1 AND status='processing'`, [refundRequestId,errorMsg]
        );
        await client.query('COMMIT');
        return { success:false, error:'refund_reconciliation_required', message:errorMsg, statusCode:502 };
      }
    }

    const newStatus = gatewayResponse?.status === 'processed' ? 'processed'
      : gatewayResponse?.status === 'failed' ? 'failed' : 'processing';
    await client.query('BEGIN');
    const { rows: [current] } = await client.query('SELECT status,gateway_refund_id FROM refund_requests WHERE id=$1 FOR UPDATE',[refundRequestId]);
    if (current?.status !== 'processing' || (current.gateway_refund_id && current.gateway_refund_id !== gatewayRefundId)) {
      await client.query('ROLLBACK');
      return { success:false,error:'refund_reconciliation_required',statusCode:409 };
    }
    await client.query(
      `UPDATE refund_requests
       SET status = $2,
           approved_amount_paise = $3,
           admin_notes = $4,
           reviewed_by = $5,
           reviewed_at = NOW(),
           gateway_refund_id = $6,
           gateway_response = $7::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [refundRequestId, newStatus, effectiveApprovedPaise, adminNotes, adminId, gatewayRefundId, JSON.stringify(gatewayResponse || {})]
    );

    // Record audit history
    await client.query(
      `INSERT INTO refund_request_history (refund_request_id, previous_status, new_status, actor_type, actor_id, note, payload)
       VALUES ($1, 'processing', $2, 'admin', $3, $4, $5::jsonb)`,
      [refundRequestId, newStatus, adminId, adminNotes || 'Refund approved by administrator', JSON.stringify({ gatewayRefundId, approvedAmountPaise: effectiveApprovedPaise })]
    );

    // If subscription refund, record in entitlement ledger
    if (req.subscription_id && newStatus !== 'failed') {
      await client.query(
        `INSERT INTO subscription_entitlement_ledger (
          subscription_id, customer_id, entry_type, days_delta, amount_paise, payment_id, refund_request_id, notes
        ) VALUES ($1, $2, 'refund_approved', 0, $3, $4, $5, $6)`,
        [req.subscription_id, req.customer_id, effectiveApprovedPaise, req.payment_id, req.id, `Refund approved by admin (Ref: ${req.request_number})`]
      );
    }

    // If order refund, check if order is fully refunded
    if (req.order_id && newStatus === 'processed') {
      const { rows: orderSum } = await client.query(
        `SELECT co.total_paise,
                COALESCE(SUM(rr.approved_amount_paise) FILTER (WHERE rr.status = 'processed'), 0)::int as total_refunded
         FROM customer_orders co
         LEFT JOIN refund_requests rr ON rr.order_id = co.id
         WHERE co.id = $1
         GROUP BY co.id`,
        [req.order_id]
      );
      if (orderSum.length > 0 && orderSum[0].total_refunded >= orderSum[0].total_paise) {
        await client.query(
          `UPDATE customer_orders SET payment_status = 'refunded', updated_at = NOW() WHERE id = $1`,
          [req.order_id]
        );
      }
    }

    await client.query('COMMIT');

    return {
      success: true,
      refundRequestId,
      requestNumber: req.request_number,
      approvedAmount: effectiveApprovedPaise / 100,
      approvedAmountPaise: effectiveApprovedPaise,
      status: newStatus,
      gatewayRefundId,
      message: newStatus === 'processed' ? 'Gateway confirmed refund processing.' : newStatus === 'failed' ? 'Gateway reported refund failure.' : 'Refund submitted; awaiting gateway confirmation.'
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    release();
  }
}

/**
 * Recover a previously initiated refund from independently fetched gateway evidence.
 * No refund creation or retry occurs here. Unknown/ambiguous results remain reserved.
 */
export async function reconcileRefundRequest(poolOrClient, { refundRequestId, gatewayRefundId, adminId, razorpayClient }) {
  const { client, release } = await acquireClient(poolOrClient);
  try {
    await client.query('BEGIN');
    const fail = async (error,statusCode=409) => {
      await client.query('ROLLBACK');
      return {success:false,error,statusCode};
    };
    const { rows: [req] } = await client.query('SELECT * FROM refund_requests WHERE id=$1 FOR UPDATE',[refundRequestId]);
    if (!req) return await fail('refund_request_not_found',404);
    if (!['processing','processed','failed'].includes(req.status)) return await fail('refund_not_reconcilable');
    const id = gatewayRefundId ?? req.gateway_refund_id;
    if (typeof id !== 'string' || !/^rfnd_[A-Za-z0-9_]+$/.test(id)) return await fail('gateway_refund_id_required',400);
    if (req.gateway_refund_id && id !== req.gateway_refund_id) return await fail('gateway_refund_id_mismatch');
    if (req.status !== 'processing') {
      if (req.gateway_refund_id === id) {
        await client.query('COMMIT');
        return {success:true,replayed:true,status:req.status,gatewayRefundId:id};
      }
      return await fail('refund_not_reconcilable');
    }
    if (!req.gateway_refund_id && !req.failure_reason &&
        (!req.reviewed_at || Date.now()-new Date(req.reviewed_at).getTime()<300000)) return await fail('refund_execution_in_progress');
    let entity;
    try { entity = await razorpayClient.payments.fetchRefund(req.payment_id,id); }
    catch { return await fail('gateway_refund_lookup_failed',502); }
    if (entity?.id !== id || entity.payment_id !== req.payment_id || entity.amount !== req.approved_amount_paise ||
        entity.currency !== req.currency || (!req.gateway_refund_id && entity.receipt !== req.request_number) ||
        !['pending','processed','failed'].includes(entity.status)) return await fail('gateway_refund_evidence_mismatch');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['refund-id:'+id]);
    const {rows: duplicates} = await client.query('SELECT id FROM refund_requests WHERE gateway_refund_id=$1 AND id<>$2',[id,req.id]);
    if (duplicates.length) return await fail('gateway_refund_already_linked');
    const status = entity.status === 'pending' ? 'processing' : entity.status;
    await client.query(
      `UPDATE refund_requests SET status=$2,gateway_refund_id=$3,gateway_response=$4::jsonb,
        failure_reason=CASE WHEN $2='failed' THEN 'Gateway confirmed refund failure' ELSE NULL END,
        updated_at=NOW() WHERE id=$1`,
      [req.id,status,id,JSON.stringify(entity)]
    );
    if (req.status !== status || !req.gateway_refund_id) {
      await client.query(
        `INSERT INTO refund_request_history (refund_request_id,previous_status,new_status,actor_type,actor_id,note,payload)
           VALUES ($1,$2,$3,'admin',$4,'Verified refund reconciliation',$5::jsonb)`,
        [req.id,req.status,status,adminId,JSON.stringify(entity)]
      );
    }
    if (status==='processed' && req.order_id) {
      await client.query(
        `UPDATE customer_orders co SET payment_status='refunded',updated_at=NOW()
          WHERE co.id=$1 AND co.payment_status='paid' AND co.total_paise <=
          (SELECT COALESCE(SUM(approved_amount_paise),0) FROM refund_requests WHERE order_id=co.id AND status='processed')`,
        [req.order_id]
      );
    }
    if (status==='processed' && req.subscription_id) {
      await client.query(
        `INSERT INTO subscription_entitlement_ledger
          (subscription_id,customer_id,entry_type,days_delta,amount_paise,payment_id,refund_request_id,notes)
          SELECT $1,$2,'refund_settled',0,$3,$4,$5,'Verified gateway reconciliation'
          WHERE NOT EXISTS (SELECT 1 FROM subscription_entitlement_ledger WHERE refund_request_id=$5 AND entry_type='refund_settled')`,
        [req.subscription_id,req.customer_id,req.approved_amount_paise,req.payment_id,req.id]
      );
    }
    await client.query('COMMIT');
    return {success:true,status,gatewayRefundId:id};
  } catch (err) {
    await client.query('ROLLBACK').catch(()=>{});
    throw err;
  } finally { release(); }
}

/**
 * Admin rejects a refund request
 */
export async function rejectRefundRequest(poolOrClient, {
  refundRequestId,
  adminId,
  adminNotes
}) {
  if (!adminNotes || String(adminNotes).trim() === '') {
    return {
      success: false,
      error: 'admin_notes_required',
      message: 'A rejection reason / admin note is required.',
      statusCode: 400
    };
  }

  const { client, release } = await acquireClient(poolOrClient);
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT * FROM refund_requests WHERE id = $1 FOR UPDATE`,
      [refundRequestId]
    );

    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'refund_request_not_found', statusCode: 404 };
    }

    const req = rows[0];

    if (req.status !== 'pending') {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'already_reviewed',
        message: `Refund request is already in '${req.status}' state.`,
        statusCode: 400
      };
    }

    await client.query(
      `UPDATE refund_requests
       SET status = 'rejected',
           admin_notes = $2,
           reviewed_by = $3,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [refundRequestId, adminNotes.trim(), adminId]
    );

    await client.query(
      `INSERT INTO refund_request_history (refund_request_id, previous_status, new_status, actor_type, actor_id, note)
       VALUES ($1, 'pending', 'rejected', 'admin', $2, $3)`,
      [refundRequestId, adminId, adminNotes.trim()]
    );

    await client.query('COMMIT');

    return {
      success: true,
      refundRequestId,
      requestNumber: req.request_number,
      status: 'rejected',
      message: `Refund request #${req.request_number} has been rejected.`
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    release();
  }
}
