// Email automation presets and the customer lifecycle journeys, shared by the Email page and Cloudy.
// Everything here is created as a DRAFT: nothing is sent until the owner activates each automation.
// Starting points the owner edits. Processing emails never say an order has shipped or arrived.
export const PRESETS = {
  processing: {
    name: 'Order still processing', kind: 'processing', anchor: 'processing_since',
    steps: [
      { delay: 1, purpose: 'operational', name: 'Processing — day 1', subject: 'Your order {{order_reference}} is being prepared',
        body: 'Hi {{first_name}},\n\nThank you for your order with {{business_name}}. Your order ({{order_items}}) is being processed.\n\nWe will contact you as soon as it is ready for delivery. If you have a question, just reply to this email.\n\n{{business_name}}' },
      { delay: 2, purpose: 'operational', name: 'Processing — day 2', subject: 'An update on your order {{order_reference}}',
        body: 'Hi {{first_name}},\n\nA quick update: your order {{order_reference}} is still being processed. We have not forgotten you.\n\nWe will contact you as soon as it is ready for delivery.\n\n{{business_name}}' },
      { delay: 3, purpose: 'operational', name: 'Processing — day 3', subject: 'Your order {{order_reference}} is still in progress',
        body: 'Hi {{first_name}},\n\nThank you for your patience. Your order {{order_reference}} ({{order_total}}) is still being processed. If anything has changed on your side (address or phone number), please reply to this email.\n\n{{business_name}}' },
    ],
  },
  post_purchase: {
    name: 'Post-purchase follow-up', kind: 'post_purchase', anchor: 'delivered_date',
    steps: [
      { delay: 7, purpose: 'operational', name: 'After purchase — how to use', subject: 'Getting the best from your {{order_items}}',
        body: 'Hi {{first_name}},\n\nHere are a few tips to get the best results from your order:\n\n• Use it as directed on the pack.\n• Be consistent: results build over time.\n\nAny questions? Just reply to this email.\n\n{{business_name}}' },
      { delay: 10, purpose: 'operational', name: 'After purchase — check-in', subject: 'How are you finding your order, {{first_name}}?',
        body: 'Hi {{first_name}},\n\nIt has been a little while since your order {{order_reference}}. How are you finding it? Reply and let us know: we read every message.\n\n{{business_name}}' },
      { delay: 30, purpose: 'marketing', name: 'After purchase — reorder offer', subject: 'A thank-you from {{business_name}}',
        body: 'Hi {{first_name}},\n\nThank you for being a customer. If you would like to order again, reply to this email and we will look after you.\n\n{{business_name}}' },
    ],
  },
};

PRESETS.unpaid = {
  name: 'Order not yet paid', kind: 'unpaid', anchor: 'unpaid_since',
  steps: [
    { delay: 1, purpose: 'operational', name: 'Payment — reminder', subject: 'Your order {{order_reference}} is waiting for payment',
      body: 'Hi {{first_name}},\n\nThank you for your order with {{business_name}} ({{order_items}}, {{order_total}}). We have not received your payment yet.\n\nIf you have already paid, please ignore this email or reply with your payment details so we can confirm it.\n\n{{business_name}}' },
  ],
};
PRESETS.winback = {
  name: 'Customer has not ordered again', kind: 'winback', anchor: 'last_order',
  steps: [
    { delay: 45, purpose: 'marketing', name: 'Win-back — we miss you', subject: '{{first_name}}, time for a top-up?',
      body: 'Hi {{first_name}},\n\nIt has been a while since your last order with {{business_name}}. If you are running low, reply to this email and we will help you reorder.\n\n{{business_name}}' },
  ],
};

PRESETS.welcome = {
  name: 'Welcome and product education', kind: 'welcome', anchor: 'first_order',
  steps: [
    { delay: 0, purpose: 'operational', name: 'Welcome — first order', subject: 'Welcome to {{business_name}}, {{first_name}}',
      body: 'Hi {{first_name}},\n\nWelcome to {{business_name}}, and thank you for your first order ({{order_items}}).\n\nWe will keep you updated about your order. If you have any question, just reply to this email: a real person reads every message.\n\n{{business_name}}' },
    { delay: 3, purpose: 'operational', name: 'Education — how to use', subject: 'How to get the best from your {{order_items}}',
      body: 'Hi {{first_name}},\n\nA few tips so you get the best results:\n\n• Follow the directions on the pack.\n• Be consistent: results build over time.\n• Tell us if anything is unclear and we will help.\n\n{{business_name}}' },
  ],
};
PRESETS.abandoned = {
  name: 'Abandoned checkout recovery', kind: 'abandoned', anchor: 'abandoned_at',
  steps: [
    { delay: 0, purpose: 'marketing', name: 'Checkout — you left something', subject: '{{first_name}}, your order is waiting',
      body: 'Hi {{first_name}},\n\nYou started an order with {{business_name}} ({{order_items}}, {{order_total}}) but did not finish it.\n\nYou can complete it here: {{checkout_link}}\n\nIf something stopped you, reply to this email and we will help.\n\n{{business_name}}' },
  ],
};
PRESETS.replenish = {
  name: 'Replenishment reminder', kind: 'post_purchase', anchor: 'delivered_date',
  steps: [
    { delay: 25, purpose: 'marketing', name: 'Replenishment — running low?', subject: '{{first_name}}, running low on {{order_items}}?',
      body: 'Hi {{first_name}},\n\nYour {{order_items}} was delivered a few weeks ago, so you may be running low. Reply to this email to reorder and we will look after you.\n\n{{business_name}}' },
  ],
};
// The lifecycle journeys prepared together (all as drafts; nothing sends until the owner activates each).
export const JOURNEYS = ['welcome', 'abandoned', 'post_purchase', 'replenish', 'winback'];

// Creates a preset as a DRAFT (templates + steps) in one transaction. Nothing is sent until it is activated.
export async function createPreset(pool, businessId, preset) {
  const client = await pool.connect();
  let automationId;
  try {
    await client.query('BEGIN');
    ({ rows: [{ id: automationId }] } = await client.query(
      'INSERT INTO email_automations (business_id, name, kind, anchor) VALUES ($1, $2, $3, $4) RETURNING id', [businessId, preset.name, preset.kind, preset.anchor]));
    for (const s of preset.steps) {
      const { rows: [t] } = await client.query('INSERT INTO email_templates (business_id, name, subject, body) VALUES ($1, $2, $3, $4) RETURNING id', [businessId, s.name, s.subject, s.body]);
      await client.query('INSERT INTO email_automation_steps (business_id, automation_id, template_id, delay_days, purpose) VALUES ($1, $2, $3, $4, $5)', [businessId, automationId, t.id, s.delay, s.purpose]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return automationId;
}

// Prepares every lifecycle journey the business does not have yet (same name = already there). Returns the new IDs.
export async function prepareJourneys(pool, businessId) {
  const { rows } = await pool.query('SELECT name FROM email_automations WHERE business_id = $1', [businessId]);
  const have = new Set(rows.map((r) => r.name));
  const created = [];
  for (const k of JOURNEYS) {
    if (have.has(PRESETS[k].name)) continue;
    created.push(await createPreset(pool, businessId, PRESETS[k]));
  }
  return created;
}
