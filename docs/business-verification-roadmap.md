# Business verification and the verified-business badge: roadmap

Status: **planned, not built.** Self-service registration (PR "Self-service registration, login and free access")
collects **no** identity documents, NIN, BVN, CAC certificates or ID photos. This document describes what would be
needed to add verification later, so the decision can be made deliberately.

## What exists today (prepared architecture)

- `businesses.verification_status`: `unverified` (default for every business), `pending`, `verified`, `rejected`;
  `businesses.verification_updated_at`. Added by `migrations/090_self_service_trials.sql`. Nothing sets it yet.
- The Super Admin sees each business's verification status on the overview (New registrations) and on the
  business page. Owners do not see it yet, and no badge is shown anywhere.
- Labels: `VERIFICATION_LABELS` in `src/services/entitlements.js`.

## Proposed design (later)

1. **Request:** the owner asks for verification from Settings. Status becomes `pending`. Audit entry
   `business.verification_requested`.
2. **Check:** done by a regulated verification provider (preferred) or manually by a Super Admin. Skyfly stores
   only the **outcome**: status, provider name, provider reference, date, and who decided. Never the document
   images or ID numbers, unless a legal review decides Skyfly must keep them.
3. **Decision:** `verified` or `rejected` (with a reason shown to the owner). Audit entries
   `business.verified` / `business.verification_rejected`, kept append-only like the Super Admin view log.
4. **Badge:** "Verified business" shown on the business's own dashboard and, if the owner chooses, on its public
   landing pages. Withdrawn automatically if the business name or owner changes, or after a set period.
5. **No effect on access:** verification never gates registration, the free trial or any data. It can later
   raise limits (for example, higher ad budgets through Skyfly) if the business wants that.

## Security requirements

- Provider calls server-side only; webhooks signed and verified (as for Paystack and Stripe today).
- If any identity data must be held: encrypted with the existing `SKYFLY_ENCRYPTION_KEY` scheme, held in a
  separate table that only the verification code reads, excluded from ordinary exports, with a retention limit
  and automatic deletion.
- Only Super Admins can change a status; every change is audited; owners can never set their own status
  (enforced in the database, as the view log is).
- Tenant isolation tests extended to the new table and routes (the isolation sweep and tenant-schema tests).
- The future row-level security work (`docs/rls-roadmap.md`) should cover the verification tables from the start.

## Privacy and legal requirements (to be confirmed by a lawyer before building)

- **Nigeria:** Nigeria Data Protection Act 2023 and the NDPC's General Application and Implementation Directive:
  lawful basis, data protection impact assessment for identity data, registration with the NDPC as a data
  controller of major importance if thresholds are met, breach notification within 72 hours.
- **Other countries:** registration is open to businesses anywhere, so verification must follow the rules of
  each country it is offered in (for example UK GDPR / EU GDPR, with special care for ID documents).
- Privacy Policy and Terms updated (new version number in `TERMS_VERSION`) **before** any identity data is
  collected; existing users told about the change.
- Clear, separate consent at the moment of verification; verification is optional.
- Data subject rights: access, correction and deletion of verification data (the account requests page already
  handles export and deletion requests).

## Provider requirements (to compare before choosing)

| Requirement | Why |
| --- | --- |
| Covers Nigeria (CAC business registry, NIN/BVN checks) **and** other countries | Registration is international |
| Returns a result and reference without Skyfly storing document images | Least data held |
| Signed webhooks, sandbox mode, per-check pricing | Safe testing, predictable cost |
| Data processing agreement and stated retention | Legal requirement |
| Cost per check known in advance | **Paid service: needs the owner's approval before any account is opened** |

Candidates to evaluate (not chosen, no accounts opened): Smile ID, Prembly (IdentityPass), Youverify, Dojah for
Nigeria; Onfido, Veriff or Persona for wider coverage.

## Testing requirements

- Unit: only a Super Admin (and a signed provider webhook) can change a status; owners, staff and other
  businesses cannot (HTTP and database level).
- Isolation: no business can see another business's verification data; badge shows only for `verified`.
- Audit: every request and decision is logged and cannot be rewritten.
- Browser: the request flow and badge on phone and desktop.
- Provider: sandbox only, never real identity data, in tests and CI.

## Not part of this work

No NIN, ID documents, selfies or business registration documents are requested anywhere in Skyfly today.
