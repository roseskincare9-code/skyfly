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
export const PAYMENT_METHOD_LABELS = { cod: 'Payment on Delivery', stripe: 'Online — Stripe (USD)', paypal: 'Online — PayPal (USD)', bank_transfer: 'Bank transfer' };
// Bank transfer orders use the words of the verification workflow (the stored values stay the same).
export const BANK_TRANSFER_LABELS = { unpaid: 'Not submitted yet', pending: 'Awaiting verification', paid: 'Payment confirmed', failed: 'Payment rejected', refunded: 'Refunded' };
export const paymentLabel = (status, method) => (method === 'bank_transfer' ? BANK_TRANSFER_LABELS[status] : null) ?? PAYMENT_LABELS[status] ?? status;
