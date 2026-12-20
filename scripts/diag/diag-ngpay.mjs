// DIAGNOSTIC BRANCH ONLY. Read-only, public: which payment options the live Larose pages offer, from Skyfly's
// public catalog endpoint (the same one the page's checkout uses) and the public page HTML. No sign-in, no order,
// no customer data. Prints only payment option names and true/false.
const BASE = 'https://getskyfly.com';
const pages = ['larosenigeria', 'larose-skincare', 'larose-uk'];
for (const slug of pages) {
  const c = await fetch(`${BASE}/api/public/pages/${slug}/catalog`, { signal: AbortSignal.timeout(30000) });
  const j = await c.json().catch(() => null);
  console.log(`\n== ${slug}: catalog HTTP ${c.status}`);
  if (j) console.log(`  currency=${j.currency} digital=${j.digital} online=${j.online ? JSON.stringify({ currency: j.online.currency, gateways: j.online.gateways }) : 'null'} paystack=${j.paystack ? JSON.stringify(j.paystack) : 'null'} products=${(j.products ?? []).length}`);
  const h = await fetch(`${BASE}/p/${slug}/`, { signal: AbortSignal.timeout(30000) });
  const html = await h.text();
  const has = (re) => re.test(html);
  console.log(`  page HTTP ${h.status}, ${html.length} bytes; mentions: stripe=${has(/stripe/i)} paystack=${has(/paystack/i)} paypal=${has(/paypal/i)} flutterwave=${has(/flutterwave/i)} bank_transfer=${has(/bank_transfer|bank transfer/i)} payment-on-delivery=${has(/pay(ment)?\s*on\s*delivery/i)} paymentMethod-set=${has(/paymentMethod\s*=|paymentMethod:/)}`);
}
