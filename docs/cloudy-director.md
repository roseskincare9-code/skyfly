# Cloudy as business director: unified tool registry and MCP server

December 2026. This describes what is built and tested. Anything listed as "planned" is **not** connected and Cloudy says so.

## 1. What existed before this change

| Piece | Where | What it did |
|---|---|---|
| Cloudy (Ask) | `src/services/cloudy.js` | Packed one business's data into a single AI prompt and answered. It could not call tools. Claude when `ANTHROPIC_API_KEY` is set, otherwise ChatGPT (`OPENAI_API_KEY`). Production uses ChatGPT. |
| Approval layer | `src/services/actions.js` | Prepare → owner approves → execute → verify → log, for pausing and daily budgets (±50% at most). |
| Specialist engines | analyst, buyer research, audiences, Claudia strategy, buyer quality, email automation, lifecycle | Each one worked inside its own page. |
| Integrations | Meta Marketing API, email provider, Google Sheets, Stripe/PayPal, order API keys | Each one was verified and stored encrypted per business. |

## 2. What this change adds

### One tool registry (`src/services/director.js`)

The Command Center and outside MCP clients use the same registry. It holds 25 tools (15 at first; 10 added with the WordPress / WooCommerce and Telegram connectors). Each tool has:
- an **agent**, one of: Cloudy, AI Media Buyer, AI Researcher, AI Sales, AI Operations, AI Financial;
- a **connector**;
- a **level**: read, prepare or execute;
- a JSON input schema.

Every call goes through `callTool`, which checks these in order and refuses at the first failure:
1. The tool exists.
2. An outside MCP client never gets an execute tool.
3. The business's permission for that connector is high enough.
4. A connector other than Skyfly itself is **verified as connected right now**. Skyfly never assumes this.
5. The tool runs with the business id from the session or API key, never from the input.
6. Every outcome (ok, refused or error) is written to `cloudy_activity`.

| Agent | Tools |
|---|---|
| Cloudy | `business_overview`, `connections_status`, `pending_work` |
| AI Financial | `sales_summary`, `ad_profitability` (Meta spend against delivered revenue) |
| AI Operations | `list_orders` (first names only), `create_task` (prepare), `update_order_status` (execute: fulfilment status only, with a note in the order history), `complete_task` (execute) |
| AI Sales | `customer_insights`, `abandoned_checkouts` (no contact details), `prepare_followup_journeys` (prepare: drafts only, nothing sent) |
| AI Researcher | `research_and_strategy` (approved buyer research, audience plan, Claudia strategy) |
| AI Media Buyer | `ad_performance`, `prepare_ad_change` (prepare: creates an approval item in Media Buyer → Approvals) |
| AI Operations (WooCommerce) | `store_catalog`, `store_inventory`, `prepare_store_update` (prepare: the owner applies it), `apply_store_order_status` (execute: processing, on-hold, completed only) |
| AI Financial (WooCommerce) | `store_orders` (revenue = processing + completed, minus refunds) |
| AI Sales (WooCommerce, Telegram) | `store_customers` (first names only), `prepare_telegram_message` (prepare: the owner approves it) |
| AI Researcher (WordPress) | `site_content` (pages and posts) |
| AI Operations (Telegram) | `telegram_overview`, `notify_team_telegram` (execute: the business's own team chats only) |

**Never available to Cloudy:**
- spending money, launching or activating campaigns, or raising budgets;
- deleting records;
- sending bulk messages;
- payments;
- changing account settings.

Cloudy can only *prepare* these, and the owner approves them in the existing approval screens. Launching still needs the exact budget and the word LAUNCH.

### Permission levels per connector (`cloudy_permissions`)

The levels are **Off**, **Read**, **Prepare** and **Execute**. Only the owner can change them, and every change is recorded in the audit log.

| Connector | Default |
|---|---|
| Skyfly workspace | Prepare |
| Meta Ads | Prepare |
| Email | Prepare |
| Google Sheets | Read |
| Payments | Read |
| WordPress / WooCommerce | Read |
| Telegram | Prepare |

Execute is never on until the owner switches it on.

### Cloudy Command Center (`/businesses/:id/cloudy`, sidebar "Cloudy Command Center")

The page shows:
- the headline numbers;
- the instruction box. Cloudy picks the tools, and the page lists every step it took;
- the connections table, with verified status, sign-in method and a permission selector;
- the list of planned connectors and what each one needs;
- integration problems;
- items waiting for approval and running work;
- tasks;
- the specialist agents and how often each was used;
- the activity log.

The page is visible to owners and managers. Staff (orders only) cannot open it.

### Skyfly MCP server (`POST /mcp`)

This is the Model Context Protocol over Streamable HTTP, with JSON responses. It supports protocol versions 2025-06-18, 2025-03-26 and 2024-11-05.

- **Authentication:** a Skyfly API key created under Settings → API keys with **"Allow MCP access"** ticked. Keys are stored as hashes. Existing keys stay off for MCP.
- **Methods:** `initialize`, `ping`, `tools/list` (read and prepare tools only) and `tools/call`.
- **Limits:**
  - 60 tool calls per minute per business;
  - requests are refused when the subscription is not active;
  - revoking the key stops access at once.

To connect an MCP client such as Claude Desktop or Claude Code, give it:
- the server URL `https://<skyfly address>/mcp`;
- the header `Authorization: Bearer <the key>`.

## 3. Sign-in map per connector

| Connector | Status in Skyfly | How it signs in | What is still needed |
|---|---|---|---|
| Skyfly workspace | Connected (built in) | Session or API key | — |
| Meta Ads | Connected only when a verified, unexpired connection exists | Facebook Login (OAuth) or a System User token, stored encrypted | `META_APP_ID` and `META_APP_SECRET` on Render, plus Meta App Review (ads_management, ads_read) for other businesses |
| Email sending | Connected when the provider key is verified and has no error | Provider API key (encrypted) | Each business adds its own |
| Google Sheets | Connected when the sheet check is OK | Sheet connection (encrypted) | `GOOGLE_SERVICE_ACCOUNT_JSON` for the Google API mode |
| Payments | Connected when Stripe or PayPal is connected and enabled | Stripe Connect / PayPal partner onboarding (OAuth) | `STRIPE_*` and `PAYPAL_*` keys on Render |
| Facebook Pages, Instagram | Planned | Meta OAuth | Meta app keys, plus App Review for page and Instagram publishing |
| WhatsApp Business | Planned | WhatsApp Cloud API | Meta business verification, a phone number and approved templates |
| TikTok Ads | Planned | TikTok OAuth | A TikTok for Business developer app approved for the Marketing API |
| Google Ads | Planned | Google OAuth | A developer token (Basic access) and an OAuth client |
| YouTube, Google Drive | Planned | Google OAuth | An OAuth client and Google verification |
| Gmail | Planned | Google OAuth (restricted scopes) | Google's security assessment, which is a paid audit |
| Shopify | Planned | Shopify app install | A Shopify Partner app |
| WordPress / WooCommerce | **Built** (connected when the site accepted the saved credentials) | WooCommerce REST key or Application Password (encrypted) | Nothing on the server; each business creates its own key |
| Telegram | **Built** (connected when the token and the webhook are verified) | Bot token per business (encrypted) | Nothing on the server; each business creates its own bot |
| CRM | Planned | OAuth per CRM | A developer app per CRM |

## 4. Tests

`test/cloudy-director.test.js` runs against a stand-in OpenAI that asks for tools. It covers:
- connection statuses;
- the tool loop and step display;
- only this business's data reaching the model, with no surnames, phone numbers or addresses;
- the activity log;
- execute refused by default, allowed after the owner sets Execute, and recorded in the order history;
- execute can never reach another business's order;
- a manager cannot change permissions;
- Off blocks read tools;
- Meta tools are refused while Meta is not connected;
- tasks and cross-business task isolation;
- staff and other businesses are blocked;
- MCP:
  - 401 without a key, with a non-MCP key and with an unknown key;
  - initialize;
  - tools/list leaves out execute tools;
  - the business comes from the key even when the input names another business;
  - execute tools are refused even with Execute on;
  - the MCP activity log;
  - 402 when the subscription is not active.

The live check `test/e2e/live-director.e2e.js` is run by the workflow "Live Buyer Research" with check `director`. On the deployed Skyfly it:
1. opens the Command Center;
2. creates a temporary MCP key on the demo test business;
3. calls initialize, tools/list and sales_summary;
4. confirms execute tools are refused and the calls are logged;
5. revokes the key;
6. checks staff and other-business access.

It makes one short AI request, a read-only instruction that proves the real model's tool loop. It executes nothing and sends nothing.

## 5. WordPress / WooCommerce and Telegram (added December 2026)

See `docs/connectors.md` for the consolidated connector matrix, the integration standards and the roadmap.

The workforce test, `test/cloudy-workforce.test.js`, runs one business instruction through Cloudy's real loop with a scripted model. It checks that:
- all six roles work: Cloudy, Financial, Operations, Sales, Researcher and Media Buyer;
- the Meta step is refused and reported honestly, because Meta is not connected;
- every result reaches the model;
- store changes and customer messages wait for the owner, and only the team note (Execute) is sent;
- nothing from another business reaches the AI.

Cloudy now ends multi-specialist answers with a consolidated report: what each specialist did, what waits for approval and where, and what failed.
