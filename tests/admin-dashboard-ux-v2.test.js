import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const adminHtml = fs.readFileSync(path.resolve('frontend/admin.html'), 'utf8');
const cfAdminHtml = fs.readFileSync(path.resolve('frontend/cloudflare-upload/admin.html'), 'utf8');
const adminCss = fs.readFileSync(path.resolve('frontend/css/admin.css'), 'utf8');
const cfAdminCss = fs.readFileSync(path.resolve('frontend/cloudflare-upload/css/admin.css'), 'utf8');

function extract(start, end) {
  const a = adminHtml.indexOf(start);
  const b = adminHtml.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `Missing boundary: ${start} -> ${end}`);
  return adminHtml.slice(a, b);
}

describe('Admin Dashboard UX v2 Contracts', () => {
  it('keeps canonical and Cloudflare admin.html & admin.css 100% byte-identical', () => {
    assert.equal(adminHtml, cfAdminHtml);
    assert.equal(adminCss, cfAdminCss);
  });

  it('includes all 9 redesigned navigation sections and removes legacy More options', () => {
    const requiredSections = [
      'id="overviewSection"',
      'id="deliveriesSection"',
      'id="ordersSection"',
      'id="subscriptionsSection"',
      'id="demandSection"',
      'id="customersSection"',
      'id="refundsSection"',
      'id="reportsSection"',
      'id="settingsSection"'
    ];
    for (const sec of requiredSections) {
      assert.ok(adminHtml.includes(sec), `Missing section: ${sec}`);
    }
    assert.equal(adminHtml.includes('id="adminMoreTools"'), false, 'Legacy More options section must be removed');
    assert.ok(adminHtml.includes('id="syncStatusLabel">Connected<'), 'Header must show Connected indicator');
  });

  it('maintains strict DOM security (zero innerHTML assignments, zero inline onclick)', () => {
    assert.equal((adminHtml.match(/onclick\s*=/gi) || []).length, 0);
    const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch);
    assert.equal((scriptMatch[1].match(/\.innerHTML\s*=/g) || []).length, 0);
  });

  it('uses authoritative milk-capacity GET route and POST methods (never GET /defaults)', () => {
    assert.ok(adminHtml.includes("'/api/v1/admin/milk-capacity?date='"));
    assert.equal(adminHtml.includes("apiRequest('/api/v1/admin/milk-capacity/defaults?date="), false, 'Must never GET POST-only /defaults route');
    assert.ok(adminHtml.includes("'/api/v1/operations/deliveries/' + encodeURIComponent(orderId) + '/status'"));
  });

  it('normalizes structured delivery addresses safely without [object Object] and flags incomplete fields', () => {
    const ctx = {
      safeText: (val, fallback = 'Not available') => {
        if (val === null || val === undefined) return fallback;
        const s = String(val).trim();
        if (!s || s === 'undefined' || s === 'null' || s === 'NaN' || s === '[object Object]') return fallback;
        return s;
      }
    };
    vm.createContext(ctx);
    vm.runInContext(extract('      function normalizeAddress(', '      function renderAddressSummaryCell(') + '\nglobalThis.norm = normalizeAddress;', ctx);

    const full = ctx.norm({
      recipient_name: 'Anita',
      phone: '9000000001',
      house: 'Flat 302',
      building: 'Green Meadows',
      street: 'Hafeezpet Main Rd',
      landmark: 'Near Metro',
      area: 'Hafeezpet',
      city: 'Hyderabad',
      state: 'Telangana',
      pincode: '500049',
      delivery_instructions: 'Leave at gate',
      is_complete: true,
      source: 'checkout'
    });
    assert.equal(full.is_complete, true);
    assert.ok(full.summary.includes('Flat 302'));
    assert.ok(full.summary.includes('500049'));
    assert.equal(full.summary.includes('[object Object]'), false);

    const incomplete = ctx.norm({ house: 'Plot 5', is_complete: false });
    assert.equal(incomplete.is_complete, false);
    assert.ok(incomplete.missingFields.includes('city'));
    assert.ok(incomplete.missingFields.includes('pincode'));
  });

  it('maps payment verification statuses accurately and keeps admin refund creation disabled', () => {
    assert.ok(adminHtml.includes('const ADMIN_REFUND_CREATE_ENABLED = false;'), 'Admin refund creation must stay disabled behind feature flag');
    const ctx = { humanizeStatus: (s) => String(s || '').replace(/_/g, ' ') };
    vm.createContext(ctx);
    vm.runInContext(extract('      function mapVerificationStatus(pmt, order) {', '      function makeCopyButton(') + '\nglobalThis.mapVer = mapVerificationStatus;', ctx);

    assert.equal(ctx.mapVer({ verificationStatus: 'verified_capture' }, {}).label, 'Verified Captured Payment');
    assert.equal(ctx.mapVer({ verificationStatus: 'multiple_captures_review_required' }, {}).label, 'Multiple Captured Payments · Review Required');
    assert.equal(ctx.mapVer({ verificationStatus: 'review_required' }, { payment_status: 'paid' }).label, 'Payment Review Required');
    assert.equal(ctx.mapVer({ verificationStatus: 'not_captured' }, { payment_status: 'failed' }).label, 'Failed Payment Attempt');
    assert.equal(ctx.mapVer({ verificationStatus: 'not_captured' }, { payment_status: 'expired' }).label, 'Expired Payment');
  });

  it('fixes refund pagination (Showing 0 refunds on empty, accurate range on non-empty, never NaN)', () => {
    const elements = new Map();
    const mk = () => ({ textContent: '', disabled: false });
    for (const id of ['refundsPaginationInfo', 'btnRefundsPrev', 'btnRefundsNext']) elements.set(id, mk());
    const ctx = {
      refundState: { page: 0, limit: 25, total: 0, rows: [] },
      document: { getElementById: (id) => elements.get(id) }
    };
    vm.createContext(ctx);
    vm.runInContext(extract('      function updateRefundPagination() {', '      async function loadRefunds(') + '\nglobalThis.upd = updateRefundPagination;', ctx);

    ctx.upd();
    assert.equal(elements.get('refundsPaginationInfo').textContent, 'Showing 0 refunds');
    assert.equal(elements.get('btnRefundsPrev').disabled, true);
    assert.equal(elements.get('btnRefundsNext').disabled, true);

    ctx.refundState.total = 40;
    ctx.refundState.rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
    ctx.upd();
    assert.equal(elements.get('refundsPaginationInfo').textContent, 'Showing 1 - 25 of 40 refunds');
    assert.equal(elements.get('btnRefundsPrev').disabled, true);
    assert.equal(elements.get('btnRefundsNext').disabled, false);

    ctx.refundState.page = 1;
    ctx.refundState.rows = Array.from({ length: 15 }, (_, i) => ({ id: i + 26 }));
    ctx.upd();
    assert.equal(elements.get('refundsPaginationInfo').textContent, 'Showing 26 - 40 of 40 refunds');
    assert.equal(elements.get('btnRefundsPrev').disabled, false);
    assert.equal(elements.get('btnRefundsNext').disabled, true);
  });

  it('separates subscription lifecycle status from effective_paid_through_date delivery entitlement', () => {
    const ctx = { getTodayYMD: () => '2026-12-07' };
    vm.createContext(ctx);
    vm.runInContext(extract('      function computeSubscriptionEligibility(', '      async function loadSubscriptions(') + '\nglobalThis.calc = computeSubscriptionEligibility;', ctx);

    const expiredActive = ctx.calc({ status: 'active', effective_paid_through_date: '2026-12-01' });
    assert.equal(expiredActive.label, 'Expired');
    assert.equal(expiredActive.remainingText, '0');

    const eligibleActive = ctx.calc({ status: 'active', effective_paid_through_date: '2026-12-20', remaining_eligible_days: 14 });
    assert.equal(eligibleActive.label, 'Eligible');
    assert.equal(eligibleActive.remainingText, '14');

    const unknownSub = ctx.calc({ status: 'active' });
    assert.equal(unknownSub.label, 'Unknown / Review Required');
  });
});
