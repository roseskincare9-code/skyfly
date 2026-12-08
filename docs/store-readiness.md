# Google Play and Apple App Store: readiness for the official Skyfly app

Status today:
- the app is **built, typechecked, unit-tested and bundled** for both platforms;
- **nothing has been built for a store, signed, uploaded or submitted**;
- no paid account has been opened.

The rules below come from Apple's and Google's published requirements as I know them. **Check each against the
current pages when you open the accounts**, because both stores change their rules often.

## Identity (decided in code; change only before the first upload)

| | Value |
|---|---|
| App name | Skyfly |
| iOS bundle identifier | `com.getskyfly.app` |
| Android package name | `com.getskyfly.app` |
| Deep-link scheme | `skyfly://` |
| Version | 1.0.0 (build numbers set by EAS automatically) |
| Icon | Skyfly spark on indigo (`mobile/assets/icon.png`, 1024×1024, no transparency) and Android adaptive icon layers |

## Accounts you must open (paid items need your approval)

| Account | Cost | Notes |
|---|---|---|
| Apple Developer Program, **Organization** | $99/year | Needs the legal entity's **D-U-N-S number** (free from Dun & Bradstreet; days to weeks), a website, and the authority to bind the company. |
| Google Play Console, **Organization** | $25 one-time | Needs the D-U-N-S number too. Organisation accounts are exempt from the "20 testers for 14 days" closed-test rule that applies to new personal accounts. |
| Expo (EAS) | Free tier to start | Builds and signs in the cloud, so no Mac is needed. A paid plan is only needed for faster or more frequent builds. |
| Firebase project (Android push) | Free | Its FCM credentials are uploaded to Expo. |

## Signing (handled by EAS; no signing files in Git)

- **Android:**
  - EAS creates and keeps the upload key.
  - Turn on **Play App Signing**: Google keeps the app signing key.
  - The `.gitignore` already excludes `*.jks`, `*.keystore`, `*.p8`, `*.p12` and `*.mobileprovision`.
- **iOS:**
  - EAS creates the distribution certificate and provisioning profile, using an App Store Connect API key.
  - **Owner action**: in App Store Connect → Users and Access → Integrations, create a key with the "App Manager"
    role. Give its **issuer ID, key ID and .p8 file** to EAS (`eas credentials`), never to chat or Git.
- **Push:**
  - iOS: an APNs key, created by EAS through the same Apple account.
  - Android: the FCM v1 service-account JSON from Firebase, uploaded to Expo.

## Builds and testing tracks (no public release)

1. `eas build --profile preview`: an Android APK for internal installs, and an iOS ad-hoc build.
2. `eas build --profile production`: the Android App Bundle (.aab) and the iOS .ipa.
3. Testing:
   - **Google Play → Internal testing** (up to 100 testers by email; not public). `eas submit` uploads as a draft to
     the internal track (configured in `mobile/eas.json`).
   - **TestFlight → internal testers** (up to 100 App Store Connect users; no review needed). External testers need
     a short Beta App Review.
4. Production submission only with your written approval.

## Store listing: drafts to review

- **Short description (Play, 80 characters):** "Run your business with an AI team: orders, sales, Cloudy and your brand."
- **Full description:** Skyfly is the AI business platform for growing brands. See today's orders and sales,
  confirm and dispatch orders, ask Cloudy, your AI business director, how the business is doing, and keep your
  team in step. Each business works in its own secure, branded workspace. A Skyfly account is required.
- **Category:** Business. **Content rating:** everyone (fill in the questionnaire: no user-generated public content,
  no gambling, no violence).
- **Screenshots:**
  - Phone: dashboard, orders list, order detail, Cloudy, account.
  - Sizes: iPhone 6.9″ (1320×2868) and 6.5″; Android phone (min 1080 px). Tablet only if tablets are enabled; iPad
    is disabled in the config.
  - Take them from a **test business** ("… (test)") with test orders only, never a real customer's data.
- **Support URL:** a public support page (to create, e.g. `https://getskyfly.com/support`) and a support email.
- **Privacy policy URL:** `https://getskyfly.com/privacy` (**legal review pending**).

## Privacy declarations (draft; to confirm with your legal review)

| Data | Collected | Purpose | Linked to user | Tracking |
|---|---|---|---|---|
| Name, email | Yes | Account, sign-in | Yes | No |
| Phone number (owner) | Yes (at sign-up, on the website) | Account | Yes | No |
| Business's customer names, phones, addresses (order data) | Processed on behalf of the business | App functionality | Yes | No |
| Device push token, device name | Yes | Notifications, signed-in devices list | Yes | No |
| Crash data | Not collected yet | — | — | — |
| Payment information | Not collected in the app | — | — | — |

- No advertising identifier and no third-party analytics in the app. Apple: no App Tracking Transparency prompt is needed.
- **Encryption:** HTTPS only (standard exemption; `usesNonExemptEncryption: false` is set).
- **Data deletion (required by both stores):** "Request account deletion" is in the app (Account screen, password
  required). Google also needs a **web** deletion link: the website's Account page already offers it, so give that
  URL in Play's Data safety form.

## App Review preparation

- **Reviewer demo account (required):** a dedicated account in a business named "Skyfly App Review (test)", with
  sample test orders, internal subscription, Cloudy at "prepare". Credentials go only into App Store Connect's and
  Play's "App access" fields, never into Git or chat.
- **Apple guideline 4.2 (minimum functionality):** the app has real native features (orders workflow, Cloudy chat,
  device management), not a wrapped website. Keep the in-app browser for account set-up tasks only.
- **Apple guideline 3.1.1 (in-app purchase):** the app neither sells a plan nor links to buying one; it shows the
  plan's status only. Payment stays on the website. Links to external purchases are allowed only in some regions and
  under conditions, so none is included for the first review.
- **Sign in with Apple** is only required when an app offers third-party social sign-in. Skyfly uses its own email
  and password, so it is not needed.
- **Google Play target API level:** Expo SDK 58 targets the current required Android API level.

## Server switches before testers can sign in

1. `MOBILE_API_ENABLED=yes` on the Render `skyfly` service (**your approval**).
2. Render Starter for the web service (recommended): on the free plan, the first request after 15 idle minutes
   waits 30–60 seconds.

## Branded business apps (premium)

These are separate from this app. See `docs/mobile-white-label.md`. **Do not** publish customer-branded copies under
Skyfly's developer accounts.
