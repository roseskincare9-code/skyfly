# Skyfly mobile app

## What it is

The official **Skyfly** app for iPhone and Android, built with React Native and Expo (SDK 58), in `mobile/`. It is a
real native app, not a website in a frame. It has native screens for:
- the dashboard;
- orders, with status changes;
- Cloudy and the AI team;
- connected tools;
- plan status;
- devices;
- account deletion.

Sign-up, password reset, connecting tools and paying for a plan open the Skyfly website in the phone's secure
in-app browser.

The app talks to the same Skyfly server as the website, through a new JSON API at `/api/v1`. There is one backend for
everyone: no business gets its own server.

## Security model

| Concern | How |
|---|---|
| Sign-in | Email and password, with the same attempt limits as the website. Disabled accounts are refused. An unverified email is refused when Skyfly can send verification emails. |
| Tokens | A 15-minute access token and a 60-day refresh token per phone. The server stores only SHA-256 hashes. Every refresh replaces both tokens; **reusing an old refresh token signs that phone out** (theft detection). The phone keeps tokens only in the Keychain or Keystore (`expo-secure-store`, this device only). |
| Ending sessions | Sign out, or sign out another phone from the Account screen. Changing or resetting the password, or a Super Admin disabling the account, signs out every phone. |
| Tenant isolation | Every business request goes through the website's own `workspaceAccess()` membership check: another business's IDs answer 404. Role permissions (`can()`) apply; staff get 403 on Cloudy and integrations. An expired or locked plan gets 402. |
| Super Admin | Never available through the app, even for the platform owner. |
| Payments | The app never sells a plan, which avoids the App Store and Play in-app purchase rules. It shows status, and the owner manages the plan on the website. |
| Push | The phone's Expo push token is stored against that phone's sign-in only, and one phone per token. Push content must never include customer names or phone numbers. |
| Switch | The whole API answers 404 unless `MOBILE_API_ENABLED=yes` on the server. **It is OFF in production until you approve.** |

## API (`/api/v1`, JSON, `Authorization: Bearer …`)

`POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout` · `GET /me` (user, businesses, branding) ·
`GET /me/devices`, `DELETE /me/devices/:id` · `PUT /me/push-token` · `POST /me/deletion-request` ·
`GET /businesses/:id` (dashboard) · `GET /businesses/:id/logo` · `GET /businesses/:id/orders`,
`GET …/orders/:orderId`, `POST …/orders/:orderId/status` · `GET /businesses/:id/integrations` ·
`GET`/`POST /businesses/:id/cloudy` · `GET /businesses/:id/subscription`.

## Business branding (the "branded experience" inside the Skyfly app and website)

Every business has its own identity from the moment it is created:
- its name;
- its initials;
- a colour picked for it, always dark enough for white text.

Owners and managers set the rest at **Branding** (`/businesses/:id/branding`):
- display name;
- profile line;
- main and accent colours (checked for readability);
- logo: PNG, JPEG or WebP, up to 300 KB. The file's real type is checked, and SVG is refused.

The branding appears in the website sidebar and throughout the app: header, badge, buttons, tabs. Every member sees
the logo; only members do. Another business gets 404.

## Tests and evidence

| What | Where | Result |
|---|---|---|
| API: switch, tokens, rotation, reuse detection, expiry, roles, isolation, no Super Admin, orders, Cloudy, plan gate, devices, push token, deletion, password-change sign-out | `test/mobile-api.test.js` | 20 / 20 (includes: token renewal not counted against the per-address sign-in limit) |
| Branding: defaults, validation, contrast, logo type checks, staff and other business access, audit | `test/branding.test.js` | 5 / 5 |
| App API client: token storage, one shared renewal, sign-out on refusal, error codes | `mobile/src/lib/api.test.ts` | 6 / 6 |
| App typecheck, Expo config (name, bundle ID, package, plugins), full Android and iOS bundle | `.github/workflows/mobile-ci.yml` | passes locally; runs in CI on every app change |

**Not yet done:**
- running the app on a real phone or emulator;
- push sending;
- a store build.

These need the Expo account and the store accounts listed in `docs/store-readiness.md`.

## Running it

```bash
cd mobile && npm ci
SKYFLY_API_BASE=http://<your-computer-ip>:3000 npx expo start   # against a local Skyfly with MOBILE_API_ENABLED=yes
```

The app needs a development build, not Expo Go, because it uses native modules (secure storage, notifications,
biometrics):
```bash
npx eas-cli@latest build --profile development
```
This needs an Expo account.
