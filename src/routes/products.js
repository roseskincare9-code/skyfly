import { Router } from 'express';
import { hubBusinessId } from '../services/paystackOrders.js';
import { asyncHandler } from '../lib/http.js';
import { parseMajorToMinor } from '../lib/money.js';
import { slugify } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { parseOptionsText, formatOptionsText } from '../lib/options.js';
import { SELAR_URL_RE } from '../services/leads.js';

// Currencies a product can be priced in. NULL in the database = the business's own currency.
export const PRODUCT_CURRENCIES = ['NGN', 'GBP', 'USD', 'EUR'];
const currencyOf = (body, home) => (PRODUCT_CURRENCIES.includes(body.currency) ? (body.currency === home ? null : body.currency) : undefined);

function readProduct(body) {
  const name = String(body.name ?? '').trim().slice(0, 200);
  const code = slugify(String(body.code ?? '') || name).slice(0, 50);
  const price = parseMajorToMinor(body.price);
  const sortOrder = Number.parseInt(body.sort_order, 10) || 0;
  const description = String(body.description ?? '').trim().slice(0, 500) || null;
  const rawCompare = String(body.compare_at ?? '').trim();
  const compareAt = rawCompare ? parseMajorToMinor(rawCompare) : null;
  const { options, errors: optionErrors } = parseOptionsText(body.options);
  // The USD price for online payment, set explicitly (never converted from the local price).
  const rawUsd = String(body.usd_price ?? '').trim();
  const usdPrice = rawUsd ? parseMajorToMinor(rawUsd) : null;
  // Optional cover image: an https:// address or a path on the product's landing page. Absent = unchanged.
  const imageUrl = body.image_url === undefined ? undefined : String(body.image_url).trim().slice(0, 500) || null;
  // Digital product payment settings (ScaleForge Business Hub): sent only by the Hub's form (payment_settings=1).
  // Absent = unchanged. The access instructions are private: shown to a customer only after a verified payment.
  const payment = body.payment_settings === '1' ? {
    paystackEnabled: body.paystack_enabled === 'on',
    confirmationMessage: String(body.confirmation_message ?? '').trim().slice(0, 1000) || null,
    accessInstructions: String(body.access_instructions ?? '').trim().slice(0, 2000) || null,
    accessUrl: String(body.access_url ?? '').trim() || null,
    // The product's own Selar checkout: the Enrol button takes the customer's details, then opens it.
    selarUrl: String(body.external_checkout_url ?? '').trim().replace(/\/+$/, '') || null,
  } : undefined;
  const errors = [];
  if (payment?.accessInstructions && /https?:\/\/paystack\.(shop|com)\/pay\//i.test(payment.accessInstructions)) errors.push('Access instructions are for the course access itself, not a payment link.');
  if (payment?.accessUrl && !(payment.accessUrl.length <= 300 && /^https:\/\/(t\.me|telegram\.me)\/[A-Za-z0-9_+/-]+$/.test(payment.accessUrl))) errors.push('The Telegram access link must be a Telegram invitation link, such as https://t.me/+AbCdEf123 or https://t.me/joinchat/AbCdEf123.');
  if (payment?.selarUrl && !(payment.selarUrl.length <= 200 && SELAR_URL_RE.test(payment.selarUrl))) errors.push('The Selar checkout link must be your product\'s Selar address, such as https://selar.com/abc123.');
  if (imageUrl && !/^(https:\/\/[^\s"'<>]+|\/?[A-Za-z0-9._\/-]+)$/.test(imageUrl)) errors.push('The cover image must be an https:// address or a file path such as assets/cover.jpg.');
  if (rawUsd && usdPrice === null) errors.push('Enter a valid USD price, e.g. 19.99, or leave it empty.');
  if (!name) errors.push('Name is required.');
  if (!code) errors.push('Code is required.');
  if (price === null) errors.push('Enter a valid price, e.g. 23500.');
  if (rawCompare && compareAt === null) errors.push('Enter a valid "was" price, or leave it empty.');
  if (compareAt !== null && price !== null && compareAt <= price) errors.push('The "was" price must be higher than the price.');
  errors.push(...optionErrors.map((e) => `Options: ${e}`));
  return { name, code, price, sortOrder, description, compareAt, options, usdPrice, imageUrl, payment, active: body.active === 'on', errors };
}

export function productRoutes({ pool }) {
  const router = Router({ mergeParams: true });

  async function render(req, res, error = null, status = 200) {
    const { rows } = await pool.query(
      `SELECT p.*, (SELECT count(*)::int FROM order_items i WHERE i.product_id = p.id) AS times_ordered
         FROM products p WHERE p.business_id = $1 ORDER BY p.sort_order, p.id`,
      [req.business.id],
    );
    // Digital product payment settings: ScaleForge Business Hub only (its Paystack checkout; services/paystackOrders.js).
    const paymentSettings = Number(req.business.id) === (await hubBusinessId(pool));
    res.status(status).render('products', { products: rows, error, formatOptionsText, currencies: PRODUCT_CURRENCIES, paymentSettings });
  }

  router.get('/', asyncHandler((req, res) => render(req, res)));

  router.post('/', asyncHandler(async (req, res) => {
    const p = readProduct({ ...req.body, active: 'on' });
    if (p.errors.length) return render(req, res, p.errors.join(' '), 400);
    try {
      await pool.query(
        'INSERT INTO products (business_id, code, name, price_minor, sort_order, description, compare_at_price_minor, options, usd_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [req.business.id, p.code, p.name, p.price, p.sortOrder, p.description, p.compareAt, JSON.stringify(p.options), p.usdPrice, currencyOf(req.body, req.business.currency) ?? null],
      );
    } catch (err) {
      if (err.code === '23505') return render(req, res, `A product with code "${p.code}" already exists.`, 409);
      throw err;
    }
    await audit(pool, req, { action: 'product.created', businessId: req.business.id, entityType: 'product', entityId: p.code, details: { price: p.price } });
    res.redirect(`${res.locals.base}/products`);
  }));

  // The code is the stable key landing pages send, so it is not editable here.
  router.post('/:productId', asyncHandler(async (req, res) => {
    const p = readProduct({ ...req.body, code: 'unchanged' });
    if (p.errors.length) return render(req, res, p.errors.join(' '), 400);
    const { rowCount } = await pool.query(
      `UPDATE products SET name = $1, price_minor = $2, sort_order = $3, active = $4, description = $7, compare_at_price_minor = $8, options = $9, usd_price_minor = $10,
              currency = CASE WHEN $11::boolean AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.product_id = products.id) THEN $12::text ELSE currency END, updated_at = now()
        WHERE id = $5 AND business_id = $6`,
      [p.name, p.price, p.sortOrder, p.active, req.params.productId, req.business.id, p.description, p.compareAt, JSON.stringify(p.options), p.usdPrice,
        currencyOf(req.body, req.business.currency) !== undefined, currencyOf(req.body, req.business.currency) ?? null],
    );
    if (!rowCount) return res.status(404).render('error', { message: 'Product not found.' });
    if (p.imageUrl !== undefined) await pool.query('UPDATE products SET image_url = $3 WHERE id = $1 AND business_id = $2', [req.params.productId, req.business.id, p.imageUrl]);
    if (p.payment && Number(req.business.id) === (await hubBusinessId(pool))) {
      await pool.query(
        'UPDATE products SET paystack_enabled = $3, confirmation_message = $4, access_instructions = $5, access_url = $6, external_checkout_url = $7, updated_at = now() WHERE id = $1 AND business_id = $2',
        [req.params.productId, req.business.id, p.payment.paystackEnabled, p.payment.confirmationMessage, p.payment.accessInstructions, p.payment.accessUrl, p.payment.selarUrl]);
      await audit(pool, req, { action: 'product.payment_settings', businessId: req.business.id, entityType: 'product', entityId: req.params.productId,
        details: { paystack: p.payment.paystackEnabled, confirmationMessage: Boolean(p.payment.confirmationMessage), accessInstructions: Boolean(p.payment.accessInstructions), accessUrl: Boolean(p.payment.accessUrl), selarUrl: p.payment.selarUrl } });
    }
    await audit(pool, req, { action: 'product.updated', businessId: req.business.id, entityType: 'product', entityId: req.params.productId, details: { price: p.price, active: p.active } });
    res.redirect(`${res.locals.base}/products`);
  }));

  return router;
}
