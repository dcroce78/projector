# Adding Teller as a second data source (not built yet)

Notes for whoever (person or AI agent) picks this up. Researched 2026-12-21 from
https://teller.io/docs/guides/connect/, /docs/api, /docs/api/authentication, /docs/api/accounts,
/docs/api/account/balances, /docs/api/account/transactions, /docs/api/webhooks, /docs/guides/environments.
The pricing page returned 404 at the time, so re-check costs before relying on them.

## Why
- Teller's **development** environment connects **real banks for free, up to 100 enrollments** (lifetime count;
  deleting one does not give it back). Production is paid and needs business verification (KYB).
- It covers **checking, savings and credit card accounts**: balances and transactions with categories.
- It does **not** document credit card APR/limits/due dates, **loans/mortgages**, or **investment holdings**.
  Those must keep coming from Plaid (Liabilities, Investments). Teller would be an alternative to Plaid
  Transactions for bank and card accounts only.

## How Teller works
- **Browser:** `<script src="https://cdn.teller.io/connect/connect.js">` (end of body, no async/defer), then
  `TellerConnect.setup({ applicationId, products: ['transactions','balance'], environment: 'development',
  selectAccount: 'multiple', nonce, onSuccess, onExit }).open()` from a click.
  `onSuccess(enrollment)` gives `accessToken`, `user.id`, `enrollment.id`, `enrollment.institution.name`,
  and `signatures` (ED25519, only when a server-generated `nonce` is passed; verify them server-side).
  Repair a broken login with `enrollmentId` (same access token keeps working).
- **API:** `https://api.teller.io`, **mutual TLS required** in development and production (client certificate +
  private key issued by Teller), access token as HTTP Basic username with empty password.
  - `GET /accounts` → id, enrollment_id, institution, name, type (`depository` | `credit`), subtype, last_four, status.
  - `GET /accounts/:id/balances` → `ledger`, `available` (strings, either may be null).
  - `GET /accounts/:id/transactions?count&from_id&start_date&end_date` → id, date, amount (signed string),
    description, status (`posted` | `pending`), type, running_balance, details.category, details.counterparty.name.
    No added/modified/removed feed: re-read the last 7–10 days on each sync and upsert by id; some
    pending→posted transactions get new ids. First call for big accounts can time out; retry.
  - `DELETE /accounts` removes access for the enrollment.
- **Webhooks:** `enrollment.disconnected`, `transactions.processed`; `Teller-Signature: t=…,v1=…`
  (HMAC-SHA256 of `t + "." + raw body`, reject if older than 3 minutes). Needs a public HTTPS URL, so like
  Plaid in this app, Refresh would remain the trigger.

## Plan for this codebase
1. **Config:** `TELLER_APP_ID`, `TELLER_ENV` in `.env`; certificate and key files in `data/` (git-ignored),
   loaded into a Node `https.Agent({ cert, key })`. Never send them to the browser or log them.
2. **Schema:** add `provider TEXT DEFAULT 'plaid'` to `items` (store Teller enrollment id as item_id with a
   `teller:` prefix, encrypted access token as today). Accounts/transactions tables stay the same.
3. **Connect:** a "Connect with Teller" choice under **+ Add connection**; POST the enrollment to a new
   `/api/teller/enroll` that verifies `signatures` against the nonce and stores the token.
4. **Sync** (`src/server/sync.ts`): branch on provider. Map Teller → existing columns:
   amount sign is reversed vs Plaid (Plaid: positive = money out), `ledger` → current_balance,
   `available` → available_balance, `pending` from status, categories mapped to Plaid PFC primaries
   (dining/bar → FOOD_AND_DRINK, groceries → FOOD_AND_DRINK, fuel/transport* → TRANSPORTATION,
   utilities/phone → RENT_AND_UTILITIES, shopping/clothing/electronics → GENERAL_MERCHANDISE,
   software/service/advertising/office/insurance → GENERAL_SERVICES, health → MEDICAL, income → INCOME,
   loan → LOAN_PAYMENTS, tax/charity → GOVERNMENT_AND_NON_PROFIT, accommodation → TRAVEL, …).
   Snapshots, recurring detection, category fixes and the dashboard then work unchanged.
5. **Reconnect / Disconnect:** Connect with `enrollmentId`; `DELETE /accounts` on disconnect.
6. **Docs:** README setup steps for Teller (dashboard → application id, download certificate).

Estimated effort: about the same as the original Plaid integration, minus design work.
