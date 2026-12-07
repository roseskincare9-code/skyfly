# Meta (Facebook / Instagram ads) integration: final report (8 December 2026)

**Bottom line:**
- Skyfly's Meta integration is **built and tested against a stand-in Meta**.
- It has **never run against a real Meta account**.
- It cannot be switched on until a Meta developer app exists. Only you can create that app, and its ID and secret must
  be on the server.

Nothing in this report is a substitute for real verification: each item below says what is proven and how.

| Item | State | Evidence / what is proven | What you must do |
|---|---|---|---|
| Meta developer app | ⛔ **Does not exist** | Production deploy check: `META_APP_ID` and `META_APP_SECRET` are **not set** (names checked; values never read). | Create a **Business**-type app at developers.facebook.com, owned by the business portfolio that will own Skyfly (e.g. the Skinglow / ScaleForge portfolio). Add the **Marketing API** and **Facebook Login for Business** products. |
| Business portfolio ownership | 👤 | The app must belong to a portfolio you control, with two admins (you and a backup) and two-factor authentication. | Decide which portfolio owns the app. Do not change ownership or permissions of existing portfolios without a plan. |
| App ID and secret | ⛔ | The code reads them from the server only; the secret is never shown or logged. | Save `META_APP_ID` and `META_APP_SECRET` as GitHub secrets, then run "Set a Skyfly server key" for each (validated, one variable at a time). Optionally `META_LOGIN_CONFIG_ID` (Facebook Login for Business configuration). |
| Business verification | 👤 | Needed for the **app-owning** portfolio before Advanced Access. Client businesses do **not** need it to connect. | Submit through Meta's own Security Center → Business verification, with your legal documents. Never send documents to Skyfly or any AI. |
| OAuth (Facebook Login for Business) | ✅ built, **off** | `/meta/oauth/callback`, state parameter, one-time grant, account picker. 19 stand-in tests plus live checks: the button is shown as "not available yet" while the app is missing (live Meta-path check 7/7, recorded in PROJECT-STATUS). | In the app: add the valid OAuth redirect URI `https://getskyfly.com/meta/oauth/callback`, and the app domain `getskyfly.com`. |
| Marketing API permissions | 🟡 | Requested: `ads_management`, `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement`. In **Development mode**, these work at once for people with a role on the app (you), with **Standard access**. | None until App Review. You can test with your own ad account first. |
| App Review | 👤 | Needed before customers without a role on the app can connect. Meta asks for a screencast of each permission in use, a privacy policy URL, data deletion instructions and a test user. | After the app exists: record the screencast on getskyfly.com (connect, choose account, read insights, prepare a paused draft). Privacy policy needs your legal review first. |
| Advanced Access | 👤 | Required for `ads_management` and `ads_read` on other people's ad accounts. Requires business verification plus App Review. | As above. |
| Ad account connection | ✅ code / ⛔ live | Account, Page, Instagram account and pixel selection; health check; disconnect. Stand-in tests. Live: "No Meta ad account connected" shown honestly. Alternative already available: a **System User token** from your own portfolio can be pasted (encrypted) without Skyfly's app, for your own accounts only. | Connect your own ad account first (Development mode) as the first real test, with read-only use. |
| Token management | ✅ code | Tokens are stored AES-encrypted and never shown. The ~60-day user token is flagged 7 days before expiry, and reconnecting takes one click (Meta has no refresh token for user tokens). System User tokens do not expire. Disconnect deletes the token. | — |
| Campaign creation | ✅ code / ⛔ live | Builds are created **PAUSED**. Launch requires typed confirmation and an authorised daily limit. Approved changes only. A refused write is shown as failed, never as done (CI, stand-in Meta). | First real campaign only after your explicit approval and budget. **No campaign has been created or launched, and no money spent.** |
| Reporting synchronisation | ✅ code / ⛔ live | Insights read per campaign, ad set and ad; analysis grounded on the fetched figures (invented numbers dropped); buyer-quality joins Meta spend with delivered orders. | Needs a connected account. |

## Order of events (each step needs your action or approval)

1. Choose the owning portfolio. Create the Meta app (Business type). Add Marketing API and Facebook Login for
   Business. Add the redirect URI and domain.
2. Save `META_APP_ID` and `META_APP_SECRET` as GitHub secrets and run "Set a Skyfly server key". I then verify on
   production that the Connect button is live (read-only check).
3. Connect **your own** ad account in Development mode. I run a read-only live check: accounts listed, insights
   read, nothing written.
4. Business verification of the owning portfolio, done by you on Meta's site.
5. App Review for the permissions above, with a screencast recorded on production. Then Advanced Access.
6. Only then: customers connect their own ad accounts.
7. Any real campaign: only after you approve the exact campaign and budget.

## What I will not do

- Use a mock or stand-in result as evidence of a working Meta connection.
- Create, launch or modify campaigns.
- Spend money.
- Upload customer lists.
- Handle your Facebook password or identity documents.
