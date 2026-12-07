# Premium branded business apps: design and publishing rules

This is a separate, premium capability from the official Skyfly app. Today:
- **built:** the business identity (name, logo, colours, profile line) inside Skyfly and the Skyfly app, and an app
  configuration that can produce a branded build (`SKYFLY_APP_VARIANT=branded` in `mobile/app.config.ts`);
- **not built:** the order and production workflow for branded apps;
- **published:** nothing.

## What the stores allow (check the current wording before the first pilot)

- **Apple 4.2.6:** apps created from a commercial template or app-generation service are rejected **unless the
  app is submitted directly by the provider of the app's content**. For Skyfly this means each branded app must be
  published from **the customer's own Apple Developer account** (Organization, with their own D-U-N-S number).
- **Apple 4.3 (spam):** many near-identical apps from one account are rejected or removed. Skyfly must **not**
  publish one copy per customer under its own account.
- **Google Play, spam and minimum functionality policy:** the same conclusion for repetitive apps under one account.
  Each customer publishes from **their own Play Console** (Organization, $25, D-U-N-S).
- Each branded app needs its own privacy policy (the customer's, covering Skyfly as their processor), its own
  support contact, its own reviewer demo account and its own store listing and screenshots.

## Architecture: one Skyfly backend, many front doors

- **One codebase** (`mobile/`), with one configuration per customer:
  - app name, icon, splash colour, bundle ID and package (e.g. `com.glowbeauty.app`), deep-link scheme;
  - `BRAND_BUSINESS_ID`.
- **Locked to one business:** the branded build only shows that business (`lockedBusinessId`). The server remains
  the authority: it checks membership on every request, so a branded app can never open another business.
- **Its own push credentials** (the customer's APNs key and Firebase project), so notifications show the customer's
  app name.
- **No separate backend, database or deployment per customer**, and no customer data copied anywhere.

## Pilot process (manual, one customer, before any automation)

1. The customer is on Business Pro or Agency VIP and signs the branded-app addendum: who owns the listing, support,
   fees.
2. The customer opens their Apple (Organization) and Google Play (Organization) accounts with their D-U-N-S number.
   Skyfly is invited with limited roles:
   - Apple: "App Manager" or an App Store Connect API key from their account;
   - Google: a "Release manager"-type permission for that app only.
3. Skyfly prepares the configuration (name, icon from their logo at 1024×1024, colours) and builds with EAS under
   **their** credentials.
4. Internal testing (TestFlight and Play internal) with the customer.
5. The customer approves; the app is submitted from their accounts.
6. Afterwards: Skyfly ships updates (same codebase) under the maintenance agreement.

## Pricing guide (your decision)

- **Branding inside Skyfly** (logo, colours, name in the Skyfly app and website): included in every plan.
- **Dedicated branded app:**
  - a one-time setup fee (build, listing, review, fixes);
  - a monthly maintenance fee (OS updates, credential renewals, resubmissions);
  - requires an active Business Pro or Agency VIP plan.
- The customer pays Apple ($99/year) and Google ($25) directly.

## What must be built before the first pilot

- A Super Admin "branded app" record per business: status, store IDs, contacts. No credentials stored in Skyfly.
- Push sending per app: route a business's notifications through its own app's Expo project.
- The plan check: a branded app shows "plan ended" instead of data when the business's plan lapses (the 402 handling
  already exists in the API).
