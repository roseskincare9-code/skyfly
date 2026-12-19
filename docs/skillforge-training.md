# Skill Forge trainings in ScaleForge Business Hub

## What is installed
`landing-pages/install/skillforge-whatsapp-sales/` is installed once, at start-up, into **ScaleForge Business
Hub** only. The installer finds the Hub by its creation record and also checks its address name
(`scaleforge-business-hub`). It never touches Larose or any other business.

- **Page:** "Skill Forge – WhatsApp Business & Sales Mastery". The design and copy are unchanged. The price box
  holds the enrol form (name, WhatsApp number, email). Address: `/p/skillforge-whatsapp-sales/`.
- **Products** (Products screen, all marked **Digital**: no delivery address, no delivery fee):
  - `whatsapp-sales-mastery` (₦7,500): sold on this page.
  - `ai-content-academy` (₦7,500): in the catalogue, not on any page yet.
  - `facebook-instagram-ads-mastery` (₦15,000): in the catalogue, not on any page yet.

## How an enrolment flows
1. **Enrol now** saves the order in the Hub first (`Unpaid`, the page's reference, UTM/campaign details).
   Double taps save one order, and Skyfly's own price is used.
2. The customer is then sent to the Paystack payment page `https://paystack.shop/pay/a-aou5gidm`.
3. Paystack's payment page setting **Redirect after payment** sends them to the owner's WhatsApp.
4. The owner sees the payment in Paystack, opens the order in **Orders** and sets **Payment status → Paid**.
   Only then is Purchase sent to the page's pixels, once per order (`purchase_on_payment`). Saving an
   enrolment sends Lead, never Purchase.

**Limit:** a Paystack payment *link* doesn't send Skyfly a reference, so Skyfly can't mark orders Paid by
itself. Match a payment to its order by the customer's email, phone and amount. Automatic verification would
need Scale Forge's own Paystack account connected to Skyfly (a separate, larger change).

## Platform change: digital products
- `migrations/094_digital_products.sql` adds `products.is_digital` (default false, so existing products
  are unchanged).
- An order made only of digital products needs no address (it is stored as "Digital product (no delivery)")
  and pays no delivery fee. Any physical product still requires the address, exactly as before.
- The publish checks don't ask for an address field on a form that sells only digital products.
