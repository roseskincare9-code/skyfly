# Larose Skincare UK: Meta conversion tracking (29 Dec 2026)

Branch `feat/larose-uk-tracking`. **Not deployed.** Deploying (merging to `main`) needs the owner's approval.

## 1. What Meta shows (read through the owner's Meta connection, read-only)

| ID from the screenshots | What it is | Finding |
|---|---|---|
| **1842769293503654** "Uk" | **Dataset (Pixel) of the UK ad account** (business "Uk") | Created 27 Dec 2026. The **only** dataset of the UK ad account and of the "Uk" business. **Never received an event** (browser or server). Conversions API gateway: not set up. Automatic advanced matching: on |
| 4218787155086184 "UK" | Not a dataset this connection can see | Meta answers "invalid dataset" for it. It is not on any of the owner's 5 ad accounts. It may be another kind of Meta asset (e.g. an app or business ID) or belong to a business not connected |
| 29924564213861512 "UK" | Not a dataset this connection can see | Same as above (17 digits: not the usual Pixel ID format) |
| 1798662434594348 "Mass" | Dataset of the "boom" ad account | Active, receiving browser and server events (last 28 Dec). Already on the UK page and all Larose pages |
| 1509422164401619 "ScaleForge AI Advertiser" | Dataset of the "Skinglow" ad account | Never received an event. Not used by Skyfly |
| 2142131173404318 "Skincare", 18123537773411989 "Isuama tems", 16656089649966696 "MAX" | Not datasets this connection can see | Skyfly holds 2142131173404318 and **1812353773411989** (16 digits, one digit fewer than the screenshot's 18123537773411989) for the "3 in 1 Exfoliating package" business: worth checking the screenshot |

The UK ad account runs 2 active Traffic campaigns optimised for landing-page views. Neither names a dataset.

**Verified UK dataset ID = UK Pixel ID = 1842769293503654.** On Meta, the dataset ID and the Pixel ID are the same number.

## 2. What the UK page sent before this change (production configuration, from the code and migrations)

Laros UK Campaign (`/p/larose-uk/`, business "Larose Natural Skincare Nigeria"):
* page's own code: Pixel 1357015185691765 (PageView, Lead, InitiateCheckout);
* added by Skyfly: Mass 1798662434594348 and Skin Glow "skincare" 1395209215400304;
* **not** the UK dataset 1842769293503654, which is why it has never received an event;
* **UK and Nigeria were already mixed in 1395209215400304** ("skincare"), which also tracks the two Nigerian pages;
* the page's own Lead and InitiateCheckout used `fbq('track')`, which reaches every Meta pixel set up on the page: each one could count those events twice;
* Purchase: server-side only, once an order is marked Paid (the page is paid on Selar or by bank transfer). No Conversions API token is saved for the UK dataset, so no Purchase can reach it yet.

## 3. What this branch changes

| File | Change |
|---|---|
| `migrations/100_larose_uk_dataset.sql` | Adds 1842769293503654 "UK dataset (UK ad account)" to business #2, **UK page only**, with the events PageView, ViewContent, AddToCart, InitiateCheckout and Purchase. Nothing is removed or switched off; no other page or tracking ID changes. Recorded in the audit log; a second run changes nothing |
| `landing-pages/install/larose-uk/manifest.json` | Page update `2026-12-29-uk-dataset-single-events`. The page's own pixel keeps the same calls, now addressed to it alone. Skyfly sends the other datasets each event once: AddToCart when a package is chosen, InitiateCheckout on submit, Lead after Skyfly saves the order. No text, price, payment link or layout changes. Applied once; it is skipped automatically if the live page was edited since |
| `src/sdk/skyfly.js` | `Skyfly.trackInitiateCheckout()` accepts an optional `{ value, currency, exceptOwn }` (backward compatible) |
| `src/services/conversionReport.js`, `src/routes/conversionTracking.js`, `src/views/conversion-tracking.ejs`, nav | New sidebar page **Conversion Tracking** → **UK Advertising** → Laros UK Campaign. It has these sections: Summary, Meta Pixel, Conversions API, Event activity (Meta-reported), Purchase tracking, Event diagnostics, Tracking health. Skyfly's figures and Meta's figures are labelled separately. It warns when a dataset is also used by another market's pages. Read-only; no token is ever shown |
| `test/larose-uk-tracking.test.js` (+ updated lists in 4 existing tests) | See section 4 |

**Not changed:** Nigeria pages and their datasets, Pixel 1357015185691765, Mass, skincare, live campaigns, Meta permissions, AIVORA.

## 4. Tests (local only; nothing reached Meta)

* **Automated (`test/larose-uk-tracking.test.js`, 4 tests, all pass):**
  * the migration adds the UK dataset to the UK page only, and every other tracking ID is unchanged;
  * the Nigerian pages never get it;
  * the browser configuration carries no token;
  * the page update applies once;
  * Purchase reaches the UK dataset only for a real order marked Paid: once (a second "Paid" sends nothing), in GBP, with the order's value and a current timestamp, event ID `purchase_<order reference>` (the browser's ID, for deduplication), and the email and phone hashed (SHA-256);
  * an unpaid order and a TEST ORDER send no real Purchase;
  * the report keeps Skyfly's and Meta's figures apart, flags the shared "skincare" dataset, and never shows tokens.
* **Browser check (Chromium desktop + Android Pixel 7 profile, local server, Meta's script replaced by a recorder):** choose a package and submit a TEST ORDER.

  | Dataset | Events received (each exactly once) |
  |---|---|
  | 1842769293503654 (UK) | PageView, ViewContent, AddToCart, InitiateCheckout |
  | 1357015185691765 | PageView, ViewContent, Lead, InitiateCheckout |
  | Mass | PageView, ViewContent, InitiateCheckout, Lead |
  | skincare | PageView, ViewContent, InitiateCheckout, Lead |

  No Purchase fires in the browser. The Nigerian page does not load the UK dataset.
* **Not done (needs deployment and the owner):** Meta Test Events reception, real browser/server deduplication in Events Manager, Event Match Quality. **No result is claimed for these.**

## 5. Owner actions

1. **Approve deployment** of `feat/larose-uk-tracking`. After it deploys, Skyfly applies the migration and the page update on start-up.
2. **Conversions API token for the UK dataset.**
   * Get it in Meta Events Manager → dataset "Uk" (1842769293503654) → Settings → Conversions API → *Generate access token*.
   * Save it in Skyfly: Tracking & Pixels → "UK dataset (UK ad account)" → Edit → server-side Purchase → *Access token* → Save.
   * Skyfly stores it encrypted and never shows it again. Never paste it into chat.
3. **Meta Test Events.**
   * In Events Manager → "Uk" → Test events, copy the test code.
   * Save it in Skyfly in the same dataset's settings, then Tracking & Pixels → Verify → *Send test Purchase*.
   * Open the UK page with the check panel and place an order named "TEST ORDER …". Test orders reach Meta only with the test code.
4. **Optional:** connect the UK ad account ("Uk") in Skyfly (AI Media Buyer → Connect). The Conversion Tracking page then shows Meta's own counts.
5. **Decision:** the UK page also sends to Skin Glow "skincare" 1395209215400304, which the Nigerian pages use. UK events are counted in that Nigerian dataset. This branch leaves it unchanged, as asked. Removing it from the UK page is one click: Landing pages → Laros UK Campaign → tracking IDs. It needs the owner's decision.
