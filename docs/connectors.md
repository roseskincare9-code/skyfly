# Skyfly connectors — consolidated matrix and roadmap

This is the single source of truth for what Cloudy can connect to. Last updated 5 December 2026, with the WordPress / WooCommerce and Telegram connectors.

**Status meanings:**
- **Built:** the code exists, with automated tests.
- **Connected:** a real business has authorised it in production.
- **Verified:** checked end to end against the real external service in production.

Nothing is shown to Cloudy as connected unless Skyfly verified it.

## 1. Matrix

| Connector | Built | Connected (production) | Verified (production) | Cloudy permissions | Remaining limitations | External approval needed |
|---|---|---|---|---|---|---|
| Skyfly workspace | ✅ | ✅ built in | ✅ live, 5 Dec | Read, Prepare, Execute (order status, tasks) | — | None |
| Meta Ads | ✅ | ⛔ | ⛔ | Read, Prepare (budget/pause for approval) | No platform Meta app keys | `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID` + Meta App Review (ads_management, ads_read) |
| Email sending (per business) | ✅ | Per business | Per business | Prepare (drafts; owner activates) | Platform sender not set | Each business's own Resend, Brevo or SendGrid key |
| Google Sheets | ✅ | Per business | Apps Script mode, live | Read | Google API mode needs a service account | `GOOGLE_SERVICE_ACCOUNT_JSON` (optional) |
| Payments (Stripe, PayPal) | ✅ | ⛔ | ⛔ | Read | No platform keys | `STRIPE_*` / `PAYPAL_*` on Render |
| **WordPress / WooCommerce** | ✅ **new** | Not yet; waiting for a business to connect | Not yet | See below | See below | **None.** Each site owner creates a key in their own WordPress |
| **Telegram** | ✅ **new** | Not yet; waiting for a business to connect | Not yet | See below | See below | **None.** Each business creates a bot with @BotFather |
| WhatsApp Business, Facebook Pages, Instagram, TikTok Ads, Google Ads, YouTube, Google Drive, Shopify, CRM | ⛔ planned | — | — | — | Shown to Cloudy as "not available yet" | See the roadmap |
| Gmail | ⛔ deferred | — | — | — | Deferred by owner decision | Google restricted-scope security assessment (paid) |

### Permissions for the new connectors

**WordPress / WooCommerce** (default: Read)
- **Read:** products, stock, orders and sales, customers, and pages and posts.
- **Prepare:** price, sale price, stock, product status and order status. The owner applies each change.
- **Execute:** only processing, on-hold and completed order statuses, applied directly by Cloudy.

**Telegram** (default: Prepare)
- **Read:** chats, subscribers and the delivery report.
- **Prepare:** messages to customers. The owner approves each one.
- **Execute:** notes to the business's own team chats.

### Remaining limitations of the new connectors

**WordPress / WooCommerce**
- Variable products are read but not changed, because prices and stock live on each variation.
- No refunds, ever.
- Reports count the 300 most recent items.
- The site must use https and pretty permalinks (`/wp-json`).

**Telegram**
- There is no inbound inbox: customer replies are not stored.
- Customers can only be messaged after they start the bot.
- Plain text only, no images.
- In production, Telegram must be able to reach `https://getskyfly.com/webhooks/telegram/...`.

## 2. How the new connectors meet the integration standards

| Standard | WordPress / WooCommerce | Telegram |
|---|---|---|
| Credentials and data isolated per business | The key or Application Password is stored per business, AES-256-GCM encrypted (`SKYFLY_ENCRYPTION_KEY`). Every query is scoped by `business_id`; changes are looked up inside the business only | The bot token is per business and encrypted. One bot can serve only one business (unique `bot_id`). The webhook path is unique per bot, and its secret is stored as a hash. A message's chat must belong to the same business (composite foreign key) |
| Owner-controlled permissions | The Cloudy level is set per connector (owner only, audit-logged). Only the owner applies store changes | The Cloudy level is set per connector. Only the owner approves customer messages |
| Status is verified, never assumed | Connecting asks the site itself with the credentials. Write permission shows as "unknown" until a change is applied and read back | `getMe` must return the bot, and the webhook must be set. Otherwise the connector shows "needs attention" |
| Expired or revoked credentials | Any 401 marks the connection "needs attention" at once, and Cloudy stops using it. "Check connection" restores it | Any 401 marks the connection "needs attention", and queued messages fail with the reason. "Check connection" restores it and rotates the webhook secret |
| Failed requests | Timeouts, 5xx, 429, redirects, non-JSON answers, private addresses and oversized answers each give a plain error. Credentials never follow a redirect | 403 (blocked) marks the chat blocked. 429 keeps the message queued and retries it. Network errors are retried up to 4 times. Everything else fails with Telegram's reason |
| Activity and errors recorded | Every Cloudy or MCP tool call goes to `cloudy_activity`. Connect, check, prepare, apply, reject and disconnect go to `audit_log`. Each change keeps its before, after and result | Same, plus one row per message with status, error, attempts and Telegram's message id |
| Tenant isolation tested | `test/wordpress.test.js`, `test/cloudy-workforce.test.js`, `test/tenant-schema.test.js` | `test/telegram.test.js`, `test/cloudy-workforce.test.js`, `test/tenant-schema.test.js` |
| No money spent, no high-impact action without approval | Prices, stock, product status and cancellations need the owner. A change is re-checked against the store before it is applied ("stale" if the store changed) and read back after | Customer messages need the owner. Cloudy can never send to customers or broadcast on its own |

## 3. Production verification still to do (needs a real business and a person)

1. **WordPress:** a business with a real WooCommerce site.
   - In WooCommerce, create a **Read** key.
   - Connect it under Integrations → WordPress / WooCommerce.
   - Check that "Show what Cloudy can see" matches WooCommerce.
   - Optionally, with a Read/Write key, prepare and apply one harmless change to a draft test product (for example, its stock quantity) and confirm it in WooCommerce.
2. **Telegram:**
   - Create a bot with @BotFather and connect it. The page must show "Connected ✓ verified", which proves Telegram accepted the webhook at getskyfly.com.
   - Link the owner's phone and send a test alert.
   - Start the bot from a second phone, then prepare and approve a one-line message to it.
3. In Cloudy Command Center, ask: "How are my store sales and stock this week? Tell my team on Telegram."

Each step costs nothing and sends nothing to real customers.

## 4. Roadmap for the remaining connectors

Ranking criteria:
- **business value** for Skyfly's businesses (Nigeria and UK, cash-on-delivery commerce, social selling);
- **build complexity**, reusing what exists;
- **external approval** (lead time and cost).

Long approvals should be **started now, in parallel**, so the build is not left waiting.

| Rank | Connector | Value | Complexity | Approval / cost | Recommendation |
|---|---|---|---|---|---|
| 1 | **WhatsApp Business (Cloud API)** | Very high: most orders are confirmed on WhatsApp | Medium. Reuses the Telegram message, approval and delivery model; adds templates and the 24-hour window | Meta Business verification, a dedicated number and approved templates. **Meta charges per conversation** (owner cost decision) | Build next. Owner: start business verification now |
| 2 | **Facebook Pages + Instagram** | High: organic posts, comments and DMs | Medium. Same Meta app as Ads | Meta App Review (pages_manage_posts, pages_read_engagement, instagram_content_publish, instagram_manage_messages) | Submit **one** Meta App Review together with Ads |
| 3 | **Shopify** | High for Shopify merchants | Low to medium. Same store tools as WooCommerce (catalog, inventory, orders, customers, prepared changes) | None for a custom app per store (Admin API token); a Partner account (free) for a public app | Quick win after WhatsApp |
| 4 | **Google Drive** | Medium: creatives and product photos into the Creative Library | Low to medium | Google OAuth verification. Using the `drive.file` scope with the file picker avoids a restricted-scope audit | Build with `drive.file` only |
| 5 | **CRM (HubSpot first)** | Medium: B2B and agency customers | Low. Private-app token per account | None for private apps | After Drive |
| 6 | **TikTok Ads** | Medium to high for younger audiences | High. A new ads API plus pixel events | TikTok for Business developer app approval (weeks) | Apply for API access now; build after Meta is verified |
| 7 | **Google Ads** | Medium | High | Developer token (Basic access, a review), sensitive-scope OAuth verification | Later |
| 8 | **YouTube** | Low to medium | Medium | Sensitive scopes, Google verification | Later, alongside Google Ads |
| — | **Gmail** | — | — | Restricted scopes need a paid security assessment (CASA) | **Deferred** until the owner approves its cost and security plan. Business email stays on each business's own provider (already built) |

### Owner actions that unlock the roadmap (no development needed)

1. **Meta:** add the app keys on Render and submit one App Review covering Ads, Pages, Instagram and WhatsApp permissions.
2. **Meta Business verification** for Skyfly's business portfolio (needed for WhatsApp Cloud API).
3. **WhatsApp:** decide on per-conversation costs. Who pays: Skyfly, or each business through its own WhatsApp account?
4. **TikTok:** apply for TikTok for Business Marketing API access.
