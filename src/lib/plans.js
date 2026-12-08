// Skyfly's subscription plans. The monthly price fills in the subscription price when the Super Admin picks
// a plan (it can still be changed per business, e.g. for a discount). Plan-specific limits are not defined
// yet: both plans currently get the same features and the platform's usual limits.
//
// Prices are set PER CURRENCY (minor units), never converted. Only NGN is priced today. A currency is offered
// at checkout only when (1) it is switched on for Skyfly's Paystack account (config.payments.paystack.currencies)
// AND (2) every plan has a price in it here. USD needs both: Paystack's USD settlement confirmed by the owner
// (PAYSTACK_USD_ENABLED=yes) and USD prices added here in a reviewed change.
export const PLANS = {
  business_pro: { label: 'Business Pro', priceMinor: 19900000, currency: 'NGN', prices: { NGN: 19900000 } },
  agency_vip: { label: 'Agency VIP', priceMinor: 39900000, currency: 'NGN', prices: { NGN: 39900000 } },
};
export const planLabel = (plan) => PLANS[plan]?.label ?? null;
// Currencies Skyfly's billing code can handle (Paystack charges both in minor units: kobo, cents).
export const BILLING_CURRENCIES = ['NGN', 'USD'];
export const planPrice = (plan, currency) => PLANS[plan]?.prices?.[currency] ?? null;
// Currencies that can actually be paid now: switched on for Paystack AND priced for every plan.
export const offeredCurrencies = (enabled = ['NGN']) => BILLING_CURRENCIES
  .filter((c) => enabled.includes(c) && Object.values(PLANS).every((p) => Number.isSafeInteger(p.prices?.[c]) && p.prices[c] > 0));
