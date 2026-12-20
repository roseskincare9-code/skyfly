// Public payment routes: the customer's return from Stripe / PayPal, "pay again" for an unpaid online
// order, and the gateways' webhooks. The return pages never mark an order paid on their own: they ask
// the gateway server-to-server (Stripe session / PayPal capture) and only that answer counts.
import rateLimit from 'express-rate-limit';
import express, { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { verifyWebhook as verifyPaystack, applyPayment as applyPlanPayment, refundPayment as refundPlanPayment } from '../services/billing.js';
import {
  stripe, paypal, markPaid, markFailed, markRefunded, checkTransaction, capturePaypal, startPayment, firstDelivery, noteOutcome, PaymentError,
} from '../services/payments.js';
import { handleLinkWebhook } from '../services/stripeLinks.js';
import { handlePaystackOrderWebhook, startPaystackPayment, checkPaystack, checkLinkReturn, PaystackOrderError } from '../services/paystackOrders.js';

const baseUrl = (req, config) => config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;

// Webhooks: mounted before any body parser so the exact raw body is verified.
export function paymentWebhookRoutes({ pool, config, onPaid = null }) {
  const router = Router();
  const raw = express.raw({ type: '*/*', limit: '512kb' });

  // Skyfly's own plan payments (Paystack): signature = HMAC-SHA512 of the raw body with the secret key.
  router.post('/webhooks/paystack', raw, asyncHandler(async (req, res) => {
    const event = verifyPaystack(config, Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '', req.get('x-paystack-signature'));
    if (!event) return res.status(401).json({ error: 'invalid signature' });
    const tx = event.data ?? {};
    if (['charge.success', 'charge.failed'].includes(event.event) && typeof tx.reference === 'string' && tx.reference.startsWith('SKY-SUB-')) {
      const r = await applyPlanPayment(pool, { ...tx, status: event.event === 'charge.success' ? tx.status : 'failed' }, { source: 'Paystack webhook (signature verified)' });
      return res.json({ received: true, outcome: r.outcome });
    }
    // Refunds: only a processed refund changes anything (pending / failed refunds are informational).
    if (event.event === 'refund.processed') {
      const ref = tx.transaction_reference ?? tx.transaction?.reference;
      if (typeof ref === 'string' && ref.startsWith('SKY-SUB-')) {
        // Paystack retries webhooks: the same refund (its id) is applied once, so a partial refund is never counted twice.
        if (tx.id != null && !(await firstDelivery(pool, 'paystack', `refund:${String(tx.id).slice(0, 60)}`, 'refund.processed'))) return res.json({ received: true, outcome: 'duplicate' });
        const r = await refundPlanPayment(pool, { reference: ref, amountMinor: tx.amount, currency: tx.currency ?? null, source: 'Paystack webhook (signature verified)' });
        return res.json({ received: true, outcome: r.outcome });
      }
    }
    return res.json({ received: true, outcome: 'ignored' });
  }));
  // ScaleForge Business Hub's course sales, on the Hub's OWN Paystack account (a different account and secret
  // from Skyfly's billing above): signature = HMAC-SHA512 of the raw body with the Hub's secret key.
  router.post('/webhooks/paystack/orders', raw, asyncHandler(async (req, res) => {
    const r = await handlePaystackOrderWebhook(pool, config, { rawBody: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '', signature: req.get('x-paystack-signature'), onPaid });
    res.status(r.status).json(r.body);
  }));
  router.post('/webhooks/stripe', raw, asyncHandler(async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const event = stripe.verify(config, body, req.get('stripe-signature'));
    if (!event) return res.status(400).json({ ok: false, error: 'BAD_SIGNATURE' });
    if (!(await firstDelivery(pool, 'stripe', event.id, event.type))) return res.json({ ok: true, duplicate: true });
    const obj = event.data?.object ?? {};
    let r = { outcome: 'ignored' };
    // Connect events carry the connected account the money went to; it must be the order's business's account.
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (obj.payment_status === 'paid') {
        r = await markPaid(pool, config, { provider: 'stripe', ref: obj.id, paymentId: typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id, amountMinor: obj.amount_total, currency: obj.currency, accountId: event.account, source: 'Stripe webhook (signature verified)' }, { onPaid });
      } else r = { outcome: 'awaiting_async_payment' };
    } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      r = await markFailed(pool, { provider: 'stripe', ref: obj.id, status: event.type.endsWith('expired') ? 'canceled' : 'failed', reason: event.type.endsWith('expired') ? 'Checkout expired without payment' : 'Payment failed at Stripe' });
    } else if (event.type === 'charge.refunded' && obj.payment_intent) {
      const refund = obj.refunds?.data?.[0];
      r = await markRefunded(pool, { provider: 'stripe', paymentId: obj.payment_intent, amountMinor: obj.amount_refunded, refundRef: refund?.id ?? `${obj.id}-refund`, source: 'Stripe webhook' });
    }
    await noteOutcome(pool, 'stripe', event.id, r.outcome, r.orderId);
    res.json({ ok: true, outcome: r.outcome });
  }));

  // A business's own Stripe payment links: one endpoint per business, signed with that endpoint's own secret.
  router.post('/webhooks/stripe/payment-links/:token', raw, asyncHandler(async (req, res) => {
    const r = await handleLinkWebhook(pool, config, {
      token: req.params.token, rawBody: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '', signature: req.get('stripe-signature'), onPaid,
    });
    res.status(r.status).json(r.body);
  }));

  router.post('/webhooks/paypal', raw, asyncHandler(async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const event = await paypal.verify(config, req.headers, body);
    if (!event) return res.status(400).json({ ok: false, error: 'BAD_SIGNATURE' });
    if (!(await firstDelivery(pool, 'paypal', event.id, event.event_type))) return res.json({ ok: true, duplicate: true });
    const r0 = event.resource ?? {};
    const orderRef = r0.supplementary_data?.related_ids?.order_id;
    let r = { outcome: 'ignored' };
    if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED' && orderRef) {
      r = await markPaid(pool, config, { provider: 'paypal', ref: orderRef, paymentId: r0.id, amountMinor: Math.round(Number(r0.amount?.value) * 100), currency: r0.amount?.currency_code, accountId: r0.payee?.merchant_id, source: 'PayPal webhook (verified by PayPal)' }, { onPaid });
    } else if ((event.event_type === 'PAYMENT.CAPTURE.DENIED' || event.event_type === 'PAYMENT.CAPTURE.DECLINED') && orderRef) {
      r = await markFailed(pool, { provider: 'paypal', ref: orderRef, reason: `PayPal: ${event.event_type.split('.').pop().toLowerCase()}` });
    } else if (event.event_type === 'CHECKOUT.ORDER.APPROVED' && r0.id) {
      // Approved but not captured (e.g. the customer closed the tab before returning): capture now.
      const { rows: [t] } = await pool.query("SELECT * FROM payment_transactions WHERE provider = 'paypal' AND provider_ref = $1", [r0.id]);
      if (t && t.status === 'pending') r = await capturePaypal(pool, config, t, { onPaid });
    } else if (event.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
      const captureId = (r0.links || []).find((l) => l.rel === 'up')?.href?.split('/').pop();
      if (captureId) r = await markRefunded(pool, { provider: 'paypal', paymentId: captureId, amountMinor: Math.round(Number(r0.amount?.value) * 100), refundRef: r0.id, source: 'PayPal webhook' });
    }
    await noteOutcome(pool, 'paypal', event.id, r.outcome, r.orderId);
    res.json({ ok: true, outcome: r.outcome });
  }));
  return router;
}

// The customer's return / cancel links and "Pay now" for an unpaid online order (order link + token).
export function paymentReturnRoutes({ pool, config, onPaid = null }) {
  const router = Router();
  const orderFor = async (req) => {
    const ref = String(req.query.o ?? req.params.reference ?? ''); const token = String(req.query.t ?? req.body?.t ?? '');
    if (!ref || !/^[A-Za-z0-9_-]{16,}$/.test(token)) return null;
    const { rows: [o] } = await pool.query('SELECT id, reference, access_token, payment_method, payment_status FROM orders WHERE reference = $1 AND access_token = $2', [ref, token]);
    return o ?? null;
  };
  const toConfirmation = (res, o) => res.redirect(`/o/${o.reference}?t=${o.access_token}`);

  router.get('/pay/:provider(stripe|paypal)/return', asyncHandler(async (req, res) => {
    const o = await orderFor(req);
    if (!o) return res.status(404).render('error', { message: 'Order not found.' });
    const { provider } = req.params;
    // The attempt is looked up by Skyfly's own record for this order (never by an ID chosen by the browser alone).
    const ref = provider === 'stripe' ? String(req.query.session ?? '') : String(req.query.token ?? '');
    const { rows: [t] } = await pool.query("SELECT * FROM payment_transactions WHERE order_id = $1 AND provider = $2 AND provider_ref = $3 AND kind = 'payment'", [o.id, provider, ref]);
    if (t && ['created', 'pending'].includes(t.status)) {
      await (provider === 'paypal' ? capturePaypal(pool, config, t, { onPaid }) : checkTransaction(pool, config, t, { onPaid }))
        .catch((err) => console.error('Payment return check failed:', err.message));
    }
    toConfirmation(res, o);
  }));

  // Back from Paystack (paid, cancelled or closed), and the "Confirming your payment" page's re-checks: Skyfly asks
  // Paystack itself (server to server); the visit alone changes nothing. A payment Paystack reports as not completed
  // (abandoned: the customer cancelled or closed the payment page) is closed as not completed; it is still applied
  // if Paystack later confirms it. Each visit asks Paystack: limited per network.
  const returnLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
    handler: (req, res) => res.status(429).render('notice', { title: 'Please wait a moment', message: 'Too many checks from this network. If you have paid, you will receive your confirmation by email as soon as Paystack confirms the payment.' }) });
  router.get('/pay/paystack/return', returnLimit, asyncHandler(async (req, res) => {
    const o = await orderFor(req);
    if (!o) return res.status(404).render('error', { message: 'Order not found.' });
    // Open attempts, and attempts closed as not completed in the last 2 days: a customer can still pay on an older
    // Paystack page left open in another tab, and that payment must be found here too (not only by the webhook).
    const { rows } = await pool.query(
      `SELECT * FROM payment_transactions WHERE order_id = $1 AND provider = 'paystack' AND kind = 'payment'
          AND (status IN ('created', 'pending') OR (status = 'canceled' AND created_at > now() - interval '48 hours'))
        ORDER BY id DESC LIMIT 10`, [o.id]);
    for (const t of rows) {
      const r = await checkPaystack(pool, config, t, { onPaid }).catch((err) => { console.error('Paystack return check failed:', err.message); return { outcome: 'error' }; });
      if (r.outcome === 'pending' && r.paystackStatus === 'abandoned' && t.status !== 'canceled') {
        await markFailed(pool, { provider: 'paystack', ref: t.provider_ref, status: 'canceled', reason: 'Not completed on Paystack (cancelled or closed by the customer)' });
      }
    }
    const n = parseInt(String(req.query.n ?? ''), 10);
    res.redirect(`/o/${o.reference}?t=${o.access_token}${Number.isInteger(n) && n > 0 ? `&n=${Math.min(n, 99)}` : ''}`);
  }));

  // Back from a training's Paystack payment link (the redirect URL set on the payment page; Paystack adds
  // ?reference=…). Skyfly asks Paystack about that payment itself and matches it to the customer's order.
  // Each visit asks Paystack (with the Hub's secret key): limited per network so it cannot be used to flood Paystack.
  const linkReturnLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
    handler: (req, res) => res.status(429).render('notice', { title: 'Please wait a moment', message: 'Too many checks from this network. If you have paid, your enrolment is confirmed by email as soon as Paystack confirms it.' }) });
  router.get('/pay/paystack/link-return', linkReturnLimit, asyncHandler(async (req, res) => {
    const r = await checkLinkReturn(pool, config, String(req.query.reference ?? ''), { onPaid }).catch((err) => { console.error('Paystack link return check failed:', err.message); return { outcome: 'error' }; });
    if (r.order) return toConfirmation(res, r.order);
    res.status(200).render('notice', {
      title: 'Payment received',
      message: r.outcome === 'unmatched_link_payment'
        ? 'Thank you: Paystack confirmed your payment. We could not link it to your enrolment form automatically (was a different email used?), so our team will confirm your enrolment by email shortly.'
        : 'Thank you. If your payment went through, your enrolment is confirmed by email as soon as Paystack confirms it to us. You can close this page.',
    });
  }));

  router.get('/pay/:provider(stripe|paypal)/cancel', asyncHandler(async (req, res) => {
    const o = await orderFor(req);
    if (!o) return res.status(404).render('error', { message: 'Order not found.' });
    const { rows } = await pool.query("SELECT * FROM payment_transactions WHERE order_id = $1 AND provider = $2 AND kind = 'payment' AND status IN ('created', 'pending')", [o.id, req.params.provider]);
    for (const t of rows) {
      // Cancelled on the gateway's page: confirm with the gateway that nothing was paid, then close the attempt.
      const r = await checkTransaction(pool, config, t, { onPaid }).catch(() => ({ outcome: 'pending' }));
      if (r.outcome === 'pending') await markFailed(pool, { provider: t.provider, ref: t.provider_ref, status: 'canceled', reason: 'Cancelled by the customer on the payment page' });
    }
    toConfirmation(res, o);
  }));

  // "Pay now" on the confirmation page of an unpaid / failed online order: a new attempt.
  router.post('/o/:reference/pay', express.urlencoded({ extended: false, limit: '2kb' }), asyncHandler(async (req, res) => {
    const o = await orderFor(req);
    if (!o) return res.status(404).render('error', { message: 'Order not found.' });
    if (o.payment_status === 'paid') return toConfirmation(res, o);
    try {
      const start = o.payment_method === 'paystack' ? startPaystackPayment : startPayment;
      const { redirectUrl } = await start(pool, config, o.id, { baseUrl: baseUrl(req, config), onPaid });
      res.redirect(303, redirectUrl);
    } catch (err) {
      if (err instanceof PaymentError || err instanceof PaystackOrderError) return res.status(err.status).render('error', { message: err.message });
      throw err;
    }
  }));
  return router;
}
