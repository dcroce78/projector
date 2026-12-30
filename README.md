# Projector

Your own personal finance dashboard: balances, net worth, spending, bills, debts and investments,
running on your computer with your own bank connection. Works on Mac, Windows and Linux.

![Projector dashboard (Plaid test data)](docs/screenshot.png)

## Run it

1. **Make a free Plaid developer account** at [dashboard.plaid.com](https://dashboard.plaid.com) and copy
   your **client ID** and **secret** from **Developers → Keys**.
2. **Put them in `.env`:** copy `.env.example` to `.env` and fill in these two lines. Or ask your AI agent
   (Claude Code or similar) to set it up.
   ```ini
   PLAID_CLIENT_ID=your-client-id
   PLAID_SECRET=your-secret
   ```
3. **Start it with Docker:** `docker compose up -d --build`, then open http://localhost:9012 and click
   **+ Connect**.

More detail: [docs/SETUP.md](docs/SETUP.md).

## Change it

1. Ask your AI agent for the change you want. It follows the rules in [`AGENTS.md`](AGENTS.md).
2. Push to your fork and open a pull request.
3. The owner reviews it and merges it.

New features should be added next to what's there, not replace it. Every feature is listed in
[`FEATURES.md`](FEATURES.md).

## Your data stays yours

This repo is **public**. Your keys and bank data stay on your machine and must never be committed:

- Never commit `.env` (your keys) or the `data/` folder (your database and bank tokens).
  `.gitignore` already leaves them out.
- No real names of your banks, merchants, addresses or balances in code, docs or screenshots.
- Check `git diff` before you push.

## License

MIT. See `LICENSE`.
