export const ORDER_STATUSES = [
  { value: 'pending', label: 'Pending' },
  { value: 'confirmed', label: 'Confirmed / Approved' },
  { value: 'processing', label: 'Processing' },
  { value: 'dispatched', label: 'Dispatched' },
  { value: 'delivered', label: 'Delivered' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'returned', label: 'Returned' },
];

export const PAYMENT_STATUSES = [
  { value: 'unpaid', label: 'Unpaid' },
  { value: 'pending', label: 'Payment pending' },
  { value: 'paid', label: 'Paid' },
  { value: 'failed', label: 'Payment failed' },
  { value: 'refunded', label: 'Refunded' },
];

export const STATUS_LABELS = Object.fromEntries(ORDER_STATUSES.map((s) => [s.value, s.label]));
export const STATUS_VALUES = ORDER_STATUSES.map((s) => s.value);
export const PAYMENT_LABELS = Object.fromEntries(PAYMENT_STATUSES.map((s) => [s.value, s.label]));
// A bank transfer order's payment status, in the words the customer and the team see. 'pending' = the customer
// pressed "I HAVE PAID — CONFIRM MY ORDER"; only an owner or manager sets 'paid' after checking the account.
export const TRANSFER_PAYMENT_LABELS = { unpaid: 'Awaiting payment', pending: 'Payment confirmation requested', paid: 'Payment verified', failed: 'Payment failed', refunded: 'Refunded' };
export const paymentLabel = (order) => (order?.payment_method === 'bank_transfer' ? TRANSFER_PAYMENT_LABELS : PAYMENT_LABELS)[order?.payment_status] ?? order?.payment_status;
export const PAYMENT_VALUES = PAYMENT_STATUSES.map((s) => s.value);

// Sales definitions shown on the dashboard.
export const SALES_DEFINITIONS = {
  // Approved by the business and not cancelled or returned.
  confirmed: ['confirmed', 'processing', 'dispatched', 'delivered'],
  delivered: ['delivered'],
  // Not yet confirmed by phone/WhatsApp.
  pipeline: ['pending'],
  lost: ['cancelled', 'returned'],
};

export const LANDING_PAGE_STATUSES = ['draft', 'active', 'paused', 'archived'];

// How the customer pays: on delivery, or online in USD through the business's own gateway.
export const PAYMENT_METHOD_LABELS = { cod: 'Payment on Delivery', stripe: 'Online — Stripe (USD)', paypal: 'Online — PayPal (USD)', paystack: 'Online — Paystack (NGN)', bank_transfer: 'Bank transfer' };
