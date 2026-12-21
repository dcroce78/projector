# Projector

A self-hosted personal finance dashboard. It links your bank accounts through **your own** Plaid
developer account and shows balances, net worth, monthly spending, where the money went, credit card
due dates and APRs, investment holdings, and a searchable transaction list.

Each person runs their own copy with their own Plaid keys. Your data goes only between your bank,
Plaid and your server.

![Projector dashboard (privacy mode on)](readme.png)

## Run your own copy

You need Docker and a Plaid account with **Production** access (your real banks).

1. **Set up Plaid.** Sign up or log in at the [Plaid Dashboard](https://dashboard.plaid.com/overview) and
   request **Production** access. Plaid asks for a company profile (for personal use, your own name is fine)
   and the Link consent screen setup (**Data Transparency Messaging**). Plaid reviews the request before
   Production keys work.
2. **Copy your keys.** Open [Developers → Keys](https://dashboard.plaid.com/developers/keys) and copy your
   `client_id` and your **Production** secret.
3. **Get the code and configure it.**
   ```sh
   git clone https://github.com/dcroce78/projector.git && cd projector
   cp .env.example .env
   chmod 600 .env
   ```
   Edit `.env` and fill in `PLAID_CLIENT_ID` and `PLAID_SECRET`. Setting `APP_PASSWORD` is recommended.
4. **Start it.**
   ```sh
   docker compose up -d --build
   ```
   Open http://localhost:9012, or http://<server-ip>:9012 from another machine.
5. **Add your bank.** Click **+ Add connection** and sign in to your bank in Plaid's window.

**Bank missing from the list?** Big banks that sign you in on their own site (Chase, Citi, Bank of America,
Wells Fargo, …) only appear once Plaid enables them for your account. Check the OAuth institutions page in
the Plaid Dashboard; some need extra steps (Chase requires a security questionnaire) and approval can take
a while.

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

## Development

```sh
npm install
npm run typecheck
npm run build && npm start   # needs Node 22.5+ (uses built-in node:sqlite)
```

See `PLAID_PLAN.md` for the integration plan, decisions and test steps.

## License

MIT. See `LICENSE`.
