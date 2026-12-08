// Subscription and payment emails to a business's owner, in the Skyfly layout: payment received (receipt),
// payment failed, refund processed, plan expiring soon, plan expired. Amounts are shown in the payment's own
// currency (never converted).
//
// READY, NOT CONNECTED: nothing in Skyfly calls notifyOwners yet. Connecting these to the plan-billing events
// (billing.js: applyPayment, a failed charge, refund.processed, remindSubscriptions) is a separate change made
// with the Paystack set-up, after the owner's approval. Until then no customer receives any of these emails.
import { sendEmail } from './emailProviders.js';
import { skyflyEmail } from '../lib/emailLayout.js';
import { formatMoney } from '../lib/money.js';
import { PLANS } from '../lib/plans.js';
import { isE2eEmail } from './setup.js';

export const SUBSCRIPTION_EMAILS = ['payment_received', 'payment_failed', 'refund_processed', 'plan_expiring', 'plan_expired'];
const planName = (p) => PLANS[p]?.label ?? 'Skyfly plan';
const money = (minor, currency) => (minor == null ? null : formatMoney(minor, currency || 'NGN'));

// d: { name, business, plan, amountMinor, currency, reference, periodStart, periodEnd, paidUntil, daysLeft, reason, url }
export function subscriptionEmail(kind, d) {
  const footer = `You received this email because you are the owner of ${d.business} on Skyfly.`;
  const greeting = `Hi ${d.name},`;
  const manage = { label: 'Open my subscription', url: d.url };
  switch (kind) {
    case 'payment_received':
      return { subject: `Payment received: ${planName(d.plan)} for ${d.business}`, ...skyflyEmail({
        preview: `${money(d.amountMinor, d.currency)} received. Paid until ${d.periodEnd}.`, greeting, footer,
        paragraphs: ['Thank you. Paystack confirmed your payment and your plan is active.'],
        details: [['Business', d.business], ['Plan', planName(d.plan)], ['Amount', money(d.amountMinor, d.currency)], ['Period', d.periodStart && d.periodEnd ? `${d.periodStart} to ${d.periodEnd}` : null], ['Reference', d.reference]],
        button: manage, after: ['Keep this email as your receipt.'] }) };
    case 'payment_failed':
      return { subject: `Payment not completed: ${planName(d.plan)} for ${d.business}`, ...skyflyEmail({
        preview: 'Nothing was charged for the plan. You can try again.', greeting, footer,
        paragraphs: ['Your payment for the Skyfly plan did not go through, so nothing was charged for it and your plan did not change.'],
        details: [['Business', d.business], ['Plan', planName(d.plan)], ['Amount', money(d.amountMinor, d.currency)], ['Reason', d.reason], ['Reference', d.reference]],
        button: { label: 'Try again', url: d.url }, after: ['If money left your account for this payment, contact the Skyfly team with the reference above.'] }) };
    case 'refund_processed':
      return { subject: `Refund processed for ${d.business}`, ...skyflyEmail({
        preview: `${money(d.amountMinor, d.currency)} refunded.`, greeting, footer,
        paragraphs: ['Paystack processed a refund of your Skyfly payment. Banks usually show it within a few working days.'],
        details: [['Business', d.business], ['Refunded', money(d.amountMinor, d.currency)], ['Reference', d.reference], ['Paid until (now)', d.paidUntil]],
        button: manage }) };
    case 'plan_expiring':
      return { subject: d.daysLeft === 0 ? `Your Skyfly plan for ${d.business} ends today` : `Your Skyfly plan for ${d.business} ends in ${d.daysLeft} days`, ...skyflyEmail({
        preview: `Paid until ${d.paidUntil}. Renew to keep everything running.`, greeting, footer,
        paragraphs: [`Your ${planName(d.plan)} plan is paid until ${d.paidUntil}. Renew before then to keep your dashboard, AI team and automations running. A renewal starts the day after the current paid-until date, so no days are lost.`],
        details: [['Business', d.business], ['Plan', planName(d.plan)], ['Paid until', d.paidUntil], ['Price', money(d.amountMinor, d.currency)]],
        button: { label: 'Renew my plan', url: d.url } }) };
    case 'plan_expired':
      return { subject: `Your Skyfly plan for ${d.business} has ended`, ...skyflyEmail({
        preview: 'Your orders and settings are kept. Renew to switch everything back on.', greeting, footer,
        paragraphs: [`Your ${planName(d.plan)} plan ended on ${d.paidUntil}. Your orders, customers and settings are kept; renew to switch the paid features back on.`],
        details: [['Business', d.business], ['Plan', planName(d.plan)], ['Ended', d.paidUntil]],
        button: { label: 'Renew my plan', url: d.url } }) };
    default:
      throw new Error(`Unknown subscription email "${kind}"`);
  }
}

// Sends one of these emails to every owner of the business (never to managers or staff, never to the
// live-test accounts). `key` makes the send idempotent (e.g. the payment reference). Returns how many were sent.
export async function notifyOwners(pool, config, { businessId, kind, data, key }) {
  const s = config.notifyEmail;
  if (!s) return { sent: 0, reason: 'no sender' };
  if (!SUBSCRIPTION_EMAILS.includes(kind)) throw new Error(`Unknown subscription email "${kind}"`);
  const { rows: owners } = await pool.query(
    `SELECT u.id, u.name, u.email, b.name AS business FROM business_members m JOIN users u ON u.id = m.user_id JOIN businesses b ON b.id = m.business_id
      WHERE m.business_id = $1 AND m.role = 'owner' AND u.disabled_at IS NULL ORDER BY u.id`, [businessId]);
  const base = config.publicBaseUrl || '';
  let sent = 0;
  for (const o of owners.filter((x) => !isE2eEmail(x.email))) {
    const msg = subscriptionEmail(kind, { ...data, name: o.name, business: o.business, url: `${base}/businesses/${businessId}/subscription` });
    await sendEmail({ provider: s.provider, apiKey: s.apiKey, baseOverride: config.emailApiBase || null }, {
      to: o.email, fromEmail: s.fromEmail, fromName: s.fromName || 'Skyfly', replyTo: null, headers: {},
      idempotencyKey: `sub:${kind}:${businessId}:${o.id}:${String(key).slice(0, 80)}`, ...msg,
    });
    sent += 1;
  }
  return { sent };
}
