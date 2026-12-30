# Projector: full setup and reference

The short version is in [README.md](../README.md).

A self-hosted personal finance dashboard. It links your bank accounts through **your own** Plaid
developer account and shows balances, net worth, monthly spending, where the money went, credit card
due dates and APRs, investment holdings, and a searchable transaction list.

Each person runs their own copy with their own Plaid keys. Your data goes only between your bank,
Plaid and your server.


## Run your own copy

You need a Plaid account with **Production** access (your real banks) and one of:

- **Docker** (recommended): Docker Desktop on Mac or Windows, or Docker Engine on Linux.
- **Node.js 22.5 or newer**, if you'd rather not use Docker (see [Without Docker](#without-docker)).

1. **Set up Plaid.** Sign up or log in at the [Plaid Dashboard](https://dashboard.plaid.com/overview) and
   request **Production** access. Plaid asks for a company profile (for personal use, your own name is fine)
   and the Link consent screen setup (**Data Transparency Messaging**). Plaid reviews the request before
   Production keys work.
2. **Copy your keys.** Open [Developers → Keys](https://dashboard.plaid.com/developers/keys) and copy your
   `client_id` and your **Production** secret.
3. **Get the code and configure it.**
   Mac or Linux (Terminal):
   ```sh
   git clone https://github.com/dcroce78/projector.git && cd projector
   cp .env.example .env
   chmod 600 .env
   ```
   Windows (PowerShell):
   ```powershell
   git clone https://github.com/dcroce78/projector.git; cd projector
   Copy-Item .env.example .env
   ```
   No git? Download the ZIP from GitHub (**Code → Download ZIP**), unzip it and open a terminal in that folder.
   Edit `.env` and fill in `PLAID_CLIENT_ID` and `PLAID_SECRET`. Setting `APP_PASSWORD` is recommended.
4. **Start it.**
   ```sh
   docker compose up -d --build
   ```
   Open http://localhost:9012, or http://<server-ip>:9012 from another machine.
5. **Add your bank.** Click **+ Connect** and sign in to your bank in Plaid's window.

**Bank missing from the list?** Big banks that sign you in on their own site (Chase, Citi, Bank of America,
Wells Fargo, …) only appear once Plaid enables them for your account. Check the OAuth institutions page in
the Plaid Dashboard; some need extra steps (Chase requires a security questionnaire) and approval can take
a while.

### Without Docker

Works the same on Mac, Windows and Linux with Node.js 22.5+ ([nodejs.org](https://nodejs.org)):

```sh
npm install
npm run build
npm start
```

Then open http://localhost:9012. Your database and key are kept in the `data/` folder next to the code.

## Your data stays yours (read this before contributing)

This repository is **public**. The app is built so personal data never lands in it:

- **Never commit** `.env` (your Plaid keys), the `data/` folder (database, `encryption.key`, bank tokens),
  or anything else with real account details. `.gitignore` already excludes these; don't override it.
- **No personal details in code or docs:** no real merchant names from your history, bank or lender
  account names, addresses, balances, IP addresses or server paths. Use made-up examples.
- **Screenshots** for issues or the README must be taken with **Privacy mode** on (the eye button).
- **Your own settings** (categories you assign, hidden accounts, rates, manual assets) live in your
  database, not in files. The built-in merchant list in `src/server/merchants.ts` holds only
  well-known national chains and services.
- **Before you push**, check `git status` and `git diff` for anything personal.

AI coding agents working on this repo must follow the same rules.

## Contributing

Pull requests are welcome. Changes should **add** to the app rather than replace what's there: keep
existing features working (they're listed in `FEATURES.md`), and if something has to change or go away,
say so in the pull request. Agent rules are in `AGENTS.md` (Claude Code picks them up via `CLAUDE.md`).

## Good to know

- **Costs.** Plaid bills your account. Transactions is a monthly per-connection subscription.
  Liabilities and Investments are only called for connections that have credit/loan or investment
  accounts. Check Plaid's pricing for your plan.
- **Updates.** Opening the dashboard shows what's already saved. Click **Refresh** to pull the latest
  from your banks (at most once a minute). Banks themselves update a few times a day.
- **Backups.** Back up the `data/` folder. It holds the database and `encryption.key`, and bank tokens
  can't be decrypted without that key.
- **Security.** Plaid keys stay in `.env` on the server. Bank access tokens are encrypted on disk and
  never sent to the browser. Don't expose the port to the internet without `APP_PASSWORD` and HTTPS.
- **Phones.** OAuth banks (Capital One, Chase, …) work in desktop browsers through Plaid's pop-up. In
  mobile browsers they need an HTTPS address registered as a redirect URI (`PLAID_REDIRECT_URI`, path
  `/oauth-return`).
- **Capital One** shares only about 90 days of history and no pending transactions.

## Categories

Plaid leaves some transactions as **Other**. Projector fixes them in three layers:

1. **Built-in list** of well-known merchants (eBay, Amazon, Verizon, gas chains, streaming, software…) in
   `src/server/merchants.ts`. Pull requests that add chains or online services are welcome. Please don't add
   local businesses.
2. **In the app:** click a transaction's category in the Transactions table and pick another. It applies to
   every transaction from that merchant, past and future, and always wins.
3. **With an AI agent** (Claude Code or similar), to clear a backlog in one go. Tell it:

   > Categorize my uncategorized Projector transactions. `GET http://localhost:9012/api/categories/uncategorized`
   > lists merchants still marked Other (key, sample name, count, total). For each one you can identify, pick a
   > Plaid category (FOOD_AND_DRINK, GENERAL_MERCHANDISE, GENERAL_SERVICES, ENTERTAINMENT, TRANSPORTATION, TRAVEL,
   > RENT_AND_UTILITIES, HOME_IMPROVEMENT, PERSONAL_CARE, MEDICAL, GOVERNMENT_AND_NON_PROFIT, BANK_FEES) and save them with
   > `POST http://localhost:9012/api/categories` and body `{"source":"reviewed","items":[{"key":"...","category":"..."}]}`.
   > Leave anything you can't identify.

   If you set `APP_PASSWORD`, the agent needs it too (HTTP Basic auth). These fixes are stored in your own
   database, not in the repo.

## Ideas for later

- **Teller as a second data source** (free for up to 100 real bank connections, bank and card accounts only):
  research and a build plan are in [`docs/teller.md`](teller.md).

## Development

```sh
npm install
npm run typecheck
npm run build && npm start   # needs Node 22.5+ (uses built-in node:sqlite)
```

See `PLAID_PLAN.md` for the integration plan, decisions and test steps.

## License

MIT. See `LICENSE`.
