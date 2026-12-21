# PLAID_PLAN.md

## Goal

"I want to build a PFM app using the Plaid Build Kit." Connect my checking account (Capital One) first, then
build a dashboard. Also build it so it can be shared: other people (private, not public) run the same
workflow with their own personal Plaid API account. (workflow_id: wf_f4f23588886c55ff)

## Scope

- Products (confirmed by the developer 2026-12-21), Plaid's recommended PFM stack (SELECT-005):
  - **transactions** in `products`: checking and card activity, spending by category, and the cached
    daily balances that come free with /accounts/get. Core of the dashboard.
  - **liabilities** in `additional_consented_products`: credit card balance, APR, minimum payment and due
    date (e.g. Capital One card). Consented at link time and billed on first call; /liabilities/get is
    called only for Items with credit/loan accounts (LIAB-007, LIAB-008).
  - **investments** in `additional_consented_products`: brokerage/retirement holdings. /investments/holdings/get
    is called only for Items with investment accounts (INV-015, INV-010).
- Rejected or deferred alternatives:
  - **balance** (real-time /accounts/balance/get): billed per call, 3-11s, capped at 30 calls per Item per hour.
    Cached balances from /accounts/get are enough for a dashboard (BAL-001/002).
  - **Recurring Transactions add-on** (/transactions/recurring/get): deferred to the subscription-manager
    feature (see Open questions). Entitlement is present in production (`recurring_transactions`).
    days_requested is already 730, so the 180+ days it needs are available without re-linking (TXN-017).
  - auth/identity/transfer/signal: not needed (no money movement, no verification). Adding auth or signal
    alongside transactions would also exclude credit cards (TXN-021).
- No money movement and no verification (developer confirmed: verification "None"; money_movement and
  data_needs were inferred from "PFM" and confirmed).
- Geography: US only (`country_codes: ['US']`).
- Platform: web/TypeScript. Express server (src/server) and vanilla TS client (src/client) bundled by
  esbuild, with Plaid Link JS from the CDN (WEB-010/011).
- Environment: production (developer chose production-first, 2026-12-21). Sandbox remains available via PLAID_ENV=sandbox for development. `PLAID_ENV` is the single source for the base path AND
  the database file (`data/projector-<env>.db`), so tokens from one environment never reach the other (GUIDE-004, WEB-005).

## Human tasks

| Task | Why it matters | Where | State |
|------|----------------|-------|-------|
| Put Sandbox keys in `.env`. The Plaid CLI is not installed on this Linux box (TASK-010). | Nothing works without keys; keys must never be pasted into chat (GUIDE-021). | https://dashboard.plaid.com/developers/keys | verified (a Sandbox request from the server succeeded 2026-12-21) |
| Switch `.env` to the Production secret and `PLAID_ENV=production`. | Real bank data. | https://dashboard.plaid.com/developers/keys | verified (production link token created and real Items linked, 2026-12-21) |
| Production: company profile and Link / Data Transparency Messaging setup. | Missing DTM setup makes /link/token/create fail (OAUTH-008, TASK-006/008). | https://dashboard.plaid.com (Settings → Company profile; Link → Data Transparency Messaging) | verified (production /link/token/create succeeded and two Items were created) |
| OAuth institutions you need (Chase, Citi, …): check the OAuth institutions page and complete prerequisites (security questionnaire for Chase). | They are silently missing from Link until enabled (OAUTH-008, TASK-009). | https://dashboard.plaid.com (OAuth institutions page) | cannot_verify (not readable via the tools; told the developer where to look, 2026-12-21) |
| Register an HTTPS redirect URI and set `PLAID_REDIRECT_URI`, only for phone browsers. | Desktop OAuth works through the pop-up; mobile in-app browsers block pop-ups (OAUTH-001/010). | https://dashboard.plaid.com (Developers → API → Allowed redirect URIs) | not_applicable (desktop LAN use; redirect_uris = [] 2026-12-21) |
| Move from sync-on-open polling to webhooks once there is a public HTTPS address. | Webhooks are Plaid's intended update mechanism; polling is a stopgap the developer chose explicitly (WEBHOOK-005). | n/a (code: `webhook` in /link/token/create plus a verified receiver) | needs_human (planned migration) |
| Add a Sandbox secret as `PLAID_SANDBOX_SECRET` in `.env` so acceptance tests (reconnect flow, second test persona) can run on a separate sandbox instance without touching live data. | Acceptance round 1 failed CHECK-004/012/015 because those flows were never run in sandbox. | https://dashboard.plaid.com/developers/keys | needs_human |

Webhooks section of the Dashboard: empty, as expected. Item/product webhooks are set per link token, and no
Dashboard-configured webhook products are in scope (TASK-003).

## Implementation checklist

- [x] Server-side only Plaid calls; keys from env, never logged (GUIDE-001/003/006). Errors log `error_code` + `request_id` only (`describeError`).
- [x] `/api/link/token`: transactions in products, investments + liabilities in additional_consented_products, days_requested 730, US, client_user_id is a random non-PII id (SELECT-005, LIAB-007, INV-015, TXN-009).
- [x] `redirect_uri` passed on every link token (new + update mode) when configured (OAUTH-002/005).
- [x] Link pre-initialized on load, button gated on onLoad, opened only on click (CONV-003, WEB-001, WEB-011); destroy() before recreating.
- [x] OAuth return: `/oauth-return` re-initializes with the persisted link_token + receivedRedirectUri and opens immediately (OAUTH-003/004, WEB-004).
- [x] onSuccess: public_token POSTed, exchanged immediately, access_token encrypted at rest (AES-256-GCM) and never returned (GUIDE-013/015, WEB-002, DATA-001/003).
- [x] Duplicate check BEFORE exchange: same institution_id + overlapping mask/subtype → 409, offer Reconnect (ITEM-001/011).
- [x] onExit/onEvent forwarded to `/api/link/event`; link_session_id, error codes and request_id stored in `link_events` (WEB-003, CONV-014/015).
- [x] Institution name from /institutions/get_by_id (GUIDE-017).
- [x] /transactions/sync: count 500, buffer all pages, persist data + cursor in one DB transaction only when has_more=false, restart from the starting cursor on TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION, apply added/modified/removed, PFC v2 pinned (TXN-001/002/004/006/007/011, DATA-007).
- [x] First sync right after exchange (TXN-003); "still importing history" from transactions_update_status (TXN-008).
- [x] Amount sign handled (positive = out) (TXN-005); nulls in merchant/category handled (TXN-013); pending excluded from spending totals.
- [x] /accounts/get is the authoritative account list, and stale account_ids are pruned (TXN-012).
- [x] Liabilities only for Items with credit/loan accounts; per-field null-safe UI; APR selected by apr_type (LIAB-002/003/008).
- [x] Holdings joined to securities from the same response (INV-001/010); null-safe (INV-009).
- [x] Serialized per-Item calls, one sync at a time, exponential backoff with jitter for transient errors only (ITEM-004/008/013/014, PITFALL-005).
- [x] ITEM_LOGIN_REQUIRED etc. → "Reconnect" via update mode (access_token, empty products, no re-exchange) (ITEM-003).
- [x] ITEM_NOT_FOUND → purge locally (ITEM-005). Disconnect calls /item/remove first (ITEM-005).
- [x] Error UI: branches on error_code, shows display_message only when non-null (ITEM-002).
- [x] CSP allows cdn.plaid.com (script/frame) and the env's API host (WEB-006).
- [x] Sync trigger: Refresh button only (once a minute) plus the first sync after linking; no sync on dashboard open (developer, 2026-12-21). Manual stopgap, chosen explicitly (WEBHOOK-005).
- [ ] Sandbox end-to-end run (needs keys).

## Acceptance

- Round 1 (2026-12-21): FAIL. Passed 001, 002, 003, 005, 008, 010, 011, 013, 014; not applicable 006, 007.
  Failed: CHECK-004 (update mode implemented but never exercised via /sandbox/item/reset_login), CHECK-009 (task list
  was stale; now updated, webhook migration still needs_human), CHECK-012 (Reconnect and duplicate-guard journeys not
  run end to end), CHECK-015 (no second sandbox persona, e.g. user_transactions_dynamic, against the current build).
  Next: Sandbox secret → separate sandbox instance → reset_login + Reconnect, duplicate link, second persona.

## Maintenance

This integration is maintained with the Plaid MCP; this file is its durable
state. Agents working in this repository: consult build_guidance before
modifying any Plaid-touching code, and re-run build_check_acceptance before
reporting such a change as working. The acceptance above applies only to
the code as it was verified — later changes invalidate it.

## How to test

### Link a sandbox bank

1. Make sure `.env` has the Sandbox keys and `PLAID_ENV=sandbox`, then restart the app (`docker compose up -d --force-recreate`).
2. Open http://localhost:9012 (or http://<server-ip>:9012). The badge says "SANDBOX · test data".
3. Click **Add a bank account**, pick **First Platypus Bank**, and sign in with `user_good` / `pass_good`. Keep all accounts selected.
4. Expected: the bank appears in the connections row, tiles show net worth/cash/cards, monthly spending bars and the category breakdown fill in, and Transactions lists items. If it says "Still importing history…", click **Refresh** after a minute.

### Credit card details (liabilities)

1. Same sandbox bank: its credit card account appears under **Cards & loans** with balance, minimum due, due date and purchase APR.

### Reconnect flow

1. Server-side, force a broken login on a sandbox Item with /sandbox/item/reset_login (see `scripts/`, added during acceptance).
2. Click **Refresh**. The connection turns red with **Reconnect**. Click it, complete Link, and it syncs again without creating a second connection.

### Duplicate guard

1. Add First Platypus Bank again with the same login. Expected: "already connected… use Reconnect" and no second connection.

## Decisions made

- Storage: SQLite file inside the app (`node:sqlite`), one DB per Plaid environment. Developer, 2026-12-21.
- Updates: Refresh button only (changed from sync-on-open, developer, 2026-12-21); webhooks later.
- Hosting: self-hosted with Docker Compose on port 9012. Developer, 2026-12-21.
- Sharing model: each person runs their own copy with their own Plaid keys (`docker-compose.yml` + `.env.example`). Developer, 2026-12-21.
- API surface (internal to this app, proposed defaults): `/api/status`, `/api/link/token`, `/api/link/token/update`, `/api/link/exchange`, `/api/link/event`, `/api/sync`, `/api/dashboard`, `/api/items/:id` (DELETE), `/api/items/:id/repaired`, `/oauth-return`.

- Expected/recurring transactions: FREE in-app estimate from synced history (src/client/recurring.ts), chosen by the
  developer over the paid Recurring Transactions add-on because of cost (2026-12-21). Accepted deviation from TXN-016;
  revisit if estimates prove unreliable.
- Accounts can be hidden (account_prefs table, user choice kept separate from synced data). Hidden accounts and their
  transactions drop out of every total/chart; $0 accounts with no transactions are auto-hidden. Developer, 2026-12-21.

## Open questions

- **Next feature (requested 2026-12-21): subscription manager.** Manually add subscriptions, and get suggestions
  from repeating transactions. Plan: build on the free stream estimate already powering the calendar and "Repeating charges"
  (developer declined the paid add-on); manual entries stored locally and matched to detected streams.
